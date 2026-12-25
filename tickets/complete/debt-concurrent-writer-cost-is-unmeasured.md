description: We built a repeatable measurement of what it costs when several people add unrelated records to the same table at once, ran it, and wrote down the result. The review re-ran part of it, got matching figures, and toned down a few conclusions that said more than the numbers did.
architecture: docs/crdt-sync.md#migration-path
files: packages/db-p2p/src/testing/mesh-harness.ts (`MeshFailureConfig.linkOneWayMs`, `MeshFailureConfig.onNodeRequest`, `makeCrossLink`, `overLink`), packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs (the results are in its header), packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts (`commitBatchLegacy`, comment only), docs/crdt-sync.md (§Migration Path, "What contention costs")
difficulty: medium
----

# What concurrent inserts to one table cost: measured

## What was built

- **A link delay in the mesh harness.** `linkOneWayMs` delays every request between two nodes on the way out and back; `onNodeRequest` reports each one. All five paths between nodes go through `makeCrossLink`. With neither set it adds no `await`.
- **The bench**, `concurrent-insert-cost.bench.mjs`, run by hand. It checks its own round-trip counts and that no acknowledged row is lost, and exits non-zero naming the cell when a check fails.
- **The finding**, in `docs/crdt-sync.md`, and the maintainer's choice as the blocked ticket `are-set-collections-worth-building`.

## The result in short

On a link with a 300 ms round trip, an uncontended insert is 3 round trips (about 1 s) in a group of two and 6 (about 2 s) in a group of four or eight. One table takes one insert per agreement. Contention costs little well below that rate and a lot near it: at one insert per machine about every 5 s, eight machines went from a median of 2.2 to 5.2 s and 11 of 144 inserts failed. One table per writer removed that.

## Review findings

**Checked**

- *Harness paths.* Every place the harness reaches another node was read: cluster deliveries, transactor calls, consults (single and batched), archive fetches and lineage questions all go through `makeCrossLink`, and nothing else looks a node up to send to it. Every `IRepo` method is wrapped, the batch ones included. A transactor that runs on no node crosses no link, as documented.
- *Undelayed behaviour.* With neither field set, each path returns the callee's own promise. The one difference is that an unknown peer is now a rejected delivery rather than a throw when the client is made; nothing depends on it.
- *The bench's arithmetic*: the longest-chain count, attempts (fallback pends excluded), the write-phase cut-off, and the time check against the zero-delay twin. No fault found.
- *Reproducibility.* One fresh repeat of the shared cells at the 5 s pace gave 3.29 s and 2.17 attempts for four machines, and 5.75 s, 4.44 attempts and 3 of 48 failed for eight. That agrees with the published 3.32 / 2.03 and 5.19 / 4.34 / 11 of 144, within the published spread between repeats apart from the median for eight, which is 0.05 s above it. No failed row turned out to be readable.
- *The conclusions against the figures*, in the doc and in the blocked ticket.

**Found and fixed here (all minor)**

- The doc said *only* a design without an agreed order could shorten a save. Nothing measured rules out a shorter ordered protocol, and the size of the saving is an estimate. Both the doc and the blocked ticket now say so.
- The doc said failures happen because the wait grows after each loss. The coordinator skips that wait while a member holds the next slot for the writer, so it now says only that a write gives up after ten refused attempts, which is what the errors report.
- The doc and the blocked ticket did not say that the times cover saved inserts only, which flatters the contended cells. They do now.
- "Well under that rate" hid that eight machines at the 30 s pace already ask for about half of what a table can take, which is where the 22 s worst case appeared. The doc now says it.
- The `NOTE:` at `commitBatchLegacy` still called the first refused attempt fine at "about 50–100 ms", after the measurement showed about 0.9 s and its revisit condition was met. It now gives the measured cost and names `debt-an-insert-into-an-indexed-table-is-refused-once-after-another-machine-writes`; that ticket's quotation of the old text was adjusted.
- The bench's grid runner shadowed the global `process` with a local of the same name; renamed.

**Major findings:** none. No new ticket: the one real defect the bench exposed was already filed by the implement stage.

**Tripwires:** none added. The limits of the figures (no stream opening, no bandwidth, a shared machine, three repeats) are stated in the bench header.

**Tests:** none added or cut. The bench is not part of `yarn test`, and it checks itself.

## Validation

- `yarn lint`, `yarn lint:docs`, `yarn typecheck` and the plugin's build: clean.
- `db-p2p`, whole suite, split into two halves run side by side: 3983 passing, 105 pending, 0 failing.
- Dependents: `db-p2p-storage-fs` 159, `-ns` 89, `-rn` 85, `-web` 85, `reference-peer` 6 and `upgrade-check` 485 passing, 0 failing.
- The bench after the rename: two machines, both links, with and without an index; all checks passed, 3 round trips per solo insert.

**Not run**

- **The `quereus-plugin-optimystic` suite**, `two-node-write-request-count.spec.ts` included. `register.mjs` refuses it because the linked Quereus checkout has uncommitted source edits newer than its build. `tickets/.pre-existing-known.md` records this condition and says not to build that tree while it is dirty. The only change to that package's shipped code across both stages is a comment. The suite is owed once the checkout is built.
- `yarn test:integration` and `yarn check:rn`: no shipped networking code and no imports changed.
