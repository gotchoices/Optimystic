description: When several people add unrelated records to the same table at the same moment, the system makes them take turns. Nobody has measured how much time that costs, and a large proposed change is only worth building if the answer is "a lot".
architecture: docs/crdt-sync.md#migration-path
files: packages/db-p2p/src/testing/mesh-harness.ts (`createMesh`, `buildNetworkTransactors`; it has no link delay today), packages/db-p2p/test/stream-open-costs-a-round-trip.spec.ts (an existing cost check over real connections), packages/db-p2p/test/bench-findcluster.mjs (the shape of a committed opt-in bench), packages/db-core/src/collection/collection.ts (`sync` and its retry), packages/db-core/src/collections/diary/diary.ts, packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts, docs/crdt-sync.md
----

# Measure what concurrent inserts to one table cost

## Why

Every collection has one log, and every commit must win the next position at its tail. Two machines inserting unrelated rows into one table therefore compete: one wins, and the other refreshes, replays its insert and tries again. The rows never conflicted; only the log position did.

`docs/crdt-sync.md` → "Migration Path" names observed contention as a reason to start on a different design, but there is no measurement. This ticket supplies it. It is the gate for the set-collection tickets, starting with `feat-set-collection-keeps-rows-without-an-order`. Background: `research/scoped-coordination.md` in the Sereus repository.

## What to measure

An opt-in bench, committed so later runs are comparable, that nothing in `yarn test` pays for. It covers:

- **Writers:** 1, 2, 4 and 8 machines, each inserting rows with keys no other machine can produce.
- **Link:** no delay, and a fixed one-way delay on every connection (150 ms is what Sereus uses).
- **Arrangement:** two arms, described next.
- **Table shape:** a bare table, and one with a secondary index, because an index is a second collection.

The two arms separate the two possible gains:

1. **Shared:** all writers insert into one collection, as today.
2. **One collection per writer:** the same rows, with each writer appending to a collection only it writes. This needs no new code. It shows what removing contention alone would be worth, while each append still pays for its agreement round.

## What to report

For each cell: time per insert as seen by the writer (median and worst), total time until every machine can read every row, attempts per successful insert, inserts that failed outright, and messages sent per insert. Use enough repeats that the spread is visible, and say how many. Keep the default run to about a minute; put the full grid behind a switch.

Also report the single-writer time in link round trips. The difference between that and one or two round trips is the most that replacing agreement with storage receipts could save.

## The decision it feeds

State the result in `docs/crdt-sync.md` in words, with the numbers kept beside the bench. Then say which case holds:

- **Contention and round trips are both small in realistic use:** recommend closing the set-collection tickets.
- **Contention dominates and there are few writers:** one collection per writer may be enough, as an application pattern.
- **Round trips dominate, or there are many writers:** set collections are worth building.

Choosing between these is the maintainer's call. This ticket does not promote the others.

## Pitfalls

- The in-process mesh has no transport, so a delay has to be added at the point where one node's request reaches another, or the bench has to use real connections. A delay on only some of the paths gives a wrong answer without any sign of it. Check the single-writer case against a count of round trips.
- Refused and retried writes must be counted, not only the successful ones.
- One laptop running eight nodes can be limited by its processor. Record the no-delay arm at every writer count so that is visible.
