# Optimystic Internals

A condensed guide to internal architecture, invariants, and pitfalls for developers and AI agents.

## Data Flow

### Read Path (Block Retrieval)
```
Collection.selectLog()
  → Tracker.tryGet(blockId)        # Applies pending transforms to source block
    → CacheSource.tryGet(blockId)  # Returns structuredClone of cached block
      → TransactorSource.tryGet()  # Fetches from network/storage
        → BlockStorage.getBlock()  # Materializes block at revision
          → materializeBlock()     # Finds materialized block + applies transforms
```

#### Quereus vtab read path — pull-on-read is shape-independent

`OptimysticVirtualTable.query()` is the single read entry point for the
`quereus-plugin-optimystic` virtual table, and **every** read it serves first
reconciles to the latest committed network state by calling `collection.update()`
(`Tree.update` → `Collection.update` → `log.getFrom(rev)`) before yielding rows.
This holds for all three read methods — `executeTableScan`, `executePointLookup`,
`executeIndexScan` — and therefore for **all** SQL read shapes, **including
`count(*)` / aggregates**. Quereus answers an aggregate by streaming rows from an
ordinary scan (there is no row-count vtab API), so a bare `select count(*)` plans
as a `fullscan` → `executeTableScan` → `collection.update()` pull, byte-for-byte
the same access path as `select <col>`; a `count(*)` carrying a primary-key
predicate routes through `executePointLookup`, which also pulls.

Convergence is consequently **pull-on-read and shape-independent**: a peer observes
another peer's committed appends on its next read of *any* shape. There is no
background write-propagation in the default (cohort-topic-disabled) config (the
reactive-watch / cohort-topic push paths below are opt-in), so a *write-only* peer
must read — e.g. poll `count(*)` — to converge; that polling is the intended
pattern, not a workaround.

Because every live read pays for that pull, per tree it reads, the pull is kept cheap
when there is nothing to pull. `Collection.updateInternal` first reads the collection
header and the log tail block in one request (`Collection.readLogEnds`, which asks for
the tail id the previous header named), and stops there when the tail shows nothing
newer than the revision the collection already holds (`Collection.tailShowsNothingNewer`):
same revision, same action, and no disagreement with the tail block's entries. Only
otherwise does it walk the log, and that walk reads through one block cache seeded with
the header and tail, so no block is fetched twice in one refresh — with one parked
exception, a refresh that finds the header naming a NEW tail block: the tail id it
remembered was asked for in the same request as the header, that answer is then
discarded, and the walk fetches that block again on its way back through the chain (the
accepted one-extra-request cost recorded at `Collection.logTailId` in
`packages/db-core/src/collection/collection.ts`). An idle poll therefore costs one
request per tree rather than the seven or more it used to. A write's refresh pays the same one
request when the tail shows nothing newer, whether it is a head commit's opening refresh
(`Collection.commitHead`, `TransactionCoordinator.commitEntry`) or a retry's: the walk starts from
that same tail block, so an entry of the write that the tail does not show is one the walk could not
find either. The budgets are asserted in
`packages/db-core/test/refresh-read-cost.spec.ts`.

On a peer-to-peer node that request is a network round trip only when another machine
answers it. A read goes to the node's own replica, ahead of the coordinator cache and of
proximity ranking, whenever the node is one of the block's responsible peers and its
self-coordination guard allows it (`selfReadVerdict` in
`packages/db-p2p/src/libp2p-key-network.ts`). So on a machine in the block's cohort an idle
poll costs no network request inside the lazy read-repair window, plus one cohort consult per
block per window — none while the block's whole cohort, of two or three machines, has stayed connected ([transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)) —
batched per peer within one read, and across the reads that start one within `readRepairCoalesceMs` (250 ms by default) of each other — which runs behind the read that starts it, not on it, so the poll's latency
is a local read whatever the cohort is doing. A read marked `skipWindowConsult` (`BlockGets.skipWindowConsult`) costs no request outside the window either: it starts no consult behind it. A consult that found a cohort peer silent arms no
window, and on a node that declares a link round trip the next one is sent after a hold that
starts at one round trip and doubles, not on the next poll. That adds no staleness: a remote coordinator answers from its own copy
under the same window, so answering locally changes which cohort member answers, not what the
answer guarantees — the bound is the one stated in
[transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window). Floors,
`unconfirmedAheadRev` and `unavailable` still earn the transactor's second-chance round, which
excludes this node and so reaches another machine. A guard denial, even a deferrable one,
leaves the read to go to a reachable cohort member, as before.

A **write** pays that same refresh plus what the write itself needs: one request when
nothing else has committed since this handle last looked, two when another handle has.
The second is the leaf the other writer changed, which has to be re-read. There is no
third, because the refresh KEEPS the header and log tail it just read in the collection's
own cache (`Collection.keepLogEnds`, the last cache move of
`Collection.forgetAndAdopt`'s one synchronous step). Without it the tail is fetched twice
per contended write: the walked entry names the log tail — a commit's blocks include the
log block its entry was appended to — so the clear beside that entry drops the tail, and
`Chain.add` then fetches the block the refresh had just received in order to append this
write's own entry. The keep is refused for anything read above the revision the walk
adopted (`readLogEnds` reads unpinned, so a walk that lands short leaves a tail newer than
the view the handle now reads at, and serving that would fabricate a view that never
existed), and for anything under a floor that applies — checked at the seed itself
(`BlockFloors.applicableTo`), because this path reads around `TransactorSource`, which is
what applies floors on every other read.

**Opening** a collection reads the same two blocks once each, with the same reader
(`Collection.readLogEnds`) — the header, then the tail it names, in two requests, since the
tail id is known only from the header — and keeps them in the new handle's cache by the same
rule, so the walk that adopts the log's revision reads neither again. An open costs two
requests; opening, the first refresh and one point read cost four. The header gets one more
condition at both sites, because it and the tail are not read at one moment: a commit landing
between the two reads that rewrote the header — a log roll-over, or a tree's root moving, since
a tree's header names its root — would leave a header older than the revision the tail was
adopted at. So the header is kept only when the tail read is still the last log block and none
of its entries above the header's revision changed the header
(`Collection.headerCurrentThroughTail` in `packages/db-core/src/collection/collection.ts`);
otherwise its next read goes to storage, pinned at the adopted revision.

A suspected gap — that `count(*)` alone skipped the pull and so a count-only
consumer never saw a peer's appends — was investigated and **empirically
disproven** by `packages/quereus-plugin-optimystic/test/read-pull-mechanism.spec.ts`,
which spies on `query()` / the execute* methods / `Tree.update` and confirms that
(a) every `count(*)` shape reaches `query()` and issues a pull, and (b) a second
writer's committed rows are visible to a count-only reader after that pull. No read
shape is served from the local materialized tree without first reconciling.

#### An ordered read walks a secondary index

A secondary index tree's key is `frame(indexValues) ‖ frame(primaryKey)`, compared as raw UTF-16
code units (`compareTreeKeys` in
`packages/quereus-plugin-optimystic/src/schema/key-encoding.ts`), and `BTree.range`
walks it in either direction. So a walk of the tree, forwards or backwards, delivers rows ordered by
the index's columns and then the primary key's — the **walk key** — wherever the stored bytes order
as the engine orders the values. `walkDelivering` in
`packages/quereus-plugin-optimystic/src/schema/index-walk.ts` decides at plan time which required
orderings those are, and `getBestAccessPlan` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts` answers such a request with
`providesOrdering`, `orderingIndexName` and an `indexDescriptor` whose `reverse` says which way
(`walkDescriptor`). Four rules decide the claim:

- **Which columns.** The required columns, less any **pinned** by a usable `=` or single-element
  `in` filter (constant in the surviving rows, claimed or residual; only when the column's own
  collation is BINARY, the filter's comparison collation refines it — which over BINARY means it
  is BINARY too (`equalityServesKeyColumn` in `@quereus/quereus/src/vtab/best-access-plan.ts`) —
  and the column's type is not `boolean`, `any` or compared by meaning, so that equal values have
  equal bytes — `where a = 'x'` on a `nocase` column, like `where a = 'x' collate nocase` on a
  BINARY one, keeps `'X'` and `'x'`, which sit in separate groups of the tree), must match the walk
  key positionally with its pinned columns skipped. The same rule keeps such an equality from
  being claimed as a seek (`firstEqualityRoleFilter` in
  `packages/quereus-plugin-optimystic/src/optimystic-module.ts`): it stays a residual, so a walk of
  another index can still serve the ordering. An index on `(T)` therefore delivers `order by T, Id` when `Id` is a TEXT primary key.
  An index column's own `desc` is ignored: nothing writes it into the key, so every tree is ascending
  in its bytes.
- **Which types.** Each matched column must be TEXT stored raw, BINARY on both the table column
  and the key column, and not of a type that compares by meaning (`hasSemanticOrdering`: `timespan`
  is TEXT but orders by elapsed time). A number is framed as `toExponential`, a blob as base64,
  neither order-preserving; `json` is not TEXT.
- **One direction.** Every remaining required column must be ascending, or every one descending,
  which sets `reverse`. Nothing remaining is a forward walk, and is claimed for a seek (`where a = ?
  order by a`) but proposed as no walk candidate — any access path delivers it.
- **No NULL backwards.** A required ordering always means NULLs first, in both directions: the
  engine sends a module no ordering for a `nulls last` key (Quereus invariant OPT-063,
  `extractOrderingFromSortKeys` in `@quereus/quereus/src/planner/framework/physical-utils.ts`).
  The tree frames NULL below every present value, so a forward walk emits a column's NULLs first,
  as asked, and `order by s` over a nullable `s` walks the index. A backward walk emits them last,
  so no NULL may reach a matched column of one (`nullSafeOrderingPrefixLength`, told the walk's
  direction): `order by s desc`, with or without `nulls first`, is sorted by the engine unless the
  column is NOT NULL (Quereus's default), pinned, or under a NULL-excluding filter such as
  `is not null`.

**Pricing.** With an ordering required, candidates compete on their own cost plus `rows · log2(rows) · 0.1` for any that leaves the ordering to the engine's Sort (`sortCost`, mirroring the memory module's unexported `SORT_COST_PER_COMPARISON`); the returned `cost` stays the plan's own. A walk candidate per non-partial index that `walkDelivering` accepts claims no filter (every one stays a residual above it) and reports the table's row count. An index the catalog lists but this table instance does not maintain is skipped as a walk candidate rather than chosen and refused; the equality path keeps its throw (`assertIndexMaintained`).

The engine tells the module how many rows an `order by … limit n` wants. A constant limit and offset arrive as `request.limit` and `request.offset` (`tryLimitedSortAbsorb` in `@quereus/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts`); a `limit ?` arrives as one request per bound the engine tries, from which it plans a run-time choice between the ordered read and scan-then-sort (`tryRuntimeLimitChoice` and `largestOrderedBound`, same file); `min(t)` and `max(t)` arrive as `limit 1` (`rule-minmax-index-boundary`). The limit is a licence, not a hint: the engine keeps a plan priced against it only when that plan claims every filter, and otherwise asks again without it (`probeAccessPlan`, same file). Every candidate is priced against it by one rule, `rowsReadUnderLimit` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts` (the counterpart of `rowsToProduce` in `@quereus/quereus-store/src/common/store-module-access-plan.ts`): a candidate that delivers the required ordering and claims every filter is charged for `min(rows, limit + offset)` rows, every other for all of them, and a candidate's `rows` stays the cardinality either way, since the engine applies the limit. Pricing some candidates against the limit and not others would bias the comparison.

- **A walk with no filter** holds the licence, and is priced as what it costs at run time, the scan it cannot avoid included (`unfilteredWalkCost`): one descent, `ROW_FETCH_COST` (5 a row, against a scan's 1 — the measurement in *Finishing by scanning*, below) for each of the first 256 rows wanted, and, when more are wanted, the scan and sort it then finishes with. So a page of up to 256 rows is walked — on a table of a few hundred rows, a page near 256 is not, since scanning and sorting all of it costs less than the fetches — an unlimited ordered read of a table larger than 256 rows (an un-analyzed table is assumed to hold 1000) is left to the engine's scan and sort, and a `limit ?` plans the walk for at most 256 rows. With no filter no seek competes, so the factor of 5 decides walk against scan and sort and nothing else.
- **A walk under residual filters** is priced at one descent plus one unit a row over the whole table, whatever the limit: a bet rather than an estimate, recorded as an accepted tradeoff at `orderedWalkCandidate`. The engine strips the limit from a plan that leaves a residual, so such a walk can never be priced as a page, and pricing it at the walk's full cost would make every filtered page (`where status = 'open' order by created desc limit 20` over an index on `created` alone) a scan and sort of the whole table. The switch bounds what the bet costs when there was no limit: at most 256 fetches on top of the scan and sort. It is revisited once the walk tests its residual filters itself (backlog `feat-an-ordered-walk-tests-its-own-residual-filters`), after which it is priced as a walk with no filter.
- **A selective seek on another index** that leaves a small sort still beats either walk.

An equality or range seek fetches each row through the main tree just as a walk does, so by the same measurement it costs about 5 a row as well. Seeks are priced at 1 a row: a known approximation, kept so that no seek-versus-scan crossover or join choice moves. And a sort key that spells out its NULLs (`order by t nulls first limit 20`) reaches the module with no limit, because the engine absorbs no Sort with an explicit `nulls` under a limit, so such a page is priced as the whole read and, on a table larger than 256 rows, sorted by the engine (the `NOTE:` at `orderedWalkCandidate`).

**Reading.** The engine's ordering-only arm emits `idx=<name>(0);plan=0` with no arguments;
`runQuery` routes that through the index (`scanIndexName`), inside the same synchronous block that
builds the views, so a committed read still pins both views at one moment. The direction is read off
`filterInfo.accessPath` (`index.reverse`), a hand-built `FilterInfo` walking forward. Every index
scan — one key, several, or the whole index — reads through one entry loop,
`IndexManager.walkEntriesIn` in `packages/quereus-plugin-optimystic/src/schema/index-manager.ts`,
over `indexValueRange` in the scan's direction; the empty prefix brackets every entry. Each entry is
verified against the row it names (`rowImpliesEntry`) as before. The `index:seek` trace gains
`dir=asc|desc` ([debugging.md §Which revision did a read descend?](debugging.md#which-revision-did-a-read-descend)).

**Where the two orders differ.** The tree compares code units; the engine's BINARY collation
compares code points (`compareCodePoints` in `@quereus/quereus/src/util/comparison.ts`). They
disagree exactly when, at the first differing position, one string has a high surrogate and the
other a unit at or above U+E000 — an emoji against `～`. Nothing stored changes for it; `inEngineOrder`
in `packages/quereus-plugin-optimystic/src/schema/index-walk.ts` repairs the walk's rows as they come: a row
none of whose walk-key columns holds a unit at or above U+D800 is a **pivot**, which compares the
same way under both orders against every other row, so everything the walk returned before it stays
before it in the engine's order and everything after stays after. Rows between pivots are held in a
run and, at the next pivot or the end of the walk, sorted by the walk key with `compareSqlValues`
(negated when reversed), then yielded. Text below U+D800 — BMP scripts, CJK and Hangul included — is
never buffered, so a `limit` stops the walk at the first rows; a lone surrogate is never a pivot, so
the order stays total and deterministic. Comparing the whole walk key rather than the claimed
columns needs no record of what was claimed: rows that tie on the claimed columns may come out in
either order. `packages/quereus-plugin-optimystic/test/ordering-claim-guard.spec.ts` pins the
claim and `packages/quereus-plugin-optimystic/test/index-ordered-walk.spec.ts` the walk, against a
memory table holding the same rows.

**Finishing by scanning.** A walk fetches each row with its own descent of the main tree, about five times what a scan costs per row when most of the table is wanted. The planner prices a walk with no filter by the limit it is sent (*Pricing*, above), but no limit reaches `query()`: a walk planned as a licensed page runs exactly as one planned under residual filters, so the read cannot tell which it is, and only the walk finds out how many rows it reads, because its consumer stops pulling. A walk under a residual, a table that has grown since `analyze` measured it, and a range whose selectivity is an assumption can each read far more than was planned. So a walk, or a range seek (next section), that has fetched `WALK_ROWS_BEFORE_SCAN` entries (256, rejected ones included, so one under a selective residual moves on too) stops, and gets the rest from the table (`verifiedIndexRows` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`, `restOfWalk` in `packages/quereus-plugin-optimystic/src/schema/index-walk.ts`). An equality seek or multi-seek never does: its row count is the statement's own. The scan is `executeTableScan` over the same refreshed or pinned main view the walk read, so a committed read stays at its one moment and a live one gets the table scan's resume-on-change. Each scanned row's tree key is built as maintenance builds it (`indexEntryKey`), and the row is kept when that key lies past the last key the walk fetched, in walk order, and inside the range, when it passes the row test of any bound the tree could not apply, and when the walk did not already yield it, since on a live read a row can move past the last key after it was yielded. The kept rows are sorted by tree key in walk direction and go on through the same `inEngineOrder` the walked rows passed through, so a run held at the switch flushes in order with them. A read within 256 entries therefore costs what the walk costs, and a longer one costs a scan and sort plus those fetches, about 8 ms at the 31 to 38 µs a row GitHub #52 measured (Node, `transactor='test'`), which is the cost the planner gives a walk with no filter past 256 rows. Timed at 2,000 and 5,000 rows (Node, `transactor='test'`, medians of 41 runs on a machine running other work), an unlimited `order by t, id` took 13 to 19 ms and 52 to 54 ms as the scan and sort it is now planned as, against 30 to 33 ms and 57 to 58 ms walked and then switched, as it was planned before; a 200-row page took 15 and 19 ms walked, against 18 and 47 ms scanned and sorted. The first row after the switch waits for the whole scan, and the rest are held in memory, as the engine's Sort holds them. A page larger than 256 rows on a very large table gets the scan and sort's cost rather than the walk's, and the same goes for a range holding more than 256 entries of a much larger table: the revisit condition is the `NOTE:` at the constant. The answer depends on where a row sits only on a damaged tree: a row the index is missing comes back after the switch and not before it, and `plugin.verifyIndexes` reports that damage. The `index:seek` line reports the switch as `scan=1` ([debugging.md §Which revision did a read descend?](debugging.md#which-revision-did-a-read-descend)).

#### A range predicate seeks a secondary index

The bytes that let a walk deliver an ordering also let a range predicate on a key column start and end it. `getBestAccessPlan` offers, per non-partial index, a range seek of the key column after the equality run `matchEqualitySeek` finds — none, for a range on the first column — through `rangeSeekCandidate` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`. The column must pass the walk's column rule (`bytesOrderAsValues` in `packages/quereus-plugin-optimystic/src/schema/index-walk.ts`: TEXT, not compared by meaning, BINARY on both the table column and the index column), must carry no `=` or `in` (the engine's equality arm would otherwise seek on a filter the module never claimed), and must carry a bound. The candidate claims the FIRST lower and the FIRST upper filter of the column and no other, because those two are what the engine consumes as seek bounds for a column it is told is handled (`findLower` and `findUpper` in `@quereus/quereus/src/planner/rules/access/rule-select-access-path.ts`), claimed or not; a further bound on the same side stays unclaimed and the engine keeps it as a residual, and a first bound whose plan-time value is a literal of another type than a string declines the whole range, since the tree cannot bracket it. The engine answers with `plan=3` (bounds on the index's first column) or `plan=7` (equalities on a prefix, then the bounds, with the prefix's width as the `prefixLen` parameter of `idxStr`), each bound listed in `FilterInfo.constraints` with its operator and its position in `args`, and a claimed filter gets no residual, so the module's rows are the answer. A first bound compared under a collation other than the index column's declines the whole range too (`claimableBound`, through the engine's `rangeServesKeyColumn`), since the tree brackets bytes, which put `'X'` below `'w'`: such a bound stays a residual over whatever else serves the statement, a walk of another index included. The engine's `classifyCollationCover`, which declines such a seek to a scan plus residual with `honorsCollatedRangeBounds` left unset, is the backstop. The candidate is priced as one descent plus the rows it is assumed to keep — the prefix's equality selectivity (1 with no prefix) times `RANGE_BOUND_SELECTIVITY` per bound, 0.25, the assumption the primary-key range branch has always made — or, when it delivers the required ordering and claims every filter, no more than the `limit + offset` rows it is sent (the licence rule under *Pricing*, above; a further bound on the same side, or a filter on another column, leaves the full count), and it delivers an ordering under the walk's rules, a range filter satisfying the NULL rule, so `where a = ? and t > ? order by t desc limit 10` over `(a, t)` is one backward prefix-range seek. An index this instance does not maintain is skipped, as for a walk; primary-key ranges still scan (backlog `debt-optimystic-pk-range-seek`).

**Bounds.** `rangeSeekOf` reads the bounds off `FilterInfo` at run time (`prefixLen` through `decodeIdxStr`, never parsed by hand), and `indexRangeScan` in `packages/quereus-plugin-optimystic/src/schema/index-walk.ts` turns them into tree keys. With `P` the framed prefix (empty with none) and `f(x)` = `P ‖ frame(x)`, every lower key is inclusive and every upper key exclusive:

| bound | tree key |
|---|---|
| `>= x` | lower `f(x)` |
| `> x` | lower `f(x) + KEY_PREFIX_END` |
| `< x` | upper `f(x)` |
| `<= x` | upper `f(x) + KEY_PREFIX_END` |
| no lower | lower `P + KEY_PRESENT_START` |
| no upper | upper `P + KEY_PREFIX_END` |

`f(x) + KEY_PREFIX_END` sits above every entry of `x` — each continues `f(x)` with its framed primary key, whose first unit is a tag below it — and below every entry of a longer value, `x + '\x00'` included, whose escape puts `\xff` there (the reasoning at `KEY_PREFIX_END` in `packages/quereus-plugin-optimystic/src/schema/key-encoding.ts`). "No lower" starts at the present tag (`KEY_PRESENT_START`) rather than open: NULL-keyed entries sort first and `t < x` must not return them. Reverse swaps the two ends. A bound's value is one of three kinds. NULL, or undefined, makes the comparison UNKNOWN, so nothing is sought and the trace reads `seek=unset`, as an equality seek with a NULL value does. A string with no code unit at or above U+D800 — a pivot, in the sense of the walk's repair above — goes in the tree key, because every stored value compares the same way against it under the tree's code-unit order and the engine's code-point order, so the tree's bracketing admits exactly the rows the predicate does. Anything else — a string holding such a unit, or a value of another type — takes the open key on its side and is tested on each verified row, after `rowImpliesEntry` and before `inEngineOrder`, with `compareSqlValues`, the comparison the engine's own residual makes for a BINARY column, a NULL column value failing; a failing row counts in the trace's `rejected=`. That third kind's non-string arm is dormant today: the engine types a parameter from the value first bound to it, plans a mixed-type comparison as a cast of the column (`cast(t as numeric) > 5`), which is no constraint, and refuses a later binding of another type, so only a surrogate-bearing string reaches it. A prefix value is an exact-byte equality and is framed as an equality seek frames it, under the same NULL rule. The range's rows go through `inEngineOrder` as a walk's do, and the `index:seek` line prints the two keys as `low:high` ([debugging.md §Which revision did a read descend?](debugging.md#which-revision-did-a-read-descend)). `packages/quereus-plugin-optimystic/test/index-range-seek.spec.ts` pins the seek against a memory table holding the same rows, and `packages/quereus-plugin-optimystic/test/ordering-claim-guard.spec.ts` which ranges the planner claims.

#### Conflict replay must read at the revision it is adopting, not the one it is leaving

`Collection.updateInternal` (`packages/db-core/src/collection/collection.ts`) advances
its revision cursor (`Collection.advanceContext`) **before** replaying conflicting
pending actions (`replayActions`), never after. This ordering is load-bearing, not
cosmetic: `replayActions` re-reads blocks through `this.source` (a
`TransactorSource`), and the transactor materializes a block at
`context.rev` — the revision named by that source's `actionContext`. If the cursor
had not advanced yet, the replay would re-read at the revision the collection is
leaving, refilling `sourceCache` with pre-commit content. Nothing would ever clear
it again: cache invalidation for a block is driven by the log entry that named it,
and that entry was already consumed earlier in the same `updateInternal` call. The
result was a permanent divergence for those blocks — visible even after the local
transaction that triggered the replay was rolled back — until an unrelated future
commit happened to touch the same block again. See
`packages/db-core/test/collection.spec.ts` ("external commit visibility after
conflict replay") for the regression test, and
`packages/quereus-plugin-optimystic/test/external-commit-visibility-after-rollback.spec.ts`
for the end-to-end shape.

**When** the replay fires is a separate question from its ordering, and the answer is
not "on a detected block conflict". A conflict is detected by an incoming log entry
naming a block the tracker already holds a transform for, so an action that changed
**no** block can never register one — and a staged delete of a key the staging
instance cannot see is exactly that action: the tree `replace` handler misses on
`find`, and `deleteAt` on a not-found path returns false without writing. Gated on
conflicts alone, such an action stayed in the pending queue unapplied until the commit
wrote a log entry listing it whose transforms did nothing; readers materialize blocks,
not log entries, so the action was lost on every node, silently and permanently. The
invariant `updateInternal` therefore enforces is that **a pending action was applied
against the revision it commits over**: it replays whenever the refresh adopted a newer
revision and anything is still pending, not only when a conflict was found. The
regression tests are both in `packages/db-core/test/two-handle-collection-fork.spec.ts`:
"a blind delete staged against an unseen key still lands" for the bare delete, and "a
blind delete paired with an upsert in a different leaf still lands" for the same delete
carried alongside an upsert — the shape `updateIndexEntries` stages for an UPDATE that
moves an indexed value, which only escapes the conflict gate once the two keys sit in
different leaves. Both of those sites live in
`packages/quereus-plugin-optimystic/src/schema/index-manager.ts`, and both stage their
deletes blind on purpose.

This also settles a question about intended semantics: a **live** read (the vtab
read path above, or any read through a collection's own `tracker`/`update()`) always
pulls the latest log and therefore observes a concurrent external commit — including
one that lands while a local transaction is open, and even after that transaction
rolls back. That is correct, not a leak: only the separate `committed.<Table>` path
(previous section) is snapshot-pinned. A plain `select` mid-transaction seeing a
concurrent peer's commit is expected live-read behavior; snapshot isolation is
opt-in via `queryCommitted()`, not the default for ordinary reads.

#### Staged actions are segments

A collection's staged actions are two parts, not one list, kept in `SegmentList` in
`packages/db-core/src/collection/segments.ts`: an ordered list of **sealed segments**, one per
queued entry of the offline-sync queue
([offline-sync.md §The segment model](offline-sync.md#the-segment-model)), oldest first, ahead of
the **open segment** the current transaction stages into. `Collection.act` appends to the open
segment; `Collection.sealPending` closes it into a sealed segment owned by an entry id, answering
`false` and changing nothing when the open segment is empty (an invented collection's header,
log block and root are not an action and are never sealed); `Collection.sealedEntries`,
`Collection.sealedRefusal` and `Collection.dropSealed` list, inspect and remove them. While nothing
is sealed every path behaves exactly as it did with one list, because the open segment IS that
list. Five rules follow from the split:

- **A replay starts from the invented baseline, not from empty, while the collection holds no
  committed revision.** `Collection.inventedBaseline` is the tracker's transforms right after
  `createOrOpen`'s create branch has staged the header, the empty log block and (for a tree) the
  empty root, copied after the `Log.open` that writes the tail id into the header. A replay
  (`Collection.replayActions`) resets the tracker to a copy of it while `source.actionContext` is
  undefined, and to empty otherwise, since once a context is adopted those blocks are in storage.
  Before the baseline a replay on an invented collection dropped its header and left the collection
  unreadable; `mustReplay` kept the paths that reached it behind "a staged action exists", and
  `dropSealed` on an invented collection with sealed segments is the first path that gets there
  with one. The baseline also makes the order of `Collection.syncAttempts`' success branch
  load-bearing: it folds the committed transforms into the cache and adopts the revision BEFORE
  replaying, the order `updateInternal` and `TransactionCoordinator.commitOnceLatched` already
  required. A replay first would reinstate the baseline's header insert over the just-committed
  header on an invented collection's first commit, and `hasUnsyncedChanges` would never turn
  false.
- **A sealed segment replays atomically, and its refusal is recorded rather than thrown.**
  `Collection.replayActions` stages each sealed segment, in order, through one `internalTransact`
  call over all of its actions, so a throw discards the whole segment's writes (the Atomic inside
  gives that). A throw of `ActionRefusedError` in `packages/db-core/src/collection/struct.ts`, a
  handler's statement that the action cannot be applied over the committed state it is being
  replayed against (`TreeGuardRefusedError` is the tree's subclass, so every guard refusal is one),
  is recorded on the segment, logged as `collection:sealed-segment-refused`, reported once through
  the `onSealedRefused` callback `CollectionInitOptions` carries, and the replay goes on to the
  next segment. A refused segment is skipped by every later replay and stays listed until it is
  dropped; dropping it and cascading through the entry's other collections is the queue's job
  ([offline-sync.md §Removing an entry](offline-sync.md#removing-an-entry)). The open segment keeps
  the earlier behaviour, one `internalTransact` per action with a refusal propagating out of the
  refresh, because that refusal is the live transaction's own. Any error that is not a refusal
  propagates from either. The callback runs synchronously under the collection latch, so it must
  not call a latched method of the collection; a throw out of it is logged
  (`collection:refusal-callback-threw`) and never aborts the replay. `classifyCommitFailure` and
  the Quereus bridge keep matching `TreeGuardRefusedError`, which the subclass relation leaves
  unchanged.
- **Every replayable action counts.** `mustReplay` and `restageIfBasesMoved` count the non-refused
  sealed segments' actions plus the open segment's, since a refresh that adopts a newer revision
  must re-stage every sealed segment too. `hasUnsyncedChanges` keeps its formula (open segment
  non-empty, or tracker transforms non-empty, which now includes the sealed segments' effects) and
  therefore says `true` over a sealed collection that `sync` will refuse (next rule).
- **A whole-collection commit refuses over sealed segments.** `sync`, `updateAndSync` and
  `actAndSync` commit everything staged as one log entry under one action id; over sealed segments
  that would merge several queue entries into one, which the queue's identity rules forbid. Each
  throws `SealedSegmentsError` in `packages/db-core/src/collection/struct.ts`, naming the sealed
  entry ids, before anything is minted or staged, and so does `getPendingActions`, whose only
  caller is the coordinator's whole-collection append inside `commitOnceLatched`; the throw lands
  in that method's existing catch, which restores every participant. `clearPendingActions` clears
  the open segment only; `filterAgainstEntry` (the merge declaration's `filterConflict` hook) and `consumeOwnEntry`
  apply to the open segment only, a sealed segment's action list being the entry's own and never
  rewritten — `consumeOwnEntry` has a second arm for the head commit (sixth rule). A sealed segment
  is committed on its own by the head commit; the version counter on `SegmentList`, bumped by every
  seal, drop, refusal and head commit, is what the snapshot restore (next rule) branches on.
- **A snapshot covers the open segment, and its restore is version-aware.** `CollectionSnapshot`
  (`Collection.snapshotPending`) captures the WHOLE tracker's transforms — the sealed segments'
  effects included, which is what `Tree.readView` builds a committed read view from, so a
  `committed.<Table>` read inside a transaction sees every queued entry the SQL layer was told had
  committed — but as actions only the OPEN segment's, each with the delta its staging produced
  (`StagedUnit` in `packages/db-core/src/collection/segments.ts`, shared, since a unit is never
  changed), and it records `SegmentList.version` as `sealedVersion` and the collection's replay
  epoch as `replayEpoch`. The capture copies no staged value: it takes new maps over the ones the tracker
  holds (`Tracker.shareTransforms`), and the tracker copies a value before its next change to it
  ([Functions That Share](#functions-that-share)), so a snapshot stays as captured at a cost of one
  map entry per staged block. The Quereus bridge takes one per statement per written collection and
  the tracker holds every queued entry's blocks, so a deep copy here made each offline commit grow
  with the queue, for snapshots a successful commit never restores (GitHub #53).
  `Collection.restorePending` is async, because one of its arms replays, and it
  chooses from four facts: whether the sealed list has changed since the capture, whether the
  committed boundary has moved, whether a replay has run since (the epoch), and whether any segment
  is sealed now. Nothing changed and nothing
  moved: the tracker is reset to new maps over the captured transforms, so one snapshot can be
  restored again, the captured pins are restored and the
  open segment is set to the captured units — the **verbatim** arm, the restore as it always was,
  which keeps an invented collection's header. The sealed list changed (a segment sealed, dropped
  or refused while the snapshot was outstanding), or the boundary moved or a replay ran while a
  segment is sealed (a replay records fresh block ids on the sealed segments, which the captured
  transforms do not hold, and the next head commit would take the wrong blocks out of the tracker):
  the open segment is set to the captured actions and the tracker is rebuilt by
  `Collection.replayActions` — the sealed segments as they are NOW, refused ones skipped, a newly
  refused one recorded and reported, then the restored open actions — the **replay** arm, because
  a verbatim restore would put a drained segment's effects back (the next head commit would then
  commit it a second time) and a reset would drop the sealed segments'. The boundary moved with
  nothing sealed keeps the two arms it had before segments: an empty captured open segment resets
  the tracker empty, a non-empty one restores verbatim. The pins differ per arm: the verbatim arm
  restores the captured pins beside the captured operations; the replay arm restores none, since
  its reset clears the pin store and each re-staged update pins its base from the read cache as it
  is now, which is the base it was computed against
  ([Staged Edits Keep Their Base](#staged-edits-keep-their-base)). A refusal of the open segment
  inside the replay arm propagates out of `restorePending`, as it would out of a refresh's replay:
  the caller rolling back is told its transaction's own actions no longer apply at the boundary
  the collection is now at. Every caller awaits the restore — `TransactionCoordinator`'s five
  sites, `Tree.restore`, and the Quereus bridge's `rollbackToSavepoint` and `rollbackTransaction`;
  Quereus types the connection hook as `MaybePromise<void>` and awaits it for each connection in
  turn (`_rollbackToSavepointBroadcast` in `@quereus/quereus/src/core/database.ts`), so a statement
  does not continue until every restore has finished. The coordinator's two partial-commit arms
  fold the committed participants first, in one await-free pass, and restore the failed ones after
  it, so the committed subset keeps the event-loop atomicity the success fold promises. A rollback
  restores EVERY collection before it propagates a restore's throw — `TransactionCoordinator.rollback`
  and the bridge's `rollbackTransaction` and `rollbackToSavepoint` loop through `visitEveryThenThrow`
  in `packages/db-core/src/utility/visit-every.ts` — since each restore is independent and a
  collection left un-restored would carry the rolled-back statements into the next transaction, or
  into a `COMMIT` where Quereus swallows the throw (its statement-level savepoint path does). The
  bridge ends its transaction either way, as Quereus already has, and sets its degraded latch from
  the failure instead of releasing it; the two partial-commit restores and the failed commit's own
  rollback log a restore failure (`commit:restore-failed`, `commit:rollback-failed`) rather than let
  it replace the error they are raising, which would send the bridge down its clean-rollback path and
  rewind the committed trees. The throwing collection itself stays half re-staged, the state backlog
  `debt-a-failed-refresh-can-leave-a-collection-half-restaged` describes. `Collection.unstage` keeps
  its own verbatim-or-replay split.
- **The head segment is committed on its own, without holding the latch across the network.**
  `Collection.commitHead(entryId, options)` commits exactly the oldest sealed segment as one log
  entry under the action id and timestamp `options` supplies (`HeadCommitOptions` in
  `packages/db-core/src/collection/struct.ts`; the queue mints both, and re-supplies the same action
  id when it re-drives an entry whose earlier attempt may have landed). Its preconditions each throw
  `SealedSegmentsError` with a `reason`: `not-head`, `refused` (the queue drops a refused segment, it
  never commits it), `in-flight`. The cycle is the sync's — the per-attempt tracker and log append,
  the retry accounting with its stall check, the refresh-until-settled loop — extracted into
  `AttemptCycle` and `stageAttempt` in `packages/db-core/src/collection/write-attempts.ts` so the two
  paths share one implementation; `syncAttempts` and `commitHead` each decide only what an attempt
  is built from and what to do with a commit. The head commit's steps are exposed one at a time
  through `HeadCommitHandle` in `packages/db-core/src/collection/head-commit.ts`: `Collection.openHeadCommit`
  takes the latch, checks the preconditions, marks the action in flight and returns the handle (a
  closure over the collection's private state), and `driveHeadCommit` in the same file is the
  one-collection loop `commitHead` runs over it — refresh, then per attempt stage, record, release,
  send, retake, then fold and replay or refused — so the coordinator's per-entry commit can drive
  several collections through the same steps in lock-step. Two hooks on `HeadCommitOptions` serve
  the queue and the journal: `recordAttempt` is called with each attempt (an `InFlightAttempt`, plain
  data, carrying its action id) after it is built and before the latch is released, and a throw out
  of it aborts the cycle with nothing sent; `resume` hands back an attempt an earlier cycle under the
  same action id recorded, seeded as the retained attempt so the opening refresh finishes a torn
  attempt from it instead of refusing it as `transforms-not-held`. Four things differ:
  - **The attempt runs on a head tracker, built once per revision, from what the head staged.** The
    live tracker holds every sealed segment and the open one cumulatively, so an attempt cannot run
    on a copy of it the way a sync's does. Each segment keeps the transforms its own actions staged
    into the live tracker (`SealedSegment.delta` in `packages/db-core/src/collection/segments.ts`):
    `Collection.stageInto` returns the atomic's transforms beside the tally, `Collection.actInternal`
    records them on the open segment's unit for the action (`StagedUnit`), `SegmentList.seal` folds
    the units' deltas into one (`foldTransforms` in `packages/db-core/src/transform/helpers.ts`,
    under the tracker's own semantics), and `Collection.replayActions` records every delta again
    under the ids it mints. `Collection.headTrackerFor` builds the attempt's tracker from the head's
    delta (`Collection.headTrackerFromDelta`): a `Tracker` over the handle's read cache with a copy
    of the delta and the live tracker's pins for the blocks the delta updates. Correct because the
    head's actions were staged over the committed state plus the segments ahead of it, and once
    those have committed with nothing from another writer in between, the committed state is that
    base, so running the handlers again would make every decision the same way; their only
    different output is fresh ids for the blocks they insert, which is why a head built by running
    them has to be replayed out of the live tracker afterwards (next bullet). It stages the actions
    instead (`Collection.buildHeadTracker`, atomically, the path `act` uses) when the delta is not
    on record — a segment put back by `restoreSealed` before its replay — when a pin under the
    delta has moved, and while the collection holds no committed revision: an invented collection's
    header, log block and root then exist nowhere but the tracker, and the head's commit has to
    carry them from the invented baseline. It is built once per revision the attempt requests and
    reused across attempts, because a rebuild by the handlers mints fresh ids for the blocks they
    insert, which would send different content under one `(action id, revision)` (the rule
    `logAppendBlockIds` closes); a refresh that adopts a newer revision rebuilds it, the write being
    genuinely different then, and so does one that adopts another lineage at the same revision
    (see [The revision context is monotonic](#the-revision-context-is-monotonic)). Before each attempt its pins are re-judged exactly as
    `restageIfBasesMoved` re-judges the live queue (`Collection.rereadUnretainedBases`, then
    `Tracker.movedBases`), and a moved base rebuilds at the same revision — the same narrow
    exception the `NOTE:` at `syncAttempts`' call records. Staging runs the actions' guards against
    the committed state; a refusal there is the segment's refusal, recorded and reported once
    (`Collection.recordSealedRefusal`) and thrown out of `commitHead`, equivalent to the live replay
    refusing the same segment on a refresh — which usually finds it first, since the cycle opens
    with a refresh (like `updateAndSync`) that, with the action already marked in flight, also
    recognises an earlier attempt's own entry and finishes or consumes it rather than committing a
    second copy. A cycle opened with `resume` builds no head tracker while the revision the next
    attempt requests equals the recorded attempt's: the handle's `stage` step sends the recorded
    attempt verbatim (`resumedAttempt` in `packages/db-core/src/collection/write-attempts.ts`),
    since it is the attempt that may have landed and a rebuild would mint fresh ids under its
    `(action id, revision)`. It deliberately skips two things the head tracker does: re-judging the
    base pins, leaving a moved base to storage's base guard as `completeOwnEntry`'s re-send does,
    and the invented baseline, whose inserts the recorded transforms already carry. The rule is in
    the `stage` step, so the coordinator's per-entry commit, which opens its handles with
    `EntryCommit.resume` and calls the same step, shares it.
  - **The latch is released around the one network `await`.** The handle's `release` and `retake`
    (`HeadCommitHandle` in `packages/db-core/src/collection/head-commit.ts`) bracket `source.transact`
    alone, the retake in a `finally`, so nothing on the instance is touched without the latch and
    `act`, `sealPending`, `update`, a snapshot or restore, and `dropSealed` of another segment all run
    meanwhile; a second `commitHead` waits on the latch and then meets the `in-flight` precondition.
    The window is marked by `Collection.headInFlight` — set just before
    the release, cleared right after the retake, and distinct from `inFlightActionId`, which the
    head commit's own refreshes run under and must take the own-entry path. Two things read it. A
    refresh (`updateInternal`) that walks into the in-flight entry returns before `forgetAndAdopt`,
    changing nothing (`collection:refresh-deferred-to-head-commit`): the entry is not failed, so it
    is not finished and consumed as the write's own, and it is not a stranger's, so it is not
    filtered and replayed over state that already contains it; the head commit applies the outcome
    when it retakes the latch, and the next refresh finds nothing new. And `dropSealed` of the
    in-flight head throws (`in-flight`). A refresh that finds a rival's entry instead proceeds as
    any refresh does, and may refuse the head in its replay, so `commitHead` re-checks the head's
    recorded refusal before every attempt and after every retake, and throws it in place of a retry.
  - **On success the fold precedes the subtraction, or the replay.** Under the retaken latch: the
    head segment is removed (asserted still first — nothing may remove it while in flight — and the
    version bumped), the ATTEMPT's transforms — the head's over committed state, plus the log
    append — are folded into the cache and the revision adopted (`Collection.foldOwnCommit`, shared
    with the sync), and only then is the head taken out of the live tracker. An attempt built from
    the head's delta is **subtracted** (`Collection.subtractCommittedHead`, logged
    `collection:committed-head-subtracted`): the blocks the delta touched are forgotten by the live
    tracker and staged again from the remaining segments' and the open units' deltas alone, in
    order (`Tracker.refold`), over the cache that now holds the head; a block left update-only pins
    the cache's revision, which is the content its operations were computed against, so no pin is
    a rebase of operations built for another base. Each touched block a remaining delta updates
    and the cache no longer retains is read first, since the fold applies the head's operations
    into a cached block only. Blocks the head did not touch are not visited, and `onViewChanged` is
    told once, for the same reason a replay tells it. Otherwise — the attempt was built by running
    the handlers or re-sent from a recorded attempt, a replay ran between the build and the fold
    (the collection's replay epoch moved, so the attempt's ids are not the live tracker's), or a
    later segment's delta is not on record — the remaining segments and the open segment are
    **replayed** as before (`collection:committed-head-replayed`, with the reason). What a drain
    still pays per entry is one lookup per touched block per remaining segment (the `NOTE:` at
    `Tracker.refold`), and the replays a refresh adopting a rival's revision costs.
  - **A torn head attempt is finished and consumed as the head.** The refresh between attempts
    finishes a half-landed attempt from the retained one exactly as a sync's does, and
    `consumeOwnEntry` then takes its head arm (`Collection.consumeHead`, keyed on
    `Collection.headCommitEntry`, set for the cycle): the entry records the head segment's actions,
    so consuming it removes that segment — after asserting the counts agree — and leaves the open
    segment, which may have grown while the attempt was in flight, untouched. `commitHead` then
    answers the refresh's durability, or `undefined` when the refresh established the write was
    saved without re-sending (the status-read fallback of `completeOwnEntry`).
- **An entry that wrote several collections is committed by the coordinator's per-entry slice,
  `TransactionCoordinator.commitEntry` in `packages/db-core/src/transaction/coordinator.ts`.** It
  drives the head commit's steps in lock-step across every collection the entry wrote, through one
  `HeadCommitHandle` per participant (`EntryParticipants` in
  `packages/db-core/src/transaction/entry-commit.ts`), opened in sorted collection-id order — the
  order `commitOnce` acquires the same latches in, so a concurrent whole-collection commit over
  overlapping collections cannot deadlock against it — held for the whole cycle and closed in
  reverse. The cycle opens with a refresh round through the handles, as `commitHead` opens with one,
  so a re-drive under the id of an attempt that may have landed finishes and consumes that attempt's
  entry in each participant that holds it (such a participant is recorded as saved and leaves the
  set) instead of committing a second copy. The answer is always a `TransactionDurability`, never
  `undefined`, since a slice writes at least one collection: a participant the refresh saved without
  learning who holds it is listed with an `undefined` class, as `commit` lists one. Each attempt then builds every remaining participant's
  attempt on its head tracker (`stage`), hands them all to the write-ahead hook
  (`EntryCommit.recordAttempt`, awaited under every latch; a throw aborts with nothing sent),
  releases every latch, runs the coordinator's own phases over them — every participant pended, then
  committed, the ordering that keeps a refusal at one participant's pend from leaving any part of the
  entry durable — and retakes every latch in sorted order before applying the outcome: on a commit,
  `fold` on every participant in one await-free pass and then `replay` on each, the event-loop
  atomicity the whole-collection success fold promises; on a partial landing, the committed
  participants folded, replayed and recorded as saved, the rest refused (their recorded refusal
  re-checked, their attempt retained), and the refused ones re-driven forward by the retry loop
  `commit` runs (`commitAttempts`, shared through an `AttemptDriver`), or
  `CoordinatorPartialCommitError` on a hard failure; on a clean refusal, every participant refused
  and the failure thrown by its class. The phases read the write off a `WriteContext` — the action
  id, timestamp, reads and aged priority `commit` and `execute` used to read off their
  `Transaction` — so the slice fabricates no stamp. It also takes no pre-commit snapshots and runs no
  `restorePending` (an attempt never touches the live tracker, so a failed one leaves it as it was),
  no `getPendingActions` or `tracker.reset` (the head segment is dropped and folded through the
  handle), no stamp (a slice may run while a stamp is open on another coordinator over the same
  collections — the plugin's open SQL transaction — and the collection latch is what serialises
  them), and no expiry check. It requires `pendValidation: 'none'`, as the coordinator
  `commitBatchLegacy` builds is, since an entry has no statements for a member to re-execute. Its
  refresh rounds refresh the entry's participants only, never the coordinator's whole map, and each
  participant's refresh carries as its tail floor the highest revision a refusal of that participant
  confirmed is taken (`RetryBudget.tailFloor` in `packages/db-core/src/transaction/coordinator.ts`,
  the same floor `Collection.syncAttempts` passes), so a coordinator behind the rival is not the
  only machine asked. `packages/db-core/test/coordinator-entry-commit.spec.ts` pins it.

`packages/db-core/test/collection-segments.spec.ts` pins each of the head commit's rules.

#### The offline queue

`OfflineQueue` in `packages/db-core/src/offline/queue.ts` is the in-memory queue over the sealed segments above (docs/offline-sync.md §Draining), usable by a `Tree`/`Diary` application with no SQL. `OfflineQueue.enqueue` seals each given collection's open segment under one entry id (a collection with nothing staged is simply not part of the entry), writes the journal's entry record when a journal is given, and queues the entry, emitting its `queued` status before it resolves so the caller can attribute it to the commit it is in; a journal write that throws unseals every segment again (`Collection.unseal`) and fails the enqueue with nothing queued. The journal is one port, `IOfflineJournal` in `packages/db-core/src/offline/journal.ts`, which the queue writes through at every step of an entry's life and which speaks only the queue's vocabulary (docs/offline-sync.md §What is journaled): the entry record before the entry is admitted, the drive record — action id, retained attempts, committed collections — before each send and again after a partial commit or an identity renewal, and each terminal status before it is emitted. `OfflineQueue.restore` is the inverse, for a journal putting its records back after a restart: it holds the drain — the loop parks at the top of its next iteration, so no submission and no removal of the loop's is under way — registers the entry by its recorded sequence number, inserted ahead of anything queued since, and calls back per collection to insert the segment at that position (`Collection.restoreSealed`, whose replay returns the restored segment's own refusal rather than reporting it) or to say the collection already holds the recorded attempt committed (`Collection.holdsCommitted`), in which case nothing is re-staged. One drain loop per queue then commits the head entry — `Collection.commitHead` for an entry over one collection, `TransactionCoordinator.commitEntry` over several — with **at most one submission on the network at a time**, after asking the reachability gate (`ICohortReachability` in `packages/db-core/src/offline/reachability.ts`, asked with the header id and known log tail id, `Collection.knownLogTailId`, of each collection the head still has to commit; absent, the cohort is always reachable). A networked node's gate is `KeyNetworkCohortReachability` in `packages/db-p2p/src/network/cohort-reachability.ts`, exposed as `node.cohortReachability`: it judges each block's cohort as `findCluster` assembles it now, open when the cohort names another machine, and when it names only this node open only while the node is genuinely alone — no serving member the key network remembers is missing (`absentCohortMembers`), no configured bootstrap peer is still awaited (`awaitingBootstrapContact`), and no identify exchange is in flight on the node (`IdentifyProgress` in `packages/db-p2p/src/network/identify-progress.ts`, since a peer mid-identify is out of every cohort); an empty cohort or a lookup that throws is closed. Its `onChange` (optional on the port, always present on the node's gate) calls a listener, debounced (500 ms by default, `NodeOptions.cohortReachability`), after a connection opens or a peer is identified; a queue used without the Quereus plugin can take it as `wakeOn`, and the plugin routes it through its controller instead (below). The drain then applies each failure by its `classifyCommitFailure` class: a guard refusal, a validator rejection and an oversized write fail the entry; everything else keeps it queued behind one re-check timer the gate and the backoff share. Every submission also asks not to be committed by a lone node that knows it is not alone (`SyncOptions.refuseSoloCommit`, carried as `refuseSolo` on each request), unless the queue was built with `allowSoloCommit: true`: a coordinator whose cohort is only itself then refuses the pend as a `PromiseShortfallError` with `soloRefused` set while it knows of absent members, awaits a bootstrap peer or cannot route the write, so the entry waits for its cohort rather than settling on a write only this machine holds ([offline-sync.md §When to submit: the reachability gate](offline-sync.md#when-to-submit-the-reachability-gate)). Two rules are the queue's own. **One action id for the entry's whole life**, minted at enqueue and re-supplied on every re-drive with the attempts retained under it as `resume`, with one exception: a `torn-not-saved` outcome mints a fresh one, since a re-drive under the old id would find its own stranded log entry on every refresh and loop. **In doubt is sticky**: set the first time the queue's write-ahead wrapper (`OfflineQueue.recordAttempts`, now over `IOfflineJournal.driving`) has written the drive record for an attempt of the entry — the only moment before a send the queue is told about; a write that throws aborts the cycle with nothing sent, so it sets nothing — and cleared only by a terminal outcome or by `torn-not-saved` (except on an entry part of which has committed); an entry in doubt is neither discardable nor expirable. **A partial commit is finished, not rolled back** (`OfflineQueue.partiallyCommitted`): on `CoordinatorPartialCommitError` the entry reports `partially-committed` and stays at the head in doubt with the committed collections recorded on it (listed as `committedCollections` on `queued` and by `entries()`), each later submission drives only the collections still holding its segment under the same action id (a fresh one when the rest failed `torn-not-saved`), the remainder's commit settles it `committed` with one durability over every collection it wrote, and a permanent refusal fails it with `committedCollections` on `failed`. A failed entry's removal cascades through the collections' own refusals: its segments are dropped, each drop's replay reports the later entries it refuses through `onSealedRefused`, and the queue fails those in turn with `causedBy` naming the nearest earlier failing entry (`OfflineQueue.causeOf` says why nearest). The callback records and wakes only; the loop acts, so no latched method is ever called from under the collection latch. `packages/db-core/test/offline-queue.spec.ts` pins it, and `packages/db-p2p/test/offline-queue-mesh.spec.ts` pins the batched path an entry over several collections takes on a real two-member cohort; the rest is in [offline-sync.md §Draining](offline-sync.md#draining) and [§Partial commits](offline-sync.md#partial-commits).

**What a committed entry changed travels through a hook.** `HeadCommitOptions.onCommittedHead` (`packages/db-core/src/collection/struct.ts`) and, per collection, `EntryCommit.onCommittedHead` (`packages/db-core/src/transaction/entry-commit.ts`, threaded into each handle by `EntryParticipants.open` the way `resume` is) are called under the collection latch, once per head segment, with the segment's recorded `AlreadyAppliedTally` (`packages/db-core/src/collection/action.ts`; see *Conflict replay re-makes the uniqueness decision*, below) at the two places a head segment is dropped as committed: the handle's `fold` when the attempt committed, and `Collection.consumeHead` when the cycle's refresh found the entry's own log entry — so a re-drive that finds its earlier attempt landed reports it too, and the committed half of a partial commit is reported before `CoordinatorPartialCommitError` reaches the queue. A hook rather than a widened return type, because `commitHead`, `commitEntry`, the partial-commit error and `RefreshReport` would otherwise each have to carry tallies. A throw out of it is logged (`collection:committed-head-callback-threw`), never raised, since the commit is durable; a segment with no recorded tally is a defect, logged as `collection:committed-head-tally-missing` and answered with the zero tally. The queue keeps the tallies per collection on the entry (`Entry.applied`, in memory only) and folds them into `effect` on the `committed` status (`CommittedEffect` in `packages/db-core/src/offline/status.ts`, computed by `effectOf` in `packages/db-core/src/offline/entry.ts`): `already-applied` exactly when every collection the entry wrote reported a tally and the sums have `alreadyApplied > 0` and `applied === 0`, `applied` otherwise — an entry with no guarded-variant element included, and any entry one of whose collections has no tally: one a restore found already committed, or the committed half of a partial commit whose tally a restart lost, since that half may have changed rows and a wholly already-applied remainder must not speak for it.

The Quereus plugin layers offline mode on this queue ([offline-sync.md §Application interface](offline-sync.md#application-interface)). One controller per `Database`, `OfflineMode` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/offline-mode.ts` (`plugin.offline`), owns one `OfflineQueue` — writing through `OfflineJournal` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/offline-journal.ts` when `offline.journal` names a key-value store ([offline-sync.md §What is journaled](offline-sync.md#what-is-journaled)) — hands every tree the factory opens its refusal callback (`CollectionFactory.setSealedRefusedListener`), and translates the queue's statuses into table names under the transaction's `StampId()`, announcing a failed entry's tables to the `Database`'s watchers. It judges each queued transaction's outlook when the queue first reports it `queued` (`judgeTransaction` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/commit-outlook.ts`) — from the guards its sealed segments carry, the entries ahead of it, and the description of each collection that the collection's table publishes beside its offline policy (`TableOutlookSource`) — and holds it until the transaction settles, working out its dependencies and kind again after every status that changes the queue (`followCommit` for a commit, which reads only the transactions depending on it, and `followOutlooks` for anything else, same file) and announcing a change of kind as `outlook-changed`; an assured transaction that fails anyway is logged (`offline:assured-entry-failed`) and counted in the queue state's `assuredFailures`. The judgement also reads what the statements' write descriptions said: each vtab opts into Quereus's write scope (`wantWriteScope`) and records, after each arm's last stage, which staged elements carry a fresh value (`freshElementsOf` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/write-description.ts`), through `TransactionBridge.noteWriteFacts`, which keeps them with the transaction, truncates them on a savepoint rollback, and folds them into the entry's facts (`EntryFacts`) at commit — and, once per described statement, ahead of its staging, the decisions the statement made against other rows (`uncheckedOf` in the same file, through `TransactionBridge.noteWriteDescription`), from which the judgement lists the entry's `unchecked` and its `via: 'unchecked'` dependencies on the earlier entries whose writes those decisions read ([offline-sync.md §Dependencies between entries](offline-sync.md#dependencies-between-entries)). The facts are journaled in the entry record (`encodeFacts` in the same file) and handed back by the restore ahead of the restored transaction's judgement, so it is judged after a restart as it was before, a `row` read now matched by its table ([offline-sync.md §What is journaled](offline-sync.md#what-is-journaled)). `CommitOutlook()` runs the same judgement over an open transaction's open segments ([offline-sync.md §Predicting whether an entry will commit](offline-sync.md#predicting-whether-an-entry-will-commit)). The gate the queue asks is per transactor: `CollectionFactory.getCohortReachability` hands out one `LateBoundCohortReachability` (`packages/quereus-plugin-optimystic/src/optimystic-adapter/late-bound-reachability.ts`) per transactor key, standing in for the gate registered there — the node's `node.cohortReachability`, which `CollectionFactory.createNetworkTransactor` registers for the `network` transactor unless a test or host registered one first — and forwarding both `reachable` and `onChange` to whichever gate is registered now, so a table that took it early still asks and hears the registered one. Each vtab publishes its transactor's gate with its policy at the start of every full initialization (`OfflineMode.setTablePolicy`), and the controller subscribes once to each distinct gate's `onChange`: a wake first starts a restore pass when a journaled transaction is deferred, then calls `OfflineQueue.wake`. It is routed through the controller rather than handed to the queue as `wakeOn` because of that first step — while the queue is empty no drain iteration asks the gate, so nothing else would retry a deferred record when the cohort returns. `offline.allowSoloCommit` reaches the queue as `OfflineQueueOptions.allowSoloCommit`. A transaction's acknowledgement is fixed when it begins (`TransactionState.acknowledgement`, set in `TransactionBridge.beginTransaction` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`), and at commit `TransactionBridge.offlineRoute` picks the route: a locally acknowledged transaction is sealed into one entry (`TransactionBridge.sealIntoQueue`, then `OfflineMode.enqueue`) and its commit returns, a network-acknowledged one made while entries are queued is sealed behind them and its commit waits for its own outcome (`TransactionBridge.awaitQueuedCommit`), and every other commit takes the ordinary path. The drain commits what was sealed, so the bridge's single-writer state is never touched by it. After a restart `plugin.hydrate` puts the journaled entries back through `OfflineQueue.restore` (`OfflineMode.restore`, run by `OfflineRestore` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/offline-restore.ts`), where a record whose table cannot be reached is deferred and retried on the table's next initialization or refresh and from the queue's reachability gate ([offline-sync.md §Restore after a restart](offline-sync.md#restore-after-a-restart)). Reads layer on it too: in offline mode a live read of a `'queue'` table whose refresh cannot reach the cohort is served from this machine's own view — `refreshLive` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`, the one site every live refresh of the vtab goes through, absorbing only the failures `isCohortUnreachableRead` accepts and skipping the refresh while the transactor's reachability gate (`CollectionFactory.getCohortReachability`), the gate the queue asks, says the cohort is unreachable ([offline-sync.md §Reads in offline mode](offline-sync.md#reads-in-offline-mode)).

**The drain changes a tree beneath its readers.** The vtab's write path and the drain share one `Collection` per tree, and reads are not latched (`concurrencyMode = 'reentrant-reads'`, below), so an insert's point reads and unique probe run while a head commit folds its outcome into the read cache and replays what is still staged, under fresh ids for every block the staged actions insert. Each such change moves the tree's path version through the collection's `onViewChanged`; a point read, a range read as one value (the probe's) and a range scan's setup read again when it moves, and a scan that has already yielded keeps its throw-on-change contract ([packages/db-core/docs/btree.md §Reads under a concurrent change](../packages/db-core/docs/btree.md#reads-under-a-concurrent-change)). Before that, an offline insert into a table with a unique column failed with `Missing block` or `Path is invalid due to mutation of the tree` whenever the drain advanced a microtask at a time — as it does over a transactor and journal that settle without waiting on a disk — pinned by `packages/quereus-plugin-optimystic/test/offline-insert-during-drain.spec.ts` and, at the tree, by `packages/db-core/test/tree-point-read-under-mutation.spec.ts`.

#### A block re-read after a refresh can be answered too old, and is never remembered

The trap the replay-ordering rule above closes — the read cache refilled with old content that no
log entry will ever clear again — has a second door, and this one needs no replay and no pending
work. A refresh that walks a log entry drops the blocks the entry names from the collection's read
cache, so the next read of each goes back to storage pinned at the adopted revision. Nothing
guarantees the machine that answers has caught up: a coordinator serving its own copy inside the
lazy read-repair window (see
[transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)) returns the
block as it was, honestly labelled with a `materialized` revision below the one the entry committed
at. The cache used to keep that answer — permanently, because the entry that would have cleared it
had just been consumed, the cache has no expiry, and every later refresh correctly stops after one
request when the log has not moved. Seen downstream as a reader polling four times a second and
returning the old row for 45 s, more than 30 s after its own disk had been repaired.

The reader already holds both numbers it needs to notice. The walked entry says *revision r changed
block X* (every block an action changes is committed at that action's revision), and the answer
says what revision its content is (`servedRevision` in
`packages/db-core/src/transactor/transactor-source.ts`). `BlockFloors`
(`packages/db-core/src/transactor/block-floors.ts`) keeps, per block, the revision and action id of
the newest walked entry naming it — the block's **floor** — raised by `raiseFloors` in
`packages/db-core/src/collection/collection.ts`, beside the cache clear. `TransactorSource.tryGet`
weighs every served block against the floor that applies to its read: a floor applies to an unpinned
read and to one pinned at or above it, never to a view pinned below it, which asked for older content
and gets it exactly as before. An answer under its floor is a **below-floor answer**, and four things
are true of it:

- **It is returned, not refused.** A log entry is not proof its blocks landed: a refused write can
  leave its entry in the log while the blocks it names never take that revision on any machine
  (ticket `bug-a-refused-write-can-leave-its-log-entry-behind`). For such an entry the below-floor
  content is the *correct* content and no machine can ever meet the floor, so a throw would make the
  block unreadable — and therefore unwritable — through every handle that refreshed past the entry.
  The accepted-tradeoff `NOTE:` at `mayRetain` in
  `packages/db-core/src/transactor/transactor-source.ts` records this with its revisit condition.
- **It is never remembered.** The source describes each block it returns (`describeServed`: the
  revision its content is, and whether it may be kept), and for a below-floor answer `CacheSource.tryGet`
  hands the block through without caching it (`handThrough` in
  `packages/db-core/src/transform/cache-source.ts`), so the next read asks storage again and sees it
  the moment it catches up. The description is keyed by the block **object**, not its id: the cache
  reads it after an `await`, and with two reads of one block in flight a by-id record would pair one
  answer's content with the other's revision and verdict. The `Tracker` has to cooperate: it memoizes *source block + staged ops*
  and stamps the memo with the cache generation read **after** the load, so no bump the cache makes
  while handing an answer through can stop that memo being served. It therefore memoizes only over a
  base its source `retains` (`sourceRetains` in `packages/db-core/src/transform/tracker.ts`).
- **It stays describable to a write staged over it.** The cache keeps the last handed-through answer
  for `peek` and `getCachedRevision` alone — never for a read. Without that, a block updated over a
  below-floor base would go undeclared at commit, and the storage-side guard that refuses a transform
  whose declared base is not the one the member holds (`internalCommit` in
  `packages/db-p2p/src/storage/storage-repo.ts`) would abstain: edits computed against the old
  content applied over the newer content silently, where declaring the revision actually served gets
  a loud refusal and a retry.
- **It is reported**, as `collection:block-below-floor` (fields in
  [debugging.md](debugging.md#did-a-re-read-come-back-older-than-the-log-says)), which is the only
  trace it leaves. `BlockFloors` also counts below-floor answers for the life of the handle, and
  `Collection.belowFloorAnswerCount` exposes the count, for a reader that must not act on such an
  answer (the blob readers, [blobs.md §Registering references](blobs.md#registering-references)).

**An open floors what its log tail names.** An open walks no entries, but it has read the log tail
block, and each action entry there names the blocks that action changed at its revision.
`Collection.floorTailEntries` in `packages/db-core/src/collection/collection.ts` raises a floor for
each, as the walk raises one for each entry it walks. Without it, a handle opened over a repo whose
copy of such a block was older than its own log tail read the block as it was before the commit, with
nothing to say otherwise. Two ways to get there: a coordinator that missed the commit, and a node
whose crash kept a commit's log tail and lost its other blocks inside the store's durability window,
whose first read of a held block after the restart is answered from that copy while the consult runs
behind it. The second was seen as a table row whose index entry was missing after an offline-queue
restore (`packages/quereus-plugin-optimystic/test/offline-restore.spec.ts`). With the floor, the
coordinator consults its cohort before answering (see *The asker's floor rides out on the request*
under Key Invariants) and the transactor re-asks another machine for an answer still below it. Only
the tail block: it holds the newest commits, which are the ones a durability window can tear.

One `BlockFloors` is shared by every read source the handle builds, the way the
`ReadDependencyCollector` is: a pinned read view created right after a refresh would otherwise fetch
the changed block through a source that knows no floor.

**A floor, once raised, stands for the life of the handle; an answer that meets it does not remove
it.** "An answer met the floor" is not "the cache now holds that answer": the cache drops an answer
that was overtaken while in flight (`stillWanted`, below) and evicts kept content under pressure, and
either way the next read goes back to storage, where nothing says the same machine answers twice. An
earlier form dropped a floor on the first answer that met it, to keep the map small, and that
re-opened the defect: a too-old answer, then a current one the cache dropped as overtaken (but which
removed the floor), then a too-old one judged against nothing — kept, and served after storage had
caught up (pinned in `packages/db-core/test/refresh-below-floor.spec.ts`). A standing floor is always
true of a correct answer, costs one map lookup per fetched block, and bounds the map by the distinct
blocks walked entries named — the bound `CacheSource`'s `generations` map already pays (`NOTE:` on
`BlockFloors`). The one exception is a refresh that adopts another lineage, which drops every floor
with the read cache (`BlockFloors.clear`; see [The revision context is monotonic](#the-revision-context-is-monotonic)): a floor
raised under a history the network does not hold is no bound on the one it does.

**The forgetting and the adopting are one synchronous step.** Floors apply at or above their own
revision, so they say nothing about a read made at the revision the handle is *leaving* — and reads
are not latched, so one can run while a refresh is under way. The refresh used to forget each changed
block as it walked the log, then `await` the invalidation read, and only then adopt the new revision.
A read landing in that gap re-fetched the just-forgotten block at the old revision — correctly old,
under no floor — the cache kept it, and the advance that followed turned it into old content nothing
would ever clear. No lagging machine is needed for that; storage can be perfectly current.
`forgetAndAdopt` in `packages/db-core/src/collection/collection.ts` now drops the changed blocks,
raises their floors and adopts the revision with no `await` between them, so a concurrent read
either lands before all three and is forgotten with the rest, or lands after and is judged at the
adopted revision (`TransactorSource.tryGet` reads its context when the answer *arrives*, not when it
was asked for). Keep it await-free.

**A miss is validated again when its answer lands.** Reads are not serialized — the SQL layer runs
reentrant scans over one handle — so two can miss on one block at once, and a refresh or a commit can
touch the block while a read of it is in flight. Floors judge an answer only against walked log
entries, so the cache covers the rest (`stillWanted` in
`packages/db-core/src/transform/cache-source.ts`): if anything happened to the id while the read was
in flight — a concurrent load, a refresh's clear, a commit folded in, all of which move its
generation — the answer is kept only to *replace strictly older content*, and is otherwise handed to
its reader and dropped. That closes two races floors cannot see: an answer requested before a
refresh cleared the block used to land after the clear and outlive it, and one requested before the
handle's own commit folded in used to overwrite the folded content with the older block.

**The floor also rides out on the read, so another machine gets asked.** `TransactorSource.tryGet`
puts the floor that applies to the read on the request it makes (`BlockGets.floors`, a per-block
minimum revision), and `NetworkTransactor.get` treats an answer below it as *not answered* — earning
the same single second-chance round against a different coordinator that `unavailable` and
`unconfirmedAheadRev` earn, with the merge broken toward the newer content so the stale first answer
cannot beat the fresh one its own retry fetched (see the currency bullet below). So the reader that
picked itself as coordinator and served its own copy inside the read-repair window now asks the
cohort member one hop away that holds the revision, and returns the new content on the first read
after the refresh rather than the next one. The floor also goes out on the wire:
`NetworkTransactor.get` forwards to each downstream `IRepo.get` the floors of that batch's blocks
alone, and leaves the field off a batch none of whose blocks has one, so an unfloored read goes out
exactly as before. A coordinator on a build that predates the field ignores it and answers as it
always did — no version gate is needed, because `TransactorSource` judges the merged answer either
way, which is also why an `ITransactor` that ignores the field stays correct. A coordinator that does
read the field treats a floor above its own copy as a reason to consult its cohort at once, inside
its read-repair window, and remembers the floor it consulted under (see *The asker's floor rides out
on the request* under Key Invariants, and
[transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)). So a lagging
coordinator asked with the floor repairs its own copy at the moment of the read, instead of when its
window expires, and answers with the revision the asker was told about.

**A refresh that follows a refused write puts a floor on its read of the log tail.** A write refused
because a newer revision exists is told which one (`StaleFailure.staleAt`, see *The revision a writer
lost to travels as data* under Key Invariants), and every commit touches the log tail block — its
entry is appended there, and a roll-over rewrites the old tail's `nextId` — so the tail block a
header names at collection revision `R` is materialized at exactly `R`, and a tail answered below the
refused revision is provably not the current one. `Collection.syncAttempts` therefore hands
`staleAt.rev` to the refresh it runs before the next attempt, and `Collection.readLogEnds` puts it on
whichever request reads the tail (the batched header-and-tail read, or `readLogTail` when the header
names a different tail). Without it, a coordinator behind the rival answered the tail at the revision
the writer already held, the refresh moved nowhere, and the write ended in `SyncRevisionStalledError`
with the revision it needed one hop away. Three choices keep it narrow:

- **The header carries none.** It is rewritten only when the tail rolls over or the collection
  changes it itself (a tree's root moving), so its revision says nothing about the collection's.
- **It lasts one refresh.** It is never raised into the handle's `BlockFloors`: a standing floor on the
  tail id the handle remembers would be wrong once that tail fills, since a filled tail's last revision
  is the roll-over's, below the floor, and every later read of it — the chain walk, the invalidation
  walk — would be judged too old, never cached and re-asked of a second coordinator for the life of the
  handle. (A roll-over between the held and the refused revision costs one wasted retry round on the
  old tail before the header names the new one; see the `NOTE:` in `readLogEnds`.)
- **It changes nothing when no machine can meet it.** The refresh adopts what the tail says, the
  stall check ends the write as before, and the refresh logs `collection:tail-below-floor`, which
  separates "no reachable machine held the confirmed revision" from "it was never asked for" (see
  [debugging.md](debugging.md#the-write-paths-report-of-the-same-failure)).

A reader's `update()` and a refresh that follows no refusal carry no tail floor.
`TransactionCoordinator.commit`'s refresh between attempts passes each participant its own: the
highest revision a refusal of THAT collection confirmed, kept per participant by the retry loop
(`RetryBudget.tailFloor` in `packages/db-core/src/transaction/coordinator.ts`) and handed to
`Collection.refreshInFlight`, so a registered collection that is not a participant, and a
participant none of whose refusals carried a number, read their tail unfloored as before. A tail
floor helps a client that is merely *behind*; on a forked lineage the refused revision exists on the
rival's history, and the refresh that reaches it reports `collection:lineage-divergence` (backlog
`feat-replay-mode-collections-merge-divergent-histories`) — in one round now, instead of never.

What this deliberately does not do. When *every* reachable coordinator is below the floor the old
content is still *returned* — the highest revision anyone served, unflagged. How long that lasts
depends on why they are all behind: a coordinator merely lagging its cohort is repaired by the floored
read itself, since the floor makes it consult past its window (see *The asker's floor rides out on
the request* under Key Invariants), so the old content outlasts one read only when no reachable cohort
member can corroborate the revision — a partition, or a log entry whose blocks never landed, which
sets a floor no machine can ever meet, and there the below-floor content is the *correct* content
(the accepted-tradeoff `NOTE:` at `mayRetain`). At open it floors only the blocks named by the log tail
block's entries, not those of older log blocks, and it sets no floor for the blocks an invalidation
entry reverts. A write staged over a too-old read keeps the revision it was really
computed against: once storage catches up, the base under the staged edits is re-judged as moved and
the edits are re-staged before they are pended, never re-described at the newer revision (see
[Staged Edits Keep Their Base](#staged-edits-keep-their-base); the storage side of the same defect
is closed by the pend carrying that base and storage keeping it with the record — see the invariant
*An update-only transform is applied only to the base its author read* under Key Invariants).
While a floor is unmet every read of its block costs a transactor request rather than a memory hit,
and now a second coordinator round with it; the tripwire `NOTE:` at `mayRetain` names the remedy if
that ever shows up.

#### Conflict replay re-makes the uniqueness decision (entry guards)

The replay described above is also where a concurrent duplicate-key INSERT is
refused. The SQL layer enforces primary-key uniqueness by a pre-stage probe against
its own snapshot, so two concurrent writers both probe clear; without more, the
loser's conflict replay would re-run its staged upsert over the winner's committed
row (silent last-writer-wins, with the *loser's* row surviving). A staged tree entry
therefore carries an optional serialized guard stating the statement's intent —
`TreeEntryGuard` in `packages/db-core/src/collections/tree/struct.ts`: `absent`
(INSERT under every conflict disposition — a present key throws `TreeKeyTakenError`),
`keepExisting` (skip silently if the key is present; no SQL statement stages it any
more, see the `unchanged` paragraph below), `absentRange` (secondary-UNIQUE — no entry OTHER than this
entry's own key may occupy a key *range*; a foreign hit throws `TreeRangeTakenError`,
a subclass of `TreeKeyTakenError`), `unchanged` (the lost-update check, below), and the
three already-applied variants `absentOrEqual`, `unchangedOrEqual` and `unchangedOrAbsent`
(after the `unchanged` paragraphs). The
`replace` handler (`buildInit` in
`packages/db-core/src/collections/tree/tree.ts`) enforces the guard on **every** run —
initial staging and every conflict replay — so the decision is always re-made against
the newest adopted committed state. The throw is not a `StaleFailure`, so neither
`Collection.sync`'s retry loop nor `TransactionCoordinator.commit`'s stale-loss
re-drive absorbs it; it surfaces out of the losing commit, where the Quereus bridge
maps it to the ordinary `UNIQUE constraint failed: <table>.<col>` message
(`mapCommitRefusal` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`)
and raises it as the engine's own `ConstraintError` (code 19, `StatusCode.CONSTRAINT`), so a
refused concurrent insert differs from a sequential duplicate in nothing a client can observe;
the structured refusal stays reachable through `cause`. A key the winner *deleted* replays as absent and is legitimately reusable.

`absentRange` is what extends this to a UNIQUE column with no structural backing.
Optimystic keys a secondary index tree as `frame(indexValue) ‖ frame(primaryKey)`, so
two rows sharing a unique value under different primary keys occupy *different* tree
keys inside one framed-value prefix — an exact-key `absent` guard cannot see the
collision. The vtab attaches an `absentRange` guard (claiming the whole value prefix
range, minus the entry's own key) to a row's entry in each UNIQUE-enforcing index tree
that binds the row (`OptimysticVirtualTable.guardedUniqueIndexes`
→ `IndexManager.uniquePrefixGuard`; the same range `findByIndexIn` seeks, shared via
`indexValueRange`). The bridge registers a per-index message so the refusal names the
violated constraint's *columns*, not the PK — for a commit-time refusal and for the
rarer staging-time one (the guard also runs at initial staging, and on a mesh the
tracker it scans can fetch a rival's commit the pre-stage probe's view had not; the
vtab's DML catch maps that through the same `mapCommitRefusal`, and the statement-level
savepoint discards what the statement staged before it). Because a UNIQUE-constrained table is
backed by at least two collections (main table + index tree) and the refusal lives in
the index tree, a legacy commit with several trees to push pends **all** of them
before committing **any**, through a per-commit coordinator over exactly those trees
(`commitBatchLegacy` in
`packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`), so the
refusal — at pend, or in the replay the refresh between attempts runs — arrives while
nothing of the loser's is durable and the whole transaction rolls back cleanly. Session
(coordinator) mode pends the same way. What remains in both is the commit-phase
residual (`CoordinatorPartialCommitError`, see
[transactions.md](transactions.md)); the per-tree sweep, with its pre-flight refresh
and its `PartialCommitError`, is now only the fallback for trees that cannot share one
batch. IGNORE- and REPLACE-resolved constraints are
guarded too and *refuse* a concurrent duplicate rather than honouring their
disposition: the rival's row lives in the main collection, which an index tree's replay
can neither skip around nor evict, so an unguarded entry would silently commit two rows
under one unique value. An application-level retry then honours the disposition
sequentially — but only because every write path that stages a guarded entry first runs
the vtab's pre-stage probe (`resolveSecondaryUniqueDecision`: the fresh INSERT, the
INSERT whose primary key collides and resolves REPLACE, and UPDATE), which settles every
collision the writer's own snapshot can see before the guard ever runs. A write path
added without that probe is broken, not merely conservative: the guard refuses a
visible collision the probe should have resolved (evicting under REPLACE, swallowing
under IGNORE), and the retry re-refuses forever.

The fourth kind, `unchanged`, is the first that asserts something must still *be* at the key rather than that nothing may be there — the optimistic-concurrency (lost-update) check. The entry at the key must be present AND structurally equal to the image the staged write read, carried in the guard's `expected` field and compared by `structuralEquals` in `packages/db-core/src/utility/structural-equals.ts` (object key order ignored, `Uint8Array` leaves compared by bytes, an `undefined`-valued property treated as absent — so a guard that crossed an encoding boundary still matches an entry that did not). It is one of the two kinds a **delete** element may carry (`unchangedOrAbsent`, below, is the other): every other kind asserts that nothing is present, which would make a delete a no-op by construction, so the handler rejects them there with `TreeDeleteGuardKindError` — a malformed-action error, deliberately outside the `TreeGuardRefusedError` hierarchy, since "a rival won, retry sequentially" does not describe a caller bug — instead of ignoring them the way it used to ignore every guard on a delete. The mirror check on an upsert rejects the delete-only `unchangedOrAbsent` with `TreeUpsertGuardKindError`. A mismatch throws `TreeEntryChangedError`, which deliberately does **not** subclass `TreeKeyTakenError` — a lost update is not a uniqueness violation, and the bridge's `UNIQUE constraint failed` mapping would misreport it as one. Both extend `TreeGuardRefusedError`, which is where the contract every guard refusal obeys is written down once: it discards the whole action's staged writes, it is not a `StaleFailure`, and it is never downgraded to a retryable condition.

A guard is plain serialized data that rides in the log beside its action, and the live transport for that log is **JSON** in both directions (`JSON.stringify` in `packages/db-p2p/src/protocol-client.ts`, `JSON.parse` in `packages/db-p2p/src/repo/service.ts`) — not a richer codec. Two consequences the comparison is built around. First, an empty tuple slot comes back as `null` rather than `undefined`, so the handler reads both the entry slot and the guard slot by truthiness; a strict `!== undefined` test would have upserted `null` over a row, or read `.kind` off `null` mid-replay. Second, a guard's `expected` must be a value JSON preserves: a genuinely byte-shaped entry would deserialize as an index-keyed object, which `structuralEquals` reports (correctly) as different, and the guard would then refuse an honest write forever. No entry type is byte-shaped today — the plugin base64-encodes BLOB columns under the `json` encoding, and the `msgpack` encoding that would produce raw bytes throws `not yet implemented` — but a byte-shaped entry type introduced later needs a transport-stable encoding for `expected` before the guard can be trusted over the wire.

**An absent entry counts as changed** for `unchanged`, on upserts and deletes alike. The staged effect was computed from an image that no longer exists, so re-applying it is never right: an upsert would resurrect a row a rival deleted, and a delete would be the second of two racing deletes. Refusing both is the optimistic-concurrency answer — the writer read a row that is now gone — and an application-level retry then affects zero rows sequentially. `expected` holds a full copy of the entry rather than a digest, so it round-trips through the log under the same encoding entries already use and no digest scheme has to be invented or versioned; the cost is roughly double the row bytes on every guarded log entry, noted at the type for whenever log volume becomes the binding constraint.

**Three variants accept a change a rival already made** (`TreeAlreadyAppliedGuard` in `packages/db-core/src/collections/tree/struct.ts`; the design is [offline-sync.md §Guards that make idempotent writes assured](offline-sync.md#guards-that-make-idempotent-writes-assured)), for the offline queue's rebase of a queued entry: two machines marking one task done, or deleting one row, both intended the final state the second one finds. Each has the outcome its base kind lacks — the element is *skipped as already applied* — beside writing and refusing. `absentOrEqual` (upsert) writes when the key is absent, skips when the present entry is structurally equal to the element's own entry, and otherwise refuses with `TreeKeyTakenError`. `unchangedOrEqual` (upsert, with `expected`) writes when the present entry equals `expected`, skips when it equals the element's own entry — checked second, so a no-op update whose `expected` equals its entry writes — and refuses with `TreeEntryChangedError` on an absent or any other entry; absent is still changed for every upsert kind. `unchangedOrAbsent` (delete, with `expected`) deletes when the present entry equals `expected`, skips when the key is absent, and refuses with `TreeEntryChangedError` on any other entry. The post-image an upsert variant compares against is the element's own entry, not a second copy on the guard, so the guard stays the size its base kind is; a kind on the wrong element is malformed, as above. The handler reports what it accepted as an `AlreadyAppliedTally` (`packages/db-core/src/collection/action.ts`): for each element carrying one of the three kinds, `alreadyApplied` when it was skipped and `applied` when it was written or deleted; and `applied` for each element written under `absent` or `unchanged`, the exact-key base kinds that write whenever they do not refuse and that the SQL layer stages on every main-table element, so an entry of a plain insert beside an already-applied update tallies as `applied`, which is what a host reading `already-applied` as "none of my changes landed" needs. Elements with no guard, `keepExisting` or `absentRange` are not counted — a `keepExisting` skip says nothing about equality, and the other two are the shapes an index tree's entries take, whose writes under an already-applied entry restate what the rival's row already implies and must not make the entry read as `applied`. `Collection.stageInto` sums the handlers' tallies; `Collection.actInternal` records the sum on the open segment's unit for the action and `SegmentList.seal` sums the units' onto the segment it seals, and `Collection.replayActions` and `Collection.buildHeadTracker` record the sum on the sealed segment they staged (`SealedSegment.applied`, set directly, no version bump), which is how the queue hears it (*The offline queue*, above). A whole-collection `sync` discards the open segment's tally.

**Which guard each statement carries.** Every main-table element a statement stages carries a guard, chosen at staging from the statement's write description (`TableWrite`, which Quereus hands the vtab on `UpdateArgs.writeScope`) and the table's tags. The gates are pure over the description and the arm — `insertAcceptsEqualRow` and `rewriteAcceptsEqualRow` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/write-description.ts` — and the image an `expected` field carries comes from `requirePreWriteRow`, from the INSERT arm's pre-stage probe, or from the secondary-UNIQUE collision and primary-key displacement probes, each of which hands back the stored entry beside the decoded row; the guard carries the entry AS READ, never a re-encoding (`unchanged` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`). Site by site, in `update()` of the same file:

| Statement (site) | Guard | The already-applied variant instead when… |
|---|---|---|
| INSERT whose probe found the key clear (`insertGuard`) | `absent` | the description's disposition says a present row is not an error — `or ignore`, `or replace`, `on conflict do nothing` with no target or targeting the primary-key columns — or the table is tagged `"optimystic.content_key" = true`: `absentOrEqual`. A plain `insert` keeps `absent`. |
| INSERT OR REPLACE over an occupied key, and a same-key UPDATE (`rewriteGuard`) | `unchanged` on the pre-write entry | the description is of that arm and `selfIndependent` (no `set n = n + 1`, nothing read from other rows): `unchangedOrEqual`. The upsert `DO UPDATE` arm receives the INSERT's description and keeps `unchanged`. |
| DELETE, and each secondary-UNIQUE eviction's delete (`applyUniqueEvictions`) | `unchangedOrAbsent` on the pre-write entry | always; no description is needed, so a cascade child delete carries it too. |
| primary-key move, delete half | `unchanged` on the row it leaves | never: accepting the absent delete half while still inserting the new row would create a row the sequential execution never would. |
| primary-key move, insert half | `absent` at a clear key, `unchanged` on the displaced entry under REPLACE | never. |

Index trees are untouched: an index entry carries no `unchanged` guard and a UNIQUE index entry's `absentRange` is unchanged; under an already-applied entry the index segments replay as no-ops of their own accord (the delete of the old entry finds nothing, the insert of the new one finds an equal entry, and `absentRange` excludes the entry's own key, where the rival's identical entry sits). The `optimystic.content_key` tag says the primary key is a deterministic function of the row's other columns (a blob store keyed by hash), so two machines inserting the same content insert the same row; it is read `=== true` at staging time, as `optimystic.single_writer` is, and the variant still compares the whole row, so an equal key under different content refuses as a plain insert would. The gates are a property of the statement, not of offline mode: session mode stages through the same `update()`, and an online transaction's racing identical write — two deletes of one row — commits instead of refusing, the second's delete skipped as already applied (the DELETE-vs-DELETE case of `packages/quereus-plugin-optimystic/test/concurrent-row-change-refusal.spec.ts`, and the delete-vs-delete arm of the racing oracle in `packages/quereus-plugin-optimystic/test/two-node-index-mutation-sweep.spec.ts`). The acceptance can also be met at INITIAL staging on a mesh, where the tracker the guard scans fetched a rival's commit the pre-stage probe's view had not: a DELETE whose row that commit removed is skipped, and the statement still reports the row and runs the engine's post-delete steps (foreign-key actions, change events), the same over-report commit-time replay makes, acceptable since the final state is the statement's intent (the accepted-tradeoff note beside the DML catch in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`). A cascade's child delete carries `unchangedOrAbsent` as any delete does, so racing parent deletes under `on delete cascade` both commit. A row the source scan yielded and an earlier row's self-referencing cascade then removed answers with no row, as on a memory table (`removedEarlierInTransaction` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`); any other miss still fails with `could not find the pre-write row`, since a transient read miss answered as "not found" would lose the delete silently. A cascade's child update has no write description, so it carries plain `unchanged`, and racing parent deletes under `on delete set null` refuse the second writer with `ConcurrentModificationError` naming the child row, even though the rival wrote an equal row; a sequential retry then affects no rows. So a racing same-row UPDATE or DELETE whose rival made a DIFFERENT change **refuses the loser** at commit rather than resolving last-writer-wins. Last-writer-wins cannot be made index-coherent: the loser's index delta was computed against a row the collection no longer holds, and no commit mode replays across collections, so re-applying the main-table action would leave that delta beside the rival's row (an entry no row implies, or a deleted row resurrected). Under concurrency a conflict disposition — `or ignore`, `or replace`, `on conflict … do nothing` — resolves to refusal too whenever the rival's row DIFFERS: an INSERT at a key its probe found clear is guarded `absent` or `absentOrEqual` whatever its disposition, never `keepExisting`, because `keepExisting` would skip only the main-table entry while the statement's index entries replayed beside the rival's row, and an unguarded REPLACE would displace the rival without the index deletes a sequential REPLACE stages; only a rival's EQUAL row is accepted, and only under the dispositions the table above names. The sequential retry, whose probe then sees the rival's row, honours the disposition. Index trees carry no `unchanged` guard: an index entry is keyed `indexKey ‖ pk`, so a stale delta can only be *prevented* by refusing the main-table action it was derived from, never repaired from inside the index tree. The bridge renders a `TreeEntryChangedError` from the main collection through the renderer the vtab registers (`registerEntryChangedRenderer` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`) as `concurrent modification: another writer changed or removed the row in <table> at primary key (…)`, the framed key decoded back to the row's logical values by `decodePrimaryKey` in `packages/quereus-plugin-optimystic/src/schema/row-codec.ts` — raised as `ConcurrentModificationError` (`packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`), a `QuereusError` with `StatusCode.BUSY` and the refusal in `cause`. It is deliberately **not** a `ConstraintError`: no integrity rule was violated, and the engine rewraps a `ConstraintError` under `or fail` / `or rollback` into keeping the statement's prior rows, which is wrong for a lost update. `BUSY` is the code the engine's own memory table raises for the same optimistic-concurrency loss, so a caller can classify by class or by code. Both mapped types extend `QuereusError`, which is what makes the vtab's DML catch rethrow a mapped refusal verbatim rather than wrap it a second time. Within one transaction a later statement's guard expects the earlier statement's *staged* entry, which is what the pre-write read returns and what replay, re-running the actions in order, has put there; a chain such as `insert; update; delete` therefore never refuses itself. A live read inside the doomed transaction refreshes the tree and so replays the staged action too, and can surface the same refusal early, wrapped as `Query failed: …` rather than mapped — the shape the "a live read inside a doomed transaction" note in `packages/quereus-plugin-optimystic/src/optimystic-module.ts` already accepted for the insert guard, pinned by `packages/quereus-plugin-optimystic/test/external-commit-visibility-after-rollback.spec.ts`.

Regression suites:
`packages/db-core/test/tree-guard.spec.ts` (every guard kind over raw trees),
`packages/db-core/test/structural-equals.spec.ts` (the `unchanged` comparison itself),
`packages/quereus-plugin-optimystic/test/concurrent-insert-refusal.spec.ts`
(PK, two `Database` handles, legacy + session),
`packages/quereus-plugin-optimystic/test/concurrent-secondary-unique-refusal.spec.ts`
(secondary UNIQUE, same shape),
`packages/quereus-plugin-optimystic/test/concurrent-row-change-refusal.spec.ts`
(every `unchanged` arm, same shape, plus the sequential retry after each refusal) and
`packages/quereus-plugin-optimystic/test/two-node-index-mutation-sweep.spec.ts`
(the racing groups on a two-node mesh, closing on the two-way index check).

One consequence for rollback: the refusal happens *after* the loser's refresh adopted
the rival's committed revision, so the pre-transaction snapshot its rollback restores
was captured on an older committed boundary. `Collection.restorePending`
(`packages/db-core/src/collection/collection.ts`) detects the moved boundary and, for
a snapshot with an empty pending queue and nothing sealed, resets the tracker empty instead of
reinstalling the snapshot's transforms — restoring them verbatim would shadow the
now-committed blocks with stale structure (an invented collection's pre-commit
header/root making the whole tree read empty being the observed case). With a sealed
segment in place it replays instead, which a reset would have dropped (see
[Staged actions are segments](#staged-actions-are-segments)).

#### Blob reference trees and the scope registry carry no guards

A reference tree's elements and the scope registry's are unguarded (`blobReferenceAction` in
`packages/db-core/src/blob/reference-tree.ts`, `blobScopeAction` in
`packages/db-core/src/blob/scope-registry.ts`), and replaying them is idempotent: an add or a
registration upserts a key whose value is a fixed function of the key, and a removal deletes a fixed
key, which does nothing when the key is absent. So conflict replay and the offline queue's replay of a
sealed segment, which re-run them over newer committed state, leave the state each change describes,
and two machines registering one scope both commit one entry. Being unguarded, they are not counted in
the already-applied tally (`countsWrite` in `packages/db-core/src/collections/tree/tree.ts`), which is
what is wanted: a reference entry restates what its row implies, the row carries the guard that decides
the race, and an entry with a registration a rival already made beside reference entries that landed
must not read `already-applied`. See
[docs/blobs.md §Registering references](blobs.md#registering-references).

#### Committed reads are pinned, not shared-cache

`queryCommitted()` (the `committed.<Table>` / `_readCommitted` path) does **not** run
through the shared pipeline above. It routes **every** committed read through
`Tree.readView` — including a tree with nothing staged this transaction, which reads
its own current state through a pinned view rather than through the live tree.
`Tree.readView` → `Collection.createReadTracker` builds a private read stack per view: a fresh
`Tracker` seeded with the pre-transaction transforms, over a **private**
`CacheSource` (seeded by cloning the shared cache's current entries), over a
**private** `TransactorSource` whose action context is deep-copy **frozen** at the
boundary the snapshot was captured on (see the third bullet below; a snapshot with no
recorded boundary falls back to view-creation time). Because the transactor materializes at `context.rev`
(`BlockStorage.getBlock` resolves the highest committed rev ≤ the requested one), a
committed scan returns one point-in-time answer even when a commit folds into — or a
live read's `update()` clears — the live collection's shared cache mid-scan. The
regression anchors are `packages/db-core/test/read-view-pinned.spec.ts` and the
one-statement live+committed interleave in
`packages/quereus-plugin-optimystic/test/committed-read-interleave.spec.ts` (which,
pre-pinning, crashed with `Missing block` mid-scan). A pinned view records no read
dependencies by default (`ReadViewOptions.recordReads`), so a committed scan cannot
fail a concurrent writer's commit validation; deferred-constraint safety instead
rests on validator peers re-executing the recorded statements.

Three further properties hold for that path:

- **A committed read registers no connection.** `OptimysticModule.connect` with
  `_readCommitted: true` resolves the shared table — initializing it on first touch,
  and only *provisionally* (read-only: no schema write, no bridge registration, no
  change subscription) while a writer transaction is open, see
  `OptimysticVirtualTable.initializeForCommittedRead` —
  but skips `ensureConnectionRegistered()`, and the returned `OptimysticCommittedTable`
  wrapper refuses `createConnection()` and reports no `getConnection()`. So a committed
  read never appears in the engine's connection registry and never receives the
  writer's begin/commit/rollback/savepoint broadcasts — the connection class backing
  this vtab drives the *shared* `TransactionBridge`, so an enlisted committed view
  would drive the writer's transaction.
- **All of a scan's views are pinned in one synchronous block.** `runQuery` parses the
  access strategy first (pure string parsing), then builds the main-tree view and — for
  an index-driven plan — the index-tree view with no `await` between them. Splitting
  them across an await let a commit land in between, so an index-driven plan and a full
  scan of the same nominal snapshot could disagree.
- **A dirty tree's view pins to the SNAPSHOT's boundary, not the current one.** A
  `CollectionSnapshot` records the committed boundary (`context`) it was captured on
  (i.e. at `TransactionBridge.markDirty`, before the first stage), and `Tree.readView`
  pins the view to that boundary — excluding newer-revision entries from the warm cache
  seed. So while a multi-tree commit is mid-publish (the main table's blocks durable
  in storage, or — in the legacy per-tree fallback sweep — flushed and its revision
  advanced; the index still parked), a committed read of both trees still describes
  the one pre-transaction boundary. Regression anchor: the "mid-sweep shape" test in
  `packages/db-core/test/read-view-pinned.spec.ts` and the MID-PUBLISH stall test in
  `packages/quereus-plugin-optimystic/test/committed-read-stall.spec.ts`.

`OptimysticModule` declares `concurrencyMode = 'reentrant-reads'`: concurrent
`query()` calls on one connected table are safe (every scan's mutable state is local to
its generator; committed scans read per-scan pinned views; a live scan's
`collection.update()` serializes behind db-core's per-`Collection`-INSTANCE latch — inside a
transaction the scans on a table share one instance and so that latch, and
`TransactionCoordinator` holds the same latch for its whole commit span so a refresh cannot
interleave with a mid-flight commit — regression anchors:
`packages/db-core/test/coordinator-latch-interleaving.spec.ts`, which parks a commit mid-flight
and releases an `update()` into the parked instant, and
`packages/db-core/test/coordinator-latch-span.spec.ts`, which covers the corners that one does not
— the `execute` write path, more than one participating collection, the sorted acquisition order
that keeps two overlapping commits from deadlocking, and the release of the span when the commit
fails; outside a transaction each scan resolves its
own instance with its own tracker, so there is no shared collection state to serialize). Writes still
serialize, which is what keeps the bridge's single-writer state (below) unexposed.
`readCommittedSnapshot` is **also declared** (the stronger promise that a committed
read survives another connection's commit mid-scan), proven under a stalled commit in
both commit modes — see docs/transactions.md § "Committed reads run concurrently with
a stalled commit" for what holds it, the first-touch provisional initialization, the
conformance harness's blind spot, and the residual degraded-store limit.

#### A failed first open is retried, not remembered

`OptimysticVirtualTable` does its real setup lazily on the first touch of a table and
memoizes the in-flight promise so the next hundred statements share one pass. That memo
holds only while the attempt is *in flight*: it is cleared when the attempt settles, in a
`finally`, so a first touch that failed for a passing reason (a network hiccup, a storage
node answering late) is retried by the next statement instead of replaying the same stale
error for the life of the process. Both memos work this way — `initialize()` for the full
pass and `initializeForCommittedRead()` for the provisional one.

Two consequences are deliberate:

- **No damping.** A table pointed at a genuinely dead cohort re-attempts initialization on
  every statement rather than caching the failure for a cooldown window. Every attempt is
  user-driven — nothing re-enters initialization in the background — and a statement against
  an unreachable cohort was going to make network calls and fail regardless. If
  initialization storms ever show up in profiles, damp them in the transactor layer that
  already models unreachable blocks, not here.
- **A rerun must be indistinguishable from a first run.** Because initialization now runs
  more than once for a table (a retry, or the provisional→full upgrade), nothing in it may
  branch on state an earlier pass wrote: the schema branch reads whether the *declaration*
  supplied columns, not the current `tableSchema.columns` length that the load branch itself
  populates. And a pass that throws part-way must leave no residue — `collection`, `rowCodec`
  and `indexManager` are built as locals and published in one synchronous step after the last
  `await`, so a failed pass cannot strand, say, an `IndexManager` whose trees never opened
  (which `assertIndexMaintained` would then read as 'unmaintained' and refuse every
  index-driven plan against the table, at plan time, for the rest of the session).

#### A first touch writes only what the table owes

`hydrate` copies each catalog record into the engine's catalog, and the first statement
that touches a table builds its instance from that entry. A copy of a record is not a
declaration: on a machine that hydrated before another machine's change it is older than
the record, and writing it back would undo that change, or bring back a dropped table.
So an instance writes its description on initialization only when it owes one
(`owesCatalogRecord` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`): it
was built by `create table`, or a failed `apply schema` left its table without the record.

Every other instance with a record or a gravestone in the catalog works from a view
(`viewOverRecord` in `packages/quereus-plugin-optimystic/src/schema/schema-manager.ts`) and
writes nothing. The view has the engine's columns, because Quereus plans column positions
from its own catalog entry and the statement causing the first touch is already planned, so
any other layout would have rows misread. It takes the record's indexes over those columns.
An index over a column this machine does not know is left out, and a change another machine
makes later is not seen at all; this machine learns of both at its next write. A transaction
that wrote the table compares the instance's description with a fresh read of the record when
it commits, and one the record no longer matches — an index left out, or created since, a
column or CHECK added or dropped, the table dropped — is refused with `StaleTableDescriptionError`, after which the machine takes the record's
description into its engine and the instance, so the retried statement is planned and
maintained under it ([transactions.md §A write is checked against the table's current description](transactions.md#a-write-is-checked-against-the-tables-current-description)).
An UPDATE this machine commits in the window that check leaves (its check ran just before the
other machine's change landed) still keeps the values the stored row holds for columns the view
does not name: `RowCodec.encodeRow` in `packages/quereus-plugin-optimystic/src/schema/row-codec.ts` is given
the stored entry and carries its other keys over, and the `unchanged` guard on that entry refuses
the write if a rival changed the row after it was read.
A `create index` works from the same view for its maintenance, and names its columns in the
record by column name, since the record's column list can differ from this machine's.

A tag change follows the same rule. Quereus only announces one (`table_modified`), and a
machine's view of the tags can be older than the record, so the listener saves the tags the
event changed and nothing else: one tag location at a time (the table, or a column, named
constraint or index), for a location both the old and new schema have (`tagChangesBetween` in
`packages/quereus-plugin-optimystic/src/schema/tag-overlay.ts`), judged against the record
(`tagsToSave` in `packages/quereus-plugin-optimystic/src/schema/catalog-only-change.ts`). A
change the record already holds is adopted and writes nothing. The undo of a tag change in a
failed `apply schema` leaves the record holding what it held before that change, so it stays
off the record after an adopted change and puts another machine's tags back after one that
overwrote them. A structural event such as `analyze` changes no tags, so it writes none and
reads no catalog.

What this gives up is the first touch as a repair. A record that differs from the engine's
entry only in form (out of canonical order, or written before uniqueness metadata existed)
is rewritten on the next re-declaration rather than on the next open. A failed tag save is
not retried: it stays out of the record until the next change to those tags, or until
`apply schema` after a restart re-emits a declared tag, so an imperative tag edit whose save
failed is lost at restart (the `NOTE:` in `saveTableTags` in
`packages/quereus-plugin-optimystic/src/optimystic-module.ts`).

#### A table's blob references

A table with a `blobref` column keeps a second tree listing which of its rows reference which
stored blobs, at its collection's `/blobrefs` child, and that list is what keeps a referenced
blob's bytes alive ([blobs.md §Registering references](blobs.md#registering-references)). It is
maintained exactly the way the index trees are, and that is the whole of its integration: the
instance opens it in `doInitialize` beside the index trees, publishes it in the same synchronous
step, keeps its handle across a re-initialization (`adoptCatalogEntry`), registers it with the
transaction bridge, and marks it dirty with the others on every write. Being one more dirty tree
and one more registered collection is what carries it on every commit route — the session
coordinator, which commits every registered collection with staged changes; the legacy batch; the
per-tree sweep; and an offline queue entry, whose journaled segment the restore finds through the
bridge's record of which collections back the table — with no commit-route code of its own. A
table with no `blobref` column opens, registers and marks nothing: every registered collection
costs a snapshot per open savepoint and a slot in the coordinator's map.

`BlobReferenceMaintainer` (`packages/quereus-plugin-optimystic/src/schema/blob-reference-maintainer.ts`)
is called at six sites in the vtab's `update()`, each immediately beside the `IndexManager` call it
mirrors and in the same order: a REPLACE eviction, an INSERT OR REPLACE over an occupied key, an
INSERT at a clear key, the displaced half of a displacing primary-key move, an UPDATE, and a DELETE
(a cascade child delete reaching that same arm). An arm that returns without staging — IGNORE, a
blocked decision, a row already removed in this transaction — stages nothing here either. The
displacing move's order matters for the reason it matters for indexes: when the displaced row and
the moving row hold the same reference in the same column they stage the identical key, and
remove-then-add leaves it present.

An entry's key is the reference, then the referrer: the row's framed primary key with the column
name framed on as one more element (`blobReferrer` in that module). The primary key is already
self-delimiting, so the concatenation is injective and splitting the referrer gives the key's
elements followed by the column name. The column's stored NAME rather than its position, because a
catalog-only DROP COLUMN of another column renumbers positions and would re-point every committed
entry; the name is stable, since RENAME COLUMN is refused on these tables and two refusals keep a
`blobref` column from being dropped or re-declared away (`columnDropBlockers` in
`packages/quereus-plugin-optimystic/src/schema/catalog-only-change.ts`, `mergeForWrite` in
`packages/quereus-plugin-optimystic/src/schema/schema-manager.ts`). The re-declare rule is held on
the WRITE and dry-run paths only, deliberately: `viewOverRecord` merges to read, and a machine that
hydrated before another machine's `add column … blobref` legitimately works from its own narrower
column list and writes nothing, so refusing there would make the table unopenable on exactly the
machine that is behaving correctly.

The entries carry no guard, for the reasons in
[Blob reference trees and the scope registry carry no guards](#blob-reference-trees-and-the-scope-registry-carry-no-guards):
a reference entry restates what its row implies, and the row carries the `unchanged` guard that
decides a race, so a refused writer's reference entries roll back with the rest of its transaction.
What the maintainer stages is a pure function of the rows, the keys and the column list — no read of
the tree, no clock, no blob service — which is what lets a validating member re-executing the
statements derive the same operations.

The network's scope registry is written at DDL time only, and never on a hydrate: a first touch
writes only what the table owes (above), and a hydrated table's tree was registered by whichever
machine created it. Consulting the registry per table at every start would be a read per table for a
case the pin lifecycle closes anyway, by confirming the scope before any announcement names it.

##### Pinning what a commit references

Nothing on the `update()` path calls the blob service. What the maintainer stages is reported through
its `onStaged` hook to `TransactionBridge.noteBlobReferences`, which appends it to the transaction's
`BlobReferenceLedger`
(`packages/quereus-plugin-optimystic/src/optimystic-adapter/blob-reference-ledger.ts`) beside the
write facts; the COMMIT is what pins, announces and releases
([blobs.md §Committing a reference](blobs.md#committing-a-reference)). That split is forced by
validation: a member re-executing the statements derives the same staged entries but has no bytes,
so it must neither pin nor announce. The recording site asks `isReplaying(this.db)`
(`packages/quereus-plugin-optimystic/src/transaction/replay-scope.ts`), a `WeakMap` counter per
`Database` that `QuereusEngine.execute` holds raised around its whole statement loop — every
execution through that engine is a replay, since the writer's own session records its statements
rather than running them there. `QuereusEngine.laneCeiling` needs no guard: it prepares without
executing, so no `update()` runs.

A savepoint rolls the ledger back only in LEGACY mode, where the bridge restores the trees itself.
In session mode a statement-level savepoint rollback does not reach the coordinator's staged
transforms (the gap `TransactionBridge.savepoints` documents at its declaration, tracked by backlog
`debt-optimystic-session-mode-statement-savepoint-gap`), so truncating the ledger there would leave
a reference that WILL commit unpinned and unannounced. What is recorded follows what
will commit. Puts are never truncated: a savepoint does not undo a put.

The commit settles the pins through one private method, `TransactionBridge.settleBlobPins`, guarded
to run once per transaction — which is what makes the two overlapping exits safe, since a failed
commit's ordinary arm reaches `rollbackTransaction`, which settles in its `finally`. Where each
route settles:

| Exit | Settlement |
|---|---|
| session or legacy route returned | committed, every scope |
| `local` offline route, entry queued | queued |
| `behind-queue` offline route, entry queued | queued (before the wait, since the entry is the queue's now) |
| a queue route that queued nothing | abandoned |
| `PartialCommitError` (the legacy per-tree sweep split) | committed, the scopes in `persisted` |
| `CoordinatorPartialCommitError` | committed, the scopes in `committedCollections` |
| any other commit failure | nothing here: its `rollbackTransaction` settles as abandoned |
| `rollbackTransaction` | abandoned |

A partial commit's labels ARE collection ids: the sweep labels a tree by `Tree.describe()`, which
renders its collection id, and a reference tree's scope IS that id. A reference whose scope did not
commit keeps its pin for the reconciliation to retry, as does one whose announcement failed.

A QUEUED transaction's `queued` settlement is deliberately not the end of it: nothing is on the
network yet, so its reference pins stay, and `SqlBlobPins.settleQueued` releases them when the queue
reports the transaction committed or failed — announced into their scope for the collections that
committed, released outright for the rest. `OfflineMode.onQueueStatus` is the one place every
terminal queue outcome passes through (the queue's own `onStatus`, and the restore's `emitSettled`
for a deferred record it discarded), so that is where it is called from, with `'all'` for a
`committed` status, whose arm names no collections, and with `committedCollections` for a failed one.
A `partially-committed` status settles nothing: it is not terminal, and the entry's remaining
collections are still owed.

It runs on `SqlBlobPins`'s own work chain rather than inside the status delivery, because each step
first waits for any open transaction to end (`TransactionBridge.whenTransactionIdle`) — the
online arms stay OFF that chain for the mirror-image reason, since they run inside
`commitTransaction` under Quereus's exec mutex and must not wait on the transaction they belong to.
What a transaction owes is read from memory when this process sealed the entry (`queued` remembers
its `HeldPins`) and from the pins' own labels when it did not, which is every settle in a process
that restored the entry from the journal. The fast path is load-bearing rather than an optimization:
`LocalBlobService.listPins` scans every blob record on the machine and reads each one, so without it
a phone holding ten thousand photos would pay ten thousand key-value reads per offline commit.

Every announcement is preceded by a check that the scope is in the network's registry, and which
check depends on whether a table in this process still backs it
(`TransactionBridge.tablesOf`): one that does is registered as an online commit registers it, while
one that does not is only READ (`BlobScopeRegistration.isRegistered`, which never writes and answers
`undefined` for a reading it cannot trust). Registering is wrong there — the table was dropped,
here or on another machine, so a settle that re-registered its tree would keep the blobs its old
rows listed for ever — and a certain "not listed" is what makes those pins releasable rather than
kept.

A pin no arm got to release is the restart reconciliation's: `SqlBlobPins.reconcile` judges every
transaction pin whose transaction is not live from committed state, which is the reference tree the
pin's own label names. It reaches the pins the same way a settle without memory does —
`listPins` per backend, grouped by transaction and then by scope — and it costs one
`BlobReferenceTree.listed` per scope, so a whole scope's pins are decided by one committed read. A
listed reference is announced and released; one the read certainly does not list is released without
an announcement; a scope whose read was not certain keeps every pin and logs
`blob:reconcile-uncertain`. Three triggers, and no timer: after the offline queue's restore (which
AWAITS it, so `plugin.hydrate`'s reconciliation has happened by the time the hydrate resolves —
and `hydrate` resolves the default network's blob store too, since a host that has hydrated and not
yet opened a table would otherwise have no store to look in), on every reachability wake, and when a
network's blob store first resolves here (`CollectionFactory.onBlobBackendResolved`, whose replay of
the already-resolved backends is what makes the subscription order-independent). One boolean,
`mayHoldStalePins`, is what makes the frequent triggers free: it starts set, is set again by any arm
that keeps a pin it could not release and by a store this process has not looked at, and is cleared
by a pass that goes on to look at every known store — so a phone whose connections churn pays the
listing only when it is actually owed one.

Two orderings are load-bearing, and both are `OfflineMode`'s to answer rather than `SqlBlobPins`'s,
so the pins interpret no queue statuses. `holdsTransaction` is what makes a transaction LIVE here:
the queue answers `undefined` for an entry that has left it with its terminal status, which is
exactly "settled", and the restore answers for a record it has deferred or is still discarding.
`reconcileReady` is the stronger one: with a journal the reconciliation is a no-op until a restore
pass has COMPLETED in this process (`OfflineRestore.hasCompletedPass`, set at the end of a pass, so
a pass that threw leaves it false), because before that pass a journaled transaction still on disk
is in no queue and deferred nowhere, its reference is not yet listed in committed state, and its pin
would be released while the entry went on to commit. With no journal it is true from the start,
since a queued transaction did not survive the restart at all. The reconciliation runs on the same
work chain as a queued settlement, so no two of them ever handle one transaction's pins at once; a
request made while a pass is chained and not yet started joins it, and one made while a pass is
running is chained behind it.

The one pin no transaction answers for is the `unstaged` pin of a put made OUTSIDE any transaction (`SqlBlobService.put` with nothing open, labelled `sql-unstaged/<putAtMs>`) and then never referenced. An online commit that stages the reference is the only thing that drops one, so a cancelled upload, a statement that failed, or a process that stopped in between would keep those bytes for ever. `SqlBlobPins.sweepUnstaged` bounds it: a pin whose `putAtMs` plus the registration's `blob_unstaged_holding_ms` (`parseUnstagedHoldingMs`, 24 hours by default) is at or before now is released, logged `blob:unstaged-expired`, and the writer's piece sweep then takes the pieces. It runs on the same work chain as the settlement and the reconciliation, so no two of the three ever touch one blob's pins at once, and on the only timer anything here has — one interval per registration, armed by the first blob backend to resolve and cleared by `dispose()`, at `max(60s, min(holdingMs / 4, 1h))`, the floor being what keeps a host that configures a one-second period from arming a 250 ms interval. A label whose time this build cannot read is left pinned for ever and logged once per label (`blob:unstaged-unreadable`, kept in a set so a stuck label does not log on every sweep): releasing a pin whose meaning is unknown drops somebody's bytes.

What the sweep must not expire is a reference some unfinished transaction is relying on, and that protected set has two halves because a reference pin is not written until its commit starts. The first half is read off the same `listPins(TRANSACTION_PIN_PREFIX)` listing the reconciliation makes: every reference carrying a reference pin whose transaction `isLive` answers for, which is the open transaction once its commit has started and every QUEUED transaction, whose pins stay in place until the queue finishes with it. The second is `TransactionBridge.openBlobReferences`, the fold `addedReferences` takes over the OPEN transaction's ledger — the references a statement has staged and nothing has pinned yet. That half is asked per pin the sweep is about to drop rather than once per pass, as late as the decision allows, because a statement can begin behind a running pass; what is left unguarded is the instant between that read and the `unpin`, and closing it would need the vtab's `update()` path to reach the blob service, which it deliberately cannot. It is also deliberately not keyed by network: a reference protected on the wrong one only delays the expiry of an identically-addressed blob on another, which fails toward keeping bytes and costs one extra holding period.

Why a `queued` or `abandoned` settlement leaves an `unstaged` pin in place, and so forces that first half: only a commit that LANDED makes the reference pin the blob's new hold, so only the online `committed()` arm drops one. A rollback or a refused commit keeps it, so the application's retry need not put the bytes again; a queued transaction keeps it because a queued entry can still fail with nothing committed. The cost is exactly the case the protected set handles — an `unstaged` pin can outlive its holding period while its transaction waits in the queue, and expiring it then would delete bytes a transaction that is about to commit references.

### Write Path (Local Changes)
```
Collection.act(action)
  → actionHandler(action, tracker)  # Handler mutates blocks via tracker
    → apply(tracker, block, op)     # Mutates block AND records operation
      → applyOperation(block, op)   # Direct mutation via splice/assignment
      → tracker.update(blockId, op) # Records op in transforms.updates
```

### Commit Path (Distributed Consensus)
```
Collection.sync()
  → NetworkTransactor.transact(transforms)
    → pend() to all block clusters     # Two-phase: promise collection
    → commit() to log tail cluster     # One round, tail first, when one coordinator covers
                                       #   every block; else the tail, then a sweep of the rest
      → ClusterCoordinator.update()    # Coordinates with cluster peers
        → ClusterMember.update()       # Each peer votes
          → handleConsensus()          # Winner executes operations
            → StorageRepo.pend/commit  # Applies to local storage, the log tail first
```

A consensus record's storage applies (`StorageRepo.pend` / `commit`) end with one flush of the node's store between them — one for the record's pends, one for its commits, however many collections it covers — with the window its cohort allows (strict for a solo write), after each request's block latches are released and before any of their change events fire. The caller runs its whole apply loop inside one write group (`StorageRepo.applyInOneGroup`) to get that; see [packages/db-p2p/docs/storage.md §6](../packages/db-p2p/docs/storage.md#6-a-write-survives-a-crash-once-a-flush-called-after-it-has-resolved).

The `WriteDurability` each layer assembles on the way back up returns along this same path, unflattened: `TransactorSource.transact` hands the whole `CommitResult` to `Collection.syncAttempts`, which reports the committing attempt's class out of `sync`/`updateAndSync`, and `Tree`/`Diary` forward it. `undefined` from a sync means nothing was staged, so nothing was written — not that the write failed. Every answer that confirms a commit also names the blocks it committed, each at the revision it committed at (`WriteDurability.blockRevs`): the full-replication event (`BlockDurabilityReachedEvent` in `packages/db-core/src/transactor/change-notifier.ts`) is keyed by block and revision, not by action, so this is what a host matches the events against. It is stamped client-side where the commit is confirmed — `TransactorSource.transact`, `TransactionCoordinator`'s per-collection commit, and `Collection.settleUnfinished` when it finds a superseded write saved — through `withBlockRevs` in `packages/db-core/src/network/durability.ts`, so it never travels on the wire, and it never names a `torn` block; merging two answers keeps the higher revision per block. A commit spanning several collections, `TransactionCoordinator.commit` (and `TransactionSession.commit`, as `ExecutionResult.durability`), answers with a `TransactionDurability` (`packages/db-core/src/transaction/durability.ts`): each collection it wrote, across every attempt, with its own class, and `overall`, the weakest of them, so a caller reading only `overall` is reading the binding constraint. A collection the refresh between attempts saved without learning who holds it is listed with an `undefined` class, and `overall` is then absent rather than fabricated — show such a transaction as pending. `undefined` from the commit means the same as from a sync: nothing was written. A commit that fails after something landed throws `CoordinatorPartialCommitError`, whose `durability` describes exactly the committed half.

The SQL layer passes that answer on rather than dropping it. `TransactionBridge.commitTransaction` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts` takes a `TransactionDurability` from whichever of its three commit routes ran — session mode's `ExecutionResult.durability`, the batched legacy commit's coordinator answer, or, for the per-tree sweep that every single-table write takes, each tree's `sync()` answer folded by collection id — and after a commit that wrote something calls every listener registered with `onCommitDurability`, once, before the commit returns, with an `SqlCommitDurability` (`packages/quereus-plugin-optimystic/src/optimystic-adapter/commit-durability.ts`): the transaction's `StampId()`, the per-collection answer, and the same folded per table. Quereus's exec lock is what lets a host attribute a report to the `db.exec` call it arrived during. A commit that wrote nothing calls nobody; the sweep's own partial commit, `PartialCommitError`, carries the committed half's `durability` the way `CoordinatorPartialCommitError` does.

A commit reported below `full` can also be followed until its whole cohort holds it. `DurabilityFollower` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/durability-follower.ts` holds each such commit's `blockRevs` and clears a block when the node's `BlockDurabilityReachedEvent` names it at that revision or later (or a later commit through the bridge writes it at `full`), then calls every `onCommitFullyHeld` listener with the transaction id. It follows a commit only when the event will reach this node — every below-`full` cohort answer names this node as `recordedBy`, nothing is `torn`, `overall` is known — and says so in the report's `followed`. The bridge subscribes when a transaction begins, before its commit is sent, and the follower remembers recent events per block, because the drain can empty the ledger entry and fire the event before the commit's answer has climbed back to the bridge. Followed commits are in memory only; a restart forgets them (backlog `feat-a-host-can-ask-whether-an-earlier-commit-is-fully-held`).

#### A transaction's size limit

One transaction's pend may encode to at most 7.5 MiB, measured as the UTF-8 length of its JSON (`MAX_TRANSACTION_BYTES` in `packages/db-core/src/network/transaction-size.ts`). The payload travels whole twice — writer to coordinator on the repo protocol, then coordinator to each other cohort member inside the cluster record, which the member echoes back with its vote — and both protocols frame it under one cap, `MAX_BLOCK_MESSAGE_BYTES` (8 MiB) in `packages/db-p2p/src/protocol-limits.ts`, derived as the limit plus a 512 KiB reserve for everything around the pend (`TRANSACTION_ENVELOPE_RESERVE_BYTES`). Before this, the cluster record was framed under the 1 MiB control cap, so a write between 1 and 8 MiB committed on one machine and failed with `Failed to get super-majority` as soon as a second joined (GitHub #35).

- **The same at every group size.** A solo cohort takes no cluster hop, and is held to the limit anyway, so a write that commits alone does not start failing when the group grows.
- **What counts.** Everything the pend carries: every block's transforms, the log entry, and the validation payload when there is one. A log entry repeats the data of the actions it records beside the blocks those actions change, so for a SQL write the row data is counted roughly twice — the batch reported in #35 encoded to 1.06 MB, of which 584 KB was log beside 480 KB of tree — and the usable row volume is a little under half the limit. Size batches by the measured ratio: one transaction of 1 KiB text rows encoded to about 2.1–2.2 times its row data (GitHub #61: 8.9 MB at 4 MiB of rows, 13.4 MB at 6 MiB; 3.5 MiB committed), so about 3.4 MiB of such rows fit one transaction. A BLOB column is base64 under the `json` encoding, another 1.33 times, and a large value is often carried more than twice, so one transaction holds about 2 MiB of blob values (*What a large value costs*, below). A multi-collection transaction whose collections travel together is judged as one sum (`IRepo.pendMany` carries them in one record), with every collection's own copy of the validation payload counted; when that sum is over the limit `NetworkTransactor.pendMany` declines the batch before sending, and each collection is pended — and judged — on its own.
- **What the writer gets.** `TransactionTooLargeError` (its `actionId`, `bytes` and `limit`, and a message naming `MAX_TRANSACTION_BYTES`), before anything is sent, so nothing is reserved and nothing needs cancelling. It is not a `StaleFailure` and nothing retries it: it comes out of `Collection.sync` unchanged (`Tree.replace` and `Diary.append` unstage what they staged, as for any failure), out of `Collection.act` (below), and out of `TransactionCoordinator.commit` by name. A writer with more to save splits it into several transactions. Three places raise it, each as soon as it can prove the pend is over the limit, so `bytes` is a lower bound of the pend wherever the pend itself was not measured:
  - **While staging.** `Collection.act` keeps the size of every action the collection has staged for its next commit (`SegmentList.openBytes`, each action measured once as it is staged), and refuses, before staging anything of it, an `act` whose actions would take that total past the limit (`assertStagedActionsFit` in `packages/db-core/src/network/transaction-size.ts`): the commit's log entry repeats every one of them, so the pend could never be sent. No action id is minted yet, so `actionId` is `undefined`. Each collection counts its own actions only, which is enough for a multi-collection transaction, since one collection's pend is inside any batch it travels in. For SQL, where each row is its own action, the statement that crosses the limit fails with `insert failed: …` (the vtab's DML catch, the refusal as its `cause`) and the statement's savepoint discards its earlier rows. Because the pend also carries the tree's copy of each row, this fires only at about twice the row volume the commit admits: one transaction of 1 KiB text rows was refused at its 6,895th row, about 6.7 MiB of rows, against the 3.4 MiB the commit would have taken. It bounds the staging a doomed transaction wastes rather than replacing the commit's check; the 56,000-row transaction of GitHub #61, which spent 4.4 minutes and 3.3 GB staging before its first size check, is now refused about one eighth of the way through.
  - **Building an attempt.** When a block the write would leave is over `MAX_BLOCK_BYTES`, the attempt's transforms are measured too, and over the limit the write is refused as a transaction too large to send, not as an oversized block (`oversizedWriteRefusal`, next section).
  - **The pend.** `NetworkTransactor.pend` measures the whole pend (`assertTransactionFits`) before sending it.
- **Backstops.** `CoordinatorRepo.pendMany` applies the same check on receipt, for a writer that did not go through `NetworkTransactor`; a remote writer then sees the repo stream reset and the coordinator's log names the cause. It skips the check for its own node's transactor, whose pends carry `MessageOptions.localWriter` (set only in process, never on the wire) and were measured before they were sent, so a node writing through itself measures each pend once. And every protocol client refuses, before dialing, a request larger than the cap its server decodes requests under (`ProcessMessageOptions.maxRequestBytes` in `packages/db-p2p/src/protocol-client.ts`), throwing `MessageTooLargeError` rather than sending a frame the far side would reset — which the sender could not tell from a peer that went silent.

**What a large value costs.** `packages/quereus-plugin-optimystic/test/large-value-commit-cost.bench.mjs` commits transactions of N random 256 KiB values into `BlobChunk (Hash text primary key, Bytes blob not null)`, the shape of GitHub #63, from one node of a two-node mesh in one process over memory storage, and reports milliseconds per MiB of values and the **expansion**: the bytes the writer's pends encode to over the values' raw bytes. Its header says how to run and profile it. Built before and after the four changes made for #63 (a consensus record serialized once per delivery, SQL statements built only in session mode, a member hashing a committed block once, and the measures above), run back to back on Node 24.2.0 on Windows, medians of 20 transactions, ranges over two runs:

| Mode, values per transaction | Before: staging / commit, ms per MiB | After: staging / commit, ms per MiB | Expansion |
|---|---|---|---|
| legacy, 1 | 68–101 / 445–499 | 26 / 256–257 | 4.01× |
| legacy, 4 | 83–147 / 402–692 | 32–42 / 199–309 | 3.34–3.50× |
| legacy, 8 | 74–76 / 328–346 | 28 / 181–185 | 3.34–3.50× |
| session, 1 | 65 / 542 | 68 / 291 | 6.01× |
| session, 4 | 70–74 / 423–460 | 74–87 / 221–224 | 5.34× |

So a large write costs about 0.2 to 0.3 s per MiB on this mesh, where it cost 0.4 to 0.85 s here before (about 0.5 s when the work was planned; GitHub #63 reported 1.7 s on file storage, which adds the disk). The same machine ran 1.5 to 2 times slower in other sessions, so compare within a row. Commit time rose during each run, the first few transactions taking about half as long as the later ones; the cause was not isolated. No commit among more than 400 took more than 2.6 times its run's median, the longest 0.89 s: the 11 to 13 s commits #63 saw in one of three were not seen. One 403 s commit was seen once, under the profiler only, all of it inside one `TextEncoder.encode` while a member saved a pending record (`encodeJson` in `packages/db-p2p/src/storage/raw-store-codec.ts`); it did not recur and its cause is unknown.

- **What the expansion is.** Base64 makes a value 4/3 of its bytes, and the format carries it twice, as the row in the tree block it lands in and as the action in the log entry: 2.67×. The rest is row data the pend carries again. A leaf that divides is sent whole as a new block, so the rows already stored in it travel too, and a row this transaction staged into that leaf before it divided travels twice, in the leaf's operations and in the new block. A log entry appended to a tail block that already holds one is sent twice, as the append and as the operation that then writes its `blockIds` (backlog `debt-a-log-append-carries-its-entry-once`), which is why one value per transaction expands to 4.01×. Session mode adds each value again as hex, twice its bytes, in the SQL statement inside each collection's validation payload.
- **What fits.** About 2 MiB of values in legacy mode and 1.3 MiB in session mode. Eight values of 256 KiB were refused as too large in 1 to 3 of 20 legacy transactions, at 7.67 to 8.01 MiB, when divisions carried more stored rows than usual, and in every session transaction, at 9.34 MiB; sixteen were refused in both modes.
- **Where the CPU goes.** In a profile of 20 legacy transactions of 8 values (`node --cpu-prof`, both nodes in one process, start-up included), about 30% of the busy time was SHA-256 over canonical JSON — each block's content digest, once on the writer and once on each member, and the message, promise and commit hashes the signed layout requires of each consensus record on each member — and about 27% was JSON encoding and decoding in each member's storage, which saves the pending record and the block's new content and reads the record back with the block's prior content to apply it. Garbage collection, the writer's size measures (the pend, each node division, each action as it is staged, the log tail), `structuredClone` and base64 of the values took 4 to 7% each. What remains is what the format needs: per machine, one serialization of each message it sends and each copy it stores, the hashes of each block and each record, and on the writer one base64 encode of each value.
- **Carrying a value once** is native blobs ([docs/blobs.md](blobs.md)), whose tickets are under `tickets/backlog/blobs/`: a value stored and sent as bytes, outside the transaction, with the row holding a reference. None of the #63 changes altered what is stored or sent.

**A block has a limit of its own.** Every path that copies a whole block to another machine — a replication push, a sync archive answer, a remote `get` reply — sends it in one message under the same 8 MiB frame, so a block larger than one frame could never be replicated, repaired or read remotely. The transaction limit does not catch it: a block grows by accumulating writes that are each well under that limit. Two constants in `packages/db-core/src/network/block-size.ts` bound it, both measured like the transaction limit, as the UTF-8 length of the block's JSON:

- `MAX_BLOCK_BYTES` (7.5 MiB, equal to `MAX_TRANSACTION_BYTES`) — the most one block may encode to. A block at that size fits the frame inside the same envelope reserve a transaction gets. And a block holding a single entry is never larger than the transaction that wrote it, since the entry is inside that transaction's pend, so no single transaction produces a block over it on its own: the writer judges the transaction first, so a write that would do it is refused as a transaction too large to send.
- `BLOCK_TARGET_BYTES` (1 MiB) — the size past which a block holding more than one entry starts a new one. It keeps one block's copy far under the frame, and it is 32 entries of 32 KiB, so structures of small entries behave exactly as they did before it existed.

**The log rolls over by size as well as by count.** `Chain.add` starts a new tail block when the current one holds `EntriesPerBlock` (32) entries, or when it holds at least one entry and the next would take its JSON past `BLOCK_TARGET_BYTES` (`ChainInitOptions.blockTargetBytes`, which `Log.getChainOptions` sets). An empty tail always takes the entry, so a log block either holds one entry, and is then no larger than the transaction that wrote it, or stays near the target. Since for a large write each measure is a whole pass over row data, nothing is measured that cannot change the decision: not a lone entry for an empty tail, which takes it whatever its size, and not an entry offered to a tail already at the target, which takes nothing more. The entry's `blockIds` are written after the add and are not measured — small slop against the gap between the target and `MAX_BLOCK_BYTES`. The decision is a pure function of the tail block's content and the entry, so a retried append at the same revision splits the same way and mints the same block id (see *A write's log append is a fixed function of the write and the revision it is requesting* under Key Invariants). A tail that a build without the rule already grew past the target stops growing — the next append rolls over — but nothing shrinks it, and if it is past the frame it stays uncopyable.

**A tree node splits by size as well as by count.** Every SQL table is a tree whose leaf entries are whole rows, and each row is its own small transaction, so the per-transaction limit never saw a leaf grow: 64 rows of 130 KB made a leaf over the frame. A `BTree` can be given a byte target (`nodeTargetBytes` in `packages/db-core/src/btree/btree.ts`), and `Tree` sets it to `BLOCK_TARGET_BYTES` on every B-tree it builds. A node then fits when it holds at most `NodeCapacity` (64) items and either no more than the target's bytes or the least a node holds — one entry, or two children for a branch — so a node over the target holds only that, and a leaf of one entry is no larger than the transaction that wrote it. An insert, or an in-place update that grows an entry, divides the node it would overfill (`divideItems` in `packages/db-core/src/btree/node-division.ts`): at the count midpoint as always when the count is the only reason, so trees of entries up to about 16 KiB write exactly the transforms they did; otherwise into the fewest runs that each fit, balanced where two suffice, so an entry larger than the target sits alone in its leaf and a leaf that outgrew the target before the rule is brought within it by its next write. A branch absorbs all of a child's new nodes at once and divides by the same rules. On delete a node is under-full only when below half the count *and* half the target, and a borrow or merge that would take a node past the target is refused (a merge that removes an empty leaf never is). The division is a pure function of the node's content and the edit, so a conflict replay re-stages identical transforms. The detail, and the cost — one serialization of the node per write to it — is in [packages/db-core/docs/btree.md §Node size](../packages/db-core/docs/btree.md#node-size).

**The writer refuses a block over the limit.** The two split rules keep a log or a tree near the target; nothing makes every block type have one, so the writer measures every block a write touches, as it will be after the write, before anything is sent. The measure comes from the pass that declares each block's content digest (`describeTouchedBlocks` in `packages/db-core/src/transform/digest.ts`), as the length of the serialization it already hashes, and `oversizedWriteRefusal` in `packages/db-core/src/network/block-size.ts` judges it as a separate step, so declaring content still never breaks committing it.

- **Where.** `stageAttempt` in `packages/db-core/src/collection/write-attempts.ts`, which builds every attempt of `Collection.syncAttempts` and of a head commit (`Collection.commitHead`, and through it `TransactionCoordinator.commitEntry`), measures on every attempt, after the log append, so the log blocks the append touched are measured too. `TransactionCoordinator.declareTouchedBlocks` measures once per commit attempt, ahead of the gather and the pend, and keeps the digests as the commit's declaration, so the commit no longer materializes its blocks a second time after the pend.
- **The transaction is judged first.** A block over the limit is first a question about the transaction: the attempt's transforms, with its log append, are measured (only then, so a write that fits pays nothing for it), and when they are over `MAX_TRANSACTION_BYTES` the write is refused as a `TransactionTooLargeError`, whose `bytes` is the transforms' size. A pend carries its collection's transforms and an envelope, and any batch carries that pend, so the transaction could not have been sent whatever became of the block. One transaction whose lone log entry is over the limit is the common case: before this, a SQL transaction of more than about 7 MiB of rows was refused naming its log block, which sent the writer looking for a block that kept growing (GitHub #61). The transforms are under the limit while a block is over it when earlier writes grew the block too, each small enough to send, and that write is refused as the block (next bullet), even when the pend's envelope would also take it over the transaction limit, since both are then true of it.
- **What the writer gets.** `BlockTooLargeError` (its `blockId`, `bytes` and `limit`, and a message naming `MAX_BLOCK_BYTES`), with the same terms as `TransactionTooLargeError`: nothing was reserved and nothing needs cancelling; it is not a `StaleFailure` and nothing retries it; it comes out of `Collection.sync` unchanged (`Tree.replace` and `Diary.append` unstage what they staged), out of `TransactionCoordinator.commit` by name, and out of `TransactionCoordinator.execute` as a failed result.
- **What it cannot see.** A block the writer cannot materialize locally is neither declared nor measured: a blind update to a block this node never read, an update whose base was evicted from the read cache before it was staged, and a base that moved under its staged operations. A commit does not pay a network read to describe itself, so a block that outgrows the limit through one of those updates is not refused (the `NOTE:` at `describeTouchedBlocks`).
- **When it fires.** Not for a log or a tree written under the split rules: each divides by size, and a block holding only its minimum (one log entry, one leaf entry, one branch key) is no larger than the transaction that wrote it, so when it is over the limit the transaction is too, and is refused as such. It is the boundary for the next way a block outgrows the frame, such as a new block type with no split rule. It does fire for a block a build without those rules already grew past the limit, on any write that leaves it over: a log tail cannot shrink, so the append that rolls over from it (rewriting its `nextId`) is refused, and so is every later write to that collection; a tree leaf is divided by the next insert or growing update to it, but a delete or a shrinking update that leaves it over is refused.

Both ends of each of these frames name the cap. The length-prefix encoder (`it-length-prefixed`) defaults to 4 MiB, so a request or reply encoded at that default cannot carry a frame between 4 and 8 MiB: `ProtocolClient` encodes a request under no cap beyond `maxRequestBytes`, and the repo, cluster, sync and block-transfer services encode their replies under the cap their clients read them under (`MAX_BLOCK_MESSAGE_BYTES`).

**A remote read's reply is packed to one frame.** `NetworkTransactor.get` sends each coordinator the blocks of one read it coordinates as one `IRepo.get`, and the coordinator answers them in one frame, so blocks that each fit a frame could together outgrow it, and the reader's decoder then refused the whole reply. `RepoService` now packs the reply (`fitGetReply` in `packages/db-p2p/src/repo/get-reply.ts`): entries in request order, the first always whole, each further one whole while the JSON-encoded entries stay within `GET_REPLY_CONTENT_BUDGET_BYTES` (the frame less the envelope reserve, i.e. `MAX_BLOCK_BYTES`), and every other block answered with a left-out entry. `RepoClient.get` asks the same peer again for the left-out blocks, with the same context and the floors and `askerHolds` cut down to them, until every block is answered, and returns one merged answer; each round answers at least one more block, so it ends. A left-out entry never leaves `RepoClient`: it is neither `unavailable` nor an absent answer, both of which mean something to `NetworkTransactor.get`'s retry and merge. A later round is a fresh read on the far side, with its own consult and read-repair window, so the blocks of one read may be answered from different moments — no weaker than before, since every block's answer is judged on its own. Only a request marked `acceptsLeftOut` is packed, because a reader that predates the entry would take it for an authoritative absent; such a reader is answered whole, and a reply too large for one frame fails for it as it always did. The consult a coordinator sends its cohort solved the same problem the same way first (`fitConsultContent` in `packages/db-p2p/src/storage/block-archive.ts`).

What is still open here is tracked by ticket: a transaction larger than one frame would need every hop it takes chunked (backlog `feat-a-transaction-larger-than-one-frame-can-commit`).

#### One commit round when one coordinator covers every block

`NetworkTransactor.commit` resolves a coordinator for every block the action touched, reusing the ones its pend
resolved. When a single coordinator covers them all — always, in a group small enough that every machine is in
every cohort, because the pend's cover (`consolidateCoordinators`) collapses onto one peer — it sends ONE commit
listing the log tail first and the rest after it (`commitInOneRound`). `CoordinatorRepo.commit` runs consensus
on `blockIds[0]`'s cohort, so that record runs on the tail's cohort, as a tail-only round would; the other
blocks commit on that cohort too, the approximation a multi-block batch already makes. With one consensus
operation for the pend and one for the commit, a single-collection write on a two-member group costs 3
`/cluster` calls to the other member (measured on the in-process mesh, and by
`packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts` for a SQL insert): each
operation is a promise round and a decision, and the pend's decision rides on the commit's promise round
(see *Both consensus rounds carry the coordinator's own member's vote*). A write spanning several
collections costs the same 3 when one coordinator covers all of their blocks, because it sends them as one
pend record and one commit record (below); a write whose collections cannot travel together costs 4 per
collection, and a tail round plus a sweep costs more again.

A consensus record can carry several collections of one action — a **batch** (`RepoMessage` in
`packages/db-core/src/network/repo-protocol.ts`): all pends or all commits, one action id, no block named by
two operations, and each collection keeping its own request (revision, tail, bases, digests). A member refuses
any other multi-operation record as a fault of the record (`batchShapeFault` in
`packages/db-p2p/src/cluster/record-operations.ts`), applies a batch's operations one at a time, and keeps ONE
verdict for the record, folded over them (`applyConsensusOperations` in
`packages/db-p2p/src/cluster/cluster-repo.ts`). A pend record succeeds only when every collection's pend did;
otherwise the first conflict-shaped refusal is its answer, so a refusal of any collection reaches the writer. A
commit record succeeds only when this member holds every collection's revision, and a later reconcile of a
behind member repeats only the collections it is missing. A coordinator takes a batch in one request
(`IRepo.pendMany` and `IRepo.commitMany`, carried by `RepoClient` and served by `RepoService`, which refuses a
multi-operation message that is not a batch) and runs it as one record, answered together: success only if every
collection's request was accepted. `CoordinatorRepo` runs a single `pend` or `commit` as a batch of one, so both
share one path. Consensus runs on the cohort of the batch's first block, as for a single request. A refusal of any
collection refuses the batch: a stale loss is confirmed against each collection's own requested revision, and a
commit the cohort decided can be answered refused while some of its collections already sit on a majority, when
members held only part of it (the accepted-tradeoff `NOTE:` at `CoordinatorRepo.commitThroughCluster`).
One pend record and one commit record per action is what brings a multi-collection write to the three requests
a one-collection write costs, and it keeps the held-back pend delivery safe: a member that refuses any
collection's pend late refuses the action's one commit record before anything of it is durable
(`mayDeferPendDelivery` in `packages/db-p2p/src/repo/cluster-coordinator.ts`).

The writer sends a batch through two optional transactor methods, `ITransactor.pendMany` and
`ITransactor.commitMany` (`packages/db-core/src/transactor/transactor.ts`). `TransactionCoordinator.pendPhase`
and `commitPhase` (`packages/db-core/src/transaction/coordinator.ts`) use them for any transaction of two or more
collections — every SQL commit route that writes a table and its indexes, or several tables, in session mode and
in legacy mode's batched commit (`commitBatchLegacy`). `NetworkTransactor.pendMany` sends the batch when the cover
its pend computes (`coordinatorCover`) puts every collection's blocks on ONE coordinator whose repo takes batches,
and the whole set fits the per-transaction size limit; every request is marked the action's only reservation, so
the coordinator may hold the pend's decision back for the commit to carry. `NetworkTransactor.commitMany` sends
the commit to that same coordinator, which `pendMany` cached for every block. Otherwise either answers
`undefined` — "they could not go as one", never a verdict — and the coordinator falls back to one request per
collection, the pends rebuilt without the mark. A batched pend that THREW is cancelled whole and then also falls
back, since one request cannot be re-batched onto other coordinators the way per-collection pends are; a
batched commit that threw falls back to per-collection commits, which re-send everything, and whatever the
thrown request landed is the action's own revision, which storage treats as already done. Batching groups the
collections WITHIN each phase; it does not merge the phases. The pend and the commit stay two consensus records,
each with its own promise round, and a member still owed the pend's decision applies, or refuses, it before it
votes on the commit record. A transactor without both methods (`TestTransactor`, the
reference peer's) keeps one request per collection; the pend is batched only beside `commitMany`, since its mark
promises the commit goes as one request too.

What `Collection.bootstrapContext` relies on — wherever committed data of an action exists, its committed tail
does too — is enforced by storage rather than by the order of rounds: `StorageRepo.commit` applies the tail
first whatever order the request lists (`tailFirst`), stops at the first failure, and makes every whole-batch
refusal before applying anything. So a member can hold the tail with the other blocks still pending, never the
reverse — through a commit. The read-driven promotion in `StorageRepo.get` is the one path that can
land a non-tail block on a member before that member's own tail, and it acts only on a reader's context
proving the action committed, so the tail is committed somewhere in the cohort by then.

When the blocks need more than one coordinator, the action touches only its tail, or the one-round commit
THREW, it commits the tail and then sweeps the rest (`commitTailThenSweep`). A throw is not re-batched onto
other coordinators the way `processBatches` retries a failed batch — that could land a non-tail block on one
cohort before the tail lands on another; the fallback re-sends everything, and whatever the thrown round had
landed is this action's own revision, which storage treats as already done. A RETURNED refusal of the one
round is returned as a refused tail is. It can leave the tail and the other blocks on a minority of the
cohort, which the writer's completion (`Collection.completeOwnEntry`) finishes as it finishes a lone tail.

#### Both consensus rounds carry the coordinator's own member's vote

Before a record fans out to the cohort, the coordinating node hands it to its OWN cluster member, in process,
and sends the record carrying that member's vote. Both rounds do this: `prevoteLocalPromise` on the promise
round and `presignLocalCommit` on the commit round, both in
`packages/db-p2p/src/repo/cluster-coordinator.ts`. Either way the member is then left out of the round it
already voted in, so it is invoked exactly once per phase.

The two rounds want it for different reasons. On the **commit** round the pre-signature is what lets a remote
member in a cohort of three reach its majority and apply in the same delivery, which is where the reconcile
ordering in *A behind member actively reconciles* (under Key Invariants) starts. In a cohort of two the
pre-signature does more: the remote member already signed its commit while answering the promise round (it saw
both approvals), the coordinator kept that signature, and the pre-signature completes the majority, so the
coordinating member applies on its own pre-sign and **no commit round runs**. The remote member is owed only
the decision. For a pend whose writer marked it the action's only reservation (`PendRequest.soleReservation`),
that decision is held back and carried on the first request of the action's commit, ahead of the commit's own
record (`deferPendDelivery` in `packages/db-p2p/src/repo/cluster-coordinator.ts`, sent alone after
`pendDeliveryDeferralMs`), so the member applies the pend, or refuses it, before it votes on the commit. That is
how a write costs the other member three requests — one collection's, or several collections' sent as one pend
record and one commit record (*One commit round when one coordinator covers every block*, above); why a write
whose collections go one request each does not get it is in
[correctness.md §2 Definitions](correctness.md#2-definitions). On the **promise**
round it is what makes the race arbiter run at all. `resolveRace`
(`packages/db-p2p/src/cluster/race-resolution.ts`) compares the count of `approve` promise votes first, and
that comparison gates the two below it — the aged priority and the message hash, which are the comparisons
that make every member pick the same winner. A record fanned out with no vote on it loses the count to any
rival the member it lands on has already voted on, so what decided a first-round collision was arrival order.
On a two-member cohort with each writer coordinating through its own node that was a guaranteed double loss:
each member held its own coordinator's record and refused the other's, neither write reached the promise bar,
and both writers backed off and re-drove. With both records carrying one approval the counts tie, the
tie-breaks decide, and every member computes the same winner.

Three rules hold this together, each of which has a failure mode if dropped:

- **The pre-vote's outcome is the member's outcome for the round, success or throw.** A throw does not put the
  member back into the round: the promise phase's contract is that the local member is invoked exactly once,
  because a local throw is a real fault (validation, merge, consensus) rather than the relayed stream reset the
  per-peer immediate retry exists for. The throw is recorded in the round's summary, so the per-peer logging,
  the reputation accounting and the shortfall arithmetic see it exactly as they saw a failed local delivery
  before. Pinned by `packages/db-p2p/test/cluster-coordinator-promise-retry.spec.ts` ("does NOT retry the
  LOCAL cluster on a throw").
- **A decided promise map is never extended, and a commit signature sits only in a record whose promise map is
  exactly the one it was signed over.** A commit signature covers the whole promise map
  (`computeClusterCommitHash` in `packages/db-core/src/cluster/membership.ts`), every member checks every
  commit signature against the record it holds, and a `BlockCommitProof` projected from a member's record
  carries that same map, so a promise added after anyone signed invalidates every commit on the record. A
  record is *decided* when its approved promises reach super-majority, and both sides keep the rule:
  - **The member** (`getTransactionPhase` and `ClusterMember.mergeSignatures` in
    `packages/db-p2p/src/cluster/cluster-repo.ts`) never adds a promise to a decided record: one that missed
    the promise round and is sent the commit round signs its commit without a promise, which is what the
    commit vote's blindness to its own promise already allowed. Merging a held record with an incoming one
    keeps a decided held map, adopts a decided incoming map over an undecided held one (dropping the member's
    own unmerged promise), and otherwise unites the two; each side's commits are taken only when its map is
    the one kept. Before this, a late member added its promise and signed over the extended map, the
    coordinator merged that commit into a record without the promise, and every member refused the consensus
    broadcast (`Invalid commit signature`), penalizing an honest member, while the retry timer re-sent the
    same record; it is pinned by `packages/db-p2p/test/late-member-signs-over-the-decided-promise-map.spec.ts`.
  - **The coordinator** takes a commit signature into its record only through
    `keepCommitsSignedOverRecordPromises` in `packages/db-p2p/src/repo/cluster-coordinator.ts`: the answering
    member's own entry, keyed by the peer asked, and only when the answer's promise map equals the record's
    exactly (compared by `canonicalJson`). The promise round, the pre-sign, the commit round and the commit
    retry all use it, and the promise round runs it after merging every answer's promises, so in a cohort of
    two the other member's promise-round commit is kept and the pre-sign completes the majority. A dropped
    signature is logged (`cluster-tx:commit-over-other-promise-map`) and its member stays owed the record:
    short of a majority the commit retry keeps re-sending it, and once there is one the consensus broadcast
    reaches it.
  - **Mixed versions.** A member on an older build still adds its late promise; a newer coordinator drops its
    commit instead of poisoning the broadcast, and the member applies when the broadcast reaches it. That
    member's own stored proof may carry the extended map and so fail to verify — its own loss, not the
    cohort's. A newer member under an older coordinator, which merges every commit it is answered with,
    signs over the decided map, so the broadcast verifies before coordinators upgrade.
  The signed-hash layout is unchanged: changing what `computeClusterCommitHash` covers would break every
  stored proof and every mixed-version cohort. Keep both halves.
- **It fixes the two coordinators' members, not the whole cohort.** A member that is neither coordinator still
  votes for whichever record reached it first, and its approval re-inflates that record to two against the
  newcomer's one, so from three members up the count comparison can decide again one layer out. Observed at
  four and five members in `packages/db-p2p/test/transaction-node-count-sweep.spec.ts`, whose per-size table
  reports how the first round went. Both writers re-drive and the backoff separates them, which is why
  [correctness.md Theorem 9](correctness.md#theorem-9-progress-under-contention) states its guarantee per
  retry cycle rather than per round; the residual and why it is not simply relaxable are recorded at
  `resolveRace`.

**Each round stops waiting once its outcome is decided.** The coordinator asks the members of a round in
parallel and stops once the answers in hand decide it either way — the promise round when the approvals
reach the super-majority or no longer can, the commit round when the commits it would keep reach the simple
majority or no longer can, the consensus broadcast when a strict majority of the cohort holds the record or
no longer can — after a grace for the members still unanswered of as long again as the decision took, at
least 50 ms (`awaitDecision` and the three rules in `packages/db-p2p/src/repo/round-decision.ts`). Before
this, one member that was connected but did not answer — a sleeping phone, a background browser tab — cost
every write it took part in its whole RPC deadline, once per round (GitHub #64). Healthy members answer
within moments of each other, so in a healthy cohort everyone lands in the grace and nothing changes; a silent
member costs a round about twice its decision time. The pre-vote, the pre-sign and the broadcast's local
delivery stay awaited before any remote decision, so this node's member is never left behind and every rule
already knows its vote and verdict. The broadcast counts its holders with the durability gate's own function
(`isDurableMajority`), so finishing early never leaves `CoordinatorRepo.commit` short of a majority one more
answer would have made.

A member still unanswered after the grace is a **straggler**, and it is owed the record. Its request keeps
running and marks it in flight (`ClusterTransactionState.inFlight`, which also covers a record carried on
another request), so no later round, carried delivery or retry run sends to it meanwhile — the commit round
in particular never sends to a member whose promise request is still on its way, since a commit-round record
processed first would have it sign and clear the transaction and the stale promise request then plant a
fresh reservation. When the rounds end, every straggler not yet settled joins the commit retry's pending set,
so the transaction is not released and the persisted coordinator state lists it. Its answer, whenever it
comes, is recorded — its apply report, its commit when signed over the record's promise map — but its
promise is never merged, which would void every commit signed over the decided map (the rule above), and
neither its slowness nor its eventual failure is reported to reputation. A retry run that finds every
pending member in flight re-arms without spending an attempt, since a silent member's request routinely
outlives the whole retry budget; the wait is bounded by the RPC deadline every request ends at. What it buys
depends on the cohort's size: at the default thresholds the promise round can finish early from four
members up (without one member from four to seven, two at eight), the commit round and the broadcast from
three up, and a two-member cohort gains nothing — its three requests per write are unchanged.

#### Commit content-digest check (promise round)

The client that authored a transaction declares, inside the commit request it submits for
consensus, what each block it could digest will contain once the action commits
(`CommitRequest.blockDigests` — see `docs/repository.md` "Declared block content"). Each cohort
member then checks that declaration against its OWN copy of the pending change: on the promise
round, `ClusterMember.validateCommitOperations` calls `StorageRepo.previewCommitDigest`, which
re-materializes the block from the member's pended transform (mirroring `internalCommit`'s reads,
but read-only and without the block's write latch — it runs on the vote path, ahead of the
commit that will take that latch), and votes reject with the signed reason
`content-digest-mismatch` when the results disagree.

A member cannot always check. `StorageRepo.commit` accepts a commit whenever
`latest.rev < request.rev` — not only `latest.rev === request.rev - 1`, because revisions are
allocated per collection and a block only takes one when an action touches it — so a member
holding a base other than the declared one would be previewing against different bytes than the
declarer used, and cannot *judge* the content. It abstains here rather than voting on a guess. It
never goes on to materialize those bytes either: `internalCommit` refuses that same mismatch at
apply time (see "`latest` never advances past a revision the node can materialize" below).
The checkable/abstain rule is keyed on the member's own pended transform (the same
payload the client authored, delivered at pend):

| Member's pended transform for the id | Member behaviour |
|---|---|
| carries an `insert` (with or without updates) | base-independent — always check; digest mismatch → reject |
| `updates` only | check iff local `latest.rev` equals the declared `baseRev`; otherwise abstain |
| `delete` only, or a base this node cannot materialize | materializes nothing to compare — abstain |
| no pending transform for the action | member never saw the pend — abstain, never reject |

"Abstain" means: contribute no content attestation, vote exactly as before the check existed.
Base-independence is decided by the member's own transform and never by the declaration, so a
hostile declarer can neither force nor dodge a check by mis-declaring `baseRev`; a surplus
declaration for a block the commit does not cover is ignored.

**The declared base is checked first, and needs no preview.** The author names each update-only
block's base twice: on the pend (`PendRequest.baseRevs`, kept with the member's pending record) and
in the commit's `blockDigests[id].baseRev`. Before any preview, `ClusterMember.validateCommitBaseDeclarations`
compares the two and votes reject with the signed reason `base-declaration-disagrees` when they
differ — the member's record holds operations computed against a base other than the one the commit
is about to be applied as. `StorageRepo.internalCommit` refuses the same shape at apply; the vote
puts a signed verdict on it one round earlier, and when a writer's commit contradicts its own pend
every member refuses at the vote rather than after consensus. It abstains wherever it cannot
compare: no numeric declared `baseRev`, no record for the action, a record with no base — or a
member whose own latest is not the declared base. That last abstain keeps an honest retry off the
reject: the disagreement an honest writer can meet is a stale record from an earlier attempt of a
retried action (the retry's pend never reached this member), on a member that is behind, and at
three members one reject would sink the commit record for the whole cohort. Abstaining lets the
others commit, and the member's own apply (`guardCommitBase`) refuses the stale record and
reconciles.

**The check runs on the promise round, not the commit round.** The commit-round vote is cast
deliberately blind: a member signs the commit whenever the cohort's promise approvals reach
super-majority, regardless of its own promise vote (`getTransactionPhase`). Promise-round
approvals are therefore the only votes that carry "I checked this", and downstream verification
depends on that placement.

**The commit reuses the preview's digest.** What a commit stores is a function of the pending record
and the base it is applied over, so when the proof retention rule (next section) compares the
stored content with the declared digest, `internalCommit` takes the digest this node's preview
computed rather than hashing the same content again: only for the same `(block, action)` record and
revision, over the same base (`latest`'s revision and action id, or an insert, whose result needs no
base). The digests are kept in memory, bounded, by `PreviewedDigests` in
`packages/db-p2p/src/storage/previewed-digests.ts`. A preview reserves its key before its first read
of storage and keeps its digest only if the key still holds that reservation; a pend removes the key
right after it saves the record; so a preview of a record a re-pend replaced keeps nothing. Every
other case — no preview here, a moved base, an evicted entry, the back-fill of a proof onto a
revision already held — hashes as before, and comparing with the declaration is unchanged. The
preview itself applies the transform to the values the store decoded for it, with no copy, since the
store decodes a fresh object on every read ([Storage Returns References](#2-storage-returns-references)).

Residual: a false declaration commits only if the declarer lies AND enough of the cohort is
simultaneously unable to check (lagging on update-only blocks, missed pends) that no honest
checker remains — any single caught-up honest member rejects. That is strictly stronger than
before, when commit signatures bound no content at all. The durable proof persisted from these
attestations is described next.

#### Durable commit proof (`BlockCommitProof`)

The in-memory `CommitCert` retained for reactivity (see "Cohort-Topic Origination Bridge" below)
lives in a bounded store with a 60-second TTL and signs only an opaque commit hash — useless as
repair evidence once the moment passes. `BlockCommitProof`
(`packages/db-p2p/src/cluster/commit-proof.ts`) is the durable counterpart: a self-contained
artifact carrying the commit `RepoMessage` verbatim (including the commit op's `blockDigests`),
the promise-round and commit-round vote signatures, and the membership-v2 digest with its full
sorted peer-id list. No public keys ride along — every signer's Ed25519 key is recovered from its
peer id, the same binding `peerIdBindsPublicKey` relies on. Measured size for a 10-peer cohort on
a two-block commit: 4578 bytes (`test/commit-proof.spec.ts`), a rounding error inside the 8 MiB
sync-response and block-transfer frames it rides in (`MAX_BLOCK_MESSAGE_BYTES`).

Verification is pure, throw-free on hostile input, and split to match what the two repair stages
know:

- `verifyBlockCommitProofClaim(proof, claim, thresholds)` proves "block B at revision R under
  action A was committed by this cohort" **without the block bytes**: recompute the membership
  digest from `peerIds`, the message hash, and the promise/commit hashes; verify and count each
  vote signature (dedup'd, signer must be in `peerIds`); require the promise approvals to reach
  super-majority AND the commit approvals a simple majority (the commit vote is cast blind — only
  promise approvals attest to content, only commit approvals prove the record actually committed);
  finally require the claim's `(blockId, rev, actionId)` to appear in the message's commit op,
  which is what stops replaying a genuine proof against a different revision or block. On success
  it surfaces the digest the op declared for the claimed block.
- `verifyBlockCommitProofContent(...)` adds the last step: the declared digest must exist and
  equal `canonicalBlockHash` of the received bytes.

**A passing verdict is remembered by the proof's JSON text.** A quiet node meets the same proof over and over: a host reloading its views every 15 s, past the 10 s read-repair window, consults the cohort on each reload, every answering peer sends the same unchanged proof again, and `CoordinatorRepo.queryClusterForLatest` verifies the answers of one consult side by side. On a phone, where the signature checks and hashes run in JavaScript, that was about a fifth of an idle node's processing (GitHub #68). Everything the claim verifier checks except the claim step depends on the proof and the thresholds alone, so that half is judged on `JSON.parse(JSON.stringify(proof))` and, when it passes, kept under the thresholds and that text as its key (`VerdictMemo` in `packages/db-p2p/src/cluster/proof-votes-memo.ts`, one per process, used by `verifyBlockCommitProofClaim`). Identical proofs in flight share one verification.

The key is sound because it *is* everything the verdict reads — the message, both vote maps with every signature, the peer list and the declared hashes — and a miss verifies the text rather than the object passed in, so a hit returns exactly what verifying the key would. A message changed under an unchanged `messageHash` is another key, whose verification recomputes the hash and fails; a key built on the self-reported hash would have reused the pass. For a proof decoded from a wire or from storage the copy differs only by `±Infinity` becoming `null` and `-0` becoming `0`, which no check reads; a proof built in process with values JSON cannot carry faithfully is judged as it would be once sent. Never remembered: the claim step, which runs on every call against the proof as given, so a remembered proof presented for another block, revision or action still fails `claim-not-in-message`; the content digest `verifyBlockCommitProofContent` adds; failing verdicts, so junk cannot evict a good entry; and the anchoring layer of `certifyClaim` and `certifyContent`, whose `onUnanchored` still fires on every accepted call. The memo holds 1 MiB of key characters, evicting the least recently used, and retains no entry over 64 KiB (`PROOF_VOTES_MEMO_CHARS`, `PROOF_VOTES_MEMO_ENTRY_CHARS`), since a proof's size is its sender's choice.

Measured on Node 24.2.0 on Windows, for a 3-signer proof of 1.7 KB decoded from JSON before each call (medians of 400 calls after 100 to warm up, three runs): a miss costs 1.44 to 1.53 ms, of which 0.011 ms is the added encode and decode, and a hit 0.008 ms. A hit is one native `JSON.stringify`, a lookup and the claim step, with no JavaScript replacer and no JavaScript hash — the two things that made a hashed key cost about as much as the verification it saved on Hermes. Hermes was not measured here.

Failures return a distinguishable `ProofFailure` reason. Only a reason that proves the artifact
contradicts itself or the claim it was served for is held against the serving peer
(`isAttributableProofFailure` in `packages/db-p2p/src/cluster/certified-claims.ts`); a malformed or
unbound signer never is, because the identity was not proven, mirroring
`ClusterMember.verifySignature`'s discipline.

Besides the two repair paths, the reactivity trust anchor consumes proofs: `CommitLogTrustAnchor`
(`packages/db-p2p/src/cohort-topic/commit-log-trust-anchor.ts`) fetches the tail block's latest
certified proof from its storage group and judges the root group's membership certificate against
the cohort it names, so a subscriber far from the group no longer trusts that certificate on first
use ([reactivity.md § Authentication and integrity](reactivity.md#authentication-and-integrity)).

**What a passing verdict does not say.** It says *the cohort listed in `peerIds` agreed*, not *that
is the right cohort for this block* — an attacker holding N keys can stand up their own cohort and
self-certify any block id at any revision. No offline check can close that: a block's cohort is
chosen by live placement and rotates over history, so there is no fixed expected set to compare
against. Any consumer accepting proofs from untrusted peers must corroborate the cohort separately
(overlap against the block's currently-derived cohort, or a membership anchor — see
`feat-cluster-membership-threshold-cert-anchoring`) and must
bound proof size and cohort count before verifying, since verification cost is one Ed25519 check per
approve vote.

**One-peer proofs (solo cohorts).** `CoordinatorRepo.commit` short-circuits when the block's derived
cohort has at most one peer: consensus never runs, so there is no `ClusterRecord` to project a proof
from. The lone member self-signs one instead. `mintSoloCommitProof` (same file, same hash recipe the
verifier uses) derives the membership digest over the single peer id, signs the promise round and
then the commit round — that order is load-bearing, because the commit hash's preimage includes the
promises map — and returns a one-peer v1/membership-v2 proof. The artifact stays honest: "one peer,
which was the whole cohort at the time, committed these bytes at this revision". It verifies offline
under the production thresholds exactly like a consensus-produced proof, since `ceil(0.75 × 1) = 1`
approve satisfies the promise round and `1 > 1 × 0.5` the commit round. Measured serialized size for
a single-block commit with 36-character block and action ids: 968 bytes.

The mint is deliberately **not** gated on the sole cohort peer being this node. A failed
`findCluster` (cohort size 0) lands in the same branch — reachable only when the coordinator's own
lookup fails after the responsibility check confirmed this node from its cache, since a lookup that
fails from the start is refused (see [Proximity Verification](#proximity-verification)) — and self
genuinely committed those bytes either way; since `peerIds` is already not evidence of cohort membership (previous paragraph), the
gate would buy no safety while opening a silent no-proof hole exactly when routing is degraded. The
`commit:solo-cohort` log line carries `cohortSize` and `soleIsSelf` so an operator can tell a real
cohort of one (1 / true) from a routing failure (0, or a sole peer that is not this node), and
`quorum` — the durability class the writer was told (`local` for the former, `unrouted` for the
latter; see `WriteDurability` in `packages/db-core/src/network/struct.ts`), plus `reason` when the
cohort did not resolve. The log and the returned answer come from the same classification
(`soloCohortDurability` in `packages/db-p2p/src/repo/coordinator-repo.ts`), so they cannot disagree.
Two more fields say why a node that belongs to a group wrote alone: `knownAbsent` counts the members
it knows of and could not reach (with their short ids in `absentPeers`), whom the `local` answer names
as `unconfirmed`, and `awaitingBootstrap` says it is still waiting to hear from a peer it was
configured to join through. With neither, the node is genuinely alone or has never identified
another member of its group. And `lane` says whether the write is one a later merge will handle
(`convergent`) or one that needed its cohort's agreement (`serializable`), read off the commit
request (`CommitRequest.lane`, see [Every Write Carries a Lane](#every-write-carries-a-lane)) and left
off when the request states none, as an older writer's does, so its absence reads as "not stated".
The refusals of a write that asked not to be committed alone carry the same fields
(`soloLogFields` in `packages/db-p2p/src/repo/coordinator-repo.ts`). A node briefly
alone can still mint a proof for a revision the rest of its cohort never saw, so the repair
selectors weigh a proof by **how many distinct peers signed it**: a one-signer proof — which is
exactly what this branch mints — no longer out-ranks a corroborated claim at equal revision. Two or
more distinct peers agreeing on a different `(rev, actionId)` at that revision beat it, and so does
any multi-signer proof there, so the briefly-alone machine's fork loses to the cohort that stayed
together. It stays repairable where nothing contradicts it, which is the ordinary solo case this
mint exists for. **One revision ahead, the claim data alone cannot decide**: a machine that
committed twice while alone, against a cohort that committed once, presents the higher revision,
and one peer ahead of two looks identical whether it forked or the other two are simply lagging.
Refusing it outright would break the ordinary lagging-cohort repair this mint exists for, so both
repair paths ask instead. When the claim set has exactly that shape — a single-signer certified
pair strictly above a pair backed by more than one machine (`soloAheadOfCohort` in
`packages/db-p2p/src/cluster/quorum-restore.ts`) — each claimant of the lone pair is asked whether
its own history contains the group's pair (`settleSoloAhead` in
`packages/db-p2p/src/cluster/solo-ahead.ts`, the question `IBlockStorage.lineageOf` already answers
for the torn-write path), and a claimant that answers `excludes` has its claim set aside
(`RevClaim.forkedFromCohort`), so the group's pair wins exactly as it wins the equal-revision
contest. A `contains` answer confirms the lagging-cohort repair and the lone pair wins as before; no
usable answer leaves that outcome too. Each path logs the round whole — `reconcile:fork-declined`
and `cluster-fetch:fork-declined` for a fork (a lone machine losing to the group it left, never an
incident), `reconcile:solo-ahead` and `cluster-fetch:solo-ahead` for the other two verdicts. The
question travels on a callback that is optional at both paths (`askLineage` on `ReconcileBlockDeps`,
`blockLineageCallback` on the coordinator); a node built by `createLibp2pNodeBase` supplies both with
one function that asks over the sync protocol (see *On the repair wires* below). See *The certified
exception* below for what the rule leaves undecided.

**Persistence and retention.** `ClusterMember.applyConsensusCommits` builds the proof once per
consensus record (membership-v2 records only) and passes it into every commit operation's `StorageRepo.commit`, which
applies one rule after materializing: **a member persists the proof only when its own
materialization matches the digest the commit op declared** — otherwise it stores nothing and
logs `commit:proof-digest-mismatch` (or `commit:proof-undeclared` when the op declared no digest
for the block). A diverged member therefore never serves its divergent bytes as certified — and
the mismatch log is the first divergence signal this system has had. Proofs live in their own
logical store, keyed by `(blockId, rev)` — the same key shape as the revisions store, and
deliberately NOT the action keyspace: an action id is chosen by whoever originates a write and is
never re-derived or format-checked by the storing node, so no reserved action-id convention could
survive a client or peer picking that exact id. Every `RawStoreDriver` backend carries the proofs
store natively (its own map / subdirectory / table / tag byte / object store), and beside it a
commit proofs store keyed by the proof's `messageHash` (`RawStoreDriver.getCommitProof`).

**A proof is stored once per node, and each revision it covers refers to it.** A proof lists every
block its commit changed, so a copy beside each block grew the bytes a commit retains with the
square of its block count: a bulk import grew a file store to 7 GB, 94% of it duplicate proofs
(GitHub #60). `KvRawStorage.saveBlockProof` in `packages/db-p2p/src/storage/kv-raw-storage.ts`
writes the proof to the commit proofs store under its `messageHash`, then writes the revision's
proofs-store entry as a reference to it (`ProofRef` in
`packages/db-p2p/src/storage/i-raw-storage.ts`). Target before reference, so by the flush
contract's prefix rule a reference never survives a crash without its target. A proof already
stored under the hash is kept, so the first proof stored for a message serves every block of that
commit (the accepted-tradeoff `NOTE:` at `KvRawStorage.storeCommitProofIfAbsent`), and a memo of
the hashes a store has written makes a commit of N blocks read and write the shared record once.
`getBlockProof` resolves the reference; an entry holding a whole proof, which is what every build
before this change wrote, is read as it is and never rewritten. Nothing checks the hash against
the proof's message on the way in: every proof that reaches storage was built on this node from its
own consensus record, minted by it, or verified, which recomputes the hash; and a wrong reference
would fail closed at `servableProof`, which checks that the proof's message names the revision it
serves. Who gets a proof, and what the repair, push and claim paths read, are unchanged:
`getBlockProof` returns the same artifact. Measured on one solo node with file storage (5 commits
of 500 rows into one table of a key and eight text columns, with 4 secondary indexes): the proofs
went from 834 files and 26.3 MB, 2.2 times the rest of the block store, to 834 references and 14
proofs in 196 KB.

Proofs survive `pruneMaterialization` (which trims superseded materialized copies but retains
revision records), and a stored proof is kept as long as any revision refers to it. Revision
records and their proofs are kept indefinitely: no revision-delete site exists today, so nothing
counts references either. A sweep that drops revisions must count or sweep the commit proofs it
leaves unreferenced, an arm of backlog `feat-cold-range-transform-offload`. A proof cannot be cut
down to one block's claim, on the wire any more than in storage, because its signatures cover the
whole message (`computeClusterMessageHash`, `computeClusterCommitHash`) — so what the wire saves is
repetition, not size: a push names a proof its peer already holds (next paragraph), and a repair
answer carries each proof once for the whole response however many of that commit's blocks it
answers about (the paragraph after it). The landing paths that skip
`internalCommit` — an idempotent re-commit of the same
`(actionId, rev)`, a Crash-D3 block whose lost `setLatest` `recover()` redoes, and a certified push
of a revision this node already holds — back-fill a missing proof under the same rule.
`saveReplicatedBlock` persists a proof only when its caller verified it against the exact bytes
being saved — the reconcile path is one such caller, and `BlockTransferService.handlePush` is the
other (see **Certified push** below).

**A proof crosses the push wire once per peer and commit.** The first block of a commit pushed to a peer carries the proof; every later block of that commit NAMES it by its `messageHash` (`BlockTransferRequest.proofRefs` in `packages/db-p2p/src/cluster/block-transfer-service.ts`), and the receiver resolves the name out of the commit-proofs store it filed that proof in when it accepted the commit's first block (`StorageRepo.getCommitProof`, keyed by the message alone, so any block of the commit having landed is enough). In the case GitHub #60 reported — one 528 KB proof covering 3,383 blocks — copying that commit to one new peer put about 1.7 GB of proof on the wire beside the blocks, by arithmetic on the stored sizes rather than a wire measurement; it now puts 528 KB. **A reference extends the sender no trust.** The resolved proof goes through the same single `certifyContent` call an inline one does — the signatures and thresholds, the claim matching the declared `(rev, actionId)`, and the declared digest matching the pushed bytes — and the claim step is never memoized, so a proof the receiver genuinely holds, presented for a block or revision it does not certify, still fails `claim-not-in-message`. Which proofs each peer has been shown is the sender's own bounded, non-durable memory of `(peer, messageHash)` pairs, keyed on the node's own store so two nodes in one process never share one (`packages/db-p2p/src/cluster/peer-proof-memory.ts`). Being wrong either way is cheap and self-correcting: a receiver that cannot resolve a reference — it restarted, it never retained that proof, or its store resolves no references at all — answers the hash in `BlockTransferResponse.unresolvedProofs`, and the sender records that and pushes that block once more with the proof inline, so the block lands a round trip later rather than not at all — and a peer that answers that way twice for one proof stops being named at all, so a store that resolves no reference costs a bounded handful of extra round trips rather than one per block; a sender that does not know a peer holds a proof simply sends it, which is what every push did before. The retry keys off `unresolvedProofs` and never off `missing`, so a receiver migrating with `requirePushCertificate: false` that took the block uncertified still gets the proof, which the back-fill below attaches to the revision it just landed. A receiver on this build answers `unresolvedProofs` on every response to a request that named a proof, empty when every reference resolved, so a response to such a request without the field comes from a build that predates references — 1.28.0 and earlier, which share this request shape but ignore `proofRefs` and, under the strict default, refuse the block as uncertified. The sender counts every reference such a response answered as unresolved and pushes the block once more with the proof inline, so each commit costs a node on that build two extra round trips before the sender stops naming that commit's proof to it.

**A proof crosses the repair wire once per response.** A latest-revision consult asks about up to 32 blocks (`MAX_CONSULT_BATCH_BLOCKS`) and is answered with one archive per block, each of which used to carry the whole proof for the revision it served — so an answer about 32 blocks of one commit repeated one proof 32 times. That was not only waste. Proofs sit outside the content budget the answers are fitted to (`CONSULT_RESPONSE_CONTENT_BUDGET_BYTES`, which measures block bytes), so 32 copies of a proof covering a few thousand blocks came to more than the 8 MiB frame both sides frame the response under (`MAX_BLOCK_MESSAGE_BYTES`): the response could neither be encoded nor decoded, and the whole consult failed rather than one block of it. Reading several blocks of one large commit is an ordinary thing to do, so that was a liveness hole. Now a revision entry may NAME its proof instead of carrying it (`ArchiveRevisions.proofRef` in `packages/db-p2p/src/storage/struct.ts`), and the response carries one table of the proofs its archives reference, keyed by each proof's `messageHash` (`SyncResponse.proofs` in `packages/db-p2p/src/sync/protocol.ts`). `dedupeResponseProofs` (`packages/db-p2p/src/storage/block-archive.ts`) moves the proofs out as a response is built — applied to both answer shapes, the batched consult and the single-archive repair fetch, so there is one response shape rather than two — and `hydrateResponseProofs` (same file) resolves them back in `SyncClient.requestBlock`, the one seam a sync response crosses into this process, so no consumer of an archive ever sees a reference. Measured: ten answers, each about a block of a different commit over 7,000 blocks, came to 9.5 MB of response inline and 1.9 MB after the pass (`packages/db-p2p/test/block-archive-proof.spec.ts`). What bounds the table is `CONSULT_RESPONSE_PROOF_BUDGET_BYTES`, a quarter of the frame: proofs are admitted in answer order while their JSON sizes fit it, the first always admitted so a one-block answer is unchanged, and a proof past it is left out — the entries that would have named it are served proof-less, which is the pre-proof shape every consumer already tolerates. Leaving an unadmitted proof inline instead would put back the bytes the budget exists to keep out of the frame. The dedupe deliberately runs AFTER the content fit, so the content budget still measures each archive with its proof inside it and a response carrying a large proof fits less content than it strictly could: a block answered without its bytes is simply asked for again (`'size'` is documented as a reason the asker must follow up on), whereas an over-full frame loses everything.

**A reference is not a pairing a serving peer gets to choose.** `ArchiveRevisions.proof` used to claim that keying the proof inside the revision entry made it impossible, "by construction of the wire shape alone", for a serving bug or a hostile peer to pair a genuine proof with a different revision. With a reference the shape no longer forbids that, and the comment now says so rather than leaving a guarantee the shape does not back. What does the work instead: the only producer of a reference builds its table FROM the entries it rewrites, so an entry's reference is the hash of the proof that was in that entry; the reader uses a table entry only when it is filed under its own `messageHash`, which is what makes "the key is the proof's hash" true at the one seam a reference crosses rather than something the sender asserts; a reference naming nothing usable leaves the entry proof-less, never mis-paired; and a proof is evidence of nothing until a consumer verifies it against the claim it was served for, which `verifyBlockCommitProofClaim` does with its claim step never memoized. Presence was never evidence. Hydration itself does no cryptography, and a hostile table is bounded by the same frame cap the response is decoded under, with each proof still capped at `MAX_PROOF_SIGNERS` before any signature work. A peer on an older build sends inline proofs and no table, and such a response comes back exactly as it was; an older asker sent references reads proof-less archives and falls back to corroboration, the degradation the pre-proof path already defines. Nothing of this reaches storage: `BlockStorage.saveRestored` copies a revision entry field by field, so it ignores a reference for the same reason it ignores a proof.

**Back-filling onto an already-held revision.** When a certified push names a revision this node
already holds, `BlockStorage.saveForwardRevision`'s monotonic guard makes the save a no-op, so
nothing — including the proof — is written there. `StorageRepo.saveReplicatedBlock` back-fills it
instead, on its non-advancing branch, when the push and the held revision agree on **both** `rev`
and `actionId`. This is deliberately one layer above the guard: the proof was verified against the
*pushed* bytes, while a back-fill attaches it to this node's *held* materialization, and a diverged
holder's bytes at the same `(rev, actionId)` may differ. Routing it through
`persistProofIfContentMatches` is what withholds the proof in that case; storing it would make this
node serve content that fails its own proof, and `digest-mismatch` is **attributable** in
`certified-claims.ts`, so every receiver would penalize it. A held revision *newer* than the pushed
one is never back-filled — `servableProof` only serves the proof for `latest.rev`, so it would be
keyed to a revision this node will never serve. Without this, a node that landed a revision
proof-lessly (a legacy uncertified push, a corroboration-only heal) stayed a corroboration-only
holder for it even after valid evidence arrived — exactly the certification decay the certified-push
work exists to stop.

**On the repair wires.** Both block-repair wires now carry the stored proof, so a requester can
check a lone holder's claim with no second holder to corroborate against:

- *The archive wire.* `ArchiveRevisions` (`storage/struct.ts`) carries `proof?` **inside** the
  revision entry, so the proof and the `(rev, actionId)` it certifies travel together — or, for a
  response answering several blocks of one commit, `proofRef?` names the proof in the response's own
  table, resolved back into the entry before any consumer sees the archive (*A proof crosses the
  repair wire once per response* above). `serveBlockArchive` attaches the proof stored for the revision it
  ACTUALLY served, via `servableProof` — which fails closed to "no proof", never to "no archive",
  on a repo with no accessor, a throwing lookup, or a stored proof whose own message does not name
  this `(blockId, rev, actionId)` (`serve:proof-claim-mismatch`). The accessor is read off the repo
  the sync service is handed, so a node's `repoProxy` forwards `getBlockProof` to the LOCAL
  `StorageRepo` — a peer reports the proof it retained, never one re-fetched from its cohort.
- *The latest-query wire.* `latestClaimFromArchive` projects a `CertifiedActionRev` — the claim plus
  the proof, read off the same revision entry — and `CoordinatorRepo.queryClusterForLatest` carries
  it into `RevClaim.proof`.

The sync protocol carries a third thing: the lineage question repair asks a lone claimant ahead of
the group (*One-peer proofs* above). `SyncRequest.lineageOf` names, per block, the `(rev, actionId)`
to judge, and the serving node answers in `SyncBlockAnswer.lineage` from its own records
(`serveLineageAnswer` in `packages/db-p2p/src/storage/block-archive.ts`, the same cluster-skipping
read the two answers above are built from, so a peer reports what it derived itself, never what its
cohort says). A request carrying only the question gets no archive back. A peer on an older build
ignores the field and the asker reads its answer as `unknown` (`lineageFromSyncResponse`, same file),
which leaves repair adopting the higher revision as it did before the question existed. The answer
carries no proof and needs none: only the lone pair's claimants are asked, so a lying `excludes` can
only make the liar's own claim lose.

Absence stays legitimate and every consumer must behave exactly as it did before proofs existed:
a pre-proof revision, a member whose materialization diverged, and an un-upgraded peer all serve
none. A replica obtained by repair now DOES carry the proof onward — when the heal was *certified*:
the reconcile path verified the proof against the exact bytes it persisted
(`verifyBlockCommitProofContent` binds the declared digest to the served content), so the proof is
retained through `saveReplicatedBlock` → `saveReplica` → `saveRestored` and certification no longer
decays across repair hops. A corroboration-only heal persists none, and the
`RestorationCoordinator` restore wire — which verifies nothing — strips any proof a remote archive
attached before persistence (`BlockStorage.restoreBlock`): an unverified proof re-served as this
node's own would launder another peer's artifact as retained evidence.

Both repair paths now DECIDE with a proof. Each runs peer-attached proofs through the shared
certification layer (`cluster/certified-claims.ts`) — the read path in
`CoordinatorRepo.queryClusterForLatest`, the commit-path reconcile in
`cluster/reconcile-block.ts` — and `selectQuorumRev` / `selectQuorumBlock` weigh the resulting
`certified` verdicts: a lone holder whose claim (and, for content, whose exact bytes) a verified
cohort commit proof certifies is accepted where uncertified claims still need distinct-peer
corroboration. What layer 1 proves is that the listed signers signed — NOT that they are the
block's legitimate cohort; anchoring the signer set to the block's derived cohort is
`feat-cluster-membership-threshold-cert-anchoring` (the `ProofAnchoring` hook is observational
until then).

### Change Notification (Reactive Wake)

`StorageRepo` implements `IBlockChangeNotifier` (db-core). It is the single commit
funnel for both the coordinated and direct paths, so it originates a per-collection
"this collection changed" signal that lets reactive consumers wake without polling.

```
StorageRepo.commit()                       # critical section (block locks held)
  → internalCommit() returns collectionId  # newBlock.header ?? priorBlock.header (delete)
  → release locks (finally)
  → storage.flush()                        # once per consensus record, not per collection; strict,
                                           #   or with the cohort's window on a consensus apply (storage.md §6)
  → emitCollectionChanges()                # one CollectionChangeEvent per distinct collection,
                                           #   for every commit the group ran, in request order
StorageRepo.get()                          # read-driven promotion (context proves committed)
  → internalCommit() returns collectionId  # promotes a pending action that landed durably
  → storage.flush()                        # only when the read took a write latch
  → emitPromotions()                        # group by (actionId, rev), emit per group
```

- Subscribe via `onCollectionChange(collectionId, listener)` → idempotent unsubscribe.
- Events fire **after** locks release and the write group's flush, in commit order, fire-and-forget
  (never awaited); a throwing listener is isolated + logged. Ordering across concurrent
  commits / across collections is **not** guaranteed. A per-collection event can fire later than
  the call that landed it — see the hold below; the catch-all feed (`onAnyCollectionChange`) always
  fires at the end of that call.
- **Emission guarantee (Option A — emit eagerly):** a `CollectionChangeEvent` fires
  once for every block that becomes **durably committed** on this node, regardless of
  whether the enclosing `commit()` ultimately reports `success: false`, and regardless
  of whether the landing happened on a `commit()` or on a `get()`-driven promotion.
  Concretely this covers: (a) blocks `1..N-1` that landed before a mid-loop
  `internalCommit` throw on block `N` (the failed attempt emits for what landed; the
  retry rolls `N` forward and emits for it), and (b) a pending action promoted during a
  `get()` whose `context` proves it committed. Idempotent `alreadyDone` re-landings and
  stale partitions never emit, so each `pending → committed` transition emits exactly
  once — once, and for the per-collection feed possibly later than the landing, never
  twice and never not at all. The consumer does coarse whole-table invalidation, where
  over-firing costs only a re-query but a missed wake serves a stale view indefinitely —
  hence the asymmetry favors liveness.
- **A collection's wake waits for the action's other collections pending here.** A SQL
  table and each of its indexes are separate collections, and a transaction writing a row
  commits them under one action id — in one consensus record when they travel together, one
  record each when they cannot (`TransactionCoordinator.pendPhase` and `commitPhase` in
  `packages/db-core/src/transaction/coordinator.ts`). Either way a member applies each
  collection as its own `StorageRepo.commit` call: back to back within one record, or a few
  hundred milliseconds apart on a relayed link when they travel separately. A watcher
  woken by the table's event read the index from this node's own replica before the index's
  commit had applied, and found nothing; the index's own event wakes nobody (GitHub #47). The
  writer pends every collection before committing any, so at the moment the table's commit
  applies here this node already holds the index's **pending record under the same action id**,
  and that is the signal: `StorageRepo.emitCollectionChanges` holds an action's per-collection
  events while the action has an open **pend group** here — the blocks one `StorageRepo.pend`
  call saved for it, one collection's reservation — and releases them, in the order held and
  ahead of the releasing call's own events, when the action's last open group closes. A group
  closes when a block of it lands here (a commit, a read-driven promotion in `get`, or a replica
  of the action's revision through `saveReplicatedBlock`), when the writer's `cancel` names its
  blocks, or when a check after another collection of the action landed finds none of its blocks
  still holding the pending record. Groups rather than blocks, because a group already partly
  landed is the SAME collection mid-commit — the tail-then-sweep path, a mid-loop throw — whose
  eager emission (case (a) above) stays as it is; only another collection's untouched reservation
  holds a wake. The bookkeeping is pure state in `ActionChangeHold`
  (`packages/db-p2p/src/storage/action-change-hold.ts`); the storage reads and the timer stay in
  `StorageRepo`. What it costs: a single-collection action has one group, which its own commit
  closes by landing — no storage read, no delay, no timer. After a write group of a
  multi-collection action ends with groups still open, each open group costs one unlatched read
  of a pending record. An action whose collections travel as ONE commit record is applied inside
  one write group, whose change events all fire after its single flush, so by then every
  collection has landed: the first event's hold reads the action's other groups once, finds none
  of them still pending, closes them all, and nothing is held — the same wakes as before, after
  fewer reads than the sequence it replaces. A hold still does its work where the
  collections travel as separate records, which is the case it was built for. A held event is released at the latest `changeHoldMs` after it was first
  held (`StorageRepoOptions.changeHoldMs`, default `DEFAULT_CHANGE_HOLD_MS`, 10 s; `0` disables
  the hold), through one unref'd timer per action, so a writer that died between its commits
  costs a late wake rather than one that never comes. In memory only, capped (an evicted action's
  events are released, never dropped), with actions that pended and vanished aged out; a restart
  forgets every hold, which only means the next commit of an action pended before it wakes at
  once. Two residuals are accepted and recorded at their sites: a pend delivered to a member
  after another collection of the action already committed and emitted there holds nothing for
  that earlier event (`notePendGroup`), and a collection that lands after the timer released
  fires only its own listeners (`armHoldTimer`), which for a table tagged `optimystic.network_watch` is
  now covered — the vtab holds a network watch per collection of the table, and the watch service wakes
  a collection's watchers on its own landing in this node's storage, so the late index landing wakes the
  table after all; an untagged table still has the gap, and the remedy there would be the same
  per-collection subscription on the local feed rather than a longer hold. Nothing is held for an
  action with no pend group here — one pended before a restart, an `inv:` invalidation, a
  collection in this node's cohort whose sibling collection is not (larger groups; such a node
  behaves as before). The catch-all feed is never held: neither tail-rotation detection nor the
  owned-block feed wants a delay. (Cohort-topic origination, the feed's third consumer, resolves
  its commit certificate by the event's collection tail, so a held table event would still find
  the table record's certificate; holding it for origination was weighed and rejected — it would delay
  every multi-collection announcement, and it helps only where the machine announcing the table also
  stores that table's indexes, so it closes nothing when the table's tail group and the index's tail
  group are disjoint. The vtab watching each of its collections covers that case too; see *Reactive
  Watch Bridge* below.) Pinned by the "a hold while another
  collection of the action is still pending" cases in `packages/db-p2p/test/storage-repo.spec.ts` and end to end by
  `packages/quereus-plugin-optimystic/test/two-node-index-wake-consistency.spec.ts`.
- Exposed on the node as `node.blockChangeNotifier` — one of the handles declared by
  `OptimysticNodeAttachments` (`db-p2p/src/optimystic-node.ts`), which `createLibp2pNode`'s
  return type carries, so reading it needs no cast; the same surface carries
  `node.cohortReachability`, the offline queue's reachability gate (see *The offline queue*
  above). `NetworkTransactor`
  re-exposes it via an optional `localChangeNotifier` ctor option (no-op when absent).

#### Reactive Watch Bridge (Quereus vtab)

The `quereus-plugin-optimystic` virtual table bridges these notifications to
Quereus's reactive watch API, so a (remote or local) commit wakes
`Database.watch` / subscribe consumers without polling:

```
StorageRepo.commit → CollectionChangeEvent → transactor.onCollectionChange
  → OptimysticVirtualTable listener → Database.notifyExternalChange(table)
    → Quereus watchers fire (coarse, whole-table invalidation)
```

- **Transactor wiring.** `CollectionFactory` feeds the notifier into each
  transactor: the `network` transactor, built by `createNodeNetworkTransactor` in
  `packages/db-p2p/src/node-network-transactor.ts` (the function the node uses for its
  own reader of committed state, which is given no notifier), receives
  `node.blockChangeNotifier` as `localChangeNotifier`; the `local`/`test` transactors are themselves
  `IBlockChangeNotifier`s delegating to their `StorageRepo`. `mesh-test` is
  unwired (its `NetworkTransactor` gets no `localChangeNotifier`, so the
  subscription is an inert no-op). A transactor that can't observe local commits
  degrades gracefully — the consumer keeps fetching/polling.
- **Subscription identity.** The vtab's LOCAL subscription is on exactly one collection id —
  `CollectionFactory.getCollectionId(options)` = `parseCollectionId(collectionUri)`
  = the URI path (`tree://app/users` → `app/users`). This equals the
  `header.collectionId` stamped on every block (`TransactorSource.createBlockHeader`)
  and therefore the `CollectionChangeEvent.collectionId`. Index sub-collections
  (`<uri>/index/<name>`) carry their own ids and are NOT separately subscribed to on this
  feed — whole-table invalidation re-queries them anyway. What makes that re-query see the
  indexes is storage, not the subscription: a node holds the table's event until every
  other collection of the same action pending there has landed (see *A collection's wake
  waits for the action's other collections pending here* above), so the wake arrives when
  the table and its indexes agree, possibly later than the table's own commit applied.
  The schema tree (`tree://optimystic/schema`) is skipped (schema writes aren't
  data-watch events).
- **The network watch covers the table's whole collection set, because it cannot be held.**
  Origination fires on the root group member when a collection's commit applies there
  (`selfAppliedTail` over the catch-all feed, which is never held — holding it would delay
  tail-rotation detection too). A SQL transaction's table commit and its index commits are
  separate storage commits, announced by their own tails' storage groups, so a notification for
  the table can arrive before the index's commit has applied anywhere. The vtab therefore opens
  one watch per collection of the table rather than one for the table: the id
  `getCollectionId(options)` resolves, unioned with every collection this instance registered
  with the transaction bridge under the table's name — the main tree, each declared index tree,
  each synthesized unique-enforcement tree and the blob reference tree (`wantedNetworkWatches`
  and `applyNetworkWatch` in
  `packages/quereus-plugin-optimystic/src/optimystic-module.ts`, reconciled from the same
  registration funnel every path already goes through, so the watched set cannot drift from the
  collections the table maintains). Every watch calls the same listener, so a wake on any
  collection is the same coarse whole-table invalidation the table's own wake is. That buys two
  things:
  - **Woken again once the commit can be read whole.** The index's own landing is announced by
    its own tail's group, and the watcher holds a subscription for it, so a first wake whose
    index read came back empty is followed by a second within the time the index's commit takes
    — not within a tick.
  - **A tick backstop that sees the index.** Each collection is a watched subscription in its own
    right, so `ReactivityCollectionWatch`'s tick
    (`packages/db-p2p/src/reactivity/collection-watch.ts`) reads and compares its tail: an
    announcement that is lost, or never made (on a storage group of three or fewer only the
    member that coordinated the commit holds a full certificate —
    [reactivity.md §Origination point](reactivity.md#origination-point)), still wakes the watcher
    within one tick interval (30 s Core, 20 s Edge).

  Two consequences to know about. A wake can now arrive index-first, so a re-query can read an
  index entry whose row is not visible yet; the index-driven scan already skips an entry whose row
  is missing or no longer implies it (counted `rejected` on the `index:seek` trace), and the state
  is reachable anyway, since a table and its indexes are read as independent collections with no
  cross-collection snapshot. And each newly opened watch wakes its listeners once on its first
  committed-tail read — the service's open-the-watch-then-read promise — so a tagged table with
  three indexes fires four whole-table invalidations as it initializes rather than one; coarse
  invalidation, so that costs re-queries. On a subscriber that also stores the collections — every
  member of a group no larger than a cohort, the two-member case — these are early over-wakes and
  the held storage wake that follows is consistent. The subscriber that needs them is one that
  stores none of the table (a client node, `servesBlocks: false`), for which the network watches
  are the only wake there is. What they cost is one cohort registration and one watched tail per
  collection instead of per table ([reactivity.md §The node's watch
  service](reactivity.md#the-nodes-watch-service), *What a tick costs*).
- **Coarse invalidation.** `notifyExternalChange` fires every matching watcher as
  a global whole-table change: `full` watches fire with empty hits, `rows`/
  `rowsByGroup` watches surface their registered literals as possibly-changed.
  Over-firing only costs an extra re-query; it never misses a change.
- **Redundant self-wakeup (accepted in v1).** On a node that BOTH hosts AND
  authors a write, the local Quereus commit fires watchers precisely (tuple-level)
  via the normal post-commit path AND the storage funnel fires a coarse
  `notifyExternalChange`. The second is redundant but harmless. v1 does not attempt
  author-suppression; a future refinement could tag events with the authoring
  peer/actionId and let the vtab skip events it just authored.
- **A collection handle says when it adopted another writer's commit.** The storage
  event above is about a node's storage, not about what one handle reads. A handle's
  own signal is `CollectionInitOptions.onExternalCommits` in
  `packages/db-core/src/collection/collection.ts` (`Tree` takes it through
  `TreeCollectionOptions`): called once per refresh that adopted log entries another
  writer committed, a durable invalidation, or another lineage, with the revision
  adopted, from inside the refresh's await-free adopt step (`Collection.forgetAndAdopt`).
  So it fires whichever path refreshed — a read's pull-on-read, the offline drain's
  head commit, the coordinator's refresh between attempts — and never for the handle's
  own commits: a successful one is folded in and the held revision moves past it, a
  torn one is finished and consumed as the write's own, and one still on the network
  defers the refresh. An open walks nothing and reports nothing. Each handle reports
  what it adopted, so two handles over one collection in one `Database` report each
  other's commits — an over-report, never a missed one. It is what a materialized view
  over a table needs to tell "fallen behind" from "my own write" (GitHub #58).
- **A materialized view over the table is rebuilt when another writer's commit
  reaches it.** Quereus maintains a view row by row only for its own statements'
  writes, and a log entry does not reliably carry the old row, so row-level
  ingestion is out of reach; the plugin rebuilds instead. One
  `MaterializedViewFollower` per `Database`
  (`packages/quereus-plugin-optimystic/src/optimystic-adapter/materialized-view-follower.ts`)
  hears three signals, each synchronous and dropped when no view reads the table:
  *adopted* (the callback above, which `CollectionFactory.setExternalCommitsListener`
  binds to each tree's collection id, mapped to tables through `TransactionBridge.tablesOf`)
  marks the table dirty; *hint* (the storage event or network-watch wake above) fires
  for this machine's own commits too, so the follower pulls the table, which turns
  another writer's commit into *adopted* and its own into nothing; *changed* (a failed
  offline transaction's removal) marks the table dirty directly. The vtab's
  `handleCollectionChange` and the offline-mode controller reach it through
  `announceExternalChange`, so a site cannot tell the watchers and not the follower.
  Its run, never inside the callback that signalled: under the exec lock
  (`Database.ingestExternalRowWrite` with an empty result), skip while an explicit
  transaction is open and wait for its end (`TransactionBridge.whenTransactionIdle`),
  else pull every tree of each hinted or dirty table; then `refresh materialized view`
  each view reading a dirty table, a view after any owed view it reads. A rebuild that
  ran inside an explicit transaction (a `begin` queued ahead of it, seen from the
  view's `materialized_view_refreshed` event) is owed again once that transaction
  ends; one that fails is retried after 1 s doubling to 60 s per view. Signals during
  a run fold into it. Between the signal and the rebuild's commit, reads of the view
  answer from the old rows; keeping a view off every query until then needs a Quereus
  API (blocked ticket `a-materialized-view-can-be-kept-off-while-it-is-behind`). A
  table on the `network` transactor without `optimystic.network_watch` hears another
  machine's commit only when this node stores it or reads the table, so a view over
  it can stay behind until then; the follower warns once per view and table.
- **Double wake from storage and network (accepted).** On a node that both stores
  a table tagged for network change notification (below) and watches it, another
  machine's commit wakes watchers twice: once from the table's own storage listener,
  once from the watch service, which hears the same storage landing — and a third
  time when the network notification reaches the node before the local apply (the
  service wakes on a notification only for a revision nothing has woken it for). All
  are whole-table invalidations, so the cost is one or two extra re-queries; the
  vtab's listener and the service do not suppress each other.
- **A failed offline transaction is announced the same way.** Its rows leave this
  machine's view with no commit to announce them, so the offline-mode controller
  makes the same call for each table its removal changed, through the same
  error-isolating helper (`announceExternalChange` in
  `packages/quereus-plugin-optimystic/src/optimystic-adapter/external-change.ts`;
  [offline-sync.md §Removing an entry](offline-sync.md#removing-an-entry)).
- **Lifetime.** The subscription is established once after table init and released
  in `OptimysticModule.destroy` (DROP TABLE). It is deliberately NOT released in
  the per-statement `disconnect()` (a no-op that keeps the table initialized across
  statements) — doing so would kill reactivity after the first scan. Closing a
  `Database` without dropping its tables leaves the storage listener attached until
  the `CollectionFactory` is GC'd; its dispatch becomes a logged no-op once the
  `Database` is closed. A tagged table's network watches have the same span — opened by
  full initialization (never by the provisional committed-read pass), closed by DROP
  TABLE — and are also closed by `CollectionFactory.dispose` (so by `plugin.dispose()`),
  which closes every network watch the factory opened. Within that span the SET of them
  follows the table's collections, not the table's lifetime: `create index` opens one more
  and `drop index` closes it, each reconciled off the bridge registration the DDL makes
  (`reconcileNetworkWatch`). Quereus tells a vtab nothing
  when a `Database.watch` is added or removed, so the watch runs for the table's
  whole open life; the tag is the consent to that.
- **Host requirement.** Without the tag, only nodes that host the collection's
  blocks observe these commits; edge and client nodes that don't host blocks receive no
  push subscription and still fetch or poll ([§Client nodes](#client-nodes) says what a
  client, which hosts none, wakes on). A table declared `with tags
  ("optimystic.network_watch" = true)` also subscribes through its node's
  `node.reactivityWatch` (`CollectionFactory.watchCollectionOverNetwork` in
  `packages/quereus-plugin-optimystic/src/optimystic-adapter/collection-factory.ts`),
  whose wake is the same `notifyExternalChange` path — so a machine storing nothing
  of the table wakes too. The tag is read `=== true`, from the declaration and then
  from every `table_modified` the module hears (`OptimysticModule.followTagChanges`
  → `OptimysticVirtualTable.followSchemaTags`), so `alter table … set tags` starts or stops
  the watch on a running table. The same listener also saves the tags each event changed —
  table, column, named constraint and index — to the table's catalog record
  (`SchemaManager.persistTags` in
  `packages/quereus-plugin-optimystic/src/schema/schema-manager.ts`), since Quereus applies
  a tag change to its own catalog without calling the module, and `hydrate` rebuilds tags
  from that record; see [A first touch writes only what the table owes](#a-first-touch-writes-only-what-the-table-owes)
  for why it saves no more than that. The vtab opens and closes the watch through one
  serial queue, so a tag flipped while an open is in flight is applied after it. It
  needs a node built with `cohortTopic.enabled` (the plugin-level `cohort_topic` for
  a node the plugin builds); without one — or on a non-`network` transactor — the
  table logs one warning and keeps local wakes only. The node the plugin builds runs
  `clusterSize: 1`, so its own commits carry no commit certificate and are never
  announced (see *No retained cert* below): it can watch, but does not wake others.

#### Cohort-Topic Origination Bridge (networked reactivity)

The same `StorageRepo` change signal is also the **origination point** for *networked*
reactivity (and, later, matchmaking): a commit landing on a node that applied the
collection's log tail — a member of the tail block's storage group, which is the reactivity
topic's root group — is emitted into the cohort-topic substrate so notifications can fan out
across the network — not just to in-process subscribers.

```
ClusterMember.handleConsensus            # consensus reached on a commit op
  → captureCommitCert(record)            # build CommitCert from record.commits (cluster-repo.ts)
  → onCommitCertificate(actionId, cert, tailIds)
                                         # → CommitCertStore.put, one entry per tail the record commits
                                         #   (BEFORE storageRepo.commit)
  → storageRepo.commit(...)              # critical section; emits CollectionChangeEvent at the end
StorageRepo.onAnyCollectionChange        # catch-all feed (every collection, not per-id)
  → makeCohortTopicChangeNotifier        # the bridge (cohort-topic/change-bridge.ts)
     → observeTailCommit(event)          # every event naming a tail, gate or no gate: rotation detection
     → selfAppliedTail(event)?           # tail-less event, or a commit that landed only non-tail blocks
                                         #   here → no-op; the tail among event.blockIds means this node is
                                         #   in the tail's storage group (the announcing group), no ring read
     → extractCommitCert(event)          # makeClusterCommitCertExtractor → CommitCertStore.get(actionId, tailId)
     → CohortTopicService.onLocalCommit(event, commitCert)   # reactivity originates from here
```

- **Catch-all feed.** Origination must fire for *every* member commit, but
  `onCollectionChange(collectionId, …)` requires a known id and the bridge cannot
  enumerate collections. So `StorageRepo` exposes `onAnyCollectionChange(listener)`,
  fired alongside the per-collection listeners for the same `(pending → committed)`
  transitions. The bridge subscribes to it once for the node's lifetime.
- **Commit cert is authoritative; the notification is a hint.** The bridge forwards the
  cluster commit certificate (`CommitCert { thresholdSig, signers, minSigs }`)
  **unchanged** into `onLocalCommit`. Reactivity reuses `thresholdSig` bit-for-bit as a
  notification's signature and **never re-signs** (see `docs/transactions.md` §Design
  Decision 12). The cert is captured into a bounded TTL `CommitCertStore` *before* the
  commit is applied, because `StorageRepo.commit` emits the change event synchronously at
  the end of the call — so the cert must already be retained when the bridge resolves it.
  No retained cert (e.g. an idempotent re-commit) → the bridge skips origination rather
  than fabricating an unsigned one.
- **One cert per collection tail, not per action.** A transaction writing a table and its
  indexes commits them under one action id: as one consensus record (a batch) with one
  certificate when they travel together, as one record per collection — each signed by its
  own tail's cohort — when they cannot. A member in both cohorts can apply two such records
  concurrently, so a store keyed by action alone handed the table's event the index record's
  certificate, which a subscriber judging the table tail's root group refuses. The store keys
  each certificate by `(actionId, tailId)` for every tail its record commits
  (`committedTailIds` in `packages/db-p2p/src/cluster/commit-cert.ts`, the same test
  `selfAppliedTail` applies to the event), and the extractor reads it by the event's tail. A
  record that commits no tail — a sweep of a collection's non-tail blocks — retains nothing,
  since its events never originate. An invalidation's certificate names no tail and is kept
  action-wide; `get` falls back to it only when no per-tail entry exists, and commit records
  never write one.
- **Decorator, not a replacement.** `makeCohortTopicChangeNotifier` returns an
  `IBlockChangeNotifier` that the `NetworkTransactor` takes as its `localChangeNotifier`;
  its `onCollectionChange` delegates straight to the `StorageRepo`, so the Quereus
  reactive-watch path above keeps working unchanged. Origination runs independently on
  the catch-all feed, regardless of whether anyone subscribed per-collection.
- **Wiring status (live, opt-in).** `createLibp2pNodeBase` now constructs the cohort-topic
  host and attaches the bridge when `cohortTopic.enabled` is set (default OFF). On an enabled
  node it: creates a `CommitCertStore` and composes its `put` into the `onCommitCertificate`
  sink threaded to `ClusterMember` (so the consensus cert is retained before the change event
  emits); post-assembly builds the host (`createCohortTopicHost`) over the running node + FRET,
  with root placement bound to the key network's storage rule (`servingCohortAt` in
  `packages/db-p2p/src/libp2p-key-network.ts`, the same assembly `findCluster` places a block with)
  and the consensus `superMajorityThreshold` as the root quorum ratio — so a reactivity topic's root
  is its tail block's storage group ([reactivity.md § Origination point](reactivity.md#origination-point));
  and installs the bridge as `node.blockChangeNotifier` via `attachCohortChangeBridge`, whose gate is
  `selfAppliedTail` — making origination live for **all**
  collections created on the node, since the Quereus collection-factory captures that notifier
  once. The host is exposed as `node.cohortTopicHost`. A node **without** `cohortTopic.enabled`
  keeps the bare `blockChangeNotifier = storageRepo` at zero cohort cost (no host, no cert store).
  When enabled, a missing FRET service or a host-construction failure **hard-fails** node startup
  (the operator opted in) — and, like every failure after `node.start()`, it **rolls back**: the
  factory stops the started node before rejecting with the original error, so a rejection never
  leaves a running node the caller has no handle to stop (`test/startup-rollback.spec.ts`). Rollback
  unwinds only what has a stop wrapper installed at the moment of the throw, which is why each
  wrapper is registered immediately after the resource it releases rather than at the end of the
  block. Node teardown releases the catch-all subscription and stops the host
  (clearing the gossip timer, unhandling the protocols) before transports close.
  - **Now end-to-end live** (`reactivity-notification-transport`). The enabled block also composes
    the reactivity notification transport onto the host: a `ReactivityOriginationManager` installs
    `onLocalCommit` (so the bridge's invocation builds a `NotificationV1` from `(event, commitCert)`),
    a `ReactivityForwarderHost` fans that frame out over the `/optimystic/reactivity/1.0.0/notify`
    protocol to direct subscribers + child cohorts (keeping forwarding state per root — per log tail block
    it served, keyed by that tail — and only for a root with at least one subscriber — see
    [reactivity.md § Forwarder-cohort state](reactivity.md#forwarder-cohort-state-per-root-served)),
    inbound notify frames route by topic to a
    node-level `ReactivitySubscriberRegistry` (exposed as `node.reactivitySubscribers`) for the
    subscriber role, and a `ReactivityPushStateGossipDriver` rides the host's cohort gossip transport
    for intra-cohort push-state convergence. The subscriber-id / dial-target space is the canonical
    peer-id string (the transport dials with `peerIdFromString`). Teardown stops the gossip timer,
    unsubscribes the inbound notify handler, and unhandles the reactivity protocols before the host
    stops. A notification names its collection by the base64url of the collection id's UTF-8 bytes
    (`reactivityCollectionIdBytes` in `packages/db-p2p/src/reactivity/topic-bytes.ts`), not by the id
    itself: a real collection id is a path such as `app/users`, which fails the notification's wire
    validation on the receiving node.
  - **A host subscribes through `node.reactivityWatch`** (`network-collection-watch-service`).
    `ReactivityCollectionWatch` in `packages/db-p2p/src/reactivity/collection-watch.ts` is the typed,
    host-facing surface over all of the above — present exactly when `cohortTopic.enabled` built a host.
    `watch({ collectionId, tails, onChange })` returns at once; in the background the service keeps
    one subscription per collection (shared by every watch of it on the node), registers its one manager in
    the subscriber registry under the collection's topic and with the cohort under the tail block as the
    root key, renews it, and has it follow the tail when the log starts a new block (a registration at the
    root registers again under the new root key; one below the root only updates its root key). The first committed tail the service reads for a collection wakes its watchers once (it
    cannot know what a caller read before then), so a caller opens the watch and then reads. The
    service also ticks, on one timer at the renewal cadence (30 s Core, 20 s Edge), and reads every
    watched collection's committed tail: a revision above the last one the watchers were woken for wakes
    them, and a different tail block is followed. That check is what turns a lost notification, a
    failed registration, an unannounced rotation or a commit nobody announced into one tick of delay
    instead of a watcher that never wakes. It costs one read per tail reader per tick, naming every
    collection that reads through it: `tails` is a `CollectionTailReader`, the service groups watches by
    reader identity, and `committedTailReader` in the same file — `Collection.readCommittedTails` in
    `packages/db-core/src/collection/collection.ts` over one transactor — answers a group whose logs
    stayed on their tail blocks in one request. It opens no collection handle, so it cannot replay a
    table's staged actions. All but one tick in `verifyEveryTicks` (default 10) mark that read
    `skipWindowConsult`, so on a node that stores the collections an idle tick is answered from its own
    copy and sends no request beyond the renewal; the verifying tick's consult is what repairs a copy that
    missed a commit nobody announced. The node also hands the service its `StorageRepo` as
    `localChanges`, and a change landing in this node's storage wakes the collection's watchers whatever
    its revision, since a notification routinely reaches a node that stores the collection before the
    local apply does; a notification now wakes only for a revision nothing has woken the watchers for. A host builds one reader per transactor and passes it to every watch; the
    Quereus plugin does (`CollectionFactory`'s `tailReaders`). The cost and the recovery bound are in
    [reactivity.md § The node's watch service](reactivity.md#the-nodes-watch-service). The stop
    wrapper stops the service first, ahead of the rotation scheduler and the host. The Quereus plugin
    uses it for tables tagged `optimystic.network_watch`, one watch per collection of such a table
    (see *Reactive Watch Bridge* above).
  - **Tail rotation is now live** (`reactivity-rotation-host-wiring-e2e`). The bridge hands every commit
    event that names a tail — ahead of, and whatever becomes of, its tail-applied gate — to
    `ReactivityOriginationManager.observeTailCommit`, which remembers per collection the tail this node last
    applied a commit for and, when a later event names a different tail, fires
    `forwarderHost.markRotated(oldTail, { newTailId, effectiveAtRevision: event.rev }, now)`, keyed by the
    old tail as the forwarder host keys a root's state (an older commit naming the old tail that lands after
    the rollover is ignored). It sees every tail-bearing commit, not only the ones
    this node announces, because a machine only in the old tail's group never applies a commit naming the new
    tail: what it applies is the rollover's rewrite of the old tail block's `nextId`, whose event names the
    new tail. So that machine drains and releases the old root too. This is the authoritative live-node
    rotation signal, because the pre-announce `rotationHint` cannot be built without a
    knowable successor tail id (random block ids; gated on `6.5-block-id-derivation`). The enabled block binds
    that `markRotated` seam, binds the recover serve's `rotationFor` to `forwarderHost.rotationRedirectFor` (so
    a recover reaching the draining old tail returns a `kind:"rotated"` redirect), and constructs + exposes an
    unref'd-timer `RotationReRegistrationScheduler` as `node.reactivityRotation` (torn down in the stop wrapper
    before `host.stop()`). The scheduler is driven by the watch service: a manager that learns of a
    rotation schedules through it, and its `reRegister(plan)` is `ReactivityCollectionWatch.reRegister`,
    which has the collection's one manager follow the new tail: the topic is stable, so the handler stays
    and only a registration at the root sends a new register frame. A manager learns of a rotation only
    from a recover redirect, though — a subscriber at the old root is not sent the new root's
    notifications — so the usual mover is the watch service's own tick, which reads the tail and follows
    whatever block it finds. Anticipatory warm-up on a live node is signal-only
    (logged; no successor coord is fabricated).

## Mutation Contracts

### Functions That MUTATE In-Place
| Function | Mutates | Notes |
|----------|---------|-------|
| `applyOperation(block, op)` | block | Caller must clone if original needed |
| `applyOperations(block, ops)` | block | Calls applyOperation for each |
| `applyTransform(block, transform)` | block | Uses applyOperations internally |
| `apply(store, block, op)` | block | Also records op in store.transforms |

### Functions That CLONE
| Function | Returns | Notes |
|----------|---------|-------|
| `withOperation(block, op)` | new block | Safe alternative to applyOperation |
| `CacheSource.tryGet()` | structuredClone | Prevents cache corruption |
| `CacheSource.peek()` | structuredClone | Recency-neutral read; callers apply ops to the result |
| `Tracker.tryGet()` for inserts | structuredClone | Inserts are cloned on retrieval |
| `Tracker.peekMaterialized()` | structuredClone | Clones the staged insert, and the pinned base, before `applyTransform` mutates either |
| `Tracker.update()` → `BasePins` | structuredClone (via `CacheSource.peek`) | The pinned committed base is a clone, and stays pristine: every use re-clones it |
| `Tracker.update()` on a staged value it does not own | structuredClone of the inserted block, array copy of the update list | Copied once, before the first change, so a snapshot sharing the value keeps it as captured. A plain array copy is enough because a staged operation is never changed once pushed |
| `Tracker.absorb()`, `Tracker.refold()` | structuredClone of each inserted block and operation it keeps | The child's transforms and the deltas handed in stay the caller's: `absorb` returns the child's, which `Collection.stageInto` keeps as the record of what an action staged |
| `copyTransforms(transforms)` | deep copy | For anything that is not a staged-state snapshot: a per-attempt tracker, the invented baseline, a head attempt from a segment's delta |

### Functions That Share
| Function | Returns | Notes |
|----------|---------|-------|
| `Tracker.shareTransforms()` | new outer maps and `deletes` over the same staged values | The capture behind `Collection.snapshotPending`. The tracker gives up owning every value, so it copies each before changing it again |
| `shallowCopyTransforms(transforms)` | the same, without touching any tracker | `Collection.restorePending`'s verbatim arm and `Collection.createReadTracker`, over a snapshot's values. The new maps are what let one snapshot be restored twice; a tracker handed them owns none of the values |
| `sharedTransformForBlockId(transforms, blockId)` | one block's transform over the same inserted block and update list | For a caller that only reads the result, or serializes it at once, and keeps nothing of it: `StorageRepo.pend`, which classifies each block and hands its transform to storage to encode. Anything that applies or keeps the result takes `transformForBlockId`, which copies |

### Storage Clone Requirements
**Memory storage MUST clone on get/save** to prevent cross-revision contamination:
```typescript
// CORRECT - memory-storage.ts
getMaterializedBlock(): return structuredClone(stored);
saveMaterializedBlock(block): store(structuredClone(block));
```

## Key Invariants

### Block Identity
- `blockId` = random ID (base64url; `randomBytes(32)`, `packages/db-core/src/transactor/transactor-source.ts`), immutable — not a content hash
- A block's **routing key** is the raw utf8 of its id — `routingKeyForBlock` in `packages/db-core/src/network/routing-key.ts`, typed `RoutingKey` so the key network's `findCluster` and `findCoordinator` accept nothing else. The key network hashes it exactly once into a ring coordinate; callers never pre-hash. Every party that asks which peers are responsible for a block — the writer's `NetworkTransactor`, `CoordinatorRepo`'s responsibility check, a cluster member re-deriving its cohort, `RepoService.checkRedirect` — lands on the same ring position only because all of them hand over these bytes. While the transactor pre-hashed and the servers did not, every network wider than one cohort sent the writer to the wrong machines; no fixture no wider than its cohort can see that, which is why `packages/db-p2p/test/routing-key-convention-divergence.spec.ts` builds wider rings.
- A blob's routing key is the 32-byte SHA-256 digest inside its reference — `routingKeyForBlob` in `packages/db-core/src/network/routing-key.ts` — handed to the key network as is and hashed once there into a ring coordinate, as a block's key is. The two kinds of key are never told apart: an equal key means only the same placement ([blobs.md §Placement, copying and durability](blobs.md#placement-copying-and-durability)).
- `actionId` = transaction identifier, unique per commit
- `rev` = revision number, monotonically increasing per block

### Transform Ownership
- `Transforms.updates[blockId]` arrays and `Transforms.inserts[blockId]` blocks must NOT be shared between consumers. The exceptions are in [Functions That Share](#functions-that-share): a staged-state snapshot and what is built from it, safe because `Tracker` is the only thing that changes those values and it copies one before changing it; and one block's transform for a caller that reads or serializes it at once and keeps nothing (`sharedTransformForBlockId`)
- `copyTransforms()` and `transformForBlockId()` must deep-clone both `insert` and `updates`
- JSON serialization over network creates implicit deep copies

### Staged Edits Keep Their Base
- **What a read returns for a block is what the read cache then describes for it.** `CacheSource.tryGet`
  decides in one step (`admit` in `packages/db-core/src/transform/cache-source.ts`) both the content
  the reader gets and what `peek` / `getCachedRevision` say for that id afterwards. An answer the
  cache will not keep — below its floor, or overtaken while in flight — is returned only when nothing
  is held for the id; otherwise the reader gets the held content, of two answers the higher revision
  being the truer. An LRU-evicted id keeps its revision entry on purpose: it is the revision of the
  content last served, which is what a write staged over the evicted read must name.
- **The base of a block's staged updates is fixed when the first update is staged and is never
  replaced while updates remain staged.** `Tracker.update` pins the cache's revision (and content,
  when resident) at the first operation for an id (`pinBase` in
  `packages/db-core/src/transform/tracker.ts`). A later change of what the cache holds for the id is
  re-judged by revision (`revalidatePin`): the same revision refreshes the pin, a different one — or
  none — marks the base **moved**. A moved base is never repaired by re-pinning or by falling back to
  the live cache: the pend would then declare a base the operations were not built on, the one
  direction the storage-side guard cannot catch. `Tracker.stagedBaseRevs` names the pinned revision
  for every update-only block (moved or not); `Tracker.movedBases` lists the moved ones. The pins
  travel with the operations wherever the operations travel: an atomic's flush into its parent
  (`Tracker.absorb`) hands over the atomic's pins as the bases of the flushed operations rather than
  re-probing a cache that may have moved on, and a staged-state snapshot
  (`Collection.snapshotPending` / `restorePending`) carries them and restores them on the verbatim
  arm, so a rollback never pairs operations with the bases of some later re-stage. The replay arm
  restores none: it re-stages the operations, and each re-staged update pins the base it was just
  computed against (see [Staged actions are segments](#staged-actions-are-segments)).
- **A pending action is never pended over a moved base; it is re-staged first.**
  `Collection.restageIfBasesMoved` in `packages/db-core/src/collection/collection.ts` runs before
  every attempt of `syncAttempts` and at the top of both coordinator commit spans (`commitOnceLatched`
  and `execute` in `packages/db-core/src/transaction/coordinator.ts`, before the pre-commit snapshots
  and the log append): one read per pinned block the cache does not retain (a below-floor answer, so
  storage may have caught up with no log movement), one cache probe per pinned block, and a replay of
  the pending queue if any base moved (logged as `collection:restage-moved-base`). `mustReplay` has
  the same test as its third reason, beside conflicts and a revision advance. A head commit's
  tracker is re-judged the same way before each of its attempts (`Collection.headTrackerFor`), and
  rebuilt rather than replayed, since it holds the head segment alone.

### Every Write Carries an HLC
Every write carries the hybrid logical clock value its writer minted, in three places: its log entry (`LogEntry.hlc`, read through `hlcOf` in `packages/db-core/src/log/struct.ts` because an entry stored before the field has none), its transaction (`Transaction.hlc`, minted at commit after the read set is final, and folded into the transaction id and client signature), and each pend of the write (`PendRequest.hlc`). It extends the identity rule of *A write's log append is a fixed function of the write and the revision it is requesting*, below: minted once per write beside the action id and timestamp (`WriteIdentity.hlc` in `packages/db-core/src/collection/write-attempts.ts`), and re-sent unchanged by every retry. A node's clock (`HlcClock` in `packages/db-core/src/hlc/clock.ts`, one per node, `node.hlcClock`) never issues below an HLC the node observed, and it observes exactly three things: the highest HLC a refresh's log walk read (`Collection.forgetAndAdopt` in `packages/db-core/src/collection/collection.ts`), the highest in the log tail block an open read (`Collection.attachToLog`, same file), and the HLC of every pend the node stores (`StorageRepo.pend` in `packages/db-p2p/src/storage/storage-repo.ts`, which also measures how far each pend's HLC sat from local time, refusing nothing). Nothing orders, admits or hides a write by it yet; the revision is still the order. See [crdt-sync.md §Stage 1](crdt-sync.md#stage-1--introduce-hlc-on-every-transaction).

### Every Write Carries a Lane
Every write carries its lane: `serializable`, the quorum lane, where the cohort must agree before the write commits and the revision order decides every conflict, or `convergent`, the merge lane, where one machine may commit the write alone and merge it into other machines' concurrent writes later because the invariants it is responsible for survive a merge (`Lane` in `packages/db-core/src/lane/lane.ts`; [crdt-sync.md §Stage 5](crdt-sync.md#stage-5--tunable-per-collection)). Convergence is a property of the operation, never of the system, and idempotence is not the criterion: setting a field is idempotent and still needs a tie-break under concurrency, while an increment is not idempotent and merges fine. The lane rides on the HLC's carriers, one value for every participant of a write: the action entry (`ActionEntry.lane`, read through `laneOf` in `packages/db-core/src/log/struct.ts`, since an entry stored before the field has none and every write then was serializable), the transaction (`Transaction.lane`, folded into the transaction id and the client signature, whose version is now `txsig:v3`), and each pend and commit of the write (`PendRequest.lane`, `CommitRequest.lane`, optional on the wire for an older writer, where absence means "not stated", never a lane). It is minted once per write beside the action id, timestamp and HLC (`WriteIdentity.lane` in `packages/db-core/src/collection/write-attempts.ts`) and re-sent unchanged by every retry, the re-send of a torn attempt included (`InFlightCycle.lane`), so two attempts at one `(action id, revision)` stay byte-identical. Its source is the caller's classification when one is given (`SyncOptions.lane`, which `TransactionSession.commit` folds into the transaction; the SQL bridge computes one per statement from the statement's write description and the table's `optimystic.profile` and `optimystic.merge` tags — `laneOf` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/lane.ts`, folded once at commit by `TransactionBridge.openLane` and handed to every commit route, see [transactions.md §Which lane a transaction takes](transactions.md#which-lane-a-transaction-takes)), else the collection's own declaration: `CollectionInitOptions.merge`, a `ConvergentMerge` in `packages/db-core/src/collection/collection.ts` naming the lane of each action (`laneOf`) and, optionally, the convergent lane's rebase hook (`filterConflict`, the hook that used to stand alone on the init options, now offered only an action the declaration classifies convergent; a serializable action is kept as-is through a refresh, since its guards decide on replay). A collection with no declaration is strong, every action serializable. `Diary` declares append-only convergent (`diaryInit` in `packages/db-core/src/collections/diary/diary.ts`); `Tree` declares nothing, and its opener may (`TreeCollectionOptions`). A queued offline entry's lane is fixed at enqueue (`OfflineQueue.enqueue`: the caller's, else the stricter of its sealed collections' declarations over what each sealed), journaled (`JournalEntryRecord.lane`), re-supplied on every drive (`HeadCommitOptions.lane`, `EntryCommit.lane`) and reported on its `queued` status, so a later change to a declaration never reclassifies an entry already queued. One thing refuses by it: a member validating a pend refuses a `convergent` claim its own engine computes as `serializable`, with a reject marked as a validity judgement (`TransactionValidator.validate`, through the engine's optional `ITransactionEngine.laneCeiling`; see [transactions.md §What a member verifies](transactions.md#what-a-member-verifies)), and never reclassifies. The coordinator's solo log lines report the lane a request states, and leave it off when it states none (see [Durable commit proof](#durable-commit-proof-blockcommitproof)). Nothing admits or merges by the lane yet: the solo path, the offline queue and the conflict replay behave as they did before the field. The replay stage that consumes it is a later ticket.

### Consensus Execution
- `handleConsensus()` executes on ALL cluster peers, not just coordinator
- `executedTransactions` map prevents duplicate execution (keyed by messageHash)
- Different operations (pend vs commit) have DIFFERENT messageHashes
- **Post-consensus local-execution failures are tolerated, not thrown — per member. The
  acknowledgement is not.** Once consensus is reached the operation is authoritative; a member
  that cannot apply it locally (it is *ahead* — stale pend/commit returns `success:false` with
  `missing` — or *behind* — missing the prior pend, so `StorageRepo.commit` throws
  "Pending action … not found"; or *behind with no base*, below) logs
  `cluster-member:consensus-{pend,commit}-diverged`
  and tolerates the divergence rather than throwing. Throwing would reset the
  cluster stream the coordinator awaits and surface as a spurious `StreamResetError`,
  sinking an otherwise-successful transaction. But tolerating a member's divergence is not the
  same as telling the writer its commit landed: consensus votes were never evidence of storage,
  and a cohort in which *every* member tolerated its own divergence has stored nothing. So each
  member also reports what its storage holds after the apply and any reconcile it triggered
  (`ClusterRecord.applyOutcomes[peer].commit`, via `withOwnApplyOutcome` in
  `packages/db-p2p/src/cluster/cluster-repo.ts`), and `CoordinatorRepo.commit` acknowledges a
  commit only when a strict majority of the cohort it ran on reports holding the revision — see
  "Commit durability reporting" in [docs/correctness.md §2 Definitions](correctness.md#2-definitions).
- **`latest` never advances past a revision the node can materialize.** A member can hold
  the *pend* for revision N of a block yet have missed the revision that created it —
  cohort membership drifts between a collection's revisions. `applyTransform` silently
  drops `updates` when there is no block to apply them to, so committing anyway would
  record rev N while materializing nothing: the block is then unreadable on that node
  (`materializeBlock` throws), unservable to peers (`SyncService.buildArchive` returns
  nothing), and every later pend for it is rejected — a permanent local wedge with no
  self-healing path. `StorageRepo.internalCommit` therefore **refuses**: it drops the
  unusable pending and fails the commit with a `missing-base-revision` reason
  (`MISSING_BASE_REVISION_REASON`, matched by `isMissingBaseRevisionFailure`). The same
  refusal covers a block whose existing `latest` is itself unmaterializable, so a node
  wedged by older code recovers on the next write touching that block.
- **An update-only transform is applied only to the base its author read.** The sibling of the
  invariant above, for a member that holds *a* base but the wrong one. A member that missed
  revisions which touched this block used to apply the next commit's transform to the stale copy
  it still held and record the result under the new revision number: same revision, different
  bytes, permanently — after which the content-digest check above rejects every later write to
  that block from that member. Revision arithmetic cannot detect this (`latest.rev !== rev - 1`
  is the *routine* per-collection gap and rejecting it breaks ordinary writes — see the retired
  decision ticket `st-commit-contiguity-guard-premise`). The only sound discriminator is what the
  author says the base was, and the base now **travels with the change**: the pend names, per
  update-only block, the committed revision its operations were computed against
  (`PendRequest.baseRevs`, from the tracker's pins — see
  [Staged Edits Keep Their Base](#staged-edits-keep-their-base)), and storage keeps it beside the
  pending record (`BlockMetadata.pendingBases`, read back as `PendingClaim.baseRev`), so every step
  that applies the record has the base to hand, commit message or not. At commit,
  `StorageRepo.internalCommit` (its `guardCommitBase`) reads the stored base first and the commit's
  own `blockDigests[blockId].baseRev` only as a fallback: both present and unequal is refused
  outright (a stale record from an earlier attempt of a retried action, met by the retry's commit);
  otherwise the effective base must equal `latest.rev` — behind it, ahead of it, or absent all
  refuse. The refusal is the same `missing-base-revision` divergence as above, so it heals by the
  same reconcile. The read-driven promotion in `StorageRepo.get` (`mayPromoteOnRead`) applies a
  record only when its stored base equals `latest.rev` and otherwise **declines**: the record and
  `latest` stay as they are, the walk stops for that block, and the committed content served is
  real content merely behind — which the reader's floors and the coordinator's read-repair own —
  except that a block with no committed revision here is flagged `unavailable`, since an absent
  answer would contradict the record the node holds. A declined record is not dead: a replica or
  reconcile brings the base, after which a later context read promotes it or the dead-claim sweep
  removes it. An inserted or deleted block is base-independent and is never named or guarded.
  **One arm stays open by choice**, for senders that name no base at all (a build before the field
  existed, or a drift-blind source such as the test doubles): storage accepts and keeps their pend
  without a base, the commit guard falls back to the declaration and then abstains — logged
  `commit:base-undeclared` so the residual is countable — and the read-driven promotion declines
  their held-but-missed records, which then come current only through the next commit's reconcile
  or read-repair. Refusing a base-less pend was rejected because it would turn every such writer's
  write into a hard failure on a release that may run mixed versions for a while.
- **A node that can re-check a transaction never skips the check silently.** Both validating tiers
  — a `ClusterMember` casting its promise vote and a `StorageRepo` applying a pend — run the one
  `checkPendValidation` ([`db-p2p/src/pend-validation.ts`](../packages/db-p2p/src/pend-validation.ts)),
  so they cannot drift on what they refuse. Two shapes are decided there. A pend carrying no
  `validation` payload (bare transforms, nothing to re-execute: the single-collection
  `Collection.sync` shape, and the Quereus adapter's legacy multi-tree commit, whose per-commit
  coordinator is built with `pendValidation: 'none'`) takes a **logged policy branch** — `unvalidatablePendPolicy: 'accept'` (default) admits
  it unchecked, `'reject'` refuses with `PEND_NOT_VALIDATABLE` — rather than falling through the same
  path as a checked one; the payload is ONE optional pair, so a sender cannot talk a receiver out of
  validating by omitting half of it. And a checker that **throws** becomes a reject reasoned
  `VALIDATOR_FAULT` (`validator-fault: …`): uncaught it would escape the member's promise handler and
  cost the member its vote entirely — indistinguishable from an unreachable peer, and with no signed
  reason for the dispute path. Neither shape changes the arithmetic (an abstain contributes no
  approval either); what they buy is classification, signed evidence, and an operator-visible count
  of how much traffic went unchecked. A node with no checker configured is unaffected by the policy.
  No composition root supplies a checker today (backlog `feat-no-deployment-validates-transactions-at-pend`).
  Neither shape is marked as a validity judgement (next bullet): both say this node could not judge
  the transaction, not that it is wrong.
- **A reject that judges the transaction itself wrong says so in its signature.** Every member
  refusal other than a `conflict`, a `held`, an `out-of-space` or an expiry is a `reject` with prose, so a stale
  revision, a membership refusal, a content-digest disagreement and a checker fault look identical
  to a writer — and the prose must never become control flow. The six `TransactionValidator`
  refusals that judge the transaction itself wrong — a tampered stamp, a missing or invalid client
  signature, a lane mismatch, a failed re-execution and an operations-hash mismatch — return a `validity` class
  (`ValidityRejection` in `packages/db-core/src/transaction/transaction.ts`), carrying the operations
  hash the member computed when it got that far; every other refusal returns none.
  `checkPendValidation` passes a checker's class through untouched, and the pend-validation branch of
  `ClusterMember.validatePendOperations` is the one site whose verdict can carry it, which `voteFor`
  in `packages/db-p2p/src/cluster/cluster-repo.ts` signs as `Signature.validity`: encoded
  `reject-invalid:<json>` the way `expiredAt` is encoded `reject-expired:`, so it cannot be added,
  stripped or altered in transit, and the type keeps one vote from carrying both. The marker is
  positive on purpose, so **absent means "not known to be a validity judgement"**: a member on an older
  build sends none, and its stale-revision reject must never be read as final. Counting is unchanged
  everywhere — a marked reject is a reject — and `detectEquivocation` treats a differing marker on a
  re-delivered reject as a re-signed vote. The mixed-version cost is the one the expiry encoding
  already accepted: an older member verifying a marked vote builds the old preimage and reports
  `InvalidSignature` against an honest member, tolerable because no deployment re-validates
  transactions yet, so marked votes are rare, while the common stale-revision reject keeps its
  encoding byte for byte. The writer's typed failure reads it (`ValidityRejectedError`, see *A pend
  rejection is returned only when it is classified* below); limiting dispute evidence to marked
  rejects (backlog `dispute-validity-reject-marker`) is its other consumer. The classification is the
  design of record in [right-is-right.md §Which rejections are disputes](right-is-right.md#which-rejections-are-disputes).
- **An expired record is answered with a vote, not a throw.** Expiry is a promise *verdict*, decided
  first in `ClusterMember.evaluatePromise` (and ahead of the conflict race in `getTransactionPhase`,
  so an expired record cannot clear a live rival's reservation), never a check in `validateRecord`,
  which keeps only the faults of the record itself (membership digest, hash, signatures). A member
  whose clock has passed `message.expiration` signs a `reject` carrying `expiredAt`, its own clock
  reading, folded into the signed bytes (`clusterVoteSigningPayload`); the timer-driven
  `handleExpiration` signs the same vote. The reason is the same one that makes a checker fault a
  reject rather than an escape: a throw reaches the coordinator as silence — no vote, a
  `ConsensusTimeout` penalty against an honest member, and the promise shortfall
  (`PromiseShortfallError`) a writer stops on as an unreachable cohort. With a vote, the coordinator counts a rejection, and raises
  `TransactionExpiredError` (db-core's, the one class every layer raises — deliberately not a
  `ValidatorRejectionError`) when every reject that sank the transaction is an expiry vote, which
  `CoordinatorRepo` returns to the writer as an `ExpiredFailure` (see *Pend retryability is an
  explicit field* below). A member that has *already* voted still refuses an expired delivery
  by throwing, since voting again would replace its vote (`detectEquivocation`); that is the
  slow-transaction case, not the skew case. The one delivery it applies is one whose signed votes
  already prove the record rejected (the abandonment broadcast), since that only clears it. See
  [correctness.md §7.4 Clock Assumptions](correctness.md#74-clock-assumptions).
- **A pend rejection is returned only when it is classified: local storage confirms a revision
  loss, or every member that sank it marked it a validity judgement.** When enough members vote
  reject, `ClusterCoordinator` throws a typed `ValidatorRejectionError` carrying the (free-form,
  wire-visible) reject reasons. `CoordinatorRepo.pend` then re-reads the affected blocks from its
  own storage: if any block's `latest.rev >= request.rev` — the same rule the members vote by — the
  rejection is *returned* as a `StaleFailure` carrying `conflict: true`, so `Collection.sync`'s
  bounded re-read/rebase/retry loop picks it up instead of an error escaping mid-batch and splitting
  a multi-tree commit. Otherwise, when every reject in the record is a validity vote or an expiry
  vote and at least one is a validity vote (`validityRejectionOf` in
  `packages/db-p2p/src/repo/cluster-coordinator.ts`, carried as `ValidatorRejectionError.validity`),
  it is returned as a `RejectedFailure` (see *Pend retryability is an explicit field* below). That
  order is deliberate: a confirmed revision loss means the writer rebases and sends different
  content, so a verdict on the old content settles nothing. Every other rejection still **throws** — including one whose confirmation read
  failed, one only remote members could see (local storage behind), and a validity vote beside an
  unmarked reject, which may be exactly such a loss: a false "invalid" would make an offline drain
  drop a change a rebase would have saved, a false "unclassified" costs a retry. The reject-reason
  text is never parsed; confirmation is purely the local revision comparison and the signed markers.
  Commit records never run the transaction checker, so `CoordinatorRepo.commit` never meets a marked
  reject and is unchanged.
- **…except against the writer's own durable work.** A write touching several blocks commits them
  a group at a time, so it can end up with some blocks durable and the rest refused — a *torn
  action* — and its retry reuses the same action id. Every revision comparison above therefore
  excludes the case where the holder of the requested revision *is this action*: `isOwnRevision`
  ([`network/stale-failure.ts`](../packages/db-core/src/network/stale-failure.ts)) is the single
  rule, and all five revision-vs-action checks call it — `StorageRepo.pend` and `.commit`'s
  `alreadyDone` partition, `ClusterMember.validatePendOperations` and `.validateCommitRevisions`,
  and `CoordinatorRepo.classifyStaleRejection`'s per-block confirmation. Without it the retry is
  refused by its own committed half on every attempt until the retry budget runs out and nothing
  lands. The carve-out is `latest.rev === request.rev` **only**: past the requested revision the
  follow-on commit is refused as stale anyway, so approving would defer the refusal by a round
  trip, and `latest` alone can no longer name who holds the requested revision. Rival behavior,
  and the signed reject prose that carries it, are untouched. Past the requested revision the
  question changes from "is this mine?" to "was what is here now BUILT FROM mine?", and that is
  answered elsewhere — see "The writer's retry" below.
- **Not every torn action is reported as a failure — the tolerated arm cancels instead of
  retrying.** The sweep exists only on `NetworkTransactor.commit`'s two-step path (see
  [One commit round when one coordinator covers every block](#one-commit-round-when-one-coordinator-covers-every-block)):
  a one-round commit that throws falls back to it, and one that returns a refusal returns it, so
  the arm below is never reached from the one round directly. `NetworkTransactor.commit` splits the
  sweep's failure by shape. A *returned*
  `success:false` is a confirmed conflict and is surfaced, so the writer retries (everything below
  is about that path). A *thrown* sweep is transport-shaped: the tail is already durable, so
  refusing would disown an acknowledged write, and commit returns success — with the abandoned
  blocks named in `durability.torn` and the class clamped below `full`, so `isFullyDurable` says
  no (`withTornBlocks` in `packages/db-core/src/network/durability.ts`). That leaves
  nobody to retry the sweep's blocks, so `cancelAbandonedSweepBlocks` releases their pending
  records before the acknowledgement — the writer's obligation under `docs/repository.md`
  §"A pending record's lifetime is bounded by its writer". The abandoned block's transform is
  therefore dropped, not deferred: an acknowledged torn action leaves its non-tail blocks at their
  prior revision, and only the log entry the tail carries is durable.
- **The writer's retry finishes its own half-landed action, then consumes its log entry.** The
  carve-out above only stops the *storage* side refusing the retry; the client half is that a torn
  action's log entry can already be stored when the failure is reported, because every member
  applies the log tail before the action's other blocks and a commit can land on a minority.
  `NetworkTransactor.commit` reports failure over a stored tail in two ways: the common one is the
  commit carrying the tail answering `commit-not-durable` (held by fewer than a majority, not
  "absent") — in one round the other blocks may sit on that minority too, and on the two-step path
  the sweep **never runs** — and the other, on the two-step path only, is a later sweep block
  confirming a conflict. Either way the writer then cancels, which drops the pending records of
  every block that did not land, so nothing else will ever land them.
  **The rule: a write may be reported saved only if every block its log entry names holds the
  write — at the write's own revision, or at a later revision that was built from it. Finding
  the entry proves only that the tail landed.** Readers materialize blocks, not log entries, so an
  entry whose blocks never landed is a write that silently never happened, on every node.
  A refresh taken between a failed attempt and its retry therefore does two things with an entry
  carrying the retry's own action id. First it **finishes** the action
  (`Collection.completeOwnEntry`): every failed attempt is retained verbatim
  (`Collection.retainInFlightAttempt` — transforms, revision, tail, block digests), and the refresh
  re-sends it at the SAME action id and revision. The own-revision carve-out turns that re-send into
  "land exactly the blocks that are missing", and into a no-op when nothing is. The transforms are
  retained rather than rebuilt because the refresh cannot rebuild them: by then the instance's own
  tracker has moved on, and the re-send has to name the same tail block and the same per-block
  content digests the failed attempt declared. Only then does it **consume** the entry
  (`Collection.consumeOwnEntry`) instead of running it through the conflict filter and replaying
  it — replaying re-appends content the committed tail already holds, leaving the same action
  recorded twice in the log. Consuming drops the entry's actions off the head of the open segment and
  forces the replay that resets the tracker, so `hasUnsyncedChanges()` turns false and the write
  reports success, with the re-send's `WriteDurability` as its answer. Finishing runs before the
  refresh has changed anything on the instance, so when it cannot finish, the staged actions, the
  tracker and the held revision are exactly as the failed attempt left them.
- **A write's log append is a fixed function of the write and the revision it is requesting.** The
  rule above covers the retry that finds its own entry and re-sends verbatim; this one covers the
  retry that does not — the refused commit landed nothing, so the refresh reaches no entry (or, for
  a brand-new collection, cannot reach the log at all, its header having been among the blocks the
  refused commit left behind) and the attempt is REBUILT from scratch. Storage identifies a saved
  block revision by `(action id, revision)` and deliberately accepts a retry of the same action at
  the same revision, so any value the rebuild mints per attempt becomes two different contents under
  one `(action id, revision)`: the machines that landed the first attempt keep what they have, the
  machines that missed it store what the retry sent. Two attempts of one action at one revision
  therefore produce byte-identical transforms, which needs both of the values the append would
  otherwise mint fresh to be per-WRITE:
  - the entry's **timestamp**, minted once beside the action id (`Collection.syncInternal`) and
    passed down to `Log.addActions` as part of the write's identity (`WriteIdentity` in
    `packages/db-core/src/collection/write-attempts.ts`); on the coordinator path it is
    `transaction.stamp.timestamp`, fixed at BEGIN and already stable across attempts, and on a head
    commit (`Collection.commitHead`) it is the entry's local commit time, supplied by the queue as
    `HeadCommitOptions.timestamp`. Nothing in the tree reads `LogEntry.timestamp` for logic — it is
    informational — so the write's time is a safe value, and arguably the more honest one. The
    entry's **HLC** (`LogEntry.hlc`, the hybrid logical clock value of
    [crdt-sync.md §Migration Path](crdt-sync.md#migration-path), Stage 1) is minted and re-sent by
    the same rule: once per write, beside the action id and timestamp in `WriteIdentity.hlc` on a
    sync, as `Transaction.hlc` at commit on the coordinator path (minted after the read set is final,
    so it sits above every HLC a read observed — which is why it lives on the transaction and not on
    the stamp), and as `HeadCommitOptions.hlc` on a head commit, minted by the queue at enqueue and
    journaled with the entry. Every retry re-sends the HLC it was first minted with, whatever revision
    it requests (the `NOTE:` at `WriteIdentity.hlc` records the imprecision that accepts). Nothing
    orders by it yet. Checkpoint and invalidation entries carry one too (`Log.addCheckpoint`,
    `Log.addInvalidation`; the invalidation's from the applying node's clock,
    `InvalidationContext.clock` in `packages/db-p2p/src/dispute/invalidation.ts`), and a stored entry
    from before the field reads through `hlcOf` in `packages/db-core/src/log/struct.ts` as its
    timestamp with an empty node id. The transaction's HLC is also folded into its id
    (`createTransactionId`) and its client signature (`clientSignaturePayload`, `txsig:v2`; the lane's
    `v3` bump came after, see *Every Write Carries a Lane*), and
    rides on every pend of the write (`PendRequest.hlc`), so a storage node observes it without
    parsing log blocks.
  - the **id of the data block** the append mints when the current log block is full (32 entries, or
    `BLOCK_TARGET_BYTES` of JSON — see [A transaction's size limit](#a-transactions-size-limit)).
    `Collection.logAppendBlockIds` hands `Log.open` the ids an earlier attempt of this action minted
    at this revision, in order, and mints fresh past them; every write path reaches it through
    `stageAttempt` (`packages/db-core/src/collection/write-attempts.ts`) or the coordinator's own
    append, `commitHead` included. This one is worse than a stray orphan
    block: a second id also rewrites `nextId` on the block that was the tail and `tailId` on the
    collection header, so two attempts send different update operations for two blocks that already
    exist — a machine that landed the first reads the log as ending in one block and a machine that
    landed the retry reads it as ending in another, at one revision of one header block, permanently.

  Reuse is keyed on the in-flight action id AND the revision: at a different revision the write is
  genuinely different, and re-inserting an id an earlier attempt may have committed at the old
  revision would give that block a second revision on the machines that landed that attempt and a
  first on the machines that did not. `getNextRev()` only rises, so "the same revision" needs no
  bookkeeping beyond the number itself. Matching the id — rather than merely "something is in
  flight" — is what keeps the memory private to one write: `TransactionCoordinator.execute` re-runs
  the engine and re-stages, so its re-drive is not the same write, and it appends under a
  transaction it never marks in flight even on an instance another write left marked between its own
  attempts. The rule is pinned by
  `packages/db-core/test/retry-resends-identical-transforms.spec.ts`, which asserts on the whole
  transform set rather than on either value, so it fails for any per-attempt value added later.

  One condition suspends it, recorded as a tripwire at `Collection.restageIfBasesMoved`'s call site
  in `Collection.syncAttempts`: a replay re-runs the action handlers, which mint fresh ids for the
  blocks they insert, so a base that moves while the collection's own revision does not leaves the
  retry sending different content under one `(action id, revision)`. It is narrow — a block re-read
  has to catch up while the log stays put — and such an attempt is refused by storage's own base
  guard on exactly the machines whose base moved.
- **A refused re-send is not yet an answer: the blocks' own history is asked next.** Storage
  refuses the re-send whenever any block has moved past the write's revision — and *every* later
  commit to the collection moves the log tail past it — which says a rival was there, not whether
  the rival built ON the write (it read the write and added to it: saved) or OVER it (lost).
  `Collection.settleUnfinished` therefore asks `ITransactor.getLineage`, and the question has to
  be answered per member from what that member DERIVED ITSELF, because the revision index alone
  lies in both directions: a member that held the write and then took a later revision as a
  replica still names the write at its revision while what it holds may descend from a base below
  it (the fork); a member that was behind and took the later revision as a replica has no record of
  the write while the replica may contain it (restored past the revision). Each `BlockStorage`
  keeps a **lineage floor** in the block's metadata (`BlockMetadata.lineageFloor`,
  [`packages/db-p2p/src/storage/struct.ts`](../packages/db-p2p/src/storage/struct.ts)): the lowest
  revision from which every later revision record was produced on this node by applying an
  update-only transform to the content before it. A replica, a forward tombstone, an insert-carrying
  commit and a block's first revision each move it up to themselves. `IBlockStorage.lineageOf`
  then answers `contains` (the index names the action at that revision and the floor is at or
  below it, or that revision is the latest), `excludes` (another action holds the revision, or the
  derived history spans it without it), `behind` (not reached), or `unknown` (past it, but the
  content came from elsewhere). `StorageRepo.get` reports it on request (`BlockGets.lineageOf` →
  `GetBlockResult.lineage`), and `NetworkTransactor.getLineage` asks EVERY cohort member directly —
  no coordinator round, and no context, so asking never promotes anything — and folds the answers
  with `judgeCohortLineage` ([`packages/db-core/src/network/lineage.ts`](../packages/db-core/src/network/lineage.ts)):
  `contains` needs a strict majority of the cohort holding the write (a member that answered
  `unknown` counts when it holds the same latest revision as a member that vouched — same
  `(rev, actionId)`, same agreed content), the bar a commit's own acknowledgement meets; `excludes`
  needs one member proving it and every other member accounted for; `behind` needs every member;
  anything else, members contradicting each other included, is `unknown`. The log block itself is
  never asked about: the refresh has just read the entry out of it. Pinned at every tier —
  `packages/db-p2p/test/block-lineage.spec.ts` (what each real storage path leaves behind),
  `packages/db-core/test/cohort-lineage.spec.ts` (the folding rule),
  `packages/db-core/test/superseded-own-entry.spec.ts` and
  `packages/db-p2p/test/superseded-own-write-is-saved.spec.ts` (both holes on a real two-member
  mesh, built from one member missing one commit).
- **A half-landed write that cannot be finished is refused by name: `TornActionError`, and it says
  whether that is final.** It carries the collection, action id, revision and the blocks not known
  to hold the write, a `reason` for giving up, and `final`. The reason:
  `rival-holds-revision` — the re-send was refused with a confirmed committed revision under another
  action (`staleAt`, or a non-empty `missing`) and the lineage question did not vouch for every
  block; `completion-refused` — it was refused for a cause that can clear (a rival merely pending,
  not yet durable at a majority), which both write paths retry **as a refresh, never as a new
  attempt**, against the same budget as a lost race, so seeing it means that budget ran out;
  `transforms-not-held` — the entry was found with blocks missing and no retained attempt at its
  revision. **`final` is the field a caller acts on**, and it is the same question for every
  reason: `true` means the write is not saved and never will be — every block still missing it
  answered `excludes` or `behind` for its whole cohort, and the write's pending records were
  confirmed cancelled *before* the blocks were asked (a record left standing can be promoted by any
  later read that knows the entry is committed, so the order is what makes "not reached" mean
  "never will be") — and submitting the change again stores it once; `false` means that could not
  be established (a transactor or wrapper without `getLineage`, a cohort that did not all answer,
  fewer than a majority holding it, an unconfirmed cancel) and the write may already be saved or
  may still land. The round that would spend the last of a write path's budget is told so
  (`lastChance` on `Collection.refreshInFlight` / `updateInternal`), and settles the write instead
  of asking for another round, so the error that escapes on exhaustion carries an honest `final`;
  a write given up on a deadline cannot be foreseen that way and escapes unsettled. It is
  deliberately not a `SyncRetryExhaustedError`: "exhausted" says the write never landed, whereas
  here the log already holds an entry for it. Nothing re-drives under a new revision on the
  caller's behalf (that would record the actions twice). At the collection level the staged actions
  stay in place, so "submit again" is `sync()` again; `Tree.replace` and `Diary.append`, which own
  both halves of a write, unstage what a failed call staged (`Collection.actAndSync`) — a failed
  call's actions used to ride along, unasked, with the caller's next write, which is how a row
  reported torn was seen to "appear one write later". `Collection.sync` / `updateAndSync` throw
  it, and so does `TransactionCoordinator.commit` (out of its inter-attempt refresh,
  `Collection.refreshInFlight`) — but bare only when no other participant of that commit is saved.
  `packages/db-core/test/own-entry-completes-the-action.spec.ts` pins the rule and all three
  reasons; the test double that matters is `TailLandsButReportsStale` (only the tail lands), not
  `CommitLandsButReportsStale` (everything lands — which makes "entry visible" and "write saved"
  the same thing, and is how the missing rule went unnoticed).
- **Once a refresh has saved one participant, every failure of the commit is a partial commit.**
  The refresh between attempts can finish and consume one participant's own entry while another
  participant is torn for good, keeps losing until the budget runs out, or the commit is aborted,
  expires or hits a hard error. A bare error there would tell the caller nothing was saved — the
  Quereus bridge treats anything other than `CoordinatorPartialCommitError` as a clean rollback,
  and a `CoordinatorStaleLossError` explicitly invites a re-drive that would log the saved
  participant twice. So the refresh reports what it saved (`RefreshReport.ownEntryFinished`, filled
  in as the refresh goes, so a refresh that throws after finishing still reports it — never
  inferred from `committedActionId()`), the coordinator keeps the set of saved participants and of
  every participant across attempts (`CommitCycle`), and `commit()` has ONE catch that rethrows any
  escaping error as `CoordinatorPartialCommitError`: committed = the refresh-saved participants
  (merged with an attempt's own committed set when the failure is itself a partial commit — never
  wrapped twice), failed = every other participant, `reason` = the original error. The stamp is
  released, as on the attempt-level partial path. A commit in which nothing was saved fails with
  exactly the error it failed with. The refresh visits EVERY registered collection even after one
  throws, and only then throws the first failure: stopping at the first throw left a participant
  later in the map with its tail stored and its other blocks never landed whenever an earlier one
  was torn. And when a refresh has saved a participant and nothing is left staged, `commit()`
  returns at once (releasing the stamp) rather than going round again, where an abort, deadline or expiry check could report a fully
  saved transaction as failed. `packages/db-core/test/coordinator-own-action-replay.spec.ts`
  pins each of these.
- **The collection, not the caller, holds the in-flight id.** Which action is in flight is a field
  on the instance (`Collection.inFlightActionId`), set for the duration of a write's attempt CYCLE
  by `Collection.beginInFlightAction(actionId)` and cleared by the disposer it returns;
  `updateInternal` reads the field rather than taking the id as a parameter, so no refresh path can
  be correct-only-by-remembering-to-pass-it. `update()` and `updateAndSync()` refresh on a READER's behalf, leave
  the field unset, and the consume branch cannot fire. Every write path sets it: `Collection.sync`
  and `Collection.commitHead` each bracket their whole retry loop, and `TransactionCoordinator.commitOnce` marks each participant
  right after taking its latch, pushing the disposers into the commit's `CommitCycle`, which
  `commit` clears in a `finally` around the WHOLE retry loop. The coordinator's clear cannot be
  latch-scoped: its inter-attempt refresh (`collection.refreshInFlight`) — the only reader of the
  mark — runs after the commit span released its latches, because `Latches` is non-reentrant.
  (Before the field, the coordinator's refresh went through the same `update()` a reader calls and
  was indistinguishable from one, so a torn action committed through the coordinator replayed into
  a duplicate entry. `refreshInFlight` is still that same refresh; it only adds the report of what
  it saved.)
  `packages/db-core/test/collection-own-action-replay.spec.ts` is the regression test at the
  collection tier and `packages/db-core/test/coordinator-own-action-replay.spec.ts` at the
  coordinator tier (single-collection tear, one participant tearing while another cleanly loses,
  half-landed commits over one and two collections, a rival taking the revision a half-landed
  commit needed, and an abandoned commit leaving no mark behind);
  `packages/db-p2p/test/concurrent-diary-append-acknowledgement.spec.ts` ("a torn commit — tail
  durable, a later block refused") pins the same recovery end-to-end on the mesh.
- **A lost conflict race is returned too — and needs no confirmation.** A member holding the
  transaction that won a race against this one answers with a signed `conflict` vote naming the
  winner, and the coordinator raises `ConflictRaceLostError` (never `ValidatorRejectionError`:
  nobody judged the write invalid). `CoordinatorRepo.pend` returns it directly as a `StaleFailure`
  with `conflict: true` — no local re-read, because the loss is already proven by the votes and
  there is nothing local to confirm. `staleAt` stays **absent**: a rival *pend* holding the blocks
  is not a revision claim, so there is no confirmed number to report.
- **A pend queued behind a live reservation is returned too, on the same terms.** The other
  transient refusal: the requested blocks are reserved by a *different* unresolved action in a
  member's durable storage, which that member reports as a signed `held` vote naming the holder's
  action id (`Signature.heldBy`). *Reserved* is decided by the slot the record claims, not by its
  presence: storage keeps the revision each pending record was pended at (`BlockMetadata.pendingRevs`),
  and a record the incoming writer has built on is superseded and does not refuse — the requested
  revision is past the record's slot, or, at the vote of a cohort that can reach its promise bar
  without one member (four and up at the default threshold) and for a record that stored a base,
  the base the pend declares for the block (`PendRequest.baseRevs`) is at or past that slot
  (`isReservationAgainst` and `cohortCanMissAPend` in `packages/db-p2p/src/storage/pending-claim.ts`,
  applied by `ClusterMember.validatePendOperations` at the vote and, revision rule only, by
  `StorageRepo.pend` at apply). Ahead of the slot rule, both scans set aside a record whose writer
  is provably gone: one the node applied alone, for a writer in its own process
  (`MessageOptions.localWriter`, never on the wire), in an earlier run of the node
  (`StorageRepo.runId`, stamped as `BlockMetadata.pendingRuns`) — abandoned by `isAbandonedClaim` in
  the same file, deleted under the latch by the next pend of the block, which is what keeps a
  process exit between pend and commit from wedging a one-machine group (GitHub #54). And ahead of
  the slot rule but behind that one, both scans set aside a record that has simply stood too long: a
  record reserves its block only for a bounded span from the moment the member stored it
  (`BlockMetadata.pendingSince`), past which it has **lapsed** and reserves nothing — while staying on
  file, so its own commit still promotes it (`hasLapsed`, same file; five minutes by default, longer on
  a node that declares a slow link). That is what bounds the wedge a coordinated write's record or a
  remote writer's record would otherwise make permanent, since neither carries a run stamp (GitHub
  #18). Without the slot rule a member that promised a write and missed its commit vetoed every later
  write to the block; see [repository.md §Invariant P](repository.md#invariant-p--a-pending-record-and-a-committed-record-never-coexist-for-one-action).
  The coordinator raises `BlocksHeldError` — again never
  `ValidatorRejectionError` — and `CoordinatorRepo.pend` returns it as a `StaleFailure` with
  `conflict: true` *unconditionally*. Its local re-read is an **enricher, not a gate**: when this
  node's own storage can corroborate the rivals they are attached as `StaleFailure.pending` and fed
  to `CoordinatorRepo.noteStuckReservation`; when it cannot — the ordinary shape under delivery
  latency, where the refusing member is ahead of the coordinator — no rival list is attached, and the
  stuck-reservation naming falls to the members that hold the record
  (`cluster-member:stuck-reservation`, the same counter kept per member in
  `ClusterMember.validatePendOperations`). The action ids the `held` votes themselves named ride out
  on **both** arms, as `StaleFailure.heldBy` (peer id → that member's holding action id). They stay
  their own field and are never folded into `StaleFailure.pending`: `heldBy` is what the refusing
  members reported and `pending` is what this coordinator read out of its own storage, the two need
  not name the same action — a member ahead of the coordinator can hold a rival the re-read never
  saw — and only the separation lets a consumer tell which machine made which claim. A writer
  summarises both into `SyncRetryExhaustedError.rivals` (`rivalsFrom` in
  `packages/db-core/src/collection/write-attempts.ts`), which is how a write that spends its whole
  retry budget says whether it lost to rivals it can name or spent the budget against silence — see
  [offline-sync.md §Classifying an attempt's outcome](offline-sync.md#classifying-an-attempts-outcome).
  Gating on that re-read is what previously let a transient refusal escape as a permanent verdict on
  a small cohort, where one non-approval already sinks super-majority. Together with the bullet above
  these are the two returned refusals that are not confirmed revision losses; they are separate vote
  kinds because each can name only what its own source holds (see
  [correctness.md §Theorem 1](correctness.md#theorem-1-consensus-safety-no-conflicting-commits)).
- **A `held` vote can also come from a slot hold, which is not a storage record and is never stuck.**
  A member that has refused one action's pend as stale `SlotHoldAfterLosses` times
  (`packages/db-core/src/transaction/transaction.ts`, default three) holds the next slot of every
  block that pend named for the action, in memory, for `slotHoldWindowMs` (`ClusterConsensusConfig`;
  default 3 s, `0` disables), and answers every other action's pend of the block with the same `held`
  vote until the action's own pend consumes the hold or the window lapses (`noteStaleLoss` and
  `judgeSlotHolds` in `packages/db-p2p/src/cluster/cluster-repo.ts`). A member that signs the
  action's pend decided without it, having cast no promise on it, consumes the hold then
  (`consumeOwnSlotHoldsOfDecided`, same file). It closes the sequential
  starvation the aged priority cannot reach — rivals that commit and leave before the slow writer's
  pend arrives never meet it in `resolveRace` — see
  [correctness.md Theorem 9](correctness.md#theorem-9-progress-under-contention). A member counts
  every refused pend of the action whose promise round reached it, voting or not: a record that
  arrives already refused by the coordinating member is judged against this member's own storage
  under the same rule and counted without a vote (`noteStaleLossUnvoted`), so the count does not
  depend on which node coordinated each attempt. Two things a hold refusal never does: it never feeds
  `nameStuckReservation` on the member, and on the coordinator the enrichment read behind the answer
  finds no pending record for the holder, so `CoordinatorRepo.noteStuckReservation` is not fed either
  — a hold lapses on its own clock and cannot be stuck. The bounds, and the per-block cooldown
  tripwire, are the `NOTE:` at the member's `slotHolds` map.
- **Pend retryability is an explicit field, not a payload shape.** `StaleFailure.conflict` says
  outright "this was a lost race, a re-read can win"; `isConflictFailure`
  ([`network/stale-failure.ts`](../packages/db-core/src/network/stale-failure.ts)) is the single
  rule every pend consumer calls, and it treats `conflict` as authoritative when present, falling
  back to inferring from `missing`/`pending` only for producers that never set it (including a
  peer on an older build — the repo protocol is plain JSON, so an unset field simply arrives
  absent). This is why the confirmed-loss response above needs no `missing` list: the local
  re-read knows the revision is taken but not which actions took it, and nothing rebases from
  `missing` anyway (it is only counted and logged). `NetworkTransactor.pend` *rebuilds* its
  aggregate refusal from the per-batch responses (`refusalFrom`, which the commit side shares), so
  it re-derives `conflict` across them — any conflicting batch makes the aggregate a conflict. The
  commit side is deliberately untouched: it keys on `CommitResult` shape (next bullet).
  **Beside `conflict` sit the three refusals that are never retryable: an expiry, a promise
  shortfall and a validity rejection.** A pend or commit the cohort refused because the transaction had already expired by
  its members' clocks comes back as its own failure shape, `ExpiredFailure` (a sibling of
  `StaleFailure` in `PendResult` and `CommitResult`, carrying the clocks as `TransactionExpiry`),
  decided by the one predicate `isExpiryFailure` in the same file. `CoordinatorRepo.pend` and
  `.commit` return it ahead of their stale classifiers, because a thrown answer reaches a remote
  writer as a reset stream; the rebuild makes an expiry in any batch the whole answer;
  `isConflictFailure` is false for it; and `Collection.syncAttempts`, `TransactionCoordinator`'s
  pend phase and its commit phase all stop on it with `TransactionExpiredError` instead of
  re-driving — a retry's expiration comes from the same clock. See
  [correctness.md §7.4 Clock Assumptions](correctness.md#74-clock-assumptions).
  A pend whose promise round fell short because too few cohort members answered — no conflict or
  held vote, too few rejections for a rejection — comes back the same way, as `ShortfallFailure`
  (carrying `approvals`, `rejections`, `peerCount`, `needed` and the `silentPeers` that cast no vote,
  as `PromiseShortfall`), decided by `isShortfallFailure`: `ClusterCoordinator` raises
  `PromiseShortfallError`, `CoordinatorRepo.pend` returns it ahead of the stale classifier, the
  rebuild makes a shortfall in any batch the answer when no batch expired, `isConflictFailure` is
  false for it, and `Collection.syncAttempts` and `TransactionCoordinator`'s pend phase stop on it by
  name — every coordinator of that cohort meets the same silent members. The error's message is the
  sentence the coordinator always threw ("Failed to get super-majority: …"), kept byte-identical for
  a downstream repository that matches it. Two consequences of returning rather than throwing: the
  writer's transactor no longer re-picks another coordinator for a shortfall (the accepted-tradeoff
  `NOTE:` in `CoordinatorRepo.pendThroughCluster`), and a local writer meets the error itself rather
  than as the `cause` of a `Some peers did not complete` aggregate (a `PeersIncompleteError`, phase
  `'pend'`). **A pend answer only:**
  `CoordinatorRepo.commit` still throws a commit-phase shortfall, because the commit side reads a
  returned refusal as a confirmed conflict (the `NOTE:` at its catch).
  A pend the members that sank it judged invalid (bullet above) comes back as `RejectedFailure`,
  carrying `TransactionInvalidity` — one `ValidityRefusal` per validity vote, with the member's peer
  id, its reason and the operations hash it computed — decided by `isRejectedFailure`.
  `CoordinatorRepo.pend` returns it behind the stale classifier; a cohort of one returns it from its
  storage tier, when `StorageRepo.pend`'s own check gives a verdict marked `validity` (one refusal, no
  peer id), while its unmarked refusals (`PEND_NOT_VALIDATABLE`, `VALIDATOR_FAULT`) stay bare reasons a
  writer retries. The rebuild makes a validity rejection in any batch the whole answer, ahead even of
  an expiry, for the reason a cohort that judged the content outranks clock votes inside one record;
  `isConflictFailure` is false for it; and `Collection.syncAttempts` and `TransactionCoordinator`'s
  pend phase stop on it with `ValidityRejectedError` (`packages/db-core/src/network/validity-rejected-error.ts`),
  which `commit()` throws by name and `execute()` reports as failed. A writer on an older build
  receiving it retries it as a reason-only refusal until its budget ends; a member on an older build
  never marks, so its rejects never produce it. With disputes enabled, a marked rejection beside
  approvals is held for a ruling first, and its writer is answered with the dispute's refusal instead
  (backlog `dispute-writer-sees-disputed-pend`).
  What a writer gets once these refusals have become errors is sorted in one place,
  `classifyCommitFailure` in `packages/db-core/src/transaction/commit-failure-class.ts`: by class and
  structured field alone, and only the error thrown, never its `cause` (see
  [offline-sync.md §Classifying an attempt's outcome](offline-sync.md#classifying-an-attempts-outcome)).
- **The revision a writer lost to travels as data, not prose.** `StaleFailure.staleAt`
  (`{ blockId, rev }`) carries the one machine-readable fact inside the free-form reject text, so a
  losing writer never has to parse it. Set **only** where the producer read the revision out of its
  own storage (`StorageRepo.pend`/`.commit`, and the confirmed branch of
  `CoordinatorRepo.classifyStaleRejection` — the site that matters most, since that failure carries
  no `missing`). A number lifted from another peer's reject text is never promoted to this field,
  and absent means "no confirmed number", never "not stale". It is **never a retryability signal**:
  `conflict` remains the single rule for "can a re-read and re-pend win?", and nothing re-derives
  that from `staleAt`. Its one branching consumer answers a different question — `Collection.sync`
  compares the revision its next attempt would request against it to decide whether that attempt
  could possibly differ from the one that just failed (see the wedged-view bullet under
  "The revision context is monotonic" below), which can only end a retry loop, never start one. Where several candidates
  exist — a producer scanning multiple blocks, or `NetworkTransactor` rebuilding one response from
  many per-batch ones — every site picks the **highest** `rev` through the shared `highestStaleAt`
  ([`network/stale-failure.ts`](../packages/db-core/src/network/stale-failure.ts)), because the
  loser's next request has to clear every holder. Uniformity is the point: a producer reporting an
  arbitrary block would make the transactor's max across producers understate the constraint.
  `ClusterMember`'s promise-phase *rejection* deliberately stays prose-only — its reason is signed
  into `Signature.rejectReason`, so structuring it would change the signed byte layout. (Its
  *conflict* vote is the counter-example that proves the rule is about layout, not principle: the
  winner's hash is structured data in `Signature.conflictWith` because that variant was designed
  with the field in its signed payload from the start.)
  `SyncRetryExhaustedError.staleAt` is where it surfaces to an embedder.
- **The commit divergence split keys off `CommitResult`, not throw-vs-return.** A
  missing pend (thrown "not found"), a stale/ahead commit (`success:false` with
  `missing`), or a `missing-base-revision` refusal is divergence and tolerated; any other
  mid-commit fault (`success:false` with a bare `reason`, no `missing`) is propagated so
  `handleConsensus` rolls back the executed marker and rethrows — same as an unexpected
  *thrown* fault (`applyCommitToStorage`, called from `applyConsensusCommits`). Whatever shape the
  apply took, the member then retains ONE post-reconcile durable verdict for the commit
  (`durableCommitVerdict`): storage's own success, or — after the reconcile a refusal triggered — a
  fresh check that every committed block records the commit's revision under its action (the
  revision index via `IRevisionActionReader.getRevisionAction`, so a member whose `latest` has since
  moved on still counts). The missing-pend throw, which produces no `CommitResult` of its own, is
  folded into the same shape as a refusal built from the throw. `getExecutedCommitResult` and the
  response record's `applyOutcomes` entry both read that one verdict, so the coordinating node and
  every remote member are counted by the same rule.
  **`StorageRepo.commit` makes the identical split one layer down, to decide what happens to
  the pending records the pend left behind.** A *behind* divergence (missing pend, or a
  `missing-base-revision` refusal) is followed by a reconcile that advances every block in the
  batch past the action, so nothing left pending could ever be promoted — commit drops the whole
  batch's records before reporting. A genuine fault is retried, and the retry replays those
  records, so they are kept. The two layers must agree: if the cluster ever stopped retrying
  propagated commit faults, the keep arm would become dead weight.
- **A *behind* member actively reconciles.** It holds no usable revision of the committed
  blocks, so it pulls the committed revision from the cohort (via the injected
  `reconcileBlock` callback — `SyncClient` fetch + `saveReplicatedBlock` in
  `libp2p-node-base`) and restores it locally, repairing the under-replication at the
  moment of the commit rather than waiting for someone to read the block. **The reconcile
  targets are `record.peers` minus self, and it runs when the member applies — so what matters is
  who already holds the revision at that moment.** Before the commit round goes out, the
  coordinator's own member signs its commit vote in process, and that signature rides on the
  round (`commitTransaction` in `packages/db-p2p/src/repo/cluster-coordinator.ts`). In a cohort of
  three a remote member's own commit plus the coordinator's is already a strict majority, so it
  applies on receipt of the commit round; in a cohort of four or more it is not, and nobody
  applies before the consensus broadcast. In a cohort of two no commit round runs: the remote
  member's commit came with its promise, the coordinating member applies on its pre-sign, and
  the remote member applies when the decision reaches it. The broadcast (`broadcastMergedRecord`,
  same file) then delivers the merged record to the coordinator's own member first, unless it
  already applied, awaited, and only then to the remote members that still need it: one whose
  commit-round call failed, one whose response does not report having applied
  (`MemberApplyOutcome.executed`, which an older build never sets), one that reports a refused
  commit, a member an earlier round stopped waiting for that has answered since — and, in a cohort
  of two, every remote member. It stops waiting once a strict majority of the cohort holds the record,
  and a member still unanswered then is owed it in the background (see *Each round stops waiting once
  its outcome is decided*). In a healthy two- or three-member cohort a
  consensus operation therefore costs each remote member two calls rather than three (in a cohort
  of two, the second is the decision; for a single-collection write's pend it rides on the
  commit's first request instead). A member that
  missed that delivery is owed it, and it rides, ahead of the request's own record, on the next
  request the coordinating node sends that member, rather than waiting for the commit-retry timer
  to send it alone (`takeOwedRecords` in `packages/db-p2p/src/repo/cluster-coordinator.ts`); either
  way the coordinating member has applied first. The coordinating
  member's copy carries the cohort's commit proof (`buildBlockCommitProof`), which the certified
  single-holder rule below accepts without a second corroborator, so a whole cohort of behind
  members can heal from it. A single parallel fan-out let the remote reconciles race the local
  apply and decline with `reconcile:no-rev-quorum` (`holders: 0`), which is how a fully-approved
  commit ended up on no responsible node. Each case therefore gets a reconcile after someone holds
  the revision. A behind *remote* member in a cohort of three applied first, found no holder, and
  answered with a refused commit, so the broadcast sends it the merged record again once the
  coordinating member has applied; a member receiving a record it already applied runs
  `ClusterMember.reconcileRefusedCommit` (a no-op unless its retained refusal has the behind
  shape), and its answer carries the refreshed verdict. In a cohort of two the remote member applies
  after the coordinating member, so it reconciles from that copy the first time. A behind
  *coordinating* member in a cohort of three finds the remote members' copies on its first
  reconcile. In a cohort of two, or of four or more, where it applies first, it gets one more
  reconcile once a remote member reports holding the revision, before the durability gate reads its
  verdict. A coordinator *outside* `record.peers`
  is not a reconcile target, so a cohort with no holder at all stays behind; the durability gate
  in `CoordinatorRepo.commit` is what makes that shape refuse rather than acknowledge. The read path
  is no longer blind to it: `CoordinatorRepo` is handed the *same* callback instance and
  runs it once the cohort has corroborated a revision the reader cannot promote locally
  (see [transactions.md](transactions.md#read-consistency-and-staleness)), so the two
  paths heal by identical rules. The read path also hands it the archives its consult already
  received (`ConsultedArchives` in `packages/db-p2p/src/cluster/cluster-repo.ts`), so a peer that
  answered the consult is not asked again; the commit path passes none. A peer that was not ahead
  of the reader answered the consult with its claim and proof but not the block's bytes
  (`serveConsultAnswer` in `packages/db-p2p/src/storage/block-archive.ts`); its archive is reused as a
  claim only, which is all it can be, since that peer is behind the revision being acquired. It does **not** trust a single peer: the target `(rev, actionId)` must be
  corroborated by a quorum of distinct cohort archives, and the block content must
  hash byte-identically across a quorum, before it persists (`cluster/reconcile-block.ts`
  over `cluster/quorum-restore.ts`; the primitives are shared with `CoordinatorRepo`
  read-repair, which excludes the reader's own revision from that quorum — see
  [transactions.md § Read Consistency and Staleness](transactions.md#read-consistency-and-staleness)).
  **Both** quorums cap their floor at `max(cohort peers excluding self, repairCorroborationClusterSize − 1)`
  — literally the same `corroboratorCapacity` function the read-repair path calls, so the two
  restoration paths cannot drift apart on it: a cohort with exactly one
  other peer cannot supply two corroborators *or* two block-carriers, so demanding two would
  make such a cohort permanently unable to heal rather than making it safe. Block ids are
  random, not content-addressed, so the content hash is a cross-peer *agreement* check and
  never a check against the requested id — at capacity one the sole peer's bytes are taken on
  its word, which is the same trust its (equally uncorroborable) revision claim already gets.
  Taking the MAX against a *declared* size — never against the number of peers a possibly
  shrunken view happens to show — is what keeps a shrunken view of a larger cohort out of that
  relaxed branch. `repairCorroborationClusterSize` is resolved by `resolveClusterPolicy`
  (`cluster/cluster-policy.ts`) from `clusterPolicy.repairCorroborationClusterSize`, falling back
  to `clusterPolicy.assumedClusterSize` and then to `clusterSize` when both are absent —
  deliberately the strict fallback, so an unconfigured node keeps the floor of two. A genuine
  small deployment declares one of the two `clusterPolicy` fields to heal, neither of which — unlike
  lowering `clusterSize` — lowers its replication factor.
  `clusterPolicy.repairCorroborationClusterSize` is the one to prefer: it moves this yardstick and
  nothing else, whereas `clusterPolicy.assumedClusterSize` also raises the membership admission
  gate's low-confidence write floor, which can refuse writes. All of these are read once, at node
  construction; a deployment whose machine count changes applies the new number by building a new
  node, not through a runtime setter (see
  [cluster.md](../packages/db-p2p/docs/cluster.md) → *Changing a size after the node is running*).

  **How many machines repair actually needs** (swept over `resolveClusterPolicy` +
  `corroboratorCapacity` + `quorumSize`, and pinned in `test/quorum-restore.spec.ts` under *how
  many answering peers a repair needs, by deployment size*). **The whole table is about
  *uncertified* claims** — an answering peer that serves nothing but its own word for the revision
  and the bytes. A peer that also serves a verified cohort commit proof is on a different track
  entirely and none of these rows constrain it; see *The certified exception* below the table.
  **Every row assumes the block already has at least as many cohort-peer holders as that row's
  *must answer* column demands** — those peers have to answer *and agree*, which only a peer that
  holds the block can do. A block with fewer holders than that is a different failure, and machine
  count does not fix it; see the paragraph below the table:

  | machines | cohort size declared? | peers besides the reader | peers that must answer *that reader* | can repair (given that many holders)? |
  | --- | --- | --- | --- | --- |
  | 2 | no (falls back to `clusterSize`, default 10) | 1 | 2 | **never** |
  | 2 | yes (`repairCorroborationClusterSize: 2`, `assumedClusterSize: 2`, or an honest `clusterSize: 2`) | 1 | 1 | yes, with no margin |
  | 3 | either | 2 | 2 | yes, with **no margin** |
  | 4+ | either | 3+ | 2 | yes, survives one unreachable peer |

  **The table starts at two because one machine is not a repair question at all** — a solo cohort has
  no peer to consult, serves its own copy, and marks the block checked on the way out
  (`cluster-fetch:solo-self-skip`). That is not a degenerate case to be designed around: **one and two
  are supported sizes.** A group begins as a single machine, typically a phone; the ordinary next step
  is a second added as a backup, or a pairing with another member's group of any size (see
  [architecture.md](architecture.md#supported-deployment-sizes--one-machine-and-two-are-ordinary-not-degenerate)).
  So read the first row — a two-machine deployment that declared nothing and can therefore *never*
  repair — as a rough edge on an ordinary path, not as a misconfiguration the operator should have
  known better than to create. The size is taken from configuration rather than from the observed view
  on purpose, because the observed view is unauthenticated and an attacker who can shrink it must not
  be able to talk the floor down; how that squares with a second machine that arrives by a *user*
  action is settled (ticket `small-cohort-arming-rule`): the host application that performed the
  enrollment should derive `clusterPolicy.repairCorroborationClusterSize` from its own membership
  records — an authenticated application-level declaration, not a network observation, and the field
  that raises this floor *without* also raising the admission gate's write floor (see
  [cluster.md](../packages/db-p2p/docs/cluster.md) for the recommendation and its caveats). The
  *never* in the first row is also cheaper than it reads: the provably-unmeetable floor now arms the
  lazy read-repair window — one consult per window instead of one per read; see the
  `cohort-too-small` arming note below — and certified claims repair at any size regardless. Note too what the second
  row buys and what it costs: the floor relaxes to one, so repair works — and the sole partner's
  uncertified word is then accepted with nothing to check it against.

  Three consequences are worth stating plainly, because all three have cost real debugging time.
  **Three machines is the minimum that can ever repair, not a size at which repair is safe**: the
  reader has exactly two peers and needs both, so one peer unreachable *from that reader* — healthy
  and reachable from everyone else — leaves that reader's copy permanently unrepairable. **Declaring
  `assumedClusterSize: 3` does not conjure a third peer**; it has the same zero tolerance as an
  undeclared three. And **the `4+` row's "survives one unreachable peer" is conditional on that row's
  holder assumption — two of them — not a blanket guarantee at that size**: wherever the
  corroboration floor is two (every row but the declared-two-machine one), a block that only one
  cohort peer holds *and cannot certify* cannot be repaired at *any* machine count, four-or-more
  included — more machines never manufactures a second copy of a block that only ever had one. Two
  things escape that. The declared two-machine row escapes it by size: its floor relaxes to one, so a
  lone peer's claim *is* adopted there and a singly-held block repairs like any other. And a lone
  holder that still has the cohort's commit proof escapes it at *every* size — see below. The usual
  way a block ends up stranded is being written while the deployment (or that block's cohort) was
  smaller. Growing the deployment afterwards *does*
  now copy it — that is the `RebalanceMonitor` `grown` arm below — but the copy is not instantaneous:
  a peer counts as holding the block only once a push to it is CONFIRMED, so a push that fails is
  re-detected and retried on later checks (bounded by `growthMaxAttempts`, default 5, after which
  that peer is given up on until it leaves the cohort and rejoins). Until a retry lands, the block
  still has its single copy and this is reported as `cluster-fetch:repair-deadlock` with
  `reason: 'sole-holder'` (below) — a diagnosis, not a fault of
  the read path, and one an operator at four-plus machines can otherwise easily miss.

  **The certified exception — when one holder is enough at any size.** Everything above measures a
  claim by how many *other peers* say the same thing. A peer that retained the cohort's commit proof
  for the revision it is serving does not need them: the proof carries the cohort's own signatures
  over that `(block, revision, action)` — and, when the commit declared a content digest, over the
  bytes too — so a verifier checks it offline against the proof's signer list instead of polling for
  a second opinion. Both restoration paths (`CoordinatorRepo` read-repair and the commit-path
  reconcile) run peer-attached proofs through `cluster/certified-claims.ts` first, and a claim whose
  proof verifies is selected with **no corroborating peer, at any cohort size, where nothing
  multi-peer contests it** — the declared-two-machine row's relaxation, available everywhere, and
  earned rather than assumed. The content gate has the same short-circuit for a proof that declared
  a digest matching the served bytes. So the *never* in the two-machine undeclared row, and "a block
  only one cohort peer holds cannot be repaired at any machine count", are both statements about
  proof-less holders only. A certified lone holder repairs in either case. Four limits worth
  knowing:

  - **How many peers signed the proof decides how far it reaches.** A solo cohort self-signs its own
    commits (*One-peer proofs* above), so a one-signature proof is routine rather than exceptional,
    and it is only ever one machine's word about its own commit. The selectors therefore weigh the
    proof's signer count (`ClaimCertification.signerCount` → `RevClaim.certifiedSignerCount`, and
    the content-side pair): a **multi-signer** proof — two or more distinct cohort members signed —
    outranks peer votes at the same revision outright, while a **single-signer** proof wins only
    while nothing multi-peer contests it. At the same revision, two or more distinct peers agreeing
    on a different `(rev, actionId)` beat it, and so does any multi-signer proof; on the content
    gate, a group of two or more distinct carriers agreeing on different bytes displaces it (a
    single carrier does not, even where a relaxed quorum lets one vote "meet" it). Two single-signer
    proofs disagreeing at one revision do not deadlock the selection — they both yield to whatever
    multi-peer agreement exists. A claim marked certified with no signer count recorded is weighed as
    single-signer, the conservative direction. This is what keeps a briefly-partitioned machine's
    self-signed fork from overruling the cohort that stayed together *at the same revision*. One
    revision ahead the claim carries no lineage to tell a fork from a lagging cohort, so the claimant
    is asked (*One-peer proofs* above): a single-signer certified pair strictly above a pair backed
    by more than one machine — two or more distinct supporters meeting the quorum, or a multi-signer
    proof — has each of its claimants asked whether its history contains that pair, and an
    `excludes` answer sets the lone pair aside so the group's pair wins; `contains` or no answer
    keeps the lone pair. Three shapes are deliberately left as they are, for the partition-healing
    design (backlog `feat-replay-mode-collections-merge-divergent-histories`): a fork between two
    single-signer machines has no group's side to prefer, so the higher revision wins; a fork between
    two halves that each kept two or more members is multi-signer on both sides, so nothing is
    asked; and a block the group never touched after the fork point looks, at the block level, like
    a plain extension of the pair the group also holds, so repair adopts it — the collection-level
    fork is still refused at the log tail, which every commit touches
    (`collection:context-not-lowered`). What the group's writers then see is the cost the
    equal-revision rule already accepted: in a cohort of three the lone machine's member refuses the
    group's next write at the forked revision as stale, super-majority at three needs all three, and
    the write ends in `SyncRevisionStalledError` until the lone machine writes (its write lands by
    the behind-reconcile, and the fork resolves toward it) or leaves. Before the lineage question the
    same scenario cost the group its agreed write silently, on every member, instead. Repair never
    lowers anyone: the lone machine's own claim is excluded from its own consult, so it keeps its
    fork and its handle keeps refusing the group's lineage.
  - **Ordinary corroboration still wins when it is higher.** A pair corroborated by peers at a
    *strictly higher* revision than the top certified one is selected over the proof, so a legacy
    uncertified tail written after the last proven revision stays readable. (A merely
    *uncorroborated* higher claim never outranks a proof — it is not evidence at all.)
  - **Proof retention is per revision, and a proof-less revision gains one only by back-fill.** A
    revision that first landed proof-less gets a proof when a later certified push names that same
    `(rev, actionId)` and the proof's declared digest matches this node's own bytes (*Back-filling
    onto an already-held revision*, under Durable commit proof above). Until then, blocks written
    before proofs existed have none, and a member whose materialization disagreed with the declared
    digest never gets one; both fall back to the table above. A repaired replica *does* serve the
    proof onward, so a certified block's coverage grows with each heal.
  - **A verified proof says the listed signers signed, not that they are this block's cohort.**
    Anyone holding N keys can stand up their own N-peer cohort and self-certify. Closing that needs
    a membership anchor (`feat-cluster-membership-threshold-cert-anchoring`, open); until then the
    residual is logged, never silently accepted. See *What a passing verdict does not say* above.

  Two signals name this rather than leaving it to be re-derived from logs:

  - **`repair-fault-tolerance`** (`cluster/cluster-policy.ts`), once per node construction, when
    the cohort size is undeclared *or* the resolved `repairCorroborationClusterSize` is three or
    fewer. It states the requirement, names the remedy, and says which of the two conditions fired
    (`cohortUndeclared`, `noRepairMargin`). It fires purely off configuration, so a
    correctly-provisioned large deployment sees the undeclared arm too — advisory, not a fault.
    (This is the renamed, widened successor to `assumed-cluster-size-unset`, which fired only when
    the size was undeclared and told operators three machines "can ignore this".)
  - **`cluster-fetch:repair-deadlock`** (`CoordinatorRepo.reportRepairDeadlock`), once per block,
    when a decline is provably permanent — not merely that this pass fell short. Carries a `reason`
    field with one of two values; they are different faults with different remedies, so each gets
    its own wording:
    - **`cohort-too-small`** — this node's cohort has fewer peers than the quorum would demand even
      if **every** one of them answered and agreed (`requiredEvenIfAllAnswered`, reported in the
      payload, compared against how many peers the cohort has). Per the table above, that is the row
      where repair says *never*: one peer besides the reader, with the size undeclared. Remedy: more
      machines, or an honest declared `clusterPolicy.repairCorroborationClusterSize` (which moves only
      this floor), `clusterPolicy.assumedClusterSize` (which also raises the admission gate's write
      floor), or `clusterSize`. This reason
      also **arms the lazy read-repair window** (ticket `small-cohort-arming-rule`): a decline the
      cohort provably cannot escape teaches nothing when repeated sooner than one window, so the
      block is re-consulted once per `readRepairWindowMs` instead of on every read. The verdict is
      computed fresh on every pass — the once-per-episode suppression covers only this log line — so
      each expired window re-arms without the line repeating; a pass with any silent peer never
      produces the verdict at all (and so never arms), and arming never suppresses the
      `unconfirmedAheadRev` doubt marker on reads served below an unsettled claim.
    - **`sole-holder`** — the cohort is big enough (does not trip `cohort-too-small`), but exactly
      ONE of its peers holds the block, that peer has no cohort commit proof for it, and every
      *other* peer answered that it holds nothing — an answer, not silence. Every row in the table
      above assumes the block already has as many cohort-peer holders as that row demands; this is
      the case where it does not, so it holds at any machine count whose corroboration floor is two —
      that is, everything but a declared two-machine cohort, where the floor is one, a lone holder IS
      corroborated, and the repair therefore succeeds rather than declining (so this reason cannot
      arise there).
      Scope is deliberately narrow: this node's own copy, if it has one, is excluded from the claim
      set (it cannot corroborate the revision it is repairing), so the message says "cohort peer",
      never "machine in the deployment" — a reader that holds the block itself still gets
      `sole-holder`. **Two remedies, not one.** The first is another cohort peer holding the block,
      i.e. committing any new revision of the block, which writes it to the current cohort. The
      second is the lone holder retaining the cohort's commit proof for the revision it serves: a
      certified claim needs no corroborating peer, so it converges inside the selection and never
      reaches this decline at all (which is also why the "a lone holder cannot second itself"
      wording stays accurate for every claim that does get here). That second remedy is not something
      an operator applies to an already-stranded block — the proof either was retained at commit time
      or was not — but it is why this case should get *rarer* over time rather than staying permanent:
      a repaired replica now serves the proof onward, so certified coverage spreads with each heal.
      What does not help either way is machine count or any configuration setting. The usual cause is
      data written while the deployment (or that block's cohort) was smaller — growing the deployment
      afterwards does not copy existing blocks to the new peers, so founding data written before
      proofs were retained can stay stranded at one copy indefinitely. Unlike `cohort-too-small`,
      this reason never arms the read-repair window: the missing thing is a *copy*, which the
      cohort-growth push or the next commit can deliver at any moment, so re-asking on every read
      can genuinely learn — the consult cost is bounded by the push landing, not by the window.

    Deliberately excluded from both: a shortfall where the cohort *could* reach quorum and some peer
    simply does not hold the block yet (that peer's own repair, or the next commit, fixes it); a
    cohort that unanimously answers "I hold nothing" (an agreed absence is an answer); and a pass
    with any silent peer (silence does not change the arithmetic — silent peers are still counted —
    but a node that could not ask everyone should not make a permanent claim, and the next clean pass
    costs nothing). There is deliberately **no** "the claims disagreed" exemption for
    `cohort-too-small`: a cohort too small to reach quorum stays too small whether its peers agree or
    not. Two or more disagreeing holders DO suppress `sole-holder` — that cohort has two copies whose
    peers simply have not settled yet, and a later pass can. Both reasons keep the per-pass
    `cluster-fetch:no-quorum` line, which still fires on every decline. The `cohort-too-small`
    message names *two* readings of the same numbers, because the node cannot tell them apart from
    the inside: a deployment that genuinely runs this few machines, or a cohort view shrunk below the
    real deployment by a partition or by routing influence — configuration will not fix the second.
    Suppression is per-`reason`, not once outright: an episode that starts as `cohort-too-small` and
    becomes `sole-holder` (the operator added the machines that reason asked for, and the block is
    still stuck) says the second thing too. It hangs off the existing `unsettledAheadClaims` entry
    and clears when the block converges. The reader-facing error is *not* yet aware of this:
    `BlockPossiblyStaleError` still implies a retry might help, which is wrong advice for a
    deadlocked repair — see the `NOTE:` at `reportRepairDeadlock`.

  No rev quorum, or no content quorum →
  it leaves the block for a later churn/rebalance retry (logged
  `reconcile:no-rev-quorum` / `reconcile:no-content-quorum`). Reconciliation is
  best-effort and bounded by a **derived** pass bound — `reconcilePassTimeoutMs` in
  `packages/db-p2p/src/cluster/cluster-policy.ts`, which is `max(RECONCILE_TIMEOUT_MS,
  5 × clusterPolicy.cohortQueryTimeoutMs)`. The read path's acquisition
  (`CoordinatorRepo.restoreCorroborated`) derives the same number from the same input, so the two
  remain on one bound without a coupling assertion: same operation, same bound. `RECONCILE_TIMEOUT_MS`
  is now that derivation's floor rather than the bound itself, which is what keeps an unconfigured
  node at the historical 5000 ms while a deployment on slow links widens the pass along with the
  per-peer budget it spends (see
  [transactions.md §Read Consistency and Staleness](transactions.md#read-consistency-and-staleness)):
  failures/timeouts are logged (`cluster-member:consensus-commit-reconcile-failed`),
  never thrown. A pass that ran to completion logs
  `cluster-member:consensus-commit-reconcile-attempted` — deliberately *attempted*, since the
  callback returns nothing and a quorum decline is a normal non-throwing outcome; `reconcile:restored`
  is the only line that means bytes actually landed. An *ahead* member already holds ≥ the rev, so it does not reconcile
  downward. Reconciliation deliberately runs **after** `StorageRepo.commit` returns, once
  its per-block latches are released: `saveReplicatedBlock` takes the same
  `Block.write:<blockId>` write latch, so fetching the base from inside the commit path
  would deadlock against the lock the commit already holds. That constraint is why a member
  with no base *refuses and heals* rather than *fetching then committing*.

  **Certified-claim log lines, and which of them are incidents.** Cohort commit proofs added five
  lines across the two repair paths — the `reconcile:` prefix is the commit-path reconcile, the
  `cluster-fetch:` prefix is `CoordinatorRepo` read-repair. Two of them are *incidents* and must not
  be read as ordinary shortages:

  - **`reconcile:certified-equivocation`** / **`cluster-fetch:certified-equivocation`** — two proofs
    that both verify certify *different actions into the same revision*. The whole revision selection
    declines rather than picking a side, so the block stays unrepaired permanently and by design.
  - **`reconcile:certified-content-equivocation`** — two proofs that both verify certify *different
    content digests for one revision*. Same outcome on the content gate.

  Only proofs of **comparable weight** equivocate, so these lines fire on multi-signer conflicts and
  on solo-versus-solo with nothing else to defer to. A single-signer proof disagreeing with a
  multi-signer one at the same revision is a lone machine's fork losing to the cohort — it resolves
  in the cohort's favor and logs a routine selection, not an incident. Two single-signer proofs
  disagreeing likewise resolve, rather than declining, whenever multi-peer corroboration exists at
  that revision to defer to. That is deliberate: an incident line has to mean *the keys signed both
  sides at comparable authority*, and a self-signed solo receipt would otherwise let any one machine
  manufacture a permanent decline.

  Both mean whoever holds the cohort's signing keys signed both sides. **This is a key compromise,
  not a capacity problem: adding machines or lowering a corroboration setting does nothing.** The
  remedy is investigating the cohort that signed — which keys, and what else they signed. Neither
  claimant is penalized, because which side is wrong is exactly what a verifying node cannot know.
  Each equivocation line is accompanied by the routine `reconcile:no-rev-quorum` /
  `no-content-quorum` decline for the same pass, which on its own reads as a routine shortage; the
  equivocation line is the one that says *why*, and is what makes the two declines distinguishable
  in a log search.

  The remaining three are informational:

  - **`reconcile:certified-selected`** / **`cluster-fetch:certified-selected`** — the certified rule,
    rather than peer corroboration, chose the revision. Carries `claimants`, which may legitimately
    be `1`: the corroboration is the proof's signature set, not other voters.
    Relatedly, **`cluster-fetch:local-current`** (the read-repair pass that found the cohort
    corroborating at or below what this node already holds) carries `voters` — the distinct
    corroborating supporters behind that currency judgment, `1` in a two-member cohort — and
    `certified: true` when the certified rule selected, so "this node's currency rests on one
    peer's word" is visible in the line without re-deriving it (ticket `small-cohort-arming-rule`).
  - **`reconcile:proof-uncertified`** / **`cluster-fetch:proof-uncertified`** — a peer attached a
    proof that did not verify, with the `failure` reason. Expected in mixed-version deployments
    (`legacy-record`) and on relayed junk (`malformed-proof`); only the reasons that prove the
    artifact itself lies penalize the serving peer.
  - **`reconcile:content-rejected`** — a peer's proof verified but its served bytes contradict the
    digest that proof declared. Those bytes are dropped from the content quorum and that peer is
    penalized, while its (genuinely verified) revision claim still counts; repair continues on the
    other holders.

  The lineage question (*One-peer proofs* above) adds two more on each path, both informational:

  - **`reconcile:fork-declined`** / **`cluster-fetch:fork-declined`** — a lone machine's single-signer
    claim above the group's pair was asked about that pair, a claimant answered `excludes`, and its
    claim was set aside so the group's pair won. A lone machine's fork losing to the group it left,
    not an incident: nobody is penalized, and the lone machine keeps its fork.
  - **`reconcile:solo-ahead`** / **`cluster-fetch:solo-ahead`** — the same round when no claimant
    excluded the pair, so the lone pair is selected as before the question existed; `verdict` says
    whether a claimant confirmed its history contains the pair (`same-lineage`) or none could say
    (`unknown`).

  Both carry the two pairs (`solo`, `cohort`), the machines asked (`claimants`) and each one's answer
  (`answers`, `silent` for a question that went unanswered); [debugging.md](debugging.md) reads them.
- **The coordinator tolerates the same divergence, in both its shapes — on a durable majority.**
  When `CoordinatorRepo.commit` finds its own member did not execute during consensus, it falls
  back to a local commit — which can diverge for reasons the caller is not responsible for. A
  thrown missing pend and a returned `missing-base-revision` refusal are treated identically: if
  the record shows a simple majority approved the commit **and a strict majority of the cohort
  reports holding the revision** (`cohortCommitOutcomes`, the other members' post-reconcile
  reports; "holding" in the sense of
  [correctness.md §1.2 Nodes](correctness.md#12-nodes), *Storage durability*), report success (`coordinator-repo:commit-local-failed-cluster-succeeded`) and let
  replication converge this peer. Returning the refusal instead would surface a *landed*
  transaction as a stale loss, since db-core's `commitPhase` treats any returned `success:false`
  as a stale loss and its coordinator re-drives the refused collection — alone, even after a
  sibling collection committed — until its retry budget is exhausted. Without that durable
  majority the answer is the gate's retryable refusal (`COMMIT_NOT_DURABLE_REASON`,
  `coordinator-repo:commit-not-durable`): nothing is known to hold the revision, and the members
  that refused have dropped their pending records, so the writer must cancel and re-drive at a
  fresh revision. The gate is evaluated *before* the fallback commit, and a failing gate skips it:
  this node counts toward the majority only when it is inside `record.peers`, and an off-cohort
  coordinator's copy is a lone holder no cohort member ever reconciles from — exactly the seed of
  the "revision exists on one node that is not responsible for it" placement. A `success:false`
  with any other reason is a genuine lost race and still reaches the caller. The locally-executed
  arm applies the same gate: its own member's retained verdict is this node's contribution to the
  count; a missing verdict is not counted, and neither is an own-action confirmation of a refused
  verdict (`confirmCommitRivalAgainstLocal` fires on the first held block, so it clears the
  conflict answer but does not prove every block of the commit is held — the retained verdict
  already does when they are). Freshness arming (`markBlocksSeen`) stays tied to the *vote* count — the two quorums
  answer different questions and are not conflated.
- **A block read has three answers, not two: present, authoritatively absent, or unavailable.**
  `GetBlockResult` carries an optional `unavailable` field
  ([`network/struct.ts`](../packages/db-core/src/network/struct.ts)) that a repo sets ONLY when it
  knows its own answer is a guess; an absent field means authoritative, so every producer that
  never sets it (including `TestTransactor`) keeps its existing meaning. Three producers set it:
  `StorageRepo.get` flags `'unmaterializable'` when the block reads as absent but this node holds
  records proving it exists — the missing-base promotion refusal above, a `getBlock()` throw on a
  `latest` this node cannot materialize (truncated history, or a failed restore of a revision whose
  range it claims; caught **per block**, so one broken block no longer fails its whole batch), or a
  pending overlay that materialized nothing over an absent committed base. A block with **no
  committed revision at all** is deliberately NOT in that set: `getBlock` reports an absent base
  rather than throwing (nothing is being *failed* to reconstruct), so a pending-only insert read
  with a context is served from its pending overlay, and only an overlay that produces no block —
  a pending *update* with nothing to apply itself to — is flagged. A pending *delete* over a real
  committed base is likewise unflagged: an intended tombstone is an authoritative absent.
  The overlay is per block: a read naming a pending action (`ActionContext.actionId`) gets that
  action laid over each block where the node holds its pending record, and the plain answer for the
  same context on every other block — never a failure of the whole batch. Nothing in production
  names a pending action today: the field is reserved for tentative reads in long-lived pend, and
  an overlay answer must never be kept by a read cache as committed content.
  `CoordinatorRepo.get` flags a locally-missing block whose cohort consult could not rule it out,
  and the reason **names what the consult established** rather than one catch-all:

  | what the repair pass found | flag |
  | --- | --- |
  | whole cohort answered "holds nothing" (the routine new-collection probe) | none — authoritative absent |
  | there was nobody to ask: `findCluster` returned an empty cohort, or only this node — the read carried no floor for the block, and the node is not waiting on a bootstrap peer | none — authoritative absent |
  | there was nobody to ask, but the read carried a floor for the block (`BlockGets.floors`): the asker's own log names it | `'named-by-log'` |
  | there was nobody to ask and no floor, but a bootstrap peer this node was configured with has never been heard from | `'cohort-unreachable'` |
  | part of the cohort answered, part was silent — or the consult threw outright | `'peers-unreachable'` |
  | this node knows of cohort members outside itself and could reach none of them | `'cohort-unreachable'` |
  | a peer positively claimed a revision that was neither corroborated to a quorum nor acquired | `'claimed-elsewhere'` |

  The third producer is the transactor, one layer up. `NetworkTransactor.get` returns a block for
  which no coordinator it asked gave any response — every request carrying it threw, timed out or
  was still in flight at the deadline, through its second-chance round — as `'peers-unreachable'`
  with no block, the reason the table gives a consult that threw, so the read of that block fails
  typed while the other blocks of the same read are returned. A coordinator that responded and left
  a requested block out is a protocol fault rather than unreachability, and still fails the whole
  read with its `Some peers did not complete` aggregate — a `PeersIncompleteError` whose `phase` is
  `'get'` (`packages/db-core/src/transactor/peers-incomplete-error.ts`), so a caller can tell that
  protocol fault from the four transactor aggregates without reading the sentence.

  Note the second row: `'cohort-unreachable'` is *silence from machines this node knows about*, not
  isolation in general. A node whose routing view yields no cohort member at all, and whose
  configuration names no bootstrap peer — a founder or a one-machine deployment on a cold boot —
  consults nobody, and its local emptiness is served as an authoritative absent, unflagged, unless
  the read carried a floor (the third row). So a consumer relying on `'cohort-unreachable'` to
  detect isolation must also tolerate the unflagged absent; the two differ only in whether the node
  knows of anyone else: peers FRET still remembers, or bootstrap peers it was configured with.

  The third row exists because "nobody to ask" is not evidence the block was never created: a
  self-only view is also what `findCluster` returns while genuine peers are still unidentified. On
  its own the node has nothing to weigh against that, so a floor-less read keeps the authoritative
  absent — which keeps a one-machine deployment's `createOrOpen` probe at one round. A floor is the
  asker's evidence: it walked a log entry committing a revision of the block, so on a block this node
  does not hold at all, "never created" contradicts what the asker already knows. Seen as GitHub
  issue #27, a joining node whose cohort view stayed self-only read a catalog block its own log had
  just named and failed with `Missing block`. Flagged instead, the read earns the transactor's
  second-chance round with this node excluded, which can reach a connected peer that holds the
  block, and when none can it ends in `BlockUnavailableError` rather than an untyped `Missing block`.
  `'named-by-log'` ranks with `'claimed-elsewhere'` in the transactor's merge: both say the block
  exists. One cost: a log entry is not proof its blocks landed (backlog
  `bug-a-refused-write-can-leave-its-log-entry-behind`), so on a one-machine deployment a floored
  read of an inserted block that landed nowhere now ends in that typed error where it ended in
  `Missing block` (the `NOTE:` at `unavailableReasonFor` in
  `packages/db-p2p/src/repo/coordinator-repo.ts`). A consulted cohort whose every member answers
  "holds nothing" under a floor is the same contradiction with a weaker cause (every reachable
  member is behind) and stays an authoritative absent.

  The fourth row is the configured case. A node built with `bootstrapNodes` knows from its own
  configuration of other machines it was told to join through, and until it has heard from them a
  self-only view is what it would see whether or not they hold the block. This is the other half of
  GitHub issue #27: a joining node opened the shared table catalog in the instant after start,
  before it had dialed the machine it was told to join, found nothing, founded its own catalog and
  committed it alone, and the two catalogs collided once its cohort widened. Three things close
  that window, in the order a start-up meets them:

  - **The bootstrap peers are dialed the moment the node has started** (`BootstrapContactTracker`
    in `packages/db-p2p/src/network/bootstrap-contact.ts`, driven by `createLibp2pNodeBase`). Left
    to `@libp2p/bootstrap`, the first dial comes from a timer one second after start, and a node
    that opens anything inside that second opens it alone.
  - **A cohort assembly that finds this node alone waits, bounded, and is made again**
    (`bootstrapContactImminent` in `packages/db-p2p/src/libp2p-key-network.ts`). It waits only on
    evidence available now: a dial of a bootstrap peer or identify on a connection to one still in
    flight, or a connected bootstrap peer that has been identified as serving this network and
    that FRET has not admitted to the ring yet. The bound is
    `NodeOptions.bootstrapContactTimeoutMs`, and the first time the wait ends without contact it is
    closed for the life of the process, so a node whose bootstrap peer is down pays for one failed
    dial, once, and a node with no bootstrap peers never pays.
  - **While any configured bootstrap peer has never been heard from, a view that asked nobody does
    not rule a block absent** (`absenceFlagFor` in `packages/db-p2p/src/repo/coordinator-repo.ts`,
    which asks the key network's `awaitingBootstrapContact`).

  **Heard from means identify has settled what the peer is**, in this process: it answered with its
  protocol list, whatever the list says, or it refused this network's identify protocol; or its
  serving verdict was restored from persisted state. The refusal matters because a bootstrap peer
  is often infrastructure, a relay or another group's node on a different network, and identify
  here is network-namespaced, so such a peer never completes it. Its refusal is the one definite
  "not one of ours", and it arrives one round trip after the connection opens, so a node alone on
  its own network behind such a peer founds what it needs without waiting. A connection is not an
  answer, and neither is the peerStore's protocol list: libp2p adds every protocol a stream
  negotiates, in either direction, to that list, so a peer of this network shows a partial list,
  which reads as foreign, for the moment before its identify lands. The built-in identify trigger
  discards the exchange's outcome, so the node runs identify on connection open itself and
  observes it (`identifyOnConnectionOpen` in `packages/db-p2p/src/network/identify-on-open.ts`).

  `Collection.createOrOpen` and `Collection.open` already throw `BlockUnavailableError` on a flagged
  header probe, so a joiner that cannot reach its bootstrap peer fails to open, retryably, and
  commits nothing; one that can reach it consults it and finds the existing collection. A read that
  also carried a floor keeps `'named-by-log'`, the sharper evidence. The cost is recorded at
  `absenceFlagFor`: a node configured with a bootstrap peer that is permanently gone, and holding
  no persisted network state, can neither create a collection nor read a block it lacks until that
  peer is heard from or taken out of its configuration. Out of scope here: a write to a collection
  the node already holds, made before contact, still commits alone, at `local`. What it now does is
  say who it is owed to: every serving member the node knows of that belongs in the block's cohort
  but is missing from it (`absentCohortMembers` in `packages/db-p2p/src/libp2p-key-network.ts`) is
  named in the answer's `unconfirmed` and in the under-replication ledger, so the copy is pushed to
  that member as soon as it is connected (see
  [packages/db-p2p/docs/repo.md §The durability gate and the under-replication ledger](../packages/db-p2p/docs/repo.md#the-durability-gate-and-the-under-replication-ledger)).
  A write that asks not to be committed alone (`refuseSolo`, which only the offline queue sets) is
  refused instead ([offline-sync.md §When to submit: the reachability gate](offline-sync.md#when-to-submit-the-reachability-gate)).
  Whether other such writes should be admitted at all belongs to the partition-healing design (backlog
  `feat-replay-mode-collections-merge-divergent-histories`).

  "Remembers" has to cover which of those peers serve this network, not only that they exist. The
  cohort admits only peers positively classified as serving, and the classification reads each
  peer's advertised protocols from the libp2p peerStore, which is in memory. So after a restart
  every peer FRET restored reads as not-yet-identified until it reconnects, and a restored table on
  its own still yields a self-only cohort. With network-state `persistence`
  (`createLibp2pNode({ persistence })`), a restart keeps both FRET's table and the serving verdicts
  for the peers in it (`servingPeers`, `packages/db-p2p/src/libp2p-key-network.ts`), so a restarted
  node assembles the cohort it had before and lands on the flagged side. Without `persistence` a
  restart is a cold boot. Only a positive verdict is remembered, and a fresh protocol list always
  replaces it, so a node that has never seen a serving peer, one behind a relay shared with other
  networks included, is unaffected.

  When a remembered peer never returns, FRET's own liveness is what ends the doubt, not a timer:
  once FRET marks the peer dead it leaves the cohort, the cohort shrinks to self, and the unflagged
  absent answers again. Since `p2p-fret` 1.2.0 that verdict waits longer for a peer this node has
  watched stay up a long time: from 10 minutes of observed uptime it gets a grace of uptime / 12,
  capped at 5 minutes by default (FRET's `maxDeadGraceMs`), so the doubt can outlast a departed
  long-lived peer by that much. Until then reads of blocks this node lacks fail with `'cohort-unreachable'`,
  and creating a new collection through this node fails, because its header probe cannot be ruled
  absent. That is the cost the same process already paid, before any restart, when a partner went
  offline; persistence only stops a restart from erasing it. The revisit condition is recorded at
  `membershipOf` in `packages/db-p2p/src/libp2p-key-network.ts`.

  No row is remembered after the read: every read of a block still missing locally consults again,
  so an unflagged absent always rests on a consult made for that read. That includes the
  cohort-of-one case of the second row — a memo of it served a block another coordinator had just
  committed as never created once this node's self-only view grew (GitHub issue #20), and was
  removed. See § Lazy read-repair window in [transactions.md](transactions.md) for what that costs
  a one-machine deployment.

  When several apply the sharpest evidence wins: a claim outranks any amount of silence, and total
  silence outranks partial. A consult that *throws* (the cohort lookup itself failed) stays
  `'peers-unreachable'` even on an isolated node — a routing failure says nothing about how many
  cohort members were reachable. `'cohort-unreachable'` tells the caller there is no
  better-connected coordinator to re-ask — but the absence is still **not** served as
  authoritative: a node that reached nobody has zero information about the cohort, and believing
  its own emptiness is exactly the failure the fail-closed rule exists to prevent (a partitioned
  node would otherwise report every never-locally-seen block as absent).
  Whether an isolated node's own view is good enough for a given read is per-read policy that
  belongs to the caller; `BlockUnavailableError.reason` carries the value out verbatim so a
  consumer can discriminate on it. `'claimed-elsewhere'` extends the fail-closed rule to an
  absence a peer has flatly contradicted: the same one-claim-raises-doubt tradeoff the
  currency bullet below accepts, mirrored onto the missing path. The unflagged first row is what
  keeps the one-round-trip path `createOrOpen` depends on. Silence is distinguishable from
  "I hold nothing" because `ClusterLatestCallback` is a
  three-way contract: an `ActionRev` is a claim, a resolved `undefined` is the peer answering that
  it holds nothing, and a **rejection** is silence — so implementations must let transport errors
  propagate, and the coordinator deadlines each per-peer query (rejecting, not resolving, on
  expiry) so a slow peer counts as silent too. One member's answer can arrive without asking it:
  the cohort member that sent the read, whose own statement of what it holds
  (`BlockGets.askerHolds`, bound to the peer its connection authenticated) stands in for the
  callback when it cannot put anything ahead of the coordinator — a stated revision as its claim,
  "holds nothing" as the resolved `undefined`, and never as silence, since the member did answer
  (`askerStatementFor` in `packages/db-p2p/src/repo/stated-holdings.ts`; the rule and its limits are
  in [transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)). One
  silent peer flags the whole consult, fail-closed:
  it could be the sole holder. A merely-stale block keeps its real local answer,
  unflagged, whatever the consult did; so do `skipClusterFetch` sync reads. Consumers: `NetworkTransactor.get`
  treats a flagged entry as *not* answered — it earns the second-chance retry an authoritative
  absent deliberately does not — and merges per block by ranking (see the currency bullet below
  for the full order). `TransactorSource.tryGet` converts a surviving blockless flagged entry
  into a thrown `BlockUnavailableError` (naming the block and reason, recording no read
  dependency), so a query against a collection this node cannot read fails loudly instead of
  returning zero rows. `BlockUnavailableError` is not a `StaleFailure`: `Collection.sync` does not
  absorb or retry it. Every other consumer that reads a `GetBlockResult` directly checks the flag
  before drawing a conclusion from an empty `state`: `Collection.checkedLogTail` (the log-tail
  read bypasses `TransactorSource`, because the refresh needs the tail's `state`) applies the same
  `answeredBlock` check `TransactorSource.tryGet` does, and so throws rather than opening with no
  `ActionContext`;
  `NetworkTransactor.getStatus` throws rather than reporting the action `aborted`;
  `SpreadOnChurnMonitor` keeps the block tracked rather than self-pruning it from the replication
  set. `ClusterMember`'s promise vote (`validatePendOperations`) does not read a `GetBlockResult` at
  all: its two questions — the committed revision, for the stale-revision check, and the pending
  records with their slots, for the reservation check — are metadata, so it asks storage for exactly
  that (`StorageRepo.heldRevisions` and `StorageRepo.listPendingClaims`, the same reads
  `StorageRepo.pend` makes at apply). A member still catching up, holding a `latest` it cannot yet
  materialize, therefore still judges the revision it holds, and a block with no committed revision
  still shows the records reserving it. A member that cannot establish a block's revision at all
  approves rather than vetoing — the answer a member holding nothing for the block already gives —
  and logs `cluster-member:validation-block-unavailable`; the approved pend's own commit brings it
  current through the fork guard and behind-reconcile (see *A behind member actively reconciles*
  above). Only its fallback for a repo without those reads (a test double) reads `get`, where a
  flagged entry is likewise "no answer".

  **A third, POSITIVE marker says whether a cohort member other than the answering node vouched for the answer.** The two flags above are doubts: absent means "no reason to doubt this", which an answer nobody was asked about also satisfies. So a node whose cohort view holds only itself answers an absent block as an authoritative absent, and serves a held block from its own copy for a whole read-repair window, and a reader cannot tell either from an answer the whole cohort confirmed. `GetBlockResult.cohortConfirmed` ([`network/struct.ts`](../packages/db-core/src/network/struct.ts)) closes that: `CoordinatorRepo.get` sets it when the consult the answer rests on — the one made for this read, or the one that armed the window the answer was served under and is no older than that window — heard from every member of its non-self cohort view, at least one such member exists, and nothing it heard is ahead of what it served; or when the window was armed by a commit another cohort member co-signed. The stamp's age is checked rather than assumed, because "this read consulted nobody" is not only "the window is fresh": a block under a silent-consult hold (docs/transactions.md § *A consult a silent peer left unarmed holds the block*) is not consulted whatever the stamp says, and the stamp standing then is the one from before the silence that placed the hold — the pass this marker most specifically refuses to vouch for. A quiet span is the one stamp allowed to outlive the window, and it is admitted through its own check instead ([transactions.md § Lazy read-repair window](transactions.md#lazy-read-repair-window)). It is positive on purpose, so every answer that does not know reads as unconfirmed: a repo that predates the field, a `TestTransactor`, a solo-self consult, a `skipClusterFetch` sync read, a read served while its consult runs behind it, and a consult one member of which was silent. Partial silence not vouching is deliberately stricter than the serve itself — such a read is still served unflagged and still arms the window, because a silent member carries no revision to be behind of, but it may hold a revision the others missed, and the one consumer of this marker deletes data. The marker never sits beside `unavailable` or `unconfirmedAheadRev`, and nothing branches on it except the blob reclaim pass (docs/blobs.md §[Lifetime](blobs.md#lifetime)), which may release a blob on an answer nobody confirmed only when this node is genuinely the whole cohort — the other half of that pair, `KeyNetworkCohortReachability.aloneFor` in `packages/db-p2p/src/network/cohort-reachability.ts`. `BlockGets.awaitConsult` is its request-side companion: a read that sets it has the expired window's consult run in FRONT of the answer rather than behind it, as `'paranoid'` always does, so the answer can carry that consult's verdict. It overrides `skipWindowConsult` when both are set, changes nothing for a read inside the window, and is set only by that reclaim pass, whose reads must be confirmable.

  **The one consumer of that marker is the blob reclaim pass, which is the only code in this repository that deletes replicated data on a schedule.** `BlobReclaimPass` in [`blob/reclaim-pass.ts`](../packages/db-p2p/src/blob/reclaim-pass.ts) reads every registered blob reference tree every six hours and gives back the storage of blobs no committed row names any more ([blobs.md §Lifetime](blobs.md#lifetime)). Its counting rule is why both fields exist: a pass releases a hold only when two passes a grace period apart, 7 days by default, each read every tree authoritatively AND either every block answer carried `cohortConfirmed` or this node is the whole cohort of the blocks that did not (`KeyNetworkCohortReachability.aloneFor`). So an answer this repo served from its own copy without asking anyone — the case the marker refuses to vouch for — is actionable on a genuine one-machine deployment and nowhere else, which is exactly the distinction a reader could not otherwise make. `BlockGets.awaitConsult` is what lets such a read be confirmable at all: without it the consult behind an expired window runs after the answer is served, so no answer the pass receives could ever carry the marker. Both are set and read in one place, `ConfirmationRecordingTransactor` in [`blob/confirmation-recording-transactor.ts`](../packages/db-p2p/src/blob/confirmation-recording-transactor.ts), the read-only transactor one pass reads through.
- **A present answer separately says whether it is confirmed CURRENT — `unavailable` is about
  existence, `unconfirmedAheadRev` is about currency.** `GetBlockResult` carries a second optional
  doubt marker ([`network/struct.ts`](../packages/db-core/src/network/struct.ts)):
  `unconfirmedAheadRev`, set when a repo served real committed content it could not confirm is
  current because a cohort peer claimed a strictly higher revision the repair pass could not
  settle. Absent means confirmed, so every producer that never sets it keeps its meaning. One
  producer sets it: `CoordinatorRepo.get`, narrowly — the entry has a committed revision (never a
  plain absent; that is the existence flag's business), the served revision is still strictly
  below the claim after the repair pass ran, and the caller asked for a view that should contain
  the claim (an unpinned "latest" read, or a pin at/above the claimed revision — a read pinned
  *below* the claim is being served correctly and stays unstamped, which keeps a collection's
  context-pinned data reads quiet). The claim reaches `get` from both non-converging shapes: a
  claim that failed the read-repair corroboration quorum (`queryClusterForLatest` returns the
  highest such claim on its no-quorum path — evidence of doubt only, never a revision to adopt;
  relaxing the quorum instead is the attack `quorum-restore.ts` exists to prevent), and a
  corroborated revision this node failed to converge onto. A cohort that is merely silent and
  claims nothing never stamps — silence carries no revision to be behind of, so the merely-stale
  pin above holds. The doubt **outlives the consult that formed it**: a corroborated-but-unacquired
  pass marks the block seen, so the read-repair window skips the next consults, and a doubt that
  lived only in that consult's return value would let every read inside the window serve the same
  content as confirmed again. `CoordinatorRepo` remembers the unsettled claim per block —
  **with the peers that made it** — and keeps stamping from it. The memo is *weakened* — retired, or
  revised down to a lower revision — on exactly one rule: **at least one cohort member outside this
  node answered the consult, AND no peer that made the claim was silent in it** (or the node reached
  the claimed revision, which settles the claim outright). Both directions of weakening answer to
  that one rule, because they hide the same thing: a later consult that records a *lower* claim
  replaces the higher one, and once this node reaches the lower revision the mark disappears
  entirely — so a peer that never made the higher claim must not be able to revise it away either.
  Raising a claim needs no such licence; a higher claimed revision stamps everything the one it
  replaces did and more. Each of the three positions a claimant can be in has its own reason: one
  that *answered*, on a consult that found nothing ahead, has retired its own word; one that was
  *silent* blocks weakening, because nobody else can speak for it; and one that is *neither* has
  left this node's cohort view, so `findCluster` no longer holds it responsible for the block and
  its old word no longer binds the current cohort. The non-self cohort is exactly the answered set
  plus the silent set, so "answered, or gone from the cohort" is just "not silent" — no membership
  set is carried or diffed. Two weaker rules were tried and are both wrong at an edge: *"ran" is
  enough* (a consult that asked nobody — no cohort in the routing view, a cohort shrunk to this node
  alone, or every asked peer silent — reported the same "nothing ahead" a healthy refutation
  reports, erasing the memo and serving the stale copy as confirmed-current), and *any answer
  refutes* (a peer that never knew the claimed revision retires a claim the moment its sole holder
  goes unreachable — the same lie, one step slower). The consult returns a named currency verdict
  (`CoordinatorRepo`'s `CurrencyVerdict`: `nothing-ahead` / `no-evidence` / `unsettled-claim`);
  `no-evidence` leaves the memo exactly as it was, and the other two both carry the *evidence* — who
  answered, who was silent — rather than a pre-baked refutation, so the weakening decision is made
  once, against the claim actually held.

  **What settles doubt when a claimant never comes back is cohort membership, not a timer.** There
  is deliberately no expiry: erasing a correctness signal because time passed re-opens the same
  stale-serve through a slower door. A peer that is permanently gone leaves the routing table that
  `Libp2pKeyPeerNetwork.findCluster` builds the cohort from, and so stops appearing as silent and
  stops blocking retirement. Two consequences are accepted rather than worked around. If a dead peer
  never leaves the cohort view the memo stands forever — that is a membership defect to fix in the
  membership layer, not a licence to lie in the read path, and the coordinator logs
  `cluster-fetch:claim-unrefutable` (block, revision, silent claimants) so an operator has a name
  for it. And a *transiently* shrunken view can retire a live claim early, since `findCluster` never
  admits a peer that is still mid-identify; that is self-correcting — the peer rejoins, still holds
  the higher revision, and the next consult re-records the claim from its own answer — and it is
  much cheaper than the alternative, where one unreachable cohort peer denies every unpinned read of
  the block permanently.

  Consumers mirror the existence flag: `NetworkTransactor.get` treats a marked
  entry as *not* answered (it earns the second-chance retry) and merges per block by the ranking
  **confirmed block > unconfirmed block > authoritative absent > unconfirmed absent >
  unavailable** — the confirmed-over-unconfirmed split is load-bearing, since without it the
  stale marked entry and the fresh confirmed one fetched by its own retry tie and first-arrival
  (the stale one) wins the merge. Rank alone does not order two peers that *both* served content,
  because a confirmed block ranks the same whatever revision it is. Cohort peers were expected to
  agree — they share the block's revision log, so they agree on the highest committed revision at
  or below a pin — but a peer answering from inside its read-repair window consults nobody, and two
  members answered one pinned read at revisions 6 and 7. So equally-ranked entries that both carry
  a block **break the tie on the newer content**, measured by the same `servedRevision` the floor is
  judged against and the reader records as its read dependency, so the merge cannot prefer one
  revision while the reader believes it read another. The tie-break stays *inside* a rank: a
  confirmed older block still beats an unconfirmed newer one, because "could not confirm this is
  current" is a statement about the answer rather than about the revision. When the marker survives the retry, every reachable coordinator
  said the answer may be behind: `TransactorSource.tryGet` then throws `BlockPossiblyStaleError`
  for any read whose view should CONTAIN the claim — the same at/above test the coordinator applies
  when it stamps, i.e. an **unpinned** read or one pinned at/above the claim (a read pinned *below*
  the claim legitimately asks for an older view and keeps working),
  `Collection.checkedLogTail` does the same for the direct tail read — the unpinned tail read
  is the one seam where a lagging collection can learn a newer revision exists, and silently
  seeding the context from a doubted tail is exactly how a collection view froze in the field —
  and `NetworkTransactor.getStatus` throws rather than judging actions from a state it could not
  confirm. `BlockPossiblyStaleError` is `BlockUnavailableError`'s sibling, not a `StaleFailure`:
  `Collection.sync` surfaces it instead of absorbing it into its retry loop. Accepted tradeoff: a
  node partitioned from every coordinator able to confirm currency used to read stale data
  silently and now raises on those reads until the partition heals (see the `NOTE:` at the
  `tryGet` throw site). That tradeoff widened once a no-evidence consult stopped clearing the
  memo: a node that recorded a claim and *then* lost its cohort keeps raising on the affected
  block indefinitely, because only an answer from a cohort member — or reaching the claimed
  revision — can settle it, and it can do neither alone. That is the intended direction (an
  unavailable read over a silently wrong one), but it is a real availability consequence rather
  than a pure bug fix. Tripwire, recorded at the no-quorum site in `queryClusterForLatest`: one
  uncorroborated claim is enough to raise doubt, so a single lying cohort peer can deny unpinned
  reads of a block it falsely claims to be ahead on — cheaper than the silent-staleness it
  replaces, and revisited when commit-certificate verification can make a claim attestable.
- **"What revision did this read observe?" is a separate field from "what revision does this repo
  hold?"** `GetBlockResult` carries an optional `materialized`
  ([`network/struct.ts`](../packages/db-core/src/network/struct.ts)): the `(rev, actionId)` the
  returned `block` actually is. It differs from `state.latest` for exactly one case — a read that
  pins `context.rev` below the revision at which *that block* last committed, so the repo serves
  older content than it holds. `state.latest` deliberately keeps its own meaning (the newest
  revision the answering repo holds), because other consumers depend on it: `StorageRepo.get`'s
  read-driven promotion pre-scan compares `context.committed` against it, and `CoordinatorRepo.get`
  drives read-repair off it. The revision and its action id are **one field** on purpose: a site
  that passes content on must label it with both, and two separately-optional fields could
  disagree — which is exactly how old bytes once went out under a newer revision's number and
  action id (see the `serveBlockArchive` bullet below). Producers: `StorageRepo.get` populates it
  from the `actionRev` that `IBlockStorage.getBlock(rev)` already returns — on the plain committed
  read, and on the pending-overlay read as the revision of the *committed base* the pending was
  applied over (a pending has no revision of its own). A pending-only insert — a block pended but
  not yet committed, read back by its own writer — genuinely has no committed base, so the field is
  **absent** on that answer rather than fabricating a revision; `TransactorSource.tryGet`'s
  `materialized?.rev ?? state.latest?.rev ?? 0` fallback then records revision `0`, the honest "no
  committed revision observed". `TestTransactor` mirrors that. `CoordinatorRepo` and
  `NetworkTransactor` forward peer entries verbatim, and the repo protocol is plain JSON, so the
  field rides along untouched. Consumers: `TransactorSource.tryGet` records
  `materialized?.rev ?? state.latest?.rev ?? 0` as the read dependency and re-emits the same number
  through `getReadRevision` so a `CacheSource` hit stamps the cache identically (recording
  `state.latest` there claimed the reader had observed content it never read, and the validator's
  stale-read check — exact equality against the block's current revision — then wrongly passed);
  `serveBlockArchive` labels the archive it serves with it; and `sourceBlockMeta` drops a push's
  metadata when it disagrees with `state.latest`. `TransactorSource.tryGet` also weighs the same
  number against the block's **floor** — the revision of the newest log entry the collection has
  walked that names the block — and forbids any cache to keep an answer under it (see § A block
  re-read after a refresh can be answered too old, and is never remembered, above). That check is
  the reader-side counterpart of `unconfirmedAheadRev`: the repo stamps doubt it formed itself,
  while a floor is knowledge only the *asker* holds, so an answer the repo honestly believes current
  can still be provably too old for the read that fetched it. Being optional with that fallback is
  what let every producer that cannot report a materialized revision stay unchanged.
- **The asker's floor rides out on the request.** `BlockGets` carries an optional
  `floors: Record<BlockId, number>` — per block, the lowest revision the asker can accept — filled
  by `TransactorSource.tryGet` from the collection's `BlockFloors` for whichever blocks have one, and
  by a refresh that follows a refused write for its read of the log tail (the refused revision; see
  § A block re-read after a refresh, above). `NetworkTransactor.get` forwards each downstream
  `IRepo.get` the floors of that batch's blocks alone, and omits the field for a batch that has
  none, so an unfloored read's request is unchanged. The repo protocol is plain JSON and
  `RepoService` hands the operation to `CoordinatorRepo.get` verbatim, so the field needs no
  protocol change: a peer that predates it ignores it, and an `ITransactor` that ignores it
  (`TestTransactor`, the reference peer's) stays correct, because the reader-side check still
  judges the merged answer. A coordinator that reads it consults its cohort at once for a present
  block whose local revision is below the floor, inside its read-repair window, and records the floor
  it consulted under with the window's stamp (`floorDemandsConsult` and `FreshnessStamp` in
  `packages/db-p2p/src/repo/coordinator-repo.ts`), so the same floor does not consult again inside
  the window while a higher one does; the rest of the repair pass is unchanged, and it never refuses
  on a floor. What it buys the asker is a second machine:
  `NetworkTransactor.get` counts an entry whose `servedRevision` is below its block's floor as *not*
  answered, so it earns the same one retry round against a different coordinator that `unavailable`
  and `unconfirmedAheadRev` earn, and the merge's newer-content tie-break (currency bullet above)
  keeps the retry's answer rather than the stale first arrival. Only a block-carrying entry can be
  below a floor — an absent answer is judged by the existence rules above, and treating one as
  below-floor would put the one-round `createOrOpen` probe back on the retry path. When every
  reachable coordinator is below the floor, the highest revision any of them served is returned
  **unflagged**, deliberately: a log entry is not proof its blocks landed, so a floor no machine can
  meet may simply describe an abandoned write whose below-floor content is the correct content (see
  the accepted-tradeoff `NOTE:` at `TransactorSource.mayRetain`).
- **A peer asked for revision N serves revision N labelled N, or serves nothing.**
  `serveBlockArchive` ([`storage/block-archive.ts`](../packages/db-p2p/src/storage/block-archive.ts))
  answers every block-repair fetch, and labels the archive — revision number, action id, and the
  commit proof it looks up — from `materialized`, never from `state.latest`. The receiving side
  (`BlockStorage.saveRestored`) stores the archive's bytes under the archive's action id, so an
  archive that paired rev-1 bytes with rev 2's number and action id (what serving from
  `state.latest` did) silently overwrote the asker's own good rev 2 with rev 1's content, and left
  rev 1 unrecorded so every later read repeated the corruption. Two rules make that unrepresentable:
  the label IS the materialized revision, and a served revision strictly above the pin is refused
  (`undefined`, the "holds nothing" answer every caller already handles, which `restoreRevision`
  turns into a loud "not found during restore attempt") — that arm fires only for a repo that does
  not report `materialized` at all (a plain `IRepo` describing its latest) when that latest is newer
  than the pin. A served revision at or below the pin is the block unchanged since the pin.
- **The asker does not take that on faith.** Honest serving is one end of the rule; the other is
  that `BlockStorage.restoreRevision` vets every archive off this wire before a byte of it reaches
  storage (`vetRestoredArchive`), because the wire itself verifies nothing —
  `RestorationCoordinator.queryPeer` returns the response's archive straight through. An archive is
  refused whole (logged, and reported to the caller as the same "not found during restore attempt"
  an absent one produces) unless it names *this* block, every revision key is a revision in its one
  canonical spelling, each entry carries an action whose own `rev` — when it declares one — matches
  the key it is filed under, its LOWEST revision is at or below the pin, its declared `range` agrees
  with the revisions it carries and is not open-ended, and nothing it restates contradicts content
  this node already holds (`noDivergentRewrite`, comparing by `canonicalJson`; an identical
  restatement is not a conflict, so a re-restore stays idempotent). The lowest-not-exact rule is
  deliberate: `ActionContext.rev` is collection-wide, so the honest answer to a pin at 9 for a block
  last changed at rev 2 *is* rev 2, and demanding the pin's exact number would turn working
  historical reads into hard failures.
- **A restore claims coverage only up to the pin.** What lands in `meta.ranges` is
  `[archive floor, pin + 1)` — never the archive's declared `range`. Extending up to the pin is the
  one inference in the guard (a peer answering a pinned fetch with revision M ≤ N asserts nothing
  changed in `(M, N]`); without it `inRanges(N)` stays false and every later read at that pin re-runs
  the whole restore, never converging. Stopping at the pin is the matching limit: entries above the
  pin are still written, but claiming them would let a peer widen its own no-re-ask window by padding
  an archive with fabricated high revisions. Two accepted tradeoffs are recorded at the code site — a
  lying peer's answer is sticky across the span it was asked about, and the overwrite guard is
  first-writer-wins, so a poisoned revision becomes unreadable rather than wrong. Both are stated to
  be revisited if a restore ever gains a way to *verify* an archive.

### Collection Header Blocks
- Header blockId = collection name (deterministic)
- All nodes MUST share the same header block for a collection
- Two entry points, differing only in what they do when the header probe comes back empty:
  - `Collection.open()` — checks local storage first, then cluster; resolves `undefined` when
    the header is *authoritatively* absent (nothing has ever been committed under this id).
    Nothing is staged, so a caller that ignores the `undefined` cannot later sync a phantom
    collection. A header whose log will not open is a fault, not an absence, and throws — as
    does a header the storage layer could not **retrieve** (an unreconstructable revision, an
    unreachable cohort), which surfaces as a thrown `BlockUnavailableError` rather than an
    absence (see the three-valued block answer above).
  - `Collection.createOrOpen()` — same probe, but stages a fresh header in the local tracker on
    a miss (nothing reaches storage until `sync()`), logging `collection:invented` under the
    `optimystic:db-core:collection` namespace.
- Which one a caller gets is decided by whether *inventing* the collection is a correct answer:
  - Pure reads take `open`. An invented collection reads as a legitimately empty dataset, which
    an application cannot distinguish from — or defend against — a collection it simply could not
    reach. The plugin's table catalog (`tree://optimystic/schema`) reads this way.
  - First writes and bootstrap paths take `createOrOpen`.
  - A collection that has been *declared* but never written to also takes `createOrOpen`, because
    it genuinely has no committed header yet — its header is only committed on the first write, so
    at the block layer "empty" and "absent" are the same state. This is why the plugin's data and
    index trees keep create-on-missing even on read paths.
- `Tree` and `Diary` mirror both entry points (`Tree.open` / `Tree.createOrOpen`,
  `Diary.open` / `Diary.createOrOpen`). `Tree.open` returns before any B-tree is constructed when
  the header is absent, so no trunk over an invented root is ever built.

#### The revision context is monotonic
- A `Collection`'s `ActionContext.rev` is the revision it last knows itself committed at. Every
  assignment from a read goes through `Collection.advanceContext`, which may **advance** the
  revision or leave it alone but never lower it — not to an older revision, and not to `undefined`.
  This covers both sites that read one: `attachToLog` (bootstrap from the committed log tail, then
  adopt `Log.getActionContext()`, which resolves `undefined` for a tailless or entries-empty chain)
  and `updateInternal` (adopt `Log.getFrom(...).context`, which resolves `undefined` for a log that
  will not open). In `updateInternal` the adoption is also **ordered**: it must precede the
  conflict replay — see "Conflict replay must read at the revision it is adopting, not the one it
  is leaving" above before moving that statement.
- The rule exists because a read that found *less* than what the client already committed is a
  read that lost information, not a revision rollback. Accepting it makes the next `sync` request a
  revision that is long gone, and — since `syncInternal` re-runs `updateInternal` between retries —
  every retry repeats the same doomed request.
- **Monotonicity is also what makes a wedged view detectable, and `sync` stops on it.** Because
  the refresh can only advance the revision or leave it alone, "the refresh moved the collection
  nowhere" is exactly "the revision the next attempt would request is unchanged". Pair that with a
  responder's confirmed `StaleFailure.staleAt` at or above that revision — a number a producer only
  sets after reading it out of its own storage, and a revision never becomes un-taken — and the
  next attempt is provably byte-identical to the one that just failed. `Collection.syncAttempts`
  counts those (`maxStalledAttempts`, default 2, reported as `collection:sync-stalled`) and throws
  `SyncRevisionStalledError` rather than spending the rest of the budget on a decided failure.
  Both shapes of progress reset the counter, so neither is mistaken for a wedge: clearing the
  confirmed revision (ordinary contention — the rival's commit is what the refresh adopted) and
  advancing toward it without reaching it (a collection still catching up off a lagging replica —
  the same partial refresh `context-short-of-tail` below reports). The error names the
  disagreement; it does **not** make the write land, and `sync` deliberately never adopts the
  confirmed number to get past it — `staleAt` is a bare revision, not content, so submitting staged
  transforms at a revision built on unread history would overwrite that history silently. The rule
  exists once, as `RevisionStallWatch` in `packages/db-core/src/collection/write-attempts.ts`, and
  the multi-collection loop (`TransactionCoordinator.commit` and `commitEntry`, through
  `RetryBudget` in `packages/db-core/src/transaction/coordinator.ts`) applies it per participant on
  that participant's own counter: a batched refusal's one number is attributed to the collection
  owning the block it names (`staleAtOwner` in `packages/db-core/src/network/stale-failure.ts`), a
  refusal that carried no number strikes nobody, and the first participant to reach the limit ends
  the commit with `CoordinatorRevisionStalledError` (reported as `commit:revision-stalled`) — inside
  a `CoordinatorPartialCommitError` as its `reason` when a sibling has already landed. The same
  per-participant evidence is what floors its refresh's tail read and skips the backoff while a
  member holds the next slot for it.
- Monotonicity means a refresh can end **below** where it started looking. `updateInternal` reads
  the committed tail's revision (the authoritative "latest committed under this id") before the
  walk, and compares it against where the walk left the collection; landing short means the refresh
  demonstrably closed nothing. That is reported — `collection:context-short-of-tail
  id=… tag=… before=… after=… tail=…` on the same namespace — and nothing more: it does not throw (this
  same `update()` runs blanket-style over every registered collection between commit retries) and
  it does not adopt the tail's number (the two numbers come from different read paths, and adopting
  the higher one erases the disagreement). The comparison is local to one node's own reads, so
  silence is not proof the collection is current — see `docs/debugging.md` § "Did the refresh
  itself fail to close the gap?" for how an operator reads presence and absence.
- Adoption is also the one seam where **lineage divergence** is observable, and that is a
  different failure from lagging. Revision numbers are per-collection counters, so two
  separately-built copies under one id can each sit at the same revision under different actions
  while each stays internally self-consistent — which is exactly why `context-short-of-tail`
  cannot see it (both of its numbers come from one chain). `advanceContext` therefore compares the
  two contexts' action ids across every revision they both name one for, and reports the LOWEST
  one they disagree at — the point the lineages actually parted, which is usually below either
  side's current revision once a forked copy has kept writing. The line is
  `collection:lineage-divergence id=… tag=… site=… forkRev=… heldAction=… readAction=… heldRev=… readRev=…`.
  Both adoption sites print it and `site=` says
  which: on `updateInternal` (`site=refresh`) it contrasts this node's copy with the stored log,
  while on `attachToLog` (`site=attach`) it contrasts the tail block's `state.latest` (adopted on
  trust by `bootstrapContext`) with a walk of that tail's own chain, so a line there indicts
  storage rather than a replica. `tag=` on all four lines of this namespace names the reporting *handle*
  (`Collection.instanceTag`), since one process routinely holds several over one collection id and
  their lines otherwise read as one handle contradicting itself.
  A refresh that finds nothing new never reaches `advanceContext` (see *Quereus vtab read path*
  above): it compares the held context only against the entries in the log tail block, and walks
  when any of them disagree. A fork below the tail block, on a log that has not moved, is
  therefore reported by the next refresh that finds a new entry, not by an idle one.
- **A refresh that adopts another lineage forgets what it learned under the old one.** The line
  above is a diagnostic, gated on logging; the behaviour rests on a separate, unconditional verdict
  (`Collection.judgeAdoption`): the read is adopted (its revision is at or above the held one) and
  names a different action than the held context at the held revision. One comparison is enough
  because an action id is unique per commit, so two lineages that parted at or below the held
  revision disagree at every revision both have reached since. On that verdict `forgetAndAdopt`
  drops the **whole** read cache and every floor, before its walk raises the new lineage's floors,
  and `mustReplay` re-stages every staged action, sealed segments included. The whole cache,
  because the walk covers only entries above the held revision: the blocks the old lineage built at
  and below it are named by entries the handle will never walk, the cache has no expiry, and a
  refresh of a log that has not moved stops after one request — so nothing else would ever clear
  them, the trap of
  [A block re-read after a refresh can be answered too old](#a-block-re-read-after-a-refresh-can-be-answered-too-old-and-is-never-remembered)
  reached by another door. The floors, because a floor raised under the old lineage is no bound on
  the new one, where the block may sit below it, and would make every read of it a below-floor
  answer for the life of the handle. The replay, because the staged actions were computed against
  the old content, and a fork at the *same* revision advances nothing, so no other replay reason
  sees it. The step stays await-free (*The forgetting and the adopting are one synchronous step*,
  above). Adopting overwrites the held lineage marker and the drop leaves the handle consistent
  with the log, so the next refresh compares log to log: the line is a per-discovery report.
  An open (`site=attach`) has no cache to drop and nothing staged, and only logs. A read the
  handle **refuses** — held above the read on another lineage, reported beside
  `collection:context-not-lowered` — drops nothing, keeps the held marker and so is reported on
  every refresh: that handle has sealed a fork, and bringing it onto the network's lineage is
  reconciliation (backlog `feat-replay-mode-collections-merge-divergent-histories`). A side that
  names no action at the held revision (an invalidation or checkpoint took the slot, or it predates
  the read side's most recent checkpoint) gives no verdict, so a fork visible only below such a slot
  can be printed by the line without being acted on.
- A header that reads *authoritatively absent* while the collection holds a committed revision is
  a contradiction, not an absence: the client has proof something was committed under this id.
  `updateInternal` throws `CollectionHeaderVanishedError` (naming the collection and the held
  revision) instead of no-opping. Like `BlockUnavailableError`, it is not a `StaleFailure`, so
  `sync`'s retry loop does not absorb it. A collection that has **never** committed holds no
  revision, so there is nothing to contradict — the absent-header no-op stays correct for it,
  which is what keeps `createOrOpen`'s invent path working.

## Cohort-Topic Port Boundary

The cohort-topic substrate is split across packages so that **db-core stays free of any network/disk dependency** (the same bar that keeps blocks, trees, and logs transport-agnostic).

- **Pure logic in `db-core`** (`packages/db-core/src/cohort-topic`): wire formats + codecs, tier addressing (`coord_d`), the registration store + TTL, willingness / promotion-demotion state machines, sharding, the capacity barometer, walk *decisions*, and gossip *merge*. It depends only on a hash function and byte-array peer IDs.
- **Transport binding in `db-p2p`** (`packages/db-p2p/src/cohort-topic`): the FRET + libp2p implementations — protocol handlers, `RouteAndMaybeAct` routing, cohort assembly, threshold-sig collection, cohort gossip transport, membership-cert fetch, size estimator.

db-core defines seven **ports** (`packages/db-core/src/cohort-topic/ports.ts`) that db-p2p implements: `ITopicRouter`, `ICohortGossipTransport`, `IMembershipSource`, `ICohortThresholdCrypto`, `IMembershipPublishSink`, `ISizeEstimator`, and `IRingHash`. db-core substrate modules take these by injection; db-p2p constructs the FRET-backed versions and composes them. `RingCoord` and `PeerRef` are db-core-owned types — db-p2p maps `RingCoord` onto FRET's coordinate type.

`coord_d` hashing uses db-core's **own** SHA-256 via `IRingHash` (`RING_BITS` default 256 = the full digest, byte-compatible with FRET), **not** a FRET hash import. The guard `packages/db-core/test/no-fret-import.spec.ts` fails the build if anything under `db-core/src/**` imports `p2p-fret` or `libp2p`.

### Registration-record lifecycle

`packages/db-core/src/cohort-topic/registration/` owns the cohort-side **local** soft state — the store, the deterministic load-sharding under it, and the TTL lifecycle. Peer ids are raw `Uint8Array` (the substrate's `PeerRef.id` form, *not* the structural `network/types.ts` `PeerId`); the wire layer carries them as base64url, and the renewal/handoff bridges translate at that boundary.

- **Store** (`store.ts`) — `createRegistrationStore()` returns an in-memory `RegistrationStore` doubly indexed by topic then participant (outer map → inner map), giving O(1) `getByParticipant`/`delete`, O(participants) `listByTopic`, plus `directParticipants` (the stock count driving promotion) and `evictStale(now)` (removes and returns records where `now − lastPing > ttl`, strict greater-than). `appState` is the application's opaque slot; the layer never interprets it. `observeRecordAdditions(store, onAdded)` wraps a store so `onAdded` fires after each `put` that makes a `(topicId, participantId)` record present where none was held — admission, gossip merge and handoff pull all write through `put`, while a renewal or re-merge of a held record reports nothing. Each FRET-host coord engine builds its store this way, which is what feeds `CohortTopicHost.onRecordAdded` (`packages/db-p2p/src/cohort-topic/host.ts`).
- **Slot assignment** (`sharding.ts`) — `createSlotAssigner(hash)` exposes `assignSlots(participantId, cohortEpoch, members)`: members sorted ascending by id, `slot = H(participantId ‖ cohortEpoch) mod k` (full-digest MSB-first mod, no bigint), `primary = order[slot]`, `backups = order[slot+1 .. slot+2]` wrapping mod `k` (capped at `k − 1`). Deterministic and order-independent; the renewal and handoff sides share one assigner.
- **TTL renewal** (`renewal.ts`) — participant side pings the primary every `ttl/3`; a ping that fails or is answered `unknown_registration` (or `withdrawn`) — the member holds no record for it — counts as a failure. Three consecutive failures promote `backups[0]` via a re-attach RPC; all-fail re-runs lookup from `d_max`, and the participant adopts where the re-walk landed (primary, backups, epoch hint, correlation id; the service copies the landing's tree tier onto the handle). The failure count resets after a re-walk whatever its outcome, so a lost registration is re-walked at most once per three pings ([docs/cohort-topic.md §TTL and renewal](cohort-topic.md#ttl-and-renewal)). The `cohortEpoch` hint refreshes **lazily** (on the next `primary_moved` reply, not at failover). Cohort side `onRenew` touches `lastPing` + gossips, or returns `primary_moved` when a rotation moved the slot off this member; `sweepStale` evicts + gossips each eviction.
- **Rotation handoff** (`handoff.ts`) — per-member state machine over an injected transport: `start()` recomputes slots under the new epoch and broadcasts a primary inventory; `onInventory` pulls each record now assigned to this member from its previous holder, re-stamps its `primary`/`backups`, and acks; the previous holder **dual-serves** (answers renews) until that ack arrives (`isServing`/`onAck`).

Transports (`RenewalParticipantTransport`, `RenewalGossip`, `HandoffTransport`) are injected, so storage + sharding + TTL are unit-testable in isolation with mocks. Cross-member replication runs over the cohort-gossip driver in the host (`packages/db-p2p/src/cohort-topic/cohort-gossip-driver.ts`): the `RenewalGossip` `touch`/`evicted` hooks append to a per-coord delta queue, and a periodic host timer (`gossipIntervalMs`, default 5 s) runs a round per coord — the TTL sweep, membership-cert refresh, and demotion check — whose signed `CohortGossipV1` goes out only when the round carries deltas, when the frame differs materially from the last one the engine sent, or once `T_willingness_heartbeat` has passed since that one (`isGossipRoundDue` in `packages/db-p2p/src/cohort-topic/cohort-gossip-driver.ts`; [docs/cohort-topic.md §Cohort gossip](cohort-topic.md#cohort-gossip)). A sending round drains the queued batch into the frame; a round that sends nothing leaves it queued. Each frame carries its `coord`, so a node serving many cohorts routes inbound gossip to the right per-coord store/view.

### Service composition

The substrate's two top-level entry points compose the lower modules behind the ports above:

- **`CohortTopicService`** (`packages/db-core/src/cohort-topic/service.ts`) — the **participant-facing** service. It drives the full lifecycle for a node that wants to attach to a topic and runs purely over injected ports: `ITopicRouter` (walk / register / direct-dial via FRET's `RouteAndMaybeAct`), `ICohortGossipTransport`, `IMembershipSource`, `ICohortThresholdCrypto`, `IMembershipPublishSink`, `ISizeEstimator`, and `IRingHash`. It owns no FRET or libp2p import.
- **`CohortMemberEngine`** (`packages/db-core/src/cohort-topic/member-engine.ts`) — the **cohort-side** engine. It runs on the `k` peers FRET names as the cohort: handling inbound registrations/renewals, willingness checks, promotion/demotion decisions, gossip merge, and membership publication.

The participant pipeline is **walk → register → gossip → promote**: the participant estimates `d_max` from the size estimator and walks inward toward the topic root, registers at the landed cohort via the router (`key` = the tier's routing key from `TierAddressing.routeKey`, the bytes `coord_d(self, topicId)` is the hash of — FRET hashes the key once into the coordinate, see [docs/cohort-topic.md §RouteAndMaybeAct usage](cohort-topic.md#routeandmaybeact-usage) — `activity = RegisterV1`, `wantK = k`, `minSigs = k − x`), the cohort replicates and reconciles soft state over gossip, and promotion/demotion redirects flow back as threshold-signed notices.

The **FRET host** (`packages/db-p2p/src/cohort-topic/host.ts`) scopes the cohort side **per served coordinate**. A node belongs to many cohorts — one per coord FRET routes to it — so the host keeps a lazy `servedCoord → CoordEngine` registry rather than a single node-level engine. Each `CoordEngine` owns its own registration store, gossip bus, willingness/traffic/renewal/cold-start, and a `CohortMemberEngine`, and threshold-signs / shards with the FRET cohort assembled **around the served coord** (`coord_d(P, topicId)`), not the node's own ring position. FRET's activity callback does not carry the routed key, so the host recomputes it from the decoded `RegisterV1` (`coord(treeTier, participantCoord, topicId)`) and dispatches to `registry.forCoord(servedCoord)`; a `RenewV1` (no `treeTier`) is resolved instead by the held record (`registry.findHolder`, which picks the newer record when a moved root leaves two engines holding one participant), falling back to `unknown_registration` when no local engine holds it. The node-wide collaborators (hash, slot assigner, barometer, threshold signer, the FRET ports, and the participant-facing service) are singletons injected into every engine. The promotion tier inputs are coord-derived: `treeTier` is fixed at instantiation, `parentCoord = coord_{d−1}(P, topicId)`, and `childCohortCount` is `0` for the current single-tier-0-cohort milestone. The root of a **root-placed** topic is the exception to "the FRET cohort around the served coord": a host given `RootGroupOptions` (`packages/db-p2p/src/cohort-topic/host.ts`) serves such a root with the key network's serving cohort at the coordinate, read into a per-coord snapshot, under the threshold `ceil(|group| × quorumRatio)` — see [docs/cohort-topic.md §Root placement at a routing key](cohort-topic.md#root-placement-at-a-routing-key).

### Protocol IDs

`db-p2p` registers six libp2p protocols on the FRET node, binding the db-core ports to FRET + libp2p (`cohortTopicProtocolList` in `packages/db-p2p/src/cohort-topic/protocols.ts`):

```
/optimystic/cohort-topic/1.0.0/register       — Register, renew, re-attach
/optimystic/cohort-topic/1.0.0/renew-batch    — several plain renewal pings to one member, answered entry by entry
/optimystic/cohort-topic/1.0.0/cohort-gossip  — record replication, willingness, load barometers
/optimystic/cohort-topic/1.0.0/promote        — threshold-signed promotion/demotion notices
/optimystic/cohort-topic/1.0.0/membership     — membership certificates
/optimystic/cohort-topic/1.0.0/sign           — per-member endorsement for k − x threshold-signature assembly
```

A participant renewing many registrations sends the plain pings bound for one primary over `renew-batch` in one frame (`CohortTopicService.renewMany` in `packages/db-core/src/cohort-topic/service.ts`); re-attaches and withdraws stay single on `register`, and a primary on an older build that refuses `renew-batch` is sent single pings ([docs/cohort-topic.md §TTL and renewal](cohort-topic.md#ttl-and-renewal)).

The package split is strict: **db-core never imports FRET or libp2p** (enforced by `packages/db-core/test/no-fret-import.spec.ts`); **db-p2p** (`packages/db-p2p/src/cohort-topic`) is the only place the ports are bound to FRET's `RouteAndMaybeAct`, two-sided cohort assembly, and size estimator.

## Matchmaking subsystem

Matchmaking is the directory application of the cohort-topic substrate (`docs/matchmaking.md`): "find me peers that match a label." db-core owns the transport-agnostic pieces (`packages/db-core/src/matchmaking`): the stable topic anchor (`topic-anchor.ts`, `H(kind ‖ label ‖ "match")` — non-rotating, unlike reactivity), the V1 wire codecs + per-entry re-validation (`wire.ts`), the provider/seeker registration state (`provider.ts` / `seeker.ts`), the pure capability filter + query evaluation (`capability-filter.ts` / `query-eval.ts`), the pure arrival-push fan-out selection (`arrival-push.ts`), the pure hang-out-vs-continue decision engine (`seeker-walk.ts`), and the pure multi-cohort sweep orchestration (`multi-cohort-seeker.ts`). db-p2p wires these to the substrate (provider/seeker managers, the cohort query handler, the seeker walk client that drives register → query → hang-out/escalate, the arrival-push driver and receiver, the root aggregate-count producer, the seeker-side traffic bounds, and the cohesive public module). The advisory trust model is the spine: a cohort vouches only for "these were the registrations I held"; the seeker re-validates each forwarded entry's `registrationSig` independently, so the cohort signature can stay single-member (advisory) rather than threshold.

### Multi-cohort sweep + aggregate counts

For a *hot* topic whose providers span many tier-`d ≥ 1` cohorts, the prefix-biased single-cohort sample is unrepresentative, so a seeker that wants a cross-ring sample (voting quorums, fairness audits) does a **sweep** (`docs/matchmaking.md` §Multi-cohort sweep):

- **Root-side producer** (`packages/db-p2p/src/matchmaking/aggregate-counts.ts`, `buildAggregateCount`) — a *promoted* root cohort answers with an `AggregateCountV1`: log-bucketed provider counts per tier-1 prefix shard, **threshold-signed**. Two invariants are enforced: (1) a **depth gate** — it returns `undefined` when tree depth `< aggregate_count_minimum_tier` (default 1), so a cold cohort that fell through to `NoState` summarizes nothing; (2) **log-bucketing** through the db-core `logBucketCount` (largest power of two `≤ n`), which rounds *down*. Unlike `QueryReplyV1`'s single-member signature, the aggregate carries the cohort-topic threshold-sig envelope `(signature, signers)` — it attests a cohort-agreed *registered*-provider count. Per-shard counts, depth, epoch, and the threshold signer are injected (the FRET host's root `CoordEngine` binds them); the canonical image (`aggregateCountSigningPayload`) sorts buckets so signer/verifier agree.
- **Seeker-side orchestration** (`packages/db-core/src/matchmaking/multi-cohort-seeker.ts`, pure) — `selectShards` ranks the buckets by population (high first), accumulating bucketed counts until they cover `wantCount`, capped at a fan-out ceiling. Because bucketing rounds down, the true population is always `≥` the reported sum, so selection naturally **over-provisions** rather than under-selecting. `runMultiCohortSweep` fetches the aggregate (injected `MultiCohortSweepPorts`), optionally threshold-verifies it, queries each elected shard, and unions the deduped + `registrationSig`-re-validated providers — a cold/untrusted aggregate yields an empty set so the caller falls back to the single-cohort sample.

### topicTraffic consumption + adversarial bounds

Every `Accepted`/`Promoted` reply carries the substrate's `topicTraffic` barometer (`directParticipants`, `arrivalsPerMin`, `queriesPerMin`, `childCohortCount`). The hang-out engine consumes it (`seeker-walk.ts` `decide`); the seeker walk client also folds `max(childCohortCount)` across the walk into `SeekerWalkResult.maxChildCohortCount`, which the public session / voting `QuorumDiscovery` binding uses as the *single-cohort-vs-sweep* signal (`> 0` ⇒ hot ⇒ escalate to the sweep).

Because the reply's traffic is signed by the cohort **primary's single member key, not a threshold signature** (the response is advisory), a malicious primary can over- or under-report. `packages/db-p2p/src/matchmaking/traffic-validation.ts` (`boundReportedTraffic`) makes the bounded harm explicit (`docs/matchmaking.md` §Adversarial cohort traffic reporting):

- **Over-report** (fake hot tier ⇒ seeker hangs out): `capPatienceMs = max(0, patienceRemaining)` — a fabricated hot tier wastes at most the seeker's remaining wall-clock patience, then the walk proceeds with its one register hop. No spatial flood: the walk only ever steps *toward the root*.
- **Under-report** (fake cold tier ⇒ seeker escalates): `escalateAfterTiers = 1` (one extra hop per tier); `maxWalkHops(dMax) = (dMax + 1)` is the total-hop ceiling, since escalation is monotone toward `d = 0`.

These hold **by construction** of the toward-root-only walk, so the function documents + asserts the bounds rather than changing the topology. It also **emits** `TrafficCrossCheckSignal`s (over-/under-report suspicion, cross-checking a reply's reported population against the seeker's own immediate-query yield); `reportTrafficCrossCheck` is a thin bridge into the existing reputation subsystem (`IPeerReputation.reportPeer`, `ProtocolViolation`). The aggregation/decay/penalty policy that turns advisory signals into a sanction stays the reputation subsystem's job — matchmaking provides the emission points only.

### Arrival push

A seeker that registers with `pushOnArrival` (and the `correlationId` its pushes are bound to) waits for its cohort to tell it about new providers instead of polling every `requery_interval_ms` (`docs/matchmaking.md` §Arrival push on provider arrival). The trigger is a provider's registration record becoming present on one of a node's coord engines — by admission, gossip merge or handoff pull, never by a renewal — which `CohortTopicHost.onRecordAdded` in `packages/db-p2p/src/cohort-topic/host.ts` reports. On that signal `ArrivalPushDriver` (`packages/db-p2p/src/matchmaking/arrival-push-driver.ts`) ranks the engine's push-opted seekers with the pure `selectArrivalPushTargets` (`packages/db-core/src/matchmaking/arrival-push.ts`). Every member computes the same selection from the same replicated records, and each delivers only to the selected seekers whose slot primary it is, under the slot rule registration renewal uses, so a selected seeker is pushed by one member. Per seeker registration the driver coalesces arrivals for `push_coalesce_ms`, signs one `ArrivalPushV1` with the node key, and hands it to `createArrivalPushSend` (`packages/db-p2p/src/matchmaking/arrival-push-send.ts`), which dials the seeker's contact hint, or delivers in process to a seeker on this node. What the driver holds — per-seeker bindings, batches, the providers already pushed — is soft and local: never gossiped, lost on restart or rotation, with the seeker's safety poll covering the gap. On the seeker's node, `ArrivalPushReceiver` (`packages/db-p2p/src/matchmaking/arrival-push-receiver.ts`, exposed as `node.matchmakingArrivalPush`) checks each push's signature against the peer that sent it and queues it for the walk bound to its `correlationId`. `SeekerWalkClient` waits on that queue, renewing its registration on every wake, with a safety `QueryV1` every `push_safety_poll_ms` and a final one at the patience deadline. A push is advisory like a query reply: its entries are re-validated the same way, but it is not a query, so it counts toward neither `queriesPerMin` nor `filterAcceptRatio`.

### Public module

`packages/db-p2p/src/matchmaking/module.ts` composes the lower pieces into the two public roles (`docs/matchmaking.md` §Overview): `MatchmakingProviderSession` (`register(topic, payload)` / `renew` / `withdraw` / `setCapacity` / `signalFull`) and `MatchmakingSeekerSession` (`register` / `query` / `walk` — the hang-out walk escalating to the sweep on a hot topic). `createMatchmakingQuorumDiscovery` binds the db-core voting `QuorumDiscovery` port to walk (single-cohort) + sweep. The `*Session` classes are the substrate-wired entry points; the same-named db-core `MatchmakingProvider` / `MatchmakingSeeker` are the transport-free state builders they compose (named `*Session` to avoid the collision). All substrate I/O — walk transport, one-shot query, `d_max` estimate, sweep ports — is injected, the same "everything behind a port, mock-tier e2e pending" posture as the rest of the subsystem. A machine holds at most one registration per topic, because a cohort keeps one record per (topic, machine): a walk by a machine whose cohort-topic service holds a registration for the topic (`CohortTopicService.holds` in `packages/db-core/src/cohort-topic/service.ts`, read by `createLibp2pMatchmakingTransport` in `packages/db-p2p/src/matchmaking/query-transport.ts`) probes each tier instead of registering, never renews or withdraws a record its machine registered over, and a brief seeker registration is refused there ([matchmaking.md §Overview](matchmaking.md#overview)).

### Voting-quorum assembly

The voting subsystem's **discovery** flow is a thin composition over that surface — `packages/db-core/src/matchmaking/voting-quorum.ts` (`VotingQuorumAssembler`). It adds only the glue; every genuinely voting-layer concern (eligibility-proof minting, the quorum selection rule, ballots/tally/dispute) is injected or out of scope.

- **Anchor.** `quorumTopic(proposalHash) → { kind: "quorum", label: proposalHash }`, resolved via the matchmaking anchor to `topicId = H("quorum" ‖ proposalHash ‖ "match")`. Quorum topics are short-lived: the tree demotes once the proposal closes and voters stop renewing.
- **Eligibility-proof-bearing registration.** `registerEligibleVoter` binds the caller-minted opaque proof into the provider `capabilities` under the reserved `voter-eligibility:` tag prefix, then registers as a normal `MatchmakingProvider` (default `capacityBudget = 1` — a voter accepts one vote-collection RPC). Because `providerSigningPayload` covers `(topicId, capabilities, capacityBudget)`, the provider's `registrationSig` attests the proof verbatim, and it survives forwarding as a `ProviderEntryV1` for self-checkable re-validation.
- **discover → verify → select pipeline.** `assembleQuorum` (1) drives the single-cohort `walk`; (2) escalates to the multi-cohort `sweep` when the topic is hot (`childCohortCount > 0`) or `preferSweep` is set; (3) dedups the unioned candidates by `participantId`; (4) applies the optional, additive `reputationPrefilter`; (5) re-validates each entry's `registrationSig` (`verifyProviderEntry`) **and** the injected `verifyEligibility` — both must pass; (6) applies the injected `select` rule (default first-`targetSize`). It never dials voters, never collects ballots, never tallies.
- **Discovery seam.** db-core is transport-free, so the walk/sweep I/O is injected as a `QuorumDiscovery` port (bound in db-p2p to `MatchmakingSeeker.walk` + `multi-cohort-seeker`). The per-entry `EntrySigVerifier` and the provider `sign`/`registerProvider` hooks are likewise injected, matching the rest of the subsystem.
- **Snapshot / TTL semantics.** A voting window (`patienceMs` 30–300 s) can outlast `provider_ttl` (60–90 s). The assembled set is a TTL-bounded **snapshot**: voters renew to stay listed, a voter that stops renewing ages out and may be returned-then-dead between assembly and vote-collection, and the voting layer re-validates liveness on dial. Matchmaking does not pin voters. Delegation: the seeker role (coordinator or a delegated assembler peer) owns `patienceMs` and the re-validation duty; a handed-back set is independently checkable, so a coordinator may trust-but-verify by re-running steps 5–6.

## Third-Party Address Learning

libp2p tells a peer's addresses only to the peers it is **directly connected to**.  There is no relay-side gossip of reservations, and this stack registers no peer-routing service (no kad-dht, no `peerRouters`), so a dialer has no `findPeer` fallback either.  A cohort here is chosen by *key position*, not by who happens to be connected, so a node routinely lands in a cohort with a peer it has never met.  When that peer is reachable only through a circuit relay — a phone, a laptop behind NAT — the third party holds an empty address list for it and a dial by peer id alone fails immediately with `NoValidAddressesError`, while membership logs on every node still read healthy.

db-p2p therefore learns third-party addresses from **its own protocol messages**, which already carry them: `ClusterRecord.peers[*].multiaddrs` and a redirect payload's `{ id, addrs }`.  Every ingress for those addresses funnels through one writer, `packages/db-p2p/src/peer-address-book.ts` — the only place in this repository that writes addresses into the libp2p peerStore (the only other code in front of the peerStore's writes is the wrapper on libp2p's own protocol merges, below):

- `ClusterService.processOperation` merges the record's peer map *before* deciding to redirect and *before* running consensus, since both go on to dial those peers.
- `ClusterClient.update` merges the peer map of the record a member returns (the coordinator's half of the same exchange).
- `ClusterClient` and `RepoClient` merge a redirect target's `addrs` *before* dialing it, so the very first hop benefits.
- The dispute path deliberately does **not** merge: a challenge's `originalRecord` is attacker-supplied and already flagged as unverified on that path.

Merging a multiaddr only makes a dial *attempt* possible — the dialed peer still authenticates by peer id at the noise handshake, so an address from an unverified record can waste a dial but can never impersonate.  What needs bounding is cost, not authenticity — and the ingress is genuinely unvalidated: `ClusterService` learns before `checkRedirect` and before `cluster.update` checks a signature, and inbound stream authorization (`authorizeInboundStream`) is opt-in, so the peer map is whatever the dialer chose to send.  Two caps bound it: `MAX_MERGED_ADDRS_PER_PEER` (8 addresses per peer per message) and `MAX_LEARNED_PEERS_PER_RECORD` (64 peers per record — real cohorts are `clusterSize`, single digits).  Both record ingress points share one traversal (`mergeRecordPeerAddresses`) so the second cap cannot be applied in one place and forgotten in the other.

Cost is also what makes a *repeated* offer worth refusing.  In the steady state every address a cluster record carries is one its recipient has already written for that peer: measured on three real nodes over loopback, **32 of the 32 address merges one commit performed re-merged a set identical to the previous one**, and the next commit cost the same as the first ([GitHub #70](https://github.com/gotchoices/Optimystic/issues/70)).  `@libp2p/peer-store`'s `merge` neither is cheap nor short-circuits: it takes the peer's write lock, decodes the stored record, rebuilds it (one `multiaddr()` parse per stored address), re-dedupes and re-sorts the address list, then rebuilds the record once more for the event it dispatches.  Those re-merges were 548 of the commit's 1032 multiaddr parses.  They were measured on `@libp2p/peer-store` 12.0.28, where each merge also re-encoded the record and wrote it to the datastore unconditionally (32 encodes and 32 writes for that commit); 12.0.35, which libp2p 3.5.4 pulls, encodes and writes only when the record changed, when an address's `observed` stamp moved, or once per `maxPeerAge / 10` (36 min) to refresh `updated`.  The lock, the decode and both rebuilds are unchanged, so what the memo below saves is unchanged.  So `mergePeerAddresses` remembers the address set it last dispatched for each peer and skips an offer identical to it.  The check sits **above** the validation and is keyed on the raw strings the caller handed over (sorted, so the order a set arrives in does not matter), which is what makes the saving the whole of it: the validation parse is skipped along with the peerStore round trip, rather than paid in order to discard the result.  It is deliberately not a wrapper on `peerStore.merge` beside the one below, which would be the tidier home but sits downstream of that parse.  The memo is held per host in a `WeakMap` — several nodes share one process in this package's suite and in an embedding application, and a global keyed by peer id would let one node's merge answer for another's — and an offer is remembered only if it is small by both measures the key has, `MERGED_ADDRS_MEMO_MAX_OFFERED` entries (16, twice the per-peer cap) and `MERGED_ADDRS_MEMO_MAX_CHARS` characters of address text (4096, about four times a full honest offer), since the offered list is attacker-authored, nothing bounds the length of one offered string, and the memo holds the whole of it as its key; both bounds together hold the memo to about 2 MB.  A peer whose addresses really change — a phone that moved networks — arrives carrying a different set, so the memo misses and the merge happens at once: nothing needs invalidating for the case that matters, which is why this is a memo and not a cache.  `MERGED_ADDRS_TTL_MS` (one minute, like `PEER_RECORD_TTL_MS`) exists for the one thing libp2p reports by no event — the peer store dropping a record, or ageing an address out of one, from under us — and is also the only bound on a record an embedding application deletes directly, since this memo, not being a peerStore wrapper, cannot hook `peerStore.delete`; it also bounds how long an aged-out address stays unreadable, and how often the repair below may run for one peer.  A skipped merge logs nothing, so `peer-address-book:merge` is the count of merges actually sent rather than of addresses carried to this node.  `packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts` pins the target end to end: a steady-state commit across three real nodes sends no address merge at all.

Re-offering an address is a remedy only if the peer store will take the same address twice, and on `@libp2p/peer-store` 12.0.35 — the version libp2p 3.5.4 requires — it will not.  The store hides an address once it is older than `maxAddressAge` (one hour by default): `pbToPeer` filters a record's addresses on every read by `observed > Date.now() - maxAddressAge`, and `toPeerPB` stamps each address it writes with the `observed` it finds for those same address *bytes* in the raw stored protobuf — which still holds the expired entry carrying its original stamp.  So re-writing an address the store has aged out re-writes the very stamp that hides it, by `merge` or by `patch` alike, and the entry is never cleaned up on its own either, since `touch` keeps expired addresses and any write refreshes `updated` often enough that a record whose addresses keep being re-offered never ages out.  An address can therefore lapse and stay unreadable for as long as re-offering it is the only write its record gets — and in a stack with no peer routing, where re-offering is the *only* way an address is ever re-learned, that leaves a peer reachable solely through a relay undialable for hours at a stretch, with nothing in the logs but `findCluster:addressless-members`.  What ends such a lapse is a write that does *not* name the address, which is why a peer that reconnects comes back unaided (below) and why the repair has to remove before it rewrites.  `packages/db-p2p/test/a-relearned-address-comes-back.spec.ts` pins that premise against a real peer store with `maxAddressAge` lowered so the hour is watchable; if a future libp2p stops ageing a re-offered address out, that assertion fails and says the repair below has become redundant rather than load-bearing.

The repair, `restoreAgedOutAddresses` in `peer-address-book.ts`, does the one thing the public API allows: make the stored record *not contain* the address, so the stamp lookup misses and falls back to `Date.now()`.  Detecting the case is free — `peerStore.merge` resolves to the post-merge record, filtered by the very rule that hides the address, so `mergePeerAddresses` simply stopped throwing that resolution away — and an offered address missing from it is repaired by `patch`ing the record down to the addresses the read did report (the aged-out entries leave storage) and then `merge`ing the offered list back.  It **never removes a readable address**: the live ones go back through the `patch` carrying their own original stamps, so each goes on ageing on its own schedule rather than being pinned alive by a sibling's repair, and protocols, metadata, tags and the signed envelope are untouched, because a `patch` replaces only the fields its data names.  Two legitimate reasons make an offered address absent from a merge's result — libp2p's own cap of 100 addresses per peer, and an embedder's `addressFilter` — so a repair that cannot succeed must not be retried on every offer: it is bounded to one per peer per `MERGED_ADDRS_TTL_MS`, held on the memo entry that already bounds this and carried across a replacement entry for the same peer so that varying the offered set per message buys no extra writes, and an offer too large for the memo to remember is not repaired at all.  The repair re-merges the list `parseCarriableMultiaddrs` already validated and `MAX_MERGED_ADDRS_PER_PEER` already truncated, so it is not a second ingress.  What it does not reach is an address nothing re-offers — a relay's own reservation client, learned once from that client's `identify`, which no cluster record or redirect payload carries back to us.  It is a workaround, written to be deleted: the upstream report is **libp2p/js-libp2p#3772**, filed 2026-12-09 against `@libp2p/peer-store` 12.0.35, and a fix there makes the repair find nothing to do rather than making it wrong — an offered address would never be missing from the merge's result.  Retire it the way the per-stream merge stopgap below was retired: delete it with the libp2p version bump that carries the fix, and leave the removing commit named here, so `git show` of that commit still has the whole of it should the fix ever be reverted.  The refresh pass in the next paragraph stays either way, being prevention rather than repair.

That half needs **prevention** rather than repair, because there is nothing to detect and nothing to re-offer.  A relay learns a reservation client's circuit address once, from the client's own `identify`: the client dialed *us*, so the connection is inbound and its `remoteAddr` is the far side's ephemeral source socket rather than anything publishable (`publishableConnectionAddr`); we are the node others learn that address *from*, so no cluster record or redirect payload carries it back; and the writes touching the address while that one connection lasts re-offer the same bytes, whose stamp `toPeerPB` preserves — all but the *first* identify-push over that connection, whose inbound stream negotiates a protocol the connection has not recorded yet and so evicts ahead of the push's own `patch`, and which nothing makes a parked peer send.  A *reconnect* does end the lapse, and unaided: libp2p's own `Connection.recordProtocol` merges a protocol on the first stream negotiated over the new connection, and a write naming no address drops the lapsed entry from storage, so identify's `patch` behind it finds no stamp to inherit and writes the address stamped afresh (`packages/db-p2p/test/a-relearned-address-comes-back.spec.ts` pins both halves of that rule).  But that is the end of a lapse rather than a remedy during one, and the connection a phone parked on a relay holds lasts hours.  Nor is the open connection an exemption: 12.0.35's `markConnected` keeps a *record* from being deleted, while the `observed` filter in `pbToPeer` is per address and has no connection arm.  So the stamp has to be refreshed before it lapses: `refreshConnectedPeerAddresses` runs `refreshStoredAddresses` over the distinct remote peers of `getConnections()` every `CONNECTED_ADDRS_REFRESH_INTERVAL_MS` (20 minutes), on a timer wired in `createLibp2pNodeBase` and cleared by a `node.stop` wrapper, each peer's addresses going through the same remove-then-rewrite primitive the repair uses (`restampStoredAddresses`) with nothing kept and everything re-stamped, `isCertified` carried through unchanged so a certified address does not quietly lose the dial-ordering preference libp2p's `address-sorter` gives it.  **Connected peers and no others** is the whole of the scope decision: a connected peer's addresses are the ones this node publishes on that peer's behalf and the ones no other node will ever teach it, while an address held for a peer we are neither connected to nor being told about has no claim to currency, and letting that one age out is libp2p's design working as intended.  The interval is **coupled to `maxAddressAge`, which libp2p exposes no accessor for**: 20 minutes against the one-hour default re-stamps every address about three times over before it could lapse, but an embedder who lowers `maxAddressAge` below the interval through the libp2p `peerStore` init gives up the guarantee — a connected peer's addresses can then lapse for up to one interval, and the only ones repaired after the fact are the ones some other node keeps offering, a reservation client's circuit address waiting on that client's next reconnect.  `packages/db-p2p/test/a-connected-peers-address-does-not-lapse.spec.ts` pins the prevention against a real peer store with `maxAddressAge` lowered so the hour is watchable: an address refreshed inside its life is still readable past the stamp it was first written at, and the record's protocols come through untouched.

The mirror duty falls on the **producer**: a node may only put into those messages addresses a third party can actually reach.  Two sources feed a `ClusterRecord.peers` entry (and a redirect payload's `addrs`), in this order — the remote address of each **outbound** connection this node holds to that peer, then that peer's peerStore addresses.  **Inbound** connections contribute nothing, because an inbound `remoteAddr` is the far side's ephemeral source socket (the port its OS picked for that one connection): unreachable by anyone else, indistinguishable from a listen address once on the wire, and therefore merged by the recipient anyway — burning a slot against `MAX_MERGED_ADDRS_PER_PEER` and a dial attempt.  One predicate, `publishableConnectionAddr` in `peer-address-book.ts`, decides the direction half of that rule, and one function beside it, `publishableAddrsForPeer`, joins both halves into the address set a producer may publish — connection addresses first (libp2p has just succeeded with those), then the peerStore's, de-duplicated. Every producer goes through it: `findCluster` and all three redirect-address resolvers (`libp2p-node-base.ts`'s injected one, and the fallbacks in `ClusterService` and `RepoService`). The redirect resolvers used to read connections *only*, which is how the same peer could be described with a circuit address in a cluster record and with no address at all in a redirect — for a relay-only peer that had dialed us, the peerStore was its only address anywhere on this node. That is one rule with one implementation now; the two `getConnectionAddrs` component hooks are async in consequence, since a peerStore read is.  Both of those sources hand the producer an address libp2p has **already parsed** — a connection's `remoteAddr`, a peerStore record's `addresses` — so the producer carries the `Multiaddr` itself and calls `toString()` once, where the address goes into `ClusterPeers.multiaddrs` or a redirect payload.  Only a string arriving *from* the wire is parsed in order to validate it, by `parseCarriableMultiaddrs` in `peer-address-book.ts`, which every record, redirect and matchmaking ingress reaches through `mergePeerAddresses`.  That asymmetry is the whole of it: re-deriving "is this an address?" for something we were handed *as* an address bought nothing and cost the larger part of what a commit spent parsing addresses, while dropping the check on a wire string would be a hole in the trust boundary above.  The same rule governs a peer **identity**, read from the other end: an identity arrives as text in the same messages, and nothing between a record's peer map and `peerStore.merge` wants it decoded — the code in between wants a map key and a log prefix, and both of those *are* the text.  So an identity crosses this seam as text and is decoded exactly once, by `mergePeerAddresses`, on an offer it is about to write: below the memo check and above the address validation, so that an offer the memo skips, an addressless one, a self offer and a host with no peer store all cost no decode, while an id that cannot be read is still rejected before a single address is parsed for it.  That is worth stating as a rule rather than an optimization because the cost was real and went the wrong way round: the record traversal used to decode every entry's key *before* handing it on, and in the steady state the sink skips every one of those offers, so 40 of the ~115 `peerIdFromString` calls one commit spent were base-x decodes paid in order to be discarded (that 40 reproduced exactly on every run while the total varied by a few, and on the reporter's Galaxy S7 a Hermes profile attributed 254 ms of base-x decoding to that path).  Decoding late also means one spelling per peer in the memo, which is why both redirect sites pass the canonical `PeerId.toString()` of a target they have already decoded rather than the raw `id` off the payload.  The module header of `peer-address-book.ts` states both halves of the rule and lists which sources fall on which side; it is the invariant the representation rests on.  Measured on the same three-node harness after both changes: one steady-state commit spends **96 `multiaddr()` parses, none of them in this repository's own code** — 80 inside `@libp2p/peer-store` rebuilding a record for libp2p's own protocol merges, and 16 inside the same decode when `readPeerStoreRecord` reads a record, which is libp2p's cost of holding addresses as bytes and not something a caller can avoid.  That was measured on libp2p 3.3.11, which merged a protocol on every stream; since 3.5.4 it merges once per connection and protocol, so the 80 are fewer and the figure has not been re-measured.  Before the memo and this change the same commit spent 1032.  `packages/db-p2p/docs/cluster.md` § Access Control carries the full rationale.

The **producer** side of that identity rule mirrors it: a libp2p peer id names its own public key, so the key a cohort record publishes for a member is derived from the member's identity *once*, off the peer-store record the cohort assembly has already read — `PeerStoreRecord.id` in `packages/db-p2p/src/network/peer-record-cache.ts`, the decoded identity that record was keyed by — rather than once per published record.  `findCluster` keeps a visible fallback decode for a cohort member the peer store holds no record for, normally the same member it already reports as `findCluster:addressless-members`, since a member with no record has no advertised address either.  Measured on the same three-node harness with both identity changes in, and at a **different scope from the per-commit figures above**: one whole run of `packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts` — a mesh set-up plus two commits, so roughly twice a commit's share — went from 237 `peerIdFromString` calls to 168, the `findCluster` share of those from 70 to 0.  The 168 that remain are each deliberate: 76 in `peerIdBindsPublicKey` (genuine signature validation on a different path), 50 inside libp2p's own transport and bootstrap, FRET's ring and the consult round, 20 in `PeerRecordCache.fetch` (one per record read, to call `peerStore.get`), 16 in `ClusterCoordinator.requestMember` (one per member per request, to build a client that is about to dial — its own `NOTE:` says what to do if a device profile ever disagrees), and 6 in `mergePeerAddresses`, the one decode per written offer the rule above allows.

Cohort members with no dialable address are still admitted — dropping them would shrink the cohort below `clusterSize` and put the consensus super-majority out of reach — but `findCluster` logs `findCluster:addressless-members` whenever the count is non-zero, so the condition is visible rather than silent.  That diagnostic is load-bearing for the producer rule above: an inbound-only member whose peerStore is still empty now publishes no address at all, and this is the line that says so.

"Publishable to a third party" and "dialable by us" are separate questions, and a relay is where they come apart.  A relay learns its own reservation holders by the address they advertise, `/<relay's transport addr>/p2p/<relay's peer id>/p2p-circuit` — which every other node can use and the relay itself cannot, since using it would mean relaying to the client through itself.  So that address stays **published** (a cohort sibling reaching the client through our relay is the working path) while being undialable by the one node holding it.  `classifySelfDialability`, next to `publishableConnectionAddr` in `peer-address-book.ts`, answers the second question — on parsed addresses, since the addresses it judges come from this node's own peerStore or its own connections and never from the wire; `Libp2pKeyPeerNetwork.connect` consults it once on the cold path and throws `SelfRelayOnlyAddressesError` rather than attempting a dial that cannot succeed, and `findCluster` reports the count as `selfRelayOnly` on `findCluster:done`.  Both conditions produce the same libp2p error text otherwise, so without the split a log cannot say whether a member was never taught an address or was taught one we cannot use — and only the first of those is ever repaired by a retry.

The seam is the optional `recordPeerAddresses?(peerIdStr: string, multiaddrs: string[])` on `IPeerNetwork` — both halves of what a message carries, crossing as the text the message spelled them in, which is also why `connect(peerId: PeerId, …)` on the same interface deliberately differs: a caller there is about to dial, so it holds a decoded id already (`packages/db-core/src/network/i-peer-network.ts`); implementations without an address book (test doubles, the in-memory mesh harness) simply omit it.  `packages/db-p2p/test/relay-third-party-address-gap.spec.ts` pins the libp2p-level premise: if a future libp2p ever propagates third-party addresses on its own, that spec's first assertion fails and tells us this whole mechanism has become redundant rather than load-bearing.

libp2p also writes the peerStore on its own: it merges a negotiated stream's protocol into the remote peer's record, on both ends, and the peer store's merge decodes and rebuilds the record even when the protocol is already there.  That used to happen on every stream, and cost about 7% of the JavaScript thread on a Galaxy S7 (GitHub #40; the connection monitor's ping every 10 s was six of those a minute per connection before any request of ours).  libp2p 3.5.4 carries the upstream fix we asked for (libp2p/js-libp2p#3692): `Connection.recordProtocol` merges each protocol once per connection and skips it on every later stream, so the cost is now one merge per connection and protocol on each end.  A stopgap wrapper that capped the per-stream merges at one a minute per peer and protocol was deleted with that upgrade; the commit `ticket(implement): libp2p-carries-the-per-stream-merge-fix` removed it, and `git show` of that commit has the whole module, should the fix ever be reverted.  Those per-stream merges did one thing besides cost: each stamped the record's `updated`, which is what kept a long-lived connection's peer from being evicted on read once `updated` passed `maxPeerAge` (6 h) with no address observed within `maxAddressAge` (1 h).  Merging once per connection would have left that unrefreshed for the life of the connection, and the same upgrade closes it from the other side: `@libp2p/peer-store` 12.0.35 treats a peer with an open connection as unexpired however old its stamp is (`markConnected`), stamps the record when the disconnect is recorded (`markDisconnected` → `touch`), and refreshes `updated` on any merge once per `maxPeerAge / 10`.  The two halves cannot come apart: no workspace here declares `@libp2p/peer-store`, and libp2p 3.5.4 requires `^12.0.35` itself, so the release that stops stamping per stream is the release that brings the exemption.

One wrapper over `node.peerStore.merge` remains, and it is about correctness rather than cost: `filterStorageClaimMerges` in `packages/db-p2p/src/network/storage-claim-filter.ts` drops libp2p's protocol merge of this network's `repo` or `cluster` protocol into a remote peer's record, so that only the peer's own identify says it serves storage ([Network Membership Predicate](#network-membership-predicate)).  #3692 still records a stream's protocol on the receiving end, once per connection, so a peer that merely sends this node a request would still be recorded as serving.  Every other merge passes straight through — `peer-address-book.ts`'s, and every merge into this node's own record, where libp2p's registrar adds each handled protocol in the same one-protocol shape.  `packages/db-p2p/test/libp2p-merges-protocol-per-connection.spec.ts` pins the premise the filter rests on: that the merge still goes through `peerStore.merge` in the shape `isProtocolOnlyMerge` matches, and that libp2p makes it once per connection.

A node whose advertised addresses include nothing another machine can dial directly — no listen address, only a circuit or loopback one — is built without libp2p's hole-punching service, `dcutr` (`holePunchingWanted` in `packages/db-p2p/src/network/hole-punching.ts`).  On a relayed connection, dcutr's receiving side first dials the other side directly if it advertises a public address, and otherwise makes three relayed attempts to swap address lists, each side discarding every circuit, loopback and private address in the other's.  For such a node those attempts can never succeed, and two relay-only phones joining through one relay were measured spending nine `/libp2p/dcutr` streams per join on them.  dcutr starts only toward a peer that also runs it, so leaving it out on either side silences the pair.  A wildcard or LAN bind still counts as dialable, so two machines behind NAT that listen keep hole punching, which is the case where it can succeed.  What such a node gives up is the direct dial: when a peer with a public address reaches it through a relay, it would have dialed that peer directly.  `NodeOptions.holePunching` overrides the rule either way — `true` for a relay-only node that public peers regularly reach through a relay, `false` to turn it off anywhere.  AutoNAT stays on every node.

## Cluster Authentication

The cluster two-phase commit uses **cryptographic signatures**, not to be confused with ACLs.  Each peer in a `ClusterRecord.peers` entry carries a `publicKey: Uint8Array` derived from their libp2p peer ID.

- **Promise phase**: each cluster member signs the promise hash with its private key
- **Commit phase**: each cluster member signs the commit hash with its private key
- **Validation**: every peer verifies all signatures against `record.peers[peerId].publicKey` before accepting the record

This proves that the peers listed in the cluster actually voted — a coordinator cannot forge votes.  The signing and verification flow lives in `ClusterMember`: `signVote` signs the hash+vote payload with the local peer's Ed25519 private key, `verifySignature` reconstructs the public key from `record.peers` via `publicKeyFromRaw` and verifies the signature, and `validateSignatures` runs verification for all promises and commits on every incoming record.  The signing payload includes the vote type and reject reason (if any), preventing vote tampering.

**Important**: cluster authentication is about _identity verification_ (did this peer really vote?), not _authorization_ (is this peer allowed to write?).  Authorization decisions like per-collection permissions belong at a higher layer (e.g. application or collection module), not in the cluster consensus path.  The one authorization seam this library *does* provide is the coarse per-stream gate below — "may this peer talk to my database at all?" — not per-collection permissions.

## Inbound Stream Authorization

Five protocols — the four database protocols `repo`, `cluster`, `sync` and `block-transfer`, and the blob protocol ([blobs.md §Moving pieces between machines](blobs.md#moving-pieces-between-machines)) — otherwise go straight from "inbound stream opened" to "decode and execute the operation".  Any peer that can open a connection can therefore issue database operations or fetch blob pieces.  A client node registers only the blob protocol of the five ([Client nodes](#client-nodes)), so there the gate covers that one.  An application embedding this library whose database is *private* (only nodes it admitted may read or write) needs a seam ahead of decoding; `authorizeInboundStream` is it.

```ts
const node = await createLibp2pNode({
  /* … */
  authorizeInboundStream: (remotePeerId, protocol) => memberSet.has(remotePeerId),
  authorizeInboundStreamTimeoutMs: 5_000  // optional; this is the default
});
```

It is **one node-level option threaded to all five services** (`inboundAuthorizationOf` in `packages/db-p2p/src/libp2p-node-base.ts`, built once and spread into each service's init), not one option per service: "is this peer allowed to talk to my database?" is a property of the node, not of the protocol, and independently-settable options make it easy to secure four surfaces and silently miss the fifth.  Each service still accepts the same option in its own init (`RepoServiceInit`, `ClusterServiceInit`, `SyncServiceInit`, `BlockTransferServiceInit` and `BlobProtocolServiceInit` all extend `InboundStreamAuthorizationInit`) so the services stay independently testable and usable outside the node factory.  The gate itself lives in `packages/db-p2p/src/inbound-authorization.ts`.

Semantics:

- **Absent predicate → today's behavior exactly.**  Each service holds `InboundStreamAuthorization | undefined`; when it is `undefined` the handler awaits nothing extra and no gate code runs.  This is the default.
- **Supplied predicate → fail closed.**  Only a literal `true` allows the stream.  `false`, a throw, a rejection, expiry of the timeout, or an inbound connection with no resolvable remote peer id all **deny**, and denial aborts the stream *before* any frame is decoded or any operation executed.  Failures are logged (via the service's error logger), never swallowed.
- **Once per inbound stream, not per operation.**  All five protocols are strictly one request per stream — each handler reads its first request frame only, so a second frame queued on the same stream is never read or parsed.  Per-stream and per-operation authorization are therefore equivalent here.  (A `repo` message carries one operation, or a batch — one action's pends, or its commits, of several collections, run as one consensus record; either way it is one request per stream.)  A single `commit`/`pend`/`pull`/`push` may still name many block ids; the gate is not a per-block ACL.
- **A stream is authorized when it opens, which can be well before its request.**  A node keeps one stream per peer and protocol negotiated ahead of its next request to that peer, for up to 30 s (`PreparedStreams` in `packages/db-p2p/src/network/prepared-streams.ts`), so an honest peer routinely holds an authorized stream open on this node with no request on it yet.  A peer the predicate stops admitting can therefore still deliver one request on each stream it already holds, until that stream's idle time runs out.  This is not a new exposure — any peer could always open a stream and hold it — but revoking a peer now takes full effect on the four database protocols only once its held streams expire.  The blob protocol is left out of that pool (`preparedStreamProtocols` in `packages/db-p2p/src/libp2p-node-base.ts`), since one saved round trip is negligible against a `get` of up to 16 pieces and a held blob stream would sit idle per peer, so a revocation applies to the next blob stream a peer opens.  To cut a peer off at once, close its connections, or refuse it at the `connectionGater` as well.
- **Peer id encoding**: the predicate receives `connection.remotePeer.toString()` — the libp2p base58btc/CIDv1 string (`12D3KooW…`).  Compare against that, never against a multiaddr or a raw public key.
- **What a caller observes**: a stream reset.  Denial is deliberately *not* reported on the wire — telling an unauthorized peer "you are not a member" confirms membership state to exactly the party the embedder decided not to trust, and the five protocols have different response shapes with no common error frame.  The denial is loud on the *denying* node instead: logged with peer id, protocol and reason, and the stream is aborted with an `UnauthorizedInboundStreamError` carrying `ERR_INBOUND_STREAM_UNAUTHORIZED`.
- **Self-dials never reach the gate.**  libp2p refuses to dial self at three layers (connection manager, dial queue, upgrader), and every internal caller short-circuits self before dialling anyway (`ClusterCoordinator.updateMember`, `clusterLatestCallback`, `fetchArchiveFromPeer`, `RestorationCoordinator`, `SpreadOnChurnMonitor`).  An embedder predicate that only knows about remote members will therefore never deny its own node.
- **Cost**: the predicate sits in the hot path of every inbound stream.  Keep it to an in-memory lookup; memoize anything that would otherwise hit storage or the network per stream.

**Scope**: these five protocols only.  The `dispute` protocol (`packages/db-p2p/src/dispute/service.ts`, which asks this node to vote on a challenge) and the reactivity, matchmaking, cohort-topic and libp2p built-in (`identify`/`ping`/`dcutr`/…) protocols the same node registers are *not* gated by this option.  To refuse a peer across *every* protocol at once, including `identify`, use the connection-level `connectionGater` option instead (`NodeOptions.connectionGater` → libp2p's `denyInboundConnection`); the two are complementary — the gater decides whether to talk to a peer at all, this hook decides whether an already-connected peer may touch the database.  Neither decides which peers this node *sends* its writes to; that is the [Network Membership Predicate](#network-membership-predicate) below, and a private database needs it too.

### Network Membership Predicate

A node chooses the peers that hold and coordinate a block from FRET's ring, then keeps only the ones it classifies as serving its own network: `membershipOf` in `packages/db-p2p/src/libp2p-key-network.ts` reads each peer's libp2p peerStore protocol list and counts a peer that lists `<prefix>/cluster/1.0.0` or `<prefix>/repo/1.0.0` (both named by `storageServingProtocols` in `packages/db-p2p/src/network/storage-protocols.ts`). Two routes put those protocols into a remote peer's list:

- **By opening a stream on one — closed.** libp2p's `onIncomingStream` (libp2p 3.5.4, `libp2p/dist/src/connection.js`) merges the negotiated protocol into the remote peer's peerStore record *before* it looks up the handler, so a stream the authorization gate then resets would have written it, and so would every honest request from a machine that holds nothing and reads and writes through this node. This node drops that merge: `filterStorageClaimMerges` in `packages/db-p2p/src/network/storage-claim-filter.ts`, installed by `createLibp2pNodeBase` before the node starts, lets libp2p's merge of either storage protocol into a remote peer's record resolve without recording it, on both ends. Identify's `patch`, the peer's own statement about itself, is then the only way a peer's record comes to name them.
- **By advertising them — open.** The peer registers this network's protocol ids on its own node, and identify announces them. `authorizeInboundStream` does not stop this; the predicate below does.

A stranger classified that way is a cohort member like any other. An embedding application measured it, through the route now closed: after an outsider opened one refused stream on each members-only protocol of a member, that member's `findCluster` for a control block named the outsider first, and every later write to the block sent the outsider the block's contents (a pend carries the transforms) and counted it toward the cohort. A client-only machine took the same route without trying: every server it sent a request to classified it serving, remembered and persisted that, and placed it in cohorts whose writes then waited on a member that refuses the `cluster` protocol (GitHub sereus#63).

What closing the stream route costs. A serving peer whose identify failed on a connection is no longer rescued into `serves` by the storage streams exchanged with it; it reads as any peer whose identify failed (the `NOTE:` at `membershipOf`). A machine that stopped serving under the same peer id keeps its old protocols in this node's record, and reads as an offline serving peer, until its next connection's identify replaces the list; that clears its remembered verdict too, and the clearing is persisted.

**Mixed versions.** A node on a build without the filter still classifies a peer by the streams it sends, so on a network where clients send requests to servers, a server on such a build places those clients in its cohorts. An embedder with clients on that network keeps an `isNetworkMember` predicate refusing them until every serving machine runs a build with the filter. A node upgraded onto the filter keeps a client it already remembered as serving (the persisted `rememberedServing`) until that client next connects and its identify replaces the list, or FRET declares it dead.

The protocol list `membershipOf` reads is not fetched from the peerStore on every lookup. The key network keeps each peer's record — its protocols and addresses — per peer (`PeerRecordCache` in `packages/db-p2p/src/network/peer-record-cache.ts`) and drops it when libp2p dispatches `peer:update` for the peer (its stored record changed, which a protocol merged from a stream — any protocol but the two storage ones — and a completed identify both do) or `peer:identify`, when a connection to it opens or closes, or after a minute, which covers the changes libp2p reports by no event (address ageing, a record's deletion). So a record is read once per change, not once per band member per lookup, which had made a read on a node with one connected peer several times slower than a solo node's (GitHub #45). Only the record is kept: the predicate below, FRET's band and the remembered serving verdicts are read on every lookup. The one read that bypasses it is the self-relay check before a cold dial (`assertNotSelfRelayOnly`), which must see an address a redirect merged an instant earlier.

`NodeOptions.isNetworkMember` (typed `IsNetworkMember` in `packages/db-p2p/src/network-membership-gate.ts`) lets the embedder overrule the protocol list:

```ts
const node = await createLibp2pNode({
  /* … */
  authorizeInboundStream: (remotePeerId) => memberSet.has(remotePeerId),
  isNetworkMember: (peerId) => memberSet.has(peerId)
});
```

Contract:

- **Absent predicate → today's behavior exactly.** `createNetworkMembershipGate` returns `undefined` and no check runs anywhere.
- **Synchronous.** It runs inside the per-peer loop of every cohort assembly, so keep it an in-memory lookup. This is one reason it is a separate option rather than derived from `authorizeInboundStream`, which is asynchronous, under a timeout, and asked once per inbound stream. The other is that the two answer different questions: authorization decides who may *send to* this node, membership decides who this node *sends to*.
- **Fail closed.** Only a literal `true` admits. A throw, or any value other than a boolean (a promise included), refuses and is logged with the peer id under the `network-membership` namespace; nothing is thrown into a lookup.
- **Self is always a member**, so the predicate may list remote members only — the same contract `authorizeInboundStream` has.
- **Peer id encoding**: `PeerId.toString()`, the base58btc `12D3KooW…` form.
- **Read live.** No verdict the predicate gave is kept: a peer the application admits counts on the next lookup, and one it removes drops out of the next lookup. There is no reclassify call to make. The peer records above are cached, but the predicate is asked on every lookup ahead of the cached protocol list, so this holds with no event from libp2p.
- **Requires network scoping.** `Libp2pKeyPeerNetwork` refuses a gate without a `protocolPrefix`, since the unscoped path classifies nobody; every node `createLibp2pNode` builds has one.

What it gates. `membershipOf` is the one place every cohort and coordinator choice classifies remote peers — `findCluster`, every `findCoordinator` tier, `servingCohortAt` (where a reactivity topic's root group is placed) and `absentCohortMembers` — and a remote peer the gate refuses reads `foreign` there, ahead of both the protocol list and the remembered serving verdict. So a forged list is never added to that memory, and never persisted from it. Around that one place:

- `isSelectable` refuses the peer as well, so it is neither a connected-fallback pick nor a reason for `findCoordinator` to keep its retry window open.
- The coordinator cache — the one verdict the key network does remember, for 30 minutes by default — is re-checked on every hit: a pick the gate now refuses is evicted (`findCoordinator:cache-refused`) and the lookup runs the tiers (`getCachedCoordinator`).
- `CoordinatorRepo`'s 60-second responsibility cache needs nothing: it remembers only whether *this* node is responsible for a block, and the replica set a transaction goes to is a fresh `findCluster` made when the transaction runs, so a removed peer receives nothing after the predicate changes.
- **A bootstrap peer the gate refuses while it serves this network is not yet heard from** (`heardFromBootstrapPeer`). Otherwise a joining node whose predicate has not yet learned its inviter would see a self-only cohort, rule the shared catalog absent and found a second one — GitHub issue #27's failure through a new door. So `awaitingBootstrapContact` stays true, an absence is flagged `'cohort-unreachable'`, and an open fails, retryably, until the predicate admits the peer. A refused bootstrap peer that does not serve this network — a relay, or a peer that refused identify — is heard from as before, so a node behind infrastructure bootstrap peers is unaffected. The cost, that a node configured with a bootstrap peer its predicate permanently refuses cannot create collections, is the `NOTE:` there.
- The `cohort:membership` log line counts refused peers as `refused=`, apart from `foreign`, so an operator can tell "another network" from "the predicate said no".
- **The four background senders that take peers from FRET rather than from the key network** get the same gate instance, which `createLibp2pNodeBase` builds once beside the key network, and drop every candidate it refuses before dialing: spread-on-churn's expansion targets (`SpreadOnChurnMonitor`), the ring-shift confirm's qualifying holders (`RingShiftCoordinator`, where a refused peer also does not count toward the floor, so refused peers in the band roll the shift back rather than release a block only an outsider holds), the ring peers restoration asks for an archive (`RestorationCoordinator`), and the under-replication drain's pushable set (`UnderReplicationDrain`, where a ledger entry naming a peer the predicate has since refused waits for it — the `NOTE:` at its `pushablePeers`). The rebalance reaction and the cohort-growth push need nothing, since both take a block's owners from `findCluster`.
- **The blob fetcher** drops every candidate the gate refuses before dialing, at `blobHolderCandidates` in `packages/db-p2p/src/blob/blob-holders.ts`, because its candidates include hints (`knownHolders`, such as an announcer or a peer that answered a `stat`) that do not come from `findCluster`, and `peersServing`, which it also asks, applies no predicate ([blobs.md §Moving pieces between machines](blobs.md#moving-pieces-between-machines)).

So apart from redirect targets and the opt-in dispute path (both below), no peer this node chooses to send block contents to, or to ask for an archive to restore, is one the predicate refuses. Content a refused peer *pushes* to this node is the business of `authorizeInboundStream`, not of this predicate.

What it does not gate:

- **FRET's own ring membership and routing.** A refused peer is still a ring member: it still routes, it still takes one of the over-fetch slots a cohort is cut from (the `NOTE:` at `membershipOverfetch`), and it can still be a member of a cohort-topic tier below a reactivity topic's root, which FRET assembles directly. Backlog `feat-fret-honours-the-network-membership-predicate`.
- **Dispute arbitrators**, drawn straight from FRET by the `selectArbitrators` hook `createLibp2pNodeBase` hands the dispute service. A challenge carries the disputed `ClusterRecord`, transforms included, so on a node with `dispute.disputeEnabled` (off by default) an escalation can reach a refused peer.
- **Redirect targets**, which `RepoClient` and `ClusterClient` follow without asking the gate. A redirect comes from a cohort member applying its own predicate, so this matters only where members are configured differently; a coordinator hint the redirect records is re-checked on its next use (the `NOTE:` at the redirect branch in `packages/db-p2p/src/repo/client.ts`).

**An embedder that supplies only `authorizeInboundStream` is still exposed.** Any peer that can open a stream to this node — refused or not — can be chosen as a cohort member and sent every write to the blocks near it on the ring. The two options are complementary: authorization keeps strangers from reading or writing through this node, membership keeps this node from handing them its writes.

### Client nodes

A node built with `NodeOptions.servesBlocks: false` is a **client**: it reads and writes through the network's serving machines, stores no blocks for anyone, and takes no part in agreeing on writes. The default, `true`, is a serving node, unchanged. A client is for a machine that should not sit on the path of other machines' writes: a phone that sleeps, a browser tab, a dashboard that mostly reads.

**What keeps it out.** A client registers none of the four storage protocol services — `repo`, `cluster`, `sync` and `block-transfer` (`storageProtocolServices` in `packages/db-p2p/src/libp2p-node-base.ts`) — so its identify list names neither storage protocol. Every node on a build with the storage-claim filter ([Network Membership Predicate](#network-membership-predicate), above) classifies it from that list as not serving, with no configuration, and the client classifies itself by the same test (`selfServes` in `packages/db-p2p/src/libp2p-key-network.ts`). So it is in no cohort, neither `findCluster` nor `servingCohortAt` names it, and it is never a coordinator pick. Its reads and writes go to a coordinator in each block's cohort over `repo`, the one protocol a client sends steady requests on and the only one it keeps prepared streams for.

**What it builds.** Every subsystem the node factory builds, and whether a client builds it:

| Subsystem | Client |
|---|---|
| Link deadlines, cluster policy, bootstrap targets | yes — the key network reads `clusterSize` and the deadlines |
| Raw block store and its read-cache lease, the durability-window policy, the storage start-up line | no |
| Key-value store (the `kv` of `NodeOptions.storage`) | yes — it holds the HLC clock's high-water mark, the blob records and the owed-blob ledger, the only things a client persists |
| Under-replication ledger | no |
| HLC clock (`node.hlcClock`) | yes — it mints the HLC of every write the client sends |
| Piece store (the `pieces` of `NodeOptions.storage`) and the local blob service (`node.blobs`) | yes — the machine a blob is put on holds its only copy until a row referencing it commits, and a client is often that machine ([blobs.md §The node's blob service](blobs.md#the-nodes-blob-service)); it holds only the blobs its own host pinned |
| `StorageRepo`, and the repo and cluster proxies the protocol services answer through | no |
| The node's own reader of committed state — a `NetworkTransactor` built by `createNodeNetworkTransactor` in `packages/db-p2p/src/node-network-transactor.ts`, with no change notifier, and the `BlobReferenceCheck` in `packages/db-p2p/src/blob/reference-check.ts` that reads blob references through it ([blobs.md §Registering references](blobs.md#registering-references)) | yes — its `getRepo` hands back a `RepoClient` for every peer, since a client coordinates nothing. It is not attached to the node, so no host writes through a transactor that never hears of its own commits |
| The blob reference pass that gives back the storage of blobs no committed row names any more (`BlobReclaimPass` in `packages/db-p2p/src/blob/reclaim-pass.ts`, [blobs.md §Lifetime](blobs.md#lifetime)) | yes — but for its owed entries alone. A client takes no `responsible` hold, so that half of the pass finds nothing; it is often the machine a blob was put on, though, and nothing else would ever drop the owed entry of a blob whose row has been deleted. Its `aloneFor` is answerable, since it has a key network |
| libp2p services `cluster`, `repo`, `sync`, `blockTransfer` | not registered |
| The blob protocol service (libp2p service `blob`, `BlobProtocolService` in `packages/db-p2p/src/blob/blob-protocol-service.ts`) | yes, gated by `authorizeInboundStream` — it answers `stat` and `get` from the client's own piece store, which may hold the only copy of a blob its host put ([blobs.md §Moving pieces between machines](blobs.md#moving-pieces-between-machines)) |
| libp2p services `identify`, `identifyPush`, `ping`, `dcutr` (by the hole-punching rule), `autoNAT`, `relay` (with `relay: true`), `networkManager`, `fret` | yes, unchanged; FRET joins the ring at `fretProfile` |
| Bootstrap contact, identify progress, identify on connection open, the protocol-merge throttle, the storage-claim filter, the relay supervisor | yes |
| Reputation, the membership gate, the key network, the cohort reachability gate | yes — the client still chooses coordinators, and the offline queue still asks the gate |
| Prepared streams | `repo` only |
| Repair and restoration, `ClusterMember`, `CoordinatorRepo`, transaction-state recovery | no |
| The cohort consult (`ClusterLatestCallback`) | only with `cohortTopic.enabled`, for the commit-log trust anchor, and it asks remote peers only (`clientClusterLatest`): a client is never in a root group, so the anchor never asks it about itself |
| Owned-block feed and seed, spread-on-churn, the under-replication drain, Arachnode (ring announce, storage monitor, restoration, rebalance, block transfer, ring shift) | no — a client announces no Arachnode ring, so ring-based restoration and ring shifts never pick it |
| `reportBlockHeld`, the dispute service | no |
| Cohort-topic host, reactivity subscriber registry, forwarder host, rotation scheduler, push-state gossip, watch service, matchmaking handlers and arrival push | yes, with `cohortTopic.enabled` |
| Cohort-topic commit-certificate store, origination manager and change bridge | no — a client applies no commits, so it announces none |
| The watch service's local feed (`localChanges`) | omitted |

What a serving node builds beyond this is two functions in `packages/db-p2p/src/libp2p-node-base.ts`, each skipped on a client by one test: `prepareServingStore`, before libp2p exists, and `wireServingRole`, after start, which installs each stop wrapper right after its resource as the factory's startup rollback requires. Sereus's own peer-join catch-up runs on the machine delivering blocks, which a client never is, and is Sereus's to gate.

**Options a client ignores.** `storageDurability`, `validator`, `onCommitCertificate`, `dispute`, `blockTransfer`, `rebalance`, `spreadOnChurn`, `underReplicationDrain`, `arachnode` and `responsibilityK` configure only serving subsystems, so a client ignores them, as a node without `relay` ignores `relayServerInit`. It logs one `node-wiring` line naming each it was given (`logIgnoredServingOptions`, which holds the one list), so a host that expected one to take effect can see why it did not. Refusing them was rejected: an embedder that sets the role per machine builds one options object and flips one flag, and a block store left on disk by a former serving role is harmless and still there if the role flips back.

`storage` is deliberately NOT on that list. A node takes all of its storage as one value ([storage.md §8](../packages/db-p2p/docs/storage.md#8-a-nodes-storage-as-one-value)) and a client uses two thirds of it — the key-value store and the pieces — leaving only its `blocks` untouched. Reporting it as ignored would tell a host its records and blobs are going nowhere when they are not.

**The node's type.** `createLibp2pNode` returns an `OptimysticClientNode` for `servesBlocks: false`, an `OptimysticNode` for unset or `true`, and either for a plain `NodeOptions` (the option shapes are `ClientNodeOptions` and `ServingNodeOptions` in `packages/db-p2p/src/libp2p-node-base.ts`). Both attachment shapes extend `OptimysticNodeAttachmentsBase` in `packages/db-p2p/src/optimystic-node.ts` and are told apart by `servesBlocks`. A client has no `storageRepo`, `coordinatedRepo`, `blockChangeNotifier`, `disputeService` or `reportBlockHeld`. A host writes through it with a `NetworkTransactor` over `node.keyNetwork` whose `getRepo` hands back a `RepoClient` for every peer, with no `localPeerId` and no `localChangeNotifier` — nothing is co-located, and nothing lands in storage the client does not have — and with `clock: node.hlcClock`. `createNodeNetworkTransactor` in `packages/db-p2p/src/node-network-transactor.ts` builds exactly that when given no `coordinatedRepo` and no `localChangeNotifier`, and the Quereus plugin builds it that way for a client handed to `CollectionFactory.registerLibp2pNode` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/collection-factory.ts`; the node the plugin builds itself still serves. A client hears another machine's commit only through `node.reactivityWatch` (the `optimystic.network_watch` table tag in SQL), or by reading.

**Who says a node does not serve.** Two statements, by two parties:

- `servesBlocks: false` is a node saying of itself "I hold nothing". Every peer on a build with the storage-claim filter honours it from the client's identify list.
- `isNetworkMember` is a node's own policy about others: of the peers that claim to serve, only these count. It exists to keep strangers out, and a node applies it to its own choices only.

An embedder with a read-only role (a dashboard browser, voters' phones) sets `servesBlocks: false` on that machine and needs no refusal predicate for it, except while any serving machine of the network still runs a build without the storage-claim filter, which classifies a client by the requests it sends: keep the predicate refusing clients until every serving machine is upgraded.

**When no serving machine is reachable.** A client write cannot commit locally, and does what a write whose cohort is unreachable already does. `NetworkTransactor.pend` resolves coordinators through `coordinatorCover`; `findCluster` returns an empty cohort, so the block falls to `findCoordinator`, which waits out its bounded retry window (and `assembleServingCohortAt`'s bounded wait while a bootstrap peer's contact is imminent) and throws `FindCoordinatorError` — `NO_NETWORK_COORDINATOR` when the only peers it saw were unconfirmed or foreign, `NO_COORDINATOR_AVAILABLE` otherwise. `Collection.sync` does not absorb it, since it is not a `StaleFailure`, so the write fails, retryably, and `Tree.replace` and `Diary.append` unstage what they staged. Under the offline queue the reachability gate (`KeyNetworkCohortReachability`) reads an empty cohort as closed, so a queued entry waits for a serving machine rather than failing.

**Founding and opening a collection.** A client cannot found a network alone, and does not report a collection absent when it asked nobody. The header probe of `Collection.open` and `Collection.createOrOpen` resolves coordinators before it asks anyone (`createBatchesForPayload` in `packages/db-core/src/utility/batch-coordinator.ts`), so the `FindCoordinatorError` reaches the caller: `createOrOpen` rejects and invents nothing, and `open` rejects rather than resolving `undefined`. Bootstrap contact applies as on a serving node: a client configured with a bootstrap peer waits for it the same bounded time before its cohort is judged empty.

**Declared membership.** A declared membership list must name serving machines only (backlog `feat-declared-membership-feeds-cohort-assembly`).

**A machine switched from serving to client** under the same peer id reads, to peers that knew it, like an offline serving peer — a stale peerStore list and a remembered verdict — until its next connection's identify replaces the list, which also clears the remembered verdict and persists the clearing. Until then it can sit in their cohorts as a silent member: the cost of a serving peer that went offline, bounded the same way, by its reconnect or by FRET declaring it dead. The block store it left on disk is untouched, and is caught up through ordinary repair if the machine is rebuilt as serving.

**What a client write costs.** A client coordinates nothing, so a write is requests to remote coordinators: the refresh, the pend and the commit. Measured on the fixture in `packages/db-p2p/test/client-only-node.integration.spec.ts` (two servers, `clusterSize: 2`), a write on a handle that has already read the leaf it changes made three requests, or four when the collection header and the log tail fell on different coordinators: a read goes out as one request per coordinator its blocks fall on, so the refresh is then two. The pend and the commit were one request each, since one coordinator covered every block. The first write on a freshly opened handle also reads that leaf, one request more. The cohort's own consensus rounds run between serving machines, not on the client's link. Reads are all remote: an idle poll costs one request per tree (two when the header and tail fall on different coordinators), where a serving machine in the cohort answers locally. No time per write is stated here; none was measured on a real link.

**A watch on a client** registers with the collection's root group over the network, and its renewals and tail reads go there too: the tail reader a host passes (`committedTailReader` over the client's transactor) reads remotely. Once the registration has reached the server that announces a commit — one cohort gossip round after it lands on another member — the commit wakes the watch over the notify socket; until then the watch service's own tick does. The fixture above pins the notify path.

**A client's write is never followed to full replication.** A commit acknowledged below `full` is recorded in the under-replication ledger of the server that coordinated it, which the answer names as `WriteDurability.recordedBy`, and that server's full-replication event never reaches the client. So the SQL layer's `DurabilityFollower` reports such a commit as not followed, and `onCommitFullyHeld` is never called for it; `CollectionFactory.getBlockDurabilityNotifier` answers `undefined` on a client.

**Limits that stay.**

- **Clients still occupy the ring.** FRET is unchanged, so a client is a ring member, and the key network cuts each cohort from a band of `max(4 × clusterSize, clusterSize + 16)` ring members nearest the key (the `NOTE:` at `membershipOverfetch` in `packages/db-p2p/src/libp2p-key-network.ts`). At the default `clusterSize` of 10 a cohort is full only where at least 10 of the 40 ring members nearest the key serve, so a ring that is mostly clients leaves cohorts short or empty, and a wider band drawn from one node's own FRET table cannot fix that reliably. A client node serves a network with a minority of clients; a network of tens of thousands of phones needs blocked `clients-in-the-ring-crowd-out-serving-peers`.
- **Cohort-topic tiers below a root** are FRET cohorts, so a client with `cohortTopic.enabled` can be a member of one (registrations, notification fan-out). Same blocked ticket.
- **An under-replication ledger entry naming a machine that became a client** never settles (the `NOTE:` at `UnderReplicationDrain.pushablePeers` in `packages/db-p2p/src/repo/under-replication-drain.ts`).
- **Spread-on-churn** pushes to FRET neighbours without checking they serve, so it wastes pushes on clients: backlog `debt-fret-direct-senders-push-to-peers-that-store-nothing`.

### Equivocation Detection

`ClusterMember.detectEquivocation()` catches peers that flip their vote (approve → reject or vice versa) for the same transaction phase. During `mergeRecords()`, if an incoming signature has a different vote type than the existing one for the same peer:

- The **first-seen** signature is preserved (the flip is rejected)
- A `PenaltyReason.Equivocation` penalty (weight 100) is reported via the reputation service
- A single equivocation triggers a ban (weight 100 exceeds the default ban threshold of 80)

Same-type re-delivery (retransmission) is not flagged, avoiding false positives.

**The reputation table describes OTHER machines only.** `PeerReputationService` in `packages/db-p2p/src/reputation/peer-reputation.ts` is built with the identifier of the machine running it (`selfPeerId`, `packages/db-p2p/src/reputation/types.ts`) and `refuseSelfReport` drops any report naming it before a record is created or a score computed — `recordSuccess` refuses it too, so no record for this node's own identifier exists and `getScore` / `isBanned` / `isDeprioritized` answer 0 / false for it by construction. The one production construction site is `createLibp2pNodeBase` in `packages/db-p2p/src/libp2p-node-base.ts`; a service built without the field scores every identifier as before, which is what leaves every test construction untouched.

**And it holds a bounded number of them.** The same property that makes the self-report guard necessary — the identifiers come off the wire, and anyone can mint a keypair — made the table itself a way to grow a node's memory from outside it, one record per message naming a name never seen before. `getOrCreateRecord` is the one place a record is created and so the one place the cap (`ReputationConfig.maxPeers`, default 1024) is enforced: at the cap a new name displaces one existing record, chosen by `pickEvictionVictim` as never a record at or above the ban threshold, otherwise the lowest current score, ties to the least recently touched. Protecting bans is what stops a spray of fresh names laundering a real offender out of the table; only time releases a ban. When every record is banned there is no victim, so the new name is simply **not recorded** — `getOrCreateRecord` returns `undefined`, `reportPeer` and `recordSuccess` return early, and the refusal is logged with a running count the way `refuseSelfReport` is, never acted on. Two limits are accepted rather than closed, and are recorded at the `peers` map: a lower-scoring *deprioritized* record can be pushed out by a spray (the effect time already has, sooner), and an attacker with unlimited fresh keys can fill the table with ban-weight records, after which genuine new offenders go unrecorded until those decay. Both need an authenticated membership layer to say which names are worth a slot. A forgotten name scores 0 — exactly what a machine this node has never seen already scores — so forgetting costs recall, never correctness.

The guard sits at the scoring service rather than at its reporters because one reporter is not local. `ClusterMember.validateSignatures` in `packages/db-p2p/src/cluster/cluster-repo.ts` checks every vote signature on every inbound consensus record — before any membership check, and before the opt-in `authorizeInboundStream` gate an embedder may not have supplied — and for an Ed25519 identity the public key is derivable from the public peer id, so a stranger could attach this node's own id and real key with a junk signature. Two such messages (`PenaltyReason.InvalidSignature`, weight 50) banned the node in its own table. The cost was self-degradation rather than an outage: `isSelectable` in `packages/db-p2p/src/libp2p-key-network.ts` dropped the node from `findCoordinator`'s cohort tier and `retryCouldImprove` stopped counting it, while the last-resort self tier, `shouldAllowSelfCoordination` and `findCluster` consult no reputation at all. The guard is also what makes the "Self carries no reputation record, so it scores 0 and sorts ahead of every remote candidate" premise at `isSelfAdmissible` in the same file true by construction rather than by luck. A local fault stays countable — the refusal logs one `peer-reputation` line with the identifier, reason, caller context and a running count (the dispute subsystem's health monitor is the precedent: count your own faults, never act on them) — and the framing residual recorded at `verifySignature` in `packages/db-p2p/src/cluster/cluster-repo.ts` is unchanged for every *other* peer, since closing that needs an authenticated membership layer.

### Validity Disputes & Cascading Consensus

When cluster peers disagree on transaction validity, the transaction is blocked and escalated to progressively wider audiences until one side achieves consensus. The losing side is ejected and the ring segment self-heals. The coordinator is implicitly on the "approve" side (it validated before sending to the cluster), so disagreeing members independently orchestrate the escalation through a deterministically-selected dissent coordinator. See [Right-is-Right](right-is-right.md) for full details.

## Read Dependency Validation

Read dependency tracking prevents **write-skew anomalies** in optimistic concurrency control. A block read during a transaction is recorded as a `ReadDependency` (`{ blockId, revision }`), and validators check that none of those blocks have been modified before allowing the transaction to commit. Most reads are recorded (default), but purely-structural *navigation* reads are excluded from the conflict set — see the point-lookup exclusion note below and `docs/correctness.md` Theorem 5.

**Data flow**: `TransactorSource.tryGet()` records reads → `Collection` delegates → `TransactionCoordinator` aggregates across collections → `TransactionSession.commit()` collects reads into the `Transaction` → `TransactionValidator` checks each read against current block state.

Key design decisions:
- Reads are captured at `TransactorSource.tryGet()` (and `CacheSource.tryGet()`) level. Each read carries a `ReadPurpose` (`value` | `navigation`), defaulting to `value` everywhere so an unclassified read is always retained (fail-safe — a forgotten tag can only over-reject, never miss a conflict). The `ReadDependencyCollector` keeps the highest revision (max-wins) and the stronger purpose (value-wins) per block, and `getReadDependencies()` returns only the `value` reads.
- **Point-lookup navigation exclusion:** a `BTree.get(key)` descent tags the interior branch nodes it merely walks through as `navigation` and upgrades the terminal leaf back to `value` (`markReadValue`), so the interior reads drop out of the conflict set. This is safe because any concurrent change to the queried result also bumps the retained leaf (`docs/correctness.md` Theorem 5). Range scans, `find`, writes, the root, the collection header, and all log-chain reads stay retained (`value`) — the exclusion is conservative and opt-in.
- `CacheSource` naturally deduplicates — only the first read of a block reaches `TransactorSource`
- Reading a **non-existent** block records *nothing* — both `TransactorSource` and `CacheSource` skip an absent block, so a transaction is **not** invalidated when a block it failed to find is later created. (This is deliberate; it used to happen by accident via a `revision: 0` record. Whether phantom-read protection should exist as a *designed* capability — with a "must still be absent" assertion distinct from revision equality — is an open question, not a settled "no".)
- `BlockStateProvider` is optional in `TransactionValidator` — when absent, read validation is skipped (backward compatible)

## Proximity Verification

`CoordinatorRepo` refuses write requests for blocks the node is not responsible for. It is the backstop, not the router: the writer's `NetworkTransactor` already picks a coordinator inside each block's cohort, and a misrouted remote request is redirected before it reaches the repo. All three — writer, redirect check and responsibility check — ask the same question the same way: the node's own key network, `findCluster` on the block's routing key.

- **Write path (strict, fail-closed)**: `pend`, `cancel`, `commit` throw `ResponsibilityRefusalError` (`packages/db-p2p/src/repo/responsibility.ts`) when any block's cohort excludes this node (`kind: 'not-responsible'`) or when the cohort lookup throws (`kind: 'undetermined'`), naming every offending block. Accepting on a thrown lookup is how a phone once committed a write no other machine ever saw (GitHub #19). To the writer either refusal is a failed batch: its transactor excludes this peer and re-picks. A refused `cancel` leaves the pending record standing here until the writer's cancel retry reaches another cohort member; this node is discharged then too, because as a member it judges a cancel against the record's own `peers`, not against a lookup.
- **Read path (soft, fail-open)**: `get` logs a warning for a block this node is not responsible for and serves it anyway, and serves on a thrown lookup too — reads are best-effort, and the cohort consult flags whatever it could not confirm.
- **Redirect check (same rule)**: `RepoService.checkRedirect` redirects an inbound request whose block's cohort excludes this node to that cohort. A thrown lookup is handled locally for a `get` and propagated for a write, which aborts the stream so the writer re-picks. It used to ask `NetworkManagerService.getCluster` — FRET's raw cohort with no network-membership scoping — which could redirect a correctly routed write on machines shared by several networks. The redirect never names the requesting peer: this node's view of the cohort can include the peer whose own view sent the request here, so the requester is left out of the list, and when it is the only peer left the request is handled locally, where the rules above serve the read and refuse the write. `ClusterService.checkRedirect` leaves the dialer out of a cluster update's redirect the same way. On the other side, a client never follows a redirect to itself or back to the peer it asked (`pickRedirectTarget` in `packages/db-p2p/src/repo/redirect.ts`, which learns this node's id from `IPeerNetwork.localPeerId`); a list that names no other peer is a failed coordinator, which the writer's transactor excludes before picking another (GitHub #65).
- **Caching**: each check memoizes its answer for `RESPONSIBILITY_TTL_MS` (60 s) in its own 1000-entry `LruMap`; a failed lookup is never cached. Inside that window a node can accept a write for a cohort it has just left. The solo branch then reports it as `unrouted` rather than `local`, and `executeClusterTransaction` in `packages/db-p2p/src/repo/cluster-coordinator.ts` refuses to run a transaction for a resolved cohort that excludes this node's own member.
- **No identity, no check**: with no `localPeerId` (direct constructors, some test wiring) the check is skipped. Production always passes one.

## Cluster Health Monitors

Two topology-aware monitors react to peer arrivals/departures via `connection:open`/`connection:close` events on libp2p. Both are `Startable`, debounce rapid changes, and suppress activity during detected partitions.

### RebalanceMonitor

Tracks whether the local node's responsibility for blocks has changed after topology shifts, judged by the key network's `findCluster` cohort — the same rule the writer routes by and the coordinator refuses writes by, so rebalance never pushes a replica to a peer outside a block's `clusterSize` cohort. Emits `RebalanceEvent` with `gained`/`lost` block lists, `newOwners` for lost blocks, `grown` (see below), and `floor` (the replication floor `N` = `getCohortSize()`, capped at `clusterSize`). Throttled to one scan per `minRebalanceIntervalMs` (default 60s) — a trigger landing inside that window runs when it ends; it is not dropped (`deferCheck` in `packages/db-p2p/src/cluster/rebalance-monitor.ts`), and one landing while a check is running is served by that check, with a connection event among them re-checked after it, so timers and connection events never run two checks at once (`checkNow` bypasses both rules). So a peer that joins a cohort just after a check is reported `grown` no later than `debounceMs + minRebalanceIntervalMs` after the last connection event, with no further event needed — provided the key network already counts it in the block's cohort when that check runs.

**Ids other than blocks.** The monitor works on plain string ids and is given both the set it watches (`RebalanceMonitorDeps.trackedBlocks`) and the rule that places an id (`RebalanceMonitorDeps.routingKeyOf`, default `routingKeyForBlock`), with its logger namespace (`RebalanceMonitorDeps.logName`); so a second instance can watch ids other than blocks by the same comparison. One capability exists for such a reaction and the block reaction does not use: `RebalanceMonitor.retainLost` says the reaction could not confirm a `lost` id's release, and the next check reports the id in `lost` again, with its current `newOwners`, while it stays tracked and this node stays outside its cohort. One call buys one re-report, and the call arms the re-check timer (`growthRecheckIntervalMs`, below) so the re-report happens on a quiet network.

**The blob instance.** The one user of that capability: a second monitor over the blob references this node keeps for the network — those whose blob record carries an `owed` or a `responsible` hold — wired in `packages/db-p2p/src/libp2p-node-base.ts` and logging under `blob:copy` rather than `rebalance-monitor`. It has its own tracked set (never the shared owned-block set: these ids are blob references, placed by `routingKeyForBlob`) and its own `responsibilitySnapshot`, which is per-monitor anyway; it is fed from the blob records as holds appear and go (`LocalBlobService.onHoldsChanged` in `packages/db-p2p/src/blob/local-blob-service.ts`) and seeded at start from those records and the writer's owed entries (`seedHeldBlobs` in `packages/db-p2p/src/blob/held-blob-seed.ts`), and it shares `NodeOptions.rebalance` with the block instance — one switch and one set of tuning for reacting to cohort changes. It is constructed in the factory rather than through `NetworkManagerService.initRebalanceMonitor` (which holds the block instance) because the blob service, the copy drain and the reaction it reacts with are built there; the FRET handles it needs come back on the serving role's result from the Arachnode gate that owns them, so it exists only on a node that serves blocks with Arachnode and FRET present, and a client gets none. Its reaction is `BlobCohortReaction` in `packages/db-p2p/src/blob/cohort-reaction.ts`, two arms against the block coordinator's: a `grown` reference is ANNOUNCED to each newly co-responsible peer, which then pulls it, instead of being pushed; and a `lost` reference's `responsible` hold is dropped only once enough current members answer a `stat` with `whole`, otherwise `retainLost` keeps it re-reported and the blob stays here. [blobs.md §Placement, copying and durability](blobs.md#placement-copying-and-durability) carries the rules it applies.

**Cohort growth (`grown`).** Both departure-driven push paths (rebalance `lost`, spread-on-churn) fire only when a node *loses* a block, so a block whose cohort merely GREW was never copied to the peers that joined it. `grown` closes that: blockId → the cohort peers not yet CONFIRMED to hold that block (never self). Per block the monitor remembers `{ responsible, cohortPeers, pendingPeers, growthAttempts, abandonedPeers }`; a **missing** entry means "prior cohort empty", so the first check after start/restart reports the whole non-self cohort — that is what heals a block committed while the deployment was one machine. Losing responsibility clears all of that growth state, so a regain re-reports. `growthBlockBudget` (default 64) caps grown blocks per check (filled fresh-growth-first, retries with the remainder, so a stuck retry set cannot starve peers that just joined); a dropped block's snapshot is deliberately left un-updated so the next check re-detects it.

**Confirmation-driven seen set.** Reporting a peer `grown` does NOT record it as seen — only the reaction's feedback does. `handleRebalanceEvent` returns a per-block `GrowthOutcome { satisfiedPeers, complete }` in its `growth` map, and the node-base handler feeds each one to `RebalanceMonitor.recordGrowthOutcome`. A peer enters a block's seen set only once a replica is confirmed on it, or once the block otherwise reached its floor; a block the reaction had NO information about (its confirm was deduped against one already in flight) gets **no map entry**, and the monitor leaves that block untouched. So a push that fails any way at all — dial timeout, receiver refused to persist, partition mid-reaction, reaction threw — leaves the peer un-seen and the next check re-reports it. Three bounds keep that from becoming a live loop:

- **`growthMaxAttempts`** (default 5): that many consecutive `complete: false` outcomes for a block moves its still-unsatisfied peers into a per-block abandoned set, no longer pushed to. Each check intersects both the seen and abandoned sets against the current cohort, so an abandoned peer that leaves and rejoins is retried from scratch. The counter resets on a `complete: true` outcome and on any check where the block owes nothing (so leftovers from a departed peer are never spent on the next joiner); it is a *lower* bound on retries rather than an exact count — see the `NOTE:` in `recordGrowthOutcome` for the two cases that blunt it.
- **`growthRecheckIntervalMs`** (default `minRebalanceIntervalMs`, `0` disables): checks otherwise fire only on libp2p connection events, so a failed push on a then-quiet network would never be retried. While growth work is outstanding (unconfirmed peers, or blocks deferred by the budget) the monitor arms an unref'd self-re-arming timer that calls `maybeRebalance()` — the existing `minRebalanceIntervalMs` throttle still bounds the push rate. `stop()` clears it.
- **Reaching the floor counts as satisfied.** When a block confirms on `min(floor, new-peer count)` peers, every reported peer is marked satisfied — including ones the confirm loop skipped once the floor was met — because the block is adequately replicated and re-pushing the remainder forever would be a live loop. The nothing-local-to-push case — a tracked block this node cannot read, which after the restart seed's accepted over-inclusion means a pend-only block — is likewise marked complete: a block the node cannot read is one it cannot replicate from, and the peers it would have pushed to are the holders a later read repair would fetch it from anyway.

**Holder evidence.** Every block that lands here enters the owned-block set with no growth memory, so on its own the next check would report its whole cohort `grown` (a push over `/block-transfer`), sending the block straight back to the peers it came from. Without evidence the same check would also report the block `gained`, but that costs nothing on its own — `gained` is a responsibility signal, not a transfer trigger (see `RebalanceEvent.gained`'s doc), so the reaction reads it without touching the network. So a block this node holds seeds the memory through `RebalanceMonitor.recordBlockHolders({ blockIds, holders, unconfirmed? })`, fed by the `BlockHoldersSink` (`onBlockHolders`) that `libp2p-node-base` routes to the monitor. The premise every producer asserts is the same: *these peers are evidenced to hold this block too, so growth needs no push to them (and, incidentally, the block needs no `gained` report either).*

Five producers report through it:

- `ClusterMember`, after a durable consensus apply — the record's approving commit signers.
- `CoordinatorRepo`, when it acknowledges a cohort commit it holds — the confirmed members that also signed, plus the members the durability class left `unconfirmed`. Only this producer names any unconfirmed peers; the other four learn about holders, never about non-holders.
- `BlockTransferService.handlePush`, per accepted pushed block — the peer that sent it. Reported for exactly the set left out of `missing`, so a block that failed parsing, certification or persistence reports nothing; the monotonic no-op acceptance (the pushed revision is one this node already holds, so no collection change fires) reports like any other. A push with no resolvable remote peer id reports nothing.
- `createReconcileBlock`, after a successful restore — `selected.supporters`, the peers whose archives corroborated the restored revision. A decline persists nothing and reports nothing.
- The embedder, through `reportBlockHeld` on the node (`OptimysticNodeAttachments` in `packages/db-p2p/src/optimystic-node.ts`) — a peer it delivered the block to itself, such as Sereus's join catch-up, which pushes a joining peer its missing blocks in batches of its own. The same call takes the peer off the block's under-replication entry (see [UnderReplicationDrain](#underreplicationdrain) below). It is the one producer that does not hold the block by construction; evidence for a block the monitor does not track is dropped at the next check, as for every producer.

What the evidence claims is a *copy*, not a revision: the growth arm counts holders of the block, and a push accepted as a monotonic no-op evidences only that its sender holds some revision at or below this node's. Bringing a peer that is behind up to date belongs to the repair paths, not to growth.

Evidence waits for the next check, which folds `holders` into `cohortPeers`, removes `unconfirmed` from it, and does not report the block `gained`. Later evidence about a peer overrides earlier evidence, so the coordinator's report corrects the signer list its own member sent moments earlier. A solo commit reports nothing, so the founder case still reports the whole cohort once peers appear.

How far the evidence is trusted is unchanged by the three non-commit producers: a pushing peer's claim to hold what it pushed is its own word, and so is a receiving peer's report that it persisted a push, which `recordGrowthOutcome` already accepts as confirmation — the embedder's report is that same reply, relayed by the process that made the push. The cost of a lie is bounded the same way — one cohort member that does not get a copy it would otherwise get, re-detected whenever that peer leaves the cohort and rejoins, or whenever a commit touches the block.

`getGrowthDiagnostics()` exposes `{ blocksAwaitingConfirmation, abandonedPairs, recheckArmed }`; the node-base `cohort-growth:` log line carries the first two.

**Gated release (confirm-before-untrack).** A `lost` block is no longer untracked synchronously. `BlockTransferCoordinator.handleRebalanceEvent` returns `{ released, retained, replicated, underReplicated, growth }`: `released` holds only blocks it **confirmed** replicated to ≥ `floor` new owners (via `confirmReplicated`, which pushes and counts holders reporting the block *not* `missing`). The node-base handler untracks + marks GC-eligible ONLY those; a block whose push failed / was partition-skipped stays in `retained` — still tracked and served — and is retried next rebalance. This closes the release-before-confirm hole (`docs/arachnode-ring-handoff.md` § Part 2).

**Push payload.** Both `executePush` and `executeConfirm` carry the source's `state.latest` as `blockMeta` (built by the shared `sourceBlockMeta()` in `block-transfer-service.ts`, which spread-on-churn uses too), so a pushed replica lands at the source's `(rev, actionId)` rather than a fabricated rev-1. That match is load-bearing: a replica at a fabricated action id can never corroborate the source's claim in a read-repair quorum vote, so the vote would still see one claimant and decline. Both also carry the cohort's commit proof for that same revision, built together with the metadata by `sourceBlockCertification()` from ONE unpinned read — see **Certified push** below.

### RingShiftCoordinator (advertise → confirm → release)

`packages/db-p2p/src/storage/ring-shift-coordinator.ts` carries a damped `RingSelector.shouldTransition()` decision through the responsibility handoff so a ring shift never drops a key below `N`:

- **Move-out** (`R → R+1`): Phase A advertises the target ring (`status='moving'`, `moveFrom` records the old range) while still serving everything; Phase B confirms every shed block is replicated to ≥ `N` qualifying holders; Phase C sets `status='active'` at the new ring and releases the shed range (untrack + GC-eligible). Any Phase-B failure — partition, unreachable holders, floor unmet — rolls back to `active` at the old ring. No shed block is released unless *every* shed block confirmed. Phase C also *reports* the narrowing (`onNarrowed`), which is the one thing it tells anything outside the block side: the blob arm hangs off it and hands over the blobs routing into the half given up (`shedNarrowedBlobs` in `packages/db-p2p/src/blob/ring-shed-pass.ts`, [blobs.md §Placement, copying and durability](blobs.md#placement-copying-and-durability)). Blobs do not gate the shift — the report is not awaited, each blob is confirmed and released on its own, and one that cannot be is simply kept.
- **Move-in** (`R → R-1`): Phase A only — sheds nothing, advertises the inner ring. Nothing fetches the gained half, and the cohort-growth push (§ RebalanceMonitor above) is not a guarantee for it either: that arm derives a block's cohort from `findCluster`, which the arachnode ring depth does not enter, so it delivers the gained half only where FRET routing also places the mover in that block's cohort. Read repair on first access is what always delivers it.

**Qualifying holders** come from `arachnode-partition.ts`: a peer counts toward another mover's floor only if its *advertised (target)* partition covers the key (`qualifiesForFloor`), which excludes a concurrent same-range mover; whereas `isServingHolder` treats a `moving` peer as still covering its *old* range (fail-toward-old-holder), so a mid-handoff crash leaves the range covered. The half a move-out gives up is `narrowingSheds` from the same module, read by both the block enumeration and the blob arm, so the two can never disagree about which half is being handed over. `reconcileOnStart()` refreshes a stale `moving` advertisement (crash between advertise and release) back to `active` at the old ring. Ring shifts run only when the rebalance reaction is wired (a move-out is unsafe without the confirm/release path).

### SpreadOnChurnMonitor (Middle-Out)

Proactively pushes tracked blocks to expansion targets on peer departure. Only "middle" peers (FRET `neighborDistance` rank < d) spread, bounding fan-out to 2d across the cluster. Uses `BlockTransferClient.pushBlocks()` with reason `'replication'`, carrying the source block's `state.latest` as `blockMeta` (so the replica's revision mirrors the source) and the retained commit proof for that revision.

**The push payload.** A push request (`BlockTransferRequest` in `packages/db-p2p/src/cluster/block-transfer-service.ts`) carries each block as its own JSON value (`blocks`, keyed by block id), beside its `blockMeta` and `blockProofs`, so a block up to `MAX_BLOCK_BYTES` and what travels with it fits one `MAX_BLOCK_MESSAGE_BYTES` frame. Its answer (`BlockTransferResponse`) names the block ids the receiver accepted and the ones it did not (`accepted`, `missing`), and carries no block content. Until this shape, the block travelled as base64 of its JSON, a third larger, so a block over about 6 MiB of JSON could not be pushed at all (the client refused the request before dialing), and the answer echoed every accepted block back. No protocol version separates the two shapes, so **a sender and a receiver on builds either side of this change cannot copy blocks to each other**: each answers the other's push with every block `missing`, which the sender counts as a refusal, and nothing is persisted. The protocol also used to answer a pull — a request to send blocks back — which nothing in production sent; it was removed, since remote reads go through the repo protocol and repair fetches through the sync protocol.

On the receiver, `BlockTransferService.handlePush` persists each pushed block into **local** storage via `IBlockReplicaStore.saveReplicatedBlock()` → `BlockStorage.saveReplica()`, which seeds metadata, advances `latest` monotonically (never downgrades on a stale push), deletes any pending record this node still holds for the landing revision's action id (Invariant P — see [repository.md](repository.md#invariant-p--a-pending-record-and-a-committed-record-never-coexist-for-one-action)), and makes the block durably servable. The monotonic no-op path (the pushed revision is one this node already holds) writes no committed record, so it owes no Invariant-P deletion — the one thing it can still write is a back-filled commit proof, described below. A block is reported `accepted` only when it was both a structurally valid block (an object whose `header` is an object) and persisted; a validation, certification or persist failure surfaces it in `missing`, and so does every block of a push whose handling threw. The sender only records a target as `succeeded` when the response does not list the block in `missing`, so a non-throwing round-trip that failed to persist is correctly counted as a failed push. That same accepted set is what the receiver reports its sender as holding, through the holder-evidence path above (§ RebalanceMonitor → **Holder evidence**), so a received replica is not pushed straight back.

**Certified push.** A pushed block is content the receiver will serve — and, because `saveReplicatedBlock` advances `latest` monotonically, content it will later *corroborate* in a read-repair vote. Accepting a push on the pusher's word alone is therefore how a peer manufactures its own corroborators. So `handlePush` requires, per block, the cohort's `BlockCommitProof` for the revision the push declares:

- The wire carries `blockProofs` alongside `blockMeta` (`BlockTransferRequest`). Producers build the two together with `sourceBlockCertification()` from a single unpinned read, so a proof is never paired with metadata for a different revision. The proof itself comes from `servableProof()` — the same accessor that decides what a peer attaches to a served repair archive — which fails closed on a missing accessor, a throwing lookup, or a stored proof whose message names a different `(blockId, rev, actionId)`.
- The receiver runs one `certifyContent()` call, which covers the signer cap, the vote signatures and thresholds, the claim matching the declared `(rev, actionId)`, and the declared digest matching the pushed bytes. A failure reports the block in `missing` (the existing failure surface, which senders already handle by falling back or retrying) and logs `push:reject-uncertified` with the `ProofFailure` reason. Thresholds come from `proofThresholds(components.superMajorityThreshold)`, threaded from the node's single resolved `consensusConfig` — the same value `assertSuperMajorityCoupling` already binds the member and coordinator to.
- Decisions are strictly **per block**: in a multi-block push the verifying block is accepted beside one that is refused.
- A block accepted on a proof **stores** that proof (`saveReplicatedBlock`'s 4th argument), so the receiver can re-prove onward what it verified instead of becoming a corroboration-only holder. This holds even when the push does **not** advance `latest`: a receiver that already holds the pushed revision back-fills the proof onto it (§ *Persistence and retention* → *Back-filling onto an already-held revision*), so a revision that landed proof-lessly — a legacy uncertified push, a corroboration-only heal — stops being corroboration-only the moment valid evidence for it arrives. The back-fill happens in `StorageRepo`, not in `saveReplica`'s monotonic guard, because it must first check the proof's declared digest against this node's *own* materialization: the proof was verified against the pushed bytes, and a diverged holder's bytes at the same `(rev, actionId)` may differ.
- **`requirePushCertificate`** (`BlockTransferServiceInit`, default `true`; set per node via the `blockTransfer` option on `createLibp2pNodeBase`) is the migration escape hatch. Pre-proof blocks can never be certified — the signatures no longer exist — so a deployment holding pre-proof data sets it `false` during migration, which restores the pre-proof acceptance path and logs `push:accept-uncertified`. The failure mode of `false` is silent acceptance of forged content. The failure mode of `true` is wider than "no new holders", because a push that a receiver refuses is a push that never *confirms*: an uncertified block stays readable while two or more holders remain, but `BlockTransferCoordinator.confirmReplicated` never counts a holder for it, so a rebalance keeps it `retained` instead of releasing it, and `RingShiftCoordinator`'s confirm phase — which requires **every** block in the shed range to reach the floor — aborts the whole shift on it (`docs/arachnode-ring-handoff.md` § Phase B). The escape hatch is therefore on the *receivers*, not on the node that cannot shed: clearing that backlog means running receivers with the flag `false` until the affected blocks have been rewritten under current code. Every `CoordinatorRepo.commit` path under current code attaches a proof — the solo-cohort short-circuit included, which self-signs a one-peer proof (see *One-peer proofs (solo cohorts)* above) instead of committing proof-lessly — so the commit-driven backlog no longer grows. What is still uncertifiable: blocks whose last write predates those changes; blocks whose commit declared no content digest for them (the retention rule above stores nothing then); and revisions this node landed through the read-driven promotion in `StorageRepo.get`, which promotes a pending the cohort committed elsewhere and holds no proof to attach — those are not permanent, since the back-fill above attaches a verified proof to an already-held revision as soon as a push carries one. Neither change migrates anything — an already proof-less revision gains no signatures retroactively, so clearing the existing backlog still means the `false` window until those blocks are rewritten. A push carrying a proof that *fails* verification is rejected regardless of the flag — that is not a legacy block, it is a bad one.
- **What the gate does and does not buy.** It ends acceptance on a peer's bare word: forged content now has to arrive under a self-consistent, fully-signed cohort record binding the exact bytes. It does **not** prove those signers are *this block's* cohort — the standing caller obligation stated under *Durable commit proof* above, unclosed until proof anchoring lands (`feat-cluster-membership-threshold-cert-anchoring`). Push is on exactly the same footing as the two repair paths here, no better and no worse.
- **Mixed versions.** An upgraded sender pushing to an un-upgraded receiver: the extra field is ignored and the push behaves as before. An un-upgraded sender pushing to an upgraded receiver: rejected under the strict default, diagnosable from `push:reject-uncertified ... reason=no-proof`.

**Dynamic d**: Under rapid churn (3+ departures in sliding window) or low cluster health (FRET estimate/clusterSize < threshold), `effectiveD` scales up, capped at `clusterSize / 2`.

**Partition suppression**: Skips spread when `PartitionDetector.detectPartition()` returns true.

Both monitors are initialized through `NetworkManagerService.initRebalanceMonitor()` / `initSpreadOnChurnMonitor()` and stopped together in `NetworkManagerService.stop()`.

### UnderReplicationDrain

The third sender, and the only one driven by a durable record rather than by topology: `UnderReplicationDrain` (`packages/db-p2p/src/repo/under-replication-drain.ts`) walks the under-replication ledger — the per-block record `CoordinatorRepo.commit` writes of which cohort members still miss a block it acknowledged below `full` — and pushes each block to the owed peers that are connected and identified, on start (the entries carried across a restart), on `connection:open` / `peer:identify` (debounced, throttled), and on a re-check timer while anything is outstanding. A confirming peer is taken off the entry; when the entry empties it is deleted and `StorageRepo.emitBlockDurabilityReached` fires the full-replication event. An embedder that delivered a block itself reports it through the node's `reportBlockHeld`, which takes the peer off the entry by the same rule and fires the same event (`recordHeldCopy` in `packages/db-p2p/src/repo/owed-copies.ts`), whether or not the drain is enabled. A later `full` commit that settles an entry fires the same event from `CoordinatorRepo`, and only one of these ever removes a given entry. Both run on the node whose ledger holds the entry, which the commit's answer names as `WriteDurability.recordedBy`, so a writer can tell whether the event will reach it. It is constructed directly in `createLibp2pNodeBase`, outside the FRET gate, because it needs only the key network and the node's own store. The rules — who is owed, the solo case that counts no attempt, the per-(block, peer) give-up cleared on reconnect, the revision guard on `satisfy` — are in [packages/db-p2p/docs/repo.md §The under-replication drain and the full-replication event](../packages/db-p2p/docs/repo.md#the-under-replication-drain-and-the-full-replication-event). The scheduling around the push — what wakes a pass, the throttle, the per-pass budget, the give-up rule and which connected peers are eligible — is `DrainScheduler` in `packages/db-p2p/src/repo/drain-scheduler.ts`, shared with the blob copy drain (`BlobCopyDrain` in `packages/db-p2p/src/blob/blob-copy-drain.ts`, which announces each blob this node owes to its cohort); the drain supplies the ledger as the entry source and the push for one entry.

**One push loop.** All three senders — `BlockTransferCoordinator`'s push and confirm, the spread loop, the drain — go through `pushBlockToPeers` in `packages/db-p2p/src/cluster/block-transfer-service.ts`: read the block unpinned, build its certification from that read, push to each peer, and read each answer the one true way (a peer holds the block only when its response does NOT list it as missing). Retry, stopping condition (`stopAfterConfirmed`) and the two per-peer deadlines are the caller's; the helper logs nothing per peer and returns a `PushBlockOutcome` the caller's own diagnostics describe.

**A push shares its connection with every other request to that peer.** Every node multiplexes its streams with yamux (`streamMuxers: [yamux()]` in `packages/db-p2p/src/libp2p-node-base.ts`), which sends as much of a stream's data as its send window allows as one frame into the connection's single outgoing queue, writes that queue first in, first out, and gives no stream priority over another. A stream's window starts at 256 KiB, the smallest yamux accepts, and grows only when the receiver drains a whole window within a few round trips, so on a slow link it stays at 256 KiB. A read, a consensus request or a FRET request sent to a peer while `pushBlockToPeers` is pushing to it can therefore wait behind up to one window per push in flight to that peer, plus whatever the relay hop holds in its own buffers. On a relayed link that wait is the link's throughput, not a fault on either machine: a report through a public relay (GitHub #39) measured about 130 KB/s, at which one window is about 2 s. `BlockTransferCoordinator` runs up to `maxConcurrency` pushes at once (4 by default), the spread loop and the drain each one more outside that limit, and nothing keeps them off one peer; the `NOTE:` at its semaphore says what to change if that ever shows up. Splitting a push into smaller messages would not help on its own, since each message's frames join the same queue.

### Blob transfer

Blob pieces move between machines on their own protocol, never through the block senders above, and the receiver always pulls; the design is [docs/blobs.md §Moving pieces between machines](blobs.md#moving-pieces-between-machines). `BlobProtocolService` in `packages/db-p2p/src/blob/blob-protocol-service.ts` answers a peer's `stat` and `get` from this node's own pieces, and `BlobProtocolClient` in `packages/db-p2p/src/blob/blob-protocol-client.ts` sends them. `BlobFetcher` in `packages/db-p2p/src/blob/blob-fetcher.ts` is the one code path that receives pieces: it checks each against its id before storing it, and its sessions share one request per piece and resume from what they stored. `NodeBlobService` in `packages/db-p2p/src/blob/node-blob-service.ts` is `node.blobs`: its reads fetch through the fetcher the pieces this node lacks, and its `stat` probe asks the blob's cohort with the client.

## Observability

Transaction metrics are instrumented with `debug` logging and optional verbose tracing:

- **Timing**: Phase-level timings (`gather`, `pend`, `commit`, `total`) with `trxId` correlation
- **Correlation IDs**: `trxId` in coordinator, `actionId` in network-transactor, `messageHash` in cluster-coordinator
- **Verbose mode**: Set `OPTIMYSTIC_VERBOSE=1` for detailed batch, peer list, and FRET candidate logging
- **Enable**: `DEBUG=optimystic:*` for standard logs, combine with `OPTIMYSTIC_VERBOSE=1` for full tracing. On React Native (no `DEBUG=`) call `enableOptimysticLogging('optimystic:*')` from `@optimystic/db-core` instead — see [debugging.md §Turning logging on](debugging.md#turning-logging-on)

## Common Pitfalls

### 1. Shallow Copy of Transforms
**Bug**: `copyTransforms()` spreads `updates` object but arrays inside are shared; the same applies to `inserts[blockId]` blocks, which `applyTransform` can mutate in place when `updates` ride along. `transformForBlockId()` deep-clones both `insert` and `updates` for this reason.
```typescript
// WRONG
{ updates: { ...transform.updates } }  // Arrays still shared!
{ insert: transform.inserts[blockId] } // Block still shared!

// CORRECT
{ updates: Object.fromEntries(
    Object.entries(transform.updates).map(([k, v]) => [k, structuredClone(v)])
)}
{ insert: structuredClone(transform.inserts[blockId]) }
```
This holds for anything outside `Tracker`. A staged-state snapshot is the one sharing that is safe (`Tracker.shareTransforms` in `packages/db-core/src/transform/tracker.ts`), because `Tracker` is the only thing that changes those values and it copies a value before its first change to one it does not own. Anything else that changes a staged value needs a deep copy.

### 2. Storage Returns References
**Bug**: In-memory storage returns stored objects directly; mutations corrupt storage.
```typescript
// WRONG
getMaterializedBlock(): return this.blocks.get(key);

// CORRECT (hand-rolled store)
getMaterializedBlock(): return structuredClone(this.blocks.get(key));
```

**Now structural for kernel-backed stores.** Every store built on the shared
`KvRawStorage` kernel (`packages/db-p2p/src/storage/kv-raw-storage.ts`) over a
`RawStoreDriver` no longer needs — and must not reintroduce — the `structuredClone`
discipline. Values cross the driver boundary encoded — a `Uint8Array`, or for a text
composition the string those bytes decode to (`ValueCodec` in
`packages/db-p2p/src/storage/raw-store-codec.ts`) — produced by `JSON`-encode and consumed by
`JSON`-decode, so every save stores an independent snapshot and every read decodes a fresh object
*by construction*. A string is immutable, so the invariant holds for text with no rule at all, more
strongly than for bytes, which a holder could write to in place (nothing does). The in-memory
driver (`memory-store-driver.ts`) stores byte references directly with no cloning. The
conformance suite (`src/testing/raw-storage-conformance.ts`) asserts clone-on-store /
clone-on-read against any driver, so a backend that shortcuts the encoded boundary is caught.
The clone rule above still applies only to a store that keeps live object references (none
do today). The optional write-through cache (`cached-store-driver.ts`) and the write group's
overlay sit inside that boundary for the same reason: each holds the encoded value, never a
decoded object, so the kernel still decodes a fresh object per read and needs no cloning above
it. The conformance suite runs against the cached compositions too, the text one included.
`StorageRepo.previewCommitDigest` relies on this: it applies a pending transform to the base it read,
changing both in place with no copy, because both were decoded for it alone.

### 3. Independent Node Storage
**Bug**: Each node has its own storage. Consensus doesn't automatically sync data.
**Fix**: Nodes must fetch missing blocks from cluster peers via `restoreCallback`.

### 4. Check-Then-Act Race in Consensus
**Bug**: Checking `executedTransactions.has()` then setting after async work.
```typescript
// WRONG
if (executed.has(hash)) return;
await doWork();  // Another call can start here!
executed.set(hash, now);

// CORRECT
if (executed.has(hash)) return;
executed.set(hash, now);  // Set IMMEDIATELY
await doWork();
```
**Two markers, two lifetimes.** The *in-memory* guard above must be set eagerly (before
any `await`) — it is the synchronous check-and-set that closes the concurrent apply-window
race. The *durable* marker (`stateStore.markExecuted`), used only for post-restart dedup,
is the opposite: it is written **after** `doWork()` (the apply loop) succeeds, and only once
the apply's own writes survive a power cut (`markExecutedOnceDurable` waits on the store's
`whenDurable()`, since a consensus apply may flush with its cohort's durability window).
Writing it eagerly would leave a stuck marker on a caught fault or a crash mid-apply, and on
redelivery `handleConsensus` would short-circuit at the async `wasTransactionExecuted`
check — silently dropping the transaction on that member forever. The window between
"apply succeeded" and "durable write landed" — the whole durability window now, not a few
writes — is safe to re-run on restart because
re-applying an already-applied consensus transaction is idempotent (the "ahead" divergence
path in `applyCommitToStorage` tolerates it as a no-op).

### 5. Latch Deadlocks
**Bug**: Latches are per-node, not distributed. Concurrent transactions on same block can deadlock.
**Symptom**: Test hangs indefinitely during concurrent writes.

### 6. Importing a Barrel That Re-exports You
**Bug**: A module imports, at runtime, an `index.ts` barrel sitting at or above it — the package
root barrel (`src/index.ts`) or its own subtree's (`src/log/index.ts` from `src/log/log.ts`).
Barrels here re-export their whole directory, so the module depends on a file that depends on the
module — Node evaluates the whole group as a cycle, and whichever module is entered first decides
which parts of the cycle are still half-built when the rest runs. The root barrel is the worst
case (every module under `src/` lands in one cycle); a subtree barrel is the same defect at
smaller radius. A *sibling* subtree's barrel (`src/blocks/index.js` from `src/btree/`) is fine —
it does not re-export the importer.
**Symptom**: `ReferenceError: Cannot access 'X' before initialization`, pointing at a
module-scope value in an apparently unrelated file, reproducing only under some entry orders
(classically: a spec that passes in the whole suite and dies when run standalone).
**Fix**: Import directly from the module that defines the symbol. Clause-level `import type` /
`export type` is exempt — under `verbatimModuleSyntax` it is erased whole and creates no runtime
edge. An *inline* `import { type X }` is not exempt; it still emits `import {} from '...'`.
**Enforced by**: `packages/db-core/test/barrel-import-cycle.spec.ts`.
NOTE: that guard only scans `db-core`. The other packages were swept and are clean as of this
writing; if one of them ever grows the pattern, lift the spec into a shared, per-package check
rather than copying it.

### 7. A Full Row Where a Key Tuple Belongs (Quereus vtab)
**Bug**: Three differently-addressed value lists reach the vtab's key-building code and look
identical to a reader — a **full row** (one cell per table column, read as `row[pkDef[i].index]`),
a **primary-key tuple** (one cell per PK column in key order, read as `tuple[i]` — this is what
`UpdateArgs.oldKeyValues` and a point lookup's seek args carry), and an **index-column tuple** (one
cell per index column, possibly a leading prefix). Passing one where another is expected produces a
*wrong but perfectly well-formed* tree key.
**Symptom**: no error anywhere — a composite-PK point lookup matches nothing; a same-key UPDATE is
reported as colliding with itself; a DELETE removes nothing. Only shows up when the PK columns are
not the table's leading columns in PK order, so it hides completely in the common single-column-PK
case.
**Fix**: the two tuple shapes are distinct nominal (branded) types in
`packages/quereus-plugin-optimystic/src/schema/key-tuples.ts`, obtainable only from their arity-checking
constructors (`RowCodec.asPrimaryKeyTuple`, `IndexManager.asIndexColumnTuple`). `Row` is deliberately
left unbranded — it crosses the engine boundary constantly — and is kept out of tuple parameters by
the tuples being `readonly` while `Row` is mutable. The constructors refuse an already-branded input,
so neither tuple kind can be laundered into the other through them. Arity checks alone are *not*
sufficient: when every table column is in the PK, the two shapes are the same length.
**Enforced by**: `packages/quereus-plugin-optimystic/test/key-tuple-types.spec.ts` (`@ts-expect-error`
assertions, checked by `yarn typecheck`) plus the runtime round-trips in
`test/oldkeyvalues-compact-shape.spec.ts`.

## Quereus SQL Dialect

Quereus is **not** SQLite. It is a distinct SQL engine aligned with [The Third Manifesto](https://www.dcs.warwick.ac.uk/~hugh/TTM/DTATRM.pdf). The most important departure: **columns default to NOT NULL** unless explicitly marked `NULL`. Use `pragma default_column_nullability = 'nullable'` for SQL-standard behavior. Other notable differences include empty primary keys for singleton tables (`PRIMARY KEY ()`), native temporal/JSON types, all-virtual-table architecture, operation-specific CHECK constraints, and no triggers. See the [quereus-plugin-optimystic README](../packages/quereus-plugin-optimystic/README.md#quereus-sql-dialect) and the [Quereus SQL Reference](https://github.com/nicktobey/quereus/blob/main/docs/sql.md) (Section 11) for the full list.

## Type Glossary

| Type | Description |
|------|-------------|
| `Transform` | Single block mutation: `{ insert?, updates?, delete? }` |
| `Transforms` | Multi-block mutations: `{ inserts, updates, deletes }` by blockId |
| `BlockOperation` | `[entity, index, deleteCount, inserted]` - splice-style op |
| `ActionId` | Unique transaction identifier (was `TrxId`) |
| `ActionRev` | `{ actionId, rev }` - revision with its transaction |
| `messageHash` | Hash of consensus message, used for deduplication |
| `ClusterRecord` | Consensus state: peers, promises, commits, message |

## Debugging Tips

### Duplicate Entries
1. Check if storage clones on get/save
2. Check if transforms are deep-cloned before sharing
3. Check `executedTransactions` race conditions

### Missing Data Across Nodes
1. Verify `restoreCallback` is configured
2. Check if header block is shared (same blockId)
3. Verify cluster fetch mechanism in `CoordinatorRepo.get()`
4. If a write-only peer "never sees" another peer's rows: this is **by design** —
   sync is pull-on-read (see *Quereus vtab read path* above). The peer must issue a
   read to converge; the read shape is irrelevant (`count(*)` pulls like any scan).
   There is no background propagation unless cohort-topic reactivity is enabled.

### Consensus Timeouts
1. Check for latch deadlocks (concurrent access to same block)
2. Verify network connectivity between peers
3. Check `staleThreshold` (2000ms default) for cleanup timing

