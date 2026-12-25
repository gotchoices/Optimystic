description: On machines that keep data in ordinary files, reading a piece of data that has been changed thousands of times used to try to open thousands of files, even when only one was needed. The read now looks only at what it needs; the code and its tests are written and need review.
files: packages/db-p2p-storage-fs/src/file-batch-backend.ts (`rangeRevisions`, `listRevisionNumbers`), packages/db-p2p-storage-fs/test/file-storage.spec.ts, packages/db-p2p/src/storage/block-storage.ts (`descendRevisions`, `firstPageFloor`, `materializeBlock`, `listRevisions`), packages/db-p2p/src/storage/i-block-storage.ts, packages/db-p2p/test/block-storage.spec.ts, packages/db-p2p/src/testing/raw-storage-conformance.ts, packages/db-p2p/docs/storage.md, packages/db-p2p/src/storage/cached-store-driver.ts (a `NOTE:` to judge, not edited), packages/db-p2p/src/dispute/invalidation.ts (second reader, not edited)
architecture: packages/db-p2p/docs/storage.md
difficulty: medium
repro: verified
----

# The file store opened one file per revision number on every uncached block read

## What changed

- **`BlockStorage` walks revisions downward in pages.** `descendRevisions` asks storage for one bounded range at a time, newest first, and for the next only when the consumer wants more. The first page of a read at or above the block's `latest` is `[latest, target]`; every other first page is 32 numbers. The second page is 32, and each one after spans four times the one before. `materializeBlock` and a descending `listRevisions` both use it, so `computeRevertedBlock` in `packages/db-p2p/src/dispute/invalidation.ts` gets it with no edit. An ascending `listRevisions` is passed through as before.
- **`FileBatchBackend.rangeRevisions` no longer tests every number.** A range of at most 16 numbers is still tested one by one. A wider one lists the block's `revs/` directory, keeps names that are exactly a revision number plus `.json`, sorts them numerically and reads those. `ENOENT` means no revisions; any other `readdir` error is logged and rethrown.
- No interface, driver contract or cache change. `packages/db-p2p/docs/storage.md` describes both parts, and `IBlockStorage.listRevisions` says a descending listing is paged.

## File reads during one cold `getBlock`

| stored revisions | read at | `readFile` before | `readFile` after | `readdir` after |
|---|---|---|---|---|
| only 10 | 10 | 12 | 3 | 0 |
| only 3900 | 3900 | 3902 | 3 | 0 |
| only 10 | 3900 | 3902 | 3 | 1 |
| all of 1..3900 | 3900 | not measured | 3 | 0 |
| all of 1..3900 | 3910 | not measured | 13 | 0 |
| all of 1..3900 | 5000 | not measured | 3 | 1 |
| all of 1..3900 | 3870 (a pin below latest) | not measured | 95 | 1 |

The first row's "before" is the fix stage's figure; I re-measured 3902 for the next two on the unchanged code. The "after" column is from a temporary spec, removed. In the dense rows copies are kept at revision 1, every 32nd and the latest, as the checkpoint sweep leaves them. The 95 is one page of 32 revision records, the copies looked for on the way down to 3840, and 30 transforms to replay. I am not giving times: the measurement ran beside six other processes. The outside report behind this ticket (https://risav.dev/vt, "A join at 1,000 voters") combined two changes in its 181 s to 24 s figure, so that improvement must not be claimed for this one.

## Tests, and what each verifies

- `packages/db-p2p-storage-fs/test/file-storage.spec.ts`, "FileRawStorage finds revisions without testing every number":
  - A cold read at 3900 makes at most 5 file reads, for a block whose one revision is 3900 and for one whose one revision is 10. Both made 3902 on the old code.
  - A wide range whose `readdir` fails with `EACCES` rejects. On the old code it did not.
- `packages/db-p2p/test/block-storage.spec.ts`, "BlockStorage walks revisions downward in pages":
  - A read of the latest of 1000 dense revisions loads one row, pinned at it or far above it. Against the old walk it loads 1000 and fails.
  - A read whose only copy is at revision 3, across a gap from 5 to 400, replays every transform in order, at latest and at a pin below it. This passes on the old walk too: it guards the paging, it is not a reproduction.
- `packages/db-p2p/src/testing/raw-storage-conformance.ts`: the existing ascending and descending `listRevisions` cases now hold revisions 1, 2, 4, 9, 10 and 100 and flush first, so every backend answers from its store and numeric order is checked. No case was added.

## Commands run

- `yarn build` in `packages/db-p2p` and `packages/db-p2p-storage-fs`; `yarn lint:docs`; `yarn eslint` on the six changed `.ts` files. All clean.
- By file, all passing: in `packages/db-p2p`, `block-storage`, `block-lineage`, `invalidation`, `cascade`, `block-latch`, `cached-raw-storage`, `journal-batch-backend`, `kv-raw-storage`, `shared-cache-pool`, `write-group-driver`, `storage-repo` and `mid-ddl-crash`; `file-storage` (fs), `sqlite-storage` (ns), `leveldb-storage` (rn) and `indexeddb-storage` (web); in `packages/quereus-plugin-optimystic`, `cold-apply-cost`, `index-backfill-cost` and `local-transactor-read-cache`. No budget in the specs that count storage operations was changed.
- No package's full suite was run, by the project's testing rule.

## For the reviewer

- **`db-p2p`'s specs refuse to start** until the `p2p-fret` build in the sibling checkout looks fresh. Three of its source files have newer modification times than its build, but its tree is clean and no commit has touched that source since 2026-10-31, before the 2026-12-15 build. I ran `db-p2p`'s specs with `OPTIMYSTIC_SKIP_BUILD_CHECK=1` and left that checkout alone. It is reported in `tickets/.pre-existing-error.md`. The other packages' specs ran with the check on.
- **A `NOTE:` that is now inaccurate.** `CachedStoreDriver.rangeRevisions` walks every integer of a covered range in memory, and its comment calls that fine while callers bound the top by a real `latest.rev`. A pinned read's top is the collection's revision, which can be thousands above it. That was already so, and this change makes no range wider, so I left the code and comment alone as the ticket asked. Decide whether the comment should be corrected.
- **Not covered by a test of its own:** a walk whose pages straddle revisions still held in the write group and ones already in files (the per-range merge is covered in `write-group-driver.spec.ts`); a pinned read that sees a revision record above `latest` after a lost `setLatest`, which is why the first page's top stays at the pin; and `computeRevertedBlock`'s cost, though its results are covered by `invalidation.spec.ts`.
- **Behaviour change at revision 0:** a walk from a target of 0 now yields nothing. Before, `listRevisions(0, 1)` ran ascending by accident. The ticket called for this.
- The limit of 16 rests on timings from one Windows/NTFS machine. A wrong value costs a few opens or one listing, never a wrong answer.
