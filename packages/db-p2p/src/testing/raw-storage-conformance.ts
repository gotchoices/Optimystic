import { expect } from 'chai';
import { InvalidActionIdError, InvalidBlockIdError, InvalidRevisionError, type BlockId, type ActionId, type IBlock, type BlockHeader, type Transform, type Transforms } from '@optimystic/db-core';
import type { BlockCommitProof } from '../cluster/commit-proof.js';
import type { IRawStorage } from '../storage/i-raw-storage.js';
import type { BlockMetadata } from '../storage/struct.js';
import { StorageRepo } from '../storage/storage-repo.js';
import { BlockStorage } from '../storage/block-storage.js';
import { withBlockWriteLatch } from '../storage/block-latch.js';

/**
 * What `makeStorage` hands each conformance case: a fresh `IRawStorage` and a
 * `cleanup` that releases it (close a handle, delete a temp dir, etc.). The
 * memory driver's cleanup is a no-op; disk/db backends do real teardown.
 */
export interface ConformanceHarness {
	storage: IRawStorage;
	/** Release everything the case used: the location, and the handle `reopen` returned if it ran. */
	cleanup: () => Promise<void>;
	/**
	 * Return a fresh storage over the same location. The suite has already called the current
	 * storage's `close`, when it has one, so a backend that holds a group's writes in memory or a
	 * handle open has let go of both. Required — and read only — when the suite is registered
	 * `{ persistent: true }`.
	 */
	reopen?: () => Promise<IRawStorage>;
}

/** How a backend's suite is registered; see {@link runRawStorageConformance}. */
export interface ConformanceOptions {
	/**
	 * The backend keeps what it stores across a reopen. Registers the flush-then-reopen case, which
	 * fails (rather than skipping) when the harness supplies no `reopen`.
	 */
	persistent?: true;
}

const makeHeader = (id: string): BlockHeader => ({
	id: id as BlockId,
	type: 'test',
	collectionId: 'collection-1' as BlockId
});

const makeBlock = (id: string, data?: Record<string, unknown>): IBlock => ({
	header: makeHeader(id),
	...data
});

const makeInsertTransforms = (blockId: BlockId, block: IBlock): Transforms => ({
	inserts: { [blockId]: block },
	updates: {},
	deletes: []
});

/**
 * A structurally-valid {@link BlockCommitProof} carrying a recognizable marker. Storage-level
 * suites never VERIFY a proof (that is `commit-proof.spec.ts`); they only assert the proofs
 * store round-trips a proof-shaped object and keeps it in its own keyspace, so the votes are
 * deliberately empty. Exported so every proofs-store suite shares one shape.
 */
export const makeProof = (marker: string): BlockCommitProof => ({
	v: 1,
	messageHash: `hash-${marker}`,
	message: { operations: [] } as unknown as BlockCommitProof['message'],
	promises: {},
	commits: {},
	membershipVersion: 2,
	membershipDigest: `digest-${marker}`,
	peerIds: ['peer-a', 'peer-b']
});

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const item of iter) out.push(item);
	return out;
}

/** The error `work` rejected with, or `undefined` when it resolved. */
async function rejection(work: Promise<unknown>): Promise<unknown> {
	try {
		await work;
		return undefined;
	} catch (err) {
		return err;
	}
}

/**
 * Registers a `describe(name, ...)` block asserting that a raw-storage backend
 * behaves identically to every other backend. This is the ONE maintained parity
 * target that replaces the four copied `test/*-storage.spec.ts` specs — each
 * driver package calls it from its own `test/` with a factory for its backend.
 *
 * It covers the union of what the existing per-backend specs assert PLUS the
 * behaviors the shared kernel makes parity-critical: clone-on-store/read (now
 * structural via the byte boundary), promote atomicity + the exact missing-pend
 * error, drain-before-yield iteration, and a `BlockStorage`-level slice that
 * guards the `meta.ranges` open-ended seeding invariant, tombstone read-back,
 * and the exact id population `listBlockIds` yields on the node path.
 *
 * A backend that keeps its data across a reopen passes `{ persistent: true }`, which adds the
 * flush contract's durability case: every write resolved before `flush()` is read back by a fresh
 * store over the same location.
 */
export function runRawStorageConformance(
	name: string,
	makeStorage: () => Promise<ConformanceHarness>,
	options: ConformanceOptions = {}
): void {
	describe(name, () => {
		let harness: ConformanceHarness;
		let storage: IRawStorage;

		beforeEach(async () => {
			harness = await makeStorage();
			storage = harness.storage;
		});

		afterEach(async () => {
			await harness.cleanup();
		});

		// --- Metadata ---

		it('getMetadata returns undefined on a miss', async () => {
			expect(await storage.getMetadata('absent' as BlockId)).to.equal(undefined);
		});

		it('metadata round-trips, including a one-element open-ended range', async () => {
			const blockId = 'meta-block' as BlockId;
			// [1, 3] is a bounded range; [5] is OPEN-ENDED (undefined upper bound). The byte
			// codec must preserve the open-ended encoding exactly — no range normalization.
			const meta: BlockMetadata = { ranges: [[1, 3], [5]], latest: { rev: 5, actionId: 'tx:a5' as ActionId } };

			await storage.saveMetadata(blockId, meta);
			const got = await storage.getMetadata(blockId);

			expect(got).to.deep.equal({ ranges: [[1, 3], [5]], latest: { rev: 5, actionId: 'tx:a5' } });
		});

		// --- Revisions ---

		it('getRevision returns undefined on a miss', async () => {
			expect(await storage.getRevision('block' as BlockId, 1)).to.equal(undefined);
		});

		it('revision round-trips', async () => {
			const blockId = 'rev-block' as BlockId;
			await storage.saveRevision(blockId, 7, 'tx:a7' as ActionId);
			expect(await storage.getRevision(blockId, 7)).to.equal('tx:a7');
		});

		// 9, 10 and 100 because a backend that keeps revisions under their decimal spelling sorts them
		// by name as 10, 100, 9. Flushed, so a backend that holds writes in memory answers from its store.
		const saveSparseRevisions = async (blockId: BlockId) => {
			for (const rev of [1, 2, 4, 9, 10, 100]) {
				await storage.saveRevision(blockId, rev, `a${rev}` as ActionId);
			}
			await storage.flush();
		};

		it('listRevisions is ascending by number, inclusive on both bounds, and skips sparse gaps', async () => {
			const blockId = 'list-asc' as BlockId;
			await saveSparseRevisions(blockId);

			const revs = await collect(storage.listRevisions(blockId, 1, 100));
			expect(revs).to.deep.equal([
				{ rev: 1, actionId: 'a1' },
				{ rev: 2, actionId: 'a2' },
				{ rev: 4, actionId: 'a4' },
				{ rev: 9, actionId: 'a9' },
				{ rev: 10, actionId: 'a10' },
				{ rev: 100, actionId: 'a100' }
			]);
		});

		it('listRevisions descends when startRev > endRev (bounds still inclusive)', async () => {
			const blockId = 'list-desc' as BlockId;
			await saveSparseRevisions(blockId);

			const revs = await collect(storage.listRevisions(blockId, 100, 2));
			expect(revs).to.deep.equal([
				{ rev: 100, actionId: 'a100' },
				{ rev: 10, actionId: 'a10' },
				{ rev: 9, actionId: 'a9' },
				{ rev: 4, actionId: 'a4' },
				{ rev: 2, actionId: 'a2' }
			]);
		});

		it('listRevisions with a single inclusive bound yields that one rev', async () => {
			const blockId = 'list-single' as BlockId;
			await storage.saveRevision(blockId, 3, 'a3' as ActionId);
			expect(await collect(storage.listRevisions(blockId, 3, 3))).to.deep.equal([{ rev: 3, actionId: 'a3' }]);
		});

		it('listRevisions is scoped to one blockId (a second block does not leak in)', async () => {
			const a = 'scope-a' as BlockId;
			const b = 'scope-b' as BlockId;
			await storage.saveRevision(a, 1, 'a1' as ActionId);
			await storage.saveRevision(b, 1, 'b1' as ActionId);
			await storage.saveRevision(b, 2, 'b2' as ActionId);

			expect(await collect(storage.listRevisions(a, 1, 5))).to.deep.equal([{ rev: 1, actionId: 'a1' }]);
		});

		it('listRevisions over an empty range yields nothing', async () => {
			expect(await collect(storage.listRevisions('empty' as BlockId, 1, 10))).to.deep.equal([]);
		});

		it('listRevisions tolerates awaits interleaved between yields (drain-before-yield)', async () => {
			const blockId = 'drain-revs' as BlockId;
			await storage.saveRevision(blockId, 1, 'a1' as ActionId);
			await storage.saveRevision(blockId, 2, 'a2' as ActionId);
			await storage.saveRevision(blockId, 3, 'a3' as ActionId);

			const seen: Array<[number, ActionId]> = [];
			for await (const { rev, actionId } of storage.listRevisions(blockId, 1, 3)) {
				// An unrelated storage read between yields would auto-commit / invalidate a
				// native cursor that straddled the await, if the driver failed to drain first.
				await storage.getMetadata('other' as BlockId);
				seen.push([rev, actionId]);
			}
			expect(seen).to.deep.equal([[1, 'a1'], [2, 'a2'], [3, 'a3']]);
		});

		// --- Pending transactions ---

		it('getPendingTransaction returns undefined on a miss', async () => {
			expect(await storage.getPendingTransaction('block' as BlockId, 'a' as ActionId)).to.equal(undefined);
		});

		it('pending transaction round-trips', async () => {
			const blockId = 'pend-block' as BlockId;
			const transform: Transform = { insert: makeBlock('pend-block', { items: ['x'] }) };
			await storage.savePendingTransaction(blockId, 'a1' as ActionId, transform);
			expect(await storage.getPendingTransaction(blockId, 'a1' as ActionId)).to.deep.equal(transform);
		});

		it('listPendingTransactions is scoped to one block', async () => {
			const a = 'pend-a' as BlockId;
			const b = 'pend-b' as BlockId;
			await storage.savePendingTransaction(a, 'a1' as ActionId, { delete: true });
			await storage.savePendingTransaction(a, 'a2' as ActionId, { delete: true });
			await storage.savePendingTransaction(b, 'b1' as ActionId, { delete: true });

			const ids = new Set(await collect(storage.listPendingTransactions(a)));
			expect(ids).to.deep.equal(new Set(['a1', 'a2']));
		});

		it('deletePendingTransaction removes the pending entry', async () => {
			const blockId = 'pend-del' as BlockId;
			await storage.savePendingTransaction(blockId, 'a1' as ActionId, { delete: true });
			await storage.deletePendingTransaction(blockId, 'a1' as ActionId);

			expect(await storage.getPendingTransaction(blockId, 'a1' as ActionId)).to.equal(undefined);
			expect(await collect(storage.listPendingTransactions(blockId))).to.deep.equal([]);
		});

		it('deletePendingTransaction on an absent entry is a tolerated no-op', async () => {
			// Load-bearing across backends: the commit path deletes a pending record it has NOT
			// checked for presence — `StorageRepo.dropUnpromotablePendings` over a whole batch, and
			// `BlockStorage.saveForwardRevision` maintaining Invariant P — so a backend that threw
			// (or rejected) on a miss would turn every ordinary commit into a logged failure.
			const blockId = 'pend-del-absent' as BlockId;
			await storage.deletePendingTransaction(blockId, 'never-pended' as ActionId);

			// Also a no-op beside a LIVE pending for a different action: the delete must be scoped
			// to its action id, never a per-block clear.
			await storage.savePendingTransaction(blockId, 'a1' as ActionId, { delete: true });
			await storage.deletePendingTransaction(blockId, 'other' as ActionId);
			expect(await storage.getPendingTransaction(blockId, 'a1' as ActionId)).to.deep.equal({ delete: true });

			// Idempotent: deleting the same entry twice is fine.
			await storage.deletePendingTransaction(blockId, 'a1' as ActionId);
			await storage.deletePendingTransaction(blockId, 'a1' as ActionId);
			expect(await collect(storage.listPendingTransactions(blockId))).to.deep.equal([]);
		});

		it('listPendingTransactions tolerates awaits interleaved between yields (drain-before-yield)', async () => {
			const blockId = 'drain-pend' as BlockId;
			await storage.savePendingTransaction(blockId, 'a1' as ActionId, { delete: true });
			await storage.savePendingTransaction(blockId, 'a2' as ActionId, { delete: true });

			const seen: ActionId[] = [];
			for await (const id of storage.listPendingTransactions(blockId)) {
				await storage.getMetadata('other' as BlockId);
				seen.push(id);
			}
			expect(new Set(seen)).to.deep.equal(new Set(['a1', 'a2']));
		});

		// --- Committed transactions ---

		it('getTransaction returns undefined on a miss', async () => {
			expect(await storage.getTransaction('block' as BlockId, 'a' as ActionId)).to.equal(undefined);
		});

		it('committed transaction round-trips', async () => {
			const blockId = 'tx-block' as BlockId;
			const transform: Transform = { updates: [['items', 0, 0, ['y']]] };
			await storage.saveTransaction(blockId, 'a1' as ActionId, transform);
			expect(await storage.getTransaction(blockId, 'a1' as ActionId)).to.deep.equal(transform);
		});

		// --- Commit proofs (their own (blockId, rev)-keyed store) ---

		it('getBlockProof returns undefined on a miss', async () => {
			expect(await storage.getBlockProof('block' as BlockId, 1)).to.equal(undefined);
		});

		it('commit proof round-trips', async () => {
			const blockId = 'proof-block' as BlockId;
			const proof = makeProof('rt');
			await storage.saveBlockProof(blockId, 5, proof);
			expect(await storage.getBlockProof(blockId, 5)).to.deep.equal(proof);
		});

		it('proofs are per-block and per-revision', async () => {
			const a = 'proof-a' as BlockId;
			const b = 'proof-b' as BlockId;
			await storage.saveBlockProof(a, 1, makeProof('a1'));
			await storage.saveBlockProof(a, 2, makeProof('a2'));
			await storage.saveBlockProof(b, 1, makeProof('b1'));

			expect((await storage.getBlockProof(a, 1))!.messageHash).to.equal('hash-a1');
			expect((await storage.getBlockProof(a, 2))!.messageHash).to.equal('hash-a2');
			expect((await storage.getBlockProof(b, 1))!.messageHash).to.equal('hash-b1');
			expect(await storage.getBlockProof(a, 3), 'an unwritten rev on a block that has proofs')
				.to.equal(undefined);
		});

		it('a later save replaces the proof for that revision only', async () => {
			const blockId = 'proof-replace' as BlockId;
			await storage.saveBlockProof(blockId, 1, makeProof('first'));
			await storage.saveBlockProof(blockId, 2, makeProof('other-rev'));
			await storage.saveBlockProof(blockId, 1, makeProof('second'));

			expect((await storage.getBlockProof(blockId, 1))!.messageHash).to.equal('hash-second');
			expect((await storage.getBlockProof(blockId, 2))!.messageHash).to.equal('hash-other-rev');
		});

		// The whole point of giving proofs their own store: an action id is chosen by whoever
		// originates a write (a client's `pend`, a peer's restore archive) and is never
		// re-derived or format-checked by the storing node, so a transaction may legitimately
		// be named `~proof:<N>` — the id proofs USED to be filed under in the transactions
		// store. Neither write may disturb the other, in either arrival order.
		it('a transaction named `~proof:<N>` and the proof for revision N do not collide', async () => {
			const blockId = 'proof-collide' as BlockId;
			const collidingId = '~proof:5' as ActionId;
			const transform: Transform = { insert: makeBlock('proof-collide', { items: ['committed'] }) };

			// Order A: committed transform first, then the proof.
			await storage.saveTransaction(blockId, collidingId, transform);
			await storage.saveBlockProof(blockId, 5, makeProof('A'));
			expect(await storage.getTransaction(blockId, collidingId), 'the committed transform survives')
				.to.deep.equal(transform);
			expect((await storage.getBlockProof(blockId, 5))!.messageHash, 'the proof is stored')
				.to.equal('hash-A');

			// Order B: proof first, then a transaction under the colliding id.
			const other = 'proof-collide-b' as BlockId;
			await storage.saveBlockProof(other, 5, makeProof('B'));
			await storage.saveTransaction(other, collidingId, transform);
			expect((await storage.getBlockProof(other, 5))!.messageHash, 'the proof survives')
				.to.equal('hash-B');
			expect(await storage.getTransaction(other, collidingId), 'the transform is stored')
				.to.deep.equal(transform);
		});

		it('saveBlockProof snapshots — a later caller mutation does not corrupt stored state', async () => {
			const blockId = 'proof-clone' as BlockId;
			const proof = makeProof('clone');
			await storage.saveBlockProof(blockId, 1, proof);

			proof.peerIds.push('peer-c');
			proof.messageHash = 'hash-mutated';

			const stored = await storage.getBlockProof(blockId, 1);
			expect(stored!.peerIds).to.deep.equal(['peer-a', 'peer-b']);
			expect(stored!.messageHash).to.equal('hash-clone');
		});

		// One proof covers every block its commit changed, and lists them all; a copy per block grew
		// a commit's stored bytes with the square of its size (GitHub #60).
		it('a proof saved for several blocks is stored once, and each revision refers to it', async () => {
			const proof = makeProof('shared');
			const blockIds = ['shared-a', 'shared-b', 'shared-c'] as BlockId[];
			for (const blockId of blockIds) await storage.saveBlockProof(blockId, 2, proof);

			expect(await storage.getCommitProof(proof.messageHash), 'the proof is stored under its message hash')
				.to.deep.equal(proof);
			for (const blockId of blockIds) {
				expect(await storage.getProofEntry(blockId, 2), `${blockId}'s entry`).to.deep.equal({ proofRef: proof.messageHash });
				expect(await storage.getBlockProof(blockId, 2), `${blockId}'s proof`).to.deep.equal(proof);
			}
		});

		it('an entry holding a whole proof, as an earlier build wrote it, reads back as that proof', async () => {
			const blockId = 'proof-legacy' as BlockId;
			const proof = makeProof('legacy');
			await storage.saveProofEntry(blockId, 3, proof);
			expect(await storage.getBlockProof(blockId, 3)).to.deep.equal(proof);
		});

		// --- Commit proofs by message hash (their own store, not scoped to a block) ---

		it('getCommitProof returns undefined on a miss', async () => {
			expect(await storage.getCommitProof('zCommitProofMiss')).to.equal(undefined);
		});

		// A real message hash is base58, but the store is keyed by any string, so a key holding path
		// characters — and the spelling a backend might escape it to — are two keys like any others.
		it('commit proof round-trips under its message hash, and distinct keys stay distinct', async () => {
			const keys = ['zCommitProofRoundTrip', '../escape', '%2E%2E%2Fescape'];
			for (const key of keys) await storage.saveCommitProof(key, { ...makeProof(key), messageHash: key });
			for (const key of keys) {
				expect(await storage.getCommitProof(key), key).to.deep.equal({ ...makeProof(key), messageHash: key });
			}
		});

		// A message hash and a block id are both strings, so a block may share its id with a hash.
		// The two proof stores must still be separate keyspaces.
		it('a commit proof under hash X and the proof for a revision of block X do not see each other', async () => {
			const shared = 'zCommitKeyspace';
			await storage.saveCommitProof(shared, makeProof('by-hash'));
			expect(await storage.getBlockProof(shared as BlockId, 1), 'no proof for the block').to.equal(undefined);

			await storage.saveBlockProof(shared as BlockId, 1, makeProof('by-block'));
			expect((await storage.getCommitProof(shared))!.messageHash, 'the commit proof is untouched').to.equal('hash-by-hash');
			expect((await storage.getBlockProof(shared as BlockId, 1))!.messageHash, 'the block proof is stored').to.equal('hash-by-block');
		});

		// --- Materialized blocks ---

		it('getMaterializedBlock returns undefined on a miss', async () => {
			expect(await storage.getMaterializedBlock('block' as BlockId, 'a' as ActionId)).to.equal(undefined);
		});

		it('materialized block round-trips', async () => {
			const blockId = 'mat-block' as BlockId;
			const block = makeBlock('mat-block', { items: ['z'] });
			await storage.saveMaterializedBlock(blockId, 'a1' as ActionId, block);
			expect(await storage.getMaterializedBlock(blockId, 'a1' as ActionId)).to.deep.equal(block);
		});

		it('saveMaterializedBlock(undefined) deletes; a subsequent get returns undefined', async () => {
			const blockId = 'mat-del' as BlockId;
			await storage.saveMaterializedBlock(blockId, 'a1' as ActionId, makeBlock('mat-del'));
			await storage.saveMaterializedBlock(blockId, 'a1' as ActionId, undefined);
			expect(await storage.getMaterializedBlock(blockId, 'a1' as ActionId)).to.equal(undefined);
		});

		// --- Promote (the only cross-key atomic op) ---

		it('promotePendingTransaction moves pending → committed atomically', async () => {
			const blockId = 'promote-block' as BlockId;
			const transform: Transform = { insert: makeBlock('promote-block') };
			await storage.savePendingTransaction(blockId, 'a1' as ActionId, transform);

			await storage.promotePendingTransaction(blockId, 'a1' as ActionId);

			expect(await storage.getTransaction(blockId, 'a1' as ActionId), 'committed after promote').to.deep.equal(transform);
			expect(await storage.getPendingTransaction(blockId, 'a1' as ActionId), 'pending removed after promote').to.equal(undefined);
		});

		it('promotePendingTransaction throws the exact message when no pending entry exists', async () => {
			const blockId = 'promote-missing' as BlockId;
			const error = await rejection(storage.promotePendingTransaction(blockId, 'nope' as ActionId));
			expect(error, 'promote of a missing pending throws').to.be.instanceOf(Error);
			expect((error as Error).message).to.equal(`Pending action nope not found for block ${blockId}`);
		});

		// --- deleteBlock (the one operation that takes bytes back off a node) ---

		it('deleteBlock removes every block-scoped store\'s records for its block and leaves another block\'s untouched', async () => {
			const gone = 'del-gone' as BlockId;
			const kept = 'del-kept' as BlockId;
			const transform: Transform = { insert: makeBlock('del-tx', { items: ['x'] }) };
			// ONE proof for both blocks, so its body in the commit proofs store is shared: deleting
			// `gone` must take `gone`'s proofs-store ENTRIES and leave that body, which is what keeps
			// `kept`'s proof readable. A backend whose key range is one off takes the body with it.
			const proof = makeProof('shared');

			for (const blockId of [gone, kept]) {
				await storage.saveMetadata(blockId, { ranges: [[1, 3]], latest: { rev: 2, actionId: 'a2' as ActionId } });
				for (const rev of [1, 2]) {
					await storage.saveRevision(blockId, rev, `a${rev}` as ActionId);
					await storage.saveBlockProof(blockId, rev, proof);
				}
				await storage.savePendingTransaction(blockId, 'pend-1' as ActionId, transform);
				await storage.saveTransaction(blockId, 'a2' as ActionId, transform);
				await storage.saveMaterializedBlock(blockId, 'a2' as ActionId, makeBlock(blockId));
			}

			await storage.deleteBlock(gone);

			expect(await storage.getMetadata(gone), 'metadata').to.equal(undefined);
			expect(await storage.getRevision(gone, 1), 'revision 1').to.equal(undefined);
			expect(await storage.getRevision(gone, 2), 'revision 2').to.equal(undefined);
			expect(await collect(storage.listRevisions(gone, 1, 3)), 'revision listing').to.deep.equal([]);
			expect(await storage.getProofEntry(gone, 2), 'proofs-store entry').to.equal(undefined);
			expect(await storage.getBlockProof(gone, 2), 'resolved proof').to.equal(undefined);
			expect(await storage.getPendingTransaction(gone, 'pend-1' as ActionId), 'pending transform').to.equal(undefined);
			expect(await collect(storage.listPendingTransactions(gone)), 'pending listing').to.deep.equal([]);
			expect(await storage.getTransaction(gone, 'a2' as ActionId), 'committed transform').to.equal(undefined);
			expect(await storage.getMaterializedBlock(gone, 'a2' as ActionId), 'materialized block').to.equal(undefined);

			expect(await storage.getMetadata(kept), 'kept metadata').to.deep.equal({ ranges: [[1, 3]], latest: { rev: 2, actionId: 'a2' } });
			expect(await storage.getRevision(kept, 1), 'kept revision 1').to.equal('a1');
			expect(await storage.getRevision(kept, 2), 'kept revision 2').to.equal('a2');
			expect(await storage.getBlockProof(kept, 2), 'kept proof still resolves through the shared body').to.deep.equal(proof);
			expect(await storage.getPendingTransaction(kept, 'pend-1' as ActionId), 'kept pending transform').to.deep.equal(transform);
			expect(await storage.getTransaction(kept, 'a2' as ActionId), 'kept committed transform').to.deep.equal(transform);
			expect(await storage.getMaterializedBlock(kept, 'a2' as ActionId), 'kept materialized block').to.deep.equal(makeBlock(kept));

			if (typeof storage.listBlockIds === 'function') {
				expect(new Set(await collect(storage.listBlockIds())), 'listing after the delete').to.deep.equal(new Set([kept]));
			}
		});

		it('deleteBlock is idempotent and finishes a half-done delete', async () => {
			const twice = 'del-twice' as BlockId;
			const halfDone = 'del-half' as BlockId;
			const transform: Transform = { insert: makeBlock('del-half') };

			// Called again on a block it already emptied: resolves, removes nothing, throws nothing.
			await storage.saveMetadata(twice, { ranges: [[1]], latest: { rev: 1, actionId: 'a1' as ActionId } });
			await storage.saveRevision(twice, 1, 'a1' as ActionId);
			await storage.deleteBlock(twice);
			await storage.deleteBlock(twice);
			expect(await storage.getMetadata(twice), 'metadata after two deletes').to.equal(undefined);
			expect(await storage.getRevision(twice, 1), 'revision after two deletes').to.equal(undefined);

			// The state a crash between the two halves of a delete leaves: content with no metadata.
			// Writing the content without metadata reproduces it at this layer, and re-running the
			// delete must take it — which is what lets a sweep resume after a restart.
			await storage.saveRevision(halfDone, 7, 'a7' as ActionId);
			await storage.saveTransaction(halfDone, 'a7' as ActionId, transform);
			await storage.savePendingTransaction(halfDone, 'pend-1' as ActionId, transform);
			await storage.saveMaterializedBlock(halfDone, 'a7' as ActionId, makeBlock(halfDone));
			expect(await storage.getMetadata(halfDone), 'no metadata was written').to.equal(undefined);

			await storage.deleteBlock(halfDone);

			expect(await storage.getRevision(halfDone, 7), 'revision of a metadata-less block').to.equal(undefined);
			expect(await storage.getTransaction(halfDone, 'a7' as ActionId), 'committed transform of a metadata-less block').to.equal(undefined);
			expect(await collect(storage.listPendingTransactions(halfDone)), 'pending listing of a metadata-less block').to.deep.equal([]);
			expect(await storage.getMaterializedBlock(halfDone, 'a7' as ActionId), 'materialization of a metadata-less block').to.equal(undefined);

			// A block this store has never held: quiet success, not a throw.
			await storage.deleteBlock('del-never-seen' as BlockId);
		});

		// --- Identifiers (Invariant 7; each rule's own edges are pinned in db-core's
		// `block-id.spec.ts` / `action-id.spec.ts`) ---

		// One set of names for every backend, because the enforcement is shared
		// (`KvRawStorage.checkedId` / `checkedActionId` / `checkedRev`) and the point here is the
		// CONSEQUENCE, over all three identifiers: the write is refused, the READ is refused too, and
		// the store is still usable. Refusing above the write group is what buys that last part — a
		// throw from inside a commit would latch the store failed and refuse every later write, which
		// is exactly what a peer naming `../escaped` must not be able to do to a node. The read half
		// is not redundant with the write half: reads do not go through the filesystem backend's
		// write-ahead log at all, so its containment guard is not on that path and an unchecked name
		// there returned the contents of a `.json` file outside the store.
		it('refuses a write or a read under a name that is not inside the store, and stays usable', async () => {
			const escaping = '../escaped';
			const transform: Transform = { insert: makeBlock('escaped') };
			const meta: BlockMetadata = { ranges: [[1, 1]], latest: { rev: 1, actionId: 'a1' as ActionId } };
			const held = 'held' as BlockId;

			expect(await rejection(storage.savePendingTransaction(escaping as BlockId, 'tx-abc' as ActionId, transform)),
				'a pend under an escaping BLOCK id is refused').to.be.instanceOf(InvalidBlockIdError);
			expect(await rejection(storage.getMetadata(escaping as BlockId)),
				'a READ under an escaping block id is refused too').to.be.instanceOf(InvalidBlockIdError);

			expect(await rejection(storage.savePendingTransaction(held, escaping as ActionId, transform)),
				'a pend under an escaping ACTION id is refused').to.be.instanceOf(InvalidActionIdError);
			expect(await rejection(storage.getPendingTransaction(held, escaping as ActionId)),
				'a READ under an escaping action id is refused too').to.be.instanceOf(InvalidActionIdError);

			expect(await rejection(storage.saveRevision(held, escaping as unknown as number, 'tx-abc' as ActionId)),
				'a revision write under a non-numeric REV is refused').to.be.instanceOf(InvalidRevisionError);
			expect(await rejection(storage.getRevision(held, escaping as unknown as number)),
				'a READ under a non-numeric rev is refused too').to.be.instanceOf(InvalidRevisionError);

			// The refusals cost the store nothing: a later write is taken and read back. Were a check
			// inside the write group instead, the store would have latched failed and refused this.
			await storage.saveMetadata('kept' as BlockId, meta);
			await storage.flush();
			expect(await storage.getMetadata('kept' as BlockId), 'the store took a later write').to.deep.equal(meta);
		});

		// --- Clone-on-store / clone-on-read (now structural via the byte boundary) ---

		it('saveMetadata snapshots — a later caller mutation does not corrupt stored state', async () => {
			const blockId = 'clone-meta' as BlockId;
			const meta: BlockMetadata = { ranges: [[1, 2]], latest: { rev: 1, actionId: 'a1' as ActionId } };
			await storage.saveMetadata(blockId, meta);

			// Mutate the caller's object AFTER saving — must not reach stored state.
			meta.ranges.push([9, 10]);
			meta.latest!.rev = 99;

			const stored = await storage.getMetadata(blockId);
			expect(stored).to.deep.equal({ ranges: [[1, 2]], latest: { rev: 1, actionId: 'a1' } });
		});

		it('savePendingTransaction / saveTransaction snapshot — a later caller mutation does not corrupt stored state', async () => {
			const blockId = 'clone-tx' as BlockId;
			const pend: Transform = { insert: makeBlock('clone-tx', { items: ['p-original'] }) };
			const committed: Transform = { insert: makeBlock('clone-tx', { items: ['c-original'] }) };
			await storage.savePendingTransaction(blockId, 'p1' as ActionId, pend);
			await storage.saveTransaction(blockId, 'c1' as ActionId, committed);

			// Mutate both caller references AFTER saving — neither must reach stored state.
			(pend.insert as IBlock & { items: string[] }).items.push('mutated');
			pend.delete = true;
			(committed.insert as IBlock & { items: string[] }).items.push('mutated');

			const storedPend = await storage.getPendingTransaction(blockId, 'p1' as ActionId);
			expect((storedPend!.insert as IBlock & { items: string[] }).items).to.deep.equal(['p-original']);
			expect(storedPend!.delete).to.equal(undefined);
			const storedCommitted = await storage.getTransaction(blockId, 'c1' as ActionId);
			expect((storedCommitted!.insert as IBlock & { items: string[] }).items).to.deep.equal(['c-original']);
		});

		it('getMetadata returns an independent copy each read (mutating one does not affect another)', async () => {
			const blockId = 'clone-meta-read' as BlockId;
			await storage.saveMetadata(blockId, { ranges: [[1, 2]], latest: { rev: 1, actionId: 'a1' as ActionId } });

			const first = await storage.getMetadata(blockId);
			first!.ranges.push([9, 10]);

			const second = await storage.getMetadata(blockId);
			expect(second!.ranges).to.deep.equal([[1, 2]]);
		});

		it('saveMaterializedBlock snapshots and getMaterializedBlock returns a fresh object', async () => {
			const blockId = 'clone-mat' as BlockId;
			const block = makeBlock('clone-mat', { items: ['original'] });
			await storage.saveMaterializedBlock(blockId, 'a1' as ActionId, block);

			// Mutate the caller's block after saving.
			(block as IBlock & { items: string[] }).items.push('mutated');

			const stored = await storage.getMaterializedBlock(blockId, 'a1' as ActionId) as IBlock & { items: string[] };
			expect(stored.items, 'stored copy unaffected by post-save mutation').to.deep.equal(['original']);

			// Mutate a returned copy; a fresh get is unaffected.
			stored.items.push('mutated-again');
			const reread = await storage.getMaterializedBlock(blockId, 'a1' as ActionId) as IBlock & { items: string[] };
			expect(reread.items, 'fresh read unaffected by mutation of a prior read').to.deep.equal(['original']);
		});

		// --- getStoreIdentity (optional; only when the backend implements it) ---

		it('getStoreIdentity is a stable, scheme-prefixed, non-empty string', async function () {
			const getStoreIdentity = storage.getStoreIdentity;
			if (typeof getStoreIdentity !== 'function') {
				this.skip();
			} else {
				const first = getStoreIdentity.call(storage);
				expect(first, 'identity is a non-empty string').to.be.a('string').and.not.equal('');
				expect(first, 'identity is scheme-prefixed').to.include(':');
				expect(getStoreIdentity.call(storage), 'identity is stable across calls').to.equal(first);
			}
		});

		// --- listBlockIds (optional; only when the driver implements it) ---

		it('listBlockIds yields exactly the blocks with metadata', async function () {
			const listBlockIds = storage.listBlockIds;
			if (typeof listBlockIds !== 'function') {
				this.skip();
			} else {
				await storage.saveMetadata('b1' as BlockId, { ranges: [], latest: undefined });
				await storage.saveMetadata('b2' as BlockId, { ranges: [], latest: undefined });
				// RAW-DRIVER LAYER: this pends straight through the driver, which writes no metadata, so
				// the block is not enumerated. It is NOT the node's behavior — a pend through
				// `BlockStorage` seeds metadata first, and IS enumerated. See the parity case below.
				await storage.savePendingTransaction('pending-only' as BlockId, 'x' as ActionId, { delete: true });

				const ids = new Set(await collect(listBlockIds.call(storage)));
				expect(ids).to.deep.equal(new Set(['b1', 'b2']));
			}
		});

		it('listBlockIds yields block ids containing `/`, including a block nested inside another', async function () {
			const listBlockIds = storage.listBlockIds;
			if (typeof listBlockIds !== 'function') {
				this.skip();
			} else {
				// The shapes every named block takes: a table header, an index header whose id extends the
				// table's, and the schema catalog.
				const ids = ['default/app/Ledger', 'default/app/Ledger/index/LedgerLatest', 'optimystic/schema'];
				for (const id of ids) {
					await storage.saveMetadata(id as BlockId, { ranges: [], latest: undefined });
				}
				expect(new Set(await collect(listBlockIds.call(storage)))).to.deep.equal(new Set(ids));
			}
		});

		it('listBlockIds yields nothing for an empty store', async function () {
			const listBlockIds = storage.listBlockIds;
			if (typeof listBlockIds !== 'function') {
				this.skip();
			} else {
				expect(await collect(listBlockIds.call(storage))).to.deep.equal([]);
			}
		});

		// --- BlockStorage-level parity slice (over the same driver) ---

		it('BlockStorage pend → commit seeds open-ended ranges [[E]] (never [[0]]) and getBlock serves it', async () => {
			const blockId = 'parity-commit' as BlockId;
			const repo = new StorageRepo(storage);

			await repo.pend({
				actionId: 'a1' as ActionId,
				transforms: makeInsertTransforms(blockId, makeBlock('parity-commit', { items: [] })),
				policy: 'c'
			});
			const commit = await repo.commit({ actionId: 'a1' as ActionId, blockIds: [blockId], tailId: blockId, rev: 1 });
			expect(commit.success, 'commit succeeded').to.equal(true);

			const meta = await storage.getMetadata(blockId);
			expect(meta!.latest?.rev).to.equal(1);
			// Open-ended from the earliest committed rev E=1 — NOT the over-claim [[0]].
			expect(meta!.ranges, 'coverage open-ended from E=1').to.deep.equal([[1]]);

			const got = await new BlockStorage(blockId, storage).getBlock();
			expect(got?.block.header.id, 'committed block served').to.equal('parity-commit');
		});

		// The population `listBlockIds` really yields on the node path, pinned per backend. The startup
		// owned-block seed (`seedOwnedBlocksFromStorage`) adds every enumerated id to the resilience
		// monitors' tracked set, and `BlockStorage.savePendingTransaction` seeds metadata for a block
		// that has none — so a pend-only block IS enumerated and IS seeded. The interface doc forbids
		// filtering that out by reading each block's metadata (a per-block read at startup); this case
		// is what stops a backend from "helpfully" adding such a filter.
		it('listBlockIds enumerates a BlockStorage pend-only block (metadata seeded before the transform)', async function () {
			const listBlockIds = storage.listBlockIds;
			if (typeof listBlockIds !== 'function') {
				this.skip();
			} else {
				const committed = 'parity-list-committed' as BlockId;
				const pendOnly = 'parity-list-pend-only' as BlockId;
				const repo = new StorageRepo(storage);

				await repo.pend({
					actionId: 'a1' as ActionId,
					transforms: makeInsertTransforms(committed, makeBlock('parity-list-committed', { items: [] })),
					policy: 'c'
				});
				await repo.commit({ actionId: 'a1' as ActionId, blockIds: [committed], tailId: committed, rev: 1 });

				await repo.pend({
					actionId: 'a2' as ActionId,
					transforms: makeInsertTransforms(pendOnly, makeBlock('parity-list-pend-only', { items: [] })),
					policy: 'c'
				});
				expect(await storage.getMetadata(pendOnly), 'pend seeded metadata for a block that had none').to.exist;

				expect(new Set(await collect(listBlockIds.call(storage)))).to.deep.equal(new Set([committed, pendOnly]));
			}
		});

		it('BlockStorage saveReplica → saveDeletion reads the tombstoned rev back as undefined', async () => {
			const blockId = 'parity-tombstone' as BlockId;
			const bs = new BlockStorage(blockId, storage);

			await withBlockWriteLatch(blockId, l =>
				bs.saveReplica(makeBlock('parity-tombstone', { items: ['live'] }), { rev: 1, actionId: 'r1' as ActionId }, undefined, l));
			const meta = await storage.getMetadata(blockId);
			// saveReplica seeds open-ended coverage anchored at the replica rev, never [[0]].
			expect(meta!.ranges, 'replica seeds open-ended [[1]]').to.deep.equal([[1]]);

			const latest = await withBlockWriteLatch(blockId, l => bs.saveDeletion({ rev: 2, actionId: 'd2' as ActionId }, l));
			expect(latest.rev).to.equal(2);

			// getBlock at the tombstone rev reverse-applies { delete: true } → absent block.
			expect(await bs.getBlock(), 'tombstoned rev reads back undefined').to.equal(undefined);
			// The prior revision still materializes.
			expect((await bs.getBlock(1))?.block.header.id, 'rev 1 still serves the live block').to.equal('parity-tombstone');
		});

		// --- Flush (persistent backends only) ---

		if (options.persistent) {
			it('every write resolved before flush() is read back by a fresh store over the same location', async () => {
				if (!harness.reopen) {
					throw new Error(`${name} is registered { persistent: true } but its harness supplies no reopen()`);
				}
				const blockId = 'flush-block' as BlockId;
				const promoted = 'flush-promoted' as ActionId;
				const deleted = 'flush-deleted' as ActionId;
				const committed = 'flush-committed' as ActionId;
				const removed = 'flush-removed' as ActionId;
				const meta: BlockMetadata = { ranges: [[1]], latest: { rev: 1, actionId: committed } };
				const block = makeBlock('flush-block', { items: ['kept'] });
				const proof = makeProof('flush');
				const commitProof = { ...makeProof('flush-commit'), messageHash: 'zFsyncCommitProof' };

				await storage.saveMetadata(blockId, meta);
				await storage.saveRevision(blockId, 1, committed);
				await storage.savePendingTransaction(blockId, promoted, { insert: makeBlock('promoted') });
				await storage.savePendingTransaction(blockId, deleted, { insert: makeBlock('deleted') });
				await storage.promotePendingTransaction(blockId, promoted);
				await storage.deletePendingTransaction(blockId, deleted);
				await storage.saveTransaction(blockId, committed, { insert: block });
				await storage.saveBlockProof(blockId, 1, proof);
				await storage.saveCommitProof(commitProof.messageHash, commitProof);
				await storage.saveMaterializedBlock(blockId, committed, block);
				await storage.saveMaterializedBlock(blockId, removed, makeBlock('removed'));
				await storage.saveMaterializedBlock(blockId, removed);
				await storage.flush();
				// Closed before the second store opens: over a backend that serves unflushed writes from
				// memory, a second store opened beside the first would read the first's memory and prove
				// nothing about what reached the location.
				// NOTE: `close` flushes too, so over a group-committing driver this case proves that flush
				// OR close hands the writes to the location, never that flush alone does. Flush alone is
				// `WriteGroupDriver`'s own spec (`backend.committed` after `flush()`), and what a strict
				// flush alone makes survive a power cut is its power-loss cases over
				// `MemoryBatchBackend({ deferSync: true })` (`powerLoss()`); add to those rather than
				// weakening this one.
				await storage.close?.();

				const reopened = await harness.reopen();

				expect(await reopened.getMetadata(blockId), 'metadata').to.deep.equal(meta);
				expect(await reopened.getRevision(blockId, 1), 'revision').to.equal(committed);
				expect(await reopened.getTransaction(blockId, promoted), 'promoted pending is committed').to.deep.equal({ insert: makeBlock('promoted') });
				expect(await reopened.getPendingTransaction(blockId, promoted), 'promoted pending left the pending store').to.equal(undefined);
				expect(await reopened.getPendingTransaction(blockId, deleted), 'deleted pending').to.equal(undefined);
				expect(await collect(reopened.listPendingTransactions(blockId)), 'pending store is empty').to.deep.equal([]);
				expect(await reopened.getTransaction(blockId, committed), 'committed transaction').to.deep.equal({ insert: block });
				expect(await reopened.getBlockProof(blockId, 1), 'proof').to.deep.equal(proof);
				expect(await reopened.getCommitProof(commitProof.messageHash), 'commit proof').to.deep.equal(commitProof);
				expect(await reopened.getMaterializedBlock(blockId, committed), 'materialized block').to.deep.equal(block);
				expect(await reopened.getMaterializedBlock(blockId, removed), 'deleted materialized block').to.equal(undefined);
			});
		}
	});
}
