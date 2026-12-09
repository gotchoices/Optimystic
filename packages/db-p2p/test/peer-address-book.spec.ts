/**
 * Unit rules for the ONE place in this package that writes the libp2p address book.
 *
 * The mechanism it serves is pinned end-to-end elsewhere: `relay-third-party-address-gap.spec.ts`
 * proves a peerStore merge of a carried circuit address is what makes a relay-only cohort sibling
 * dialable at all. These tests pin the guardrails around that merge — self, garbage, volume, a
 * failing peerStore, and the memo that keeps an unchanged set from being merged twice.
 */
import { expect } from 'chai';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { PeerId } from '@libp2p/interface';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { base58btc } from 'multiformats/bases/base58';
import { classifySelfDialability, mergePeerAddresses, mergeRecordPeerAddresses, parseCarriableMultiaddrs, publishableAddrsForPeer, publishableConnectionAddr, routesThroughRelay, unionPublishableAddrs, MAX_MERGED_ADDRS_PER_PEER, MAX_LEARNED_PEERS_PER_RECORD, MERGED_ADDRS_MEMO_MAX_CHARS, MERGED_ADDRS_MEMO_MAX_OFFERED, MERGED_ADDRS_TTL_MS, type PeerAddressBookHost, type SelfDialability } from '../src/peer-address-book.js';

const makePeerId = async (): Promise<PeerId> => peerIdFromPrivateKey(await generateKeyPair('Ed25519'));

/** Multicodec for `libp2p-key`, the codec a peer id's CIDv1 spelling carries. */
const LIBP2P_KEY_CODEC = 0x72;

/** A recording peerStore host. `mergeResult` lets a test make the store reject. */
function makeHost(self: PeerId, mergeResult: () => Promise<unknown> = async () => undefined) {
	const merged: Array<{ id: PeerId, multiaddrs: Multiaddr[] }> = [];
	const host: PeerAddressBookHost = {
		peerId: self,
		peerStore: {
			// `multiaddrs` is the only channel this host can see an offer arrive on: it answers no
			// `patch`, so nothing here ever reaches the `addresses` channel the re-stamp writes use.
			merge: async (id: PeerId, data: { multiaddrs?: Multiaddr[] }) => {
				merged.push({ id, multiaddrs: data.multiaddrs ?? [] });
				return await mergeResult();
			}
		}
	};
	return { host, merged };
}

/** Collect log lines as formatted-ish strings so a test can assert one was emitted. */
function makeLog() {
	const lines: string[] = [];
	return { log: (fmt: string, ...args: unknown[]) => { lines.push([fmt, ...args.map(String)].join(' ')); }, lines };
}

/** N distinct, valid multiaddrs. */
const addrs = (n: number): string[] =>
	Array.from({ length: n }, (_, i) => `/ip4/127.0.0.1/tcp/${4001 + i}`);

/** Let the `void`-ed merge promise and its `.catch` settle. */
const flush = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 0)); };

describe('peer-address-book', () => {
	describe('parseCarriableMultiaddrs', () => {
		it('returns what it parsed, and drops (with a WARN) what is not an address', () => {
			const { log, lines } = makeLog();
			// This is the ONE parse a string from the wire gets. Returning the parsed addresses
			// rather than the strings is what lets every caller past it work in addresses without
			// re-deriving them from text.
			const kept = parseCarriableMultiaddrs(['/ip4/127.0.0.1/tcp/4001', 'not-a-multiaddr', '', '/dns4/example.com/tcp/443/wss'], log);
			expect(kept.map(a => a.toString())).to.deep.equal(['/ip4/127.0.0.1/tcp/4001', '/dns4/example.com/tcp/443/wss']);
			expect(lines.filter(l => l.startsWith('WARN: invalid multiaddr')), 'an unparseable entry').to.have.length(1);
			// '' parses as the root multiaddr `/` and encodes to zero bytes — syntactically fine,
			// addresses nothing, and would take a slot against the per-peer cap in every recipient.
			expect(lines.filter(l => l.startsWith('WARN: multiaddr addresses nothing')), 'an entry addressing nothing').to.have.length(1);
		});
	});

	/**
	 * Ticket: findcluster-publishes-inbound-source-addresses (gotchoices/Optimystic#13).
	 *
	 * `parseCarriableMultiaddrs` answers "may we CARRY this wire string"; this answers "may we HAND
	 * this connection's address to a third party". Validity is not this one's question — a
	 * connection's `remoteAddr` is libp2p's own parsed address — so the two differ on exactly one
	 * axis, direction, because an inbound connection's `remoteAddr` is the far side's ephemeral
	 * source socket rather than anything it listens on. Table-driven over the address forms that
	 * actually occur, so a future edit cannot quietly reintroduce a permissive rule for one of them.
	 */
	describe('publishableConnectionAddr', () => {
		// `{RELAY}` / `{DIALER}` are substituted with freshly generated peer ids inside each case:
		// a `/p2p/` component only parses if it is a real peer id, so a placeholder literal would
		// make the circuit rows fail as *unparseable* and silently stop testing direction at all.
		const cases: Array<{ what: string, direction: 'inbound' | 'outbound' | undefined, addr: string | undefined, publishable: boolean }> = [
			{ what: 'a direct address we dialed', direction: 'outbound', addr: '/ip4/10.0.0.5/tcp/4001', publishable: true },
			{ what: 'a circuit address we dialed through a relay', direction: 'outbound', addr: '/ip4/10.0.0.9/tcp/4001/p2p/{RELAY}/p2p-circuit', publishable: true },
			{ what: 'the source socket of a direct connection they dialed', direction: 'inbound', addr: '/ip4/127.0.0.1/tcp/58247/ws', publishable: false },
			// Composed by @libp2p/circuit-relay-v2 as <our own hop to the relay> + /p2p-circuit/p2p/<dialer>
			// (v4.2.13, dist/src/transport/index.js:272), so it is only dialable if OUR hop was outbound.
			// The decisive reason, though, is the reservation asymmetry: a relay's handleConnect requires
			// a reservation for the DESTINATION only (dist/src/server/index.js:219-222, status
			// NO_RESERVATION) — a dialer needs none — so the relay this address names is the one WE hold a
			// reservation with, and a third party dialing it reaches the dialer only if the dialer happens
			// to hold a reservation there too, which nothing establishes. The good version of this address
			// reaches us through identify instead, so keeping it here would buy nothing and reintroduce the
			// same class of bug one hop down. See the accepted-tradeoff NOTE on publishableConnectionAddr.
			{ what: 'the composed address of a relayed connection they dialed', direction: 'inbound', addr: '/ip4/10.0.0.9/tcp/4001/p2p/{RELAY}/p2p-circuit/p2p/{DIALER}', publishable: false },
			{ what: 'an outbound connection with no address at all', direction: 'outbound', addr: undefined, publishable: false },
			// Real libp2p always sets `direction`; a stub that omits it must NOT inherit the old,
			// permissive behavior by default.
			{ what: 'a connection that declares no direction', direction: undefined, addr: '/ip4/10.0.0.5/tcp/4001', publishable: false }
		];

		for (const c of cases) {
			it(`${c.publishable ? 'publishes' : 'refuses'} ${c.what}`, async () => {
				const relay = await makePeerId();
				const dialer = await makePeerId();
				const addr = c.addr?.replace('{RELAY}', relay.toString()).replace('{DIALER}', dialer.toString());
				const conn = {
					direction: c.direction,
					...(addr === undefined ? {} : { remoteAddr: multiaddr(addr) })
				};
				expect(publishableConnectionAddr(conn)?.toString()).to.equal(c.publishable ? addr : undefined);
			});
		}
	});

	/**
	 * Ticket: third-party-address-set-has-two-definitions.
	 *
	 * `publishableConnectionAddr` above decides only the DIRECTION half. These two join that half
	 * to the peer's own advertised addresses and are the single answer every producer gives to
	 * "what may we hand a third party for peer P?" — `findCluster` fills a cluster record from it
	 * and all three redirect-address resolvers fill a redirect payload from it. Pinned here, on the
	 * rule itself, rather than only through whichever service happens to call it: the ordering and
	 * the peerStore failure mode are properties of the rule, and a caller-level test alone would
	 * let a fifth caller reintroduce the divergence this ticket closed.
	 *
	 * Both halves arrive as `Multiaddr`: the connection half from libp2p, the advertised half from a
	 * peerStore record. Validating them is not this function's job and no longer happens here — that
	 * rule applies to a string from the wire and is pinned on `parseCarriableMultiaddrs` above.
	 */
	describe('unionPublishableAddrs', () => {
		it('leads with the connection half, appends the advertised half, and de-duplicates', () => {
			const dialed = '/ip4/10.0.0.5/tcp/4001';
			const advertised = '/ip4/192.168.1.9/tcp/4001';
			// The advertised half is listed advertised-first here on purpose: the peerStore's own
			// ordering must not decide the payload's. The peerStore normally also holds the very
			// address we dialed, and that copy must not take a second slot, while the address
			// libp2p has already succeeded with stays first — position is what decides survival
			// when the recipient truncates (see below). The duplicate also arrives as a SECOND
			// `Multiaddr` instance, which is not `===` the first, so the de-duplication has to
			// compare the address rather than the object.
			const got = unionPublishableAddrs([multiaddr(dialed)], [multiaddr(advertised), multiaddr(dialed)]);
			expect(got.map(a => a.toString())).to.deep.equal([dialed, advertised]);
		});

		it('keeps the proven addresses when the recipient truncates at the per-peer cap', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();
			// Three addresses we dialed, then more advertised ones than the cap can admit.
			const proven = addrs(3);
			const claimed = addrs(MAX_MERGED_ADDRS_PER_PEER + 5).map(a => a.replace('/ip4/127.0.0.1/', '/ip4/10.9.9.9/'));

			// The `toString()` is the wire hop a real offer makes: a producer publishes text, and
			// `mergePeerAddresses` consumes text (see peer-address-book.ts's module header).
			const offered = unionPublishableAddrs(proven.map(a => multiaddr(a)), claimed.map(a => multiaddr(a))).map(a => a.toString());
			mergePeerAddresses(host, other.toString(), offered, log);

			const kept = merged[0]!.multiaddrs.map(ma => ma.toString());
			expect(kept, 'the cap keeps the leading addresses').to.have.length(MAX_MERGED_ADDRS_PER_PEER);
			expect(kept, 'connection-first ordering is load-bearing: truncation must never drop an address that already worked')
				.to.include.members(proven);
		});
	});

	describe('publishableAddrsForPeer', () => {
		/** A peerStore that answers for `advertised` and THROWS for anyone else, as libp2p's does. */
		const makeReadHost = (self: PeerId, advertised: Record<string, string[]>): PeerAddressBookHost => ({
			peerId: self,
			peerStore: {
				get: async (id: PeerId) => {
					const found = advertised[id.toString()];
					if (found === undefined) throw new Error('Not Found');
					return { addresses: found.map(a => ({ multiaddr: multiaddr(a) })) };
				}
			}
		});

		it('describes an inbound-only peer by what identify told us, never by its source socket', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const relay = await makePeerId();
			const sourceSocket = '/ip4/127.0.0.1/tcp/58247';
			const circuit = `/ip4/10.0.0.9/tcp/4001/p2p/${relay.toString()}/p2p-circuit`;
			const { log } = makeLog();

			const got = await publishableAddrsForPeer(
				makeReadHost(self, { [other.toString()]: [circuit] }),
				[{ direction: 'inbound', remoteAddr: multiaddr(sourceSocket) }],
				other,
				log
			);

			// The whole point of the ticket: connections alone described this peer as addressless
			// while its real circuit address sat in the peerStore the entire time.
			expect(got.map(a => a.toString()), 'an inbound-only peer is not addressless — the peerStore is its whole answer')
				.to.deep.equal([circuit]);
		});

		it('unions both halves for a peer we dialed that also advertised to us', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const dialed = '/ip4/10.0.0.5/tcp/4001';
			const advertised = '/ip4/192.168.1.9/tcp/4001';
			const { log } = makeLog();

			const got = await publishableAddrsForPeer(
				makeReadHost(self, { [other.toString()]: [dialed, advertised] }),
				[
					{ direction: 'outbound', remoteAddr: multiaddr(dialed) },
					{ direction: 'inbound', remoteAddr: multiaddr('/ip4/127.0.0.1/tcp/58247') }
				],
				other,
				log
			);

			expect(got.map(a => a.toString())).to.deep.equal([dialed, advertised]);
		});

		it('yields the connection half when the peerStore misses, fails, or is absent', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const dialed = '/ip4/10.0.0.5/tcp/4001';
			const conns = [{ direction: 'outbound' as const, remoteAddr: multiaddr(dialed) }];
			const hosts: Array<[string, PeerAddressBookHost]> = [
				['a peer the store has never heard of', makeReadHost(self, {})],
				['a peerStore that throws outright', { peerId: self, peerStore: { get: async () => { throw new Error('peerStore exploded'); } } }],
				['a peerStore holding no addresses', { peerId: self, peerStore: { get: async () => ({ addresses: [] }) } }],
				['no peerStore at all', { peerId: self }]
			];

			for (const [what, host] of hosts) {
				const { log, lines } = makeLog();
				const got = await publishableAddrsForPeer(host, conns, other, log);
				expect(got.map(a => a.toString()), `${what}: half an answer beats none`)
					.to.deep.equal([dialed]);
				// A miss is the ordinary case — a redirect routinely names peers we have never met —
				// so it must not be reported as input we were handed and rejected.
				expect(lines.filter(l => l.startsWith('WARN:')), `${what}: a miss is not a WARN`).to.have.length(0);
			}
		});

		it('logs a peerStore miss rather than swallowing it', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { log, lines } = makeLog();

			await publishableAddrsForPeer(makeReadHost(self, {}), [], other, log);

			expect(lines.some(l => l.startsWith('peer-address-book:peerstore-miss')),
				'a peerStore failing for every peer would make the advertised half silently inert')
				.to.equal(true);
		});
	});

	/**
	 * Ticket: relay-cannot-dial-its-own-reservation-holders (gotchoices/Optimystic#14).
	 *
	 * The third question about an address, after "may we carry it" and "may we publish it": can
	 * THIS node dial it? A relay learns its reservation holders only by the address they advertise,
	 * `/<relay's transport addr>/p2p/<relay's peer id>/p2p-circuit` — correct for everyone but the
	 * relay itself, which would have to relay to the client through itself.
	 *
	 * Table-driven over the address forms libp2p actually produces, because the tempting
	 * implementation (a substring test for `/p2p/<self>/p2p-circuit`) gets several of them wrong:
	 * the peer id appended after the marker, a circuit with no relay named, and the case that
	 * matters most operationally — a relay-only node of our own, whose peers' addresses route
	 * through SOMEONE ELSE and must not trip the check.
	 */
	describe('routesThroughRelay', () => {
		// `{SELF}` / `{OTHER}` / `{TARGET}` are substituted with freshly generated peer ids: a
		// `/p2p/` component only parses if it holds a real peer id, so a literal placeholder would
		// make every circuit row fail as *unparseable* and stop testing routing at all.
		const cases: Array<{ what: string, addr: string, throughSelf: boolean }> = [
			{ what: "a reservation holder's address on our own relay", addr: '/ip4/10.0.0.1/tcp/4001/p2p/{SELF}/p2p-circuit', throughSelf: true },
			{ what: "the same address with the target peer id appended (libp2p's dial queue does this)", addr: '/ip4/10.0.0.1/tcp/4001/p2p/{SELF}/p2p-circuit/p2p/{TARGET}', throughSelf: true },
			{ what: 'a circuit with no transport prefix at all', addr: '/p2p/{SELF}/p2p-circuit/p2p/{TARGET}', throughSelf: true },
			// The case a relay-only node of ours lives in every day: our peers are reachable
			// through THEIR relay, not ours. Writing the predicate backwards makes this fire and
			// takes the node permanently offline.
			{ what: "a peer reachable through somebody else's relay", addr: '/ip4/10.0.0.9/tcp/4001/p2p/{OTHER}/p2p-circuit/p2p/{TARGET}', throughSelf: false },
			{ what: 'a plain direct address', addr: '/ip4/10.0.0.5/tcp/4001/p2p/{TARGET}', throughSelf: false },
			// Multi-hop: a chain that passes through us at ANY hop is one we cannot open ourselves.
			{ what: 'a two-hop circuit whose FIRST relay is us', addr: '/ip4/10.0.0.1/tcp/4001/p2p/{SELF}/p2p-circuit/p2p/{OTHER}/p2p-circuit/p2p/{TARGET}', throughSelf: true },
			{ what: 'a two-hop circuit whose SECOND relay is us', addr: '/ip4/10.0.0.9/tcp/4001/p2p/{OTHER}/p2p-circuit/p2p/{SELF}/p2p-circuit/p2p/{TARGET}', throughSelf: true },
			{ what: 'a two-hop circuit through two other relays', addr: '/ip4/10.0.0.9/tcp/4001/p2p/{OTHER}/p2p-circuit/p2p/{TARGET}/p2p-circuit/p2p/{TARGET}', throughSelf: false },
			// No `p2p` component precedes the marker, so no relay is named and none can be ours.
			{ what: 'a circuit that names no relay', addr: '/ip4/10.0.0.9/tcp/4001/p2p-circuit', throughSelf: false },
			{ what: 'a bare /p2p-circuit', addr: '/p2p-circuit', throughSelf: false },
			// Our own peer id appearing anywhere OTHER than the relay slot is not a self-relay:
			// this is the address of a peer reached through the relay `{OTHER}`, which happens to
			// be us as the *target*. A substring test on `/p2p/<self>/` would get this wrong.
			{ what: 'our own peer id in the TARGET slot rather than the relay slot', addr: '/ip4/10.0.0.9/tcp/4001/p2p/{OTHER}/p2p-circuit/p2p/{SELF}', throughSelf: false },
			// `{SELF_CID}` is our own peer id written as a CIDv1 libp2p-key string — the other legal
			// spelling of a `/p2p/` value. `@multiformats/multiaddr` keeps it verbatim instead of
			// normalizing to base58btc, so a plain string comparison against `PeerId.toString()`
			// misses it. Addresses reaching the peerStore from the wire (`mergePeerAddresses`) can
			// be spelled either way.
			{ what: 'our own relay written as a CIDv1 peer id', addr: '/ip4/10.0.0.1/tcp/4001/p2p/{SELF_CID}/p2p-circuit/p2p/{TARGET}', throughSelf: true },
			{ what: 'somebody else’s relay written as a CIDv1 peer id', addr: '/ip4/10.0.0.9/tcp/4001/p2p/{OTHER_CID}/p2p-circuit/p2p/{TARGET}', throughSelf: false }
		];

		/** A peer id in its CIDv1 libp2p-key spelling — the same identity, a different string. */
		const asCidV1 = (id: PeerId): string =>
			CID.createV1(LIBP2P_KEY_CODEC, Digest.decode(base58btc.decode(`z${id.toString()}`))).toString();

		for (const c of cases) {
			it(`${c.throughSelf ? 'flags' : 'clears'} ${c.what}`, async () => {
				const self = await makePeerId();
				const other = await makePeerId();
				const target = await makePeerId();
				const addr = c.addr
					.replaceAll('{SELF_CID}', asCidV1(self))
					.replaceAll('{OTHER_CID}', asCidV1(other))
					.replaceAll('{SELF}', self.toString())
					.replaceAll('{OTHER}', other.toString())
					.replaceAll('{TARGET}', target.toString());
				expect(routesThroughRelay(multiaddr(addr), self.toString())).to.equal(c.throughSelf);
			});
		}
	});

	describe('classifySelfDialability', () => {
		const SELF_RELAY = '/ip4/10.0.0.1/tcp/4001/p2p/{SELF}/p2p-circuit';
		const OTHER_RELAY = '/ip4/10.0.0.9/tcp/4001/p2p/{OTHER}/p2p-circuit/p2p/{TARGET}';
		const DIRECT = '/ip4/10.0.0.5/tcp/4001/p2p/{TARGET}';

		const cases: Array<{ what: string, addrs: string[], verdict: SelfDialability }> = [
			{ what: 'no addresses at all', addrs: [], verdict: 'none' },
			{ what: 'only addresses relayed through us', addrs: [SELF_RELAY, SELF_RELAY + '/p2p/{TARGET}'], verdict: 'self-relay-only' },
			// The mixed case is the one that must NOT fail fast: a peer with a direct address is
			// dialable regardless of how many useless circuit addresses sit beside it.
			{ what: 'a direct address alongside a self-relay one', addrs: [SELF_RELAY, DIRECT], verdict: 'dialable' },
			{ what: "an address through somebody else's relay", addrs: [OTHER_RELAY], verdict: 'dialable' },
			{ what: 'only direct addresses', addrs: [DIRECT], verdict: 'dialable' }
		];

		for (const c of cases) {
			it(`classifies ${c.what} as ${c.verdict}`, async () => {
				const self = await makePeerId();
				const other = await makePeerId();
				const target = await makePeerId();
				const addrs = c.addrs.map(a => a
					.replaceAll('{SELF}', self.toString())
					.replaceAll('{OTHER}', other.toString())
					.replaceAll('{TARGET}', target.toString()));
				expect(classifySelfDialability(addrs.map(a => multiaddr(a)), self.toString())).to.equal(c.verdict);
			});
		}
	});

	describe('mergePeerAddresses', () => {
		it('merges a relay-qualified circuit address for another peer', async () => {
			const self = await makePeerId();
			const relay = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();

			// The exact address shape a relay-only cohort member carries in `ClusterRecord.peers`.
			const circuit = `/ip4/127.0.0.1/tcp/60609/ws/p2p/${relay.toString()}/p2p-circuit`;
			mergePeerAddresses(host, other.toString(), [circuit], log);

			expect(merged).to.have.length(1);
			expect(merged[0]!.id.toString()).to.equal(other.toString());
			expect(merged[0]!.multiaddrs.map(m => m.toString())).to.deep.equal([circuit]);
		});

		it('never merges for self', async () => {
			const self = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();

			mergePeerAddresses(host, self.toString(), addrs(2), log);

			expect(merged, 'a self entry is meaningless to our own dialer').to.have.length(0);
		});

		it('never merges for this node named in a non-canonical spelling', async () => {
			const self = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();

			// A peer id has a CIDv1 libp2p-key spelling as well as the base58btc one every producer
			// writes, and nothing stops a record naming this node in the other. The cheap text
			// compare cannot see it, and the canonical compare that can sits BELOW the memo gate —
			// so this is the one behaviour the decode-late restructure could silently lose, and
			// losing it has the node merging wire-supplied addresses into its own peerStore record.
			const cidSpelling = self.toCID().toString();
			expect(cidSpelling, 'precondition: a spelling equal text cannot catch').to.not.equal(self.toString());

			mergePeerAddresses(host, cidSpelling, addrs(1), log);

			expect(merged, 'a self entry is meaningless to our own dialer, however it is spelled').to.have.length(0);
		});

		it('logs and skips an id that is not a peer id, above the address validation', async () => {
			const self = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log, lines } = makeLog();

			// The id arrives as text — a record's peer-map key, a redirect payload's `id` — so this
			// is where one that is not a peer id is rejected. Offering it a garbage ADDRESS too
			// pins the ORDER: an id we cannot read must not buy the address validation.
			expect(() => mergePeerAddresses(host, 'not-a-peer-id', ['garbage'], log)).to.not.throw();

			expect(merged).to.have.length(0);
			expect(lines.filter(l => l.startsWith('WARN: unparseable peer id offered for address learning')))
				.to.have.length(1);
			expect(lines.filter(l => l.startsWith('WARN: invalid multiaddr')),
				'the id is rejected before a single address is parsed for it').to.have.length(0);
		});

		it('drops unparseable addresses (and logs them) rather than throwing', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log, lines } = makeLog();

			// '' parses as the root multiaddr `/` — syntactically valid, addresses nothing.
			mergePeerAddresses(host, other.toString(), ['/ip4/127.0.0.1/tcp/4001', 'garbage', ''], log);

			expect(merged).to.have.length(1);
			expect(merged[0]!.multiaddrs.map(m => m.toString())).to.deep.equal(['/ip4/127.0.0.1/tcp/4001']);
			expect(lines.filter(l => l.startsWith('WARN: invalid multiaddr'))).to.have.length(1);
			expect(lines.filter(l => l.startsWith('WARN: multiaddr addresses nothing'))).to.have.length(1);
		});

		it('does not touch the peerStore when every address is unparseable', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();

			mergePeerAddresses(host, other.toString(), ['garbage', 'also-garbage'], log);

			expect(merged).to.have.length(0);
		});

		it(`caps a single message's addresses at MAX_MERGED_ADDRS_PER_PEER (${MAX_MERGED_ADDRS_PER_PEER})`, async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log, lines } = makeLog();

			mergePeerAddresses(host, other.toString(), addrs(MAX_MERGED_ADDRS_PER_PEER + 5), log);

			expect(merged).to.have.length(1);
			expect(merged[0]!.multiaddrs).to.have.length(MAX_MERGED_ADDRS_PER_PEER);
			expect(lines.some(l => l.includes('peer-address-book:capped')), 'a truncation must be visible, not silent').to.equal(true);
		});

		it('logs a rejected peerStore.merge and does not rethrow', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host } = makeHost(self, async () => { throw new Error('peerStore is broken'); });
			const { log, lines } = makeLog();

			// Synchronous by contract: nothing downstream awaits the address book.
			expect(() => mergePeerAddresses(host, other.toString(), addrs(1), log)).to.not.throw();
			await flush();

			expect(lines.some(l => l.startsWith('WARN: peerStore.merge failed')), 'a persistently failing peerStore is exactly what would make this mechanism silently inert').to.equal(true);
		});

		it('is a no-op on a host with no peerStore.merge', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { log } = makeLog();

			expect(() => mergePeerAddresses({ peerId: self }, other.toString(), addrs(1), log)).to.not.throw();
		});

		it('is a no-op for an empty address list', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();

			mergePeerAddresses(host, other.toString(), [], log);

			expect(merged).to.have.length(0);
		});
	});

	/**
	 * Ticket: a-commit-skips-the-cohorts-unchanged-address-merges (gotchoices/Optimystic#70).
	 *
	 * In the steady state every address a cluster record carries is one this node has already
	 * written for that peer: on a three-node mesh, 32 of the 32 address merges one commit performed
	 * re-merged a set identical to the previous one, and `@libp2p/peer-store`'s `merge` re-parses,
	 * re-sorts, re-encodes and re-writes the whole record every time regardless. The memo skips the
	 * *offer* rather than the write, which is why these tests assert on merges never reaching the
	 * store at all: everything between the check and the store — the validation parse and the
	 * per-address `multiaddr()` — is skipped with it.
	 *
	 * `makeHost` builds a fresh host per test, and the memo is keyed on the host, so these tests
	 * neither see nor leak each other's state (and neither do the tests above).
	 */
	describe('mergePeerAddresses — the unchanged-set memo', () => {
		it('skips a second offer of the same set, whatever order it arrives in', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log, lines } = makeLog();
			const offered = addrs(3);

			mergePeerAddresses(host, other.toString(), offered, log);
			// Reversed on purpose: the inbound record path and the outbound one build their lists
			// independently, so the memo must identify the SET, not the order it arrived in.
			mergePeerAddresses(host, other.toString(), [...offered].reverse(), log);

			expect(merged, 'the peer store must not be asked to rewrite a record it already holds')
				.to.have.length(1);
			// A skip logs nothing — 32 of them per commit would make the tag unreadable — which is
			// what makes `peer-address-book:merge` the honest count of merges actually sent.
			expect(lines.filter(l => l.startsWith('peer-address-book:merge'))).to.have.length(1);
		});

		it('does not drop a cache entry through beforeMerge for an offer it skips', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();
			const dropped: string[] = [];
			const beforeMerge = (peerKey: string) => { dropped.push(peerKey); };
			const offered = addrs(2);

			mergePeerAddresses(host, other.toString(), offered, log, { beforeMerge });
			mergePeerAddresses(host, other.toString(), offered, log, { beforeMerge });

			// This hook is where `Libp2pKeyPeerNetwork` drops the peer's `PeerRecordCache` entry.
			// Firing it on a skipped offer would throw away a fresh record on nearly every offer a
			// commit makes, and send the next cohort assembly back to the peer store for a record
			// it already had — the cost that cache exists to avoid.
			expect(merged).to.have.length(1);
			expect(dropped, 'the hook marks a record about to change, not an offer made')
				.to.deep.equal([other.toString()]);
		});

		it('merges at once when the set really changes', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();
			const first = '/ip4/10.0.0.5/tcp/4001';
			const second = '/ip4/192.168.1.9/tcp/4001';

			mergePeerAddresses(host, other.toString(), [first], log);
			mergePeerAddresses(host, other.toString(), [first, second], log);

			// The case that matters — a phone that moved networks — needs no event wiring: a
			// different set keys differently, so the memo simply misses. That is why this is a memo
			// and not a cache with invalidation.
			expect(merged, "a peer whose addresses changed is taught them immediately").to.have.length(2);
			expect(merged[1]!.multiaddrs.map(m => m.toString())).to.deep.equal([first, second]);
		});

		it('lets the skip lapse once MERGED_ADDRS_TTL_MS has passed', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();
			const offered = addrs(2);
			let clock = 1_000;
			const now = () => clock;

			mergePeerAddresses(host, other.toString(), offered, log, { now });
			clock += MERGED_ADDRS_TTL_MS - 1;
			mergePeerAddresses(host, other.toString(), offered, log, { now });
			expect(merged, 'inside the TTL the offer is still redundant').to.have.length(1);

			clock += 1;
			mergePeerAddresses(host, other.toString(), offered, log, { now });

			// The TTL exists for the one thing libp2p reports by no event: the peer store dropping a
			// record, or ageing an address out of one, from under us.
			expect(merged, 'past the TTL the offer is made again').to.have.length(2);
		});

		it(`never remembers an offer longer than MERGED_ADDRS_MEMO_MAX_OFFERED (${MERGED_ADDRS_MEMO_MAX_OFFERED})`, async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();
			const offered = addrs(MERGED_ADDRS_MEMO_MAX_OFFERED + 1);

			mergePeerAddresses(host, other.toString(), offered, log);
			mergePeerAddresses(host, other.toString(), offered, log);

			// The offered list is attacker-authored and the memo holds the whole of it as its key,
			// so above the bound this behaves exactly as it did before the memo existed — otherwise
			// one record decides how much address text a node holds.
			expect(merged).to.have.length(2);
		});

		it(`never remembers an offer whose address text passes MERGED_ADDRS_MEMO_MAX_CHARS (${MERGED_ADDRS_MEMO_MAX_CHARS})`, async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();
			// Few enough entries to pass the count bound, and only one of them has to parse for the
			// offer to be dispatched and therefore remembered — which is why the entry count alone
			// bounds nothing: no cap anywhere limits how long one offered string may be, and an
			// 8 MiB cluster frame carries 64 peers' worth of them.
			const offered = [addrs(1)[0]!, 'x'.repeat(MERGED_ADDRS_MEMO_MAX_CHARS)];

			mergePeerAddresses(host, other.toString(), offered, log);
			mergePeerAddresses(host, other.toString(), offered, log);

			expect(merged, 'an offer too large to hold must behave as it did before the memo').to.have.length(2);
		});

		it('keeps one memo per host, so one node cannot answer for another', async () => {
			// This package's suite runs several real nodes in one process, and so does an embedding
			// application; a module-global keyed by peer id would let the first node's merge
			// suppress the second node's, which has written nothing.
			const other = await makePeerId();
			const a = makeHost(await makePeerId());
			const b = makeHost(await makePeerId());
			const { log } = makeLog();
			const offered = addrs(2);

			mergePeerAddresses(a.host, other.toString(), offered, log);
			mergePeerAddresses(b.host, other.toString(), offered, log);

			expect(a.merged).to.have.length(1);
			expect(b.merged, "a second node's address book is still empty and must be written")
				.to.have.length(1);
		});

		it('retries on the next offer after a peerStore.merge that rejected', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			let broken = true;
			const { host, merged } = makeHost(self, async () => {
				if (broken) throw new Error('peerStore is broken');
			});
			const { log } = makeLog();
			const offered = addrs(2);

			mergePeerAddresses(host, other.toString(), offered, log);
			await flush();
			broken = false;
			mergePeerAddresses(host, other.toString(), offered, log);
			await flush();

			// A merge that never landed taught the store nothing, so remembering it would suppress
			// the set for a whole TTL on the strength of a failure.
			expect(merged, 'a rejected merge must not count as a merge').to.have.length(2);
		});

		it('cannot be fooled by an offered address that imitates two others', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { host, merged } = makeHost(self);
			const { log } = makeLog();
			const [a, b, c] = addrs(3) as [string, string, string];

			// The memo keys the RAW offer, before validation has had a say. Under a joined-string
			// key, `[a, 'b c']` spells the same text as the honest `[a, b, c]`, and the crafted
			// offer is still dispatched (its `a` is valid) — so it would record the honest set's key
			// and suppress that set's merge for a TTL, losing two of the peer's addresses.
			mergePeerAddresses(host, other.toString(), [a, `${b} ${c}`], log);
			expect(merged, "the crafted offer merges the one address of it that parses").to.have.length(1);

			mergePeerAddresses(host, other.toString(), [a, b, c], log);

			expect(merged, 'and must not have claimed the honest set as already merged').to.have.length(2);
			expect(merged[1]!.multiaddrs.map(m => m.toString())).to.deep.equal([a, b, c]);
		});
	});

	/**
	 * Ticket: a-relearned-address-comes-back (gotchoices/Optimystic#70).
	 *
	 * `@libp2p/peer-store` hides an address older than `maxAddressAge` and preserves its original
	 * stamp through every later write, so re-offering it — this stack's whole remedy for a lost
	 * address — cannot bring it back. `test/a-relearned-address-comes-back.spec.ts` pins that premise
	 * and the cure against a real peer store. What is left to pin here is the BOOKKEEPING, which that
	 * spec cannot show: a repair costs two extra peer-store writes, and an offered address can be
	 * legitimately absent from a merge's result (libp2p's own 100-address cap, an embedder's
	 * `addressFilter`), so without a bound the repair would fire on every offer and never succeed.
	 */
	describe('mergePeerAddresses — restoring an address libp2p aged out', () => {
		/**
		 * A peerStore double that answers `patch` as well as `merge`, and whose `merge` resolves a
		 * record the way `@libp2p/peer-store` does. `holds` is what that record reports after a write:
		 * returning nothing is how these tests stand in for libp2p having aged every address out.
		 */
		function makeStoreHost(self: PeerId, holds: () => Multiaddr[]) {
			const merged: Multiaddr[][] = [];
			const patched: Multiaddr[][] = [];
			const host: PeerAddressBookHost = {
				peerId: self,
				peerStore: {
					// Both channels, as a real peer store takes them: an offer arrives as `multiaddrs`,
					// and the re-stamping half of the repair as whole `addresses` entries.
					merge: async (_id: PeerId, data: { multiaddrs?: Multiaddr[], addresses?: Array<{ multiaddr: Multiaddr }> }) => {
						merged.push(data.multiaddrs ?? (data.addresses ?? []).map(a => a.multiaddr));
						return { addresses: holds().map(multiaddr => ({ multiaddr, isCertified: false })) };
					},
					patch: async (_id: PeerId, data: { addresses: Array<{ multiaddr: Multiaddr }> }) => {
						patched.push(data.addresses.map(a => a.multiaddr));
						return undefined;
					}
				}
			};
			return { host, merged, patched };
		}

		it('repairs an offer the record does not report back, at most once per peer per TTL', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			// A store that never reports the offered address: the aged-out state, and also what an
			// embedder `addressFilter` looks like from here — which is exactly why the window exists.
			const { host, merged, patched } = makeStoreHost(self, () => []);
			const { log } = makeLog();
			let clock = 1_000;
			const now = () => clock;

			mergePeerAddresses(host, other.toString(), addrs(2), log, { now });
			await flush();
			expect(patched, 'an address the record does not hold is taken out of storage and rewritten')
				.to.have.length(1);
			expect(merged, 'which costs the offer itself plus the rewrite').to.have.length(2);

			// A DIFFERENT set, so the memo misses and the offer is dispatched. The window must survive
			// the memo entry being replaced, or varying the offered set per message buys a fresh one.
			mergePeerAddresses(host, other.toString(), addrs(3), log, { now });
			await flush();
			expect(patched, 'a second repair inside the TTL would be two more writes per offer')
				.to.have.length(1);

			clock += MERGED_ADDRS_TTL_MS;
			mergePeerAddresses(host, other.toString(), addrs(3), log, { now });
			await flush();

			// The window is a bound, not a one-shot: an address that lapses again is repaired again.
			expect(patched).to.have.length(2);
		});

		it('never repairs on a store whose write resolves nothing to read', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const patched: unknown[] = [];
			const host: PeerAddressBookHost = {
				peerId: self,
				peerStore: {
					merge: async () => undefined,
					patch: async (_id: PeerId, data: unknown) => { patched.push(data); }
				}
			};
			const { log } = makeLog();

			mergePeerAddresses(host, other.toString(), addrs(2), log);
			await flush();

			// A resolution with no address list is NO INFORMATION, not an empty address list. Read the
			// other way, every host that resolves nothing would pay two extra writes on every offer.
			expect(patched, 'a store that reports nothing has not said the offer went missing')
				.to.have.length(0);
		});
	});

	/**
	 * The record traversal is shared by both ingress points, and it runs on a record NOTHING has
	 * validated: `ClusterService.processOperation` learns before `checkRedirect` and before
	 * `cluster.update` checks a signature, and inbound stream authorization is opt-in. So the
	 * peer map is attacker-authored, and the number of peers it may introduce has to be bounded
	 * here — the per-peer address cap does not bound the number of PEERS.
	 */
	describe('mergeRecordPeerAddresses', () => {
		const ADDR = '/ip4/10.0.0.5/tcp/5001';

		/** Sink recording every (peer, addrs) offer, in order. The peer arrives as the record spelled it. */
		const makeSink = () => {
			const offers: Array<{ peer: string, addrs: string[] }> = [];
			return { offers, sink: (pidStr: string, addrs: string[]) => { offers.push({ peer: pidStr, addrs }); } };
		};

		it('offers each addressed peer and skips the addressless ones', async () => {
			const withAddrs = await makePeerId();
			const without = await makePeerId();
			const { offers, sink } = makeSink();
			const { log } = makeLog();

			mergeRecordPeerAddresses({
				[withAddrs.toString()]: { multiaddrs: [ADDR] },
				[without.toString()]: { multiaddrs: [] },
			}, sink, log);

			expect(offers).to.deep.equal([{ peer: withAddrs.toString(), addrs: [ADDR] }]);
		});

		it('skips the peer id given as skipId', async () => {
			const self = await makePeerId();
			const other = await makePeerId();
			const { offers, sink } = makeSink();
			const { log } = makeLog();

			mergeRecordPeerAddresses({
				[self.toString()]: { multiaddrs: [ADDR] },
				[other.toString()]: { multiaddrs: [ADDR] },
			}, sink, log, self.toString());

			expect(offers.map(o => o.peer)).to.deep.equal([other.toString()]);
		});

		it('tolerates a missing peer map and a missing multiaddrs field', () => {
			const { offers, sink } = makeSink();
			const { log } = makeLog();

			mergeRecordPeerAddresses(undefined, sink, log);
			mergeRecordPeerAddresses({ 'x': undefined }, sink, log);

			expect(offers).to.have.length(0);
		});

		it(`caps one record at MAX_LEARNED_PEERS_PER_RECORD (${MAX_LEARNED_PEERS_PER_RECORD}) peers`, async () => {
			const ids = await Promise.all(
				Array.from({ length: MAX_LEARNED_PEERS_PER_RECORD + 5 }, async () => (await makePeerId()).toString())
			);
			const peers = Object.fromEntries(ids.map(id => [id, { multiaddrs: [ADDR] }]));
			const { offers, sink } = makeSink();
			const { log, lines } = makeLog();

			mergeRecordPeerAddresses(peers, sink, log);

			expect(offers, 'an unvalidated record must not be able to introduce unbounded peers')
				.to.have.length(MAX_LEARNED_PEERS_PER_RECORD);
			expect(lines.some(l => l.includes('peer-address-book:record-capped')), 'truncation must be visible').to.equal(true);
		});

		it('hands unreadable ids to the sink undecoded, and still caps the record at the same budget', () => {
			// A record of nothing but garbage ids. The traversal does not judge an id any more — the
			// sink decodes it, and rejects every one of these — so the cap has to bite on the
			// entries HANDED OVER rather than on how many turned out to be peers. That is what
			// separates this from the cap test above: re-introducing a decode into the traversal
			// would send these offers to 0 and leave that test still passing.
			const peers = Object.fromEntries(
				Array.from({ length: MAX_LEARNED_PEERS_PER_RECORD + 20 }, (_, i) => [`garbage-${i}`, { multiaddrs: [ADDR] }])
			);
			const { offers, sink } = makeSink();
			const { log, lines } = makeLog();

			mergeRecordPeerAddresses(peers, sink, log);

			expect(offers, 'an attacker must not buy one offer per entry it chose to send')
				.to.have.length(MAX_LEARNED_PEERS_PER_RECORD);
			expect(lines.some(l => l.includes('peer-address-book:record-capped')), 'truncation must be visible').to.equal(true);
		});
	});
});
