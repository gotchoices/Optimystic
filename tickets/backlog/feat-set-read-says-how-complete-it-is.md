description: When records can arrive in any order, a list or a count might be missing some. Let a program ask whether it is seeing everything that was confirmed as saved, and pay for that check only when it matters, such as before announcing a final total.
prereq: feat-set-write-finishes-on-storage-receipts
architecture: docs/crdt-sync.md#stage-5--tunable-per-collection
files: packages/db-core/src/transactor/, packages/db-p2p/src/repo/coordinator-repo.ts (the read path and its freshness answers), packages/db-p2p/src/sync/, packages/quereus-plugin-optimystic/src/optimystic-module.ts, docs/transactions.md, docs/correctness.md
difficulty: hard
tradeoffs: A complete read contacts several machines for every part of the table, so it is slower than today's reads. An application that only shows a list may never use it.
----

# A set read says how complete it is

## The problem

A stale copy of an ordered collection is an exact earlier state. A stale copy of a set may be missing any row, and nothing in the rows says so. `select count(*)` means "so far". That is fine for a chat screen and wrong for a final tally.

## Two reads

- **Local (the default).** Answer from the rows this machine holds. This is as fast as possible and may be missing rows.
- **Complete.** Collect from enough members of each partition that every row with a full set of receipts must be included. If a write waits for W of N members and a read asks R of them, any R above N − W is enough. The union of the answers is the result.

A complete read promises every row whose write had finished before the read began. It does not promise rows still in transit, and no read can.

## What must hold

- **The overlap argument survives a change of members.** W and R refer to the same group of machines. A read that spans a change, or finds too few members, reports that it is not complete. It must never answer quietly with less.
- **A malicious member cannot hide a row alone.** Say how many must cooperate to hide one, for given W and R.
- **The SQL layer can ask for it**, for one query, and learns whether it was met. `feat-stability-horizon-and-degraded-indicator` plans a similar choice for replay mode; use one mechanism.
- **A result can be named.** A digest of the set that was read, computed the same way everywhere, so that a later row can state exactly which rows it refers to.

That last point is what lets an application close a set. It reads completely, then writes one ordinary ordered row holding the digest. Anyone can check their own copy against it. The closing row needs no new engine feature.

## Edge cases & interactions

- One partition of several cannot reach enough members.
- A row arrives while a complete read is running.
- Joins between a set table and an ordered one, where only one side is complete.
- A machine that stores no rows and reads through others.
- A digest over a filtered part of a table, such as one election's ballots. Decide whether this needs a digest per key prefix.

## Tests that pay for themselves

A write that finished on W members is always in a complete read with the rest unreachable. A read that cannot meet R reports it. Two machines holding the same rows compute the same digest.
