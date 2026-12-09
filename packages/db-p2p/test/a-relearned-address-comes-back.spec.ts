/**
 * The libp2p-level premise behind the address repair in `src/peer-address-book.ts`, pinned as an
 * executable fact, and the repair's own behaviour on a real peer store.
 *
 * The premise: `@libp2p/peer-store` hides an address once it is older than `maxAddressAge`, and
 * **no later write of the same address brings it back**. `pbToPeer` filters a record's addresses on
 * every read by `observed > Date.now() - maxAddressAge`, and `toPeerPB` stamps each address it
 * writes with the `observed` it finds for those same address *bytes* in the raw stored protobuf —
 * which still holds the expired entry with its original stamp. So re-offering the address, which is
 * this stack's whole remedy for a lost address (it registers no peer routing, so nothing else can
 * re-fetch one), silently does nothing, and a peer reachable only that way is undialable for as long
 * as re-offering is the only write its record gets, while every log still reads healthy. Read on
 * `@libp2p/peer-store` 12.0.35, the version libp2p 3.5.4 requires;
 * `tickets/blocked/libp2p-cannot-restore-an-address-it-aged-out.md` carries the upstream report.
 *
 * The other half of the same mechanism, and the reason that premise is narrower than "aged out means
 * gone for good": `toPeerPB` rebuilds a record from the addresses `pbToPeer` reported, which have
 * already had every lapsed entry filtered out — so a write that rebuilds the record without naming a
 * lapsed address drops it from storage altogether, and the stamp lookup then has nothing to find. As
 * one rule: **a lapsed address survives in storage only until the next `merge`, `patch` or `save`
 * that does not name it, and the one write that cannot restore it is a write that does.** (`touch`,
 * which is how libp2p stamps a record at disconnect, rebuilds nothing and so evicts nothing.) Which
 * is why a peer that lapses while away comes back on its own when it reconnects, with nothing of
 * ours involved: libp2p's `Connection.recordProtocol` merges a protocol on the first stream
 * negotiated over the new connection, evicting the lapsed bytes before identify's own `patch` writes
 * the addresses back and stamps them afresh.
 *
 * All of those are deliberately assertions about libp2p rather than about db-p2p. If a future libp2p
 * stops ageing a re-offered address out — or starts restoring one — the middle assertion here fails
 * and tells us the repair has become redundant rather than load-bearing, which is the signal to
 * delete it (see `restoreAgedOutAddresses`). The repair's own half then pins what it must leave
 * alone: the record's protocols, and the addresses that were still readable.
 *
 * The node is a bare libp2p with no listen addresses and no services — nothing here dials anything.
 * The peer whose record is written is never connected, which is the case that matters: an open
 * connection is not an exemption from the per-address filter (12.0.35's `markConnected` keeps a
 * *record* from being deleted, which is a different question), and the sibling ticket
 * `a-connected-peers-address-does-not-lapse` covers the connected half from the other side.
 *
 * **Runtime.** About a second and a half, almost all of it waiting out {@link MAX_ADDRESS_AGE_MS}
 * twice. Not env-gated.
 */
import { expect } from 'chai';
import { createLibp2p, type Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import type { Peer, PeerId } from '@libp2p/interface';
import { waitForValue } from '@optimystic/db-core/test';
import { mergePeerAddresses, MERGED_ADDRS_TTL_MS, type AddressLog, type PeerAddressBookHost } from '../src/peer-address-book.js';

/**
 * The hour, watchable. Generous against libp2p's own 500 ms-scale reproduction of this, because the
 * assertions below have to *read* a restored address before it ages out again: the repair is two
 * awaits on the datastore, and a loaded CI box can spend a few hundred milliseconds on them.
 */
const MAX_ADDRESS_AGE_MS = 1_000;

/** Slack past {@link MAX_ADDRESS_AGE_MS} before asserting an address has lapsed. */
const AGEING_SLACK_MS = 250;

/** Budget for a `void`-ed merge (and the repair chained behind it) to show up in the record. */
const READ_TIMEOUT_MS = 2_000;

/** A protocol on the record, so the repair's claim to leave the rest of it alone is observable. */
const RECORD_PROTOCOL = '/a-relearned-address-comes-back/1.0.0';

const makePeerId = async (): Promise<PeerId> => peerIdFromPrivateKey(await generateKeyPair('Ed25519'));

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Collect log lines so a test can assert the repair fired — or did not. */
function makeLog(): { log: AddressLog, lines: string[] } {
	const lines: string[] = [];
	return { log: (fmt: string, ...args: unknown[]) => { lines.push([fmt, ...args.map(String)].join(' ')); }, lines };
}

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

	it('restores an address libp2p aged out, on the re-offer that used to do nothing', async () => {
		const peer = await makePeerId();
		const relay = await makePeerId();
		// A plain address carrying a trailing `/p2p/<peer>` and a circuit address carrying one, because
		// the peer store strips that component from the first and keeps it on the second: it strips
		// only when an address's FIRST `p2p` component is the record's own peer, and a circuit
		// address's first one names the relay. Comparing the offered list against the stored one has
		// to normalise that, or an address the record holds reads as missing.
		const plain = `/ip4/10.0.0.7/tcp/4001/p2p/${peer.toString()}`;
		const circuit = `/ip4/127.0.0.1/tcp/4002/p2p/${relay.toString()}/p2p-circuit/p2p/${peer.toString()}`;
		const offered = [plain, circuit];
		const stored = ['/ip4/10.0.0.7/tcp/4001', circuit].sort();
		const { log, lines } = makeLog();
		const repairs = (): string[] => lines.filter(l => l.startsWith('peer-address-book:repaired'));
		// The memo's TTL is a minute of wall clock; stepping an injected clock past it is what lets
		// this spec make the re-offer the TTL exists for without waiting a minute for it.
		let clock = 1_000;
		const now = (): number => clock;
		// A real libp2p node IS the host slice this module asks for; the cast only drops the rest of it.
		const host = node as unknown as PeerAddressBookHost;

		await node.peerStore.merge(peer, { protocols: [RECORD_PROTOCOL] });

		mergePeerAddresses(host, peer.toString(), offered, log, { now });
		const learned = await recordHolding(node, peer, 2, 'the offered addresses to be readable');
		expect(addressTexts(learned)).to.deep.equal(stored);
		// Nothing went missing, so nothing was repaired. This is what says the offered-against-stored
		// comparison normalises the trailing peer-id component instead of reading the plain address as
		// absent and buying a repair on every honest offer.
		expect(repairs(), 'an offer that landed must not be repaired').to.have.length(0);

		await sleep(MAX_ADDRESS_AGE_MS + AGEING_SLACK_MS);

		// The libp2p premise. The record itself is still there — `maxPeerAge` is six hours and
		// untouched here — it simply reports no address at all.
		expect(addressTexts(await node.peerStore.get(peer)), 'libp2p ages a peer\'s addresses out of every read')
			.to.deep.equal([]);

		clock += MERGED_ADDRS_TTL_MS;
		mergePeerAddresses(host, peer.toString(), offered, log, { now });

		// Before the repair this is where the mechanism died: the re-offer the TTL exists for was
		// dispatched, the peer store accepted it, and the addresses stayed invisible for good.
		const restored = await recordHolding(node, peer, 2, 'the re-offered addresses to come back');
		expect(addressTexts(restored)).to.deep.equal(stored);
		expect(repairs(), 'and the repair is what brought them back').to.have.length(1);
		// The repair writes the address list and nothing else, so the rest of the record survives it.
		expect([...restored.protocols], 'a repair must not clobber the record it is repairing')
			.to.deep.equal([RECORD_PROTOCOL]);
	});

	it('loses a lapsed address on a write that does not name it, so the next write of it lands', async () => {
		const peer = await makePeerId();
		const addr = '/ip4/10.0.0.7/tcp/4001';

		await node.peerStore.merge(peer, { multiaddrs: [multiaddr(addr)], protocols: [RECORD_PROTOCOL] });
		expect(addressTexts(await node.peerStore.get(peer))).to.deep.equal([addr]);

		await sleep(MAX_ADDRESS_AGE_MS + AGEING_SLACK_MS);
		expect(addressTexts(await node.peerStore.get(peer)), 'libp2p ages a peer\'s addresses out of every read')
			.to.deep.equal([]);

		// A write naming no address at all — which is what libp2p's own `Connection.recordProtocol`
		// does on the first stream negotiated over a newly opened connection.
		await node.peerStore.merge(peer, { protocols: [RECORD_PROTOCOL] });
		// Then the same address bytes again, as that connection's identify goes on to write them.
		await node.peerStore.merge(peer, { multiaddrs: [multiaddr(addr)] });

		expect(
			addressTexts(await node.peerStore.get(peer)),
			'a write naming no address takes the lapsed entry out of storage, leaving no stamp to inherit — which is why a peer that lapsed while away is readable again once it reconnects, and why the repair has to remove before it rewrites'
		).to.deep.equal([addr]);
	});
});
