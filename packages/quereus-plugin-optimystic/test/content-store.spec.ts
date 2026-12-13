/**
 * The plugin's blob service seen through Quereus's content-store contract: what a host gets from
 * `db.getTable('main', 'Attachment')!.getContentStore()` (docs/blobs.md §SQL,
 * `@quereus/quereus/docs/module-content-store.md`).
 *
 * Three things are pinned here. Quereus's own conformance suite, run against the store reached the
 * way a host reaches it — that is the bulk of the contract, and it is where the read's range and
 * option arithmetic is exercised. Then the two error mappings the suite cannot reach for this
 * store: a reference carried in a ROW whose bytes are not here (the suite deliberately does not
 * check that a reference reaches the store through a row), and content this machine damaged in a
 * way a local read does check.
 *
 * Nothing here tests the registration wiring, the type's `contentReference` flag, or that
 * `getContentStore` returns an object — a type, `yarn check` and the conformance run cover those.
 */

import { expect } from 'chai';
import { Database, ContentCorruptError, ContentUnavailableError, runContentStoreConformance } from '@quereus/quereus';
import type { ContentStore, ContentStoreUnderTest, SqlValue } from '@quereus/quereus';
import { MemoryKVStore, MemoryPieceStore, MemoryRawStorage } from '@optimystic/db-p2p';
import type { NodeStorage } from '@optimystic/db-p2p';
import { BlobCorruptError, BlobUnavailableError, rootPieceId } from '@optimystic/db-core';
import type { BlobRef, PieceId } from '@optimystic/db-core';
import register from '../dist/plugin.js';
import { captureThrown, queryAll } from './query-helpers.js';

type Plugin = ReturnType<typeof register>;

/**
 * A canonical reference no case here ever stores: the 1,000-byte vector of
 * `packages/db-core/test/blob-builder.spec.ts`, so it is a reference real IPFS tools produce rather
 * than one made to fit. The conformance suite stamps each case's content with its own seed, so no
 * case can collide with it.
 */
const UNHELD_REF = 'bafkreicojquuwmy7piqjti3zx3buxh47ya64i2vumxmzr5gwqpnfgsd6nu' as BlobRef;

/** Text `isBlobRef` rejects — a real reference's upper-cased spelling, which is not a second spelling. */
const MALFORMED_REF = UNHELD_REF.toUpperCase();

/** Above the builder's 256 KiB leaf, so the blob has a list root and leaves with declared sizes. */
const MULTI_PIECE_BYTES = 320 * 1024;

/** One machine's stores, as `register`'s `storageFactory` hands them out. */
function createStorage(): NodeStorage {
	return { blocks: new MemoryRawStorage(), pieces: new MemoryPieceStore(), kv: new MemoryKVStore() };
}

interface Session {
	readonly db: Database;
	readonly plugin: Plugin;
}

/**
 * A `local` session over `storage` with one table of the given name, as `blobref-column.spec.ts`'s
 * harness opens one — the plugin's `types` registered as `registerPlugin` does, which is what makes
 * the `blobref` column resolve.
 */
async function openSession(storage: NodeStorage, table: string): Promise<Session> {
	const db = new Database();
	const plugin = register(db, {
		default_transactor: 'local',
		default_key_network: 'test',
		enable_cache: false,
		storageFactory: () => storage,
	} as unknown as Record<string, SqlValue>);
	for (const vtable of plugin.vtables) db.registerModule(vtable.name, vtable.module, vtable.auxData);
	for (const func of plugin.functions) db.registerFunction(func.schema);
	for (const type of plugin.types) db.registerType(type.name, type.definition);
	await db.exec(`
		create table ${table} (Id text primary key, Content blobref null)
			using optimystic('tree://content-store/${table.toLowerCase()}')
	`);
	return { db, plugin };
}

/** Close a session as a host does: the `Database` first, then the plugin's own holdings. */
async function closeSession(session: Session): Promise<void> {
	session.db.close();
	await session.plugin.dispose();
}

/** The store of `table`, reached the way a host reaches it. */
function storeOf(session: Session, table: string): ContentStore {
	const handle = session.db.getTable('main', table);
	expect(handle, `table ${table} should have a handle`).to.not.equal(undefined);
	const store = handle!.getContentStore();
	expect(store, `table ${table} should have a content store`).to.not.equal(undefined);
	return store!;
}

/** Everything a read yielded, concatenated. */
async function readAll(store: ContentStore, ref: string): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of store.read(ref)) {
		chunks.push(new Uint8Array(chunk));
		total += chunk.byteLength;
	}
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}

/** Content whose every byte differs from its neighbours, so a wrong offset shows as a byte mismatch. */
function content(size: number): Uint8Array {
	return Uint8Array.from({ length: size }, (_, i) => (i * 37 + (i >>> 8)) & 0xFF);
}

async function* oneChunk(bytes: Uint8Array): AsyncIterable<Uint8Array> {
	yield bytes;
}

/** The hook each skipped case named, each once and sorted. */
function hooksSkipped(skipped: readonly { name: string; reason: string }[]): string[] {
	const hooks = new Set<string>();
	for (const { name, reason } of skipped) {
		const hook = /supplied no '([^']+)' hook/.exec(reason)?.[1];
		hooks.add(hook ?? `unrecognized skip reason for '${name}': ${reason}`);
	}
	return [...hooks].sort();
}

describe('content store', function () {
	this.timeout(180_000);

	it('passes Quereus\'s content-store conformance suite', async () => {
		// One machine's stores for every case, which the suite permits ("the stores may share
		// storage, since every case uses bytes no other case uses") and which keeps the per-case
		// setup to a database, a plugin and one `create table`. The table name differs per case
		// because the shared block store holds the catalog: two cases declaring one name would be a
		// re-declare, which is not what is under test here.
		const storage = createStorage();
		let cases = 0;
		const result = await runContentStoreConformance({
			createStore: async (): Promise<ContentStoreUnderTest> => {
				const table = `Attachment${++cases}`;
				const session = await openSession(storage, table);
				return {
					store: storeOf(session, table),
					dispose: () => closeSession(session),
					unheldReference: UNHELD_REF,
					malformedReference: MALFORMED_REF,
					// [T1]: a put inside a transaction that then rolls back stays readable, and `stat`
					// and `read` work while a transaction is open.
					transaction: {
						begin: () => session.db.exec('begin'),
						rollback: () => session.db.exec('rollback'),
					},
					// `damage` is deliberately absent: a local read does not hash a data piece it
					// already holds (`localPieceSource` in
					// `packages/db-p2p/src/blob/local-piece-source.ts`, an accepted tradeoff recorded
					// there — pure-JavaScript hashing costs about 19 s per MB on an older phone), so a
					// flipped byte of equal length is served unnoticed and this store cannot honestly
					// satisfy the case. A hook that truncated the piece instead would pass the case by
					// doing something other than what the hook is defined to do; the truncation this
					// store DOES catch is its own test below.
					// `reopen` and `lifetime` are deliberately absent: backlog
					// `debt-a-single-machine-blob-store-never-reclaims-what-it-announced`, which is
					// also where the real question behind `lifetime` lives.
				};
			},
		});

		// Only the three hooks above may skip a case. A later Quereus release that adds a case we
		// COULD run then shows up here rather than slipping into the skip list unnoticed.
		expect(hooksSkipped(result.skipped), `skipped: ${result.skipped.map(s => s.name).join(', ')}`)
			.to.deep.equal(['damage', 'lifetime', 'reopen']);
	});

	it('reads a reference a row carries but this machine does not hold as unavailable', async () => {
		// The state of a row that arrived ahead of its bytes ([U1]). The suite checks the store's
		// answer for such a reference but deliberately not that one reaches the store through a row.
		const session = await openSession(createStorage(), 'Attachment');
		try {
			await session.db.exec(`insert into Attachment (Id, Content) values (?, ?)`, ['a', UNHELD_REF]);
			const rows = await queryAll(session.db, `select Content from Attachment`);
			expect(rows).to.deep.equal([{ Content: UNHELD_REF }]);

			const store = storeOf(session, 'Attachment');
			const error = await captureThrown(() => readAll(store, rows[0]!.Content as string));
			expect(error).to.be.instanceOf(ContentUnavailableError);
			expect((error as ContentUnavailableError).locality).to.equal('unknown');
			expect(error.cause, 'the plugin\'s own error stays reachable').to.be.instanceOf(BlobUnavailableError);
			expect((error.cause as BlobUnavailableError).reason).to.equal('cohort-unreachable');
		} finally {
			await closeSession(session);
		}
	});

	it('reads damaged content as corrupt', async () => {
		// The damage a local read DOES check: a data piece whose length no longer matches what its
		// parent declared (`PieceLoader.data` in `packages/db-core/src/blob/reader.ts`, reason
		// `size-mismatch`). Its own storage, so the only pieces present are this blob's and a leaf is
		// whatever is listed beside the root.
		const storage = createStorage();
		const session = await openSession(storage, 'Attachment');
		try {
			const store = storeOf(session, 'Attachment');
			const { ref } = await store.put(oneChunk(content(MULTI_PIECE_BYTES)));
			expect(await readAll(store, ref), 'the blob reads back whole before it is damaged')
				.to.deep.equal(content(MULTI_PIECE_BYTES));

			await truncateOneLeaf(storage, ref as BlobRef);

			const error = await captureThrown(() => readAll(store, ref));
			expect(error).to.be.instanceOf(ContentCorruptError);
			expect((error as ContentCorruptError).ref).to.equal(ref);
			expect(error.cause, 'the plugin\'s own error stays reachable').to.be.instanceOf(BlobCorruptError);
			expect((error.cause as BlobCorruptError).reason).to.equal('size-mismatch');
		} finally {
			await closeSession(session);
		}
	});
});

/**
 * Shorten one stored leaf of `ref` behind the store's back. `MemoryPieceStore.put` never overwrites
 * a present id, so the piece is deleted first; the id keeps naming bytes it no longer hashes to,
 * which is exactly the state a damaged disk leaves.
 */
async function truncateOneLeaf(storage: NodeStorage, ref: BlobRef): Promise<void> {
	const root = rootPieceId(ref);
	const leaves: PieceId[] = [];
	for await (const id of storage.pieces.list()) {
		if (id !== root) leaves.push(id);
	}
	expect(leaves, 'a blob above one leaf should store a list root and its leaves').to.not.be.empty;
	const leaf = leaves[0]!;
	const bytes = (await storage.pieces.get(leaf))!;
	await storage.pieces.delete(leaf);
	await storage.pieces.put(leaf, bytes.subarray(0, bytes.byteLength - 1));
}
