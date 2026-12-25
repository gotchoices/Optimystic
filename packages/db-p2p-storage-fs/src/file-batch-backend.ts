import { promises as fs } from 'fs';
import * as path from 'path';
import { isValidActionId, type BlockId, type ActionId } from '@optimystic/db-core';
import { NODE_KV_NAMESPACES, type BatchBackend, type BatchEntry, type CommittedBatch, type SinkCommitOptions, type StoreDurability, type StoreIdentity, type StoreKey } from '@optimystic/db-p2p';
import { createLogger } from './logger.js';
import { FileWriteLog, assertFileWriteLogOptions, fileStoreIdentity, readFileIfExists, type FileWriteLogOptions, type WriteLogEntry } from './file-write-log.js';
import { PIECE_DIRECTORY } from './file-piece-store.js';

const log = createLogger('storage:file');

// Built on first use rather than at module load, like every other `TextDecoder` in library source
// (see NO_MODULE_SCOPE_TEXT_DECODER in eslint.config.js). Harmless on Node; kept uniform so the lint
// rule needs no per-package exemption.
let decoderInstance: TextDecoder | undefined;
const decoder = (): TextDecoder => decoderInstance ??= new TextDecoder();

// Colons are illegal in Windows filenames; encode them so action ids like
// `tx:<hash>` and `stamp:<hash>` round-trip safely on all platforms.
//
// The pair is INJECTIVE on valid action ids, and that rests on `isValidActionId` refusing `%`: with
// `%` a legal character the two directions collide, because `tx:a` and `tx%3Aa` would be two
// different ids encoding to one filename — one action's record silently overwriting another's, and
// the listing below reporting an id that was never written. The rule's `%` clause is what makes
// that unrepresentable, so do not relax it without re-encoding `%` here (which would also have to
// stay compatible with the filenames already on disk).
function encodeActionIdForFilename(actionId: ActionId): string {
	return actionId.replace(/:/g, '%3A');
}

function decodeFilenameToActionId(filename: string): ActionId {
	return filename.replace(/%3A/g, ':') as ActionId;
}

// A torn write leaves valid-prefix JSON cut off mid-token — JSON.parse throws
// SyntaxError. Used as the "corrupt content → treat as missing" guard so a
// crash-truncated file reads as absent (letting recover() make progress) instead
// of surfacing a parse error forever. Only the JSON-valued stores use this; the
// revisions store holds a bare ActionId string (not JSON) and is never guarded.
// NOTE: every guarded read parses the JSON here (validate, discard) and the kernel's
// decodeJson parses the same bytes AGAIN to build the value — 2× parse per get. The
// guard is intrinsic to the backend's "corrupt→missing" contract (the kernel can't
// express it), so it can't simply be dropped. Fine at current read volumes; if a read
// path ever shows up hot, parse once and thread the parsed value through the backend.
function isParseableJson(bytes: Uint8Array): boolean {
	try {
		JSON.parse(decoder().decode(bytes));
		return true;
	} catch (err) {
		if (err instanceof SyntaxError) return false;
		throw err;
	}
}

type ActionScopedStore = 'pending' | 'transactions' | 'materialized';

const ACTION_SCOPED_DIRS: Record<ActionScopedStore, string> = {
	pending: 'pend',
	transactions: 'actions',
	materialized: 'blocks',
};

/**
 * The widest range of revision numbers `rangeRevisions` tests one by one; a wider one lists the
 * directory. Measured on NTFS under Node: opening a missing file takes about 0.24 ms, and listing a
 * directory 0.28 ms at one entry and 3.45 ms at 4000, so 16 opens cost about what listing 4000 does.
 */
const MAX_PROBED_REVISIONS = 16;

/** A revision record's filename: the number as `revisionPath` spells it, so `01.json` is not one. */
const REVISION_FILENAME = /^(0|[1-9]\d*)\.json$/;

const METADATA_FILE = 'meta.json';
const REVISIONS_DIR = 'revs';
const PROOFS_DIR = 'proofs';

/**
 * The directories a block keeps its own records in, skipped when the block listing walks below a
 * block directory (a block's directory can hold another block's: `.../Ledger/index/LedgerLatest`
 * sits inside `.../Ledger/`).
 * NOTE: a block id that extends another block's id with one of these segments (`x/revs`,
 * `x/blocks/y`) lands inside block `x`'s own store directory — on write `x/revs` shares it outright,
 * and the listing never yields either id. A limit of the raw-id layout; if such ids ever occur,
 * encode block-id segments in the layout.
 */
const BLOCK_STORE_DIRS: ReadonlySet<string> = new Set([...Object.values(ACTION_SCOPED_DIRS), REVISIONS_DIR, PROOFS_DIR]);

/**
 * The node's KV namespaces, which `FileKVStore` writes at the root when it shares this base path.
 * Skipped by the listing so a KV key whose last segment is `meta` (stored as `meta.json`) is not
 * read as a block, and so a startup scan does not walk `executed/`. A block id starting with one of
 * these words already collides with the KV store on write (see `FileKVStore.keyToPath`).
 */
const ROOT_KV_NAMESPACES: ReadonlySet<string> = new Set(NODE_KV_NAMESPACES);

/**
 * The root directory of the commit proofs store, one `<messageHash>.json` per proof. It is the one
 * store not kept under a block's directory, since a proof is keyed by its message hash alone.
 * NOTE: the listing skips it at the root, so a block whose id is `commit-proofs` or starts
 * `commit-proofs/` is hidden from `listBlockIds` and keeps its records inside this store's
 * directory — the same accepted limit the KV namespaces carry. If such ids ever occur, encode
 * block-id segments in the layout.
 */
const COMMIT_PROOFS_DIR = 'commit-proofs';

/**
 * The directories at the root that hold no blocks: the KV namespaces, the commit proofs store, and
 * `FilePieceStore`'s piece directory (`PIECE_DIRECTORY`), which holds no `meta.json` and so would
 * never be listed as a block, but would otherwise be descended, a thousand fan directories, on every
 * startup listing.
 * NOTE: a block whose id is `optimystic-pieces` or starts `optimystic-pieces/` is hidden from
 * `listBlockIds` and keeps its records inside the piece directory — the same accepted limit
 * `COMMIT_PROOFS_DIR` carries. If such ids ever occur, encode block-id segments in the layout.
 */
const ROOT_NON_BLOCK_DIRS: ReadonlySet<string> = new Set([...ROOT_KV_NAMESPACES, COMMIT_PROOFS_DIR, PIECE_DIRECTORY]);

/**
 * `commit-proofs/<messageHash>.json`. A base58 hash, which every message hash is, is a file name
 * unchanged. Any other key has each character outside `[A-Za-z0-9_-]` percent-encoded as its UTF-8
 * bytes, `%` included, so no key can name a path outside the store and no two well-formed keys share
 * a file name (a lone surrogate, which no hash holds, encodes as U+FFFD does). On a case-insensitive filesystem two hashes differing only in letter case share a file,
 * which needs a collision of SHA-256 outputs on about 200 bits, and is answered safely anyway: a
 * reader checks that the proof's message names the block it serves (`servableProof`).
 */
function commitProofRelativePath(messageHash: string): string {
	return `${COMMIT_PROOFS_DIR}/${messageHash.replace(/[^A-Za-z0-9_-]/gu, percentEncode)}.json`;
}

function percentEncode(character: string): string {
	return Array.from(new TextEncoder().encode(character), byte => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
}

/**
 * Filesystem {@link BatchBackend}: six of the seven logical block-storage stores mapped to six paths
 * under `basePath/<blockId>/` (`{meta.json,revs/,pend/,actions/,proofs/,blocks/}`), and the commit
 * proofs store to `basePath/commit-proofs/<messageHash>.json`, every batch committed
 * through the directory's {@link FileWriteLog}. The directory tree is a deliberate,
 * human-inspectable layout — it is NOT flattened into encoded-filename KV keys.
 *
 * `KvRawStorage` owns all JSON serialization, so this backend reads raw `Uint8Array` bytes and
 * never does `JSON.stringify/parse` on values. What is fs-specific lives here: the path per
 * {@link StoreKey}, the corrupt-content-as-missing read guard, colon-encoded action-id filenames
 * with the legacy raw-colon read fallback and win32 guards, and the directory listings.
 *
 * Every operation opens the shared log first — on the first one: take the lock, replay, then
 * serve — so no read ever sees a tree the log has not been replayed into. The log is acquired on
 * that first operation rather than in the constructor, so an instance that is constructed and
 * never used (one `withReadCache` dedupes away) holds no handle and no lock.
 */
export class FileBatchBackend implements BatchBackend {
	/** A committed batch's record is synced to the log by the deadline its commit allowed, or before the commit resolves; replay rebuilds the tree from it. */
	readonly durability: StoreDurability = 'power-loss';

	readonly basePath: string;
	private readonly identity: StoreIdentity;
	private log: FileWriteLog | undefined;

	/** `options` are the directory log's checkpoint settings, applied when this is the first store to open it. */
	constructor(basePath: string, private readonly options: FileWriteLogOptions = {}) {
		assertFileWriteLogOptions(options);
		this.basePath = path.resolve(basePath);
		this.identity = fileStoreIdentity(basePath);
	}

	storeIdentity(): StoreIdentity {
		return this.identity;
	}

	// --- reads ---

	async get(key: StoreKey): Promise<Uint8Array | undefined> {
		await this.open();
		switch (key.store) {
			case 'metadata':
				return this.readBytesIfExists(this.metadataPath(key.blockId), true);
			// The revisions store value is a bare ActionId string (kernel `encodeActionId`, NOT JSON),
			// so it is read WITHOUT the JSON guard — any bytes are a valid string and `decodeActionId`
			// never throws.
			// NOTE: because there is no guard here, a *torn* revision file reads back as a wrong
			// (truncated) ActionId rather than as missing — unlike the JSON stores, which torn-read as
			// undefined. A tree file can only be torn by a crash during its write, and that write's log
			// record is durable before the write starts, so the next open's replay rewrites it whole.
			// Only a file written by a build before the log can stay torn, and recover() re-derives
			// revisions from the actions store anyway. If revisions ever move outside the log, add a
			// checksum/length guard here.
			case 'revisions':
				return this.readBytesIfExists(this.revisionPath(key.blockId, key.rev), false);
			// Keyed by (blockId, rev) like the revisions store, but JSON-valued like the action stores —
			// so it takes the corrupt-content-as-missing guard the revisions store does not, and the
			// filename carries no colon to encode. Deliberately no delete: a proof lives and dies with
			// its revision record (see RawStoreDriver.getProof).
			case 'proofs':
				return this.readBytesIfExists(this.proofPath(key.blockId, key.rev), true);
			// JSON-valued too, so the same guard; no delete, for the same reason.
			case 'commitProofs':
				return this.readBytesIfExists(path.join(this.basePath, commitProofRelativePath(key.messageHash)), true);
			case 'pending':
			case 'transactions':
			case 'materialized':
				return this.readActionScopedBytes(
					this.actionScopedPath(key.store, key.blockId, key.actionId),
					this.actionScopedPath(key.store, key.blockId, key.actionId, false),
				);
		}
	}

	async rangeRevisions(blockId: BlockId, lo: number, hi: number): Promise<[number, Uint8Array][]> {
		await this.open();
		// A range says nothing about how many revisions exist in it: a read at the collection's revision
		// of a block changed once spans thousands of numbers. So only a narrow range is tested number by
		// number, which keeps finding the latest revision at one open however many files the directory holds.
		const candidates = hi - lo < MAX_PROBED_REVISIONS
			? Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
			: await this.listRevisionNumbers(blockId, lo, hi);
		const results: [number, Uint8Array][] = [];
		for (const rev of candidates) {
			const value = await this.readBytesIfExists(this.revisionPath(blockId, rev), false);
			if (value !== undefined) {
				results.push([rev, value]);
			}
		}
		return results;
	}

	/** The revision numbers in `[lo, hi]` that have a file, ascending by number rather than by name. */
	private async listRevisionNumbers(blockId: BlockId, lo: number, hi: number): Promise<number[]> {
		// Only a genuinely-absent directory (ENOENT) maps to "no revisions", as in listPendingActionIds:
		// any other error swallowed here would read as a block whose history is missing.
		const files = await fs.readdir(path.join(this.blockPath(blockId), REVISIONS_DIR)).catch((err) => {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [] as string[];
			log('rangeRevisions readdir failed for %s - %o', blockId, err);
			throw err;
		});
		return files
			.map(file => REVISION_FILENAME.exec(file)?.[1])
			.filter(digits => digits !== undefined)
			.map(Number)
			.filter(rev => rev >= lo && rev <= hi)
			.sort((a, b) => a - b);
	}

	async listPendingActionIds(blockId: BlockId): Promise<ActionId[]> {
		await this.open();
		const pendingPath = path.join(this.blockPath(blockId), ACTION_SCOPED_DIRS.pending);

		// Only a genuinely-absent directory (ENOENT) maps to "no pendings". Any other error
		// (EACCES, EIO, ENOTDIR, ...) must surface — swallowing it here would make listPendingActionIds
		// silently report an empty directory, so pend's conflict detection would be skipped. Mirrors
		// directoryByteSize's ENOENT-vs-other discrimination.
		const files = await fs.readdir(pendingPath).catch((err) => {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [] as string[];
			log('listPendingActionIds readdir failed for %s - %o', blockId, err);
			throw err;
		});
		const ids: ActionId[] = [];
		for (const file of files) {
			if (!file.endsWith('.json')) continue;
			const actionId = decodeFilenameToActionId(file.slice(0, -5));
			// The filter is the WRITE rule, not a second opinion about what an action id may be:
			// `isValidActionId` is the same predicate `KvRawStorage` applies before an id reaches this
			// backend, so every record the write path could have created is listed here. A narrower
			// charset of its own is what this used to be, and it silently hid real records — `~proof:5`
			// and `tx:café—🔒—Ω` are both ids the system stores today, and a pend that should have
			// conflicted with such a record could not see it.
			//
			// It is still not a total accept, which is the point: junk in pend/ must not read as a
			// phantom pending. A decoded name carrying a stray `%` (so not a name this backend wrote),
			// a path-ish name from a pre-rule build, `.`/`..`, anything an older build left — all are
			// logged and skipped. The `*.tmp` orphans an older build's atomic writer could leave are
			// already excluded by the `.json` check above.
			//
			// The memory and database reference drivers key on the raw id and never see a filesystem
			// name, so no filter of this kind exists there; sharing the write rule is what keeps this
			// one from dropping an id those backends would list.
			if (!isValidActionId(actionId)) {
				// Leave a breadcrumb rather than silently dropping: anything reaching here is an
				// unexpected filename a maintainer should see.
				log('listPendingActionIds skipping unrecognized action-id file %s for %s', file, blockId);
				continue;
			}
			ids.push(actionId);
		}
		return ids;
	}

	async *listBlockIds(): AsyncIterable<BlockId> {
		await this.open();
		// A block id is used raw as a relative path (see blockPath), so an id containing `/` lives in
		// nested directories: `default/app/Ledger` is `basePath/default/app/Ledger/meta.json`. So the
		// listing walks the whole tree and yields every directory holding a meta.json, its path
		// relative to basePath rebuilt with `/` (never path.sep, so a win32 host yields the id it was
		// given). Intermediate directories (`default/`, `default/app/`) hold no meta.json: descended,
		// not listed. Files are never descended, so `write-ahead.log` and `store.lock` at the root
		// are skipped by that alone.
		//
		// Gating on meta.json — existence (fs.access), not parse — enumerates exactly the population
		// the metadata-keyed backends (sqlite/leveldb/indexeddb) get for free: every block with ANY
		// durable metadata. That INCLUDES a pend-only block on the node path, because
		// `BlockStorage.savePendingTransaction` seeds metadata first; a pend straight through this
		// backend creates `<blockId>/pend/` without meta.json and is not listed. Do not "improve" this
		// into a committed-revision filter: parsing every meta.json would turn a cheap sweep into a
		// per-block read at startup (see the `listBlockIds` contract in i-raw-storage.ts). A
		// torn/corrupt meta.json still counts as a key, exactly as a corrupt value would elsewhere.
		//
		// ENOENT (basePath not created yet, or a directory without meta.json) maps to "not there".
		// Any OTHER readdir/access error surfaces: swallowing it would make the startup seed falsely
		// report an empty store and under-protect data already on disk.
		// NOTE: one readdir + one meta.json access per directory on the walk, yielded as it goes; if a
		// store ever grows to millions of block directories and this becomes a startup-latency
		// problem, page each listing (e.g. opendir cursor) — fine at current scale.
		yield* this.walkBlockDirectories([]);
	}

	private async *walkBlockDirectories(segments: readonly string[]): AsyncIterable<BlockId> {
		const dir = path.join(this.basePath, ...segments);
		const isBlock = segments.length > 0 && await this.hasMetadataFile(dir);
		if (isBlock) yield segments.join('/') as BlockId;
		for (const name of await this.childDirectoryNames(dir)) {
			if (isBlock && BLOCK_STORE_DIRS.has(name)) continue;
			if (segments.length === 0 && ROOT_NON_BLOCK_DIRS.has(name)) continue;
			yield* this.walkBlockDirectories([...segments, name]);
		}
	}

	private async childDirectoryNames(dir: string): Promise<string[]> {
		const entries = await fs.readdir(dir, { withFileTypes: true })
			.catch((err) => {
				if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
				log('listBlockIds readdir failed for %s - %o', dir, err);
				throw err;
			});
		return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
	}

	private hasMetadataFile(dir: string): Promise<boolean> {
		return fs.access(path.join(dir, METADATA_FILE))
			.then(() => true)
			.catch((err) => {
				if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
				log('listBlockIds access failed for %s - %o', dir, err);
				throw err;
			});
	}

	/** The tree's bytes, the write-ahead log and the lock included: all of it is what the store occupies. */
	async approximateBytesUsed(): Promise<number> {
		await this.open();
		return this.directoryByteSize(this.basePath);
	}

	/**
	 * What the filesystem holding this directory will still accept, from one `statfs`: the blocks
	 * available to an unprivileged process (`bavail`, not `bfree`, which includes the reserve only
	 * root may use) times the block size. `RawStoreDriver.approximateBytesFree`'s contract — the
	 * FILESYSTEM's free space, which every store under this base path shares.
	 *
	 * Opens first, as `approximateBytesUsed` does, so `statfs` never names a directory the store has
	 * not created yet. A failed `statfs` REJECTS rather than answering 0: a transient failure read as
	 * "full" would make a node shed responsibility it did not need to shed.
	 */
	// NOTE: this measures the whole filesystem, so a quota, a subvolume limit or another process
	// filling the same volume all move the figure — which is what a node wanting to know whether it
	// can still write wants. It is not this directory's share of anything.
	async approximateBytesFree(): Promise<number> {
		await this.open();
		const stats = await fs.statfs(this.basePath);
		return Number(stats.bavail) * Number(stats.bsize);
	}

	// --- the one write ---

	/** One log record, synced within `syncWithinMs` (see `FileWriteLog.commit`); the `durable` returned is the log's. */
	commit(entries: readonly BatchEntry[], options: SinkCommitOptions): Promise<CommittedBatch> {
		return this.shared().commit(entries.flatMap(entry => this.toLogEntries(entry)), options);
	}

	/** Hasten the log's sync. A backend that never committed holds no log, and so has nothing to hasten. */
	sync(): Promise<void> {
		return this.log?.sync() ?? Promise.resolve();
	}

	// --- delete a whole block ---

	/**
	 * Unlink `meta.json` through the log, checkpoint, then remove the block's directory —
	 * `BatchBackend.deleteBlock`, in the three steps the write-ahead rule leaves available.
	 *
	 * The metadata unlink is an ordinary synced commit, so it is durable and replay-safe before
	 * anything else is touched: that is the contract's "metadata first". The checkpoint then makes the
	 * tree as durable as the log and DISCARDS the log, which is what makes the recursive remove safe —
	 * a tree file only ever holds content whose log record is durable, so an unlink the log does not
	 * know about would be undone by the next open's replay. With the log gone there is nothing to
	 * replay over the directory. A crash during the remove leaves the block's content with its
	 * metadata already gone, which is exactly the state the contract drives toward and a later call
	 * finishes.
	 *
	 * The directory holds only this block's six block-scoped stores (`{meta.json,revs/,pend/,actions/,
	 * proofs/,blocks/}`), so the removal is scoped by construction: the commit proofs store, the
	 * key-value namespaces, the piece directory and the log all live at the root, outside it.
	 *
	 * `force` is exactly the ENOENT tolerance idempotence needs — a block with nothing on disk removes
	 * nothing and resolves — and leaves every other error (EACCES, EIO, ...) to surface, the
	 * discrimination `directoryByteSize` and `listPendingActionIds` make by hand.
	 *
	 * A failing remove rejects and nothing more: the store stays usable and a later call retries. The
	 * first two steps are the log's own operations and latch the log if they fail, as every append
	 * and checkpoint does — that is the flush contract's rule 5 and not this operation's choice.
	 */
	// NOTE: one checkpoint per deleted block. Each seals the log the metadata unlink just appended to
	// — a rename, the tree syncs for that one record, an unlink — not a whole store's worth of
	// pending writes, unless live commits are interleaved with the sweep. Unmeasured, and deleting is
	// never on a read or commit path; if a sweep of many blocks ever shows up as slow, delete a batch
	// of blocks under one checkpoint instead of one each.
	//
	// NOTE: a block directory that nests another block's (`.../Ledger/` holds `.../Ledger/index/`)
	// loses the nested block's records too. The same accepted limit of the raw-id layout the listing
	// documents at `BLOCK_STORE_DIRS`: if such ids ever occur, encode block-id segments in the layout.
	// Reachable only through a caller that deletes an outer block while keeping an inner one, which
	// the responsibility ranges a sweep works from do not produce (a nested id shares its parent's
	// key prefix, so both fall in the same released range).
	//
	// NOTE: the block's own directory goes, but an intermediate directory of a nested id
	// (`default/app/` for `default/app/Ledger`) is left behind empty — the listing descends it and
	// yields nothing, so it costs an inode and no correctness. If a store ever accumulates many empty
	// prefix directories, prune upward to the first non-empty ancestor.
	async deleteBlock(blockId: BlockId): Promise<void> {
		// Resolved and checked BEFORE anything is written: the metadata unlink's log path is built
		// from the raw id by `relativePath`, so an id naming a location outside the store has to be
		// refused before any record names it, not just before the recursive remove. See
		// {@link blockPath}.
		const blockDir = this.blockPath(blockId);
		await this.open();
		const { durable } = await this.commit([{ key: { store: 'metadata', blockId } }], { syncWithinMs: 0 });
		await durable;
		await this.shared().checkpoint();
		await fs.rm(blockDir, { recursive: true, force: true });
	}

	async close(): Promise<void> {
		const shared = this.log;
		this.log = undefined;
		await shared?.release();
	}

	// --- the log ---

	private shared(): FileWriteLog {
		return this.log ??= FileWriteLog.acquire(this.basePath, this.options);
	}

	private open(): Promise<void> {
		return this.shared().open();
	}

	/**
	 * A put is one entry at the key's canonical path. A delete of an action-scoped record is that
	 * path's entry plus, off win32 and when the id carries a colon, the pre-encode raw-colon sibling's,
	 * so a deleted item cannot resurface through the read fallback in readActionScopedBytes — in the
	 * log, so a replay removes the sibling too.
	 *
	 * NOTE: that sibling entry names a path with a colon, which only a POSIX build writes; a log
	 * carrying one and moved unreplayed to a win32 machine replays it as an unlink of an NTFS
	 * stream path, where anything but ENOENT fails the open. A store is not moved across platforms
	 * mid-log today; if it ever is, have the replay skip a delete it cannot spell on this platform.
	 */
	private toLogEntries(entry: BatchEntry): WriteLogEntry[] {
		const relative = this.relativePath(entry.key);
		if (entry.value !== undefined) return [{ kind: 'put', path: relative, value: entry.value }];
		const entries: WriteLogEntry[] = [{ kind: 'delete', path: relative }];
		const { key } = entry;
		if (key.store === 'pending' || key.store === 'materialized') {
			const raw = this.relativeActionScopedPath(key.store, key.blockId, key.actionId, false);
			if (process.platform !== 'win32' && raw !== relative) entries.push({ kind: 'delete', path: raw });
		}
		return entries;
	}

	// --- paths: relative with forward slashes for the log, absolute for reads ---

	private relativePath(key: StoreKey): string {
		switch (key.store) {
			case 'metadata':
				return `${key.blockId}/${METADATA_FILE}`;
			case 'revisions':
				return `${key.blockId}/${REVISIONS_DIR}/${key.rev}.json`;
			case 'proofs':
				return `${key.blockId}/${PROOFS_DIR}/${key.rev}.json`;
			case 'commitProofs':
				return commitProofRelativePath(key.messageHash);
			case 'pending':
			case 'transactions':
			case 'materialized':
				return this.relativeActionScopedPath(key.store, key.blockId, key.actionId);
		}
	}

	// `encoded` controls colon handling: writes and canonical reads use the percent-encoded filename
	// (encoded = true); the legacy raw-colon fallback (see readActionScopedBytes) passes
	// encoded = false to reach pre-encode POSIX files like `actions/tx:<hash>.json`.
	private relativeActionScopedPath(store: ActionScopedStore, blockId: BlockId, actionId: ActionId, encoded = true): string {
		const filename = encoded ? encodeActionIdForFilename(actionId) : actionId;
		return `${blockId}/${ACTION_SCOPED_DIRS[store]}/${filename}.json`;
	}

	/**
	 * The block's directory, refusing an id that does not name one strictly INSIDE the store.
	 *
	 * The RULE for block ids is not owned here: it is `isValidBlockId` in db-core, enforced by
	 * `KvRawStorage` on every id it is given before the id reaches any backend (see that class's
	 * comment). Every other path builder in this file trusts its input on the strength of that.
	 *
	 * This one guard stays as a backstop, because of what it protects: {@link deleteBlock} removes
	 * this directory RECURSIVELY, so an id resolving onto the store root or above it would take the
	 * whole store, the write-ahead log and the lock with it, or a directory the store does not own at
	 * all. That blast radius is worth belt and braces for a backend driven directly in a spec, or by
	 * a future caller that reaches a `BatchBackend` without the kernel above it.
	 */
	private blockPath(blockId: BlockId): string {
		const resolved = path.resolve(this.basePath, blockId);
		if (!resolved.startsWith(this.basePath + path.sep)) {
			throw new Error(`block id ${JSON.stringify(blockId)} does not name a directory inside ${this.basePath}`);
		}
		return resolved;
	}

	private metadataPath(blockId: BlockId): string {
		return path.join(this.blockPath(blockId), METADATA_FILE);
	}

	private revisionPath(blockId: BlockId, rev: number): string {
		return path.join(this.blockPath(blockId), REVISIONS_DIR, `${rev}.json`);
	}

	private proofPath(blockId: BlockId, rev: number): string {
		return path.join(this.blockPath(blockId), PROOFS_DIR, `${rev}.json`);
	}

	private actionScopedPath(store: ActionScopedStore, blockId: BlockId, actionId: ActionId, encoded = true): string {
		return path.join(this.basePath, this.relativeActionScopedPath(store, blockId, actionId, encoded));
	}

	// --- reads with the fs guards ---

	// Reads an action-id-keyed file (JSON-valued) by its canonical (percent-encoded)
	// path, falling back on a miss to the legacy raw-colon path written by pre-encode
	// nodes (e.g. POSIX files literally named `actions/tx:<hash>.json`).
	//
	// Tradeoff: this reads legacy files in place and never renames them, so a
	// store upgraded from a pre-encode node keeps mixed naming on disk. That is
	// acceptable pre-1.0; a future migration sweep can normalize if desired. We
	// deliberately do NOT migrate-on-read here — reads stay side-effect-free.
	//
	// win32 guard: a raw-colon path is not a benign miss on Windows — the colon
	// is parsed as an NTFS alternate-data-stream separator and a read there can
	// throw a non-ENOENT error rather than cleanly missing. Raw-colon files
	// cannot have been written on win32 anyway, so we skip the fallback there
	// (losing nothing) and swallow ALL fallback errors elsewhere, guaranteeing
	// the fallback never surfaces a new throw to callers.
	private async readActionScopedBytes(encodedPath: string, rawPath: string): Promise<Uint8Array | undefined> {
		const hit = await this.readBytesIfExists(encodedPath, true);
		if (hit !== undefined) return hit;
		if (process.platform === 'win32' || rawPath === encodedPath) return undefined;
		return fs.readFile(rawPath)
			.then(bytes => (isParseableJson(bytes) ? bytes : undefined))
			.catch(() => undefined);
	}

	// Reads a file's raw bytes. ENOENT → undefined. When `jsonGuard` is set, a
	// present-but-corrupt file (JSON.parse fails — a torn write of a build before the log, or a
	// crash mid-write that the next open's replay has not yet rewritten) is treated as "missing" so
	// recover() and normal reads make progress instead of rethrowing forever. A real I/O error
	// (permissions, EIO, EISDIR, ...) still throws — it must not be masked.
	private async readBytesIfExists(filePath: string, jsonGuard: boolean): Promise<Uint8Array | undefined> {
		const bytes = await readFileIfExists(filePath);
		if (bytes === undefined) return undefined;
		if (jsonGuard && !isParseableJson(bytes)) {
			log('readBytesIfExists: corrupt JSON at %s, treating as missing', filePath);
			return undefined;
		}
		return bytes;
	}

	private async directoryByteSize(dir: string): Promise<number> {
		const entries = await fs.readdir(dir, { withFileTypes: true })
			.catch((err) => {
				if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
				log('directoryByteSize readdir failed for %s - %o', dir, err);
				return [];
			});

		let total = 0;
		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				total += await this.directoryByteSize(entryPath);
			} else if (entry.isFile()) {
				const size = await fs.stat(entryPath)
					.then(st => st.size)
					.catch((err) => {
						if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
						log('directoryByteSize stat failed for %s - %o', entryPath, err);
						return 0;
					});
				total += size;
			}
		}
		return total;
	}
}
