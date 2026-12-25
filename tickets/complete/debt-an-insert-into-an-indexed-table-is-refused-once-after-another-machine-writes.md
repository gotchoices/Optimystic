description: When two machines took turns adding records to a table that has an index, every save was refused once and retried. A save now checks for the other machine's changes first, so it goes through the first time. The review found no defects in the code and corrected a few comments that still described the old behaviour.
architecture: docs/internals.md#commit-path-distributed-consensus
files: packages/db-core/src/transaction/coordinator.ts (`TransactionCoordinator.commit`, `refreshStaged`, `failedCommitId`, `commitAttempts`, `AttemptDriver.prepare`), packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts (comments only), packages/db-core/test/refresh-read-cost.spec.ts, packages/db-core/test/coordinator-own-action-replay.spec.ts, packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts, packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs, docs/internals.md, docs/transactions.md, docs/debugging.md
difficulty: medium
----

# A coordinator commit refreshes what it is about to write before its first attempt

## What was built

`TransactionCoordinator.commit` refreshes every collection with something staged, all at once, before its first attempt. That covers the SQL layer's legacy commit of several trees and session mode. `commitEntry` and `execute` are unchanged.

- `refreshStaged` waits for every refresh, logs all failures as `commit:opening-refresh-failed`, and throws the first in `stagedCollections()` order. Nothing has been sent at that point.
- Committing the same transaction again after a clean failure skips the refresh (`failedCommitId`), because the failed attempt may have stored its log entry and a refresh would log the actions twice.
- An indexed insert straight after the other machine's costs three cluster requests on a two-node mesh; the plan measured 13 before.
- With two machines inserting about every 5 s on a simulated 150 ms link, attempts per insert went from 1.47 to 1.14. Writers that really collide still retry. The bench header has all the figures.

## Review findings

**Checked by reading, no defect found**

- *Latches.* Each refresh takes and releases only its own collection's latch, before the commit takes any, so it cannot deadlock against another commit.
- *Rollback.* A failed opening refresh leaves the same state a failed refresh between attempts already did, and the bridge's rollback handles both. The half re-staged collection that a throwing replay can leave is the existing backlog ticket `debt-a-failed-refresh-can-leave-a-collection-half-restaged`; this change adds no new kind of state there, so nothing was filed.
- *`failedCommitId`.* It is set only when an attempt started. `TransactionSession.commit` mints a new id on each call, so the skip helps direct users of the coordinator only; a session committed twice behaves as it did before.
- *Read dependencies and the write's clock value* are fixed before the refresh, as they already were for a retry. The existing `NOTE:` at `WriteIdentity.hlc` covers a write landing after a rival with a higher clock value.
- *The two behaviour changes the implementer flagged* are acceptable: an expired transaction may report a read failure instead of the expiry, and a commit can fail on a read. Nothing is sent in either case, and a single-table commit already refreshed first.

**Did older retry tests stop testing retries?** No, in db-core. All 332 tests in the db-core specs that use the coordinator or a session were run with the opening refresh on and off, counting refresh rounds between attempts per test. Only the new "taking turns" test changed (and fails with it off, as intended), apart from a 4 versus 3 in a wall-clock deadline test. In the plugin, the two-table deterministic refusal in `concurrent-insert-refusal.spec.ts` is now met by the opening refresh by design; the refusal between attempts stays pinned in `tree-guard.spec.ts`.

**Fixed in this pass (minor, comments and docs only)**

- The comment at `stagedCollections` and the comments in `concurrent-insert-refusal.spec.ts` and `concurrent-secondary-unique-refusal.spec.ts` still said a stale write is always refused first.
- `docs/transactions.md`: reworded an unclear clause about the opening refresh, and added an unreadable collection to the failures that are not retried.
- Rewrapped three comments in `coordinator.ts` and `txn-bridge.ts`.

**Major findings:** none, so no ticket was filed.

**Tripwires:** none new. The implementer's, one read request per staged collection for a machine that does not store the table, is the `NOTE:` at `refreshStaged`.

**Tests added or cut:** none. Each of the four new tests pins a separate behaviour. Several refreshes failing at once, and an abort signal already set, are covered by reading only.

## Validation

- `yarn build`, `yarn typecheck`, `yarn lint`, `yarn lint:docs`: clean.
- Full suites: db-core 2142 passing; quereus-plugin-optimystic 1480 passing, smoke ok; upgrade-check, demo, reference-peer and the four storage packages all pass.
- db-p2p: 3982 passing, 1 failing. The failure is "lets timers run during the search and gives up when its time budget is spent" in `packages/db-p2p/test/cohort-topic/bootstrap-evidence-verifiers.spec.ts`, which counts 10 ms timer ticks within 300 ms of real time and got 2 where it needs 3. Five test processes were running at once on a busy machine; the spec then passed three times out of three on its own. It does not touch this change, and was judged a load effect rather than reported as a pre-existing failure.
- The plugin's five integration spec files over real libp2p: 8 passing. The db-p2p integration specs and `yarn check:rn` were not run: this change touches no networking code and no imports.
