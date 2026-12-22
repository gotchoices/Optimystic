/**
 * Package-private LevelDB driver surface.
 *
 * The storage classes (`LevelDBRawStorage`, `LevelDBKVStore`, `LevelDBPieceStore`)
 * and the identity helper (`loadOrCreateRNPeerKey`) only depend on the interfaces declared here
 * — never on `@optimystic/rn-leveldb` directly. That lets the suite run under Node mocha
 * against `classic-level`, matching the pattern `db-p2p-storage-ns` uses with
 * `node:sqlite` and `db-p2p-storage-web` uses with `fake-indexeddb`.
 *
 * Only `openOptimysticRNDb`, the user-facing constructors, and the identity
 * helper are exported from `index.ts`; the interfaces in this file are
 * internal — consumers never see them.
 *
 * Every write this package makes is a `batch().write(...)`: the surface has no
 * single `put` or `delete`, on purpose. A direct write lands unsynced in
 * LevelDB's current log file, which LevelDB closes unsynced when it switches to
 * a new one, so a later synced write does not cover it — exactly the write the
 * journal under `LevelDBRawStorage` exists to keep out of the store.
 */

/**
 * The scheme of the `StoreIdentity` every store over one `LevelDBLike` reports
 * (`identityForHandle(LEVELDB_HANDLE_SCHEME, db)`): `LevelDBJournalStore`, and so
 * `LevelDBRawStorage.getStoreIdentity`, and `LevelDBPieceStore`. One handle, one
 * identity, which is how `StorageAccount` knows the block store's byte count
 * already includes the pieces (`blockStoreCountsPieces`).
 */
export const LEVELDB_HANDLE_SCHEME = 'leveldb-handle';

/** Range options for a `LevelDBLike.iterator` scan. */
export interface LevelDBIteratorOptions {
	/** Inclusive lower bound. */
	gte?: Uint8Array;
	/** Exclusive lower bound. */
	gt?: Uint8Array;
	/** Inclusive upper bound. */
	lte?: Uint8Array;
	/** Exclusive upper bound. */
	lt?: Uint8Array;
	/** Reverse iteration order. */
	reverse?: boolean;
	/** Maximum number of entries to yield. */
	limit?: number;
	/** Skip values (return zero-length Uint8Array for value). Used by `getApproximateBytesUsed`. */
	keys?: boolean;
}

/** Range options for a `LevelDBLike.textIterator` scan: an iterator's, less `keys`, since a text scan exists to read values. */
export type LevelDBTextIteratorOptions = Omit<LevelDBIteratorOptions, 'keys'>;

/** Cursor over a `LevelDBLike` range scan, each value a `V` (bytes, or text from `textIterator`). Caller must `close()` exactly once. */
export interface LevelDBIteratorLike<V = Uint8Array> {
	/** Return the next entry, or `undefined` when the range is exhausted. */
	next(): Promise<[Uint8Array, V] | undefined>;
	/** Release any native resources held by the iterator. */
	close(): Promise<void>;
}

/** How a batch is written. */
export interface LevelDBWriteOptions {
	/**
	 * Write with LevelDB's `WriteOptions.sync`: the batch is on the disk before the write resolves.
	 * Only valid on a handle whose `canSync` is true; asking a handle that cannot is a caller bug,
	 * which the test handles that present one throw on rather than write unsynced.
	 */
	readonly sync?: boolean;
}

/** Atomic batch of `put` / `delete` operations against a single database. */
export interface LevelDBWriteBatchLike {
	put(key: Uint8Array, value: Uint8Array): this;
	delete(key: Uint8Array): this;
	/** Commit the batch atomically; unsynced unless `options.sync`. The batch is consumed either way. */
	write(options?: LevelDBWriteOptions): Promise<void>;
}

/**
 * Minimal LevelDB driver surface used by this package.
 *
 * Wraps either `@optimystic/rn-leveldb` (in production) or `classic-level` (in tests).
 * The interface is `Promise`-returning on every method so the rn-leveldb
 * adapter — which forwards to a synchronous native module — can stay
 * uniform with `classic-level`'s native async API.
 */
export interface LevelDBLike {
	/**
	 * Whether `batch().write({ sync: true })` is honoured. Fixed for the life of the handle; it is
	 * what `LevelDBRawStorage` reports its `durability` from. Both bindings can: `classic-level`, and
	 * `@optimystic/rn-leveldb` from 3.12. A handle that cannot is the tests' way to exercise the
	 * unsynced path.
	 */
	readonly canSync: boolean;
	get(key: Uint8Array): Promise<Uint8Array | undefined>;
	/**
	 * The value at `key` as the text its UTF-8 bytes decode to, decoded by the engine rather than by a
	 * JavaScript `TextDecoder`, which Hermes provides only as a slow polyfill. Defined for a value that
	 * is valid UTF-8, and undefined for any other: every block-storage and key-value value this package
	 * stores is `TextEncoder` output, while a journal record, the journal's mark, the identity key and
	 * every key are binary, so those are read with `get` and `iterator` alone. Unlike `TextDecoder`,
	 * the engine keeps a leading byte-order mark.
	 */
	getText(key: Uint8Array): Promise<string | undefined>;
	batch(): LevelDBWriteBatchLike;
	iterator(options?: LevelDBIteratorOptions): LevelDBIteratorLike;
	/** `iterator`, each value read as `getText` reads one. */
	textIterator(options?: LevelDBTextIteratorOptions): LevelDBIteratorLike<string>;
	/** Release the underlying database handle. */
	close(): Promise<void>;
}

/**
 * Drain an iterator into an array. Used by storage classes so a native
 * iterator never stays open across consumer awaits — same rationale as the
 * IndexedDB and SQLite backends.
 */
export async function drain<V>(iter: LevelDBIteratorLike<V>): Promise<Array<[Uint8Array, V]>> {
	const out: Array<[Uint8Array, V]> = [];
	try {
		while (true) {
			const entry = await iter.next();
			if (!entry) break;
			out.push(entry);
		}
	} finally {
		await iter.close();
	}
	return out;
}
