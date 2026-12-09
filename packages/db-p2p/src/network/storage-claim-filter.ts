/**
 * Keeps a remote peer's peerStore record from naming this network's storage protocols because of a
 * stream, so that only the peer's own identify can say it serves storage.
 *
 * The key network counts a remote peer as serving this network when its peerStore protocol list
 * names `<prefix>/repo/1.0.0` or `<prefix>/cluster/1.0.0` (`membershipOf` in
 * `libp2p-key-network.ts`). That list has two writers. Identify (and identify-push) `patch`es it with
 * the peer's own complete list on every connection. And libp2p merges a negotiated stream's protocol
 * into it, on both ends: `Connection.recordProtocol`, called from `newStream` and from
 * `onIncomingStream` (`libp2p/dist/src/connection.js`), merges each protocol once per connection
 * (`peerStore.merge(remotePeer, { protocols: [protocol] })`), the latter before the handler is even
 * looked up. On the receiving end that write says something false:
 * a peer that sends this node a request on its `repo` protocol gets `repo` added to its own record
 * here. A machine that holds nothing but reads and writes through a server was therefore classified
 * serving by every server it sent a request to, remembered as such and persisted, and put in cohorts,
 * where every write waited on a member that refuses the `cluster` protocol (84–105 s per write with
 * one unresponsive browser in a cohort, GitHub sereus#63). The same merge is how a stranger, honest
 * or not, got itself counted as a member by opening a stream (docs/internals.md §Network Membership
 * Predicate).
 *
 * So a merge into a remote peer's record that is exactly one of those two protocols resolves without
 * recording it. The wrapper cannot tell `newStream` from `onIncomingStream`, so the dialer's merge is
 * dropped too; that one was true (the remote accepted the protocol) but adds nothing identify does not
 * already record when the connection opens. A dropped merge resolves rather than throwing, so libp2p
 * counts the protocol as recorded for that connection and does not retry it on the next stream.
 *
 * What it costs: a serving peer whose identify failed on a connection is no longer rescued into
 * `serves` by the storage streams exchanged with it, and reads as any peer whose identify failed. And
 * a node on a build without this filter still classifies a client by its streams.
 *
 * `test/libp2p-merges-protocol-per-connection.spec.ts` pins the merge this filter intercepts: that it
 * still goes through `peerStore.merge` in the shape {@link isProtocolOnlyMerge} matches, and that
 * libp2p makes it once per connection rather than once per stream.
 *
 * Imports here are type-only or pure: `libp2p-node-base.ts` is reachable from the react-native entry.
 */

import type { AbortOptions, Peer, PeerData, PeerId, PeerStore } from '@libp2p/interface';
import { createLogger } from '../logger.js';
import { storageServingProtocols } from './storage-protocols.js';

const log = createLogger('storage-claim-filter');

/** The data libp2p's per-connection protocol merge passes: one key, `protocols`, naming one protocol. */
export interface ProtocolOnlyMerge extends PeerData {
	protocols: [string];
}

/**
 * Whether `data` is that merge's shape. Every other merge (identify's, the dial queue's,
 * circuit relay's, `peer-address-book.ts`'s address merges) carries other keys or more protocols.
 */
export function isProtocolOnlyMerge(data: PeerData): data is ProtocolOnlyMerge {
	const keys = Object.keys(data);
	return keys.length === 1 && keys[0] === 'protocols' && data.protocols?.length === 1 && typeof data.protocols[0] === 'string';
}

/** The slice of the peerStore the filter wraps and reads. */
export type StorageClaimFilteredPeerStore = Pick<PeerStore, 'merge' | 'get'>;

/**
 * Wrap `peerStore.merge` so libp2p's protocol merge ({@link isProtocolOnlyMerge}) of one of this network's
 * storage protocols ({@link storageServingProtocols}) into a remote peer's record records nothing.
 * Every other merge passes through unchanged: identify's, address merges, other protocols, and every
 * merge into this node's own record, where libp2p's registrar records each handled protocol in the
 * same one-protocol shape, and which identify advertises.
 *
 * A dropped merge still resolves to the peer's current record (`peerStore.get`), or, when the peer
 * has no record yet, to the record the merge would have made without the protocol. libp2p ignores
 * the value, but a caller of `merge` is owed a `Peer`.
 *
 * Install once, before `node.start()`, on the object libp2p's connections call through:
 * `node.peerStore` is `components.peerStore` (`configureComponent` assigns and returns it). No timer,
 * so nothing to tear down.
 */
export function filterStorageClaimMerges(peerStore: StorageClaimFilteredPeerStore, self: PeerId, protocolPrefix: string): void {
	const selfKey = self.toString();
	const storageProtocols: ReadonlySet<string> = new Set(storageServingProtocols(protocolPrefix));
	const merge = peerStore.merge;

	const isStorageClaim = (id: PeerId, data: PeerData): boolean =>
		isProtocolOnlyMerge(data) && storageProtocols.has(data.protocols[0]) && id.toString() !== selfKey;

	// NOTE: each dropped merge costs one peerStore read (a read lock, a datastore read, a decode). That
	// is less than the merge it replaces, which also rebuilds and rewrites the record, and libp2p asks
	// once per connection rather than once per stream; if it ever shows in a phone profile, answer from
	// a remembered `Peer` per peer instead of reading.
	const currentRecord = async (id: PeerId, abort?: AbortOptions): Promise<Peer> => {
		try {
			return await peerStore.get(id, abort);
		} catch (err) {
			// By name, as libp2p tests it: a second copy of `@libp2p/interface` would fail `instanceof`.
			if ((err as Error).name !== 'NotFoundError') throw err;
			return await merge.call(peerStore, id, { protocols: [] }, abort);
		}
	};

	peerStore.merge = async (id: PeerId, data: PeerData, abort?: AbortOptions): Promise<Peer> =>
		isStorageClaim(id, data)
			? await currentRecord(id, abort)
			: await merge.call(peerStore, id, data, abort);

	log('installed protocols=%o', [...storageProtocols]);
}
