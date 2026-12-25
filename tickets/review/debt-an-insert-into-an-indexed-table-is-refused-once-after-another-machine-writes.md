description: When two machines took turns adding records to a table that has an index, every save was refused once and retried. A save now checks for the other machine's changes first, so it goes through the first time.
architecture: docs/internals.md#commit-path-distributed-consensus
files: packages/db-core/src/transaction/coordinator.ts (`TransactionCoordinator.commit`, `refreshStaged`, `failedCommitId`, `commitAttempts`, `AttemptDriver.prepare`), packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts (comments only), packages/db-core/test/refresh-read-cost.spec.ts, packages/db-core/test/coordinator-own-action-replay.spec.ts, packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts, packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs, docs/internals.md, docs/transactions.md, docs/debugging.md
difficulty: medium
----

# A coordinator commit refreshes what it is about to write before its first attempt

## What changed

`TransactionCoordinator.commit` refreshes every collection with something staged, all at once, before its first attempt. It covers the SQL layer's legacy commit of several trees and session mode, where a table with no index had the same defect. `commitEntry` and `execute` are unchanged.

- `AttemptDriver.prepare` is an optional step that `commitAttempts` runs once, after the abort check and before the first attempt. Only `commit` supplies it, as `refreshStaged()`.
- `refreshStaged` waits for every refresh to finish, then throws the first failure in `stagedCollections()` order. It logs all of them as `commit:opening-refresh-failed`, so a second failure is not lost. That log line is not in the plan; it is listed in `docs/debugging.md`.
- `failedCommitId` holds the id of the transaction whose commit last failed cleanly after an attempt had started. Committing that transaction again skips the refresh, because the failed attempt may have stored its log entry and a refresh would replay the actions into a second one.
- The `NOTE:` at `refreshStaged` records the tripwire: one read request per collection, and what to do if a machine that does not store the table shows slow indexed writes.
- `txn-bridge.ts` has comment changes only.

## Tests added, and what each verifies

- `refresh-read-cost.spec.ts`, "machines taking turns on a table and its index are never refused": the commit after the other machine's pends each collection once, and every row is there. Fails with 4 pends instead of 2 when the refresh is removed.
- `refresh-read-cost.spec.ts`, "costs one request per staged collection when nothing is new…": at most two reads for two staged collections, and none for a registered one with nothing staged.
- `coordinator-own-action-replay.spec.ts`, "committing the same transaction again after a refusal that had landed logs the action once": fails with the action logged twice when the skip is removed.
- `two-node-write-request-count.spec.ts`, "…with an index costs three straight after the other machine inserted": three cluster requests. The plan measured 13 before the change.

## Commands run

- `yarn build` in `db-core` and `quereus-plugin-optimystic`; `yarn typecheck` and `yarn lint:docs` from the root.
- `db-core`, by file: the three specs above, every `coordinator*.spec.ts` (the two latch specs needed no change), `transaction`, `transaction-expired`, `transaction-metrics`, `refresh-below-floor`, `collection-segments`, `offline-queue`, `superseded-own-entry`, `own-entry-completes-the-action`, `retry-resends-identical-transforms`, `two-handle-collection-fork`, `lane*`.
- `quereus-plugin-optimystic`, by file: the refusal, two-node, session, legacy, committed-read and offline specs, and the other specs that create an index, use a coordinator or a materialized view.
- `db-p2p`: `client-tx-signature` and `mesh-client-signature-enforcement`.
- All passed. The full suites, `test:integration` and `check:rn` were not run.

## Measured

The one-index rows of `concurrent-insert-cost.bench.mjs` were measured again, three repeats, after removing the index read its setup needed to hide this defect. Its header has all the figures.

- Two machines inserting about every 5 s: attempts per insert 1.47 to 1.14, median 1.03 to 1.00 s. Four machines: 2.79 to 2.39 attempts, median 3.59 to 3.35 s, with repeats from 2.1 to 3.4 s.
- Back to back, attempts fell a little (1.92 to 1.72, 2.42 to 2.22, 5.43 to 5.11) and the medians did not improve. Those writers really do collide, which this change does not address.
- The old and new figures come from different sessions, and the machine was slower in the new one. To rule the refresh out as the cause, a lone writer's insert with four machines and no link delay was run alternately with and without it, three times each: 0.081 to 0.085 s with, 0.084 to 0.085 s without.
- No figure in `docs/crdt-sync.md` ("What contention costs") came from a one-index row, so that section is unchanged.

## Worth a reviewer's attention

- **An expired transaction now refreshes before it is refused.** The expiry check is in `commitOnce`, after the refresh, so if the refresh fails first, that failure is what the caller sees.
- **A commit can now fail on a read.** If a staged collection cannot be read, `commit` throws that read error with nothing sent, where it used to fail at the pend. A table with no index already behaved this way in legacy mode.
- **Covered by reading only, as the plan allowed:** several refreshes failing at once, an abort signal already set, and a machine whose own copy is behind (that first attempt can still be refused).
- The cost for a machine that does not store the table, about one round trip per insert when nobody else wrote, is the plan's measurement and was not repeated.
