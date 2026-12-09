/**
 * The libp2p-level premise behind `src/network/storage-claim-filter.ts`, pinned as an executable
 * fact: libp2p records a negotiated stream's protocol in the remote peer's peerStore record, on both
 * ends, through `peerStore.merge(remotePeer, { protocols: [protocol] })` — once per connection and
 * protocol since libp2p/js-libp2p#3692 (libp2p 3.5.4), not once per stream.
 *
 * Two plain libp2p nodes over loopback TCP open two streams of one protocol, with each node's
 * `peerStore.merge` wrapped to record what it is called with. No filter is installed.
 *
 * It fails in two ways, and each says what to do:
 * - **The merges are not in the shape `isProtocolOnlyMerge` matches, or go somewhere other than
 *   `peerStore.merge`**: libp2p moved the call, so the storage-claim filter no longer intercepts it,
 *   and a peer that only sends this node storage requests is recorded as serving storage again.
 *   Re-aim the filter at the new call.
 * - **One merge per stream again**: the upstream fix was reverted, so the per-stream peerStore
 *   rewrite that cost about 7% of the JavaScript thread on a Galaxy S7 is back (GitHub #40). The
 *   filter still covers the two storage protocols; every other protocol, the connection monitor's
 *   ping included, pays again. `git log` for `protocol-merge-throttle.ts` has the wrapper that capped
 *   it at one merge per peer and protocol per minute.
 *
 * The counterpart for third-party address learning is `relay-third-party-address-gap.spec.ts`.
 */
import { expect } from 'chai';
import { createLibp2p, type Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import type { PeerData } from '@libp2p/interface';
import { openProtocolStream } from '../src/network/open-protocol-stream.js';
import { registerProtocolHandler } from '../src/network/register-protocol-handler.js';
import { isProtocolOnlyMerge } from '../src/network/storage-claim-filter.js';

const PROTOCOL = '/optimystic-test/merge-per-connection/1.0.0';
const STREAMS = 2;

async function spawnNode(): Promise<Libp2p> {
	return await createLibp2p({
		addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
		transports: [tcp()],
		connectionEncrypters: [noise()],
		streamMuxers: [yamux()]
	});
}

/** Every merge `node`'s peerStore receives that names {@link PROTOCOL}, in the order received. */
function recordProtocolMerges(node: Libp2p): PeerData[] {
	const seen: PeerData[] = [];
	const merge = node.peerStore.merge;
	node.peerStore.merge = async (id, data, options) => {
		if (data.protocols?.includes(PROTOCOL) === true) seen.push(data);
		return await merge.call(node.peerStore, id, data, options);
	};
	return seen;
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('timed out waiting for the listener to handle a stream');
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

describe('libp2p merges a stream\'s protocol into the peerStore once per connection', function () {
	this.timeout(20_000);

	let dialer: Libp2p;
	let listener: Libp2p;

	before(async () => {
		dialer = await spawnNode();
		listener = await spawnNode();
	});

	after(async () => {
		await dialer?.stop();
		await listener?.stop();
	});

	it('once per connection on each end, in the shape the storage-claim filter intercepts', async () => {
		let handled = 0;
		await registerProtocolHandler(listener, PROTOCOL, async stream => {
			handled++;
			await stream.close();
		});
		const dialerMerges = recordProtocolMerges(dialer);
		const listenerMerges = recordProtocolMerges(listener);

		await dialer.dial(listener.getMultiaddrs()[0]!, { signal: AbortSignal.timeout(10_000) });
		for (let i = 0; i < STREAMS; i++) {
			const stream = await openProtocolStream(dialer, listener.peerId, PROTOCOL, { signal: AbortSignal.timeout(10_000) });
			await stream.close();
			// The answering end merges, then marks the protocol recorded, then runs the handler, so
			// waiting for the handler is what makes the next stream's negotiation see the mark. Opening
			// both streams first would let the second negotiate while the first merge is still pending —
			// a second merge that says nothing about whether libp2p records per connection or per stream.
			await waitFor(() => handled === i + 1, 10_000);
		}

		expect(dialerMerges, 'dialer: one merge for the connection, not one per stream').to.have.length(1);
		expect(listenerMerges, 'listener: one merge for the connection, not one per stream').to.have.length(1);
		for (const data of [...dialerMerges, ...listenerMerges]) {
			expect(isProtocolOnlyMerge(data), `merge-shape predicate matches ${JSON.stringify(data)}`).to.equal(true);
		}
	});
});
