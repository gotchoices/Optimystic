/**
 * The addresses a node holds for a peer it is connected to must not age out from under it, and
 * `refreshStoredAddresses` in `src/peer-address-book.ts` is what keeps them.
 *
 * The other half of the libp2p behaviour `test/a-relearned-address-comes-back.spec.ts` pins:
 * `@libp2p/peer-store` hides an address once it is older than `maxAddressAge` and preserves its
 * ORIGINAL stamp through every later write of the same address, so re-writing it cannot bring it
 * back. That spec covers the addresses some other node keeps telling us about, where the offer that
 * fails to land is itself the detection and a repair can follow it. This one covers the addresses
 * nobody will ever tell us again — a relay's own reservation client, learned once from that client's
 * `identify` — where the only remedy *while the connection lives* is to re-stamp the address BEFORE
 * it lapses. A reconnect does restore such an address, for the reason the sibling spec also pins,
 * but a phone parked on a relay holds one connection for hours.
 *
 * So what is asserted here is prevention: an address that would be unreadable by now is still
 * readable because the refresh ran between its first stamp and that stamp's expiry, and the rest of
 * the record came through untouched. The ageing itself is libp2p's and is pinned in the sibling
 * spec; this one would pass trivially if libp2p ever stopped ageing addresses out, which is the
 * right failure mode for a workaround.
 *
 * The peer whose record is refreshed is not actually connected to this node, and does not need to
 * be: `refreshStoredAddresses` takes one peer id, and `refreshConnectedPeerAddresses` is the loop
 * over `getConnections()` that picks them (wired to a timer in `libp2p-node-base.ts`; timer wiring
 * is not tested here). An open connection would change nothing either way, which is the point —
 * 12.0.35's `markConnected` keeps a *record* from being deleted, while the `observed` filter in
 * `pbToPeer` is per address and has no connection arm.
 *
 * The node is a bare libp2p with no listen addresses and no services — nothing here dials anything.
 *
 * **Runtime.** Under three seconds, almost all of it waiting out {@link MAX_ADDRESS_AGE_MS}. Not
 * env-gated.
 */
import { expect } from 'chai';
import { createLibp2p, type Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import type { PeerId } from '@libp2p/interface';
import { refreshStoredAddresses, type AddressLog, type PeerAddressBookHost } from '../src/peer-address-book.js';

/**
 * The hour, watchable. Two seconds rather than the few hundred milliseconds libp2p's own tests use,
 * because this spec needs three instants inside one address's life — write, refresh, and a read
 * past the write's own expiry — and every gap between them has to survive a loaded CI box.
 */
const MAX_ADDRESS_AGE_MS = 2_000;

/** How long after the address is stored the refresh runs. Must be inside {@link MAX_ADDRESS_AGE_MS}. */
const REFRESH_AFTER_MS = 1_000;

/**
 * When the final read happens, measured from the write — past {@link MAX_ADDRESS_AGE_MS}, so the
 * original stamp has gone by, and before `REFRESH_AFTER_MS + MAX_ADDRESS_AGE_MS`, so the refreshed
 * one has not. Both gaps are a quarter of the address's life, and the waits below are against this
 * deadline rather than summed, so an overlong first wait eats into neither.
 */
const READ_AT_MS = MAX_ADDRESS_AGE_MS + (MAX_ADDRESS_AGE_MS / 4);

/** A protocol on the record, so the refresh's claim to leave the rest of it alone is observable. */
const RECORD_PROTOCOL = '/a-connected-peers-address-does-not-lapse/1.0.0';

const makePeerId = async (): Promise<PeerId> => peerIdFromPrivateKey(await generateKeyPair('Ed25519'));

/** Wait until `at` ms have passed since `from`, or return at once if they already have. */
const sleepUntil = async (from: number, at: number): Promise<void> => {
	const remaining = at - (Date.now() - from);
	if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
};

const discard: AddressLog = () => { };

describe('a connected peer\'s address does not lapse', () => {
	let node: Libp2p;

	beforeEach(async () => {
		node = await createLibp2p({
			addresses: { listen: [] },
			transports: [tcp()],
			connectionEncrypters: [noise()],
			streamMuxers: [yamux()],
			peerStore: { maxAddressAge: MAX_ADDRESS_AGE_MS }
		}) as unknown as Libp2p;
	});

	afterEach(async () => {
		await node.stop();
	});

	it('re-stamps a stored address so it outlives the age it was first written at', async () => {
		const peer = await makePeerId();
		const addr = '/ip4/10.0.0.7/tcp/4001';
		// A real libp2p node IS the host slice this module asks for; the cast only drops the rest of it.
		const host = node as unknown as PeerAddressBookHost;

		await node.peerStore.merge(peer, { protocols: [RECORD_PROTOCOL] });
		// Written the way identify writes a connected peer's listen address — which is the case that
		// matters, since nothing will ever offer this address to this node again.
		await node.peerStore.merge(peer, { multiaddrs: [multiaddr(addr)] });
		const stored = Date.now();
		expect((await node.peerStore.get(peer)).addresses.map(a => a.multiaddr.toString())).to.deep.equal([addr]);

		await sleepUntil(stored, REFRESH_AFTER_MS);
		expect(await refreshStoredAddresses(host, peer, discard), 'a record holding an address is refreshed')
			.to.equal(true);

		// Past the stamp the address was FIRST written at. Without the refresh the record reads
		// addressless from here on, and no later write of this address can bring it back.
		await sleepUntil(stored, READ_AT_MS);

		const refreshed = await node.peerStore.get(peer);
		expect(refreshed.addresses.map(a => a.multiaddr.toString()), 'the address outlived its original stamp')
			.to.deep.equal([addr]);
		// The refresh writes the address list and nothing else, so the rest of the record survives it.
		expect([...refreshed.protocols], 'a refresh must not clobber the record it is refreshing')
			.to.deep.equal([RECORD_PROTOCOL]);
	});
});
