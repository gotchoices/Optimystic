----
description: On machines that keep data in ordinary files, reading a piece of data that has been changed thousands of times tries to open thousands of files, even when only one is needed. Make the read look only at what it needs, so its cost no longer grows with how often the data has changed.
files: packages/db-p2p-storage-fs/src/file-batch-backend.ts (`rangeRevisions`), packages/db-p2p-storage-fs/test/file-storage.spec.ts, packages/db-p2p/src/storage/block-storage.ts (`materializeBlock`, `listRevisions`), packages/db-p2p/src/storage/i-block-storage.ts (`listRevisions` comment), packages/db-p2p/test/block-storage.spec.ts, packages/db-p2p/src/testing/raw-storage-conformance.ts, packages/db-p2p/docs/storage.md, packages/db-p2p/src/dispute/invalidation.ts (second reader of the same shape; no edit expected)
architecture: packages/db-p2p/docs/storage.md
difficulty: medium
repro: verified
----

# The file store opens one file per revision number on every uncached block read

## Cause

`BlockStorage.materializeBlock` asks for `listRevisions(blockId, targetRev, 1)` and normally stops at the first row. The stop saves nothing: `CachedStoreDriver` and `WriteGroupDriver` drain the whole range before yielding, and `FileBatchBackend.rangeRevisions` tries to read a file for every integer in the range, present or not.

Two defects, both to fix here:

- **The file backend tests every number** instead of finding which revisions exist.
- **The reader asks for the whole history** when it needs the newest usable revision. On a machine that really holds thousands of revisions this loads them all, on every backend, so fixing the file backend alone leaves that case broken.

## Reproduction and measurements

Run in the fix stage on Windows, Node, NTFS, with a temporary spec (removed; its shape is below). File reads during one cold `getBlock` of a block with exactly one stored revision:

| stored revision | read at | `readFile` calls | time |
|---|---|---|---|
| 10 | 10 | 12 | 5 ms |
| 3900 | 3900 | 3902 | 1143 ms |
| 10 | 3900 | 3902 | 918 ms |

The third row is ordinary: reads are pinned at the collection's revision, which is usually above the block's own latest.

Averages of 50 calls: opening a missing file 0.24 ms; `readdir` 0.28 ms with 1 file, 0.38 ms with 100, 3.45 ms with 4000. So listing 4000 names costs about as much as 14 missing opens.

## Design

No interface, driver contract or cache change. The drain-before-yield rule stays, and each range is still fully drained; the reader asks for smaller ranges.

A separate "newest at or below" operation was rejected: it would add a member to `IRawStorage`, `RawStoreDriver`, `BatchBackend`, `JournalStore`, every backend and every test double, plus a second way for the cache and the write group's overlay to be wrong. Making the drivers yield lazily was rejected because backends depend on draining (an IndexedDB transaction closes while the consumer awaits) and because the cache claims coverage of the range it drained.

### 1. `BlockStorage`: descend in pages

When walking downward, ask storage for one page at a time, newest first, and ask for the next only when the consumer wants more. An ascending `listRevisions` is passed through as today.

```ts
/** Revisions in [to, from], newest first, one bounded storage range at a time, so a consumer that stops early never pays for the rest. */
private async *descendRevisions(from: number, to: number, firstFloor: number): AsyncIterable<ActionRev> {
	let hi = from;
	let lo = Math.max(to, firstFloor);
	let span = REVISION_PAGE;
	while (hi >= to) {
		yield* this.storage.listRevisions(this.blockId, hi, lo);
		hi = lo - 1;
		lo = Math.max(to, hi - span + 1);
		span *= REVISION_PAGE_GROWTH;
	}
}
```

- **First page of `materializeBlock`:** when `meta.latest` exists and `meta.latest.rev <= targetRev`, the first page is `[meta.latest.rev, targetRev]`. That finds the latest revision with one range query however far the pin is above it. Keep the page's top at `targetRev`, do not clamp to `latest`: after a crash that lost a `setLatest`, a revision record can stand above `latest`, and a pinned read sees it today.
- **Every other first page** (a pin below latest, no `latest` on file, or `listRevisions` called descending) is `REVISION_PAGE` revisions. Use 32, the same as `CHECKPOINT_INTERVAL`, since a dense history keeps a full copy at least that often. Make it its own constant: `checkpointInterval` is a constructor argument, and a value of 0 would stop the loop from advancing.
- **Growth:** multiply by 4 per page. A sparse history of thousands of revisions is then crossed in a handful of queries, while the rows loaded stay within a constant factor of the span looked at.
- `listRevisions(start, end)` with `start > end` uses the same helper, which also fixes `computeRevertedBlock` in `packages/db-p2p/src/dispute/invalidation.ts`; it takes the first row of `listRevisions(invalidatedRev - 1, 1)`.

Why paging is safe: the walk already interleaves awaits (`getMaterializedBlock`) with rows, so it never was one snapshot of the block; commits only add revisions above the ones already passed; and each page takes its own overlay snapshot before asking the backend, so a revision moving from the write group to a file between pages is seen in one or the other. The cache claims coverage per range drained, so it claims only the pages read.

### 2. `FileBatchBackend.rangeRevisions`: list, or probe a narrow span

- Span of at most 16 numbers (`hi - lo + 1`): probe each number as today. This keeps the common read of the latest revision at one open when the directory holds thousands of files; 16 comes from the measurement above.
- Wider: `readdir` the block's `revs/` directory, keep names that are exactly a revision number in canonical spelling plus `.json` (`/^(0|[1-9]\d*)\.json$/`), keep those in `[lo, hi]`, sort numerically, and read them in order with `readBytesIfExists(…, false)`. A file gone between listing and reading is skipped.
- `ENOENT` from `readdir` means no revisions. Every other error is logged and rethrown, as `listPendingActionIds` in the same file does.

Replace the comment on the loop; its claim that the directory is unbounded is what caused this.

## Edge cases

- Revisions held in the write group and not yet in a file stay visible, in order. The driver's merge does this per range; nothing to change.
- Numeric order, not name order (`10.json` sorts before `9.json`).
- A block whose newest revisions have no stored copy (a deletion, or a historical pin between checkpoints) must still walk down across page boundaries and gaps, and replay the transforms in the right order.
- `getBlock` with no copy anywhere must still end in `Failed to find materialized block`, after the walk reaches revision 1.
- Today `listRevisions(0, 1)` from a target of 0 is accidentally ascending. With the helper a target of 0 yields nothing, which is correct.

## Tests

Keep to these; see `tickets/rules/testing.md` for which to run.

- `packages/db-p2p-storage-fs/test/file-storage.spec.ts`, the reproduction: save one replica at revision 3900 with `BlockStorage.saveReplica` under `withBlockWriteLatch`, flush, close, reopen, touch another block so the log is open, then wrap `fs.readFile` (on the `fs.promises` singleton, restored in `finally`, as `withFailingReaddir` does for `readdir`) and count calls during `getBlock(3900)`. Expect a small constant bound. Do the same for a block at revision 10 read at 3900, which is the wide-span path.
- Same file: a wide range over `readdir` failing with `EACCES` rejects, using `withFailingReaddir`.
- `packages/db-p2p/src/testing/raw-storage-conformance.ts`: widen the existing ascending and descending `listRevisions` cases to include revisions such as 9, 10 and 100 rather than adding new cases, so numeric order is checked on every backend and the file backend's listing path is reached.
- `packages/db-p2p/test/block-storage.spec.ts`: over a long dense history, a read of the latest revision asks storage for one row, not the history; and a read whose nearest stored copy is several pages down, across a gap, returns the right content.

The specs that count storage operations (`cached-raw-storage.spec.ts` in `packages/db-p2p`; `cold-apply-cost.spec.ts`, `index-backfill-cost.spec.ts` and `local-transactor-read-cache.spec.ts` in `packages/quereus-plugin-optimystic`) are the ones a paged walk could move. Run those files. A read of the latest revision should still make one range query; if a count rises, find out why before changing a budget.

## TODO

- Add `REVISION_PAGE`, `REVISION_PAGE_GROWTH` and `descendRevisions` to `BlockStorage`; use them from `materializeBlock` and from a descending `listRevisions`.
- Say on `IBlockStorage.listRevisions` that a descending listing is read in pages, so stopping early is cheap.
- Rewrite `FileBatchBackend.rangeRevisions` as described and replace its comment.
- Add and widen the tests above; rebuild `packages/db-p2p` before running the file store's specs, since they load its `dist`.
- Update `packages/db-p2p/docs/storage.md`: how a read walks down in pages, and how the file backend finds revisions. Run `yarn lint:docs`.
- Record the file-read counts after the change in the review handoff, beside the table above. The outside report behind this ticket (https://risav.dev/vt, "A join at 1,000 voters") combined two changes in its 181 s to 24 s figure, so do not claim that improvement for this one.
