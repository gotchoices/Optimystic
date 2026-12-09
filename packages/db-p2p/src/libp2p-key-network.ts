import type { AbortOptions, Libp2p, PeerId, Stream } from "@libp2p/interface";
import { toString as u8ToString } from 'uint8arrays'
import type { ClusterPeers, ConnectedCohort, CoordinatorIntent, FindCoordinatorOptions, IKeyNetwork, IPeerNetwork, RoutingKey } from "@optimystic/db-core";
import { peerIdFromString } from '@libp2p/peer-id'
import type { Multiaddr } from '@multiformats/multiaddr'
import type { FretService, SerializedTable } from 'p2p-fret'
import { hashKey, hashPeerId, lexLess, minDistance } from 'p2p-fret'
import { createLogger, verbose } from './logger.js'
import { classifySelfDialability, mergePeerAddresses, publishableConnectionAddr, unionPublishableAddrs, type AddressLog } from './peer-address-book.js'
import type { IPeerReputation } from './reputation/types.js'
import { openProtocolStream } from './network/open-protocol-stream.js'
import type { PreparedStreams } from './network/prepared-streams.js'
import { UNDECLARED_STREAM_OPEN_DEADLINES, type StreamOpenDeadlines } from './rpc-deadline.js'
import type { BootstrapContact } from './network/bootstrap-contact.js'
import { admittedBy, type NetworkMembershipGate } from './network-membership-gate.js'
import { PeerRecordCache, readPeerStoreRecord, type PeerStoreRecord } from './network/peer-record-cache.js'
import { ConnectionRuns } from './network/connection-runs.js'
import { storageServingProtocols } from './network/storage-protocols.js'

interface WithFretService { services?: { fret?: FretService } }

export type NetworkMode = 'forming' | 'joining';

/**
 * The peers a node was configured to join through, as {@link Libp2pKeyPeerNetwork} needs them.
 * Passed only when the configuration names at least one peer other than the node itself.
 */
export interface BootstrapContactOptions {
	/** What the node has established about those peers since it started (`BootstrapContactTracker` in `network/bootstrap-contact.ts`). */
	contact: BootstrapContact;
	/**
	 * The most a cohort lookup that would come back with nobody but this node in it waits for one
	 * of those peers to join this node's view, in milliseconds, counted from the key network's
	 * construction. `0` never waits. See `Libp2pKeyPeerNetwork.bootstrapContactImminent`.
	 */
	contactTimeoutMs: number;
}

/**
 * Error codes surfaced by {@link Libp2pKeyPeerNetwork.findCoordinator}. Callers
 * (notably the batch-retry logic in `NetworkTransactor`) can inspect `.code`
 * to distinguish between "transient — try again with different excludes" and
 * "terminal — stop retrying".
 */
export const FIND_COORDINATOR_ERROR_CODES = {
	/**
	 * Last-resort self-coordination was blocked by a HARD verdict from the
	 * self-coordination guard — self-coordination switched off by config, or a detected
	 * partition / suspicious shrinkage on a WRITE. Retrying is unlikely to help. A
	 * *deferrable* denial (see {@link SelfCoordinationDecision.deferrable}) never produces
	 * this code: selection degrades to self with a warning instead.
	 */
	SELF_COORDINATION_BLOCKED: 'SELF_COORDINATION_BLOCKED',
	/**
	 * Self-coordination was already attempted and self is now excluded. On a solo
	 * or bootstrap node with no other peers, this means retries are exhausted and
	 * the original error from the prior attempt should be surfaced instead.
	 */
	SELF_COORDINATION_EXHAUSTED: 'SELF_COORDINATION_EXHAUSTED',
	/** No peer (including self) is an eligible coordinator. */
	NO_COORDINATOR_AVAILABLE: 'NO_COORDINATOR_AVAILABLE',
	/**
	 * The candidate set was non-empty but every non-self candidate serves a
	 * DIFFERENT network's protocol (or none of this network's). Distinct from
	 * NO_COORDINATOR_AVAILABLE so a Sereus-style trace points at the real cause —
	 * "peer(s) do not serve this network's protocol" — instead of a generic
	 * "all candidates excluded" / super-majority failure.
	 */
	NO_NETWORK_COORDINATOR: 'NO_NETWORK_COORDINATOR'
} as const;

export type FindCoordinatorErrorCode =
	typeof FIND_COORDINATOR_ERROR_CODES[keyof typeof FIND_COORDINATOR_ERROR_CODES];

/**
 * Network-membership classification of a peer relative to THIS node's network,
 * derived from the peer's libp2p peerStore protocol list:
 * - `serves`   — advertises this network's namespaced `cluster`/`repo` protocol.
 * - `foreign`  — has a non-empty protocol list but none for this network → another network.
 * - `unknown`  — protocol list empty / peer absent → identify not yet completed. This is
 *                both a fresh same-network peer (will flip to `serves`) AND a cross-network
 *                peer (whose network-namespaced identify can NEVER complete, so it stays
 *                `unknown` forever) — indistinguishable at a single instant, separated over
 *                the retry/stabilization window. A peer this node has already seen serving
 *                reads `serves` instead, across a restart too (`rememberedServing`).
 *
 * A peer the embedder's membership predicate refuses (`NodeOptions.isNetworkMember`) reads
 * `foreign` whatever its protocol list says.
 */
export type NetworkMembership = 'serves' | 'foreign' | 'unknown';

/** What a peer's peerStore record says of one protocol (`Libp2pKeyPeerNetwork.protocolSupport`). */
export type ProtocolSupport = 'listed' | 'unlisted' | 'unknown';

export class FindCoordinatorError extends Error {
	readonly code: FindCoordinatorErrorCode;
	constructor(code: FindCoordinatorErrorCode, message: string) {
		super(message);
		this.name = 'FindCoordinatorError';
		this.code = code;
	}
}

/**
 * `.code` on {@link SelfRelayOnlyAddressesError}. A stable string so it survives the
 * `ClusterErrorEnvelope` round trip (`toClusterErrorEnvelope` carries `name` and `code`) and shows
 * up as `code=SELF_RELAY_ONLY_ADDRESSES` on `ProtocolClient`'s `dial:fail` line instead of `none`.
 */
export const SELF_RELAY_ONLY_ERROR_CODE = 'SELF_RELAY_ONLY_ADDRESSES';

/**
 * Thrown by {@link Libp2pKeyPeerNetwork.connect} when we hold addresses for a peer but EVERY one
 * of them reaches it by relaying through this node.
 *
 * This is the steady state a relay reaches for its own reservation holders: the address such a
 * client advertises is `/<our transport addr>/p2p/<our peer id>/p2p-circuit`, which is correct and
 * useful to every node except us. Dialing it asks us to relay to the client through ourselves, so
 * it can only fail — with an error text (`NoValidAddressesError`, or an `AggregateError` of
 * `Can not dial self`, depending on whether the circuit transport is registered as a dialer here)
 * that is indistinguishable from "nobody ever taught us an address". Retrying cannot help: once the
 * client's connection drops, only the client can re-initiate. So we fail fast and distinctly,
 * letting the caller's existing exclude-and-continue logic move to another cohort member instead of
 * burning a dial timeout.
 */
export class SelfRelayOnlyAddressesError extends Error {
	readonly code = SELF_RELAY_ONLY_ERROR_CODE;
	constructor(peer: string, protocol: string, addrCount: number) {
		super(
			`Peer ${peer} is reachable only through a circuit on THIS node: all ${addrCount} address(es) ` +
			`we hold route back through us, so no dial for ${protocol} can succeed. ` +
			`Only that peer can re-establish the connection.`
		);
		this.name = 'SelfRelayOnlyAddressesError';
	}
}

/** Snapshot format this build writes and is willing to read. Bump on any incompatible change. */
export const PERSISTED_STATE_VERSION = 2 as const;

/**
 * On-disk snapshot of what this node learned about the network last run.
 *
 * `version` is a compatibility fence, not a migration hook: a snapshot that does not carry
 * `PERSISTED_STATE_VERSION` is discarded whole rather than translated. Version 2 exists because
 * FRET 1.0.0-beta.1 made `SerializedPeerEntry.avgLatencyMs` nullable, where `null` means "never
 * measured". Earlier FRET wrote `0` for that case, and 0 now reads as a genuine zero-millisecond
 * round trip — the best possible score, ahead of every honestly measured peer. Since relevance
 * drives next-hop preference *and* capacity eviction, importing such a table would both misroute
 * and permanently evict good peers in favour of phantoms.
 */
export interface PersistedNetworkState {
	version: typeof PERSISTED_STATE_VERSION;
	networkHighWaterMark: number;
	lastConnectedTimestamp: number;
	consecutiveIsolatedSessions: number;
	fretTable?: SerializedTable;
	/**
	 * Peers in `fretTable` this node has seen serving this network (see
	 * `Libp2pKeyPeerNetwork.rememberedServing`). Optional rather than a version bump: a snapshot
	 * without it restores an empty memory, which is exactly what an older build knew.
	 */
	servingPeers?: string[];
}

export interface NetworkStatePersistence {
	load(): Promise<PersistedNetworkState | undefined>;
	save(state: PersistedNetworkState): Promise<void>;
}

/**
 * Configuration options for self-coordination behavior
 */
export interface SelfCoordinationConfig {
	/** Time (ms) after last connection before allowing self-coordination. Default: 30000 */
	gracePeriodMs?: number;
	/** Threshold for suspicious network shrinkage (0-1). >50% drop is suspicious. Default: 0.5 */
	shrinkageThreshold?: number;
	/** Allow self-coordination at all. Default: true (for testing). Set false in production. */
	allowSelfCoordination?: boolean;
}

/**
 * Decision result from self-coordination guard
 */
export interface SelfCoordinationDecision {
	allow: boolean;
	reason: 'bootstrap-node' | 'partition-detected' | 'suspicious-shrinkage' | 'grace-period-not-elapsed' | 'extended-isolation' | 'hwm-decay' | 'disabled';
	warn?: boolean;
	/**
	 * Set on a denial. `true` means "self is not the PREFERRED coordinator right now, but
	 * nothing says it is unsafe" — the last-resort tier degrades to self with a warning
	 * rather than failing the caller. `false` means there is a positive reason to refuse
	 * (operator config, or evidence of a partition) and the caller is failed.
	 *
	 * Hardness by reason, given the caller's {@link CoordinatorIntent}:
	 *
	 * | reason                    | write      | read       |
	 * | ------------------------- | ---------- | ---------- |
	 * | `disabled`                | hard       | hard       |
	 * | `grace-period-not-elapsed`| deferrable | deferrable |
	 * | `partition-detected`      | hard       | deferrable |
	 * | `suspicious-shrinkage`    | hard       | deferrable |
	 *
	 * `grace-period-not-elapsed` is deferrable for BOTH because it is a timing condition
	 * with no evidence behind it: the same node, with the same FRET table and the same zero
	 * connections, is allowed to self-coordinate once the clock passes `gracePeriodMs`. It
	 * postpones an isolated write rather than preventing it (a self-only cohort always
	 * commits alone; `allowClusterDownsize` does not reach that path), so failing the
	 * caller buys no safety.
	 *
	 * The read column is uniformly deferrable because none of these reasons protects a
	 * read: self-coordinating a read means "answer from my own replica", which is what an
	 * isolated node must accept anyway, and the layers below already report the quality of
	 * that answer (`CoordinatorRepo.fetchBlockFromCluster` short-circuits a self-only cohort
	 * as conclusive; an unreachable cohort comes back flagged `unavailable`). `disabled` is
	 * the exception for both intents — it is an explicit operator switch, not an inference.
	 *
	 * NOTE: optional, so a NEW denial branch that forgets to set it silently reads as HARD
	 * (`findCoordinator` tests `deferrable !== true`) — safe for a write, but it reinstates
	 * the original defect for a read: an outright lookup failure where degrading to our own
	 * replica would do. Every denial branch today sets it explicitly. If a fifth reason is
	 * ever added, either set it there too or split this into a discriminated union
	 * (`{ allow: true, … } | { allow: false, deferrable: boolean, … }`) so omission is a
	 * compile error.
	 */
	deferrable?: boolean;
}

/**
 * What `Libp2pKeyPeerNetwork.assembleServingCohort` derives for a key — the one answer both
 * `findCluster` and `findCoordinator` work from.
 */
interface ServingCohort {
	/**
	 * The responsible peers for the key: the nearest `clusterSize` serving members in proximity
	 * order (nearest first). This node is present exactly when it is one of them.
	 */
	cohort: string[]
	/**
	 * The proximity band the cohort was cut from, BEFORE membership classification: every live
	 * ring member FRET returned for the key (the over-fetch width on the scoped path), plus this
	 * node when it serves. Wider than the cohort; used for the retry-futility test, which must
	 * see not-yet-identified members too.
	 */
	band: string[]
	/**
	 * Scoped path only: the peerStore records the band's non-self members were classified by, so a
	 * caller that also needs their addresses (`findCluster`'s backfill) or re-checks their
	 * membership (`findCoordinator`'s final scope check) works from the same records.
	 */
	peerStoreRecords?: Record<string, PeerStoreRecord>
	/**
	 * No member of the band other than this node serves this network. On a ring no wider than the
	 * band that is the same answer for every key: this node knows of nobody else to hold anything.
	 * It is also what a joining node sees before the peers it was configured with have arrived, so
	 * it is the trigger for the bootstrap contact wait.
	 */
	alone: boolean
	/**
	 * Scoped path only: the cohort is every peer FRET holds near the key that could serve this
	 * network. FRET returned fewer peers than it was asked for, so it knows of none further out; no
	 * band member is still unidentified; and the cut to `clusterSize` left no serving member out.
	 * Where {@link Libp2pKeyPeerNetwork.connectedCohort} starts.
	 */
	spansBand?: boolean
}

export class Libp2pKeyPeerNetwork implements IKeyNetwork, IPeerNetwork {
	private readonly selfCoordinationConfig: Required<SelfCoordinationConfig>;
	private networkHighWaterMark = 1;
	private lastConnectedTime = Date.now();
	private consecutiveIsolatedSessions = 0;
	/**
	 * This node's configured bootstrap peers, when it has any other than itself. Two rules read
	 * it, and they answer different questions:
	 *
	 *  - {@link bootstrapContactImminent}: a cohort lookup that would come back with nobody but
	 *    this node in it waits, bounded, while one of these peers is demonstrably on its way into
	 *    this node's view.
	 *  - {@link awaitingBootstrapContact}: until every one of them has been heard from, this
	 *    node's self-only view is not evidence that a block was never created.
	 *
	 * NOTE: a frozen "bootstrap peers were configured" flag once gated the coordinator retry
	 * window from this slot, and was removed from that decision because it never changed: a node
	 * configured with a bootstrap address it never reached read as "company is coming" forever
	 * and paid the retry sleep on every lookup ({@link retryCouldImprove} asks libp2p for live
	 * evidence instead). Neither rule above brings that back. The wait is entered only on
	 * evidence available now, never on the configuration alone; it is bounded by
	 * `contactTimeoutMs`; and the first time it ends without contact it is closed for the life
	 * of the process. The awaiting-contact answer costs a lookup no time at all.
	 */
	private readonly bootstrap?: BootstrapContactOptions;
	/** When the bootstrap contact wait gives up, as a `Date.now()` value. */
	private readonly bootstrapWaitDeadline: number;
	/** Why the bootstrap contact wait ended without contact, once it has; it is never entered again. */
	private bootstrapWaitClosed?: 'deadline' | 'nothing-arriving';
	private readonly persistence?: NetworkStatePersistence;

	// NOTE: ten positional parameters. The options-bag conversion was weighed a third time when the
	// ninth (`membership`) was added and deferred again: it would touch ~110 construction sites, 99 of
	// them in `test/libp2p-key-network.spec.ts`, while an optional trailing parameter touches only the
	// production site that passes it. The tenth (`preparedStreams`) was added the same way, by the
	// ticket's explicit choice not to reshuffle the list in a latency change. Take the conversion when
	// that spec is rewritten, and before an eleventh parameter in any case.
	constructor(
		private readonly libp2p: Libp2p,
		/**
		 * Replication factor / target cohort breadth for peer selection. REQUIRED, deliberately:
		 * a silent default here meant a caller that did not know the node's cluster size quietly
		 * selected a different-width cohort than the node's own consensus path used for the same
		 * key. Reuse the node's own instance (`node.keyNetwork`) where one exists; a caller that
		 * genuinely must construct standalone passes `DEFAULT_CLUSTER_SIZE` (`cluster/cluster-policy.ts`).
		 */
		private readonly clusterSize: number,
		selfCoordinationConfig?: SelfCoordinationConfig,
		bootstrap?: BootstrapContactOptions,
		persistence?: NetworkStatePersistence,
		private readonly reputation?: IPeerReputation,
		/**
		 * Network-namespaced protocol prefix (`/optimystic/<networkName>`). When
		 * provided, coordinator/cohort selection is scoped to peers that serve THIS
		 * network's `cluster`/`repo` protocol, so a peer that only belongs to another
		 * network sharing the same physical nodes/bootstraps is never chosen. When
		 * ABSENT, the membership filter is disabled.
		 *
		 * NOTE: optional for the same reason `clusterSize` used to be — "most call sites don't
		 * know the network name" — and that reason no longer holds: both production sites now
		 * pass it (`libp2p-node-base.ts`, and the foreign-node fallback in the Quereus
		 * collection-factory), and only the mock-based cases in `test/libp2p-key-network.spec.ts`
		 * omit it. So a caller omitting it today gets the filter silently off, exactly the shape
		 * that let a second key network be built with a wrong cohort width. Left optional because
		 * making it required would touch ~50 construction sites in that one spec and no reachable
		 * caller is affected. Make it required (or take the whole list as an options bag) the
		 * moment a THIRD production construction site appears, or when that spec is rewritten.
		 */
		private readonly protocolPrefix?: string,
		/**
		 * The hedge and dead-connection delays {@link connect} opens streams under — the node's
		 * `LinkDeadlines` (`createLibp2pNodeBase` passes them, and so does the foreign-node fallback in
		 * the Quereus collection-factory when the node carries them). A caller built without a node
		 * gets the undeclared defaults, which is what every deadline falls back to.
		 */
		private readonly streamOpen: StreamOpenDeadlines = UNDECLARED_STREAM_OPEN_DEADLINES,
		/**
		 * The embedder's "is this peer one of us?" check (`NodeOptions.isNetworkMember`), in the total
		 * form `createNetworkMembershipGate` builds. When present, a remote peer it refuses is never a
		 * cohort member and never a coordinator pick, whatever its protocol list says
		 * ({@link membershipOf}, {@link isSelectable}, {@link getCachedCoordinator}). Absent → no check.
		 * Requires {@link protocolPrefix}: the unscoped path classifies nobody.
		 */
		private readonly membership?: NetworkMembershipGate,
		/**
		 * Streams negotiated ahead of the request that takes them (`network/prepared-streams.ts`), which
		 * {@link connect} takes from and replenishes. Absent → every request opens a fresh stream, as
		 * every construction other than `createLibp2pNodeBase`'s does.
		 */
		private readonly preparedStreams?: PreparedStreams
	) {
		if (membership !== undefined && protocolPrefix == null) {
			throw new Error('Libp2pKeyPeerNetwork: a network membership gate needs a protocolPrefix — the unscoped path classifies no peer, so the gate would never run')
		}
		// Built here rather than as a field initializer: field initializers run before the
		// constructor body, where `this.libp2p` (a parameter property) is not yet assigned.
		this.log = createLogger('libp2p-key-network', this.libp2p.peerId.toString())
		this.streamOpenLog = createLogger('open-protocol-stream', this.libp2p.peerId.toString())
		// NOTE: no production construction site in this repo passes a SelfCoordinationConfig —
		// both leave it `undefined` (libp2p-node-base.ts, and the foreign-node fallback in
		// quereus-plugin-optimystic's collection-factory.ts), so these defaults are always what
		// is in force and no operator can tune them. If tuning `gracePeriodMs` is ever needed,
		// those two sites have to thread the config through first. Low urgency: a grace-period denial no longer fails the caller, it only costs
		// a write the findCoordinator retry window before self-coordinating — and only when that
		// window is worth paying at all (see `retryCouldImprove`), so an isolated node pays nothing.
		this.selfCoordinationConfig = {
			gracePeriodMs: selfCoordinationConfig?.gracePeriodMs ?? 30_000,
			shrinkageThreshold: selfCoordinationConfig?.shrinkageThreshold ?? 0.5,
			allowSelfCoordination: selfCoordinationConfig?.allowSelfCoordination ?? true
		};
		this.bootstrap = bootstrap;
		this.bootstrapWaitDeadline = Date.now() + (bootstrap?.contactTimeoutMs ?? 0);
		this.persistence = persistence;
		this.setupConnectionTracking();
		this.setupSelfAddressTracking();
		this.peerRecords = new PeerRecordCache(this.libp2p, { log: this.log });
		this.connectionRuns = new ConnectionRuns(this.libp2p);
		// Empty on the unscoped path, which classifies nobody and so never asks.
		this.storageProtocols = protocolPrefix == null ? [] : storageServingProtocols(protocolPrefix);
	}

	/**
	 * Diagnostic label for the `retry-futile` log line: configured to join through other peers
	 * (`'joining'`) or not (`'forming'`). No decision reads it.
	 */
	private get networkMode(): NetworkMode {
		return this.bootstrap ? 'joining' : 'forming';
	}

	/** The cluster size this instance actually resolved to, for `assertClusterSizeCoupling`. */
	get effectiveClusterSize(): number {
		return this.clusterSize;
	}

	/**
	 * The network-namespaced protocol prefix (`/optimystic/<networkName>`) selection is scoped to,
	 * or `undefined` when the network-membership filter is off. Readable so a spec can assert the
	 * node's attached instance really is network-scoped without reaching into a private field.
	 */
	get effectiveProtocolPrefix(): string | undefined {
		return this.protocolPrefix;
	}

	/** `IPeerNetwork.localPeerId`: the libp2p node's own id. */
	get localPeerId(): PeerId {
		return this.libp2p.peerId;
	}

	// coordinator cache: key (base64url) -> peerId until expiry (bounded LRU-ish via Map insertion order)
	private readonly coordinatorCache = new Map<string, { id: PeerId, expires: number }>()
	private static readonly MAX_CACHE_ENTRIES = 1000
	private readonly log: ReturnType<typeof createLogger>
	/** The `open-protocol-stream` logger {@link connect} hands `openProtocolStream`, suffixed with this node's peer id. */
	private readonly streamOpenLog: ReturnType<typeof createLogger>
	/**
	 * This instance's logger, in the shape `peer-address-book.ts` accepts. Declared once so the
	 * five address predicates that take a sink all report under the same peer-id-suffixed
	 * namespace, rather than five separately-written adapters drifting apart.
	 */
	private readonly addressLog: AddressLog = (fmt, ...args) => this.log(fmt, ...args)
	/**
	 * Every peerStore record this class classifies or publishes a peer from, kept per peer until
	 * libp2p reports it changed (`network/peer-record-cache.ts`). The one exception is
	 * {@link assertNotSelfRelayOnly}, which reads the store directly.
	 */
	private readonly peerRecords: PeerRecordCache
	/** The connection run each connected peer is on, for {@link connectedCohort}. */
	private readonly connectionRuns: ConnectionRuns
	/** This network's storage protocols ({@link servesThisNetwork}), named once by `storageServingProtocols`. */
	private readonly storageProtocols: readonly string[]

	private toCacheKey(key: Uint8Array): string { return u8ToString(key, 'base64url') }

	/**
	 * Set up connection event tracking to update high water mark and last connected time.
	 */
	private setupConnectionTracking(): void {
		this.libp2p.addEventListener('connection:open', () => {
			this.updateNetworkObservations();
		});
	}

	/**
	 * This node's own dialable addresses, as strings, memoized between address changes.
	 *
	 * `libp2p.getMultiaddrs()` is NOT cheap **when this node has a wildcard listen address**:
	 * expanding `0.0.0.0` across the host's interfaces goes through `os.networkInterfaces()`, a
	 * full NIC sweep measured at **3.19 ms of a 3.49 ms call**. Measured per configuration on one
	 * host: 4.44 ms/call with a TCP listener, **0.001 ms/call with no listen addrs at all** (an
	 * edge/mobile client dialling out over websockets — nothing to expand, empty address list).
	 * So the win here is real for listening peers (service and reference nodes, which commit too)
	 * and near-zero for a dial-only client; do not quote the headline figure at a profile that
	 * never pays it. Every
	 * `findCluster` builds a cluster record containing self's addresses, and every commit calls
	 * `findCluster` through `ClusterCoordinator.resolveCohort` — so a cold `apply schema` paid one NIC sweep per
	 * commit. On a solo node with zero peers that was ~13.8 ms per call and **49% of the whole
	 * apply** (issue #8); the addresses it recomputed were identical every time.
	 *
	 * Invalidated on `self:peer:update`, which libp2p emits whenever this node's own address set
	 * changes (a transport binding, a relay reservation, an observed-address promotion), so the
	 * cache cannot outlive its answer. A fresh array is returned on every call: the value goes
	 * into a `ClusterPeers` record the caller owns and may mutate.
	 *
	 * NOTE: the invalidation is not instantaneous, and it is not unconditional. libp2p reaches
	 * that event through `AddressManager._updatePeerStoreAddresses`, which is **debounced by
	 * 1000 ms** and then writes the peer record — so for up to about a second after a transport
	 * starts or stops listening, a record published here can carry the previous address set.
	 * That write is also fire-and-forget (`.catch` logs and swallows), so a peerStore failure
	 * leaves this memo stale until the next successful address change. Both are acceptable
	 * today: addresses change at startup and at relay-reservation time, not per commit, and a
	 * momentarily-stale record lands on paths that already handle it — a missing address reads
	 * as `addressless` and a departed one fails the dial, and the caller retries or excludes in
	 * either case. Revisit if address churn ever becomes routine (frequent relay rotation, a
	 * mobile node changing networks under load), or if a stale published address ever shows up
	 * as a dial failure nobody can explain — this memo is the first thing to suspect.
	 */
	private selfMultiaddrsCache: string[] | undefined;

	private setupSelfAddressTracking(): void {
		this.libp2p.addEventListener('self:peer:update', () => {
			this.selfMultiaddrsCache = undefined;
		});
	}

	/** {@link selfMultiaddrsCache}, populated on first use. */
	private getSelfMultiaddrs(): string[] {
		this.selfMultiaddrsCache ??= this.libp2p.getMultiaddrs().map(ma => ma.toString());
		return this.selfMultiaddrsCache.slice();
	}

	/**
	 * Update network high water mark and last connected time.
	 * Called on new connections.
	 */
	private updateNetworkObservations(): void {
		const connections = this.libp2p.getConnections?.() ?? [];
		if (connections.length > 0) {
			this.lastConnectedTime = Date.now();
			this.consecutiveIsolatedSessions = 0;
		}

		try {
			const fret = this.getFret();
			const estimate = fret.getNetworkSizeEstimate();
			if (estimate.size_estimate > this.networkHighWaterMark) {
				this.networkHighWaterMark = estimate.size_estimate;
				this.log('network-hwm-updated mark=%d confidence=%f', this.networkHighWaterMark, estimate.confidence);
			}
		} catch {
			// FRET not available - use connection count as fallback
			const connectionCount = this.libp2p.getConnections?.().length ?? 0;
			const observedSize = connectionCount + 1; // +1 for self
			if (observedSize > this.networkHighWaterMark) {
				this.networkHighWaterMark = observedSize;
				this.log('network-hwm-updated mark=%d (from connections)', this.networkHighWaterMark);
			}
		}

		this.persistState();
	}

	async initFromPersistedState(): Promise<void> {
		if (!this.persistence) return;
		const state = await this.persistence.load();
		if (!state) return;

		// Discard, don't translate. A foreign-version snapshot is cheap to replace — the high-water
		// mark and the peer table are both re-learned within a few stabilization ticks — and far
		// cheaper than reasoning about what an older FRET meant by any given field.
		if (state.version !== PERSISTED_STATE_VERSION) {
			this.log('init:state-discarded version=%o want=%d', state.version, PERSISTED_STATE_VERSION);
			return;
		}

		this.networkHighWaterMark = state.networkHighWaterMark;
		this.lastConnectedTime = state.lastConnectedTimestamp;
		this.consecutiveIsolatedSessions = state.consecutiveIsolatedSessions;

		if (state.fretTable) {
			try {
				// Must be awaited: importTable is async as of FRET 1.0.0-beta.1 and enforces capacity
				// against the self ring coordinate it hashes on demand. Left floating, the restore
				// races that enforcement against whatever runs next, and a rejection escapes this
				// catch entirely rather than being logged as a skipped import.
				await this.getFret().importTable(state.fretTable);
			} catch (err) { this.log('init:fret-import-skipped %o', err); }
		}
		for (const id of state.servingPeers ?? []) this.rememberedServing.add(id);

		// If HWM > 1 but FRET table is empty/self-only, increment isolated sessions
		if (state.networkHighWaterMark > 1) {
			const fretEntryCount = state.fretTable?.entries?.length ?? 0;
			if (fretEntryCount <= 1) {
				this.consecutiveIsolatedSessions++;
				this.log('init:isolated-session count=%d hwm=%d', this.consecutiveIsolatedSessions, this.networkHighWaterMark);
			}
		}
	}

	/**
	 * Can another attempt plausibly return a BETTER answer than this one did? Consulted ONLY
	 * when the current attempt found no candidate and the node holds zero connections — i.e.
	 * purely to decide whether the 500ms inter-attempt sleep is worth paying.
	 *
	 * Answered from evidence available NOW, never from configuration or history (whether
	 * bootstrap peers were configured is frozen at construction and `networkHighWaterMark` is
	 * monotonic, so both used to keep the window open forever on a node that could never fill it):
	 *  - a non-self candidate in the FRET neighbourhood for this key — a peer we know of and
	 *    route to; a connection to it landing during the sleep makes it selectable.
	 *  - a dial in flight (`queued` / `active` in libp2p's dial queue) — a connection attempt
	 *    that can complete inside the sleep. This is the signal that covers a
	 *    configured-but-not-yet-reached bootstrap peer: while its dial runs, the window is
	 *    worth paying; once the dial has failed, it is not.
	 *
	 * Neither present → nothing this call can wait for; break to the last-resort tier.
	 *
	 * NOTE: accepted regression — a node with no known peers and no dial in flight that
	 * received an INBOUND connection during a sleep it now skips will route that one lookup to
	 * self instead of to the arriving peer. A self pick is never cached, so the next lookup
	 * picks the peer up; the benefit is that every genuinely isolated lookup stops paying ~1s
	 * per block. Inbound reachability is deliberately NOT a futility signal: it holds for
	 * nearly every node with a listen address, so it would neuter the test.
	 * NOTE: deliberately no `peerStore` scan — "we have a record of a peer" is not "a peer can
	 * arrive in the next 500ms". A peerStore entry with no FRET entry and no in-flight dial is
	 * a peer nobody is currently attempting, and the scan is an async datastore iteration on a
	 * per-lookup hot path.
	 */
	private retryCouldImprove(candidateIds: string[]): boolean {
		if (candidateIds.some(id => id !== this.libp2p.peerId.toString())) return true;
		return this.dialsInFlight() > 0;
	}

	/**
	 * Number of dials libp2p is currently attempting (`queued` or `active`) — a connection
	 * that can plausibly complete inside the inter-attempt sleep.
	 *
	 * Over-inclusive by design: the queue may hold a dial to an excluded, banned, or
	 * foreign-network peer. That keeps the retry window (conservative, matches the behaviour
	 * before the futility test existed); cross-referencing it would cost more than the sleep
	 * it saves. `getDialQueue` is non-optional on the Libp2p interface, so an absent method
	 * only ever means a test mock — treated as "no evidence of an in-flight dial", exactly as
	 * `getConnections?.()` is handled elsewhere.
	 *
	 * NOTE: this bounds — it does not eliminate — the futile window for the motivating case (a
	 * node whose only configured bootstrap is unreachable). FRET re-probes such a peer at most
	 * once per its capped 32s backoff (`fret-service.ts` `recordBackoff`: base 1000ms × factor
	 * ≤32), and each probe's dial can sit `active` for libp2p's 10s `DIAL_TIMEOUT` — so up to
	 * roughly a third of wall-clock still has a dial in flight, and lookups in those stretches
	 * still pay ~1s. Paying there is correct (a succeeding probe makes the peer selectable);
	 * revisit only if either upstream constant moves far enough to make the duty cycle ~1.
	 */
	private dialsInFlight(): number {
		return (this.libp2p.getDialQueue?.() ?? [])
			.filter(d => d.status === 'queued' || d.status === 'active').length;
	}

	/**
	 * The caller-independent half of eligibility: this peer is neither excluded by the caller
	 * nor banned by reputation. Shared by all three places `findCoordinator` narrows a candidate
	 * list — the cohort tier, the connected-peer fallback, and the retry-futility input — so the
	 * futility test can never disagree with the tiers about who is pickable.
	 *
	 * NOTE: eligibility here is deliberately blind to self-dialability, so on a relay
	 * `findCoordinator` can still pick one of our own reservation holders and only then fail fast
	 * with `SelfRelayOnlyAddressesError`. The caller's exclude-and-continue walk
	 * (`db-core/utility/batch-coordinator.ts`) absorbs it, and each such pick now costs an
	 * instant refusal rather than a burned dial timeout, so it is a selection round-trip, not a
	 * stall — and the verdict is a live peerStore read that a stale eligibility filter would have
	 * to guess at. If a relay serving many reservation holders is ever measured spending real time
	 * walking through them, feed the verdict into the tiers instead of discovering it at dial.
	 */
	private isSelectable(id: string, excluded: Set<string>): boolean {
		return !excluded.has(id) && !(this.reputation?.isBanned(id)) && !this.refusedMembership(id);
	}

	/**
	 * Does the embedder's membership predicate refuse this peer? Never true for self (the gate admits
	 * it) or with no predicate configured. Read live on every call, so no verdict outlasts the
	 * predicate's answer.
	 */
	private refusedMembership(id: string): boolean {
		return !admittedBy(this.membership, id);
	}

	private persistState(): void {
		if (!this.persistence) return;
		const state: PersistedNetworkState = {
			version: PERSISTED_STATE_VERSION,
			networkHighWaterMark: this.networkHighWaterMark,
			lastConnectedTimestamp: this.lastConnectedTime,
			consecutiveIsolatedSessions: this.consecutiveIsolatedSessions,
		};
		try {
			const fret = this.getFret();
			state.fretTable = fret.exportTable();
		} catch { /* FRET not available */ }
		// Bounded by the table being saved beside it: a peer FRET has forgotten is never in a band,
		// so its verdict would be dead weight across every later restart.
		const inTable = new Set(state.fretTable?.entries.map(e => e.id) ?? []);
		state.servingPeers = [...this.rememberedServing].filter(id => inTable.has(id));
		void this.persistence.save(state).catch(err => this.log('persist-state-failed %o', err));
	}

	/**
	 * Coalesces the saves a burst of changed verdicts would trigger — one cohort assembly can
	 * classify a whole band — into one, after the synchronous classification loop finishes.
	 */
	private persistScheduled = false;

	private schedulePersist(): void {
		if (!this.persistence || this.persistScheduled) return;
		this.persistScheduled = true;
		queueMicrotask(() => {
			this.persistScheduled = false;
			this.persistState();
		});
	}

	/**
	 * Determine if self-coordination should be allowed based on network observations.
	 *
	 * Principle: If we've ever seen a larger network, assume our connectivity is the problem,
	 * not the network shrinking.
	 *
	 * A denial is classified as HARD or DEFERRABLE via {@link SelfCoordinationDecision.deferrable}
	 * — see that field for the reason/intent table. A hard denial fails the caller; a deferrable
	 * one only means "self is not the preferred coordinator", and the last-resort tier degrades
	 * to self with a warning.
	 *
	 * @param intent What the caller means to do with the coordinator. Defaults to `'write'`,
	 * the conservative reading, so callers that don't know are held to the stricter bar.
	 */
	shouldAllowSelfCoordination(intent: CoordinatorIntent = 'write'): SelfCoordinationDecision {
		// A read never coordinates a mutation, so every evidence-based denial below is merely
		// a preference for a better-placed peer — the caller can always be answered from this
		// node's own replica. Only the explicit `disabled` switch is absolute for a read.
		const deferrableOnEvidence = intent === 'read';

		// Check global disable
		if (!this.selfCoordinationConfig.allowSelfCoordination) {
			return { allow: false, reason: 'disabled', deferrable: false };
		}

		// Case 1: New/bootstrap node (never seen larger network)
		if (this.networkHighWaterMark <= 1) {
			return { allow: true, reason: 'bootstrap-node' };
		}

		// Case 1b: Repeated isolation across sessions — decay HWM to allow eventual self-coordination
		if (this.consecutiveIsolatedSessions >= 3) {
			this.log('self-coord-allowed: hwm-decayed sessions=%d', this.consecutiveIsolatedSessions);
			return { allow: true, reason: 'hwm-decay', warn: true };
		}

		// Case 2: Check for partition via FRET
		try {
			const fret = this.getFret();
			if (fret.detectPartition()) {
				this.log('self-coord-blocked: partition-detected intent=%s', intent);
				return { allow: false, reason: 'partition-detected', deferrable: deferrableOnEvidence };
			}

			// Case 3: Suspicious network shrinkage (>threshold drop)
			const estimate = fret.getNetworkSizeEstimate();
			const shrinkage = 1 - (estimate.size_estimate / this.networkHighWaterMark);
			if (shrinkage > this.selfCoordinationConfig.shrinkageThreshold) {
				this.log('self-coord-blocked: suspicious-shrinkage current=%d hwm=%d shrinkage=%f intent=%s',
					estimate.size_estimate, this.networkHighWaterMark, shrinkage, intent);
				return { allow: false, reason: 'suspicious-shrinkage', deferrable: deferrableOnEvidence };
			}
		} catch {
			// FRET not available - be conservative
			const connections = this.libp2p.getConnections?.() ?? [];
			if (this.networkHighWaterMark > 1 && connections.length === 0) {
				// We've seen peers before but have none now - suspicious
				const timeSinceConnection = Date.now() - this.lastConnectedTime;
				if (timeSinceConnection < this.selfCoordinationConfig.gracePeriodMs) {
					this.log('self-coord-blocked: grace-period-not-elapsed since=%dms', timeSinceConnection);
					return { allow: false, reason: 'grace-period-not-elapsed', deferrable: true };
				}
			}
		}

		// Case 4: Recently connected (grace period not elapsed)
		const timeSinceConnection = Date.now() - this.lastConnectedTime;
		if (timeSinceConnection < this.selfCoordinationConfig.gracePeriodMs) {
			const connections = this.libp2p.getConnections?.() ?? [];
			// Only block if we have no connections but did recently
			if (connections.length === 0) {
				this.log('self-coord-blocked: grace-period-not-elapsed since=%dms', timeSinceConnection);
				// Deferrable for BOTH intents: nothing here is evidence, only a clock. The same
				// node with the same information self-coordinates once gracePeriodMs elapses.
				return { allow: false, reason: 'grace-period-not-elapsed', deferrable: true };
			}
		}

		// Case 5: Extended isolation with gradual shrinkage - allow with warning
		this.log('self-coord-allowed: extended-isolation (warn)');
		return { allow: true, reason: 'extended-isolation', warn: true };
	}

	/**
	 * Memoize the coordinator for a key. A pick of SELF is deliberately ignored — the
	 * cache is consulted ahead of every selection tier but a read's own-replica tier
	 * ({@link selfReadVerdict}), so a self entry would keep the
	 * key routed at our own (possibly stale) replica for the full TTL long after a
	 * better-placed peer became reachable, and would return self without re-consulting
	 * {@link shouldAllowSelfCoordination}, letting a partitioned node silently serve its
	 * own data. Self needs no memoizing anyway: every tier that can select it re-derives
	 * it from a local lookup with no dial and no retry sleep.
	 *
	 * The gate lives here rather than at each call site because most writers are OUTSIDE
	 * this class — `recordCoordinator` is public and is fed self-valued picks by
	 * `NetworkTransactor` (it writes back whatever `findCoordinator` returned, including
	 * self) and by `RepoClient`/`ClusterClient` on redirect responses.
	 */
	public recordCoordinator(key: RoutingKey, peerId: PeerId, ttlMs = 30 * 60 * 1000): void {
		if (peerId.toString() === this.libp2p.peerId.toString()) {
			this.log('coordinator-cache:self-write-ignored key=%s', this.toCacheKey(key).substring(0, 12))
			return
		}
		const k = this.toCacheKey(key)
		const now = Date.now()
		for (const [ck, entry] of this.coordinatorCache) {
			if (entry.expires <= now) this.coordinatorCache.delete(ck)
		}
		this.coordinatorCache.set(k, { id: peerId, expires: now + ttlMs })
		while (this.coordinatorCache.size > Libp2pKeyPeerNetwork.MAX_CACHE_ENTRIES) {
			const firstKey = this.coordinatorCache.keys().next().value as string | undefined
			if (firstKey == null) break
			this.coordinatorCache.delete(firstKey)
		}
	}

	/**
	 * Learn how to reach `peerId` from addresses carried by an application-level message
	 * (a cluster record's peer map, a redirect payload). See {@link mergePeerAddresses} for
	 * the rules and the trust boundary; this is the {@link IPeerNetwork} entry point every
	 * protocol client dials through.
	 */
	public recordPeerAddresses(peerIdStr: string, multiaddrs: string[]): void {
		// The cache entry is dropped through `beforeMerge` rather than here, so it is dropped only
		// for an offer actually being written — early enough that a lookup in the moment before the
		// merge's `peer:update` re-reads the record rather than serving the one from before this
		// node was taught, and not at all for the offers the memo skips. Dropping it here instead
		// would throw away a fresh record on nearly every offer a commit makes and make the next
		// cohort assembly re-read the peer store, which is the cost `PeerRecordCache` exists to
		// avoid.
		mergePeerAddresses(this.libp2p, peerIdStr, multiaddrs, this.addressLog,
			{ beforeMerge: peerKey => this.peerRecords.invalidate(peerKey) })
	}

	/**
	 * A remembered coordinator pick, re-checked against the membership predicate: an entry for a
	 * peer it now refuses is evicted, and the lookup falls through to the tiers. That is the one
	 * verdict this class caches, and a pick recorded before the predicate refused its peer — or fed
	 * in by a redirect (`recordCoordinator` is public) — would otherwise be served for the rest of
	 * its TTL.
	 *
	 * NOTE: a cached coordinator is trusted without re-deriving the key's cohort. A peer that
	 * has since LEFT the cohort (ring growth shifted the nearest set) is corrected on the next
	 * hop rather than here: the server-side responsibility check redirects to a current member
	 * (`RepoService.checkRedirect`, whose target overwrites this hint), and a peer that has gone
	 * away fails its dial and is excluded by the caller. Re-deriving the cohort on every cache
	 * hit would cost the same FRET walk and membership classification the cache exists to skip.
	 */
	private getCachedCoordinator(key: RoutingKey): PeerId | undefined {
		const k = this.toCacheKey(key)
		const hit = this.coordinatorCache.get(k)
		if (hit && hit.expires > Date.now()) {
			if (!this.refusedMembership(hit.id.toString())) return hit.id
			this.log('findCoordinator:cache-refused key=%s coordinator=%s', k.substring(0, 12), hit.id.toString().substring(0, 12))
		}
		if (hit) this.coordinatorCache.delete(k)
		return undefined
	}

	/**
	 * Open a stream to `peerId` on `protocol` — on a live connection when we hold one that answers,
	 * and otherwise dialing.
	 *
	 * Connection selection and fallback live in {@link openProtocolStream}, the single place in this
	 * package that opens a protocol stream: a direct connection ahead of a resettable circuit-relay
	 * one, entries libp2p has not yet evicted skipped, limited connections opted in to; an open that
	 * stays pending past the hedge delay is hedged with the next connection and then a fresh dial,
	 * the first stream to open wins, and a connection whose open stays pending for the whole
	 * dead-connection delay is aborted as dead (`open-stream:connection-dead`) so the next request
	 * does not pick it. Both delays are this node's `LinkDeadlines`, passed at construction.
	 *
	 * With a {@link PreparedStreams} pool, a stream already negotiated for this peer and protocol is
	 * handed out instead, and either way the pool is told to have the next one ready. That is what
	 * takes the negotiation round trip off the request path: `negotiateFully: false` is meant to skip
	 * waiting for the remote's protocol acknowledgement, and is safe here because this is
	 * request/response and the caller always reads a reply, so an unsupported-protocol failure
	 * deferred to the first read is still observed — but `@libp2p/multistream-select@7` accepts the
	 * option and ignores it, so opening a stream costs one link round trip even on a connection that
	 * is already open, and a dial deadline shorter than that round trip fails every request that does
	 * not find a prepared stream (`test/stream-open-costs-a-round-trip.spec.ts` pins this, and fails if
	 * libp2p honours the option again). It is passed anyway, since it costs nothing and takes effect if
	 * it is ever honoured.
	 *
	 * The caller's `AbortSignal` is forwarded so a per-peer dial deadline (enforced upstream by
	 * `ProtocolClient.processMessage`) rejects the open with its own reason — `DialTimeoutError` when
	 * every path is slow — and cancels a fresh dial in flight. It does not end an open on an existing
	 * connection: that runs on to the dead-connection delay, since the caller's deadline is no
	 * evidence that the connection is dead. A prepared stream is handed out without waiting, so the
	 * signal matters to it only if it has already fired.
	 *
	 * The cold path pays one `peerStore.get` before dialing, to separate two failures libp2p
	 * reports identically: "nobody ever taught us an address" and "every address we hold routes
	 * back through us" (see {@link SelfRelayOnlyAddressesError}). Only the second is diagnosed
	 * here; the first still dials, so an unknown peer produces libp2p's own `NoValidAddressesError`
	 * exactly as before. It rides `beforeDial`, which never runs on a reuse path — the warm path
	 * is deliberately kept clear of that read, since a live connection is the case this method
	 * exists to make cheap. A refusal there fails only the dial path; the open as a whole fails with
	 * it only when no connection path opened either, and then with the preferred connection's error
	 * when there was one.
	 */
	async connect(peerId: PeerId, protocol: string, options?: AbortOptions): Promise<Stream> {
		// Ahead of the pool too: a caller that has already given up takes nothing from it.
		options?.signal?.throwIfAborted()
		const pool = this.preparedStreams
		const prepared = pool?.take(peerId, protocol)
		if (pool !== undefined && prepared !== undefined) {
			pool.replenish(peerId, protocol)
			return prepared
		}
		const stream = await openProtocolStream(this.libp2p, peerId, protocol, {
			signal: options?.signal,
			negotiateFully: false,
			beforeDial: () => this.assertNotSelfRelayOnly(peerId, protocol, options),
			deadlines: this.streamOpen,
			log: this.streamOpenLog
		})
		pool?.replenish(peerId, protocol)
		return stream
	}

	/**
	 * Throw {@link SelfRelayOnlyAddressesError} when every address we hold for `peerId` routes
	 * through us, so the caller skips a dial that cannot succeed.
	 *
	 * Holding NOTHING is left alone on purpose — that dial still happens and still fails with
	 * libp2p's `NoValidAddressesError`, because "we were never told an address" is a genuinely
	 * different condition with a genuinely different remedy (someone teaches us one; see
	 * `recordPeerAddresses`).
	 */
	private async assertNotSelfRelayOnly(peerId: PeerId, protocol: string, options?: AbortOptions): Promise<void> {
		// NOTE: this costs one `peerStore.get` on EVERY cold dial, not only on relays, and libp2p's
		// own dial queue reads the same record moments later — so a cold dial pays the peerStore
		// twice. Unmeasured, and negligible against a dial's own cost; if cold-dial latency or
		// peerStore contention ever shows up in a profile, hoist the verdict into the dial path
		// rather than reading ahead of it.
		// Deliberately not `peerRecords`: a redirect merges an address and dials at once, and the
		// merge's `peer:update` lands only after its write, whereas this read queues behind the write.
		const idStr = peerId.toString()
		const held = await this.heldAddrs(peerId)
		// A caller that cancelled while we were reading the peerStore is owed ITS reason, not a
		// verdict we computed from a snapshot it no longer cares about.
		options?.signal?.throwIfAborted()
		if (classifySelfDialability(held, this.libp2p.peerId.toString()) !== 'self-relay-only') return
		this.log('connect:self-relay-only peer=%s protocol=%s addrs=%d',
			idStr.substring(0, 12), protocol, held.length)
		throw new SelfRelayOnlyAddressesError(idStr, protocol, held.length)
	}

	/**
	 * The addresses the peerStore holds for `peerId` now, uncached. A failed read yields none, so
	 * the dial goes ahead and fails (or not) on its own terms rather than on an invented verdict.
	 */
	private async heldAddrs(peerId: PeerId): Promise<readonly Multiaddr[]> {
		try {
			return (await readPeerStoreRecord(this.libp2p, peerId))?.addrs ?? []
		} catch (err) {
			this.log('connect:peer-store-read-failed peer=%s - %o', peerId.toString().substring(0, 12), err)
			return []
		}
	}

	private getFret(): FretService {
		const svc = (this.libp2p as unknown as WithFretService).services?.fret
		if (svc == null) throw new Error('FRET service is not registered on this libp2p node')
		return svc
	}

	/**
	 * Should a READ of `key` be answered by this node's own replica? Yes when this node is one of
	 * the key's responsible peers (the same {@link assembleServingCohort} every tier works from) and
	 * its self-coordination guard allows it outright, with or without a warning.
	 *
	 * This adds no staleness over a remote pick: a remote coordinator answers from ITS copy under its
	 * own lazy read-repair window, and a self pick answers from ours under the identical rule, with
	 * the caller's floors, the `unconfirmedAheadRev` doubt marker and the `unavailable` flag riding
	 * along unchanged. What keeps a bad local answer from sticking is the caller's second-chance
	 * retry, which excludes the first coordinator — hence the exclusion check here.
	 *
	 * A guard denial, deferrable or not, leaves the pick to the tiers below: the isolation-gated
	 * degrade there is the only path that hands a read to a self its own guard refused, so a node
	 * that calls itself partitioned still routes to a reachable cohort member.
	 *
	 * Returns the assembly it made, so the first cohort attempt need not repeat it.
	 *
	 * NOTE: this assembles the cohort on EVERY read. The peerStore records it classifies by are kept
	 * per peer ({@link peerRecords}), so what a read still pays per lookup is `hashKey`, FRET's
	 * `assembleCohort`, the membership classification of the band, and — when self is in the cohort —
	 * {@link shouldAllowSelfCoordination}, whose FRET `detectPartition` / `getNetworkSizeEstimate`
	 * walk the ring's gaps. If those ever dominate a profile, do NOT memoize the size estimate here:
	 * GitHub #45 measured that as a behaviour change, not a saving — a stale estimate flips the
	 * guard's answer and sends reads remote. That remedy belongs in FRET.
	 * NOTE: after this tier an idle poll on a responsible node costs one in-process
	 * `CoordinatorRepo.get` per tree, plus one cohort consult per block per read-repair window. A
	 * `Collection`-level "known current" mark cleared by change events would save only the
	 * in-process call; consider it if in-process refreshes ever show up in profiles.
	 */
	private async selfReadVerdict(key: RoutingKey, excludedSet: Set<string>, keyStr: string): Promise<{ pick: boolean; assembled?: ServingCohort }> {
		const selfStr = this.libp2p.peerId.toString()
		if (!this.isSelectable(selfStr, excludedSet)) return { pick: false }
		let assembled: ServingCohort
		try {
			assembled = await this.assembleServingCohort(key)
		} catch (err) {
			// A read that works today must not fail here: the tiers below assemble again and route
			// without a cohort if they must.
			this.log('findCoordinator:self-read-assembly-failed key=%s - %o', keyStr, err)
			return { pick: false }
		}
		if (!assembled.cohort.includes(selfStr)) return { pick: false, assembled }
		// An allow-with-warning is still an allow: on a connected node that has seen more than one
		// peer it is the guard's ordinary answer, and the guard logs it itself.
		const decision = this.shouldAllowSelfCoordination('read')
		if (!decision.allow) {
			this.log('findCoordinator:self-read-declined key=%s reason=%s', keyStr, decision.reason)
			return { pick: false, assembled }
		}
		return { pick: true, assembled }
	}

	async findCoordinator(key: RoutingKey, _options?: Partial<FindCoordinatorOptions>): Promise<PeerId> {
		const t0 = Date.now();
		const excludedSet = new Set<string>((_options?.excludedPeers ?? []).map(p => p.toString()))
		// Unset means 'write' — the conservative reading, so a caller that doesn't declare an
		// intent is held to the stricter self-coordination bar.
		const intent: CoordinatorIntent = _options?.intent ?? 'write';
		const keyStr = this.toCacheKey(key).substring(0, 12);
		const selfStr = this.libp2p.peerId.toString()
		// Tracks whether the network-membership filter excluded an UNCONFIRMED candidate
		// — `foreign` (another network) OR `unknown` (not yet confirmed to serve this
		// network) — during any attempt. If selection ultimately fails with self
		// unavailable, this lets us surface NO_NETWORK_COORDINATOR (the real cause)
		// instead of the generic NO_COORDINATOR_AVAILABLE.
		let droppedUnconfirmedAnyAttempt = false;
		// The most recent attempt's cohort, kept for the last-resort tier below: self may
		// coordinate a key only when it is among that key's responsible peers, and the
		// verdict is the one the attempt that gave up on every better tier was working from.
		let lastCohort: string[] | undefined

		this.log('findCoordinator:start key=%s excluded=%o', keyStr, Array.from(excludedSet).map(s => s.substring(0, 12)))

		// Read tier, ahead of the cache: the cache only ever holds REMOTE picks (every commit resolves
		// one, and redirect hints add more), so consulting it first kept a responsible node's reads
		// going remote for the life of each entry. The assembly it makes is handed to the first cohort
		// attempt.
		let reusableAssembly: ServingCohort | undefined
		if (intent === 'read') {
			const verdict = await this.selfReadVerdict(key, excludedSet, keyStr)
			if (verdict.pick) {
				this.log('findCoordinator:done key=%s ms=%d source=%s', keyStr, Date.now() - t0, 'self-read')
				return this.libp2p.peerId
			}
			reusableAssembly = verdict.assembled
		}

		// honor cache if not excluded
		const cached = this.getCachedCoordinator(key)
		if (cached != null && !excludedSet.has(cached.toString())) {
			this.log('findCoordinator:done key=%s ms=%d source=%s', keyStr, Date.now() - t0, 'cache')
			return cached
		}

		// Retry logic: connections can be temporarily down, so retry a few times with delay
		const maxRetries = 3;
		const retryDelayMs = 500;

		for (let attempt = 0; attempt < maxRetries; attempt++) {
			// Get currently connected peers for filtering
			const connected = (this.libp2p.getConnections?.() ?? []).map((c: any) => c.remotePeer) as PeerId[]
			const connectedSet = new Set(connected.map(p => p.toString()))
			this.log('findCoordinator:connected-peers key=%s count=%d peers=%o attempt=%d', keyStr, connected.length, connected.map(p => p.toString().substring(0, 12)), attempt)

			// The proximity band this attempt's cohort was cut from, for the retry-futility
			// test below. Empty when the assembly threw.
			let band: string[] = []
			// Cohort tier: the key's responsible peers, in proximity order, from the SAME
			// assembly `findCluster` builds the replica set with — so the coordinator is
			// always one of the peers that will hold the block, never a neighbour just
			// outside that set.
			try {
				const assembled = reusableAssembly ?? await this.assembleServingCohort(key)
				reusableAssembly = undefined
				lastCohort = assembled.cohort
				band = assembled.band
				this.log('findCoordinator:cohort key=%s size=%d selfInCohort=%s', keyStr, assembled.cohort.length, assembled.cohort.includes(selfStr))
				if (verbose) this.log('findCoordinator:cohort-candidates key=%s ids=%o connected=%o', keyStr, assembled.cohort, Array.from(connectedSet))

				// Filter to only connected cohort members, excluding banned peers. Self is
				// never "connected" to itself, so it is admitted by the explicit self clause
				// below — but ONLY when it is in the cohort (the list being filtered) AND the
				// self-coordination guard allows it, otherwise a node that heads the cohort
				// of nearly every key on a small or forming network would bypass the guard
				// and the last-resort tier's SELF_COORDINATION_BLOCKED would never fire. On
				// refusal self is merely DROPPED from the candidate list, so the connected-peer
				// fallback below still gets its chance at a good remote peer; only if that also
				// comes up empty does the last-resort tier raise the accurate error.
				//
				// An ISOLATED READ is the exception: with no connection left there is no better
				// answer to wait for, and a deferrable denial is not evidence that answering
				// from our own replica is wrong — so self is admitted here and the read resolves
				// immediately instead of paying the ~1s retry loop before the last-resort tier
				// degrades to the same answer. A WRITE keeps dropping self exactly as before,
				// so a peer that lands during the retry window still wins the key.
				let selfAllowedThisAttempt: boolean | undefined
				// Memoized per ATTEMPT, and evaluated lazily so an all-remote cohort never
				// pays detectPartition() / getNetworkSizeEstimate(). Re-evaluated on each attempt
				// because a connection can land during the 500ms inter-attempt sleep and
				// legitimately flip the answer — as the assembly re-reads any peer record libp2p
				// reported changed.
				// NOTE: on a small network self is in the cohort of nearly every key, so this runs
				// per findCoordinator call and self-coordinated keys are never cached to absorb
				// it. Fine while detectPartition()/getNetworkSizeEstimate() stay local FRET
				// table reads; if either ever grows a probe or other network round-trip, cache
				// the decision with a short TTL on the instance instead of per attempt.
				// NOTE: the guard re-reads getConnections() live, while `connectedSet` above was
				// snapshotted at the top of this attempt. A connection landing between the two
				// lifts the guard's grace-period denial while the new peer is still absent from
				// the candidate filter — so self can win an attempt on evidence that attempt
				// cannot yet use. Bounded to one attempt (the next re-snapshots and prefers the
				// peer) and self picks are never cached, so it costs at most one lookup's
				// routing. If that ever matters, pass the snapshot into the guard instead.
				const isSelfAdmissible = (): boolean => {
					if (selfAllowedThisAttempt === undefined) {
						const decision = this.shouldAllowSelfCoordination(intent)
						// Gated on ISOLATION, not just on the read intent. Self carries no reputation
						// record, so it scores 0 and sorts ahead of every remote candidate in the rank
						// below — admitting it while a connection is live would hand the key to a node
						// its own guard just called partitioned, over a reachable cohort member. And
						// waiting costs a connected read nothing: the inter-attempt sleep further down
						// only runs when `connected.length === 0`, so with peers present the remaining
						// attempts and the last-resort degrade run back-to-back with no delay.
						const degradedRead = !decision.allow && decision.deferrable === true
							&& intent === 'read' && connected.length === 0
						selfAllowedThisAttempt = decision.allow || degradedRead
						if (degradedRead) {
							this.log('findCoordinator:cohort-self-degraded key=%s reason=%s intent=read attempt=%d', keyStr, decision.reason, attempt)
						} else if (!decision.allow) {
							this.log('findCoordinator:cohort-self-dropped key=%s reason=%s intent=%s attempt=%d', keyStr, decision.reason, intent, attempt)
						}
					}
					return selfAllowedThisAttempt
				}
				const reachable = assembled.cohort
					.filter(id => this.isSelectable(id, excludedSet))
					.filter(id => connectedSet.has(id) || (id === selfStr && isSelfAdmissible()))
					// Ranked by reputation, best (lowest) score first. The sort MUST be stable so
					// that equal-score members keep their proximity order — otherwise two writers
					// with the same cohort could name different coordinators for one block.
					// `Array.prototype.sort` is stable in every supported runtime (ES2019+).
					.sort((a, b) => (this.reputation?.getScore(a) ?? 0) - (this.reputation?.getScore(b) ?? 0))
				this.log('findCoordinator:cohort-reachable key=%s count=%d peers=%o', keyStr, reachable.length, reachable.map(s => s.substring(0, 12)))

				// Network-membership scoping (no-op when protocolPrefix is unset). The cohort
				// was already cut to peers CONFIRMED to serve this network by the assembly, so
				// this is the final scope check over the same peerStore records — it cannot
				// disagree with the assembly.
				const { ranked, droppedUnconfirmed } = await this.filterByMembership(reachable, assembled.peerStoreRecords)
				if (droppedUnconfirmed) droppedUnconfirmedAnyAttempt = true
				const pick = ranked[0]
				if (pick) {
					const pid = peerIdFromString(pick)
					// A self pick is a no-op here — recordCoordinator ignores self-valued
					// writes (see its doc comment), matching the last-resort self tier below.
					this.recordCoordinator(key, pid)
					this.log('findCoordinator:done key=%s ms=%d source=%s', keyStr, Date.now() - t0, 'cohort')
					return pid
				}
			} catch (err) {
				this.log('findCoordinator:cohort-assembly-failed key=%s attempt=%d - %o', keyStr, attempt, err)
			}

			// fallback: prefer any existing connected peer that's not excluded or banned,
			// scoped to this network's serving peers (a `foreign` or not-yet-confirmed
			// `unknown` peer is never picked). Note this candidate set is built from
			// connected REMOTE peers and never includes self, so when no serving peer is
			// present selection falls through to the last-resort self-coordination block.
			// Being remote-only, this tier needs no self-coordination guard check, unlike the
			// cohort tier above.
			// NOTE: this tier can pick a serving peer OUTSIDE the key's cohort when no cohort
			// member is connected. That is a redirect hop, not a wrong placement: the receiving
			// node's responsibility check redirects the request to a current cohort member (or
			// refuses it). If redirect hops ever show up in profiles, prefer a not-connected
			// cohort member we hold an address for over an out-of-cohort connected peer here.
			const connectedCandidates = connected
				.filter(p => this.isSelectable(p.toString(), excludedSet))
				.sort((a, b) => (this.reputation?.getScore(a.toString()) ?? 0) - (this.reputation?.getScore(b.toString()) ?? 0))
				.map(p => p.toString())
			const { ranked: connRanked, droppedUnconfirmed: connDroppedUnconfirmed } = await this.filterByMembership(connectedCandidates)
			if (connDroppedUnconfirmed) droppedUnconfirmedAnyAttempt = true
			const connectedPick = connRanked[0]
			if (connectedPick) {
				const pid = peerIdFromString(connectedPick)
				this.recordCoordinator(key, pid)
				this.log('findCoordinator:done key=%s ms=%d source=%s', keyStr, Date.now() - t0, 'connected-fallback')
				return pid
			}

			// If no connections and not the last attempt, wait and retry
			if (connected.length === 0 && attempt < maxRetries - 1) {
				// Exclusion/ban filtered — a neighbour we may never pick is not something to
				// wait for. Fed the whole proximity BAND rather than the cut cohort, and this
				// network's membership filter (peerStore protocols) is deliberately NOT applied:
				// a band member still `unknown` to it is exactly the peer that flips to `serves`
				// inside the retry window, and a connection to ANY serving band member makes the
				// connected fallback above succeed — so each one's presence must keep the window.
				// FRET's own ring membership has already applied a stricter cut upstream —
				// `assembleCohort` returns confirmed live ring members only — so a
				// configured-but-never-reached bootstrap peer is absent from the band entirely,
				// and only the dial-in-flight signal below can keep the window for it. The membership
				// PREDICATE is applied (inside `isSelectable`): its refusal is a settled answer, not a
				// classification still pending, so a refused peer is nothing to wait for.
				const knowable = band.filter(id => this.isSelectable(id, excludedSet));
				if (!this.retryCouldImprove(knowable)) {
					this.log('findCoordinator:retry-futile key=%s neighbors=%d dialsInFlight=%d mode=%s hwm=%d',
						keyStr, knowable.length, this.dialsInFlight(), this.networkMode, this.networkHighWaterMark);
					break;
				}
				this.log('findCoordinator:no-connections-retry key=%s attempt=%d delay=%dms', keyStr, attempt, retryDelayMs)
				await new Promise(resolve => setTimeout(resolve, retryDelayMs))
				continue
			}
		}

		// last resort: self, only if not excluded, only if self is among the key's responsible
		// peers, and only if the guard allows. A node that is NOT responsible for the key — one
		// that does not serve storage at all, or one that `clusterSize` nearer serving peers
		// outrank — never coordinates it, however isolated it is: a self-only commit there would
		// leave a copy nobody looks for and a responsible peer without one. `lastCohort` is
		// undefined only when every attempt's assembly threw (FRET unavailable), which is read
		// as "not known to be responsible".
		// NOTE: this also fails an ISOLATED READ of a block this node is not responsible for, even
		// when an older local copy exists (before the cohort rule, such a read degraded to the
		// node's own replica). No effect while the serving peers number at most `clusterSize`,
		// where every node is in every cohort. If offline reads on a wider network ever matter,
		// let a read fall back to a local copy flagged as unverified rather than widening this tier.
		const self = this.libp2p.peerId
		const selfInCohort = lastCohort?.includes(selfStr) ?? false
		if (!excludedSet.has(selfStr) && selfInCohort) {
			const decision = this.shouldAllowSelfCoordination(intent);
			// Only a HARD denial fails the caller. A deferrable one (see
			// SelfCoordinationDecision.deferrable) means self is merely not the preferred
			// coordinator — by this point every better tier has already come up empty and the
			// retry window has been spent, so refusing here would just convert "serve from my
			// own replica, degraded" into an outright failure of the whole operation.
			if (!decision.allow && decision.deferrable !== true) {
				this.log('findCoordinator:self-coord-blocked key=%s reason=%s intent=%s', keyStr, decision.reason, intent);
				throw new FindCoordinatorError(
					FIND_COORDINATOR_ERROR_CODES.SELF_COORDINATION_BLOCKED,
					`Self-coordination blocked: ${decision.reason}. No coordinator available for key.`
				);
			}
			if (!decision.allow) {
				this.log('findCoordinator:self-selected-degraded key=%s coordinator=%s reason=%s intent=%s',
					keyStr, selfStr.substring(0, 12), decision.reason, intent);
				this.log('findCoordinator:done key=%s ms=%d source=%s', keyStr, Date.now() - t0, 'self-degraded')
				return self
			}
			if (decision.warn) {
				this.log('findCoordinator:self-selected-warn key=%s coordinator=%s reason=%s',
					keyStr, selfStr.substring(0, 12), decision.reason);
			} else {
				this.log('findCoordinator:self-selected key=%s coordinator=%s reason=%s',
					keyStr, selfStr.substring(0, 12), decision.reason);
			}
			this.log('findCoordinator:done key=%s ms=%d source=%s', keyStr, Date.now() - t0, 'self')
			return self
		}

		// Self is unavailable (excluded by the caller, or not responsible for the key) and
		// selection found no eligible peer. If the membership filter is the reason the
		// candidate set emptied (the only other peers are `foreign` — serving a DIFFERENT
		// network — or `unknown` — not yet confirmed to serve this network), surface a
		// distinct, accurate cause instead of the generic codes below.
		if (droppedUnconfirmedAnyAttempt) {
			this.log('findCoordinator:no-network-coordinator key=%s prefix=%s self=%s selfInCohort=%s',
				keyStr, this.protocolPrefix ?? '?', selfStr.substring(0, 12), selfInCohort)
			throw new FindCoordinatorError(
				FIND_COORDINATOR_ERROR_CODES.NO_NETWORK_COORDINATOR,
				`No coordinator available for key on network ${this.protocolPrefix ?? '?'}: ` +
				`the remaining candidate peer(s) are foreign or not-yet-confirmed to serve this network's cluster/repo protocol.`
			);
		}

		// Self is excluded. On a solo/bootstrap node (HWM<=1 and no other connected/FRET peers),
		// this means the caller already tried self and the retry has nowhere to go — surface a
		// distinct error so retry logic stops and the original first-attempt cause is preserved.
		if (excludedSet.has(selfStr) && this.networkHighWaterMark <= 1) {
			this.log('findCoordinator:self-exhausted-solo key=%s self=%s', keyStr, selfStr.substring(0, 12))
			throw new FindCoordinatorError(
				FIND_COORDINATOR_ERROR_CODES.SELF_COORDINATION_EXHAUSTED,
				'Self-coordination exhausted on solo/bootstrap node (self already attempted). ' +
				'The original first-attempt error describes the actual failure cause.'
			);
		}

		const why = excludedSet.has(selfStr)
			? 'all candidates excluded'
			: lastCohort === undefined
				? 'the responsible cohort could not be derived and no serving peer is connected'
				: 'this node is not among the responsible peers and none of them is connected'
		this.log('findCoordinator:no-coordinator key=%s self=%s selfInCohort=%s cohort=%d why=%s',
			keyStr, selfStr.substring(0, 12), selfInCohort, lastCohort?.length ?? -1, why)
		throw new FindCoordinatorError(
			FIND_COORDINATOR_ERROR_CODES.NO_COORDINATOR_AVAILABLE,
			`No coordinator available for key (${why})`
		);
	}

	/**
	 * Connection-derived addresses for the cluster record, keyed by peer id.
	 *
	 * Only OUTBOUND connections contribute — see {@link publishableConnectionAddr} for why an
	 * inbound connection's `remoteAddr` is an ephemeral source socket that no third party can
	 * reach. This is the only place `findCluster` derives addresses from connections, so the
	 * rule has exactly one site.
	 */
	private getConnectedAddrsByPeer(): Record<string, Multiaddr[]> {
		const conns = this.libp2p.getConnections()
		const byPeer: Record<string, Multiaddr[]> = {}
		for (const c of conns) {
			const addr = publishableConnectionAddr(c)
			if (addr === undefined) continue
			const id = c.remotePeer.toString()
			const forPeer = byPeer[id] ??= []
			forPeer.push(addr)
		}
		return byPeer
	}

	// NOTE: accepted tradeoff — a node with no peers recomputes the self-only cohort on every call
	// (~2 per distinct block read; 144 calls in a 67-object cold apply). Measured 0.009 ms/call on
	// Node with a wildcard TCP listener (test/bench-findcluster.mjs, N=2000, 2026-09-11), so a memo
	// would save ~1.3 ms per apply while adding an invalidation hazard: a node that gains a peer, or
	// finishes identifying one, must stop answering self-only immediately, and read-repair recovery
	// relies on that widening. Revisit if an on-device (React Native) profile shows findCluster as
	// material; then memoize ONLY the solo answer, invalidated on connection:open and peer:identify.
	async findCluster(key: RoutingKey): Promise<ClusterPeers> {
		const t0 = Date.now();
		const keyStr = this.toCacheKey(key).substring(0, 12);
		this.log('findCluster:start key=%s', keyStr);

		// The responsible peers for the key, in proximity order — self among them only when it
		// is one of the nearest `clusterSize` serving peers (see `assembleServingCohort`). On the
		// scoped path the assembly's peerStore records are handed back, so the address backfill
		// below publishes the same records the members were classified by.
		const { cohort: ids, band, peerStoreRecords } = await this.assembleServingCohort(key)
		const selfId = this.libp2p.peerId.toString()

		const connectedByPeer = this.getConnectedAddrsByPeer()
		const connectedPeerIds = Object.keys(connectedByPeer)

		// Backfill addresses from the peerStore for cohort members we don't have
		// a live connection to. The cohort is keyspace-determined and can include
		// peers we know-of but haven't dialed yet; without this backfill those
		// would be silently dropped. The unscoped path classified nobody, so it
		// reads the members' records here.
		const records = peerStoreRecords ?? await this.peerRecords.records(ids.filter(id => id !== selfId))

		this.log('findCluster key=%s band=%d cohort=%d connected=%d', keyStr, band.length, ids.length, connectedPeerIds.length)
		if (verbose) this.log('findCluster:detail key=%s cohortPeers=%o connectedPeers=%o', keyStr, ids, connectedPeerIds)

		const peers: ClusterPeers = {}
		// Cohort members we have no dialable address for. Admitting them is deliberate (see
		// the note at the assignment below), but staying SILENT about it is what produced the
		// reported symptom: clean membership logs on every node while every dial to the
		// addressless member died instantly and the write never completed.
		const addressless: string[] = []
		// The OTHER way a member can be undialable by us: we hold addresses, but every one of
		// them is a circuit through this node — the steady state for our own reservation holders.
		// Counted separately because the two have different remedies (be taught an address, vs.
		// wait for the client to re-dial us) and libp2p's dial error cannot tell them apart.
		// These addresses are still PUBLISHED: a cohort sibling reaching the member through our
		// relay is the working path, and dropping them would break it.
		const selfRelayOnly: string[] = []

		for (const idStr of ids) {
			if (idStr === selfId) {
				const raw = this.libp2p.peerId.publicKey?.raw ?? new Uint8Array()
				peers[idStr] = { multiaddrs: this.getSelfMultiaddrs(), publicKey: u8ToString(raw, 'base64url') }
				continue
			}
			const connected = connectedByPeer[idStr] ?? []
			const member = records[idStr]
			const advertised = member?.addrs ?? []
			// The union rule — connected-first, de-duplicated — lives in `unionPublishableAddrs`
			// so a cluster record and a redirect payload cannot describe the same peer differently.
			// The sync form is used here (rather than `publishableAddrsForPeer`) because both halves
			// are already in hand: the peerStore records above are read for the whole cohort at
			// once, and on the membership-scoped path they are the records the protocols came from.
			// Both halves arrive as `Multiaddr`, so nothing is re-parsed to get here.
			const publishable = unionPublishableAddrs(connected, advertised)
			// The member's key comes off the record we just read: a peer id names its own public
			// key, and `PeerStoreRecord.id` is that id already decoded. The fallback decode is for
			// a cohort member the peerStore holds no record for — normally the same member reported
			// as `findCluster:addressless-members` below, since a member with no record has no
			// advertised address either, and rare by construction for that reason.
			const raw = (member?.id ?? peerIdFromString(idStr)).publicKey?.raw ?? new Uint8Array()
			// Note: `publishable` may be empty for a cohort member we have neither a
			// live connection to nor a peerStore entry for. The dial will then
			// surface as `code=none msg="no valid addresses"` and the caller's
			// retry/exclude logic takes over — we intentionally do NOT drop
			// addressless members here, because shrinking the cohort below
			// `clusterSize` puts consensus supermajority out of reach.
			const dialability = classifySelfDialability(publishable, selfId)
			if (dialability === 'none') addressless.push(idStr.substring(0, 12))
			else if (dialability === 'self-relay-only') selfRelayOnly.push(idStr.substring(0, 12))
			// The wire boundary: `ClusterPeers.multiaddrs` is text, and this is where a learned
			// address becomes it — `getSelfMultiaddrs` above does the same for our own entry, and
			// nothing between here and there is text (see peer-address-book.ts's module header).
			peers[idStr] = { multiaddrs: publishable.map(a => a.toString()), publicKey: u8ToString(raw, 'base64url') }
		}

		// Unconditional (not gated on `verbose`): this is the one line that turns a silent
		// hang into a diagnosable one. A non-zero count means the cohort LOOKS healthy while
		// some members cannot be dialed at all until someone teaches us their addresses
		// (see `recordPeerAddresses` / `peer-address-book.ts`).
		if (addressless.length > 0) {
			this.log('findCluster:addressless-members key=%s count=%d of=%d peers=%o',
				keyStr, addressless.length, Object.keys(peers).length, addressless)
		}

		// Same reasoning, second condition: a non-zero count here means we DO hold addresses for
		// these members and still cannot dial them, because the only route we know runs through
		// our own relay. No amount of retrying changes that (see `SelfRelayOnlyAddressesError`).
		if (selfRelayOnly.length > 0) {
			this.log('findCluster:self-relay-only-members key=%s count=%d of=%d peers=%o',
				keyStr, selfRelayOnly.length, Object.keys(peers).length, selfRelayOnly)
		}

		this.log('findCluster:done key=%s ms=%d peers=%d addressless=%d selfRelayOnly=%d',
			keyStr, Date.now() - t0, Object.keys(peers).length, addressless.length, selfRelayOnly.length)
		return peers
	}

	/**
	 * Over-fetch width for network-membership scoping. A cross-network peer can sit
	 * NEARER the key than a legitimate same-network peer and displace it from the
	 * nearest-`clusterSize` window, so when scoping is active we ask FRET for a wider
	 * proximity band and then keep the nearest peers that actually serve this network.
	 * (A ring polluted by more cross-network peers than this band is the domain of the
	 * separate FRET-side eviction follow-up; this band covers realistic co-location.)
	 */
	// NOTE: a peer the membership predicate refuses is still a FRET ring member, so it occupies an
	// over-fetch slot like any cross-network peer. More refused peers than this band nearer a key
	// than the genuine members would shrink that key's cohort. Not reachable at a deployment's
	// scale today; if it is ever seen, the remedy is FRET honouring the predicate (backlog
	// `feat-fret-honours-the-network-membership-predicate`), not a wider band.
	// NOTE: a client node (`NodeOptions.servesBlocks: false`) is a FRET ring member too, and takes an
	// over-fetch slot the same way. At the default `clusterSize` of 10 a cohort is full only where at
	// least 10 of the 40 ring members nearest the key serve, so a ring that is mostly clients leaves
	// cohorts short or empty; a wider band drawn from this node's own FRET table cannot fix that
	// reliably, since the table holds few peers far from this node. Fine for a network with a minority
	// of clients; the ring-membership fix is `blocked/clients-in-the-ring-crowd-out-serving-peers`.
	private membershipOverfetch(): number {
		return Math.max(this.clusterSize * 4, this.clusterSize + 16)
	}

	/**
	 * Does an advertised protocol list serve THIS network's storage — its namespaced `cluster`
	 * or `repo` protocol? The one test behind every membership verdict, self's included.
	 */
	private servesThisNetwork(protocols: readonly string[]): boolean {
		return this.storageProtocols.some(protocol => protocols.includes(protocol))
	}

	/**
	 * Does THIS node serve storage on this network? True when no `protocolPrefix` is
	 * configured (the unscoped path, where every peer counts as serving), or when libp2p
	 * advertises this network's `cluster` or `repo` protocol — the same test
	 * {@link membershipOf} applies to a remote peer's peerStore protocol list, so self is
	 * classified on exactly the same footing. A libp2p double with no `getProtocols` counts
	 * as serving, the convention `getConnections?.()` already follows for mocks.
	 *
	 * A node built with `NodeOptions.servesBlocks: false` registers neither, so for a client this is
	 * `false`: that is what keeps it out of every cohort and away from every coordinator pick, on the
	 * same test every other node applies to it from its identify list (docs/internals.md §Client nodes).
	 */
	private selfServes(): boolean {
		if (this.protocolPrefix == null) return true
		const protocols = this.libp2p.getProtocols?.()
		if (protocols == null) return true
		return this.servesThisNetwork(protocols)
	}

	/**
	 * Remote peers whose peerStore protocol list last named this network's storage protocol —
	 * only positive verdicts, never `unknown`. The peerStore is in memory, so after a restart
	 * every peer restored into FRET's table has no protocols until it reconnects and identify
	 * re-runs; without this memory the restarted node's cohorts shrink to self, and it serves
	 * every block it lacks as authoritatively absent instead of flagging the cohort unreachable.
	 * Saved with FRET's table ({@link persistState}), on the next microtask after it changes.
	 *
	 * NOTE: a verdict learned and lost to a crash before that save lands is simply re-learned the
	 * next time the peer is identified — until then the node reads it `unknown`, as before this
	 * memory existed.
	 * NOTE: only the saved copy is cut to FRET's table; in process the set gains one entry per
	 * distinct peer ever seen serving this network, the same order as the peerStore itself. If a
	 * long-lived node on a churning network ever shows it in a heap profile, prune it to the
	 * exported table inside `persistState` as well.
	 * NOTE: identify is network-namespaced, so a remembered peer that later rejoins under another
	 * network never completes identify here and never produces the fresh protocol list that would
	 * clear its verdict; while FRET keeps it live it stays in cohorts and its cluster/repo dials
	 * fail at negotiation. The in-memory peerStore already kept its stale list the same way before
	 * a restart. If peers are ever expected to switch networks under one identity, drop a verdict
	 * for a peer that stays connected without identifying.
	 */
	private readonly rememberedServing = new Set<string>()

	/**
	 * Classify a peer's network membership from its advertised protocols. Self is classified
	 * from its own registered protocols ({@link selfServes}) rather than assumed to serve.
	 * When no `protocolPrefix` is configured the filter is disabled and EVERY peer is
	 * reported `serves`, so all callers behave exactly as before this scoping was added.
	 *
	 * A non-empty protocol list always wins and updates {@link rememberedServing}; an empty one
	 * falls back to it.
	 *
	 * The membership predicate, when configured, outranks both: a remote peer it refuses is
	 * `foreign`, and the answer returns before either is read or written, so a forged list never
	 * reaches the memory nor is persisted from it. The memory is not edited on a refusal, so a
	 * re-admitted peer reads correctly on its next lookup.
	 *
	 * NOTE: a non-empty list is not necessarily identify's list. libp2p adds every protocol a
	 * stream negotiates with a peer, in either direction, to that peer's list (except this network's
	 * storage protocols, which `filterStorageClaimMerges` in `network/storage-claim-filter.ts` keeps
	 * out, so a peer that only sends this node requests never reads `serves`), so between a
	 * connection opening and identify landing a peer of this network can show a partial list and
	 * read `foreign` here. The next reading corrects it, and the cost is one cohort assembly that
	 * leaves the peer out. Anything that must not act on that moment reads identify's outcome
	 * instead: {@link heardFromBootstrapPeer} for bootstrap peers, and the cohort reachability gate
	 * (`KeyNetworkCohortReachability` in `network/cohort-reachability.ts`), which reads a self-only
	 * view as unreachable while any identify exchange is in flight (`IdentifyProgress`). The demotion
	 * below is left as it is: identify's full list corrects it.
	 *
	 * NOTE: what neither covers is an identify that FAILS (a timeout, a reset) on a peer of this
	 * network whose list stayed partial: it then reads `foreign`, sits in FRET's band where
	 * {@link absentCohortMembers} does not look, and the gate reads this node alone. Storage streams
	 * exchanged with it do not rescue it into `serves`: only identify writes the storage protocols.
	 * If a fork is ever traced to an `identify:failed` line, treat a band member whose latest identify
	 * failed as not-alone.
	 */
	private membershipOf(idStr: string, protocols: readonly string[] | undefined): NetworkMembership {
		if (this.protocolPrefix == null) return 'serves'
		if (idStr === this.libp2p.peerId.toString()) return this.selfServes() ? 'serves' : 'foreign'
		// Both the protocol list and the remembered verdict below can be put there by any peer that
		// advertises this network's protocols; overruling them is the predicate's whole purpose.
		if (this.refusedMembership(idStr)) return 'foreign'
		if (protocols == null || protocols.length === 0) {
			// NOTE: accepted tradeoff — a remembered peer that never comes back keeps this node's
			// cohorts from shrinking to self until FRET declares it dead, so meanwhile reads of
			// blocks this node lacks fail as 'cohort-unreachable' and creating a collection through
			// it fails too. That is the cost the same process already paid, before a restart, when
			// a partner went offline; the restart no longer erases it. Revisit if a two-machine
			// deployment reports it cannot create collections after its partner is permanently
			// gone: the remedy is a declared member list (backlog
			// `feat-declared-membership-feeds-cohort-assembly`) or an explicit "forget peer"
			// operation, not dropping this memory.
			return this.rememberedServing.has(idStr) ? 'serves' : 'unknown'
		}
		const membership = this.servesThisNetwork(protocols) ? 'serves' : 'foreign'
		this.rememberVerdict(idStr, membership === 'serves')
		return membership
	}

	private rememberVerdict(idStr: string, serves: boolean): void {
		if (this.rememberedServing.has(idStr) === serves) return
		if (serves) this.rememberedServing.add(idStr)
		else this.rememberedServing.delete(idStr)
		this.schedulePersist()
	}

	/**
	 * Is this node still waiting to hear from a peer it was configured to join through?
	 *
	 * A node built with bootstrap peers knows, from its own configuration, of other machines it
	 * was told to join. Until it has heard from them, a view of a cohort with nobody but itself
	 * in it is what it would see whether or not those machines hold the block, so it is no basis
	 * for "this block was never created" (GitHub issue #27: a joining node asked in the instant
	 * after start, found its catalog missing, and founded a second one). `CoordinatorRepo` asks
	 * this before it rules a block absent on a view that consulted nobody.
	 *
	 * True while ANY configured peer is unheard ({@link heardFromBootstrapPeer}); a node with no
	 * bootstrap peers always answers false. Async only because the interface it implements is.
	 *
	 * NOTE: "heard from" is settled by identify, and the cohort admits a peer only once FRET holds
	 * it in the ring. FRET upserts on `peer:connect` and classifies on `peer:identify`, both before
	 * the identify call returns, so the two normally coincide; where they do not, only the bounded
	 * wait ({@link bootstrapContactImminent}) covers the difference. With that wait closed or set to
	 * `0`, a lookup landing between the two comes back self-only and unflagged, and an open made
	 * then founds a second copy. Not observed (eight no-wait joins on loopback all found the
	 * founder's collection). If a fork is ever seen after an `answer:identified` line with the wait
	 * closed, also answer true here while a connected bootstrap peer identified as serving is
	 * missing from the ring.
	 */
	async awaitingBootstrapContact(): Promise<boolean> {
		return (await this.unheardBootstrapPeers()).length > 0
	}

	/**
	 * Has this bootstrap peer been heard from? Yes once identify has settled what it is, in this
	 * process: it answered with its protocol list, whatever the list says, or it refused this
	 * network's identify protocol, which is how a relay or another network's node answers. Yes
	 * also when its serving verdict was restored from persisted state ({@link rememberedServing}).
	 *
	 * A connection is not an answer, and neither is a non-empty peerStore protocol list: libp2p
	 * adds each negotiated stream's protocol to it, so for a moment before identify lands a peer
	 * of this network shows a partial list that reads as foreign.
	 *
	 * One exception, when the membership predicate is configured: a peer whose settled answer says
	 * it serves this network — identify's protocol list (`protocols`, read only for this case) when
	 * identify answered, else the remembered verdict — but which the predicate refuses is NOT yet
	 * heard from. A joining
	 * node whose predicate has not yet learned its inviter would otherwise see a self-only cohort,
	 * rule the shared catalog absent and found a second one (GitHub issue #27's failure through a
	 * new door). A refused peer that does not serve this network — a relay, or one that refused
	 * identify — is heard from as before, so a node behind infrastructure bootstrap peers is
	 * unaffected. A protocol list that could not be read counts as serving: fail closed.
	 *
	 * NOTE: accepted cost — a node configured with a bootstrap peer that serves this network and
	 * that its predicate permanently refuses can neither create a collection nor read a block it
	 * lacks, since every such absence is flagged `'cohort-unreachable'`. The remedy is to take that
	 * peer out of the bootstrap configuration, or admit it; ruling absence on a view the predicate
	 * emptied is the failure this rule exists to prevent. A peer's list names those protocols only
	 * when its own identify advertised them: a stream on one does not write them
	 * (`filterStorageClaimMerges` in `network/storage-claim-filter.ts`).
	 */
	private heardFromBootstrapPeer(idStr: string, protocols: readonly string[] | undefined): boolean {
		const answer = this.bootstrap?.contact.answerOf(idStr)
		if (answer === 'foreign') return true
		if (answer === undefined && !this.rememberedServing.has(idStr)) return false
		if (!this.refusedMembership(idStr)) return true
		// Refused. Identify's list, when there is one, outranks the remembered verdict: `membershipOf`
		// never refreshes that memory for a refused peer, so it may describe what the peer used to be.
		if (answer === 'identified') return protocols !== undefined && !this.servesThisNetwork(protocols)
		return false
	}

	private async unheardBootstrapPeers(): Promise<string[]> {
		const contact = this.bootstrap?.contact
		if (contact == null) return []
		// Only a refused peer identify answered for needs its protocol list; nothing else here reads the peerStore.
		const needProtocols = contact.peerIds.filter(id => contact.answerOf(id) === 'identified' && this.refusedMembership(id))
		const records = needProtocols.length > 0 ? await this.peerRecords.records(needProtocols) : {}
		return contact.peerIds.filter(id => !this.heardFromBootstrapPeer(id, records[id]?.protocols))
	}

	/**
	 * Longest a lookup held by {@link bootstrapContactImminent} goes without re-reading its view.
	 * A dial or an identify exchange settling wakes it at once; FRET admitting an identified peer
	 * to the ring raises no event this class hears, so that is found by re-reading at this
	 * interval.
	 */
	private static readonly BOOTSTRAP_RECHECK_MS = 25

	/**
	 * Is a configured bootstrap peer demonstrably on its way into this node's view right now?
	 * Asked only by a cohort assembly that came back {@link ServingCohort.alone}; while the answer
	 * is yes the assembly waits ({@link nextBootstrapSignal}) and is made again, so a joining node
	 * that opens something in the instant after start consults the machine it was told about
	 * instead of concluding it is alone.
	 *
	 * Yes only on evidence available now, the rule {@link retryCouldImprove} follows:
	 *  - a dial of a bootstrap peer, or identify on a connection to one, is still in flight, or
	 *  - a connected bootstrap peer has been identified and serves this network, in which case
	 *    FRET is about to admit it to the ring.
	 *
	 * The first no, and the deadline, close the wait for the life of the process: a node whose
	 * bootstrap peer is down pays for one failed dial at most, once; one whose bootstrap peer is
	 * on another network pays for one refused identify; and a node with no bootstrap peers never
	 * pays. Closing it gives up only the WAIT. While a peer is still unheard,
	 * {@link awaitingBootstrapContact} keeps the absence of a block from being ruled on.
	 */
	private async bootstrapContactImminent(): Promise<boolean> {
		if (this.bootstrap == null || this.bootstrapWaitClosed !== undefined) return false
		if (Date.now() >= this.bootstrapWaitDeadline) return this.closeBootstrapWait('deadline')
		if (this.bootstrap.contact.inFlight() > 0) return true
		if (await this.identifiedBootstrapPeerJoiningRing(this.bootstrap.contact)) return true
		return this.closeBootstrapWait('nothing-arriving')
	}

	private async closeBootstrapWait(reason: 'deadline' | 'nothing-arriving'): Promise<false> {
		this.bootstrapWaitClosed = reason
		this.log('bootstrap-wait:closed reason=%s unheard=%d', reason, (await this.unheardBootstrapPeers()).length)
		return false
	}

	/**
	 * The second kind of evidence {@link bootstrapContactImminent} names.
	 *
	 * NOTE: this holds a lookup until the wait's deadline, once, if FRET never admits a connected,
	 * identified, serving bootstrap peer to the ring (it holds the peer dead, or evicted it at
	 * capacity). Not observed. If a start is ever seen waiting out the whole deadline after an
	 * `answer:identified` line, stop counting a peer here once FRET has had a stabilization tick
	 * to admit it.
	 */
	private async identifiedBootstrapPeerJoiningRing(contact: BootstrapContact): Promise<boolean> {
		const connected = new Set((this.libp2p.getConnections?.() ?? []).map(c => c.remotePeer.toString()))
		const candidates = contact.peerIds.filter(id => connected.has(id) && contact.answerOf(id) === 'identified')
		if (candidates.length === 0) return false
		const records = await this.peerRecords.records(candidates)
		return candidates.some(id => this.membershipOf(id, records[id]?.protocols) === 'serves')
	}

	/** Resolves at the next thing worth re-reading the view for: a dial or identify exchange settling, the re-check interval, or the wait's deadline. */
	private nextBootstrapSignal(contact: BootstrapContact): Promise<void> {
		return new Promise<void>(resolve => {
			const untilDeadline = Math.max(0, this.bootstrapWaitDeadline - Date.now())
			const timer = setTimeout(resolve, Math.min(Libp2pKeyPeerNetwork.BOOTSTRAP_RECHECK_MS, untilDeadline))
			if (contact.inFlight() === 0) return
			void contact.nextSettled().then(() => {
				clearTimeout(timer)
				resolve()
			})
		})
	}

	/**
	 * The ordered serving cohort for `key`: the nearest `clusterSize` peers that serve this
	 * network, in proximity order, with THIS node among them only when it genuinely is one of
	 * them. Both `findCluster` (the replica set) and `findCoordinator` (the pick) derive from
	 * this one assembly, so the two can never disagree about who is responsible for a block.
	 *
	 * The rule, stated once (step 1 here; the rest in {@link assembleServingCohortAt}):
	 *
	 *  1. `coord = hashKey(key)` — the only hash between a block id and its cohort.
	 *  2. `band = fret.assembleCohort(coord, wants)`: the nearest live ring members, alternating
	 *     successor/predecessor outward from the coordinate; `wants` is the over-fetch width on
	 *     the scoped path (see {@link membershipOverfetch}) and `clusterSize` otherwise.
	 *  3. FRET's ring store holds this node as a live member, so `band` already contains self
	 *     whenever self is among the nearest; absence means self is farther than every band
	 *     member. A serving self absent from the band is appended LAST, so the cut below keeps
	 *     it only when the band has room; a non-serving self is removed wherever it sits.
	 *  4. Scoped path: keep only members whose membership is `serves`, order preserved.
	 *  5. `cohort` = the first `clusterSize` of what remains.
	 *
	 * Consequences: a node with no live ring members other than itself gets a self-only cohort
	 * (the solo short-circuits downstream are untouched); on a ring no wider than `clusterSize`
	 * every serving node is in every cohort; on a wider ring self is in a block's cohort iff it
	 * is among the nearest `clusterSize` serving members; a client-only node is in no cohort at
	 * any width, and its `findCluster` may legitimately come back empty.
	 *
	 * On the scoped path this classifies the WHOLE over-fetch band on every lookup, but a band
	 * member's peerStore record is read only on first sight and after libp2p reports it changed or
	 * it ages out ({@link peerRecords}); the membership predicate, the remembered verdicts and FRET's
	 * band are read live.
	 *
	 * NOTE: assembled cohorts are deliberately not cached. FRET raises no event this class hears when
	 * it admits or drops a ring member (see {@link BOOTSTRAP_RECHECK_MS}), so such a cache could be
	 * bounded only by a TTL, and a membership change would then go unseen by the next lookup — the
	 * hazard behind GitHub #20. Revisit only if FRET ever reports ring changes.
	 */
	private async assembleServingCohort(key: RoutingKey): Promise<ServingCohort> {
		// The only hash between a block id and its cohort: `key` is the id's raw utf8 (`routingKeyForBlock`).
		return this.assembleServingCohortAt(await hashKey(key), this.toCacheKey(key).substring(0, 12))
	}

	/**
	 * The serving cohort at a ring coordinate, as peer-id strings in proximity order: steps 2 to 5 of the
	 * rule on {@link assembleServingCohort}, for a caller that already holds the coordinate. This is the
	 * key network's storage rule exposed in coordinate form, for the one consumer that places something
	 * at a block's ring position without naming the block — the cohort-topic host's root group
	 * (`RootGroupOptions.membersAt`), which puts a reactivity topic's root on the group that stores the
	 * collection's log tail. `findCluster` goes through the same assembly, so root placement and storage
	 * placement cannot drift apart.
	 */
	async servingCohortAt(coord: Uint8Array): Promise<string[]> {
		const assembled = await this.assembleServingCohortAt(coord, u8ToString(coord, 'base64url').substring(0, 12))
		return assembled.cohort
	}

	/**
	 * The peers this node has seen serving this network that belong in `key`'s cohort but are missing
	 * from the one {@link assembleServingCohort} assembles now — a partner that went offline, or a
	 * relay-only peer FRET dropped from the ring once it disconnected. A write this node makes without
	 * them is owed to them, which `CoordinatorRepo`'s solo short-circuit reports and records.
	 *
	 * Candidates are the peers whose membership verdict is `serves` ({@link membershipOf}, so they
	 * come from {@link rememberedServing}, the one memory of positive verdicts) and that FRET does not
	 * hold live near the key: anything in the assembly's band was placed or left out by FRET itself,
	 * which is the authority on live members. Never self, an `unknown` or `foreign` peer, or a
	 * bootstrap peer that is merely configured. The expected cohort is the nearest `clusterSize` of the
	 * assembled cohort and the candidates together; the candidates in it are returned, nearest first.
	 * A node that has never seen another serving peer answers `[]`, so a genuine one-machine
	 * deployment is unchanged.
	 *
	 * NOTE: the expected cohort is ranked by two-sided ring distance, which approximates FRET's
	 * alternating successor/predecessor walk rather than reproducing it. That decides only who is
	 * pushed a copy, and a copy to a peer just outside the true cohort is harmless, so the difference
	 * needs no closing. Whenever the assembled cohort and the candidates together number at most
	 * `clusterSize` — every group up to the cluster size, two-machine groups included — every
	 * candidate is in it whatever the ranking.
	 */
	async absentCohortMembers(key: RoutingKey): Promise<string[]> {
		const coord = await hashKey(key)
		const { cohort, band } = await this.assembleServingCohortAt(coord, this.toCacheKey(key).substring(0, 12))
		const candidates = await this.servingPeersOutside(band)
		if (candidates.length === 0) return []
		const expected = await this.nearestTo(coord, [...cohort, ...candidates], this.clusterSize)
		const absent = new Set(candidates)
		return expected.filter(id => absent.has(id))
	}

	/**
	 * Whether `key`'s cohort is every machine that could coordinate a commit to the key's block, as far
	 * as this node can know, with every other member connected to it — and if so which connection run
	 * each member is on ({@link ConnectedCohort}). Read from the same assembly `findCluster` uses, so
	 * the two cannot disagree about the members, plus the peer-record cache and libp2p's connection
	 * list; it dials nothing and opens no stream.
	 *
	 * `undefined` unless all of these hold:
	 *  - the path is scoped (`protocolPrefix` set): the unscoped path classifies nobody, so "every
	 *    serving peer is in the cohort" cannot be judged there;
	 *  - this node is in the cohort;
	 *  - the cohort spans its band ({@link ServingCohort.spansBand}): FRET knows no peer further from
	 *    the key, no band member is unidentified, and the cohort is not a selection. `foreign` band
	 *    members (relays, other networks) do not count against it;
	 *  - no remembered serving peer lies outside the band, so a partner that went offline but is
	 *    still remembered makes it `undefined`;
	 *  - no configured bootstrap peer is still unheard ({@link awaitingBootstrapContact}), since such a
	 *    peer may be a member this node cannot count yet;
	 *  - every member other than this node has a current connection run ({@link connectionRuns}).
	 *
	 * NOTE: a peer of this network whose identify has not landed can show a partial protocol list
	 * and read `foreign` (see the NOTE on {@link membershipOf}), so for that moment it does not stop
	 * the answer. It is transient, ends at identify, and a membership change then makes the answer
	 * differ. If a stale read is ever traced to that window, also answer `undefined` while an identify
	 * exchange is in flight (`IdentifyProgress`, as the cohort reachability gate does).
	 */
	async connectedCohort(key: RoutingKey): Promise<ConnectedCohort | undefined> {
		if (this.protocolPrefix == null) return undefined
		const { cohort, band, spansBand } = await this.assembleServingCohort(key)
		const selfId = this.libp2p.peerId.toString()
		if (spansBand !== true || !cohort.includes(selfId)) return undefined
		const runs = this.connectionRunsOf(cohort.filter(id => id !== selfId))
		if (runs === undefined) return undefined
		if ((await this.servingPeersOutside(band)).length > 0) return undefined
		if (await this.awaitingBootstrapContact()) return undefined
		return { members: [...cohort].sort(), runs }
	}

	/**
	 * Of `peerIds`, in order, those other than this node whose peerStore protocol list includes
	 * `protocol`, read through the peer record cache ({@link peerRecords}); a peer with no record is left
	 * out. The network membership predicate is not applied here: a caller choosing among these applies it
	 * at its own candidate filter, and two filters would be two places to keep in step.
	 *
	 * NOTE: the list can include a protocol a peer merely opened a stream on, since libp2p merges each
	 * stream's protocol into the remote peer's record and only `repo` and `cluster` are kept out
	 * (`filterStorageClaimMerges` in `network/storage-claim-filter.ts`). Harmless for the blob protocol,
	 * the one caller: every build that opens a blob stream also registers its handler. Revisit if a build
	 * ever sends on a protocol it does not serve.
	 */
	async peersServing(protocol: string, peerIds: readonly string[]): Promise<string[]> {
		const support = await this.protocolSupport(protocol, peerIds)
		return peerIds.filter(id => support[id] === 'listed')
	}

	/**
	 * What this node's peerStore says of each of `peerIds` (this node left out) running `protocol`, read
	 * through the peer record cache ({@link peerRecords}): `listed` when the record's protocol list names
	 * it; `unlisted` when the record holds a non-empty list that does not; `unknown` when there is no
	 * record or its list is empty, i.e. the peer has not been identified. A non-empty list is taken as
	 * the peer's statement, the same reading {@link membershipOf} gives one, so the two cannot disagree
	 * about when a list counts. The same NOTE as {@link peersServing} applies to `listed`.
	 */
	async protocolSupport(protocol: string, peerIds: readonly string[]): Promise<Record<string, ProtocolSupport>> {
		const selfId = this.libp2p.peerId.toString()
		const others = peerIds.filter(id => id !== selfId)
		const support: Record<string, ProtocolSupport> = {}
		if (others.length === 0) return support
		const records = await this.peerRecords.records(others)
		for (const id of others) {
			const protocols = records[id]?.protocols
			support[id] = protocols == null || protocols.length === 0 ? 'unknown'
				: protocols.includes(protocol) ? 'listed'
				: 'unlisted'
		}
		return support
	}

	/** Each peer's current connection run, or `undefined` when any of them has none. */
	private connectionRunsOf(peers: readonly string[]): Record<string, number> | undefined {
		const runs: Record<string, number> = {}
		for (const id of peers) {
			const run = this.connectionRuns.runOf(id)
			if (run === undefined) return undefined
			runs[id] = run
		}
		return runs
	}

	/**
	 * Remote peers outside `band` whose membership verdict, read from their peerStore protocols now, is `serves`.
	 *
	 * NOTE: one ring hash in {@link nearestTo} per remembered serving peer outside the band, on every
	 * solo write — a node cut off from a wide network it once saw pays that for every peer it ever saw
	 * serving. Their records come from {@link peerRecords}, so a peerStore read is paid only for a peer
	 * whose record changed or aged out, and a peer the peerStore has forgotten (the routine case after
	 * a restart) is remembered as absent. If the hashing shows in a profile, memoize each peer's ring
	 * position (it never changes) and pre-select by distance before reading any record.
	 */
	private async servingPeersOutside(band: readonly string[]): Promise<string[]> {
		const excluded = new Set([...band, this.libp2p.peerId.toString()])
		const remembered = [...this.rememberedServing].filter(id => !excluded.has(id))
		if (remembered.length === 0) return []
		const records = await this.peerRecords.records(remembered)
		return remembered.filter(id => this.membershipOf(id, records[id]?.protocols) === 'serves')
	}

	/** The `count` of `ids` nearest `coord` by two-sided ring distance, nearest first. */
	private async nearestTo(coord: Uint8Array, ids: readonly string[], count: number): Promise<string[]> {
		const placed = await Promise.all(ids.map(async id =>
			({ id, distance: minDistance(coord, await hashPeerId(peerIdFromString(id))) })))
		placed.sort((a, b) => lexLess(a.distance, b.distance) ? -1 : lexLess(b.distance, a.distance) ? 1 : 0)
		return placed.slice(0, count).map(p => p.id)
	}

	/**
	 * Steps 2 to 5 of {@link assembleServingCohort}'s rule, at `coord`; `coordStr` only labels the
	 * log line. An assembly that finds this node alone is made again for as long as a configured
	 * bootstrap peer is on its way into view ({@link bootstrapContactImminent}).
	 */
	private async assembleServingCohortAt(coord: Uint8Array, coordStr: string): Promise<ServingCohort> {
		let assembled = await this.assembleServingCohortOnce(coord, coordStr)
		while (assembled.alone && this.bootstrap != null && await this.bootstrapContactImminent()) {
			await this.nextBootstrapSignal(this.bootstrap.contact)
			assembled = await this.assembleServingCohortOnce(coord, coordStr)
		}
		return assembled
	}

	/** One reading of the ring and the band's peerStore records for {@link assembleServingCohortAt}. */
	private async assembleServingCohortOnce(coord: Uint8Array, coordStr: string): Promise<ServingCohort> {
		const fret = this.getFret()
		const scoped = this.protocolPrefix != null
		// When membership scoping is active, over-fetch a wider proximity band so the nearest
		// peers that SERVE this network are in the candidate pool even if cross-network peers
		// sit nearer the key (see membershipOverfetch).
		const wants = scoped ? this.membershipOverfetch() : this.clusterSize
		const nearest = fret.assembleCohort(coord, wants)
		const selfId = this.libp2p.peerId.toString()
		const band = this.selfServes()
			? (nearest.includes(selfId) ? nearest : [...nearest, selfId])
			: nearest.filter(id => id !== selfId)
		if (!scoped) return { cohort: band.slice(0, this.clusterSize), band, alone: !band.some(id => id !== selfId) }

		// Network-membership scoping: a band member that serves a DIFFERENT network's protocol
		// can never negotiate THIS network's cluster/repo dial, so it guarantees a super-majority
		// failure rather than contributing a promise. Drop such 'foreign' members; build the
		// cohort from positively-'serves' members only and NEVER admit a not-yet-identified
		// ('unknown') member. A permanently cross-network peer and a freshly-discovered
		// same-network peer mid-identify are indistinguishable while 'unknown' (both have an
		// empty peerStore protocol list), so admitting an 'unknown' on the strength of a
		// viability floor risks pulling a cross-network contaminant into the cohort — its repo
		// dial then negotiates a different network's protocol and the whole write fails. A fresh
		// same-network peer is not starved: it flips to 'serves' once identify completes and is
		// re-included on the caller's retry, and in the meantime a self-only cohort (when self is
		// the only serving member known) still completes the write alone, whatever
		// allowClusterDownsize says. One record per non-self band member yields both protocols
		// (for the classification here) and addresses (reused by `findCluster`'s backfill).
		const peerStoreRecords = await this.peerRecords.records(band.filter(id => id !== selfId))
		const serving: string[] = []
		let unknown = 0
		let foreign = 0
		// Counted apart from `foreign` so an operator can tell "another network" from "the
		// membership predicate said no"; `membershipOf` reports both as `foreign`.
		let refused = 0
		for (const id of band) {
			const m = this.membershipOf(id, peerStoreRecords[id]?.protocols)
			if (m === 'serves') serving.push(id)
			else if (m === 'unknown') unknown++
			else if (this.refusedMembership(id)) refused++
			else foreign++
		}
		const cohort = serving.slice(0, this.clusterSize)
		this.log('cohort:membership key=%s band=%d serves=%d unknown=%d foreign=%d refused=%d cohort=%d selfInCohort=%s',
			coordStr, band.length, serving.length, unknown, foreign, refused, cohort.length, cohort.includes(selfId))
		// NOTE: "FRET returned fewer than it was asked for" is how the band says it holds every peer
		// near the key. A node whose FRET table holds more peers near the key than the over-fetch
		// width — a relay shared with many other networks' nodes — therefore never spans its band, and
		// `connectedCohort` answers `undefined` for every key, keeping today's read-repair cadence. If
		// such a deployment reports GitHub #56's consult cost, ask FRET whether its table holds more
		// peers near the key, rather than reading the band's length.
		const spansBand = nearest.length < wants && unknown === 0 && serving.length <= this.clusterSize
		return { cohort, band, peerStoreRecords, alone: !serving.some(id => id !== selfId), spansBand }
	}

	/**
	 * Scope a reputation-ordered candidate id list to this network for COORDINATOR
	 * selection: keep ONLY peers confirmed to serve this network (`serves`), dropping both
	 * `foreign` peers (serving another network) and `unknown` peers (peerStore protocol
	 * list empty — not yet confirmed). Incoming (reputation) order is preserved among the
	 * surviving `serves` peers. A no-op (returns the input unchanged, no drops) when
	 * `protocolPrefix` is unset or the list is empty — the membership-disabled path is
	 * therefore untouched.
	 *
	 * `records`, when given, are the peerStore records the caller already classified these
	 * peers by (the cohort assembly's); otherwise they are read here, through {@link peerRecords}.
	 *
	 * `droppedUnconfirmed` reports whether any candidate was excluded because it was not
	 * confirmed to serve this network — `foreign` OR `unknown` under scoping — so the
	 * caller can surface a distinct "no network coordinator" failure rather than a generic
	 * one. An `unknown` peer is not gambled on as coordinator: a permanent cross-network
	 * contaminant and a fresh same-network peer mid-identify are indistinguishable at an
	 * instant, but the filter re-reads a peer's record whenever libp2p reports it changed —
	 * which identify completing does — so a genuine same-network peer that completes
	 * `identify` within the retry window flips to `serves` and is selected normally on the
	 * next attempt.
	 */
	private async filterByMembership(ids: string[], records?: Record<string, PeerStoreRecord>): Promise<{ ranked: string[]; droppedUnconfirmed: boolean }> {
		if (this.protocolPrefix == null || ids.length === 0) return { ranked: ids, droppedUnconfirmed: false }
		const selfStr = this.libp2p.peerId.toString()
		const held = records ?? await this.peerRecords.records(ids.filter(id => id !== selfStr))
		const serves: string[] = []
		let droppedUnconfirmed = false
		for (const id of ids) {
			const m = this.membershipOf(id, held[id]?.protocols)
			if (m === 'serves') serves.push(id)
			else droppedUnconfirmed = true
		}
		return { ranked: serves, droppedUnconfirmed }
	}
}
