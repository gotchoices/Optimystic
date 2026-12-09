import { pipe } from 'it-pipe'
import { decode as lpDecode, encode as lpEncode } from 'it-length-prefixed'
import type { Startable, Stream, Connection, StreamHandler, PeerId, Libp2p } from '@libp2p/interface'
import type { CommitResult, GetBlockResults, IKeyNetwork, IRepo, PendResult, RepoMessage } from '@optimystic/db-core'
import { LruMap, blockIdsForTransforms, routingKeyForBlock } from '@optimystic/db-core'
import { peerIdFromString } from '@libp2p/peer-id'
import { encodePeers, type RedirectPayload } from './redirect.js'
import { fitGetReply, type RepoBlockGets, type RepoGetReply } from './get-reply.js'
import { GET_REPLY_CONTENT_BUDGET_BYTES, MAX_BLOCK_MESSAGE_BYTES } from '../protocol-limits.js'
import type { Uint8ArrayList } from 'uint8arraylist'
import { createLogger, type Logger } from '../logger.js'
import { publishableAddrsForPeer, type AddressLog, type DirectionalConnection } from '../peer-address-book.js'
import { createInboundStreamAuthorization, type InboundStreamAuthorization, type InboundStreamAuthorizationInit } from '../inbound-authorization.js'
import { registerProtocolHandler } from '../network/register-protocol-handler.js'
import type { OptimysticNodeAttachments } from '../optimystic-node.js'
import { RESPONSIBILITY_TTL_MS } from './responsibility.js'
import { buildRepoProtocol } from '../network/storage-protocols.js'
import { batchShapeFault, getAffectedBlockIds } from '../cluster/record-operations.js'

// Define Components interface
interface BaseComponents {
	registrar: {
		handle: (protocol: string, handler: StreamHandler, options: any) => Promise<void>
		unhandle: (protocol: string) => Promise<void>
	}
}

/** The one key-network call the redirect check makes. The node's own `Libp2pKeyPeerNetwork` satisfies it. */
export type ClusterLookup = Pick<IKeyNetwork, 'findCluster'>

export type RepoServiceComponents = BaseComponents & {
	repo: IRepo
	/**
	 * Where the redirect check asks who is responsible for a block. Absent → the `keyNetwork` attachment of
	 * the node injected by {@link RepoService.setLibp2p}, which is the production source: the same key
	 * network the writer's transactor and this node's coordinator ask, so all three apply one rule.
	 */
	keyNetwork?: ClusterLookup
	peerId?: PeerId
	/**
	 * Optional resolver for the addresses this node may publish for a redirect target. Async
	 * because the answer includes the peer's own advertised addresses, which live in the
	 * peerStore — see `publishableAddrsForPeer`. A synchronous `string[]` is still accepted so an
	 * embedder's connections-only stub keeps working.
	 */
	getConnectionAddrs?: (peerId: PeerId) => string[] | Promise<string[]>
	/**
	 * Optional libp2p node. The production wiring injects the node post-construction
	 * via {@link RepoService.setLibp2p} (the `components.libp2p` proxy does not
	 * reliably resolve from inside a service at request time); this field is a
	 * best-effort fallback resolver used only when no node has been injected.
	 */
	libp2p?: Libp2p
}

export type RepoServiceInit = InboundStreamAuthorizationInit & {
	protocol?: string,
	protocolPrefix?: string,
	maxInboundStreams?: number,
	maxOutboundStreams?: number,
	/**
	 * Sub-namespace this service logs under, i.e. the `<x>` in `optimystic:db-p2p:<x>`.
	 * NOT a full namespace: an embedder cannot use this to move the service's lines outside the
	 * `optimystic:db-p2p:*` tree `docs/debugging.md` tells operators to filter on.
	 * Default: `repo-service`.
	 */
	logPrefix?: string,
	kBucketSize?: number,
	/**
	 * Small-mesh bypass for the redirect check: when the block's cohort has fewer than this many peers,
	 * the request is handled locally without a membership test (and the coordinator's own responsibility
	 * check then decides). It does not size the cohort — the key network's `clusterSize` does.
	 * Default: 1 (only an empty cohort bypasses)
	 */
	responsibilityK?: number,
}

export function repoService(init: RepoServiceInit = {}): (components: RepoServiceComponents) => RepoService {
	return (components: RepoServiceComponents) => new RepoService(components, init);
}

/**
 * A libp2p service that handles repo protocol messages
 */
export class RepoService implements Startable {
	private readonly protocol: string
	private readonly maxInboundStreams: number
	private readonly maxOutboundStreams: number
	private readonly log: Logger
	private readonly repo: IRepo
	private readonly components: RepoServiceComponents
	private running: boolean
	/** Responsibility K - how many peers are responsible for a key (for redirect decisions) */
	private readonly responsibilityK: number
	/**
	 * The libp2p node, injected post-construction by the node wiring (see
	 * libp2p-node-base.ts, mirroring how `networkManager`/`fret` receive theirs).
	 * The libp2p `components.libp2p` proxy does NOT reliably resolve from inside a
	 * service at request time, so the redirect path resolves the key network,
	 * self identity, and connection addrs through this explicitly-set reference.
	 */
	private libp2pRef: Libp2p | undefined
	/** Optional embedder authorization gate; `undefined` (the default) means no check runs. */
	private readonly authorization: InboundStreamAuthorization | undefined
	/**
	 * Sink for this service's `peer-address-book:*` lines — same reasoning as `ClusterService`'s:
	 * `this.log.error` would scatter one tag family across whichever service happened to be the
	 * ingress point, instead of keeping it filterable as the single `peer-address-book` namespace.
	 */
	private readonly addressLog: AddressLog
	/**
	 * Per block key, the responsible peer ids the key network last named: one cohort lookup per block per
	 * minute on the inbound path, instead of one per request on top of the coordinator's own.
	 *
	 * NOTE: same TTL as `CoordinatorRepo`'s responsibility cache, deliberately not the same cache — the two
	 * sit on either side of the served-repo boundary. Their verdicts can therefore disagree about a block
	 * only inside the minute after its cohort changes; a request this check wrongly lets through is refused
	 * by the coordinator, and one it wrongly redirects is followed by the client to a member that serves it.
	 */
	private readonly responsibleIds = new LruMap<string, { peerIds: readonly string[], expires: number }>(1000)

	constructor(components: RepoServiceComponents, init: RepoServiceInit = {}) {
		this.components = components
		const computed = init.protocol ?? buildRepoProtocol(init.protocolPrefix ?? '/db-p2p')
		this.protocol = computed
		this.maxInboundStreams = init.maxInboundStreams ?? 32
		this.maxOutboundStreams = init.maxOutboundStreams ?? 64
		this.log = createLogger(init.logPrefix ?? 'repo-service')
		this.addressLog = createLogger('peer-address-book', components.peerId?.toString())
		this.repo = components.repo
		this.running = false
		this.responsibilityK = init.responsibilityK ?? 1
		this.authorization = createInboundStreamAuthorization(init, this.protocol, (msg, ...args) => this.log.error(msg, ...args))
	}

	readonly [Symbol.toStringTag] = '@libp2p/repo-service'

	/**
	 * Inject the running libp2p node. Called once post-construction by the node
	 * wiring so the redirect path can resolve the network manager / self id / addrs.
	 */
	setLibp2p(libp2p: Libp2p): void {
		this.libp2pRef = libp2p
	}

	/** Resolve the libp2p node: the injected ref first, then the (best-effort) components proxy. */
	private getLibp2p(): Libp2p | undefined {
		return this.libp2pRef ?? (this.components as any).libp2p
	}

	/**
	 * Start the service
	 */
	async start(): Promise<void> {
		if (this.running) {
			return
		}

		await registerProtocolHandler(this.components.registrar, this.protocol, this.handleIncomingStream.bind(this), {
			maxInboundStreams: this.maxInboundStreams,
			maxOutboundStreams: this.maxOutboundStreams
		})

		this.running = true
	}

	/**
	 * Stop the service
	 */
	async stop(): Promise<void> {
		if (!this.running) {
			return
		}

		await this.components.registrar.unhandle(this.protocol)
		this.running = false
	}

	/**
	 * The key network the redirect check asks. Absent only before the node attaches it, which happens after
	 * `start()`; a request in that window is handled locally, where the served-repo proxy has no
	 * coordinator to hand it to yet either.
	 */
	private getKeyNetwork(): ClusterLookup | undefined {
		if (this.components.keyNetwork) return this.components.keyNetwork
		return (this.getLibp2p() as Partial<OptimysticNodeAttachments> | undefined)?.keyNetwork
	}

	private getSelfId(): PeerId | undefined {
		if (this.components.peerId) return this.components.peerId
		return this.getLibp2p()?.peerId as PeerId | undefined
	}

	/**
	 * The addresses this node may publish for `peerId` in a redirect payload.
	 *
	 * This fallback is the PRODUCTION source for the repo service: `libp2p-node-base` injects no
	 * `getConnectionAddrs` here (the node arrives later, via `setLibp2p`), and unlike a cluster
	 * redirect there is no record whose embedded multiaddrs could stand in. A redirect goes to a
	 * THIRD party, so it asks `publishableAddrsForPeer` — the one definition, shared with
	 * `ClusterService` and `findCluster` — rather than reading connections alone.
	 */
	private async getPeerAddrs(peerId: PeerId): Promise<string[]> {
		if (this.components.getConnectionAddrs) return await this.components.getConnectionAddrs(peerId)
		const libp2p = this.getLibp2p() as any
		if (!libp2p?.getConnections) return []
		const conns: DirectionalConnection[] = libp2p.getConnections(peerId) ?? []
		// Stringified here because a redirect payload carries text; the resolver itself works in
		// parsed addresses (see peer-address-book.ts's module header).
		return (await publishableAddrsForPeer(libp2p, conns, peerId, this.addressLog)).map(a => a.toString())
	}

	/**
	 * Derive the redirect routing key and op name for a single operation.
	 *
	 * The key MUST be the block the corresponding handler actually coordinates and
	 * verifies responsibility on, so redirect routing stays consistent with where the
	 * op is executed:
	 *   - get    → blockIds[0]
	 *   - pend   → blockIdsForTransforms(transforms)[0]
	 *   - cancel → actionRef.blockIds[0]
	 *   - commit → blockIds[0]  (CoordinatorRepo.commit anchors consensus on
	 *     resolveCohort(blockIds[0]) / executeClusterTransaction(blockIds[0]) and guards
	 *     with verifyResponsibility(blockIds) — NOT tailId; for a per-block commit batch
	 *     whose blockIds[0] !== tailId, keying on tailId redirected the commit to the
	 *     collection tail's cluster, which then fails verifyResponsibility for the non-tail block.)
	 *
	 * Returns blockKey === undefined when the op carries no routable key (e.g. a cancel
	 * with an empty blockIds list), in which case the caller handles it locally without a
	 * redirect check.
	 */
	deriveBlockKey(operation: RepoMessage['operations'][number]): { blockKey: string | undefined, opName: string } {
		if ('get' in operation) {
			return { blockKey: operation.get.blockIds[0], opName: 'get' }
		}
		if ('pend' in operation) {
			return { blockKey: blockIdsForTransforms(operation.pend.transforms)[0], opName: 'pend' }
		}
		if ('cancel' in operation) {
			return { blockKey: operation.cancel.actionRef.blockIds[0], opName: 'cancel' }
		}
		if ('commit' in operation) {
			return { blockKey: operation.commit.blockIds[0], opName: 'commit' }
		}
		return { blockKey: undefined, opName: 'unknown' }
	}

	/**
	 * The redirect routing key and op name for a whole message: its one operation's
	 * ({@link deriveBlockKey}), or for a batch the first block it writes — the block
	 * `CoordinatorRepo.pendMany` and `commitMany` resolve the batch's cohort for, since the repo protocol
	 * hands the coordinator no coordinating list of its own.
	 */
	deriveMessageKey(message: RepoMessage): { blockKey: string | undefined, opName: string } {
		const [first, ...rest] = message.operations
		if (rest.length === 0) return this.deriveBlockKey(first)
		return { blockKey: getAffectedBlockIds(message.operations)[0], opName: 'pend' in first ? 'pendMany' : 'commitMany' }
	}

	/**
	 * Check if this node should redirect the request for a given key.
	 * Returns a RedirectPayload if not responsible, null if should handle locally.
	 * Also attaches the responsible peer ids to the message for downstream use.
	 *
	 * The responsible set comes from the node's own key network — `findCluster` on the block's routing
	 * key, the same call and the same bytes the writer's transactor and this node's `CoordinatorRepo` use —
	 * so a correctly routed request is never redirected, including on machines shared by several networks,
	 * where FRET's raw cohort would include peers that do not serve this one.
	 *
	 * A lookup that THROWS splits by operation: a `get` is handled locally (a read is best-effort, and the
	 * coordinator flags what it could not confirm); every other operation propagates the error, which
	 * aborts the stream so the writer excludes this peer and re-picks — the posture `CoordinatorRepo` takes
	 * on the same fault.
	 *
	 * The redirect never names `requester`, the peer that sent the request: this node's view of the cohort
	 * can include a peer whose own view sent the request here, and redirecting it to itself fails its
	 * dial. When the requester is the only peer left to name, the request is handled locally instead,
	 * where `CoordinatorRepo` serves a read and refuses a write for a block this node is not responsible
	 * for. The responsible ids stamped on the message stay the whole cohort.
	 */
	async checkRedirect(blockKey: string, opName: string, message: RepoMessage, requester?: PeerId): Promise<RedirectPayload | null> {
		const keyNetwork = this.getKeyNetwork()
		if (!keyNetwork) return null

		let cluster: readonly string[]
		try {
			cluster = await this.responsiblePeerIds(keyNetwork, blockKey)
		} catch (err) {
			this.log.error('redirect lookup failed op=%s blockKey=%s - %e', opName, blockKey, err)
			if (opName === 'get') return null
			throw err
		}
		;(message as RepoMessage & { cluster?: string[] }).cluster = [...cluster]

		const selfId = this.getSelfId()?.toString()
		if (!selfId) return null

		const isMember = cluster.includes(selfId)
		const smallMesh = cluster.length < this.responsibilityK

		if (!smallMesh && !isMember) {
			const requesterId = requester?.toString()
			const targets = cluster.filter(id => id !== requesterId)
			if (targets.length === 0) {
				this.log('redirect:only-requester op=%s blockKey=%s requester=%s', opName, blockKey, requesterId)
				return null
			}
			this.log('redirect op=%s blockKey=%s cluster=%d', opName, blockKey, cluster.length)
			return encodePeers(await Promise.all(targets.map(async id => ({
				id,
				addrs: await this.getPeerAddrs(peerIdFromString(id))
			}))))
		}

		return null
	}

	/** The block's responsible peer ids, memoized per block key for {@link RESPONSIBILITY_TTL_MS}. A throw is never memoized. */
	private async responsiblePeerIds(keyNetwork: ClusterLookup, blockKey: string): Promise<readonly string[]> {
		const now = Date.now()
		const memo = this.responsibleIds.get(blockKey)
		if (memo && memo.expires > now) return memo.peerIds
		const peerIds = Object.keys(await keyNetwork.findCluster(routingKeyForBlock(blockKey)))
		this.responsibleIds.set(blockKey, { peerIds, expires: now + RESPONSIBILITY_TTL_MS })
		return peerIds
	}

	/**
	 * Run a batch — one action's pends, or its commits, of several collections — as one consensus record
	 * on the coordinated repo. The message passed {@link batchShapeFault}, so every operation is the kind
	 * of the first. A repo without the batch method cannot run it, and the throw aborts the stream: the
	 * writer then sends the collections one request each.
	 */
	private async runBatch(message: RepoMessage): Promise<PendResult | CommitResult> {
		const options = { expiration: message.expiration }
		if ('pend' in message.operations[0]) {
			if (!this.repo.pendMany) throw new Error('this node cannot run a batch of pends')
			return await this.repo.pendMany(message.operations.flatMap(operation => 'pend' in operation ? [operation.pend] : []), options)
		}
		if (!this.repo.commitMany) throw new Error('this node cannot run a batch of commits')
		return await this.repo.commitMany(message.operations.flatMap(operation => 'commit' in operation ? [operation.commit] : []), options)
	}

	/**
	 * Answer a remote read, packed to fit one frame when the asker reads left-out entries
	 * (`RepoBlockGets.acceptsLeftOut`, see `fitGetReply`); any other asker is answered whole, as before.
	 * The flag is a wire detail and is not passed on to the repo.
	 */
	private async answerGet(request: RepoBlockGets, expiration: number | undefined, asker: PeerId | undefined): Promise<GetBlockResults | RepoGetReply> {
		const { acceptsLeftOut, ...blockGets } = request
		// No `skipClusterFetch` here: a read on this protocol comes from ANOTHER node, so
		// it must reach `CoordinatorRepo`'s cohort consult — answering a bare absent for
		// a block a cohort peer holds is an authoritative lie the transactor never
		// retries. Only the sync protocol keeps the flag (`sync/service.ts`, where the
		// consult itself lands), and that is what stops the recursion.
		// NOTE: this also puts lazy read-repair on remote reads of locally-present blocks
		// — one consult per block per `readRepairWindowMs`, damped by a 1000-entry LRU of
		// block ids. If a working set wider than that LRU ever shows a consult on every
		// read, widen the LRU rather than reinstating the skip.
		// The connection's authenticated peer is the only identity a read's `askerHolds` may be
		// bound to, so it is passed here rather than read from anything the request says.
		const results = await this.repo.get(blockGets, {
			expiration,
			...(asker ? { asker: asker.toString() } : {})
		})
		return acceptsLeftOut === true ? fitGetReply(results, blockGets.blockIds, GET_REPLY_CONTENT_BUDGET_BYTES) : results
	}

	/**
	 * Handle incoming streams on the repo protocol
	 */
	private handleIncomingStream(stream: Stream, connection?: Connection): void {
		const peerId = connection?.remotePeer

		const processStream = async function* (this: RepoService, source: AsyncIterable<Uint8ArrayList>) {
			for await (const msg of source) {
				// Decode the message
				const decoded = new TextDecoder().decode(msg.subarray())
				const message = JSON.parse(decoded) as RepoMessage

				// A message of several operations must be a batch; anything else is refused before any
				// routing or execution — the throw aborts the stream, as for any other malformed request.
				const shapeFault = batchShapeFault(message.operations)
				if (shapeFault !== undefined) throw new Error(`Malformed batch: ${shapeFault}`)

				// Derive the redirect routing key once (keyed on the block the handler actually
				// coordinates), redirect-check it, then dispatch.
				const operation = message.operations[0]
				const { blockKey, opName } = this.deriveMessageKey(message)
				const redirect = blockKey !== undefined
					? await this.checkRedirect(blockKey, opName, message, peerId)
					: null

				let response: any
				if (redirect) {
					response = redirect
				} else if (message.operations.length > 1) {
					response = await this.runBatch(message)
				} else if ('get' in operation) {
					response = await this.answerGet(operation.get, message.expiration, peerId)
				} else if ('pend' in operation) {
					response = await this.repo.pend(operation.pend, { expiration: message.expiration })
				} else if ('cancel' in operation) {
					response = await this.repo.cancel(operation.cancel.actionRef, { expiration: message.expiration })
				} else if ('commit' in operation) {
					response = await this.repo.commit(operation.commit, { expiration: message.expiration })
				}

				// `cancel` answers `void`, sent as a zero-length frame: `JSON.stringify(undefined)` is not a
				// string, so the frame is built explicitly rather than left to how `TextEncoder` treats it.
				yield response === undefined ? new Uint8Array(0) : new TextEncoder().encode(JSON.stringify(response))
				// One request per stream: every real RepoClient sends exactly one request
				// per dial (see ProtocolClient.processMessage), so complete the generator
				// after the first response. A second frame a peer queued is then never read
				// or parsed. Mirrors sync/block-transfer.
				return
			}
		}

		void (async () => {
			try {
				// Authorization runs before ANY decoding or execution. Guarded on the field so a
				// node without a predicate keeps the original path untouched.
				if (this.authorization && await this.authorization.deny(stream, peerId?.toString())) return
				const responses = pipe(
					stream,
					(source) => lpDecode(source, { maxDataLength: MAX_BLOCK_MESSAGE_BYTES }),
					processStream.bind(this),
					// The cap `RepoClient` reads the reply under; the encoder's own default is 4 MiB.
					(source) => lpEncode(source, { maxDataLength: MAX_BLOCK_MESSAGE_BYTES })
				)
				for await (const chunk of responses) {
					stream.send(chunk)
				}
				await stream.close()
			} catch (err) {
				this.log.error('error handling repo protocol message from %p - %e', peerId, err)
				stream.abort(err instanceof Error ? err : new Error(String(err)))
			}
		})()
	}
}
