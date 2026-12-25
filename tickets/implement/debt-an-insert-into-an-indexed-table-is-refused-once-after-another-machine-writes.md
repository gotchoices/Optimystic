description: When two machines take turns adding records to a table that has an index, every save is refused once and retried, even though the two never write at the same moment. Have a save check for the other machine's changes first, as saves to a table without an index already do.
architecture: docs/internals.md#commit-path-distributed-consensus
files: packages/db-core/src/transaction/coordinator.ts (`TransactionCoordinator.commit`, `commitAttempts`, `AttemptDriver`, `stagedCollections`), packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts (first `NOTE:` in `commitBatchLegacy`), packages/db-core/test/refresh-read-cost.spec.ts, packages/db-core/test/coordinator-single-stamp.spec.ts, packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts, packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs, docs/internals.md, docs/transactions.md
difficulty: medium
repro: verified
----

# A coordinator commit refreshes what it is about to write before its first attempt

## Cause (the plan ticket had this wrong)

The plan ticket said an insert's key check brings the table up to date and only the index is left behind. It does not: `Tree.get` never refreshes, so an insert refreshes neither tree. A table with no index takes one attempt because its commit is `Tree.sync`, which is `Collection.updateAndSync` and opens with a refresh. A commit of two or more trees goes through `TransactionCoordinator.commit` (`commitBatchLegacy` builds one), which sends its first attempt at whatever revisions the handles hold. A trace of refreshes over two machines taking turns showed no refresh of the table or the index before the first attempt, only of the schema catalog, and then both refreshed after the refusal.

Session mode has the same defect, and there a table with **no** index has it too, since every session commit goes through the coordinator.

## The change

`TransactionCoordinator.commit` refreshes each collection it is about to commit, all at the same time, once, before its first attempt. This is in the coordinator, not in `commitBatchLegacy`, so one change covers legacy batches and session mode. `commitEntry` already opens with a refresh and `execute` has no production caller: leave both alone.

- **Which collections:** `stagedCollections()` only. Not `registeredRefreshers()`: in session mode the registry holds every table the `Database` has opened, and each would cost a read. Nothing staged means no refresh.
- **Concurrently:** a machine that does not store the table pays one round trip however many indexes there are. One after another cost 2.2 s instead of 0.34 s with five indexes (table below).
- **Let every refresh finish before throwing** (`Promise.allSettled`), then throw the first failure in `stagedCollections()` order. A refresh still running while the caller rolls back would replay into a tracker being restored. That order also keeps the reported refusal the same one `refreshBetweenAttempts` would report.
- **Skip it when the same transaction is committed again after a failure.** Re-committing one transaction after a clean failure is supported (`coordinator-single-stamp.spec.ts`, "re-commits the same stamp after a clean commit failure"). The failed commit's last attempt may have stored its log tail, and no refresh followed it. A refresh now, with no in-flight mark and no retained attempt, would read that entry as another writer's and replay the actions into a second log entry. Marking the action first is not enough either: the retained attempt went with the first call, so the refresh would refuse the write as torn (`transforms-not-held`), where today's first attempt at the unchanged revision can finish it. So the coordinator remembers the id of the transaction whose commit last failed cleanly after an attempt had started, and does not open that id with a refresh. One field is enough: at most one stamp is open per coordinator, and a different transaction committed in between would carry the failed one's staged actions itself. Set it in `commit`'s catch when the failure is not a partial commit and `cycle.participants` is not empty (only `commitOnce` fills that set, so a commit that failed in its opening refresh still refreshes when it is tried again).
- **Where it sits in the loop:** suggested shape is an optional step on `AttemptDriver`, run once by `commitAttempts` after `budget.assertOpen()` and before the first attempt, supplied by `commit` and not by `commitEntry`. That keeps the abort check ahead of it, and keeps `opensWithRefresh` meaning what it means for `commitEntry`: a round that can find and finish the write's own entry.

A refusal thrown by the opening refresh (another writer took the key or unique value, or changed the row) leaves `commit` bare, with nothing sent. The bridge maps and rolls back the same error today when the refresh between attempts throws it, so no bridge logic changes.

## Measured cost, which settles the tradeoff

Prototyped by patching `commitAttempts` at run time in a throwaway script, since deleted. In-process mesh, 300 ms round trip, 2 machines, six inserts a second apart; single runs, so read differences under about 0.1 s as noise. "Stores" is a mesh node reading its own replica. "Does not" is a transactor that runs on no node, every call to a coordinator delayed. Median time per insert, attempts, and requests per insert.

| machine, mode, indexes | writers | now | with the refresh |
|---|---|---|---|
| stores, legacy, 1 | one | 1.05 s, 1 attempt, 3 cluster | 1.07 s, 1 attempt, 3 cluster |
| stores, legacy, 1 | two in turn | 1.89 s, 2 attempts, 13 cluster | 1.08 s, 1 attempt, 3 cluster |
| stores, session, 0 | two in turn | 1.88 s, 2 attempts, 9 cluster | 1.05 s, 1 attempt, 3 cluster |
| stores, session, 1 | two in turn | 1.92 s, 2 attempts, 13 cluster | 1.06 s, 1 attempt, 3 cluster |
| does not, legacy, 1 | one | 2.15 s, 2.0 reads | 2.43 s, 4.2 reads |
| does not, legacy, 1 | two in turn | 4.97 s, 2 attempts, 5.0 reads | 2.85 s, 1 attempt, 6.0 reads |
| does not, session, 1 | one | 2.11 s, 1.0 read | 2.39 s, 3.3 reads |
| does not, session, 1 | two in turn | 4.99 s, 2 attempts, 6.0 reads | 2.97 s, 1 attempt, 5.0 reads |

With four machines that store the table, in turn: 3.65 to 2.02 s and 60 to 18 cluster requests with one index; 4.06 to 2.24 s and 132 to 18 with five.

- **A machine that stores the table does not get slower.** The refresh is a local read: 1.0 ms with one index and 2.2 ms with five, measured with no link delay over 60 inserts, and no difference in the insert's median beyond the variation between runs. It sends no cluster request. Past the 10 s read-repair window a group of two sent 1.0 background consult per insert instead of 0.3, which the insert does not wait for; a group of four sent 3.0 either way.
- **A machine that does not store the table** pays one round trip (about 0.3 s) per insert when nobody else wrote, and saves about 2 s when somebody did. A table with no index already pays that round trip in legacy mode (2.44 s, one writer). Accepted.

A cheaper signal was looked for and there is none: nothing in a write refreshes the table, so no earlier read can say whether another machine has written.

**Not done, recorded as a tripwire.** Reading all the collections' headers and log tails in one request instead of one each cut a five-index insert by a machine that does not store the table from 11.3 reads to 4.0, with no change in time. The mesh does not model opening a stream, though, and a node keeps only one prepared per peer and protocol, so on a real link the extra concurrent reads may cost a further round trip. Put a `NOTE:` at the opening refresh: if a machine that does not store the table shows slow indexed writes, read the ends together, as `Collection.readCommittedTails` does, and hand them to each refresh.

## Edge cases & interactions

- **Another writer's entry for a contradicted key, unique value or row:** refused by the opening refresh with nothing sent; the ordinary constraint or `ConcurrentModificationError` message and a clean rollback. Covered by the existing refusal specs (`concurrent-insert-refusal`, `concurrent-secondary-unique-refusal`, `concurrent-row-change-refusal`), in both modes.
- **Several refreshes fail at once:** all settle first, then the first in staged order is thrown. By inspection.
- **Another machine commits between the opening refresh and the pend:** the attempt is refused and retried as today. The rival-at-pend cases in `transaction.spec.ts` cover it, and should pass unchanged, since their rivals fire on the pend.
- **Re-commit after a clean failure:** no opening refresh. Test, below.
- **A machine whose own copy is behind:** the refresh reads that copy, so the first attempt can still be refused, as for a table with no index. By inspection; keep that half of the bridge's `NOTE:`.
- **Collection never committed (declared here, first write):** the refresh finds no header and changes nothing. A missing block is always asked of the cohort, so the first commit of new trees waits for that once. If another machine created them first, the refresh adopts its copy, which is what makes that insert take one attempt too.
- **Latches:** each refresh takes and releases its own collection's latch, so it holds one at a time and cannot deadlock against another commit's sorted acquisition. It must finish before `commitOnce` takes the span; `Latches` is not re-entrant.
- **Replay leaves nothing staged** (a conflict filter dropped every action): `commitOnce` finds nothing and reports nothing written, as after a retry's refresh.
- **Savepoints and rollback after the refresh moved the committed revision:** `Collection.restorePending` already handles a moved boundary. The per-tree fallback sweep refreshes before its first flush in the same way.
- **Session read dependencies:** `TransactionSession.commit` collects them before calling the coordinator, so the refresh changes neither the transaction's id nor its reads. A read that had gone stale is judged exactly as it is on today's second attempt.
- **Abort signal already set:** checked before the refresh. By inspection.
- **`coordinator-latch-span.spec.ts` and `coordinator-latch-interleaving.spec.ts`** observe latches or park a commit, and may see the extra acquisitions. Adjust what they observe if so; do not loosen what they assert.

## Tests

Three, each the lowest that shows its point:

- `packages/db-core/test/refresh-read-cost.spec.ts`: two handles on each of two collections, taking turns through a `TransactionCoordinator`. The measured commit pends each collection once, and both writers' rows are there afterwards. Fails today with two rounds of pends. In the same file, a commit with nothing new costs at most one read request per staged collection and none for a registered collection with nothing staged.
- `packages/db-core/test/coordinator-single-stamp.spec.ts` (or `coordinator-own-action-replay.spec.ts`, whose doubles store a commit and report it refused): a commit whose only allowed attempt stored everything but was answered as refused, then committed again with the same transaction, leaves the action in the log once.
- `packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts`: a legacy insert into a table with one index, straight after the other machine inserted, costs the other machine three cluster requests. It costs 13 today.

## TODO

- Add the opening refresh to `TransactionCoordinator.commit` as described, with the re-commit rule and the `NOTE:`.
- Update the comments that say a commit does not open with a refresh: `AttemptDriver.opensWithRefresh`, `commit`, `commitAttempts`, `refreshRounds`.
- In `commitBatchLegacy`, replace the first `NOTE:`: drop the refused-attempt cost and this ticket's name, keep the sentence about a tree this node's own replica is behind on.
- Add the three tests.
- In `concurrent-insert-cost.bench.mjs`, remove the index read from `declareTables` and the explanation above it, then re-measure the rows it affects and update the header's figures and date, for example `FULL=1 REPS=3 MACHINES=2,4 INDEXES=1 ARM=shared PACE_MS=5000 node test/concurrent-insert-cost.bench.mjs` after `yarn build`. Check that no figure quoted in `docs/crdt-sync.md` ("What contention costs") came from a row that changed.
- Docs: in `docs/internals.md`, the sentence in the vtab read path section listing which refreshes a write pays (it names a head commit's opening refresh and a retry's), and the commit path section; in `docs/transactions.md`, the "Several trees" bullet of the legacy commit note, where a refusal can now also come from the opening refresh. Run `yarn lint:docs`.
