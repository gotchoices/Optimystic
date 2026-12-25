import type { PeerId, PrivateKey } from '@libp2p/interface';
import type { IKeyNetwork, ConnectedCohort, ClusterPeers, ICluster, ClusterRecord, ClusterConsensusConfig, CarriedOutcome, IRepo, BlockId, ITransactor, ITransactionValidator, PeerId as DbPeerId, RoutingKey, ActionContext, ActionRev, IBlockChangeNotifier } from '@optimystic/db-core';
import type { FindCoordinatorOptions } from '@optimystic/db-core';
import type { IPeerNetwork } from '@optimystic/db-core';
import { NetworkTransactor, routingKeyForBlock } from '@optimystic/db-core';
import { DigitreeStore, assembleCohort, hashKey, hashPeerId } from 'p2p-fret';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { generateKeyPair, generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { ClusterMember, clusterMember, type ReconcileBlockCallback, type DeriveExpectedClusterCallback, type ExpectedClusterView } from '../cluster/cluster-repo.js';
import { createReconcileBlock } from '../cluster/reconcile-block.js';
import { applyCarriedRecords, readCarriedOutcomes } from '../cluster/carried-records.js';
import { createLogger } from '../logger.js';
import { resolveClusterPolicy, type ClusterPolicyOptions, type ResolvedClusterPolicy } from '../cluster/cluster-policy.js';
import { StorageRepo, mintRunId } from '../storage/storage-repo.js';
import { MemoryRawStorage } from '../storage/memory-storage.js';
import type { IRawStorage } from '../storage/i-raw-storage.js';
import type { DurabilityWindowFor } from '../storage/durability-window.js';
import type { BlockArchive } from '../storage/struct.js';
import { claimFromConsultAnswer, fitConsultContent, serveBlockArchive, serveConsultAnswer, serveLineageAnswer } from '../storage/block-archive.js';
import type { BlockLineageAsk } from '../cluster/solo-ahead.js';
import type { SyncBlockAnswer } from '../sync/protocol.js';
import { CONSULT_RESPONSE_CONTENT_BUDGET_BYTES } from '../protocol-limits.js';
import type { ClusterLatestBatchCallback } from '../repo/consult-round.js';
import { coordinatorRepo, type ClusterLatestCallback, type ClusterLatestAnswer } from '../repo/coordinator-repo.js';
import type { BlockHolders } from '../cluster/rebalance-monitor.js';
import type { IPeerReputation } from '../reputation/types.js';
import type { CoordinatorRepo } from '../repo/coordinator-repo.js';
import { stateHoldingsOnReads } from '../repo/stated-holdings.js';
import { forwardedBatchMethods } from '../repo/request-batch.js';
import { toString as u8ToString } from 'uint8arrays';

export interface MeshNode {
	peerId: PeerId;
	privateKey: PrivateKey;
	/**
	 * This node's own view of the key network — the harness analogue of a real node's `keyNetwork`
	 * attachment, and the instance its coordinator and its member's admission derivation both read. It
	 * differs from `Mesh.keyNetwork` only under a simulated partition (`MeshFailureConfig.partitionSides`).
	 */
	keyNetwork: IKeyNetwork;
	storageRepo: StorageRepo;
	clusterMember: ClusterMember;
	coordinatorRepo: CoordinatorRepo;
}

export interface MeshOptions {
	responsibilityK: number;
	/**
	 * Replication factor. OMITTED now means what it means in production: the operator declared
	 * nothing, so it resolves to `DEFAULT_CLUSTER_SIZE` (10) — NOT to `nodeCount`. An undeclared
	 * two-node mesh therefore measures its repair corroboration floor against 10 and can never
	 * repair (see `resolveClusterPolicy` in `cluster/cluster-policy.ts`); a mesh that genuinely is
	 * its node count must say so, exactly as a real deployment must.
	 */
	clusterSize?: number;
	/**
	 * Passed through to `resolveClusterPolicy` verbatim; this is how a mesh declares its real
	 * cohort size (`assumedClusterSize`), downsize policy, or small-cluster opt-in. When both a
	 * legacy top-level field and the matching entry here are given, the entry here wins — it is
	 * the production-shaped one.
	 */
	clusterPolicy?: ClusterPolicyOptions['clusterPolicy'];
	/** Legacy shorthand for `clusterPolicy.superMajorityThreshold`. */
	superMajorityThreshold?: number;
	/** Legacy shorthand for `clusterPolicy.allowDownsize`. */
	allowClusterDownsize?: boolean;
	/**
	 * Optional per-node raw-storage factory. Invoked once per node (indexed from 0)
	 * to supply the IRawStorage that backs StorageRepo. If omitted, each node gets
	 * a fresh `MemoryRawStorage`. Used by fault-injection tests to wrap the store
	 * with a crashing proxy, or by restart tests to rebuild over preserved state.
	 */
	rawStorageFactory?: (index: number) => IRawStorage;
	/**
	 * How long a node's apply of a consensus record may let its storage sync wait, from the size of
	 * the cohort the record ran on — the harness analogue of the `durabilityWindowFor` a real node
	 * binds from `NodeOptions.storageDurability` (`durabilityWindowMs` in
	 * `../storage/durability-window.ts`), handed to every member and coordinator here. Omitted →
	 * every apply is strict, as every direct constructor's is. A power-loss spec whose node store is a
	 * `WriteGroupDriver` over a `MemoryBatchBackend({ deferSync: true })` passes one so an apply can
	 * be committed and then lost.
	 */
	durabilityWindowFor?: DurabilityWindowFor;
	/**
	 * Per-node member-side cluster derivation for the membership admission gate — the harness
	 * analogue of `libp2p-node-base`'s `deriveExpectedCluster` (findCluster + FRET confidence).
	 * Omitted → each member gets the production-shaped derivation over its own key-network view
	 * (partition-aware, see `MeshFailureConfig.partitionSides`) with confidence from `meshConfidence`
	 * (default 1).
	 */
	deriveExpectedCluster?: (node: MeshNode, blockId: BlockId) => Promise<ExpectedClusterView>;
	/**
	 * Per-node transaction validator — the harness analogue of `NodeOptions.validator`, which
	 * `libp2p-node-base` forwards straight into `clusterMember({ … validator })`. Invoked once per
	 * node (indexed from 0, in the order `Mesh.nodes` ends up in) during assembly.
	 *
	 * Omitted → no validator, and `ClusterMember.validatePendOperations` skips the whole validation
	 * step (signatures, schema hash, operations hash) — today's harness behaviour, preserved as the
	 * default so existing meshes do not suddenly re-validate transactions they were never built to
	 * satisfy. That is also production's current posture: no composition root supplies
	 * `NodeOptions.validator` yet (backlog `feat-no-deployment-validates-transactions-at-pend`).
	 *
	 * A FACTORY rather than one shared instance because enforcement is a per-node decision, and a
	 * mixed mesh — some members enforcing, some not — is exactly the case worth testing.
	 *
	 * A mesh that arms validators can also set `clusterPolicy.unvalidatablePendPolicy: 'reject'` to
	 * refuse pends that carry no `validation` payload (the single-collection `Collection.sync`
	 * shape, and the Quereus adapter's legacy multi-tree commit — neither can be re-checked); the
	 * default 'accept' admits them unchecked.
	 */
	validatorFactory?: (index: number, peerId: PeerId) => ITransactionValidator;
	/**
	 * Per-node network-size confidence (0..1) fed to the default derivation — the FRET stand-in.
	 * Default 1 (confident). Evaluated per vote, so a spec may flip it mid-test (e.g. collapse a
	 * partition side's confidence after the mesh is built). The gate's check is STRICTLY greater
	 * than its threshold (0.5), so returning the threshold itself lands on the fail-closed side.
	 */
	meshConfidence?: (node: MeshNode) => number;
	/**
	 * Wraps the mesh's shared key network before any node, member derivation or transactor captures it —
	 * so a wrapper here observes EVERY cohort lookup in the mesh (each node's coordinator, cluster
	 * coordinator and admission derivation, plus `mesh.keyNetwork`), not only the transactor's.
	 * Reassigning `mesh.keyNetwork` after `createMesh` reaches the transactor alone.
	 * Omitted → identity.
	 */
	wrapKeyNetwork?: (shared: IKeyNetwork) => IKeyNetwork;
	/**
	 * Derive every node's Ed25519 key from a fixed seed `(keySeed, index)` instead of fresh
	 * randomness, so the mesh's ring geometry is identical on every run. For specs that assert on
	 * statistics of cohort placement: with random keys such a bound is a sample whose tail
	 * eventually crosses it. Omitted → random keys.
	 */
	keySeed?: number;
	/**
	 * Receives each node's block-holder reports — from its member after a durable consensus apply,
	 * from its coordinator on acknowledging a cohort commit, and from its reconcile closure after a
	 * successful restore — the harness analogue of the sink `libp2p-node-base` routes to the node's
	 * rebalance monitor. (The push producer has no analogue here: the harness runs no
	 * `BlockTransferService`.) The harness builds no monitor; a spec that wants one routes reports to
	 * its own. Omitted → nothing is reported.
	 */
	onBlockHolders?: (node: MeshNode, holders: BlockHolders) => void;
	/**
	 * Spread over the resolved policy for every node's COORDINATOR only — the knobs a node's
	 * composition root passes its coordinator that `clusterPolicy` has no field for, such as the
	 * scheduled commit-retry timing (`commitBroadcastRetryInitialMs` and its siblings). Omitted → the
	 * coordinator runs on the resolved policy alone.
	 */
	coordinatorConfig?: Partial<ClusterConsensusConfig>;
	/**
	 * Each node's coordinator reports cohort members' faults to this — the reputation service
	 * `libp2p-node-base` hands its coordinator. Omitted → no reputation subsystem, as before.
	 */
	reputationFor?: (node: MeshNode) => IPeerReputation;
	/**
	 * Passed to every node's `StorageRepo` as `changeHoldMs` — how long a per-collection change event
	 * is held while another collection of the same action is still pending on that node; `0` disables
	 * the hold. Omitted → the production default. A spec that wants to observe the gap the hold closes
	 * (a watcher woken for a table before its index landed) sets `0`.
	 */
	changeHoldMs?: number;
	/**
	 * Passed to every node's `StorageRepo` as `pendLeaseMs` — how long a pending record reserves its
	 * block on that node before it LAPSES and stops reserving (`hasLapsed` in
	 * `../storage/pending-claim.ts`); `0` disables lapsing. Omitted → the production default
	 * (`DEFAULT_PEND_LEASE_MS`, five minutes), so no spec that does not ask for a lease sees different
	 * behaviour. A spec that wants to observe a lapse sets a short lease and drives {@link MeshOptions.now}
	 * past it, rather than waiting on a real timer.
	 */
	pendLeaseMs?: number;
	/**
	 * The wall clock every node's `StorageRepo` stamps and reads pending-record ages against
	 * (`StorageRepoOptions.now`). Omitted → `Date.now`. One clock for the whole mesh, since the rule
	 * never compares one node's reading with another's; a spec drives it forward to make a lease
	 * elapse deterministically.
	 */
	now?: () => number;
}

export interface MeshFailureConfig {
	/** Peers that should fail on cluster update (simulate unreachable) */
	failingPeers?: Set<string>;
	/** Make findCluster return empty (simulate DHT failure) */
	findClusterFails?: boolean;
	/**
	 * Peers that are unreachable on the READ path: their latest-revision consult
	 * (`ClusterLatestCallback`) REJECTS — silence the coordinator must count as "did not
	 * answer", never as the peer claiming absence — and the reconcile/acquire transfer skips
	 * them as a source. Distinct from `failingPeers`, which fails cluster (write) updates.
	 */
	silentPeers?: Set<string>;
	/**
	 * Simulated network partition: each entry is one side of the split, as a set of peer-id
	 * strings. While set, a node's own key-network view (`findCluster`) answers a caller on side S
	 * with only the members of S that would otherwise be in the cohort — an UNAUTHENTICATED
	 * shrunken view, exactly what the membership admission gate exists to refuse. Callers not in
	 * any listed side see the unpartitioned cohort.
	 *
	 * This shapes cluster VIEWS (what a coordinator declares and what a member derives), not
	 * transport reachability — combine with `failingPeers`/`silentPeers` to also sever traffic.
	 * On the write path that rarely matters: a partitioned coordinator only contacts the cohort
	 * it declared, which is already its own side.
	 */
	partitionSides?: Set<string>[];
	/**
	 * Observes every REMOTE cluster delivery — promise round, commit round, commit broadcast and
	 * scheduled commit retry alike — with the target's peer-id string, the record as sent, and the
	 * decided records the request carries ahead of it (`ICluster.updateCarrying`; empty when it carries
	 * none), BEFORE `failingPeers` is consulted for that delivery. It exists so a spec can change
	 * reachability at an exact protocol step rather than between whole transactions: a member that
	 * promised and then dropped before voting to commit is set unreachable here, on the delivery that
	 * would have carried its commit vote, and that very delivery fails. Throwing fails the whole
	 * request, carried records included.
	 *
	 * A coordinator's OWN member is invoked in process, never through this path — as in production,
	 * where `ClusterCoordinator.updateMember` calls it directly — so the hook never sees it.
	 *
	 * May return a promise, which the delivery awaits before it proceeds: that is how a spec holds one
	 * record's arrival at a member for as long as it needs — one collection's commit lagging another's
	 * at that member, as a relayed link does — while every other delivery goes through at once.
	 */
	onClusterDelivery?: (targetPeerId: string, record: ClusterRecord, carried: readonly ClusterRecord[]) => void | Promise<void>;
	/**
	 * A record carried to a member (see {@link onClusterDelivery}) that this answers true for is lost on
	 * the way: the rest of the request arrives, and the member answers that one not delivered, so it stays
	 * owed. A spec that makes a member miss one record entirely needs this beside `onClusterDelivery`,
	 * since the coordinator carries a record it still owes on every later request to that member.
	 */
	dropCarried?: (targetPeerId: string, record: ClusterRecord) => boolean;
	/**
	 * Members that answer as a build predating carried records does: their answers lack
	 * `MemberApplyOutcome.acceptsCarried`, and records carried to them are ignored (reported not
	 * delivered). A coordinator then never carries records to them, nor defers a pend's delivery to them.
	 */
	carryUnawarePeers?: Set<string>;
	/**
	 * Every request one node sends another waits this long on the way out and again on the way back,
	 * answer or error. The wait out comes before {@link onClusterDelivery} and the
	 * `failingPeers`/`silentPeers` checks, so a refusal by an unreachable peer costs a round trip too.
	 * Read per request, so it can be switched on after setup. Unset or 0 → no wait.
	 *
	 * A node reaching itself crosses no link. Neither does a key-network lookup, which production answers
	 * from the local routing table, nor a transactor that runs on no node (`buildNetworkTransactor`).
	 * Two costs of a real link are left out: opening the stream, a further round trip when none was
	 * prepared (`test/stream-open-costs-a-round-trip.spec.ts`), and bandwidth, since records cross as objects.
	 */
	linkOneWayMs?: number;
	/** Observes every request one node sends another, once it has been answered or has failed. */
	onNodeRequest?: (request: NodeRequest) => void;
}

/** Which of the five paths between nodes a request took: a consensus delivery, a transactor's call to
 *  another node's coordinator, a latest-revision consult, an archive fetch, or a lineage question. */
export type NodeRequestKind = 'cluster' | 'repo' | 'consult' | 'archive' | 'lineage';

/** One request between two nodes, as {@link MeshFailureConfig.onNodeRequest} reports it. */
export interface NodeRequest {
	/** Peer ids of the two ends. */
	from: string;
	to: string;
	kind: NodeRequestKind;
	/** `performance.now()` as the request was sent and as its answer or error arrived, link waits included. */
	startedAt: number;
	endedAt: number;
}

/**
 * Sends one request from node `from` to node `to` over the mesh's simulated link. `send` runs at the far
 * end and is handed the target, `undefined` when the mesh has no such node.
 */
type CrossLink = <T>(from: string, to: string, kind: NodeRequestKind, send: (target: MeshNode | undefined) => Promise<T>) => Promise<T>;

/**
 * The one way a node reaches another. Paths take this instead of the node list, so a new one cannot
 * find its target without being delayed and reported (`MeshFailureConfig.linkOneWayMs`, `onNodeRequest`).
 *
 * With neither set it returns `send`'s own promise: an added `await` would change how concurrent
 * requests interleave in every spec built on the harness.
 */
function makeCrossLink(nodes: readonly MeshNode[], failures: MeshFailureConfig): CrossLink {
	return (from, to, kind, send) => {
		const arrive = () => send(nodes.find(node => node.peerId.toString() === to));
		const { linkOneWayMs = 0, onNodeRequest } = failures;
		if (from === to || (linkOneWayMs === 0 && onNodeRequest === undefined)) return arrive();
		return overObservedLink(arrive, linkOneWayMs, (startedAt, endedAt) => onNodeRequest?.({ from, to, kind, startedAt, endedAt }));
	};
}

/** `arrive`, with the link's wait before it and after it, reported once the answer or error is back. */
async function overObservedLink<T>(arrive: () => Promise<T>, oneWayMs: number, report: (startedAt: number, endedAt: number) => void): Promise<T> {
	const startedAt = performance.now();
	await linkWait(oneWayMs);
	try {
		return await arrive();
	} finally {
		await linkWait(oneWayMs);
		report(startedAt, performance.now());
	}
}

async function linkWait(ms: number): Promise<void> {
	if (ms > 0) await new Promise<void>(resolve => setTimeout(resolve, ms));
}

class MockPeerNetwork implements IPeerNetwork {
	async connect(_peerId: PeerId, _protocol: string): Promise<any> {
		return {};
	}
}

/**
 * The mesh's stand-in for every node's `ConnectionRuns` (`network/connection-runs.ts`): the connection
 * run each node is on with each other node, as `connectedCohort` reads it. A run starts the first time
 * a node is read as connected to a peer, ends when it is read as separated from it (a partition) or
 * when either end reconnects, and the next reading starts a new one. Ids come from one counter, so no
 * id is reused within a mesh.
 */
class MeshConnectionRuns {
	/** Run ids by node, then by the peer at the other end. */
	private readonly runs = new Map<string, Map<string, number>>();
	private lastRun = 0;

	/** `self`'s current run with `peer`, started if it has none; `undefined`, and the run ended, when `separated`. */
	observe(self: string, peer: string, separated: boolean): number | undefined {
		let ofSelf = this.runs.get(self);
		if (!ofSelf) this.runs.set(self, ofSelf = new Map());
		if (separated) {
			ofSelf.delete(peer);
			return undefined;
		}
		let run = ofSelf.get(peer);
		if (run === undefined) ofSelf.set(peer, run = ++this.lastRun);
		return run;
	}

	/** End every run `peer` is on, at both ends. */
	breakAll(peer: string): void {
		this.runs.delete(peer);
		for (const ofSelf of this.runs.values()) ofSelf.delete(peer);
	}
}

/**
 * Mock IKeyNetwork that places a block where production does, by construction: it ranks the mesh's nodes
 * with FRET's own `assembleCohort` over a ring (`DigitreeStore`) holding every node at its real ring
 * coordinate (`hashPeerId`), the walk `Libp2pKeyPeerNetwork` asks FRET for. Like production it hashes the
 * routing key exactly once. Every mesh node serves, so the network-membership scoping production layers on
 * top never removes anyone, and a cohort is simply the nearest `responsibilityK` in walk order.
 * `test/mesh-harness-cohort-parity.spec.ts` pins the two answers equal.
 *
 * - `findCluster`: the nearest `responsibilityK` nodes, nearest first. Nothing is added: a node is in a
 *   block's cohort only when it is among the nearest, as in production.
 * - `findCoordinator`: the first non-excluded node of the whole ring's walk, which is the cohort's first
 *   member unless excluded, else the next nearest node, cohort member or not. That mirrors production's
 *   connected-peer fallback: a pick outside the cohort is a routing hop, not a placement.
 */
class MockMeshKeyNetwork implements IKeyNetwork {
	/** The ring, built on first lookup (node ids hash asynchronously, and `nodes` fills after construction)
	 *  and rebuilt only if the node count changes; a restarted node keeps its identity and so its position. */
	private ring: { size: number; ready: Promise<{ store: DigitreeStore; byId: Map<string, MeshNode> }> } | undefined;

	constructor(
		private readonly nodes: MeshNode[],
		private readonly responsibilityK: number,
		private readonly failures: MeshFailureConfig = {}
	) {}

	async findCoordinator(key: RoutingKey, options?: Partial<FindCoordinatorOptions>): Promise<PeerId> {
		const excluded = new Set((options?.excludedPeers ?? []).map(p => p.toString()));
		const pick = (await this.nearest(key, this.nodes.length)).find(n => !excluded.has(n.peerId.toString()));
		if (!pick) {
			throw new Error('No coordinator available for key (all candidates excluded)');
		}
		return pick.peerId;
	}

	async findCluster(key: RoutingKey): Promise<ClusterPeers> {
		if (this.failures.findClusterFails) {
			return {} as ClusterPeers;
		}

		const peers: ClusterPeers = {};
		for (const node of await this.nearest(key, this.responsibilityK)) {
			peers[node.peerId.toString()] = {
				multiaddrs: ['/ip4/127.0.0.1/tcp/8000'],
				publicKey: u8ToString(node.peerId.publicKey!.raw, 'base64url')
			};
		}
		return peers;
	}

	/** The `wants` nodes nearest `key`'s ring coordinate, nearest first. */
	private async nearest(key: RoutingKey, wants: number): Promise<MeshNode[]> {
		const { store, byId } = await this.ringStore();
		const ids = assembleCohort(store, await hashKey(key), Math.min(wants, byId.size));
		return ids.map(id => byId.get(id)!);
	}

	private ringStore(): Promise<{ store: DigitreeStore; byId: Map<string, MeshNode> }> {
		if (this.ring?.size !== this.nodes.length) {
			const members = [...this.nodes];
			this.ring = {
				size: members.length,
				ready: (async () => {
					const store = new DigitreeStore();
					const byId = new Map<string, MeshNode>();
					for (const node of members) {
						store.upsert(node.peerId.toString(), await hashPeerId(node.peerId));
						byId.set(node.peerId.toString(), node);
					}
					return { store, byId };
				})()
			};
		}
		return this.ring.ready;
	}
}

export interface Mesh {
	nodes: MeshNode[];
	failures: MeshFailureConfig;
	keyNetwork: IKeyNetwork;
	/**
	 * Restart one node the way a stopped and relaunched process comes back: same identity, same raw
	 * storage, and nothing else. `node`'s storage repo, cluster member and coordinator are rebuilt IN
	 * PLACE on the same `MeshNode` object (so a spec's reference to it stays valid), over the
	 * `IRawStorage` instance it was built with — for the default `MemoryRawStorage` that is exactly
	 * "over its own storage"; a `rawStorageFactory` store is reused as-is, never re-requested.
	 *
	 * Everything held only in memory goes with the old instance: the member's reservations and
	 * executed-transaction memory, the coordinator's in-flight transactions and scheduled commit
	 * retries, every read-repair stamp. The harness wires no `ITransactionStateStore`, so nothing is
	 * recovered either — whereas a node built by `createLibp2pNode` always has one, over its own
	 * key-value store, and resumes a persisted commit retry on restart as far as that store is durable
	 * (`ClusterCoordinator.recoverTransactions`). The old instance is made inert rather than merely
	 * forgotten — its member is disposed, and every outbound call it would still make (a commit retry
	 * whose timer fires later, a cohort consult, an archive fetch) fails the way a stopped process's
	 * dial does — so a retry the old process owed cannot quietly deliver after the restart and pass
	 * for healing.
	 *
	 * Reachability (`failures`) is untouched: a node that was unreachable stays unreachable.
	 *
	 * `options.rawStorage` replaces the storage the node is rebuilt over, for a power-loss spec: a
	 * node whose store is a `WriteGroupDriver` over a `MemoryBatchBackend` keeps writes not yet
	 * durable in the driver's overlay, so after the backend's `powerLoss()` the OLD driver still
	 * serves them; the spec passes a fresh `new KvRawStorage(new WriteGroupDriver(backend))` here,
	 * as the conformance reopen case opens a fresh driver, and later restarts reuse it.
	 */
	restart(node: MeshNode, options?: { rawStorage?: IRawStorage }): void;
	/**
	 * `node` dropped every connection it had and made them again: every connection run it is on, at
	 * either end, is replaced by a new one the next time a node's `connectedCohort` reads it. This is
	 * how a spec says "the partner disconnected and came back" without inventing a partition
	 * lifecycle. A restart does the same.
	 *
	 * A partition (`MeshFailureConfig.partitionSides`) ends a run only when a `connectedCohort` call is
	 * made while it is in place, so a partition applied and lifted between two such calls leaves the
	 * runs as they were; a spec that needs the break seen either reads in between or calls this.
	 */
	reconnect(node: MeshNode): void;
	/**
	 * How many latest-revision consult requests `asker`'s coordinator has sent `target` — each one
	 * `sync` request in production, whether it named one block or several. A node asking itself is
	 * not a request (production reads its own storage) and is not counted. Counts survive a restart.
	 */
	consultRequests(asker: MeshNode, target: MeshNode): number;
}

/**
 * One block's consult answer from `target`, read straight from its `StorageRepo`. Read under the
 * asker's context first, as this harness always has: it lets the sibling promote a pending the context
 * proves committed before it answers. Then answered by the SAME rule a real peer's sync service applies
 * (`serveConsultAnswer`): the claim, its proof (through `servableProof`), and the block's bytes only
 * when the sibling is ahead of `held`. A harness that answered by its own rule would let every
 * mesh-tier test exercise a path real peers do not have.
 */
const consultAnswerOf = async (target: MeshNode, blockId: BlockId, context: ActionContext | undefined, held: ActionRev | undefined): Promise<SyncBlockAnswer> => {
	const result = await target.storageRepo.get({ blockIds: [blockId], context }, { skipClusterFetch: true });
	if (!result[blockId]?.state?.latest) return {};
	return await serveConsultAnswer(target.storageRepo, blockId, held);
};

/**
 * One cohort peer's archive for a block, read straight from the sibling's `StorageRepo` — the mesh
 * analogue of `libp2p-node-base`'s `fetchArchiveFromPeer` (a SyncClient round trip). The archive
 * itself comes from `serveBlockArchive`, the same function `SyncService` answers a real fetch with,
 * so the harness cannot serve a shape production would not — including the case that used to
 * differ: a peer holding a revision whose content it cannot materialize still votes on
 * `(rev, actionId)` here, exactly as it does over the wire.
 *
 * A silent peer serves no bytes either. `undefined` is the right answer: reconcile's `no-archive`
 * outcome deliberately conflates unreachable with holds-nothing, and the production
 * `fetchArchiveFromPeer` swallows every dial failure into the same `undefined`. (Contrast the read
 * path's latest-revision consult, where silence REJECTS — the coordinator counts "did not answer"
 * separately from "holds nothing".)
 *
 * NOTE: the archive served here always carries exactly ONE revision — the peer's current latest —
 * because that is all a repo read surfaces. Enough for repair, which only ever targets one
 * `(rev, actionId)`. If a spec ever needs a gap-fill across a revision RANGE, `serveBlockArchive`
 * has to grow a real range and both callers get it at once.
 */
const makeFetchArchive = (crossLink: CrossLink, selfPeerId: string, failures: MeshFailureConfig) =>
	(peerIdStr: string, blockId: BlockId): Promise<BlockArchive | undefined> =>
		crossLink(selfPeerId, peerIdStr, 'archive', async target => {
			if (peerIdStr === selfPeerId) return undefined;
			if (failures.silentPeers?.has(peerIdStr)) return undefined;
			if (!target) return undefined;
			return await serveBlockArchive(target.storageRepo, blockId);
		});

/**
 * One cohort peer's answer to the lineage question, read straight from its `StorageRepo` by the SAME
 * function a real peer's sync service answers with (`serveLineageAnswer`) — the mesh analogue of
 * `libp2p-node-base`'s `blockLineageCallback`, which both repair paths take. A silent peer, or an
 * asking instance a restart has stopped, rejects, which the round reads as a silent claimant.
 */
const makeAskLineage = (crossLink: CrossLink, selfPeerId: string, failures: MeshFailureConfig, lifetime: NodeLifetime): BlockLineageAsk =>
	(peerIdStr, blockId, asked) => {
		const unanswered = (): Error => new Error(`lineage question to ${peerIdStr} went unanswered`);
		if (lifetime.stopped) return Promise.reject(unanswered());
		return crossLink(selfPeerId, peerIdStr, 'lineage', async target => {
			if (!target || failures.silentPeers?.has(peerIdStr)) throw unanswered();
			return await serveLineageAnswer(target.storageRepo, blockId, asked);
		});
	};

/**
 * Fold the mesh's operator-facing knobs into the numbers every node runs on, through the SAME
 * resolver a real node's composition root uses (`libp2p-node-base.ts`). Named and exported rather
 * than inlined in `createMesh` so the precedence rule below is assertable without building a mesh.
 *
 * Precedence: an explicit `clusterPolicy` entry wins over the matching legacy top-level field — the
 * entry is the production-shaped one.
 */
export function resolveMeshPolicy(options: MeshOptions): ResolvedClusterPolicy {
	return resolveClusterPolicy({
		clusterSize: options.clusterSize,
		clusterPolicy: {
			...options.clusterPolicy,
			superMajorityThreshold: options.clusterPolicy?.superMajorityThreshold ?? options.superMajorityThreshold,
			allowDownsize: options.clusterPolicy?.allowDownsize ?? options.allowClusterDownsize
			// `allowUnvalidatedSmallCluster` passes through UNTOUCHED and so defaults to `false`, same
			// as `resolveClusterPolicy` — the membership admission gate is ARMED in the harness. A mesh
			// that must transact below the safe floor says so at its own call site:
			//   createMesh(1, { responsibilityK: 1, clusterPolicy: { allowUnvalidatedSmallCluster: true } })
			// No harness-wide re-default: a disarmed gate has to be visible where the test is read.
			// (Solo cohorts never reach the gate anyway — CoordinatorRepo short-circuits peerCount <= 1
			// straight to local storage — so only a genuinely undersized MULTI-peer cohort needs the
			// opt-in.)
		}
	});
}

/** Whether one node INSTANCE is still running. Every outbound call the instance makes checks it, so an
 *  instance {@link Mesh.restart} replaced goes quiet instead of acting alongside the new one. */
interface NodeLifetime {
	stopped: boolean;
}

/** The 32-byte Ed25519 seed for node `index` of a `keySeed` mesh. */
function meshKeySeed(keySeed: number, index: number): Uint8Array {
	const seed = new Uint8Array(32);
	const view = new DataView(seed.buffer);
	view.setUint32(0, keySeed);
	view.setUint32(4, index);
	return seed;
}

/**
 * Creates N interconnected mesh nodes with real components and mock transport.
 * ClusterClient calls route directly to target ClusterMember instances.
 */
export async function createMesh(nodeCount: number, options: MeshOptions): Promise<Mesh> {
	// NOTE: a mesh is never shut down — `Mesh` exposes no disposal seam, so each node's
	// `ClusterMember.dispose()` is never called and its two cleanup intervals tick for the rest of
	// the process. Harmless today: both handles are `.unref()`ed (the process still exits) and the
	// callbacks are no-ops on an idle member, at ~40 `createMesh` sites across db-p2p's suite. If a
	// mesh ever holds something a timer keeps alive — a real socket, a file handle, a fake clock a
	// spec advances — give `Mesh` a `dispose()` that walks the nodes, and make the specs use it.
	const failures: MeshFailureConfig = {};
	// The member side of the wire, which the harness stands in for, logs under this namespace.
	const carriedLog = createLogger('cluster-service');

	// NOTE: one policy for the whole mesh, so every node necessarily agrees on cluster size and
	// thresholds. That is right for repair tests, where disagreement is not the variable. A test
	// that needs nodes to DISAGREE about the cluster (a partition where each side derives its own
	// view — see ticket `mesh-harness-admission-gate`) has to resolve per node instead; it cannot
	// be expressed with a single shared object.
	//
	// Resolved once per mesh rather than per node for a second reason: the resolver's one-line
	// `repair-fault-tolerance` advisory then fires once instead of N times.
	const policy = resolveMeshPolicy(options);

	// Generate key pairs for all nodes
	const keyPairs = await Promise.all(
		Array.from({ length: nodeCount }, async (_, i) => {
			const privateKey = options.keySeed === undefined
				? await generateKeyPair('Ed25519')
				: await generateKeyPairFromSeed('Ed25519', meshKeySeed(options.keySeed, i));
			return { peerId: peerIdFromPrivateKey(privateKey), privateKey };
		})
	);

	const nodes: MeshNode[] = [];
	const crossLink = makeCrossLink(nodes, failures);
	const peerNetwork = new MockPeerNetwork();
	// One real reconcile callback per node, shared between the member's commit-path `reconcileBlock`
	// and the coordinator's read-path `acquireBlockFromCohort` — production shares one instance
	// (`libp2p-node-base.ts`), and a spec must not be able to tell the two paths apart. Built with the
	// member, consumed again by the coordinator, so it is stashed here keyed by peer id rather than
	// widened onto the public `MeshNode` type.
	const reconcileByPeer = new Map<string, ReconcileBlockCallback>();
	/** Consult requests sent, by asker then target peer id — read through {@link Mesh.consultRequests}. */
	const consultCounts = new Map<string, Map<string, number>>();
	const countConsult = (asker: PeerId, target: PeerId): void => {
		if (asker.equals(target)) return;
		let byTarget = consultCounts.get(asker.toString());
		if (!byTarget) consultCounts.set(asker.toString(), byTarget = new Map());
		byTarget.set(target.toString(), (byTarget.get(target.toString()) ?? 0) + 1);
	};
	const consultRequests = (asker: MeshNode, target: MeshNode): number =>
		consultCounts.get(asker.peerId.toString())?.get(target.peerId.toString()) ?? 0;
	/** What outlives a node instance, by peer id: the raw storage it was built over, and its index
	 *  (`validatorFactory` is invoked with it again on restart). */
	const durableByPeer = new Map<string, { rawStorage: IRawStorage; index: number }>();
	/** The CURRENT instance's lifetime, by peer id — flipped to stopped by {@link Mesh.restart}. */
	const lifetimeByPeer = new Map<string, NodeLifetime>();

	// The mesh key network is built BEFORE the members: each member's `deriveExpectedCluster` (the
	// admission gate's view) needs a per-node key network, and constructing it here beats a late-bound
	// slot a closure could fire on before it is filled. Safe because `nodes` is captured by reference
	// and only consulted at call time, after the array is fully populated.
	//
	// `wrapKeyNetwork` is applied HERE, before `makeNodeKeyNetwork` closes over `keyNetwork` below and
	// before any `deriveExpectedCluster` closure is built — every one of them reads the `keyNetwork`
	// binding, so a wrapper assigned to it here is what every node's coordinator, cluster member and the
	// returned `Mesh.keyNetwork` all observe. Reassigning `mesh.keyNetwork` after this function returns
	// only reaches whoever reads that property later (the transactor); it is too late for the rest.
	const sharedKeyNetwork = new MockMeshKeyNetwork(nodes, options.responsibilityK, failures);
	const keyNetwork = options.wrapKeyNetwork ? options.wrapKeyNetwork(sharedKeyNetwork) : sharedKeyNetwork;

	/**
	 * One node's own view of the key network — what `Libp2pKeyPeerNetwork` gives a real node:
	 *  - `findCluster` is the shared cohort, which holds this node only when it is among the block's
	 *    nearest `responsibilityK`, so the node's coordinator judges its own responsibility as a real
	 *    node's does;
	 *  - under a simulated partition (`failures.partitionSides`), a caller inside a side sees only
	 *    its side's members of the cohort — the caller-aware filtering lives here, in the per-node
	 *    wrapper, precisely so `IKeyNetwork` itself needs no "who is asking" parameter. A side holding
	 *    none of the cohort sees an empty view, so a node there is not responsible for the block (and
	 *    the empty-view guard in `cluster-repo.admitMembership` treats such a view as unconfident rather
	 *    than as a reference set).
	 * The SAME instance serves both the member's admission derivation and the node's coordinator, so
	 * the two sides of a node can never see different topologies. It holds no state, so a restarted
	 * node keeps it.
	 */
	const connectionRuns = new MeshConnectionRuns();
	const makeNodeKeyNetwork = (selfPeerId: PeerId): IKeyNetwork => {
		const selfStr = selfPeerId.toString();
		const sideOfSelf = () => failures.partitionSides?.find(s => s.has(selfStr));
		return {
			findCoordinator: (key, opts) => keyNetwork.findCoordinator(key, opts),
			async findCluster(key) {
				const peers = await keyNetwork.findCluster(key);
				const side = sideOfSelf();
				if (side) {
					for (const id of Object.keys(peers)) {
						if (!side.has(id)) delete peers[id];
					}
				}
				return peers;
			},
			// The mesh's analogue of "remembered serving, missing from the view": the members of the
			// unpartitioned cohort that this node's side filter removes, nearest first. `[]` with no
			// partition, as on a real node that has never seen another serving peer go missing.
			async absentCohortMembers(key) {
				const side = sideOfSelf();
				if (!side) return [];
				const peers = await keyNetwork.findCluster(key);
				return Object.keys(peers).filter(id => id !== selfStr && !side.has(id));
			},
			// Every mesh node serves, so the cohort is the whole network exactly when it holds every node.
			// A member is connected unless this node's partition side leaves it out.
			async connectedCohort(key): Promise<ConnectedCohort | undefined> {
				if (failures.findClusterFails) return undefined;
				const cohort = Object.keys(await keyNetwork.findCluster(key));
				if (!cohort.includes(selfStr) || cohort.length < nodes.length) return undefined;
				const side = sideOfSelf();
				const runs: Record<string, number> = {};
				let connected = true;
				// Every member is read, so a separation from any of them ends its run even when another
				// already makes the answer `undefined`.
				for (const id of cohort.filter(id => id !== selfStr)) {
					const run = connectionRuns.observe(selfStr, id, side !== undefined && !side.has(id));
					if (run === undefined) connected = false;
					else runs[id] = run;
				}
				return connected ? { members: [...cohort].sort(), runs } : undefined;
			}
		};
	};

	/**
	 * Build `meshNode`'s storage repo and cluster member over its durable raw storage, assigning both
	 * onto the node. Run once per node at assembly, and again by {@link Mesh.restart}.
	 */
	const buildMember = (meshNode: MeshNode, lifetime: NodeLifetime): void => {
		const { peerId, privateKey } = meshNode;
		const { rawStorage, index } = durableByPeer.get(peerId.toString())!;
		// A fresh run per build: a restart stands for a new process, whose pending records the old run
		// stamped (`MessageOptions.localWriter`) are abandoned (`StorageRepo.runId`).
		const storageRepo = new StorageRepo(rawStorage, {
			runId: mintRunId(),
			...(options.changeHoldMs === undefined ? {} : { changeHoldMs: options.changeHoldMs }),
			...(options.pendLeaseMs === undefined ? {} : { pendLeaseMs: options.pendLeaseMs }),
			...(options.now === undefined ? {} : { now: options.now })
		});

		// Active reconciliation: when a member commits a block it never pended (cohort drift), or a
		// reader holds a corroborated revision it cannot promote locally, pull the committed revision
		// from the cohort — through the PRODUCTION quorum rules (`createReconcileBlock`): a quorum of
		// distinct peers must agree on the target `(rev, actionId)` AND on the block content, or the
		// pass declines, persisting nothing. `reputation` is omitted — no reputation subsystem in the
		// harness.
		const fetchArchive = makeFetchArchive(crossLink, peerId.toString(), failures);
		const reconcileBlock = createReconcileBlock({
			selfPeerId: peerId.toString(),
			// A stopped instance fetches nothing — the production fetch swallows a failed dial into
			// the same `undefined`.
			fetchArchive: async (peerIdStr, blockId) => lifetime.stopped ? undefined : await fetchArchive(peerIdStr, blockId),
			// Production shape: a proof reconcile verified against the agreed bytes is persisted so
			// the repaired replica serves it onward.
			saveReplicatedBlock: (blockId, block, source, verifiedProof) =>
				storageRepo.saveReplicatedBlock(blockId, block, source, verifiedProof),
			simpleMajorityThreshold: policy.simpleMajorityThreshold,
			superMajorityThreshold: policy.superMajorityThreshold,
			repairCorroborationClusterSize: policy.repairCorroborationClusterSize,
			// Production shape: a successful restore reports the corroborating peers as holders.
			onBlockHolders: options.onBlockHolders && ((holders) => options.onBlockHolders!(meshNode, holders)),
			askLineage: makeAskLineage(crossLink, peerId.toString(), failures, lifetime)
		});
		reconcileByPeer.set(peerId.toString(), reconcileBlock);

		const nodeKeyNetwork = meshNode.keyNetwork;

		// Member-side cluster derivation for the membership admission gate — the production shape
		// (`libp2p-node-base.deriveExpectedCluster`): the SAME per-node key network the coordinator
		// selects its cohort from, plus a network-size confidence. A responsible member is in its own
		// cohort, so its view is never empty; `meshConfidence` is the FRET stand-in (default 1, i.e.
		// confident — a partition spec collapses it per side).
		const deriveExpectedCluster: DeriveExpectedClusterCallback = options.deriveExpectedCluster
			? (blockId) => options.deriveExpectedCluster!(meshNode, blockId)
			: async (blockId) => ({
				peers: await nodeKeyNetwork.findCluster(routingKeyForBlock(blockId)) ?? {},
				confidence: options.meshConfidence?.(meshNode) ?? 1
			});

		meshNode.storageRepo = storageRepo;
		meshNode.clusterMember = clusterMember({
			storageRepo,
			peerNetwork,
			peerId,
			privateKey,
			consensusConfig: policy,
			reconcileBlock,
			deriveExpectedCluster,
			// Absent by default: `undefined` here is identical to omitting the field, and
			// `validatePendOperations` then skips the validation step entirely.
			validator: options.validatorFactory?.(index, peerId),
			onBlockHolders: options.onBlockHolders && ((holders) => options.onBlockHolders!(meshNode, holders)),
			// Production shape (`libp2p-node-base`): the member's consensus applies stamp its own node's
			// read-repair window. Read at call time, so it reaches the coordinator built after this member,
			// and after a restart the rebuilt one.
			onCohortCommitApplied: (applied) => meshNode.coordinatorRepo.noteCohortCommitApplied(applied),
			durabilityWindowFor: options.durabilityWindowFor
		});
	};

	// Cluster traffic from one node to another, resolved per call: a delivery always reaches the target's
	// CURRENT member, so a restarted node answers with its new instance.
	const createClusterClient = (sender: PeerId, targetPeerId: PeerId): ICluster => {
		const senderStr = sender.toString();
		const targetStr = targetPeerId.toString();
		/** One delivery over the link. `deliver` runs at the target, and reads its member only once `reach` has
		 *  let the delivery in: a spec may restart the target while its hook holds one. */
		const send = <T>(deliver: (target: MeshNode) => Promise<T>): Promise<T> =>
			crossLink(senderStr, targetStr, 'cluster', target => target
				? deliver(target)
				: Promise.reject(new Error(`Unknown peer: ${targetStr}`)));
		// Awaits the spec's hook, so a delivery it holds arrives when it says and not before.
		const reach = async (record: ClusterRecord, carried: readonly ClusterRecord[]): Promise<void> => {
			await failures.onClusterDelivery?.(targetStr, record, carried);
			if (failures.failingPeers?.has(targetStr)) {
				throw new Error(`Peer ${targetStr} is unreachable`);
			}
		};
		const carryUnaware = (): boolean => failures.carryUnawarePeers?.has(targetStr) === true;
		/** The member's answer, without its `acceptsCarried` stamp when it plays an older build. */
		const answerFrom = async (target: MeshNode, record: ClusterRecord): Promise<ClusterRecord> => {
			const answer = await target.clusterMember.update(record);
			const own = answer.applyOutcomes?.[targetStr];
			if (!carryUnaware() || own === undefined) return answer;
			const { acceptsCarried: _stamp, ...unstamped } = own;
			return { ...answer, applyOutcomes: { ...answer.applyOutcomes, [targetStr]: unstamped } };
		};
		return {
			update(record: ClusterRecord): Promise<ClusterRecord> {
				return send(async target => {
					await reach(record, []);
					return await answerFrom(target, record);
				});
			},
			// The member side runs the SAME loop `ClusterService` does, so carried records are applied
			// ahead of the request's own record here exactly as over the wire. Mesh nodes are always
			// members of the records they are sent and learn no addresses, so the loop's address and
			// redirect steps have nothing to do. An older build ignores the carried records, which then
			// read as not delivered.
			updateCarrying(record: ClusterRecord, carried: readonly ClusterRecord[]): Promise<{ answer: ClusterRecord; carried: CarriedOutcome[] }> {
				return send(async target => {
					await reach(record, carried);
					const arriving = carryUnaware() ? [] : carried.filter(owed => failures.dropCarried?.(targetStr, owed) !== true);
					const outcomes = await applyCarriedRecords(arriving, { cluster: target.clusterMember, selfId: targetStr, log: carriedLog });
					return { answer: await answerFrom(target, record), carried: readCarriedOutcomes(carried, outcomes) };
				});
			}
		};
	};

	/**
	 * Build `node`'s coordinator over its (already built) storage repo and member. It reaches the other
	 * nodes only at call time, never at construction. Run once per node at assembly, and again by
	 * {@link Mesh.restart}.
	 */
	const buildCoordinator = (node: MeshNode, lifetime: NodeLifetime): void => {
		const stoppedError = (): Error => new Error(`${node.peerId.toString()} was restarted; this instance is stopped`);
		// Per-node callback: reports the queried peer's latest revision, and NOTHING else. It used to
		// also write the peer's block into local storage ("simulate data sync"), which made every
		// read-repair assertion on this harness observe a convergence the production callback does not
		// provide — masking exactly the defect that ticket `read-repair-cannot-transfer-block-content`
		// existed to expose. Transfer now happens where it does in production: through
		// `acquireBlockFromCohort` below, gated on a corroborated revision.
		/**
		 * One consult request to `peerId`: refused when this node was restarted, else counted and sent, and
		 * refused at the far end when the peer is silent. Silence REJECTS, mirroring what a dial failure does
		 * to the production callbacks — the coordinator must count it as "did not answer", never as an absent
		 * claim (a resolved `undefined` remains the peer answering "I hold nothing").
		 */
		const consult = <T>(peerId: PeerId, answer: (target: MeshNode | undefined) => Promise<T>): Promise<T> => {
			if (lifetime.stopped) return Promise.reject(stoppedError());
			countConsult(node.peerId, peerId);
			const peerIdStr = peerId.toString();
			return crossLink(node.peerId.toString(), peerIdStr, 'consult', target => failures.silentPeers?.has(peerIdStr)
				? Promise.reject(new Error(`Peer ${peerIdStr} is silent`))
				: answer(target));
		};
		// Each answer is projected by the SAME function production's callbacks use (`claimFromConsultAnswer`):
		// the claim, its proof, and the archive the acquisition then reuses.
		const clusterLatestCallback: ClusterLatestCallback = (peerId: PeerId, blockId: BlockId, context?, held?): Promise<ClusterLatestAnswer | undefined> =>
			consult(peerId, async target =>
				target ? claimFromConsultAnswer(await consultAnswerOf(target, blockId, context, held)) : undefined);
		// Serves each block as a real peer's sync service serves a batched consult, content budget included.
		const clusterLatestBatchCallback: ClusterLatestBatchCallback = (peerId, asks) => consult(peerId, async target => {
			const served: Array<[BlockId, SyncBlockAnswer]> = [];
			// Each question carries its own read's context: one request can gather the background consults of several reads.
			for (const { blockId, held, context } of asks) {
				served.push([blockId, target ? await consultAnswerOf(target, blockId, context, held) : {}]);
			}
			const fitted = fitConsultContent(served, CONSULT_RESPONSE_CONTENT_BUDGET_BYTES);
			return { answers: new Map(fitted.map(([blockId, answer]) => [blockId, claimFromConsultAnswer(answer)])) };
		});
		// The node's own (partition-aware) key-network view — the SAME instance the member's admission
		// derivation reads, matching real Libp2pKeyPeerNetwork behavior.
		const nodeKeyNetwork = node.keyNetwork;
		const factory = coordinatorRepo(
			nodeKeyNetwork,
			// A stopped instance's cluster traffic fails at send — checked per delivery rather than when
			// the client is made, because `ClusterCoordinator` also sends from a commit-retry timer that
			// can fire long after a restart.
			(targetPeerId: PeerId): ICluster => {
				const client = createClusterClient(node.peerId, targetPeerId);
				return {
					async update(record: ClusterRecord): Promise<ClusterRecord> {
						if (lifetime.stopped) throw stoppedError();
						return await client.update(record);
					},
					async updateCarrying(record: ClusterRecord, carried: readonly ClusterRecord[]) {
						if (lifetime.stopped) throw stoppedError();
						return await client.updateCarrying!(record, carried);
					}
				};
			},
			// The SAME resolved policy the member was built from, spread the way `libp2p-node-base`
			// spreads it into its coordinator factory — carrying `repairCorroborationClusterSize` (the
			// repair floor's yardstick, DEFAULT_CLUSTER_SIZE when the mesh declared nothing), the
			// production `minAbsoluteClusterSize` (2, not the coordinator's own fallback of 3), and the
			// `allowUnvalidatedSmallCluster` gate — ARMED (false) unless the mesh opted out at its call
			// site.
			{ ...policy, ...options.coordinatorConfig },
			undefined,
			options.reputationFor?.(node)
		);
		node.coordinatorRepo = factory({
			storageRepo: node.storageRepo,
			localCluster: node.clusterMember,
			localPeerId: node.peerId,
			clusterLatestCallback,
			clusterLatestBatchCallback,
			// The read path's transfer mechanism — the SAME instance the member uses on the commit
			// path, mirroring how `libp2p-node-base` shares one `reconcileBlock` between both.
			acquireBlockFromCohort: reconcileByPeer.get(node.peerId.toString())!,
			blockLineageCallback: makeAskLineage(crossLink, node.peerId.toString(), failures, lifetime),
			onBlockHolders: options.onBlockHolders && ((holders) => options.onBlockHolders!(node, holders)),
			durabilityWindowFor: options.durabilityWindowFor
		});
	};

	// Phase 1: storage + cluster members, in key-pair order (the order `validatorFactory` indexes by).
	for (const [index, { peerId, privateKey }] of keyPairs.entries()) {
		const peerIdStr = peerId.toString();
		durableByPeer.set(peerIdStr, {
			rawStorage: options.rawStorageFactory ? options.rawStorageFactory(index) : new MemoryRawStorage(),
			index
		});
		const lifetime: NodeLifetime = { stopped: false };
		lifetimeByPeer.set(peerIdStr, lifetime);

		// The node object exists before its member so the admission derivation can hand the finished
		// MeshNode to spec-supplied callbacks; `storageRepo`/`clusterMember` are assigned by
		// `buildMember` just below and `coordinatorRepo` in phase 2, and those closures only run at
		// vote time, long after all three are in place.
		const meshNode: MeshNode = {
			peerId,
			privateKey,
			keyNetwork: makeNodeKeyNetwork(peerId),
			storageRepo: undefined as any,
			clusterMember: undefined as any,
			coordinatorRepo: undefined as any
		};
		buildMember(meshNode, lifetime);
		nodes.push(meshNode);
	}

	// Phase 2: coordinator repos, once every member exists.
	for (const node of nodes) {
		buildCoordinator(node, lifetimeByPeer.get(node.peerId.toString())!);
	}

	const restart = (node: MeshNode, restartOptions: { rawStorage?: IRawStorage } = {}): void => {
		const peerIdStr = node.peerId.toString();
		if (!nodes.includes(node)) {
			throw new Error(`restart: ${peerIdStr} is not a node of this mesh`);
		}
		if (restartOptions.rawStorage !== undefined) {
			durableByPeer.set(peerIdStr, { ...durableByPeer.get(peerIdStr)!, rawStorage: restartOptions.rawStorage });
		}
		// NOTE: this severs the old instance's traffic to OTHER nodes, not its in-process path to its own
		// member and storage repo, which still write the shared raw storage if called. After a restart
		// between transactions only one thing could reach it: a scheduled commit retry aimed at the
		// coordinator's OWN member, which exists only when that member threw while applying the broadcast —
		// a local fault no spec injects today. If a spec ever does, or restarts a node MID-transaction,
		// sever the old coordinator's local member too.
		lifetimeByPeer.get(peerIdStr)!.stopped = true;
		// A relaunched process holds none of the old one's connections.
		connectionRuns.breakAll(peerIdStr);
		node.clusterMember.dispose();
		const lifetime: NodeLifetime = { stopped: false };
		lifetimeByPeer.set(peerIdStr, lifetime);
		buildMember(node, lifetime);
		buildCoordinator(node, lifetime);
	};

	const reconnect = (node: MeshNode): void => {
		if (!nodes.includes(node)) {
			throw new Error(`reconnect: ${node.peerId.toString()} is not a node of this mesh`);
		}
		connectionRuns.breakAll(node.peerId.toString());
	};

	return { nodes, failures, keyNetwork, restart, reconnect, consultRequests };
}

/**
 * The nodes the key network keeps OUT of `blockId`'s cohort — peers that receive none of the
 * block's cluster traffic, and so hold none of its content until something repairs them.
 *
 * Unless the mesh is seeded (`keySeed`), peer ids are generated fresh per mesh, so which node is
 * responsible for a given block is random from run to run: in a 3-node `responsibilityK: 1` mesh,
 * `nodes[1]` is the block's sole responsible peer about a third of the time, and then it receives the
 * writer's commit directly. A test that needs a genuinely non-responsible node has to ask the routing
 * layer rather than assume an index.
 */
export async function nonResponsibleNodes(mesh: Mesh, blockId: string): Promise<MeshNode[]> {
	const cohort = await mesh.keyNetwork.findCluster(routingKeyForBlock(blockId));
	return mesh.nodes.filter(node => !(node.peerId.toString() in cohort));
}

/**
 * The nodes the key network places in `blockId`'s cohort, nearest first — the complement of
 * {@link nonResponsibleNodes}. A node outside this list refuses a write for the block through its own
 * coordinator (`CoordinatorRepo` checks responsibility), so a spec that writes through one node's
 * coordinator directly picks that node from here rather than by index.
 */
export async function responsibleNodes(mesh: Mesh, blockId: string): Promise<MeshNode[]> {
	const cohort = Object.keys(await mesh.keyNetwork.findCluster(routingKeyForBlock(blockId)));
	return cohort.map(id => mesh.nodes.find(node => node.peerId.toString() === id)!);
}

export interface NodeWithBlocks {
	node: MeshNode;
	blockIds: BlockId[];
}

/**
 * A node, and `count` ids of the form `${prefix}-${i}` whose cohort includes it — for a spec that needs
 * several blocks one node is responsible for (a multi-block pend through that node's coordinator, or
 * sequential writes it coordinates alone). In a `responsibilityK: 1` mesh these are blocks the node is
 * the SOLE responsible peer for.
 *
 * The node is chosen from the ring, not by index: peer ids are random per mesh, so the arc a fixed node
 * owns can be too small for any of a bounded run of ids to land in. This returns the first node to
 * accumulate `count` ids, skipping `exclude` (for a spec that needs two distinct nodes). It throws after
 * `maxCandidates` ids when no node got there, rather than returning fewer ids than asked for.
 *
 * With no `exclude` that throw is out of reach for any plausible `count`: every candidate lands in some
 * eligible node's cohort, so the busiest node owns at least `maxCandidates / nodes` of them. It becomes
 * reachable only when `exclude` leaves behind nodes whose arcs are collectively vanishing.
 */
export async function nodeWithBlocksInCohort(
	mesh: Mesh,
	count: number,
	prefix: string,
	options: { exclude?: readonly MeshNode[]; maxCandidates?: number } = {}
): Promise<NodeWithBlocks> {
	const { exclude = [], maxCandidates = 10_000 } = options;
	const eligible = new Map(mesh.nodes.filter(n => !exclude.includes(n)).map(n => [n.peerId.toString(), n]));
	// Both of these ask for something no ring can answer, and the scan below would spend every candidate
	// discovering that before failing with a count rather than a cause.
	if (count < 1) throw new Error(`nodeWithBlocksInCohort: count must be at least 1, got ${count}`);
	if (eligible.size === 0) throw new Error(`nodeWithBlocksInCohort: every one of the mesh's ${mesh.nodes.length} nodes is excluded`);
	const idsByNode = new Map<string, BlockId[]>();
	for (let i = 0; i < maxCandidates; i++) {
		const id = `${prefix}-${i}` as BlockId;
		for (const peerId of Object.keys(await mesh.keyNetwork.findCluster(routingKeyForBlock(id)))) {
			const node = eligible.get(peerId);
			if (!node) continue;
			const ids = idsByNode.get(peerId) ?? [];
			ids.push(id);
			idsByNode.set(peerId, ids);
			if (ids.length === count) return { node, blockIds: ids };
		}
	}
	const best = Math.max(0, ...[...idsByNode.values()].map(ids => ids.length));
	throw new Error(`nodeWithBlocksInCohort: no node is in the cohort of ${count} ids with prefix ${prefix} within ${maxCandidates} candidates (best had ${best})`);
}

export interface BuildTransactorOptions {
	timeoutMs?: number;
	abortOrCancelTimeoutMs?: number;
	/**
	 * Wraps each node's repo before the transactor sees it, so a test can inject a transport-shaped
	 * failure into one RPC (a dropped sweep commit, a refused pend) and leave every other call — and
	 * therefore all of the production code after the injection — untouched.
	 */
	wrapRepo?: (repo: IRepo, node: MeshNode) => IRepo;
	/**
	 * Give each node's transactor its node's `storageRepo` as `localChangeNotifier`, as production gives
	 * it `node.blockChangeNotifier`, so a subscription through the transactor
	 * (`NetworkTransactor.onCollectionChange`) hears the commits that node's storage applies. Off by
	 * default: the subscription is then an inert no-op, as it always was here. Only meaningful with
	 * `buildNetworkTransactors`; a transactor that runs on no node has no storage to listen to.
	 */
	notifyLocalChanges?: boolean;
	/**
	 * A node's transactor answers a READ's `findCoordinator` (`intent: 'read'`) with its own node
	 * whenever that node is in the key's cohort and not excluded, deferring to the mesh key network
	 * otherwise — what `selfReadVerdict` does on a real node, so a spec can see what a machine reads
	 * from its OWN replica. Off by default: reads then route by ring proximity, and a spec that relies
	 * on a read reaching a particular remote coordinator keeps doing so. Only meaningful with
	 * `buildNetworkTransactors`.
	 */
	selfFirstReads?: boolean;
}

/**
 * Builds a NetworkTransactor over a mesh. All nodes share the same mock
 * infrastructure so a single transactor routes to every peer via `getRepo`.
 * It runs on no node (no `localPeerId`), so a coverage tie between cohort
 * members goes to the nearest — a client-only writer's shape.
 * Suitable for solo-mesh tests; for multi-node tests prefer
 * `buildNetworkTransactors` to label "which node is driving".
 */
export const buildNetworkTransactor = (mesh: Mesh, options: BuildTransactorOptions = {}): ITransactor =>
	meshTransactor(mesh, options, undefined);

/**
 * Builds one NetworkTransactor per mesh node, keyed by peer-id string. Each
 * transactor shares the mesh's key network and peer→repo map, and runs on its
 * node the way a production node's transactor does (`localPeerId`): when that
 * node is in a block's cohort and ties another member on coverage, it
 * coordinates the write itself. Reads and retries still route by proximity.
 *
 * NOTE: production differs for reads by default — a node in a block's cohort answers its own reads
 * from its own replica whenever its self-coordination guard allows (`selfReadVerdict` in
 * `Libp2pKeyPeerNetwork`), while a mesh transactor routes reads by ring proximity, so most mesh specs
 * exercise the remote-coordinator read path for keys whose nearest node is another member. A spec
 * that needs a node to read its own replica opts in with `selfFirstReads`; it is not the default
 * because specs that rely on a read reaching a particular coordinator would move. The real-socket
 * `routing-key-convention-divergence.integration.spec.ts` exercises production's own path.
 */
export const buildNetworkTransactors = (mesh: Mesh, options: BuildTransactorOptions = {}): Map<string, ITransactor> => {
	const transactors = new Map<string, ITransactor>();
	for (const node of mesh.nodes) {
		transactors.set(node.peerId.toString(), meshTransactor(mesh, options, node));
	}
	return transactors;
};

function meshTransactor(mesh: Mesh, options: BuildTransactorOptions, localNode: MeshNode | undefined): ITransactor {
	const repoByPeer = new Map<string, IRepo>();
	const crossLink = makeCrossLink(mesh.nodes, mesh.failures);
	for (const node of mesh.nodes) {
		repoByPeer.set(node.peerId.toString(), repoAsReachedBy(node, localNode, crossLink, options.wrapRepo));
	}
	return new NetworkTransactor({
		timeoutMs: options.timeoutMs ?? 5_000,
		abortOrCancelTimeoutMs: options.abortOrCancelTimeoutMs ?? 5_000,
		// NOTE: every transactor, `localNode`'s included, reads the unpartitioned shared view, not `localNode.keyNetwork`;
		// no spec drives `partitionSides` through a node's transactor today. If one does, pass the node's own view.
		keyNetwork: options.selfFirstReads && localNode ? selfFirstReadKeyNetwork(mesh.keyNetwork, localNode) : mesh.keyNetwork,
		getRepo: (peerId: DbPeerId) => {
			const repo = repoByPeer.get(peerId.toString());
			if (!repo) throw new Error(`Unknown peer ${peerId.toString()}`);
			return repo;
		},
		localPeerId: localNode?.peerId,
		// Resolved per call rather than bound to the repo instance: `Mesh.restart` gives a node a new one.
		...(options.notifyLocalChanges && localNode ? { localChangeNotifier: changeNotifierOf(localNode) } : {})
	});
}

/** `node`'s storage as an `IBlockChangeNotifier`, read at subscribe time so a restarted node's new repo is the one listened to. */
function changeNotifierOf(node: MeshNode): IBlockChangeNotifier {
	return { onCollectionChange: (collectionId, listener) => node.storageRepo.onCollectionChange(collectionId, listener) };
}

/**
 * `shared` with reads answered by `self` whenever `self` is in the key's cohort and not excluded — the
 * mesh stand-in for `selfReadVerdict` (see `BuildTransactorOptions.selfFirstReads`). Writes, and reads
 * that excluded `self` or whose cohort leaves it out, go to `shared` unchanged.
 */
function selfFirstReadKeyNetwork(shared: IKeyNetwork, self: MeshNode): IKeyNetwork {
	const selfStr = self.peerId.toString();
	return {
		async findCoordinator(key, options) {
			const excluded = options?.excludedPeers?.some(peer => peer.toString() === selfStr) ?? false;
			if (options?.intent === 'read' && !excluded && selfStr in await shared.findCluster(key)) {
				return self.peerId;
			}
			return await shared.findCoordinator(key, options);
		},
		findCluster: key => shared.findCluster(key)
	};
}

/**
 * `target`'s repo as the transactor running on `reader` reaches it, with the layers production puts
 * between the two: the reader states what it holds on every read it sends to another machine
 * (`stateHoldingsOnReads`, as the plugin's `getRepo` does), then the transport (the simulated link, and
 * `wrapRepo`, where a spec injects its faults), then the receiving service binding the read to the peer it arrived from
 * (`RepoService` passing the connection's peer as `asker`). A transactor that runs on no node, and a node
 * reaching itself, get neither end, as in production.
 */
function repoAsReachedBy(target: MeshNode, reader: MeshNode | undefined, crossLink: CrossLink, wrapRepo: BuildTransactorOptions['wrapRepo']): IRepo {
	const coordinator = currentCoordinatorOf(target);
	if (!reader || reader === target) return wrapRepo ? wrapRepo(coordinator, target) : coordinator;
	const readerStr = reader.peerId.toString();
	const targetStr = target.peerId.toString();
	const received = arrivingFrom(coordinator, readerStr);
	const sent = overLink(wrapRepo ? wrapRepo(received, target) : received, send => crossLink(readerStr, targetStr, 'repo', send));
	// The reader's store is looked up per read: `Mesh.restart` gives a node a new one.
	return stateHoldingsOnReads(sent, { heldRevisions: blockIds => reader.storageRepo.heldRevisions(blockIds) });
}

/**
 * `node`'s coordinator as an `IRepo`, resolved on every call rather than bound to the instance:
 * `Mesh.restart` gives the node a new coordinator, and a transactor built before the restart has to
 * reach the new one — the old instance is inert, and its storage repo is the old store's.
 */
function currentCoordinatorOf(node: MeshNode): IRepo {
	const current = (): IRepo => node.coordinatorRepo as unknown as IRepo;
	return {
		get: (blockGets, options) => current().get(blockGets, options),
		pend: (request, options) => current().pend(request, options),
		cancel: (actionRef, options) => current().cancel(actionRef, options),
		commit: (request, options) => current().commit(request, options),
		pendMany: (requests, options) => current().pendMany!(requests, options),
		commitMany: (requests, options) => current().commitMany!(requests, options)
	};
}

/** `repo` with every call to it sent through `cross`. */
function overLink(repo: IRepo, cross: <T>(send: () => Promise<T>) => Promise<T>): IRepo {
	const { pendMany, commitMany } = forwardedBatchMethods(repo);
	return {
		get: (blockGets, options) => cross(() => repo.get(blockGets, options)),
		pend: (request, options) => cross(() => repo.pend(request, options)),
		cancel: (actionRef, options) => cross(() => repo.cancel(actionRef, options)),
		commit: (request, options) => cross(() => repo.commit(request, options)),
		...(pendMany ? { pendMany: (requests, options) => cross(() => pendMany(requests, options)) } : {}),
		...(commitMany ? { commitMany: (requests, options) => cross(() => commitMany(requests, options)) } : {})
	};
}

/** `repo` as `RepoService` hands it a read that arrived over a connection from `asker`. */
function arrivingFrom(repo: IRepo, asker: string): IRepo {
	return {
		get: (blockGets, options) => repo.get(blockGets, { ...options, asker }),
		pend: (request, options) => repo.pend(request, options),
		cancel: (actionRef, options) => repo.cancel(actionRef, options),
		commit: (request, options) => repo.commit(request, options),
		...forwardedBatchMethods(repo)
	};
}
