description: When several people add records to the same table at once, the system makes them take turns. We have now measured what that costs, and someone has to decide whether it is enough to justify building a second kind of storage that avoids it.
architecture: docs/crdt-sync.md#migration-path
files: docs/crdt-sync.md (§Migration Path, "What contention costs"), packages/quereus-plugin-optimystic/test/concurrent-insert-cost.bench.mjs (the figures, in its header), packages/quereus-plugin-optimystic/README.md
needs: decision
question: Do the measured delays justify building storage that lets several people add records to one table without taking turns?
options:
  - A: No. Close the tickets for it, and accept the delays and failed saves measured in busy tables. → implement
  - B: Not yet. Recommend one table per writer for busy add-only tables, and keep the tickets in the backlog. → implement
  - C: Yes. Start designing the first ticket in the series; the others wait on it. → implement
recommend: B — it removed every delay and failure caused by taking turns, and needs no change to the engine.
if-nothing: The tickets stay in the backlog and busy tables keep behaving as measured. Nothing gets worse.
reversible: yes — it is documentation, and the tickets for the larger design stay where they are.
confidence: low — it turns on how often four or more people really write to one table at once, which I could not check.
checked: 2026-12-24
----

Blocked on a go/no-go decision the design leaves to the maintainer: `docs/crdt-sync.md` §Migration Path names observed contention as the reason to start, and the contention has now been observed. Unblocks when an option is picked.

# Are set collections worth building?

A **set collection** is the proposed second kind of storage, for tables whose rows are only ever added. Today each table has one log, every insert must win the next position in it, and machines that lose the position try again. A set collection has no positions, so there is nothing to lose. The series in `backlog/` is six tickets, most of them marked hard, and two of them also need work in Quereus:

- `feat-set-collection-keeps-rows-without-an-order` (first; the others depend on it)
- `feat-set-write-finishes-on-storage-receipts`
- `feat-set-read-says-how-complete-it-is`
- `feat-set-rows-are-checked-on-arrival`
- `feat-table-asks-for-set-storage-by-tag`
- `feat-views-over-set-tables-apply-arriving-rows`

## What was measured

Machines inserting unrelated rows into one SQL table over a link with a 300 ms round trip. That figure was chosen to stand for a slow connection, such as phones reaching each other through a relay; it was not measured on real phones. Seconds per insert, median / worst, over the inserts that were saved. "Alone" is one machine writing in a group of that size. "Own table" is every machine writing at once, each to a table of its own.

| each machine inserts | machines | alone | own table | one shared table | failed, shared |
|---|---|---|---|---|---|
| about every 30 s | 2 | | | 0.98 / 1.07 | 0 of 24 |
| | 4 | | | 2.01 / 5.56 | 0 of 48 |
| | 8 | | | 2.18 / 21.8 | 0 of 96 |
| about every 5 s | 2 | 0.95 / 0.99 | 0.98 / 1.28 | 0.96 / 1.99 | 0 of 36 |
| | 4 | 1.96 / 2.02 | 1.95 / 2.38 | 3.32 / 20.6 | 0 of 72 |
| | 8 | 2.17 / 2.28 | 2.15 / 2.56 | 5.19 / 35.6 | 11 of 144 |
| back to back | 2 | 1.01 / 1.08 | 0.96 / 0.98 | 2.04 / 2.22 | 0 of 36 |
| | 4 | 1.98 / 2.01 | 2.00 / 2.30 | 2.06 / 30.8 | 4 of 72 |
| | 8 | 2.02 / 2.08 | 2.34 / 3.18 | 3.39 / 35.9 | 27 of 144 |

A failed insert is an error the application receives after about 30 s; its row is not saved.

Two costs are mixed in those numbers:

- **Agreement**: 3 round trips per insert in a group of two, 6 in a group of four or eight, whether or not anyone else is writing. One table takes one insert per agreement, so with four or more machines on this link it can take about one insert every two seconds in total.
- **Taking turns**: small until the group's inserts approach that rate, then large. Eight machines each inserting about every 5 s ask for more than twice what one table can take.

**What the figures do not say.** They are a lower bound for real connections, since the bench leaves out opening streams and bandwidth. On a faster link the times shrink with the round trip. They cover inserts acknowledged by the network; an application in offline mode is told "saved locally" at once and its queue keeps retrying, which was not measured. Part of the long waits is retry policy rather than the shared log: in one traced run with four machines, each refused attempt cost about 0.4 s to be refused, 1.1 s to withdraw and 1.0 s of deliberate waiting. Better retries could turn failures into waits, but could not raise what one table can take.

## Option A: close the series

Right if no application expects four or more machines to add to one table more than about once every half minute each. Delete the six tickets, and replace the last paragraph of "What contention costs" in `docs/crdt-sync.md` with the decision and the condition for revisiting it: a real table that needs more than one insert per agreement.

## Option B: one table per writer (recommended)

An application gives each writer its own table and reads them together. With that, eight machines at the 5 s pace went from a median of 5.2 s per insert to 2.2 s, and a worst of 36 s to 2.6 s, and no insert failed. Agreement remains, so a save still takes 1 to 2 s on this link. The costs fall on the application: it has to create a table when a writer joins, and read and watch several tables as one. What those reads cost was not measured.

The work: describe the pattern and when to use it in the plugin's README and in `docs/crdt-sync.md`, and note in `feat-set-collection-keeps-rows-without-an-order` that it waits for an application this pattern does not serve, because it has too many writers or cannot accept the agreement time.

## Option C: build set collections

Right if groups with many writers are expected soon, or if 1 to 2 s per save is itself the problem. Beyond what B gives, it could, by estimate and not measurement, shorten a save from 6 round trips to 1 or 2 in groups of four or more, and from 3 to 1 or 2 in a group of two, once `feat-set-write-finishes-on-storage-receipts` is also built. It is a second storage model to maintain, and it only helps tables that never update or delete.

The work: move `feat-set-collection-keeps-rows-without-an-order` from `backlog/` to `plan/`, remove its "Promote only if" sentence, and say in `docs/crdt-sync.md` that the series has started.
