import { peerIdFromString } from "@libp2p/peer-id";
import type { ActionId, ClusterRecord, IKeyNetwork, RepoMessage, BlockId, ClusterPeers, MessageOptions, ClusterConsensusConfig, ICluster, PendResult, CommitResult, WriteFailure, CarriedOutcome, MemberApplyOutcome, TransactionInvalidity, ValidityRefusal } from "@optimystic/db-core";
import { CURRENT_MEMBERSHIP_VERSION, CohortOutOfSpaceError, LruMap, MaxCarriedRecords, PromiseShortfallError, TransactionExpiredError, computeClusterMessageHash, membershipDigest, routingKeyForBlock } from "@optimystic/db-core";
import { Pending } from "@optimystic/db-core";
import type { PeerId } from "@libp2p/interface";
import { createLogger, verbose } from '../logger.js'
import type { ClusterLogPeerOutcome } from './types.js'
import type { FretService } from "p2p-fret";
import type { IPeerReputation } from "../reputation/types.js";
import { PenaltyReason } from "../reputation/types.js";
import type { ITransactionStateStore } from "../cluster/i-transaction-state-store.js";
import { ResponsibilityRefusalError } from "./responsibility.js";
import { unrefTimer } from "../unref-timer.js";
import { LatePendRefusals, conflictPendRefusalOf } from "./late-pend-refusals.js";
import {
	awaitDecision, broadcastDecided, collectApplyOutcomes, commitRoundDecided, commitsSignedOverRecordPromises, holdsRecord,
	promiseRoundDecided, type DecidedRound, type LocalHolding, type MemberDelivery, type RoundDecided
} from "./round-decision.js";

const log = createLogger('cluster')

/**
 * Default for {@link ClusterConsensusConfig.pendDeliveryDeferralMs}. The commit that follows a pend comes
 * within milliseconds when the writer runs on the coordinating node, and within one writer-to-coordinator
 * round trip otherwise; a deferral that runs out first costs only the standalone delivery it replaced.
 */
export const DEFAULT_PEND_DELIVERY_DEFERRAL_MS = 2000;

/** The round a straggler was left behind by: the promise round, the commit round, or the consensus broadcast. */
type RoundPhase = 'promise' | 'commit' | 'broadcast';

/** A straggler's answer that arrived while the rounds were still running, waiting for the step that arms the retry. */
interface LateAnswer {
	phase: RoundPhase;
	delivery: MemberDelivery;
}

/** Fold collected outcomes into a record in place, later report winning per peer. No-op for `undefined`. */
function mergeApplyOutcomes(record: ClusterRecord, collected: ClusterRecord['applyOutcomes']): void {
	if (collected === undefined) return;
	record.applyOutcomes = { ...record.applyOutcomes, ...collected };
}

/** The action ids of a message's pend operations. */
function pendActionIdsOf(message: RepoMessage): ActionId[] {
	return message.operations.flatMap(op => 'pend' in op ? [op.pend.actionId] : []);
}

/** Whether every operation of `message` is a pend its writer marked the action's only reservation (`PendRequest.soleReservation`). */
function soleReservationsOnly(message: RepoMessage): boolean {
	return message.operations.length > 0 && message.operations.every(op => 'pend' in op && op.pend.soleReservation === true);
}

/** The action ids a message commits or cancels — the operations that settle a pend. */
function settledActionIdsOf(message: RepoMessage): ActionId[] {
	return message.operations.flatMap(op =>
		'commit' in op ? [op.commit.actionId] : 'cancel' in op ? [op.cancel.actionRef.actionId] : []);
}

/**
 * The only way a commit signature enters `record.commits`: each answering member's OWN entry, keyed by
 * the peer asked (as {@link collectApplyOutcomes} takes reports), and only when its answer's promise map
 * equals `record.promises` exactly — same peers, same signatures. A commit signature covers
 * `computeClusterCommitHash(messageHash, message, promises, membershipDigest)`, so one signed over any
 * other map fails every member's check and gets its signer penalized for `InvalidSignature`. A member on
 * an older build adds its own late promise to a decided record and signs over that; its commit is dropped
 * here, and it stays owed the record like any member that did not commit.
 */
function keepCommitsSignedOverRecordPromises(
	record: ClusterRecord,
	answers: ReadonlyArray<{ peerId: string; response?: ClusterRecord | null }>,
	round: string
): void {
	const { kept, dropped } = commitsSignedOverRecordPromises(record, answers);
	if (Object.keys(kept).length > 0) {
		record.commits = { ...record.commits, ...kept };
	}
	if (dropped.length > 0) {
		log('cluster-tx:commit-over-other-promise-map', { messageHash: record.messageHash, round, dropped });
	}
}

/**
 * The members of `deliveries` that still need the consensus record: one whose delivery failed, one
 * whose response does not report having run the consensus apply (`MemberApplyOutcome.executed`,
 * which a member on an older build never sets), and one that reports a refused commit —
 * sending it the record again gives a behind member another reconcile once the coordinating member
 * holds the revision (`ClusterMember.handleAlreadyExecuted`). Each member is judged by its own entry
 * in its own response, as {@link collectApplyOutcomes} takes it.
 */
function membersAwaitingConsensus(deliveries: readonly MemberDelivery[]): string[] {
	return deliveries
		.filter(({ peerId, response }) => {
			const own = response?.applyOutcomes?.[peerId];
			return own?.executed !== true || own.commit?.success === false;
		})
		.map(({ peerId }) => peerId);
}

/**
 * Whether a straggler's answer leaves it owed nothing: a broadcast answer, since the broadcast delivered
 * this node's member first (the reasoning `ClusterCoordinator.settleOwedDelivery` records), and any other
 * answer reporting it applied without a refused commit.
 */
function settlesStraggler(phase: RoundPhase, delivery: MemberDelivery): boolean {
	return delivery.success && (phase === 'broadcast' || membersAwaitingConsensus([delivery]).length === 0);
}

/**
 * Consensus refused a transaction: enough members voted reject that super-majority became
 * impossible. A typed error (rather than a bare `Error`) so the repo layer above can distinguish
 * "the cluster voted this down" from transport/availability failures WITHOUT string-matching the
 * rejection reasons — those are free-form text that is part of each member's signed vote payload
 * (see cluster-repo's `computeSigningPayload`), so their wording must never become control flow.
 * `CoordinatorRepo.pend` uses this to decide whether a rejection is a retryable stale-revision
 * loss (confirmed against local storage), a validity rejection it returns to the writer as final
 * ({@link validity}), or a fault it cannot classify and rethrows.
 */
export class ValidatorRejectionError extends Error {
	constructor(
		message: string,
		/** Per-peer reject reasons, verbatim from the vote signatures (free-form, wire-visible). */
		readonly rejectReasons: Record<string, string>,
		/** Present only when the votes classify the rejection as a judgement of the transaction itself
		 *  ({@link validityRejectionOf}); absent means "not known to be final", never "not invalid". */
		readonly validity?: TransactionInvalidity
	) {
		super(message);
		this.name = 'ValidatorRejectionError';
	}
}

type PromiseVote = ClusterRecord['promises'][string];

/** The clock a vote signed as an expiry vote, or `undefined` when it is not one. Typed as a number, but
 *  it arrived off the wire, and the coordinator does not verify votes. */
function expiryClockOf(sig: PromiseVote): number | undefined {
	return sig.type === 'reject' && typeof sig.expiredAt === 'number' && Number.isFinite(sig.expiredAt) ? sig.expiredAt : undefined;
}

/** The refusal a vote signed as a validity vote, or `undefined` when it is not one. Typed, but it arrived
 *  off the wire, and the coordinator does not verify votes: a marker that is not an object is no marker. */
function validityRefusalOf(peerId: string, sig: PromiseVote): ValidityRefusal | undefined {
	if (sig.type !== 'reject' || typeof sig.validity !== 'object' || sig.validity === null) {
		return undefined;
	}
	const { computedHash } = sig.validity;
	return {
		peerId,
		...(sig.rejectReason === undefined ? {} : { reason: sig.rejectReason }),
		...(typeof computedHash === 'string' ? { computedHash } : {}),
	};
}

/**
 * The structured expiry claim of every reject in `promises`, keyed by peer: `undefined` unless there is
 * at least one reject and each one is an expiry vote. A mix stays a plain validator rejection — some
 * member judged the content, and that verdict must not be reported as a clock problem.
 */
function expiryRejectionClocks(promises: ClusterRecord['promises']): Record<string, number> | undefined {
	const rejects = Object.entries(promises).filter(([, sig]) => sig.type === 'reject');
	const clocks: Record<string, number> = {};
	for (const [peerId, sig] of rejects) {
		const clock = expiryClockOf(sig);
		if (clock === undefined) {
			return undefined;
		}
		clocks[peerId] = clock;
	}
	return rejects.length > 0 ? clocks : undefined;
}

/**
 * The validity class of a rejected record, from its promise votes: `undefined` unless every reject in
 * `promises` is a validity vote or an expiry vote, and at least one is a validity vote. The refusals are
 * the validity votes alone; an expiry vote beside them is a clock verdict on a transaction a member has
 * already judged, so it neither blocks the class nor joins it.
 *
 * Any other reject beside them — an unmarked one: a stale revision, a reservation, a member that could
 * not judge, a member on a build that predates the marker — leaves the rejection unclassified. That tilt
 * is deliberate: a false "invalid" makes an offline drain drop a change the network would have accepted
 * after a rebase, while a false "unclassified" costs a retry. The cross-vote analogue of
 * {@link expiryRejectionClocks}' "a mix stays a plain validator rejection".
 */
export function validityRejectionOf(promises: ClusterRecord['promises']): TransactionInvalidity | undefined {
	const refusals: ValidityRefusal[] = [];
	for (const [peerId, sig] of Object.entries(promises)) {
		if (sig.type !== 'reject') continue;
		const refusal = validityRefusalOf(peerId, sig);
		if (refusal !== undefined) {
			refusals.push(refusal);
		} else if (expiryClockOf(sig) === undefined) {
			return undefined;
		}
	}
	return refusals.length > 0 ? { refusals } : undefined;
}

/**
 * The transaction lost a conflict race: one or more members answered with a signed `conflict`
 * vote (they hold a rival transaction that won the deterministic race on the same blocks) and
 * approvals fell short of super-majority. Distinct from {@link ValidatorRejectionError} — nobody
 * judged this write invalid; it lost an optimistic-concurrency race and a fresh retry can win.
 * `CoordinatorRepo.pend` AND `CoordinatorRepo.commit` both convert this into a `StaleFailure` with
 * `conflict: true` so the normal retry machinery (`isConflictFailure`) absorbs it; it should escape
 * as a thrown error only from other paths. The commit conversion matters as much as the pend one:
 * at the moment this is thrown zero members approved and the members hold the winner — nothing of
 * the loser landed — yet a THROWN commit error is retried verbatim by db-core's `commitCollection`
 * (it treats throws as transport faults), and that re-driven commit races into the window after
 * members apply the winner and clear its reservation, where it can assemble a consensus no member
 * will durably store. A returned conflict is instead surfaced immediately as a stale loss, and the
 * writer re-reads and re-drives the whole pend+commit at a fresh revision. The conflicting peers
 * and the winning hashes ride as structured data (from the signed `conflictWith` fields), never
 * parsed out of prose.
 */
export class ConflictRaceLostError extends Error {
	constructor(
		message: string,
		/** peerId → messageHash of the rival transaction that member holds as the race winner. */
		readonly conflicts: Record<string, string>
	) {
		super(message);
		this.name = 'ConflictRaceLostError';
	}
}

/**
 * The transaction's pend could not proceed because one or more members answered with a signed `held`
 * vote: the requested blocks are reserved by a different unresolved action in that member's durable
 * storage. Sibling of {@link ConflictRaceLostError} and retryable for the same reason — nobody judged
 * this write invalid; it queued behind a reservation that disappears when the holder commits or
 * cancels.
 *
 * The two are separate because they name different things. A conflict vote names the winning rival's
 * `messageHash`, which the member holds whole; a held vote can only name the rival's **action id**,
 * because it fires in the window where the rival has left the member's in-memory table but not yet its
 * storage. `CoordinatorRepo.pend` converts this into a `StaleFailure` with `conflict: true` so the
 * normal retry machinery (`isConflictFailure`) absorbs it, exactly as it does a lost race.
 *
 * Only a PEND record can produce it: `held` votes come from `ClusterMember.validatePendOperations`,
 * which inspects pend operations only, so `CoordinatorRepo.commit` never meets one.
 */
export class BlocksHeldError extends Error {
	constructor(
		message: string,
		/** peerId → actionId of the unresolved action that member's storage says holds the blocks. */
		readonly heldBy: Record<string, string>
	) {
		super(message);
		this.name = 'BlocksHeldError';
	}
}

/** Cancel handle for an injected timer; cancels a not-yet-fired timer (safe no-op after fire/cancel). */
export type TimerCancel = () => void;

/**
 * Production timer binding: a one-shot `setTimeout` whose handle is **unref'd** so a pending
 * commit-retry (or the deferred transaction cleanup) never keeps an otherwise-idle process alive.
 * The returned handle clears the timeout (idempotent). Mirrors the reactivity rotation
 * re-registration scheduler's `defaultSetTimer` (see reactivity/rotation-rereg-scheduler.ts).
 */
function defaultSetTimer(fn: () => void, delayMs: number): TimerCancel {
	// An idle retry/cleanup timer must not pin a process (mirror rotation re-registration + push-state gossip).
	const handle = unrefTimer(setTimeout(fn, delayMs));
	return (): void => clearTimeout(handle);
}

/**
 * Optional injection seam for deterministic time. Production leaves both undefined and gets
 * `Date.now` + an unref'd `setTimeout`; tests inject a fake clock + timer queue so scheduled
 * commit-retries fire in virtual (not wall-clock) time.
 */
export interface ClusterCoordinatorClock {
	/** Clock (Unix ms). Defaults to `Date.now`. */
	now?: () => number;
	/** Schedule a one-shot timer, returning a cancel handle. Defaults to an unref'd `setTimeout`. */
	setTimer?: (fn: () => void, delayMs: number) => TimerCancel;
}

/**
 * Manages the state of cluster transactions for a specific block ID
 */
interface CommitRetryState {
	pendingPeers: Set<string>;
	attempt: number;
	intervalMs: number;
	cancel?: TimerCancel;
	/**
	 * Set while {@link ClusterCoordinator.retryCommits} runs this retry. A carried delivery that empties
	 * `pendingPeers` meanwhile leaves the finish to the run, whose broadcast may yet add a member back.
	 */
	running?: boolean;
	/**
	 * Armed by {@link ClusterCoordinator.deferPendDelivery} rather than by a failed delivery: its timer is
	 * not a counted attempt, so the first retry after it starts the attempt budget and the backoff afresh.
	 */
	deferred?: true;
	/**
	 * Re-armed by {@link ClusterCoordinator.runRetry} because every pending member had a request riding to
	 * it. Its timer is only a fallback, at the longest retry interval: the answer that ends one of those
	 * requests re-arms the retry at its own interval ({@link ClusterCoordinator.resumeRetryAfterInFlight}).
	 */
	waitingOnInFlight?: true;
}

/**
 * Which terminal exit released a transaction's bookkeeping, reported as the `reason` field of
 * `cluster-tx:transaction-remove`: the commit finished with no retry pending, a live retry ran out
 * of peers to chase, or a retry gave up with peers still missing (the `cluster-tx:retry-abort` case).
 */
type ReleaseReason = 'complete' | 'retry-finished' | 'retry-abandoned';

interface ClusterTransactionState {
	messageHash: string;
	record: ClusterRecord;
	pending: Pending<ClusterRecord>;
	lastUpdate: number;
	promiseTimeout?: NodeJS.Timeout;
	resolutionTimeout?: NodeJS.Timeout;
	retry?: CommitRetryState;
	/**
	 * Remote members a request is taking this record to right now: a round's request still in flight
	 * after the round was decided ({@link ClusterCoordinator.adoptStragglers}), or the record carried on a
	 * request for another record ({@link ClusterCoordinator.takeOwedRecords}). Such a member stays in
	 * `retry.pendingPeers` until its answer says it took the record; meanwhile no other request carries
	 * it there, no later round sends to it, and the retry timer does not send to it. Kept here rather
	 * than on `retry`, which every re-arm replaces.
	 */
	inFlight: Set<string>;
	/**
	 * Members a round left behind — its request to them still in flight when it was decided — and that no
	 * later round has sent to since. Each is owed the record: the step that arms the retry puts every one
	 * still here into its pending set ({@link ClusterCoordinator.owedAfterRounds}).
	 */
	stragglers: Set<string>;
	/**
	 * Stragglers' answers that arrived before the retry was armed, kept until the next round boundary
	 * folds them into the record the rounds are building ({@link ClusterCoordinator.foldBufferedAnswers}).
	 * Writing them into `record` instead would be lost: the rounds replace it with their own copy
	 * ({@link ClusterCoordinator.updateTransactionRecord}).
	 */
	lateAnswers: LateAnswer[];
	/** When a retry was first armed for this record with a commit majority on it: the order owed records are carried in. */
	owedSince?: number;
	/** Set by {@link ClusterCoordinator.releaseTransaction}, so a second exit reaching the same entry arms no second release. */
	released?: true;
}

/** Manages distributed transactions across clusters */
/**
 * What a cohort lookup established about a block's cohort. `resolved: false` covers BOTH a lookup
 * that threw and one that answered with nobody: neither names a destination for a write, and the
 * durability class both produce is the same (`unrouted`). `reason` is for logs only — never branch
 * on it.
 */
export type CohortResolution =
	| { readonly resolved: true; readonly peerIds: readonly string[] }
	| { readonly resolved: false; readonly reason: string };

export class ClusterCoordinator {
	private transactions: Map<string, ClusterTransactionState> = new Map();
	/**
	 * Members whose last answer stamped `acceptsCarried` ({@link noteCarryCapability}): the only ones
	 * {@link takeOwedRecords} carries records to. Bounded, as it is keyed by peers off the wire.
	 *
	 * NOTE: owed-delivery bookkeeping (this map, `takeOwedRecords`, `returnCarried`,
	 * `settleOwedDelivery`, the straggler path, the pend deferral and the retry timer) has outgrown this file; moving it
	 * into its own module is backlog `debt-cluster-coordinator-owed-delivery-outgrew-its-file`.
	 */
	private readonly carryCapablePeers = new LruMap<string, true>(1024);
	/**
	 * Pend refusals reported on a carried or retried delivery, after the pend's writer was answered,
	 * until the action's commit of those blocks takes them ({@link takeLatePendRefusals}).
	 */
	private readonly latePendRefusals = new LatePendRefusals();
	private readonly pendDeliveryDeferralMs: number;
	private readonly retryInitialIntervalMs: number;
	private readonly retryBackoffFactor: number;
	private readonly retryMaxIntervalMs: number;
	private readonly retryMaxAttempts: number;
	private readonly commitBroadcastImmediateRetries: number;
	private readonly promiseImmediateRetries: number;
	/** Injected clock/timer seam; production defaults to `Date.now` + unref'd `setTimeout`. */
	private readonly now: () => number;
	private readonly setTimer: (fn: () => void, delayMs: number) => TimerCancel;

	constructor(
		private readonly keyNetwork: IKeyNetwork,
		/** Factory for a per-peer cluster RPC handle; only `update` is ever called, hence `ICluster`. */
		private readonly createClusterClient: (peerId: PeerId) => ICluster,
		private readonly cfg: ClusterConsensusConfig & { clusterSize: number },
		private readonly localCluster?: {
			update: (record: ClusterRecord) => Promise<ClusterRecord>;
			/**
			 * {@link update} for a record whose pend the program in THIS process wrote, which the space
			 * gate exempts; the shape and why it is a separate method are argued at
			 * `ClusterMember.updateFromLocalWriter`. Called by {@link prevoteLocalPromise} alone.
			 * Optional like its siblings: absent on a bare `ICluster` double, and the pre-vote then
			 * calls {@link update}, exactly as before.
			 */
			updateFromLocalWriter?: (record: ClusterRecord) => Promise<ClusterRecord>;
			peerId: PeerId;
			wasTransactionExecuted?: (messageHash: string) => boolean;
			/** Local storage's verdict for a pend applied during consensus; see ClusterMember.getExecutedPendResult. */
			getExecutedPendResult?: (messageHash: string) => PendResult | undefined;
			/** Local storage's verdict for a commit applied during consensus; see ClusterMember.getExecutedCommitResult. */
			getExecutedCommitResult?: (messageHash: string) => CommitResult | undefined;
			/** One more reconcile for a behind-refused commit, once remote members hold it; see ClusterMember.reconcileRefusedCommit. */
			reconcileRefusedCommit?: (record: ClusterRecord) => Promise<void>;
		},
		private readonly fretService?: FretService,
		private readonly reputation?: IPeerReputation,
		private readonly stateStore?: ITransactionStateStore,
		clock?: ClusterCoordinatorClock
	) {
		this.retryInitialIntervalMs = cfg.commitBroadcastRetryInitialMs ?? 250;
		this.retryBackoffFactor = cfg.commitBroadcastRetryBackoffFactor ?? 2;
		this.retryMaxIntervalMs = cfg.commitBroadcastRetryMaxIntervalMs ?? 8000;
		this.retryMaxAttempts = cfg.commitBroadcastRetryMaxAttempts ?? 5;
		this.commitBroadcastImmediateRetries = cfg.commitBroadcastImmediateRetries ?? 1;
		this.pendDeliveryDeferralMs = cfg.pendDeliveryDeferralMs ?? DEFAULT_PEND_DELIVERY_DEFERRAL_MS;
		this.promiseImmediateRetries = cfg.promiseImmediateRetries ?? 1;
		this.now = clock?.now ?? ((): number => Date.now());
		this.setTimer = clock?.setTimer ?? defaultSetTimer;
	}

	/**
	 * Invoke one cluster member's `update`, retrying transient REMOTE failures up to
	 * `immediateRetries` times before surfacing the error. The local cluster is invoked
	 * exactly once — a local throw is a real fault (validation / merge / consensus), not a
	 * transient transport blip. A remote call rides a libp2p stream that a circuit-relay
	 * ("limited") connection can reset once a per-circuit cap or reservation lapses, which
	 * surfaces as a StreamResetError; an immediate retry on the (usually still-warm)
	 * connection recovers most of those without escalating the peer to a failure. Shared by
	 * the promise-collection, commit-collection, and commit-broadcast phases so all three
	 * react to a relayed reset the same way.
	 */
	private async updateMember(peerIdStr: string, record: ClusterRecord, immediateRetries: number, phase: string): Promise<ClusterRecord> {
		const isLocal = this.localCluster && peerIdStr === this.localCluster.peerId.toString();
		if (isLocal) {
			return await this.localCluster!.update(record);
		}
		const maxAttempts = 1 + Math.max(0, immediateRetries);
		let lastError: unknown;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return await this.requestMember(peerIdStr, record);
			} catch (err) {
				lastError = err;
				if (attempt < maxAttempts) {
					log('cluster-tx:member-update-retry', {
						messageHash: record.messageHash,
						peerId: peerIdStr,
						phase,
						attempt,
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}
		}
		throw lastError;
	}

	/**
	 * One request to a remote member. Decided records the member is still owed ride ahead of `record`
	 * ({@link takeOwedRecords}) when its client can carry them, and come back through
	 * {@link returnCarried} whether the request succeeded or not.
	 *
	 * NOTE: the `peerIdFromString` below is one base-x decode per member per request — 16 of the 168
	 * such calls one run of `test/unchanged-cohort-merges-nothing.integration.spec.ts` makes across
	 * three loopback nodes (a mesh set-up plus two commits), after the two tickets that removed the
	 * repeated decodes in `peer-address-book.ts` and `findCluster`. It is at a libp2p boundary (the
	 * client it builds is about to dial), so it is not waste, and at that share it is below the noise
	 * floor of the profile those tickets were measured against. If an on-device profile ever
	 * attributes real time to it, keep each cohort member's decoded id beside the per-member state
	 * this class already holds (`carryCapablePeers` and the owed-record maps) and evict it with them.
	 */
	private async requestMember(peerIdStr: string, record: ClusterRecord): Promise<ClusterRecord> {
		const client = this.createClusterClient(peerIdFromString(peerIdStr));
		const carried = client.updateCarrying ? this.takeOwedRecords(peerIdStr, record) : [];
		if (carried.length === 0) {
			const answer = await client.update(record);
			return client.updateCarrying ? this.noteCarryCapability(peerIdStr, answer) : this.forgetCarryCapability(peerIdStr, answer);
		}
		log('cluster-tx:carry', { messageHash: record.messageHash, peerId: peerIdStr, carried: carried.map(r => r.messageHash) });
		let result: { answer: ClusterRecord; carried: CarriedOutcome[] };
		try {
			result = await client.updateCarrying!(record, carried);
		} catch (err) {
			this.returnCarried(peerIdStr, carried, []);
			throw err;
		}
		this.returnCarried(peerIdStr, carried, result.carried);
		return this.noteCarryCapability(peerIdStr, result.answer);
	}

	/**
	 * Take the decided records `peerId` is still owed, oldest first and at most {@link MaxCarriedRecords},
	 * to carry on a request for `forRecord` — never that record itself. A record is owed to a member
	 * when its armed retry still lists the member and the record already carries a commit majority: a
	 * record short of one would ask the member for a vote, which the compact carried answer has no room
	 * for. Only a member whose last answer stamped `acceptsCarried` is carried to, and only once this
	 * node's own member has applied the record, keeping the delivery order {@link broadcastMergedRecord}
	 * depends on.
	 *
	 * **A request that commits or cancels an action always carries that action's owed pends, first** —
	 * even while another request is carrying them, and ahead of everything else owed. The member then has
	 * applied the pend before it votes on the commit or applies the cancel, from this one request. A
	 * commit voted by a member that has not applied its pend can neither be checked against the pended
	 * content (`ClusterMember.validateCommitOperations` abstains) nor refused for a pend the member would
	 * have refused (`validateCommitAgainstRefusedPend`); a cancel that overtakes its pend leaves a pending
	 * record nothing will remove. A copy the member already took is answered from its dedup
	 * (`ClusterMember.update` waits for an update of the same record still in progress, so the vote comes
	 * after the apply either way). On a two-member cohort a single-collection write's pend is owed this
	 * way by design until its commit ({@link deferPendDelivery}), so there this is the ordinary path.
	 *
	 * Synchronous on purpose: each record taken is marked in flight before any await, so two concurrent
	 * requests to one member never both carry it — the escorted pends above excepted.
	 *
	 * NOTE: scans every held transaction on each remote request; a node holds only the transactions in
	 * consensus and those still retrying, so this stays small. If a node ever holds many, index owed
	 * records by member instead.
	 * NOTE: a record whose retry run is sending it to `peerId` right now is not marked in flight, so a
	 * request made meanwhile carries it too; the member dedups the second copy. If that ever shows up as
	 * wasted traffic, mark the run's own deliveries in `inFlight` as well.
	 * NOTE: an escorted pend that was already in flight to the member — carried on another request, or its
	 * own round's request still unanswered ({@link adoptStragglers}) — is marked once, so whichever answers
	 * first clears the mark and the retry timer may send the record again while the other still rides; the
	 * member dedups it. If that ever shows up as wasted traffic, count rides per member.
	 * NOTE: an escorted pend whose promise-round request is still on its way can reach the member second,
	 * after the carried decided copy applied and cleared the transaction there; the stale promise request
	 * then plants a reservation that holds until the member's staleness sweep, as a coordinator that timed
	 * out would leave. The commit round avoids the same ordering by never sending to an in-flight member;
	 * if such reservations show up as conflict votes, have the member skip persisting a record it executed.
	 */
	private takeOwedRecords(peerId: string, forRecord: ClusterRecord): ClusterRecord[] {
		if (!this.carryCapablePeers.has(peerId)) return [];
		const selfId = this.localCluster?.peerId.toString();
		const settling = new Set(settledActionIdsOf(forRecord.message));
		const owed = Array.from(this.transactions.values())
			.filter(state => {
				const pending = state.retry?.pendingPeers;
				return pending !== undefined
					&& state.messageHash !== forRecord.messageHash
					&& pending.has(peerId)
					&& (selfId === undefined || !pending.has(selfId))
					&& this.hasCommitMajority(state.record);
			})
			.sort((a, b) => (a.owedSince ?? 0) - (b.owedSince ?? 0));
		const escorted = owed
			.filter(state => pendActionIdsOf(state.record.message).some(actionId => settling.has(actionId)))
			.slice(0, MaxCarriedRecords);
		const others = owed
			.filter(state => !escorted.includes(state) && !state.inFlight.has(peerId))
			.slice(0, MaxCarriedRecords - escorted.length);
		const taken = [...escorted, ...others];
		for (const state of taken) state.inFlight.add(peerId);
		return taken.map(state => ({ ...state.record }));
	}

	/**
	 * Settle each record {@link takeOwedRecords} took for `peerId`, by what the member answered for it
	 * (`outcomes`; empty when the carrying request failed). A delivered record is booked exactly as a
	 * delivery by the retry timer is ({@link settleOwedDelivery}); any other clears the in-flight mark
	 * and stays owed, for the timer or the next request. Delivery is idempotent on the member
	 * (`handleConsensus` dedups by `messageHash`), so a record that member applied but whose answer was
	 * lost costs only a re-send.
	 */
	private returnCarried(peerId: string, carried: readonly ClusterRecord[], outcomes: readonly CarriedOutcome[]): void {
		for (const record of carried) {
			const outcome = outcomes.find(o => o.messageHash === record.messageHash);
			const state = this.transactions.get(record.messageHash);
			state?.inFlight.delete(peerId);
			log('cluster-tx:carried-outcome', {
				messageHash: record.messageHash,
				peerId,
				delivered: outcome?.delivered ?? false,
				...(outcome?.error === undefined ? {} : { error: outcome.error })
			});
			// No retry left means the transaction was released while this rode — its budget ran out — and
			// there is nothing left to book the answer against.
			if (outcome?.delivered === true && state?.retry !== undefined) {
				this.settleOwedDelivery(state, state.retry, peerId, outcome.outcome);
			}
			if (state !== undefined) this.resumeRetryAfterInFlight(state);
		}
	}

	/**
	 * Book a record `peerId` took while owed it — carried on a request for another record, or as the late
	 * answer of a round that left it behind ({@link foldStragglerAnswer}): its report joins the record and
	 * it leaves the retry, which finishes once nobody is left. When this node's member applied the record
	 * and `peerId` now reports holding the revision, this node's member gets the second reconcile
	 * {@link broadcastMergedRecord} would have given it — not awaited, since nothing waits on this answer.
	 *
	 * A delivered answer books the member done even when it reports a refused commit. The timer's run
	 * re-sends to such a member because there it may have applied before this node's member did, with
	 * no holder to reconcile from; a record is carried only after this node's member applied, so the
	 * member's own reconcile already had that holder — as it did for a broadcast's straggler, the
	 * broadcast having delivered this node's member first. The finish is left to a retry run in progress
	 * ({@link CommitRetryState.running}), whose broadcast can still put a member back.
	 */
	private settleOwedDelivery(state: ClusterTransactionState, retry: CommitRetryState, peerId: string, outcome: MemberApplyOutcome | undefined): void {
		this.noteDelivered(state.record, retry.pendingPeers, [peerId], outcome === undefined ? undefined : { [peerId]: outcome });
		this.reconcileAgainOnRemoteHolder(state.record, outcome);
		if (retry.pendingPeers.size === 0 && retry.running !== true) {
			this.finishRetry(state.messageHash);
		}
	}

	/** A remote member's report that it holds the commit: this node's member's second reconcile, when it applied. Not awaited. */
	private reconcileAgainOnRemoteHolder(record: ClusterRecord, outcome: MemberApplyOutcome | undefined): void {
		if (outcome?.commit?.success === true && this.localMemberHasApplied(record, undefined)) {
			void this.reconcileLocalMemberAgain(record);
		}
	}

	/**
	 * Remote members that took a retried record — by the retry timer or carried on another request:
	 * their own reports join the record, and they leave the retry's pending set.
	 */
	private noteDelivered(record: ClusterRecord, pendingPeers: Set<string>, delivered: readonly string[], outcomes: ClusterRecord['applyOutcomes']): void {
		mergeApplyOutcomes(record, outcomes);
		this.latePendRefusals.retain(record, outcomes, this.localCluster?.peerId.toString());
		for (const peerId of delivered) pendingPeers.delete(peerId);
	}

	/**
	 * One round's wait ({@link awaitDecision}): resolves once `decided` says the answers in hand settle the
	 * round and the unanswered members have had their grace (`DecisionGrace` in `round-decision.ts`, on
	 * this coordinator's clock), and hands the members still unanswered to the straggler path ({@link adoptStragglers}) before
	 * the round's caller resumes — so an answer already on its way is buffered by the time the caller
	 * folds what arrived ({@link foldBufferedAnswers}).
	 */
	private async awaitRound(record: ClusterRecord, phase: RoundPhase, requests: ReadonlyMap<string, Promise<MemberDelivery>>, decided: RoundDecided): Promise<DecidedRound> {
		const round = await awaitDecision(requests, decided, { now: this.now, setTimer: this.setTimer });
		this.adoptStragglers(record.messageHash, round.stragglers, phase);
		return round;
	}

	/**
	 * A decided round's stragglers are owed the record. Each is marked in flight — no later round, carried
	 * delivery or retry run sends to it while its request still rides — and its answer, whenever it comes,
	 * goes to {@link onStragglerAnswer}. Before the retry is armed a straggler joins `state.stragglers`,
	 * which the step that arms it reads ({@link owedAfterRounds}); a retry run's own broadcast adds its
	 * stragglers to the retry's pending set directly.
	 */
	private adoptStragglers(messageHash: string, stragglers: ReadonlyMap<string, Promise<MemberDelivery>>, phase: RoundPhase): void {
		if (stragglers.size === 0) return;
		log('cluster-tx:stragglers', { messageHash, phase, peerIds: [...stragglers.keys()] });
		const state = this.transactions.get(messageHash);
		for (const [peerId, answer] of stragglers) {
			state?.inFlight.add(peerId);
			(state?.retry?.pendingPeers ?? state?.stragglers)?.add(peerId);
			void answer.then(delivery => this.onStragglerAnswer(messageHash, phase, delivery));
		}
	}

	/**
	 * A straggler answered. Its answer is recorded — its apply report, its commit when that was signed over
	 * the record's promise map, and whether it is still owed anything — but its promise is never merged,
	 * and neither its slowness nor its failure reaches reputation: the round did not need it. Before the
	 * retry is armed the rounds are still building their own copy of the record, so the answer waits in
	 * `state.lateAnswers` for the next round boundary; after, it is folded at once. A released transaction
	 * keeps no answer.
	 */
	private onStragglerAnswer(messageHash: string, phase: RoundPhase, delivery: MemberDelivery): void {
		const { peerId, success, error, response } = delivery;
		const vote = phase === 'promise' ? response?.promises?.[peerId]?.type : undefined;
		log('cluster-tx:straggler-answer', {
			messageHash, peerId, phase, success,
			...(error === undefined ? {} : { error }),
			...(vote === undefined ? {} : { vote })
		});
		const state = this.transactions.get(messageHash);
		if (state === undefined || state.released) return;
		state.inFlight.delete(peerId);
		if (state.retry === undefined) {
			state.lateAnswers.push({ phase, delivery });
			return;
		}
		this.foldStragglerAnswer(state, state.retry, phase, delivery);
		this.resumeRetryAfterInFlight(state);
	}

	/**
	 * A request riding to one of `state`'s owed members ended. A retry that was only waiting on such
	 * requests runs at its own interval again, so a member the request did not settle is sent the record
	 * promptly rather than at the fallback. A retry run in progress re-arms itself.
	 */
	private resumeRetryAfterInFlight(state: ClusterTransactionState): void {
		const retry = state.retry;
		if (retry?.waitingOnInFlight !== true || retry.running === true) return;
		this.armRetry(state, Array.from(retry.pendingPeers), { attempt: retry.attempt, intervalMs: retry.intervalMs, ...(retry.deferred ? { deferred: true } : {}) });
	}

	/**
	 * A straggler's answer after the retry was armed, folded into the retry's record as a carried delivery's
	 * is. A failed answer leaves the member owed, now that nothing rides to it, for the retry to send. A late
	 * commit that completes a majority the round fell short of is left to the next retry run, which
	 * broadcasts once the record carries one.
	 */
	private foldStragglerAnswer(state: ClusterTransactionState, retry: CommitRetryState, phase: RoundPhase, delivery: MemberDelivery): void {
		if (!delivery.success) return;
		keepCommitsSignedOverRecordPromises(state.record, [delivery], `late-${phase}`);
		const outcome = delivery.response?.applyOutcomes?.[delivery.peerId];
		if (settlesStraggler(phase, delivery)) {
			this.settleOwedDelivery(state, retry, delivery.peerId, outcome);
		} else {
			this.noteDelivered(state.record, retry.pendingPeers, [], outcome === undefined ? undefined : { [delivery.peerId]: outcome });
		}
	}

	/**
	 * Fold the answers stragglers gave while the rounds ran into `record`, the rounds' own copy: commits
	 * signed over its promise map, and apply reports. A straggler an answer settles leaves the straggler set,
	 * owed nothing more. Called at each round boundary, before the next round picks its targets.
	 */
	private foldBufferedAnswers(record: ClusterRecord): void {
		const state = this.transactions.get(record.messageHash);
		if (state === undefined || state.lateAnswers.length === 0) return;
		for (const { phase, delivery } of state.lateAnswers.splice(0)) {
			if (!delivery.success) continue;
			keepCommitsSignedOverRecordPromises(record, [delivery], `late-${phase}`);
			const outcomes = collectApplyOutcomes([delivery]);
			mergeApplyOutcomes(record, outcomes);
			if (settlesStraggler(phase, delivery)) {
				state.stragglers.delete(delivery.peerId);
				if (this.localCluster?.wasTransactionExecuted?.(record.messageHash) === true) {
					this.reconcileAgainOnRemoteHolder(record, outcomes?.[delivery.peerId]);
				}
			}
		}
	}

	/**
	 * The members a round sends to now: `base`, less any a request is still riding to, plus every straggler
	 * still owed that nothing rides to any more. Each returned straggler leaves the straggler set — what
	 * becomes of it is now this round's to say.
	 */
	private targetsNow(record: ClusterRecord, base: readonly string[]): string[] {
		this.foldBufferedAnswers(record);
		const state = this.transactions.get(record.messageHash);
		if (state === undefined) return [...base];
		const targets = new Set(base.filter(peerId => !state.inFlight.has(peerId)));
		for (const peerId of state.stragglers) {
			if (!state.inFlight.has(peerId)) targets.add(peerId);
		}
		for (const peerId of targets) state.stragglers.delete(peerId);
		return [...targets];
	}

	/**
	 * The rounds are over: everyone the retry must owe the record — `owed`, the round's own failures, and
	 * every straggler an answer has not settled. So a transaction with stragglers always arms a retry, which
	 * keeps {@link executeClusterTransaction} from releasing it and lists the stragglers in the persisted
	 * coordinator state.
	 */
	private owedAfterRounds(record: ClusterRecord, owed: readonly string[]): string[] {
		this.foldBufferedAnswers(record);
		const state = this.transactions.get(record.messageHash);
		const all = new Set(owed);
		for (const peerId of state?.stragglers ?? []) all.add(peerId);
		state?.stragglers.clear();
		return [...all];
	}

	/**
	 * Return and forget the pend refusals other members reported for `actionId`'s pend of any of
	 * `blockIds` after that pend was answered, keyed by peer (see {@link LatePendRefusals}).
	 * `CoordinatorRepo.commit` reads this once per commit, and a commit that throws answers with the
	 * refusal, the retryable conflict the pend would have returned had the member applied it in time.
	 */
	takeLatePendRefusals(actionId: ActionId, blockIds: readonly BlockId[]): { [peerId: string]: WriteFailure } {
		return this.latePendRefusals.take(actionId, blockIds, this.now());
	}

	/**
	 * Remember whether `peerId` understands carried records, from its own entry in the answer it gave —
	 * keyed by the peer asked, as {@link collectApplyOutcomes} takes it. An answer without the stamp
	 * forgets the peer, so a member moved back to an older build stops being sent carried records.
	 *
	 * NOTE: an older member echoes the `applyOutcomes` of the record it was sent, so on a record that
	 * already carries its old entry (a broadcast or a retry) a downgraded member still reads as capable;
	 * the next promise round, whose record carries no entries, forgets it. Until then what it is carried
	 * comes back not delivered and stays owed — wasted bytes, nothing worse.
	 */
	private noteCarryCapability(peerId: string, answer: ClusterRecord): ClusterRecord {
		if (answer?.applyOutcomes?.[peerId]?.acceptsCarried === true) {
			this.carryCapablePeers.set(peerId, true);
			return answer;
		}
		return this.forgetCarryCapability(peerId, answer);
	}

	/**
	 * `peerId` is not carried to: its answer lacks the stamp, or this node's client for it cannot carry
	 * (`ICluster.updateCarrying` absent) whatever the member advertises. A pend's delivery is deferred
	 * only to members this list holds ({@link mayDeferPendDelivery}), so a member nothing can carry a
	 * record to is never left waiting for the deferral's timer.
	 */
	private forgetCarryCapability(peerId: string, answer: ClusterRecord): ClusterRecord {
		this.carryCapablePeers.delete(peerId);
		return answer;
	}

	/**
	 * Creates a base58btc string hash uniquely identifying a transaction. For a v2 record the caller
	 * threads in the {@link membershipDigest} of the peer set so the responsible membership is bound into
	 * the identity (two different peer sets ⇒ two different hashes). Omitting `membershipDigestValue`
	 * reproduces the legacy v1 hash byte-for-byte.
	 *
	 * NOTE: the whole `message` is hashed (canonicalJson), so a transaction's advisory aged priority —
	 * which rides inside the pend operation as `pend.validation.transaction.priority` (multi-collection) or
	 * `pend.priority` (single-collection) — is automatically covered here and by the derived
	 * promise/commit hashes. That is what makes priority integrity-protected in transit: a relaying peer
	 * cannot strip or inflate it without invalidating the message hash the members verify. No separate
	 * priority-hashing step is needed.
	 */
	private async createMessageHash(message: RepoMessage, membershipDigestValue?: string): Promise<string> {
		return computeClusterMessageHash(message, membershipDigestValue);
	}

	/**
	 * The ONE cohort lookup every accessor on this class derives from: the raw peer map when the key
	 * network answered, otherwise the reason it did not. A thrown `findCluster` is logged here and
	 * nowhere else. Callers that need the map (`executeClusterTransaction`, which builds the record's
	 * `peers`) go through {@link getClusterForBlock}; callers that need to know whether the cohort
	 * RESOLVED go through {@link resolveCohort}.
	 */
	private async lookupCluster(blockId: BlockId): Promise<{ peers: ClusterPeers } | { reason: string }> {
		try {
			const peers = await this.keyNetwork.findCluster(routingKeyForBlock(blockId));
			const peerIds = Object.keys(peers ?? {});
			log('cluster-tx:cluster-members', { blockId, peerIds });
			return { peers: peers ?? {} };
		} catch (e) {
			log('WARN findCluster failed for %s: %o', blockId, e)
			return { reason: `findCluster threw: ${(e as Error)?.message ?? String(e)}` };
		}
	}

	/**
	 * Gets all peers in the cluster for a specific block ID. Empty when the lookup failed — the
	 * consensus path treats "no cohort" and "lookup failed" alike (there is nobody to run consensus
	 * with either way); a caller that must tell them apart uses {@link resolveCohort}.
	 */
	private async getClusterForBlock(blockId: BlockId): Promise<ClusterPeers> {
		const outcome = await this.lookupCluster(blockId);
		return 'peers' in outcome ? outcome.peers : {};
	}

	/**
	 * Whether the block's cohort could be established, and who it is. The primitive behind
	 * {@link getClusterPeerIds} and {@link getClusterSize}: a lookup that threw and a lookup that named
	 * nobody used to reach every caller as the same empty list, and `CoordinatorRepo`'s solo
	 * short-circuit then acknowledged a write it had no idea where to send exactly as it acknowledged a
	 * write to a genuine cohort of one (GitHub #19). Both shapes are still `resolved: false` here —
	 * neither names a destination — but they are distinguishable from a resolved cohort, which is what
	 * the write's durability class needs (`unrouted` vs `local`).
	 */
	async resolveCohort(blockId: BlockId): Promise<CohortResolution> {
		const outcome = await this.lookupCluster(blockId);
		if ('reason' in outcome) return { resolved: false, reason: outcome.reason };
		const peerIds = Object.keys(outcome.peers);
		if (peerIds.length === 0) return { resolved: false, reason: 'findCluster named nobody' };
		return { resolved: true, peerIds };
	}

	/**
	 * A node never runs a cluster transaction for a cohort it is not in. Behind members reconcile from the
	 * coordinator's own proof-carrying copy (its member applies before the consensus broadcast, and a
	 * member that applied earlier, on receipt of the commit round, is sent the record again once it has),
	 * and a coordinator outside `record.peers` is not a reconcile target — so a cohort with no holder would stay
	 * behind and the commit durability gate would refuse, having first put this node's vote and storage
	 * where the cohort does not look. The invariant is held here, at the one place a record's `peers` is
	 * chosen, rather than left to the routing convention.
	 *
	 * Fires only on a RESOLVED cohort (at least one peer) that excludes the wired local member. An empty
	 * cohort is a failed lookup, not a cohort this node is outside of, so it is left to `executeTransaction`'s
	 * size checks; `CoordinatorRepo`'s solo short-circuit keeps unresolved and single-peer cohorts away from
	 * this method altogether in any case. After its responsibility check, what remains is a multi-member
	 * cohort that changed inside the responsibility cache's staleness window. With no local member wired the guard does not apply: that
	 * bypass exists for wiring without an identity (direct constructors, some tests), never for production.
	 */
	private assertLocalMemberInCohort(blockId: BlockId, peers: ClusterPeers): void {
		if (!this.localCluster) return;
		const peerIds = Object.keys(peers);
		const selfId = this.localCluster.peerId.toString();
		if (peerIds.length === 0 || peerIds.includes(selfId)) return;
		log('cluster-tx:not-in-cohort', { blockId, selfId, peerIds });
		throw new ResponsibilityRefusalError('not-responsible', [blockId],
			`refusing to coordinate a cluster transaction for a cohort this node is not in: ${peerIds.join(', ')}`);
	}

	private makeRecord(peers: ClusterPeers, messageHash: string, message: RepoMessage, membershipDigestValue: string): ClusterRecord {
		const peerCount = Object.keys(peers ?? {}).length;
		const record: ClusterRecord = {
			messageHash,
			peers,
			// v2: bind the responsible membership into the signed identity. messageHash was computed over
			// this same digest, so a different peer set would have produced a different messageHash.
			membershipVersion: CURRENT_MEMBERSHIP_VERSION,
			membershipDigest: membershipDigestValue,
			message,
			promises: {},
			commits: {},
			suggestedClusterSize: peerCount || undefined,
			minRequiredSize: this.cfg.allowClusterDownsize ? undefined : this.cfg.clusterSize
		};

		// Add network size hint if available
		if (this.fretService) {
			try {
				const estimate = this.fretService.getNetworkSizeEstimate();
				if (estimate.size_estimate > 0) {
					record.networkSizeHint = estimate.size_estimate;
					record.networkSizeConfidence = estimate.confidence;
				}
			} catch (err) {
				// Ignore errors getting size estimate
			}
		}

		return record;
	}

	/**
	 * Initiates a 2-phase transaction for a specific block ID.
	 * Returns the cluster record and whether the local cluster already executed the operations.
	 */
	async executeClusterTransaction(blockId: BlockId, message: RepoMessage, options?: MessageOptions): Promise<{
		record: ClusterRecord;
		localExecuted: boolean;
		/**
		 * Local storage's verdict for a pend operation this node's own cluster member applied during
		 * consensus, when the member retained one. Meaningful only when `localExecuted` is true;
		 * absent for non-pend messages, for a member that predates the retention, or after the
		 * retention TTL. `CoordinatorRepo.pend` returns this instead of fabricating a success.
		 */
		localPendResult?: PendResult;
		/**
		 * Local storage's verdict for a commit operation this node's own cluster member applied
		 * during consensus, when the member retained one. Same availability contract as
		 * `localPendResult`. `CoordinatorRepo.commit` uses a retained refusal to detect a rival's
		 * win swallowed by the member-side ahead-divergence tolerance, instead of fabricating a
		 * success no member durably stored. Read after the consensus broadcast, so a behind member's
		 * verdict already reflects the reconcile it ran against any remote members that applied before
		 * it, and the second one `broadcastMergedRecord` gives it once a remote member holds the revision.
		 */
		localCommitResult?: CommitResult;
		/**
		 * Conflict-shaped pend refusals reported by OTHER cohort members on their consensus responses
		 * (`ClusterRecord.applyOutcomes`), keyed by peer id. This is the arm `localPendResult` cannot
		 * cover: the refusing member is frequently not the coordinating node, and its verdict used to
		 * stay on that member while the writer was told the pend won. Unsigned advisory data — an
		 * entry means "retry", never "this write was invalid". Absent when nobody reported one.
		 *
		 * A member that reaches consensus only via a later delivery — the scheduled commit-retry timer,
		 * or carried on a later request ({@link takeOwedRecords}), which for an action's own commit is
		 * always its first request to that member, and which on a two-member cohort is the ordinary path
		 * for a single-collection write's pend ({@link deferPendDelivery}) — applies after this method has
		 * already resolved, so its refusal arrives too late to appear here. It is retained instead, and the action's
		 * commit answers with it when that commit is not acknowledged ({@link takeLatePendRefusals});
		 * the member-side commit-promise guard (`validateCommitAgainstRefusedPend`) is what keeps such a
		 * commit from reaching consensus while the refusal still stands.
		 */
		cohortPendRefusals?: { [peerId: string]: WriteFailure };
		/**
		 * What OTHER cohort members reported about durably holding a commit after applying it at
		 * consensus (`ClusterRecord.applyOutcomes[peer].commit`), keyed by peer id — successes AND
		 * refusals, because `CoordinatorRepo.commit`'s durability gate counts the successes against
		 * the cohort the commit ran on and acknowledges only a majority. Each member's verdict is
		 * measured after its own reconcile, so a member that pulled the revision from a cohort peer
		 * reports success. Self is excluded for the same reason as `cohortPendRefusals` (its verdict
		 * travels as `localCommitResult`). Unsigned advisory data: a false success is one holder the
		 * member's signed approve vote already admitted to the majority; a false refusal is retry
		 * pressure. Absent when nobody reported one (a pend message, or pre-upgrade members).
		 *
		 * Same residual as `cohortPendRefusals`: a member reached only by a later delivery (the
		 * commit-retry timer, or a carried one) applies after this method has resolved, and its report
		 * arrives too late to count —
		 * the gate then refuses honestly and the writer re-drives.
		 */
		cohortCommitOutcomes?: { [peerId: string]: CommitResult };
	}> {
		// The coordinating block id is derived HERE, from the key this method is already handed, rather
		// than being set by each caller's message builder: a member's membership admission gate derives
		// its own cohort view from this field, and a builder that forgets it silently downgrades the gate
		// to its fallback floor on that path (which is how `commit` and `cancel` used to strand writes —
		// admitted at pend, refused at commit). Doing it at the single choke point means a future message
		// builder cannot reintroduce the gap.
		//
		// Two constraints this shape exists to satisfy:
		//  - COPY, never mutate: `CoordinatorRepo.cancel` builds ONE message and hands the same object to
		//    N concurrent calls, one per block. In-place mutation would leak one block's id into another
		//    block's transaction.
		//  - Preserve an already-present list: `pend` deliberately declares the whole consolidated batch,
		//    not just its first block, so this must not overwrite it. Tested on `length`, not on the
		//    field: an empty list carries no id for a member to derive from, so preserving one would be
		//    the same silent downgrade to the fallback floor this choke point exists to prevent.
		const coordinated: RepoMessage = message.coordinatingBlockIds?.length
			? message
			: { ...message, coordinatingBlockIds: [blockId] };

		this.latePendRefusals.forgetFor(coordinated, this.now());

		// Get the cluster peers for this block
		const peers = await this.getClusterForBlock(blockId);
		this.assertLocalMemberInCohort(blockId, peers);

		// Bind the responsible membership into the transaction identity (v2): the digest is folded into
		// the messageHash below, so two different peer sets produce two different messageHashes rather
		// than one hash with a silent internal disagreement about who is responsible.
		const membershipDigestValue = await membershipDigest(peers);

		// Create a unique hash for this transaction (over message + membership digest). Hashing the
		// coordinating-block-bearing copy is what makes the field tamper-evident in transit — and it also
		// makes a multi-block `cancel` produce a distinct hash per block, where before two blocks with
		// identical cohorts collided on one `messageHash` in `this.transactions` / `wasTransactionExecuted`.
		const messageHash = await this.createMessageHash(coordinated, membershipDigestValue);

		// Create a cluster record for this transaction
		const record = this.makeRecord(peers, messageHash, coordinated, membershipDigestValue);
		log('cluster-tx:start', {
			messageHash,
			blockId,
			peerCount: Object.keys(peers ?? {}).length,
			allowDownsize: this.cfg.allowClusterDownsize,
			configuredSize: this.cfg.clusterSize,
			suggestedSize: record.suggestedClusterSize,
			minRequiredSize: record.minRequiredSize
		});

		// Create a new pending transaction. `localWriter` is set only by a transactor in this process
		// (`NetworkTransactor`) and never travels on the wire, so it is this node's one honest answer to
		// "is this pend our own program's write" — which is what exempts it from the space gate
		// (`refusesPendForSpace`). Threaded down to the pre-vote rather than put anywhere near the
		// record: no field of `ClusterRecord` carries it.
		const localWriter = options?.localWriter === true;
		const transactionPromise = this.executeTransaction(peers, record, localWriter);
		const pending = new Pending(transactionPromise);

		// Store the transaction state
		const state: ClusterTransactionState = {
			messageHash,
			record,
			pending,
			lastUpdate: this.now(),
			inFlight: new Set(),
			stragglers: new Set(),
			lateAnswers: []
		};
		this.transactions.set(messageHash, state);
		this.persistCoordinatorState(messageHash, record, 'promising');
		log('cluster-tx:transaction-store', {
			messageHash,
			transactionKeys: Array.from(this.transactions.keys())
		});

		// Wait for the transaction to complete
		try {
			const result = await pending.result();
			// Check if the local cluster already executed the operations during consensus
			const localExecuted = this.localCluster?.wasTransactionExecuted?.(messageHash) ?? false;
			const localPendResult = localExecuted ? this.localCluster?.getExecutedPendResult?.(messageHash) : undefined;
			const localCommitResult = localExecuted ? this.localCluster?.getExecutedCommitResult?.(messageHash) : undefined;
			// Self is excluded: this node's own member verdict is already carried, more directly and
			// without the wire round trip, by `localPendResult` — and leaving it in both places would
			// make the coordinator's "prefer local" rule ambiguous.
			// Re-checked here rather than trusted: members are supposed to report only conflict-shaped
			// refusals, but the field arrives off the wire, so anything else (a success, a bare-reason
			// fault, a malformed entry) is dropped instead of being handed to a caller that would read
			// it as a retryable conflict.
			const selfId = this.localCluster?.peerId.toString();
			const cohortPendRefusals: { [peerId: string]: WriteFailure } = {};
			// The commit arm is re-checked the same way, to the shape the gate reads: a plain
			// `success: true`, or an object whose `success` is `false`. Anything else off the wire is
			// dropped rather than counted as a holder.
			const cohortCommitOutcomes: { [peerId: string]: CommitResult } = {};
			for (const [peerId, outcome] of Object.entries(result.applyOutcomes ?? {})) {
				if (peerId === selfId) continue;
				const pendRefusal = conflictPendRefusalOf(outcome);
				if (pendRefusal !== undefined) {
					cohortPendRefusals[peerId] = pendRefusal;
				}
				const commit = outcome?.commit;
				if (commit !== null && typeof commit === 'object' && (commit.success === true || commit.success === false)) {
					cohortCommitOutcomes[peerId] = commit;
				}
			}
			return {
				record: result,
				localExecuted,
				...(localPendResult === undefined ? {} : { localPendResult }),
				...(localCommitResult === undefined ? {} : { localCommitResult }),
				...(Object.keys(cohortPendRefusals).length === 0 ? {} : { cohortPendRefusals }),
				...(Object.keys(cohortCommitOutcomes).length === 0 ? {} : { cohortCommitOutcomes })
			};
		} finally {
			const stored = this.transactions.get(messageHash);
			const retrySnapshot = stored?.retry ? {
				attempt: stored.retry.attempt,
				pending: Array.from(stored.retry.pendingPeers ?? [])
			} : undefined;
			log('cluster-tx:complete', {
				messageHash,
				finalPromises: stored ? Object.keys(stored.record.promises ?? {}) : undefined,
				finalCommits: stored ? Object.keys(stored.record.commits ?? {}) : undefined,
				retry: retrySnapshot
			});
			// A live retry still owns the release: it holds the record it is re-sending, and whichever
			// way it ends (all peers commit, or the budget runs out) releases the entry then.
			if (!stored?.retry) {
				this.releaseTransaction(messageHash, 'complete');
			}
		}
	}

	/**
	 * Executes the full transaction process
	 */
	private async executeTransaction(peers: ClusterPeers, record: ClusterRecord, localWriter: boolean): Promise<ClusterRecord> {
		const peerCount = Object.keys(peers).length;

		// Validate against minimum cluster size
		if (peerCount < this.cfg.minAbsoluteClusterSize) {
			const validated = await this.validateSmallCluster(peerCount, peers);
			if (!validated) {
				log('cluster-tx:reject-too-small', {
					peerCount,
					minRequired: this.cfg.minAbsoluteClusterSize
				});
				throw new Error(`Cluster size ${peerCount} below minimum ${this.cfg.minAbsoluteClusterSize} and not validated`);
			}
			log('cluster-tx:small-cluster-validated', { peerCount });
		}

		// Check configured cluster size
		if (!this.cfg.allowClusterDownsize && peerCount < this.cfg.clusterSize) {
			log('cluster-tx:reject-downsize', { peerCount, required: this.cfg.clusterSize });
			throw new Error(`Cluster size ${peerCount} below configured minimum ${this.cfg.clusterSize}`);
		}

		// Collect promises with super-majority requirement
		const promised = await this.collectPromises(peers, record, localWriter);
		const superMajority = Math.ceil(peerCount * this.cfg.superMajorityThreshold);

		// Count approvals, rejections and the three RETRYABLE refusals separately. A `conflict` vote is a
		// member saying "not now — I hold the race winner"; a `held` vote is a member saying "not now —
		// a different unresolved action holds these blocks in my storage"; an `out-of-space` vote is a
		// member saying "not now — I have no room". None may count toward
		// approvals OR rejections, or a transient refusal would masquerade as a validator rejection
		// (permanent) or as silence (indistinguishable from an unreachable cohort) — both wrong.
		const promises = promised.record.promises;
		const approvalCount = Object.values(promises).filter(sig => sig.type === 'approve').length;
		const rejectionCount = Object.values(promises).filter(sig => sig.type === 'reject').length;
		const conflictCount = Object.values(promises).filter(sig => sig.type === 'conflict').length;
		const heldCount = Object.values(promises).filter(sig => sig.type === 'held').length;
		const outOfSpacePeers = Object.entries(promises).flatMap(([peerId, sig]) => sig.type === 'out-of-space' ? [peerId] : []);

		// Check if rejections make super-majority impossible
		// If more than (peerCount - superMajority) nodes reject, we can never reach super-majority
		const maxAllowedRejections = peerCount - superMajority;
		// Whether the merged record itself PROVES super-majority unreachable — the same sum a member
		// re-derives as `ConflictSuperseded`/`Rejected` from the signed votes, which is what makes an
		// abandonment broadcast proof-carrying rather than an unauthenticated "forget this".
		const refusalsProveUnreachable = rejectionCount + conflictCount + heldCount + outOfSpacePeers.length > maxAllowedRejections;
		if (rejectionCount > maxAllowedRejections) {
			const rejectReasonsByPeer = Object.fromEntries(Object.entries(promises)
				.flatMap(([peerId, sig]) => sig.type === 'reject' ? [[peerId, sig.rejectReason ?? 'unknown'] as const] : []));
			const rejectReasons = Object.entries(rejectReasonsByPeer)
				.map(([peerId, reason]) => `${peerId}: ${reason}`)
				.join('; ');
			const memberClocks = expiryRejectionClocks(promises);
			const validity = validityRejectionOf(promises);
			log('cluster-tx:rejected-by-validators', {
				messageHash: record.messageHash,
				peerCount,
				rejections: rejectionCount,
				maxAllowed: maxAllowedRejections,
				reasons: rejectReasons,
				...(memberClocks === undefined ? {} : { expiredAt: memberClocks, expiration: record.message.expiration }),
				...(validity === undefined ? {} : { invalid: validity.refusals.length })
			});
			this.updateTransactionRecord(promised.record, 'rejected-by-validators');
			// Abandoning here without telling anyone leaves every member that voted holding this
			// transaction in its own reservation table, blocking its blocks until that member's
			// staleness sweep fires — and each retry we throw back to the caller plants a fresh
			// reservation, so the block never frees. The merged record carries enough signed
			// rejections to *prove* the transaction is dead, so replaying it to the cohort makes
			// every member recompute `Rejected` and clear immediately. Proof-carrying, so a member
			// need not trust us: it verifies the signatures it is shown.
			this.broadcastAbandonment(promised.record, 'rejected-by-validators');
			if (memberClocks !== undefined && record.message.expiration !== undefined) {
				// The db-core class, not a `ValidatorRejectionError`: nobody judged the write, and
				// `CoordinatorRepo` returns it to the writer as a refusal before its validator-rejection
				// classifiers run (see the class).
				const coordinatorClock = Date.now();
				throw new TransactionExpiredError({ expiration: record.message.expiration, memberClocks, coordinatorClock }, coordinatorClock);
			}
			throw new ValidatorRejectionError(
				`Transaction rejected by validators (${rejectionCount}/${peerCount} rejected): ${rejectReasons}`,
				rejectReasonsByPeer,
				validity);
		}

		// A conflict-answered shortfall is a LOST RACE, not a validator verdict and not silence.
		// Checked after the rejection threshold (a genuine validator rejection still wins) and
		// before the generic shortfall (which must stay reserved for the genuinely-silent cohort).
		if (conflictCount > 0 && approvalCount < superMajority) {
			const conflicts = Object.fromEntries(Object.entries(promises)
				.flatMap(([peerId, sig]) => sig.type === 'conflict' ? [[peerId, sig.conflictWith] as const] : []));
			log('cluster-tx:conflict-race-lost', {
				messageHash: record.messageHash,
				peerCount,
				approvals: approvalCount,
				rejections: rejectionCount,
				conflicts,
				superMajority
			});
			this.updateTransactionRecord(promised.record, 'conflict-race-lost');
			// Broadcast only when the merged record itself PROVES the transaction can no longer reach
			// super-majority (members re-derive ConflictSuperseded/Rejected from the signed votes and
			// clear their reservations immediately). Below that bar the record proves nothing and a
			// broadcast would be the unauthenticated "forget this" the shortfall NOTE below refuses.
			if (refusalsProveUnreachable) {
				this.broadcastAbandonment(promised.record, 'conflict-race-lost');
			}
			throw new ConflictRaceLostError(
				`Conflict race lost: ${conflictCount}/${peerCount} member(s) hold a conflicting winner (${approvalCount}/${superMajority} approvals)`,
				conflicts);
		}

		// A `held`-answered shortfall is the OTHER retryable refusal: the pend queued behind a rival's
		// unresolved reservation. Checked after the conflict branch so a lost race still wins when both
		// answer — a conflict vote names the winning transaction's messageHash, which is strictly more
		// actionable than an action id — and, like it, before the generic shortfall, which must stay
		// reserved for the genuinely-silent cohort.
		if (heldCount > 0 && approvalCount < superMajority) {
			const heldBy = Object.fromEntries(Object.entries(promises)
				.flatMap(([peerId, sig]) => sig.type === 'held' ? [[peerId, sig.heldBy] as const] : []));
			log('cluster-tx:pend-blocks-held', {
				messageHash: record.messageHash,
				peerCount,
				approvals: approvalCount,
				rejections: rejectionCount,
				heldBy,
				superMajority
			});
			this.updateTransactionRecord(promised.record, 'pend-blocks-held');
			if (refusalsProveUnreachable) {
				this.broadcastAbandonment(promised.record, 'pend-blocks-held');
			}
			throw new BlocksHeldError(
				`Pend blocks held: ${heldCount}/${peerCount} member(s) hold an unresolved rival action (${approvalCount}/${superMajority} approvals)`,
				heldBy);
		}

		// An `out-of-space`-answered shortfall is the THIRD retryable refusal: members with no storage
		// left refused to take the pend. Checked after the conflict and held branches — each of those
		// names a rival, which is strictly more actionable than "a member is full" — and, like them,
		// before the generic shortfall, which must stay reserved for the genuinely-silent cohort.
		//
		// Only a PEND record reaches here with such votes: they come from
		// `ClusterMember.validatePendOperations`, which inspects pend operations only, so
		// `CoordinatorRepo.commit` never meets one — exactly as `BlocksHeldError` documents for itself.
		if (outOfSpacePeers.length > 0 && approvalCount < superMajority) {
			log('cluster-tx:cohort-out-of-space', {
				messageHash: record.messageHash,
				peerCount,
				approvals: approvalCount,
				rejections: rejectionCount,
				outOfSpace: outOfSpacePeers,
				superMajority
			});
			this.updateTransactionRecord(promised.record, 'cohort-out-of-space');
			if (refusalsProveUnreachable) {
				this.broadcastAbandonment(promised.record, 'cohort-out-of-space');
			}
			throw new CohortOutOfSpaceError({
				peerIds: outOfSpacePeers,
				approvals: approvalCount,
				peerCount,
				needed: superMajority
			});
		}

		if (peerCount > 1 && approvalCount < superMajority) {
			log('cluster-tx:supermajority-failed', {
				messageHash: record.messageHash,
				peerCount,
				approvals: approvalCount,
				rejections: rejectionCount,
				superMajority,
				threshold: this.cfg.superMajorityThreshold
			});
			this.updateTransactionRecord(promised.record, 'supermajority-failed');
			// NOTE: deliberately NOT broadcast, unlike the rejected-by-validators branch above. With
			// conflict-answered shortfalls peeled off above, we get here only because peers did not
			// answer at all, so the record carries no signed evidence that the transaction is dead — a
			// broadcast would be an unauthenticated "forget this" that any caller could use to clear a
			// live transaction out of a member's reservation table. Members that DID vote are freed by
			// their own staleness sweep instead.
			// NOTE: `PromiseShortfallError`'s message is the sentence this branch has always thrown, kept
			// byte-identical because a downstream repository (sereus cadre-core control-write-retry)
			// matches it to retry a genuinely-silent cohort. Consumers here test `instanceof
			// PromiseShortfallError`, or `isShortfallFailure` on the refusal `CoordinatorRepo.pend`
			// returns for it — never the text. Never fold `conflict`, `held` or `out-of-space` votes into
			// its rejection count: they are peeled off above.
			throw new PromiseShortfallError({
				approvals: approvalCount,
				rejections: rejectionCount,
				peerCount,
				needed: superMajority,
				silentPeers: Object.keys(peers).filter(peerId => promises[peerId] === undefined),
			});
		}

		// Mark as disputed when minority rejections exist but super-majority approves
		if (rejectionCount > 0 && approvalCount >= superMajority) {
			const rejectingPeers: string[] = [];
			const rejectReasons: { [peerId: string]: string } = {};
			for (const [peerId, sig] of Object.entries(promises)) {
				if (sig.type === 'reject') {
					rejectingPeers.push(peerId);
					rejectReasons[peerId] = sig.rejectReason ?? 'unknown';
				}
			}
			// NOTE: an expiry vote (a reject carrying `expiredAt`) lands here too when it is a minority.
			// It is a clock disagreement, not a validity judgement: if the dispute subsystem is ever wired
			// (see the dormancy note below), filter expiry votes out of `disputeEvidence` rather than offer
			// them to arbitration as evidence that the transaction is invalid.
			promised.record.disputed = true;
			promised.record.disputeEvidence = { rejectingPeers, rejectReasons };
			log('cluster-tx:disputed', {
				messageHash: record.messageHash,
				rejectingPeers,
				rejectReasons,
				approvalCount,
				rejectionCount,
				peerCount
			});
			// [dispute-subsystem-dormant] Evidence is computed and persisted but initiateDispute() is
			// intentionally NOT called here. Dispute origination stays dormant pending arbitrator-set
			// anchoring — without it a forged synthetic cohort passes resolution.
			// Gate: tickets/backlog/hardening/invalidation-live-wiring-requires-arbitrator-set-anchoring
			// Wiring plan: tickets/backlog/feat-dispute-subsystem-live-activation
		}

		this.persistCoordinatorState(promised.record.messageHash, promised.record, 'committing');
		return await this.commitTransaction(promised.record);
	}

	/**
	 * The block's cohort peer ids as currently derivable. Empty when the cohort did not resolve
	 * ({@link resolveCohort}: `findCluster` threw, or named nobody), so a caller branching on
	 * `length <= 1` is also taking the degraded-routing branch. Derived from `resolveCohort` rather
	 * than re-deriving the cohort, so there is exactly one lookup rule.
	 */
	async getClusterPeerIds(blockId: BlockId): Promise<string[]> {
		const cohort = await this.resolveCohort(blockId);
		return cohort.resolved ? [...cohort.peerIds] : [];
	}

	/** {@link getClusterPeerIds}, counted. Derived from it rather than re-deriving the cohort, so the
	 *  size a caller branches on and the ids it logs can never come from two different rules. */
	async getClusterSize(blockId: BlockId): Promise<number> {
		return (await this.getClusterPeerIds(blockId)).length;
	}

	/**
	 * Validate that a small cluster size is legitimate by querying remote peers
	 * for their network size estimates. Returns true if estimates roughly agree.
	 */
	private async validateSmallCluster(localSize: number, _peers: ClusterPeers): Promise<boolean> {
		// If we have FRET and it shows confident estimate
		if (this.fretService) {
			try {
				const estimate = this.fretService.getNetworkSizeEstimate();
				if (estimate.confidence > 0.5) {
					// Check if FRET estimate roughly matches observed cluster size
					const orderOfMagnitude = Math.floor(Math.log10(estimate.size_estimate + 1));
					const localOrderOfMagnitude = Math.floor(Math.log10(localSize + 1));

					// If within same order of magnitude, accept it
					if (Math.abs(orderOfMagnitude - localOrderOfMagnitude) <= 1) {
						log('cluster-tx:small-cluster-validated-by-fret', {
							localSize,
							fretEstimate: estimate.size_estimate,
							confidence: estimate.confidence,
							sources: estimate.sources
						});
						return true;
					}
				}
			} catch (err) {
				// Ignore errors
			}
		}

		// Fallback: with no confident network-size estimate, fail CLOSED by default.
		// An undersized cluster with no way to justify its size is unsafe (a lone/
		// near-lone node could rubber-stamp its own writes), so reject unless the
		// operator has explicitly opted in via allowUnvalidatedSmallCluster (e.g.
		// single-node / local dev knowingly running below the floor).
		const admit = this.cfg.allowUnvalidatedSmallCluster ?? false;
		log('cluster-tx:small-cluster-no-confident-estimate', {
			localSize,
			reason: 'no-confident-network-size-estimate',
			admit
		});
		return admit;
	}

	/**
	 * The promise round: this node's own member votes first, in process, and the record that fans out
	 * to the remote members carries that vote ({@link prevoteLocalPromise}).
	 *
	 * The pre-vote is what makes `resolveRace` (`packages/db-p2p/src/cluster/race-resolution.ts`) the
	 * arbiter it is documented to be. Its first comparison is the count of `approve` promise votes, and
	 * a vote-less record loses that comparison to any rival a member has already voted on — including
	 * the member's own coordinator's write. So a fan-out that went out unvoted decided every first-round
	 * collision by arrival order, and the priority and message-hash tie-breaks below the count never ran.
	 * On a two-member cohort where each writer coordinates through its own node that was a guaranteed
	 * double loss: each member held its own coordinator's record and refused the other's, neither write
	 * reached the promise bar, and both writers backed off and re-drove. With both records carrying one
	 * approval the counts tie, the tie-breaks run, and every member computes the same winner
	 * (docs/correctness.md Theorem 9).
	 *
	 * **A member's commit signature is kept from this round only when it was signed over the final promise
	 * map** ({@link keepCommitsSignedOverRecordPromises}, the rule every round uses). A member signs its
	 * commit as soon as its view of the record shows a super-majority of approved promises, and at the
	 * default threshold that happens while answering this round only in a two-member cohort (this node's
	 * pre-vote plus the member's own promise). Kept, it lets this node's member reach consensus on its
	 * pre-sign ({@link commitTransaction}) without a commit round.
	 *
	 * The keep runs after every answered promise is merged, and nothing merges a promise after it: the
	 * commit round runs only on a decided record, neither this node's member nor any other adds a promise
	 * to one (`ClusterMember.getTransactionPhase`), and a straggler's promise is never merged
	 * ({@link onStragglerAnswer}), so a kept signature stays valid. Keep all three true.
	 *
	 * **The round stops waiting once the answers decide it** ({@link promiseRoundDecided}): when the
	 * approvals reach super-majority, or when the approvals plus every member still unanswered could not.
	 * Members unanswered then are stragglers, owed the record in the background ({@link adoptStragglers});
	 * {@link executeTransaction} classifies the outcome on the votes in hand. At the default threshold a
	 * round succeeds without a member's answer only from four members up: a cohort of two or three needs
	 * every promise to proceed, though one that fails fast can still put the bar out of reach early.
	 */
	private async collectPromises(peers: ClusterPeers, record: ClusterRecord, localWriter: boolean): Promise<{ record: ClusterRecord }> {
		const peerIds = Object.keys(peers);
		const summary: ClusterLogPeerOutcome[] = [];
		if (verbose) {
			const peerDetail = peerIds.map(id => ({
				id: id.substring(0, 12),
				addrs: peers[id]?.multiaddrs?.length ?? 0
			}));
			log('cluster-tx:promise-peers', { messageHash: record.messageHash, peers: peerDetail });
		}
		// Self votes first, and its outcome IS its outcome for the round — success or throw. The round
		// then leaves it out, so the local member is invoked exactly once in the promise phase, which is
		// the contract `cluster-coordinator-promise-retry.spec.ts` pins ("does NOT retry the LOCAL
		// cluster on a throw"): a local throw is a real fault, and re-including self on that path would
		// call it a second time.
		const selfId = this.localCluster?.peerId.toString();
		const prevote = await this.prevoteLocalPromise(record, localWriter);
		if (prevote) summary.push(prevote);
		const roundPeers = prevote ? peerIds.filter(id => id !== selfId) : peerIds;
		// Each remote request gets `promiseImmediateRetries` in-line re-attempts before it counts as a
		// failure: a remote promise rides a libp2p stream that a relayed (limited) connection can reset
		// transiently, and without the retry a single relayed reset drops the peer and sinks
		// super-majority (the commit broadcast already has the same guard). Every peer here is remote:
		// `record.peers` is the map `peerIds` was taken from, so the only local member this round could
		// have held is the one the pre-vote above just removed. A snapshot is sent, because a straggler's
		// request is still on its way after `record` takes the round's promises.
		const payload: ClusterRecord = { ...record };
		const requests = new Map(roundPeers.map(peerId => {
			log('cluster-tx:promise-request', { messageHash: record.messageHash, peerId, isLocal: false });
			return [peerId, this.deliver(payload, peerId, this.promiseImmediateRetries, 'promise')] as const;
		}));
		const superMajority = Math.ceil(peerIds.length * this.cfg.superMajorityThreshold);
		const { answered, stragglers } = await this.awaitRound(record, 'promise', requests, promiseRoundDecided(record, superMajority));
		for (const { peerId, success, response, error } of answered) {
			log('cluster-tx:promise-response', {
				messageHash: record.messageHash,
				peerId,
				success,
				...(success ? { returnedPromises: Object.keys(response?.promises ?? {}), returnedCommits: Object.keys(response?.commits ?? {}) } : { error })
			});
			summary.push({ peerId, success, ...(error === undefined ? {} : { error }) });
			// Only a member the round waited for is penalised: it was needed. A straggler never is.
			if (!success) this.reputation?.reportPeer(peerId, PenaltyReason.ConsensusTimeout, `promise:${record.messageHash}`);
		}
		log('cluster-tx:promise-summary', {
			messageHash: record.messageHash,
			successes: summary.filter(entry => entry.success).map(entry => entry.peerId),
			failures: summary.filter(entry => !entry.success),
			stragglers: [...stragglers.keys()]
		});

		// Merge the answered promises into the record. A straggler's promise never is, whenever it comes:
		// once decided, a promise added to the map would void every commit signed over it.
		for (const { response } of answered) {
			if (response === undefined) continue;
			if (typeof record.suggestedClusterSize === 'number' && typeof response.suggestedClusterSize === 'number') {
				const expected = response.suggestedClusterSize;
				const actual = peerIds.length;
				const maxDiff = Math.ceil(Math.max(1, expected * this.cfg.clusterSizeTolerance));
				if (Math.abs(actual - expected) > maxDiff) {
					log('cluster-tx:size-variance', { expected, actual, tolerance: this.cfg.clusterSizeTolerance });
				}
			}
			record.promises = { ...record.promises, ...response.promises };
		}
		log('cluster-tx:promise-merge', {
			messageHash: record.messageHash,
			mergedPromises: Object.keys(record.promises ?? {})
		});
		keepCommitsSignedOverRecordPromises(record, answered, 'promise');
		this.updateTransactionRecord(record, 'after-promises');
		return { record };
	}

	/**
	 * Have this node's own member cast its promise vote on `record`, in process, before the record
	 * fans out, and merge its vote into `record`. The promise-round twin of {@link presignLocalCommit},
	 * and the reason {@link collectPromises} runs it is in that method's own comment.
	 *
	 * Returns the member's outcome for the round's summary — which is where the caller's per-peer
	 * logging and reputation accounting read it — on BOTH paths, so the round leaves self out whether
	 * the member voted or threw. That is the difference from {@link presignLocalCommit}, which returns
	 * `false` on a throw and lets the round include self: the commit round has the consensus broadcast
	 * and the commit-retry timer behind it, while the promise phase's contract is that the local member
	 * is invoked exactly ONCE — a local throw is a real fault (validation / merge / consensus), not
	 * transport churn worth a second call. `undefined` means there is no local member in this cohort
	 * (some test wiring), and the round then runs over every peer unchanged.
	 *
	 * Only `promises` is merged, not `commits`. A commit signature normally cannot exist yet: a member
	 * signs one only on a super-majority of approved promises, and one vote is that only in a cohort of
	 * one, which `CoordinatorRepo`'s solo path keeps away from this class. Were one to arrive anyway — a
	 * cohort that shrank between `resolveCohort` and {@link getClusterForBlock}, admitted by
	 * `allowUnvalidatedSmallCluster` — it is signed over the map before any remote promise is merged, so
	 * the rule for commit signatures ({@link keepCommitsSignedOverRecordPromises}) would not keep it
	 * either. The member reaches consensus and applies during the pre-vote, and the dropped
	 * signature is re-collected by {@link presignLocalCommit}, as it was when self voted inside the round.
	 */
	private async prevoteLocalPromise(record: ClusterRecord, localWriter: boolean): Promise<ClusterLogPeerOutcome | undefined> {
		const selfId = this.localCluster?.peerId.toString();
		if (selfId === undefined || !(selfId in record.peers)) {
			return undefined;
		}
		log('cluster-tx:promise-request', { messageHash: record.messageHash, peerId: selfId, isLocal: true, prevote: true });
		try {
			// A copy, so the member cannot mutate the record the fan-out is about to send.
			//
			// This call is the ONLY way the fact that the pend came from the program on this machine
			// reaches a promise vote — so the exemption covers a write this node coordinates and no
			// other (`refusesPendForSpace`, which argues that boundary). A member built as a bare
			// `ICluster` double has no such entry point and is asked exactly as before.
			const member = this.localCluster!;
			const response = localWriter && member.updateFromLocalWriter
				? await member.updateFromLocalWriter({ ...record })
				: await member.update({ ...record });
			record.promises = { ...record.promises, ...response.promises };
			log('cluster-tx:promise-response', {
				messageHash: record.messageHash,
				peerId: selfId,
				success: true,
				prevote: true,
				returnedPromises: Object.keys(response.promises ?? {}),
				returnedCommits: Object.keys(response.commits ?? {})
			});
			return { peerId: selfId, success: true };
		} catch (err) {
			log('cluster-tx:promise-response', { messageHash: record.messageHash, peerId: selfId, success: false, prevote: true, error: err });
			this.reputation?.reportPeer(selfId, PenaltyReason.ConsensusTimeout, `promise:${record.messageHash}`);
			return { peerId: selfId, success: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	/**
	 * The commit round, then the consensus delivery. Runs once the promise round reached super-majority.
	 *
	 * **This node's own member votes to commit first, in process, and its signature rides on the commit
	 * round** ({@link presignLocalCommit}). A remote member receiving that record adds its own commit,
	 * and in a cohort of two (2 of 2) or three (2 of 3) that is already the strict majority its phase
	 * loop needs for consensus, so it applies in the same delivery and answers with its apply report
	 * stamped on. What a member accepts does not change: it reaches consensus only on commit signatures
	 * it verified, and it signed its own commit only after seeing a super-majority of approved promises.
	 * It is the same kind of record the consensus broadcast carries, arriving one round earlier. In a
	 * cohort of four or more the coordinator's commit plus one member's is short of a majority, so
	 * nobody applies on receipt and the broadcast below works as it always did.
	 *
	 * Once the merged commits reach the majority, {@link broadcastMergedRecord} delivers the record to
	 * this node's member and then only to the remote members still needing it
	 * ({@link membersAwaitingConsensus}). With every remote member healthy in a small cohort that list is
	 * empty, so a consensus operation costs each remote member two calls (promise, commit) instead of
	 * three. When the pre-sign is unavailable the round runs as it did before — every member in
	 * parallel, this node's included — and the broadcast then reaches every member.
	 *
	 * **There is no commit round when the pre-sign completes the majority.** That happens when the record
	 * already carries remote commit signatures kept from the promise round
	 * ({@link keepCommitsSignedOverRecordPromises}) — at the default thresholds, in a two-member cohort.
	 * This node's member then reaches consensus and applies during its pre-sign, and every remote member
	 * is owed only the consensus delivery ({@link deliverDecidedWithoutCommitRound}), so the operation
	 * still costs each remote member two calls, the second being the delivery — or one, when a pend's
	 * delivery rides on its commit ({@link deferPendDelivery}). The order members apply in is then
	 * this node's first and the remote ones after, the order a cohort of four or more already uses, whose
	 * behind-member reconciles {@link broadcastMergedRecord} covers.
	 *
	 * **The round stops waiting once the merged commits reach the majority, or once they no longer can**
	 * ({@link commitRoundDecided}): a remote member still unanswered then is a straggler, owed the record in
	 * the background ({@link adoptStragglers}). The round never sends to a member a promise-round request is
	 * still riding to ({@link targetsNow}). Sent the commit round as well, it could take the two in either
	 * order, and a commit-round record processed first has it sign and clear the transaction, after which
	 * the stale promise request plants a fresh reservation (`activeTransactions`) that nothing clears until
	 * the broadcast. Super-majority is at least a simple majority, so the members that answered the promise
	 * round can carry the commit majority alone.
	 */
	private async commitTransaction(record: ClusterRecord): Promise<ClusterRecord> {
		const selfId = this.localCluster?.peerId.toString();
		const presigned = await this.presignLocalCommit(record);
		if (presigned && this.hasCommitMajority(record)) {
			return await this.deliverDecidedWithoutCommitRound(record);
		}
		const roundPeers = this.targetsNow(record, Object.keys(record.peers).filter(id => !presigned || id !== selfId));
		const { answered, stragglers } = await this.collectCommits(record, roundPeers);
		// A member can reach consensus during THIS round (see above), so its apply report arrives on
		// these responses. The broadcast's copy wins on overlap, being the later of the two.
		mergeApplyOutcomes(record, collectApplyOutcomes(answered));
		keepCommitsSignedOverRecordPromises(record, answered, 'commit');
		this.foldBufferedAnswers(record);
		log('cluster-tx:commit-merge', {
			messageHash: record.messageHash,
			presigned,
			mergedCommits: Object.keys(record.commits),
			...(stragglers.size === 0 ? {} : { stragglers: [...stragglers.keys()] })
		});
		this.updateTransactionRecord(record, 'after-commit');

		if (!this.hasCommitMajority(record)) {
			// Owed: every member of the round whose commit the record does not hold — one whose delivery
			// failed, one that answered with a commit the rule above could not keep, and a straggler — and
			// every member a promise-round request is still riding to.
			const owed = this.owedAfterRounds(record, roundPeers.filter(peerId => record.commits[peerId] === undefined));
			this.updateTransactionRecord(record, 'commit-short');
			this.scheduleOrClearRetry(record, owed);
			return record;
		}
		log('cluster-tx:commit-majority-reached', {
			messageHash: record.messageHash,
			commitCount: Object.keys(record.commits).length,
			peerCount: Object.keys(record.peers).length,
			threshold: this.cfg.simpleMajorityThreshold
		});
		// This node's member is not in the list: the broadcast decides its delivery itself.
		return await this.deliverConsensus(record, this.targetsNow(record, membersAwaitingConsensus(answered.filter(d => d.peerId !== selfId))));
	}

	/**
	 * The consensus delivery of a record whose majority this node's pre-sign completed, so no remote
	 * member has applied it: every remote member is sent it — or, for a pend that may wait for its
	 * commit, owed it ({@link deferPendDelivery}).
	 */
	private async deliverDecidedWithoutCommitRound(record: ClusterRecord): Promise<ClusterRecord> {
		const selfId = this.localCluster?.peerId.toString();
		log('cluster-tx:commit-round-skipped', { messageHash: record.messageHash, commits: Object.keys(record.commits) });
		const remote = this.targetsNow(record, Object.keys(record.peers).filter(id => id !== selfId));
		this.updateTransactionRecord(record, 'after-presign');
		if (this.mayDeferPendDelivery(record, remote)) {
			this.deferPendDelivery(record, this.owedAfterRounds(record, remote));
			return record;
		}
		return await this.deliverConsensus(record, remote);
	}

	/**
	 * Deliver a majority record to this node's member and to `awaiting` ({@link broadcastMergedRecord}),
	 * and arm the scheduled retry for whoever it did not reach: a member whose delivery failed, and every
	 * straggler still owed ({@link owedAfterRounds}).
	 */
	private async deliverConsensus(record: ClusterRecord, awaiting: readonly string[]): Promise<ClusterRecord> {
		const { failures, applyOutcomes } = await this.broadcastMergedRecord(record, awaiting);
		mergeApplyOutcomes(record, applyOutcomes);
		const owed = this.owedAfterRounds(record, failures);
		// The scheduled retry works from the stored copy, and reads its apply outcomes to decide on the
		// coordinating member's second reconcile, so it needs the broadcast's too.
		this.updateTransactionRecord(record, 'after-broadcast');
		this.scheduleOrClearRetry(record, owed);
		return record;
	}

	/**
	 * Whether the consensus delivery of `record` to `awaiting` may wait for the action's commit to carry
	 * it ({@link deferPendDelivery}). Every condition protects something:
	 * - every operation is a pend its writer marked the action's only reservation
	 *   (`PendRequest.soleReservation`), so the record carries every reservation of the action — one
	 *   collection, or a batch of all of them — and its commit is one record, sent to this node. The
	 *   other member applies the whole pend record before it votes on that commit record; if its
	 *   storage refuses any operation's pend, the refusal is kept for that operation's blocks, and the
	 *   member refuses to co-sign the commit record, which names those blocks
	 *   (`ClusterMember.validateCommitAgainstRefusedPend`). So nothing of the action is durable, and the
	 *   commit answers the writer with the refusal ({@link takeLatePendRefusals}). A pend whose action
	 *   also travels in other pend records — a write spanning several collections in separate records,
	 *   or several coordinators — is delivered at once, because its late refusal could surface after
	 *   another record's commit landed;
	 * - the cohort is two members: there this node's stored pending record answers any rival with a
	 *   `held` vote that alone denies it the promise bar, which is what makes the deferral window safe
	 *   (the first NOTE at {@link deferPendDelivery}). At the default thresholds only a two-member cohort
	 *   skips the commit round anyway; a lowered threshold can skip it in a larger one, where it is not;
	 * - this node's member applied it and its storage accepted it (`getExecutedPendResult`), so the
	 *   writer is answered on a real local reservation, and a refused or unknown local verdict is
	 *   delivered at once, as before, so the writer's cancel finds every member in the usual state;
	 * - every awaiting member can be carried to ({@link noteCarryCapability}), or its delivery would only
	 *   ever come from the timer;
	 * - the deferral is enabled, and the record's expiration is more than twice the deferral away, so the
	 *   timer's delivery never runs the record into its expiration (a member that already voted refuses
	 *   an expired delivery by throwing).
	 */
	private mayDeferPendDelivery(record: ClusterRecord, awaiting: readonly string[]): boolean {
		if (awaiting.length === 0 || this.pendDeliveryDeferralMs <= 0 || !soleReservationsOnly(record.message)) return false;
		if (Object.keys(record.peers).length !== 2) return false;
		if (record.message.expiration !== undefined && record.message.expiration - this.now() <= 2 * this.pendDeliveryDeferralMs) return false;
		const local = this.localCluster;
		if (local?.wasTransactionExecuted?.(record.messageHash) !== true || local.getExecutedPendResult?.(record.messageHash)?.success !== true) return false;
		return awaiting.every(peerId => this.carryCapablePeers.has(peerId));
	}

	/**
	 * Owe `awaiting` the consensus delivery of the pend `record` instead of sending it now: the action's
	 * commit carries it, ahead of its own record, on its first request to each member
	 * ({@link takeOwedRecords}), and the member applies the pend before it votes on the commit. That is
	 * how a single-collection write on a two-member cohort costs the other member three requests rather
	 * than four. The retry timer, armed at `pendDeliveryDeferralMs` and not counted as an attempt
	 * ({@link CommitRetryState.deferred}), sends it alone when no commit comes first — a writer that
	 * cancels, or crashes.
	 *
	 * NOTE: during the deferral the other member holds no pending record for the action: it dropped its
	 * in-memory reservation when it signed the commit, and has not applied the pend. A rival write it
	 * coordinates in that window gets its own approval, and this node's member answers `held` from the
	 * pending record it stored; on two members one `held` vote stops the rival, so the window only
	 * lengthens the stretch Theorem 9's "quorum intersection, not the reservation" argument already
	 * covers. {@link mayDeferPendDelivery} allows two members only; widening it means redoing this.
	 * NOTE: a node that crashes holding an owed delivery loses it: the durable transaction store is not
	 * wired in production (backlog `debt-a-recovered-commit-retry-restarts-its-budget`). The other member
	 * then lacks only the pending record, and the action's commit, which it applies without the pend,
	 * reconciles the revision from this node's copy.
	 * NOTE: when the commit reaches the other member through a different coordinator (this node failed
	 * between pend and commit), the member votes on the commit without the pend — it abstains on content
	 * — and its apply reconciles the revision. The owed pend that arrives afterwards is a pend of an
	 * action already committed, which `StorageRepo.pend`'s own-revision check (`isOwnRevision`) answers
	 * without storing a record (and a later revision there refuses it as stale), so only a member whose
	 * commit apply and reconcile both failed stores a pending record nothing will commit — until a
	 * replica of the revision reaches it, which removes the record (Invariant P in docs/repository.md).
	 */
	private deferPendDelivery(record: ClusterRecord, awaiting: readonly string[]): void {
		const state = this.transactions.get(record.messageHash);
		if (state === undefined) return;
		log('cluster-tx:pend-delivery-deferred', { messageHash: record.messageHash, peerIds: awaiting, delayMs: this.pendDeliveryDeferralMs });
		this.armRetry(state, awaiting, { attempt: 0, intervalMs: this.pendDeliveryDeferralMs, deferred: true });
	}

	/**
	 * Have this node's own member vote to commit on the promise-complete record, in process, before the
	 * commit round goes out, and merge its signature into `record`. True when the member answered: the
	 * round then leaves it out, and the consensus broadcast delivers it the merged record (should it
	 * have answered without a commit — its phase was not `OurCommitNeeded` — it is no worse off than
	 * in the round, where it would have answered the same). False when there is no local member in the
	 * cohort (some test wiring) or the member threw (an expired message, or `validateRecord` refused):
	 * the round then runs with it included, as it always did.
	 *
	 * The member reaches consensus here, and applies, when the record already carries remote commit
	 * signatures kept from the promise round ({@link keepCommitsSignedOverRecordPromises}) that its own
	 * completes to a majority — in a two-member cohort at the default thresholds, the ordinary path.
	 * {@link commitTransaction} then runs no commit round, and the consensus delivery skips this member as
	 * already executed. Otherwise the record carries no commit but its own, which is a majority only in a
	 * cohort of one, kept away from this class by `CoordinatorRepo`'s solo path.
	 */
	private async presignLocalCommit(record: ClusterRecord): Promise<boolean> {
		const selfId = this.localCluster?.peerId.toString();
		if (selfId === undefined || !(selfId in record.peers)) {
			return false;
		}
		try {
			const response = await this.localCluster!.update({ ...record });
			// Its commit only. The record is decided, so a member whose pre-vote threw signs without adding
			// a promise, over the map the commits already collected cover (`ClusterMember.getTransactionPhase`).
			keepCommitsSignedOverRecordPromises(record, [{ peerId: selfId, response }], 'presign');
			log('cluster-tx:commit-presign', { messageHash: record.messageHash, signed: response.commits[selfId] !== undefined });
			return true;
		} catch (err) {
			log('cluster-tx:commit-presign-error', {
				messageHash: record.messageHash,
				error: err instanceof Error ? err.message : String(err)
			});
			return false;
		}
	}

	/**
	 * Send `record` to each of `peerIds` for its commit vote, and stop waiting once the answers decide the
	 * round ({@link commitRoundDecided}). This node's member, when the round includes it (its pre-sign
	 * threw), answers first, awaited: the local member is never a straggler. No per-peer immediate retry:
	 * a failure here is recovered by the consensus broadcast's in-line retry and the scheduled
	 * commit-retry timer. (The promise round has no such backstop, which is why `collectPromises` gets
	 * the immediate retry instead.) A member that failed before the round was decided is penalised; a
	 * straggler never is.
	 */
	private async collectCommits(record: ClusterRecord, peerIds: readonly string[]): Promise<DecidedRound> {
		if (verbose) {
			const peerDetail = peerIds.map(id => ({
				id: id.substring(0, 12),
				addrs: record.peers[id]?.multiaddrs?.length ?? 0
			}));
			log('cluster-tx:commit-peers', { messageHash: record.messageHash, peers: peerDetail });
		}
		// A snapshot: the members answer from the record as sent, and `record` is merged into after the
		// round is decided, while a straggler's request may still be on its way.
		const payload: ClusterRecord = { ...record };
		const selfId = this.localCluster?.peerId.toString();
		const request = (peerId: string): Promise<MemberDelivery> => {
			log('cluster-tx:commit-request', { messageHash: record.messageHash, peerId, isLocal: peerId === selfId });
			return this.deliver(payload, peerId, 0, 'commit');
		};
		const local = selfId !== undefined && peerIds.includes(selfId) ? [await request(selfId)] : [];
		const remote = new Map(peerIds.filter(peerId => peerId !== selfId).map(peerId => [peerId, request(peerId)] as const));
		const decided = commitRoundDecided(record, this.commitMajority(record));
		const round = await this.awaitRound(record, 'commit', remote, (answered, outstanding) => decided([...local, ...answered], outstanding));
		const answered = [...local, ...round.answered];
		for (const { peerId, success } of answered) {
			if (!success) this.reputation?.reportPeer(peerId, PenaltyReason.ConsensusTimeout, `commit:${record.messageHash}`);
		}
		log('cluster-tx:commit-summary', {
			messageHash: record.messageHash,
			successes: answered.filter(d => d.success).map(d => d.peerId),
			failures: answered.filter(d => !d.success).map(({ peerId, error }) => ({ peerId, error })),
			stragglers: [...round.stragglers.keys()]
		});
		return { answered, stragglers: round.stragglers };
	}

	/** The commit signatures a record needs to prove the commit: a simple majority (>50%) of its cohort. */
	private commitMajority(record: ClusterRecord): number {
		return Math.floor(Object.keys(record.peers).length * this.cfg.simpleMajorityThreshold) + 1;
	}

	/** Whether `record`'s commit signatures reach the simple majority (>50%) that proves the commit. */
	private hasCommitMajority(record: ClusterRecord): boolean {
		return Object.keys(record.commits).length >= this.commitMajority(record);
	}

	/** Schedule a commit retry for `missingPeers`, or clear any pending one when nobody is missing. */
	private scheduleOrClearRetry(record: ClusterRecord, missingPeers: string[]): void {
		if (missingPeers.length > 0) {
			this.scheduleCommitRetry(record.messageHash, record, missingPeers);
		} else {
			this.clearRetry(record.messageHash);
		}
	}

	/**
	 * One {@link updateMember} call whose failure is logged and returned rather than thrown, so a
	 * parallel round can read every member's answer.
	 */
	private async deliver(record: ClusterRecord, peerId: string, immediateRetries: number, phase: string): Promise<MemberDelivery> {
		try {
			return { peerId, success: true, response: await this.updateMember(peerId, record, immediateRetries, phase) };
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			log('cluster-tx:member-delivery-error', { messageHash: record.messageHash, peerId, phase, error });
			return { peerId, success: false, error };
		}
	}

	/**
	 * Deliver the consensus record — carrying a majority of commit signatures — to the members that
	 * still have to apply it: this node's own member first, awaited, unless it already applied
	 * ({@link deliverToLocalMember}); then `remoteTargets` in parallel. Each remote delivery gets
	 * `commitBroadcastImmediateRetries` in-line re-attempts before it counts as failed: the connection
	 * the commit round used is usually still warm, so an immediate retry recovers most transient stream
	 * errors without falling back to the scheduled retry timer. This node's member is invoked exactly
	 * once — a local failure is a real fault, not a transient one.
	 *
	 * **Delivery order is load-bearing: this node's own member first, then the remote members.** A
	 * member that is behind (it never saw the pend, or holds no base for the block) reconciles the
	 * committed revision from `record.peers` during its apply. Once the coordinating member has applied
	 * it holds the revision, and its copy carries the cohort's commit proof (`buildBlockCommitProof`),
	 * which `createReconcileBlock` accepts from a single holder, so a whole cohort of behind members can
	 * heal from it. This is also why `remoteTargets` includes members that have ALREADY applied but
	 * report a refused commit: in a cohort of three (or of two, when the pre-sign did not complete the
	 * majority) a remote member applies on receipt of the commit round ({@link commitTransaction}),
	 * before this node's member, so a behind one reconciled while nobody held the revision. Sending it
	 * the record again now gives it another reconcile (`ClusterMember.handleAlreadyExecuted`), and its
	 * answer carries the refreshed verdict. A coordinator outside `record.peers` is not a reconcile
	 * target and gains nothing from this order; the durability gate in `CoordinatorRepo.commit` is what
	 * makes that shape refuse rather than acknowledge.
	 *
	 * The mirror case — the coordinating member is ITSELF behind — heals on its own in a cohort of
	 * three: a remote member applied during the commit round, so this node's member finds a holder on
	 * its first reconcile. Where no remote member has applied yet — a cohort of four or more, where
	 * nobody applies on receipt, and a two-member cohort, where this node's member applies during its
	 * pre-sign and no commit round runs — that first reconcile runs before anyone holds the revision and
	 * retains a refusal. So once a remote member reports holding the revision, this node's member gets
	 * one more reconcile (`reconcileRefusedCommit`). The member skips it unless its retained refusal has
	 * the behind shape, so only a behind coordinator pays the extra fetch. It finishes before this
	 * method returns, so `executeClusterTransaction` reads the refreshed verdict.
	 *
	 * **The remote deliveries stop being waited for once a strict majority of the cohort holds the record,
	 * or once no outstanding answer could make one** ({@link broadcastDecided}, counting with the
	 * durability gate's own `isDurableMajority`), so finishing early never leaves `CoordinatorRepo.commit`
	 * short of a majority one more answer would have made. A member still unanswered then is a straggler,
	 * owed the record in the background ({@link adoptStragglers}); the second reconcile above runs on the
	 * answers in hand.
	 */
	private async broadcastMergedRecord(record: ClusterRecord, remoteTargets: readonly string[]): Promise<{ failures: string[]; applyOutcomes?: ClusterRecord['applyOutcomes'] }> {
		const local = await this.deliverToLocalMember(record);
		// A snapshot, since a straggler's request may still be on its way when `record` is next written.
		const payload: ClusterRecord = { ...record };
		const requests = new Map(remoteTargets.map(peerId =>
			[peerId, this.deliver(payload, peerId, this.commitBroadcastImmediateRetries, 'commit-broadcast')] as const));
		const selfId = this.localCluster?.peerId.toString();
		const { answered } = await this.awaitRound(record, 'broadcast', requests,
			broadcastDecided(record, selfId, this.localHolding(record, local)));
		const deliveries = local === undefined ? answered : [local, ...answered];
		// This delivery is where most members apply the operations, so their responses carry the only
		// report the coordinator ever gets of what each member's OWN storage said. Collecting it here is
		// what lets a pend refused by a non-coordinating member reach the writer as a conflict instead of
		// the fabricated success that used to fork the block.
		//
		// Each peer's entry is taken from that peer's OWN response and re-keyed under the peer we asked,
		// so a member cannot report an outcome on another member's behalf by echoing a record full of
		// entries. Unsigned and advisory either way — see ClusterRecord.applyOutcomes.
		const applyOutcomes = collectApplyOutcomes(deliveries);
		// NOTE: after a healing second reconcile, `applyOutcomes[selfId].commit` still carries the
		// pre-reconcile refusal. Nothing reads the self entry today (the gate reads
		// `localCommitResult`); if anything starts to, re-stamp it from `getExecutedCommitResult` here.
		// NOTE: in a 3+ cohort this also runs when the remote holders already form a majority without
		// this member — one extra fetch that heals its copy; gate on the remote count if it ever shows up.
		if (this.localMemberHasApplied(record, local) && this.remoteMemberHolds(record, applyOutcomes)) {
			await this.reconcileLocalMemberAgain(record);
		}
		return {
			failures: deliveries.filter(d => !d.success).map(d => d.peerId),
			...(applyOutcomes === undefined ? {} : { applyOutcomes })
		};
	}

	/**
	 * Deliver `record` to this node's own member, awaited. `undefined` — nothing sent — when there is
	 * no local member in the cohort, or it has already applied the record.
	 */
	private async deliverToLocalMember(record: ClusterRecord): Promise<MemberDelivery | undefined> {
		const selfId = this.localCluster?.peerId.toString();
		if (selfId === undefined || !(selfId in record.peers) || this.localCluster!.wasTransactionExecuted?.(record.messageHash) === true) {
			return undefined;
		}
		return await this.deliver(record, selfId, 0, 'commit-broadcast');
	}

	/** This node's member is in the cohort and has applied the record: just now (`local`), or before. */
	private localMemberHasApplied(record: ClusterRecord, local: MemberDelivery | undefined): boolean {
		const selfId = this.localCluster?.peerId.toString();
		return selfId !== undefined && selfId in record.peers && (local?.success ?? true);
	}

	/** Whether any remote member reports holding the commit, on this delivery or an earlier one. */
	private remoteMemberHolds(record: ClusterRecord, latest: ClusterRecord['applyOutcomes']): boolean {
		const selfId = this.localCluster?.peerId.toString();
		const outcomes = { ...record.applyOutcomes, ...latest };
		return Object.keys(record.peers).some(id => id !== selfId && outcomes[id]?.commit?.success === true);
	}

	/**
	 * What the consensus broadcast knows of this node's own member once its delivery is done
	 * ({@link broadcastDecided}): whether it holds the record, and, if it applied without holding, that its
	 * second reconcile may yet make it a holder. Nothing for a node outside the cohort.
	 */
	private localHolding(record: ClusterRecord, local: MemberDelivery | undefined): LocalHolding {
		const applied = this.localMemberHasApplied(record, local);
		const holds = applied && holdsRecord(record.message, this.localApplyOutcome(record, local));
		return { holds, mayYetHold: applied && !holds };
	}

	/**
	 * This node's member's apply report for `record`: its retained verdicts where the member keeps them,
	 * else what it reported on this delivery's answer or an earlier one. The retained verdicts are the ones
	 * the durability gate reads (`localCommitResult`), so the broadcast counts this member as the gate will.
	 */
	private localApplyOutcome(record: ClusterRecord, local: MemberDelivery | undefined): MemberApplyOutcome | undefined {
		const member = this.localCluster;
		if (member === undefined) return undefined;
		const selfId = member.peerId.toString();
		const { messageHash } = record;
		const { pend: reportedPend, ...reported } = local?.response?.applyOutcomes?.[selfId] ?? record.applyOutcomes?.[selfId] ?? {};
		const retainedPend = member.getExecutedPendResult?.(messageHash);
		// The report carries only a conflict-shaped pend refusal, so the retained verdict is read the same way.
		const pend = retainedPend === undefined ? reportedPend : conflictPendRefusalOf({ pend: retainedPend }) && retainedPend;
		const commit = member.getExecutedCommitResult?.(messageHash);
		return {
			...reported,
			...(member.wasTransactionExecuted?.(messageHash) === true ? { executed: true } : {}),
			...(pend ? { pend } : {}),
			...(commit === undefined ? {} : { commit })
		};
	}

	/**
	 * Give this node's own member its second reconcile (see {@link broadcastMergedRecord}). The
	 * member contract is never to throw; the catch keeps a broken seam from failing a transaction
	 * the remote members already applied.
	 */
	private async reconcileLocalMemberAgain(record: ClusterRecord): Promise<void> {
		try {
			await this.localCluster?.reconcileRefusedCommit?.(record);
		} catch (err) {
			log('cluster-tx:local-reconcile-again-error', {
				messageHash: record.messageHash,
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	/**
	 * Fire-and-forget replay of an abandoned transaction's record to every peer in its cohort.
	 *
	 * Called only where the record itself proves the transaction is dead (enough signed rejections that
	 * super-majority is unreachable). Each member re-derives `TransactionPhase.Rejected` from the votes
	 * it verifies and drops the entry from its own reservation table, freeing the blocks immediately
	 * instead of after its 2 s staleness window. No new message type and no wire-format change — this is
	 * the same `update()` every other phase uses.
	 *
	 * Never awaited into the caller's throw and never rethrows: an abandonment must not turn into a
	 * *different* failure, and the staleness sweep remains the backstop if delivery fails.
	 *
	 * NOTE: a promise-round straggler ({@link adoptStragglers}) is sent this while its promise request is
	 * still on its way. Taken in the other order, the stale promise request plants a reservation after the
	 * abandonment cleared nothing, and it holds until the member's staleness sweep — the shape the escorted
	 * pend NOTE at {@link takeOwedRecords} records. If such reservations show up as `held` or `conflict`
	 * votes, send this to an in-flight member when its answer arrives instead.
	 */
	private broadcastAbandonment(record: ClusterRecord, reason: string): void {
		const peerIds = Object.keys(record.peers);
		log('cluster-tx:abandon-broadcast', { messageHash: record.messageHash, reason, peerIds });
		void Promise.all(peerIds.map(async peerIdStr => {
			try {
				await this.updateMember(peerIdStr, record, 0, 'abandon-broadcast');
			} catch (err) {
				log('cluster-tx:abandon-broadcast-error', {
					messageHash: record.messageHash,
					peerId: peerIdStr,
					error: err instanceof Error ? err.message : String(err)
				});
			}
		}));
	}

	private updateTransactionRecord(record: ClusterRecord, stage: string): void {
		const state = this.transactions.get(record.messageHash);
		if (!state) {
			log('cluster-tx:transaction-update-miss', { messageHash: record.messageHash, stage });
			return;
		}
		state.record = { ...record };
		state.lastUpdate = this.now();
		log('cluster-tx:transaction-update', {
			messageHash: record.messageHash,
			stage,
			promises: Object.keys(record.promises ?? {}),
			commits: Object.keys(record.commits ?? {})
		});
	}

	private scheduleCommitRetry(messageHash: string, _record: ClusterRecord, missingPeers: string[]): void {
		const state = this.transactions.get(messageHash);
		if (!state) {
			return;
		}
		// A deferral's timer was not a counted attempt (see `CommitRetryState.deferred`).
		const counted = state.retry?.deferred === true ? undefined : state.retry;
		const nextAttempt = (counted?.attempt ?? 0) + 1;
		if (nextAttempt > this.retryMaxAttempts) {
			log('cluster-tx:retry-abort', { messageHash, missingPeers });
			this.releaseTransaction(messageHash, 'retry-abandoned');
			return;
		}
		if (missingPeers.length === 0) {
			this.clearRetry(messageHash);
			return;
		}
		const baseInterval = counted ? Math.min(counted.intervalMs * this.retryBackoffFactor, this.retryMaxIntervalMs) : this.retryInitialIntervalMs;
		this.armRetry(state, missingPeers, { attempt: nextAttempt, intervalMs: baseInterval });
		log('cluster-tx:retry-scheduled', { messageHash, attempt: nextAttempt, missingPeers, delayMs: baseInterval });
	}

	/**
	 * Replace `state`'s retry with one owing `peers` the record, whose timer fires after `timing.intervalMs`
	 * — or, for a retry waiting on in-flight requests, after the longest retry interval.
	 */
	private armRetry(state: ClusterTransactionState, peers: readonly string[], timing: { attempt: number; intervalMs: number; deferred?: true; waitingOnInFlight?: true }): void {
		const { messageHash } = state;
		if (state.owedSince === undefined && this.hasCommitMajority(state.record)) {
			state.owedSince = this.now();
		}
		state.retry?.cancel?.();
		const delayMs = timing.waitingOnInFlight ? Math.max(timing.intervalMs, this.retryMaxIntervalMs) : timing.intervalMs;
		const cancel = this.setTimer(() => {
			void this.retryCommits(messageHash);
		}, delayMs);
		state.retry = { pendingPeers: new Set(peers), ...timing, cancel };
		this.persistCoordinatorState(messageHash, state.record, 'broadcasting', {
			pendingPeers: [...peers],
			attempt: timing.attempt,
			intervalMs: timing.intervalMs
		});
	}

	private async retryCommits(messageHash: string): Promise<void> {
		const state = this.transactions.get(messageHash);
		const retry = state?.retry;
		if (state === undefined || retry === undefined) {
			return;
		}
		if (retry.pendingPeers.size === 0) {
			this.clearRetry(messageHash);
			return;
		}
		retry.running = true;
		try {
			await this.runRetry(state, retry);
		} finally {
			retry.running = false;
		}
	}

	/**
	 * One scheduled attempt of `retry`: deliver to its pending members, then finish or re-arm it.
	 *
	 * A member a request is riding to right now — a round's straggler, or the record carried on another
	 * request — is left to that request's answer, and stays pending until it arrives. When every pending
	 * member is in flight the run sends nothing and re-arms at the same attempt and interval, spending
	 * nothing of the budget: a silent straggler's request routinely outlives the whole default budget
	 * (250 ms doubling, five attempts, about 7.75 s), and counting those runs would release the
	 * transaction with the straggler never delivered. Its timer then waits the longest retry interval, as a
	 * fallback only: the answer that ends one of those requests re-arms it at its own interval
	 * ({@link resumeRetryAfterInFlight}), so a request riding to its RPC deadline costs a few timer wakes
	 * rather than one per interval. The wait stays bounded, because every in-flight request ends at its
	 * RPC deadline (`rpc-deadline.ts`); the member is then sent the record, and attempts count again.
	 */
	private async runRetry(state: ClusterTransactionState, retry: CommitRetryState): Promise<void> {
		const { messageHash, record } = state;
		const { pendingPeers, attempt } = retry;
		const selfId = this.localCluster?.peerId.toString();
		if ([...pendingPeers].every(peerId => state.inFlight.has(peerId))) {
			log('cluster-tx:retry-in-flight', { messageHash, attempt, peerIds: Array.from(pendingPeers) });
			this.armRetry(state, Array.from(pendingPeers), { attempt, intervalMs: retry.intervalMs, ...(retry.deferred ? { deferred: true } : {}), waitingOnInFlight: true });
			return;
		}
		log('cluster-tx:retry-start', { messageHash, attempt, peerIds: Array.from(pendingPeers), ...(retry.deferred ? { deferred: true } : {}) });
		// Each pending member gets the record as it stands: it adds its commit, and applies once the
		// record then carries a majority, which in a small cohort this very delivery can complete. This
		// node's member is left to the consensus broadcast below once the record already carries a
		// majority; before that (the commit round failed on it too) it is asked for its commit like the rest.
		const payload: ClusterRecord = { ...record };
		const selfToBroadcast = this.hasCommitMajority(record);
		const deliveries = await Promise.all(Array.from(pendingPeers)
			.filter(peerId => !selfToBroadcast || peerId !== selfId)
			.filter(peerId => !state.inFlight.has(peerId))
			.map(peerId => this.deliver(payload, peerId, 0, 'commit-retry')));
		keepCommitsSignedOverRecordPromises(record, deliveries, 'retry');
		const majority = this.hasCommitMajority(record);
		// Short of a majority, a member that answered with a commit the record could not keep stays owed;
		// once there is one, the broadcast below covers every member that answered and has not applied.
		const settled = deliveries.filter(d => d.success && (majority || record.commits[d.peerId] !== undefined));
		this.noteDelivered(record, pendingPeers, settled.map(d => d.peerId), collectApplyOutcomes(deliveries));
		if (majority) {
			// The retry may itself have assembled the majority (a two-member cohort whose remote member
			// missed the commit round), and then this node's member has not applied; a remote member that
			// applied on receipt before this node's member did may hold a behind refusal; and in a cohort
			// of four or more the members that answered here have not applied at all. The consensus
			// broadcast covers all three, in its usual order, and delivers this node's member unless it
			// already applied.
			const { failures, applyOutcomes } = await this.broadcastMergedRecord(record,
				membersAwaitingConsensus(deliveries.filter(d => d.success && d.peerId !== selfId)));
			mergeApplyOutcomes(record, applyOutcomes);
			this.latePendRefusals.retain(record, applyOutcomes, selfId);
			if (selfId !== undefined) pendingPeers.delete(selfId);
			for (const peerId of failures) pendingPeers.add(peerId);
		}
		log('cluster-tx:retry-complete', {
			messageHash,
			attempt,
			successes: deliveries.filter(d => d.success).map(d => d.peerId),
			failures: deliveries.filter(d => !d.success).map(({ peerId, error }) => ({ peerId, error })),
			stillPending: Array.from(pendingPeers)
		});
		if (pendingPeers.size === 0) {
			this.finishRetry(messageHash);
			return;
		}
		if (!this.transactions.has(messageHash)) {
			return;
		}
		this.scheduleCommitRetry(messageHash, state.record, Array.from(pendingPeers));
	}

	/** A retry's last pending member took the record — on the retry timer's delivery, or carried on another request. */
	private finishRetry(messageHash: string): void {
		log('cluster-tx:retry-finished', { messageHash });
		this.clearRetry(messageHash);
	}

	/**
	 * A live retry has nothing left to chase: every peer it was re-sending to has committed. The guard
	 * is what keeps the ordinary all-peers-committed path quiet — there {@link scheduleOrClearRetry}
	 * calls this with no retry ever armed, and the `finally` of {@link executeClusterTransaction}
	 * releases the entry moments later, so releasing here too would arm a second deferred delete and
	 * print a second `cluster-tx:transaction-remove`. Pinned by the timer count asserted in the
	 * `completes without retry when all peers commit` case of `test/cluster-coordinator.spec.ts`.
	 */
	private clearRetry(messageHash: string): void {
		const state = this.transactions.get(messageHash);
		if (!state?.retry) {
			return;
		}
		this.releaseTransaction(messageHash, 'retry-finished');
	}

	/**
	 * Release one transaction's bookkeeping — the in-memory entry, any armed retry, and the persisted
	 * coordinator state — from whichever of the three terminal exits reached it. Routing them all
	 * through here, rather than deleting ad hoc at each, is what keeps a terminal path added later
	 * from forgetting the cleanup; the abandoned-retry exit is the one that used to, leaving the whole
	 * `ClusterRecord` held for the life of the process.
	 *
	 * The deletes stay on the 100 ms deferral the completion path has always used, so any in-flight
	 * member response still finds a live entry to merge into. The deferral is armed whether or not an
	 * entry is held here: a hash already gone from memory can still have persisted state to delete,
	 * which is what the completion path did before and must keep doing.
	 */
	private releaseTransaction(messageHash: string, reason: ReleaseReason): void {
		const state = this.transactions.get(messageHash);
		if (state?.released) return;
		if (state) state.released = true;
		if (state?.retry) {
			state.retry.cancel?.();
			state.retry = undefined;
		}
		this.setTimer(() => {
			this.transactions.delete(messageHash);
			this.deleteCoordinatorState(messageHash);
			log('cluster-tx:transaction-remove', {
				messageHash,
				reason,
				remaining: Array.from(this.transactions.keys())
			});
		}, 100);
	}

	/**
	 * Fire-and-forget persist — errors are logged, never thrown.
	 *
	 * NOTE: this writes the WHOLE `ClusterRecord`, and the ordinary two-member shape writes it three
	 * times per cluster message (`promising`, `committing`, and the deferred commit-broadcast round),
	 * each copy larger than the last as promises and commits accumulate. Measured on a two-machine
	 * cohort writing one row of a `Tree` (two cluster messages): 16.9 KB over 9 key-value writes on
	 * the coordinating machine, against 6.3 KB the same transaction wrote to its block store — so the
	 * agreement path now writes about 3.7× the bytes it did before the state store was wired. All of
	 * it is off the request's latency path (nothing awaits these). If that volume ever matters — a
	 * key-value store sharing a write-ahead log with the block store, or a node on slow media —
	 * persist the phase and a delta rather than the whole record, or write only the `broadcasting`
	 * phase, which is the only one recovery can resume.
	 */
	private persistCoordinatorState(
		messageHash: string,
		record: ClusterRecord,
		phase: 'promising' | 'committing' | 'broadcasting',
		retryState?: { pendingPeers: string[]; attempt: number; intervalMs: number }
	): void {
		if (!this.stateStore) return;
		this.stateStore.saveCoordinatorState(messageHash, {
			messageHash,
			record,
			lastUpdate: this.now(),
			phase,
			retryState
		}).catch(err => log('cluster-tx:persist-error', { messageHash, error: (err as Error).message }));
	}

	/** Fire-and-forget delete — errors are logged, never thrown. */
	private deleteCoordinatorState(messageHash: string): void {
		if (!this.stateStore) return;
		this.stateStore.deleteCoordinatorState(messageHash)
			.catch(err => log('cluster-tx:persist-delete-error', { messageHash, error: (err as Error).message }));
	}

	/**
	 * Recover coordinator transactions from persistent store after a restart.
	 *
	 * Called during node startup, but NOT before the node answers: `wireServingRole` binds this
	 * coordinator as the served repo's target before it awaits this pass, so a request that reaches
	 * it meanwhile can start a transaction under a hash this pass is about to restore — a client
	 * re-sending the same write after the coordinator restarted derives the same `messageHash`. Such
	 * a hash is left to the live transaction, which owns its retry and its persisted state.
	 */
	async recoverTransactions(): Promise<void> {
		if (!this.stateStore) return;
		const states = await this.stateStore.getAllCoordinatorStates();
		for (const state of states) {
			const { messageHash } = state;
			if (this.transactions.has(messageHash)) {
				log('cluster-tx:recovery-live', { messageHash });
				continue;
			}
			// Expired — clean up
			if (state.record.message.expiration && state.record.message.expiration < this.now()) {
				log('cluster-tx:recovery-expired', { messageHash });
				await this.stateStore.deleteCoordinatorState(messageHash);
				continue;
			}
			// Broadcasting phase with retry state — resume retries
			if (state.phase === 'broadcasting' && state.retryState) {
				log('cluster-tx:recovery-resume-broadcast', { messageHash, attempt: state.retryState.attempt });
				const pending = new Pending(Promise.resolve(state.record));
				const txState: ClusterTransactionState = {
					messageHash,
					record: state.record,
					pending,
					lastUpdate: state.lastUpdate,
					inFlight: new Set(),
					stragglers: new Set(),
					lateAnswers: []
				};
				this.transactions.set(messageHash, txState);
				// Schedule retry from where we left off
				this.scheduleCommitRetry(messageHash, state.record, state.retryState.pendingPeers);
				continue;
			}
			// Promising or committing — cannot resume (caller context is gone)
			log('cluster-tx:recovery-stale', { messageHash, phase: state.phase });
			await this.stateStore.deleteCoordinatorState(messageHash);
		}
	}
}
