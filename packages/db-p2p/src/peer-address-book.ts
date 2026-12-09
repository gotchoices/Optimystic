/**
 * The one place in this package that writes the libp2p address book, and the one definition of each
 * question this package asks about a peer's address.
 *
 * **An address travels parsed; only a string from the wire is validated.** Every address handled
 * here arrives one of two ways, and the difference decides what may be done with it:
 *
 * - *Arrived parsed* — a `Multiaddr` libp2p itself built: a `Connection.remoteAddr`
 *   ({@link publishableConnectionAddr}), a peerStore record's `addresses`
 *   ({@link advertisedAddrsForPeer}, and `readPeerStoreRecord` in `network/peer-record-cache.ts`),
 *   or this node's own `getMultiaddrs()`. It is an address by construction, so it is carried as a
 *   `Multiaddr` and never stringified-and-reparsed to re-establish what it already is —
 *   {@link unionPublishableAddrs}, {@link routesThroughRelay} and {@link classifySelfDialability}
 *   all take `Multiaddr` for that reason.
 * - *Arrived from the wire* — a string another node handed us, where nothing guarantees it is an
 *   address at all: a `ClusterRecord.peers[*].multiaddrs` entry, a redirect payload's `addrs`, a
 *   matchmaking contact hint. Every one of those is parsed by {@link parseCarriableMultiaddrs},
 *   reached through {@link mergePeerAddresses} — the only ingress — before anything else looks at
 *   it. That validation is the trust boundary this module documents, not an optimization: it is the
 *   one parse that must stay.
 *
 * An address becomes **wire text** only where it goes on the wire: `findCluster` filling
 * `ClusterPeers.multiaddrs` (its own entry included, via `getSelfMultiaddrs`), and the three
 * redirect resolvers filling a redirect payload's `addrs`. Each calls `toString()`, which
 * `@multiformats/multiaddr` memoizes per instance, so the text an address was built from costs
 * nothing to get back — which is also why {@link unionPublishableAddrs} may key on that text to
 * de-duplicate without that counting as a second representation.
 */

import type { PeerId } from '@libp2p/interface'
import { peerIdFromString } from '@libp2p/peer-id'
import { multiaddr, type Component, type Multiaddr } from '@multiformats/multiaddr'
import { LruMap } from '@optimystic/db-core'

/**
 * Cap on addresses merged per peer from one application-level message.
 *
 * Without a cap, a crafted cluster record or redirect payload could stuff the address
 * book and turn every cohort member into a dial amplifier aimed at an address of the
 * sender's choosing. This bounds the per-peer cost;
 * {@link MAX_LEARNED_PEERS_PER_RECORD} bounds how many peers one record may introduce.
 */
export const MAX_MERGED_ADDRS_PER_PEER = 8

/**
 * Cap on how many distinct peers one cluster record may teach us addresses for.
 *
 * A record's peer map is NOT self-limiting: `ClusterService.processOperation` learns from it
 * before `checkRedirect` and before `cluster.update` validates a single signature, and inbound
 * stream authorization is opt-in (`authorizeInboundStream` is undefined by default), so the map
 * is attacker-authored at that point. One cluster frame (`MAX_BLOCK_MESSAGE_BYTES`, 8 MiB, since a
 * pend record carries a transaction's transforms) holds on the order of ten thousand fabricated
 * `{ id, multiaddrs, publicKey }` entries — eight times the thousand or so the 1 MiB control cap it
 * was once decoded under held — each of which would otherwise become a persisted peerStore record.
 * Real cohorts are `clusterSize` peers — single digits — so this is generous margin, not a
 * functional limit.
 */
export const MAX_LEARNED_PEERS_PER_RECORD = 64

/** The narrow slice of libp2p this module needs — a peer id and (optionally) a peerStore. */
export interface PeerAddressBookHost {
	peerId: PeerId
	peerStore?: {
		merge?: (id: PeerId, data: { multiaddrs: Multiaddr[] }) => Promise<unknown>
		get?: (id: PeerId) => Promise<{ addresses?: Array<{ multiaddr: Multiaddr }> }>
	}
}

/** Log sink shaped like both `debug` loggers and libp2p's `Logger`. */
export type AddressLog = (fmt: string, ...args: unknown[]) => void

/**
 * Parse the entries that are addresses we are willing to carry, logging (but not throwing on) the rest.
 *
 * The single validator for address strings arriving **from the wire**, so there is one definition of
 * "an address string we are willing to carry". It returns what it parsed rather than the strings it
 * was handed, because every caller's next act is to use the address as a `Multiaddr`: parsing to
 * decide and then parsing again to use is the waste this module's representation rule exists to
 * prevent. An address that *arrived parsed* must not come through here — see the module header.
 */
export function parseCarriableMultiaddrs(addrs: readonly string[], log: AddressLog): Multiaddr[] {
	const parsed: Multiaddr[] = []
	for (const addr of addrs) {
		const carriable = carriableMultiaddr(addr, log)
		if (carriable !== undefined) parsed.push(carriable)
	}
	return parsed
}

/** One wire string's verdict: the address it spells, or `undefined` and a `WARN:` line saying why not. */
function carriableMultiaddr(addr: string, log: AddressLog): Multiaddr | undefined {
	let parsed: Multiaddr
	try {
		parsed = multiaddr(addr)
	} catch (err) {
		log('WARN: invalid multiaddr %s %o', addr, err)
		return undefined
	}
	// An empty string parses as the root multiaddr `/` — syntactically fine, addresses
	// nothing, and encodes to zero bytes. Reject it so a blank entry can't occupy a slot
	// in the address book (or in the per-message cap).
	if (parsed.bytes.length === 0) {
		log('WARN: multiaddr addresses nothing %s', addr)
		return undefined
	}
	return parsed
}

/**
 * The slice of a libp2p `Connection` that decides whether its remote address may be published.
 *
 * `direction` is populated on every connection libp2p creates; it is optional here only because
 * unit stubs build connection literals by hand — and a missing `direction` is deliberately treated
 * as NOT publishable, so a stub cannot silently opt back into the pre-fix behavior.
 */
export interface DirectionalConnection {
	direction?: 'inbound' | 'outbound'
	/**
	 * libp2p's own parsed address for the far side, carried as the instance it is rather than
	 * re-derived from its text (see the module header). Optional for the same reason `direction` is.
	 */
	remoteAddr?: Multiaddr
}

/**
 * A live connection's remote address, when it is one we may publish to a **third** party —
 * otherwise `undefined`.
 *
 * The companion to {@link parseCarriableMultiaddrs}: that answers "a wire string we are willing to
 * carry", this answers "an address we are willing to hand to someone else". They are not the same
 * question, and only the first of them is about validity — `remoteAddr` is libp2p's own parsed
 * address, so there is nothing to check here and the answer is that instance itself. What is left to
 * decide is direction, because an inbound connection's `remoteAddr` is not an address at all in the
 * sense a third party needs. For an **outbound** connection it is the address we dialed — a real
 * listen (or circuit) address that anyone can reach the peer on. For an **inbound** one it is the
 * far side's *ephemeral source socket*: the port their operating system picked for this single
 * connection. It is reachable by nobody else, it is indistinguishable from a listen address once
 * it is on the wire, and it takes a slot against {@link MAX_MERGED_ADDRS_PER_PEER} in every peer
 * that merges it. So the cure has to be here, at the producer.
 *
 * An inbound-only peer loses nothing by this: its own advertised addresses reach us through
 * `identify`/`identifyPush` and are published from the peerStore instead — see
 * {@link publishableAddrsForPeer}, which is where the two halves are joined.
 *
 * NOTE: accepted tradeoff — making an INBOUND connection's `remoteAddr` publishable when it is a
 * circuit address was proposed (the "at least a relayed dialer has a real address" reading) and
 * declined. Read from `@libp2p/circuit-relay-v2@4.2.13` as vendored under
 * `packages/db-p2p/node_modules`: the destination side composes that address as
 * `ourConnectionToTheRelay.remoteAddr` encapsulated with `/p2p-circuit/p2p/<dialer>`
 * (`dist/src/transport/index.js:272`), so the relay it names is the one WE hold a reservation
 * with, not one the dialer is reachable on. A relay's `handleConnect` requires a reservation for
 * the DESTINATION only (`dist/src/server/index.js:219-222`, status `NO_RESERVATION`) — a dialer
 * needs none — so a third party dialing that composed address reaches the dialer only if the
 * dialer coincidentally also holds a reservation on our relay, which nothing establishes. When our
 * own hop to the relay was itself inbound the prefix is an ephemeral source socket, making it
 * undialable twice over. And in the one case where it would work — dialer and we share a relay —
 * the dialer's genuine self-advertised circuit address has already reached us through `identify`,
 * so publishing the composed form adds nothing and costs a slot against
 * {@link MAX_MERGED_ADDRS_PER_PEER}. Revisit only on a MEASURED case where a peer's genuine
 * circuit address reaches a third party by no other route.
 */
export function publishableConnectionAddr(conn: DirectionalConnection): Multiaddr | undefined {
	if (conn.direction !== 'outbound') return undefined
	return conn.remoteAddr
}

/**
 * Join the two sources of a third-party-publishable address set: the publishable half of our live
 * connections, then the peer's own advertised addresses. De-duplicated, **connection-first**.
 *
 * The ordering is not cosmetic. An address that reaches `connectionAddrs` is one we OUTBOUND-dialed,
 * so libp2p has just succeeded with it; an advertised address is one we have never tried. So the
 * proven one goes first, and the recipient — which caps what it merges at
 * {@link MAX_MERGED_ADDRS_PER_PEER} — keeps the proven ones when it truncates.
 *
 * Both halves *arrive parsed* — the connection half from {@link publishableConnectionAddr}, the
 * advertised half from a peerStore record — so neither is validated here: an address libp2p built
 * is already an address. A string from the wire never reaches this function; it is parsed at its own
 * ingress instead (see the module header).
 *
 * De-duplication is by `toString()`, which `@multiformats/multiaddr` memoizes per instance, so two
 * instances of one address collapse without a parse and each address's text is computed once — the
 * same call the producer makes when it puts the address on the wire.
 *
 * NOTE: this no longer rejects the root multiaddr `/` — syntactically an address, zero bytes,
 * addresses nothing — which it did while it validated the advertised half, and
 * {@link publishableConnectionAddr} no longer rejects it either. Every source that feeds either
 * half already drops it: libp2p's `identify` filters empty multiaddrs out of both `listenAddrs` and
 * a signed peer record (`isEmptyMultiaddr` in `dist/src/utils.js`, read from `@libp2p/identify` as
 * vendored under `packages/db-p2p/node_modules`), and {@link parseCarriableMultiaddrs} rejects one
 * arriving from the wire. So the worst case is a wasted slot in a record WE publish, which the
 * recipient's own validator rejects on arrival rather than merging. Revisit if a peerStore address
 * source turns up that does not filter empty addresses.
 *
 * Split out from {@link publishableAddrsForPeer} for the one caller that has already read the
 * peerStore for other reasons (`findCluster`'s membership-scoped path reads protocols and addresses
 * in a single `store.get` per member) and must not pay a second read to reuse the rule.
 */
export function unionPublishableAddrs(connectionAddrs: readonly Multiaddr[], advertisedAddrs: readonly Multiaddr[]): Multiaddr[] {
	// Keyed on the address text, because two `Multiaddr` instances of one address are not `===` and
	// a `Set` would keep both. A `Map` preserves insertion order, which is the published order, so
	// the connection half goes in first and a later repeat never displaces what is already there.
	const byText = new Map<string, Multiaddr>()
	for (const addr of [...connectionAddrs, ...advertisedAddrs]) {
		const text = addr.toString()
		if (!byText.has(text)) byText.set(text, addr)
	}
	return Array.from(byText.values())
}

/**
 * Every address we may hand a **third** party for `peerId`.
 *
 * The single answer to that question: `findCluster` (via {@link unionPublishableAddrs}) and all
 * three redirect-address resolvers — `RepoService.getPeerAddrs`, `ClusterService.getPeerAddrs`, and
 * the `getConnectionAddrs` the node wires into the cluster service — go through this one rule.
 * They used to answer it two different ways, and the connections-only half was the weaker one: a
 * cohort member that only ever dialed US and is reachable only through a relay has its real circuit
 * address in exactly one place — the peerStore, where `identify`/`identifyPush` put it — so a
 * redirect built from connections alone described it as having no address at all.
 *
 * A peerStore read that fails or finds nothing yields the connection-derived half rather than
 * throwing: a redirect carrying half the answer is strictly better than a redirect that errors.
 */
export async function publishableAddrsForPeer(
	host: PeerAddressBookHost,
	connections: DirectionalConnection[],
	peerId: PeerId,
	log: AddressLog
): Promise<Multiaddr[]> {
	const connectionAddrs: Multiaddr[] = []
	for (const conn of connections) {
		const addr = publishableConnectionAddr(conn)
		if (addr !== undefined) connectionAddrs.push(addr)
	}
	return unionPublishableAddrs(connectionAddrs, await advertisedAddrsForPeer(host, peerId, log))
}

/**
 * The addresses `peerId` has advertised to us, as libp2p's peerStore holds them — the `Multiaddr`
 * instances themselves, not their text.
 *
 * A miss is the common case, not an anomaly — libp2p's `peerStore.get` THROWS for a peer it has no
 * record of, and a redirect routinely names cohort members we have never met — so this logs under
 * the ordinary `peer-address-book:*` tag family rather than `WARN:`, which is reserved for input we
 * were handed and rejected.
 *
 * NOTE: this adds one `peerStore.get` per redirect target where the redirect resolvers previously
 * did none. A redirect names at most `clusterSize` peers — single digits — and only fires when this
 * node is NOT responsible for the key, so the reads are bounded and off the hot path. Unmeasured;
 * if redirect volume ever shows up in a profile, batch the reads per payload (they are already
 * issued concurrently by `Promise.all` at both call sites) rather than dropping the peerStore arm.
 */
async function advertisedAddrsForPeer(host: PeerAddressBookHost, peerId: PeerId, log: AddressLog): Promise<Multiaddr[]> {
	const get = host.peerStore?.get
	if (typeof get !== 'function') return []
	try {
		const peer = await get.call(host.peerStore, peerId)
		// The stored instances, shared rather than copied: a `Multiaddr` is immutable (`encapsulate`
		// and friends return new instances, `getComponents` fresh clones), so a caller cannot reach
		// back into the peer store through one.
		return (peer?.addresses ?? []).map(a => a.multiaddr)
	} catch (err) {
		log('peer-address-book:peerstore-miss peer=%s %o', peerId.toString().substring(0, 12), err)
		return []
	}
}

/**
 * How useful the addresses we hold for a peer are **to this node's own dialer**.
 *
 * - `none` — we hold no address at all. Nobody has told us how to reach the peer.
 * - `self-relay-only` — we hold addresses, but every one of them reaches the peer by relaying
 *   through *us*. Useful to everyone except us: to use one we would have to relay to the peer
 *   through ourselves.
 * - `dialable` — at least one address does not route through us, so a dial can be attempted.
 */
export type SelfDialability = 'none' | 'self-relay-only' | 'dialable'

/**
 * Does `addr` reach its target by relaying through `relayPeerId`?
 *
 * A circuit multiaddr names its relay in the `p2p` component immediately BEFORE the
 * `p2p-circuit` marker — `/<transport>/p2p/<relay>/p2p-circuit[/p2p/<target>]`. So the question is
 * answered by walking the address's components, not by testing the string for `/p2p/<id>/p2p-circuit`:
 * the peer id after the marker (appended by libp2p's dial queue), a bare `/p2p-circuit` with no
 * relay named, and multi-hop addresses with two circuit markers all read differently as text but
 * classify correctly as components. True if ANY hop relays through `relayPeerId` — a chain that
 * passes through us at any point is one we cannot open ourselves.
 *
 * Called with our own peer id, this is the "can WE dial this?" question. It is deliberately NOT
 * the same question as {@link publishableConnectionAddr}'s: a self-relay address is perfectly
 * publishable — a cohort sibling reaching a peer through our relay is the working path — and is
 * simply unusable by the one node the circuit terminates on.
 *
 * `addr` *arrived parsed* at every call site — our own `getMultiaddrs()`, a peerStore record, or
 * the union above — so there is no unparseable address here to fail open on. A wire string becomes
 * a `Multiaddr` at {@link parseCarriableMultiaddrs}, which is where an unparseable one is rejected
 * with a `WARN:` and so never reaches this question at all.
 */
export function routesThroughRelay(addr: Multiaddr, relayPeerId: string): boolean {
	const components: Component[] = addr.getComponents()
	return components.some((component, i) =>
		component.name === 'p2p-circuit' && isRelayComponent(components[i - 1], relayPeerId))
}

/**
 * True when `component` is the `p2p` hop naming `relayPeerId` (absent/other component → false).
 *
 * `relayPeerId` is always a `PeerId.toString()`, i.e. base58btc. A multiaddr's `p2p` value usually
 * is too — but it may equally be written as a CIDv1 libp2p-key string, and `@multiformats/multiaddr`
 * keeps whichever form it was given rather than normalizing. String equality alone would therefore
 * miss a CIDv1-form self-relay address arriving from the wire (`mergePeerAddresses` accepts any
 * parseable multiaddr). The canonical compare runs only when the cheap one fails, and only for the
 * single component sitting in front of a circuit marker, so the parse is bounded to circuit
 * addresses rather than paid per address.
 */
function isRelayComponent(component: Component | undefined, relayPeerId: string): boolean {
	if (component?.name !== 'p2p' || component.value === undefined) return false
	if (component.value === relayPeerId) return true
	try {
		return peerIdFromString(component.value).toString() === relayPeerId
	} catch {
		// multiaddr accepted the component but we cannot read it back as a peer id; we simply
		// cannot claim it is ours, and the address stays dialable-as-far-as-we-know.
		return false
	}
}

/**
 * Classify what the addresses we hold for one peer are worth to our own dialer.
 *
 * `self-relay-only` is the state a relay lands in for its own reservation holders: the address
 * such a client advertises — and therefore the one we learn through `identifyPush` and store — is
 * `/<our transport addr>/p2p/<our peer id>/p2p-circuit`. Dialing it is guaranteed to fail, and the
 * failure is indistinguishable from `none` in libp2p's error text, so the two are separated here
 * instead. Nothing can repair it from our side: once the client's connection drops only the client
 * can re-initiate, so the useful response is to fail fast and let the caller move on.
 */
export function classifySelfDialability(addrs: readonly Multiaddr[], selfPeerId: string): SelfDialability {
	if (addrs.length === 0) return 'none'
	return addrs.some(addr => !routesThroughRelay(addr, selfPeerId)) ? 'dialable' : 'self-relay-only'
}

/**
 * How long one peer's remembered offer suppresses an identical one.
 *
 * The TTL exists for exactly one thing, the thing libp2p reports by no event: the peer store
 * dropping a record, or ageing an address out of one, from under us. Nothing else needs it — a peer
 * whose addresses really change (a phone that moved networks) arrives carrying a different set, so
 * the memo misses and the merge happens at once. A minute, matching `PEER_RECORD_TTL_MS` in
 * `network/peer-record-cache.ts`, which bounds the same staleness from the same silence.
 */
export const MERGED_ADDRS_TTL_MS = 60_000

/**
 * How many peers' last offers one host remembers. A peer evicted from it merges on its next offer.
 *
 * The set is a cohort's members plus redirect targets plus bootstrap peers — single digits in a real
 * deployment — so this is a guard against an unbounded ring, not a working limit.
 */
export const MERGED_ADDRS_TRACKED_PEERS = 256

/**
 * An offer of more entries than this is never remembered, and merges exactly as it did before the memo.
 *
 * The offered list is attacker-authored (see {@link MAX_LEARNED_PEERS_PER_RECORD}) and the memo
 * holds the whole of it as a key, so without a bound one record could make a node hold megabytes of
 * address text. Twice {@link MAX_MERGED_ADDRS_PER_PEER}, since an honest offer is a cohort member's
 * publishable set, and an offer this long is paying for the peer-store round trip regardless.
 */
export const MERGED_ADDRS_MEMO_MAX_OFFERED = 16

/**
 * An offer whose address text totals more characters than this is never remembered either.
 *
 * {@link MERGED_ADDRS_MEMO_MAX_OFFERED} alone does not bound what the memo holds: the key is built
 * from the RAW offer, above {@link parseCarriableMultiaddrs}, and nothing anywhere bounds the length of
 * a single offered string. One cluster frame is 8 MiB (`MAX_BLOCK_MESSAGE_BYTES`), so 64 peers
 * × 16 entries of junk text — one valid address each, to get the entry dispatched and therefore
 * remembered — would otherwise have the memo retain a frame's worth of that text per record, for a
 * TTL, up to {@link MERGED_ADDRS_TRACKED_PEERS} peers' worth. With both bounds the memo holds at
 * most 256 × 4096 characters, about 2 MB.
 *
 * Generous for honest traffic: the longest address form that occurs — a DNS name with a relay hop
 * and two peer ids — is around 250 characters, so a full 16-entry honest offer comes to about 4000.
 */
export const MERGED_ADDRS_MEMO_MAX_CHARS = 4096

/** Optional behaviour for {@link mergePeerAddresses}. */
export interface MergePeerAddressesOptions {
	/** The clock the memo's TTL reads; `Date.now` when omitted. Injected so the TTL needs no timers to test. */
	now?: () => number
}

/**
 * One peer's most recently dispatched offer, keyed as {@link offeredSetKey} spells it.
 *
 * `mergedAt` is the dispatch time and is never refreshed by a lookup, which is why this is a
 * {@link LruMap} of stamped entries rather than db-core's `ExpiringLruMap`: that map's expiry is an
 * *idle* one, refreshed on every read, so a peer offered the same set every ten seconds would keep
 * its entry alive indefinitely and {@link MERGED_ADDRS_TTL_MS} — whose whole job is to re-merge
 * eventually, in case the peer store dropped the record — would never fire.
 */
interface MergedOffer {
	readonly key: string
	readonly mergedAt: number
}

/**
 * Per host, the address set most recently offered to the peer store for each peer: the memo that
 * keeps a commit from re-merging a cohort's unchanged addresses.
 *
 * In the steady state every address a cluster record carries is one this node has already written
 * for that peer. Measured on three real libp2p nodes over loopback (`clusterSize: 3`), **32 of the
 * 32 address merges one commit performed re-merged a set identical to the previous one for that
 * peer** (gotchoices/Optimystic#70), and the next commit cost the same as the first. None of those
 * merges is cheap: `@libp2p/peer-store`'s `merge` takes the peer's write lock, decodes the stored
 * record, rebuilds it through `pbToPeer` (one `multiaddr()` parse per stored address), re-dedupes
 * and re-sorts the address list, and rebuilds the record once more for the event it dispatches.
 * Those 32 re-merges were 548 of the 1032 multiaddr parses one commit spent. On
 * `@libp2p/peer-store` 12.0.28, where that was measured, each also re-encoded the record and wrote
 * it to the datastore unconditionally; 12.0.35 (the version libp2p 3.5.4 pulls) encodes and writes
 * only when the record actually changed, when an address's `observed` stamp moved, or once per
 * `maxPeerAge / 10` (36 min) to refresh `updated`. The lock, the decode and both rebuilds are
 * unchanged, so what this memo saves is unchanged; the 32 encodes and 32 writes are not.
 *
 * The check sits **inside `mergePeerAddresses`, above {@link parseCarriableMultiaddrs}**, keyed on
 * the raw `addrs` the caller handed us, so the skip takes the validation parse and the whole
 * peer-store round trip with it: about 852 of those 1032 parses, as measured then. (852 rather than
 * 700 because the validator threw its parse away and a second pass rebuilt the `Multiaddr` list from
 * the same strings. The validator now returns what it parsed, so the same skip is worth one parse
 * per address instead of two.)
 *
 * NOTE: accepted tradeoff — putting this in the `peerStore.merge` wrapper chain beside
 * `filterStorageClaimMerges` was proposed and declined. A wrapper
 * there is the tidier home, but it sits downstream of this module's own parse of the offer: it
 * would remove the peer store's 548 parses and still pay the ~152 this file spends parsing a wire
 * offer it is about to discard. Revisit only if a caller outside this module starts
 * offering addresses to the peer store directly — `test/unchanged-cohort-merges-nothing.integration.spec.ts`
 * is what would catch that.
 *
 * NOTE: accepted tradeoff — `peerStore.delete` is NOT wrapped to forget a peer's entry, so
 * {@link MERGED_ADDRS_TTL_MS} is the only bound on a record deleted under us. A peerStore wrapper
 * could hook `delete`; this memo is not one — its {@link PeerAddressBookHost} exposes `merge` and
 * `get` and nothing else — and monkey-patching `delete` from here to gain the hook would be worse
 * than the TTL it replaces. The exposure is small: no production path in this repository removes a
 * peer record (p2p-fret's `fret-service` records that libp2p never calls it), so this costs an
 * embedding application that deletes a record directly one TTL before the addresses come back,
 * rather than the next offer. Revisit if a host turns up that deletes peer records as part of normal
 * operation.
 */
const mergedOffers = new WeakMap<PeerAddressBookHost, LruMap<string, MergedOffer>>()

/**
 * The memo for one host, created on first use.
 *
 * A `WeakMap` on the host rather than a module-global keyed by peer id: this package's suite runs
 * several nodes in one process, and a global would let one node's merges suppress another's. Not a
 * constructor parameter either — the host object is the same libp2p node at all three call sites
 * (`Libp2pKeyPeerNetwork.recordPeerAddresses`, the cluster service's `recordPeerAddresses`
 * component, and the matchmaking arrival push), so one memo per node is shared by every record and
 * redirect path without threading state through ten-argument constructors.
 */
function offersFor(host: PeerAddressBookHost): LruMap<string, MergedOffer> {
	let offers = mergedOffers.get(host)
	if (offers === undefined) {
		offers = new LruMap<string, MergedOffer>(MERGED_ADDRS_TRACKED_PEERS)
		mergedOffers.set(host, offers)
	}
	return offers
}

/**
 * Whether an offer is small enough for the memo to remember, by entry count AND by text length:
 * neither bounds the other, since no cap anywhere limits how long one offered string may be.
 *
 * An over-large offer bypasses the memo entirely — it can neither be remembered nor consult what is
 * remembered — because the alternative is letting one record decide how much the memo holds.
 */
function memoizableOffer(addrs: readonly string[]): boolean {
	if (addrs.length > MERGED_ADDRS_MEMO_MAX_OFFERED) return false
	let chars = 0
	for (const addr of addrs) {
		chars += addr.length
		if (chars > MERGED_ADDRS_MEMO_MAX_CHARS) return false
	}
	return true
}

/** The identity of an offered address set: order-independent, and unforgeable from an address's own text. */
function offeredSetKey(addrs: readonly string[]): string {
	// Sorted so two callers offering the same set in a different order hit the memo. JSON rather
	// than a joined separator because this keys the RAW offer, before `parseCarriableMultiaddrs` has
	// had a say: a crafted entry containing the separator would otherwise key the same as the two
	// honest addresses it imitates, and suppress their merge for a TTL.
	return JSON.stringify([...addrs].sort())
}

/**
 * Write dialable addresses for `peerId` into the libp2p address book, from addresses
 * carried by an application-level message.
 *
 * Trust boundary: a merged multiaddr only makes a dial *attempt* possible. The dialed
 * peer still authenticates by peer id at the noise handshake, so an address taken from
 * a record we have not otherwise verified can waste a dial but can never impersonate.
 * That is precisely why it is safe to consume addresses from an unverified message —
 * and why the cost, not the authenticity, is what needs bounding (see
 * {@link MAX_MERGED_ADDRS_PER_PEER}).
 *
 * An offer identical to the one this host last dispatched for the same peer is skipped outright
 * (see {@link mergedOffers}) — silently, because 32 skips per commit would make the
 * `peer-address-book` tag unreadable, and because `peer-address-book:merge` is then the honest count
 * of merges actually sent. Everything below that check is unchanged: the caps, the validation and
 * its `WARN:` lines, and the failure log all behave as they did; the memo decides only whether the
 * body runs at all.
 */
export function mergePeerAddresses(
	host: PeerAddressBookHost,
	peerId: PeerId,
	addrs: string[],
	log: AddressLog,
	options: MergePeerAddressesOptions = {}
): void {
	// A self entry is meaningless to our own dialer and, for a relay-only self, self-referential.
	if (peerId.toString() === host.peerId.toString()) return
	if (addrs.length === 0) return

	const merge = host.peerStore?.merge
	if (typeof merge !== 'function') return

	const now = options.now ?? Date.now
	const peerKey = peerId.toString()
	const memo = memoizableOffer(addrs)
		? { offers: offersFor(host), key: offeredSetKey(addrs) }
		: undefined
	if (memo !== undefined) {
		const last = memo.offers.get(peerKey)
		if (last !== undefined && last.key === memo.key && now() - last.mergedAt < MERGED_ADDRS_TTL_MS) return
	}

	const valid = parseCarriableMultiaddrs(addrs, log)
	if (valid.length === 0) return
	if (valid.length > MAX_MERGED_ADDRS_PER_PEER) {
		log('peer-address-book:capped peer=%s offered=%d kept=%d',
			peerId.toString().substring(0, 12), valid.length, MAX_MERGED_ADDRS_PER_PEER)
	}
	// NOTE: the memo keys the set order-independently but this truncation is order-DEPENDENT, so an
	// offer longer than the cap, re-arriving as the same set in a different order, is skipped even
	// though it would have merged a different eight. Harmless at present — an honest offer is a
	// cohort member's publishable set (connection addresses first, then peerStore, always that
	// order), single digits in a real deployment, so the cap never bites on one. If offers do start
	// exceeding MAX_MERGED_ADDRS_PER_PEER, key the memo on the truncated list instead, which costs
	// the validation parse the skip currently saves.
	const multiaddrs = valid.slice(0, MAX_MERGED_ADDRS_PER_PEER)

	log('peer-address-book:merge peer=%s addrs=%d', peerId.toString().substring(0, 12), multiaddrs.length)
	// Remembered at dispatch, not on resolution: a second offer of the same set arriving while the
	// first is still in flight is just as redundant as one arriving after it.
	if (memo !== undefined) memo.offers.set(peerKey, { key: memo.key, mergedAt: now() })
	// `merge` is async and nothing downstream awaits the address book — the very next dial
	// either sees the entry or falls back to the same failure it had before. Log a rejection
	// rather than swallowing it: a persistently failing peerStore is exactly the condition
	// that would make this whole mechanism silently inert.
	void Promise.resolve(merge.call(host.peerStore, peerId, { multiaddrs }))
		.catch((err: unknown) => {
			// Forget it, so the next offer of this set retries rather than being suppressed for a
			// TTL by a merge that never landed. `peek`, and only our own entry: a later offer may
			// already have recorded a different set, which this failure says nothing about.
			if (memo !== undefined && memo.offers.peek(peerKey)?.key === memo.key) memo.offers.delete(peerKey)
			log('WARN: peerStore.merge failed peer=%s %o', peerId.toString().substring(0, 12), err)
		})
}

/** The peer map a `ClusterRecord` carries, as it arrives off the wire (nothing about it is trusted). */
export type RecordPeerMap = Record<string, { multiaddrs?: string[] } | undefined>

/**
 * Offer the addresses a cluster record carries for its cohort to an address-book `sink`, one
 * peer at a time.
 *
 * The one traversal shared by both record ingress points — `ClusterService` (inbound, from the
 * coordinator) and `ClusterClient` (outbound, from a member's reply) — so the entries a record is
 * allowed to introduce are bounded in one place rather than two. Entries with no addresses, with
 * an id equal to `skipId`, or with an unparseable id are dropped; everything past
 * {@link MAX_LEARNED_PEERS_PER_RECORD} candidates is dropped with a log line. The per-address
 * validation, the per-peer cap, and the trust boundary live behind `sink`
 * (see {@link mergePeerAddresses}).
 */
export function mergeRecordPeerAddresses(
	peers: RecordPeerMap | undefined,
	sink: (peerId: PeerId, addrs: string[]) => void,
	log: AddressLog,
	skipId?: string
): void {
	let offered = 0
	for (const [idStr, peer] of Object.entries(peers ?? {})) {
		const addrs = peer?.multiaddrs ?? []
		if (addrs.length === 0 || idStr === skipId) continue
		if (offered >= MAX_LEARNED_PEERS_PER_RECORD) {
			// Count candidates, not successes, so a record full of unparseable ids cannot spend
			// unbounded parse attempts and log lines either.
			log('peer-address-book:record-capped kept=%d', MAX_LEARNED_PEERS_PER_RECORD)
			return
		}
		offered += 1
		let pid: PeerId
		try {
			pid = peerIdFromString(idStr)
		} catch (err) {
			// An id we cannot parse is not dialable by any route; the consensus path surfaces the
			// resulting membership failure on its own.
			log('WARN: record carried an unparseable peer id %s %o', idStr, err)
			continue
		}
		sink(pid, addrs)
	}
}
