description: When several people add unrelated records to the same table at the same moment, the system makes them take turns. Build a repeatable measurement of how much time that costs, run it, and write down what it says, because a large proposed change is only worth building if the answer is "a lot".
architecture: docs/crdt-sync.md#migration-path
files: packages/db-p2p/src/testing/mesh-harness.ts (`MeshFailureConfig`, `createClusterClient`, `reachConsulted`, `makeFetchArchive`, `makeAskLineage`, `repoAsReachedBy`), packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs (new), packages/quereus-plugin-optimystic/test/large-value-commit-cost.bench.mjs (the shape to follow), packages/quereus-plugin-optimystic/test/mesh-node-harness.ts (how a `Database` is bound to a mesh node), packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts (the known request count), packages/db-p2p/docs/cluster.md (§Latency Considerations), docs/crdt-sync.md (§Migration Path)
difficulty: medium
----

# Measure what concurrent inserts to one table cost

Every collection has one log, and every commit must win the next position at its tail. Machines inserting unrelated rows into one table therefore compete for that position: one wins, the others refresh, replay and retry. `docs/crdt-sync.md` §Migration Path names observed contention as a reason to start a different design, but nobody has measured it. This ticket builds the bench, runs it and records the result. It gates the set-collection tickets in `backlog/`, starting with `feat-set-collection-keeps-rows-without-an-order`.

## Design

### Where it runs

At the SQL layer, over the in-process mesh, with a link delay added to the mesh. The bench is `packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs`: plain `node`, over `dist`, run by hand after `yarn build`, never by `yarn test`. SQL, because the indexed table shape needs the plugin's commit of a table and its index together. Legacy commit mode only (the default; nothing in the Sereus packages calls `configureTransactionMode`).

Real libp2p connections were considered and rejected as the main instrument. Nodes learn each other's real addresses and can dial around a delaying proxy, which is the silent error this measurement must avoid, and starting up to eight nodes per cell is slow. The price is two costs the mesh leaves out, both to be stated beside the results:

- **Stream negotiation.** A request over a real connection costs an extra round trip when no stream was prepared (`packages/db-p2p/test/stream-open-costs-a-round-trip.spec.ts`), so results are a lower bound.
- **Bandwidth and encoding.** Records cross the mesh as objects, unserialized.

### The link delay (mesh harness)

Add to `MeshFailureConfig`, so it can be switched on after setup:

```ts
/** Every request one node sends another waits this long on the way out and again on the way back, answer or error. */
linkOneWayMs?: number;
/** Observes every request one node sends another, once it has been answered or has failed. */
onNodeRequest?: (request: NodeRequest) => void;

interface NodeRequest {
	from: string; to: string;              // peer ids
	kind: 'cluster' | 'repo' | 'consult' | 'archive' | 'lineage';
	startedAt: number; endedAt: number;    // performance.now(), delays included
}
```

One function, `crossLink(from, to, kind, send)`, applies both. All five paths by which a node reaches another go through it, one kind each: cluster deliveries (`update` and `updateCarrying`; `createClusterClient` must learn the sender), a transactor's calls to another node's coordinator (`repoAsReachedBy`, every `IRepo` method including the batch ones), latest-revision consults (single and batched), archive fetches and lineage questions. Make the looked-up target node available only inside `crossLink`'s callback, so a later path cannot reach another node without it. That structure is what guards against a path that is neither delayed nor counted.

- A node reaching itself never crosses the link. Key-network lookups do not either: production answers them from the local routing table.
- With neither field set, return `send()` directly: no added `await`, so no existing spec's interleaving changes.
- The delay on the way out precedes `onClusterDelivery` and the `failingPeers`/`silentPeers` checks. The way back applies to a thrown error too.
- `consultRequests` keeps counting as it does now.

### What a cell is

`machines` (mesh size; `responsibilityK` and `clusterSize` both equal it, thresholds at production defaults), `writers`, `arm`, `linkOneWayMs`, `indexes` (0 or 1), `paceMs`.

A write costs more in a larger group whether or not anyone contends, so each group size M needs its own baseline. For M in 2, 4, 8 measure three cells:

| cell | writers | what it isolates |
|---|---|---|
| solo | 1 | the agreement cost at this group size |
| shared | M, one table | today's behaviour |
| own | M, one table each | the same load without contention |

`shared − own` is the cost of contention. `own − solo` is mostly the laptop running M nodes. The writer counts are therefore 1, 2, 4 and 8, as asked. The two arms are identical for one writer, so solo runs once.

Pace is the mean gap a writer leaves between its inserts (exponential, 0 = back to back). Back to back is the worst case and not how people use an app, and the decision asks about realistic use, so the full run also measures the bare shared, own and solo cells at a mean gap of 5 s on the delayed link.

### How a cell runs

1. Build the mesh and one `Database` per node, as `mesh-node-harness.ts` does, using each node's own transactor from `buildNetworkTransactors` with `selfFirstReads: true` (a real node reads its own replica) and `timeoutMs: 30_000` (production's undeclared transaction budget; the harness default of 5 s could fail delayed writes production would not).
2. With no delay: every machine declares every table and index, each table gets one seed row, every machine reads every table.
3. Switch the delay on, reset the counters, start the writers together. Each inserts `ROWS` rows with keys containing its own writer number.
4. Snapshot the counters when the last writer finishes, then have every machine read every table until it sees every acknowledged row.

Run each cell in its own child process, so neither JIT warm-up nor a leftover mesh favours a later cell. Delayed cells mostly wait and may run a few at once (`JOBS`, default 3). Zero-delay cells are processor-bound and must run one at a time, after the delayed ones have finished.

### What a cell reports

- Time per acknowledged insert: median and worst.
- Time from the first insert until every machine can read every acknowledged row.
- Attempts per acknowledged insert: pends sent by the writer's transactor, over acknowledged inserts. Count `pend`, and `pendMany` when it does not answer `undefined`, including those of inserts that later failed.
- Failed inserts: count, with the innermost error's name and first line.
- Requests between machines per acknowledged insert, by kind, over the write phase only.
- For solo cells, round trips per insert two ways: the largest number of non-overlapping requests inside the insert's window (greedy by end time), and median time over the measured mean request time.
- Repeats (fresh meshes) and rows behind each figure, with the spread across repeats.
- Event-loop delay (`monitorEventLoopDelay`), so a processor-bound cell is visible.

### Checks the bench makes on itself

It exits non-zero, naming the cell, when any of these fails:

- **Solo sequential round trips**, counted on the delayed link, are 3 with two machines and 6 with four or eight. These follow from the documented rounds (`packages/db-p2p/docs/cluster.md` §Latency Considerations), and the two-machine figure is pinned by `two-node-write-request-count.spec.ts`. If a figure differs, find out why before changing the expectation.
- **Solo time on the delayed link** is at least that many measured round trips, and exceeds them by less than one more round trip plus the solo zero-delay time.
- **Every acknowledged row** becomes readable on every machine within a bound. A missing one is a lost write: report it as such and file it, never as a slow result.

A failed insert whose row is nevertheless readable is reported, not fatal.

### Size and switches

The default run should take about a minute: machines 2 and 4, both links, bare table, back to back, one repeat, 4 rows per writer. `FULL=1` runs the whole grid with 3 repeats and 6 or more rows. Environment variables select a slice (`MACHINES`, `ARM`, `LINK_MS`, `INDEXES`, `PACE_MS`, `ROWS`, `REPS`, `JOBS`). Print each cell as it finishes.

Prototype timings, for sizing only (one run each on a busy 8-core machine, 6 rows per writer, 3 at 8 machines contended, 150 ms one way, the whole round trip charged before delivery):

| machines | solo median | own median | shared median / worst | attempts per insert, shared | failed, shared |
|---|---|---|---|---|---|
| 2 | 0.95 s | 1.06 s | 1.0 s / 5.0 s | 1.7 | 0 of 12 |
| 4 | 2.0 s | 2.1 s | 2.0 s / 30 s | 2.4 | 1 of 24 |
| 8 | 2.0 s | not run | 4.3 s / 35 s | 5.6 | 4 of 24 |

The contended cells took 54 s and 67 s in all, because a losing writer backs off. The median hides most of the cost, so always report the worst beside it. At 8 machines with no delay the own arm had a median of 1.6 s against 0.23 s for the shared one: eight simultaneous commits saturate one laptop, so 8-machine own cells say little about eight real machines. Do not publish these prototype figures as results.

The full grid is longer than one foreground command allows. Run it in slices that each finish within about 8 minutes, several cells at once where the rule above permits.

## Recording the result

- **Numbers** go in the bench's header comment: date, machine, Node version, commit, repeats, rows, and the two omissions above.
- **Words** go in `docs/crdt-sync.md` §Migration Path, beside "When to start": what contention costs, what agreement costs in round trips, which of the ticket's cases the numbers support, and a pointer to the bench. Follow the citation rules in `AGENTS.md`; no line numbers.
- **The cases.** Contention and round trips both small in realistic use: recommend closing the set-collection tickets. Contention dominates and writers are few: one collection per writer may be enough, as an application pattern. Round trips dominate, or writers are many: set collections are worth building. The most that storage receipts could save is the solo round trips less one or two.
- **The choice is the maintainer's.** File it as a `blocked/` ticket, `are-set-collections-worth-building`, with a `needs: decision` brief whose options are those three cases, the measured figures in its body, and your recommendation. Do not promote or close any set-collection ticket yourself. The ones concerned are `feat-set-collection-keeps-rows-without-an-order`, `feat-set-write-finishes-on-storage-receipts`, `feat-set-rows-are-checked-on-arrival` and `feat-table-asks-for-set-storage-by-tag`; check `backlog/` for others in the series.

## Edge cases & interactions

- **A path left undelayed or uncounted.** Prevented by `crossLink` owning the target lookup (inspection), and cross-checked by the round-trip checks.
- **Existing specs with no delay set.** Same call, same microtask order (inspection). Run the harness's own specs and the concurrency specs listed below.
- **Restarted node.** Its replaced instance still fails at send; the target is still looked up per request (inspection).
- **Windows timers** fire late by several milliseconds, so compute round trips from the measured request time, never from 300 ms.
- **Background consults** can start during a write and overlap it. They count as requests, reported under their own kind so they are not mistaken for the write's cost.
- **Refused and retried writes** count toward attempts and requests, and a failed insert's time is reported apart from the acknowledged ones.
- **A writer whose insert fails** goes on to its next row. It does not retry, or the failure would vanish from the figures.
- **A writer that finishes early** leaves the others less contention for their last rows. State it; do not correct for it.
- **`pendMany` answering `undefined`** falls back to one pend per collection, which would inflate the attempts of an indexed cell. Count fallbacks and print them if there are any.
- **A hung cell.** The parent kills a child after a bound and reports the cell as timed out, not omitted.

## TODO

- Add `linkOneWayMs`, `onNodeRequest` and `crossLink` to the mesh harness, and route the five paths through it
- Write the bench: one-cell child mode, the grid runner, the self-checks
- Build `db-p2p` and `quereus-plugin-optimystic`; run `yarn typecheck`
- Run `mesh-harness-restart-and-delivery-hook`, `mesh-harness-cohort-parity` and `concurrent-two-member-writes-do-not-tear` in `db-p2p`, and `two-node-write-request-count` in the plugin, by file and in parallel. No new spec: the bench checks itself
- Run the default bench, then the full grid in slices
- Record the numbers in the bench header and the finding in `docs/crdt-sync.md`; run `yarn lint:docs`
- File the `blocked/` decision ticket
