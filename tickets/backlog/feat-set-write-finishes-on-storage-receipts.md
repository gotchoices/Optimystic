description: For records that can only be added, let a save finish as soon as enough machines confirm they have stored it, instead of waiting for them to vote on its place in a sequence. This is where most of the time saved per save would come from.
prereq: feat-set-collection-keeps-rows-without-an-order
architecture: docs/crdt-sync.md#stage-5--tunable-per-collection
files: packages/db-core/src/network/durability.ts (`WriteDurability`), packages/db-core/src/transaction/coordinator.ts, packages/db-core/src/offline/, packages/db-p2p/src/repo/coordinator-repo.ts, packages/db-p2p/src/repo/under-replication-drain.ts, packages/db-p2p/src/repo/kv-under-replication-ledger.ts, packages/quereus-plugin-optimystic/src/optimystic-adapter/commit-durability.ts, packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts, docs/transactions.md
difficulty: hard
tradeoffs: It adds a second write path with its own failure cases. Without it, set collections remove the retries between writers but each save still takes as long as today.
----

# A set write finishes on storage receipts

## The idea

An ordered commit asks a cohort to agree on order, which takes several exchanges. A row in a set collection has no order to agree on, so the writer needs only two things: the row is valid, which its own checks and signature establish, and the row will survive losing a machine, which copies establish.

So the writer sends the row to the machines responsible for it. Each stores it and returns a **signed receipt** naming the row. When enough receipts are in, the write is done. In principle that is one exchange over open connections. No one votes, and no one can refuse a valid row because another arrived first.

## What must hold

- **The application chooses how many copies "saved" means**, using the durability classes a SQL commit already reports, not a second vocabulary.
- **A receipt is sent only after the row is stored** to the same standard as an acknowledged commit.
- **A write short of its receipts is not lost.** It stays on the writer, is retried, and is reported as held by fewer machines. The existing record of owed copies is the model.
- **A retry is harmless.** The same row sent twice is one row.
- **Refusals say why.** Out of space, not responsible, and invalid are different answers. A machine that cannot check a row stores it without vouching for it (`feat-set-rows-are-checked-on-arrival`).

## Transactions that touch both kinds of table

This is the main design question. A transaction may add rows to a set table and also write an ordered table. Closing a ballot is an example: many "this ballot counts" rows and one agreed "closed" row.

Rows already sent to other machines cannot be recalled, so the order matters. Recommendation:

1. Commit the ordered part first. It decides the transaction.
2. If it fails, nothing from the set part has left the machine.
3. If it succeeds, send the set rows from a durable queue on the writer until they are held.

A crash between 2 and 3 resumes from the queue. A reader can see the ordered row before the set rows arrive, so an ordered row that depends on them should name them, for instance by a digest. `docs/correctness.md` already describes multi-collection commits as atomic in intent and visible in parts; say how this fits. If the queue cannot be made durable on some platform, refuse mixed transactions there.

## Edge cases & interactions

- The writer's machine is alone. The row is stored locally and reported as such.
- The cohort changes between sending and receiving receipts.
- A machine returns a receipt and then loses power.
- The offline queue: a set row need not wait for its cohort, but the application still needs to know when others hold it.
- The writer closes the app immediately after "saved locally".
- Change notifications today are triggered by a commit. A set write must also wake watchers on other machines.

## Tests that pay for themselves

A lost machine after enough receipts does not lose the row. A failed ordered part leaves no set rows anywhere else. Extend the bench from `debt-concurrent-writer-cost-is-unmeasured` with a third arm, set collection, so the gain is measured the same way as the baseline.

## Output of this pass

Implement tickets for the receipt exchange, owed copies, the durability report, mixed transactions and the bench arm.
