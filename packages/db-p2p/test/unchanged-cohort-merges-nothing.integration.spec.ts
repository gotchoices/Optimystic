import { expect } from 'chai';
import { Tree, routingKeyForBlock } from '@optimystic/db-core';
import { waitFor } from '@optimystic/db-core/test';
import { multiaddr } from '@multiformats/multiaddr';
import type { AbortOptions, Peer, PeerData, PeerId } from '@libp2p/interface';
import { createLibp2pNode, type ServingNodeOptions } from '../src/libp2p-node.js';
import type { OptimysticNode } from '../src/optimystic-node.js';
import { pickLocalTcpMultiaddr } from './util/multiaddrs.js';
import { transactorFor } from './util/two-machine-lifecycle.js';

// End-to-end target for `a-commit-skips-the-cohorts-unchanged-address-merges`
// (gotchoices/Optimystic#70).
//
// Every cluster record carries its cohort's addresses, and in the steady state every one of them
// is a set this node has already written for that peer. Measured on this very shape before the
// fix: ONE commit across three nodes sent 32 address merges to the libp2p peer store and 32 of
// the 32 re-merged an identical set, each decoding, re-parsing, re-sorting, re-encoding and
// rewriting the whole peer record (548 of the commit's 1032 `multiaddr()` parses lived in there).
//
// The memo that skips them lives inside `mergePeerAddresses`, and the unit rules for it are in
// `peer-address-book.spec.ts`. This spec exists for what a unit test cannot see: that the commit
// path as a whole, with real records crossing real streams, offers the cohort nothing new — so a
// future caller re-introducing the redundancy from OUTSIDE `mergePeerAddresses` (a second writer
// into the peer store, a producer that renames an address each time it publishes it) trips here
// rather than in a profile.
//
// Gated on OPTIMYSTIC_INTEGRATION=1 like the other real-socket specs:
//   yarn workspace @optimystic/db-p2p test:integration
// Windows (PowerShell):
//   $env:OPTIMYSTIC_INTEGRATION=1; yarn workspace @optimystic/db-p2p test:integration

const NETWORK_NAME = 'unchanged-cohort-merges-it';
const TREE_ID = 'unchanged-cohort-rows';

interface Row {
	key: number;
	value: string;
}

const keyOf = (row: Row) => row.key;

/** Four rows committed as one transaction — the commit shape the 32 merges were measured on. */
const rows = (from: number): Array<[number, Row]> =>
	Array.from({ length: 4 }, (_, i) => [from + i, { key: from + i, value: `row-${from + i}` }]);

/**
 * `peer-address-book.ts`'s merge shape: exactly one key, `multiaddrs`.
 *
 * The same attribution `isProtocolOnlyMerge` makes in `src/network/storage-claim-filter.ts`, from
 * the other end — every address merge libp2p itself makes carries further keys (the dial queue's
 * `metadata` with its last-dial stamp, identify's `protocols`), so a lone `multiaddrs` is ours.
 *
 * NOTE: that attribution is libp2p's current shape, not a guarantee. If a libp2p release starts
 * merging a lone `multiaddrs` of its own, this spec fails with that merge in its message rather
 * than with one of ours; read the failing line's addresses before suspecting the memo.
 */
const isAddressMerge = (data: PeerData): boolean => {
	const keys = Object.keys(data);
	return keys.length === 1 && keys[0] === 'multiaddrs';
};

/**
 * Record every address merge each node sends its peer store, until `stop()`.
 *
 * Wrapped outside the node's own `peerStore.merge` wrappers (`throttleProtocolMerges`,
 * `filterStorageClaimMerges`, installed before `node.start()`), which is where a merge that reached
 * the store at all can be counted once. `mergePeerAddresses` reads `host.peerStore.merge` per call,
 * so a wrapper installed this late is seen by the very next offer.
 */
function recordAddressMerges(mesh: OptimysticNode[]): { merges: string[], stop: () => void } {
	const merges: string[] = [];
	const restore: Array<() => void> = [];
	for (const node of mesh) {
		const store = node.peerStore;
		const merge = store.merge;
		store.merge = async (id: PeerId, data: PeerData, options?: AbortOptions): Promise<Peer> => {
			if (isAddressMerge(data)) {
				merges.push(`${node.peerId.toString().substring(0, 12)}→${id.toString().substring(0, 12)}: ${(data.multiaddrs ?? []).map(a => a.toString()).join(',')}`);
			}
			return await merge.call(store, id, data, options);
		};
		restore.push(() => { store.merge = merge; });
	}
	return { merges, stop: () => { for (const undo of restore) undo(); } };
}

describe('An unchanged cohort costs a commit no address merges (real libp2p, three coordinators)', function () {
	this.timeout(180_000);

	before(function () {
		if (!process.env.OPTIMYSTIC_INTEGRATION) this.skip();
	});

	let nodes: OptimysticNode[] = [];

	const clusterPolicy = { allowDownsize: true, sizeTolerance: 1.0, superMajorityThreshold: 0.67 };

	async function spawnNode(overrides: Partial<ServingNodeOptions> = {}): Promise<OptimysticNode> {
		const node = await createLibp2pNode({
			port: 0,
			networkName: NETWORK_NAME,
			bootstrapNodes: [],
			fretProfile: 'edge',
			// Every block's cohort is all three nodes, and every node is responsible for every
			// key: the record therefore crosses all three on each commit, which is what made the
			// redundant merges add up to 32.
			clusterSize: 3,
			responsibilityK: 3,
			clusterPolicy,
			arachnode: { enableRingZulu: true },
			...overrides
		});
		nodes.push(node);
		return node;
	}

	afterEach(async () => {
		const toStop = nodes;
		nodes = [];
		await Promise.allSettled(toStop.map(n => n.stop()));
	});

	/** Three connected nodes that all assemble the same three-member cohort for a probe key. */
	async function stabilizedTrio(): Promise<OptimysticNode[]> {
		const a = await spawnNode();
		const bootstrapAddr = pickLocalTcpMultiaddr(a);
		const b = await spawnNode({ bootstrapNodes: [bootstrapAddr], fretProfile: 'core' });
		const c = await spawnNode({ bootstrapNodes: [bootstrapAddr], fretProfile: 'core' });
		const mesh = [a, b, c];

		const addrs = mesh.map(pickLocalTcpMultiaddr);
		for (let i = 0; i < mesh.length; i++) {
			for (let j = 0; j < mesh.length; j++) {
				if (i === j) continue;
				try { await mesh[i]!.dial(multiaddr(addrs[j]!)); } catch { /* reciprocal dial covers this edge */ }
			}
		}
		await waitFor(() => mesh.every(n => n.getPeers().length >= 2),
			{ timeoutMs: 30_000, intervalMs: 250, description: 'the 3-node mesh connected' });

		// FRET has to settle on all three sides, or the cohort a node assembles mid-test changes
		// and the "unchanged" premise of the assertion is simply not yet true.
		await waitFor(async () => {
			const seen = new Set<string>();
			for (const n of mesh) {
				const ids = Object.keys(await n.keyNetwork.findCluster(routingKeyForBlock('unchanged-cohort-probe')));
				if (ids.length !== mesh.length) return false;
				seen.add([...ids].sort().join(','));
			}
			return seen.size === 1;
		}, { timeoutMs: 60_000, intervalMs: 500, description: 'all three nodes assemble the same 3-peer cohort' });

		return mesh;
	}

	it('a steady-state commit sends no address merge', async function () {
		const mesh = await stabilizedTrio();
		const tree = await Tree.createOrOpen<number, Row>(transactorFor(mesh[0]!, NETWORK_NAME), TREE_ID, keyOf);

		// The warm-up commit is where a cohort's addresses are genuinely learned: before the memo
		// 3 of its 32 merges were new, and the other 29 were already repeats within the one commit.
		await tree.replace(rows(1));

		const counted = recordAddressMerges(mesh);
		try {
			await tree.replace(rows(100));
		} finally {
			counted.stop();
		}

		// Not "fewer": none. Every address in the second commit's records is one its recipient
		// wrote during the first, so the correct number of peer-store writes is zero.
		expect(counted.merges, `a steady-state commit must re-merge nothing; it sent ${counted.merges.length}: ${counted.merges.join(' | ')}`)
			.to.deep.equal([]);
	});
});
