description: Add a second kind of storage for records that can only ever be added, such as messages, signatures and votes. Machines would combine what each has instead of taking turns to add, so simultaneous additions never have to be retried.
prereq: debt-concurrent-writer-cost-is-unmeasured
architecture: docs/crdt-sync.md#stage-5--tunable-per-collection
files: packages/db-core/src/collection/collection.ts (`ConvergentMerge`, `CollectionInitOptions.merge`), packages/db-core/src/collection/collection-type-registry.ts, packages/db-core/src/collections/diary/diary.ts (append-only, but still ordered), packages/db-core/src/lane/lane.ts, packages/db-core/src/transactor/, packages/db-core/src/network/lineage.ts, packages/db-p2p/src/storage/storage-repo.ts, packages/db-p2p/src/storage/raw-store-driver.ts, packages/db-p2p/src/sync/, packages/db-p2p/src/cluster/rebalance-monitor.ts, docs/crdt-sync.md, docs/partition-healing.md (§I-Confluence Classification)
difficulty: hard
tradeoffs: It is a second storage model to maintain beside the ordered log, and it only helps tables that never update or delete. If the contention measurement shows little cost in real use, one collection per writer, or nothing, is the better answer.
----

# Set collections

**Promote only if `debt-concurrent-writer-cost-is-unmeasured` shows a cost worth removing.** This is the first of a series; the others name it as a `prereq`. Background: `research/scoped-coordination.md` in the Sereus repository.

## The idea

An ordered collection gives every entry a position, so adding one means winning agreement on the next position. A **set collection** has no positions. It is a set of immutable rows. Two copies are combined by taking every row in either one, and the result is the same whatever order they arrive in. So adding a row needs no agreement, and two copies that grew apart are never in conflict.

It suits rows that are never updated or deleted and whose key no other writer can produce. Everything else stays in ordered collections. The two kinds exist side by side in one network.

## How this differs from replay mode

Backlog `feat-replay-mode-collections-merge-divergent-histories` merges histories of any kind of transaction by replaying them in clock order. There, an acknowledged transaction can later turn out to have no effect, so it needs revision renumbering, deterministic block ids and a stability horizon (`feat-stability-horizon-and-degraded-indicator`).

A set collection needs none of those, because no valid row ever displaces another. It covers fewer tables and is smaller. Neither depends on the other. Insert-only tables could use this one and leave replay mode for tables that change.

## What must hold

- **Adding is idempotent.** The same row arriving twice is one row.
- **Merging is order-free.** Any order, grouping or repetition of merges gives the same set.
- **A row is immutable.** Its identity covers its full content, so two different rows can never pass for one.
- **Copies repair themselves.** Members that should hold the same rows find and exchange the differences without asking about every row.
- **Nothing is lost when responsibility moves.** A machine taking over receives the rows before the old holder lets go.
- **A reader with a partial copy can tell that it is partial.** See `feat-set-read-says-how-complete-it-is`.

## Questions this pass must settle

1. **Where rows live.** Recommendation: divide a collection into partitions by key, each placed on a cohort as a block is today. A partition is a natural unit for repair and for completeness checks. Decide the starting count and how it grows, since choosing a new count is itself an agreed change and belongs in the collection's header, which stays an ordered write.
2. **Range reads.** Partitioning by a hash of the key spreads load but makes "rows for this chat, newest first" touch every partition. Partitioning by a leading key column keeps those reads local but can concentrate load. Recommendation: let the table's key decide, and measure both on a chat-shaped table.
3. **What travels.** Recommendation: a signed envelope holding every row one transaction adds, so a receiver can see which rows belong together. Decide how an envelope whose rows fall in several partitions is delivered.
4. **How differences are found.** A digest per partition, split until the difference is small. Set reconciliation is well-studied; choose a published method.
5. **Two rows under one primary key.** Honest writers cannot produce this if the key is generated, derived from content, or covers every column. A dishonest one can. Recommendation: keep both in storage, show one by a fixed rule (lowest content digest), and report the collision. State plainly that a colliding row arriving later can change which one is shown.
6. **Secondary indexes.** Recommendation: build them locally from the rows a machine holds rather than replicating them as collections. Say what that costs for a machine that stores no rows of its own.
7. **Growth.** Rows are never removed. Decide what truncation would need (a closed set and a snapshot) and leave it for later.
8. **How it uses the existing block store.** Decide whether rows live in the current stores under a new kind of key or in one of their own. The existing repair, rebalance and proof machinery is keyed by block and revision, which a set does not have, so list what is reused and what is not.

## Edge cases & interactions

- A machine offline for weeks returns with rows nobody else has. They merge.
- Three groups that were each cut off reconnect in any order.
- Two machines create the collection at the same time.
- A partition's cohort changes while rows are arriving.
- A machine runs out of space part way through an envelope.
- An older build meets a set collection. It must refuse clearly, not treat it as an empty ordered one.

## Tests that pay for themselves

A property test that any order, grouping and repetition of merges over random row sets gives one result. One mesh case where two sides add rows while apart and both hold everything after reconnecting.

## Output of this pass

A design document for set collections in `docs/`, linked from `docs/crdt-sync.md`, and implement tickets for the data model, storage, placement and repair.
