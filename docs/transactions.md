# Multi-Collection Transactions with Pluggable Validation

## Overview

This document describes the architecture for multi-collection transactions in Optimystic, with support for pluggable validation engines. The primary use case is SQL-validated transactions where cluster participants independently validate by re-executing SQL statements.

> ### ⚠️ Legacy (single-node) commit: one pended batch, with the session-mode residual
>
> The distributed consensus path below (GATHER/PEND/COMMIT across all critical
> blocks) is what delivers cross-collection consistency — though only **atomicity of
> intent + eventual, reported visibility**, not true all-or-nothing (a permanent
> stale loss on one collection's COMMIT can still half-land; see the session-mode note
> below and [correctness.md](correctness.md) Theorem 3). The
> **default single-node "legacy" mode** — used when no coordinator/engine is wired
> (`TransactionBridge` without `configureTransactionMode`) — now rides the same
> machinery whenever a commit has more than one tree to push, and so has the same
> guarantee and the same residual.
>
> How the adapter commits (`commitDirtyTreesLegacy` in
> `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`):
> - **One tree with something to push** (a single table with no index — the common
>   write): that tree's own `sync()`, all-or-nothing by itself. Unchanged.
> - **Several trees** (a table and its indexes, or two tables mutated in one SQL
>   transaction): one pend-all-then-commit-all batch through a `TransactionCoordinator`
>   built for that commit alone over exactly those trees' collections
>   (`commitBatchLegacy`). The coordinator refreshes every tree before its first attempt,
>   and pends every tree before it commits any, so the failures that matter — a rival took
>   a key or a unique value, or changed a row this write read — are met at pend, or at a
>   refresh (the opening one or one between attempts) where the losing tree's replay
>   refuses the guarded entry, while nothing is durable: the whole transaction rolls back
>   cleanly and the client sees the ordinary constraint message. This is what closed the
>   field-reported tear in which two machines inserting the same unique value at the
>   same instant both stored their rows (the loser's table row committed on its own
>   retry, and only its unique-index tree, flushed later, refused it — six of six rounds
>   on two nodes). The coordinator is constructed with `pendValidation: 'none'`: legacy
>   staging has no statements for a member to re-execute, so its pends carry bare
>   transforms — the shape every legacy write has always sent — with the aged retry
>   priority on the pend itself. The transaction it hands the coordinator carries no
>   statements and no reads; the coordinator uses only its id (the action id on every
>   participant's log entry) and its stamp (the one-open-stamp check, and an expiry set
>   well above the retry budget, since no member ever sees it).
>   Regression: `packages/quereus-plugin-optimystic/test/two-node-unique-value-race.spec.ts`.
> - **The residual** is the commit phase, shared with session mode: after every pend
>   succeeded, one tree's commit can be refused while its siblings land. A refusal the
>   cluster *returns* — a member behind on the block's base (the durability gate's
>   `commit-not-durable`, typically the writer's own replica on a node that has just
>   joined), or a rival that took the revision slot — is retried forward by the
>   coordinator under its ordinary retry budget: the committed trees are recorded as
>   saved, the refresh between attempts finishes the refused tree's own log entry where
>   its tail landed (or the next attempt re-pends it afresh), and only what is still
>   staged is re-driven, so the durable half is never re-logged. A refusal that clears
>   within the budget lands the whole transaction
>   (`packages/quereus-plugin-optimystic/test/two-node-lagging-replica-multi-collection-commit.spec.ts`).
>   What is left is a refusal that does not clear within the budget, or a hard failure
>   (the transport budget spent, a structural rejection) after a sibling committed.
>   That surfaces as db-core's
>   [`CoordinatorPartialCommitError`](../packages/db-core/src/transaction/errors.ts)
>   naming the committed and the failed collections — in legacy mode too, since the
>   batch is the coordinator's. The bridge then restores the failed trees to their
>   pre-transaction snapshots (memory matches storage for both halves), leaves the
>   committed trees folded, and latches the degraded state (see § "Committed reads
>   refuse a degraded (partially-committed) store"). Callers must reconcile.
> - **The per-tree fallback sweep** (`sweepDirtyTreesLegacy`) — each tree flushed with
>   an independent `sync()`, a refresh of every staged tree first, and a split after the
>   first tree reported as the adapter's own
>   [`PartialCommitError`](../packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts)
>   naming the persisted and unpersisted trees — remains only for a commit whose trees
>   cannot share one pend batch: tables declared on different transactor instances in
>   one SQL transaction (no host does this; a `NOTE:` at `legacyBatch` says what it would
>   take), two tree instances over one collection id (two tables declared over the same
>   URI in one Database — one id-keyed batch cannot hold both, and would silently drop
>   one; `test/legacy-batch-shared-collection-id.spec.ts`), or test doubles with no
>   collection. A caller catching partial commits by class
>   must handle both `CoordinatorPartialCommitError` and `PartialCommitError`; the
>   plugin exports both from its root entry and from `./plugin`, as the same objects.
>   Both carry `durability`, who holds the committed half, in the shape a successful
>   commit reports to the plugin's `onCommitDurability` listeners (see
>   [the plugin README § A commit's durability](../packages/quereus-plugin-optimystic/README.md#a-commits-durability--pluginoncommitdurabilitylistener)).
>
> Log-entry shape: a batched commit's entries carry the participant list and a reads
> field (empty), as session mode's do; a single-tree commit's entries carry neither.
> Every reader handles both, and a history that mixes them reopens cleanly
> (`packages/quereus-plugin-optimystic/test/legacy-commit-atomicity.spec.ts`).
>
> History: before the batch, the sweep was the only legacy path. A pre-flight refresh
> was added first (ticket `concurrent-secondary-unique-guard`) so a rival that had
> ALREADY committed was refused before the first flush; that narrowed the tear window to
> a rival landing between the pre-flight and a tree's own flush — which, for two writers
> starting at the same instant, was the normal outcome, not the edge.

> ### ⚠️ Session-mode (distributed) commit is not atomic across collections either
>
> The consensus path narrows the split window but does not (yet) close it. When one
> coordinator covers every collection's blocks — always, in a group no larger than a
> cohort — the collections commit as ONE consensus record (`ITransactor.commitMany`),
> decided together; but a member still applies each collection on its own, and a record
> the cohort decided can be answered refused while some of its collections already sit
> on a majority of members (members that held only part of it), which the forward
> recovery below finishes. When they cannot travel together, the COMMIT phase commits
> each collection's pended blocks **independently**
> (`TransactionCoordinator.commitPhase`, fanned out per collection). Once PEND
> succeeds for every collection the coordinator has "decided to commit", but a
> per-collection commit can still be refused between PEND and COMMIT — a **stale
> loss** (a racing transaction advanced that collection's log tail, so this exact
> commit can never win) or a **lagging member** (the durability gate's
> `commit-not-durable`: the block's base is not held by a majority, typically because
> the writer's own replica has not caught up on that collection). Meanwhile the other
> collections commit successfully. Those durable commits are per-collection with no
> cross-collection undo, so the ones that landed cannot be un-committed — and the
> coordinator therefore recovers **forward**. When every refusal was returned by the
> cluster, the attempt records the committed collections as saved and throws the same
> internal stale-loss signal a clean loss does, so the retry loop refreshes — finishing
> the refused collection's own log entry where its tail landed
> (`Collection.completeOwnEntry`), or re-pending it afresh when nothing of it landed —
> and re-drives only what is still staged. A refusal that clears within the budget
> lands the whole transaction. The split window is what remains: a refusal that never
> clears within the budget, or a hard failure (the transport budget spent, a structural
> rejection) after a sibling committed.
>
> **Honest-reporting contract.** When this happens `coordinator.commit()` throws a
> [`CoordinatorPartialCommitError`](../packages/db-core/src/transaction/errors.ts)
> naming `committedCollections` (durable — CANNOT be rolled back) vs.
> `failedCollections` (never committed — local state reverted for retry). The
> coordinator gives the committed collections the **success-path** local treatment
> (fold to read cache + reset the tracker + drop pending) so local memory matches
> cluster storage, and restores only the failed collections. It deliberately does
> **not** uniformly roll back — doing so would re-stage the committed collections'
> already-durable actions as still-pending, making memory disagree with storage.
> A collection also counts as committed when it was saved *between* attempts: an
> attempt can report a loss after a collection's log entry was already stored, and
> the refresh before the next attempt then finishes that collection's remaining
> blocks. From that moment `commit()` cannot fail cleanly, so **every** way it can
> still fail — another collection torn for good, another collection losing until
> the retry budget runs out, an abort, an expiry, a hard error — is thrown as a
> `CoordinatorPartialCommitError` that names the saved collections as committed and
> carries the original error as its `reason`. A commit in which nothing was saved
> fails with exactly the error it failed with. The error's `durability` says how
> well the committed half landed — who holds each committed collection, in the
> `TransactionDurability` shape a successful commit returns.
> `coordinator.execute()` gives a partial landing the same local disposition on
> its (non-retryable) path: it reports the partition as
> `committedCollections`/`failedCollections`, with the committed half's
> `durability`, on the `ExecutionResult` instead of throwing, gives the committed half the success-path fold, and restores the
> failed half to the state it was in *before `execute()` staged anything*. It also
> drops the transaction's rollback tracking, so `rollback(stampId)` after a
> partial landing from `execute()` is a **no-op** rather than a corrupting rewind
> of the collections that did commit — matching `commit()`.
>
> **Caller recovery differs between the two entry points.** Re-driving `commit()`
> for the same transaction re-attempts only the failed collection: the winner's
> pending queue was cleared by the success-path fold, so there is nothing left to
> re-log — which is exactly what the coordinator's own retry did before reporting
> the split. `execute()` does **not** have that property — it re-runs the engine and
> re-stages every collection the engine names, so re-driving the *same*
> transaction would apply the winner's actions a second time. An `execute()`
> caller reconciling a partial landing must build a **new** transaction naming only
> the failed collections.
>
> The Quereus adapter (`txn-bridge.ts`) special-cases this exactly like the legacy
> `PartialCommitError`: on a `CoordinatorPartialCommitError` it tears down
> transaction state **without** calling `rollbackTransaction()` (a clean restore
> would cement the divergence) and propagates the error so the caller can
> reconcile. A genuinely clean session-mode failure with nothing durable always
> rolls back cleanly, leaving every tracker pristine for retry — but how it
> surfaces now depends on *why* it lost:
>
> - A **clean stale loss** (a retryable optimistic-concurrency conflict — the
>   losing response says so via `StaleFailure.conflict`, read through
>   `isConflictFailure`; nothing durable) is now re-driven
>   **automatically** by `coordinator.commit()`: a bounded, jittered backoff retry
>   that re-reads each collection to fresh revisions between attempts, in addition to the
>   refresh the commit opens with (the same default policy as `Collection.sync` — see
>   [`utility/backoff.ts`](../packages/db-core/src/utility/backoff.ts), including the
>   rule that stops sleeping once a write has lost `SlotHoldAfterLosses` attempts to
>   confirmed committed revisions, the latest included, because cohort members then hold
>   the next slot for it — `RevisionStallWatch` in
>   `packages/db-core/src/collection/write-attempts.ts`, which the coordinator keeps per
>   participant and reads for any participant still to commit). The confirmed revisions
>   each participant's refusals carried also end the commit early on a wedge: a participant
>   whose refresh moves it nowhere while a responder keeps confirming a revision at or above
>   the one it would request next is re-sending a request that is already lost, and after
>   `maxStalledAttempts` such strikes (default 2) the commit stops with
>   [`CoordinatorRevisionStalledError`](../packages/db-core/src/transaction/errors.ts), the
>   coordinator's `SyncRevisionStalledError`, rather than spending the rest of the budget.
>   Only once
>   the retry budget (`maxAttempts` / optional `deadlineMs`, tunable via the
>   `SyncOptions` passed to `commit`/`session.commit`) is exhausted does it throw a
>   [`CoordinatorStaleLossError`](../packages/db-core/src/transaction/errors.ts),
>   which names the `failedCollections` from the losing attempt — unless a refresh
>   between attempts already saved one of the collections, in which case the
>   exhausted budget is a partial landing and is thrown as a
>   `CoordinatorPartialCommitError` instead (see above). Defaults are safe
>   out of the box, so a caller that passes no options gets bounded retry rather
>   than an immediate failure.
> - A **hard** clean failure (PEND rejected for storage/policy reasons, an expired
>   transaction, an unavailable transactor, a collection the opening refresh could not
>   read) is **not** retried — it still throws a
>   plain error immediately, preserving the historical fail-fast behaviour. Such a
>   rejection carries no `conflict` flag and no `missing`/`pending` evidence, which
>   is exactly what keeps it out of the retry loop.
>
> `coordinator.execute()` is intentionally **not** retry-wrapped: neither branch of
> its failure disposition (see the honest-reporting block above) is re-driven for
> the caller.
>
> **Resolved — honest downgrade, not real cross-collection 2PC.** The design decision
> (previously "still open") is settled: the default multi-collection guarantee is
> formally **atomicity of intent + eventual, reported visibility**, not all-or-nothing.
> A racing transaction can permanently steal one collection's log-tail slot between its
> PEND and COMMIT (a *permanent stale loss*, not a transient crash), and the committed
> siblings have no cross-collection undo — so a durable 2PC journal cannot recover to an
> atomic outcome in the very scenario the design names. The honest-reporting surface
> above (`committedCollections` / `failedCollections`, no false rollback, reconcile on
> partial) **is** the guarantee, not a placeholder for a stronger one. See
> [correctness.md](correctness.md) **Theorem 3** for the formal statement and the
> coordinator-crash-mid-loop outcome (identical to a stale-loss partial landing — the
> in-memory coordinator holds no cross-collection decision journal). Genuine
> cross-collection all-or-nothing is a future **opt-in strong mode**
> (reservation-through-commit or cross-collection compensating reversal, both presuming
> an agreed supercluster), parked as the backlog item `feat-cross-collection-atomic-commit`.

## One writer at a time on the shared TransactionBridge

The Quereus adapter wires **one** `TransactionBridge` (and one `OptimysticModule`
table cache) per plugin registration. The bridge's transaction state is
single-valued — it describes *the* current transaction, not a transaction per
connection. What is safe to share across concurrent readers and what is not:

| State | Shared across concurrent readers? | Why |
| --- | --- | --- |
| `OptimysticModule.tables` map | safe | read-mostly; entries are per `schema.table` and only added, never mutated in place |
| `TransactionBridge.collectionRegistry` | safe to read | keyed by collection id; a concurrent read only reads it |
| `currentTransaction`, `session`, `dirtyTrees`, `savepoints`, `accumulatedStatements` | **one writer at a time** | single-valued; a second concurrent *writer* would overwrite the first's transaction wholesale |

Quereus serializes writers behind its execution mutex, and the concurrent
committed-read path (`_readCommitted`, mutex-free in Quereus ≥ 4.8) is
read-only and never registers a connection, so the constraint holds today. It
cannot be *enforced* inside the bridge without breaking SQLite's "BEGIN inside a
transaction is a no-op" semantics that `beginTransaction` implements
deliberately — a second writer's BEGIN is indistinguishable from a nested BEGIN.
If a host ever drives two writers concurrently (or a future engine overlaps
write statements), each writer needs its **own** bridge; sharing one corrupts
both transactions silently: the second BEGIN adopts the first's transaction, and
either side's commit/rollback tears down state the other still owns. The
constraint is also noted at the `currentTransaction` field in
[`txn-bridge.ts`](../packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts).

### The coordinator refuses a second open transaction stamp

`TransactionCoordinator` enforces the same one-writer constraint at its own
level: **at most one transaction stamp may be open at a time.** A stamp opens at
its first `applyActions` call — on the Quereus path that is the
pre-stage-barrier call made at the first *statement*, not at BEGIN — and is
released by a commit (successful **or** partial) or by a rollback. A second
stamp opened while one is tracked is refused with
`CoordinatorConcurrentStampError`: `applyActions` and `commit` throw it, and
`execute` returns it as a failure result. The error names both stamps and the
recovery.

The refusal exists because the coordinator's registered collections hold
exactly one staged state — one set of tracker transforms and one pending action
queue per collection, shared by every open stamp. Two concurrent stamps read
each other's uncommitted rows, and a commit of either would write the other's
staged actions into its own durable log entry (a commit builds each entry from
the collection's whole pending queue, and the pended transforms carry no stamp
tag to filter by). There is no correct commit for that configuration.

Two consequences worth knowing:

- A **failed clean** commit (nothing durable) deliberately keeps its stamp open
  so `rollback(stampId)` remains a complete recovery — an abandoned failed
  commit therefore holds the coordinator against new stamps until it is rolled
  back.
- The guard sees only what opens a **stamp**. Two coordinators sharing the same
  `Collection` instances are not caught by it, and neither are two writers that
  stage only through `Tree.stage` / `Collection.act` (those open no stamp at
  all). Both remain the caller's contract, exactly as above: concurrent writers
  each need their **own** bridge and their own collection instances.

### Committed reads refuse a degraded (partially-committed) store

After a partial commit (`CoordinatorPartialCommitError` from a pended batch in
either mode, or `PartialCommitError` from the legacy per-tree fallback sweep) some
trees are durably
committed and others are not, so **no** single tree set is a coherent commit
boundary. The bridge latches a degraded flag when either error is raised
(`TransactionBridge.isDegraded()` / `getDegradedReason()`). While latched, a
committed (`_readCommitted`) read throws from its first pull — naming the
persisted vs. unpersisted trees — rather than serve an incoherent "snapshot";
this is what upstream's committed-snapshot contract requires of a module in a
known-degraded state. Live reads still answer: they honestly mirror whatever the
trees hold. The latch clears on the next successful commit or rollback, the
point at which a reconciled local state is back in view. A rollback whose restore
of a tree throws (the replay arm of `Collection.restorePending`, see
[internals.md §Staged actions are segments](internals.md#staged-actions-are-segments))
sets the latch too, from the restore's error: the transaction is over, but that
tree's memory is not known to match its storage.

### Committed reads run concurrently with a stalled commit (`readCommittedSnapshot`)

A distributed commit can park for tens of seconds against an unresponsive cohort
member. Historically every read on the same `Database` queued behind it, because
Quereus holds one execution mutex for all statements. Since Quereus 4.8 a
read-only statement issued with `readConcurrency: 'committed'` runs **without**
the mutex — but only when every table's module declares
`VirtualTableModule.readCommittedSnapshot`. `OptimysticModule` declares **both**:

- `concurrencyMode = 'reentrant-reads'` — concurrent `query()` calls on one
  connected table are safe (per-scan state is generator-local; audited at the
  declaration site).
- `readCommittedSnapshot = true` — a `_readCommitted` connection serves ONE
  committed boundary for the life of the scan, even while another statement's
  commit is mid-publish.

What holds the guarantee, and where it is proven:

- **Per-scan pinned views.** Every committed scan reads through a private,
  revision-pinned view (`Tree.readView`); main-table and index views for one
  statement are built in one synchronous block. (docs/internals.md § "Committed
  reads are pinned, not shared-cache".)
- **The snapshot-boundary pin.** A `CollectionSnapshot` records the committed
  boundary (`context`) it was captured on, and a read view built from it pins to
  THAT boundary — not the collection's current one. This is what keeps a
  committed read coherent while a commit is mid-publish: with the main table's
  blocks already durable in storage (a pended batch commits its trees in
  parallel, and the legacy fallback sweep flushes them in turn) and its index
  still parked, both views still describe the pre-transaction boundary. Cache
  entries newer than the pin are excluded from the view's warm seed and
  refetched at the pinned revision.
- **Session-mode publish is event-loop-atomic.** `TransactionCoordinator`'s
  post-consensus fold loop (advance context, fold to cache, reset tracker, per
  collection) contains no `await`, so a committed read observes all collections
  pre-fold or all post-fold, never a mix.
- **The degraded latch** (previous section): after a partial commit, committed
  reads throw instead of answering.
- **First-touch isolation.** A committed read of a table this process has never
  touched initializes it WITHOUT joining an in-flight writer transaction: when
  the bridge is quiescent it runs the ordinary full initialization; when a
  writer transaction is active it runs a provisional read-only initialization
  (no schema write, no bridge-registry mutation, no change subscription), and
  the next quiescent or live touch upgrades it. See
  `OptimysticVirtualTable.initializeForCommittedRead`.

**What the pin changed for `committed.<Table>` inside a deferred CHECK.** The
same snapshot-boundary pin applies to the serialized deferred-constraint path,
so a `committed.<Table>` reference now describes the boundary the current
transaction first *touched* that table on, rather than the latest commit some
other node folded in since. Read-your-transaction-base is the coherent choice
here — and it costs nothing in safety, because a constraint's real enforcement
is validator peers re-executing the recorded statements against their own
committed state. But it does mean a deferred CHECK no longer observes an
external commit that lands mid-transaction on a table this transaction has
already written to.

Proven by `test/committed-read-stall.spec.ts`, which parks a delegating
transactor's commit-side calls (`pend`/`commit`; `get` passes through) and
asserts committed reads settle within a bounded number of event-loop turns with
pre-write values, in both commit modes — including a stall placed **after one
tree's commit has landed and before its sibling's**, and a stalled commit that
is released into a failure (a transient one, which the batch's commit phase
recovers on retry).

**Harness blind spot.** The engine-shipped conformance harness
(`runCommittedReadConformance` + `installCommitStall`, standing cover in
`test/committed-read-conformance.spec.ts`) parks at the **entry** of the
registered connection's `commit` — *before* this plugin's publish window begins.
A tear inside the publish window (the coordinator fold, the legacy fallback
sweep) is invisible to it, so the gated-transactor spec above is the real cover; do not
delete it in favour of the harness.

**Residual limit (shared with the serialized path).** The flag promises reads
that do not tear across a *concurrent* commit. It does not certify a store that
is already incoherent at rest: after a partial commit durably splits a table's
trees and the latch is later cleared by an unrelated clean commit, a committed
full scan and a committed index-driven scan of the split table disagree — on the
serialized path exactly as on the concurrent one — until the application-level
reconciliation described in docs/correctness.md § "Partial landing".

## A write is checked against the table's current description

Each machine copies the table descriptions in the shared catalog (`tree://optimystic/schema`) into its engine when it hydrates, and a table instance builds its row codec and index maintenance from that copy the first time a statement touches the table. Another machine's later change — an index, column or CHECK added or dropped, the table dropped — reaches the catalog record, not this machine's engine. So when a transaction that wrote a table commits, the Quereus plugin checks that the table's description is the one the record holds: `judgeTableDescriptions` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/table-description-check.ts`, run by `TransactionBridge.commitTransaction` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts` before any commit route sends anything (session, offline queue, legacy).

- **What is compared.** The instance's description — its own schema, with the indexes it maintains rather than those the engine lists — against the record, on the columns (names in order, type, nullability, default, collation, generation), the primary key, the indexes (name, columns, unique, predicate), the UNIQUE constraints, the CHECKs and the foreign keys (`descriptionDifference` in `packages/quereus-plugin-optimystic/src/schema/description-difference.ts`). Names compare as Quereus compares them and lists compare as sets, so a description built from a record always equals it, whatever order the record was written in. Tags are not compared: a tag change never refuses a write. An instance that owes the catalog its description (`owesCatalogRecord`) is current, since its description is the one about to be written.
- **Refused.** A record that differs, or a gravestone. The transaction is rolled back before anything is sent, and the commit throws `StaleTableDescriptionError` (`StatusCode.SCHEMA`, exported from both plugin entries), naming each table and the first part of its description that differs.
- **Followed.** After the rollback, the machine takes what the catalog holds, writing nothing (`OptimysticModule.followCatalog` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`). For a changed table, the engine's catalog entry is rebuilt from the record as `hydrate` builds one and announced as `table_modified`, so Quereus re-plans every statement that reads the table, and the instance re-initializes from the record on its next touch, reusing its open collection handles (`OptimysticVirtualTable.adoptCatalogEntry`). For a dropped table, the engine's entry is removed and announced as `table_removed`. The retried statement is planned under the new description, or fails as on a machine that never had the table.
- **Not checked.** A read-only transaction, and a table the transaction staged nothing into. Neither a live record nor a gravestone lets the commit through, since that answer can be a catalog this machine could not read (`SchemaManager.getSchema`).
- **The offline queue.** A transaction the queue takes — locally acknowledged, or network-acknowledged behind queued transactions — is checked when it is sealed. When the catalog cannot be reached (`isCohortUnreachableRead`) its tables are left unchecked and the transaction is queued (`commit:description-unchecked`). The drain does not check again, so a queued transaction commits under the description it was written with, whatever changed while it waited. Every other commit that cannot read the catalog fails with the read's error, so a network write now needs the catalog's cohort reachable as well as its tables' (the `NOTE:` at `TransactionBridge.staleDescriptions`).
- **Cost.** One catalog refresh per committing write transaction, whatever the number of tables it wrote, through a catalog handle the schema manager keeps open between commits (`SchemaManager.readRecordsFresh` in `packages/quereus-plugin-optimystic/src/schema/schema-manager.ts`). Measured on the `local` transactor as one more transactor read per commit: a warm insert into a table with no index went from one read to two, one into a table with an index from none to one. A read is not a consensus round, so the three cluster requests a write costs the other member of a two-member group are unchanged (`packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts`); on a member of the catalog's cohort the refresh is answered from the node's own replica inside its read-repair window. The first check after a machine starts opens the catalog tree, which reads its header and log tail as well.
- **The window it leaves.** A transaction whose check ran just before another machine's change landed commits under the old description. Outside `apply schema`, `CREATE INDEX` writes the record before it reads the rows that populate the index, so for an index the window is one commit in flight, as it is for a CHECK, a NOT NULL or a new column. Inside `apply schema` the record lands at the end of the apply, after the index trees are populated, so a row another machine commits during the build can miss the index (backlog `bug-optimystic-a-write-during-another-machines-index-build-can-miss-the-index`). `commitPastIndexBuild` in `packages/quereus-plugin-optimystic/test/commit-gate.ts` drives a write through the window, which is how the specs of the re-attach backfill get a row written past an index.

`packages/quereus-plugin-optimystic/test/stale-hydrated-table.spec.ts` pins the refusal and the retry for an added index, an added CHECK, a dropped column and a dropped table, and the tag change that refuses nothing; `packages/quereus-plugin-optimystic/test/hydrate-restores-declared-table.spec.ts` writes to a hydrated table carrying every declaration feature, which a description that did not equal its record would refuse.

## `APPLY SCHEMA` coalesces catalog writes

Quereus drives `apply schema` as a loop of ordinary DDL statements and brackets
that loop with two optional module hooks, `beginSchemaBatch` and
`endSchemaBatch` (`@quereus/quereus/src/vtab/module.ts`), fired inside its
execution lock and only when the migration plan is non-empty — a no-op re-apply
fires neither. `OptimysticModule` implements both (`beginSchemaBatch` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts`). Between them,
every `SchemaManager`'s catalog writes collect in an in-memory overlay
(`CatalogBatch` in
`packages/quereus-plugin-optimystic/src/schema/catalog-batch.ts`), and every
catalog read — the table lookup, the gravestone lookup, the storage-adoption
guard's walk by URI — is answered from that overlay plus **one** catalog tree
opened and refreshed once for the whole apply. At `endSchemaBatch` each manager
re-merges every pending live record with the latest committed one (so an index a
sibling node added meanwhile is unioned in, exactly as the unbatched write path
does at every write) and flushes the whole set in **one** catalog commit. A
manager nothing wrote through does no I/O at all, and an apply whose tables all
belong to another module touches the transactor zero times.

For a cold apply of `T` tables and `I` indexes over empty tables this takes the
catalog from `T + I` commits and a quadratic number of catalog reads (each
`CREATE TABLE` walked the growing catalog) to one commit and one open. Index
trees ride the same batch (`backfillIndexTrees` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts`). A new index
over an **empty** table leaves its invented tree unwritten, exactly as
`CREATE TABLE` leaves the table's own tree: a later open invents the same empty
tree, and the first write rides the next DML commit. So the whole cold apply is
**one** commit on the legacy commit path, however many indexes it declares. A
new index over a **populated** table has its tree deferred and landed at
`endSchemaBatch` *before* the catalog commit that lists it.
`packages/quereus-plugin-optimystic/test/cold-apply-cost.spec.ts` pins the
figures at two scales;
`packages/quereus-plugin-optimystic/test/schema-batch.spec.ts` pins the
semantics below.

**The batch is a write-coalescing buffer, not a transaction.** It commits what
the overlay holds on **both** success and error — a deliberate deviation from
the upstream hook doc, which says to discard the overlay on error. Since Quereus
4.20 an apply that fails part-way is normally **unwound** by the engine before
`endSchemaBatch` fires: each landed step's undo DDL (`drop table` for a
`create table`, `drop index if exists` for a `create index`) runs through the
module's ordinary hooks, inside the batch, and the engine checks its catalog
against the pre-apply state before rethrowing the step's own error. The overlay
then holds the restored state — a create followed by its own gravestone, an
index subtracted again — and committing it lands exactly that (one commit; the
create-then-gravestone pair is not elided). The exception is a step the differ
marks irreversible (`drop table`, which discards rows): it poisons the undo
journal before it runs, nothing is unwound, the apply reports the schema as
partially migrated, and the engine keeps the steps that landed. Committing on
error puts the plugin on the right side of the review `NOTE:` on
`endSchemaBatch` in `@quereus/quereus/src/vtab/module.ts`, which warns that a
module which *discards* its overlay would rewind a substrate the catalog still
describes as migrated: partial or restored, the overlay and the engine's catalog
agree by construction. Discarding would instead leave a table the engine still
lists (the partial case), or one it has dropped (the restored case, whose
gravestone is discarded along with its create), cached in the module as an
initialized instance with no matching record, so the next process hydrates
something else. Each `create`, `createIndex`, `dropIndex` and `destroy` runs
under a **per-statement checkpoint** (`underBatchCheckpoint` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts`): a throw withdraws
exactly that statement's catalog writes, so a `CREATE TABLE` the storage-adoption
guard refuses — or one that fails later in initialization, after its schema
already reached the overlay — leaves no record for the unwind to take back and
none for the commit to persist.

**`DROP INDEX` subtracts by name.** The catalog's ordinary write path unions the
incoming index list with the persisted one at write time, so an index a sibling
added meanwhile survives — which means it cannot express a removal: a record
merely written without an index is unioned straight back. `removeIndex` in
`packages/quereus-plugin-optimystic/src/schema/schema-manager.ts` instead reads
the latest record and writes it back without the index, keeping the index's
description under the record's `orphanedIndexes` because the drop leaves the
tree at `<uri>/index/<name>` in storage (nothing in the plugin deletes a
collection; the adoption guard of a later `CREATE INDEX` of that name reads the
description). Inside a batch the subtraction is staged into the overlay and
named to it (`excludeIndexAtCommit` in
`packages/quereus-plugin-optimystic/src/schema/catalog-batch.ts`), so the
end-of-batch re-merge against the latest committed record leaves the dropped
index out. The unwind of a `CREATE INDEX` is this path: `dropIndex` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts` also withdraws the
index's populated tree from the batch's deferred flush, so an unwound index
lands neither in the record nor as an unlisted tree. The live table instance
stops maintaining the index at the same time (its tree leaves the
`IndexManager` and the transaction bridge), so no later DML writes into a tree
nothing lists.

**End-commit failure.** If the one catalog commit itself fails, `endSchemaBatch`
throws. When there was a loop error the engine logs and swallows that, having
normally already unwound the apply. With no loop error it is a **refusal**, and
since Quereus 4.25 a refusal fails the apply: the engine opens a second
`beginSchemaBatch`/`endSchemaBatch` pair, runs the undo DDL inside it through the
module's ordinary hooks, and rethrows the refusal, so a retry re-sends the DDL. A
refusal means nothing of that manager's batch reached the catalog, so the undo DDL
arrives for changes the store never received, and the hooks accept it: dropping a
table with no record stages a gravestone, an index subtraction finds nothing to
subtract, and a catalog-only undo finds the record already agreeing. Changes this
machine adopted from another machine's commit, tag changes included, stay off the
record in the second batch too (`adoptedByRefusedBatch` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts`). If the second
commit also fails, the engine tolerates it, since the store still holds the
pre-apply state.

A refused commit leaves each table it wrote owing its record, because after a
data-destroying step nothing is unwound and nothing else would ever save those
changes. `beginSchemaBatch` forgives that for the length of the next batch: the
undo DDL's first touch of such a table would otherwise write this machine's
description, which can be older than the record, into the overlay that batch
commits. When a batch ends, `settleOwedRecords` (same file) compares each such
table's entry in the engine's catalog with its entry when the apply began. The
same description means the apply was taken back, so nothing is owed. A different
one means the engine kept something the record lacks, so the table still owes it.
A second refusal, and a failed step unwound inside a batch whose commit is then
refused, are settled by the same comparison. A table that has written its record
since the refusal owes nothing, and the next batch leaves it out.

With tables over more than one transactor there is one `SchemaManager` each, so
one can have committed when a later one refuses. The undo DDL takes the first back
in the second batch, unless its second commit fails too, which leaves it holding
the migration under a restored engine catalog with only a log line
(`feat-cross-collection-atomic-commit`, backlog).

A step marked irreversible poisons the journal and nothing is unwound, so the
tables created or given an index inside the batch stay in the engine's catalog,
cached as initialized, but unpersisted. The module marks each of them unpersisted
(`markSchemaUnpersisted` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts`); its next touch
re-runs initialization and writes the schema —
including the indexes it maintains, refreshed from its `IndexManager`, since
Quereus's `CREATE INDEX` replaces the engine's `TableSchema` rather than
mutating the copy the table holds. Nothing was cached for those tables (a batch
seeds the schema cache only after its commit lands), so no stale hit masks the
gap. A table the batch changed with no instance in this process is remembered by
key, and the instance its next touch builds writes the schema the same way. On a
machine that hydrated before another machine's change, that write puts its older
description over the record (the `NOTE:` at `settleOwedRecords`). A table
**dropped** inside the batch — by the plan, or by the unwind of its
own create — has no instance left to heal anything: its gravestone is lost with
the commit and the catalog keeps its live record past the DROP, so the next
hydrate resurrects it and a later CREATE over the same URI is not checked
against it — the same failure direction as the unbatched, best-effort drop, and
the failure log names those tables. A
`DROP INDEX` inside the batch is lost the same way: its subtraction never
reaches the record, the table instance's next touch re-persists its schema
through the write-time union — which puts the index the record still lists
back under the instance's maintenance — and the next hydrate lists it again,
while the engine's catalog no longer does.

**Index-tree failure.** A deferred index tree that fails to land cancels its
manager's catalog commit. Trees first, catalog second is what guarantees that
no record ever lists an index over missing entries; the opposite order (the
unbatched one) lets the planner seek through an index whose entries never
landed, which returns silently wrong results. What the failed tree did receive
is harmless: a later `CREATE INDEX` of the same name adopts it and re-stages
every row. It is a refusal like any other, so the engine normally unwinds the
index and a retry builds it. After a data-destroying step the engine keeps it
instead, and the tables are recovered as above, except that an index whose tree
did not land is withheld from the re-persist. In the running process a read
routed through that index then refuses loudly (`assertIndexMaintained`) until
the index is dropped and re-created (`DROP INDEX`, then `CREATE INDEX`). The
engine still lists it, so a re-apply plans nothing and a bare `CREATE INDEX` is
refused as a duplicate. A fresh `Database`'s `apply schema` rebuilds it too.

**A primary-key change in `apply schema` is refused.** Quereus 4.25 refuses a
primary-key rebuild inside an apply while any registered module defines
`endSchemaBatch`, and this one does, so it applies to every table in a `Database`
with this plugin registered, whichever module owns the table. Run `alter table …
alter primary key (…)` alone in autocommit, then re-apply; on an Optimystic table
that statement is itself refused, since the module cannot re-key in place.

**What the batch does not change.**

- **Direct DDL outside `apply schema`** commits per statement exactly as before,
  including the flush of an invented index tree on an empty table; the hooks
  never fire.
- **Seed data** (`apply schema … with seed`) runs after `endSchemaBatch` as
  ordinary DML, outside the batch.
- **Session mode**: the catalog tree still syncs directly; it is not carried by
  the `TransactionCoordinator`. The apply's own coordinator transaction still
  commits every new table's and index's invented tree when it ends, one commit
  apiece, so a session-mode cold apply costs `1 + T + I` commits
  (`feat-session-mode-apply-schema-tree-commits`, backlog).
- **One cross-collection atomic commit**: the catalog and each data or index
  tree remain separate commits (`feat-cross-collection-atomic-commit`, backlog).
- **Staleness for the length of the apply**: a sibling's catalog write during
  the batch is not seen until the end-of-batch re-merge, which matches the
  cached-read contract of `SchemaManager.getSchema`. A committed read running
  outside the lock can see a pending, not-yet-committed record; the engine's
  in-memory catalog already exposes those tables to the same readers.

## Secrets and the replicated statement record

**Short answer:** passing a private key to `sign(data, key)` — as a literal or a bound
parameter — is **safe** with respect to replication. The thing to avoid is **storing a
raw private key as a column value**.

### Why function arguments are not replicated

When Quereus records a DML statement for the distributed transaction log, it does **not**
capture the source SQL text. Instead, the engine **rebuilds** the statement from the
already-evaluated row values after the DML executor runs each row (see
`buildInsertStatement` / `buildUpdateStatement` / `buildDeleteStatement` in
`@quereus/quereus/src/util/mutation-statement.ts`, called from
`@quereus/quereus/src/runtime/emit/dml-executor.ts`).

The plugin asks the engine for that rebuild only while a session-mode transaction is open,
or while none is and session mode is configured, since only a session replicates it
(`TransactionBridge.recordsStatements` in
`packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`, read by the
vtab's `wantStatements` before every row). A legacy-mode commit pends bare transforms, so
its statements were never read, and building them spelled every blob out in hex, two
characters per byte: about an eighth of the CPU of a commit of eight 256 KiB blobs.

A function's arguments are evaluated and discarded before the rebuild. So a statement
like:

```sql
INSERT INTO signatures (id, sig) VALUES (1, sign(digest(data), '<privkey>'))
```

is recorded as:

```sql
INSERT INTO signatures (id, sig) VALUES (1, '<the signature>')
```

Peers re-execute that rebuilt form. They never see `sign()` or its key argument.
**Literal-vs-bound is irrelevant** — a bound parameter that becomes a function argument
is equally invisible in the record.

### The real exposure boundary

The **only** value that lands in the replicated record is one that becomes a **persisted
column value**. So:

- `INSERT INTO keys (id, priv) VALUES (1, '<privkey>')` — replicated verbatim. Any
  replicated store must replicate every column value; there is nothing the replication
  layer can do about this.
- `INSERT INTO signatures (id, sig) VALUES (1, sign(data, '<privkey>'))` — the key is
  NOT replicated; only the signature (the column value) is.

**Do not store raw private-key material as a column in an optimystic-backed table.**
Sign or derive and store only the public result (the signature, a commitment, or a
public key).

This model is pinned by a regression test in
`packages/quereus-plugin-optimystic/test/statement-secret-arg-redaction.spec.ts`. The
tripwire at `TransactionBridge.addStatement` in
`packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts` explains the
mechanism for future readers who land at the recording site.

## Which lane a transaction takes

Every write carries a **lane** (`Lane` in `packages/db-core/src/lane/lane.ts`; the carriers are in [internals.md §Every Write Carries a Lane](internals.md#every-write-carries-a-lane)): `serializable`, the cohort must agree before the write commits and the revision order decides every conflict, or `convergent`, one machine may commit the write alone and merge it into other machines' concurrent writes later, because the invariants the write is responsible for survive a merge. A SQL transaction's lane is decided by the Quereus plugin, per statement, from the statement's write description (Quereus's `TableWrite`) and the table's declarations, and the transaction takes the stricter lane over its statements. Nothing admits or merges by the lane yet; this section records the classification and what a validating member checks of it.

**Two declarations.** A table opts in with `with tags ("optimystic.profile" = 'replay-permitted')`. The only other value is `'strong'`, which is also what an absent tag means, so every table that declares nothing behaves exactly as before: the default is `strong` because defaulting to `replay-permitted` would silently change what every application gets. The profile is the application's **ceiling**: a `strong` table's writes are `serializable` whatever the statement looks like. A column declares `"optimystic.merge" = 'last-writer-wins'` to say two concurrent assignments of it merge by the later HLC winning — the only merge kind defined so far; the merge itself is the replay stage's, here it decides the lane. Any other value of either tag is read as absent and logged once (`optimystic:profile-tag-ignored`, `optimystic:merge-tag-ignored`), never refused, since Quereus applies a tag to its own catalog before the plugin hears of it. Both tags are part of the schema hash already (the `sql` column of `schema()` renders every `with tags` clause), so two machines whose declarations differ fail the validator's schema check before any lane is compared.

**Two layers**, because the two parties that compute the rule see different inputs. A member re-executes statements rebuilt from evaluated row values, so a key the writer computed with `StampId()` reaches it as a literal and `set n = n + 1` as `set n = <value>`: provenance and read-dependence are the writer's alone.

- **The ceiling** (`laneCeilingOf` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/lane.ts`) is what the catalog and the statement's shape decide, the same on every machine with the same schema hash. It is `serializable` when the table's profile is not `replay-permitted`; when the write is subject to a constraint other rows can make pass or fail — a `unique`, `foreign-key-child`, `foreign-key-parent` or `assertion` constraint, a cross-row `check`, or `primary-key` on anything but an INSERT (an UPDATE that assigns a key column moves the row); when an UPDATE chose its rows by anything but an equality on the primary key — a predicate on other columns, or on a UNIQUE key, since which row a unique value names is another writer's to change (which rows it touches is itself a read of other writers' state); for every DELETE (no tombstone merge is declared yet); when an UPDATE assigns a column with no merge declared; and for an upsert with a `do update` clause (a second write the rule would have to judge). Otherwise `convergent`.
- **The lane** (`laneOf`, same file) is the ceiling narrowed by what only the writer sees: the write must not depend on a read — the description lists none, and the statement is self-independent (`set n = n + 1` reads `n`; a volatile `now()` is fine, a last-writer-wins value like any other) — and an INSERT's key must not be able to collide: the table is content-keyed (`optimystic.content_key`, the same content is the same row), or a key column is fresh, labelled so by the description (`StampId()`, `hex(randomblob(16))`) or tagged `optimystic.fresh`. One fresh column makes a composite key unique, the rule the offline outlook already applies.

A write the engine hands no description for (a foreign-key cascade's child write) is `serializable`, and so is any transaction containing one; the parent statement's `foreign-key-parent` constraint says the same at the ceiling. A transaction's lane is the stricter over its statements, so one spanning a `strong` table and a `replay-permitted` one is `serializable`, as is a read-only transaction and one whose only writes staged no row. The plugin records each statement's lane once, beside the statement's other facts, discards it with the statement on a savepoint rollback, folds it once at commit (`TransactionBridge.openLane` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`) and hands the one answer to whichever commit route runs — the session's commit, the legacy batch's transaction, each flush of the per-tree sweep, or the offline queue's entry — so the four cannot disagree.

**On idempotence**, the mistake a reader makes first: setting a column to a value is idempotent and still needs the tie-break the merge tag declares, since two machines setting it to different values must agree on one; an increment is not idempotent and would merge fine, and is `serializable` here only because the writer-only clause cannot see that the read it depends on is one a counter merge absorbs. A `'counter'` merge kind is the natural second arm; a tombstone merge for deletes is the first arm to add once a replay-mode application needs deletes to merge. Both are `NOTE:`s at the rule. Index trees are stamped with the transaction's lane alongside the main tree; how an index tree's entries merge under last-writer-wins is the replay stage's question.

**A declaration changed while entries are queued** reclassifies nothing: a queued entry keeps the lane it was classified with, which was true of its statements when the application made them and is journaled with the entry, and the next transaction is classified under the new declarations. The change cannot be refused the way a storage-shape change is (`OfflineMode.assertNoQueuedEntries`), since Quereus applies it before the plugin hears of it; the plugin logs `offline:profile-changed-with-entries-queued` naming the transactions. No hazard follows while nothing admits by lane: the replay stage reads an entry's lane under the table's profile at merge time, and a `strong` table never merges whatever an entry says.

### What a member verifies

**The classification is the writer's engine's, validated by peers, never inferred by a member.** A member that validates a pend (`TransactionValidator.validate`, right after its schema-hash check) and disagrees with a `convergent` claim refuses the pend with a reject marked as a validity judgement (`Lane mismatch: transaction claims convergent, this node computes serializable`) rather than reclassifying it, under the marker rules of the other validity refusals ([internals.md §Key Invariants](internals.md#key-invariants)). Only a `convergent` claim is checked, since `serializable` is always acceptable. `QuereusEngine.laneCeiling` in `packages/quereus-plugin-optimystic/src/transaction/quereus-engine.ts` prepares each replicated statement against the member's own catalog, reads its write description (Quereus's `Statement.getWriteScope`), judges each write site with `replicatedCeilingOf` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/lane.ts`, and takes the stricter lane over them. A statement with no write site contributes nothing; a table the catalog cannot find is `serializable`.

**The member judges the statement it holds, which is not the one the writer ran.** The replicated statements are rebuilt by Quereus from the row (`buildInsertStatement`, `buildUpdateStatement` and `buildDeleteStatement` in `@quereus/quereus/src/util/mutation-statement.ts`), so `replicatedCeilingOf` answers `serializable` only where every statement the writer could have run to produce the rebuilt one has a `serializable` ceiling — which is what keeps an honest writer from ever being refused:

- **An INSERT** is rebuilt with every column, which its write description lists anyway, and is subject to the same constraints; only the disposition is lost, and an upsert's `do update` already made the writer's ceiling `serializable`. The full ceiling, `laneCeilingOf`, applies.
- **A DELETE** is `serializable` either way, so a `convergent` transaction holding one is refused.
- **An UPDATE** is rebuilt to assign every column, the key included, selected by the row's old key: `update t set Title = 'b' where Id = 'k'` reaches the member as `update t set Id = 'k', Title = 'b', name = 'x' where Id = 'k'`. Read with `laneCeilingOf`, the assigned key column and the untagged `name` would make every honest `convergent` UPDATE look `serializable`. Which columns the writer assigned is not in the rebuilt statement, and neither are the `unique`, foreign-key and `check` constraints Quereus lists only for assigned columns, so the member checks only what survives: the table's profile, that the selection is by the primary key, that no assertion depends on the table (Quereus lists an assertion for every write to a table it depends on, whatever the write assigns), and that the table declares a merge on at least one column outside its key (an UPDATE assigns at least one column, so on a table with none every UPDATE is `serializable`).

What the check cannot catch is anything only the writer saw: a key's provenance (`StampId()` reaches the member as a literal), a value the write read (`set n = n + 1` reaches it as `set n = <value>`), and which columns an UPDATE assigned — so a writer that claims `convergent` for an UPDATE of an untagged column, of a UNIQUE or foreign-key column, or of one a cross-row CHECK covers, or for one that moves the row's key, passes too. The replay stage's guards are what catch those, at merge time. A member whose catalog is behind fails the schema-hash step first and never reaches this one. A member on a build without the method accepts the claim unchecked, as it accepts everything else about the lane.

A bare `Collection.sync` carries no validation payload and no statements, so a member has nothing to check its lane against: the entry's lane, the collection's own declaration (`CollectionInitOptions.merge`), is taken at face value, and the collection-level declaration is the only authority for that shape. The pend check's `unvalidatablePendPolicy` decides whether such a pend is admitted at all (internals.md, *A node that can re-check a transaction never skips the check silently*).

No deployment validates at pend yet (see §7 below), so this check runs only where a validator is wired by hand.

**A member also checks whether it has room, and that is the last thing it checks.** A member whose storage has filled the space its operator gave it answers a pend with an `out-of-space` vote rather than approving and discovering the problem when its disk fails the write. The order matters: expiry, membership, a stale revision, a slot hold, a rival's reservation and the transaction re-check above all run first, so the refusal for want of space is only ever the answer for a pend the member would otherwise have *approved*. Reading and re-executing a transaction costs no storage, and a pend that is genuinely invalid or genuinely expired must still get the permanent, structured answer that tells its writer not to retry it — a transient "I am full" in its place would send that writer round a loop against content no honest member will ever accept. The check reads the node's last storage-pressure sample and never scans the disk: a promise round is on the inbound path of a consensus round, and a directory walk inside it would cost the member its vote to a timeout. A node that cannot measure its own storage refuses nothing. The vote is transient and counted apart from approvals and rejections, like `conflict` and `held`; the writer's answer is a typed `OutOfSpaceFailure` naming the refusing members, which no write path retries. See [correctness.md Theorem 1 Case 2](correctness.md#theorem-1-consensus-safety-no-conflicting-commits) for the vote's place among the refusals and why a full block cohort is answered rather than re-placed.

Nothing on the commit path checks space. A member that approved a pend honours its commit whatever its space has done since: the refusal is at the gate or nowhere, and the headroom between the refusal threshold and the node's allotment is sized for exactly the pends it has already approved.

## Terminology

To support multi-collection transactions, we introduce a clear hierarchy:

- **Operation**: A mutation to a single block (lowest level)
- **Action**: A logical mutation to a single collection, resulting in one or more operations
- **Transaction**: A logical mutation spanning multiple collections, resulting in one or more actions per collection

### Transaction Identity

Transactions have two distinct identifiers:

- **Transaction Stamp ID** (`stamp.id`): Created at transaction BEGIN, remains stable throughout the transaction lifecycle. This is a hash of the six stamp fields (peer ID, timestamp, schema hash, engine ID, expiration, nonce), computed by `computeStampId`. Exposed to users via `StampId()` UDF. A validating node re-derives this hash and rejects the transaction (`Tampered transaction stamp`) if `stamp.id` does not match the fields — so a captured signed transaction cannot have a stamp field (e.g. `expiration`) mutated while holding `stamp.id`/`signature` constant.
- **Transaction ID** (`transaction.id`): Computed at COMMIT as a hash of the stamp.id + statements + reads + hlc + lane. This is the final, immutable transaction identity used in logs and block references.

## Current Architecture (Single-Collection)

Currently, transactions are scoped to a single collection:

1. **Client** executes logical actions (e.g., `tree.replace()`)
2. **Actions** translate to block operations
3. **Pend Phase**: Client sends block operations to all affected block clusters
4. **Commit Phase**: Client commits to the collection's log tail cluster
5. **Propagate Phase**: Client propagates commit to remaining block clusters
6. **Checkpoint Phase**: Client appends checkpoint to log

**Key Point**: The collection's log tail cluster achieves consensus and orders the action. Each collection has a **critical block** (the log tail) whose managing cluster determines whether the action advances.

### Problem: Multi-Collection Operations

Many logical operations affect multiple collections:
- **SQL DML**: A single INSERT/UPDATE/DELETE may update main table + multiple indexes
- **Constraint validation**: Requires validating against current state
- **Atomic-intent semantics**: all collections should commit together — delivered as atomicity of intent with reported partial landings, not literal all-or-nothing (see [correctness.md](correctness.md) Theorem 3)

Additionally, for SQL validation:
- Cluster participants need to validate SQL semantics (constraints, collations, triggers)
- Validation requires re-executing the transaction with the same engine and schema

## Architecture

### Core Principles

1. **Coordinator-centric API**: TransactionCoordinator is the ONLY interface for all mutations (single or multi-collection). Its `commit` commits whatever its collections have staged; its `commitEntry` commits one queued entry's slice of several collections for the offline-sync queue (see [offline-sync.md §One entry, one network transaction](offline-sync.md#one-entry-one-network-transaction))
2. **Immediate local execution**: Actions are executed immediately through collections to update local snapshots
3. **Transaction session orchestration**: TransactionSession coordinates multi-collection commits
4. **Snapshot isolation**: Collections maintain local trackers that reflect pending changes before network commit
5. **Transactions span collections**: A transaction captures a logical mutation that may affect multiple collections
6. **Pluggable execution engines**: The transaction 'statements' payload is engine-specific (SQL for Quereus, actions for testing, etc.)
7. **Critical cluster consensus**: All log tail clusters (critical blocks) must participate in consensus
8. **Deterministic replay**: Validators re-execute the transaction statements and verify the resulting block operations match
9. **Actions with return values**: Actions can return results (for reads, queries, etc.)
10. **Collection-specific operations**: Collections define their own action types (Tree has scan, Diary has append, etc.)

### Transaction Structure

```typescript
// Transaction Stamp: Created at BEGIN, stable throughout transaction
type TransactionStamp = {
  peerId: string;           // Who initiated the transaction
  timestamp: number;        // When transaction started (milliseconds)
  schemaHash: string;       // Hash of schema version(s) for validation
  engineId: string;         // Which engine (e.g., 'quereus@0.5.3')
  expiration: number;       // Absolute ms epoch after which transaction is invalid (timestamp + ttlMs)
  nonce: string;            // Random per-transaction nonce (anti-replay for read-free txs)
  id: string;               // Stamp ID (hash of all fields above) - stable throughout transaction
};

// Transaction: Finalized at COMMIT
type Transaction = {
  // The transaction stamp (contains stable stamp.id)
  stamp: TransactionStamp;

  // Engine-specific statements (for replay/validation)
  statements: string[];  // Array of statements - for Quereus: SQL statements; for ActionsEngine: JSON-encoded actions

  // Read dependencies for optimistic concurrency control
  reads: ReadDependency[];

  // Hybrid logical clock value, minted at COMMIT after the read set is final (see crdt-sync.md
  // §Migration Path, Stage 1). On the transaction rather than the stamp because the stamp is fixed at
  // BEGIN, before any read, and an HLC minted then could sit below one a later read observed. Stamped
  // on every participant's log entry; observational today (the revision stays the order).
  hlc: Hlc;

  // The transaction's lane: `serializable` (the cohort must agree; the revision order decides every
  // conflict) or `convergent` (may be committed alone and merged later). One lane for every participant,
  // the stricter of its parts, decided by the caller before the transaction is built (crdt-sync.md
  // §Stage 5). Folded into the id and the client signature; nothing admits by it yet.
  lane: Lane;

  // Transaction identifier used in logs (hash of stamp.id + statements + reads + hlc + lane)
  id: string;
};

type ReadDependency = {
  blockId: BlockId;
  revision: number;  // Expected revision
};

// Actions reference the transaction stamp ID they came from
type Action<T> = {
  type: ActionType;
  data: T;
  transaction: string;  // stamp.id
};

// Action handlers can return values (for reads, queries, etc.)
type ActionHandler<T, TResult = void> = (
  action: Action<T>,
  store: BlockStore<IBlock>
) => Promise<TResult>;
```

### Transaction Execution Flow

The transaction system separates **statement execution** (handled by engines) from **transaction coordination** (handled by the coordinator).

#### Architecture Layers

1. **Transaction Engine** (e.g., QuereusEngine, ActionsEngine)
   - Takes coordinator as constructor argument
   - Receives statements from user code
   - Translates statements into actions
   - Calls `coordinator.applyActions(actions, stampId)` to execute immediately

2. **Transaction Coordinator**
   - Applies actions to collections (creates collections if needed)
   - Actions are immediately executed, updating local snapshots (snapshot isolation)
   - Orchestrates GATHER/PEND/COMMIT/CANCEL phases across collections
   - Does NOT re-execute actions during commit (already applied)

3. **Transaction Session**
   - Stateful session manager for incremental transaction building
   - Accumulates statements as they arrive
   - On commit: compiles statements → Transaction, calls coordinator.commit()

#### Flow Example (Quereus SQL)

```
┌─────────────────────────────────────────────────────────────┐
│                    Quereus Module                           │
│  1. Receive SQL statement from Quereus engine               │
│  2. Determine affected collections from mutation request    │
│  3. Log statement to session (create session if needed)     │
│  4. Translate statement → actions                           │
│  5. Call coordinator.applyActions(actions, stampId)         │
│     • Coordinator creates collections if needed             │
│     • Actions executed immediately (snapshot isolation)     │
│     • Actions recorded in trackers (pending state)          │
│  6. More statements...                                      │
│  7. Call session.commit()                                   │
└─────────────────┬───────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────────────────────────┐
│              Transaction Coordinator (db-core)              │
│                                                             │
│  Coordinator receives commit request with:                  │
│    • Transaction (stampId + statements + reads)             │
│    • Actions already applied to collections (in trackers)   │
│                                                             │
│  Phase 1: GATHER (only if multiple collections affected)    │
│    • Identify all affected collections                      │
│    • Identify critical block (log tail) for each collection │
│    • Query each critical cluster for participant nominees   │
│    • Merge nominees into supercluster list                  │
│    • Nodes spot-check nominees from other neighborhoods     │
│    • Skip this phase if only one collection affected        │
│                                                             │
│  Phase 2: PEND                                              │
│    • Collect all operations from collection trackers        │
│    • Compute hash of ALL operations (across all blocks)     │
│    • Send to all affected block clusters:                   │
│      - Full Transaction (for replay/validation)             │
│      - Operations hash (single hash for entire transaction) │
│      - Which blocks this peer should coordinate + revisions │
│      - Supercluster nominee list (if multi-collection)      │
│    • Each cluster validates (see below)                     │
│                                                             │
│  Phase 3: COMMIT                                            │
│    • Declare each block's post-commit content digest        │
│      (blockDigests; see repository.md)                      │
│    • Send commit to all critical clusters (log tails)       │
│    • Each critical cluster achieves consensus               │
│    • All must succeed for transaction to proceed            │
│    • Transaction logged by CID (not actions)                │
│                                                             │
│  Phase 4: PROPAGATE (managed by clusters)                   │
│    • Clusters finalize their local changes                  │
│    • Client doesn't manage this phase                       │
│                                                             │
│  Phase 5: CHECKPOINT (managed by clusters)                  │
│    • Clusters append to their collection's log              │
│    • Log entry references Transaction CID                   │
│    • Full Transaction stored (statements + reads)           │
│    • Client doesn't manage this phase                       │
│                                                             │
└─────────────────┬───────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────────────────────────┐
│              Cluster Participants (Validators)              │
│                                                             │
│  During PEND Phase:                                         │
│    1. Receive Transaction + operations hash + block list    │
│    2. Verify stamp.engineId matches local engine            │
│    3. Verify stamp.schemaHash matches local schema          │
│    4. Verify read dependencies (no stale reads)             │
│    5. Re-execute transaction.statements through engine      │
│       • Engine translates statements → actions              │
│       • Actions applied to local collections (temp state)   │
│       • Operations collected from trackers                  │
│    6. Compute hash of ALL operations (entire transaction)   │
│    7. Compare with sender's operations hash                 │
│    8. If match → PEND the blocks this peer coordinates      │
│    9. If mismatch → Reject (Byzantine fault or bug)         │
│                                                             │
│  During COMMIT Phase (critical clusters only):              │
│    1. Achieve consensus with other critical clusters        │
│    2. Commit to log if consensus reached                    │
│    3. Log entry contains Transaction (by CID)               │
│                                                             │
│  During PROPAGATE Phase (cluster-managed):                  │
│    1. Finalize local block changes                          │
│    2. Make changes visible                                  │
│                                                             │
│  During CHECKPOINT Phase (cluster-managed):                 │
│    1. Append Transaction to collection log                  │
│    2. Transaction referenced by CID                         │
│    3. Full Transaction stored for future replay             │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## The GATHER Phase: Critical Cluster Coordination

The GATHER phase is the key innovation for multi-collection transactions. It solves the problem: **How do we achieve consensus across multiple collections, each with its own log tail cluster?**

### The Problem

In single-collection transactions:
- One collection → one log tail → one critical cluster
- That cluster achieves consensus and orders the transaction
- Simple and scalable

In multi-collection transactions:
- Multiple collections → multiple log tails → multiple critical clusters
- All critical clusters must agree for atomicity
- But clusters may be in different network neighborhoods
- Clusters may not know about each other's participants

### The Solution: Temporary Supercluster

The GATHER phase creates a temporary supercluster for consensus (only when multiple collections are affected):

1. **Check Collection Count**: If only one collection affected, skip GATHER and use normal single-collection consensus

2. **Identify Critical Clusters**: For each affected collection, identify the cluster managing its log tail block

3. **Query Nominees**: Ask each critical cluster: "Who are your nominated participants for consensus?"

4. **Merge Nominees**: Combine all nominee lists into a supercluster nominee list

5. **Spot-Check Reasonableness**: Nodes validate nominees from other neighborhoods using available routing data

6. **Use for Consensus**: The supercluster nominee list is used for PEND/COMMIT phases

### Why This Works

- **No Persistent Structure**: Supercluster exists only for this transaction
- **Leverages Existing Clusters**: Each critical cluster nominates based on its local knowledge
- **Spot-Checking**: Nodes can validate nominees they don't know using routing heuristics
- **Scalable**: No global coordinator or bottleneck
- **Atomic-intent**: all critical clusters pend the same transaction id before any commits; a permanent stale loss on one collection's COMMIT is still reported as a partial landing (see [correctness.md](correctness.md) Theorem 3)

### Example

Transaction affects 3 collections (main table + 2 indexes):

```
Collection A (main table)
  └─ Log tail block: 0xABCD
      └─ Critical cluster: {peer1, peer2, peer3}

Collection B (index 1)
  └─ Log tail block: 0x1234
      └─ Critical cluster: {peer4, peer5, peer6}

Collection C (index 2)
  └─ Log tail block: 0x5678
      └─ Critical cluster: {peer7, peer8, peer9}

GATHER Phase:
  Query 0xABCD cluster → nominees: {peer1, peer2, peer3}
  Query 0x1234 cluster → nominees: {peer4, peer5, peer6}
  Query 0x5678 cluster → nominees: {peer7, peer8, peer9}

  Supercluster: {peer1, peer2, peer3, peer4, peer5, peer6, peer7, peer8, peer9}

COMMIT Phase:
  All 9 peers must achieve consensus
  Transaction commits only if all critical clusters agree
```

## Client Synchronization

The client side of a transaction is inherently optimistic: it mutates a local snapshot immediately, ships the result to the network, and retries on rejection. This section describes the local lifecycle — what blocks the client holds, how it reads them, and how it recovers from staleness. The coordinator-centric flow above assumes these mechanics are in place.

### Block mirroring

A client maintains a synchronized local copy of every block it touches during a transaction:

1. **Header block first.** The first read for a collection fetches its header block, which points to the log tail.
2. **Tail block second.** Reading the log tail yields the current revision and any uncheckpointed transaction IDs.
3. **Other blocks as needed.** With the revision and outstanding action IDs in hand, subsequent reads see the current state — including pending-but-uncommitted transactions relevant to the client.

All reads pass through a `Tracker` that layers local changes on top of fetched blocks. Modifications are applied to **copies**, not to the cached originals — this preserves the pre-change state so it can be replayed if a sync is needed. Every read is captured as a `ReadDependency` (`blockId`, `revision`) and carried with the transaction for later validation.

### When to sync

A client must re-synchronize before committing in two cases:

- **Stale cache.** If significant time has passed since blocks were loaded, a sync ensures the transaction is not submitted against an obsolete revision.
- **Post-rejection.** When PEND or COMMIT fails because of stale reads or a concurrent conflict, the client must incorporate the winning transaction before retrying.

A pre-PEND sync — sometimes called the *Phase 0* optimization — is optional but avoids wasting a round-trip on a transaction that will obviously be rejected. It is particularly worthwhile after long idle periods or when the client has reason to suspect the cache is behind.

### How to sync

1. **Pull new log entries.** Read each affected collection's log tail forward from the client's last known revision.
2. **Replay new transactions locally.** Starting from the unmodified cached blocks, apply the fetched log entries in order. Capture the resulting changes in fresh block copies — these represent "the world as of now," independent of the client's own pending actions.
3. **Detect conflicts.** Compare incoming actions against the client's pending actions under the collection's merge declaration (`CollectionInitOptions.merge`). A convergent action is offered the declaration's `filterConflict` hook, the convergent lane's conflict rule, which drops, merges or preserves it; a serializable action is preserved as-is, its guards re-deciding on replay.
4. **Replay local actions on top.** Re-apply the surviving local actions to the updated blocks, producing a new set of transforms against current revisions.
5. **Retry PEND.** Submit the newly computed transforms.

The net effect is a client-side optimistic concurrency loop: the collection acts as a local working copy, the network is the source of truth, and conflicts are reconciled through deterministic replay plus the collection's merge declaration. The in-process data flow (Tracker / CacheSource / TransactorSource) that implements this is summarized in [internals.md](internals.md#data-flow); the `Collection.updateAndSync()` entry point drives the whole loop.

## Read Consistency and Staleness

Reads in Optimystic are served optimistically: a node that holds a block's local copy will serve it without necessarily being the formally-responsible node for that block in the DHT, and without necessarily re-verifying against the cluster on every access. Two mechanisms can cause a read to return data that is behind the cluster's latest committed state.

### Non-responsible reads (soft serves)

If this node is not the designated responsible node for a block, it still serves the read rather than failing — graceful degradation that avoids hard availability failures when the responsible node is temporarily unreachable. No error is surfaced to the caller; only an internal `proximity:get-warning` log line is emitted. The returned data is internally consistent — a revision the cluster really committed — but it is not verified against the block id (ids are random, not content hashes, so there is nothing to check bytes against), and it may not be the latest revision committed by the cluster.

### Lazy read-repair window

In the default `lazy` read-repair mode, a locally-present block is not re-verified against the cluster until the local copy is older than `readRepairWindowMs` (default: **10 000 ms**). Within that window a read is served from local state without consulting peers. The read that finds the window expired is served from local state too: it starts the consult and returns at once, and the consult runs behind it (`startHeldBlockConsult` in `packages/db-p2p/src/repo/coordinator-repo.ts`), so no read of a block this node holds waits on a cohort peer that is connected but not answering, or whose dial hangs rather than being refused (GitHub #25 and #34, where such a peer cost every expiring read its whole per-peer budget — about 7 s on a relayed link, and 14 s for the two sequential reads that open a table catalog). What the consult learns — a repair by promotion or acquisition, the window's stamp, the doubt memo behind `unconfirmedAheadRev` (§ Unconfirmable reads), the `cohort-too-small` arming, a deadlock report — is seen by the next read of the block. A watcher does not have to poll for it: a repair that lands content emits the collection's change event (`StorageRepo.saveReplicatedBlock` for an acquisition, `emitPromotions` for a read-driven promotion), the same event the Quereus virtual table turns into `notifyExternalChange`. Three consults still block the read that asked for them, because that read's answer depends on what the cohort says: a block this node does not hold (below), whose absence verdict is the consult's; a held block whose read carries a floor above it (next paragraph but one), where the asker has proof the local copy is too old and the consult is what lets this node answer at the floor's revision; and every consult under `readRepairMode: 'paranoid'`, which is documented as verifying on every read. The trigger line says which: `cluster-tx:read-repair-triggered` carries `background: true` for a consult the read did not wait on ([debugging.md § was the read-repair window armed?](debugging.md#cluster-txread-repair-triggered--was-the-read-repair-window-armed)). Writes stay safe over a copy served this way: a write computed on the older copy is refused by storage at pend, and the retry's refresh carries the refused revision as a floor, which consults blocking. A read can opt out of the consult behind it with `BlockGets.skipWindowConsult`: the held block is served from the local copy, stamped from the doubt memo as usual, and no consult starts, while the window stays expired so the next read without the flag consults; the three blocking consults above are unaffected, and the flag is forwarded to a remote coordinator, so it skips its own background consult for that read too. `Collection.readCommittedTails` takes it as an option, for the node's watch tick, a timer that only wants what is held. A read can also ask for the opposite, `BlockGets.awaitConsult`: the expired window's consult runs in front of the answer instead of behind it, so the answer can carry that consult's verdict; it overrides `skipWindowConsult` when both are set, and only the blob reclaim pass sets it ([blobs.md §Lifetime](blobs.md#lifetime)). Each stamp records whether the pass that wrote it VOUCHES for the answers served under it (`FreshnessStamp.vouched` in `packages/db-p2p/src/repo/coordinator-repo.ts`): a consult that heard from every member of the non-self cohort view with nothing ahead of what this node serves does, and so does a commit run through cluster consensus, where another member signed; the solo-self exit, a solo commit, a consult with any silent member, and the test seam that sets a stamp directly do not. A read served without a consult reports the stamp's answer as `GetBlockResult.cohortConfirmed`, which is what lets a reader tell a confirmed answer from one this node reached on its own (see the three-answers bullet in [internals.md](internals.md)) — but only while the stamp is no older than the window it armed, because "no consult this read" is not only "the window is fresh": a block under a silent-consult hold (§ *A consult a silent peer left unarmed holds the block*, below) is not consulted whatever the stamp's age, and the stamp standing then is the one from before the silence that placed the hold, so an unchecked read would report a silent cohort's answer as confirmed. The one stamp that legitimately outlives the window is a quiet span's, whose own guarantee is checked instead.

**What sets a held block's consult cadence.** `readRepairWindowMs`, per block: once a consult arms the window, the block is served without one until the window expires — and on a group of two or three machines that stay connected to each other, until its quiet span ends (§ *A held block whose whole cohort has stayed connected is not re-checked*, below). Plus one rule that can make it faster: a consult with any silent peer does not arm the window (§ *A provably-permanent corroboration decline arms the window too*, below), so while a cohort peer is silent the block is consulted again sooner than the window: by the first read after its hold ends (next paragraph), which on a node that declares no link round trip is the first read after the previous consult ended. A read that lands while one is in flight starts nothing, since at most one consult per block runs at a time. The held-block consults running at once per node are bounded by the consult requests they put to each cohort peer: at most 16 (`MAX_HELD_BLOCK_CONSULT_SLOTS` in `packages/db-p2p/src/repo/held-block-consults.ts`). The consults that share a round share its requests, one per peer per 32 blocks (`ConsultRound`), so the background consults of reads close together — a read naming 36 window-expired blocks, or 36 reads of one block each — start all 36 on 2 of the 16 (below, *…and so do the background consults of reads close together*); with `readRepairCoalesceMs` at 0, reads of one block each take one apiece and keep the bound of 16 consults they always had. A read that would exceed it is served and starts nothing, logged `cluster-tx:read-repair-deferred`, and the block stays unstamped so a later read starts it. That bound is for a table scan after a restart, which reads every block once and would otherwise open one sync-protocol stream per block per cohort peer at once. It used to count one per consult, which let a read naming more than 16 such blocks start only the first 16 and defer the same trailing blocks on every such read, so those blocks were never consulted by it. GitHub #25's observation — slow reads arriving in pairs about every 30 s while the peer stalled 8 s of every 10 — was the window's cadence beating against the reporter's 2 s poll and that stall; after this change no read waits on that cadence, so it is recorded here rather than chased.

**A consult a silent peer left unarmed holds the block, from one link round trip, doubling.** The window stays unarmed after such a consult on purpose — the silent peer may recover, and may hold a newer revision — but re-asking on the very next read was its own cost on a slow link: one consult per per-peer deadline, each request queued behind the one the silent peer had not answered. Measured in Sereus (gotchoices/sereus#48): one block re-asked about every 8.2 s, 224 times in the 180 s after the workload, every time finding the other member silent. So when a consult of a held block ends with nothing corroborated and some cohort peer silent, the block's next window-demanded consult waits (`SilentConsultHolds` in `packages/db-p2p/src/repo/silent-consult-holds.ts`): one declared link round trip — `LinkDeadlines.retryBackoffBaseMs`, the base the transactor's retries wait from ([§ A retry waits before it is sent](#a-retry-waits-before-it-is-sent)) — doubling with each consecutive such consult, up to the reconcile pass bound (`reconcilePassTimeoutMs`, 35 s at a 7 s per-peer budget). On the measured link (a declared round trip of about 2.33 s, a 7 s per-peer budget) that is holds of 2.3, 4.7, 9.3, 18.7 and then 35 s, which Sereus estimates cuts a frequently read block from about 22 consults in 180 s to about 7. Any peer silent in that consult answering this node releases the hold and restarts the doubling — its answer to a consult of any block, or a vote on a pend or commit this node coordinates — and a consult that ends any other way (every peer answered, or the window armed) forgets it; one that threw leaves it as it was. The hold gates exactly the consults the window asks for (`readRepairDemand` in `packages/db-p2p/src/repo/coordinator-repo.ts`, its sample rate included) and nothing else: a block this node does not hold still consults on every read, a floor above the local copy still consults at once, and `paranoid` still consults on every read. A read during a hold takes the window's path — served from the local copy, carrying the same `unconfirmedAheadRev` it would carry without the hold — so the hold changes when consults are sent, never what a read reports. A node that declares no link round trip has a base of 0, places no hold, and re-asks on the next read as before. Each hold is logged once, as `cluster-fetch:consult-held` ([debugging.md § a consult a silent peer left unarmed](debugging.md#cluster-fetchconsult-held--a-consult-a-silent-peer-left-unarmed-is-not-re-sent-on-the-next-read)). The cost: a peer that recovers without answering this node about anything else is heard from up to one hold later — at most the cap — and so is any repair it alone could serve, with the change event that repair emits to a watcher.

**Worst-case staleness bound:** within the read-repair window a caller can observe state that is up to one commit behind the cluster's current head. Once the window expires, the next read starts the cohort consult and is itself still served from the local copy, so the bound is one window plus the duration of one consult — at most one per-peer `cohortQueryTimeoutMs`, plus the acquisition's pass bound (`reconcilePassTimeoutMs`, below) when the cohort is ahead — and the first read to land after the consult ends sees its result. A consult behind a read waits up to `readRepairCoalesceMs` (default 250 ms) for the consults of other reads before it is sent (*…and so do the background consults of reads close together*, below), so the bound is one window, plus `readRepairCoalesceMs`, plus one consult: 2.5% more at the defaults. That extension costs nothing a maintainer must re-approve: the blocking consult only ever changed the answer of the read that ran it when the cohort was reachable *and* ahead, which is exactly the case the background consult repairs before the next read; when the cohort is unreachable the held copy was served, unflagged, either way. One case adds to the bound: while a cohort peer stays silent, the next consult waits out the block's hold (below), so a revision only that peer holds reaches this node up to one hold — at most `reconcilePassTimeoutMs` — after the peer recovers, unless it answers this node about something else first. While a quiet span holds (§ *A held block whose whole cohort has stayed connected is not re-checked*, below) the bound is tighter, not looser: the copy served is current except for a commit whose decision has been made but not yet applied here, a gap the window never closed either; when the span ends, the next read past the window consults and the bound above applies again.

**On a machine responsible for the block, the answering repo is usually its own.** A read goes to this node's own replica, ahead of any remote pick, whenever this node is in the block's cohort and its self-coordination guard allows it (`selfReadVerdict` in `packages/db-p2p/src/libp2p-key-network.ts`; the whole order is in [§ Coordinator Selection and Network Resilience](#coordinator-selection-and-network-resilience)). That changes which cohort member answers, not the bound above — a remote coordinator answers from its own copy under this same window — but this node is now the answering machine far more often, so the bound is worth stating for it: in a cohort of three or more, a commit that reached a majority without this node is served as this node's older copy until its window expires and the consult that expiry starts has ended — at most `readRepairWindowMs` plus one consult after the window was last armed — exactly as a remote coordinator that missed the same commit would serve it. A read that walked a newer log entry carries a floor, and a floor above the local copy consults at once and waits (below), so a writer's own refresh is not held to the window; an answer that stays doubted, below its floor or unavailable earns the transactor's second-chance round, which excludes this node and so asks another machine. A restart arms nothing — the freshness stamps live in memory — so after one, the first read of each held block starts a consult and is answered from the pre-restart copy while it runs: on a reachable cohort that is ahead, the copy is corrected by the next read (or a watcher wake); on an unreachable cohort it would have been served anyway. The exception is a block the reader's own log tail says is newer than that copy — a crash can keep a commit's log tail and lose its other blocks — since a collection opened over that tail floors the blocks its entries name, and a floor above the local copy consults at once (below; [internals.md](internals.md#a-block-re-read-after-a-refresh-can-be-answered-too-old-and-is-never-remembered)). An application that needs the first read after a restart to verify before answering chooses `readRepairMode: 'paranoid'`, now settable on a node as `clusterPolicy.readRepairMode` (knob table below).

**The window bounds what a *repo* serves; a collection's memory must not extend it.** That bound is a statement about one answer. A `Collection` keeps the blocks it reads in memory and drops one only when a log entry names it, so an answer served inside the window — honestly labelled with the older revision it is — used to become permanent the moment the collection cached it: the refresh that learned the log had moved is the same refresh that consumed the entry which would have cleared the block, and nothing else ever would. The faster a reader learned of a change, the more durably it kept the old copy; a reader whose own disk was repaired twelve seconds later went on showing the old row indefinitely. What stops that now is on the reading side. The refresh records, for each block a walked log entry names, the revision that entry committed at — the block's *floor* — and any answer for that block materialized below it, to a read at or above it, is handed to the caller but never kept (`BlockFloors` in `packages/db-core/src/transactor/block-floors.ts`; mechanism and rationale in [internals.md](internals.md#a-block-re-read-after-a-refresh-can-be-answered-too-old-and-is-never-remembered)). The next read asks again, so the staleness a collection can show is once more the repo's bound — one window — rather than unbounded. The floor also rides out on the read (`BlockGets.floors`), so a too-old answer is re-asked against a *different* coordinator before it is handed on at all (see § Below-floor answers below). Two things are deliberate. The too-old content is still *returned* when it is all any reachable machine will serve, because a log entry is not proof that its blocks landed and the older content is sometimes the correct one; each such answer is logged as `collection:block-below-floor`. And the floor changes *when* a coordinator asks its cohort, never what it says about its answer: the floor reaches the coordinator on the request (see § Below-floor answers below), a floor above the coordinator's own copy makes it consult at once whatever its window says (next paragraph but one), and a copy still below the floor after that pass is served as before, labelled with the revision it is.

**A floor above the local copy consults at once, and the floor consulted under is remembered with the stamp.** The stamp says only that this node's copy matched the cohort at some past moment. The asker can know more — a log entry it walked says revision r changed the block, or a write it made was refused with the revision it lost to — and sends that as the block's floor on the read (`BlockGets.floors`, see § Below-floor answers below). `CoordinatorRepo.get` therefore consults the cohort for a present block when the window says so *or* when the read carries a floor above the block's local revision (`floorDemandsConsult` in `packages/db-p2p/src/repo/coordinator-repo.ts`); the rest of the pass is unchanged — corroborate, promote or acquire, serve the refreshed local copy — and the coordinator never refuses on a floor, since a copy still below it after the pass may be the correct content of an entry whose blocks never landed. What keeps that from being a consult per read: the asker keeps sending the floor for as long as its own answer stays below it, so the window's stamp records the floor the pass consulted under (`FreshnessStamp` in the same file), at exactly the exits that arm the window — every one of them arms under the rule that re-asking sooner than one window could not teach this node anything, and re-asking under the same floor could not either — and only a floor strictly above it consults again inside the window. A stamp written without a floor (a commit, or a pass that was not asked one) clears the memory, because a commit moves `latest` and a floor above the new `latest` is new information. The exits that leave the window unarmed (an empty cohort, a transient corroboration decline, a thrown consult) record no floor either, so the next floored read consults again, which is the per-read cost those exits already impose once a window has expired, bounded by the asker sending the floor only for the blocks it re-reads. `readRepairMode: 'off'` stays off — never consulting for a present block is the operator's decision, and the asker still gets the transactor's second-chance round — and `'paranoid'` consults on every read anyway. The trigger is logged as `cluster-tx:read-repair-triggered` with `reason: 'floor'` and the `floor` ([debugging.md § was the read-repair window armed?](debugging.md#cluster-txread-repair-triggered--was-the-read-repair-window-armed)). Pinned in `packages/db-p2p/test/coordinator-repo-read-repair.spec.ts` ("a read carrying a floor above the local copy") and, end to end on a three-member mesh, in `packages/db-p2p/test/floored-read-consults-a-lagging-coordinator.spec.ts`.

**A solo node arms the window too.** When `findCluster` returns exactly one peer and that peer is this node, `fetchBlockFromCluster` (`packages/db-p2p/src/repo/coordinator-repo.ts`) skips the cohort consult entirely — there is no remote to sync from, and dialling self can hang a node with no listen addresses — and marks the block freshly checked on the way out. That stamp is what bounds the loop: without it the window is never armed, every read finds `lastSeen` unset, and the node re-enters the same skip forever (one `cluster-tx:read-repair-triggered` and one `cluster-tx:read-repair-noop` per read, indefinitely — the shape of GitHub issue #8, where a lone React Native node spent 47 minutes on a schema apply that takes seconds). Be precise about what the stamp claims. It does **not** claim the node has no peers: `findCluster` also returns a self-only cohort while genuine same-network peers are still mid-identify, so "the cohort is just me" can be a transient view rather than a permanent fact. It claims only that re-asking sooner than one window cannot learn anything, because this exit runs no query other than the `findCluster` lookup the next read will repeat anyway. So a cohort that grows — or that was always larger and had not finished identifying — is consulted within one `readRepairWindowMs`, after which repair resumes normally. That delay is the whole cost of the fix, and it is why raising `readRepairWindowMs` into the minutes is not free on a node that boots alone.

**A cohort of zero deliberately does not.** An empty `findCluster` result is a routing failure, not a settled answer: routing can recover at any moment, and arming there would suppress a genuine repair for a whole window after a transient blip. Re-entering that exit costs only the cohort lookup the read already performs, so it stays unarmed and every read re-checks. In practice this branch is defensive rather than load-bearing: the production key network names nobody only for a node that serves neither this network's cluster nor its repo protocol, which no writer or peer routes a read to, so a lookup failure — usually one a test harness injects — is the ordinary way in. The asymmetry with the solo case is intentional and carries a `NOTE:` at the site.

**A provably-permanent corroboration decline arms the window too.** All of the arming decisions above are applications of one rule: *mark a block freshness-checked exactly when re-asking the cohort sooner than one window could not teach this node anything the next consult would not.* One repair decline meets that bar: `cohort-too-small` — the cohort cannot field the corroboration quorum even if every one of its peers answered and agreed (the ordinary producer is a two-machine deployment that never declared its size, whose floor of two is measured against the default `repairCorroborationClusterSize` of 10 and can never be met by one partner). Repeating that provably hopeless consult teaches nothing, so the pass arms the window and the block is re-checked once per window instead of on every read — before this rule an undeclared two-machine deployment ran the consult on *every* read of every settled block. Three bounds keep this honest. The verdict is computed fresh on every pass (the once-per-episode `cluster-fetch:repair-deadlock` log suppression applies to the log line, never to the arming), so each expired window re-arms. A pass with *any* silent peer never arms this way, whatever the arithmetic says — silence means the pass saw less than the whole picture, and a silent peer can recover; such a pass holds the block instead (§ *A consult a silent peer left unarmed holds the block*, above). And arming never erases doubt: when a peer claims a revision ahead that the pass could not settle, reads inside the armed window still carry `unconfirmedAheadRev` (see § Unconfirmable reads) — the window damps repair *effort*, never honesty. The other permanent-decline shape, `sole-holder`, deliberately does **not** arm: the missing thing there is a *copy*, which the cohort-growth push or the next commit can deliver at any moment, so re-asking can genuinely learn. Likewise an agreed absence (every peer answers "I hold nothing") keeps consulting — a partner gaining the copy is exactly what the next consult would discover. One more scope limit worth stating, because "once per window instead of once per read" reads broader than it is: the stamp only ever damps a block this node **holds**. A block missing locally consults on every read (next paragraph but one), so an undeclared small cohort still pays one consult per read for a block this node lacks — correct, and self-limiting the moment a copy or a declared size arrives.

**A node's own commit arms the window only when its quorum was a full-cohort majority.** A successful commit marks the blocks it wrote as freshly checked — but only when its approving votes were a strict majority of the *full* cohort, measured against the same declared yardstick the repair side uses (`repairCorroborationClusterSize`, i.e. `clusterPolicy.repairCorroborationClusterSize` falling back to `clusterPolicy.assumedClusterSize` and then to `clusterSize`). That bar is what makes the stamp mean anything: two strict majorities of one cohort must share a voter, so a rival commit that also reached a majority would have surfaced here instead of landing unseen. Below the bar — the solo short-circuit under a larger declared cohort, or a consensus record that enrolled fewer than a full-cohort majority — the commit still succeeds, but it does **not** arm the window, and the next read consults the cohort as if the write had not happened. Without that gate a node that keeps writing a block never re-checks it: its own writes count as proof of freshness while a rival's commits land on a quorum that excludes it (the reported shape: 156 identical stale reads over 45 s with zero consults). The operator consequence: a deployment that never declares its size, and whose real cohorts are smaller than half the replication factor (default 10), pays one cohort consult per written block per window on its read path — declaring the size honestly removes that cost as well as making repair work at all — `clusterPolicy.repairCorroborationClusterSize` for the repair yardstick alone, or `clusterPolicy.assumedClusterSize` if the membership admission gate's low-confidence write floor should move with it.

**So does a commit this node applied as a cohort member, under the same bar.** A write another machine coordinated reaches this node through its cluster member's consensus apply, never through its coordinator, so its blocks used to go unstamped here, and the next read of each started a consult asking the machine that had just written it whether anything was newer: about 0.9 background `sync` requests per read on a two-member group where the other machine writes (GitHub #43). The member now reports each consensus commit it durably holds, with the record's commit approvals and the size of the cohort the record ran on. It reports on the apply, and on the later reconcile that lands a commit it had applied while behind; never on a refusal. The coordinator stamps the blocks only when those approvals are a strict majority of the full cohort, measured as for its own commits (`noteCohortCommitApplied` in `packages/db-p2p/src/repo/coordinator-repo.ts`). So a two-machine group that has not declared its size still stamps neither machine's writes, as above. A replica that arrives by push — the under-replication drain, the cohort-growth push, a rebalance — is deliberately not stamped, and its first read past the push consults once: a push carries the revision its sender holds and can land long after newer revisions committed without this node, so its proof says that revision was committed once, not that nothing newer exists now. A commit stamp is sound only because "now" is the moment the majority committed. The decision and its revisit condition are the accepted-tradeoff `NOTE:` at that method. The member's "now" is its apply, which is that moment only for the delivery consensus made: a member that missed it receives the record later from the coordinator's commit-broadcast retry, up to that retry's span (about 8 s by default) after the commit, and in a cohort of four or more a newer revision can commit without it meanwhile. An unfloored read on that member then serves the older revision as checked for up to one window past the late apply; the tripwire `NOTE:` beside the accepted tradeoff records it and its remedy.

**A held block whose whole cohort has stayed connected is not re-checked.** Nothing changing did not stop the window: on the in-process mesh ten reads of an unchanged block 15 s apart cost ten consults, and on phones behind a relay a party re-reading its tables kept its partner's JavaScript thread busy serving them (GitHub #56). In a cohort of two or three machines at the default `superMajorityThreshold` of 0.75 every commit needs every member's promise, so a member that has stayed connected to all the others cannot have missed one. A read whose window has expired is therefore served from the local copy and starts no consult while four conditions hold (`quietCohortStillVouches` in `packages/db-p2p/src/repo/coordinator-repo.ts`, deciding through `quietCohortHolds` in `packages/db-p2p/src/repo/quiet-cohort.ts`):

1. The block's last consult heard from every other cohort member — a stated holding (`BlockGets.askerHolds`) counts as heard — and found nothing ahead of this node's copy. Only the three exits that arm the window on such a consult start a span: `cluster-fetch:local-current`, an acquisition that reached the corroborated revision, and the `cohort-too-small` arming with nothing ahead.
2. Every commit in the cohort needs every member's promise: at least two members, and `cohortCanMissAPend` in `packages/db-p2p/src/storage/pending-claim.ts` false.
3. The cohort is the whole serving network this node knows of, and no member's connection to this node has broken since that consult: `IKeyNetwork.connectedCohort` reports the same members on the same connection runs now as it did just before the consult started.
4. This node holds no live pending record for the block (`IPendingClaimReader.listPendingClaims`; storage that cannot list them gets no span).

By 2 and 3, every commit to the block since that consult needed this node's promise, from a coordinator inside this same set, since a member apart from this node ends its connection run. A commit this node promised is applied here, cancelled, or still unresolved, and 4 sends the unresolved case to the ordinary consult. The span lasts at most `readRepairQuietWindowMs` after the consult that started it (default 300 000 ms, the watch service's own bound for recovering a commit nobody announced; `0` turns it off, and so in effect does any value at or below `readRepairWindowMs`), and the reads it answers do not refresh it. It never applies under `paranoid` or `off`, to a read whose floor is above the local copy, to a block this node does not hold, to a consult `readRepairSampleRate` picked, to a cohort of four or more at the default threshold, or to a soft serve for a block this node is not responsible for. Any other stamp ends it — a commit, a member's apply, the solo-self exit — so under a declared two-machine group each change costs one consult per written block after its window, then the span starts again. It is not a trust relaxation: the consult that starts a span is the window's consult, under the same rules; the span only decides when the next one is needed. How it degrades:

- A connection that flaps starts a new run each time, so the next read of each block past its window consults once. The span only removes consults the window would have started, so it never costs more than the window.
- It reads no change notification, so a dropped notification or a failed watch registration changes nothing.
- A restart forgets every stamp, so the first read of each held block consults, as before.
- A peer this node does not know of — a third machine connected only to the partner — shows in FRET's band as unidentified or is remembered as serving, and `connectedCohort` answers `undefined`. If FRET never learns of it at all, the cap bounds it.
- Two residuals are bounded by the cap rather than closed, each a `NOTE:` at `quietCohortStillVouches`. A commit whose promise this node approved without holding the pend's record (it missed the pend, and the member check abstains) is seen here only when its decision is applied, which refuses as behind and reconciles; a coordinator that gives up delivering that decision while staying connected leaves only the cap. And a partner whose cohort view leaves this node out while still connected — still identifying it after a reconnect — can commit alone; that commit names this node in its under-replication ledger, so the drain pushes the copy, and the reconnect already started a new run here.

The first read a span answers logs `cluster-tx:read-repair-quiet` ([debugging.md](debugging.md#cluster-txread-repair-quiet--an-expired-window-answered-without-a-consult)). This is the cadence-independent freshness signal the accepted-tradeoff `NOTE:` at `cluster-fetch:local-current` waited for; the decision recorded there, to arm the window on a single voter, stands.

**A block this node does not hold is never windowed: every read of it consults the cohort, in every mode.** That consult is what lets the coordinator tell "nobody has this" from "I don't have this", and on a cohort of one it is a single cohort lookup (about 0.01 ms) with `cluster-fetch:solo-self-skip` logged once per block per `readRepairWindowMs` rather than once per read — so repeatedly probing a record that has not been created yet (the new-collection probe of GitHub issue #8) stays cheap and quiet without remembering anything. For a short time a one-machine view *did* remember an absence for one window, and that memo was removed because a node whose self-only view later grew served a block another coordinator had just committed as never created (GitHub issue #20, ticket `drop-the-settled-absence-memo`): any future absence memo has to be bound to the cohort view it was settled under and be cleared by every writer of this node's storage, and `packages/db-p2p/test/coordinator-repo-absence-write-bypass.spec.ts` is the gate it must pass. A self-only view answers an authoritative absent only while the read carries no floor for the block: a floor says the asker's own log names a revision of it, so the answer is flagged `unavailable: 'named-by-log'` instead and the asker's transactor asks another machine (GitHub issue #27; see the absence table in [internals.md §Consensus Execution](internals.md#consensus-execution)).

**A read naming several blocks consults for all of them at once.** Every trigger above is decided per block, and nothing one block's pass reads or writes belongs to another block: its freshness stamp, its unsettled-claim memo, its flags and its entry in the answer are all keyed by block id, and acquiring a block's bytes latches that block alone. So `CoordinatorRepo.get` runs the per-block passes concurrently (`readRepairBlock` in `packages/db-p2p/src/repo/coordinator-repo.ts`), after removing duplicate ids from the request so one block never has two passes running against its own memo. A read of N blocks that all need a consult costs about one consult rather than N. That matters most for the refresh every live query runs per tree, which reads the collection header and the log tail in one request (see [internals.md § Quereus vtab read path](internals.md#quereus-vtab-read-path--pull-on-read-is-shape-independent)): on a slow link a consult costs four one-way delays (opening a stream is one round trip even on an open connection, and the request and reply are the second), and running the two consults one after the other doubled that. A consult that throws flags only its own block. Pinned in `packages/db-p2p/test/coordinator-repo-read-repair.spec.ts` ("consults the cohort for every block of a multi-block read at once").

**…and asks each peer about all of them in one request.** Running the passes together saved time, but each block's consult still sent its own `sync` request to each peer, so the two-block refresh cost two requests per peer where one would do — and on a quiet group the request count is the cost (GitHub #43 counts them per minute between two idle machines; on a phone each is battery). So each `get` opens a consult round (`ConsultRound` in `packages/db-p2p/src/repo/consult-round.ts`): every pass the read waits on joins it — and so does every pass the read starts behind it, when `readRepairCoalesceMs` is 0 (next paragraph) — registers its per-peer questions instead of sending them, and once every pass has registered its questions or found it had nobody to ask (a cohort of this node alone, an empty cohort, a cohort lookup that threw), the round sends one request per peer naming every block registered for it (`SyncRequest.blockIds`). The round is a barrier, not a timer: a one-block read sends the moment its pass is ready, so it gains no latency, and a read's blocks never wait on another read's — the consults concurrent reads wait on each go in their own requests. Everything per block is unchanged: each (peer, block) answer is weighed by the same rules, under the same per-peer deadline — counted from when the round sends the request, so a pass still looking up its cohort delays the others' requests without making any peer read as silent — and a block a peer's answer leaves out reads as that peer's silence for that block alone. A peer asked about more than 32 blocks (`MAX_CONSULT_BATCH_BLOCKS` in `packages/db-p2p/src/protocol-limits.ts`) gets more than one request. A peer on a build that predates `SyncRequest.held` answers the first block only, the original way; the round asks it about each remaining block on its own request, so it costs what it did before (logged `cluster-fetch:consult-unbatched`, [debugging.md](debugging.md#cluster-fetchconsult-unbatched--a-peer-answered-one-block-at-a-time)). Pinned in `packages/db-p2p/test/consult-round.spec.ts` and, end to end on the mesh, in `packages/db-p2p/test/coordinator-repo-read-repair.spec.ts` ("asks each cohort peer about every block of a read in one request").

**…and so do the background consults of reads close together.** A round per read still cost one request per peer per read when reads came one after another, and that is exactly how an app reads its tables after a restart: no held block has a window stamp then, so the first read of each table starts a consult behind it, each in a round of its own. Measured with two parties sharing every collection, one restarting, the other counting the `sync` requests it served (sereus#60): 45 for 4 tables, 81 for 16, 129 for 32, 227 for 64 — about 33 plus 3 per table, nearly all before the restarted database was writable; in the field, 40 tables on two phones over a relay cost the partner about 105 requests in 5 s, about 7 s at 90% CPU on a Galaxy S7. So the consults that run behind reads share one round across reads instead (`BackgroundConsultRounds` in `packages/db-p2p/src/repo/background-consult-rounds.ts`): the first to join opens it, every later one joins it, and it closes `readRepairCoalesceMs` (default 250 ms, `clusterPolicy.readRepairCoalesceMs`) after its first block joined, or at once when it names 32 blocks, one request's worth. After closing it sends as any round does, once every pass in it has registered its questions, so a pass still looking up its cohort holds back the others' requests and none of the reads, which were all answered already. Only those consults share it: a block missing locally, a floor above the held copy, `'paranoid'` and every other consult a read waits on stay in the read's own round, so no read waits longer than before. Each question carries its own read's context, since one request can now name blocks of different collections (`ConsultAsk.context`). Requests per burst come to about the larger of the blocks over 32 and the burst's length over the delay, so a 40-table restart of about 120 blocks over one or two seconds sends roughly 4 to 8 requests per peer instead of about 105. The trade is that what each consult learns reaches the reads after it up to `readRepairCoalesceMs` later — the staleness bound above grows by that much — and a read that waits on one consult and starts another behind it (a refresh after a refused write) sends the second in the shared round, two requests per peer instead of one when nothing else is coalescing (the accepted-tradeoff `NOTE:` at `startHeldBlockConsult`). The quiet-span check compares the cohort connection snapshot it took before the delay, so a member whose connection changes during the delay starts no span, the safe direction. `0` turns sharing off and each read's background consults go in its own round, as before. Each closed round is logged `cluster-fetch:background-round` ([debugging.md](debugging.md#cluster-fetchbackground-round--background-consults-shared-a-request)). Pinned in `packages/db-p2p/test/coordinator-repo-held-block-background-consult.spec.ts` ("consults started by reads close together").

**A cohort member that sends a read is not asked back what it holds.** A node sends its reads to another machine whenever that machine is its coordinator for the block. For a block the node is itself responsible for, that now happens only when its self-coordination guard refuses it — a detected partition, or a network view shrunk well below one it saw before, which is how a machine rejoining a larger group can look until its view fills in (`shouldAllowSelfCoordination` in `packages/db-p2p/src/libp2p-key-network.ts`) — or on the second-chance round after its own answer came back behind (*On a machine responsible for the block…*, above). Both are the machine catching up, so the read that matters most took two exchanges: the reader's request, then the coordinator's consult asking the reader what it held — which the reader knew when it asked. In a two-machine group the reader is the whole rest of the cohort, so on a slow link that doubled every such read. A read sent to another machine therefore states, per block, what the sender holds: its committed latest `(rev, actionId)`, or that it holds no committed revision (`BlockGets.askerHolds`, attached by `stateHoldingsOnReads` in `packages/db-p2p/src/repo/stated-holdings.ts` from the sender's block metadata alone — no materialization, no restore from a peer, no promotion). The coordinator binds the statement to the peer the connection authenticated (`RepoService` passes the connection's remote peer as `MessageOptions.asker`; nothing in the request names a peer, so no request can speak for another member), and uses it as that member's answer to the consult when doing so loses nothing: the statement is "nothing", or a revision at or below the coordinator's own copy, at an equal revision only under the same action (`askerStatementFor`, same file). A stated revision counts as that member's claim and "nothing" as that member answering that it holds nothing, so the member counts as having answered for every rule downstream, including the one that lets an answer retire a recorded doubt (see § Unconfirmable reads). Anything else is consulted exactly as before — a revision ahead of the coordinator, another action at the same revision, or any revision when the coordinator holds none — because acquiring or judging that revision needs the member's archive and commit proof, and a stated revision carries neither. A statement naming exactly the coordinator's own revision and action is weighed with the coordinator's own retained commit proof for that revision (`lendLocalProofToStandIn` in `packages/db-p2p/src/repo/coordinator-repo.ts`), the same cohort proof a consulted member would have attached. Without it the member is one uncertified voter, so a cohort of three whose third member is silent would decline instead of finding the coordinator current, leave the read-repair window unarmed, and start a consult behind every read of the block, each waiting out the silent member's deadline (pinned in `packages/db-p2p/test/coordinator-repo-small-cohort-arming.spec.ts`). A lent proof that fails verification is never held against the member. A statement adds no trust: it is uncertified, it can only lower what the coordinator concludes about being behind, and a member that lied in it could tell the same lie in a consult answer. In a two-member cohort whose coordinator is current this removes the consult, so a read routed to the other machine costs one request and reply, the same as one the reader coordinates itself; the new-collection probe through a remote coordinator likewise stays one exchange, and stays authoritative, when the reader holds nothing either. In a larger cohort the other members are still consulted in parallel, so the read takes as long as before and saves one stream. A consult that weighed a statement logs `cluster-fetch:asker-stated` ([debugging.md § was the reader asked back?](debugging.md#cluster-fetchasker-stated--was-the-reader-asked-back)). A coordinator on an older build ignores the field and consults as before; a reader on one sends none. Pinned in `packages/db-p2p/test/coordinator-repo-read-repair.spec.ts` ("a read from a cohort member that says what it holds").

**A consult says what this node holds, so a peer that is not ahead sends no bytes.** Each consult request tells the peer the `(rev, actionId)` this node's read loaded for the block, or that it holds nothing (`SyncRequest.held` in `packages/db-p2p/src/sync/protocol.ts`). The peer always answers with its claim and the commit proof it retained for it, and adds the block's bytes only when it holds a higher revision, or the same revision under a different action — a fork, whose repair needs the peer's content (`serveConsultAnswer` in `packages/db-p2p/src/storage/block-archive.ts`). On a quiet group most background consults find the peer at exactly the revision this node holds — Sereus measured 103–134 `sync` requests a minute between two idle machines of one party (GitHub #43) — and each answer used to carry the block twice for nothing. The decision is unchanged: the claim is weighed as before, a certified claim stays certified without bytes, and the bytes left out are never ones an acquisition needs, since an acquisition takes only a corroborated revision strictly above this node's own (step 2 of the repair, below). No version gate is needed, since neither direction can lose anything: a peer on an older build ignores the field and sends the bytes, and a reader on one sends no field and is answered as before. One response carries the bytes of several blocks only up to a budget — half the 8 MiB a reader accepts in one response (`CONSULT_RESPONSE_CONTENT_BUDGET_BYTES` in `packages/db-p2p/src/protocol-limits.ts`); past it a block is answered with its claim and proof alone, marked `'size'` (`fitConsultContent` in `packages/db-p2p/src/storage/block-archive.ts`). The first block carrying bytes always carries them, so a one-block consult is answered as before.

#### What a repair pass will and will not accept

A repair pass adopts the highest `(rev, actionId)` **corroborated by peers other than the reader** (`cluster/quorum-restore.ts`). Two rules matter to operators:

- **The reader's own revision never counts as corroboration.** `clusterLatestCallback` answers a self-query from local storage, so the reader's revision is always one of the answers; it is the baseline being repaired, and it is split out before the vote. It is still compared against the outcome, so a reader that is *ahead* of its whole cohort is never dragged backwards.
- **A claim needs a second, independent peer — unless the cohort has no second peer to give, or the claim carries a verified cohort commit proof.** A *certified* claim — one whose attached `BlockCommitProof` the reader verified (`cluster/certified-claims.ts`) — needs no second peer at any cohort size **where nothing multi-peer contests it**: the committing cohort's signature set stands in for corroboration, so a lone holder with a valid proof repairs where an uncertified lone holder cannot. How far that goes depends on **how many signers the proof actually carries**, because a solo cohort signs its own commits (see § One-peer proofs in [internals.md](internals.md)) and a one-signature proof is therefore routine, not exceptional. A **multi-signer** proof (two or more distinct cohort members signed) outranks peer votes outright at the same revision. A **single-signer** proof — one machine's receipt for its own commit — wins only uncontested: two or more distinct peers agreeing on a *different* `(rev, actionId)` at the **same** revision beat it, as does any multi-signer proof there. The operator consequence: a machine that was briefly alone, committed, and forked cannot use its own receipt to overrule the cohort that stayed together **at the same revision** — but it is still repairable the moment nothing contradicts it. One revision ahead, nothing in a claim distinguishes a fork from a cohort that is merely lagging, so a machine that committed *twice* while alone is **asked** rather than believed: when its single-signer claim sits strictly above a pair backed by more than one machine, both repair paths ask it whether its own history contains that pair (`settleSoloAhead` in `packages/db-p2p/src/cluster/solo-ahead.ts`, over `IBlockStorage.lineageOf`), set its claim aside on `excludes`, and keep the group's pair — so a group never loses its agreed write to one member's fork; `contains` confirms the lagging-cohort repair and the higher revision is adopted, and no answer leaves it adopted too. Undecided on purpose, for the partition-healing design: a fork between two lone machines (no group's side to prefer), a fork between two halves that each kept two or more members (multi-signer on both sides), and a block the group never touched after the fork point (a plain extension at the block level; the log tail still refuses the other lineage). The cost the group pays instead is a stalled write rather than a lost one: in a cohort of three the forked member refuses the group's next write at the forked revision as stale, and super-majority at three needs all three, so the write ends in `SyncRevisionStalledError` until the forked machine writes or leaves. A strictly *higher* corroborated revision beats a certified claim of either weight, as it always did. Everything that follows in this bullet — the corroboration floor, the size table, and the `sole-holder` / `cohort-too-small` deadlock reasons — applies to UNCERTIFIED claims only. For those, the corroboration floor is two distinct peers, capped by how many peers other than the reader could answer at all. That capacity is the **larger** of the peers currently visible and `repairCorroborationClusterSize - 1` — a *declared* size, never the number of peers a (possibly shrunken, always unauthenticated) view happens to show — so a cohort view shrunk by a partition, or by an attacker with routing influence, cannot talk the requirement down to a single voter. `resolveClusterPolicy` (`cluster/cluster-policy.ts`) resolves that size from `clusterPolicy.repairCorroborationClusterSize`, falling back to `clusterPolicy.assumedClusterSize` and then to `clusterSize` when the operator declared nothing. Practical consequence: **an unconfigured deployment of any size keeps the floor of two**, since the fallback is the replication factor (default 10); and **a two-node deployment needs one setting to repair itself** — any of `clusterPolicy.repairCorroborationClusterSize: 2` (which moves this yardstick alone), `clusterPolicy.assumedClusterSize: 2` (which also raises the membership admission gate's low-confidence write floor), or an honest `clusterSize: 2` — without which its members cannot repair each other and every attempt logs `cluster-fetch:no-quorum`. Only the last shrinks the replication factor. **A cohort of two is a supported topology, not a development shape** — a group starts as one machine and the ordinary next step is a second added as a backup, or a pairing with another member's group of any size (see [architecture.md](architecture.md#supported-deployment-sizes--one-machine-and-two-are-ordinary-not-degenerate)) — so read the requirement as a rough edge rather than as a sign the deployment is wrong. The size stays **declared, never observed** — the observed view is unauthenticated routing, so an attacker who can shrink it must not be able to talk the floor down — but *declared* need not mean *typed by an operator*: adding a backup machine is an authenticated, application-level membership operation, so a host application that manages group membership should derive `clusterPolicy.repairCorroborationClusterSize` from its own membership records and pass it at node construction — that field rather than `clusterPolicy.assumedClusterSize`, because it raises this floor without also raising the admission gate's write floor. Either way the number is read once, when the node is built, so a group whose machine count changes applies the new count at its next node construction rather than through a runtime setter (see the recommendation and its current caveats in [cluster.md](../packages/db-p2p/docs/cluster.md); this settles the earlier open-work note that stood here — ticket `small-cohort-arming-rule`). The declaration is also lower-stakes than it used to be: an undeclared two-machine group transacts, reads quietly — certified claims converge without a second voter, and a provably unmeetable floor now **arms the read-repair window** instead of re-consulting on every read (see § Lazy read-repair window above), with the deadlock still named once per episode — and self-repairs proof-carrying data with zero configuration. What declaring still buys is repair of proof-less/legacy data (the relaxed floor) and the admission-gate yardstick. Note also what a cohort of two costs even when declared: its floor relaxes to one, so the sole partner's uncertified word is accepted without a second opinion, and a dishonest partner can hold a reader at its current revision for a window at a time. State the trust posture of size two plainly: **fabrication is caught, withholding is not.** A lying partner cannot invent revisions or content — those need commit proofs or corroboration the liar cannot supply, and a two-member commit carries *both* members' signatures (super-majority and majority both resolve to 2 of 2). But nothing can certify "no revision after R exists", so a partner that *withholds* a newer revision is indistinguishable, from inside the group, from that revision never existing; the exposure is bounded by the both-signatures commit rule (the reader co-signed everything committed while the pair was whole — a withholdable revision needs the reader's own storage loss, or a commit under a different cohort shape such as a partition-era solo commit, whose single-signer proof the partner can present or withhold). Two log lines name this so nobody has to re-derive it: `repair-fault-tolerance` (`cluster/cluster-policy.ts`), once per node construction, whenever the cohort size is undeclared **or** the resolved `repairCorroborationClusterSize` is three or fewer — three machines is the *minimum* that can repair, not a safe size, since the reader has exactly two peers and needs both; and `cluster-fetch:repair-deadlock` (`CoordinatorRepo`), once per block, when a decline is provably permanent, with a `reason` naming which of two shapes: `cohort-too-small` (the cohort cannot reach the quorum even if every one of its peers answered and agreed — the machine-count case above) or `sole-holder` (the cohort is big enough, but exactly one of its peers holds the block and every other peer answered that it holds nothing). The size table and every claim above it assume the block already has as many cohort-peer holders as the corroboration floor demands; `sole-holder` is the case where it does not, and no machine count fixes it — the remedy is another cohort peer holding the block, never more machines. (The one cohort that escapes this is the declared two-member one, whose floor is one: there a lone holder is corroborated and the repair simply succeeds.) See [internals.md](internals.md) for the full size table and both reasons.
- **The same cap applies to the commit-path reconcile, on both of its gates.** `reconcile-block.ts` first picks the revision (as above) and then requires the cohort to agree on the block *content* at that revision. Both gates take the same capacity, so a two-node deployment that declares its size — `clusterPolicy.repairCorroborationClusterSize: 2`, which moves this floor alone, or `assumedClusterSize: 2`, which also raises the membership admission gate's low-confidence write floor — can move bytes as well as pointers; leave it undeclared (or set it higher than the peers a two-node mesh can actually field) and the heal declines with `reconcile:no-rev-quorum` or `reconcile:no-content-quorum`. Note what the content gate is and is not: block ids are random 256-bit strings, not content hashes, so a peer's bytes are checked against *other peers' bytes*, never against the id you asked for. With one other peer there is nothing to check against, and its content is accepted on the same trust its revision claim already receives. The content gate has the same certified short-circuit as the revision gate, weighed the same way by signer count: a carrier whose served bytes match the digest its verified commit proof declared wins the content quorum without a second carrier — the cohort's signatures over the digest are the cross-check that other peers' bytes would otherwise provide — outright when that proof is **multi-signer**, and, when it carries a **single** signature, only while no group of two or more distinct carriers agrees on different bytes. Such a group displaces a single-signer certified carrier; one lone carrier's bytes, even where the quorum is relaxed to a single vote, do not.

**A repair pass does transfer block content — but only for a corroborated revision.** Having selected the revision, the reader converges onto it in two steps, cheapest first:

1. **Promote a local pending.** `StorageRepo.get` is called with the commit context, which promotes a pending transaction the node already holds. Free, no network. This covers the node that saw the pend and missed the commit broadcast, and nothing else.
2. **Acquire the bytes from the cohort.** If step 1 moved nothing, the reader runs the *same* `reconcile-block.ts` callback the commit path uses (both quorum gates → `saveReplicatedBlock`). This covers every other case, including a block the reader has **never seen at all** — the situation that otherwise leaves a node unable to open a collection whose header block it missed. It does not ask the cohort again: the consult's request to each peer already returned that peer's archive, and the consult hands those archives on (`ConsultedArchives` in `packages/db-p2p/src/cluster/cluster-repo.ts`), so a missing block costs one request per peer, not two. Every peer ahead of the reader sent its block's bytes with it, unless they would have passed the response's content budget; a peer that was not ahead sent its claim and proof alone (§ Lazy read-repair window, *A consult says what this node holds*), and its archive is reused as a claim only — that peer is behind the revision being acquired, so nothing it holds could count toward the content gate anyway. A peer the consult has no archive from — the asker whose own statement stood in for its answer, or a peer that left a block's bytes out for the budget and so may be ahead — is asked by the acquisition (`fetchArchiveFromPeer`); a peer that was silent in the consult is not asked again, since the consult reached its corroboration without it and a recovered peer is heard by the next consult. Nothing about the decision weakens: the acquisition's revision quorum over the same answers selects the revision the consult selected, and the content gate and its certification run on the bytes the consult received.

**Where the line is drawn, and why.** Acquisition is reachable *only* after a `(rev, actionId)` was corroborated. `BlockStorage.getBlock` still reports a block with no local metadata as absent without consulting `restoreCallback` — storage cannot distinguish "nobody has this" from "I don't have this", so a fetch at that layer would make every read of a genuinely non-existent block a network round trip (an insert probes for id collisions exactly this way). The coordinator *can* distinguish them: an id no peer claims corroborates nothing, declines with `cluster-fetch:no-quorum`, and never reaches the acquisition. A genuine absence therefore costs no more than it did before — the latest-query round trip it already performed.

Because acquisition reuses reconcile verbatim, read-repair inherits reconcile's content gate rather than trusting whichever peer answered first, and is bounded by the same whole-pass deadline the commit path's reconcile uses. That bound is no longer a fixed 5 s: both callers derive it as `max(5000, 5 x cohortQueryTimeoutMs)` (`reconcilePassTimeoutMs` in `packages/db-p2p/src/cluster/cluster-policy.ts`), so `RECONCILE_TIMEOUT_MS` is now the floor — and the whole bound for a node that declares nothing — rather than a constant. Raising the per-peer budget widens the pass that spends it, which is what stops a slow link from having a pass cut short under it.

**Read the outcome logs, not the attempt.** `cluster-fetch:synced` is emitted only when the local `latest` actually advanced. A pass that selected a newer revision and still moved no data logs `cluster-fetch:not-restored` — now a genuine anomaly (the cohort corroborated a revision but could not supply agreeing content), not the expected steady state it used to be. If the block was missing locally, that outcome also stops the read from claiming the block is absent: the cohort just said it exists, so the entry is flagged `unavailable: 'claimed-elsewhere'` (see § Unavailable reads) instead. A declined or failed acquisition logs `cluster-fetch:acquire-error`; a forward revision that no local promotion could reach logs `cluster-fetch:promote-unavailable` and falls through to acquisition rather than failing the read. Either way the block is marked freshly checked, so a *stale* block's next repair attempt waits out the window — a block that is entirely missing locally is never windowed, so it retries on the very next read.

Configuration knobs in `ClusterConsensusConfig` (`packages/db-core/src/cluster/structs.ts`):

| Knob | Default | Effect |
|---|---|---|
| `readRepairMode` | `'lazy'` | `'off'` never re-verifies a present block (fetch only on miss — legacy, **staleness unbounded**); `'lazy'` serves a held block at once and consults the cohort behind the read once the window has expired; `'paranoid'` consults on every read and the read waits for the consult (no staleness window). A miss consults on every read in all three, and that read waits. Settable on a node as `clusterPolicy.readRepairMode` |
| `readRepairWindowMs` | `10000` | How long (ms) a local copy is served without starting a consult (`'lazy'` only). Settable on a node as `clusterPolicy.readRepairWindowMs`; a value that is not a finite number above zero throws at node construction |
| `readRepairQuietWindowMs` | `300000` | How long (ms) after a consult that heard from every cohort member and found nothing ahead a held block goes without another, while its whole cohort of two or three machines stays connected and this node holds no pending record for it (`'lazy'` only; see *A held block whose whole cohort has stayed connected is not re-checked*, above). `0` turns it off, and so in effect does any value at or below `readRepairWindowMs`. Settable on a node as `clusterPolicy.readRepairQuietWindowMs`; a value that is not a finite number from 0 to 2³¹ − 1 throws at node construction |
| `readRepairSampleRate` | `0` | Per-read probability (0..1) of forcing a repair check in `'lazy'` mode even within the window; `0` disables the random check |
| `cohortQueryTimeoutMs` | `1000`, or `max(1000, 3 × linkRoundTripMs)` on a node that declares its link round trip | How long (ms) ONE cohort peer gets to answer ONE read-path request. Sets both per-peer deadlines — the latest-revision consult and the archive fetch the acquisition runs for a peer the consult has no archive from (see step 2 above) — and nothing inside either request is shorter. The whole-pass bound above is derived from it. See below for when to raise it |

Use `readRepairMode: 'paranoid'` for callers that cannot tolerate any staleness.

**When to raise `cohortQueryTimeoutMs`.** The 1000 ms default is a LAN-shaped budget. A request that has to open its stream does all of it inside the budget: dial or reuse the connection, select the sync protocol, send, receive. Selecting the protocol costs a full round trip of its own even on a connection that is already open — libp2p waits for the remote's acknowledgement before the request goes out (`packages/db-p2p/test/stream-open-costs-a-round-trip.spec.ts`) — so such a request over a reused connection costs two round trips, and one that must first open a relayed connection costs several more. Not every request opens its stream: a node keeps one stream per peer and protocol negotiated ahead of the next request while it is talking to that peer (`PreparedStreams` in `packages/db-p2p/src/network/prepared-streams.ts`), so a later consult in a busy spell costs one round trip. The first consult after a quiet spell (30 s with no request to that peer on that protocol), and each concurrent one beyond the first, still pays both — which is why the sizing advice below still counts two. A link whose round trip is near 1.8 s — two phones reaching each other only through a public circuit relay — cannot finish one inside a second, so every honest answer arrives late and counts as silence. The symptom is steady `cluster-fetch:peers-silent` against peers that are healthy and answering everything else; in a two-member cohort one late answer is the whole quorum, so the consult declines on every read and a node that re-attaches after being away never catches up. The usual way to raise it is not to set it at all but to declare the link: `linkRoundTripMs` on the node (see *Slow relayed links* in [the db-p2p readme](../packages/db-p2p/readme.md)) fills an undeclared budget with three round trips, comfortably over the two a request costs on an open connection, and derives every other network deadline from the same number — the other RPC clients' dial and response deadlines (consensus, sync, dispute, block pushes), libp2p's connection deadlines and FRET's maintenance deadlines (its liveness ping among them), which this field does not touch. Setting the field directly (via `clusterPolicy.cohortQueryTimeoutMs` at node construction) overrides the derived budget; size it to comfortably exceed two of the link's real round trips. The field is the only limit on each request: dial, negotiation, request and reply all share it, and the sync client's own dial and response deadlines do not apply underneath it (`withinRequestBudget` in `packages/db-p2p/src/rpc-deadline.ts`), so a budget above them takes effect in full. It sets *both* per-peer deadlines deliberately: they are the same round trip to the same peer over the same protocol, so a separate setting for each would only let one be raised while the other still expired. A value that is not a finite number above zero throws at node construction rather than silently falling back to the default, and so does one large enough that the derived deadlines overflow the 32-bit delay `setTimeout` accepts (about 4.97 days — the shape a unit mix-up takes, and one that would expire every deadline after a millisecond instead of raising it) — see `resolveCohortQueryTimeoutMs` in `packages/db-p2p/src/cluster/cluster-policy.ts`.

### Transaction protection vs. bare reads

The staleness concern above applies to **bare reads** — reads whose value is consumed directly by the caller without going through a transaction commit. A read that is used as a *transaction read-dependency* is protected at validation time: validators reject any transaction whose recorded `(blockId, revision)` pairs no longer match current cluster state. Stale data that entered through a lazy-served local copy is caught here and causes the transaction to be rejected and retried against fresh state. See [correctness.md](correctness.md) **Theorem 15 (Read-Path Integrity)** for the formal statement.

A bare soft read carries no such check. If your use case cannot tolerate returning data that may be one commit stale, either set `readRepairMode: 'paranoid'` or wrap the read in a transaction whose commit enforces freshness via the read-dependency check.

### Unavailable reads: `BlockUnavailableError`

Staleness is one failure mode; *indeterminacy* is another. A repo that cannot work out whether a block exists at all — it holds records for the block but cannot reconstruct it (a revision received with no base, truncated history), or the block is missing locally and the cohort consult that would confirm the absence came back inconclusive (it threw, a cohort peer never answered, or a peer reported a revision this node could not fetch) — answers with `unavailable` set on the block's `GetBlockResult` rather than posing as an authoritative "never existed". When such an answer survives the transactor's second-chance retry (no other peer had a better one), the read **throws `BlockUnavailableError`**, naming the block and the reason: `'unmaterializable'` (records held, cannot reconstruct), `'peers-unreachable'` (part of the cohort was silent, or the consult threw), `'cohort-unreachable'` (no cohort member outside the answering node could be asked at all — there is no better-connected coordinator to re-ask, so the answer will not improve until that node's connectivity does; also the answer of a node whose view holds only itself while a bootstrap peer it was configured with has never been heard from), `'claimed-elsewhere'` (a cohort peer positively claimed a revision that could be neither corroborated nor acquired — the block is known to exist somewhere), or `'named-by-log'` (the answering node had nobody to ask, but the read's floor says the asker's own log committed a revision of the block — it exists, and another machine may hold it). The reason travels out verbatim, so a caller with its own isolation policy can catch `'cohort-unreachable'` specifically and decide for itself whether its local view suffices for that read. When two coordinators answer the same read with different reasons, `NetworkTransactor` keeps the one that establishes the most: a reason that says the block *exists* (`'claimed-elsewhere'`, `'named-by-log'`, `'unmaterializable'`) beats `'peers-unreachable'`, which beats `'cohort-unreachable'` — so a partitioned coordinator's "I reached nobody" never masks a well-connected one's "it is out there". Note also that `'cohort-unreachable'` reports silence from a cohort the answering node *knows about*; a node whose routing table is empty consults nobody and answers a plain authoritative absent, so an isolation-tolerant caller must handle that case too (see [internals.md](internals.md)).

Two properties matter to callers:

- **It is not a `StaleFailure` and is not retried.** `Collection.sync`'s re-read/rebase/retry loop absorbs stale failures; `BlockUnavailableError` propagates straight out of `sync`, `update`, `open`, and `createOrOpen`. An indeterminate read cannot be fixed by rebasing — the node needs healing (replication, read-repair acquisition), not another optimistic attempt.
- **An authoritatively absent block still reads as absent.** The routine `createOrOpen` probe of a never-existing header keeps returning an unflagged absent (and keeps its single-round-trip cost); only an answer the repo *knows* is a guess throws. See the three-valued block answer in [internals.md](internals.md).
- **A block that has been written but not yet committed is not "indeterminate".** Holding only a pending record for a block is not the same as holding a revision the node cannot reconstruct: the repo reports the missing committed revision as an absence and, when the read names that pending action, serves the pending content over it. Only an overlay that produces *nothing* — a pending update with no base to apply itself to — is flagged. The overlay is per block: a read naming a pending action gets it laid over each block where the node holds its pending record, and the plain answer for the same context on every other block, never a failure of the whole batch. See the `unavailable` bullet in [internals.md](internals.md).

### Unconfirmable reads: `BlockPossiblyStaleError`

Indeterminacy has a sibling about *currency* rather than existence. A repo can hold real, committed content and still be unable to confirm it is the newest: its freshness consult heard a cohort peer claim a strictly higher revision that the consult could neither corroborate (only one peer claimed it, and a lone claim is never adopted — that is what stops a lying peer from rewriting history) nor acquire. Such an answer carries `unconfirmedAheadRev` on the block's `GetBlockResult`, naming the claimed revision, instead of posing as confirmed-current. The doubt outlives the consult that formed it: the coordinator keeps stamping reads served below the claim until a later consult refutes it or this node reaches that revision. Refuting takes an *answer* — a consult that reached no cohort member at all (no cohort in view, a cohort shrunk to this node alone, every peer silent) establishes nothing and leaves the doubt standing, so a node that loses contact with its cohort keeps flagging the block rather than quietly declaring its own copy current.

When the marker survives the transactor's second-chance retry — every reachable coordinator said the same — the read **throws `BlockPossiblyStaleError`**, naming the block and the claimed revision. Which reads throw is decided by the view they asked for:

- **An unpinned "latest" read throws.** This includes the log-tail read that seeds a collection's revision context, which is the one read where a lagging node can learn that a newer revision exists. Seeding a context from a doubted tail is how a collection view can freeze at a stale revision with every later read pinned to it and nothing ever reporting a problem.
- **A read pinned at or above the claim throws.** The snapshot it asked for should contain the claimed revision, so serving older content would hand back a snapshot silently missing a committed update.
- **A read pinned below the claim is served normally.** It legitimately asked for an older view, and it is getting exactly that view; a revision committed after the pin says nothing about it. This is what keeps a committed read view's data reads quiet.

Like `BlockUnavailableError` it is not a `StaleFailure` — `Collection.sync` surfaces it rather than absorbing it into its rebase-and-retry loop, because another optimistic attempt cannot make an unreachable peer answer. The deliberate cost: a node partitioned from every coordinator that could confirm currency previously read stale data indefinitely with no signal, and now fails loudly instead, until the partition heals or the claim settles.

One absent answer is nonetheless a fault: a collection header that reads absent **while that collection already holds a committed revision**. The two facts contradict each other, so `Collection.update` throws `CollectionHeaderVanishedError` (naming the collection and the held revision) rather than forgetting the revision and re-requesting revision 1 on every retry. Like `BlockUnavailableError` it is not a `StaleFailure`, so `sync` aborts on it instead of absorbing it. A collection that has never committed holds no revision and so still no-ops — see [internals.md](internals.md) § The revision context is monotonic.

### Below-floor answers: what only the asker can know

The two markers above are doubts the *answering repo* forms about its own answer. The third thing that earns a second coordinator round is knowledge only the **asker** holds. A collection that refreshed past the log entry "action A, committed at revision r, changed block X" knows that a read of X at a context at or above r must come back materialized at r or later — every block an action changes is committed at that action's revision. A coordinator serving its own copy inside the read-repair window knows nothing of that entry, so it answers honestly and can still be provably behind. That is a **below-floor answer**; the floor, the reader-side check and what it costs are in [internals.md](internals.md#a-block-re-read-after-a-refresh-can-be-answered-too-old-and-is-never-remembered).

The floor travels out on the read as `BlockGets.floors`, a per-block minimum revision that `TransactorSource.tryGet` fills in from the collection's floors, and that the refresh after a refused write puts on its read of the log tail — the revision the refusal confirmed is taken, which every commit's tail block reaches ([internals.md](internals.md#a-block-re-read-after-a-refresh-can-be-answered-too-old-and-is-never-remembered)). `NetworkTransactor.get` treats an entry below its block's floor as *not answered*, so it earns the same single second-chance round against a different coordinator that `unavailable` and `unconfirmedAheadRev` earn. The merge had to change with it: a block-carrying entry ranks the same whatever revision it is, and only a strictly better rank replaces, so the stale first answer would otherwise beat the fresh one its own retry fetched. Among equally-ranked answers that both carry content, the newer content now wins. Three properties are worth stating plainly:

- **One optional field goes on the wire.** `NetworkTransactor.get` forwards each downstream `IRepo.get` the floors of that batch's blocks alone, and leaves the field off a batch none of whose blocks has one, so an unfloored read's request is exactly what it was. The repo protocol is plain JSON and `RepoService` hands the operation to `CoordinatorRepo.get` verbatim, so no protocol change is involved and no version gate is needed: a coordinator that predates the field ignores it and serves as before, and an `ITransactor` that ignores it stays correct, because the check that actually enforces the floor runs on the merged answer either way. A coordinator that reads the field consults its cohort at once for a present block whose local revision is below the floor, whatever its read-repair window says, and remembers the floor it consulted under so a floor no machine can meet costs one consult per window rather than one per read ([§ Lazy read-repair window](#lazy-read-repair-window)). It never refuses on a floor: a copy still below it after the pass is served labelled with its `materialized` revision, and the asker's check and retry handle it.
- **A below-floor answer nobody can beat is still returned, unflagged.** If every reachable coordinator is behind the floor, the highest revision any of them served comes back with no doubt marker attached, and the reader hands it on uncached. A refused write can leave its log entry in place while the blocks it names never take that revision anywhere (ticket `bug-a-refused-write-can-leave-its-log-entry-behind`); for such an entry the below-floor content is the *correct* content, every machine agrees on it, and refusing the read would make the block unreadable — and so unwritable — through every handle that refreshed past the entry.
- **Only a floored read pays.** A read carrying no floor — every ordinary read, including the single-round `createOrOpen` existence probe — is one coordinator round, unchanged; an absent answer is never treated as below-floor. A reader whose own replica lags pays one extra request per changed block per refresh while it lags, a refresh after a refused write pays one on its header-and-tail read when the first coordinator is behind the refused revision, and a block under a floor no machine can meet pays it on every read until the block is next written. Unmeasured; the tripwire `NOTE:` at `TransactorSource.mayRetain` names the remedy.

## Key Components

### 1. Transaction Types (db-core)

The core transaction structures in db-core:

```typescript
// In db-core/src/transaction/transaction.ts

// Transaction Stamp: Created at BEGIN, stable throughout transaction
export type TransactionStamp = {
  peerId: PeerId;           // Who initiated the transaction
  timestamp: number;        // When transaction started (milliseconds)
  schemaHash: string;       // Hash of schema version(s) for validation
  engineId: string;         // Which engine (e.g., 'quereus@0.5.3')
  expiration: number;       // Absolute ms epoch after which transaction is invalid
};

// Stamp ID: Hash of the stamp
export type StampId = string;

// Helper to create stamp ID
export function createStampId(stamp: TransactionStamp): StampId {
  return hash(JSON.stringify(stamp));
}

// Transaction: Finalized at COMMIT
export type Transaction = {
  // The transaction stamp (contains stable stamp.id)
  stamp: TransactionStamp;

  // Engine-specific statements (for replay/validation)
  statements: string[];

  // Read dependencies for optimistic concurrency control
  reads: ReadDependency[];

  // Hybrid logical clock value, minted at COMMIT after the read set is final
  hlc: Hlc;

  // The lane the write claims, serializable or convergent (see "Transaction Structure" above)
  lane: Lane;

  // Transaction identifier (hash of stamp.id + statements + reads + hlc + lane)
  // This is the final transaction identity used in logs and block references
  id: string;
};

export type ReadDependency = {
  blockId: BlockId;
  revision: number;
};

// Actions carry their transaction stamp ID
export type Action<T> = {
  type: ActionType;
  data: T;
  transaction?: StampId; // Transaction stamp ID (stable throughout execution)
};
```

### 1. Transaction Engine Interface (db-core)

Engines translate domain-specific statements into actions. The engine interface is minimal - engines don't need to track state or manage transactions:

```typescript
// In db-core/src/transaction/engine.ts
export interface ITransactionEngine {
  /**
   * Stable engine identifier. Stamped into TransactionStamp.engineId when a
   * session builds a transaction, and the key the validator resolves the engine
   * by; it must match the key the engine is registered under in the validator's
   * engines map (e.g. ACTIONS_ENGINE_ID, QUEREUS_ENGINE_ID).
   */
  readonly id: string;

  /**
   * Execute a complete transaction and return the resulting actions.
   * This is used both during transaction building (to translate statements)
   * and during validation/replay (to verify operations hash).
   *
   * @param transaction - The transaction to execute
   * @returns ExecutionResult with success flag and actions (if successful)
   */
  execute(transaction: Transaction): Promise<ExecutionResult>;
}

export type ExecutionResult = {
  success: boolean;
  error?: string;
  actions?: CollectionActions[];
};

export type CollectionActions = {
  collectionId: string;
  actions: Action<any>[];
};
```

### 2. Built-in Actions Engine (db-core)

For testing and simple use cases, db-core provides a built-in actions engine:

```typescript
// In db-core/src/transaction/actions-engine.ts
export const ACTIONS_ENGINE_ID = "actions@1.0.0";

// The ActionsEngine takes a coordinator and applies actions directly
// Each statement is a JSON-encoded CollectionActions object
export class ActionsEngine implements ITransactionEngine {
  constructor(private coordinator: TransactionCoordinator) {}

  async execute(transaction: Transaction): Promise<ExecutionResult> {
    try {
      // Parse all statements (each is a JSON-encoded CollectionActions)
      const actions: CollectionActions[] = transaction.statements.map(stmt =>
        JSON.parse(stmt)
      );

      return { success: true, actions };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to parse actions'
      };
    }
  }
}
```

This allows testing multi-collection transactions without Quereus.

### 3. Quereus Transaction Engine (quereus-plugin-optimystic)

The Quereus-specific transaction engine:

```typescript
// In quereus-plugin-optimystic/src/transaction/quereus-engine.ts
// The Quereus version the plugin was built against, written into
// quereus-version.ts by scripts/write-quereus-version.mjs on every build (a
// runtime lookup would need node:fs, which browsers and React Native lack).
export const QUEREUS_ENGINE_ID = `quereus@${QUEREUS_VERSION}`;

// The QuereusEngine wraps a Quereus database instance and coordinator
export class QuereusEngine implements ITransactionEngine {
  constructor(
    private db: QuereusDatabase,
    private coordinator: TransactionCoordinator
  ) {}

  async execute(transaction: Transaction): Promise<ExecutionResult> {
    try {
      const actions: CollectionActions[] = [];

      // Execute each SQL statement and collect resulting actions
      for (const statement of transaction.statements) {
        const { sql, params } = JSON.parse(statement);

        // Execute SQL through Quereus
        // The Optimystic virtual table module will translate to actions
        // and call coordinator.applyActions()
        const result = await this.db.exec(sql, params, {
          stampId: transaction.stamp.id
        });

        // Collect actions from the execution
        // (In practice, actions are collected from the coordinator's trackers)
      }

      return { success: true, actions };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to execute SQL'
      };
    }
  }

  async getSchemaHash(): Promise<string> {
    // Serialize schema from catalog
    const schema = await this.db.catalog.serialize();
    return hash(schema);
  }
}

// Optimystic Module (virtual table module for Quereus)
class OptimysticModule implements VirtualTableModule {
  private session?: TransactionSession;

  constructor(
    private coordinator: TransactionCoordinator,
    private collectionId: CollectionId
  ) {}

  async xUpdate(context: VirtualTableContext, ...): Promise<void> {
    // Get or create session from context
    const stampId = context.stampId || this.createStampId();
    if (!this.session || this.session.stampId !== stampId) {
      this.session = await TransactionSession.create(
        this.coordinator,
        this.engine,
        peerId,
        schemaHash
      );
    }

    // Log the SQL statement to the session
    const statement = JSON.stringify({
      sql: context.sql,
      params: context.params || []
    });
    await this.session.execute(statement);

    // Determine affected collections from mutation request
    const affectedCollections = [
      this.collectionId,
      ...this.indexManager.getIndexCollectionIds()
    ];

    // Translate statement to actions
    const actions = this.translateToActions(context);

    // Apply actions through coordinator
    await this.coordinator.applyActions(
      affectedCollections.map(collectionId => ({
        collectionId,
        actions: actions.filter(a => a.collectionId === collectionId)
      })),
      stampId
    );
  }

  async xCommit(context: VirtualTableContext): Promise<void> {
    if (!this.session) return;

    // Commit the session (compiles statements → Transaction, orchestrates PEND/COMMIT)
    await this.session.commit();
    this.session = undefined;
  }

  async xRollback(context: VirtualTableContext): Promise<void> {
    if (!this.session) return;

    await this.session.rollback();
    this.session = undefined;
  }

  private createStampId(): StampId {
    const stamp: TransactionStamp = {
      peerId: this.coordinator.peerId,
      timestamp: Date.now(),
      schemaHash: await this.getSchemaHash(),
      engineId: QUEREUS_ENGINE_ID
    };
    return createStampId(stamp);
  }

  private async getSchemaHash(): Promise<string> {
    // Get schema hash from engine or cache
    // Avoid recomputing if schema hasn't changed
    return this.schemaHashCache || await this.computeSchemaHash();
  }

```

### 4. Transaction Session (db-core)

Manages incremental transaction building. The session:
1. Creates a stable transaction stamp at BEGIN (in constructor)
2. Acts as a container for statements
3. Enlists the engine to translate statements to actions (if not already provided)
4. Commits by creating a complete Transaction and calling coordinator.commit()

```typescript
// In db-core/src/transaction/session.ts
export class TransactionSession {
  private readonly statements: string[] = [];
  private readonly stamp: TransactionStamp;  // Created at BEGIN, stable throughout transaction
  private committed = false;
  private rolledBack = false;

  constructor(
    private readonly coordinator: TransactionCoordinator,
    private readonly engine: ITransactionEngine,
    peerId: string = 'local',
    schemaHash: string = ''
  ) {
    // Create stamp at BEGIN (stable throughout transaction)
    this.stamp = createTransactionStamp(
      peerId,
      Date.now(),
      schemaHash,
      'unknown' // TODO: Get engine ID from engine
    );
  }

  async execute(statement: string, actions?: CollectionActions[]): Promise<{ success: boolean; error?: string }> {
    if (this.committed || this.rolledBack) {
      return { success: false, error: 'Transaction already finalized' };
    }

    // If actions not provided, enlist engine to translate statement
    let actionsToApply: CollectionActions[];
    if (actions) {
      actionsToApply = actions;
    } else {
      const tempTransaction: Transaction = {
        stamp: this.stamp,
        statements: [statement],
        reads: [],
        id: 'temp'
      };
      const result = await this.engine.execute(tempTransaction);
      if (!result.success || !result.actions) {
        return { success: false, error: result.error || 'Failed to translate statement' };
      }
      actionsToApply = result.actions;
    }

    // Apply actions through coordinator
    await this.coordinator.applyActions(actionsToApply, this.stamp.id);
    this.statements.push(statement);
    return { success: true };
  }

  async commit(): Promise<ExecutionResult> {
    if (this.committed) {
      return { success: false, error: 'Transaction already committed' };
    }
    if (this.rolledBack) {
      return { success: false, error: 'Transaction already rolled back' };
    }

    // Create the complete transaction. The HLC is minted here, after the reads are final; the
    // lane is the caller's (`SyncOptions.lane`), `serializable` when it gave none.
    const hlc = clockOf(this.transactor).now();
    const lane = options?.lane ?? 'serializable';
    const transaction: Transaction = {
      stamp: this.stamp,
      statements: this.statements,
      reads: [], // TODO: Track reads during statement execution
      hlc,
      lane,
      id: createTransactionId(this.stamp.id, this.statements, [], hlc, lane)
    };

    // Commit through coordinator (which will orchestrate PEND/COMMIT)
    await this.coordinator.commit(transaction);

    this.committed = true;
    return { success: true };
  }

  async rollback(): Promise<ExecutionResult> {
    if (this.committed) {
      return { success: false, error: 'Transaction already committed' };
    }
    if (this.rolledBack) {
      return { success: false, error: 'Transaction already rolled back' };
    }

    // Rollback through coordinator
    await this.coordinator.rollback(this.stamp.id);

    this.rolledBack = true;
    return { success: true };
  }

  getStampId(): string {
    return this.stamp.id;
  }

  getStamp(): TransactionStamp {
    return this.stamp;
  }
}
```

### 5. Transaction Coordinator (db-core)

Coordinates multi-collection transactions. The coordinator is mostly unaware of statements - it just manages collections:
1. Takes actions and plays them against collections (creating collections as needed)
2. Commits, given a transaction, by running the appropriate phases against the collection(s) involved

```typescript
// In db-core/src/transaction/coordinator.ts
export class TransactionCoordinator {
  constructor(
    private readonly transactor: ITransactor,
    private readonly collections: Map<CollectionId, Collection<any>>
  ) {}

  // Apply actions to collections (called by engines during statement execution)
  async applyActions(
    actions: CollectionActions[],
    stampId: string
  ): Promise<void> {
    for (const { collectionId, actions: collectionActions } of actions) {
      // Get collection
      const collection = this.collections.get(collectionId);
      if (!collection) {
        throw new Error(`Collection not found: ${collectionId}`);
      }

      // Apply each action (tagged with stampId)
      for (const action of collectionActions) {
        const taggedAction = { ...(action as any), transaction: stampId };
        await collection.act(taggedAction);
      }
    }
  }

  // Commit a transaction (actions already applied, orchestrate PEND/COMMIT)
  async commit(transaction: Transaction): Promise<void> {
    // 1. Collect operations from collection trackers and identify critical blocks
    const collectionTransforms = new Map<CollectionId, Transforms>();
    const criticalBlocks = new Map<CollectionId, BlockId>();
    const allOperations: any[] = [];

    for (const [collectionId, collection] of this.collections.entries()) {
      // Check if this collection has pending changes for this transaction
      const transforms = collection.tracker.transforms;
      const hasChanges = Object.keys(transforms.inserts).length +
                         Object.keys(transforms.updates).length +
                         transforms.deletes.length > 0;

      if (hasChanges) {
        collectionTransforms.set(collectionId, transforms);

        // Collect all operations from this collection's transforms
        for (const [blockId, block] of Object.entries(transforms.inserts)) {
          allOperations.push({ type: 'insert', collectionId, blockId, block });
        }
        for (const [blockId, operations] of Object.entries(transforms.updates)) {
          allOperations.push({ type: 'update', collectionId, blockId, operations });
        }
        for (const blockId of transforms.deletes) {
          allOperations.push({ type: 'delete', collectionId, blockId });
        }

        // Get the log tail block ID (critical block) for this collection
        const log = await Log.open(collection.tracker, collectionId);
        if (log) {
          const tailPath = await (log as any).chain.getTail();
          if (tailPath) {
            criticalBlocks.set(collectionId, tailPath.block.header.id);
          }
        }
      }
    }

    if (collectionTransforms.size === 0) {
      return; // Nothing to commit
    }

    // 2. Compute hash of ALL operations across ALL collections
    // This hash is used for validation - validators re-execute the transaction
    // and compare their computed operations hash with this one
    // TODO: Pass operationsHash to PEND phase when we update PendRequest type
    const _operationsHash = this.hashOperations(allOperations);

    // 3. Execute consensus phases (GATHER, PEND, COMMIT)
    const coordResult = await this.coordinateTransaction(
      transaction,
      collectionTransforms,
      criticalBlocks
    );

    if (!coordResult.success) {
      throw new Error(`Transaction commit failed: ${coordResult.error}`);
    }
  }

  // Rollback a transaction (undo applied actions)
  async rollback(_stampId: string): Promise<void> {
    // Clear trackers for all collections
    // This discards all pending changes that were applied via applyActions()
    // TODO: In the future, we may want to track which collections were affected by
    // a specific stampId and only reset those trackers
    for (const collection of this.collections.values()) {
      collection.tracker.reset();
    }
  }

  // Operations hash: sort + canonical JSON + SHA-256, wrapped in a versioned
  // `ops.vN:` token. This illustrative sketch is NOT the algorithm — the
  // authoritative, cross-node-binding definition lives in
  // db-core/src/transaction/operations-hash.ts (hashOperations) and is specified
  // normatively below under "Operations Hash — Canonical Serialization". Do not
  // reimplement it here; import it.
  private async hashOperations(operations: Operation[]): Promise<string> {
    return hashOperations(operations); // from ./operations-hash.js — see normative spec
  }

  private async coordinateTransaction(
    transaction: Transaction,
    collectionTransforms: Map<CollectionId, Transforms>,
    criticalBlocks: Map<CollectionId, BlockId>
  ): Promise<{ success: boolean; error?: string }> {
    // Phase 1: GATHER - Collect critical cluster nominees (skip if single collection)
    const superclusterNominees = criticalBlocks.size > 1
      ? await this.gatherPhase(criticalBlocks)
      : null;

    // Phase 2: PEND - Distribute to all block clusters for validation
    const pendResult = await this.pendPhase(
      transaction,
      collectionTransforms,
      criticalBlocks,
      superclusterNominees
    );
    if (!pendResult.success) {
      await this.cancelPhase(transaction, criticalBlocks);
      return pendResult;
    }

    // Phase 3: COMMIT - Consensus across critical clusters
    const commitResult = await this.commitPhase(transaction, criticalBlocks);
    if (!commitResult.success) {
      await this.cancelPhase(transaction, criticalBlocks);
      return commitResult;
    }

    // Phases 4-5 (PROPAGATE, CHECKPOINT) are cluster-managed
    return { success: true };
  }

  private async gatherPhase(
    criticalBlocks: Map<CollectionId, BlockId>
  ): Promise<Set<string>> {
    // Query each critical cluster for their participant nominees
    const nominees = new Set<string>();

    for (const blockId of criticalBlocks.values()) {
      const cluster = await this.transactor.getCluster(blockId);
      for (const peerId of cluster) {
        nominees.add(peerId);
      }
    }

    return nominees;
  }

  private async pendPhase(
    transaction: Transaction,
    collectionTransforms: Map<CollectionId, Transforms>,
    criticalBlocks: Map<CollectionId, BlockId>,
    superclusterNominees: Set<string> | null
  ): Promise<{ success: boolean; error?: string }> {
    // Send PEND request to each critical block cluster
    const pendPromises: Promise<{ success: boolean; error?: string }>[] = [];

    for (const [collectionId, blockId] of criticalBlocks.entries()) {
      const transforms = collectionTransforms.get(collectionId);
      if (!transforms) continue;

      const pendPromise = this.transactor.pend({
        transaction,
        blockId,
        transforms,
        superclusterNominees: superclusterNominees ? Array.from(superclusterNominees) : undefined
      });
      pendPromises.push(pendPromise);
    }

    const results = await Promise.all(pendPromises);
    const failed = results.find(r => !r.success);
    if (failed) {
      return failed;
    }

    return { success: true };
  }

  private async commitPhase(
    transaction: Transaction,
    criticalBlocks: Map<CollectionId, BlockId>
  ): Promise<{ success: boolean; error?: string }> {
    // Commit to all critical blocks
    const commitPromises: Promise<{ success: boolean; error?: string }>[] = [];

    for (const blockId of criticalBlocks.values()) {
      const commitPromise = this.transactor.commit({
        transaction,
        blockId
      });
      commitPromises.push(commitPromise);
    }

    const results = await Promise.all(commitPromises);
    const failed = results.find(r => !r.success);
    if (failed) {
      return failed;
    }

    return { success: true };
  }

  private async cancelPhase(
    transaction: Transaction,
    criticalBlocks: Map<CollectionId, BlockId>
  ): Promise<void> {
    // Cancel pending actions on all critical blocks
    const cancelPromises: Promise<void>[] = [];

    for (const blockId of criticalBlocks.values()) {
      const cancelPromise = this.transactor.cancel({
        transaction,
        blockId
      });
      cancelPromises.push(cancelPromise);
    }

    await Promise.all(cancelPromises);
  }
}
```

### 6. ITransactor Interface Updates (db-core)

> **Shipped shape.** The sketch below is the original design; the field names it settled on are in
> [`db-core/src/network/struct.ts`](../packages/db-core/src/network/struct.ts). The transaction and
> its operations hash ship as ONE optional pair, `PendRequest.validation: { transaction,
> operationsHash }`, not two independently optional fields — "a transaction without its hash" was a
> state no producer ever created, and a receiver whose guard required both could be talked out of
> validating by a sender that omitted one. Only a validated coordinator pend
> (`TransactionCoordinator.pendCollection` under the default `pendValidation: 'transaction'`) sends
> the pair; a single-collection `Collection.sync` pend, and a pend from a coordinator built with
> `pendValidation: 'none'` (the Quereus adapter's legacy multi-tree commit, which has no statements
> to re-execute), carry bare transforms and are therefore not re-checkable, which is what
> `ClusterConsensusConfig.unvalidatablePendPolicy` decides (see
> [internals.md](internals.md), "A node that can re-check a transaction never skips the check
> silently").

The `ITransactor` interface needs updates to support transaction validation:

```typescript
// In db-core/src/transactor.ts

export type PendRequest = {
  transaction: Transaction;        // Full transaction for replay/validation
  operationsHash: string;          // Hash of ALL operations (entire transaction)
  blocks: Array<{                  // Which blocks this peer should coordinate
    blockId: BlockId;
    rev: number;                   // Expected revision
  }>;
  policy: {
    superclusterNominees?: Set<PeerId>; // For multi-collection consensus
  };
};

export interface ITransactor {
  // ... existing methods ...

  // PEND: Validate and prepare transaction
  pend(request: PendRequest): Promise<{ success: boolean; error?: string }>;

  // Query cluster nominees for GATHER phase
  queryClusterNominees(clusterId: ClusterId): Promise<Set<PeerId>>;
}
```

### 7. Transaction Validator (cluster participants)

> **Deployment status — validation is not wired anywhere in production.** `ClusterMember` takes an
> optional validator (`NodeOptions.validator` → `clusterMember({ … validator })`), and
> `validatePendOperations` returns success when none is configured. No composition root supplies one:
> `createQuereusValidator` is exported from the plugin root but called only by tests, and neither the
> reference-peer CLI nor the plugin's collection factory constructs a validator. So every deployed
> cluster member currently re-validates **nothing** at pend — no signature check, no schema-hash
> check, no operations-hash check. The mechanism below is fully implemented and proven across a live
> in-process cluster (`db-p2p/test/mesh-client-signature-enforcement.spec.ts`, via
> `MeshOptions.validatorFactory`); what is missing is a deployment that turns it on. Tracked as
> backlog `feat-no-deployment-validates-transactions-at-pend`.

Cluster participants validate transactions by re-executing:

```typescript
// In db-p2p or similar (cluster participant logic)
export class TransactionValidator {
  constructor(
    private coordinator: TransactionCoordinator,
    private engines: Map<string, ITransactionEngine>
  ) {}

  async validate(request: PendRequest): Promise<ValidationResult> {
    const { transaction, operationsHash, blocks } = request;

    // 1. Get the stamp to verify engine and schema
    const stamp = await this.getStamp(transaction.stampId);
    if (!stamp) {
      return { valid: false, reason: 'Unknown transaction stamp' };
    }

    // 2. Verify engine matches
    const engine = this.engines.get(stamp.engineId);
    if (!engine) {
      return {
        valid: false,
        reason: `Unknown engine: ${stamp.engineId}`
      };
    }

    // 3. Verify schema hash (engine-specific)
    const localSchemaHash = await engine.getSchemaHash();
    if (localSchemaHash !== stamp.schemaHash) {
      return {
        valid: false,
        reason: `Schema mismatch: local=${localSchemaHash}, stamp=${stamp.schemaHash}`
      };
    }

    // 3.5. Check a `convergent` lane claim against this node's ceiling — the catalog
    //      step 3 just proved equal, and no re-execution needed (see the bound below)
    if (transaction.lane === 'convergent' && engine.laneCeiling
        && await engine.laneCeiling(transaction) === 'serializable') {
      return {
        valid: false,
        reason: 'Lane mismatch: transaction claims convergent, this node computes serializable',
        validity: {}
      };
    }

    // 4. Verify read dependencies (optimistic concurrency control)
    for (const read of transaction.reads) {
      const currentRevision = await this.getBlockRevision(read.blockId);
      if (currentRevision !== read.revision) {
        return {
          valid: false,
          reason: `Stale read: block=${read.blockId}, expected=${read.revision}, current=${currentRevision}`
        };
      }
    }

    // 5. Re-execute transaction statements through engine
    // This creates a temporary coordinator state for validation
    const tempCoordinator = this.createTempCoordinator();
    const engine = this.engines.get(stamp.engineId)!;

    await engine.execute(transaction);

    // 6. Collect ALL operations from temp coordinator's trackers
    const localOperations = await tempCoordinator.collectOperations(transaction.stampId);

    // 7. Compute hash of ALL operations (entire transaction), using the SHARED
    //    canonical module so an honest sender and this validator hash identical bytes.
    const localOperationsHash = await hashOperations(localOperations);

    // 8. Compare with sender's operations hash. Two distinct failure causes (see the
    //    normative spec below and TransactionValidator): a FORMAT-VERSION difference
    //    (the `ops.vN:` token disagrees) is unsupported-version skew — a legible,
    //    diagnosable error, NOT the ambiguous content-mismatch; a same-version byte
    //    difference is a genuine operations mismatch.
    if (localOperationsHash !== operationsHash) {
      const senderVersion = opsHashVersion(operationsHash);
      if (senderVersion !== OPS_HASH_VERSION) {
        return {
          valid: false,
          reason: `Unsupported operations-hash format version: local=${OPS_HASH_VERSION}, sender=${senderVersion ?? 'unrecognized'}`
        };
      }
      return {
        valid: false,
        reason: `Operations hash mismatch: local=${localOperationsHash}, sender=${operationsHash}`
      };
    }

    // 9. Validation succeeded - PEND the blocks this peer coordinates
    for (const { blockId, rev } of blocks) {
      await this.transactor.pend({
        transaction,
        operationsHash,
        blocks: [{ blockId, rev }],
        policy: request.policy
      });
    }

    return { valid: true };
  }

  private createTempCoordinator(): TransactionCoordinator {
    // Create a temporary coordinator for validation
    // Uses same collections but isolated tracker state
    return new TransactionCoordinator(
      this.transactor,
      new Map(this.coordinator.collections),
      this.engines
    );
  }

  // See "Operations Hash — Canonical Serialization" below: the deterministic hash is
  // the shared db-core/src/transaction/operations-hash.ts, imported by BOTH the
  // coordinator and the validator so the two sides cannot diverge. Do not inline a
  // second copy here — a private per-class hash is exactly the drift this module removes.
  private async hashOperations(operations: Operation[]): Promise<string> {
    return hashOperations(operations); // from ./operations-hash.js
  }
}
```

**The lane step (3.5) checks a ceiling, not the writer's lane.** `TransactionValidator.validate` asks the engine for the strictest lane its own catalog allows the statements (`ITransactionEngine.laneCeiling`, optional) and refuses only a `convergent` claim the engine computes as `serializable`; a `serializable` claim, or an absent one from a writer on an older build, is never checked, and an engine without the method (the `ActionsEngine`) is not asked. The refusal is a validity judgement, marked like the other five, so the writer sees `ValidityRejectedError`, which `classifyCommitFailure` classes as a final `rejected`. A throw out of the engine is an unmarked `validator-fault` reject: the node could not judge. The check is bounded by what a member can see — the replicated statements carry no key's provenance, no value the writer read, and not which columns an UPDATE assigned — so a writer that lies about any of those passes it; see [§What a member verifies](#what-a-member-verifies).

## Operations Hash — Canonical Serialization

> **Normative.** The authoritative implementation is
> `db-core/src/transaction/operations-hash.ts` (`hashOperations`,
> `canonicalStringify`, `collectOperations`). The pseudocode elsewhere in this
> document is illustrative; where it disagrees with that module, the module wins.
> Every implementation that produces or verifies an operations hash MUST hash the
> identical bytes defined here, or two honest nodes will reject each other.

The **operations hash** is the fingerprint a coordinator sends in
`PendRequest.operationsHash` and every validator independently recomputes and
compares to agree that a transaction's operations match. It is recomputed fresh
on both sides and is **never persisted** — distinct from `transaction.id`
(`createTransactionId`, a hash of `stamp.id + statements + reads + hlc + lane`) which IS
written into logs and block references. Because the ops-hash is not in history,
changing its format cannot retroactively invalidate committed transactions.

### The bytes (v1)

1. **Collect** every block operation across all collections into a flat list
   (`collectOperations`). Each operation is one of:
   `{ type:'insert', collectionId, blockId, block }`,
   `{ type:'update', collectionId, blockId, operations }`,
   `{ type:'delete', collectionId, blockId }`.
2. **Sort** by the tuple **`(collectionId, blockId, type)`** — plain string
   comparison on `collectionId` then `blockId`, and a fixed type rank
   `insert < update < delete` as the final tiebreak (the semantic apply order).
   This makes the sequence independent of the order operations were collected in.
3. **Canonically stringify** the sorted list (`canonicalStringify`): recursively
   **sort object keys** ascending, but **preserve array element order** (a
   `BlockOperations` list `[entity, index, deleteCount, inserted]` is ordered and
   semantically meaningful). Leaf semantics mirror `JSON.stringify`
   (`undefined`/function/symbol object-values dropped, the same in arrays encode
   as `null`, non-finite numbers as `null`).
4. **Hash** the resulting string with SHA-256, encoded base64url (`hashString`).
5. **Wrap** the hash in a versioned token: **`ops.v1:<hash>`**. The exact string
   fed into step 4 (steps 1–3, WITHOUT the token) is available as
   `canonicalOperationsPayload(operations)`.

### Two dimensions must both match

Two honest nodes agree only if BOTH of these line up — the docs name them together
because either one drifting produces a different hash:

- **`engineId`** (stamped in the `TransactionStamp`, e.g. `quereus@0.5.3`) versions
  the *operation content* an engine derives from the same statements.
- the **ops-hash format version** — the `vN` in the `ops.vN:` token, a single
  exported constant `OPS_HASH_VERSION` — versions the *serialization of that
  content into bytes* (the sort key, `canonicalStringify` rules, and the hash step
  above).

### Version skew is detected, not silently rejected

A validator reads the sender's declared version off the token (`opsHashVersion`).
When it differs from the local `OPS_HASH_VERSION` — a foreign `vN`, a bare legacy
`ops:` token, or an unparseable string — the validator returns a **distinct
"unsupported operations-hash format version" error** naming local vs. sender,
rather than the ambiguous `Operations hash mismatch`. A malformed or absent token
is treated as an unsupported/foreign version, **never** as an accidental content
match.

This is **detection only.** A node does *not* cross-compute historical formats: it
recognizes that a peer speaks a different version, but cannot reproduce that peer's
bytes. A mixed-version cluster therefore fails **legibly**, not interoperably;
multi-version compatibility is future work if rolling upgrades become supported.

### Forward dependency: client signatures

A future client signature (`design-client-transaction-signatures`) is intended to
cover the canonical serialized byte form pinned here. Bind it to
`canonicalOperationsPayload(...)` (paired with `OPS_HASH_VERSION` to record which
format the bytes belong to) so the signature covers the **same** bytes the
validators hash, rather than re-deriving the serialization and risking drift.

## Package Structure

### Dependency Diagram

```
┌──────────────────────────────────────────────────────────────┐
│                                                              │
│  ┌─────────┐                    ┌─────────┐                 │
│  │ quereus │                    │ db-core │                 │
│  │ (core)  │                    │ (core)  │                 │
│  └────┬────┘                    └────┬────┘                 │
│       │                              │                      │
│       │         ┌────────────────────┴──────────┐           │
│       │         │                               │           │
│       │         ▼                               ▼           │
│       │  ┌──────────────┐              ┌───────────┐        │
│       └─▶│  quereus-    │              │  db-p2p   │        │
│          │  plugin-     │              │           │        │
│          │  optimystic  │              └─────┬─────┘        │
│          └──────┬───────┘                    │              │
│                 │                            │              │
│                 └────────────┬───────────────┘              │
│                              │                              │
│                              ▼                              │
│                      ┌───────────────┐                      │
│                      │  Application  │                      │
│                      │  (uses all)   │                      │
│                      └───────────────┘                      │
│                                                              │
└──────────────────────────────────────────────────────────────┘
```

### db-core
**Responsibilities**:
- Transaction types (TransactionStamp, Transaction)
- TransactionCoordinator for applying actions and orchestrating consensus
- TransactionSession for incremental transaction building
- Built-in ActionsEngine (for testing)
- ITransactionEngine interface
- Block operation extraction from collections

**Key Files**:
- `packages/db-core/src/transaction/transaction.ts` - Transaction types (TransactionStamp, Transaction, StampId)
- `packages/db-core/src/transaction/coordinator.ts` - TransactionCoordinator (applyActions, commit, commitEntry, rollback)
- `packages/db-core/src/transaction/session.ts` - TransactionSession (execute, commit, rollback)
- `packages/db-core/src/transaction/actions-engine.ts` - Built-in ActionsEngine
- `packages/db-core/src/transactor/transactor.ts` - Updated PendRequest with transaction validation

**Dependencies**: None (core package)

### quereus
**Responsibilities**:
- VirtualTableContext extension (sql, params)
- Deterministic execution mode
- "with context" clause support

**Modified Files**:
- `@quereus/quereus/src/parser/parser.ts` - Parse "with context" clause

  (Only the parser arm exists today. The `VirtualTableContext` extension — adding `sql` and
  `params` fields and enforcing deterministic execution — has no counterpart in the current
  Quereus tree: no such type is declared there, and the two files this manifest originally
  named — *src/vtab/context.ts* and *src/execution/executor.ts* — were never created.)

**Dependencies**: None (core package)

### quereus-plugin-optimystic
**Responsibilities**:
- OptimysticModule (VirtualTableModule using db-core Trees)
- QuereusEngine (implements ITransactionEngine)
- Schema hashing (for validation)
- Integration with TransactionCoordinator
- P2P integration

**Key Files**:
- `packages/quereus-plugin-optimystic/src/optimystic-module.ts` - OptimysticModule (VirtualTableModule implementation)
- `packages/quereus-plugin-optimystic/src/types.ts` - Module types
- `packages/quereus-plugin-optimystic/src/transaction/quereus-engine.ts` - QuereusEngine (executeStatement, execute, getSchemaHash)
- `packages/quereus-plugin-optimystic/src/plugin.ts` - Integrates module + coordinator + p2p

**Dependencies**: quereus, db-core, db-p2p

### db-p2p
**Responsibilities**:
- NetworkTransactor implementation
- Support for multi-collection consensus (GATHER phase)
- Cluster nominee queries
- Transaction validation (re-execution through engines)
- No SQL-specific knowledge (engine-agnostic)

**Modified Files**:
- `packages/db-core/src/transactor/network-transactor.ts` - Updated PendRequest handling, GATHER phase support
- `packages/db-core/src/transaction/validator.ts` - Generic transaction validator (uses ITransactionEngine)

  (Both landed in `db-core` rather than `db-p2p` as this manifest originally planned.)

**Dependencies**: db-core

## Implementation Phases

### Phase 0: Nomenclature Alignment (db-core)
**Goal**: Align all existing code with Operation/Action/Transaction hierarchy

**Context**: The codebase uses "ActionId/ActionRev" as the canonical type names, renamed from the earlier "TrxId/TrxRev" (no alias was kept for those two — unlike `TrxBlocks` and its siblings in `network/struct.ts`, which do remain as deprecated aliases).

**Tasks**:
- [x] Audit all uses of "Trx", "TrxId", "transaction" in db-core
- [x] Rename to use "Action" terminology consistently
- [x] Update type names: `TrxId` → `ActionId` (no alias kept)
- [x] Update function names: `getTrxId()` → `getActionId()`
- [x] Update comments and documentation
- [x] Ensure "transaction" is reserved for the new multi-collection concept
- [x] Update tests to use new nomenclature (renamed generate-*-trx-id.ts to generate-*-action-id.ts)
- [x] Verify no breaking changes to public API (deprecated aliases maintained for backward compatibility)

**Deliverable**: Consistent nomenclature throughout db-core, ready for Transaction layer

### Phase 1: Transaction Infrastructure (db-core)
**Goal**: Establish transaction types and basic infrastructure

**Tasks**:
- [x] Define TransactionStamp type (peerId, timestamp, schemaHash, engineId)
- [x] Define Transaction type (stamp, statements, reads, id)
- [x] Define StampId type and createStampId() helper
- [x] Update Action type to include transaction: StampId field
- [x] Implement ActionsEngine (executeStatement, execute)
- [x] Implement TransactionSession (execute, commit, rollback)
- [x] Basic tests for transaction structure

**Deliverable**: db-core has transaction infrastructure with stamp/CID separation

### Phase 2: Multi-Collection Coordinator (db-core)
**Goal**: Implement multi-collection transaction coordination

**Tasks**:
- [x] Implement TransactionCoordinator.applyActions() (called by engines)
- [x] Implement TransactionCoordinator.commit() (orchestrates PEND/COMMIT)
- [x] Implement TransactionCoordinator.rollback() (clears trackers)
- [x] Implement operation collection from trackers (in commit() method)
- [x] Implement operation hashing (hashOperations() method)
- [x] Implement critical cluster identification (via Log.open() and chain.getTail())
- [x] Implement GATHER phase (gatherPhase() method - skips for single collection)
- [x] Implement PEND phase (pendPhase() method - sends transaction + operationsHash + superclusterNominees)
- [x] Implement COMMIT phase (commitPhase() method - commits to all critical blocks)
- [x] Update PendRequest type (transaction, operationsHash, superclusterNominees)
- [x] Tests for multi-collection coordination with ActionsEngine (comprehensive test suite in transaction.spec.ts)

**Deliverable**: Can coordinate transactions across multiple collections ✅

### Phase 3: Network Support (db-p2p)
**Goal**: Add network support for multi-collection consensus and validation

**Tasks**:
- [x] Update PendRequest type in ITransactor interface (includes transaction, operationsHash, superclusterNominees)
- [x] Implement TransactionValidator (generic, engine-agnostic) in db-core/src/transaction/validator.ts
  - [x] Verify stamp.engineId matches local engine
  - [x] Verify stamp.schemaHash matches local schema
  - [x] Verify read dependencies (checks `Transaction.reads` against current block state via `BlockStateProvider`)
  - [x] Re-execute transaction through engine
  - [x] Compute operations hash from temp coordinator
  - [x] Compare with sender's operations hash
- [x] Extend NetworkTransactor for GATHER phase (queryClusterNominees method)
- [x] Implement cluster nominee queries (in network-transactor.ts)
- [ ] Add nominee reasonableness checks (spot-checking nominees from other neighborhoods)
- [x] Tests for transaction validation (in transaction.spec.ts)

**Deliverable**: Multi-collection transactions work over network with validation (mostly complete)

### Phase 4: Quereus Engine (quereus-plugin-optimystic) ✓ COMPLETE
**Goal**: Implement QuereusEngine for SQL transaction execution

**Implementation**: `packages/quereus-plugin-optimystic/src/transaction/quereus-engine.ts`

**Tasks**:
- [x] Define QuereusStatements type (array of {sql, params})
- [x] Implement QuereusEngine class
  - [x] Constructor takes QuereusDatabase and TransactionCoordinator
  - [x] execute() - execute all statements from Transaction
  - [x] getSchemaHash() - query schema and hash
- [x] Implement schema hash caching (avoid recomputing if unchanged)
- [x] Tests for QuereusEngine (11 tests in quereus-engine.spec.ts)

**Deliverable**: QuereusEngine can execute and validate SQL transactions

### Phase 5: Optimystic Module Integration (quereus-plugin-optimystic) ✅
**Goal**: Integrate TransactionSession into OptimysticModule

**Tasks**:
- [x] Update TransactionBridge to use TransactionSession
  - [x] Add `configureTransactionMode(coordinator, engine, schemaHashProvider)` method
  - [x] Create TransactionSession in `beginTransaction()` when configured
  - [x] Use session's stampId as transactionId
  - [x] Forward statements to session via `session.execute()`
  - [x] Commit through session in `commitTransaction()`
  - [x] Rollback through session in `rollbackTransaction()`
- [x] Log SQL statements to session in xUpdate (via `addStatement()`)
- [x] StampId created by TransactionSession with:
  - [x] peerId from CollectionFactory
  - [x] timestamp from Date.now()
  - [x] schemaHash from schemaHashProvider
  - [x] engineId = QUEREUS_ENGINE_ID

**Deliverable**: SQL statements flow through TransactionSession → Coordinator ✅

### Phase 6: StampId() UDF (quereus-plugin-optimystic)
**Goal**: Expose StampId() UDF for SQL users

**Tasks**:
- [x] Implement StampId() UDF in Quereus (functions/transaction-id.ts)
- [x] Pass stampId through VirtualTableContext (via TransactionBridge)
- [x] Document usage (for deduplication, auditing) - documented in README.md
- [x] Tests for StampId() UDF (transaction-id.spec.ts - comprehensive test suite)

**Deliverable**: Users can access transaction stamp ID in SQL ✅

### Phase 7: Integration & Testing
**Goal**: End-to-end integration and testing

**Implementation**: `packages/quereus-plugin-optimystic/test/distributed-transaction-validation.spec.ts`

**Tasks**:
- [x] Integrate TransactionCoordinator with OptimysticModule (via existing TransactionBridge)
- [x] Add validation to cluster consensus handlers (TransactionValidator integrated into ClusterMember)
- [x] End-to-end tests with multiple peers (3-node mesh with FileRawStorage)
- [x] Test constraint validation across network (CHECK constraints validated on each peer)
- [x] Test local schema enforcement (column visibility based on local schema)
- [x] Test schema hash mismatch rejection (TransactionValidator rejects mismatched schema hashes)
- [x] Test stale read detection (write-skew detection, non-existent block creation, backward compat with empty reads)
- [x] Test multi-collection atomicity (table + index collection coordination)
- [x] Test StampId-based non-repeatability via WITH CONTEXT
- [x] Fix connection dropout causing self-coordination (retry logic in findCoordinator)
- [x] Add early abort for rejection super-minority (ClusterCoordinator aborts when rejections exceed threshold)
- [x] Upgrade QuereusEngine schema hash to SHA-256 (using @noble/hashes)
- [x] Add validator option to createLibp2pNode (passes through to ClusterMember)
- [x] Implement self-coordination guard (see "Coordinator Selection and Network Resilience" section)
- [ ] Performance testing and optimization

**Test Coverage**:
- `should validate CHECK constraints independently on each peer` - Verifies constraints enforced everywhere
- `should enforce non-repeatability using StampId via WITH CONTEXT` - Demonstrates idempotency pattern
- `should coordinate multi-collection transactions (table + index)` - Tests INSERT/UPDATE/DELETE across collections
- `should verify file storage persistence across operations` - Confirms FileRawStorage works
- `should handle sequential transactions with constraints from multiple nodes` - Tests sequential updates with CHECK constraint validation
- `should demonstrate local schema enforcement (column visibility)` - Verifies local schema filters columns from replicated data

**Network Resilience Fix**: Added retry logic (3 attempts, 500ms delay) to `findCoordinator()` to handle temporary connection dropouts that were causing nodes to incorrectly self-coordinate.

**Deliverable**: Fully functional SQL-validated distributed transactions (core tests complete, advanced validation pending)

## Design Decisions

### 1. Nomenclature: Operation → Action → Transaction
- **Operation**: Block-level mutation (lowest level)
- **Action**: Collection-level mutation (middle level)
- **Transaction**: Multi-collection mutation (highest level)

This hierarchy clarifies the abstraction layers and makes the code more maintainable.

### 2. No Global Transaction Log
Transactions are recorded in each affected collection's log, not a separate global log. This maintains scalability - no single bottleneck for all transactions.

### 3. Critical Cluster Consensus via GATHER Phase
Instead of a persistent "supercluster", we use a temporary coordination:
- GATHER phase collects nominees from all critical clusters
- Merged nominee list used for consensus
- Nodes spot-check nominees from other neighborhoods
- No persistent supercluster structure needed

### 4. Pluggable Transaction Engines
The transaction statements are engine-specific, allowing:
- SQL validation (QuereusEngine)
- Other rule systems (future)
- Built-in ActionsEngine (testing)

This keeps db-core generic while enabling powerful validation.

### 5. Engine Takes Coordinator, Not Vice Versa
Engines take the coordinator as a constructor argument:
- Coordinator is the "database" - the core abstraction
- Engines are statement translators/executors
- Engines call `coordinator.applyActions()` to execute
- Clean separation: coordinator doesn't know about engines during construction

### 6. Actions Carry Transaction Stamp ID
Actions include `transaction: StampId` field:
- StampId is stable throughout transaction lifecycle
- Used to track which actions belong to which transaction
- Validators can look up full Transaction by stampId if needed

### 7. Transaction Stamp vs Transaction ID
Two distinct identifiers serve different purposes:
- **Stamp ID** (`stamp.id`): Created at BEGIN (hash of peerId + timestamp + schemaHash + engineId + expiration + nonce), stable throughout, exposed to users via `StampId()` UDF; re-derived and integrity-checked by the validator
- **Transaction ID** (`transaction.id`): Computed at COMMIT (hash of stamp.id + statements + reads + hlc + lane), final immutable identity, used in logs
- Both are hashes, both are internal to their respective structures
- Stamp contains: peerId, timestamp, schemaHash, engineId, expiration, nonce, id
- Transaction contains: stamp, statements, reads, id

### 8. Blocks Don't Receive Operations, They Validate Transactions
Key insight: Blocks don't need the full operation details during PEND:
- Send full Transaction (statements) for replay
- Send operations hash (single hash for entire transaction)
- Send which blocks this peer should coordinate
- Receiving node replays transaction, computes own operations hash
- If hashes match → validation succeeds
- Broader validation: every participant validates entire transaction

### 9. Schema Hash in Transaction Stamp
Schema hash is part of the stamp (not transaction):
- Computed at transaction BEGIN
- All participants must match for validation to succeed
- Engine-specific: QuereusEngine serializes catalog, ActionsEngine may use collection list
- Cached to avoid recomputing if schema unchanged

### 10. Read Tracking at Block Level
Track reads at block granularity:
- Simpler implementation
- Sufficient for optimistic concurrency control
- Can refine to row-level later if needed

### 11. Performance Trade-offs
Accept cost of re-executing statements on cluster participants:
- Still better than blockchain (not everyone replicates everything)
- Only cluster participants for affected blocks re-execute
- Broader validation: each participant validates entire transaction
- Can optimize later with Merkle trees, sampling, caching

### 12. Commit Certificate Is Authoritative; Reactivity Notifications Are Hints
The cluster-consensus **commit certificate** — the set of per-member `approve` commit signatures the
cohort produced under the GATHER-phase super-majority (`ClusterRecord.commits`, assembled in
`cluster-repo.ts`) — is the **single authoritative** proof that a commit happened. It is the only
thing minted by consensus, and the only thing a peer must trust to accept a revision.

The cohort-topic **reactivity notifications** layered on top (see `docs/reactivity.md`,
`docs/cohort-topic.md`) are **hints only**: a fast wake-up that a collection changed. They carry no
new authority. A notification's signature is **bit-for-bit the commit certificate's threshold
signature** (`CommitCert.thresholdSig`) — reactivity **reuses** it and **never re-signs**. The local
change-notifier bridge (`local-change-notifier-bridge`) forwards the commit cert into the origination
hook unchanged (`CommitCert { thresholdSig, signers, minSigs, signedPayload }`), and every forwarder
relays it unmodified. The cert also carries `signedPayload` — the exact preimage of that threshold
signature, the per-member commit-vote bytes `utf8(commitHash + ":approve")` — and reactivity sets
`NotificationV1.digest` to its base64url so a subscriber's threshold-verify recomputes the cohort check
over exactly those bytes (`commitHash = base64url(sha256(messageHash ‖ canonicalJson(message) ‖
canonicalJson(promises)))`). Consequences:
- A subscriber that misses or distrusts a notification loses nothing it cannot recover by reading the
  authoritative committed state directly — notifications accelerate, they never gate.
- A compromised forwarder can drop or delay a notification but **cannot forge** one: it would have to
  produce a valid `k − x` threshold signature it does not hold.
- Because the bytes are the commit cert's, a notification is verifiable against the same cohort
  `MembershipCertV1` the commit cert is, with no separate signing key or trust root.

## Success Criteria

1. **Multi-Collection Atomicity of Intent**: Transactions affecting multiple collections (table + indexes) pend under one content-addressed identity; normally all commit, and on the rare permanent partial landing the split is reported (`committedCollections` / `failedCollections`) for reconciliation, never silently claimed as success (see correctness.md Theorem 3)
2. **Statement Validation**: Validators re-execute statements and verify operations match
3. **Schema Consistency**: All peers reject transactions with schema mismatches (via stamp.schemaHash)
4. **Deterministic Execution**: Same statements produce same operations on all peers
5. **Conflict Detection**: Stale reads detected and rejected
6. **Critical Cluster Consensus**: All log tail clusters participate in consensus
7. **Pluggable Engines**: ActionsEngine and QuereusEngine both work
8. **Operations Hash Validation**: Single hash validates entire transaction across all blocks
9. **Stamp/ID Separation**: Stamp.id stable throughout (created at BEGIN), transaction.id computed at commit
10. **Engine-Agnostic Validation**: db-p2p validates any engine through ITransactionEngine interface

## Key Architectural Insights

### 1. Scalability Through Decentralization
No global transaction log - each collection maintains its own log. Transactions are recorded in all affected collection logs, maintaining scalability.

### 2. Temporary Supercluster Coordination
Critical clusters form temporary consensus groups via GATHER phase, not persistent superclusters. This avoids creating new bottlenecks.

### 3. Separation of Mechanism and Policy
- **db-core**: Provides mechanism (TransactionCoordinator, TransactionSession, ITransactionEngine)
- **quereus-plugin-optimystic**: Provides policy (QuereusEngine, schema hashing)
- **db-p2p**: Provides transport and validation (engine-agnostic)

This separation enables:
- Testing multi-collection transactions without SQL (ActionsEngine)
- Alternative validation strategies (different engines)
- Reuse of components across different use cases

### 4. Statements as Unit of Validation
Transactions are validated by re-executing statements, not by comparing operations directly:
- Validators replay transaction statements through their local engine
- Compute operations hash from resulting operations
- Compare hash with sender's hash
- Ensures semantic correctness, not just structural correctness

### 5. Layered Architecture
Clear separation between layers with simplified dependencies:
- **Engine Layer**: Translates statements → actions (QuereusEngine, ActionsEngine). Engines take coordinator as constructor argument.
- **Coordinator Layer**: Mostly unaware of statements - just manages collections. Applies actions to collections, orchestrates consensus phases.
- **Session Layer**: Container for statements, creates stamp at BEGIN, enlists engine to translate statements, commits by creating Transaction and calling coordinator.commit()
- **Network Layer**: Validates and distributes transactions (db-p2p)

### 6. Operations Hash for Efficiency
Single hash validates entire transaction:
- Avoids sending full operation details to every block
- Each validator computes hash from their replay
- Broader validation: every participant validates entire transaction
- Detects Byzantine faults or bugs in statement execution

## Putting It All Together: Example Flow

### Scenario
Client executes: `INSERT INTO users (id, name) VALUES (1, 'Alice')`

This affects:
- Main table collection (users)
- Index collection (users_by_name)

### Step-by-Step Flow

**1. BEGIN Transaction (quereus-plugin-optimystic)**
```typescript
// User calls:
await db.execute("BEGIN");

// OptimysticModule creates TransactionStamp:
const stamp: TransactionStamp = {
  peerId: coordinator.getPeerId(),
  timestamp: Date.now(),
  schemaHash: await quereusEngine.getSchemaHash(), // Cached
  engineId: 'quereus@0.5.3'
};
// Create TransactionSession (stamp creation is async due to SHA-256 hashing):
const session = await TransactionSession.create(coordinator, engine, peerId, schemaHash);
```

**2. Execute Statement (quereus-plugin-optimystic)**
```typescript
// User calls:
await db.execute("INSERT INTO users (id, name) VALUES (1, 'Alice')");

// Session executes statement:
await session.execute("INSERT INTO users (id, name) VALUES (1, 'Alice')");

// QuereusEngine.executeStatement() called:
// - Translates SQL to actions:
//   - users collection: INSERT action
//   - users_by_name collection: INSERT action
// - Calls coordinator.applyActions([...], stampId)

// Coordinator.applyActions() called:
// - Applies actions to collections immediately (local snapshot)
// - Actions tagged with stampId
// - Operations recorded in collection trackers
```

**3. COMMIT Transaction (quereus-plugin-optimystic)**
```typescript
// User calls:
await db.execute("COMMIT");

// Session.commit() called:
// - Compiles accumulated statements
// - Creates Transaction:
const transaction: Transaction = {
  stamp,
  statements: ["INSERT INTO users (id, name) VALUES (1, 'Alice')"],
  reads: [], // TODO: Track reads
  hlc,  // clockOf(transactor).now(), minted at commit
  id: createTransactionId(stamp.id, statements, [], hlc)
};

// - Calls coordinator.commit(transaction)
```

**4. GATHER Phase (db-core TransactionCoordinator)**
```typescript
// Coordinator.commit() called:
// - Collects operations from trackers (users, users_by_name)
// - Computes operations hash (single hash for ALL operations)
// - Groups operations by block
// - Identifies critical clusters:
//   - users collection → log tail block 0xABCD
//   - users_by_name collection → log tail block 0x1234

// GATHER phase (multi-collection):
// - Query 0xABCD cluster → nominees: {peer1, peer2, peer3}
// - Query 0x1234 cluster → nominees: {peer4, peer5, peer6}
// - Supercluster: {peer1, peer2, peer3, peer4, peer5, peer6}
```

**5. PEND Phase (db-p2p NetworkTransactor)**
```typescript
// Send PendRequest to all affected block clusters:
const pendRequest: PendRequest = {
  transaction,
  operationsHash: "0xABCDEF...", // Hash of ALL operations
  blocks: [
    { blockId: "0xABCD", rev: 5 },  // users log tail
    { blockId: "0x1234", rev: 3 }   // users_by_name log tail
  ],
  policy: { superclusterNominees: {peer1, peer2, peer3, peer4, peer5, peer6} }
};

// Each cluster participant validates:
// 1. Get stamp from transaction.stamp
// 2. Verify stamp.engineId matches local engine
// 3. Verify stamp.schemaHash matches local schema
// 4. Verify read dependencies
// 5. Create temp coordinator for validation
// 6. Re-execute transaction through QuereusEngine
// 7. Collect ALL operations from temp coordinator
// 8. Compute operations hash
// 9. Compare with sender's operationsHash
// 10. If match → PEND succeeds, else reject
```

**6. COMMIT Phase (db-p2p NetworkTransactor)**
```typescript
// Send commit to critical clusters:
// - 0xABCD cluster (users log tail)
// - 0x1234 cluster (users_by_name log tail)

// Each critical cluster:
// - Achieves consensus among supercluster
// - All must succeed for transaction to commit
// - If any fails, entire transaction aborts
```

**7. PROPAGATE & CHECKPOINT Phases**
```typescript
// Notify all block clusters of success
// Clusters finalize their local changes
// Append to collection logs:
// - users log: records actions with transaction.id
// - users_by_name log: records actions with transaction.id

// Each log entry includes:
// - Transaction ID
// - Actions for that collection
// - Transaction metadata (for future validators)
```

### What This Achieves

✅ **Atomicity of intent**: both collections pend under one transaction id; normally both commit, and a rare partial landing is reported (`committedCollections` / `failedCollections`) for reconciliation, not silently claimed (see [correctness.md](correctness.md) Theorem 3)
✅ **Validation**: All cluster participants verified the INSERT is valid
✅ **Constraint Checking**: PRIMARY KEY uniqueness validated
✅ **Index Consistency**: Index updated with the main table under one intent (eventual visibility; a partial landing is reported for reconciliation)
✅ **Determinism**: All validators got same result from re-execution
✅ **Scalability**: No global transaction log, no single bottleneck

## Coordinator Selection and Network Resilience

### The Coordinator Selection Problem

When a node needs to store or retrieve a block, it must find a coordinator for that block's key. The coordinator is typically chosen from FRET neighbors responsible for that key's position in the DHT. However, network conditions can temporarily disrupt connections, leading to incorrect coordinator selection.

### Current Implementation

The `findCoordinator()` method in `Libp2pKeyPeerNetwork` uses this priority order:

1. **Own replica, for a read**: a read (`intent: 'read'`) of a key this node is responsible for — self is in the key's cohort, not excluded, and `shouldAllowSelfCoordination('read')` allows it — returns self, ahead of the cache (`selfReadVerdict` in `packages/db-p2p/src/libp2p-key-network.ts`). The cache holds only remote picks, and every commit writes one, so consulting it first sent a responsible node's reads to another machine for the life of the entry. See *Read vs Write Considerations* below.
2. **Cache hit**: Return cached coordinator if valid and not excluded
3. **Connected FRET neighbors**: Prefer FRET neighbors that are currently connected
4. **Any connected peer**: Fallback to any connected peer
5. **Self-coordination**: Last resort, select self as coordinator

**Retry Logic**: If no connections are found, retry up to 3 times with 500ms delay before self-selection. This handles temporary connection dropouts. The retry is **skipped** when nothing could arrive during it: no non-self FRET neighbour for the key (after exclusions and bans) and no dial `queued`/`active` in libp2p's dial queue. Such a lookup drops straight to the self-coordination tier on the first attempt.

### Self-Coordination: The Danger

Self-coordination is dangerous because it can lead to:
- **Data isolation**: Node creates blocks that peers can't discover
- **Consensus violations**: Writes succeed without quorum
- **Fork creation**: Parallel "truths" emerge in the network

### Self-Coordination Guard (Design)

We need strict criteria before *preferring* self-coordination. The principle: **If we've ever seen a larger network, assume our connectivity is the problem, not the network shrinking.**

But a refusal is not free, and not every refusal is backed by evidence. The guard therefore produces two grades of "no":

- **Hard** — there is a positive reason to refuse: an operator switched self-coordination off, or FRET reports a partition and the caller wants to *write*. The lookup fails with `SELF_COORDINATION_BLOCKED`.
- **Deferrable** — self is simply not the *preferred* coordinator, but nothing says serving from our own replica is unsafe. Selection keeps looking for a better peer; if none is found, the last-resort tier returns self and logs a degraded-fallback warning.

`grace-period-not-elapsed` is deferrable for reads *and* writes because it is a clock, not evidence: the same node, with the same FRET table and the same zero connections, is allowed to self-coordinate the moment `gracePeriodMs` passes. Failing the caller only postpones the isolated write by up to the grace period — it does not prevent it, because nothing below the guard refuses it. A cohort of at most one peer (this node alone, or a lookup that named nobody) runs no consensus and commits alone, answered as durability class `local` or `unrouted` (`pendSolo` and `commitSolo` in `packages/db-p2p/src/repo/coordinator-repo.ts`) — unless the write asked not to be (`PendRequest.refuseSolo`, which only the offline queue sets) and the node knows it is not alone, when it is refused ([offline-sync.md §When to submit: the reachability gate](offline-sync.md#when-to-submit-the-reachability-gate)). `allowClusterDownsize` (`clusterPolicy.allowDownsize`) has no effect on that path: it decides only whether a cohort of two or more members smaller than the configured `clusterSize` may run consensus (`executeTransaction` in `packages/db-p2p/src/repo/cluster-coordinator.ts`). Whether any other lone write should be refused is owned by backlog `feat-replay-mode-collections-merge-divergent-histories`, which proposes deciding it per lane. Worse, the default grace period (30s) equals the default transaction budget (30s), so "wait it out" is not available either; a hard refusal simply converts a fast failure into a total one.

Reads are never denied their own replica except by the explicit `disabled` switch. A read coordinates no mutation, and the layers below already report how good the answer is — `CoordinatorRepo.fetchBlockFromCluster` short-circuits a self-only cohort as *conclusive* (unless the read's floor names a block it does not hold, which comes back flagged `'named-by-log'`), and a cohort it cannot reach comes back flagged `unavailable`. Raising `SELF_COORDINATION_BLOCKED` throws that reporting away and reads to the caller as an infrastructure fault.

#### Decision Criteria

```typescript
interface SelfCoordinationGuard {
  // Network observation tracking
  highWaterMark: number;           // Maximum network size ever observed
  lastConnectedTime: number;       // When we last had connections
  lastNetworkEstimate: number;     // Most recent network size estimate

  // Thresholds
  isolationGracePeriod: number;    // Time before PREFERRING self-coord (e.g., 30s)
  networkShrinkageThreshold: 0.5;  // >50% shrinkage is suspicious
}

// `intent` is what the caller means to do with the coordinator ('read' | 'write'),
// defaulting to 'write' — the conservative reading — when the caller doesn't say.
// `deferrable` on a denial means "not preferred", not "unsafe": see the table below.
function shouldAllowSelfCoordination(guard, intent = 'write'): Decision {
  // Explicit operator switch — absolute for both intents
  if (!config.allowSelfCoordination) {
    return { allow: false, reason: 'disabled', deferrable: false };
  }

  // Case 1: New/bootstrap node (never seen larger network)
  if (guard.highWaterMark <= 1) {
    return { allow: true, reason: 'bootstrap-node' };
  }

  // Case 2: FRET detects partition
  if (fret.detectPartition()) {
    return { allow: false, reason: 'partition-detected', deferrable: intent === 'read' };
  }

  // Case 3: Suspicious network shrinkage (>50% drop)
  const shrinkage = 1 - (guard.lastNetworkEstimate / guard.highWaterMark);
  if (shrinkage > guard.networkShrinkageThreshold) {
    return { allow: false, reason: 'suspicious-shrinkage', deferrable: intent === 'read' };
  }

  // Case 4: Recently connected (grace period not elapsed) — a clock, not evidence
  const timeSinceConnection = Date.now() - guard.lastConnectedTime;
  if (timeSinceConnection < guard.isolationGracePeriod) {
    return { allow: false, reason: 'grace-period-not-elapsed', deferrable: true };
  }

  // Case 5: Extended isolation with gradual shrinkage
  // Network may have genuinely shrunk over time
  return { allow: true, reason: 'extended-isolation', warn: true };
}
```

Hardness by reason and intent:

| reason | write | read |
| --- | --- | --- |
| `disabled` | hard | hard |
| `grace-period-not-elapsed` | deferrable | deferrable |
| `partition-detected` | hard | deferrable |
| `suspicious-shrinkage` | hard | deferrable |

#### Integration with FRET

FRET already provides the necessary observability:

- **`getNetworkSizeEstimate()`**: Current network size with confidence
- **`detectPartition()`**: Detects >50% sudden drop or high churn
- **`reportNetworkSize()`**: Aggregates observations from peer pings
- **Ping responses include size estimates**: Peers share their view of network size

#### Implementation Plan

1. **Track high water mark** in `Libp2pKeyPeerNetwork`:
   ```typescript
   private networkHighWaterMark = 1;
   private lastConnectedTime = Date.now();
   ```

2. **Update on connections**:
   ```typescript
   // In connection event handler
   const estimate = fret.getNetworkSizeEstimate();
   this.networkHighWaterMark = Math.max(this.networkHighWaterMark, estimate.size_estimate);
   this.lastConnectedTime = Date.now();
   ```

3. **Guard self-coordination** — at two tiers, consuming the hardness classification:
   ```typescript
   // Cohort tier: reached only when self is in the key's cohort (among the nearest
   // `clusterSize` serving peers). Admitted when allowed, or on a
   // deferrable denial for an ISOLATED READ (so an isolated read resolves at once
   // instead of paying the retry loop first). A write keeps dropping self here, so a
   // peer that lands during the retry window still wins the key; and a read with any
   // connection live keeps dropping it too, so a reachable neighbour is not outranked.
   const decision = this.shouldAllowSelfCoordination(intent);
   const admit = decision.allow
     || (intent === 'read' && decision.deferrable === true && connected.length === 0);

   // Last-resort tier: every better tier has already come up empty. Also gated on self
   // being in the key's cohort — a node that is not responsible for the key fails with
   // NO_COORDINATOR_AVAILABLE / NO_NETWORK_COORDINATOR instead of coordinating it.
   const decision = this.shouldAllowSelfCoordination(intent);
   if (!decision.allow && decision.deferrable !== true) {
     throw new FindCoordinatorError('SELF_COORDINATION_BLOCKED', decision.reason);
   }
   if (!decision.allow) {
     this.log('findCoordinator:self-selected-degraded reason=%s intent=%s', decision.reason, intent);
   } else if (decision.warn) {
     this.log('Self-coordination allowed with caution: %s', decision.reason);
   }
   return self;
   ```

4. **Configurable thresholds**:
   ```typescript
   interface CoordinatorConfig {
     selfCoordinationGracePeriod?: number;  // Default: 30000ms
     networkShrinkageThreshold?: number;    // Default: 0.5
     allowSelfCoordination?: boolean;       // Default: true (for testing)
   }
   ```

### Read vs Write Considerations

Self-coordination risks differ by operation, and `findCoordinator` is told which one it is serving via `FindCoordinatorOptions.intent` (`'read' | 'write'`, defaulting to `'write'`). `NetworkTransactor.get()` is the only path that passes `'read'`; `pend`, `commit`, `cancel` and coordinator consolidation all stay on the write default.

| Operation | Risk | Behavior |
|-----------|------|----------|
| **Read** | Stale data | When this node is among the block's responsible peers and the guard allows it, the read goes to its own replica ahead of the cache and of proximity ranking — no staler than a remote pick, which answers from its own copy under the same window (see [§ Lazy read-repair window](#lazy-read-repair-window)); a caller retrying after that answer excludes self and so reaches another machine. When this node is among the block's responsible peers it is never denied its own replica (except the `disabled` switch); a node outside the block's cohort never self-coordinates it, isolated or not. On a deferrable denial self is admitted at the cohort tier *only while the node is isolated*, so an isolated read resolves at once; the reply carries the cluster's own conclusive/`unavailable` verdict. With any connection still live, a denied self stays dropped so a reachable neighbour wins the key — and no delay is paid, since the retry sleep only runs at zero connections. |
| **Write (new or existing block)** | Orphaned data / fork creation | Self stays dropped for as long as the retry window is worth paying, so an arriving peer wins the key; a window nothing can arrive during is skipped (see below). Hard denial → `SELF_COORDINATION_BLOCKED`. Deferrable denial → self with a degraded-fallback warning. |
| **Collection header lookup** | Missing data | A read; same as the read row. |

The retry logic (3 attempts, 500ms delay, so ~1s of wall clock — the last attempt does not sleep) addresses the common case of temporary connection dropout. That window is paid only when something could actually arrive during it, judged from two signals read at the moment of the call: a **non-self FRET neighbour for the key** (a peer this node knows of and routes to, so a connection to it landing mid-sleep makes it selectable — exclusions and bans removed first, but *not* the network-membership filter, since a not-yet-identified peer is exactly the one that may flip to serving), and a **dial in flight** (`queued` or `active` in libp2p's dial queue — including the bootstrap dial of a configured-but-never-reached peer, which keeps the window while it runs and stops keeping it once it fails). With neither present the node is alone with nothing to wait for, and the lookup reaches the self-coordination tier on its first attempt instead of burning ~1s per block. Neither the peerStore nor inbound reachability counts: a peerStore record nobody is dialling will not become a connection during the sleep, and "someone could dial in" holds for nearly every node with a listen address. Deliberately the window is *not* extended to wait out the grace period: the default grace period (30s) equals the default transaction budget (30s), so waiting would consume the entire budget and time the caller out anyway. The self-coordination guard addresses the rarer case of genuine network partitions — and only on writes, where a partition is an argument against coordinating alone.

### A retry waits before it is sent

A request the transactor gave up on at a deadline was usually not lost: on a slow link its frames are still in this node's send queue to that peer. Two retries used to go out at once and land in that same queue, lengthening the backlog that made their predecessor late — on a two-member group over a phone-shaped link, retries were measured at 28–48% of the traffic beyond the clean workload (gotchoices/sereus#48). Both now wait first:

- **The coordinator retry.** When a batch's request throws, `processBatches` in `packages/db-core/src/utility/batch-coordinator.ts` re-batches its blocks onto the next coordinators (the failed peer excluded) until the budget runs out or none is left. Every `NetworkTransactor` round but the one-round commit goes through it: `get`, `pend`, the tail and sweep commit rounds, and the cancel rounds. On a two-member cohort the chain is the other member, then this node, whose own consensus round sends to the same slow member.
- **The read retry round.** `NetworkTransactor.get`'s one extra round against coordinators not yet asked, for every block without an authoritative answer.

The wait is `retryWaitMs` in the same file. It starts at a base — the node's declared link round trip, `retryBackoffBaseMs` in `LinkDeadlines` (`packages/db-p2p/src/rpc-deadline.ts`), passed in as `NetworkTransactorInit.retryBackoffBaseMs` — and doubles for each further coordinator the retry's chain has tried (the retry batch's excluded-peer count, which grows by one per hop, so no counter is kept). When the retry goes out through this node's own queue to the peer whose request is still in it — the retry re-picks the failed peer, or this node coordinates the retry — the wait is at least as long as the failed request was outstanding. A retry to a third coordinator goes over a different connection and takes no such floor, and a fast failure such as a refused connection was outstanding briefly, so its floor is small too; no error has to be classified. One wait covers a whole retry set, decided once its coordinators are known, so a retry whose setup fails never waits.

A wait that would reach the operation's expiration sends no retry: the batch keeps its first attempt's error (logged `retry:skipped-budget`). That check runs before any timer is armed, which also keeps a doubled wait from reaching `setTimeout` above its 32-bit limit. The coordinator retry logs `batch-coordinator retry peer=… excluded=… waitMs=… outstandingMs=…` whether or not it waited, once the retry's coordinators are found: a retry whose lookup throws logs only `retry:setup-failed`.

**No declared round trip, no wait.** The base is exactly the declared round trip with no floor, and 0 when none is declared, which disables every wait — not even a zero-length timer is awaited, so ordering is what it was before the wait existed. A node on the LAN deadlines sends a retry over a link whose queue is not holding its predecessor back. `rpcDeadlines` does not move the base.

**In the read retry round only a batch with no response waits.** A batch whose request threw or timed out waits by the rule above before its retry (logged `get:retry-wait`). A batch that got a response which was not authoritative — an entry `unavailable`, `unconfirmedAheadRev`, below its floor, or missing — retries at once: its predecessor is out of the queue, so waiting would add latency and buy nothing. And the round skips a batch `processBatches` already re-batched (`CoordinatorBatch.rebatched`), which is the usual state of a first coordinator that threw: its retries are in the tree with it excluded, and the round judges them in its place. Asking it again would cost a second wait — under the outstanding floor a whole request deadline when this node coordinates — and, when the retry answered with a doubt, a second request to the same coordinator. So a thrown batch waits in the round only when `processBatches` could not re-batch it (its retry lookup threw), and the batches the round retries cover disjoint blocks. A timed-out read therefore pays one wait before its retry — more when the retry goes through the failed peer's queue — and a doubtful-but-answered read pays nothing extra.

Not retry sites, and untouched: the one-round commit (`commitInOneRound`), which falls back to the two-step path on a throw rather than re-batching; the owed-cancel re-sends, which run on their own backoff timer; and the retry loops of `Collection.sync` and `TransactionCoordinator`, which sit above the transactor and retry on a returned stale refusal, not on silence. A cancel's budget (`abortOrCancelTimeoutMs`) is shorter than a transaction's, so waits there come out of it and the budget skip keeps one long wait from consuming the whole cancel.

The third retry Sereus measured — a coordinator re-sending a read-repair consult that a silent cohort peer left unanswered — backs off from the same base, in the coordinator rather than here: [§ Lazy read-repair window](#lazy-read-repair-window).

### Supercluster Nominee Reasonableness (Future)

For multi-collection transactions, nodes receive supercluster nominee lists from the initiating peer. These should be validated:

1. **Size check**: List should be consistent with network size estimates
2. **Distribution check**: Nominees should span appropriate key ranges
3. **Connectivity check**: At least some nominees should be reachable
4. **Cross-validation**: Query a subset of nominees to verify they agree

This prevents malicious or buggy peers from creating artificially small or biased consensus groups.

### Partition Recovery and Reconciliation (Design)

The self-coordination guard prevents *most* partition-isolated writes, but cannot prevent all:

- **Bootstrap nodes**: New nodes starting during partition may legitimately create blocks
- **Extended isolation**: After grace period, we allow writes with warning
- **Inside the grace period**: a write whose only denial is `grace-period-not-elapsed` degrades to self after the retry window rather than failing. This is not a new exposure — the same write commits unchanged once the grace period elapses. No setting stops a self-only cohort committing: `allowClusterDownsize` governs only cohorts of two or more members smaller than the configured size (see [§Self-Coordination Guard (Design)](#self-coordination-guard-design)).
- **Mid-transaction partitions**: A partition during PEND phase may leave orphaned state

When a partition heals, we need mechanisms to detect divergence and reconcile.

#### The Island Scenario

Consider an "island" - a subset of nodes that becomes isolated from the larger network:

```
                    PARTITION
    ┌─────────────────┼─────────────────┐
    │   Mainland      │     Island      │
    │   (N nodes)     │   (M nodes)     │
    │                 │                 │
    │   Continues     │   May continue  │
    │   normally      │   if M >= k     │
    │                 │   (quorum)      │
    └─────────────────┼─────────────────┘
                      │
              After healing...
                      │
    ┌─────────────────┴─────────────────┐
    │         Merged Network            │
    │   Potentially conflicting state   │
    │   • Different log tail revisions  │
    │   • Same action IDs, diff content │
    │   • Orphaned pending transactions │
    └───────────────────────────────────┘
```

If the island had enough nodes to form quorum (k nodes for a cluster), it may have continued committing transactions. These transactions are locally valid but globally problematic.

#### Partition Heal Detection

When a node reconnects to more peers, it should detect the partition heal:

```typescript
interface PartitionHealEvent {
  // Our state at time of heal
  localHighWaterMark: number;
  localLogTails: Map<CollectionId, { blockId: BlockId, rev: number }>;

  // State observed from reconnected peers
  networkHighWaterMark: number;
  peerLogTails: Map<CollectionId, { blockId: BlockId, rev: number }[]>;

  // Classification
  hadDivergence: boolean;
  affectedCollections: CollectionId[];
}
```

Triggers for heal detection:
1. Network size estimate jumps significantly (inverse of partition detection)
2. Connection count increases substantially
3. Peer announces log tail revision we don't recognize

#### Divergence Classification

When comparing local state to peer state:

| Scenario | Detection | Severity |
|----------|-----------|----------|
| **Behind** | Peer has higher rev, we have subset | Low - just sync |
| **Ahead** | We have higher rev, peer has subset | Medium - we created in isolation |
| **Forked** | Different content at same rev | High - conflicting transactions |
| **Orphaned PENDs** | We have PEND that peers never saw | Medium - need cleanup |

#### Reconciliation Strategy

The key insight: **transactions that were created in isolation lack global consensus, even if they had local quorum**. When the island reconnects, it must defer to the mainland's view of history.

**Principle**: The larger partition is authoritative. The smaller partition's isolated transactions become "tentative" and may need replay.

```
┌────────────────────────────────────────────────────────────┐
│                  Reconciliation Flow                       │
├────────────────────────────────────────────────────────────┤
│                                                            │
│  1. DETECT: Partition heal observed                        │
│     └─> Compare log tails with newly-connected peers       │
│                                                            │
│  2. CLASSIFY: For each divergent collection                │
│     ├─> Behind: Normal sync, no conflict                   │
│     ├─> Ahead (isolated commits): Mark as tentative        │
│     └─> Forked: Identify conflict point                    │
│                                                            │
│  3. RESOLVE: For tentative/forked transactions             │
│     ├─> Extract logical mutation descriptors               │
│     ├─> Roll back to last consensus point                  │
│     ├─> Apply mainland transactions first                  │
│     └─> Attempt to replay island transactions              │
│                                                            │
│  4. REPLAY: Re-execute island transactions                 │
│     ├─> If valid against new state: Propose as new tx      │
│     ├─> If conflicts: Queue for user/app resolution        │
│     └─> If constraint violation: Report failure            │
│                                                            │
└────────────────────────────────────────────────────────────┘
```

#### Extending Conflict Resolution

Current conflict resolution in `StorageRepo.update` handles revision conflicts during normal sync. Partition reconciliation extends this:

**Current (Sync-time)**:
- Detect revision mismatch
- Return missing transforms to caller
- Caller can retry with merged state

**Extended (Partition-recovery)**:
- Detect divergent history (not just revision gaps)
- Identify transactions that need replay
- Preserve logical intent (mutation descriptors) for re-execution
- Handle multi-collection transactions with atomic intent (report partial landings for reconciliation — see correctness.md Theorem 3)

The transaction payload format already supports this - we store:
- `statements`: Logical mutation descriptors (e.g., SQL statements)
- `actions`: Resulting collection mutations

For replay, we can re-execute the `statements` against the reconciled state, which may produce different `actions` than the original isolated execution.

#### Tentative Transaction States

Transactions created during partition enter a "tentative" state upon heal detection:

```typescript
interface TentativeTransaction {
  transactionId: TransactionId;
  originalActions: Map<BlockId, Action>;
  statements: TransactionStatement[];  // For replay

  // Resolution tracking
  status: 'pending-replay' | 'replayed' | 'conflict' | 'abandoned';
  conflictsWith?: TransactionId[];     // Mainland transactions that conflict
  replayedAs?: TransactionId;          // New transaction ID if successfully replayed
}
```

#### Application-Level Handling

Some conflicts cannot be automatically resolved:

1. **Semantic conflicts**: Two users edited the same row differently
2. **Constraint violations**: Replayed transaction violates constraints added by mainland
3. **Ordering dependencies**: Island transaction depends on another island transaction that failed

These require application-level conflict resolution:

```typescript
interface ConflictResolutionCallback {
  // Called when automatic replay fails
  onConflict(
    tentative: TentativeTransaction,
    currentState: ReadonlyDatabase,
    conflictingTransactions: TransactionId[]
  ): Promise<ConflictResolution>;
}

type ConflictResolution =
  | { action: 'abandon' }                           // Discard island transaction
  | { action: 'force' }                             // Apply anyway (admin override)
  | { action: 'transform', newStatements: TransactionStatement[] }  // Modified version
  | { action: 'defer' }                             // Queue for later resolution
```

#### Implementation Considerations

1. **Orphaned PEND cleanup**: Pending transactions that never committed should timeout after partition heal + grace period

2. **Log tail divergence gossip**: Peers should periodically exchange log tail checksums to detect divergence even without explicit partition detection

3. **Partition history**: Track partition events for debugging and to avoid repeated reconciliation attempts

4. **Consistency levels**: Applications may opt for different partition behavior:
   - `strict`: Block all writes during suspected partition (current guard behavior)
   - `available`: Allow writes, queue for reconciliation (needs this recovery mechanism)
   - `manual`: Allow writes, require explicit reconciliation

This partition recovery system ensures that even if isolated writes occur, the network can eventually converge to a consistent state while preserving as much work as possible.

