description: On machines that keep data in ordinary files, reading a piece of data that had been changed thousands of times tried to open thousands of files even when only one was needed. Reads now look only at what they need.
files: packages/db-p2p-storage-fs/src/file-batch-backend.ts, packages/db-p2p-storage-fs/test/file-storage.spec.ts, packages/db-p2p/src/storage/block-storage.ts, packages/db-p2p/src/storage/i-block-storage.ts, packages/db-p2p/src/storage/cached-store-driver.ts, packages/db-p2p/src/storage/memory-store-driver.ts, packages/db-p2p/test/block-storage.spec.ts, packages/db-p2p/src/testing/raw-storage-conformance.ts, packages/db-p2p/docs/storage.md
architecture: packages/db-p2p/docs/storage.md
repro: verified
----

# The file store opened one file per revision number on every uncached block read

## What shipped

- **`BlockStorage` walks revisions downward in pages** (`descendRevisions` in `packages/db-p2p/src/storage/block-storage.ts`). It asks storage for one bounded range at a time and for the next only when it needs more. A read at or above the block's latest revision starts with the range from the read's target down to that latest, so the common read is one query. `materializeBlock` and a descending `listRevisions` both use it.
- **The file backend no longer tests every number** (`rangeRevisions` in `packages/db-p2p-storage-fs/src/file-batch-backend.ts`). A range of at most 16 numbers is tested one by one; a wider one lists the block's `revs/` directory and reads only the files that exist.
- **The in-memory cache no longer tests every number either** (`heldRevisions` in `packages/db-p2p/src/storage/cached-store-driver.ts`, added in review).

The implement stage measured a cold read of a block whose one revision is 3900 going from 3902 file reads to 3. The outside report behind this ticket (https://risav.dev/vt, "A join at 1,000 voters") combined two changes in its 181 s to 24 s figure, so that improvement must not be claimed for this one.

## Review findings

**Checked.** The implement diff, then `descendRevisions`, `firstPageFloor`, `materializeBlock` and `getBlock`; every caller of `listRevisions` and every implementation of `rangeRevisions`; the write group's merge of held and stored revisions; the cache's covered intervals; the descending reader in `packages/db-p2p/src/dispute/invalidation.ts`; the new and changed tests; and `docs/storage.md` with the storage packages' readmes.

**Fixed here (minor).**
- `CachedStoreDriver.rangeRevisions` walked every integer of a covered range. Its `NOTE:` said to change that "if a sparse or very wide range ever appears here", and one does: a read is pinned at the collection's revision, which can be thousands above the block's own. It now tests whichever is fewer, the numbers in the range or the revisions held, and the `NOTE:` is gone. Median of 300 calls for a block with 10 revisions, latest 10: pinned at 3900, 0.106 ms before and 0.007 ms after; pinned at 100,000, 1.33 ms before and 0.004 ms after. No test was added, since the answers are unchanged and the "revision coverage" cases in `packages/db-p2p/test/cached-raw-storage.spec.ts` take both branches.

**Tripwire.**
- `MemoryStoreDriver.rangeRevisions` has the same shape, at 0.5 ms for 3900 numbers and 16 ms for 100,000. Recorded as a `NOTE:` at that method with the remedy.

**Correctness: nothing found.**
- Pages are separate queries, but a commit only adds revisions above those already passed, and a revision moving from the write group to a file is in one or the other for every page, because held revisions are captured before the backend is read. So the untested case the handoff named, a walk whose pages straddle held and stored revisions, needs no test of its own.
- Keeping the first page's top at the pin rather than at `latest` is right, for the reason `firstPageFloor` gives.
- A failed directory listing is raised, not read as an empty history, and a file that vanishes between listing and opening reads as absent.

**Correction to the handoff.** It said `listRevisions(0, 1)` no longer runs ascending. That holds only for `materializeBlock`, whose walk from a target of 0 now yields nothing. The public `listRevisions(0, 1)` is still an ascending listing, as its contract says, and its one descending caller never passes 0.

**Tests.** The new tests are at the right layer and none restates the implementation, so none was cut.

**Docs.** `docs/storage.md` matches the code. Its cache section does not describe how a covered range is walked, so the cache fix needed no edit there.

**Tickets filed.** None: no finding was large enough, and the one conditional concern is the `NOTE:` above.

**Validation.** `yarn lint` and `yarn lint:docs` are clean. After the fixes, full suites were run once:

| package | passing | failing |
|---|---|---|
| db-p2p | 3983 | 0 |
| quereus-plugin-optimystic | 1479 | 0 |
| db-p2p-storage-fs | 159 | 0 |
| db-p2p-storage-ns | 89 | 0 |
| db-p2p-storage-rn | 85 | 0 |
| db-p2p-storage-web | 85 | 0 |
| upgrade-check | 485 | 0 |
| reference-peer | 6 | 0 |

The plugin's smoke script also passed. `db-p2p` and the plugin were each run as two halves by file, at the same time as the others. The build-freshness check the implement stage had to skip for `p2p-fret` passed here, so nothing was skipped. `yarn test:integration` and `yarn check:rn` were not run: the change touches no networking and adds no import.
