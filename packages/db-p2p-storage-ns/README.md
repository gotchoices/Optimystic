# @optimystic/db-p2p-storage-ns

SQLite-backed storage backend for Optimystic NativeScript peers (iOS and
Android, native — not React Native). Provides:

- **`SqliteRawStorage`** — the `IRawStorage` a NativeScript node uses to
  persist block metadata, revisions, pending transactions, committed
  transactions, commit proofs, and materialized blocks across app restarts.
  It is the shared `KvRawStorage` kernel over a `WriteGroupDriver` over
  `SqliteBatchBackend`: the kernel owns all JSON serialization, the driver
  holds each group of writes in memory until it is flushed, and the backend
  applies the group as one SQLite transaction over the seven tables.
- **`SqliteKVStore`** — implements `IKVStore` for the persistent transaction
  state used to recover crashed two-phase commits.
- **`loadOrCreateNSPeerKey`** — generates an Ed25519 libp2p private key on
  first run and persists it as a BLOB in the same SQLite database, giving
  the NativeScript peer a stable, restart-surviving identity.

This package targets NativeScript apps (iOS + Android via the
[`@nativescript-community/sqlite`](https://github.com/nativescript-community/sqlite)
plugin). It cannot run in plain Node, browsers, or React Native — use the
sibling adapter for each of those:

- `@optimystic/db-p2p-storage-fs` — Node filesystem
- `@optimystic/db-p2p-storage-rn` — React Native (LevelDB)
- `@optimystic/db-p2p-storage-web` — Browser (IndexedDB)

## Install

```bash
yarn add @optimystic/db-p2p-storage-ns @optimystic/db-p2p @optimystic/db-core \
         @nativescript-community/sqlite
```

`@nativescript-community/sqlite` is a peer dependency at `^4.1.0` — the host app
pins the version it needs (same approach as `@optimystic/rn-leveldb` for the RN package).
It brings `sqlite-core`, both bindings (`sqlite-napi` for NativeScript 9.1+,
`sqlite-bridge` for any version) and `sqlite-default-engine`, so NativeScript 8
needs nothing extra. This package does not use the plugin's `*Sync` methods,
which throw on the bridge.

Use the Node-free `/rn` entry point of `@optimystic/db-p2p` so the Node-only
TCP transport doesn't get bundled into the NativeScript app:

```ts
import { createLibp2pNode } from '@optimystic/db-p2p/rn';
```

## Usage

```ts
import { createLibp2pNode } from '@optimystic/db-p2p/rn';
import {
  openOptimysticNSDb,
  sqliteNodeStorage,
  loadOrCreateNSPeerKey,
} from '@optimystic/db-p2p-storage-ns';

const db = await openOptimysticNSDb();      // single shared handle
const storage = sqliteNodeStorage(db);      // all three of the node's stores over it
const privateKey = await loadOrCreateNSPeerKey(db);

const libp2p = await createLibp2pNode({
  bootstrapNodes: [/* … */],
  networkName: 'my-network',
  privateKey,
  storage,
});
```

**The location is one open database.** `sqliteNodeStorage` builds the block store
(`SqliteRawStorage`), the key-value store (`SqliteKVStore`) and the piece store
(`SqlitePieceStore`) over the handle you pass, so the three report one store
identity and the block store's byte count — the whole database file — already
measures the `pieces` table and the key-value store's rows. That is what makes the
node count its blob pieces once rather than reporting itself fuller than it is,
and its own key-value bookkeeping at all rather than leaving it unmeasured; the
factory asserts it of all three before it returns. The three classes stay
exported for a caller that needs one on its own.

The same handle is shared by every consumer. The plugin runs every call on
one native thread per database, in the order made, which orders single calls
but does not keep a sequence of calls together, and SQLite allows at most one
open transaction per connection. So the wrapper serializes every mutating
operation — `exec`, statement `run`, and whole `transaction` bodies — on a
per-connection FIFO mutex. Without it, two concurrent `transaction` bodies
would each `BEGIN` on the shared connection; the second fails, and its rollback
discards the first's still-open writes. A plain write between another body's
`BEGIN` and `COMMIT` would land inside that transaction and share its fate.
Reads (`get`/`all`) stay off the mutex: a read waits for the statements queued
ahead of it, not for a whole transaction body, so it can land between a body's
statements and see its uncommitted rows.

**The handle stays yours.** The node closes no store it was handed, so close the
storage after `stop()`; `storage.close()` never closes the handle, which you may
be sharing with `loadOrCreateNSPeerKey` or with Quereus, so close that last:

```ts
await libp2p.stop();
await storage.close();   // flushes the pieces and the kv rows, then closes the block store
await db.close();
```

`storage.close()` flushes the piece store and the key-value store — both write by
autocommit statement and have no `close`, so a flush is the whole of what closing
either would mean — and then closes the block store, which flushes what its write
group still holds, syncs it and disarms its timers. A write the block store still
holds when the handle is closed under it is lost, and a timer it still has armed
would fire on a closed connection.

## Persistence model

The package opens a single SQLite database (`optimystic.sqlite` by default; a
bare name goes in the app's databases folder on Android and its documents folder
on iOS, and a full path is used as given) with ten tables. On Android the
engine is the SQLite the plugin bundles; on iOS it is the process's. The seven
block-storage tables keep their original columns and keys, but their value
columns are **BLOB**: `SqliteBatchBackend` binds/reads the kernel's raw
`Uint8Array` bytes and the shared `KvRawStorage` kernel owns the JSON/UTF-8
codec. SQLite stores a `Uint8Array` as a BLOB and returns it as a `Uint8Array`,
so bytes round-trip exactly (a TEXT column would risk UTF-8-coercing non-ASCII
JSON bytes). The "Decoded" column is the logical type the kernel decodes back
into; keys stay TEXT/INTEGER.

| Table             | Key                              | Stored value | Decoded (logical) type |
|-------------------|----------------------------------|--------------|------------------------|
| `metadata`        | `block_id`                       | `BLOB`       | `BlockMetadata`        |
| `revisions`       | `(block_id, rev)`                | `BLOB` (`action_id` col) | `ActionId`     |
| `pending`         | `(block_id, action_id)`          | `BLOB`       | `Transform`            |
| `transactions`    | `(block_id, action_id)`          | `BLOB`       | `Transform`            |
| `proofs`          | `(block_id, rev)`                | `BLOB`       | `StoredProofEntry`: a reference to a `commit_proofs` row (a whole `BlockCommitProof` when an earlier build wrote it) |
| `commit_proofs`   | `message_hash`                   | `BLOB`       | `BlockCommitProof`     |
| `materialized`    | `(block_id, action_id)`          | `BLOB`       | `IBlock`               |
| `kv`              | `key`                            | `s_val` (TEXT) or `b_val` (BLOB) | — (not kernel-backed) |
| `pieces`          | `id` (the piece id)              | `bytes` (BLOB), the piece's exact bytes | — (not kernel-backed; written by `SqlitePieceStore`) |
| `durability_mark` | `id` (always 1)                  | `n` (INTEGER), a counter nothing reads | — (the row a sync commits when it has nothing else to write) |

Pragmas: `journal_mode = WAL`, `synchronous = NORMAL`, `foreign_keys = OFF`.
Schema is versioned via `PRAGMA user_version`.

`listRevisions` and `listPendingTransactions` issue bounded
`SELECT … ORDER BY` queries — never `SELECT * FROM <table>` + JS filter —
so list latency stays bounded as the tables grow.
`promotePendingTransaction` records two entries of one write group — the
committed row's insert and the pending row's delete — applied in that group's
transaction, so the move is atomic across crashes.

`pieces` holds blob pieces outside the block store's write group: each put is
one autocommit `INSERT … ON CONFLICT(id) DO NOTHING`, a zero-length piece is
written as `zeroblob(0)`, and `list()` reads the ids in keyset pages of 1000. A
database created before the table existed gains it, empty, on its next open.

`getApproximateBytesUsed()` returns `page_count × page_size` from PRAGMAs.
This is the SQLite database-file footprint; it is **not** a per-block figure.
That's adequate for `StorageAccount` — which uses the value as the node's
measured use, an advisory ring-selection input.

There is **no free-space figure**: this package is handed an already-open
database, not a path, and NativeScript offers no free-space call reachable from a
database handle, so `getApproximateBytesFree` is omitted entirely rather than
stubbed at 0 — 0 would read as "full". A host that knows the device's figure
supplies it to the node itself.

## Durability

`SqliteRawStorage` reports `durability: 'power-loss'`. A write resolves into
memory and is served from there; `flush()` applies every write made since the
last flush as **one SQLite transaction**, so a group lands whole or not at all.
In write-ahead-log mode a commit appends the group's frames to one append-only
log file, each frame checksummed over the frames before it, and recovery stops
at the first bad frame, so what a power cut leaves is a prefix of the committed
groups, in order. Under `synchronous = NORMAL` a commit does not wait for the
disk; a commit under `FULL` syncs the log, and with it every earlier commit on
the database. So:

- a strict `flush()` (no `withinMs`, or 0) commits the group under `FULL` and
  resolves once it is on disk;
- a relaxed `flush({ withinMs })` — what a node uses for a write its cohort
  also holds, see [storage.md §How long a write may wait for its sync](../db-p2p/docs/storage.md#how-long-a-write-may-wait-for-its-sync) —
  commits under `NORMAL` and resolves at once; one `FULL` commit by the earliest
  deadline, or a strict flush before then, syncs every group committed since the
  last sync. `whenDurable()` resolves once the groups flushed so far are synced.

What a crash loses:

| Crash | Lost |
|---|---|
| the app's process | a group not yet flushed, still in memory; nothing a flush has resolved for |
| a power cut or operating-system crash | at most the groups still inside their window, always the most recent ones, each whole; nothing a strict flush has resolved for, and nothing once the window has passed |

`SqliteDb.transaction(fn, { synced: true })` is the primitive: inside the
connection mutex slot it sets `PRAGMA synchronous = FULL`, runs
`BEGIN IMMEDIATE … COMMIT`, and restores `NORMAL` afterwards, after a rollback
too. `syncSqliteDb(db)` is a synced transaction that bumps the one-row
`durability_mark` table, so a sync with no rows of its own still has a frame to
commit; `SqliteKVStore.flush()` runs it when the store wrote since its last
flush, and `loadOrCreateNSPeerKey` runs it after writing a newly generated key,
so a power cut right after first start cannot give the node a different
identity next time. `SqlitePieceStore` reports `'power-loss'` too: it writes by
autocommit statements and flushes as `SqliteKVStore` does.

A failed commit or sync latches the storage: every later write, flush and
`whenDurable()` rejects with `StoreFailedError` until the app reopens the store
(rule 5 of the flush contract,
[storage.md §6](../db-p2p/docs/storage.md#6-a-write-survives-a-crash-once-a-flush-called-after-it-has-resolved)).

## Identity

`loadOrCreateNSPeerKey(db, keyName?)` writes the libp2p private key as raw
protobuf bytes (`Uint8Array`) into the `kv` table's `b_val` column under
`keyName` (default `peer-private-key`), synced before it returns. SQLite stores
BLOBs natively — no base64 round-trip. To rotate the identity, delete that one
row:

```ts
await db.prepare('DELETE FROM kv WHERE key = ?').run('peer-private-key');
```

To wipe the entire backing store (debugging / dev reset), delete the
underlying SQLite file.

## Tests

`yarn test` runs the spec suite through the production wrapper, its mutex and
its transaction protocol, over a stand-in for the plugin built on Node's built-in
`node:sqlite` (Node 22+ — default-enabled on Node 23+;
`packages/db-p2p-storage-ns/test/node-sqlite-driver.ts`). As on the plugin's
native thread, every call of the stand-in resolves later, strictly in the order
made, so other callers run between a transaction body's statements. The suite
never imports `@nativescript-community/sqlite`, so the plugin's native bindings
don't need to be installed to run tests, and it says nothing about how the plugin
behaves on a device. No test cuts the power: that a committed group survives one
rests on SQLite's write-ahead log, as stated above.

## What has run on a device

Nothing in this repository runs NativeScript on a device. The evidence for this
package on the plugin is one reporter's run (GitHub #38): this package at 1.20.1,
unmodified, with the plugin forced to 4.1.0, on a Galaxy S7 with Android 8.0 and
NativeScript 8.9, so the plugin's JNI bridge.

| Check | Result |
|---|---|
| Opens through `openOptimysticNSDb` | works, `journal_mode` = `wal`, SQLite 3.50.1 (bundled by the plugin) |
| `ON CONFLICT … DO UPDATE` | works |
| `SqliteRawStorage` save, `flush()`, read back | works |
| Write, then `am force-stop` within milliseconds of the commit resolving | 10 of 10 marker rows survived 5 kills: one autocommit row and one `synced: true` row per cycle |
| 2,003 point reads interleaved with a 2,000-row transaction | no errors; the reads see the transaction's uncommitted rows |
| App boot on databases written by 3.5.9 | opened and ran |

Not run by anyone yet: a long session with real network traffic; iOS; the
Node-API binding NativeScript 9.1+ selects; a power cut (a force-stop kills the
process only); `SqlitePieceStore` at all — a 1 MiB piece read back over the JNI
bridge, a zero-length piece read back (`get` reads a NULL as one), and how the plugin
binds a typed array that is a view into a larger buffer (`put` copies such a
view first).
