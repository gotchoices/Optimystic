description: On machines that keep data in ordinary files, reading a piece of data that has been changed thousands of times tries to open thousands of files, even when only one is needed. A user reported this as a large part of why joining a big group takes minutes.
files: packages/db-p2p-storage-fs/src/file-batch-backend.ts (`rangeRevisions`), packages/db-p2p/src/storage/block-storage.ts (`materializeBlock`, which needs only the newest materialized revision at or below its target), packages/db-p2p/src/storage/batch-backend.ts (the `rangeRevisions` contract: ascending, fully drained), packages/db-p2p/src/storage/write-group-driver.ts and packages/db-p2p/src/storage/cached-store-driver.ts (both drain the whole range before yielding), packages/db-p2p/src/testing/raw-storage-conformance.ts
repro: static
----

# The file store opens one file per revision number on every uncached block read

## What happens

`BlockStorage.materializeBlock` looks for the newest stored copy of a block at or below a target revision. It calls `listRevisions(blockId, targetRev, 1)` and stops at the first revision that has a materialized copy, which is normally the first one it is given.

The stop saves nothing. `FileBatchBackend.rangeRevisions` loops over every integer from `lo` to `hi` and tries to read a file for each, and the two drivers above it drain that whole result before yielding the first row. So one uncached read of a block at revision 3,900 attempts about 3,900 file opens. The cost is the same when most of those files do not exist, which is the usual case on a machine that received the block as a copy and holds only its latest revision.

The comment on the loop says it avoids listing an unbounded directory. The directory holds at most one file per revision this machine has, so listing it is never more work than probing every number.

## Evidence

- Read in the current source (v1.36.0). Not reproduced here.
- Reported from outside (https://risav.dev/vt, "A join at 1,000 voters", 21 December 2026): a machine joining a group of 1,000 took 181 s, and the file store tried about 3,900 names per block. With a list of the versions that exist, plus a separate change that stopped bulk copying to the joiner, the join took 24 s. The report does not separate the two effects.

A count of file opens for one cold `getBlock` on a block whose only stored revision is a high number would confirm it.

## Expected

The number of file operations for a cold read depends on how many revisions this machine holds, or better, on how many it has to look at before it finds a materialized copy. It does not depend on the revision number.

Two parts, which may be one change:

- The file backend finds the revisions that exist instead of testing every number.
- A reader that wants only the newest usable revision does not pay to load all of them. This matters for a machine that really does hold thousands of revisions, on any backend. It would change the drained-range contract, so check who relies on that before choosing it over a separate "newest at or below" operation.

## Edge cases

- Revisions still held in the write group and not yet in a file must stay visible, in order.
- A revision directory that does not exist reads as no revisions. Any other directory error must surface.
- Numeric order, not file-name order.
- The cache claims coverage of the whole requested range after a drain. If a read stops early, it may only claim what it saw.
