import type {
	LevelDBIteratorLike,
	LevelDBIteratorOptions,
	LevelDBLike,
	LevelDBTextIteratorOptions,
	LevelDBWriteBatchLike,
	LevelDBWriteOptions,
} from './leveldb-like.js';

/**
 * Minimal subset of `@optimystic/rn-leveldb`'s `LevelDB` we depend on. Re-declared
 * locally so this module's *types* don't pull in the plugin's declarations
 * (the plugin is a peer dependency that may not be installed at typecheck
 * time on non-RN consumers).
 *
 * Matches the shape used by `@quereus/plugin-react-native-leveldb` so apps
 * embedding both Optimystic and Quereus can share one native module.
 */
export interface RNLevelDBNative {
	put(key: ArrayBuffer | string, value: ArrayBuffer | string): void;
	getBuf(key: ArrayBuffer | string): ArrayBuffer | null;
	/** The value decoded from UTF-8 in native code (JSI's `String::createFromUtf8`), or `null` when absent. */
	getStr(key: ArrayBuffer | string): string | null;
	delete(key: ArrayBuffer | string): void;
	close(): void;
	newIterator(): RNLevelDBIteratorNative;
	/** `options.sync` true writes the batch with LevelDB's `WriteOptions.sync`, returning once it is on the disk. */
	write(batch: RNLevelDBWriteBatchNative, options?: { sync?: boolean }): void;
}

export interface RNLevelDBWriteBatchNative {
	put(key: ArrayBuffer | string, value: ArrayBuffer | string): void;
	delete(key: ArrayBuffer | string): void;
	close(): void;
}

export interface RNLevelDBIteratorNative {
	valid(): boolean;
	seek(target: ArrayBuffer | string): RNLevelDBIteratorNative;
	seekToFirst(): RNLevelDBIteratorNative;
	seekLast(): RNLevelDBIteratorNative;
	next(): void;
	prev(): void;
	keyBuf(): ArrayBuffer;
	valueBuf(): ArrayBuffer;
	/** The current value decoded from UTF-8 in native code, as `getStr` decodes one. */
	valueStr(): string;
	close(): void;
}

/** Constructor type for `@optimystic/rn-leveldb`'s `LevelDBWriteBatch`. */
export type RNLevelDBWriteBatchCtor = new () => RNLevelDBWriteBatchNative;

/**
 * Open function shape — typically `(name, createIfMissing, errorIfExists) =>
 * new LevelDB(name, createIfMissing, errorIfExists)`. The caller controls
 * how `@optimystic/rn-leveldb` is imported so this package never directly imports it,
 * which keeps the unit tests runnable under Node.
 */
export type RNLevelDBOpenFn = (name: string, createIfMissing: boolean, errorIfExists: boolean) => RNLevelDBNative;

export const DEFAULT_DB_NAME = 'optimystic';

export interface OpenOptimysticRNDbOptions {
	/** `@optimystic/rn-leveldb`'s `LevelDB` constructor wrapped as an open function. */
	openFn: RNLevelDBOpenFn;
	/** `@optimystic/rn-leveldb`'s `LevelDBWriteBatch` constructor. */
	WriteBatch: RNLevelDBWriteBatchCtor;
	/** Database name (LevelDB directory). Default `optimystic`. */
	name?: string;
	/** Whether to create the database if it doesn't exist. Default `true`. */
	createIfMissing?: boolean;
	/** Whether to error if the database already exists. Default `false`. */
	errorIfExists?: boolean;
}

/**
 * Opens (creating if needed) the Optimystic LevelDB database used by
 * `LevelDBRawStorage`, `LevelDBKVStore`, and `loadOrCreateRNPeerKey`.
 *
 * The caller passes the `@optimystic/rn-leveldb` constructors in; this keeps the
 * native module out of the package's static import graph. Apps embedding
 * both Optimystic and Quereus can pass the same constructors to both —
 * one native module, one Podfile entry.
 */
export function openOptimysticRNDb(options: OpenOptimysticRNDbOptions): LevelDBLike {
	const native = options.openFn(
		options.name ?? DEFAULT_DB_NAME,
		options.createIfMissing ?? true,
		options.errorIfExists ?? false,
	);
	return wrapRNLevelDB(native, options.WriteBatch);
}

/**
 * Wraps an already-open `@optimystic/rn-leveldb` `LevelDB` instance to satisfy the
 * `LevelDBLike` interface. Exported for callers that already hold a handle
 * (rare — usually `openOptimysticRNDb` is the right entry point).
 */
export function wrapRNLevelDB(native: RNLevelDBNative, WriteBatch: RNLevelDBWriteBatchCtor): LevelDBLike {
	return new RNLevelDBAdapter(native, WriteBatch);
}

class RNLevelDBAdapter implements LevelDBLike {
	// NOTE: true only for `@optimystic/rn-leveldb` 3.12 and later, which the peer range requires. The
	// unscoped `rn-leveldb` 3.11 takes no sync argument and silently ignores one, so a host that passed
	// its constructors in would write unsynced while this store reports `'power-loss'`. The binding
	// offers nothing to detect that by at run time; revisit if a host has to stay on the old binding.
	readonly canSync = true;

	constructor(
		private readonly native: RNLevelDBNative,
		private readonly WriteBatch: RNLevelDBWriteBatchCtor,
	) {}

	async get(key: Uint8Array): Promise<Uint8Array | undefined> {
		const result = this.native.getBuf(toArrayBuffer(key));
		return result === null ? undefined : new Uint8Array(result);
	}

	async getText(key: Uint8Array): Promise<string | undefined> {
		return this.native.getStr(toArrayBuffer(key)) ?? undefined;
	}

	batch(): LevelDBWriteBatchLike {
		return new RNLevelDBWriteBatchAdapter(this.native, new this.WriteBatch());
	}

	iterator(options: LevelDBIteratorOptions = {}): LevelDBIteratorLike {
		return new RNLevelDBIteratorAdapter(this.native.newIterator(), options, options.keys ? noValue : bytesValue);
	}

	textIterator(options: LevelDBTextIteratorOptions = {}): LevelDBIteratorLike<string> {
		return new RNLevelDBIteratorAdapter(this.native.newIterator(), options, textValue);
	}

	async close(): Promise<void> {
		this.native.close();
	}
}

class RNLevelDBWriteBatchAdapter implements LevelDBWriteBatchLike {
	constructor(
		private readonly native: RNLevelDBNative,
		private readonly batch: RNLevelDBWriteBatchNative,
	) {}

	put(key: Uint8Array, value: Uint8Array): this {
		this.batch.put(toArrayBuffer(key), toArrayBuffer(value));
		return this;
	}

	delete(key: Uint8Array): this {
		this.batch.delete(toArrayBuffer(key));
		return this;
	}

	// NOTE: the native write is synchronous, so a synced one holds the JavaScript thread for the whole
	// disk sync, once per 256 KiB piece of a blob put. Not timed on a device; if storing blobs or
	// committing makes an app stutter, the binding needs a write that syncs off the JavaScript thread.
	async write(options?: LevelDBWriteOptions): Promise<void> {
		try {
			this.native.write(this.batch, { sync: options?.sync === true });
		} finally {
			this.batch.close();
		}
	}
}

/** How an iterator adapter reads the value at the native iterator's position. */
type ReadValue<V> = (iter: RNLevelDBIteratorNative) => V;

const bytesValue: ReadValue<Uint8Array> = iter => new Uint8Array(iter.valueBuf());
const textValue: ReadValue<string> = iter => iter.valueStr();
/** A `keys: true` scan wants only keys, so the `valueBuf` native call is skipped. */
const noValue: ReadValue<Uint8Array> = () => new Uint8Array(0);

/** One positioning and bounds walk for both value kinds; only {@link ReadValue} differs. */
class RNLevelDBIteratorAdapter<V> implements LevelDBIteratorLike<V> {
	private positioned = false;
	private yielded = 0;
	private done = false;

	constructor(
		private readonly iter: RNLevelDBIteratorNative,
		private readonly opts: LevelDBTextIteratorOptions,
		private readonly readValue: ReadValue<V>,
	) {}

	async next(): Promise<[Uint8Array, V] | undefined> {
		if (this.done) return undefined;
		if (this.opts.limit !== undefined && this.yielded >= this.opts.limit) {
			this.done = true;
			return undefined;
		}

		if (!this.positioned) {
			this.positionInitial();
			this.positioned = true;
		} else if (this.opts.reverse) {
			this.iter.prev();
		} else {
			this.iter.next();
		}

		if (!this.iter.valid()) {
			this.done = true;
			return undefined;
		}

		const key = new Uint8Array(this.iter.keyBuf());

		// Range bounds: bail out as soon as we cross.
		if (this.opts.reverse) {
			if (this.opts.gte && compareBytes(key, this.opts.gte) < 0) {
				this.done = true;
				return undefined;
			}
			if (this.opts.gt && compareBytes(key, this.opts.gt) <= 0) {
				this.done = true;
				return undefined;
			}
		} else {
			if (this.opts.lt && compareBytes(key, this.opts.lt) >= 0) {
				this.done = true;
				return undefined;
			}
			if (this.opts.lte && compareBytes(key, this.opts.lte) > 0) {
				this.done = true;
				return undefined;
			}
		}

		const value = this.readValue(this.iter);
		this.yielded++;
		return [key, value];
	}

	async close(): Promise<void> {
		this.iter.close();
	}

	private positionInitial(): void {
		if (this.opts.reverse) {
			if (this.opts.lte !== undefined) {
				this.iter.seek(toArrayBuffer(this.opts.lte));
				if (!this.iter.valid()) {
					this.iter.seekLast();
				} else {
					const key = new Uint8Array(this.iter.keyBuf());
					if (compareBytes(key, this.opts.lte) > 0) this.iter.prev();
				}
			} else if (this.opts.lt !== undefined) {
				this.iter.seek(toArrayBuffer(this.opts.lt));
				if (this.iter.valid()) {
					this.iter.prev();
				} else {
					this.iter.seekLast();
				}
			} else {
				this.iter.seekLast();
			}
		} else {
			if (this.opts.gte !== undefined) {
				this.iter.seek(toArrayBuffer(this.opts.gte));
			} else if (this.opts.gt !== undefined) {
				this.iter.seek(toArrayBuffer(this.opts.gt));
				if (this.iter.valid()) {
					const key = new Uint8Array(this.iter.keyBuf());
					if (compareBytes(key, this.opts.gt) === 0) this.iter.next();
				}
			} else {
				this.iter.seekToFirst();
			}
		}
	}
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const buffer = bytes.buffer;
	if (buffer instanceof ArrayBuffer
		&& bytes.byteOffset === 0
		&& bytes.byteLength === buffer.byteLength) {
		return buffer;
	}
	const copy = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(copy).set(bytes);
	return copy;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	const minLength = Math.min(a.length, b.length);
	for (let i = 0; i < minLength; i++) {
		const av = a[i]!;
		const bv = b[i]!;
		if (av !== bv) return av - bv;
	}
	return a.length - b.length;
}
