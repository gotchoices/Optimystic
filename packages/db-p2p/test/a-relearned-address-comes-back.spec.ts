/**
 * An address the peer store has aged out is readable again once some node re-offers it.
 *
 * `@libp2p/peer-store` hides an address once it is older than `maxAddressAge`. This stack registers no
 * peer routing, so re-offering the address, which cluster records and redirects do, is the only way
 * one is ever re-learned, and it works only if the peer store gives a lapsed address a fresh stamp
 * when it is written again. Before 12.0.37 (libp2p/js-libp2p#3772) it did not: the write inherited the
 * expired stamp and a peer reachable only that way stayed undialable. db-p2p carried a repair for that
 * until it moved to libp2p 3.6.0, which requires a peer store with the fix.
 *
 * So this is an assertion about libp2p as much as about `mergePeerAddresses`: if it fails on a libp2p
 * bump, the upstream fix has regressed and the repair is needed again.
 *
 * The node is a bare libp2p with no listen addresses and no services — nothing here dials anything.
 *
 * **Runtime.** Under two seconds, almost all of it waiting out {@link MAX_ADDRESS_AGE_MS}. Not
 * env-gated.
 */
import { expect } from 'chai';
import { createLibp2p, type Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { Peer, PeerId } from '@libp2p/interface';
import { waitForValue } from '@optimystic/db-core/test';
import { mergePeerAddresses, MERGED_ADDRS_TTL_MS, type AddressLog, type PeerAddressBookHost } from '../src/peer-address-book.js';

/**
 * The hour, watchable. Long enough that the assertions below can *read* a restored address before it
 * ages out again on a loaded CI box.
 */
const MAX_ADDRESS_AGE_MS = 1_000;

/** Slack past {@link MAX_ADDRESS_AGE_MS} before asserting an address has lapsed. */
const AGEING_SLACK_MS = 250;

/** Budget for a `void`-ed merge to show up in the record. */
const READ_TIMEOUT_MS = 2_000;

/** A protocol on the record, so a re-offer leaving the rest of it alone is observable. */
const RECORD_PROTOCOL = '/a-relearned-address-comes-back/1.0.0';

const makePeerId = async (): Promise<PeerId> => peerIdFromPrivateKey(await generateKeyPair('Ed25519'));

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const discard: AddressLog = () => { };

/**
 * Poll the record until it holds `count` addresses, and answer with that whole read.
 *
 * One read, not two: a restored address is readable for only {@link MAX_ADDRESS_AGE_MS}, so
 * asserting addresses and protocols against separate `get`s would let an expiry land between them.
 */
async function recordHolding(node: Libp2p, peerId: PeerId, count: number, what: string): Promise<Peer> {
	return await waitForValue(async () => {
		const peer = await node.peerStore.get(peerId).catch(() => undefined);
		return peer?.addresses.length === count ? peer : undefined;
	}, { timeoutMs: READ_TIMEOUT_MS, intervalMs: 10, description: what });
}

const addressTexts = (peer: Peer): string[] => peer.addresses.map(a => a.multiaddr.toString()).sort();

describe('a relearned address comes back', () => {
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

	it('restores an address libp2p aged out, on the next offer of it', async () => {
		const peer = await makePeerId();
		const relay = await makePeerId();
		// The peer store strips a trailing `/p2p/<peer>` from both forms.
		const plain = `/ip4/10.0.0.7/tcp/4001/p2p/${peer.toString()}`;
		const circuit = `/ip4/127.0.0.1/tcp/4002/p2p/${relay.toString()}/p2p-circuit/p2p/${peer.toString()}`;
		const offered = [plain, circuit];
		const stored = ['/ip4/10.0.0.7/tcp/4001', `/ip4/127.0.0.1/tcp/4002/p2p/${relay.toString()}/p2p-circuit`].sort();
		// The memo's TTL is a minute of wall clock; stepping an injected clock past it is what lets
		// this spec make the re-offer the TTL exists for without waiting a minute for it.
		let clock = 1_000;
		const now = (): number => clock;
		// A real libp2p node IS the host slice this module asks for; the cast only drops the rest of it.
		const host = node as unknown as PeerAddressBookHost;

		await node.peerStore.merge(peer, { protocols: [RECORD_PROTOCOL] });

		mergePeerAddresses(host, peer.toString(), offered, discard, { now });
		const learned = await recordHolding(node, peer, 2, 'the offered addresses to be readable');
		expect(addressTexts(learned)).to.deep.equal(stored);

		await sleep(MAX_ADDRESS_AGE_MS + AGEING_SLACK_MS);

		// The record itself is still there — `maxPeerAge` is six hours and untouched here — it simply
		// reports no address at all.
		expect(addressTexts(await node.peerStore.get(peer)), 'libp2p ages a peer\'s addresses out of every read')
			.to.deep.equal([]);

		clock += MERGED_ADDRS_TTL_MS;
		mergePeerAddresses(host, peer.toString(), offered, discard, { now });

		const restored = await recordHolding(node, peer, 2, 'the re-offered addresses to come back');
		expect(addressTexts(restored)).to.deep.equal(stored);
		expect([...restored.protocols], 'a re-offer must not clobber the rest of the record')
			.to.deep.equal([RECORD_PROTOCOL]);
	});
});
