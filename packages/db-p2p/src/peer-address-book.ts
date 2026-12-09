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
 *
 * **A peer identity travels as text and is decoded once, at the peer store.** The same rule read
 * from the other end. Nothing between a message's peer map and `peerStore.merge` wants a `PeerId`:
 * the code in between wants a map key and a log prefix, and both of those ARE the text. So
 * {@link mergePeerAddresses} takes the identity as a string and calls `peerIdFromString` only on an
 * offer it is about to write — an offer the memo skips, an addressless one, a self offer and a host
 * with no peer store all cost no decode at all. That decode is not free: of the ~115
 * `peerIdFromString` calls one steady-state commit spent, 40 were this ingress decoding ids whose
 * offers were then skipped (gotchoices/Optimystic#70) — that 40 reproduced exactly on every run,
 * while the total varied by a few. Note the deliberate asymmetry with the addresses beside it:
 * an address arrives parsed and is carried parsed, while an identity arrives as text and is carried
 * as text. Both say the same thing — convert at the boundary that needs the other form, and nowhere
 * else.
 */

import type { PeerId } from '@libp2p/interface'
import { peerIdFromString } from '@libp2p/peer-id'
import { isMultiaddr, multiaddr, type Component, type Multiaddr } from '@multiformats/multiaddr'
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

/** One peerStore address entry, as both a stored record and `patch`'s input spell one. */
export interface StoredAddress {
	multiaddr: Multiaddr
	/** Set from a signed peer record. Carried through a repair unchanged, never invented. */
	isCertified: boolean
}

/** The narrow slice of libp2p this module needs — a peer id and (optionally) a peerStore. */
export interface PeerAddressBookHost {
	peerId: PeerId
	peerStore?: {
		/**
		 * `@libp2p/peer-store` resolves this to the post-merge record, whose `addresses` have been
		 * through the same `observed` filter that hides an aged-out address — which is the reading
		 * {@link mergePeerAddresses} needs to tell whether the offer it just made actually landed.
		 * It stays typed `unknown` rather than naming that shape: a host is free to be a double that
		 * resolves nothing, and TypeScript cannot say "unknown, but read `addresses` off it when it
		 * is there". {@link storedAddressesOf} is where that reading is attempted, and where a
		 * resolution carrying no address list means *no information* rather than no addresses held.
		 *
		 * Both of libp2p's address channels, because this module writes through both: `multiaddrs`
		 * for an address carried to us by a message, which has no signed peer record behind it and
		 * so is uncertified by construction, and `addresses` for the second write of
		 * {@link restampStoredAddresses}, which puts entries back exactly as they were stored and
		 * must therefore be able to say `isCertified`. `@libp2p/peer-store` takes both on a merge
		 * (`toPeerPB` pushes `data.multiaddrs` as uncertified entries, then `data.addresses`), so
		 * for an uncertified address the two are the same write spelled two ways.
		 */
		merge?: (id: PeerId, data: { multiaddrs?: Multiaddr[], addresses?: StoredAddress[] }) => Promise<unknown>
		/**
		 * Replaces the stored address list outright — the half of {@link restampStoredAddresses}
		 * that gets an aged-out entry out of the stored record. Optional like the rest of this
		 * slice: a host without it merges and skips both the repair and the refresh.
		 */
		patch?: (id: PeerId, data: { addresses: StoredAddress[] }) => Promise<unknown>
		/**
		 * `isCertified` is optional here because only one reader needs it —
		 * {@link refreshStoredAddresses}, which writes the entries it reads straight back and must
		 * not invent or drop the flag. Every other reader wants the addresses alone.
		 */
		get?: (id: PeerId) => Promise<{ addresses?: Array<{ multiaddr: Multiaddr, isCertified?: boolean }> }>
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
 * The canonical compare behind it ({@link samePeerId}) runs only when the cheap one fails, and only
 * for the single component sitting in front of a circuit marker, so the parse is bounded to circuit
 * addresses rather than paid per address.
 */
function isRelayComponent(component: Component | undefined, relayPeerId: string): boolean {
	if (component?.name !== 'p2p' || component.value === undefined) return false
	return component.value === relayPeerId || samePeerId(component.value, relayPeerId)
}

/**
 * Are two spellings of a `p2p` component's value the same peer id? (Equal text is the caller's
 * cheap pre-check; this is the compare that costs a parse.)
 *
 * `peerKey` is always a `PeerId.toString()`, i.e. base58btc. A multiaddr's `p2p` value usually is
 * too — but it may equally be written as a CIDv1 libp2p-key string, and `@multiformats/multiaddr`
 * keeps whichever form it was given rather than normalizing. String equality alone would therefore
 * miss a CIDv1-form address arriving from the wire, which `mergePeerAddresses` accepts like any
 * other parseable multiaddr.
 */
function samePeerId(value: string, peerKey: string): boolean {
	try {
		return peerIdFromString(value).toString() === peerKey
	} catch {
		// multiaddr accepted the component but we cannot read it back as a peer id, so we cannot
		// claim it names this peer; every caller treats that as "somebody else's".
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
 *
 * It doubles as the repair window. An aged-out address cannot be re-offered more often than this, so
 * it is also the bound on how often {@link restoreAgedOutAddresses} may run for one peer — and on
 * how long an address stays unreadable once libp2p has aged it out.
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
	/**
	 * Called with the canonical peer key immediately before the peerStore merge is dispatched — and
	 * not at all for an offer the memo skipped, a self offer, or an undecodable id. A cache keyed on
	 * the peer is dropped here, so it is dropped exactly when the record is about to change.
	 *
	 * The hook exists because the memo now skips nearly every offer: a caller that dropped its own
	 * cache entry before calling would be throwing away a fresh record on every skip, and the next
	 * cohort assembly would re-read the peer store to rebuild what it already had. It does NOT fire
	 * for {@link restoreAgedOutAddresses}'s writes — those run inside the merge's `.then`, where a
	 * cache's own `peer:update` listener is the whole of what is needed.
	 */
	beforeMerge?: (peerKey: string) => void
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
	/**
	 * When this peer's addresses were last put back through {@link restoreAgedOutAddresses}, or
	 * `undefined` for never. {@link mergePeerAddresses} carries it across a replacement entry for
	 * the same peer, so "one repair per {@link MERGED_ADDRS_TTL_MS}" is a bound on the PEER rather
	 * than on an offered set an attacker can vary per message.
	 */
	readonly repairedAt?: number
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
 * could hook `delete`; this memo is not one — its {@link PeerAddressBookHost} exposes `merge`,
 * `patch` and `get` and nothing else — and monkey-patching `delete` from here to gain the hook
 * would be worse than the TTL it replaces. The exposure is small: no production path in this repository removes a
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
 * Forget this peer's memo entry, but only while it is still the offer we made.
 *
 * `offeredKey` rather than a canonical one, like every function here that addresses the memo: the
 * memo is keyed by the spelling the CALLER offered, so that a skip can answer above the decode
 * (see {@link mergePeerAddresses}'s two keys).
 */
function forgetOffer(offers: LruMap<string, MergedOffer>, offeredKey: string, key: string): void {
	// `peek`, and only our own entry: a later offer may already have recorded a different set,
	// which this failure says nothing about.
	if (offers.peek(offeredKey)?.key === key) offers.delete(offeredKey)
}

/**
 * How this module reads a peerStore write's resolution: the addresses the record holds *after* the
 * write, or `undefined` for "cannot tell".
 *
 * That distinction is the whole of the repair's safety. `@libp2p/peer-store` resolves `merge` and
 * `patch` to the post-write record, filtered by the same `observed` rule that hides an aged-out
 * address, so its `addresses` answer "did what I just offered actually land?". A host that resolves
 * something else — the unit double in `test/peer-address-book.spec.ts` resolves `undefined`, and a
 * future peer store may resolve nothing at all — is reporting *no information*, which must not read
 * as "the record holds no addresses" or every such host would repair on every single offer.
 */
function storedAddressesOf(resolved: unknown): StoredAddress[] | undefined {
	const addresses = (resolved as { addresses?: unknown } | null | undefined)?.addresses
	if (!Array.isArray(addresses)) return undefined
	const stored: StoredAddress[] = []
	for (const entry of addresses as unknown[]) {
		const ma = (entry as { multiaddr?: unknown } | null | undefined)?.multiaddr
		// A list we cannot read entry-for-entry is no information either: reading part of it would
		// make a readable address look missing and buy a repair that cannot help.
		if (!isMultiaddr(ma)) return undefined
		stored.push({ multiaddr: ma, isCertified: (entry as { isCertified?: unknown }).isCertified === true })
	}
	return stored
}

/**
 * One address's text as the peer store spells it: without a trailing `/p2p/<peerKey>`.
 *
 * `@libp2p/peer-store` strips a trailing peer-id component from an address it stores, but only when
 * the address's **first** `p2p` component is the record's own peer (`dedupeFilterAndSortAddresses`
 * in `src/utils/dedupe-addresses.ts`, 12.0.35). So a plain `/ip4/…/tcp/4001/p2p/<peer>` is stored as
 * `/ip4/…/tcp/4001`, while a circuit address keeps its trailing `/p2p/<peer>` because its first
 * `p2p` component names the *relay*. Comparing raw text would therefore read the first of those as
 * missing from a record that holds it, so both sides of {@link everyOfferedIsStored}'s comparison
 * come through here.
 *
 * Reading the last component off the text rather than from `getComponents()` is not a micro-
 * optimization dressed up: `getComponents()` clones every component, and this runs over both lists
 * on each merge actually dispatched, while a multiaddr's text is `/name/value` pairs and a peer-id
 * value is alphanumeric, so the question is exactly answerable without the clone.
 *
 * A disagreement with how the store actually spelled an address is not a correctness bug in either
 * direction — it costs a repair that was not needed, which the one-per-peer-per-TTL window bounds.
 */
function addrTextAsStored(addr: Multiaddr, peerKey: string): string {
	const text = addr.toString()
	const lastSlash = text.lastIndexOf('/')
	if (!text.slice(0, lastSlash).endsWith('/p2p')) return text
	const value = text.slice(lastSlash + 1)
	if (value !== peerKey && !samePeerId(value, peerKey)) return text
	return text.slice(0, lastSlash - '/p2p'.length)
}

/** Is every address we just offered readable in the record the write reported back? */
function everyOfferedIsStored(offered: readonly Multiaddr[], stored: readonly StoredAddress[], peerKey: string): boolean {
	const storedTexts = new Set(stored.map(a => addrTextAsStored(a.multiaddr, peerKey)))
	return offered.every(addr => storedTexts.has(addrTextAsStored(addr, peerKey)))
}

/**
 * Claim this peer's one repair for the current {@link MERGED_ADDRS_TTL_MS} window — `false` when it
 * is already spent, or when the memo no longer holds the offer we made.
 *
 * Two legitimate reasons make an offered address absent from a merge's result, and neither is the
 * ageing bug: libp2p's own cap of 100 addresses per peer (fillable at 8 per message) and an
 * embedder's `addressFilter`. Without a bound the repair would fire on every offer and never
 * succeed — two extra peer-store writes per offer, which a crafted record could buy. So the window
 * rides on the memo entry, the thing that already bounds this.
 *
 * `offeredKey` for the reason {@link forgetOffer} takes one: this addresses the memo, never the
 * peer store.
 */
function claimRepairWindow(offers: LruMap<string, MergedOffer>, offeredKey: string, key: string, now: () => number): boolean {
	// `peek`, and only our own entry: a later offer of a different set has replaced ours, and this
	// merge's result says nothing about the set the memo is suppressing now.
	const entry = offers.peek(offeredKey)
	if (entry === undefined || entry.key !== key) return false
	const at = now()
	if (entry.repairedAt !== undefined && at - entry.repairedAt < MERGED_ADDRS_TTL_MS) return false
	offers.set(offeredKey, { ...entry, repairedAt: at })
	return true
}

/**
 * Can this host do both of {@link restampStoredAddresses}'s writes? Every caller asks before it
 * starts, because every caller has its own success to log and must not log it when the primitive
 * wrote nothing — a `peerStore` slice carrying `merge` but no `patch` is a shape this interface
 * declares supported.
 */
function canRestampAddresses(host: PeerAddressBookHost): boolean {
	return typeof host.peerStore?.patch === 'function' && typeof host.peerStore?.merge === 'function'
}

/**
 * The one place that knows how to give a stored address a fresh timestamp: take the record's
 * addresses out of storage, then write back the ones that should carry the current time.
 *
 * A workaround over `@libp2p/peer-store` **12.0.35** — the version libp2p 3.5.4 requires, read as
 * vendored under `packages/db-p2p/node_modules` — written so that retiring it is a deletion rather
 * than an investigation. What it works around: `pbToPeer` filters a record's addresses on every read
 * by `observed > Date.now() - maxAddressAge` (one hour by default), and `toPeerPB` stamps each
 * address it writes with the `observed` it finds for those same address *bytes* in the raw stored
 * protobuf — which still holds an already-expired entry carrying its original stamp. So re-writing
 * an address the store has aged out re-writes the very stamp that hides it, by `merge` or by `patch`
 * alike, and the address stays unreadable; nor does the entry get cleaned up on its own, since
 * `touch` keeps expired addresses and a record whose addresses keep being re-offered never ages out.
 *
 * The complement of that is what gives this primitive its shape: `toPeerPB` rebuilds the record from
 * the addresses `pbToPeer` *reported*, which have had every lapsed entry filtered out already — so
 * any write that goes through it and does not name a lapsed address drops that address from storage,
 * leaving no stamp for a later write of it to inherit. One rule, both halves: a lapsed address
 * survives in storage only until the next `merge`, `patch` or `save` that does not name it, and the
 * one write that cannot restore it is a write that does. `touch` is the exception, and the reason the
 * paragraph above still holds: it re-encodes the stored protobuf as it stands, so the stamp libp2p
 * writes through it at disconnect evicts nothing. Hence remove first and rewrite second, below — and
 * hence, too, a peer that lapsed while away needs nothing from us when it reconnects (see
 * {@link refreshStoredAddresses}).
 * `tickets/blocked/libp2p-cannot-restore-an-address-it-aged-out.md` carries the upstream report and
 * says how to retire this when a fix ships.
 *
 * The one way out through the public API is to make the stored record *not contain* the address, so
 * the stamp lookup misses and falls back to `Date.now()`:
 *
 * - `patch(peerId, { addresses: keep })` replaces the stored list outright, so every entry absent
 *   from `keep` leaves storage. The kept ones go back carrying their own original stamps, since
 *   those bytes are still in the record the patch reads — so a kept address is neither removed nor
 *   granted a longer life, and goes on ageing on its own schedule. A `patch` replaces only the
 *   fields its `data` names, leaving protocols, metadata, tags and the signed envelope untouched.
 * - `merge(peerId, { addresses: restamp })` then writes `restamp` back, now stamped `Date.now()`.
 *   A `merge` rather than a second `patch` deliberately: it joins with whatever the record holds at
 *   that moment, so an address a concurrent writer adds between the two writes survives, where a
 *   patch of `keep ∪ restamp` would replace it away. That narrows (it cannot close — see below) the
 *   lost-write window to the gap between the caller's read and the `patch`.
 *
 * The two sets overlap freely: a `restamp` entry that is also in `keep` is deduped by the store
 * (`dedupeFilterAndSortAddresses` keeps the first occurrence's `isCertified`, and `keep` is written
 * first), so it simply ends up re-stamped.
 *
 * Resolves to what the `merge` reported back — the post-write record, filtered by the ageing rule —
 * so a caller can check what actually landed. A host whose peerStore cannot do both writes resolves
 * `undefined` without writing; both callers here check that themselves, because both have their own
 * success to log.
 *
 * NOTE: accepted tradeoff — the caller's `keep` set was read before the `patch` takes the peer's
 * write lock, so an address another writer added in between is replaced away. The peer store offers
 * a caller no compare-and-set, so the window cannot be closed from here, only kept narrow — one
 * read immediately followed by the `patch`, and the `merge` above chosen so the *second* write
 * clobbers nothing. Weighed and kept because the alternative is the bug: without the rewrite an
 * address nothing re-offers lapses after an hour and stays unreadable until some write of that
 * record does not name it — for a reservation client's circuit address, not until it reconnects. The
 * writer that matters is identify, which has the same property (`@libp2p/identify`'s `utils.ts` does
 * `peerStore.patch(remotePeer, peer)` with a whole address list) and which writes once per
 * connection and on each identify-push; a dropped address comes back on the next push, reconnect,
 * or cluster record carrying it. Revisit if the peer store ever gains a conditional write.
 */
export async function restampStoredAddresses(
	host: PeerAddressBookHost,
	peerId: PeerId,
	keep: readonly StoredAddress[],
	restamp: readonly StoredAddress[]
): Promise<unknown> {
	const store = host.peerStore
	const patch = store?.patch
	const merge = store?.merge
	if (typeof patch !== 'function' || typeof merge !== 'function') return undefined
	await patch.call(store, peerId, { addresses: [...keep] })
	return await merge.call(store, peerId, { addresses: [...restamp] })
}

/**
 * Make addresses the peer store has aged out of a record usable again, on the offer that reported
 * them missing: {@link restampStoredAddresses} keeping the addresses the record still holds and
 * re-stamping the offered ones.
 *
 * `multiaddrs` is the same validated, truncated list the merge above dispatched — no second parse,
 * no address from the wire that {@link parseCarriableMultiaddrs} has not seen, and no path around
 * {@link MAX_MERGED_ADDRS_PER_PEER}. It is re-stamped as uncertified, which is what offering it
 * through libp2p's `multiaddrs` channel already said: an address carried by a message has no signed
 * peer record behind it.
 *
 * Bounded to one repair per peer per {@link MERGED_ADDRS_TTL_MS} by {@link claimRepairWindow}, which
 * the caller claims before calling.
 */
async function restoreAgedOutAddresses(
	host: PeerAddressBookHost,
	peerId: PeerId,
	peerKey: string,
	multiaddrs: Multiaddr[],
	live: StoredAddress[],
	log: AddressLog,
	forget: () => void
): Promise<void> {
	if (!canRestampAddresses(host)) return
	const short = peerKey.substring(0, 12)
	let resolved: unknown
	try {
		resolved = await restampStoredAddresses(host, peerId, live,
			multiaddrs.map(multiaddr => ({ multiaddr, isCertified: false })))
	} catch (err) {
		// A repair that did not land taught the store nothing, so the memo must not go on
		// suppressing this set for a TTL on the strength of a failed write.
		forget()
		log('WARN: peer-store address repair failed peer=%s %o', short, err)
		return
	}
	log('peer-address-book:repaired peer=%s addrs=%d kept=%d', short, multiaddrs.length, live.length)
	const stored = storedAddressesOf(resolved)
	// One line and then the window, not a retry: an address still missing after a successful
	// remove-and-rewrite is something other than the ageing bug — an embedder `addressFilter`, or
	// libp2p's 100-address cap — and retrying would spend two peer-store writes per offer forever.
	if (stored !== undefined && !everyOfferedIsStored(multiaddrs, stored, peerKey)) {
		log('WARN: peerStore kept no readable entry for an address it accepted peer=%s', short)
	}
}

/**
 * Write dialable addresses for `peerIdStr` into the libp2p address book, from addresses
 * carried by an application-level message.
 *
 * The identity arrives as **text**, and is decoded exactly once — below the memo check, above the
 * address validation — so that the offers this function declines cost no decode (see the module
 * header's second rule, and {@link MergePeerAddressesOptions.beforeMerge} for the one thing a
 * caller may still want to do at the moment of a dispatch).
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
 * of merges actually sent. Everything below that check behaves as it always did — the caps, the
 * validation and its `WARN:` lines, the failure log — and the memo decides only whether any of it
 * runs. The identity's decode is deliberately on that same side of the check, which is why a skip
 * now costs a string compare and a map lookup and nothing else.
 *
 * An offer that IS dispatched is then checked against what the merge reports back, because the merge
 * resolving to the post-merge record makes that check free: an offered address missing from it has
 * been aged out of the stored record, where re-offering it can never bring it back, and
 * {@link restoreAgedOutAddresses} is the one thing that can — at most once per peer per
 * {@link MERGED_ADDRS_TTL_MS}, and only for an offer small enough for the memo to have remembered.
 */
export function mergePeerAddresses(
	host: PeerAddressBookHost,
	peerIdStr: string,
	addrs: string[],
	log: AddressLog,
	options: MergePeerAddressesOptions = {}
): void {
	// A self entry is meaningless to our own dialer and, for a relay-only self, self-referential.
	// The cheap spelling compare here, the canonical one that costs a decode below: every producer
	// writes a `PeerId.toString()`, so this is the compare that fires in practice.
	if (peerIdStr === host.peerId.toString()) return
	if (addrs.length === 0) return

	const merge = host.peerStore?.merge
	if (typeof merge !== 'function') return

	const now = options.now ?? Date.now
	// TWO KEYS for one peer, and they must not be crossed. `offeredKey` is the spelling the CALLER
	// handed over; the memo is addressed by it, because the memo has to answer before the decode —
	// skipping the decode on a redundant offer is the whole of this function's shape. `peerKey`
	// below is the CANONICAL `PeerId.toString()`, and is the only spelling the repair path may
	// compare against the `/p2p/<id>` text inside a stored address.
	//
	// NOTE: keying the memo by the offered spelling makes its skip depend on an invariant held
	// OUTSIDE this file — that every producer writes `PeerId.toString()`. One peer named in two
	// accepted spellings (base58btc and the CIDv1 libp2p-key form) takes two memo slots and merges
	// twice. Harmless today: `findCluster` writes a record's keys canonically and both redirect
	// sites canonicalize a target they have already decoded, and the amplification ceiling is
	// MAX_LEARNED_PEERS_PER_RECORD either way, since varying the offered ADDRESSES already misses
	// the memo. Revisit if a producer ever puts a non-canonical spelling on the wire — then key the
	// memo on `peerKey` and accept a decode per skipped offer, which is the whole cost this shape
	// exists to avoid.
	const offeredKey = peerIdStr
	const memo = memoizableOffer(addrs)
		? { offers: offersFor(host), key: offeredSetKey(addrs) }
		: undefined
	const last = memo?.offers.get(offeredKey)
	if (memo !== undefined && last !== undefined && last.key === memo.key && now() - last.mergedAt < MERGED_ADDRS_TTL_MS) return

	// The one decode in this function, and it is reached only by an offer that is about to be
	// written. It sits above `parseCarriableMultiaddrs` so that an id we cannot read is still
	// rejected before any address validation is paid for it — a record of nothing but garbage ids
	// must not buy the address parse too.
	let peerId: PeerId
	try {
		peerId = peerIdFromString(offeredKey)
	} catch (err) {
		// An id we cannot parse is not dialable by any route; the consensus path surfaces the
		// resulting membership failure on its own.
		log('WARN: unparseable peer id offered for address learning %s %o', offeredKey, err)
		return
	}
	const peerKey = peerId.toString()
	// The compare that costs the decode, run only when the cheap one above missed — mirroring how
	// `isRelayComponent` defers to `samePeerId`. A peer id has a CIDv1 libp2p-key spelling as well
	// as a base58btc one, and nothing stops a record naming this node in the other one; without
	// this the node would merge wire-supplied addresses into its own peer-store record.
	if (peerKey === host.peerId.toString()) return

	const valid = parseCarriableMultiaddrs(addrs, log)
	if (valid.length === 0) return
	if (valid.length > MAX_MERGED_ADDRS_PER_PEER) {
		log('peer-address-book:capped peer=%s offered=%d kept=%d',
			peerKey.substring(0, 12), valid.length, MAX_MERGED_ADDRS_PER_PEER)
	}
	// NOTE: the memo keys the set order-independently but this truncation is order-DEPENDENT, so an
	// offer longer than the cap, re-arriving as the same set in a different order, is skipped even
	// though it would have merged a different eight. Harmless at present — an honest offer is a
	// cohort member's publishable set (connection addresses first, then peerStore, always that
	// order), single digits in a real deployment, so the cap never bites on one. If offers do start
	// exceeding MAX_MERGED_ADDRS_PER_PEER, key the memo on the truncated list instead, which costs
	// the validation parse the skip currently saves.
	const multiaddrs = valid.slice(0, MAX_MERGED_ADDRS_PER_PEER)

	log('peer-address-book:merge peer=%s addrs=%d', peerKey.substring(0, 12), multiaddrs.length)
	// Remembered at dispatch, not on resolution: a second offer of the same set arriving while the
	// first is still in flight is just as redundant as one arriving after it. `repairedAt` rides
	// across the replacement, so offering a different set cannot reset the repair window.
	if (memo !== undefined) memo.offers.set(offeredKey, { key: memo.key, mergedAt: now(), repairedAt: last?.repairedAt })
	options.beforeMerge?.(peerKey)
	// `merge` is async and nothing downstream awaits the address book — the very next dial
	// either sees the entry or falls back to the same failure it had before. Log a rejection
	// rather than swallowing it: a persistently failing peerStore is exactly the condition
	// that would make this whole mechanism silently inert.
	void Promise.resolve(merge.call(host.peerStore, peerId, { multiaddrs }))
		.then(async resolved => {
			// Detection costs nothing: `merge` already resolves to the post-merge record, filtered
			// by the same rule that hides an aged-out address. All that changed here is that the
			// resolution stopped being thrown away.
			//
			// Repair only for an offer the memo remembered, because the memo entry is where the
			// one-per-TTL window lives, and only on a host that can `patch`.
			if (memo === undefined || typeof host.peerStore?.patch !== 'function') return
			const stored = storedAddressesOf(resolved)
			// `peerKey` here, not `offeredKey`: these two compare a stored address's trailing
			// `/p2p/<id>` against the peer, and the store spells that canonically.
			if (stored === undefined || everyOfferedIsStored(multiaddrs, stored, peerKey)) return
			// `offeredKey` here, and in `forgetOffer` below: both address the MEMO.
			if (!claimRepairWindow(memo.offers, offeredKey, memo.key, now)) return
			await restoreAgedOutAddresses(host, peerId, peerKey, multiaddrs, stored, log,
				() => { forgetOffer(memo.offers, offeredKey, memo.key) })
		})
		.catch((err: unknown) => {
			// Forget it, so the next offer of this set retries rather than being suppressed for a
			// TTL by a merge that never landed.
			if (memo !== undefined) forgetOffer(memo.offers, offeredKey, memo.key)
			log('WARN: peerStore.merge failed peer=%s %o', peerKey.substring(0, 12), err)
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
 * allowed to introduce are bounded in one place rather than two. Entries with no addresses or with
 * an id equal to `skipId` are dropped; everything past {@link MAX_LEARNED_PEERS_PER_RECORD}
 * candidates is dropped with a log line. The per-address validation, the per-peer cap, the decode
 * of the id itself, and the trust boundary all live behind `sink` (see {@link mergePeerAddresses}).
 *
 * The record's key is handed to `sink` as the text it arrived as, undecoded: in the steady state
 * every one of these offers is one the sink's memo refuses, so decoding here would be ~40 base-x
 * decodes per commit paid to be discarded (gotchoices/Optimystic#70). The cap below still counts
 * **candidates rather than successes**, which is what keeps a record of nothing but garbage ids
 * from spending unbounded work: each candidate costs one failed decode wherever that decode
 * happens, and this stops the traversal regardless of how many of them the sink accepts.
 */
export function mergeRecordPeerAddresses(
	peers: RecordPeerMap | undefined,
	sink: (peerIdStr: string, addrs: string[]) => void,
	log: AddressLog,
	skipId?: string
): void {
	let offered = 0
	for (const [idStr, peer] of Object.entries(peers ?? {})) {
		const addrs = peer?.multiaddrs ?? []
		if (addrs.length === 0 || idStr === skipId) continue
		if (offered >= MAX_LEARNED_PEERS_PER_RECORD) {
			log('peer-address-book:record-capped kept=%d', MAX_LEARNED_PEERS_PER_RECORD)
			return
		}
		offered += 1
		sink(idStr, addrs)
	}
}

/**
 * How often {@link refreshConnectedPeerAddresses} re-stamps the stored addresses of each peer this
 * node is connected to.
 *
 * Twenty minutes against `@libp2p/peer-store`'s one-hour default `maxAddressAge`, so every address
 * is re-stamped roughly three times over before it could lapse and a missed tick (a tick whose
 * writes all reject, say) costs nothing.
 *
 * **Coupled to `maxAddressAge`, which this module cannot read.** libp2p exposes no accessor for it,
 * and an embedder may lower it through `peerStore: { maxAddressAge }` on the libp2p init. An
 * embedder who lowers it below this interval gives up the guarantee: a connected peer's addresses
 * can then lapse for up to one interval, and the only ones that come back are the ones some other
 * node keeps telling us about (`restoreAgedOutAddresses` repairs those on the next offer) — an
 * address learned from a peer's own `identify`, which nothing re-offers, stays unreadable until its
 * next identify-push or reconnect. Lower this constant alongside `maxAddressAge` if you do that.
 */
export const CONNECTED_ADDRS_REFRESH_INTERVAL_MS = 20 * 60_000

/**
 * Re-stamp every address the peer store holds for `peerId`, so none of them ages out while we are
 * still connected to the peer. Answers whether it rewrote anything.
 *
 * This is prevention, not repair, and for the addresses it covers it is the only remedy available
 * while the connection lives. {@link restoreAgedOutAddresses} can bring back an address some other
 * node keeps telling us about, because the offer that fails to land is itself the detection. Nothing
 * tells us a *reservation client's* circuit address: the client dialed us, so the connection is
 * inbound and its `remoteAddr` is the far side's ephemeral source socket rather than anything
 * publishable; and we are the node others learn that address *from*, so no cluster record or
 * redirect payload carries it back to us. So for as long as that one connection lasts — for a phone
 * parked on a relay, hours — the writes touching the address re-offer the same bytes, whose stamp
 * `toPeerPB` preserves, and once the stored stamp lapses only the raw protobuf still holds the
 * address text and no public API reads that. The one write on a live connection that would end a
 * lapse is the *first* identify-push over it: its inbound stream negotiates a protocol this
 * connection has not recorded yet, so `recordProtocol` evicts ahead of the push's own `patch`. But
 * nothing makes a parked peer push, and a second push over the same connection negotiates nothing
 * (see the note on the addressless early return below). Hence refreshing the stamp *before* it
 * lapses.
 *
 * A reconnect does end the lapse, which is why this pass covers a connection's life and no more:
 * libp2p's own `Connection.recordProtocol` merges a protocol on the first stream negotiated over the
 * new connection, and a write naming no address drops the lapsed entry from storage (see
 * {@link restampStoredAddresses}), so identify's `patch` behind it finds no stamp to inherit and
 * writes the address stamped afresh. Pinned in `test/a-relearned-address-comes-back.spec.ts`.
 *
 * An open connection is no exemption: 12.0.35's `markConnected` keeps a *record* from being deleted,
 * while the `observed` filter in `pbToPeer` is per address and has no connection arm.
 *
 * Keeps nothing and re-stamps everything, carrying each entry's `isCertified` through unchanged, so
 * a certified address does not quietly become uncertified (which would re-order this node's dial
 * attempts: libp2p's `address-sorter` tries certified addresses first).
 *
 * Costs, per peer per call: one peerStore read and two writes, each of which dispatches a
 * `peer:update` that drops the peer's entry from `PeerRecordCache` (`network/peer-record-cache.ts`),
 * so the next membership lookup for that peer re-reads its record. That cache already drops an entry
 * once a minute for exactly this kind of unreported change, so a drop every twenty minutes adds
 * nothing measurable.
 *
 * Errors are contained here rather than raised: a failed refresh costs a lapse an hour later, never
 * a caller's failure, and the caller is a timer.
 *
 * NOTE: accepted tradeoff — because this caller keeps nothing, the record holds NO addresses between
 * {@link restampStoredAddresses}'s two writes, so a `findCluster` assembly landing in that window
 * publishes this peer with no address and logs one spurious `findCluster:addressless-members`.
 * Weighed and kept: the window is two awaits on a local datastore once per peer per
 * {@link CONNECTED_ADDRS_REFRESH_INTERVAL_MS}, the next assembly corrects it, and an addressless
 * member is admitted rather than dropped. The fallback, if it ever matters, is to refresh in two
 * halves — keep `[a0]` and re-stamp the rest, then keep the rest and re-stamp `[a0]` — which is four
 * writes and never empty for a peer holding more than one address. Revisit if that log line actually
 * shows up.
 *
 * NOTE: re-stamping EVERYTHING means a connected peer's addresses stop ageing out entirely, including
 * the ones a third party taught us through {@link mergePeerAddresses} — which is additive, so a
 * stale address another node keeps reporting is pinned alive for as long as the connection lives
 * rather than lapsing in an hour, and this node goes on publishing it for that peer
 * ({@link publishableAddrsForPeer}), costing third parties a dial each. Bounded, and self-correcting
 * in the steady state: identify's `patch` REPLACES the whole list on every connection and every
 * identify-push, so each one prunes whatever third parties added. Unmeasured, and not separable from
 * the remedy — the addresses this pass exists for are indistinguishable from the rest at this layer
 * (nothing records which writer taught us an address). If it ever matters, re-stamp only the
 * addresses the record reports as this peer's own listen addresses, which needs provenance the peer
 * store does not keep. Revisit if a peer's stale addresses show up in `findCluster` output or dial
 * failures against a connected peer.
 */
export async function refreshStoredAddresses(host: PeerAddressBookHost, peerId: PeerId, log: AddressLog): Promise<boolean> {
	const store = host.peerStore
	const get = store?.get
	const merge = store?.merge
	if (typeof get !== 'function' || typeof merge !== 'function' || !canRestampAddresses(host)) return false
	const short = peerId.toString().substring(0, 12)
	let live: StoredAddress[] | undefined
	try {
		// Read immediately before the write, with nothing awaited in between: the gap between this
		// read and the `patch` is the lost-write window documented on {@link restampStoredAddresses}.
		live = storedAddressesOf(await get.call(store, peerId))
	} catch (err) {
		// A connected peer with no record at all is odd but not this function's problem to solve:
		// identify writes one, and the next tick will find it.
		log('peer-address-book:peerstore-miss peer=%s %o', short, err)
		return false
	}
	// `undefined` is "cannot tell" (see {@link storedAddressesOf}), and an empty list is a record
	// holding nothing. Neither has an address to re-stamp.
	//
	// NOTE: a CONNECTED peer reading addressless means this pass has already failed to prevent a
	// lapse — an embedder lowered `maxAddressAge` below {@link CONNECTED_ADDRS_REFRESH_INTERVAL_MS},
	// or a run of ticks had all their writes rejected. Nothing is done here about the expired bytes
	// that record may still hold, because evicting them would not restore the address either:
	// restoration needs a *write* of it, and for a reservation client's circuit address there is none
	// until the client reconnects — which brings it back unaided, by the eviction rule documented on
	// {@link restampStoredAddresses}.
	// The one thing eviction would additionally buy is that a repeat identify-PUSH over the still-open
	// connection could land: `Connection.recordedProtocols` memoises per connection, so a second push
	// negotiates nothing and merges nothing, and its `patch` inherits the stale stamp. If that ever
	// matters, `patch(peerId, { addresses: [] })` here is the eviction.
	if (live === undefined || live.length === 0) return false
	try {
		await restampStoredAddresses(host, peerId, [], live)
	} catch (err) {
		log('WARN: peer-store address refresh failed peer=%s %o', short, err)
		// Because this caller keeps nothing, a sequence that fails BETWEEN its two writes leaves the
		// record addressless — and for the addresses this pass exists to protect, nothing would ever
		// put them back. So one plain write-back, which is not the remove-then-rewrite trick and does
		// not need it: against an emptied record the bytes are gone, so these stamp fresh, and
		// against a record the failed `patch` never touched it is a no-op that preserves their
		// stamps. One attempt, then give up to the next tick: a store rejecting writes will reject
		// this one too, and the addresses are still readable until the hour runs out.
		try {
			await merge.call(store, peerId, { addresses: [...live] })
		} catch (retryErr) {
			// The one line that says a connected peer may now be holding no address at all.
			log('WARN: peer-store address write-back failed peer=%s %o', short, retryErr)
		}
		return false
	}
	log('peer-address-book:refreshed peer=%s addrs=%d', short, live.length)
	return true
}

/**
 * Re-stamp the stored addresses of every peer `connections` names, once each — one tick of the
 * periodic pass {@link CONNECTED_ADDRS_REFRESH_INTERVAL_MS} drives. Answers how many peers were
 * rewritten.
 *
 * Connected peers and no others, which is the whole of the scope decision. A connected peer's
 * addresses are the ones this node publishes on that peer's behalf (`publishableAddrsForPeer`) and
 * the ones no other node will ever teach it, so their currency is this node's responsibility. An
 * address held for a peer we are neither connected to nor being told about has no claim to currency:
 * letting that one age out is libp2p's design working as intended, and keeping it alive forever would
 * mean dialing addresses from days ago.
 *
 * Sequentially, not with `Promise.all`: each peer costs three datastore operations under that peer's
 * own lock, nothing downstream waits on this pass, and a cohort's worth of concurrent peer-store
 * writes is exactly the kind of burst that shows up on a phone. Never rejects — see
 * {@link refreshStoredAddresses}.
 */
export async function refreshConnectedPeerAddresses(
	host: PeerAddressBookHost,
	connections: readonly { remotePeer: PeerId }[],
	log: AddressLog
): Promise<number> {
	const seen = new Set<string>()
	let refreshed = 0
	for (const conn of connections) {
		const peerId = conn.remotePeer
		// Several connections to one peer are ordinary (a direct dial plus a circuit, say); its
		// record is one record.
		if (peerId === undefined || !seen.add(peerId.toString())) continue
		if (await refreshStoredAddresses(host, peerId, log)) refreshed += 1
	}
	return refreshed
}
