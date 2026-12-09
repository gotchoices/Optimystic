import { pipe } from 'it-pipe';
import { decode as lpDecode, encode as lpEncode } from 'it-length-prefixed';
import { peerIdFromString } from '@libp2p/peer-id';
import type { Startable, Stream, Connection, StreamHandler, PeerId } from '@libp2p/interface';
import type { ICluster, ClusterRecord } from '@optimystic/db-core';
import { encodePeers, type RedirectPayload } from '../repo/redirect.js';
import { toClusterErrorEnvelope } from './cluster-error.js';
import { mergeRecordPeerAddresses, publishableAddrsForPeer, type AddressLog, type DirectionalConnection } from '../peer-address-book.js';
import { MAX_BLOCK_MESSAGE_BYTES } from '../protocol-limits.js';
import type { Uint8ArrayList } from 'uint8arraylist';
import { createLogger, type Logger } from '../logger.js';
import { createInboundStreamAuthorization, type InboundStreamAuthorization, type InboundStreamAuthorizationInit } from '../inbound-authorization.js';
import { registerProtocolHandler } from '../network/register-protocol-handler.js';
import { applyCarriedRecords } from './carried-records.js';
import { buildClusterProtocol } from '../network/storage-protocols.js';

/**
 * One request on the cluster protocol. `carried` holds decided records the coordinator still owes this
 * member, to apply ahead of `record` (`ICluster.updateCarrying`); an older coordinator never sends it,
 * and it arrives unvalidated, so it is typed as what it is.
 */
export interface ClusterRequest {
	operation: string;
	record: ClusterRecord;
	carried?: unknown;
}

interface BaseComponents {
	registrar: {
		handle: (protocol: string, handler: StreamHandler, options: any) => Promise<void>,
		unhandle: (protocol: string) => Promise<void>
	}
}

export interface ClusterServiceComponents extends BaseComponents {
	cluster: ICluster
	/**
	 * This node's own peer id, used to decide whether we are a member of a
	 * cluster record's peer set. When absent the service cannot scope membership
	 * and processes every update locally (no redirect).
	 */
	peerId?: PeerId
	/**
	 * Optional resolver for the addresses this node may publish for a peer, used as a fallback
	 * when a redirect target has no multiaddrs embedded in `record.peers`. Async because the
	 * answer includes the peer's own advertised addresses, which live in the peerStore — see
	 * `publishableAddrsForPeer`. A synchronous `string[]` is still accepted so an embedder's
	 * connections-only stub keeps working.
	 */
	getConnectionAddrs?: (peerId: PeerId) => string[] | Promise<string[]>
	/**
	 * Optional sink for dialable addresses carried by an inbound cluster record, so this
	 * node can later dial a cohort sibling it has never had a connection to. Omitted →
	 * no address learning (the pre-existing behavior).
	 */
	recordPeerAddresses?: (peerIdStr: string, multiaddrs: string[]) => void
}

export interface ClusterServiceInit extends InboundStreamAuthorizationInit {
	protocol?: string,
	protocolPrefix?: string,
	maxInboundStreams?: number,
	maxOutboundStreams?: number,
	/**
	 * Sub-namespace this service logs under, i.e. the `<x>` in `optimystic:db-p2p:<x>`.
	 * NOT a full namespace: an embedder cannot use this to move the service's lines outside the
	 * `optimystic:db-p2p:*` tree `docs/debugging.md` tells operators to filter on.
	 * Default: `cluster-service`.
	 */
	logPrefix?: string,
	/**
	 * Responsibility K - the replica set size for determining cluster membership.
	 * When the cluster record's peer set is smaller than this, the mesh is treated
	 * as "small" and the update is processed locally regardless of membership. When
	 * the peer set is at least this size and we are not a member, the update is
	 * redirected to the responsible peers.
	 * Default: 1 (only members process; any larger non-member set redirects)
	 */
	responsibilityK?: number,
}

export function clusterService(init: ClusterServiceInit = {}): (components: ClusterServiceComponents) => ClusterService {
	return (components: ClusterServiceComponents) => new ClusterService(components, init);
}

/**
 * A libp2p service that handles cluster protocol messages
 */
export class ClusterService implements Startable {
	private readonly protocol: string;
	private readonly maxInboundStreams: number;
	private readonly maxOutboundStreams: number;
	private readonly log: Logger;
	/**
	 * Sink for this service's `peer-address-book:*` lines. Deliberately NOT `this.log.error`: the
	 * `peer-address-book:*` tag family is emitted from several unrelated call sites (this service,
	 * `ClusterClient`, `Libp2pKeyPeerNetwork`) and must be filterable as ONE namespace, rather than
	 * scattered across whichever service happened to be the ingress point. That scattering is what
	 * gotchoices/Optimystic#12 read as proof the mechanism never ran. One tag family, one namespace.
	 */
	private readonly addressLog: AddressLog;
	private readonly cluster: ICluster;
	private readonly components: ClusterServiceComponents;
	private running: boolean;
	/** Responsibility K - small-mesh bypass threshold for redirect decisions */
	private readonly responsibilityK: number;
	/** Optional embedder authorization gate; `undefined` (the default) means no check runs. */
	private readonly authorization: InboundStreamAuthorization | undefined;

	constructor(components: ClusterServiceComponents, init: ClusterServiceInit = {}) {
		this.components = components;
		this.protocol = init.protocol ?? buildClusterProtocol(init.protocolPrefix ?? '/db-p2p');
		this.maxInboundStreams = init.maxInboundStreams ?? 32;
		this.maxOutboundStreams = init.maxOutboundStreams ?? 64;
		this.log = createLogger(init.logPrefix ?? 'cluster-service');
		this.addressLog = createLogger('peer-address-book', components.peerId?.toString());
		this.cluster = components.cluster;
		this.running = false;
		this.responsibilityK = init.responsibilityK ?? 1;
		this.authorization = createInboundStreamAuthorization(init, this.protocol, (msg, ...args) => this.log.error(msg, ...args));
	}

	readonly [Symbol.toStringTag] = '@libp2p/cluster';

	/**
	 * Best-effort read of `components.libp2p`. When `components` is libp2p's own Proxy, the getter
	 * THROWS `MissingServiceError('libp2p not set')` for any key it does not hold — and `libp2p` is
	 * not a component — so the read itself must be guarded; `?.` and a following null check are both
	 * too late. Every fallback below is a convenience for embedders that register this service
	 * directly; the production wiring supplies `peerId`/`getConnectionAddrs` explicitly.
	 */
	private getLibp2p(): any {
		try {
			return (this.components as any).libp2p;
		} catch {
			return undefined;
		}
	}

	private getSelfId(): PeerId | undefined {
		if (this.components.peerId) return this.components.peerId;
		return this.getLibp2p()?.peerId as PeerId | undefined;
	}

	/**
	 * The addresses this node may publish for `id` in a redirect payload, when the record carried
	 * none. A redirect goes to a THIRD party, so it asks `publishableAddrsForPeer` — the one
	 * definition, shared with `RepoService` and `findCluster` — rather than reading connections
	 * alone: a cohort sibling that only ever dialed US has its real address in the peerStore only.
	 */
	private async getPeerAddrs(id: string): Promise<string[]> {
		let pid: PeerId;
		try {
			pid = peerIdFromString(id);
		} catch {
			return [];
		}
		if (this.components.getConnectionAddrs) return await this.components.getConnectionAddrs(pid);
		const libp2p = this.getLibp2p();
		if (!libp2p?.getConnections) return [];
		const conns: DirectionalConnection[] = libp2p.getConnections(pid) ?? [];
		// Stringified here because a redirect payload carries text; the resolver itself works in
		// parsed addresses (see peer-address-book.ts's module header).
		return (await publishableAddrsForPeer(libp2p, conns, pid, this.addressLog)).map(a => a.toString());
	}

	/**
	 * Decide whether this node should redirect a cluster update instead of
	 * participating in its consensus.
	 *
	 * Membership is scoped against `record.peers` — the authoritative set the
	 * coordinator already computed and embedded (it only ever dials peers in this
	 * set). Using it directly (rather than independently recomputing the cluster
	 * from the key) is regression-proof against the "empty promises" symptom: a
	 * peer the coordinator legitimately included is, by construction, present in
	 * `record.peers` and is therefore never redirected.
	 *
	 * Returns a {@link RedirectPayload} when this node is not responsible, or null
	 * when the update should be processed locally (we are a member, the mesh is too
	 * small to scope, or we lack the identity/peer set to make a decision).
	 *
	 * The redirect never names `requester`, the peer that sent the update: following
	 * a redirect to itself fails its dial. When the requester is the only other peer
	 * the record names, the update is processed locally instead of redirected.
	 */
	async checkRedirect(record: ClusterRecord, requester?: PeerId): Promise<RedirectPayload | null> {
		const selfId = this.getSelfId();
		if (!selfId) return null;					// no identity → can't scope, process locally

		const peers = record.peers ?? {};
		const peerIds = Object.keys(peers);
		if (peerIds.length === 0) return null;		// nothing to scope against → process locally

		const selfStr = selfId.toString();
		const isMember = peerIds.includes(selfStr);
		const smallMesh = peerIds.length < this.responsibilityK;

		if (!smallMesh && !isMember) {
			const requesterStr = requester?.toString();
			const others = peerIds.filter(id => id !== selfStr && id !== requesterStr);
			if (others.length === 0) {
				this.log('redirect:only-requester messageHash=%s requester=%s', record.messageHash, requesterStr);
				return null;
			}
			return encodePeers(await Promise.all(others.map(async id => {
				const recAddrs = peers[id]?.multiaddrs ?? [];
				const addrs = recAddrs.length > 0 ? recAddrs : await this.getPeerAddrs(id);
				return { id, addrs };
			})));
		}

		return null;
	}

	async start(): Promise<void> {
		if (this.running) {
			return;
		}

		await registerProtocolHandler(this.components.registrar, this.protocol, this.handleIncomingStream.bind(this), {
			maxInboundStreams: this.maxInboundStreams,
			maxOutboundStreams: this.maxOutboundStreams
		});

		this.running = true;
	}

	async stop(): Promise<void> {
		if (!this.running) {
			return;
		}

		await this.components.registrar.unhandle(this.protocol);
		this.running = false;
	}

	/**
	 * Answer a single decoded protocol message: a redirect or the {@link ClusterRecord} the member
	 * returned, or — for an application-level throw (validation / signature / merge / consensus failure
	 * inside `cluster.update`, or an unknown operation) — the structured error envelope, logged here.
	 *
	 * Decided records the request carried ahead of its own record (`carried`) are applied first, in
	 * order ({@link applyCarriedRecords}), and their outcomes ride back as a `carried` field on whichever
	 * of those three the answer is. A throw is answered rather than propagated so that field is never
	 * lost with it.
	 *
	 * Public for the same reason {@link checkRedirect} is: it is the whole wire-ingress decision
	 * for a cluster update, and a test that reconstructs it by hand stops proving anything about
	 * the real ordering (address learning before redirect before consensus).
	 */
	async processOperation(message: ClusterRequest, remotePeer?: PeerId): Promise<unknown> {
		const carried = message.operation === 'update'
			? await applyCarriedRecords(message.carried, {
				cluster: this.cluster,
				selfId: this.getSelfId()?.toString(),
				learnPeerAddresses: (record) => this.learnPeerAddresses(record),
				checkRedirect: (record) => this.checkRedirect(record, remotePeer),
				log: this.log
			})
			: undefined;
		let response: object;
		try {
			response = await this.processRecord(message, remotePeer);
		} catch (err) {
			this.log.error('error processing cluster %s from %p - %e', message.operation, remotePeer, err);
			response = toClusterErrorEnvelope(err);
		}
		return carried === undefined ? response : { ...response, carried };
	}

	private async processRecord(message: ClusterRequest, remotePeer: PeerId | undefined): Promise<RedirectPayload | ClusterRecord> {
		if (message.operation === 'update') {
			// Learn the cohort's addresses FIRST — before both the redirect decision and
			// local consensus, since either can go on to dial these same peers. libp2p only
			// tells us the addresses of peers we are directly connected to, so for a cohort
			// picked by key position this record is often the only place a relay-only
			// sibling's address ever reaches us.
			this.learnPeerAddresses(message.record);
			// Scope consensus to responsible peers: redirect when we are not a
			// member of the record's authoritative peer set, otherwise process.
			const redirect = await this.checkRedirect(message.record, remotePeer);
			return redirect ?? await this.cluster.update(message.record);
		}
		throw new Error(`Unknown operation: ${message.operation}`);
	}

	/**
	 * Offer every address the record carries for its cohort members to the node's address book.
	 *
	 * This runs on a record NOTHING has validated yet — before {@link checkRedirect} and before
	 * `cluster.update` checks a signature — and inbound stream authorization is opt-in, so the
	 * peer map here is whatever the dialer chose to send. The traversal (and the cap on how many
	 * peers one record may introduce) is therefore shared with `ClusterClient`, in
	 * `peer-address-book.ts`, along with the per-address validation and the trust boundary.
	 */
	private learnPeerAddresses(record: ClusterRecord): void {
		const sink = this.components.recordPeerAddresses;
		if (!sink) return;
		mergeRecordPeerAddresses(
			record.peers,
			sink,
			this.addressLog,
			this.getSelfId()?.toString()
		);
	}

	private handleIncomingStream(stream: Stream, connection?: Connection): void {
		const peerId = connection?.remotePeer;

		const processStream = async function* (this: ClusterService, source: AsyncIterable<Uint8ArrayList>) {
			for await (const msg of source) {
				// Decode the framing. A malformed/undecodable message is a transport
				// fault handled by the outer abort path, not an application error.
				const decoded = new TextDecoder().decode(msg.subarray());
				const message = JSON.parse(decoded) as ClusterRequest;

				// Application-level processing answers any throw with a structured error
				// envelope (closing the stream normally) instead of aborting, so the real
				// cause — not an opaque StreamResetError — reaches the coordinator, which
				// already enables debug logging. The abort path is reserved for genuinely
				// unrecoverable framing/transport faults.
				const response = await this.processOperation(message, peerId);

				// Encode and yield the response
				yield new TextEncoder().encode(JSON.stringify(response));
				// One request per stream: every real ClusterClient sends exactly one
				// request per dial (see ProtocolClient.processMessage), so complete the
				// generator after the first response. A second frame a peer queued is
				// then never read or parsed. Mirrors sync/block-transfer.
				return;
			}
		};

		void (async () => {
			try {
				// Authorization runs before ANY decoding or execution. Guarded on the field so a
				// node without a predicate keeps the original path untouched.
				if (this.authorization && await this.authorization.deny(stream, peerId?.toString())) return;
				const responses = pipe(
					stream,
					// A pend record carries the transaction's transforms: block cap, the same one the writer's
					// request to the coordinator was decoded under.
					(source) => lpDecode(source, { maxDataLength: MAX_BLOCK_MESSAGE_BYTES }),
					processStream.bind(this),
					// The member echoes the record back: the cap `ClusterClient` reads it under, not the
					// encoder's own 4 MiB default.
					(source) => lpEncode(source, { maxDataLength: MAX_BLOCK_MESSAGE_BYTES })
				);
				for await (const chunk of responses) {
					stream.send(chunk);
				}
				await stream.close();
			} catch (err) {
				this.log.error('error handling cluster protocol message from %p - %e', peerId, err);
				stream.abort(err instanceof Error ? err : new Error(String(err)));
			}
		})();
	}
}
