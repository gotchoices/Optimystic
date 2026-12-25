description: We built a repeatable measurement of what it costs when several people add unrelated records to the same table at once, ran it, and wrote down the result. Check that the measurement is sound and that the written conclusions say no more than the numbers do.
architecture: docs/crdt-sync.md#migration-path
files: packages/db-p2p/src/testing/mesh-harness.ts (`MeshFailureConfig.linkOneWayMs`, `MeshFailureConfig.onNodeRequest`, `makeCrossLink`, `overLink`, `repoAsReachedBy`), packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs (new; the results are in its header), docs/crdt-sync.md (§Migration Path, "What contention costs"), tickets/blocked/are-set-collections-worth-building.md (new), tickets/backlog/debt-an-insert-into-an-indexed-table-is-refused-once-after-another-machine-writes.md (new)
difficulty: medium
----

# What concurrent inserts to one table cost: measured

## What was built

- **A link delay in the mesh harness.** `linkOneWayMs` delays every request between two nodes on the way out and back, and `onNodeRequest` reports each one with its kind and times. All five paths between nodes go through one function, `makeCrossLink`, which owns the target lookup. With neither field set it returns the callee's own promise, so existing specs see no added `await`.
- **The bench**, `concurrent-insert-cost.bench.mjs`. One process per cell and repeat. It exits non-zero and names the cell when a check on itself fails.
- **The finding** in `docs/crdt-sync.md`, and the maintainer's choice as the blocked ticket `are-set-collections-worth-building`. No set-collection ticket was promoted or closed.

## The result in short

On a link with a 300 ms round trip, an uncontended insert is 3 round trips (1 s) in a group of two and 6 (2 s) in a group of four or eight. One table takes one insert per agreement. Contention costs little below that rate and a lot near it: at one insert per machine about every 5 s, the median went from 2.2 to 5.2 s with eight machines, and 11 of 144 inserts failed after about 30 s. One table per writer removed all of that.

## What to check

- **The harness diff.** Is any path between nodes left out of `makeCrossLink`? The transactor path is the exception to "the target is only available inside the callback": `repoAsReachedBy` still receives the target node, because `wrapRepo`'s contract hands it to the spec. Every method is wrapped by `overLink` instead. A transactor that runs on no node (`buildNetworkTransactor`) crosses no link.
- **The conclusions against the figures** in the bench header, in the doc and in the blocked ticket. The recommendation (one table per writer) is marked low confidence, since it depends on how busy real tables are.

## Where this departs from the ticket

- **Two slices were added**: a 30 s pace, because 5 s per person is a busy chat, and an indexed table at 5 s. They ran the shared arm only.
- **Setup also reads each index.** Without that, a machine's first insert into an indexed table was refused once with nothing contending. The cause turned out to be real and is filed as the backlog ticket above. It has a `NOTE:` at `commitBatchLegacy` whose revisit condition is met.
- **A paced writer also waits before its first insert.** Otherwise every paced cell would open with a forced collision.
- **Requests still in flight when the last writer finishes are counted**, if they were sent before then.
- **Event-loop utilization is reported beside the delay**, because a cell that never yields to timers records no delay samples at all.
- **The default run took 99 s**, not about a minute, on a machine that was also running other work. Loading the plugin took 8 to 17 s per process there.

## Known gaps

- `two-node-write-request-count.spec.ts` was **not run**. `register.mjs` refuses it because the linked Quereus checkout has uncommitted source edits newer than its build, and building it would compile someone's unfinished work. The bench's own check found the same 3 requests per insert with two machines, with and without an index, in legacy mode only. Please run the spec once that checkout is rebuilt. The figures were measured against the existing Quereus build (6.4.0).
- The machine was shared with other runners. Delayed cells were mostly idle, but the eight-machine ones kept their event loop 48 to 68% busy when all wrote back to back, so those times include some processor cost. The zero-delay figures are the least reliable.
- Three repeats is few for the worst-case figures and the failure counts.
- The bench was changed between slices in two ways that do not affect the published cells: the index read (indexed cells were re-run after it) and the grouping of error lines.
- The breakdown of a refused attempt in the blocked ticket (0.4 s, 1.1 s, 1.0 s) comes from one traced run of one cell.

## Tests

No new spec, as the ticket asked: the bench checks itself. Both failure paths were exercised with throwaway copies, a wrong expected count and a one-second limit, and each exited 1 naming the cell.

## Commands run

- `yarn build` in `db-p2p` and `quereus-plugin-optimystic`; `yarn typecheck` from the root; `eslint` on both changed files; `yarn lint:docs`. All clean. After the last harness edit, only `db-p2p` was rebuilt and typechecked.
- In `db-p2p`, by file, all passing: `mesh-harness-restart-and-delivery-hook`, `mesh-harness-cohort-parity`, `mesh-harness-wrap-key-network`, `concurrent-two-member-writes-do-not-tear`, `superseded-own-write-is-saved`, `rival-superseded-only-by-a-writer-that-built-on-it`, and the eleven other mesh specs that use silent peers, partitions, consult counts, lineage or the delivery hook.
- The default bench, then the grid in slices: `FULL=1` with `MACHINES=2,4 LINK_MS=150 PACE_MS=0` (then again with `INDEXES=1`), `MACHINES=8 LINK_MS=150 PACE_MS=0` for each `INDEXES`, `LINK_MS=150 PACE_MS=5000` for `INDEXES=0`, `ARM=shared PACE_MS=5000 INDEXES=1 MACHINES=2,4`, `ARM=shared PACE_MS=30000 ROWS=4`, and `ARM=shared,own LINK_MS=0`. Every slice's checks passed, and no acknowledged row was lost.
