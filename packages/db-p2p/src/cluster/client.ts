import type { PeerId, IPeerNetwork, ICluster, ClusterRecord, CarriedOutcome } from '@optimystic/db-core';
import { blockIdsForTransforms, jsonEncodedBytes } from '@optimystic/db-core';
import { ProtocolClient } from '../protocol-client.js';
import { peerIdFromString } from '@libp2p/peer-id';
import { isClusterErrorEnvelope, clusterErrorFromEnvelope } from './cluster-error.js';
import { pickRedirectTarget, type RedirectPayload } from '../repo/redirect.js';
import { mergeRecordPeerAddresses } from '../peer-address-book.js';
import { createLogger } from '../logger.js';
import { withRpcDeadlineDefaults, type RpcDeadlineDefaults, type RpcDeadlineOptions } from '../rpc-deadline.js';
import { MAX_BLOCK_MESSAGE_BYTES } from '../protocol-limits.js';
import { readCarriedOutcomes } from './carried-records.js';
import { buildClusterProtocol } from '../network/storage-protocols.js';

const log = createLogger('cluster-client');

/**
 * Split a member's `carried` field off its answer. The service puts it on whatever it answers with — the
 * record, a redirect, or an error envelope — and it must not ride on into the coordinator's record.
 */
function takeCarriedField(raw: unknown): { response: unknown; answered: unknown } {
	if (typeof raw !== 'object' || raw === null || !('carried' in raw)) return { response: raw, answered: undefined };
	const { carried: answered, ...response } = raw as { carried?: unknown };
	return { response, answered };
}

export class ClusterClient extends ProtocolClient implements ICluster {
	private constructor(peerId: PeerId, peerNetwork: IPeerNetwork, readonly protocolPrefix?: string, rpcDeadlines?: RpcDeadlineDefaults) {
		super(peerId, peerNetwork, rpcDeadlines);
	}

	/** Create a new client instance. `rpcDeadlines` are its fallback deadlines — see {@link ProtocolClient}. */
	public static create(peerId: PeerId, peerNetwork: IPeerNetwork, protocolPrefix?: string, rpcDeadlines?: RpcDeadlineDefaults): ClusterClient {
		return new ClusterClient(peerId, peerNetwork, protocolPrefix, rpcDeadlines);
	}

	async update(record: ClusterRecord, hop: number = 0, options?: RpcDeadlineOptions): Promise<ClusterRecord> {
		const response = await this.send({ operation: 'update', record }, options);
		return await this.answerFor(record, response, hop, options);
	}

	/**
	 * {@link update}, with decided records the member is still owed carried ahead of `record` — see
	 * `ICluster.updateCarrying`. The member's `carried` field is taken off the answer here, before the
	 * redirect and error handling {@link update} shares sees it.
	 *
	 * A request too large to send with the carried records is sent without them, every one reported not
	 * delivered, so carrying never makes an otherwise-sendable request fail. A redirect of `record` does
	 * not undo the carried records the member already applied: only `record` follows the redirect.
	 */
	async updateCarrying(record: ClusterRecord, carried: readonly ClusterRecord[], options?: RpcDeadlineOptions): Promise<{ answer: ClusterRecord; carried: CarriedOutcome[] }> {
		const message = { operation: 'update', record, carried };
		// The same cap `send` refuses a request over, so a request too large to carry falls back here
		// rather than throwing there.
		if (carried.length === 0 || jsonEncodedBytes(message) > MAX_BLOCK_MESSAGE_BYTES) {
			if (carried.length > 0) log('carried:too-large peer=%s messageHash=%s carried=%d', this.peerId.toString(), record.messageHash, carried.length);
			return { answer: await this.update(record, 0, options), carried: readCarriedOutcomes(carried, undefined) };
		}
		const { response, answered } = takeCarriedField(await this.send(message, options));
		const outcomes = readCarriedOutcomes(carried, answered);
		// An error answer for `record` throws here and takes `outcomes` with it; the caller then treats
		// every carried record as not delivered, and a member that did apply one dedups the re-send.
		return { answer: await this.answerFor(record, response, 0, options), carried: outcomes };
	}

	/** One request on this node's cluster protocol, under the client's deadlines; the raw answer. */
	private async send(message: object, options?: RpcDeadlineOptions): Promise<unknown> {
		// Every node registers the cluster service under its network-prefixed
		// protocol id (`/optimystic/<network>/cluster/1.0.0`); the bare
		// `/db-p2p/cluster/1.0.0` is never registered, so there is no legacy
		// fallback to attempt — a single dial whose error propagates directly.
		const protocol = buildClusterProtocol(this.protocolPrefix ?? '/db-p2p');
		// Apply the client-level dial/response deadline so a silent cluster peer
		// can't hang the coordinator forever; an explicit caller override wins.
		// A pend record carries the transaction's transforms, and the member answers with that record
		// echoed back with its vote → block cap both ways, the cap `ClusterService` decodes under.
		return await this.processMessage<unknown>(message, protocol, {
			...withRpcDeadlineDefaults(options, this.rpcDeadlines),
			maxDataLength: MAX_BLOCK_MESSAGE_BYTES,
			maxRequestBytes: MAX_BLOCK_MESSAGE_BYTES,
		});
	}

	/** The member's answer for `record`: its error rethrown, its redirect followed, or the record it returned. */
	private async answerFor(record: ClusterRecord, response: unknown, hop: number, options?: RpcDeadlineOptions): Promise<ClusterRecord> {
		// A member that threw inside `update` replies with a structured error
		// envelope rather than aborting the stream; rethrow the server's real
		// error (preserving name/code) so the coordinator sees the true cause.
		if (isClusterErrorEnvelope(response)) {
			throw clusterErrorFromEnvelope(response);
		}

		// Type the redirect branch against the payload the service actually produces
		// (`RedirectPayload`), not a hand-written narrower shape — the old `{ id: string }`
		// literal is what structurally discarded the `addrs` the sender took the trouble to embed.
		const redirectResponse = response as Partial<RedirectPayload>;
		if (redirectResponse?.redirect?.peers?.length) {
			if (hop >= 2) {
				throw new Error('Redirect loop detected in ClusterClient (max hops reached)')
			}
			const next = pickRedirectTarget(
				redirectResponse.redirect.peers,
				this.peerId.toString(),
				this.peerNetwork.localPeerId?.toString()
			)
			const nextId = peerIdFromString(next.id)
			// Learn the redirect target's addresses BEFORE dialing it: the redirect is the only
			// notice we get that this peer matters, and if it is relay-only we have no address
			// for it at all. Merging after the dial would help only some later hop.
			// `nextId.toString()`, not the raw `next.id` off the payload: the target has just been
			// decoded to build the client below, so the canonical spelling is free here
			// (`@libp2p/peer-id` memoizes `toString()`), and keying the address book's memo on a
			// canonical id is what keeps two spellings of one peer from occupying two slots.
			this.peerNetwork.recordPeerAddresses?.(nextId.toString(), next.addrs ?? [])
			this.recordCoordinatorForRecordIfSupported(record, nextId)
			const nextClient = ClusterClient.create(nextId, this.peerNetwork, this.protocolPrefix, this.rpcDeadlines)
			// Thread the caller's *original* options through the redirect hop (the
			// recursive call re-applies its own defaults) so the deadline survives a redirect.
			return await nextClient.update(record, hop + 1, options)
		}
		const updated = response as ClusterRecord;
		// The member's reply carries the cohort's peer map too, and it may name addresses this
		// node lacks — the coordinator's own half of the same exchange the service handles inbound.
		this.recordRecordPeerAddresses(updated)
		return updated;
	}

	/**
	 * Offer every address a cluster record carries for its cohort to the dialer's address book.
	 *
	 * Shares its traversal — and its cap on how many peers one record may introduce — with the
	 * inbound side (`ClusterService.learnPeerAddresses`); validation, the per-peer cap, and the
	 * trust boundary live in the implementation behind `recordPeerAddresses`. No self-filter is
	 * passed: `this.peerId` is the peer we DIALED, not this node, and only the sink knows the
	 * local node's identity.
	 */
	private recordRecordPeerAddresses(record: ClusterRecord): void {
		const sink = this.peerNetwork.recordPeerAddresses
		if (!sink) return
		mergeRecordPeerAddresses(record?.peers, (pidStr, addrs) => sink.call(this.peerNetwork, pidStr, addrs), log)
	}

  /**
   * Record a coordinator-affinity hint for the block each of this record's ops
   * is coordinated on, so a follow-up op can dial `peerId` directly.
   *
   * The ops live at `record.message.operations` — `record.message` is a
   * RepoMessage `{ operations: [...] }`, NOT a bare `{ commit }`/`{ pend }`.
   * Reading `record.message.commit`/`.pend` (the old code) always saw
   * `undefined`, so this hint was dead code and never recorded anything.
   * A batch carries one op per collection, and the follow-up commit asks for
   * each collection's blocks, so every op gets its hint.
   *
   * Commit anchors on blockIds[0] (where CoordinatorRepo runs consensus +
   * verifyResponsibility), not tailId. Pend anchors on a real block id
   * (blockIdsForTransforms), not a structural transforms field name.
   * ClusterClient only ever carries commit/pend.
   */
  private recordCoordinatorForRecordIfSupported(record: ClusterRecord, peerId: PeerId): void {
    for (const op of record.message.operations) {
      let id: string | undefined
      if ('commit' in op) id = op.commit.blockIds[0]
      else if ('pend' in op) id = blockIdsForTransforms(op.pend.transforms)[0]
      if (id != null) this.recordCoordinatorHint(id, peerId)
    }
  }
}
