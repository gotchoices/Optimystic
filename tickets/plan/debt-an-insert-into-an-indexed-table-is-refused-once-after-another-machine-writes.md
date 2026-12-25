description: When two machines take turns adding records to a table that has an index, every save is refused once and retried, even though the two never write at the same moment. On a slow connection that nearly doubles how long each save takes.
architecture: docs/internals.md#commit-path-distributed-consensus
files: packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts (`TransactionBridge.commitBatchLegacy` and its first NOTE), packages/db-core/src/transaction/coordinator.ts (`AttemptDriver`, whose cycle can already open with a refresh), packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs
difficulty: medium
repro: verified
tradeoffs: The write always succeeds on its retry, and on a fast connection the loss is a few milliseconds. Refreshing first adds a read of each index to every commit, which costs a network request on a machine that does not store the table.
----

# An indexed insert loses its first attempt after another machine's write

## What happens

A table and each of its indexes are separate collections, committed together. An insert reads the table first, to check that its key is free, and that read brings the table up to date. Nothing reads a plain index before an insert. So after another machine has written, the inserting machine still holds the index at an older revision and asks for a revision that is already taken. The attempt is refused and cancelled, the machine catches up, and the second attempt succeeds.

Measured on an in-process mesh of two machines with a 300 ms round trip, inserting in strict turns, a second apart, so that no two inserts overlapped (six inserts each way):

| table | attempts per insert | time per insert |
|---|---|---|
| no index | 1 | 1.03 to 1.22 s |
| one index | 2 | 1.87 to 2.02 s |

With inserts at random intervals averaging 5 s, the indexed table took 1.47 attempts per insert against 1.17 for the bare one with two machines, and 2.79 against 2.03 with four (`concurrent-insert-cost.bench.mjs`, `ARM=shared PACE_MS=5000`).

## Why this is filed now

The first `NOTE:` in `commitBatchLegacy` used to record this as acceptable, at "about 50–100 ms", to be fixed by refreshing the batch's collections before committing "if contended legacy commits ever show that latency". The condition has been met, and the `NOTE:` now names this ticket: the cost is about 0.9 s on this link, because the refused pend and its cancel are consensus rounds of their own, and it does not need contention.

## Expected behaviour

An insert into an indexed table that overlaps no other write takes one attempt, whichever machine wrote last. A write that does overlap another behaves as it does today.

Only legacy commit mode, the default, was measured. Session mode commits through a `TransactionCoordinator` as well, so check whether it does the same. The offline queue's commits already open with a refresh.

If this is fixed, remove the index read from the bench's setup (`declareTables`), which exists only to keep this cost out of its figures.

## For the plan (added on promotion, 2026-12-24)

Settle the cost named under `tradeoffs` by measurement: requests per insert with and without the change, for a machine that stores the table and one that does not, with one writer and with two taking turns. An insert that no other machine preceded should not become slower on a machine that stores the table. The request budgets in `packages/quereus-plugin-optimystic/test/two-node-write-request-count.spec.ts` and `packages/db-core/test/refresh-read-cost.spec.ts` are the existing checks to hold to.
