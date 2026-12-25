description: Phone storage now tells the operating system to put each write on the disk before calling it safe, but nobody has yet cut a real phone's power to see that saved data survives, or timed how much the extra disk work slows the app down.
architecture: docs/correctness.md#theorem-6-durability
files: packages/db-p2p-storage-rn/src/rn-opener.ts, packages/db-p2p-storage-rn/src/leveldb-piece-store.ts, packages/db-p2p-storage-rn/README.md, packages/db-p2p/docs/storage.md
difficulty: easy
needs: observation
question: On a real phone, hard-reset it after saving data and time storing a large file, then report what survived and how long it took.
if-nothing: The code works as built, and the docs keep saying the phone's power-cut behaviour is unchecked.
then: implement
checked: 2026-12-24
----
Blocked on an observation only a person with a phone can make. It unblocks when the results of the two checks below are reported, for Android, iOS or both.

# A phone keeps its writes through a power cut

React Native storage reports that a saved write survives a power cut (`durability: 'power-loss'`), because its LevelDB binding, `@optimystic/rn-leveldb` 3.12, accepts a request to sync each write to the disk. The review of `react-native-storage-syncs-once-rn-leveldb-can` read the published binding from the JavaScript call to the system call: the flag reaches LevelDB's `WriteOptions.sync`, the iOS build syncs with `F_FULLFSYNC`, and the Android build uses `fdatasync` where its toolchain reports it, else `fsync`. Nothing has run on a device.

## What to do

Use an app on `@optimystic/db-p2p-storage-rn` 1.35.0 or later with `@optimystic/rn-leveldb` 3.12.0 or later.

- **Power cut.** Write numbered rows continuously and show the last number acknowledged and when. Hard-reset the phone (a forced restart that skips the normal shutdown; killing the app is not enough). After it restarts, read the rows back. Expected: every row acknowledged more than 5 seconds before the reset is present, and the rows that survive have no gap, only a missing tail. With the phone alone, with no other machine in its group, every acknowledged row should survive.
- **Timing.** Time `node.blobs.put` of a file of several megabytes and watch whether the screen stutters. Each 256 KiB piece is one synced write, and the binding's writes hold the JavaScript thread until the disk has finished. An older phone tells more than a new one.

Report the phone model, the operating system version, the last number acknowledged and the last present, and the time per megabyte.

## What follows from the answer

- Rows survive as expected: remove "not yet checked on a phone by cutting its power" from `packages/db-p2p-storage-rn/README.md` and `packages/db-p2p/docs/storage.md` (twice there), naming the device that was checked.
- An acknowledged row outside the window is lost, or there is a gap: a defect. Record what was seen and trace which write was not synced.
- Storing a file is too slow or stutters: the remedy is named at the `NOTE:` on the batch write in `packages/db-p2p-storage-rn/src/rn-opener.ts`, a binding write that syncs off the JavaScript thread, which is a change to the binding's own repository.
