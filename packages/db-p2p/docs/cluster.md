# Optimystic DB-P2P Cluster Client/Service

The cluster client/service system provides the core distributed consensus mechanism for the Optimystic database, implementing a robust 2-phase commit protocol that ensures consistency across peer-to-peer networks. This document describes the architecture, components, and protocols that enable reliable distributed database operations.

> **Terminology.** "Cohort" throughout this document means a block's cluster/replica-set peers (the `ClusterPeers` map on a `ClusterRecord`) — a small set, often 1-10 peers. This is a different, larger structure than the ~16-peer topic-forwarding cohort defined in [`cohort-topic.md`](../../../docs/cohort-topic.md); do not conflate the two.

## Architecture Overview

The cluster system consists of three main components working together:

```
┌─────────────────┐    ┌─────────────────┐
│  ClusterClient  │◄──►│ ClusterService  │
│   (Network)     │    │   (Protocol)    │
└─────────────────┘    └─────────────────┘
         │                       │
         │                       │
         ▼                       ▼
┌─────────────────────────────────────────┐
│          ClusterMember                  │
│      (Consensus Engine)                 │
│  ┌─────────────────────────────────────┐│
│  │     2-Phase Commit Protocol         ││
│  │  Promise → Consensus → Commit       ││
│  └─────────────────────────────────────┘│
└─────────────────────────────────────────┘
```

## Core Components

### 1. ClusterClient

The `ClusterClient` provides a network client for communicating with remote cluster peers, implementing the `ICluster` interface for cluster operations.

**Key Features:**
- **Network Abstraction**: Simplifies peer-to-peer cluster communication
- **Protocol Handling**: Manages libp2p protocol details
- **Record Updates**: Sends and receives cluster record updates
- **Carried Records**: `updateCarrying` sends decided records the member is still owed ahead of the request's own record (see [Owed deliveries ride on the next request](#owed-deliveries-ride-on-the-next-request))
- **Error Management**: Handles network failures and timeouts

**Implementation:**
```typescript
export class ClusterClient extends ProtocolClient implements ICluster {
  async update(record: ClusterRecord): Promise<ClusterRecord> {
    const message = {
      operation: 'update',
      record
    };
    
    return this.processMessage<ClusterRecord>(
      message,
      // Built from protocolPrefix; never the bare /db-p2p form.
      '/optimystic/<network>/cluster/1.0.0'
    );
  }
}
```

**Usage Example:**
```typescript
// Create a client for a specific peer
const client = ClusterClient.create(peerId, peerNetwork);

// Send cluster record update
const updatedRecord = await client.update(clusterRecord);
```

### 2. ClusterService

The `ClusterService` implements a libp2p service that handles incoming cluster protocol messages and delegates operations to a local cluster implementation.

**Key Features:**
- **Protocol Registration**: Registers the cluster protocol with libp2p
- **Stream Management**: Handles incoming/outgoing message streams
- **Message Processing**: Decodes and processes cluster messages
- **Error Handling**: Manages protocol-level errors and logging

**Protocol Details:**
- **Protocol ID**: `/optimystic/<network>/cluster/1.0.0` (built from `protocolPrefix`; override via `protocol`)
- **Message Format**: JSON-encoded cluster operation messages
- **Transport**: Length-prefixed streams over libp2p

**Implementation:**
```typescript
export class ClusterService implements Startable {
  private readonly protocol: string = '/optimystic/<network>/cluster/1.0.0';
  
  async start(): Promise<void> {
    await this.components.registrar.handle(
      this.protocol,
      this.handleIncomingStream.bind(this),
      {
        maxInboundStreams: 32,
        maxOutboundStreams: 64
      }
    );
  }
}
```

### 3. ClusterMember

The `ClusterMember` is the core consensus engine that implements the 2-phase commit protocol for distributed transactions across cluster peers.

**Key Features:**
- **2-Phase Commit**: Complete implementation of distributed consensus
- **Transaction State Management**: Tracks all active transactions
- **Conflict Detection**: Prevents conflicting concurrent operations
- **Timeout Management**: Handles transaction timeouts and cleanup
- **Signature Verification**: Validates cryptographic signatures
- **Automatic Recovery**: Handles peer failures and network issues

## 2-Phase Commit Protocol

### Transaction Phases

The system implements a sophisticated state machine for managing distributed transactions:

```typescript
enum TransactionPhase {
  Promising,             // We have voted; still collecting promises from other peers
  OurPromiseNeeded,      // We need to provide our promise
  OurConflictVoteNeeded, // We hold a conflicting race winner; we must answer with a conflict vote
  OurCommitNeeded,       // We need to provide our commit
  Consensus,             // Transaction has reached consensus
  Rejected,              // Transaction was rejected (validity judgement — enough reject votes)
  ConflictSuperseded,    // Terminal for this record, retryable as a fresh one: the transient refusals
                         // (conflict, held, out-of-space) make super-majority unreachable
  Propagating            // Transaction is being propagated
}
```

Each delivery drives this machine to a **fixpoint**, not one step: `processUpdate` recomputes the
phase after every vote it adds, so a record whose own promise completes its super-majority is
promised, committed, and applied in a single `update()` call, and one that arrives already carrying a
super-majority is committed and applied in one — without a promise, since a decided record's promise
map is never extended ([Phase 2](#phase-2-commit-execution-simple-majority-required)). Only the
vote-adding phases loop, and each strictly grows the record, so it terminates. Practical consequence
for tests and callers: a member does not need a second delivery to advance a phase it could already
have advanced.

### Phase Flow Diagram

```
┌─────────────────┐
│   Transaction   │
│    Initiated    │
└─────────────────┘
         │
         ├──────────────────────────────┐ (we hold a rival that won the race)
         ▼                              ▼
┌─────────────────┐          ┌───────────────────────┐
│OurPromiseNeeded │          │ OurConflictVoteNeeded │
│  (Local Vote)   │          │ (signed "you lost")   │
└─────────────────┘          └───────────────────────┘
         │                              │
         ▼                              ▼
┌─────────────────┐          ┌───────────────────────┐
│   Promising     │          │  ConflictSuperseded   │
│  (Collecting)   │          │ (terminal, RETRYABLE) │
└─────────────────┘          └───────────────────────┘
         │
         ▼
┌─────────────────┐
│ OurCommitNeeded │
│  (Final Vote)   │
└─────────────────┘
         │
         ├──────────────────────────────┐
         ▼                              ▼
┌─────────────────┐          ┌───────────────────────┐
│   Consensus     │          │       Rejected        │
│  (Committed)    │          │ (invalid — permanent) │
└─────────────────┘          └───────────────────────┘
```

`Rejected` and `ConflictSuperseded` are both terminal and both clear the member's reservation, but
they mean different things and are counted separately at every threshold: `Rejected` is a validity
verdict, while `ConflictSuperseded` only says "enough members refused for now that this one can no
longer reach super-majority" — the writer retries as a fresh transaction. Its name predates the other
two transient refusals (`held`, `out-of-space`) and is kept; every one of the three counts toward it.

### Phase 1: Promise Collection (Super-Majority Required)

During the promise phase, each peer evaluates whether they can commit to the transaction. **The coordinator requires a super-majority (default 3/4) of promises** to proceed to the commit phase, providing stronger consensus guarantees than simple majority. A member that first sees the record once it already holds that super-majority casts no promise at all and signs its commit instead (see the decided-map rule under [Phase 2](#phase-2-commit-execution-simple-majority-required)).

A member answers with exactly one of five signed vote kinds (`Signature` in
`packages/db-core/src/cluster/structs.ts`). Which one is decided in two places: `getTransactionPhase`
routes a lost race to `handleConflictVoteNeeded` *before* the handler runs (`findConflict` picks
between `approve` and `conflict`), and `signPromiseVerdict` turns the handler's own verdict into
`approve`, `reject`, `held` or `out-of-space`:

```typescript
type Signature =
  | { type: 'approve'; signature: string }
  | { type: 'reject'; signature: string; rejectReason?: string }
  // We hold a conflicting transaction that won the race; `conflictWith` is its messageHash.
  | { type: 'conflict'; signature: string; conflictWith: string }
  // The pend's blocks are reserved by a different unresolved action in our storage; `heldBy` is
  // that action's id — a different id space from `conflictWith`, hence its own variant.
  | { type: 'held'; signature: string; heldBy: string }
  // We have no storage left for the pend. No payload at all: a byte figure would be unverifiable, a
  // publication of an operator's disk, and unread, so the type is the whole message.
  | { type: 'out-of-space'; signature: string };
```

```typescript
private async handlePromiseNeeded(record: ClusterRecord): Promise<ClusterRecord> {
  // Validity and reservations only — the conflict check already happened in getTransactionPhase,
  // which routes a lost race to handleConflictVoteNeeded instead of here.
  const verdict = await this.evaluatePromise(record);
  const signature = await this.signPromiseVerdict(await this.computePromiseHash(record), verdict);

  return {
    ...record,
    promises: { ...record.promises, [this.peerId.toString()]: signature }
  };
}
```

`reject` is a validity judgement and is permanent; `conflict`, `held` and `out-of-space` are the
three *transient* refusals, counted apart from rejections at every threshold so none of them can trip
the permanent-rejection bar (see [docs/correctness.md §Theorem 9](../../../docs/correctness.md#theorem-9-progress-under-contention)).

**The coordinator's own member votes first, and its vote rides on the round.** Before the record fans out,
`ClusterCoordinator.prevoteLocalPromise` delivers it to this node's own member in process and merges that
member's vote into the record every remote member then receives; the round itself leaves self out, so the
local member is invoked exactly once in this phase. That is the promise-round twin of the commit round's
pre-signature (below), and it is what makes `resolveRace` the arbiter this document describes. Its first
comparison is the count of `approve` votes, and that comparison gates the aged-priority and message-hash
tie-breaks below it — the parts that make every member pick the same winner. A record fanned out carrying no
vote loses the count to any rival the member it lands on has already voted on, so first-round collisions were
decided by arrival order: on a two-member cohort with each writer coordinating through its own node, each
member held its own coordinator's record and refused the other's, neither write reached the super-majority,
and both writers re-drove. With both records carrying one approval the counts tie and the tie-breaks decide.

Two consequences worth keeping in mind when changing this phase. The pre-vote's outcome is the member's
outcome for the round on **both** paths — a throw counts as that one invocation and is recorded in the round's
summary (so the per-peer logging, reputation accounting and shortfall arithmetic see it), rather than putting
the member back into the round for a second call; a local throw is a real fault, not the relayed stream reset
the per-peer immediate retry exists for. And only `promises` is merged: a promise merged into a record that
already carries commit signatures invalidates them (see the decided-map rule under
[Phase 2](#phase-2-commit-execution-simple-majority-required)), which the pre-vote cannot do because no
commit signature exists before this round completes.

It fixes the two racing coordinators' members, not every member. A member that is neither coordinator still
votes for whichever record reached it first, and its own approval re-inflates that record to two against the
newcomer's one, so from three members up the count comparison can decide again one layer out; both writers
then re-drive and the retry loop's jittered backoff separates them. The residual is recorded at `resolveRace`
in `packages/db-p2p/src/cluster/race-resolution.ts`.

**Never silence.** A member that loses the race answers with a `conflict` vote rather than
withholding its promise: absence on the wire cannot be told apart from an unreachable peer, so a
silently-lost race reached the writer as "the cohort did not answer" and could not be retried
sensibly. Each variant's extra field (`rejectReason`, `conflictWith`) is folded into the signed
payload (`clusterVoteSigningPayload` in db-core), so neither can be rewritten in transit.

The coordinator counts the three kinds separately and reports a promise-phase shortfall as whichever
it actually was: `ValidatorRejectionError` (enough members rejected — which `CoordinatorRepo.pend`
returns as a `RejectedFailure` when every reject was a signed validity vote or an expiry vote, and
otherwise throws unless its own storage confirms a revision loss), `ConflictRaceLostError` (lost race
— surfaced by BOTH `CoordinatorRepo.pend` and `CoordinatorRepo.commit` as a retryable `StaleFailure`
with `conflict: true`, never as a throw: db-core retries a thrown commit verbatim, and a re-driven
dead commit can assemble a consensus no member will durably store), or the legacy super-majority
error reserved for a genuinely silent cohort.

**What `evaluatePromise` checks for a commit operation.** Three independent checks, all promise-round
only (the commit-round vote is deliberately blind, so a promise vote is the only one that carries "I
checked this"):

1. `validateCommitRevisions` — is the requested revision already committed HERE under a *different*
   action? Reject if so (a rival took the slot; the commit can never be durable). Abstain when this
   member is behind the requested revision, when the same action already holds it (idempotent
   redelivery), or when the member is past it and its revision index cannot name who took it
   (`IRevisionActionReader.getRevisionAction` absent, truncated, or faulting).
2. `validateCommitAgainstRefusedPend` — did THIS member's own storage refuse this action's *pend*, and
   does local state still corroborate that refusal (a rival pending still holds one of the blocks, or a
   different action already took the revision)? Reject if so. This is the same question as check 1 asked
   from the other end, and it covers the window check 1 cannot: a member that lost the race between the
   promise vote and the consensus apply holds no pend of the committing action, which makes both other
   checks abstain — so without this it would blindly co-sign the commit of a write it had just refused.
   A member that merely *missed* the pend retains no refusal and abstains exactly as before, which is
   what keeps the lagging-member tolerance intact; so does a member whose refusal is no longer
   corroborated, or whose retention has aged out. The refusal is remembered per block the refused pend
   named, under the action id: every collection of a multi-collection transaction pends and commits
   under one action id, so a commit is vetoed only for a block whose pend was refused, and an accepted
   pend of one collection's blocks does not retire the refusal of another's.
3. `validateCommitOperations` — does the declared per-block content digest reproduce locally? (See
   `docs/correctness.md` § Content digest declaration.)

**What a member reports back after applying.** Consensus apply happens inside the member's `update`
call, so the record it answers with can carry what its own storage said. A member that refused a pend
with a conflict-shaped result (a rival's unresolved action holds the blocks, or the revision is already
committed) stamps that verdict onto `ClusterRecord.applyOutcomes` under its own peer id. The
coordinator collects it off the member's answer to the commit round (in a cohort of three or fewer,
where members apply on receipt of it — see [Phase 2](#phase-2-commit-execution-simple-majority-required))
or to the consensus broadcast, and `CoordinatorRepo.pend` answers the writer with that conflict rather
than a fabricated success. A member also reports that it has applied the record at all
(`MemberApplyOutcome.executed`), which is what lets the coordinator leave it out of the broadcast.

The field is unsigned and advisory — it is written *after* the votes are cast, so no signed payload
could carry it without another round trip. That is acceptable because an entry can only *downgrade* a
reported success into a retryable conflict, and any member could already force strictly worse outcomes
with a signed reject or conflict vote. Read it as "retry", never as "this write was invalid". A member
writes only its own entry, the coordinator keys each entry by the peer it actually asked, and it
re-checks the shape rather than trusting it.

**The round stops waiting once its outcome is decided.** The coordinator does not await every member.
It stops once the votes in hand reach the super-majority, or once the approvals plus every member still
unanswered could no longer reach it (`promiseRoundDecided` in `packages/db-p2p/src/repo/round-decision.ts`),
after a short grace for the unanswered members: as long again as the decision took, at least 50 ms
(`STRAGGLER_GRACE_FLOOR_MS`). Healthy members answer within moments of each other, so in a healthy cohort
everyone lands in the grace; a member that is connected but silent costs the round about twice its decision
time instead of its whole RPC deadline. A member still unanswered after the grace is a **straggler**: its
request keeps running, it is owed the record ([Commit Retry Loop](#commit-retry-loop)), its promise is
never merged — once the record is decided, one more promise would void every commit signed over it, the
decided-map rule under [Phase 2](#phase-2-commit-execution-simple-majority-required) — and neither its
slowness nor its eventual failure reaches reputation. A member that failed before the round was decided is
penalised as before: the round needed it. The outcome is classified on the votes in hand, so a round
decided out of reach names its merely-unanswered members among `PromiseShortfallError.silentPeers`, and the
abandonment broadcast still goes out only when those votes prove the transaction dead.

**Super-Majority Validation** (in ClusterCoordinator):
```typescript
const superMajority = Math.ceil(peerCount * this.cfg.superMajorityThreshold); // Default 0.75
if (promiseCount < superMajority) {
  throw new Error(`Failed to get super-majority: ${promiseCount}/${peerCount}`);
}
```

### Phase 2: Commit Execution (Simple Majority Required)

Once super-majority promises are collected, the commit phase begins. **Commits only require a simple majority (>50%)** to prove commitment, with remaining propagation happening in the background via the [commit retry loop](#commit-retry-loop).

**The coordinator's own member votes first, and its vote rides on the commit round.** Before the
round goes out, `ClusterCoordinator.commitTransaction` delivers the promise-complete record to its own
member in process; the member signs its commit, and the round carries that signature to every remote
member. A remote member adds its own commit, and in a cohort of three (2 of 3) that is already the
majority its phase loop needs, so it reaches consensus and applies in the same delivery, answering with
its apply report. Nothing about what a member accepts changes — it reaches consensus only on commit
signatures it verified, having signed its own only after seeing a super-majority of approved promises —
the record simply arrives one round earlier than the broadcast would bring it. In a cohort of four or
more the two commits are short of a majority and nobody applies on receipt.

**A decided promise map is never extended.** A commit signature covers the record's whole promise map
(`computeClusterCommitHash` in `packages/db-core/src/cluster/membership.ts`), and every member checks
every commit signature against the record it holds, so once a record's approved promises reach
super-majority — it is *decided* — one more promise would invalidate every commit already on it. A
member therefore never adds a promise to a decided record: one that missed the promise round (its
delivery failed, possible from four members up, where super-majority is reached without it) and is sent
the commit round signs its commit without a promise (`getTransactionPhase` in
`packages/db-p2p/src/cluster/cluster-repo.ts`), as blind to its own promise as the commit vote always
was. When a member merges a record it holds with an incoming one (`ClusterMember.mergeSignatures`), a
decided held map is kept, a decided incoming map replaces an undecided held one (the member's own
unmerged promise included), two undecided maps are united, and each side's commit signatures are taken
only when that side's map is the one kept. The coordinator applies the same rule when it collects
answers: it takes each member's own commit signature, and only when the answer's promise map equals the
record's exactly (`keepCommitsSignedOverRecordPromises` in
`packages/db-p2p/src/repo/cluster-coordinator.ts`, used by the promise round, the pre-sign, the commit
round and the commit retry). A signature over another map — from a member on a build that predates the
rule, which still adds its late promise — is dropped and logged (`cluster-tx:commit-over-other-promise-map`),
and that member stays owed the record like any member that has not committed.

**In a cohort of two there is no commit round.** The other member, answering the promise round, already
sees both approvals (the coordinator's pre-vote and its own) and signs its commit in the same answer.
That signature covers the round's final map, so the coordinator keeps it, its own member's pre-sign
completes the majority and applies, and the other member is owed only the decision
(`deliverDecidedWithoutCommitRound` in `packages/db-p2p/src/repo/cluster-coordinator.ts`).

**The commit round stops waiting once its outcome is decided**, as the promise round does: once the
commits the record would hold reach the simple majority, or once they plus every member still unanswered
could not (`commitRoundDecided`), after the same grace. It is never sent to a member whose promise-round
request is still on its way: sent both, the member could take them in either order, and a commit-round
record processed first has it sign and clear the transaction, after which the stale promise request plants
a fresh reservation that nothing clears until the broadcast. A super-majority is at least a simple
majority, so the members that answered the promise round can carry the commit majority alone. A
straggler's commit signature, when it comes, is kept by the decided-map rule above; it is owed the record
like any straggler.

Once the merged commits reach the majority, `broadcastMergedRecord` delivers the record to the
coordinator's own member (awaited, unless it already applied) and then only to the remote members still
needing it: a member whose commit-round call failed, one whose answer does not report having applied
(`MemberApplyOutcome.executed`, which a member on an older build never sets), one reporting a refused
commit — sending that one the record again, now that the coordinator's member holds the revision, gives
a behind member another reconcile — in a cohort of two, the other member, and every straggler of an
earlier round that has answered since. In a healthy two- or three-member cohort a consensus operation
therefore costs each remote member two calls instead of three.

**The broadcast stops waiting once a strict majority of the cohort holds the record**, or once no member
still unanswered could make one (`broadcastDecided`), after the same grace. "Holds" is the durability
gate's own test for a commit record — the member's report says its storage holds the revision — and, for a
pend or cancel record, having applied it with no pend refusal reported; the coordinator's own member counts
by its retained verdict, and as a possible holder when it applied without holding, since its second
reconcile may yet make it one. The majority is counted with the gate's own function (`isDurableMajority`),
so finishing early never leaves `CoordinatorRepo.commit` short of a majority one more answer would have
made.

What finishing early buys depends on the cohort's size. At the default thresholds:

| Cohort | Promise round can finish early | Commit round and broadcast can finish early |
| --- | --- | --- |
| 2 | no — needs both | no — needs both |
| 3 | no — needs all three | yes, without one member |
| 4 to 7 | yes, without one member | yes |
| 8 | yes, without two members | yes |

A two-member cohort gains nothing, and its request count — three per single-collection write — is
unchanged. A three-member cohort with a silent member is still held up by the promise round.

**A write's pend delivers its decision with the commit.** In a cohort of two, the decision of a pend
record whose writer marked every operation the action's only reservation (`PendRequest.soleReservation`:
`TransactorSource.transact`; `TransactionCoordinator` for a one-collection transaction, and for every
request of a set of collections it sends as one batch, `ITransactor.pendMany`, whose commit then goes as
one batch too) is not sent on its own. It is owed to the other member, and the action's commit carries it on its first request,
ahead of the commit's own record ([below](#owed-deliveries-ride-on-the-next-request)), so the member
applies the pend, or refuses it, before it votes on the commit — every collection of a batch before the
batch's one commit record. Such a write costs the other member three requests instead of four, however
many collections it writes. The decision is held back only when this node's own member applied the pend
and its storage accepted it, every remote member can be carried to — its answers stamp
`acceptsCarried` and this node's client for it can carry — and the record's expiration is more than
twice the deferral away (`mayDeferPendDelivery`). If no commit follows within `pendDeliveryDeferralMs`
the decision goes alone, as a scheduled retry that does not count against
`commitBroadcastRetryMaxAttempts`. A pend without the mark — a pend of a transaction whose collections
go one request each — is delivered at once: its late refusal could surface after a sibling collection's
commit landed, tearing the write (see [`docs/correctness.md` §2](../../../docs/correctness.md#2-definitions)).

This simple majority is the *cluster-internal* commit-signature count — how many members have signed commit — not the writer-facing acknowledgement. The coordinator's answer to the writer is gated separately, by a post-reconcile storage-durability majority (the durability gate); it does not follow from commit-signature count alone. See [`docs/correctness.md` Theorem 6](../../../docs/correctness.md#theorem-6-durability) for the full three-checkpoint pipeline.

Each cluster member transitions to the commit phase when it sees enough approving promises (based on its configured threshold):

```typescript
private async handleCommitNeeded(record: ClusterRecord): Promise<ClusterRecord> {
  // Verify super-majority of approving promises are present
  const peerCount = Object.keys(record.peers).length;
  const approvalCount = Object.values(record.promises)
    .filter(sig => sig.type === 'approve').length;
  const superMajority = Math.ceil(peerCount * this.cfg.superMajorityThreshold);

  if (approvalCount < superMajority) {
    return record; // Not enough approvals yet
  }

  // Create commit signature
  const signature: Signature = {
    type: 'approve',
    signature: await this.signCommitHash(record)
  };

  return {
    ...record,
    commits: {
      ...record.commits,
      [this.peerId.toString()]: signature
    }
  };
}
```

### Consensus Achievement

When majority consensus is reached, the transaction is executed. On the coordinator's side, the write is
answered once the consensus broadcast is decided ([Phase 2](#phase-2-commit-execution-simple-majority-required)):
a member still unanswered then applies when the record reaches it, in the background. Its late report is
recorded — its apply report, and its commit signature when that was signed over the record's promise map —
so a member that answers late is booked as one the retry reached. Execution is guarded by a synchronous check-and-set on `executedTransactions` to prevent duplicate execution — JavaScript's single-threaded event loop makes this atomic as long as the guard runs before the first `await`.

The real `handleConsensus` lives on `ClusterMember` in `packages/db-p2p/src/cluster/cluster-repo.ts` (not in `cluster-coordinator.ts` — that is the *coordinator* side). The snippet below is a simplification: current code delegates the per-operation dispatch to `applyConsensusOperations` and, after the loop succeeds and its writes are power-loss durable (`markExecutedOnceDurable`), writes a durable executed-marker via `stateStore.markExecuted` for post-restart dedup.

```typescript
private async handleConsensus(record: ClusterRecord): Promise<void> {
  // ATOMIC: synchronous check-and-set before any await
  if (this.executedTransactions.has(record.messageHash)) {
    return; // Already executed — idempotent
  }
  this.executedTransactions.set(record.messageHash, Date.now());

  try {
    for (const operation of record.message.operations) {
      if ('pend' in operation) {
        await this.storageRepo.pend(operation.pend);
      } else if ('commit' in operation) {
        await this.storageRepo.commit(operation.commit);
      } else if ('cancel' in operation) {
        await this.storageRepo.cancel(operation.cancel.actionRef);
      } else if ('get' in operation) {
        await this.storageRepo.get(operation.get);
      }
    }
  } catch (err) {
    this.executedTransactions.delete(record.messageHash); // Allow retry on failure
    throw err;
  }
}
```

### Dispute Marking

When a minority of peers reject the transaction but the super-majority threshold is still met, the coordinator marks the record as **disputed** and attaches evidence. This allows upper layers (e.g., the [Right-is-Right dispute protocol](../../../docs/right-is-right.md)) to track dissent and potentially escalate:

```typescript
if (rejectionCount > 0 && approvalCount >= superMajority) {
  record.disputed = true;
  record.disputeEvidence = {
    rejectingPeers: [...dissenting peer IDs],
    rejectReasons: { [peerId]: reason }
  };
}
```

Dispute evidence is carried on the `ClusterRecord` and propagated to all cluster members during the commit phase.

## Transaction State Management

### Transaction State Structure

Each active transaction maintains comprehensive state:

```typescript
interface TransactionState {
  record: ClusterRecord;           // Current transaction record
  promiseTimeout?: NodeJS.Timeout; // Promise collection timeout
  resolutionTimeout?: NodeJS.Timeout; // Resolution timeout
  lastUpdate: number;              // Last update timestamp
}
```

### State Lifecycle

```typescript
export class ClusterMember implements ICluster {
  private activeTransactions: Map<string, TransactionState> = new Map();
  private cleanupQueue: string[] = [];
  
  constructor(/* ... */) {
    // Periodic cleanup of expired transactions
    setInterval(() => this.queueExpiredTransactions(), 60000);
    setInterval(() => this.processCleanupQueue(), 1000);
  }
}
```

## Conflict Detection and Resolution

### Conflict Detection Algorithm

The system prevents conflicting transactions by analyzing affected block IDs. The stateful scan
below (`findConflict`) lives on `ClusterMember`; the two pure decisions it consults —
`operationsConflict` and `resolveRace` — are module functions in
[`race-resolution.ts`](../src/cluster/race-resolution.ts), testable without a member:

```typescript
/** The winner's messageHash when a held transaction beats `record`, else undefined. */
private findConflict(record: ClusterRecord): { blockedBy: string } | undefined {
  const now = this.now();  // injectable clock — same one that stamps `lastUpdate`
  for (const [existingHash, state] of this.activeTransactions) {
    // The sweep runs BEFORE the race is decided, not after: an abandoned entry must not win a
    // contest it should not be in and reserve its blocks against a live rival for the rival's
    // whole life. Both orderings answer "is there a conflict?" the same way, so the position is
    // load-bearing but invisible to a naive test — pinned in `cluster-repo.spec.ts`.
    if (now - state.lastUpdate > CONFLICT_STALE_THRESHOLD_MS) {
      this.clearTransaction(existingHash);
      continue;
    }
    if (operationsConflict(
      state.record.message.operations,
      record.message.operations
    )) {
      // Race resolution decides which one survives; the loser is cleared, not silently kept.
      if (resolveRace(state.record, record) === 'keep-existing') {
        return { blockedBy: existingHash };  // becomes the conflict vote's `conflictWith`
      }
      this.clearTransaction(existingHash);
      // `continue`, not `break`: `record` may overlap several held reservations, and beating one
      // says nothing about the rest.
      continue;
    }
  }
  return undefined;
}

export function operationsConflict(ops1: RepoMessage['operations'], ops2: RepoMessage['operations']): boolean {
  // Same action: a commit is finishing its own pend, not racing it.
  const actionId1 = getActionId(ops1);
  const actionId2 = getActionId(ops2);
  if (actionId1 && actionId2 && actionId1 === actionId2) return false;

  // A cancel-only message commutes with every other action's message: it deletes only its own
  // action's pending records and moves no revision. See the function's own doc comment for the
  // per-operation argument, and why counting it as a rival tore concurrent writes.
  if (isCancelOnly(ops1) || isCancelOnly(ops2)) return false;

  // A commit-only message contests no slot — its pend already won one — so it serializes only
  // against an invalidation. Counting it against a later writer's pend tore the earlier write.
  if ((isCommitOnly(ops1) && !invalidates(ops2)) || (isCommitOnly(ops2) && !invalidates(ops1))) return false;

  const blocks1 = new Set(getAffectedBlockIds(ops1));
  const blocks2 = new Set(getAffectedBlockIds(ops2));
  
  for (const block of blocks1) {
    if (blocks2.has(block)) return true;
  }
  
  return false;
}
```

### Race Resolution

When two transactions conflict (operate on the same blocks), the system uses deterministic race resolution:

```typescript
export function resolveRace(existing: ClusterRecord, incoming: ClusterRecord): 'keep-existing' | 'accept-incoming' {
  // APPROVE votes only — `promises` is the vote map, and a reject is not progress.
  const existingCount = approvalCount(existing);
  const incomingCount = approvalCount(incoming);

  // Transaction with more approvals wins
  if (existingCount !== incomingCount) {
    return existingCount > incomingCount ? 'keep-existing' : 'accept-incoming';
  }

  // Equal approvals: higher aged priority wins (fairness-only tie-break)
  const existingPriority = this.recordPriority(existing);
  const incomingPriority = this.recordPriority(incoming);
  if (existingPriority !== incomingPriority) {
    return existingPriority > incomingPriority ? 'keep-existing' : 'accept-incoming';
  }

  // Tie-breaker: higher message hash wins (deterministic)
  return existing.messageHash > incoming.messageHash ? 'keep-existing' : 'accept-incoming';
}
```

**Resolution Strategies:**
- **Approval Count Wins**: Transaction with more `approve` votes has made more progress. Reject votes are excluded — a record that can never commit must not out-rank (and therefore block) a live rival
- **Deterministic Tie-Breaking**: Hash comparison ensures all peers make the same decision
- **Automatic Abort**: Losing transaction is cleanly aborted
- **Parallel Non-Conflicting**: Transactions on different blocks proceed in parallel

### Releasing an Abandoned Transaction

`activeTransactions` doubles as each member's reservation table over blocks: while an entry sits
there, `findConflict` measures every later transaction against it. A member drops an entry as soon as
it can prove the transaction is finished — consensus reached, enough signed `reject` votes that
super-majority is unreachable (`TransactionPhase.Rejected`), or enough transient refusals for the same
(`TransactionPhase.ConflictSuperseded`) — including the case where the member's own vote is the one
that makes it unreachable. A member never keeps a record it conflict-voted: it already holds the
winner, and keeping the loser would reserve the same blocks twice. Absent such proof the only release
is the staleness sweep inside `findConflict` (`CONFLICT_STALE_THRESHOLD_MS`, 2 seconds), which runs
*before* the race is decided so an abandoned entry never wins a contest it should not be in. The
clock behind both the sweep's comparison and the `lastUpdate` stamp it reads is injectable
(`ClusterMemberComponents.now`, defaulting to `Date.now`) so a test can age a reservation without
sleeping; no other clock read in `ClusterMember` is injected.

That leaves the coordinator responsible for telling members about an abandonment they cannot see for
themselves. When it abandons a transaction at the `rejected-by-validators` branch — or at the
`conflict-race-lost` branch, when the merged conflict/reject votes are themselves enough to prove
super-majority unreachable — it replays the merged record to every peer in the cohort
(`ClusterCoordinator.broadcastAbandonment`):

- **No new message type.** It is the same `update()` call every phase uses, so a member re-derives
  `Rejected` from votes it verifies itself and clears; nothing about the wire format changes.
- **Proof-carrying, so trust is not required.** A member accepts the release only because the
  signatures it is shown prove it, which is why the `supermajority-failed` branch — where peers were
  silent and the record therefore proves nothing — deliberately does *not* broadcast, and why the
  `conflict-race-lost` branch broadcasts only once the votes it holds carry that proof.
- **Fire-and-forget.** The coordinator throws to its caller immediately and never awaits or rethrows
  delivery: an abandonment must not turn into a different failure. The staleness sweep remains the
  backstop when delivery fails, and a retry that outruns the broadcast simply loses one more race.

## Cryptographic Security

### Signature System

All operations are cryptographically signed to ensure integrity:

```typescript
// Promise signature computation
private async computePromiseHash(record: ClusterRecord): Promise<string> {
  const msgBytes = new TextEncoder().encode(
    record.messageHash + JSON.stringify(record.message)
  );
  const hashBytes = await sha256.digest(msgBytes);
  return uint8ArrayToString(hashBytes.digest, 'base64url');
}

// Commit signature computation
private async computeCommitHash(record: ClusterRecord): Promise<string> {
  const msgBytes = new TextEncoder().encode(
    record.messageHash + 
    JSON.stringify(record.message) + 
    JSON.stringify(record.promises)
  );
  const hashBytes = await sha256.digest(msgBytes);
  return uint8ArrayToString(hashBytes.digest, 'base64url');
}
```

What a vote actually signs is `<hash>:<type>[:<extra>]`, where `extra` is that variant's own field —
a reject's reason, a conflict's winning hash. Both the signer and every verifier build those bytes
through the single `clusterVoteSigningPayload` / `clusterVoteVerificationPayload` pair in db-core
(beside the `Signature` type): a second copy that forgets a variant would not fail loudly, it would
report an honest vote as an invalid signature.

### Signature Verification

```typescript
private async validateSignatures(record: ClusterRecord): Promise<void> {
  // Validate promise signatures. Reject on any failure; only report an
  // InvalidSignature penalty when the outcome proves the key belongs to peerId.
  const promiseHash = await this.computePromiseHash(record);
  for (const [peerId, signature] of Object.entries(record.promises)) {
    const outcome = await this.verifySignature(record, peerId, promiseHash, signature);
    if (!outcome.valid) {
      if (outcome.penalize) {
        this.reputation?.reportPeer(peerId, PenaltyReason.InvalidSignature, ...);
      }
      throw new Error(`Invalid promise signature from ${peerId}`);
    }
  }
  // Commit signatures follow the same pattern against computeCommitHash.
}
```

**Key ↔ peer-id binding.** `verifySignature` does not trust the public key a record
self-asserts for a peer. For a libp2p Ed25519 identity the peer id **is** the multihash
of the public key (`peerIdBindsPublicKey` in `cluster/peer-key-binding.ts`), so the
embedded key is checked against the id before the signature is verified. Without this a
coordinator could attribute a vote to any peer id `X` while signing it with a key it
controls (stored under `peers[X].publicKey`), and verification would pass.

`verifySignature` returns a `VerifyOutcome` (`{ valid:true } | { valid:false; penalize:boolean }`)
rather than a bare boolean, and is **total** on hostile input (it never throws):

- missing/empty key, non-Ed25519 id, key **not bound** to the peer id, or malformed
  key/signature bytes → `{ valid:false, penalize:false }` — reject, but do **not** report
  the named peer, whose id may be attacker-chosen;
- key **is** bound but the signature fails to verify → `{ valid:false, penalize:true }` —
  a genuine bad vote from a proven identity.

The binding proves a vote was signed by the key its id names; it does **not** decide which
peer ids are legitimately in the cohort (a coordinator can mint fresh keypairs whose ids
bind to their own keys). Sybil/cohort membership is a separate layer (cohort-topic
membership certificates). The dispute path (`dispute-service.ts`) applies the same binding
gate before penalizing a `false-approval`.

## Fault Tolerance and Recovery

### Commit Retry Loop

Once the tail block commits, the coordinator now tracks any peers that promised but failed to acknowledge their commit. These peers are treated as *in-doubt* participants and are retried with exponential backoff until:

- The peer acknowledges the commit and the local record reflects its signature; or
- The retry budget is exhausted (defaults: 5 attempts, the first 250 ms after the missed broadcast and each later one after double the previous wait, capped at 8 s — so the last attempt lands about 7.75 s after the miss).

A node built by `createLibp2pNode` always persists the retry: its serving half builds a `PersistentTransactionStateStore` over the node's own key-value store, and `recoverTransactions` resumes a persisted retry at start. How much of it survives a restart is exactly how durable that store is — a node left on the default in-memory store keeps the retry only for the life of its process, so a member that stays away longer than the schedule, or whose coordinator restarts meanwhile, is not owed anything afterwards. At three machines such a member still heals on its own reads — it holds the pending record it stored when it promised, and a read that sees the action committed in the collection's log promotes it — which `packages/db-p2p/test/member-leaves-and-returns.spec.ts` pins alongside the retry path.

Retries reuse the original `ClusterRecord` so peers that missed the initial commit can still apply the operation idempotently. A retry can itself complete the commit majority — in a two-member cohort that ran a commit round (the other member's promise-round commit was not kept) and whose other member missed it, the record carries only the coordinator's commit until the retry reaches that member, which then applies on receipt — so once a retry leaves the record at a majority it runs the same consensus broadcast as the first pass: the coordinator's own member first if it has not applied, then any member that has not applied or reports a refused commit.

The same retry carries a pend's decision that is waiting for its commit ([Phase 2](#phase-2-commit-execution-simple-majority-required)). `pendDeliveryDeferralMs` (`ClusterConsensusConfig`, default 2000 ms, `DEFAULT_PEND_DELIVERY_DEFERRAL_MS`; resolved in the `CoordinatorRepo` constructor beside the retry settings above) is that retry's first interval, and it is not a counted attempt: the attempt budget and the backoff start with the first retry after it. `0` turns the deferral off, and a two-member single-collection write then costs the other member four requests. The commit that follows a pend usually arrives within milliseconds when the writer runs on the coordinating node, and within one writer-to-coordinator round trip otherwise, so a deferral that runs out first costs only the standalone delivery it replaced.

A successful retry clears the pending list; hitting the max attempts emits `cluster-tx:retry-abort` so operators can intervene. The coordinator keeps the transaction in memory while the retry is live, ensuring follow-up requests (reads, additional commits) see a consistent state, and releases it when the retry ends — whichever way it ends. All three terminal exits (the commit finished with no retry pending, the retry caught every peer up, the retry gave up) go through one `releaseTransaction` in `packages/db-p2p/src/repo/cluster-coordinator.ts`, which cancels any armed retry and then deletes the in-memory entry and the persisted coordinator state on a 100 ms deferral, logging `cluster-tx:transaction-remove` with a `reason` naming the exit.

Cluster members are idempotent: they ignore duplicate commits once their signature is present, so forced retries do not double-apply user operations.

The timer is not the only way a pending peer gets the record: any other request the coordinator sends that peer carries it first ([below](#owed-deliveries-ride-on-the-next-request)), and a peer that takes it that way leaves the retry exactly as one the timer reached does. The timer skips a peer while a request is taking the record to it — carried on another request, or its own round's request still unanswered — and it is still pending until that request's answer says it took the record.

**Stragglers are owed the record.** A member a round stopped waiting for ([Phase 1](#phase-1-promise-collection-super-majority-required)) is put in the retry's pending set when the rounds end, so a transaction with a straggler always arms a retry, and the persisted coordinator state lists it for `recoverTransactions`. Its answer, whenever it comes, is folded in like a carried one: its apply report and, when signed over the record's promise map, its commit join the record. A broadcast answer settles the member, since the coordinator's own member applied first; a promise or commit answer settles it only when it reports having applied without a refused commit, and otherwise the retry sends it the record. A late commit that completes a majority the commit round fell short of is left to the next retry run, which broadcasts once the record carries one.

**A run that can send nothing spends nothing.** When every pending member has a request riding to it, the run re-arms at the same attempt and interval instead of counting an attempt. A silent straggler's request routinely outlives the whole budget above; counting those runs would release the transaction with the straggler never delivered. The re-armed timer waits the longest retry interval, as a fallback only: the answer that ends one of those requests re-arms the retry at its own interval, so a member that request left owed is sent the record promptly, and a request riding to its deadline costs a few timer wakes rather than one per interval. The wait stays bounded, because every in-flight request ends at its RPC deadline (`packages/db-p2p/src/rpc-deadline.ts`), after which the member is sent the record and attempts count again.

### Owed deliveries ride on the next request

A record whose retry still lists a peer, and which already carries a commit majority, is **owed** to that peer: it is decided, and the peer only has to receive it. `ClusterCoordinator.updateMember` is the one place a request goes to a remote member, and there it attaches the peer's owed records ahead of the request's own record — oldest first, at most `MaxCarriedRecords` (4, `packages/db-core/src/cluster/structs.ts`), never the record the request is for, and only once the coordinator's own member has applied the record, so the coordinating member still applies first. A record short of a majority is never carried: re-sending it asks for a vote, and the compact answer below has no room for one.

On the wire the request envelope `{ operation: 'update', record }` gains an optional `carried: ClusterRecord[]`, and the answer to a request that carried any gets one more field, `carried: CarriedOutcome[]`, on whatever it already returns — the record, a redirect, or the error envelope. Each `CarriedOutcome` is `{ messageHash, delivered, outcome?, error? }`, one per carried record in the order sent, where `outcome` is the member's own `applyOutcomes` entry. `ClusterService` applies the carried records first, in order, each exactly as it takes a standalone record — address learning, the redirect check (a redirect is "not delivered"), then the member's `update` in its own `try`, so one carried record's failure never fails the request — and then the request's own record. The loop is `applyCarriedRecords` in `packages/db-p2p/src/cluster/carried-records.ts`, which the mesh harness's client runs too. A `carried` that is not a list of at most four records is ignored, not refused.

- **Who is carried to.** Every answer a member gives stamps `MemberApplyOutcome.acceptsCarried`. The coordinator remembers, per peer, what that peer's own last answer said (1024 peers, least recently used dropped), and carries only to a peer whose last answer stamped it — and only when this node's client for that peer can carry at all (`ICluster.updateCarrying`), whatever the peer advertises. An older member never stamps it, so it is never carried to and gets the timer's deliveries, as before; an older coordinator never sends the field.
- **A commit carries its own pend.** A request that commits or cancels an action carries that action's owed pends first, ahead of the other owed records and even while another request is already carrying them. For a single-collection write on a two-member cohort the pend is owed this way by design, so this is its ordinary path. The member has then applied the pend — or refused it — before it votes on the commit or applies the cancel, which is what the commit-promise guard (`validateCommitAgainstRefusedPend`, below) needs to see; a cancel that overtook its pend would leave a pending record nothing removes. A second copy is answered from the member's dedup.
- **A late pend refusal answers the commit.** A conflict-shaped pend refusal a peer reports on a carried or retried delivery is kept, by action id and the blocks the pend named, until a commit of the action touching one of those blocks reads it (`ClusterCoordinator.takeLatePendRefusals`, 1024 actions, dropped when a new pend of the same action and blocks starts). Scoping by block is what keeps one collection of a multi-collection transaction, which commits concurrently with the others under the same action id, from taking a sibling's refusal. When the commit throws — typically that peer refusing to co-sign it — `CoordinatorRepo.commit` answers with the refusal instead: the retryable conflict the pend would have returned had the peer applied it in time. A commit that returned an answer keeps it, and so does a throw over a revision this node already holds under the same action (`coordinator-repo:commit-late-pend-refusal` records which).
- **Taking and returning.** A record is marked in flight for the peer when it is attached, so two concurrent requests never both carry it (a commit's own pend excepted, above). When the answer says the peer took it, the coordinator books it as it books a delivery by the timer — the peer's report joins the record, the peer leaves the retry, the retry ends when nobody is left (or, when the timer's own run is in progress, that run ends it, since its broadcast can still put a peer back), and the coordinating member gets its second reconcile if the peer now reports holding the revision. Otherwise — not delivered, or the carrying request failed — the record stays owed for the timer or the next request. A member dedups a record it already applied, so a lost answer costs only a re-send.
- **Size.** `ClusterClient.updateCarrying` sends the request without its carried records, reporting each not delivered, when they would push it past the cluster protocol's frame limit — `MAX_BLOCK_MESSAGE_BYTES` (8 MiB) in `packages/db-p2p/src/protocol-limits.ts`, the same limit the request is then sent and decoded under (`carried:too-large` under `cluster-client`). A held-back pend record near the per-transaction limit plus the commit record it rides with fits inside the limit's envelope reserve, so in practice this fires only when several decided pend records are owed to one peer at once.

### Timeout Management

The system implements comprehensive timeout handling:

```typescript
private setupTimeouts(record: ClusterRecord): {
  promiseTimeout?: NodeJS.Timeout;
  resolutionTimeout?: NodeJS.Timeout;
} {
  if (!record.message.expiration) {
    return {};
  }
  
  return {
    promiseTimeout: setTimeout(
      () => this.handleExpiration(record.messageHash),
      record.message.expiration - Date.now()
    ),
    resolutionTimeout: setTimeout(
      () => this.resolveWithPeers(record.messageHash),
      record.message.expiration + 5000 - Date.now()
    )
  };
}
```

### Peer Recovery

When peers fail or become unreachable:

```typescript
private async resolveWithPeers(messageHash: string): Promise<void> {
  const state = this.activeTransactions.get(messageHash);
  if (!state) return;
  
  // Attempt to resolve with available peers
  for (const [peerId, peer] of Object.entries(state.record.peers)) {
    if (peerId === this.peerId.toString()) continue;
    
    try {
      const client = ClusterClient.create(peerIdFromString(peerId), this.peerNetwork);
      const peerRecord = await client.update(state.record);
      
      if (Object.keys(peerRecord.commits).length > 0) {
        await this.handlePeerRecovery(peerRecord);
        break;
      }
    } catch (error) {
      console.error(`Failed to resolve with peer ${peerId}:`, error);
    }
  }
}
```

### Cleanup and Garbage Collection

Automatic cleanup prevents memory leaks:

```typescript
private queueExpiredTransactions(): void {
  const now = Date.now();
  for (const [messageHash, state] of this.activeTransactions) {
    if (state.record.message.expiration && state.record.message.expiration < now) {
      this.cleanupQueue.push(messageHash);
    }
  }
}

private async processCleanupQueue(): Promise<void> {
  while (this.cleanupQueue.length > 0) {
    const messageHash = this.cleanupQueue.shift();
    if (!messageHash) continue;
    
    const state = this.activeTransactions.get(messageHash);
    if (!state) continue;
    
    const phase = await this.getTransactionPhase(state.record);
    if (phase !== TransactionPhase.Consensus && phase !== TransactionPhase.Rejected) {
      this.activeTransactions.delete(messageHash);
    }
  }
}
```

## Usage Patterns

### Setting Up a Cluster Node

```typescript
// Create cluster member with storage repo and signing key
const clusterMember = new ClusterMember(
  storageRepo,
  peerNetwork,
  peerId,
  privateKey
);

// Create cluster service
const clusterService = clusterService({
  protocolPrefix: '/optimystic/<network>',
  maxInboundStreams: 32
});

// Start the service
await clusterService.start();
```

### Initiating a Distributed Transaction

```typescript
// Create cluster record
const record: ClusterRecord = {
  messageHash: await createMessageHash(message),
  peers: await getClusterPeers(blockId),
  message: repoMessage,
  promises: {},
  commits: {}
};

// Send to cluster members
const promises = Object.keys(record.peers).map(peerId => {
  const client = ClusterClient.create(peerIdFromString(peerId), peerNetwork);
  return client.update(record);
});

// Wait for consensus
const results = await Promise.all(promises);
```

### Handling Incoming Transactions

```typescript
// Automatically handled by ClusterMember
const updatedRecord = await clusterMember.update(incomingRecord);

// System automatically:
// 1. Validates the record
// 2. Checks for conflicts
// 3. Provides promises/commits
// 4. Executes on consensus
// 5. Propagates updates
```

## Performance Characteristics

### Latency Considerations

- **Promise Phase**: Single round-trip to all peers (~100-500ms)
- **Commit Phase**: Second round-trip for final confirmation (~100-500ms)
- **Total Transaction Time**: two round trips to each remote member in a cohort of three or fewer — in a cohort of three members apply on receipt of the commit round; in a cohort of two there is no commit round, and the second is the decision, which for a single-collection write's pend rides on the commit's first request instead, so such a write costs three in all; a third, the consensus broadcast, in a cohort of four or more, and to any member that missed the commit round or reports a refused commit
- **A slow member**: each round waits only until its outcome is decided, plus a grace of as long again (at least 50 ms), so a member that is connected but silent holds a round up by about twice its decision time rather than its RPC deadline — where the cohort can decide without it. Which rounds can depends on the cohort's size (the table under [Phase 2](#phase-2-commit-execution-simple-majority-required)): from four members up every round can; at three the promise round still needs every member; at two nothing changes

### Throughput Optimization

- **Parallel Processing**: Non-conflicting transactions processed concurrently
- **Pipelining**: Multiple phases can overlap for different transactions
- **Batching**: Multiple operations can be grouped in single transactions

### Scalability Factors

- **Cluster Size**: O(n) communication complexity where n = cluster size
- **Conflict Rate**: Higher conflicts reduce parallelism
- **Network Latency**: Directly impacts transaction completion time

## Error Handling and Monitoring

### Error Conditions

Errors are thrown as plain `Error` instances with descriptive messages. Key error conditions:

- **Cluster too small**: `Cluster size N below minimum M and not validated` — cluster doesn't meet `minAbsoluteClusterSize` and FRET validation failed
- **Downsize rejected**: `Cluster size N below configured minimum M` — `allowClusterDownsize` is false and a cohort of two or more members is smaller than `clusterSize`. A cohort of at most one peer never reaches this check: it commits alone, answered as durability class `local` or `unrouted`, whatever the flag says
- **Super-majority failed**: `Failed to get super-majority: N/M approvals (needed K, R rejections)` — too few approving promises
- **Validator rejection**: `Transaction rejected by validators (N/M rejected): reasons` — rejection count exceeds `maxAllowedRejections`
- **Membership not admitted**: a member declines to vote on the coordinator's declared peer set. Carried as the `rejectReason` on the member's `reject` promise (not thrown), so it feeds the dispute accounting. Variants:
  - `membership-not-admitted:self-not-member` — the declared peer set does not contain this member; always enforced, never bypassed by `allowUnvalidatedSmallCluster`
  - `membership-not-admitted:below-floor (declared=D, floor=F, kEst=K)` — the member has a confident derived view of `K` peers and the declared set of `D` is below `⌈membershipAdmissionFraction · K⌉`
  - `membership-not-admitted:low-confidence-downsize (declared=D, floor=F, assumedClusterSize=A)` — the member has no confident network-size estimate, so the floor falls back to the operator-asserted `assumedClusterSize`. The numbers name the local setting that caused it: if `A` is larger than the cohort you actually run, lower `clusterPolicy.assumedClusterSize`
  - `membership-not-admitted:inconsistent-with-derived-view` — the declared set differs from the member's derived view by more than `clusterSizeTolerance · kEst` peers

  The derived view comes from `record.message.coordinatingBlockIds[0]` — the block the coordinator selected the cohort by. It lives inside `message` (and therefore inside `messageHash`), never as a top-level record field, so a relaying peer cannot rewrite it. `ClusterCoordinator.executeClusterTransaction` stamps it onto a per-transaction copy of the message from the cohort key it is handed, so pend, commit and cancel all carry one. The member additionally requires that id to be a block the record's **own** operations name (`getAffectedBlockIds`); if it is not, the member logs `cluster-member:coordinating-block-unbound` and takes the low-confidence path above rather than deriving a cohort of the coordinator's free choosing.
- **Expiration**: `Transaction expired` — transaction's `message.expiration` timestamp passed
- **Hash mismatch**: `Message hash mismatch` — incoming record's message doesn't match its hash (forgery detection)
- **Signature invalid**: `Invalid promise/commit signature from peerId` — cryptographic signature verification failed

### Monitoring Metrics

- **Active Transactions**: Count of ongoing consensus operations
- **Success Rate**: Percentage of successful consensus operations
- **Average Latency**: Time from initiation to consensus
- **Conflict Rate**: Percentage of transactions that conflict
- **Peer Connectivity**: Health of connections to cluster peers

## Security Considerations

### Cryptographic Integrity

- **Message Hashing**: SHA-256 hashes (base58btc encoded) uniquely identify transactions
- **Signature Verification**: Ed25519 signatures on promise and commit hashes are verified against the public key registered in `ClusterPeers` — but only after that key is confirmed to be the one the voting peer id provably names (`peerIdBindsPublicKey`). Without this binding a coordinator could attribute a vote to any peer id while signing with a key it controls; forged and unbound-key signatures are both rejected. See *Signature Verification* under *Cryptographic Security* for the full binding/penalty semantics.
- **Replay Protection**: `executedTransactions` cache (10-minute TTL) prevents re-execution of committed transactions

### Access Control

- **Peer Identity**: Ed25519 key pairs tied to libp2p peer IDs
- **Cluster Membership**: Only peers returned by `findCluster()` (via FRET) participate in consensus for a given block — the coordinator included. `ClusterCoordinator.executeClusterTransaction` refuses to run a transaction for a resolved cohort that excludes its own member; `CoordinatorRepo` refuses a write for a block whose cohort excludes this node, or whose cohort lookup failed (`ResponsibilityRefusalError`); and `RepoService.checkRedirect` sends a misrouted inbound request to the cohort, asking the node's own key network the same question. See [docs/internals.md §Proximity Verification](../../../docs/internals.md#proximity-verification)
- **Network-Membership Scoping**: When several networks share the same physical nodes/bootstraps, FRET's network-agnostic seeding can admit a peer that only belongs to *another* network (`control-B`) into this network's (`control-A`) routing ring. Such a peer registers a different (network-namespaced) `identify` protocol, so its identify never completes here and its peerStore protocol list stays empty forever. `Libp2pKeyPeerNetwork` (constructed with this network's `protocolPrefix`) classifies each candidate from its peerStore protocols as `serves` (advertises `${protocolPrefix}/cluster|repo/1.0.0`), `foreign` (advertises only another network's), or `unknown` (not yet identified — a fresh same-network peer *or* a permanent cross-network contaminant). `findCoordinator` and `findCluster` derive their candidates from one shared, ordered assembly (`assembleServingCohort` in `packages/db-p2p/src/libp2p-key-network.ts`): FRET's nearest live ring members for the key, over-fetched to a wider proximity band so a cross-network peer cannot displace a legitimate same-network peer, filtered to `serves` members with proximity order preserved, and cut to the nearest `clusterSize`. Neither ever selects a `foreign` **or** `unknown` peer: an `unknown` (possibly cross-network) peer is never gambled on, because a permanent cross-network contaminant and a fresh same-network peer mid-identify are indistinguishable while `unknown`, so picking one risks contaminating the write — its `cluster`/`repo` dial then negotiates a different network's protocol and fails. The membership filter re-reads a peer's peerStore record whenever libp2p reports it changed, which `identify` completing does (`PeerRecordCache` in `packages/db-p2p/src/network/peer-record-cache.ts`), so an unconfirmed peer becomes selectable only once `identify` flips it to `serves` within the retry window; otherwise selection falls to self-coordination — but only when self is itself in the cohort. Self is classified on the same footing as every other peer, from the protocols this node itself registers (`selfServes` in `packages/db-p2p/src/libp2p-key-network.ts`): a node that serves this network's `cluster`/`repo` protocol is in a block's cohort exactly when it is among the nearest `clusterSize` serving peers — at its proximity position, never as an extra copy — and a node that registers neither (a client-only node) is in no cohort at any width, may see an empty `findCluster`, and never self-coordinates. When the serving peers number at most `clusterSize`, the nearest `clusterSize` are all of them, self included, so every documented small deployment sees every serving node in every cohort; on a wider network a writer is responsible for only some of the blocks it writes, and the rest go to their cohorts over the network. The writer's `NetworkTransactor` groups a write's blocks onto as few coordinators as cover them, and on a tie picks its own node when that node is in the cohort (`localPeerId`; `bestCoveringPeer` in `packages/db-core/src/transactor/network-transactor.ts`), so a block the writer is responsible for costs no network hop. It never picks itself over a member covering more blocks, so blocks with disjoint cohorts go out as one batch per cohort. A freshly-formed single-network mesh is not starved — when self is the only serving member the cohort is self-only, which completes the write alone (the solo path runs no consensus and does not read `allowClusterDownsize`), and the legitimate peer is re-selected as `serves` on the caller's retry once its `identify` completes. One exception to "empty means `unknown`": a peer this node has already seen advertising this network's protocols reads `serves` while its list is empty, and with network-state `persistence` that verdict survives a restart (`rememberedServing` in `packages/db-p2p/src/libp2p-key-network.ts`), so a restarted node whose peerStore is still empty assembles the cohort it had before rather than a self-only one; a non-empty list always replaces the verdict. When self is unavailable (excluded by the caller, or not among the key's responsible peers) and only `foreign`/`unknown` (not-yet-confirmed) peers remain, `findCoordinator` throws `NO_NETWORK_COORDINATOR` rather than a generic no-coordinator/super-majority error.
- **Which Addresses A Published Record Carries**: the `ClusterPeers` map `findCluster` returns is dialed by *other* peers, so every address in it must be reachable by a third party. Two sources feed it, in this order: the remote address of each **outbound** connection we hold to the member, then that member's peerStore addresses (which arrive via `identify`/`identifyPush`). Both halves are joined by one function — `publishableAddrsForPeer` in `peer-address-book.ts` — which `findCluster` and every redirect-address resolver share, so a record and a redirect cannot describe the same peer differently. **Inbound** connections contribute nothing. For an outbound connection `remoteAddr` is the address we dialed — a real listen or circuit address; for an inbound one it is the far side's *ephemeral source socket*, the port their OS picked for that single connection, which nobody else can reach. Publishing it was worse than publishing nothing: a receiving peer cannot distinguish it from a listen address (`mergeRecordPeerAddresses` drops only empty lists, `parseCarriableMultiaddrs` only unparseable strings), so it merged, consumed a slot against `MAX_MERGED_ADDRS_PER_PEER`, turned an instant `NoValidAddressesError` into a burned connection attempt, and could only be displaced by a *successful* connection — the one thing that address made impossible. It also silenced the `findCluster:addressless-members` diagnostic, which counts members with **zero** parsed addresses and therefore never fired on an entry holding one bad address. The rule lives in one predicate, `publishableConnectionAddr` in `peer-address-book.ts`, next to `parseCarriableMultiaddrs` — "a string from the wire we are willing to carry" and "an address we are willing to publish to a third party" are different questions, and each has exactly one definition. Only the first is a validity question: an address reaching a producer from a connection or the peerStore arrives parsed and is carried that way, and becomes text once, where it goes on the wire. **Redirect payloads obey the same rule**, since they are handed to a third party for the same purpose: the `getConnectionAddrs` resolver wired in `libp2p-node-base.ts` and the fallbacks in `cluster/service.ts` and `repo/service.ts` all go through `publishableAddrsForPeer`. They previously read connections alone and so omitted the peerStore half — meaning a cohort member reachable only through a relay, that had only ever dialed *us*, was published with no address at all in a redirect while a cluster record carried its circuit address. Because a peerStore read is asynchronous, `ClusterService.checkRedirect` and both `getConnectionAddrs` hooks are async. The narrower rule of keeping inbound addresses that contain `/p2p-circuit` was considered and rejected: on a destination peer, an inbound relayed connection's `remoteAddr` is composed as `<our own connection to the relay>` + `/p2p-circuit/p2p/<dialer>`, which is only dialable if *our* hop to the relay was itself outbound. The decisive reason is a reservation asymmetry — a relay grants a hop only when the **destination** holds a reservation with it, never the dialer (`@libp2p/circuit-relay-v2` `handleConnect`, status `NO_RESERVATION`), so the relay that address names is *ours*, and a third party dialing it reaches the dialer only if the dialer coincidentally also holds a reservation there. The decision is recorded as an accepted-tradeoff `NOTE:` on `publishableConnectionAddr` itself, so a future reader meets it at the three lines that tempt the change. The cost of the rule is that an inbound-only member with an empty peerStore is published with no address at all — which is correct, and now visible, because `addressless` counts it.

- **This Node's Own Entry Is Memoized**: the two sources above describe how a record's entry for a *remote* member is built. Self's entry is not built that way — it carries `libp2p.getMultiaddrs()`, and that call is expensive **on a node with a wildcard listen address**: expanding `0.0.0.0` across the host's interfaces goes through `os.networkInterfaces()`, a full network-interface sweep measured at 3.19 ms of a 3.49 ms `findCluster`. The cost is a property of the configuration, not of the call — measured on one host, `getMultiaddrs()` costs 4.44 ms/call with a TCP listener and 0.001 ms/call on a dial-only client with no listen addrs (nothing to expand, empty address list). Listening peers pay it; an edge client does not. Since every commit resolves a cohort (`CoordinatorRepo.commit` → `getClusterPeerIds` → `findCluster`), a cold `apply schema` was paying one interface sweep per commit — on a solo node, about half the operation's entire wall time (gotchoices/Optimystic#8) — to recompute an identical answer each time. `Libp2pKeyPeerNetwork` therefore derives self's addresses once and holds them until libp2p reports `self:peer:update`, the event fired when this node's own address set changes. Two consequences worth knowing: libp2p debounces that event by 1000 ms behind a fire-and-forget peer-record write, so a published record can carry the previous address set for about a second after a transport starts or stops listening; and the freshness of self's entry now depends on that event arriving at all. Neither is load-bearing while addresses change at startup and relay-reservation time rather than per write, and a momentarily-stale entry lands on the same retry/exclude paths as an `addressless` or undialable one — but a stale *self* address that nobody can account for should send a reader to this memo first.

- **Which Addresses *We* Can Dial (Not The Same Question)**: a relay learns its own reservation holders by the address they advertise — `/<relay's transport addr>/p2p/<relay's peer id>/p2p-circuit`. That address is correct and useful to every node except the relay, which would have to relay to the client through itself to use it. So a dial failure on a relay has **two** causes with identical libp2p error text: "nobody ever taught us an address", and "every address we hold routes back through us". Only the first is ever repaired by a retry — once a reservation holder's connection drops, only the client can re-initiate, and there is no address the relay could synthesize that would work. `Libp2pKeyPeerNetwork.connect` therefore reads the peerStore once on the **cold** path (never on the warm path, where a live direct or limited connection is still preferred and used) and classifies via `classifySelfDialability` in `peer-address-book.ts`: at least one address not routed through self → dial as before; non-empty but all self-relay → throw `SelfRelayOnlyAddressesError` (`code = SELF_RELAY_ONLY_ADDRESSES`) immediately, so the caller's exclude-and-continue logic moves to another cohort member instead of burning a dial timeout; empty → dial as before, so a genuinely-unknown peer keeps libp2p's own error. Detection is a multiaddr **component** check (`routesThroughRelay`), not a substring test for `/p2p/<self>/p2p-circuit`: the target peer id appended after the marker, a circuit naming no relay, and multi-hop chains all read differently as text. Note this predicate is deliberately *not* the publishing rule above — a self-relay address is perfectly **publishable** (a cohort sibling reaching the member through our relay is the working path) and simply not **dialable by us**, so `findCluster` keeps publishing it and only *counts* the condition, as `selfRelayOnly` on `findCluster:done` alongside `addressless`. One log line now separates "never taught" from "taught something we cannot use". The error surface libp2p produces for the unguarded dial is environment-dependent — `NoValidAddressesError` when no candidate survives the transport filter, an `AggregateError` of per-address `Can not dial self` otherwise — which is why the address book, not the error name, is the reliable signal.

- **Self-Coordination Is Never Memoized**: `findCoordinator` keeps a 30-minute coordinator cache that is consulted ahead of every selection tier but one — a read's own-replica tier, below — and a pick of **self** is never written to it. During startup — before the first dial completes — FRET knows only this node, so the cohort tier legitimately picks self; caching that choice would keep every later read of the key pinned to this node's own (possibly stale) replica for the full cache lifetime even after real peers arrived, which is especially damaging for an addressless client that later updates cannot reach. Caching self buys nothing regardless: self is always reachable and every self-selecting tier re-derives it locally with no dial and no retry sleep. The rule is enforced at the single write point — `recordCoordinator` ignores a self-valued write — because most writers are *outside* the class: it is public, and `NetworkTransactor` writes back whatever `findCoordinator` returned (including self) after each pend, while `RepoClient`/`ClusterClient` write redirect targets. Gating only the internal selection tiers would leave the transactor free to re-create the very entry this rule exists to prevent. Enforcing on write rather than sweeping the cache later also means a self entry never exists to be read, so the cache tier — which is consulted *ahead* of every other guard-checking tier — can never hand back self. Finally, **every** tier that can select self first clears `shouldAllowSelfCoordination()`, not just the last-resort tier: a node that has previously seen a larger network and is currently isolated must refuse to serve its own data, and self sitting in the key's cohort (essentially always on a small or forming network) must not be a way around that guard. A guard refusal on the cohort tier merely drops self from that tier's candidate list and lets selection fall through — a reachable remote peer is still preferred — so `SELF_COORDINATION_BLOCKED` is raised only when no other coordinator exists. The guard is the second gate, not the first: self is a candidate at all — on the cohort tier and as the last resort alike — only when it is in the key's cohort (see *Network-Membership Scoping*). A node that is not among a block's responsible peers never coordinates that block, however isolated it is; its lookup fails with `NO_COORDINATOR_AVAILABLE` (or `NO_NETWORK_COORDINATOR` when the membership filter dropped an unconfirmed candidate), while `SELF_COORDINATION_EXHAUSTED` keeps its meaning of "the caller excluded self on a solo node". The cohort tier ranks the cohort's reachable members by reputation with a stable sort, so equal scores keep proximity order and two writers with the same cohort name the same coordinator; the connected-peer fallback can still pick a serving peer outside the cohort when no member is connected, which is a redirect hop rather than a placement. A **read** of a key whose cohort holds self goes to self ahead of the cache whenever the guard allows it outright (`selfReadVerdict` in `packages/db-p2p/src/libp2p-key-network.ts`): the cache holds only remote picks and every commit writes one, so consulting it first kept a responsible node's reads leaving the machine, although a remote coordinator answers from its own copy under the same read-repair window. A guard denial, even a deferrable one, leaves that read to the tiers below, and a caller that excludes self (the transactor's second-chance retry) skips the tier. The coordinator cache is trusted without re-deriving the cohort: a cached peer that has since left the cohort is corrected on the next hop, by the receiving node's redirect (whose target overwrites the hint) or by exclusion when its dial fails.

- **The Coordinator Retry Window Is Evidence-Gated**: `findCoordinator` sleeps 500ms between selection attempts only while it holds zero connections — and only when a peer could plausibly arrive during that sleep. The verdict is read fresh on each attempt from two signals: a non-self FRET neighbour for the key (exclusion- and ban-filtered; the membership filter is deliberately *not* applied, since an `unknown` peer flipping to `serves` mid-window is precisely the case the window exists for) and a dial libp2p is currently attempting (`queued`/`active` in `getDialQueue()`). With neither present the loop breaks to the self-coordination tier immediately, so a genuinely isolated node stops paying ~1s per block on operations that touch several blocks. It is *not* answered from configuration or history: whether bootstrap peers were configured is fixed at construction (a node configured with one reads as `'joining'` forever, whether or not it ever reached it) and `networkHighWaterMark` only ever rises, so both kept the window open on nodes that could never fill it — the `'joining'`/`'forming'` label is now diagnostic-only, surviving as `mode=` in the `retry-futile` log line. The configured bootstrap peers do drive two other rules, neither of which is a per-lookup delay: a bounded, evidence-gated wait that is closed for good the first time it ends without contact, and a refusal to rule a block absent while one of those peers has never been heard from (see [docs/internals.md §Consensus Execution](../../../docs/internals.md#consensus-execution), the absence table under "A block read has three answers"). The peerStore is deliberately *not* consulted: a peer with a peerStore record but no FRET entry and no in-flight dial is one nobody is currently attempting, so sleeping does not dial it, and the scan would add an async datastore iteration to a per-lookup hot path. The accepted cost is that an *inbound* connection landing during a skipped sleep loses one lookup's routing to self — self picks are never cached, so the next lookup picks the new peer up. Skipping the wait never skips a decision: the break falls into the same last-resort tier, so a partitioned write still fails with `SELF_COORDINATION_BLOCKED`, just ~1s sooner.

### Attack Mitigation

- **Forgery Detection**: Message hash is validated against message content; mismatches are rejected
- **Byzantine Tolerance**: Super-majority threshold (default 75%) means both halves of a 50/50 partition cannot commit; up to 25% Byzantine nodes are tolerated
- **Equivocation Detection**: `detectEquivocation()` in `mergeRecords()` compares existing vs incoming vote types for each peer. If a peer changes their vote (approve↔reject) for the same transaction, the first-seen signature is preserved and a `PenaltyReason.Equivocation` penalty (weight 100) is applied. A single equivocation exceeds the default ban threshold (80), resulting in immediate peer exclusion. Same-type re-delivery (retransmission) is not flagged.
- **Timeout / DoS**: Transaction expiration and cleanup intervals (60s queue, 1s process) prevent resource exhaustion from stale transactions
- **Reputation**: Failed peers are reported via `IPeerReputation` with `PenaltyReason.ConsensusTimeout`
- **No Self-Penalty**: every penalty above describes a peer OTHER than the reporting node. `PeerReputationService` is built with the node's own identifier (`selfPeerId`) and refuses any report naming it, so neither a local fault nor a forged inbound record can move this node's own score. `validateSignatures` above is the reason the guard lives at the scoring service rather than at its callers: it runs before any membership or authorization check, and an Ed25519 public key is derivable from the public peer id, so a stranger could otherwise have this node ban itself with two messages it need only be able to connect to send. The framing residual described under *Key ↔ peer-id binding* is unchanged for every other peer

## Network Size Estimation and Partition Detection

The cluster system integrates with FRET (Finger Ring Ensemble Topology) for network-wide size estimation and partition detection.

### Network Size Tracking

Cluster records include network size hints from the coordinator:

```typescript
export interface ClusterRecord {
  messageHash: string;
  peers: ClusterPeers;
  message: RepoMessage;
  promises: Record<string, Signature>;
  commits: Record<string, Signature>;
  suggestedClusterSize?: number;       // Cluster size observed by coordinator
  minRequiredSize?: number;            // Minimum required (when allowClusterDownsize=false)
  networkSizeHint?: number;            // FRET network size estimate
  networkSizeConfidence?: number;      // Confidence in estimate (0-1)
  disputed?: boolean;                  // True when minority rejected but super-majority approved
  disputeEvidence?: {                  // Evidence of dissent for dispute protocol
    rejectingPeers: string[];
    rejectReasons: Record<string, string>;
  };
}
```

**Size Observation Sources:**
- **FRET Digitree**: Primary source from chord ring topology
- **Ping Responses**: Peers share size estimates in ping messages
- **Cluster Messages**: Coordinators propagate size hints
- **Neighbor Announcements**: FRET announcements include size estimates

### Small Cluster Validation

When cluster size falls below minimum (default 3), the coordinator validates it's not a partition:

```typescript
private async validateSmallCluster(localSize: number): Promise<boolean> {
  const estimate = this.fretService.getNetworkSizeEstimate();
  
  if (estimate.confidence > 0.5) {
    // Check if estimates are within same order of magnitude
    const orderOfMagnitude = Math.floor(Math.log10(estimate.size_estimate + 1));
    const localOrderOfMagnitude = Math.floor(Math.log10(localSize + 1));
    
    return Math.abs(orderOfMagnitude - localOrderOfMagnitude) <= 1;
  }
  
  return true; // Accept in development without confident estimate
}
```

### Partition Detection

FRET monitors for network partitions using multiple signals:

- **Sudden Size Drop**: >50% reduction in network size estimate
- **High Churn Rate**: >10% peers/minute joining or leaving
- **Mass Unreachability**: Multiple peers suddenly unreachable
- **Goodbye Tracking**: Explicit leave messages vs silent failures

## Configuration Options

The cluster system supports comprehensive configuration through `ClusterConsensusConfig`:

```typescript
interface ClusterConsensusConfig {
  superMajorityThreshold: number;     // Default 0.75 (3/4)
  simpleMajorityThreshold: number;    // Default 0.51 (>50%)
  minAbsoluteClusterSize: number;     // Default 3
  allowClusterDownsize: boolean;      // Default true — lets a cohort of 2+ members below clusterSize run consensus; no effect on a lone node, which always commits alone
  clusterSizeTolerance: number;       // Default 0.5 (50% variance)
  partitionDetectionWindow: number;   // Default 60000ms (1 min)
  clusterSize?: number;               // Replication factor / target cohort breadth (default 10)
  assumedClusterSize?: number;        // Smallest cohort the operator asserts exists (admission gate; default 2 via libp2p-node-base)
  membershipAdmissionFraction?: number; // Default 0.75 — fraction of the size reference a declared set must meet
  cohortQueryTimeoutMs?: number;      // Default 1000ms, or max(1000, 3 × linkRoundTripMs) when the node declares one — one cohort peer's budget for one read-path request
  slotHoldWindowMs?: number;          // Default 3000ms; 0 disables — how long a member holds a block's next slot for a writer it has refused as stale SlotHoldAfterLosses (3) times
  readRepairMode?: 'off' | 'lazy' | 'paranoid'; // Default 'lazy' — whether a read of a block this node holds re-verifies it against the cohort behind the read (lazy), on every read and waiting (paranoid), or never (off)
  readRepairWindowMs?: number;        // Default 10000ms — how long a held block is served without starting a cohort consult (lazy only); must be a finite number above 0
  readRepairQuietWindowMs?: number;   // Default 300000ms; 0 disables — how long a held block goes without a consult while its whole cohort of two or three machines stays connected (lazy only); a value at or below readRepairWindowMs disables it in effect
  readRepairCoalesceMs?: number;      // Default 250ms; 0 disables — how long a consult started behind a read waits so the consults other reads start meanwhile share its request to each peer (lazy only); a round of 32 blocks sends at once
}
```

**`clusterSize` vs `assumedClusterSize`.** These are two different questions and must not be conflated:

- `clusterSize` is **how many copies to keep** — the replication factor the coordinator aims for when
  selecting a cohort. It says nothing about how many peers exist. Nothing may use it as a security
  yardstick.
- `assumedClusterSize` is **how many peers the operator asserts genuinely exist** — normally
  `min(clusterSize, nodes you actually run)`. Two independent consumers read it:
  - The **membership admission gate**, only on the fallback path where the member has no confident
    network-size estimate (which is what a partition induces). There it stands in for the measured
    estimate: the declared peer set must be at least
    `max(minAbsoluteClusterSize, ⌈membershipAdmissionFraction · assumedClusterSize⌉)`. When absent
    altogether the gate treats the size as *unknown* and admits (legacy behavior), because refusing
    every write is the worse failure.
  - The **read-repair and reconcile corroboration floor** (`corroboratorCapacity` in
    `cluster/quorum-restore.ts`), unconditionally:
    `max(peers currently visible, repairCorroborationClusterSize − 1)` caps how many corroborators a
    restoration can be required to produce. This consumer has its own operator field —
    `clusterPolicy.repairCorroborationClusterSize`, below — and reads `assumedClusterSize` only as its
    fallback. With neither declared it falls back to `clusterSize` instead of being treated as unknown
    — a block that stays unrepaired is degraded, not dead, so there is no reason to relax the floor for
    a caller that has not adopted either field.

**The two defaults differ on purpose.** `resolveClusterPolicy` (`cluster/cluster-policy.ts`) — the one
place `libp2p-node-base` applies these defaults — resolves the operator fields into *two* values:

- `assumedClusterSize` → `clusterPolicy.assumedClusterSize`, else `minAbsoluteClusterSize` (2).
  Permissive, so an unconfigured two- or three-node mesh can still transact; the cost of being wrong
  here is a partition-induced downsize slipping past an unconfident node.
- `repairCorroborationClusterSize` → `clusterPolicy.repairCorroborationClusterSize`, else
  `clusterPolicy.assumedClusterSize`, else `clusterSize` (default 10). Strict, so an unconfigured
  node's repair floor cannot be talked down to a single voter by a shrunken cohort view; the cost of
  being wrong here is only a block that stays unrepaired.

A declared value that is not a positive whole number (`0`, negative, `NaN`, `Infinity`, fractional) is
treated as **not declared** and falls through to the next term, rather than being clamped. Clamping to
2 would be the unsafe direction — two is the one size whose floor relaxes to a single corroborator, so
a typo would buy a lone peer full trust; falling through lands on the strict default instead.

**Declaring the repair yardstick on its own.** `clusterPolicy.repairCorroborationClusterSize` sets the
corroboration floor's yardstick and *nothing else* — not the admission gate's write floor, not the
replication factor. It exists because the two yardsticks are not symmetric in cost: raising the repair
one is a pure tightening (worst case, a block stays unrepaired), while raising the admission one
trades write availability, since a node with no confident network-size estimate then demands
`ceil(membershipAdmissionFraction · assumedClusterSize)` declared peers and refuses writes below that.
A host that knows its real machine count and wants only repair tightened declares this field and
leaves `assumedClusterSize` alone. It wins over `assumedClusterSize` for the repair floor when both are
declared. A value above `clusterSize` is accepted and never raises the corroboration requirement,
since the floor is capped at the corroboration floor of two either way — but it is not free:
`commitQuorumRulesOutRivals` in `packages/db-p2p/src/repo/coordinator-repo.ts` uses the same yardstick
as the denominator a local commit must beat to arm the lazy read-repair freshness window, so a
yardstick well above the cohort a commit actually reaches stops that window arming and costs one
cohort consult per written block per window. Declare the machine count you run, not a safety margin.
There is no runtime setter — see *Changing a size after the node is running* below.

Declaring `clusterPolicy.assumedClusterSize` sets both. A large deployment should declare its real
cohort size, otherwise the admission gate cannot police a partition-induced downsize while its own size
estimate is unconfident. A two-node mesh needs one setting to *self-repair* proof-less data — any of
`clusterPolicy.repairCorroborationClusterSize: 2`, `clusterPolicy.assumedClusterSize: 2` (neither of
which lowers the replication factor), or an honest `clusterSize: 2` — though it transacts and votes
unconfigured. **One and two are supported cohort
sizes**, not development-only ones: a group starts as a single machine and grows by a user adding a
backup, or by pairing with another member's group of any size (see
[architecture.md](../../../docs/architecture.md)). The size stays declared rather than observed
because the observed view is unauthenticated and an attacker who can shrink it must not be able to
lower the floor. *Declared* does not have to mean *typed by an operator*, though — that is how the
declared-size requirement squares with a machine that joins by a **user** action (settled by ticket
`small-cohort-arming-rule`, which replaced the open-work note that stood here):

> A host application that manages cadre membership should derive
> `clusterPolicy.repairCorroborationClusterSize` from its own membership records — the number of
> machines that actually **serve this network**, which is not always the number enrolled; see the
> third qualification below, where getting that distinction wrong makes blocks unrepairable — and
> pass it at node construction. Adding a backup is an authenticated,
> application-level membership operation, so this is a declaration from authenticated application
> state, not an observation of the network, which keeps the property the declared field exists for.
> An end user should never see or edit this number. Feed the count to *that* field rather than to
> `clusterPolicy.assumedClusterSize` unless the host also wants the membership admission gate's
> low-confidence write floor raised with it — see *Which numbers move together* below.

Three qualifications to that recommendation:

- **The largest consumer pins the shared field at 2 for every group size.** Sereus declares
  `assumedClusterSize: 2` in both its control-network and its strand-network cluster policies, at
  every party size, and says why in its own comment: asserting the real count there would make the
  admission gate demand `ceil(0.75 · count)` declared peers and refuse every real party's writes. So
  the recommendation was inert downstream for as long as the repair yardstick could only be raised by
  raising the write floor with it. `clusterPolicy.repairCorroborationClusterSize` is the field that
  closes that gap; deriving the count and passing it is the downstream half of the work.
- **The declaration is lower-stakes than it used to be.** An undeclared two-machine group
  transacts, reads quietly (certified claims converge without a second voter, and a provably
  unmeetable corroboration floor arms the lazy read-repair window — one consult per window instead
  of one per read, with the deadlock named once per episode), and self-repairs proof-carrying data
  with zero configuration. What the declaration still buys is repair of proof-less/legacy data (the
  relaxed uncertified floor) and the admission-gate yardstick above.
- **Enrolled is not the same as serving, and over-declaring is worse than declaring nothing.** This
  one bit a downstream implementation immediately (Sereus, 2026-09-07), so it is stated here rather
  than left to be rediscovered. A host may run several networks over one membership roll — one shared
  by every machine, others each served by a subset that opted into them. Feeding the whole roll to a
  network that only a subset serves declares a cohort that cannot answer: at a declared size of three
  or more the corroboration floor pins at two corroborators (`max(1, min(CORROBORATION_FLOOR,
  max(visiblePeers, N - 1)))`), so a network fielding one peer can **never** repair a block — reads
  fail as `Missing block` behind `cluster-fetch:no-quorum` — and the commit-freshness denominator
  above demands approvals that set cannot supply. A host that cannot say how many machines serve a
  given network should declare nothing for it: the undeclared exposure (a shrunken view relaxing the
  floor toward a single voter) is real, but it is strictly better than a floor nothing can meet.

**Which numbers move together.** Three numbers, three different scopes — conflating them is how
deployments end up either refusing writes or trusting a lone peer:

- **`clusterSize` (replication factor / target cohort breadth) is network-wide.** Every node must
  agree on it, because the admission gate's confident path compares a coordinator's declared peer set
  against the member's own derived width. Changing it is a coordinated rollout of every node on the
  network. For a group growing from one machine up to `clusterSize` it need not change at all.
- **The repair yardstick (`repairCorroborationClusterSize`) is per-node, and nodes may safely
  disagree** — each one protects only its own reads. It should track the number of machines actually
  serving this network -- the count you actually run, not a safety margin above it, and not a wider
  membership roll that includes machines which never hold this network's blocks. Setting it above `clusterSize`
  never raises the corroboration requirement but is not free (it is the commit-freshness denominator;
  see the field description above); setting it below the real count only forgoes tightening, and is
  never worse than leaving it undeclared.
- **The admission yardstick (`assumedClusterSize`) is per-node too, but disagreement costs write
  availability**, since each node applies its own floor to the pends it is asked to admit. Its honest
  value trades write availability under low confidence against defence from a partition-induced
  downsize. The two separate fields give a host that choice; the library does not make it.

**`cohortQueryTimeoutMs` — how long one cohort peer gets to answer.** The other `clusterPolicy` field
that a small or slow deployment is likely to need, and the only one here that is a duration rather
than a size. It bounds ONE cohort peer answering ONE read-path request, and it sets **both** per-peer
deadlines on that path:

- the latest-revision consult (`queryClusterForLatest` in
  `packages/db-p2p/src/repo/coordinator-repo.ts`), where a miss puts the peer in the `silent` set, and
- the archive fetch the acquisition runs (`fetchArchiveFromPeer` in
  `packages/db-p2p/src/libp2p-node-base.ts`), where a miss resolves to "that peer holds nothing" and
  the pass moves on. On the read path this fetch runs only for a peer the consult has no archive
  from: the consult's request already returned each answering peer's archive, and the acquisition
  restores from those (`ConsultedArchives` in `packages/db-p2p/src/cluster/cluster-repo.ts`).

Each is the whole budget for its request: dial, protocol negotiation, request and reply all share it,
and nothing inside the request is shorter. Both run through `withinRequestBudget` in
`packages/db-p2p/src/rpc-deadline.ts`, which replaces the sync client's own dial and response
deadlines (3 s and 10 s when no link round trip is declared) rather than running under them, so a
budget above them takes effect in full.

One field for both is deliberate: they are the same kind of round trip, to the same peer, over the
same protocol, so a separate setting for each would only let one be raised while the other still
expired. The whole-pass bound is **derived** from it rather than declared —
`reconcilePassTimeoutMs(cohortQueryTimeoutMs)` = `max(5000, 5 × cohortQueryTimeoutMs)` — and both
callers of that bound derive it the same way from the same input: the read path's acquisition
(`CoordinatorRepo.restoreCorroborated`) and the commit path's reconcile
(`ClusterMember.withReconcileTimeout`). So an unconfigured node keeps the shipped 1000 ms / 5000 ms
pair exactly, and a deployment that raises the per-peer budget widens the pass that spends it instead
of having a slow pass cut short under it.

Raise it when the link is slower than a LAN. A request that has to open its stream does it all inside
the budget — dial or reuse the connection, select the sync protocol, send, receive — and selecting the
protocol costs a round trip of its own even on an open connection (`packages/db-p2p/test/stream-open-costs-a-round-trip.spec.ts`),
so such a request over a reused connection costs two round trips. A later request in a busy spell takes
a stream negotiated ahead of it (`PreparedStreams` in `packages/db-p2p/src/network/prepared-streams.ts`)
and costs one; the first after a quiet spell, and each concurrent one beyond the first, still costs two.
Size the field to comfortably exceed two of the link's real round trips. A relayed link whose round trip is near 1.8 s cannot finish one inside
a second: every honest answer arrives late and counts as silence.
In a two-member cohort one late answer is the whole quorum, so the consult declines on every read and
a machine that re-attaches after being away never catches up. The symptom in the logs is steady
`cluster-fetch:peers-silent` against peers that are healthy and answering everything else.

Unlike the size fields above, a declared value that is not a finite number above zero **throws** at
node construction rather than falling through to the default. The size fields have a safe fall-through
(the strict `clusterSize` default); a timeout has none — falling back to 1000 would silently keep the
LAN default on the one deployment that typed this field in order to escape it. A value above
`MAX_COHORT_QUERY_TIMEOUT_MS` (about 4.97 days) throws for the same reason rather than a different
one: `setTimeout` truncates its delay to a 32-bit signed integer, so a larger budget — realistically a
host computing this field in microseconds or nanoseconds — would expire every deadline after a
millisecond instead of raising it. Fractional values are accepted: it is a millisecond duration, not
a count of peers. Like the sizes, it is read once at node construction — see *Changing a size after
the node is running* below, which applies to it verbatim.

**Declaring the link instead.** A node on slow links usually needs every network deadline raised, not
this one: the cluster client's dial and reply deadlines bound every consensus round, and libp2p's own
connection deadlines bound opening the connection underneath. `NodeOptions.linkRoundTripMs` — the
slowest round trip between any two nodes that will talk to each other, relayed hops included — derives
them all from one number (`resolveLinkDeadlines` in `packages/db-p2p/src/rpc-deadline.ts`), and fills
an undeclared `cohortQueryTimeoutMs` with `max(1000, 3 × linkRoundTripMs)`: three round trips, over the
two a request costs on an open connection. A request that has to open a relayed connection first
(about four more when this node already has a connection to the relay, up to about ten when it does
not) does not fit, and that is safe — the peer is counted silent and the read is flagged, never
misreported. It has one consequence worth knowing: when the budget runs out it also abandons the
connection open the request started, and libp2p does not let a later dial to the same peer extend that
open. So read requests alone, commit-path reconciliation's archive fetches included, never open a cold
relayed connection; a dial under the full RPC dial deadline — a consensus round, a repo request or a
block push — has to (the `NOTE:` at the consult's `withinRequestBudget` call in
`packages/db-p2p/src/libp2p-node-base.ts`). The fill happens before `resolveClusterPolicy`, so the
member, the coordinator and `reconcilePassTimeoutMs` all read one number, and a declared
`cohortQueryTimeoutMs` still wins. The cluster client the coordinator dials each cohort member with —
and the one a member re-sends an expired transaction's reject with — carries the derived dial and reply
deadlines (or `NodeOptions.rpcDeadlines`, when set), so a consensus round on a 3 s link is no longer
failed at the 3 s dial before the peer can answer.

**`slotHoldWindowMs` — how long a member holds a slot for a writer that keeps losing.** A writer
whose read-to-pend window is longer than a quicker rival's commit interval — a phone over a relay
behind a desktop appending in a loop — is refused as stale on nearly every attempt, because each
quick write lands and leaves before the slow one's pend arrives, and the retry budget runs out
(GitHub #18). Once a member has refused one action's pend as stale `SlotHoldAfterLosses` times
(three; `packages/db-core/src/transaction/transaction.ts`) it holds the next slot of every block that
pend named for the action and answers every other writer's pend of the block `held` — the same
retryable refusal a storage reservation produces — until the slow writer's own next pend consumes
the hold, or this many milliseconds pass (`noteStaleLoss` and `judgeSlotHolds` in
`packages/db-p2p/src/cluster/cluster-repo.ts`; the guarantee and its residual are in
[docs/correctness.md Theorem 9](../../../docs/correctness.md#theorem-9-progress-under-contention)).
Default 3000 ms, resolved by `resolveSlotHoldWindowMs` in `packages/db-p2p/src/cluster/cluster-policy.ts`.
Size it above the slowest honest writer's refresh-plus-pend round trip on the link it uses, and no
larger: while a hold stands the block admits no other writer, so the window is also the worst case a
holder that never returns can idle the block per grant (an honest holder consumes it in under a
second at the measured delay). `0` turns the mechanism off on that node — no loss is counted, no hold
granted, no pend checked against one — and a cohort mixing nodes with it on and off still works,
since one `held` vote is enough on a two- or three-member cohort. Like the cohort deadline, a value
that is not a finite number at or above zero throws at node construction rather than falling through
to the default. Read once at construction, like everything else in this block.

**Changing a size after the node is running.** Both yardsticks are resolved **once**, by
`resolveClusterPolicy` at node construction, and every consumer — the cluster member, the coordinator,
and both block-restoration paths — holds the result as an immutable snapshot. There is deliberately no
runtime setter. A host that learns a new machine count applies it by **building a new node**, which
every embedder already does on restart and on wake from hibernation. Two reasons this is the design
and not an omission: a construction-time argument is what keeps the number unreachable from the
network (only the host process that built the node, acting on its own authenticated membership
records, can set it), and a live change would either turn four immutable snapshots into readers of a
shared mutable cell or reconstruct those four objects anyway — a restart wearing a different name.

What a rebuild costs, in operator terms:

- **Survives:** every block, every persisted commit proof, executed-transaction markers, and in-flight
  coordinator/participant state, which every serving node keeps in its key-value store (recovered by
  `ClusterMember.recoverTransactions` / `CoordinatorRepo.recoverTransactions`). A node left on the
  default in-memory key-value store loses the in-flight state on a process restart — which is already
  what it does on every crash.
- **Resets, all in the safe direction:** the read-repair freshness window, recorded doubt about peers
  running ahead, the responsibility cache, and the rebalance monitor's responsibility snapshot. The
  first read of each held block after a rebuild consults the cohort, so doubt is rediscovered rather
  than lost, and the first rebalance check re-pushes to the whole non-self cohort. A `cohort-too-small`
  deadlock that is still true is therefore re-reported once after the rebuild, since the once-per-
  episode suppression lives in the state that resets.
- **From peers' point of view:** a pend this node was coordinating is abandoned. Refused pends drop
  immediately and live ones age out on the staleness window, so a vanished coordinator does not wedge
  a block.

Because the direction that matters is raise-only, a group that has not yet applied a higher number is
running at exactly the value it runs at today — so applying it at the *next* rebuild costs nothing.

**What a cohort of two protects against, stated honestly.** A user adding a rented cloud pod (or any
second machine they do not fully control) gets *integrity* guarantees against a lying partner:
fabricated revisions or content need commit proofs or corroboration the liar cannot supply, and a
two-member commit requires **both** members' signatures (the super-majority ceil(2 × 0.75) and the
majority > 1 both resolve to 2 of 2 — `ClusterMember.hasMajority`). They do **not** get *freshness*
guarantees against a withholding partner: a commit proof certifies "revision R was committed",
nothing can certify "no revision after R exists", so a partner that withholds a newer revision is
indistinguishable from that revision never existing. The both-signatures rule keeps that narrow — a
revision the reader never co-signed can only exist across the reader's own storage loss (a restore),
or from a commit under a different cohort shape (the partner alone during a partition, which mints a
single-signer proof the partner can present or withhold).

**Every number above counts PEERS, not COPIES — and repair needs both.** `repairCorroborationClusterSize`
and the corroboration floor it feeds are entirely about how many cohort *peers* exist and can be asked;
none of it says how many of those peers actually *hold* the block being repaired. Wherever the floor is
two — every configuration except a cohort that declares itself two-member, where it relaxes to one — a
block that only one cohort peer holds cannot be repaired by raising `repairCorroborationClusterSize` /
`assumedClusterSize` / `clusterSize` at all: the sole holder cannot second itself, and the two mechanisms that would give a
second peer a copy (read-repair and reconcile) both decline on this same corroboration floor. Raising
either setting only ever makes the floor harder to meet, never easier. The usual cause is data written while the
deployment (or that block's cohort) was smaller: growing the deployment afterwards does not retroactively
copy existing blocks to the new peers, so founding data can stay stranded at one copy indefinitely. This
is reported once per affected block as `cluster-fetch:repair-deadlock` with `reason: 'sole-holder'`
(`CoordinatorRepo.reportRepairDeadlock`) — a different `reason` from `cohort-too-small`, which is purely
about peer count — and its remedy is another cohort peer holding the block (committing a new revision),
never a larger repair yardstick or `clusterSize`. See [internals.md](../../../docs/internals.md) for
the full size table and both `reason` values.

**Configuration in `libp2p-node-base.ts`:** the composition root no longer writes a config literal.
It resolves one, and hands the *same* object to the cluster member, the coordinator, and both
block-restoration paths, so those four cannot come up disagreeing:

```typescript
const consensusConfig = resolveClusterPolicy(options);   // cluster/cluster-policy.ts

const reconcileBlock = createReconcileBlock({
  ...,
  simpleMajorityThreshold: consensusConfig.simpleMajorityThreshold,
  repairCorroborationClusterSize: consensusConfig.repairCorroborationClusterSize
});
const clusterImpl = clusterMember({ ..., consensusConfig, reconcileBlock });
const coordinatorRepoFactory = coordinatorRepo(keyNetwork, createClusterClient, { ...consensusConfig }, fretSvc);
```

Note `minAbsoluteClusterSize`: `resolveClusterPolicy` sets it to `2`, whereas `ClusterMember` and
`CoordinatorRepo` each fall back to `3` when constructed directly (embedders, tests). A real node
therefore runs at `2` on both sides — consistent, but not the number the interface's own default
suggests.

## Future Enhancements

### Protocol Improvements

- **Optimistic Consensus**: Reduce latency for non-conflicting operations
- **Partial Ordering**: Allow some operations to complete out of order
- **Adaptive Timeouts**: Dynamic timeout adjustment based on network conditions

### Scalability Enhancements

- **Hierarchical Clusters**: Multi-level cluster organization
- **Sharding**: Horizontal partitioning of data across clusters
- **Load Balancing**: Intelligent distribution of operations

### Reliability Improvements

- **Persistent State**: Survive node restarts during transactions
- **Advanced Recovery**: More sophisticated failure recovery mechanisms
- **Monitoring Integration**: Built-in monitoring and alerting

## Conclusion

The cluster client/service system provides a robust, secure, and scalable foundation for distributed consensus in the Optimystic database system. Its implementation of the 2-phase commit protocol ensures strong consistency while maintaining good performance characteristics and fault tolerance.

The system's design emphasizes:
- **Consistency**: Strong consistency guarantees through 2-phase commit
- **Reliability**: Comprehensive error handling and recovery mechanisms
- **Security**: Cryptographic verification and secure communication
- **Performance**: Optimized for low-latency distributed operations
- **Maintainability**: Clear separation of concerns and comprehensive logging 
