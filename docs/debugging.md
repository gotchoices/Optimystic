# Debug Logging

Optimystic uses the [debug](https://www.npmjs.com/package/debug) library for instrumentation.
Every channel is off until you turn it on, and how you turn it on depends on the runtime.

## Turning logging on

**An empty log proves nothing until you have confirmed that logging is on.** A channel that is off prints nothing, which is exactly what a code path that never ran prints. Turn logging on with one of the methods below, and check that it took before reasoning from a capture.

### Node: the `DEBUG` environment variable

```bash
DEBUG='optimystic:*' node app.js
```

Every `DEBUG=` example on this page works as written.

### React Native, and any runtime without `process.env`: `enableOptimysticLogging`

**React Native cannot use `DEBUG=`, and without the call below every `optimystic:` channel is silently off — so an empty device capture proves nothing.** The build of `debug` that Metro bundles looks for its filter in `localStorage.debug` and then `process.env.DEBUG`; React Native has no `localStorage`, and Metro never sets `process.env.DEBUG`.

Call `enableOptimysticLogging` from `@optimystic/db-core` early, at your app's entry point:

```typescript
import { enableOptimysticLogging } from '@optimystic/db-core';

enableOptimysticLogging('optimystic:*');

// Or a list: each entry is trimmed, and they are comma-joined.
enableOptimysticLogging(['optimystic:db-core:network-transactor', 'optimystic:db-p2p:cluster*']);
```

The same call works on Node and in browsers, so it is also the way to turn logging on from code — a debug menu, a test harness — on any runtime.

It writes one confirmation line immediately, **through the same output the log lines will use**. That line is the first thing to look for in a capture:

```text
optimystic logging on: "optimystic:*" across 3 debug copies [db-core | db-p2p | db-p2p-storage-rn]; libp2p:* is separate, see docs/debugging.md
```

| What the capture shows | What it means |
|------------------------|---------------|
| No confirmation line | The call never ran, or the output it goes to is being dropped (a device log filtered above debug level, say — see the `log` option below). Nothing else in the capture can be trusted yet. |
| The confirmation line, then no events | Logging is on. The code you were looking for did not run, or your filter does not match its namespace — check the name against the tables below. |
| The confirmation line, then events | It works. |

Each bracketed group is one distinct copy of the `debug` library, listing the Optimystic packages that use it. One package per group is normal; see *Why not `require('debug').enable(...)`?* below.

To send every line, the confirmation included, somewhere of your own, pass `log`:

```typescript
const captured: string[] = [];
enableOptimysticLogging('optimystic:db-p2p:*', {
	log: (...args) => captured.push(args.map(String).join(' ')),
});
```

Without it each copy keeps its own output: stderr on Node, `console.debug` in the browser and React Native build of `debug`. Pass one when the platform hides that output, or to collect a capture in memory.

Behaviour worth knowing:

- It **adds** to whatever each copy already had enabled, rather than replacing it — so if your app shares a copy of `debug` with us, your own `myapp:*` channels stay on.
- Calling it again replaces the previous call's namespaces and `log` option. It does not accumulate.
- A package that loads after the call (a lazy import) picks up the same settings as it loads.
- `disableOptimysticLogging()` puts every copy back to what it had enabled before, with its original output.
- It changes only the running process. It never writes `process.env.DEBUG` or `localStorage.debug`, so nothing carries over into the next run.

The implementation is `enableOptimysticLogging` in `packages/db-core/src/logger-registry.ts`.

### Browsers

Setting `localStorage.debug` and reloading works — every copy of `debug` reads it as it loads — but it needs a reload, and it persists until you remove it, so logging stays on in every later session. `enableOptimysticLogging` needs neither, so prefer it.

### Why not `require('debug').enable(...)`?

It enables only the copy of `debug` your own code resolved, and Optimystic's packages may have resolved different ones. Whether packages share a copy depends on the package manager and bundler (Metro, pnpm and hoisting settings all differ); this repository's own install gives every package its own copy. `enableOptimysticLogging` reaches all of them because each package's `src/logger.ts` registers the copy it imported.

### libp2p logging is a separate switch

libp2p's own `libp2p:*` namespaces come from `@libp2p/logger`, which is built on a different library (`weald`), and `enableOptimysticLogging` does not reach them. Seeing no `libp2p:` lines after enabling ours is expected, not a bug. On Node, `DEBUG=` covers both. Elsewhere, enable libp2p's separately:

```typescript
import { enable } from '@libp2p/logger';

enable('libp2p:*');
```

That reaches the copy of `@libp2p/logger` your code resolved. libp2p's packages may carry more than one, with the same caveat as above.

### Cost

Both reporters on GitHub issue #8 found that turning debug logging on roughly doubled their run times on device. We have not measured it ourselves. Do not benchmark with logging on, and do not ship with it on.

## Namespaces

| Package                      | Base namespace                 |
|------------------------------|--------------------------------|
| `db-core`                    | `optimystic:db-core`           |
| `db-p2p`                     | `optimystic:db-p2p`            |
| `db-p2p-storage-fs`          | `optimystic:db-p2p-storage-fs` (its `write-log` lines are described in `packages/db-p2p-storage-fs/README.md`; `pieces:file`: `incoming:cleared` when an open deleted the temps of puts a crash interrupted, with their count, `rename:raced` when two puts of one piece met and the second found the first's file in place, `temp:close-failed` when a failed put could not close its temp, and `temp:unlink-failed` when it could not remove it, which the next open then does; of the file capability ([blobs.md §Putting and reading by file path](blobs.md#putting-and-reading-by-file-path)), `import:done` with the file and its leaf count and `export:done` with the target and its piece count, and `import:close-failed`, `export:piece-close-failed` and `export:close-failed` when a read handle an import or an export was finished with could not be closed, plus `export:unlink-failed` when a failed export could not remove its temp, which is then left beside the target) |
| `db-p2p-storage-web`         | `optimystic:db-p2p-storage-web` (`storage:indexeddb`: `read-journal` when an open found a journal record that is not one this build can read and left it out, which the `journal` row above then reports as a gap. `db`: the connection-lifecycle events IndexedDB raises outside a normal open — `upgrade-blocked` when an older connection in another tab is holding up this open, `blocking-upgrade` when this connection is the one holding up another tab's open at a newer version, and `connection-lost` when the browser closed this connection abnormally; each also names the host callback that threw or rejected, if one did) |
| `db-p2p-storage-rn`          | `optimystic:db-p2p-storage-rn` (`storage:leveldb`: `read-journal` when an open found a journal record it cannot trust — one that does not decode, or one filed under a key naming a different number — and left it out, which the `journal` row above then reports as a gap, or found an applied-through mark that is not 8 bytes and read it as 0) |
| `quereus-plugin-optimystic`  | `optimystic:quereus-plugin`    |

### db-core sub-namespaces

| Sub-namespace         | What it covers                                    |
|-----------------------|---------------------------------------------------|
| `network-transactor`  | Batch creation sizes, retries, stale/missing, cancel triggers, and the cancels kept after running out of budget: `cancel:owed` (action, blocks, why), `cancel:owed-superseded` (a re-pend of the same action took those blocks back), `cancel:owed-retry-short` (a re-send some block got no answer to), `cancel:owed-discharged` (action, re-sends, how long it stood), `cancel:owed-evicted` (more than 256 actions owed; the oldest's records are left standing), `cancel:owed-abandoned` (the transactor was stopped, `NetworkTransactor.stop`, with the cancel still owed) |
| `batch-coordinator`   | Batch creation, retry paths, excluded peers       |
| `cache`               | Block cache hit/miss                              |
| `collection`          | `collection:invented` (`createOrOpen` found no committed header and staged a fresh empty collection), plus the read path's `collection:context-short-of-tail` / `collection:context-not-lowered` / `collection:lineage-divergence` / `collection:block-below-floor` and the write path's `collection:sync-stalled` / `collection:tail-below-floor` / `collection:restage-moved-base`, and the offline-sync segments' `collection:sealed-segment-refused` (a queued entry's segment no longer applies over the committed state; reported once to `onSealedRefused`) / `collection:refusal-callback-threw` / `collection:external-commits-callback-threw` (the `onExternalCommits` callback threw; logged with the adopted revision, the refresh goes on) / `collection:refresh-deferred-to-head-commit` (a refresh walked into this handle's own head commit while its answer was still on the network, and changed nothing) / `collection:committed-head-tally-missing` (a head segment was committed without a recorded staging, so its `onCommittedHead` hook heard the zero tally; a defect) / `collection:committed-head-callback-threw` |
| `trx:coordinator`     | The multi-collection commit (`TransactionCoordinator` in `packages/db-core/src/transaction/coordinator.ts`): the phase timings, `commit:partial-retry` / `commitEntry:partial-retry` (a sibling landed while this collection was refused, and the refused one is re-driven alone), `commit:partial-after-refresh` (what a failure after a participant was saved is reported over), and `commit:revision-stalled` — the coordinator's `collection:sync-stalled`, per participant (see [the write path's report of the same failure](#the-write-paths-report-of-the-same-failure)) |
| `hlc`                 | The node's hybrid logical clock (`HlcClock` in `packages/db-core/src/hlc/clock.ts`): `hlc:load-failed` and `hlc:load-malformed` (the stored high-water mark could not be read, or was not an HLC; the clock started from the local clock alone, so a node restarted with its wall clock behind may issue HLCs below ones it issued before), and `hlc:save-failed` (the store refused a save of the mark; the next save, at least a second of advance later, retries it). What the clock observes and why is in [crdt-sync.md §Stage 1](crdt-sync.md#stage-1--introduce-hlc-on-every-transaction) |
| `offline`             | The offline-sync queue (`OfflineQueue` in `packages/db-core/src/offline/queue.ts`): `offline:unclassified-failure` (an attempt failed with an error the classifier cannot name; the entry is re-driven under the same action id and the failure counted in `OfflineQueueState.unclassifiedFailures`), `offline:cohort-out-of-space` (a pend was refused by cohort members with no storage left, naming them; the entry waits for its cohort and the failure is NOT counted unclassified), `offline:expiry-deferred` (an entry past `expireAfterMs` is in doubt and kept until its outcome is known), `offline:journal-write-failed` (the journal threw at the step named by `step=`: at `queued` the enqueue fails and nothing is queued; at `send` nothing was sent and the entry waits out the backoff; at `partial-commit`, `renewal` and `settled` the drain goes on — the next send rewrites the drive record, and a restart resolves a stale settled record), `offline:partially-committed` (a multi-collection entry landed in part; re-driven under the same id for what is left), `offline:restored-already-committed` (an entry put back after a restart whose every collection already held its attempt committed; settled at once, nothing sent), `offline:restore-rollback-drop-failed` (a restore whose staging threw could not drop a segment it had already put in place; the segment stays, and the stage's own error is what the caller hears), `offline:refusal-for-unknown-entry` (a collection reported a refusal for an entry this queue does not hold — another queue's, or one already removed), `offline:reachability-threw` (the gate threw; read as closed until the next re-check), `offline:listener-threw` (a status or queue-state listener threw; isolated, the drain goes on), and `offline:drain-stopped` (the drain met a defect — a `SealedSegmentsError` out of a submission, a removal that threw — and stopped; `whenDrained` rejects with it and `enqueue` refuses) |
| `blob`                | Blob pieces (`packages/db-core/src/blob/`): `blob:digest-fallback`, logged once when `defaultBlobDigest` in `packages/db-core/src/blob/digest.ts` finds no native SHA-256 (`crypto.subtle`, absent on Hermes) and hashes in JavaScript instead, which is slow on a phone (19 s per MB measured on an older one, [blobs.md §References and pieces](blobs.md#references-and-pieces)); the remedy is a host-supplied digest. A `crypto.subtle` polyfill counts as native, so a phone with a JavaScript polyfill installed hashes slowly without this line. `blob:read-uncertain id=… cause=… detail=…`, one line per committed read of a reference tree or the scope registry whose answer cannot be trusted (`readCommittedTree` in `packages/db-core/src/blob/committed-read.ts`, [blobs.md §Registering references](blobs.md#registering-references)): `cause=unavailable` with the block's `BlockUnavailableReason`, `cause=possibly-stale` with the revision a cohort peer claimed, or `cause=below-floor` with how many answers came back older than the log said; the reader answers `certain: false` and nothing acts on what it did not find |

### cohort-topic sub-namespaces

The cohort-topic substrate logs under `optimystic:cohort-topic:*`. Each phase of the
walk → willingness → promotion → handoff lifecycle, plus the anti-flood / anti-DoS defenses, has
its own sub-namespace so a single concern can be traced in isolation:

| Sub-namespace                     | What it covers                                                        |
|-----------------------------------|-----------------------------------------------------------------------|
| `cohort-topic:walk`               | Walk-toward-root probes: per-hop tier, `no_state`/`promoted` redirects, retries |
| `cohort-topic:promote`            | Promotion / demotion lifecycle: cap/slope triggers, sticky window, notices |
| `cohort-topic:willingness`        | Per-member willingness decisions: quorum, load shed, budget gate, back-off |
| `cohort-topic:handoff`            | Membership rotation primary handoff: inventory → pull → dual-serve → ack |
| `cohort-topic:antiflood`          | Re-registration jitter: wave staggering and the `cap_promote / T_rejoin_jitter` bound |
| `cohort-topic:antidos`            | Rate-limit / topic-budget / replay-guard / bootstrap-evidence rejections |
| `cohort-topic:coldstart`          | Cold-start admission gate: parent-registration forwarder failures     |
| `cohort-topic:registration`       | Registration store: a record-added listener that threw (logged; the store write it rode on still completed) |

### db-p2p sub-namespaces

`db-p2p` emits 66 sub-namespaces under `optimystic:db-p2p:`. They are grouped below by subsystem;
`DEBUG='optimystic:db-p2p:*'` turns on all of them at once. Rows marked *(peer-id suffixed)* append
the owning node's peer id — see *Telling nodes apart in one process* below.

This table is checked against the code: `packages/db-p2p/test/logger.spec.ts` fails if any
`createLogger('…')` in `packages/db-p2p/src` has no row here.

#### Transactions and cluster consensus

| Sub-namespace         | What it covers                                                                            |
|-----------------------|-------------------------------------------------------------------------------------------|
| `cluster`             | `ClusterCoordinator`'s `cluster-tx:*` trace: cluster membership, promise/commit rounds, majority reached, merge inputs/results, conflict race lost, a cohort whose members have no room left for a pend (`cluster-tx:cohort-out-of-space`, naming the refusing peers beside the approvals and the bar), abandon broadcasts, owed deliveries carried on other requests (`cluster-tx:carry`, `cluster-tx:carried-outcome`), and a pend refusal that arrived on one (`cluster-tx:late-pend-refusal`); a member's commit signature dropped because it was signed over a promise map other than the record's, from a member on a build that still adds a promise to a decided record (`cluster-tx:commit-over-other-promise-map`, with the `round` and the `dropped` peers), on a two-member cohort the commit round skipped because the pre-sign completed the majority (`cluster-tx:commit-round-skipped`), and a pend's decision held back for its commit to carry (`cluster-tx:pend-delivery-deferred`, then `cluster-tx:retry-start` with `deferred: true` if the deferral ran out first) |
| `cluster-member`      | `ClusterMember`'s `cluster-member:*` trace: promise/commit/consensus handling, admission config and rejects, superseded conflicts, `validation-out-of-space` (this member's last storage-pressure sample read `refusing`, so it voted `out-of-space` on a pend it would otherwise have approved — checked last of its refusals, so a stale, invalid or held pend still gets its own answer), `validation-pending-lapsed` (a rival pending record this member has held past its pend lease, so its promise vote no longer holds a newcomer on it — `rival` is the record's action id, `ageMs` how long it has stood, `leaseMs` the lease it exceeded; the vote is read-only, and unlike an abandoned record a lapsed one is kept so its own commit can still land), staleness reads, reconcile attempts, commit signatures dropped when merging a held record with one decided over another promise map (`commit-over-other-promise-map`), and the slot hold for a writer that keeps losing (`slot-hold-granted`, `slot-hold-refused`, `slot-hold-consumed`, `slot-hold-expired-unconsumed`, `slot-hold-loss-unvoted` — a lapsed hold that keeps recurring for one block is the tripwire for a per-block cooldown) |
| `cluster-client`      | Record-level address learning on the client side of a cluster call — `peer-address-book:record-capped` from records this node fetched; an unparseable peer id in such a record is reported by the merge sink behind it, so that warning appears under `libp2p-key-network` rather than here — and `carried:too-large`, a request sent without the decided records it would have carried because they would have pushed it past the cluster protocol's frame limit (`MAX_BLOCK_MESSAGE_BYTES`) |
| `cluster-service`     | Errors raised while handling an inbound cluster protocol message (decode/dispatch), and `carried:*` lines for the decided records a request carried ahead of its own (one that threw, was redirected, was malformed, or a carried list ignored as malformed). Default name only — `ClusterService`'s `logPrefix` init option can rename it |
| `cluster-policy`      | The `repair-fault-tolerance` decision: the fault-tolerance/repair-cost trade the sizing policy computes |
| `coordinator-repo`    | Coordinator-side reads and repairs: `cluster-fetch:*` quorum, sync and promote decisions, `cluster-tx:read-repair-*` outcomes, solo-cohort commits, a pend this node has no room for where its cohort is only itself and the writer is not the program on this machine (`pend:solo-out-of-space`), the solo refusals of a write that asked not to be committed alone (`pend:solo-refused`, `commit:solo-refused`, each with its `reason`; all three solo lines carry the write's `lane` when its request states one), `under-replication-record-failed` when a ledger write failed after a commit was acknowledged (the commit still succeeded; the missing copy is then untracked, and the answer names no `recordedBy`), and `block-durability-sink-error` when announcing an entry a `full` commit settled threw (the commit still succeeded) *(peer-id suffixed)*. Several of its lines carry a field that says which case they are (`read-repair-triggered`'s `ageMs`, `pend-cluster-complete`'s `localVerdict`, …) — see *Reading the fields that tell you which case a line is* below |
| `commit-cert`         | Originations skipped because no commit certificate was retained for the action              |
| `certified-claims`    | Certified-claim anchoring: unanchored accepts with signer counts, anchor/cohort overlap, recompute and callback errors |
| `reconcile-block`     | Block reconciliation after divergence: certified selection, content and revision equivocation, missing quorums, fetch and penalize errors |

#### Storage and block movement

| Sub-namespace         | What it covers                                                                            |
|-----------------------|-------------------------------------------------------------------------------------------|
| `storage-repo`        | Pend/commit/cancel entry with action ids, revs and block counts, plus commit-proof digest mismatches, missing or unmaterializable bases, and stale-pending drops. `pend:abandoned-claim` (a pending record an earlier run of this node left for a writer in its own process — `rival` is its action id, `run` the run that saved it — set aside as nobody's reservation and deleted before the pend's own record is saved; expected once after a process exited between a write's pend and its commit on a one-machine group, see GitHub #54). `pend:lapsed-claim` (a pending record that has stood longer than this node's pend lease — `rival` is its action id, `ageMs` how long it has stood and `leaseMs` the lease it exceeded — set aside as no longer a reservation; unlike an abandoned record it is NOT deleted and its own commit is still honoured, so expect it repeatedly on the same `rival` until a cancel, that action's commit, or a later commit's dead-claim sweep removes the record. One line means a writer went away between a write's pend and its commit and the block has been freed for other writers; the same `rival` lapsing on a block that keeps taking writes is benign leftover state, while `ageMs` growing without bound on a block nobody else writes means nothing will ever clear it by itself). Two lines about the HLC a pend carries, from a repo built with the node's clock (`PendHlcIntake` in `packages/db-p2p/src/storage/pend-hlc-intake.ts`): `hlc:skew` (the pend's HLC sat more than `skewLogThresholdMs`, 1 s by default, from local time; `gapMs` is its `wallMs` less local time, positive when ahead, beside that node's largest gaps each way and its sample count — an ahead gap means one of the two clocks runs ahead, while a behind gap also counts the write's age, since an offline-queue entry or a retry keeps the HLC its write was first minted with), and `hlc:malformed` (the pend's `hlc` field did not have the shape of an HLC, logged once per action; the field is ignored and the pend handled as one that carries none) |
| `block-storage`       | Block-level pend/commit/cancel, per-revision save/skip, prune, latest-revision recovery, and refused restores |
| `storage`             | The storage kernel (`KvRawStorage`): `proof-ref-dangling`, a revision's proofs-store entry naming a commit proof (by `messageHash`) the store does not hold, answered as no proof. Unexpected: the proof is written before any entry naming it, so a line means the store lost a write it acknowledged |
| `block-archive`       | Serving archived revisions: pinned-read skips that refuse to mislabel content, and commit-proof lookup failures or claim mismatches |
| `write-group`         | A write group's idle flush failing (`idle-flush-failed`, with the backend's reason): the store is latched failed and refuses every later write and flush until it is reopened |
| `journal`             | `JournalBatchBackend`, the journal under the browser and React Native stores: `recovery:gap` when an open found a journal record missing and discarded every record after it (the missing number, how many were discarded, how many before it were applied); `recovery:stale` on `:error` when records at or below the applied-through mark had to be deleted, which only a store that lost part of an atomic apply leaves behind; `apply-failed` on `:error` when the deadline timer's apply rejected (the store is latched failed and refuses every later write); and `window-overrun`, from the shared deadline helper, when an apply started after a deadline it covered (one line per episode) |
| `storage:restoration` | Block restoration coordination: per-block restore success/failure with elapsed ms, peer query failures, solo-node skips |
| `block-transfer`      | Rebalance block movement: per-block push/confirm/grow outcomes, retries, holder counts, and partition-detected bail-outs |
| `block-transfer-service` | The inbound side of the same protocol: push request and response sizes, certified-push accepts and rejects, unresolvable proof references (`push:proof-ref-unknown`, or `push:proof-ref-no-store` when this node's store resolves none at all, each costing the sender a second round trip for that block until it stops naming proofs to this node), persist failures, service start/stop. The gap between a sender's dial and this service's `request blocks=` line is the request's transit time, which on a relayed link is set by the link's throughput |
| `rebalance-monitor`   | Periodic rebalance checks: gained/lost/grown block counts, growth budget deferrals and give-ups, throttling, partition suppression. The blob cohort monitor is a second instance of the same class and logs these same lines under `blob:copy` instead |
| `spread-on-churn`     | Replica spreading triggered by peer churn: per-block push ok/fail/rejected, blocks untracked for missing local data, partition suppression |
| `under-replication-ledger` | The durable record of blocks acknowledged below full replication: `record:skip-lower-rev` (a slower, older commit did not overwrite a newer shortfall), `settle:keep-higher-rev`, `satisfy:keep-higher-rev` (a copy of an older revision landed after a newer shortfall was recorded), `name:keep-other-rev` (the drain resolved a cohort for an entry that was replaced mid-push), `evict:over-cap` when the entry cap evicts the oldest entry, and on `:error` `evict:failed` plus `read:unparseable` / `read:malformed` for a stored entry read as absent |
| `under-replication-drain` | Sending the copies the ledger says are owed: `pass:done` with per-pass counts (`solo` entries whose cohort is this node alone, `waiting` entries with nobody reachable, `pushed`, `cleared`, `dropped`, `abandoned`), `pass:skip` with `reason=partition`, `push:ok`, `push:rejected` (the receiver refused — "no retained proof — cannot place" when this node holds no proof for the revision) as distinct from `push:unreachable`, `entry:cleared` when the last missing member confirmed and the full-replication event fired, `entry:settled-elsewhere` when a `full` commit removed the entry while its copy was in flight (that commit's coordinator fired the event, so the drain does not), `entry:dropped` for a block gone from local storage, `peer:abandoned` after the give-up bound, `cohort:unresolved`, and `throttled` for a trigger deferred to the end of the minimum interval. Lines prefixed `report:` come from an embedder's `reportBlockHeld`, not from a push: `report:cleared` (the reported peer was the last one owed; the full-replication event fired), `report:satisfied` (taken off, others still owed), `report:not-owed` (this node, or a peer the entry does not owe — nothing written), `report:older-copy` (the entry records a newer revision than the one reported — left alone), and `report:settled-elsewhere` |
| `blob:store`          | The node's local blob store (`LocalBlobService`, `SingleMachineBlobService`, `BlobRecordStore` and `PieceSweeper` in `packages/db-p2p/src/blob/`): `put:stored` (`ref`, `size`) and `put:failed` (`reason`; a sweep is scheduled when the put had stored a piece) — both are logged for a put BY FILE PATH too, which takes the same path; `blob:paths` (`mode`, the `blobs.paths` setting asked for, and `available`, whether the node's piece store offers file access at all), one line per blob service built, which is the answer to "why is `node.blobs.paths` undefined" ([blobs.md §Putting and reading by file path](blobs.md#putting-and-reading-by-file-path)); `blob:import-mismatch` (`id`) under `blobs.paths: 'verify'`, for a leaf a piece store's own `importFile` named by a hash that is not its bytes — the put is refused with `BlobImportError` and that piece is DELETED, since this store's pieces are read as already checked, with `blob:import-delete-failed` (`id`, `error`) for the delete that threw (the put is still refused, and the sweep takes the piece); `sweep:done` with `deleted`, `kept` and `failed` piece counts; `sweep:aborted` with the `reason` (`record-unreadable`, `tree-unreadable`), the `ref` and the `error` — the sweep deleted nothing, and every later sweep stops at the same blob until its record is fixed, the blob unpinned, or — for a blob with no record, which a read or fetch in flight made a root of the sweep — until that read or fetch ends; `sweep:delete-failed` for a piece whose delete threw (the sweep goes on; the next one retries it); `sweep:use-not-a-reference` for a string that is not a blob reference counted as a read in flight, skipped by the walk of the blobs in use so that a cast string cannot stop a sweep; `sweep:failed` when a scheduled sweep threw (a store fault); `record:corrected` when `stat` or a read found a record wrong about whether the blob is whole, and `record:correct-failed` when writing that correction threw (the answer stands); `record:bad-key` for a key under `optimystic-blobs/` that is not a blob reference, skipped; `record:unreadable` (`ref`, `error`) when a record the service read as a hint — its durability, its `whole` mark, its `responsible` hold — does not decode, so the blob is treated as having none; `record:touch-failed` when recording a read's time threw; `durability:listener-threw` when an `onDurability` listener threw (the remaining listeners are still told); `blob:announce-single-machine` (`ref`, `scope`) once per reference first announced to a `SingleMachineBlobService` (`packages/db-p2p/src/blob/single-machine-blob-service.ts`), the blob service of a host with no libp2p node — a re-announce finds the stored durability and logs nothing; and from the owed-blob ledger (`OwedBlobLedger`, under `owed-blobs/`) `read:malformed` (`ref`, the raw text) for a key that does not hold a well-formed entry for the blob it names — read as absent and left in place for the next `record` to overwrite — and `entry:bad-key` for a key under the prefix that is not a blob reference, skipped by the scan so one stray key cannot fail every drain pass |
| `blob:protocol`       | The blob protocol (`BlobProtocolService` and `BlobProtocolClient` in `packages/db-p2p/src/blob/`), one line per request served or sent: `serve:stat` (`peer`, `refs`, and how many were answered `whole`, `partial` and `none`, `ms`), `serve:get` (`asked`, `held`, `bytes` sent, `ms`), `serve:announce` and `serve:held` (`ref`, and for an announce the `answer` sent), `client:stat` (`peer`, `refs`, `ms`) and `client:get` (`asked`, `held`, `received` pieces, `bytes`, `ms`; logged however the read of the pieces ended). The abnormal ends: `serve:refused` (`reason` `busy` — over the per-peer or per-node `get` allowance — or `malformed`, with the `detail`), `serve:stalled` and `client:stalled` (no bytes moved for one response timeout; `ms` is the stream's age), `serve:aborted` (any other failure, with `err` — a requester's reset, or a piece swept between the header and its frame), `client:refused`, `client:protocol-error` (the other end broke the frame sequence: `truncated`, `extra frame`, a bad header) and `client:aborted` (a stream error or the caller's own abort, such as `blob stat probe settled` for the peers a `stat` probe stopped waiting for once another answered). `reference:read-failed` (`scope`, `ref`, `err`): a read of the scope registry (named by its id, `optimystic/blob-scope-registry`) or of a reference tree threw while `BlobReferenceCheck` in `packages/db-p2p/src/blob/reference-check.ts` was deciding whether a blob is referenced, and the verdict is uncertain. Deciding what to do with an announcement (`BlobAnnounceReceiver` in `packages/db-p2p/src/blob/announce-receiver.ts`, [blobs.md §Moving pieces between machines](blobs.md#moving-pieces-between-machines)): `announce:answer` (`peer`, `ref`, the `answer` and `ms`), one per announcement decided, and before it the reason where there is one — `announce:refused-peer` (the network membership predicate refuses the announcer, so nothing was read), `announce:outside-slice` (`ref`, `ring`: the blob routes outside the slice this node's Arachnode ring serves, so the answer is `not-responsible` and nothing else was read — the door a narrowed ring closes, [blobs.md §Placement, copying and durability](blobs.md#placement-copying-and-durability)), `announce:cohort-unresolved` (`ref`, `err`: the cohort lookup failed, so responsibility is undetermined and the answer is `not-responsible`), `announce:out-of-space` (`peer`, `ref`: this node has no room, so it takes no hold and reads no committed state), `announce:limited` (the peer is over its allowance of announcements a minute, so nothing was read), `announce:read-slow` (`ms`, and `started` — whether the read had begun: the reference read did not finish within half a response timeout, so the answer is `unreferenced`; a started read keeps its slot until it finishes, while one still queued is dropped unrun, so `started=false` means the node's four read slots are the bottleneck) and `announce:stat-failed` (`ref`, `err`: this node's own tree for the blob could not be walked, so it is treated as not here and the pull reports the fault). The pull an announcement started: `fetch:gave-up` (`ref`, `err`: the pull failed; the `responsible` hold is kept and the next announcement starts a fresh pull), `fetch:stopped` (`ref`: it ended after the node began stopping, so no `held` was sent), `held:send-failed` (`peer`, `ref`, `err`: telling an announcer this node now holds the blob failed and is not retried — its own drain re-announces and is then answered `whole`) and `read:kept-responsible` (`ref`, `scope`: reader repair found a blob this node fetched for a read referenced, and took the `responsible` hold). The `held` frames this node receives: `held:received` (`peer`, `ref`), after which the sender is added to the blob's owed entry and the blob's durability re-counted (under `blob:copy`), `held:dropped-non-member` (the sender is not admitted, or arrived before the node finished starting, so nothing is read), and `held:settle-failed` (`peer`, `ref`, `err`: recording the sender as a holder threw — a store fault; the sender's copy is re-confirmed by the next pass's `whole` answer). `resume:failed` (`err`): enumerating this node's `responsible` blobs on the way up threw, so interrupted pulls wait for the next restart. On `:error`: inbound authorization denials, `serve:stat-failed` (a local stat threw; that blob was answered `none`), `announce:read-failed` (`ref`, `scope`, `err`: the reference read threw rather than answering uncertain, which it is written not to do; the announcement is answered `unreferenced`), `read:keep-failed` (`ref`, `err`: reader repair threw, so the blob keeps only its `cached` hold), and failures tearing a stream down or releasing its reader |
| `blob:fetch`          | Fetching a blob's missing pieces from other machines (`BlobFetcher` in `packages/db-p2p/src/blob/blob-fetcher.ts`, its sessions in `packages/db-p2p/src/blob/blob-fetch-session.ts`), one line per step of a session: `fetch:start` (`ref`, `priority` `foreground` or `background`, the byte `range`, how many pieces are `missing` at the top of the tree, how many `candidates` the first round asks; a session that finds nothing missing logs nothing at all), `fetch:batch` per request (`peer`, pieces `asked`, `held` by the peer, `stored` here, `ms`), `fetch:penalized` (`peer`, `piece`: the peer sent bytes that do not hash to the piece's id, was reported to reputation and is not asked again in the session), `fetch:holder-failed` (`peer`, `err`: a dial failure, stall, refusal such as `busy`, broken frame sequence or reset; the peer is skipped for the rest of the round), `fetch:wait` (`reason` the round would have failed with, `retryInMs`; the session was given `waitMs` and a piece arrived recently enough to try again), and the end of the session: `fetch:done` (`pieces` and `bytes` this session stored, `ms`), `fetch:unavailable` (`reason`, the first missing `piece`), `fetch:corrupt` (`piece`, `reason`: every holder that had it sent wrong bytes, or a stored list piece is malformed) or `fetch:failed` (`err`: the caller's abort, the end of the read the fetch was started for (`blob read ended`, below under `blob:service`), the node stopping, a range past the end, or a local store fault). `fetch:listener-threw` (`err`) is a `PieceStoredEvent` listener that threw; the others still run. Choosing which machines to ask (`blobHolderCandidates` in `packages/db-p2p/src/blob/blob-holders.ts`): `holders:bad-peer-id` (`ref`, and the `peers` whose ids do not parse — a caller's hint naming something that is not a peer id; they are not asked) and `holders:cohort-lookup-failed` (`ref`, `err`; the blob's cohort is treated as empty for that round, so only the caller's hints are asked) |
| `blob:service`        | The node's blob service over the network (`NodeBlobService` in `packages/db-p2p/src/blob/node-blob-service.ts`, `node.blobs`): `stat:probe` once per `stat` with `probe` that asked anyone (`ref`, how many peers were `asked`, how many `answered` before the probe settled, the peer that `held` it whole or in part or `none`, `ms`; with `held=none` the answer stayed `unknown`), `stat:probe-peer-failed` for a peer that failed or gave no answer within one response timeout before the probe settled (`ref`, `peer`, `err`; the probe goes on without it), `progress:listener-threw` (`err`: an `onProgress` listener threw; the others still run) and `progress:size-failed` (`ref`, `root`, `err`: reading the blob's size from its root piece threw, so the reference's progress events carry no `size`) and `fetched:stat-failed` (`ref`, `err`: a fetch had finished and the local stat deciding whether the blob is now whole threw, so reader repair was not offered the reference; the blob keeps its `cached` hold). A read's or `fetch`'s fetch logs under `blob:fetch`; a read that throws or whose consumer stops early ends its fetch with `fetch:failed err=blob read ended` |
| `blob:copy`           | Sending the copies a blob's cohort is owed (`BlobCopyDrain` in `packages/db-p2p/src/blob/blob-copy-drain.ts`, the sending half of `announce` — [blobs.md §Placement, copying and durability](blobs.md#placement-copying-and-durability)). From the shared scheduler (`DrainScheduler`, as under `under-replication-drain`): `started` and `stopped`; `pass:done` with this drain's per-pass counts (`unrouted` entries whose cohort could not be resolved, `solo` entries where nobody else accepts blobs, `waiting` entries with no owed member reachable, `announced`, `full` entries whose cohort now holds the blob, and `gone` entries that left the ledger mid-pass); `pass:skip` with `reason=partition`; `throttled` for a trigger deferred to the end of the minimum interval; `peer:abandoned blob=…` after the give-up bound (until that peer reconnects); and `start pass error` / `pass error` for a pass that threw. The drain's own lines: `cohort:unresolved` (`ref`, `err` — a `findCluster`, `absentCohortMembers` or acceptance lookup failed, or the cohort named nobody; the entry is left owed rather than read as short of members), `announce:answer` (`ref`, `peer`, the `answer`) one per announcement sent and `announce:unreachable` (`ref`, `peer`, `err`) for one that did not get an answer, `durability:changed` (`ref`, `quorum`, `confirmed`/`accepting`) once per change of the blob's durability class — the line behind each `onDurability` event — `entry:full` when the cohort holds the blob, so the entry is deleted and the writer's `owed` hold released, `entry:vanished` for an entry a concurrent `full` or reclaim removed while the pass ran, and `held:not-owed` (`peer`, `ref`) for a `held` frame about a blob this node no longer owes. **The blob cohort monitor and its reaction share this channel**, so one filter shows a blob's whole copy story ([blobs.md §Placement, copying and durability](blobs.md#placement-copying-and-durability)). The monitor is a second `RebalanceMonitor` instance, so it emits the lines the `rebalance-monitor` row above describes — rebalance checks with their gained/lost/grown counts, growth budget deferrals and give-ups, throttling and partition suppression — over blob references instead of block ids. The reaction (`BlobCohortReaction` in `packages/db-p2p/src/blob/cohort-reaction.ts`): `reaction:partition` (`lost`, `grown` counts: a partition went up between the check and the reaction, so nothing is released and nothing announced) and `acceptance:failed` (`err`: classifying the event's peers threw, so every one of them is read as accepting blobs). Its growth arm, for a member that joined a held blob's cohort: `grow:no-scope` (`ref`: this node stopped keeping the blob for the network since the check, so there is nothing to announce under), `grow:answer` (`ref`, `peer`, the `answer`) and `grow:unreachable` (`ref`, `peer`, `err`). Its release arm, for a blob whose cohort this node left: `release:not-responsible` (`ref`: held only as `owed`, or its holds changed while the check ran), `release:no-accepting-owner` (`ref`: no new owner accepts blobs, so nobody else would keep it and the hold stays), `release:stat-failed` (`peer`, `refs`, `err` — a peer's `stat` failed or broke the protocol, so its references count as not held here), `release:announced` (`ref`, `peer`, the `answer`) for a member that does not hold the blob yet, `release:unreachable` (`ref`, `peer`, `err`) for one that did not answer that announcement, and then `release:confirmed` or `release:retained` (`ref`, `whole=`held/required) one per reference, saying whether the `responsible` hold went or is kept for another check; `release:partition` (`refs`) when a partition is detected as the release arm starts, so every one of them is retained — the guard the ring pass below reaches it through, since the event path has already turned back at `reaction:partition`. The ring arm of that same release decision, the blobs a move-out hands over with its blocks (`shedNarrowedBlobs` in `packages/db-p2p/src/blob/ring-shed-pass.ts`, [arachnode-ring-handoff.md § Phase C](arachnode-ring-handoff.md#phase-c--release-old-range)): `shed:cohort-unresolved` (`ref`, `err`: a shed reference's cohort could not be looked up, so no release was attempted for it) and `shed:done` (`shed`, `released`, `retained`, `unresolved`) once per narrowing — a `shed=0` line is the answer to "why did narrowing the ring not free any blob bytes". `shed:failed` (`err`) is the pass's own handler in `packages/db-p2p/src/libp2p-node-base.ts`: the whole pass rejected, so nothing was handed over and the blobs wait for the next narrowing or cohort change. `reaction:failed` (`err`) is the handler in the same file: the whole reaction rejected — a local fault, since every failure a peer can cause is logged above — so nothing was released, retained or recorded and the next check retries |
| `blob:reclaim`        | Giving blob storage back (docs/blobs.md [§Lifetime](blobs.md#lifetime)). The cache budget over the blobs this node kept only because it read them (`BlobCacheBudget` in `packages/db-p2p/src/blob/cache-budget.ts`, whose budget is the smallest of `NodeOptions.blobs`'s `cacheBudgetBytes` (256 MiB by default), an eighth of the node's storage allotment and what that allotment leaves after everything else, asked for again at every enforcement): `cache:enforced` (`cachedBytes` held by blobs whose only hold is `cached`, the `budget` they are measured against, how many were `evicted`, and `skippedInUse` — blobs left alone because a read or fetch of them was running), one line per enforcement that found the cache over budget and nothing at all from the many that found it within; `cache:evicted` (`ref`, `bytes`, `lastReadAt`) one per `cached` hold actually removed, after which the piece sweep removes what no remaining hold needs and logs its own `sweep:done` under `blob:store`; `cache:budget-unmeasured` (`declared`, and the error) when the storage measurement the budget is sized from could not be read, after which that enforcement is made against the declared cap alone rather than skipped; and `cache:enforce-failed` when an enforcement triggered by a read threw (the cache stays over budget until the next read that fetches, or the next restart). **The reference pass that releases `responsible` and `owed` holds shares this channel** (`BlobReclaimPass` in `packages/db-p2p/src/blob/reclaim-pass.ts`), which is independent of the budget: `reclaim:pass` once per pass, skipped ones included, with `startedAt`, `skipped=` where there was nothing held or the node was stopping, `counted` and `notCounted` (see *Reading the fields that tell you which case a line is* below), `scopes` the registry listed, `treesRead` (a scope with no reference left to ask about is skipped), the `responsible` and `owed` counts it decided about, how many were `listed`, `marked`, `cleared`, `released` and `owedReleased`, `unconfirmedBlocks` and `ms`; `reclaim:registry-unusable` (`reason` `threw`, `uncertain` or `absent`, carrying the error when it threw) and `reclaim:tree-uncertain` (`scope`) / `reclaim:tree-threw` (`scope`, `err`) for each read the pass could not trust, after which nothing is marked or released; `reclaim:not-alone` (`unconfirmedBlocks`) when some answer rested on asking nobody and this node is not the whole cohort of those blocks; `reclaim:released` (`ref`, `hold=responsible` or `hold=owed` with its `scope`, and the `since` the mark carried) one per hold actually released, after which the piece sweep logs its own `sweep:done` under `blob:store`; and `reclaim:pass-failed` (`err`) for a pass that threw outside its reads — a record-store fault, after which the timer is re-armed as usual |
| `storage:account`     | `StorageAccount`'s one failure: a free-space read that rejected, so that scan leaves the location figure — and the node's effective total — unknown rather than 0. The figures themselves are not logged here; `node-wiring` reports them once at start-up |
| `storage:pressure`    | How full is too full (`StoragePressure` in `packages/db-p2p/src/storage/storage-pressure.ts`, `packages/db-p2p/docs/storage.md` §10), sampled once a minute on either role. `pressure:stage` ONLY when the stage changed, so a steady node logs one line at start-up and nothing more: the new `stage` (`unknown`, `slack`, `steady`, `shedding` or `refusing`), the `from` stage it left (`none` on the first sample), `usedBytes`, `totalBytes` (`unknown` on a node that cannot measure its storage), the `fraction` of the total that is used (above 1.0000 on a node past its allotment) and the `threshold` that puts it at this stage, named with the operator's figure. `pressure:unmeasured` (the `stage` it KEPT, and the error) when a sample's scan threw — a one-off storage fault leaves the last stage standing rather than disarming the node's reactions, and the next sample tries again. `pressure:trigger-refused` (the `trigger` — `cache-enforcement` or `released-block-sweep` — the `stage`, and the error) when asking one of the reactions a sample at `shedding` or above fires threw where it cannot reject; the other reaction is still asked, the sample itself stands and the next one is armed as usual, because a sampler that died there would freeze every gate's reading of the disk. A node hovering at `refuseAbove` logs a stage change per sample by design; the ring decision keeps its own damping |
| `ring-selector`       | One line, once per node rather than once per 60-second tick: the node cannot measure its storage (no allotment configured and a backend that reports no free space), so `shouldTransition` will not shift rings on storage grounds. `determineRing`'s answers log nothing — neither its ring-0 answer on that same condition nor its deepest-ring answer below `minCapacity` — and the figures are reported by `node-wiring` at start-up |
| `storage:released`    | Deleting what this node handed over (`ReleasedBlockLedger` and `ReleasedBlockSweep` in `packages/db-p2p/src/storage/`, `packages/db-p2p/docs/storage.md` § Deleting a block). The ledger: `ledger:recorded` (`source` — `ring-shift` or `rebalance` — and how many `blocks`) once per confirmed release, `entry:bad-key` for a key under the namespace that names no block, and `read:malformed` for an entry that will not parse, which is read as absent and so never acted on. The sweep: `sweep:run` once per run with `found` (entries in the ledger when it started), `deleted`, `kept` (blocks written again since their release — see `storage.md` § Deleting a block — whose entries were dropped without deleting), `failed`, `exhausted` (entries that have used up their three attempts and are passed over) and `remaining`; `sweep:deleted` (`blockId`, `source`, `releasedAt`, `releasedRev`) per block actually deleted and `sweep:written-again` per block kept, after which the blob piece sweep logs its own `sweep:done` under `blob:store`; `sweep:delete-failed` (`blockId`, `attempts` of three, and the error) per block whose delete threw; `sweep:entry-undropped` for the other half of that fault — the delete itself answered (`outcome` is `deleted` or `advanced`) and dropping its ledger entry is what threw, so the bytes are already gone and the next run retries the drop; `sweep:attempt-unrecorded` when even counting that failure failed; `sweep:pieces-failed` when the piece sweep threw, which leaves the blocks deleted and retries on the next trigger; and `sweep:failed` when the ledger scan itself threw on a run nobody was waiting for. A `found=0` line is the answer to "why is this node's disk not getting any emptier": nothing has been released |
| `ring-shift`          | Ring-shift phases: `phaseA:advertise`, `phaseB:abort` with the ring it rolled back to, `phaseC:release` with shed counts, `moveIn:advertise` for the shed-nothing inward move, and resumed old ranges. `phaseC:narrowed-listener-threw` (`err`) when the narrowing report Phase C makes to the blob side (`onNarrowed`, whose pass logs under `blob:copy`) threw synchronously: the shift still settles, and the blobs outside the new slice stay held |

#### Networking and routing

| Sub-namespace         | What it covers                                                                            |
|-----------------------|-------------------------------------------------------------------------------------------|
| `protocol-client`     | Dial start/ok/fail, dial and response timeouts, caller aborts during dial or read (`dial:aborted`, `response:aborted` — including an expired whole-request budget), first-byte timing, response timing. `dial:ok` carries `prepared=true` when the request took a stream negotiated ahead of it (see `prepared-stream`; its `ms` is then near zero) and `prepared=false` when it opened one. `prepared:resend` (`peer`, `protocol`, `reason`) means a request sent on a prepared stream failed before any reply byte arrived — usually because the connection under it had died and was just condemned — and is being sent once more on a new stream; its own `dial` line follows. A stream the remote reset is never re-sent: the services reset a stream when handling its request throws, so the remote already ran it. `request:too-large` (`peer`, `protocol`, `bytes`, `limit`) is a request refused before any stream was opened, because it encodes to more than the cap its server decodes requests under; the caller gets `MessageTooLargeError` |
| `prepared-stream`     | The pool of streams negotiated ahead of the request that takes them (`PreparedStreams` in `packages/db-p2p/src/network/prepared-streams.ts`), one per peer and protocol, for the repo, cluster, sync and block-transfer protocols *(peer-id suffixed)*. `prepared-stream:expired` when a held stream went unused for its idle time (30 s) and was closed, which ends every burst of requests to a peer; `prepared-stream:refused` (`reason`: `stream-not-open`, `remote-half-closed`, `connection-not-open`, `idle`, `direct-connection-available`) when a held stream was found unusable as a request took it, so the request opened its own; `prepared-stream:open-failed` (`reason`, usually `NO_OPEN_CONNECTION`: the pool never dials, so a peer with no open connection gets no prepared stream) when the background open after a request failed. None of these is an error: the request path falls back to opening a stream as before |
| `repo-service`        | Redirect decisions (in-cluster vs redirect) and errors handling an inbound repo protocol message. Default name only — `RepoService`'s `logPrefix` init option can rename it |
| `libp2p-key-network`  | Coordinator and cluster lookup: FRET neighbour candidates, connected-peer selection and retries, membership filtering, addressless and self-relay-only members *(peer-id suffixed)* |
| `network-membership`  | The embedder's membership predicate (`NodeOptions.isNetworkMember`) misbehaving, one line per refusal it caused: `network-membership:predicate-threw` and `network-membership:non-boolean` (the peer id and what came back; a promise means an async predicate was supplied where a synchronous one is required), plus `network-membership:async-predicate-rejected` when such a promise later rejects *(peer-id suffixed)*. An ordinary `false` logs nothing here; refused peers are counted as `refused=` on `libp2p-key-network`'s `cohort:membership` line, and an evicted coordinator-cache entry is `findCoordinator:cache-refused` there |
| `open-protocol-stream` | `open-stream:connection-dead`, once per connection, when a stream open on an existing connection stayed pending for the whole dead-connection delay (`LinkDeadlines.deadConnectionDelayMs`, the RPC dial deadline) and the connection was aborted so the next request does not choose it — the half-open connection of GitHub #32, which the far side dropped while this side still listed it open. Fields: `peer`, `protocol`, `connection` (libp2p's connection id), `direction`, `limited` (a circuit-relay connection) and `pendingMs`. A request that was opening its stream on such a connection was already answered over the next connection or a fresh dial after the hedge delay (`LinkDeadlines.hedgeDelayMs`); one that had been sent on a stream prepared there earlier is reset by this abort and sent once more (`protocol-client`'s `prepared:resend`), so it is answered about one dead-connection delay late rather than not at all. The line says only that the dead one is now gone. Streams opened through the key network (every RPC client) report it *peer-id suffixed*; the cohort-topic and reactivity transports report it unsuffixed |
| `network-manager`     | `NetworkManagerService`: `awaitHealthy` connection counts and timeouts, cohort key seeding failures, invalid peer ids in a cohort |
| `network:get-manager` | Failures injecting the real libp2p node into the network manager after construction        |
| `peer-address-book`   | Peer multiaddrs learned, capped or rejected: `merge`, `capped`, `record-capped`, `peerstore-miss`, `repaired`, `refreshed`, plus `WARN:` lines for multiaddrs that address nothing or fail to parse, an offered peer id that is not a peer id (`WARN: unparseable peer id offered for address learning` — from the inbound record path; the same line for a record a cluster client fetched appears under `libp2p-key-network`, and the matchmaking hint cannot produce it at all, since `contactHintTarget` has already decoded that id before the merge sees it), and failed peerstore merges *(peer-id suffixed)*. An offer identical to the one this node last merged for that peer is skipped and logs **nothing** — in the steady state that is nearly every offer a commit makes, and a line each would bury the rest of the tag — so `merge` is the count of merges actually sent to the peer store, not of addresses carried to this node.  `repaired` is an offer carrying an address the peer store had aged out being taken out of storage and written back so it reads again, at most once per peer per minute; `WARN: peer-store address repair failed` is that pair of writes rejecting, and `WARN: peerStore kept no readable entry for an address it accepted` is a repair that landed and still left the address unreadable — libp2p's hundred-address-per-peer cap or an embedder's `addressFilter`, not the ageing bug.  `refreshed` is the periodic pass re-stamping a connected peer's stored addresses so they cannot age out while the connection is open (every 20 minutes per connected peer, one line each, and none at all for a peer whose record holds no address); `WARN: peer-store address refresh failed` is one peer's pair of writes rejecting, `WARN: peer-store address write-back failed` says the rescue write after that also rejected and the peer's record may now hold no address at all (the one line here to act on), and `WARN: connected-peer address refresh tick failed` is a whole tick failing, which per-peer containment means should never appear |
| `peer-reputation`     | Reputation scoring: per-peer reports with reason, weight, resulting score and context, resets, `refused self-report` when a report named the node's own identifier — carrying that identifier, the reason, the caller's context and a running count, which is the only place a local fault the node refuses to score against itself is countable — and `refused new record` when the table stood at its `maxPeers` cap with every record banned, so a newly-reported identifier went unrecorded, carrying that identifier, the cap and its own running count |
| `matchmaking-query`   | Matchmaking query transport: dropped and rate-limited inbound queries, dial/decode failures against a primary, and the walking seeker's registration keep-alive — renew and withdraw failures, a slot primary that does not hold the registration yet (`does not hold the registration yet`, expected while admission gossip is in flight), an unusable `primary_moved`, a withdraw neither the admitting member nor the slot primary honoured (`no holder withdrew it`), and a renew or withdraw addressed to this node skipped for want of `selfServe.renew` |
| `matchmaking:seeker-walk` | The seeker's walk: an arrival push dropped because it named another topic than the walk's, and on `:error` a failure releasing the walk's transport when the walk ended |
| `matchmaking:arrival-push` | The cohort side of matchmaking arrival push: a push dropped with no retry (`sign or send failed`, `no reply`, `undecodable ack`) with its contact hint and provider count; from the libp2p send, a contact hint it cannot read (`is neither a peer id nor a multiaddr ending in /p2p/<id>`), a failed dial (`arrival push to … failed`), and the `peer-address-book:*` lines for a multiaddr hint merged before the dial; and records in a matchmaking topic skipped because their payload did not decode |
| `matchmaking:arrival-push-receiver` | The seeker side of matchmaking arrival push: an inbound push dropped with no reply (malformed, or its signature does not verify against the sending peer), and a walk's push queue over its cap dropping the oldest push |
| `sync-service`        | Sync protocol service start/stop, request-handling errors, and archive-build failures per block |

#### Node startup wiring

| Sub-namespace           | What it covers                                                                          |
|-------------------------|------------------------------------------------------------------------------------------|
| `node-wiring`           | Node construction and startup: in-factory `setLibp2p` proxy fallbacks, owned-block seeding, spread-on-churn init, rollback failures after a failed start, one `WARN:` line when no `NodeOptions.storage` was supplied, naming every store the node is then keeping in memory and what is lost with each (for a serving node: the blocks, the under-replication ledger, the state of an agreement in flight, the HLC clock's high-water mark, the blob records and owed-blob ledger, and the blob pieces; for a client, all but the first two), and `hole punching off:` with the reason when the node is built without libp2p's hole-punching service (no directly dialable listen or announce address, or `NodeOptions.holePunching: false`); an address that rule cannot parse logs `WARN: invalid multiaddr` and keeps the service |
| `node-wiring:arachnode` | Arachnode ring membership during startup: ring announcements, ring transitions, ring-shift outcomes, unconfirmed cohort growth, rebalance reaction failures, and `release:unrecorded` (`source`, how many `blocks`, the error) when a confirmed release could not be written to the released-block ledger — the release itself stands and the blocks stay on disk until something offers them again |
| `bootstrap-contact`     | What the node established about its configured bootstrap peers: `dial:connected`, `dial:failed` (with the error), `answer:identified` or `answer:foreign` once identify has settled what a peer is, and `plan:skipped` for a bootstrap address that names no peer. What the key network then made of it is `bootstrap-wait:closed` (with the reason and how many peers are still unheard) under `libp2p-key-network` |
| `identify-on-open`      | Identify exchanges that did not complete, one line each: `identify:foreign` (the peer refused this network's identify protocol, so it is on another network) and `identify:failed` (a timeout, a reset). A completed exchange logs nothing here. `observer:threw` (on `:error`) when one of the observers told about an exchange threw; the others were still told |
| `identify-progress`     | The count of identify exchanges in flight that the cohort reachability gate reads: `settled:unmatched` when an exchange settled for a peer with none in flight (ignored, never counted below zero) |
| `storage-claim-filter` | `installed` once per node, with the two protocol ids, when `filterStorageClaimMerges` in `packages/db-p2p/src/network/storage-claim-filter.ts` wraps the peerStore so libp2p's protocol merge of this network's `repo` or `cluster` protocol into a remote peer's record is dropped. A dropped merge logs nothing; a peer that reads `serves` got there through its own identify |
| `cohort-reachability`   | The offline queue's reachability gate (`node.cohortReachability`), one line each time its answer changes rather than per call: `reachability:closed` with the `reason` (`lookup-failed`, `no-cohort`, `absent-members`, `awaiting-bootstrap`, `identifying`) and the block that closed it, and `reachability:open`. Also `reachability:lookup-failed` with the error, and `reachability:listener-threw` (on `:error`) for an `onChange` listener that threw *(peer-id suffixed)* |
| `relay-reservation`     | The per-relay reservation supervisor a node runs for every listen address naming a relay: `relay-reservation:drive` (with its trigger), `relay-reservation:held`, `relay-reservation:failed` (with the reason), `relay-reservation:slot-taken` (relay discovery filled the slot through another relay; logged once per episode), `relay-reservation:renewed` and `relay-reservation:renew-failed` (with the reason) for the periodic re-request of a held reservation, which repairs a relay that forgot it while the connection stayed open, and the libp2p-internals seam going missing |

#### Reactivity (change subscription and propagation)

| Sub-namespace                  | What it covers                                                                   |
|--------------------------------|------------------------------------------------------------------------------------|
| `reactivity-subscription`      | Subscription manager: backfill retries per revision range, escalation to `resume()`, placeholder subscriber coordinates |
| `reactivity-subscribers`       | Subscriber registry: deliveries rejected and handlers that threw, isolated per revision |
| `reactivity-origination`       | Change origination per collection: origination failures, block-fill and warm-up rotation observations |
| `reactivity-notify`            | Notify transport: dropped sends, undecodable inbound frames, swallowed send failures |
| `reactivity-forwarder-host`    | Forwarder host: ingest failures per topic and revision, isolated local-delivery and notify-send errors, undecodable tail ids |
| `reactivity-recover`           | Recover transport: dial fall-through to the next target, replay/stale and signature-verification rejections, malformed sticky primary |
| `reactivity-push-state-gossip` | Push-state gossip: undecodable frames, frames from non-members, replay entries clipped to fit `maxBytes`, isolated round failures |
| `reactivity-rotation-rereg`    | Rotation re-registration scheduler: scheduling with delay, duplicate notices ignored, ledger-cap evictions, rejected or throwing re-registrations |
| `reactivity-collection-watch`  | Collection watch service: tail reads, registrations and renewals that failed (each retried by the next tick), a scheduled move that found no open subscription, a throwing `onChange`, watches refused after stop |

#### Disputes

| Sub-namespace      | What it covers                                                                               |
|--------------------|-----------------------------------------------------------------------------------------------|
| `dispute`          | Dispute lifecycle: initiation, arbitrator selection, challenge handling and signature checks, vote collection, resolution, revalidation, skips when disabled or the engine is unhealthy |
| `dispute-protocol` | Errors raised while handling an inbound dispute protocol message                                |
| `invalidation`     | Applying and verifying invalidations: duplicate and stale-revision skips, delete/restore, replayed later actions, rejected certificates, signature-verification errors |
| `cascade`          | Dispute escalation cascade: escalate decisions with collection/remainder counts, rejected child applies, escalation-sink errors |
| `engine-health`    | Dispute-engine health: recorded losses, engines marked unhealthy, auto-recovery                 |

#### Cohort-topic integration

| Sub-namespace          | What it covers                                                                           |
|------------------------|---------------------------------------------------------------------------------------------|
| `cohort-topic`         | The cohort-topic host wired into a db-p2p node: promotion and demotion notices (adopted, stale, rate-limited, untrusted, undecodable), coord-engine registry caps, gossip-tick failures, warnings when register/renew bodies are unsigned or the bootstrap-evidence gate is permissive, `privileged-renew` (once per re-attach or withdraw frame this node answered, with `kind` — `reattach` or `withdraw` —, `origin` — `self` for a frame it built for itself, `remote` for one from elsewhere — and `answer`, the reply it gave; a healthy idle group sends none, since its renewals are plain pings, so a steady stream of these says why that group is doing signature work), a key-less participant's abandoned proof-of-work mint (`proof-of-work mint abandoned`, with whether the time budget or the iteration cap ended it, the elapsed time and the try count — the line that explains a cold start a configured cohort keeps refusing on a slow device; a node with a peer key self-endorses instead and never mints), and the commit-log trust anchor's `commit-log-anchor:*` lines (`set` — once per fetch of a tail's group, the revision and cohort size the root certificate is judged against, or `rev=none` when no certified proof was served and the certificate falls back to first use; `equivocation` — two certified actions at one tail revision, a key compromise or fork, never a shortage; `proof-uncertified`; `fetch-failed`; `error`). Distinct from the `optimystic:cohort-topic:*` substrate namespaces listed above |
| `cohort-change-bridge` | The collection-change to origination bridge: origination hooks that threw, per collection and revision |

Address learning is reported from two places: the inbound path (a cluster record arriving from a
coordinator) logs under `peer-address-book`, while the outbound path
(`Libp2pKeyPeerNetwork.recordPeerAddresses`, reached from the cluster/repo clients) logs the same
`peer-address-book:merge` tag under `libp2p-key-network`. Enable `optimystic:db-p2p:*`, or both
sub-namespaces, to see the whole picture. (`ClusterClient` walks records it fetched too, but only
the record-level `peer-address-book:record-capped` tag comes from it, under `cluster-client`; the
per-peer `merge` lines still come from whichever of the two sinks above did the merging — and so
does `WARN: unparseable peer id offered for address learning`, since the id a record carries is
decoded by the sink rather than by the traversal, which is why a bad id in a record the *client*
fetched is reported under `libp2p-key-network`.)

### Telling nodes apart in one process

Integration tests run several nodes in a single process, so their log lines interleave. The
sub-namespaces marked *peer-id suffixed* above append the owning node's peer id (first 12
characters) to their namespace:

```
optimystic:db-p2p:coordinator-repo:12D3KooWAbCd
```

Because `debug` namespaces are hierarchical, a wildcard filter you already use
(`optimystic:db-p2p:*`) keeps matching. To isolate one node:

```bash
# One node's cluster-repair decisions
DEBUG='optimystic:db-p2p:coordinator-repo:12D3KooWAbCd' node app.js

# Every node's, as before
DEBUG='optimystic:db-p2p:coordinator-repo*' node app.js
```

An exact-match filter without a trailing `*` no longer matches these sub-namespaces — add the
`*` (this is why `test/support/capture-log.ts` enables both the bare and the suffixed form).

Only these three sub-namespaces carry a peer id today; the rest are flat. If a diagnosis needs
per-node attribution from another subsystem, pass its peer id as `createLogger`'s second argument
— the mechanism is already in place.

### quereus-plugin sub-namespaces

| Sub-namespace         | What it covers                                                       |
|-----------------------|---------------------------------------------------------------------|
| `plugin`              | Plugin registration (config dump when `debug` option set)           |
| `module`              | Virtual table change-subscription lifecycle: subscribe/notify/teardown; `index:tree-open` and `index:seek` (below); `offline:unknown-policy-tag` (a table's `optimystic.offline` tag names neither `'queue'` nor `'network'` and is read as `'queue'`; once per table); `offline:read-served-locally` (in offline mode, a live read of a `'queue'` table was served from this machine's own view because the cohort could not be reached — `because=gate-closed` when the reachability gate said so and no refresh was tried, else the `BlockUnavailableError` reason the refresh failed with; once per table until a refresh reaches the cohort again; docs/offline-sync.md §Reads in offline mode) |
| `collection-factory`  | Collection watch no-op notices and libp2p node shutdown             |
| `txn-bridge`          | `commit:collections` (below) — which collections each commit carries, `mode=offline` for one sealed into the offline queue; `offline:local-ack-unavailable` (a dirty set that cannot be one queue entry took the network route; README § Offline mode); `offline:network-policy` (a transaction begun in offline mode writes a table tagged `"optimystic.offline" = 'network'` and is acknowledged by the network); `offline:queue-bypassed` (a network-acknowledged commit made while transactions are queued cannot be one queue entry, so it commits ahead of them) |
| `offline-mode`        | The mode under `plugin.offline` (`OfflineMode` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/offline-mode.ts`): `offline:entered` / `offline:exited`, `offline:status-listener-threw` / `offline:state-listener-threw` (a host listener threw; isolated, the rest still run), `offline:announce-failed` (telling a `Database`'s watchers that a failed transaction's table changed threw or rejected — a closed `Database` does; isolated, the drain goes on), `offline:network-commit-timeout` (a network-acknowledged commit waited behind the queue past `offline.networkCommitTimeoutMs`: `sent=false` withdrew it, `sent=true` left it queued), `offline:schema-change-refused` (a DDL statement that changes how a table's rows are stored was refused with `QueuedEntriesBlockSchemaChangeError` because queued transactions wrote the table; names the table, the operation and the transaction ids), `offline:reachability-threw` with a `table=` (a table's reachability gate threw when a live read asked it; the read refreshes anyway and the refresh's own outcome decides), and `offline:restore-pass-failed` (a restore pass scheduled off a statement's path, or started by the reachability gate, threw — `from=gate`, or the `table=` whose read scheduled it; a pass that found a transaction open says so in the error and is retried by the next trigger). The queue's own lines are under db-core's `offline` namespace above |
| `offline-restore`     | Putting journaled offline transactions back after a restart (`OfflineRestore` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/offline-restore.ts`; docs/offline-sync.md §Restore after a restart): `offline:restore-deferred` (a record could not be put back — `reason=table-missing`, `unreadable` or `collection-mismatch`, with the `table=` it stopped at — and it and every later record stay journaled; once per pass per record), `offline:restore-collection-mismatch` (the table a record names no longer backs the record's collection; it was re-declared over another URI while this machine was down), `offline:restore-stuck` (a deferred record is in doubt and its table is gone, so it can neither be put back nor discarded; once per record), `offline:restore-settled-record` (an entry record found beside its transaction's outcome record — a delete a crash lost — is deleted and nothing is put back), `offline:restore-discard-failed` (settling a deferred record the application discarded threw), and `offline:journal-write-failed step=settled` (the discarded record's outcome write threw; its other records are deleted regardless) |
| `blob`                | The blob service `plugin.blobs` and `plugin.blobsFor(table)` hand out, and the per-network backend behind them (`SqlBlobService` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/sql-blob-service.ts`, `CollectionFactory.getBlobBackend`): `blob:backend-single-machine` (a network's blobs are kept by this machine alone, with the transactor `key=` and a `reason=` of `transactor-has-no-node` — `local`, `test`, `mesh-test` or a custom transactor, which is the configuration working as intended — or `node-without-blobs`, a node a host injected that carries no blob service; once per network), `blob:backend-resolution-failed` (resolving a network's blob store threw — for a progress or durability listener, for the pin reconciliation's walk of every known store, or for the default network's store that `plugin.hydrate` resolves so that walk has somewhere to look, which carries `step=hydrate`; nothing is remembered, so the next use retries), and `blob:backend-listener-threw` / `blob:progress-listener-threw` / `blob:durability-listener-threw` (a host listener threw; isolated, the rest still run). `blob:scope-register-failed key=… scope=… …` (`BlobScopeRegistration` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/blob-scope-registration.ts`, [blobs.md §Registering references](blobs.md#registering-references)): reading or writing a network's blob scope registry threw while a `create table` or `add column` was putting a table's reference tree in it. Nothing is remembered, so the next statement retries, and the statement itself is refused with that failure as its cause — so this line is the detail behind a refusal, not a silent fault. The pin lifecycle of a committing transaction (`SqlBlobPins` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/blob-pins.ts`, [blobs.md §Committing a reference](blobs.md#committing-a-reference)): `blob:pin-held transaction=… refs=…` once per commit that pinned something, before anything is sent; `blob:announced transaction=… ref=… scope=…` one per reference announced after the commit landed; `blob:pin-kept transaction=… ref=… scope=… reason=…` for a reference whose pin was NOT released — `reason=scope-not-committed` (a partial commit's other half), `scope-unregistered` (the network's scope registry could not be confirmed, so nothing was announced into a tree no storage node reads) or `announce-failed` (which is every reference on a node built without a blob copy drain). **`pin-kept` is not a loss**: the bytes are kept on this machine and the release is retried later, so an operator reading it is seeing a deferral. `blob:pin-released transaction=… ref=… reason=…` is the opposite — a pin dropped with NO announcement, because nothing on the network references those bytes and the writer's next piece sweep may take them: `reason=scope-not-committed` (a queued transaction settled without committing that scope), `scope-dropped` (the table whose reference tree the pin names is certainly gone from the network's scope registry), `not-listed` (the reconciliation read the scope's reference tree with confidence and the reference is not in it, so the transaction never committed it or a later one removed it) and `put-outlived-transaction` (a `put` whose bytes arrived after the transaction that started it had ended, which no row of that transaction can reference — [blobs.md §SQL](blobs.md#sql) says to put outside a transaction, or with an explicit `owner`, to keep such bytes). `blob:pin-release-failed ref=… owner=…` is an `unpin` that threw — the pin stays and the next pass drops it — and `blob:pin-settle-failed transaction=… error=…` is a whole settling arm that faulted, which should not happen since each reference is handled on its own. The restart reconciliation (`SqlBlobPins.reconcile`, [blobs.md §SQL](blobs.md#sql)) adds `blob:reconcile-uncertain scope=… refs=…`: a reference tree could not be read with confidence, so the pins under that scope are KEPT and retried on the next restart or reachability wake. It is not a loss either; a line that repeats on every wake means that network's cohort has stayed unreachable. `blob:pin-listing-failed key=…` is a store whose pins could not be enumerated, so the pins it holds are left for the next trigger (`reason=sweep-unstaged` names the holding-period sweep below rather than a settlement). The holding period on a blob put outside any transaction (`SqlBlobPins.sweepUnstaged`, [blobs.md §SQL](blobs.md#sql)) adds `blob:unstaged-expired ref=… putAt=…`: a blob put with no transaction open and never referenced passed its holding period (`blob_unstaged_holding_ms`, 24 hours by default) and was unpinned, so the next piece sweep deletes it. Expected traffic for an application that abandons uploads, and a burst of it after a long-idle process is the backlog catching up; it is never emitted for a reference any live or queued transaction holds. `blob:unstaged-unreadable ref=… owner=…` is a `sql-unstaged/` label whose time this build cannot read — written by a newer build, or corrupt — left pinned deliberately and logged once per label, so the same stuck label does not log on every sweep: those bytes are kept for ever until a build that understands the label releases them, or the pin is dropped by hand. None of these can fail a commit: the write is durable or queued by the time they run. The blob store's own lines are under db-p2p's `blob:store` namespace |

#### Which collections did a write carry?

A table with a secondary index is stored as **two or more separate collections**: the main table
tree at the table's `collectionUri`, and one index tree at `<collectionUri>/index/<indexName>` per
maintained index. A single `insert` must stage into all of them and commit all of them. Two lines
make that answerable from a log; enable both (`DEBUG='optimystic:quereus-plugin:*'`, or
`DEBUG='optimystic:quereus-plugin:txn-bridge,optimystic:quereus-plugin:module'` if that is noisy):

```
optimystic:quereus-plugin:txn-bridge commit:collections mode=legacy count=2 default/main/Usage=staged default/main/Usage/index/by_token=staged revs=default/main/Usage:7@tx:Kx9f-2Qa,default/main/Usage/index/by_token:3@tx:bT1r_04c node=A
optimystic:quereus-plugin:module index:tree-open table=Usage index=by_token uri=tree://default/main/Usage/index/by_token collection=default/main/Usage/index/by_token node=A
```

Reading `commit:collections` — one line per commit, emitted **before** the flush:

- `mode=legacy` is the no-coordinator mode. Its set is the **dirty set**: a tree lands there only
  once DML staged into it, so an index collection *absent from the line* means the index was never
  staged into. How the set is pushed depends on how many of its trees are `=staged`: one is
  flushed with its own `sync()`; two or more are pended as one batch through a per-commit
  coordinator and committed only once every pend was accepted (see
  [transactions.md](transactions.md), "Legacy (single-node) commit").
- `mode=session` is the distributed-consensus path. Its set is the **whole live collection
  registry**, because the coordinator commits by iterating its own collection map — so an index
  collection being *listed* does not by itself mean this write touched it; `=staged` is what says
  that.
- Each id carries `=staged` (unflushed changes pending at commit time) / `=clean` / `=unknown`.
- A `revs=<id>:<revision>@<actionId>,...` field names the committed revision each collection is
  reading at, in the same sorted order as the ids, and the action that produced that revision.
  `:none` means the collection is **invented**: nothing was ever committed under that id and this
  process staged a fresh empty one, so it has no committed revision at all. `:unknown` appears only
  for a test double that does not implement the accessor. Both words mean the same two things in
  the action half — `@none` is "asked, and there is no action recorded at that revision" (an
  invented collection, or a revision slot the log gave to a checkpoint or invalidation entry, which
  take a revision of their own but carry no action), `@unknown` is "the source could not be asked". The revision is the discriminator the id cannot be
  (see the note below on ids being block ids), and the **action id is the discriminator the
  revision cannot be** — see *Comparing action ids* below.
- A trailing `node=` field names the node that emitted the line. See *Which node emitted this
  line?* below.
- **The revision is the one the collection is reading at, and this line is emitted BEFORE the
  flush — so the commit it announces lands at that number plus one** (`:none` lands at `1`). Three
  successive inserts against one table therefore print `:none`, `:1`, `:2` for the table
  collection, leaving it at revision `3`. Always add one before comparing this number against a
  reader's `index:seek` `rev=`; forgetting to is an off-by-one that makes a perfectly converged
  reader look one revision stale, and a genuinely stale reader look converged.
- The revisions are a **separate trailing field on purpose**, not folded into the id tokens: the
  `<id>=staged|clean|unknown` tokens are unchanged from before revisions existed, so an existing
  grep or parser keyed on a collection id keeps matching. `node=` was likewise appended last, so
  every token that predates it stayed where it was.
- **Splitting a `revs=` pair: on `,`, then on the LAST `@`, then on the LAST `:` — in that order.**
  Both the id half and the action-id half contain colons in ordinary use (an id is a URI path, and
  db-core stamps session-mode action ids as `tx:<hash>`), so splitting the whole pair on its last
  `:` tears the action id in half. The `@` is unambiguous in the other direction: any `@` inside an
  action id is escaped `%40`, so the last `@` in a pair is always the separator. Take everything
  after it as the action id, then split what is left on its last `:` into id and revision.
- `count=` is emitted **before** the id list, so a truncated line still reports how many
  collections there were; if `count=` and the number of ids disagree, the line was truncated.
- Ids are sorted, so two nodes' lines compare directly by eye. `count=0` is normal — a commit whose
  bridge had no dirty trees.

Reading `index:tree-open` — one line per index tree opened (bring-up, not per write). It prints
both the derived URI and the collection id it resolved to, because they differ (the `tree://`
scheme is stripped to form the id) and `commit:collections` prints ids, plus the `node=` that
resolved it. Two nodes resolving
**different** `collection=` values for one logical index would produce a symmetric "each node's
index holds only its own rows" symptom while leaving the main table fine — a failure shape the pair
of lines separates from "the index collection was absent from the commit".

**The collection id in these lines IS the collection's header block id.** `CollectionId` is a
`BlockId` (`packages/db-core/src/collection/struct.ts`), and `Collection.readLogEnds`, which every
open and refresh starts from, asks for the header under the collection id itself — the
collection id used directly as a block id. So two nodes
naming the same id are addressing the same header block; identity cannot fork, and there is
nothing to gain by printing a block id separately (do not go looking for one — a collection id is
simply its URI with `tree://` stripped). What CAN differ between two nodes is the revision each is
reading that header at.

#### Which revision did a read descend?

`commit:collections` answers the write side. `index:seek`
(`optimystic:quereus-plugin:module`) answers the read side — one line per index-driven scan:

```
optimystic:quereus-plugin:module index:seek table=Usage index=by_token collection=default/main/Usage/index/by_token main=default/main/Usage arm=committed rev=3@tx:bT1r_04c main_rev=7@tx:Kx9f-2Qa dir=asc seek=%01tok-a%00 matched=0 rejected=0 scan=0 node=A
```

- `arm=committed` — a pre-transaction snapshot read, which deliberately never refreshes from the
  network. `arm=live` — the scan ran `update()` on both trees immediately before descending.
- `rev=` — the index collection's committed revision, followed by `@` and the id of the action
  that produced it; `none` when that collection has adopted no committed revision at all — either
  it was invented locally, or nothing has been committed under its id yet (see the caveat under the
  table below, which separates the two). `@none` in the action half means no action is recorded at
  that revision (an invented collection, or a revision slot the log gave to a checkpoint or
  invalidation entry).
- `main_rev=` — the main table collection's revision, and its action id, at the same instant. A table's main tree and
  its index trees are separate collections refreshed through different call sites, and a
  collection's revision advances only on an explicit call on that collection — `update()`/`sync()`
  on the single-node path, or `recordCommitted()` when the coordinator commits it in session mode.
  Nothing advances it passively, so the two trees can be sitting at different moments, which is the
  failure this line exists to expose.

  **Do not subtract `rev=` from `main_rev=`.** Every collection has its own independent revision
  counter, so the two numbers are not on one scale and are routinely unequal on a perfectly healthy
  run (`rev=4 main_rev=3` is normal). A revision is only comparable to another revision **of the
  same collection** — this node's `rev=` against the writer's `commit:collections` revision for
  that same collection id, or against the other node's `index:seek` `rev=`. **The action ids are
  the exception** — see *Comparing action ids* below.
- `node=` — which node emitted the line; see *Which node emitted this line?* below.
- `collection=` / `main=` — the index collection's id and the main table collection's id. One
  line therefore names both collections the scan read, and joins to `commit:collections` and
  `index:tree-open`, which print the same ids.
- `dir=` — `asc` or `desc`: which way the index tree was walked. `desc` means the statement's
  `order by … desc` is being served by walking the index backwards (`walkDelivering` in
  `packages/quereus-plugin-optimystic/src/schema/index-walk.ts`); a seek that claimed no ordering
  always reads `asc`.
- `seek=` — the framed index key the descent bracketed on, percent-escaped (the framing carries
  control bytes, so a raw key would break whitespace-separated parsing). An `in (…)` list seeks one
  key per distinct listed value — per distinct combination, when the list sits beside other sought
  key columns — on this one line: the keys are joined with commas in the order
  sought, which is the tree's ascending order rather than the order the statement wrote them, so
  `where token in ('tok-b', 'tok-a')` prints `seek=%02tok-a%00,%02tok-b%00`. Two nodes seeking the same
  SQL value must print the same `seek=`; a difference means the key framing diverged rather than
  the tree. An empty `seek=` is the whole-index prefix: an ordered walk of every entry, serving an
  `order by` with no equality on the index's leading columns, in the direction `dir=` says;
  `seek=unset` means the scan sought nothing at all — in practice every seek value, or a range
  bound, arrived NULL, which the scan refuses because `col = NULL` is UNKNOWN, so `matched=0
  rejected=0 seek=unset` is a correct empty answer and not an index fault. A range predicate
  prints the two tree keys the scan walked between as `low:high`, each escaped the same way:
  `t > 'a' and t < 'b'` prints `seek=%02a%00%03:%02b%00`, where the `%03` past the framed `'a'` is
  what skips every entry of `'a'` itself. An end the statement does not bound — or bounds with a
  value the tree cannot apply, one holding a UTF-16 unit at or above U+D800, which is then tested
  on each row — prints as the prefix's open end, `%02` below and `%03` above. **Compare it, do not decode
  it** — un-escaping yields the raw tuple framing (element tags, escaped NULs), not the SQL value
  that was sought; and only `A-Za-z0-9._-` survive verbatim, every other code unit becoming `%XX`
  or, above U+00FF, `%uXXXX` — which is not valid percent-encoding, so a decoder would reject or
  mangle a key carrying non-Latin-1 text.
- `matched=` — how many **index entries** the seek produced across all its keys, counted before the
  row fetch. Entries dropped later still count here. It is a **floor**: a scan the caller abandons
  early (a satisfied `LIMIT`, an error mid-scan) reports what it had produced when it stopped, so
  `matched=0` still means the descent found nothing.
- `rejected=` — how many of those entries the scan then dropped, because the row their primary key
  names is gone, does not imply the entry, was already returned under an earlier key of the same
  list (a row that moved between the two seeks), or failed a range bound the tree could not apply.
  `matched - rejected` is what the scan returned through the index. Apart from that last cause, any nonzero value
  means **the index tree and the main table disagreed as this scan read them**, which has two
  causes — read `rev=`, `main_rev=` and `arm=` on the same line to tell them apart:
  - **The tree is damaged** — it holds an entry no row accounts for. Run
    `plugin.verifyIndexes(db, table)` on *this* node to see which entries — see [§Does an index
    agree with its table?](#does-an-index-agree-with-its-table) below.
  - **The two views are at different moments** — an `arm=live` scan refreshes the index and main
    collections through different call sites, so an index ahead of the main table produces an entry
    whose row the main view has not caught up to, and the scan rejects it. The tree is fine; the
    read is skewed (see `main_rev=` above). `arm=committed` cannot do this — both views are taken
    from one committed moment.
  - **A range bound was tested on the row** — the scan walked a range one of whose ends the tree
    could not apply (that end prints open in `seek=`, above), and the row the entry led to lies
    outside the predicate. The tree and the table agree; nothing is wrong. A `where t < ?` bound
    to a value of that kind rejects most of the entries it reads, up to the 256 after which it
    finishes by scanning the table (`scan=`, below).

  It is a floor for the same reason `matched=` is. One more thing can make `matched=` exceed the
  rows a `limit` asked for: text at or above U+D800 (an emoji, `～`, a private-use character) is
  held back and sorted in runs before it is yielded, because the tree's code-unit order and the
  engine's code-point order differ on it (`inEngineOrder` in
  `packages/quereus-plugin-optimystic/src/schema/index-walk.ts`), so a walk whose first rows are
  such text reads the whole run before it yields the first of them.
- `scan=` — `1` when a walk or range stopped reading the index and finished by scanning the table,
  which it does after 256 entries (`WALK_ROWS_BEFORE_SCAN` in
  `packages/quereus-plugin-optimystic/src/schema/index-walk.ts`); `0` otherwise, and always for an
  equality seek or an `in (…)` list. `matched=` and `rejected=` stay counts of index entries, so on
  a `scan=1` line `matched=256` is where the walk stopped, not how many rows the statement returned,
  and the rows the scan supplied are in neither count. A long ordered read reporting `scan=1` costs a
  scan and sort; one that fills a page reports `scan=0`. The planner leaves an unlimited ordered read
  with no filter, on a table larger than 256 rows, to the engine's scan and sort, which emits no line
  here; `scan=1` comes from a walk under a residual filter, a range, or a walk of a table that has
  grown since `analyze` measured it. A `limit` smaller than 256 can still report `scan=1` when the
  first rows are text held back as above and the run outlasts the 256 entries.

**Only an index-driven plan emits this line.** A primary-key point lookup, a primary-key range
query, and a full table scan all read without descending an index tree, so they emit nothing here.
No `index:seek` line for a failing query therefore means *the planner did not route it through the
index* — check the plan before concluding anything about the index collection. (Confirming the same
query is index-routed on both nodes is itself worth doing: a query that seeks on one node and
full-scans on the other explains an asymmetric result on its own.)

When a row is written on node A and an index-driven lookup on node B cannot find it, read node B's
`index:seek` line against the revision node A's write **landed at**. That landing revision is not
printed anywhere — derive it from node A's `commit:collections` line for the same collection id:

```
landed = (revs= value for that id) + 1      # and `none` + 1 = 1
```

Call that `landed` below. Getting this step wrong inverts every row of the table.

| Node B's index collection at the failing read | Reading |
| --- | --- |
| `rev=none` | Node B invented its own empty index collection and never adopted the committed one. |
| `rev` lower than `landed` | A refresh gap — the collection is real but stale; nothing advanced it before the read (no `update()`/`sync()` on the single-node path; no coordinator `recordCommitted()` in session mode). Being short by exactly one is the ordinary shape of this, not evidence of anything else. |
| `rev` at or above `landed`, `matched=0` | The write's index action did not survive commit despite being staged. Look at the sync/merge and conflict replay, not at refresh. (`above` is normal: any later commit under that id moves the collection past `landed`.) |
| `rev` at or above `landed`, `matched>0`, but the SQL still returned no row | The index held the entry and the main-table fetch dropped it — compare `main_rev=` against `landed` for the **table** collection (same collection on both sides), never against `rev=`. |
| `seek=` differs between the two nodes for the same SQL value | Neither of the above: the two nodes framed different keys, so the seek never addressed the entry that was written. |
| A live refresh ran immediately before the read and `rev` did not move | Split it by action id. **Same action id at a lower revision than `landed`**: the refresh ran and closed nothing, so the gap is real — the node is genuinely behind on one collection. **Different action id at the same revision as another node's**: the two nodes are not on one collection at all; each built its own copy under the same id, each counting its own revisions. For the first of those, db-core can confirm the refresh itself came up short — see *Did the refresh itself fail to close the gap?* below. |

`none` on its own is not proof of the invention race — a collection that has legitimately never
been committed yet also reports `none`, and a first insert normally shows the main table collection
at `:none` in the very `commit:collections` line that creates it. `none` is a finding only when
something has already been committed under that id, which is exactly the case the table above
scopes to (node A committed first).

For `arm=committed` over a tree that was staged into the in-flight transaction, the view is pinned
to the transaction's first-touch boundary, which can be older than the `rev=` printed here (the
collection's current revision); for a clean tree the two are the same moment.

#### Did the refresh itself fail to close the gap?

`index:seek` shows the revision a read descended at, but it cannot say whether the `update()` that
ran just before it *tried and failed* to advance or simply found nothing newer. `Collection.update()`
answers that from the inside, on the `optimystic:db-core:collection` namespace:

```
optimystic:db-core:collection collection:context-short-of-tail id=default/main/Usage/index/by_token tag=k3Vq_A before=1 after=1 tail=6
```

A refresh reads the collection's **log tail block**, whose stored state names the most recent
revision committed under that collection id, and then advances the collection by a separate walk of
the log chain. This line is emitted when the walk lands **below** what the tail had just claimed —
the refresh provably closed nothing, and the collection is still behind a revision it had already
been told about. Fields:

- `id=` — the collection id, the same value `index:seek` prints as `collection=` / `main=`.
- `tag=` — a short random tag naming the collection **handle** that reported, minted once when that
  handle is opened. One process routinely holds several handles on one collection id (a reader and
  a writer, or one per open); without this field their lines interleave into what reads like a
  single handle contradicting itself. Two different tags on one `id=` means two handles — same
  process or not, this field alone cannot say which. All four lines on this namespace carry it.
- `before=` / `after=` — the revision the collection held going into the refresh and coming out of
  it. `before` equal to `after` means the refresh moved it nowhere at all. `none` in either position
  means the collection held no committed revision at that point.
- `tail=` — the revision the tail block claimed as committed. This is the number the refresh should
  have been able to reach.

It is **only ever a report**: `update()` returns normally, and the collection deliberately does not
adopt `tail=`. The tail's number and the walk's number are read through different paths, and
adopting the higher one would hide exactly the disagreement the line exists to expose.

Silence here is meaningful too, and is the more common case. A collection with no header, no log
tail, or a tail that names no committed revision has nothing to fall short of — nothing has been
committed under that id yet — and emits nothing. So for the decision-table row *"a live refresh ran
immediately before the read and `rev` did not move"*, this line is the db-core-side confirmation:
**present** means the refresh ran and demonstrably failed to catch up, so look at the refresh path;
**absent** means the refresh had nothing newer to adopt, so the stale content came from somewhere
else — a divergent lineage (see *Comparing action ids* below) or a write that never landed.

**What silence does not prove.** The comparison is entirely local: it measures the walk against the
number *this node's own tail read* just returned, not against what the cluster actually holds. If
that tail read was itself served a lagging view, `tail=` is low, the walk matches it, and the line
stays quiet while the collection is genuinely behind the cluster. So absence rules out "the refresh
read a newer number and failed to reach it" — it does not rule out "this node cannot see the newer
number at all". When the tail read lags *below* a revision the collection already holds, the sibling
line below fires and names it; when it lags while the collection holds nothing yet, nothing fires,
and the gap has to be found by comparing revisions across nodes instead.

Its sibling `collection:context-not-lowered` reports the opposite guard — a collection declining to
move *backwards* because a read returned an older view than the revision it already holds:

```
optimystic:db-core:collection collection:context-not-lowered id=default/main/Usage/index/by_token tag=k3Vq_A site=refresh heldRev=4 readRev=3 heldAction=fR1TfGRxHLN_Icl0ZK-XIw readAction=fR1TfGRxHLN_Icl0ZK-XIw
```

- `heldRev=` / `readRev=` — the revision this handle already holds, and the lower one the read
  returned. The read is discarded; the handle keeps `heldRev=`.
- `heldAction=` / `readAction=` — what each side names as the action at `readRev=`. **Both are taken
  at the same revision — the read's — because that is the only one the two can be compared at**, and
  that comparison is the field that makes the line diagnosable:
  - **Same id** (as above) — the read is an older view of *this* handle's own lineage. Ordinary lag,
    correctly refused; nothing has forked.
  - **Different ids** — the read came from a different lineage altogether: a fork being sealed
    underneath this handle rather than lag. A `lineage-divergence` line reporting the same split
    normally accompanies it.
  - **`heldAction=none`** — this handle's own context names no action that far back, so the line
    cannot say which. That is the signature of a context bootstrapped from a tail block claiming a
    revision its own log never reaches: the handle's whole list *is* that one claim, which is also
    why `lineage-divergence` stays silent (it has no revision the two sides share). `readAction=none`
    means the same on the read's side — see *Silence is weaker evidence* below.
- `site=` — which call path reported; see the description of the field under `lineage-divergence`.

All four lines are worth enabling together:

```bash
DEBUG='optimystic:db-core:collection' node your-app.js
```

The third line on this namespace covers the case the two above structurally cannot: **lineage
divergence**. Both shortfall numbers come from one chain — a forked replica is internally
self-consistent, its tail claiming exactly what its own walk reaches — so two copies of one
collection id holding the same revision under different actions keep `context-short-of-tail`
silent forever. The refresh instead compares the action ids the two sides name, revision by
revision across the range they both cover, and reports the LOWEST revision they disagree at — a
mismatch anywhere means the local copy and the stored log are provably different lineages (see
*Comparing action ids* below — this is that comparison, run by db-core itself on every refresh
that walks the log, without needing a second node's lines). A refresh that finds nothing new does
not walk: it compares only the entries in the log tail block (up to 32) and walks if any disagree,
so a split below those, on a collection nobody is writing to, is reported by the first refresh
after the next commit rather than by an idle poll:

```
optimystic:db-core:collection collection:lineage-divergence id=default/main/Usage/index/by_token tag=k3Vq_A site=refresh forkRev=1 heldAction=fR1TfGRxHLN_Icl0ZK-XIw readAction=vR5WcYtFvwoW2nYPa8BqCg heldRev=2 readRev=2
```

- `id=` — the collection id, joining to `index:seek`'s `collection=`/`main=` and to
  `commit:collections`.
- `tag=` — the reporting handle, as described for the shortfall line above.
- `site=` — which of the two call paths ran the comparison. **The two mean entirely different
  things and lead to different places**, so read this field before anything else:
  - `site=refresh` — a live `update()`: this handle's own copy against the stored log. A divergence
    here indicts a forked **replica** — two copies of one collection id built separately, each
    internally consistent.
  - `site=attach` — the open path: the log tail block's claim about which action produced the
    latest revision, against a walk of that same tail's own chain. Both sides came out of
    **storage**, so a divergence here says storage is internally inconsistent about one revision.
    No replica is implicated. The open still succeeds.
- `forkRev=` — the **lowest** revision the two sides both name an action for and disagree about:
  where the lineages provably parted. It is not necessarily the revision either side currently sits
  at — a copy that forked and kept writing agrees with storage at the revisions above the split, so
  the split point is usually *below* the current revision. Read it as an **upper bound**: only
  revisions *both* sides still list are comparable, so a split older than the read log's most
  recent checkpoint is reported at the lowest surviving disagreement instead of at the true split.
- `heldAction=` / `readAction=` — the two action ids **at `forkRev=`**: `heldAction` is what this
  handle's own context carries there (its lineage marker), `readAction` is what the freshly-read log
  names there. Across all four lines on this namespace a `*Rev=` field is always a revision number
  and a `*Action=` field is always an action id.
- `heldRev=` / `readRev=` — the two contexts' own current revisions. Together with `forkRev=` these
  say how far each side has travelled since the split: `forkRev=1 heldRev=8 readRev=8` is a fork
  that has been diverging for seven commits on both sides; `forkRev=8 heldRev=8 readRev=8` is one
  that has just happened.

Three things to know when reading it:

- **It fires once per discovery, not once per refresh — and on `site=refresh` the handle acts on
  it.** A refresh that adopts the log's context (`update()` returns normally; nothing throws) and
  finds it names another action at the revision the handle held drops the handle's whole read cache
  and its floors and re-stages whatever was staged, so from then on the handle reads the network's
  lineage and the next refresh has nothing left to report. That happens whether or not this
  namespace is enabled — only the line itself needs it. Seeing the line once is the finding; do not
  wait for it to repeat. Two cases repeat, or do nothing, by design. A line with a
  `collection:context-not-lowered` beside it on the same `tag=` is a refused read: the handle holds
  a higher revision on the other lineage, keeps it, drops nothing, and reports both lines on every
  refresh — it has sealed a fork that only reconciliation can resolve (see [transactions.md §Partition Recovery and Reconciliation (Design)](transactions.md#partition-recovery-and-reconciliation-design)).
  And a `forkRev=` below `heldRev=` where the two sides agree at `heldRev=` itself, or name no action
  there, is reported without being acted on, since the handle decides by the held revision alone.
  `site=attach` lines never drop anything: an opening handle has no cache yet.
- **Silence is weaker evidence than for the shortfall line.** A revision is only comparable when
  *both* sides name an action for it, and three ordinary situations leave one side empty: an
  invented collection (no context at all); a revision whose log slot went to a checkpoint or
  invalidation entry rather than an action; and revisions older than the read log's most recent
  **checkpoint**, since a freshly-read context only lists actions back to that checkpoint. If the
  two sides' lists have no revision in common at all — which is what happens once a copy has fallen
  far enough behind — a real fork goes entirely unreported. Cross-node comparison per *Comparing
  action ids* below remains the ground truth.
- **Opening a collection can fire it too, and means something different** — that is what `site=`
  is for. `site=attach` is the open path, where the two sides are not one node's copy versus
  storage but two parts of *storage itself*: the tail block's state metadata (which names the
  action that produced the latest committed revision) versus the log entries under that tail. It
  says storage is internally inconsistent about one revision, not that some replica forked. The
  open still succeeds either way.

##### Worked example: what these fields buy you

A two-machine run in August 2026 produced exactly three lines on this namespace, and they are the
reason the extra fields exist. As captured then:

```
collection:lineage-divergence id=default/FormationUsage/index/FormationUsageByToken rev=1 held=63cJ... read=vPYE...
collection:lineage-divergence id=default/FormationUsage/index/FormationUsageByToken rev=2 held=W0vd... read=NEJ5...
collection:context-not-lowered  id=default/FormationUsage/index/FormationUsageByToken held=4 read=3
```

Something was clearly wrong — one collection id, four distinct action ids across two revisions —
but nothing in those lines answers the three questions an operator has to answer next, and each
one changes where you look:

1. **Was the fork in a replica, or in storage?** Both divergence lines could have come from
   `update()` (a replica forked) or from an open (storage self-inconsistent). Nothing
   distinguishes them, and the two lead to completely different investigations.
2. **Where did the split start?** Lines at revision 1 *and* revision 2 look like two separate
   forks. They are more likely one fork at revision 1 that the old single-revision comparison
   re-reported at revision 2 as both sides kept committing — but the lines cannot say so, because
   each only ever compared at the reporter's then-current revision.
3. **Was this one process disagreeing with itself, or two?** A `context-not-lowered` at `held=4
   read=3` from the *same* handle that reported the forks means something quite different from one
   arriving from a second handle in the same process; the revisions do not overlap with the
   divergence lines either way, so even the ordering is a guess.

The same three events on today's build carry the answers in the lines themselves:

```
collection:lineage-divergence id=default/FormationUsage/index/FormationUsageByToken tag=k3Vq_A site=refresh forkRev=1 heldAction=63cJ... readAction=vPYE... heldRev=1 readRev=1
collection:lineage-divergence id=default/FormationUsage/index/FormationUsageByToken tag=m8Tz_C site=refresh forkRev=1 heldAction=63cJ... readAction=vPYE... heldRev=2 readRev=2
collection:context-not-lowered  id=default/FormationUsage/index/FormationUsageByToken tag=7pQ1_B site=refresh heldRev=4 readRev=3 heldAction=W0vd... readAction=NEJ5...
```

Read straight off: both forks are `site=refresh`, so a **replica** forked and storage is not
implicated. Both name `forkRev=1` with the same pair of ids, so it is **one** split at revision 1,
seen by a second handle that had travelled one commit further on the forked side — not two
independent forks. (One handle cannot print both: the refresh that reports a fork adopts the log's
lineage, so that handle has nothing left to report.) And the refusal comes
from a **different** `tag=`, naming two different actions **at one revision** (revision 3, the
read's) — so that handle is not merely lagging: it is a second, separately-lineaged copy in the
same process, which is the finding.

(The tags and ids above are illustrative; the point is which questions the fields answer, not the
particular values.)

##### The write path's report of the same failure

The three lines above are the *read* path's account of a refresh that closed nothing. `sync()`
reports the same failure from the *write* side, and it is the one that has consequences: a write
whose refresh cannot move it is re-requesting a revision that is already taken, so every remaining
retry is guaranteed to fail exactly as the first one did.

```
optimystic:db-core:collection collection:sync-stalled id=default/main/Usage/index/by_token tag=k3Vq_A heldRev=none requestedRev=1 staleBlock=default/main/Usage/index/by_token/log staleRev=42 strike=1 of=2
```

A responder sets a *confirmed revision* on a rejection only after reading that revision out of its
own storage as durably held by somebody other than the requester. Revisions are one counter per
collection and every commit touches the log tail, so that number binds the whole collection; and
because reverting a commit consumes a **new** revision rather than releasing the old one, a
confirmed revision never becomes free again. This line is emitted when both halves of "the next
attempt cannot possibly differ" hold: the revision the next attempt would ask for is at or below
such a confirmed number (so the request is already lost before it is sent), *and* the refresh in
between moved the collection nowhere — `requestedRev` unchanged since the previous attempt, which
is what "nowhere" means for a revision that can only ever advance. Fields:

- `id=` / `tag=` — the collection id and the reporting handle, exactly as on the three lines above.
- `heldRev=` — the revision this handle believes is current, or `none` for a collection that has
  committed nothing (an invented one, or one whose first write is still failing).
- `requestedRev=` — the revision the next attempt would ask for: `heldRev + 1`, or 1 for `none`.
- `staleBlock=` / `staleRev=` — the block a responder named, and the confirmed revision it reported
  that block already committed at. `requestedRev` at or below `staleRev` is the whole finding.
- `strike=N of=M` — consecutive stalled refreshes, and the budget. `M` is the `maxStalledAttempts`
  sync option (default 2). At `strike == of`, sync throws `SyncRevisionStalledError` rather than
  spending the rest of its attempt budget; the line is emitted on **every** strike, so `strike=1`
  on its own is a warning, not a failure.

Two strikes rather than one because a writer that merely **lost a race** can transiently read a
view that has not yet caught up with the rival's commit, which looks identical for exactly one
round. Neither shape of progress reaches even one strike: under ordinary contention the rival's
commit is what the refresh adopts, so `requestedRev` lands above `staleRev`; and a collection
catching up off a lagging replica moves `requestedRev` forward without yet clearing `staleRev`,
which is still a different request from the one that failed. Either resets the counter, so a rising
`requestedRev` across attempts is the signature of a sync that is behind rather than wedged —
`collection:context-short-of-tail` on the same namespace is the read side of that same story.

A write that spans several collections reports the same finding from the coordinator's loop, once
per participant and on its own namespace:

```
optimystic:db-core:trx:coordinator commit:revision-stalled tx=k3Vq…A collection=default/main/Usage/index/by_token heldRev=none requestedRev=1 staleBlock=hot-block staleRev=42 strike=1 of=2
```

Same rule, same fields, with `tx=` (the transaction's action id) and `collection=` (the participant
being judged) in place of `id=` and `tag=`. Revisions are per-collection counters, so a refusal that
answered several collections at once is attributed to the one collection owning the block it names
(`staleAtOwner` in `packages/db-core/src/network/stale-failure.ts`), and only that participant can
take the strike; a participant refused with no confirmed number, or cancelled because a sibling was
refused, never does. At `strike == of` the commit throws `CoordinatorRevisionStalledError` — inside
a `CoordinatorPartialCommitError` as its `reason` when a sibling collection has already landed (a
`commit:partial-retry` line will have come first). The multi-collection loop keeps the whole budget
only when no refusal confirms a revision; see the
[`optimystic:db-core:trx:coordinator` row](#db-core-sub-namespaces).

**What it does not do.** Sync deliberately does not adopt `staleRev` to get unstuck. That number is
a bare revision, not content: submitting the writer's staged changes at a revision built on history
it never read would overwrite that history silently — the member-side content check abstains rather
than rejecting when the declared base revision is one it no longer holds. Reconciling a genuine
fork is partition healing's job (see `docs/transactions.md`), not the retry loop's. So this line and
the error it leads to make the failure **fast and correctly named**; they do not make the write
land.

`collection:lineage-divergence` appearing alongside this line, on the same `id=`, is the signature
of a fork: the write is not behind the cluster, it is on a different history from it. Silence on
this line during a slow sync means the opposite — the refresh *is* moving, and the sync is losing
races rather than re-requesting a taken number.

**Was the confirmed revision asked for?** The refresh between attempts carries `staleRev` as a floor
on its read of the log tail, so a machine that has not caught up to it is not the last one asked
(`BlockGets.floors`; see [internals.md](internals.md#a-block-re-read-after-a-refresh-can-be-answered-too-old-and-is-never-remembered)).
When the tail still comes back below it, after the transactor has asked every coordinator it could
reach, the refresh says so:

```
optimystic:db-core:collection collection:tail-below-floor id=default/main/Usage/index/by_token tag=k3Vq_A floorRev=42 servedRev=41
```

- `floorRev=` — the confirmed revision the tail read asked for: the `staleRev` of the refusal that
  sent the write to this refresh (the highest one reported so far in this sync).
- `servedRev=` — the revision the tail it got back is materialized at, the same number every floor
  check judges.

This line right before a `collection:sync-stalled` strike on the same `id=` and `tag=` means every
reachable coordinator was asked for the confirmed revision and none could serve it: the machines that
hold it are unreachable from here, or the revision sits on a history this node cannot see (read
`collection:lineage-divergence` for the second). A strike *without* this line on a run that has the
namespace enabled means the tail did meet the floor and the stall lies elsewhere — the tail named a
revision the refresh's walk could not reach, which `collection:context-short-of-tail` reports beside
the strike. A strike with *neither* line means the tail came back with no block at all: this line
judges only a tail that carries content, and a tail with no content gives the shortfall line no
revision to compare. The line changes nothing about what the refresh does next; the stall check
still decides.

#### Did a re-read come back older than the log says?

The lines above are all about the **log**: did the handle learn that it moved. This one is about the
**blocks** the log names, read afterwards. A handle can refresh perfectly — adopt the newest
revision, report no shortfall — and still be handed a changed block as it was before the change,
because the machine that answers that block's read has not caught up yet.

```
optimystic:db-core:collection collection:block-below-floor id=control/CadrePeer tag=k3Vq_A block=lzv2jLqP7Uitsyn8Km0HEeoJlPe9tkUKEklo-2UPRo8 floorRev=7 floorAction=WwAYdCxUKgm-nyUOH4rw-A servedRev=6
```

- `id=` / `tag=` — the collection id and the reporting handle, as on the lines above. A pinned read
  view reports under the tag of the handle that built it.
- `block=` — the block that was read.
- `floorRev=` / `floorAction=` — the block's *floor*: the revision and action id of the newest log
  entry this handle has walked that names the block. The block's content must be at least this new
  for any read at or above that revision.
- `servedRev=` — the revision the returned content actually is (the answer's `materialized`
  revision). Always below `floorRev` on this line.

The read **succeeds** and returns the older content; what the line records is that the handle did
not keep it, so the next read of the block asks storage again. One line per such answer, so how long
the lines go on is the finding:

- **They stop within about one read-repair window** (`readRepairWindowMs`, 10 s by default) — a
  machine serving its own copy of the block had not caught up, and then did. This is the bound
  `docs/transactions.md` § Lazy read-repair window describes, showing through. Pair it with the
  answering node's `cluster-tx:read-repair-triggered` lines to see the repair land.
- **They never stop, always at the same `servedRev`** — no machine holds the block at `floorRev`,
  because the write the log entry describes never finished landing (look for a `TornActionError` on
  the writer, around the time `floorAction` was committed). The older content is then the correct
  content; the cost is that every read of the block through this handle is a storage request rather
  than a memory hit, until the block is next written or the handle is reopened.
- **A single line, right at a refresh, with storage fully current** — a read that was already in
  flight when the refresh adopted the new revision. It was asked at the old revision and judged at
  the new one, so its (correctly older) answer reads as below the floor and is not kept. Harmless.

Silence is not proof of freshness. A floor exists only for blocks named by entries this handle
**walked during a refresh**, so a block first read when the handle was opened has none, and neither
do the blocks an invalidation entry reverts.

#### Comparing action ids

A revision number is counted **per collection**, so it means nothing on its own. Two nodes
reporting the same collection id at the same revision are, on the numbers alone, indistinguishable
between:

- **one collection, one node behind** — a refresh problem, and
- **two separately-built collections under one id** — each honestly counting its own revisions
  from 1, which is a far more serious problem about how a collection comes into existence.

The action id after each revision is what separates them, and it is the **one** value in these
lines that is comparable **across collections and across nodes** (everything the section above
says about not comparing revisions still holds):

```
same collection id + same revision + same action id       → one collection; a lagging reader is simply behind
same collection id + same revision + DIFFERENT action ids → two separate collections under one id
```

`@none` is not a fork signal on its own — a collection with no committed revision has no lineage
marker, and a real revision whose log slot went to a checkpoint or invalidation entry has none to
report either.

#### Which node emitted this line?

All three lines end with `node=<tag>`. It defaults to six random characters per Quereus `Database`
(one plugin registration builds one `CollectionFactory`, which is the node identity these lines are
attributed to). A host that has better names for its machines should name them once at start-up:

```typescript
const plugin = register(db, config);
plugin.collectionFactory.setNodeTag('A');   // must be one non-empty run of non-whitespace characters
```

It is a **field, not a namespace suffix** — which is deliberately different from how `db-p2p` tells
its nodes apart (see *Telling nodes apart in one process* above). All three lines share one `debug`
namespace here, so splitting the namespace per node would force an operator to know the node tags
*before* choosing a `DEBUG=` filter. A field keeps one filter and stays greppable:

```bash
DEBUG='optimystic:quereus-plugin:*' node app.js 2>&1 | grep 'node=A'
```

All three lines — `commit:collections`, `index:tree-open`, `index:seek` — are pinned by tests, so a
change that stops emitting one of them, or that drops a field, fails the suite.
`test/trace-helpers.ts` captures and parses all three; the pins live in
`test/two-node-secondary-index-convergence.spec.ts` (legacy commit, the live seek arm, and that an
abandoned scan still emits), `test/session-mode-commit.spec.ts` (session commit),
`test/committed-read-isolation.spec.ts` (the `arm=committed` seek, which plain SQL cannot reach),
and `test/adapter-integration.spec.ts` (`:none` vs `:unknown` in `revs=`, the two halves being
sourced independently, and the node tag's validation). The `node=` and `@<actionId>` fields are
pinned in `test/two-node-secondary-index-convergence.spec.ts` — that two nodes are distinguishable
on all three lines, and that a CONVERGED pair reports the same action id (so a run where the ids
differ at one revision really is a fork).

#### Does an index agree with its table?

The lines above say which collections a write carried and which revision a read descended. None of them can show an index entry that no row accounts for, and neither can a query. An index lookup fetches each entry's row by primary key and then checks that the row implies the entry — the row's own indexed values, re-derived, must produce exactly the key the entry sits at — and skips every entry that fails, whether its row is gone or its row moved off the value (`executeIndexScan` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`). So the lookup returns the right rows, and a leftover entry is indistinguishable from no entry: there is nothing left for a query to see. The entry still sits in the tree, though, and in a tree enforcing a `unique` column it makes a value look taken when no row holds it — that consequence is not fixed by the read-side check and is tracked as `bug-stale-index-entry-causes-false-unique-refusal`.

A seek that skips an entry this way counts it in the `rejected=` field of its own `index:seek` line, so a node whose index disagrees with its table is visible in the log rather than only through the check below.

`plugin.verifyIndexes(db, table, schema?)` (`verifyIndexes` in `packages/quereus-plugin-optimystic/src/plugin.ts`) compares every secondary index of one table against the table's rows, in both directions, and returns one report per index:

```typescript
const reports = await plugin.verifyIndexes(db, 'Usage');
for (const report of reports) {
	if (report.missing.length > 0 || report.orphaned.length > 0) console.log(report);
}
```

- `kind` — `declared` for an index from `CREATE INDEX`; `unique-enforcement` for the internal tree a table keeps to enforce a `unique` column that has no declared index (named like `_uniq_5.email`).
- `rowCount` / `entryCount` — rows in the table and entries in the index tree. They are equal on a clean index, except where a `unique-enforcement` tree has no entries for NULL-bearing rows (see below), and on a partial index (`create index … where …`), which holds entries only for the rows its `where` clause is true for.
- `missing` — rows the index should hold an entry for and does not. An index lookup for such a row's value silently misses the row. A row outside a partial index's `where` clause is never missing.
- `orphaned` — entries no row accounts for, each with a `reason`:

| `reason` | Meaning |
|---|---|
| `no-row` | No row has the entry's primary key. The row was deleted, or moved to another primary key, and its entry stayed. |
| `stale-value` | A row has that primary key but a different value in the indexed columns; `currentRow` shows it. The row's value changed and its entry did not follow. |
| `malformed` | The primary key stored in the entry is not the one its own position in the tree encodes. No write path produces this; suspect corruption or a key-format change. Sitting at a row's own position, it also hides that row from lookups; it is reported once, here, not also under `missing`. |
| `outside-predicate` | The index is partial, and the entry belongs to a row its `where` clause is not true for (false or NULL); `currentRow` shows it. Builds before partial indexes were maintained by their `where` clause wrote an entry for every row, and these are left in the tree: nothing migrates them away, and deleting such a row leaves its entry behind, because the delete stages nothing for a row outside the clause. They are harmless — no query reads through a partial index, and no full `unique` constraint is enforced through one. An `outside-predicate` entry for a row written by the current build means index maintenance is over-populating the index again. |

One cause of `no-row` orphans is worth naming, because it produced them on every node at once rather than on one: an index delete staged against a tree copy that had never fetched the entry used to write no block, and the commit then logged an action whose transforms did nothing. Readers materialize blocks rather than log entries, so the row went and its entry stayed, everywhere. `Collection.updateInternal` now replays pending actions whenever a refresh adopts a newer revision, not only when a block conflict is detected, which rules that shape out ([docs/internals.md §Conflict replay must read at the revision it is adopting, not the one it is leaving](internals.md#conflict-replay-must-read-at-the-revision-it-is-adopting-not-the-one-it-is-leaving)). An orphan that reappears with the same all-nodes signature points at that gate.

Every discrepancy carries `indexPayloads` and `primaryKeyPayloads`, the entry's key decoded back into values (`null` for SQL NULL), so it can be matched to a row by eye. A number reads differently in the two halves: `5.000000000000000e+0` in the index half, `5` in the primary-key half.

What it reads, and what it does not do:

- It reads **this node's live trees**, refreshed first, which is the view an index lookup on this node descends. Run it on the node that misbehaves. Two nodes can differ until they converge.
- Inside an open transaction it includes that transaction's uncommitted writes.
- It **repairs nothing**.
- In a `unique-enforcement` tree, an entry for a row with a NULL in the tree's columns is optional. Such rows are exempt from the constraint, and the tree's one-time fill for rows an older build wrote skips them, while ordinary writes add them. Neither state is reported. That fill runs the first time a write checks the constraint; until then, a tree over an older build's rows reports those rows missing.
- It holds the table's rows and the index's entries in memory at once. It is a diagnostic; do not put it on a hot path over a large table.

The comparison is `compareIndexToRows` in `packages/quereus-plugin-optimystic/src/schema/index-integrity.ts`. Every index test in the plugin runs it through `expectIndexAgreesWithScan` in `packages/quereus-plugin-optimystic/test/query-helpers.ts`.

## Reading the fields that tell you which case a line is

Some log lines carry a field whose value — or whose absence — already names which of several very different situations the line is describing. Read that field before reasoning from anything else. The gaps between lines, how many lines there are, and which lines sit next to each other are all weaker evidence than a value the code recorded at the moment it decided, and several of the events below look identical under every one of those other measures.

**`undefined` and missing are the same case, and neither is a logging glitch.** These lines log a plain object, and some of its fields are `undefined` on purpose. The stock `debug` output on Node prints such a field with the word `undefined` (`ageMs: undefined`). A sink that serialises the object as JSON — a log shipper, a capture harness, or a `debug.log` override that calls `JSON.stringify` — drops the key entirely. Both mean the same thing. A few fields are left out of the object rather than set to `undefined`; their entries below say so.

Some fields of this kind are already explained where their event is documented, and are not repeated here: `commit:solo-cohort`'s `cohortSize`, `soleIsSelf`, `quorum`, `knownAbsent`, `awaitingBootstrap` and `lane` ([docs/internals.md §Durable commit proof](internals.md#durable-commit-proof-blockcommitproof)); `cluster-fetch:repair-deadlock`, `cluster-fetch:local-current` and `cluster-fetch:claim-unrefutable` ([docs/internals.md §Consensus Execution](internals.md#consensus-execution)); `cluster-fetch:solo-self-skip` ([docs/transactions.md §Lazy read-repair window](transactions.md#lazy-read-repair-window)); and the quereus-plugin's `commit:collections` ([§Which collections did a write carry?](#which-collections-did-a-write-carry)).

### `cluster-tx:read-repair-triggered` — was the read-repair window armed?

Logged under `optimystic:db-p2p:coordinator-repo` (peer-id suffixed):

```
optimystic:db-p2p:coordinator-repo:12D3KooWAbCd cluster-tx:read-repair-triggered { blockId: 'default/Revocation', mode: 'lazy', ageMs: 14322, localRev: 3, reason: 'window' }
optimystic:db-p2p:coordinator-repo:12D3KooWAbCd cluster-tx:read-repair-triggered { blockId: 'default/Strand', mode: 'lazy', ageMs: undefined, localRev: 7, reason: 'window' }
optimystic:db-p2p:coordinator-repo:12D3KooWAbCd cluster-tx:read-repair-triggered { blockId: 'default/Strand', mode: 'lazy', ageMs: 2104, localRev: 8, reason: 'floor', floor: 9 }
```

Background, in one paragraph: a node that holds a block does not re-check it with its cohort on every read. In the default `lazy` read-repair mode it stamps the time the cohort last confirmed the block — a commit whose votes were a majority of the full cohort, whether this node coordinated it or its cluster member applied it for another coordinator, or a consult that settled the block (including the no-op consult on a node that is its block's whole cohort) — and re-checks only once `readRepairWindowMs` (10 s by default) has passed since that stamp. The stamp is what "arms" the window. Which outcomes stamp it, and the configuration knobs, are in [docs/transactions.md §Lazy read-repair window](transactions.md#lazy-read-repair-window); this entry covers only how to read the line.

The line fires when a read of a block this node **holds** decides to consult the cohort (`readRepairDemand` and `floorDemandsConsult` in `packages/db-p2p/src/repo/coordinator-repo.ts`). A read of a block this node does not hold consults without ever emitting it. Fields:

- `mode` — the `readRepairMode` in force, `lazy` or `paranoid`. Mode `off` never consults about a held block, so it never emits this line.
- `ageMs` — milliseconds since the block was last stamped (`ageMs` in `packages/db-p2p/src/repo/coordinator-repo.ts`), or `undefined` when it has no stamp.
- `localRev` — the revision this node holds. Always present, because the line only fires for a held block.
- `reason` — what asked for the consult: `window` (the lazy window's time test or sample, or `paranoid` mode) or `floor` (the read carried a floor above `localRev` that this node had not yet consulted under). Reported as `floor` whenever the floor asked, even when the window or `paranoid` mode would have consulted anyway.
- `floor` — the asker's floor for the block, when the read carried one; absent otherwise. Present on every `reason: 'floor'` line, and on a `reason: 'window'` line whenever the read carried one that did not ask — either `localRev` already meets it, or this node consulted under it earlier in the window.
- `background` — `true` when the read was answered from the held copy and the consult runs behind it (`startHeldBlockConsult` in `packages/db-p2p/src/repo/coordinator-repo.ts`): a `reason: 'window'` consult in `lazy` mode. `false` when the read waited for the consult: a `reason: 'floor'` consult, or any consult in `paranoid` mode. A read's latency can only be explained by a `background: false` line. A read that finds the block's background consult still running, or the node's running ones using every consult request slot (`cluster-tx:read-repair-deferred`, below), starts no consult and emits no line, so a `background: true` line is still one consult. Neither does a read marked `skipWindowConsult` (`BlockGets.skipWindowConsult`, the node's watch tick once it sets it), which opts out of exactly the `background: true` consult: the window stays expired, so the line comes from the next read without the flag.

| `mode` | `ageMs` | What it means |
|---|---|---|
| `paranoid` | anything | Every read consults, by design. `ageMs` tells you nothing about a defect in this mode. |
| `lazy` | `undefined` or missing | This node has no stamp for the block. Either no outcome has stamped it yet (the window was never armed), or its stamp was **evicted**: stamps are kept for at most 1000 blocks, least recently used dropped first (`lastSeenCommitMs` in `packages/db-p2p/src/repo/coordinator-repo.ts`), so a node working across more than 1000 blocks can lose one. Absence alone is not proof the window was never armed. One such line per block, the first time it is touched, is normal. |
| `lazy` | above `readRepairWindowMs` | The window expired. A healthy, intended re-check. |
| `lazy` | `readRepairWindowMs` or below | Depends on `reason` and `readRepairSampleRate`. `reason: 'floor'` is the asker's doing — it sent a floor above this node's copy — and is healthy inside the window (see below). With `reason: 'window'`: a sample rate above `0` makes this a random sampled re-check, which is healthy; at its default of `0`, this is a **genuine defect**: the block re-entered repair while its window was armed. |

Pair a trigger with its outcome (`cluster-tx:read-repair-applied` or `cluster-tx:read-repair-noop`) by `blockId`, not by adjacency: one read naming several blocks consults for all of them at once, so its triggers can all appear before any of their outcomes.

Read the `lazy` rows only together with `mode`, `reason` and `readRepairSampleRate`. "`ageMs` at or below the window" is a defect only when all of those conditions hold, and a table without them reproduces exactly the misreading this section exists to prevent.

**`reason: 'floor'` inside the window is a consult the asker asked for.** A reader that walked a log entry naming the block, or whose write was refused with the revision it lost to, sends that revision as the block's floor on its read, and a coordinator whose copy is below it consults at once rather than serving from its window ([transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)). One such line per block per floor is the healthy shape: the floor the pass consulted under is remembered with the stamp, so the same floor does not trigger again inside the window, and a rising `floor` across lines is the asker learning of newer revisions. The same `floor` repeating for one block inside one window means the passes in between did not stamp — look for `cluster-fetch:no-quorum` (a transient decline), an empty cohort, or `cluster-fetch:error` beside them — which is the per-read cost those outcomes already impose once a window has expired, bounded by the asker re-reading only the blocks it needs. A `reason: 'floor'` line followed by `cluster-tx:read-repair-noop` is a floor no reachable machine met; when that is the same block and the same floor a window later, the entry that raised it may be one whose blocks never landed (`bug-a-refused-write-can-leave-its-log-entry-behind`), and the asker's `collection:block-below-floor` line names the entry.

**Repeated `undefined` for one block is a defect only if the consults in between should have stamped it.** Some consult outcomes deliberately leave the window unarmed, so that the next read tries again: a corroboration decline (`cluster-fetch:no-quorum`), unless it is the permanent `cohort-too-small` kind, and an empty cohort lookup. Repeated `undefined` after either of those is correct. On a node that declares a link round trip, a decline with a silent peer also holds the block, so its next trigger comes when the hold ends, not on the next read (`cluster-fetch:consult-held`, below). Repeated `undefined` after outcomes that *do* stamp — `cluster-fetch:solo-self-skip`, `cluster-fetch:local-current`, `cluster-fetch:synced` or `cluster-fetch:not-restored` — is the never-armed defect GitHub issue #8 reported against 0.27.0.

#### Worked example: a "loop" that was many reads

In GitHub issue #8 (September 2026), a reporter on 0.29.0 saw sub-second gaps between repeated read-repair activity on one busy block, `default/Revocation`: hundreds of repeats, some only 8 ms apart. They reported it as the window re-arming failing for that block, so that it re-entered repair while armed. Another participant, `risavian`, pointed out that the line's own `ageMs` field answers that question directly. They also noted that "window never armed" and "re-entered while still armed" cannot be told apart by gap timing at all: in their control, identical timings flipped the verdict depending only on whether `ageMs` was present.

Counted by `ageMs` on the reporter's next capture, the result was 290 triggers. Eight had no stamp, one first touch per block. The other 282 were above the 10 s window, and **none** were at or below it. The reporter withdrew the claim. Their gap statistic had been counted over `cluster-fetch:solo-self-skip` lines, which on that release fired for every consult on a node that is its block's whole cohort, including consults about a block the node does not hold. None of the 254 skips for the hot block had a trigger line before them. They were many separate reads of one frequently read block, each correctly consulting, not one read re-entering.

Two lessons carry over to any capture. Classify each trigger by `ageMs`, never by the gap since the previous one. And a `cluster-fetch:solo-self-skip` with no matching `read-repair-triggered` is a consult about a block this node does not hold, not a re-entry of the window. On current releases that second kind is logged at most once per block per `readRepairWindowMs`, although every read of a block the node does not hold still consults, so counting those lines no longer counts consults. For a block the node holds, the line still appears once per consult.

Credit to `risavian` for noticing that the field classifies each trigger on its own.

### `cluster-tx:read-repair-quiet` — an expired window answered without a consult

Logged under `coordinator-repo` (peer-id suffixed), once per quiet span: on the first read whose expired window the span answers instead of starting a consult (`quietCohortStillVouches` in `packages/db-p2p/src/repo/coordinator-repo.ts`; the rule is in [transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)). A span starts at a consult that heard from every other member of a cohort of two or three machines and found nothing ahead, and holds while every member stays connected to this node. Fields:

- `blockId`, and `localRev`, the revision served.
- `ageMs` — milliseconds since the consult that started the span: above `readRepairWindowMs`, at most `readRepairQuietWindowMs`.
- `members` — how many machines the cohort holds, this node included.

The later reads the span answers log nothing, so on a quiet two- or three-machine group a block shows one `cluster-tx:read-repair-triggered` (`reason: 'window'`) per span rather than one per window, with this line after it. A span's end is not logged: a member reconnecting, the cohort changing, a pending record for the block held here, `readRepairQuietWindowMs` passing, or any other stamp (a commit, a member's apply) each ends it by making the next expired read consult, which logs the trigger as usual. A group whose trigger count did not drop is one where `connectedCohort` answers `undefined` for the block — a cohort that is a selection from a wider network, a remembered member that is offline, a bootstrap peer not yet heard from, or a relay whose FRET table holds many other networks' peers (the `NOTE:` at `Libp2pKeyPeerNetwork.connectedCohort` in `packages/db-p2p/src/libp2p-key-network.ts`). Two failure lines leave the read consulting as it would without a span: `cluster-fetch:quiet-check-failed` (the check before serving threw) and `cluster-fetch:connected-cohort-failed` (the snapshot a consult takes before it starts threw).

### `coordinator-repo:pend-cluster-complete` — whose verdict answered the writer?

Logged once per pend that runs through a cohort of more than one peer, after cluster consensus returns (`pendThroughCluster` in `packages/db-p2p/src/repo/coordinator-repo.ts`). A cohort of one never emits it; that pend goes straight to local storage. Fields: `actionId`, `localExecuted`, `localVerdict`, `cohortRefusals`.

`localExecuted` says whether this node's own cohort member applied the pend during consensus. `localVerdict` is the storage verdict that member kept: `success`; `conflict`, a retryable loss (a rival's pending action holds the blocks, or the requested revision is already committed); `fault`, any other refusal; or `none`, meaning no verdict was kept.

| `localExecuted` | `localVerdict` | What happened, and what follows |
|---|---|---|
| `false` | `none` (the only combination) | This node's member did not apply the pend during consensus, so the coordinator pends into local storage itself. Next line: `coordinator-repo:pend-fallback-result`, with that pend's outcome. |
| `true` | `success` | This node's member stored the pend. The writer is told success. |
| `true` | `conflict` | A genuine retryable loss. It is returned to the writer as-is, and the writer rebases and retries. |
| `true` | `fault` | Tolerated local divergence: consensus is authoritative and the rest of the cohort may have stored the pend. Next line: `coordinator-repo:pend-local-fault-tolerated`, with the `reason`. The writer is then told success. |
| `true` | `none` | This node's member applied the pend, but its verdict is gone (the member restarted, or the verdict aged out of retention). The coordinator answers success. |

`cohortRefusals` lists the peer ids of **other** cohort members whose storage refused the pend with a conflict. When it is non-empty, every "success" outcome above is overridden, including a successful fallback pend. The writer gets the first refusal in peer-id order instead, and `coordinator-repo:pend-remote-refusal` names that peer. It never overrides a local `conflict`, or a fallback pend's refusal: those reach the writer as they are. A tolerated local `fault` is not one of those. Its answer to the writer is the success in the table, so a non-empty `cohortRefusals` does override it, and `pend-remote-refusal` follows `pend-local-fault-tolerated`.

A member that applies the pend only later — reached by the commit-retry timer, or by the pend carried on a later request, which for the action's own commit is always its first request, and which on a two-member cohort is the ordinary path for a single-collection write's pend (`cluster-tx:pend-delivery-deferred`) — is not in `cohortRefusals`: the writer has already been answered. Its refusal is logged on arrival as `cluster-tx:late-pend-refusal` (`messageHash`, `actionId`, `peerId`, `reason`) and kept for the action's commit, which logs `coordinator-repo:commit-late-pend-refusal` when it reads it. `commit` says how the commit settled: `'threw'` (typically the member refusing to co-sign it, a validator rejection), `'refused'` (the commit returned its own retryable refusal, which stands) or `'acknowledged'` (it landed anyway: the member reconciled the revision from a holder). `answered: true` means the writer got the pend refusal as the commit's answer, a retryable conflict, instead of the throw; it stays `false` for a throw when this node already holds the revision under the commit's own action, which is never answered as a conflict.

### `coordinator-repo:commit-stale-classify-own-action` — how our own action was found

Logged when the coordinator checks its **local** storage after a refused commit and finds the requested revision already held under this commit's own action (`confirmCommitRivalAgainstLocal` in `packages/db-p2p/src/repo/coordinator-repo.ts`). The commit has already landed here, and answering it as a conflict would make the writer re-append an action that is already durable, producing a duplicate entry. The line has two shapes, and both reach the same verdict:

- **No `latestRev` key** (left out of the object, not `undefined`): the block's latest revision *is* the requested one, and it names our action id.
- **`latestRev` present**: the block has since moved past the requested revision, to `latestRev`, and its revision history shows our action took the requested one.

The check stops at the first block it finds held under our action, so on a multi-block commit the line names one block, not all of them. Which line sits next to it tells you why the check ran:

- It follows `coordinator-repo:commit-error`: a cohort member rejected the commit at the promise round. The original error is then re-thrown; it is never turned into a conflict answer.
- It precedes `coordinator-repo:commit-local-refusal-tolerated` with `confirmation: 'own-durable'`: this node's own member applied the commit during consensus, but its storage refused. See the next entry.

### `coordinator-repo:commit-local-refusal-tolerated` — what could be confirmed?

Logged when this node's own cohort member applied a commit during consensus, its storage refused, and the coordinator could not confirm that a rival action holds the requested revision. A *confirmed* rival never reaches this line: the writer gets a retryable conflict instead. Fields: `actionId`, `confirmation`, and `reason` (the refusal local storage gave).

- `confirmation: 'own-durable'` — our own action is already at the requested revision locally, and a `commit-stale-classify-own-action` line comes just before. This clears the conflict answer. It does **not** count this node as a durable holder, because a multi-block commit can be torn locally, with some blocks held and others not.
- `confirmation: 'unconfirmed'` — local storage could not say who holds the revision. Causes: this node is behind it, its history is truncated, a read failed (a `commit-stale-classify-read-error` or `commit-stale-classify-revision-read-error` line names the failure), or the storage cannot look up a revision's action at all.

Either way, the commit then goes to the durability gate, which counts only the other members' reports. If `coordinator-repo:commit-not-durable` comes next, the commit was refused as not stored by a majority. If no refusal line follows, the rest of the cohort carried it.

A refused commit is not the end of the write. db-core's coordinator treats the returned refusal as a stale loss and retries it under its ordinary budget: the refresh before the next attempt finishes the collection's own log entry where its tail landed, or the next attempt re-pends it afresh. For a multi-collection transaction whose sibling collections had already committed, a `commit:partial-retry` line on the `optimystic:db-core:trx:coordinator` namespace names the collections that landed (`committed`), the one being re-driven (`failed`) and the refusal's `reason`; the re-drive then carries only that collection. Only a refusal that outlasts the retry budget reaches the caller, as a `CoordinatorPartialCommitError` whose committed set is what that line reported (a `commit:partial-after-refresh` line comes just before it).

### `cluster-member:admission-reject` — whose problem is it?

Logged under `optimystic:db-p2p:cluster-member` when a cohort member refuses to vote because the peer set the coordinator declared failed this member's membership check (`admitMembership` in `packages/db-p2p/src/cluster/cluster-repo.ts`). The `reason` field says which check failed and, which matters more, whose problem it is. The same reason travels back to the coordinator in the member's signed reject vote, as `membership-not-admitted:<reason>`.

| `reason` | Whose problem | Meaning |
|---|---|---|
| `self-not-member` | The coordinator's view of the cohort | The declared peer set does not include this member. Always enforced, even with `allowUnvalidatedSmallCluster`. |
| `no-coordinating-block` | The sender: a malformed record | The record names no block to derive a cohort from. No current coordinator builds such a record. A `cluster-member:coordinating-block-absent` line comes just before. |
| `unbound-coordinating-block` | The sender: a malformed record | The record names a coordinating block that its own operations never touch. A `cluster-member:coordinating-block-unbound` line comes just before. |
| `low-confidence-downsize` | This member's own configuration | The member could not form a confident view of the cohort. It measured the declared set against its configured `assumedClusterSize` instead, and the set fell below that floor. Fields: `declaredSize`, `floor`, `assumedClusterSize`, `confidence`. Without an `assumedClusterSize`, the member cannot tell a downsize from a small cohort, so it admits and this reason never appears. |
| `below-floor` | The two views disagree | The member has a confident view of `kEst` peers, and the declared set is smaller than the floor derived from it. |
| `inconsistent-with-derived-view` | The two views disagree | The size is fine but the peers are not: the declared set differs from the member's confident view by more than the tolerance (`symmetricDiff` against `maxDiff`). |

On `low-confidence-downsize`, `confidence` separates three situations:

- `undefined` or missing — no view could be derived at all. Either the member has no derivation wired, or the cohort lookup for the coordinating block failed.
- A number at or below `0.5` — a view was derived, but without enough confidence to rely on.
- A number above `0.5` — the view was confident but empty (no peers), which is treated the same as having no view.

"The two views disagree" cannot tell you which side is wrong: routing churn, a coordinator with a shrunken view, and a dishonest coordinator all produce it.

### `cluster-fetch:no-quorum` and `reconcile:no-rev-quorum` — who answered, and who did not?

Both lines report a repair that declined because too few peers backed one revision. Neither rolls the cohort into a single "responders" count, because different splits call for different actions. "One of two responded" says wait, or fix reachability. "One holder and one confirmed non-holder" says the block has only one copy, and no amount of waiting will produce a second.

**`cluster-fetch:no-quorum`** is logged under `coordinator-repo`, by the read-repair path (`queryClusterForLatest` in `packages/db-p2p/src/repo/coordinator-repo.ts`). Every count is of cohort peers **other than** this node:

- `cohortPeers` — how many peers are in this node's current view of the cohort. `holders + absent + silent` add up to it.
- `holders` — peers that answered with a revision of the block.
- `absent` — peers that answered that they hold nothing.
- `silent` — peers that did not answer before the deadline, or whose query failed. `cluster-fetch:peers-silent` reports the same count just before.
- `required` — how many holders must agree on one exact revision and action for the pass to accept it. It grows with `holders`, since a majority of them is needed, and it is never below two unless the declared cohort size (`repairCorroborationClusterSize`, also logged) is small.

| Shape | Meaning | What to do |
|---|---|---|
| `silent` above `0` | The pass did not see the whole cohort, and a silent peer may be the missing holder. | Wait, or fix reachability — **or raise the deadline**, if the link is simply slower than it. A peer counts as silent when it does not answer within `clusterPolicy.cohortQueryTimeoutMs` (default 1000 ms), and a request that has to open its stream must fit dial or reuse, protocol select, send and receive inside that. The protocol select alone costs a round trip even on an open connection, so such a request over a reused connection costs two. That is the first request to a peer after a quiet spell (30 s) and each concurrent one beyond the first; a later request in a busy spell takes a stream negotiated in advance (`prepared=true` on its `dial:ok`) and costs one. A relayed link whose round trip is near 1.8 s can never finish one inside a second, so healthy peers answering everything else read as silent on every read — and in a two-member cohort one late answer is the whole quorum. Raise the field to comfortably exceed two of the link's real round trips; it is the only limit on the request, so no shorter default cuts it off first. If consecutive declines stay a fixed interval apart whatever the field says, some other limit is firing first — `protocol-client` logs which one; see [transactions.md §Read Consistency and Staleness](transactions.md#read-consistency-and-staleness). |
| `silent` is `0`, and `cohortPeers` is below `required` | The cohort is too small to ever meet the requirement, however many copies exist. | Declare the cohort's real size. `cluster-fetch:repair-deadlock` with `reason: 'cohort-too-small'` names this once per block. |
| `silent` is `0`, and `holders` is below `required` | Everyone answered, and there are too few copies. | Another copy has to arrive, from the cohort-growth push or the next commit. `cluster-fetch:repair-deadlock` with `reason: 'sole-holder'` names the one-copy case once per block. |
| `holders` at or above `required` | Enough holders, but they disagree: no single revision-and-action pair has `required` backers. | Compare the revisions the holders claim. A `cluster-fetch:certified-equivocation` line just before means two verified commit proofs sign different actions into one revision. That is an incident, not a shortage. One disagreement never ends here: a lone machine's self-signed revision above the pair the rest of the cohort backs is settled by asking that machine about its history, which `cluster-fetch:fork-declined` reports when the group's pair won (see below). |

**`reconcile:no-rev-quorum`** is logged under `reconcile-block`, by the commit-side heal (`createReconcileBlock` in `packages/db-p2p/src/cluster/reconcile-block.ts`): this member committed a block it could not build locally, and asked the rest of that commit's cohort for it. Fields: `rev`, the committed revision being healed; `cohortPeers`; `holders`, peers that served the block at `rev` or later; `behind`, `noArchive` and `fetchErrors`; `required`; and `repairCorroborationClusterSize`. `holders + behind + noArchive + fetchErrors` add up to `cohortPeers`. The three shortfall counts do not map neatly onto three fixes:

- `behind` — the peer served the block, but only at revisions older than `rev`, or with no action recorded at its newest one. It has not caught up yet. This usually clears on its own: the next commit, or the next churn or rebalance pass, retries.
- `noArchive` — the peer served nothing. **This combines two cases that need different fixes:** the peer holds no copy, or the peer could not be reached in time. The production fetch (`fetchArchiveFromPeer` in `packages/db-p2p/src/libp2p-node-base.ts`) turns every dial failure, and the expiry of its per-peer budget (`clusterPolicy.cohortQueryTimeoutMs`, default one second — the same budget the read path's consult uses, bounding the whole request with nothing inside it shorter), into the same empty answer. `protocol-client` logs which it was: `dial:fail`, or `dial:aborted` / `response:aborted` for the budget. To tell them apart, find the read path's `cluster-fetch:no-quorum` for the same block, which reports `absent` and `silent` separately. When the read path's acquisition logs this line (it runs the same callback), a peer that was silent in that read's consult is counted here too: the acquisition reuses the consult's answers rather than asking again (`ConsultedArchives` in `packages/db-p2p/src/cluster/cluster-repo.ts`).
- `fetchErrors` — the fetch threw. The production fetch never throws (see the previous item), so this stays `0` on a real node. A nonzero value means a custom `fetchArchive` is wired in.

### `cluster-fetch:fork-declined` and `cluster-fetch:solo-ahead` — was a lone machine ahead of the group asked about its history?

Logged under `coordinator-repo` by the read-repair path, and as `reconcile:fork-declined` and `reconcile:solo-ahead` under `reconcile-block` by the commit-side heal, when the claims had one shape: a single machine's self-signed claim above a pair the rest of the cohort backs. The numbers cannot tell a machine that committed while cut off from its group from a group that is merely behind, so the repair asked each machine making the lone claim whether its own history contains the group's pair (`settleSoloAhead` in `packages/db-p2p/src/cluster/solo-ahead.ts`, carried by the sync protocol's `SyncRequest.lineageOf`; [internals.md §Durable commit proof](internals.md#durable-commit-proof-blockcommitproof)). Fields: `blockId`; `verdict`; `solo`, the lone pair; `cohort`, the group's pair; `claimants`, the machines asked; and `answers`, what each said: `contains`, `excludes`, `behind`, `unknown`, or `silent` when the question went unanswered.

- `fork-declined` (`verdict: 'fork'`) — a claimant said its history excludes the group's pair. Its claim was set aside and the group's pair chosen. A lone machine's fork losing to the group it left: informational, never an incident, and nobody is penalized. The lone machine keeps its fork, so in a cohort of three the group's next write to the block can end in `SyncRevisionStalledError` until that machine writes or leaves ([internals.md §Consensus Execution](internals.md#consensus-execution)).
- `solo-ahead` with `verdict: 'same-lineage'` — a claimant's history contains the group's pair: the group is behind, and the lone pair is adopted as any repair would.
- `solo-ahead` with `verdict: 'unknown'` — no claimant could say: every answer was `silent`, `behind` (which contradicts its own claim), or `unknown` (its content past the asked revision came from somewhere else, such as a pushed replica). The lone pair is adopted, as it was before the question existed. A claimant on a build that predates the question always answers this way, and so does one this node reaches only over a relay nothing else has dialed, since the question gets the consult's per-peer budget (`clusterPolicy.cohortQueryTimeoutMs`).

### `cluster-fetch:asker-stated` — was the reader asked back?

Logged under `coordinator-repo` when a consult weighs what the peer that sent the read said it holds of the block, and that peer is in the cohort being consulted ([transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)). Fields: `blockId`; `asker`, the peer the read's connection authenticated; `held`, the revision it stated, or `'nothing'`; and `standsIn`.

- `standsIn: true` — the statement answered for that peer and it was not asked. Its own log shows no inbound sync request for the block, and it is counted in `cluster-fetch:no-quorum`'s `holders` or `absent` exactly as if it had answered.
- `standsIn: false` — the peer was asked as usual: its statement was ahead of this node's copy, named a different action at the same revision, or this node holds no copy.
- No line at all, on a read from another cohort member — the read carried no statement for the block (a reader on an older build, or one whose local metadata for the block could not be read), or no consult ran for it.

### `cluster-fetch:consult-unbatched` — a peer answered one block at a time

Logged under `coordinator-repo` when a read asked one cohort peer about several blocks in one request (`ConsultRound` in `packages/db-p2p/src/repo/consult-round.ts`; [transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)) and the peer answered only the first, the original way: it runs a build that predates `SyncRequest.held`. Fields: `peer`, and `blocks`, how many the request named. The round then asks that peer about each of the other blocks on its own request, so this read cost that peer `blocks` requests, as every read did before batching. Expected while a group runs mixed versions; it stops once the peer is upgraded. A peer on a current build that leaves a block out of its answer logs nothing here — that block reads as the peer's silence, counted in `cluster-fetch:peers-silent`.

### `cluster-fetch:background-round` — background consults shared a request

Logged under `coordinator-repo` when the round that the consults running behind reads share closes (`BackgroundConsultRounds` in `packages/db-p2p/src/repo/background-consult-rounds.ts`; [transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window), *…and so do the background consults of reads close together*). Fields: `blocks`, how many held blocks' consults joined it, which is how many blocks it names to each cohort peer in one request; and `reason`, `timer` when `readRepairCoalesceMs` passed after its first block joined, or `full` when it reached 32 blocks, one request's worth, and closed at once. One line per round, so the number of these lines in a burst is the number of requests per peer the burst's background consults cost.

- Many lines with `blocks: 1` mean reads are arriving further apart than `readRepairCoalesceMs`, so each consult goes alone, as before sharing. Nothing is wrong; raising the delay gathers more of them, at the cost of each consult's result reaching later reads that much later.
- A `blocks: 1` line beside a blocking consult of the same read (a `cluster-tx:read-repair-triggered` with `background: false`) is the accepted tradeoff at `startHeldBlockConsult`: that read's background block went in the shared round rather than its own. If these are frequent, that `NOTE:` says what to revisit.
- No lines at all, with background consults running: the node has no batch callback, or `readRepairCoalesceMs` is 0, so each read's background consults go in that read's own round.

### `cluster-tx:read-repair-deferred` — a held block's consult did not start

Logged under `coordinator-repo` when a read of a block this node holds found the window expired, but starting its consult would have put the held-block consults running behind reads over `MAX_HELD_BLOCK_CONSULT_SLOTS` (16; `packages/db-p2p/src/repo/held-block-consults.ts`) consult requests to each cohort peer. The consults that share a round share its requests, one per peer per 32 blocks, so they take one slot per 32 of them: the background consults of reads close together share one round (`cluster-fetch:background-round`, above), and with `readRepairCoalesceMs` at 0 the consults one read starts share that read's, so a read of one block takes one slot for its consult. The read was served from the local copy as usual; no consult started for it, and the block stays unstamped, so a later read of it starts one. Fields: `blockId`; `inFlight`, the number of consults running at that moment; and `slotsInUse`, the slots they occupied. `inFlight` above `slotsInUse` means consults started by reads of several blocks were among them. A line with no `slotsInUse` comes from a build before this count, whose cap was 16 consults whatever the read. A burst of these during a table scan right after a restart is expected (one read per block, each wanting a consult, and the sync protocol allows a bounded number of streams per connection). Lines that show steadily under normal load mean the cap is too low for this node's read pattern; the `NOTE:` at the constant says what to do.

### `cluster-fetch:consult-held` — a consult a silent peer left unarmed is not re-sent on the next read

Logged under `coordinator-repo` when a consult for a block this node holds ends without arming the read-repair window because a cohort peer did not answer (a `cluster-fetch:no-quorum` with `silent` above 0 just before it), on a node that declares a link round trip. The block's next consult that the window asks for waits `holdMs` (`SilentConsultHolds` in `packages/db-p2p/src/repo/silent-consult-holds.ts`; [transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)). Fields: `blockId`; `holdMs`; `consecutive`, how many consults of the block in a row have ended this way, which doubles the hold from one declared round trip up to the reconcile pass bound (35 s at a 7 s per-peer budget); and `silent`, the peers that did not answer.

- One line per hold, never per read: the reads inside a hold are served from the local copy, carry the same `unconfirmedAheadRev` they would without it, and emit no `cluster-tx:read-repair-triggered`. So while a peer stays silent, the block's triggers come about `holdMs` apart rather than once per read.
- A hold ends early when any peer in `silent` answers this node: its answer to a consult of any block, or its vote on a pend or commit this node coordinates. The block's next silent consult then logs `consecutive: 1`.
- A consult that ends any other way (every peer answered, or the window armed) forgets the hold. A consult that threw leaves it as it was.
- No line on a node that declares no link round trip (`linkRoundTripMs` unset): the hold is 0 there, and the next read re-sends the consult, as before. None in `paranoid` mode, which consults on every read, and none for a block this node does not hold, which consults on every read whatever its hold. A read carrying a floor above the local copy consults during a hold, and its outcome places or clears the hold like any other.

### `cluster-fetch:stale-pass-ignored` — an older consult tried to retire a newer doubt

Logged under `coordinator-repo` when a repair pass ended with "nothing ahead", or with a lower claim, for a block whose unsettled-claim memo was written by a pass that STARTED after it (`recordAheadClaim` in `packages/db-p2p/src/repo/coordinator-repo.ts`). The older pass's answers predate the claim, so the memo stands and reads of the block stay marked `unconfirmedAheadRev` until a consult that started after the claim retires it. Fields: `blockId`, `rev` (the standing claim), `passSeq` (the ignored pass) and `recordedBy` (the pass that wrote the memo). The ordinary producer is a held block's background consult (`background: true` on its `cluster-tx:read-repair-triggered` line) running a whole per-peer budget while a floored read's blocking consult for the same block starts and finishes inside it. Informational: the next consult that reaches the claimants settles the claim either way.

### `cluster-tx:complete` — is a commit retry still running?

Logged under `optimystic:db-p2p:cluster` when a coordinator's cluster transaction finishes, **whether it succeeded or failed**; the line is written on the way out either way (`executeClusterTransaction` in `packages/db-p2p/src/repo/cluster-coordinator.ts`). Fields: `messageHash`, `finalPromises`, `finalCommits`, `retry`. The `reason` field of the `cluster-tx:transaction-remove` that eventually follows names which of the three exits released the entry, so a completed transaction, a finished retry and an abandoned one are distinguishable in a log search.

- `retry` `undefined` or missing — no commit retry is pending. The coordinator drops the transaction's entry about 100 ms later and logs `cluster-tx:transaction-remove` with `reason: 'complete'`.
- `retry` present, as `{ attempt, pending }` — some cohort members missed the commit broadcast, and a background retry is still sending it to the peer ids in `pending`. The next request the coordinator sends one of those peers for any other transaction also carries it (`cluster-tx:carry` names what rode on which request, and `cluster-tx:carried-outcome` whether the peer took it). **No `transaction-remove` follows yet.** It follows whichever way the retry ends: `cluster-tx:retry-finished`, once every pending peer has the commit (`reason: 'retry-finished'`), or `cluster-tx:retry-abort`, when the retry budget runs out first (`commitBroadcastRetryMaxAttempts`, default 5) with peers still missing (`reason: 'retry-abandoned'`).
- `finalPromises` / `finalCommits` — the peer ids whose promise and commit votes the record holds. `undefined` means the coordinator no longer had an entry for this `messageHash` when the line was written, so there was nothing to report.

### `cluster-tx:small-cluster-no-confident-estimate` — admitted, or refused?

Logged under `optimystic:db-p2p:cluster` when a transaction's cohort is smaller than `minAbsoluteClusterSize`, and the network-size estimate could not vouch for that size (`validateSmallCluster` in `packages/db-p2p/src/repo/cluster-coordinator.ts`). That happens when there is no estimate, reading it failed, its confidence is `0.5` or below, or its order of magnitude differs from the cohort's by more than one. When the estimate does vouch for the size, `cluster-tx:small-cluster-validated-by-fret` is logged instead.

- `admit: true` — admitted only because the operator opted in with `allowUnvalidatedSmallCluster`, as a single-node or local-development setup knowingly running below the safe floor would. `cluster-tx:small-cluster-validated` follows.
- `admit: false` — refused, failing closed. `cluster-tx:reject-too-small` follows, and the transaction throws.

### `cluster-tx:rejected-by-validators` — a verdict on the write, or a clock disagreement?

Logged under `optimystic:db-p2p:cluster` when enough cohort members vote `reject` that the transaction can no longer reach its super-majority (`executeTransaction` in `packages/db-p2p/src/repo/cluster-coordinator.ts`). Fields: `messageHash`, `peerCount`, `rejections`, `maxAllowed`, `reasons`, and, only on an expiry refusal, `expiredAt` and `expiration`, and, only on a validity rejection, `invalid`.

- `expiredAt` and `invalid` absent — at least one member refused for a reason that does not judge the transaction itself (a stale revision, a reservation, a membership refusal, a member that could not judge it; `reasons` says which). Unless the coordinating repo's own storage confirms a revision loss, which it returns as a retryable `StaleFailure`, the rejection is thrown, and a remote writer sees a reset stream.
- `invalid` present, as a count — every reject was a validity vote (a failed re-execution, an operations-hash mismatch, a bad stamp or client signature) or an expiry vote, and `invalid` of them were validity votes (`validityRejectionOf` in `packages/db-p2p/src/repo/cluster-coordinator.ts`). Unless the coordinating repo's storage confirms a revision loss, it returns a `RejectedFailure`, and the writer's `Collection.sync` or `TransactionCoordinator.commit` throws `ValidityRejectedError`, naming each refusing member and its reason, without retrying.
- `expiredAt` present, as `{ <peer id>: <unix ms> }` — **every** reject was an expiry vote: by each named member's own clock, the record's `expiration` (also logged) had already passed, and the value is that clock's reading. The coordinating repo returns this as a refusal (`ExpiredFailure`) rather than throwing it, and the writer's `Collection.sync` or `TransactionCoordinator.commit` throws `TransactionExpiredError` after that one attempt, with `expiration`, `memberClocks`, `coordinatorClock` and `apparentSkewMs` — the last measured against the writer's own clock, so it is how far the refusing members' clocks appear to be from the writer's. A writer that sees it once a sibling collection has already committed gets it as the `reason` of a `CoordinatorPartialCommitError`. Each member also logged `cluster-member:validation-expired` with the two instants in `reason` (`transaction-expired: expiration …, member clock …`). Nobody judged the write, nothing is penalized, and a retry will be refused the same way: **the remedy is a clock**, either the writer's (it set `expiration`, from its own clock plus the transaction timeout, 30 s by default) or the refusing members'. The coordinator cannot tell which, so compare each machine against a reference time.

If one writer's transactions are refused this way by many different members, that writer's clock is the likely culprit; if the lines keep naming the same member across writers, that member's clock is. A mix of expiry and other rejects is logged without `expiredAt` and reported as an ordinary validator rejection, because some member did judge the content. Before this distinction existed, a skewed member threw instead of voting, and the same situation surfaced as `cluster-tx:supermajority-failed` with `rejections: 0` and a `ConsensusTimeout` penalty against the member; seeing that shape now means the member really did not answer.

### `reclaim:pass` — did this pass count toward reclaiming, and if not, why?

Logged under `optimystic:db-p2p:blob:reclaim` (peer-id suffixed), once per blob reference pass ([blobs.md §Lifetime](blobs.md#lifetime)):

```
optimystic:db-p2p:blob:reclaim:12D3KooWAbCd reclaim:pass startedAt=1763600000000 counted=true notCounted=none scopes=2 treesRead=2 responsible=140 owed=3 listed=138 marked=2 cleared=0 released=0 owedReleased=0 unconfirmedBlocks=0 ms=412
optimystic:db-p2p:blob:reclaim:12D3KooWAbCd reclaim:pass startedAt=1763621600000 counted=false notCounted=unconfirmed-not-alone scopes=2 treesRead=2 responsible=140 owed=3 listed=138 marked=0 cleared=0 released=0 owedReleased=0 unconfirmedBlocks=57 ms=380
optimystic:db-p2p:blob:reclaim:12D3KooWAbCd reclaim:pass startedAt=1763643200000 skipped=nothing-held counted=false notCounted=none scopes=0 treesRead=0 responsible=0 owed=0 listed=0 marked=0 cleared=0 released=0 owedReleased=0 unconfirmedBlocks=0 ms=1
```

- `counted=true`, `notCounted=none` — the pass counted. It is one of the two a release needs; a blob it found listed nowhere was either `marked` (the first such pass) or `released` (the mark was already at least a grace period old).
- `counted=false` with a `notCounted` list — the pass did not count. **Nothing was marked and nothing released**, though marks on blobs it found listed were still `cleared`. Every reason is enumerated by `whyPassDoesNotCount` in `packages/db-p2p/src/blob/reclaim-pass.ts` and reported in that type's declaration order, and the lines above the pass line say which read produced each: `reclaim:registry-unusable`, `reclaim:tree-uncertain`, `reclaim:tree-threw`, `reclaim:not-alone`.
- `skipped=nothing-held` — this node holds no blob under `responsible` and owes none, so the pass read nothing and decided nothing. `counted=false` here means "there was nothing to decide", not "something was wrong", and `notCounted` is empty. `skipped=stopped` is the same shape for a pass that found the node already stopping.

**A node whose passes never count is usually not alone and not hearing from its cohort.** `notCounted=unconfirmed-not-alone` with a non-zero `unconfirmedBlocks` says the answers this node read rested on the answering coordinator's own copy with no other cohort member vouching, and that this node is not the whole cohort of those blocks either — so reclaiming on them would mean acting on a view that may be stale. That is the designed outcome for a machine that is partitioned, starting cold, or being fed old state, and such a node holds its blobs until its cohort answers. Look at the `coordinator-repo` channel on the machines answering those reads next, not here. A genuine one-machine deployment reports the same non-zero `unconfirmedBlocks` and counts anyway, so that number on its own says nothing — read `notCounted`.

## Common DEBUG patterns

Every filter below is also a valid `enableOptimysticLogging` argument (see *Turning logging on*) — pass the quoted string as it is.

```bash
# Everything
DEBUG='optimystic:*' node app.js

# All db-core logging
DEBUG='optimystic:db-core:*' node app.js

# All db-p2p logging
DEBUG='optimystic:db-p2p:*' node app.js

# Network transactor + protocol client (trace a request end-to-end)
DEBUG='optimystic:db-core:network-transactor,optimystic:db-p2p:protocol-client' node app.js

# Cache diagnostics
DEBUG='optimystic:db-core:cache' node app.js

# Cluster consensus (coordinator + member). `cluster` is ClusterCoordinator alone — an exact
# match, so it does NOT pull in cluster-client/cluster-policy/cluster-service. Use
# `optimystic:db-p2p:cluster*` if you want the whole cluster family.
DEBUG='optimystic:db-p2p:cluster,optimystic:db-p2p:cluster-member' node app.js

# Storage layer (repo + block storage)
DEBUG='optimystic:db-p2p:storage-repo,optimystic:db-p2p:block-storage' node app.js

# Batch coordinator retry paths
DEBUG='optimystic:db-core:batch-coordinator' node app.js

# Routing and redirect decisions
DEBUG='optimystic:db-p2p:repo-service' node app.js

# Which collections a SQL write carried, and which revision each index read descended
DEBUG='optimystic:quereus-plugin:txn-bridge,optimystic:quereus-plugin:module' node app.js

# All cohort-topic substrate logging (walk, promote, willingness, handoff, anti-flood, anti-DoS)
DEBUG='optimystic:db-core:cohort-topic:*' node app.js

# Trace a registration walk plus the anti-DoS rejections it triggers
DEBUG='optimystic:db-core:cohort-topic:walk,optimystic:db-core:cohort-topic:antidos' node app.js

# Full transaction lifecycle. `cluster*` (not the exact `cluster`) on purpose: a lifecycle trace
# wants the whole cluster family — coordinator, member, client, policy and the protocol service —
# because a transaction that stalls is as likely to be a sizing or protocol-handler problem as a
# consensus one.
DEBUG='optimystic:db-core:network-transactor,optimystic:db-p2p:storage-repo,optimystic:db-p2p:block-storage,optimystic:db-p2p:cluster*,optimystic:db-p2p:coordinator-repo*' node app.js
```

## Adding new loggers

**In this repo a log channel is created only through the package's own `createLogger`.** Two
nearby alternatives are banned in `packages/*/src`, because both produce a namespace outside
`optimystic:*` that none of the `DEBUG` filters on this page will ever match:

- libp2p's `components.logger.forComponent('x')` — the factory closest to hand inside a libp2p
  service, and the one that put nine `db-p2p` channels outside the documented tree. It yields the
  bare namespace `x`.
- `import debug from 'debug'` outside a package's `src/logger.ts` — that file is the chokepoint
  that prepends `optimystic:<package>:`; bypassing it means nothing prepends anything.

`eslint.config.js` enforces both (`no-restricted-syntax`), and
`packages/db-p2p/test/logger.spec.ts` re-checks them under `yarn test` along with the completeness
of the db-p2p table above. Test files are exempt: specs legitimately stub a `forComponent` method
to satisfy libp2p-shaped interfaces, and `test/support/capture-log.ts` imports `debug` by design.

Each package has a `createLogger(subNamespace)` helper (in `db-p2p` it takes an optional second
argument, the owning node's peer id — see *Telling nodes apart in one process* above):

```typescript
// In db-core
import { createLogger } from "../logger.js";
const log = createLogger('my-module');
log('operation key=%s count=%d', key, count);

// In db-p2p
import { createLogger } from '../logger.js';
const log = createLogger('my-module');
log('operation key=%s count=%d', key, count);

// In db-p2p, when the instance knows which node it belongs to, suffix the
// namespace with its peer id so a multi-node-in-one-process run is attributable
this.log = createLogger('my-module', peerId?.toString());

// In quereus-plugin-optimystic
import { createLogger } from './logger.js';
const log = createLogger('my-module');
log('operation key=%s count=%d', key, count);
```

Use `printf`-style format strings (`%s`, `%d`, `%o`) for structured output.

### Severity sub-channels and extra specifiers (db-p2p only)

`db-p2p`'s `createLogger` returns a `Logger` — the ordinary channel plus two child channels,
`<namespace>:error` and `<namespace>:trace`:

```typescript
const log = createLogger('my-module');
log('normal line');            // optimystic:db-p2p:my-module
log.error('failure line');     // optimystic:db-p2p:my-module:error
log.trace('very noisy line');  // optimystic:db-p2p:my-module:trace
```

They are ordinary child namespaces, so a wildcard filter reaches them and an exact-match one does
not — `DEBUG=optimystic:db-p2p:my-module` shows only the first line and
`DEBUG=optimystic:db-p2p:my-module*` shows all three. Same caveat as the peer-id suffix
(*Telling nodes apart in one process* above); when both are present the peer id comes first
(`optimystic:db-p2p:my-module:12D3KooWAb:error`). Unlike libp2p's own logger, `trace` here is a
real channel rather than a no-op, so a broad `optimystic:db-p2p:*` will include trace lines.

`packages/db-p2p/src/logger.ts` also registers these format specifiers, ported from libp2p's
logger so a log line can move between the two factories unchanged:

| Specifier | Argument     | Renders as                                             |
|-----------|--------------|--------------------------------------------------------|
| `%p`      | `PeerId`     | the peer id string                                     |
| `%a`      | `Multiaddr`  | the multiaddr string                                   |
| `%c`      | `CID`        | the CID string                                         |
| `%e`      | `Error`      | message + stack, expanding each inner `AggregateError` |
| `%b`      | `Uint8Array` | base58btc                                              |
| `%t`      | `Uint8Array` | base32                                                 |
| `%m`      | `Uint8Array` | base64                                                 |

Each renders `undefined` for a missing or nullish argument. Registration happens when
`packages/db-p2p/src/logger.ts` is first imported and applies to the copy of `debug` that file
imports. Whether they reach other packages' loggers depends on whether the install dedupes `debug`
into one shared copy — this repository's own install does not, giving every package its own — so
use these specifiers only in `db-p2p`.
