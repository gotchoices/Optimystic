import type {
  BlobRef, ITransactionEngine, ITransactor, Collection, CollectionId, IBlockDurabilityNotifier, Lane, SyncOptions, Transaction, TransactionDurability,
  TreeGuardRefusedError, WriteDurability,
} from '@optimystic/db-core';
import {
  TransactionCoordinator, TransactionSession, CoordinatorPartialCommitError, TreeEntryChangedError,
  TreeKeyTakenError, clockOf, createTransactionId, createTransactionStamp, recordCollectionDurability, transactionDurability,
  visitEveryThenThrow,
} from '@optimystic/db-core';
import { ConstraintError, QuereusError, StatusCode } from '@quereus/quereus';
import type { TableSchema, TableWrite } from '@quereus/quereus';
import type { TransactionState, ParsedOptimysticOptions } from '../types.js';
import { CollectionFactory } from './collection-factory.js';
import { sqlCommitDurability, type CommitFullyHeldListener, type SqlCommitDurability, type SqlCommitDurabilityListener } from './commit-durability.js';
import { DurabilityFollower } from './durability-follower.js';
import { addListener, notifyListeners } from './listeners.js';
import { guardRefusalIn } from './guard-refusal.js';
import { SessionModeRefusedError } from './offline-mode.js';
import type { OfflineMode } from './offline-mode.js';
import type { MaterializedViewFollower } from './materialized-view-follower.js';
import type { TransactionOutcome } from './offline-status.js';
import type { EntryFacts } from './commit-outlook.js';
import { emptyWriteFacts, foldWriteFacts, uncheckedOf, type WriteFact } from './write-description.js';
import { addedReferences, emptyBlobReferenceLedger } from './blob-reference-ledger.js';
import type { BlobPinSettlement, HeldPins, SqlBlobPins } from './blob-pins.js';
import type { ReferenceChange } from '../schema/blob-reference-maintainer.js';
import { laneOf, transactionLaneOf } from './lane.js';
import { NetworkCommitBoundMs } from './network-commit-bound.js';
import { StaleTableDescriptionError, followStaleDescriptions, judgeTableDescriptions, staleTables } from './table-description-check.js';
import type { StaleJudgement, TableDescriptionCheck } from './table-description-check.js';
import { generateStampId } from '../util/generate-stamp-id.js';
import { qualifiedTableName, type QualifiedTableName } from '../schema/table-identity.js';
import { createLogger, revisionToken } from '../logger.js';

const log = createLogger('txn-bridge');
/** The blob pin lifecycle's own channel, shared with the rest of the plugin's blob lines
 *  (docs/debugging.md §quereus-plugin sub-namespaces). */
const blobLog = createLogger('blob');

/**
 * Minimal tree surface the bridge needs to flush (at commit) or roll back (on
 * rollback) DML that was staged into the collection tracker but not yet pushed
 * to the transactor. `@optimystic/db-core`'s `Tree` satisfies this structurally,
 * so both the main-table tree and index trees can share one dirty map without
 * generic-parameter friction.
 *
 * Rollback restores a per-tree {@link snapshot} captured BEFORE the first stage
 * (rather than blanket-clearing the tracker) so a brand-new collection's
 * header/root — which live in the tracker until the first sync — survive the
 * rollback and the collection stays readable.
 */
export interface DirtyTree {
  /**
   * Flush this tree's staged changes, resolving to who holds what the flush wrote — or
   * `undefined` when the tree had nothing staged (and so wrote nothing). The per-tree sweep
   * ({@link TransactionBridge.sweepDirtyTreesLegacy}) folds these into the commit's
   * durability report, and hands each flush the transaction's lane as `options.lane`; a test
   * double may ignore the options and resolve nothing, which reads as "wrote nothing".
   */
  sync(options?: SyncOptions): Promise<WriteDurability | undefined>;
  snapshot(): unknown;
  /**
   * Restore the staged state `snapshot` captured. Resolves once the restore is complete: a
   * restore across a change to the collection's sealed segments (an offline-sync entry drained
   * or refused while the transaction was open) replays them, which runs the action handlers
   * (`Collection.restorePending`).
   */
  restore(snapshot: unknown): Promise<void>;
  /**
   * Optional refresh-without-flush (a Tree forwards to `Collection.update()`): adopt the
   * newest committed revision and replay this tree's staged actions against it. Only the
   * per-tree fallback sweep ({@link TransactionBridge.sweepDirtyTreesLegacy}) uses it, as a
   * pre-flight over every staged tree before flushing any — a guarded entry a rival has
   * already contradicted is refused there, while nothing is durable. Optional so test
   * doubles need not implement it; a tree without it is flushed without the pre-flight.
   */
  update?(): Promise<void>;
  /**
   * Optional access to the `Collection` this tree stages into (a Tree returns its own). A
   * legacy commit that has several trees to push hands exactly these collections to a
   * per-commit `TransactionCoordinator`, so that every tree is pended before any is
   * committed ({@link TransactionBridge.commitBatchLegacy}). Optional so test doubles need
   * not implement it; a commit that includes a tree without it takes the per-tree sweep.
   */
  getCollection?(): Collection<any>;
  /**
   * Optional human-readable identifier (a Tree returns its collection id) used
   * only to name persisted vs. unpersisted trees in a {@link PartialCommitError}.
   * Optional so test doubles need not implement it; the bridge falls back to a
   * positional label when absent.
   */
  describe?(): string;
  /**
   * Optional "does this tree still have something to push?" predicate (a Tree
   * forwards to `Collection.hasUnsyncedChanges()`). Used ONLY by the
   * `commit:collections` trace to say staged-vs-clean per collection; the commit
   * sweep itself does not branch on it. Optional so test doubles need not
   * implement it — the trace reports `unknown` when absent.
   */
  hasUnsyncedChanges?(): boolean;
  /**
   * Optional "which committed revision is this tree reading at?" (a Tree
   * forwards to `Collection.committedRevision()`; `undefined` means the collection was
   * invented locally and never adopted a committed revision). Used ONLY by the
   * `commit:collections` trace; the commit sweep itself does not branch on it. Optional
   * so test doubles need not implement it — the trace reports `:unknown` when absent,
   * which is distinct from `:none` (implemented, and the collection is invented).
   */
  committedRevision?(): number | undefined;
  /**
   * Optional "which action produced the revision this tree is reading at?" (a Tree
   * forwards to `Collection.committedActionId()`; `undefined` means the collection's
   * action context holds no entry at that revision — including an invented collection,
   * which has no context at all). Used ONLY by the `commit:collections` trace; the commit
   * sweep itself does not branch on it. Optional on the same terms as
   * {@link committedRevision}, and reported as `unknown` when absent — distinct from
   * `none`, which is "asked, and there is none".
   */
  committedActionId?(): string | undefined;
}

/**
 * Name a dirty tree for diagnostics: its collection id, or a positional label when
 * the tree is a double that does not implement {@link DirtyTree.describe}. Shared by
 * the `commit:collections` trace and {@link PartialCommitError}'s persisted/unpersisted
 * lists so both name the same tree the same way.
 */
const treeLabel = (tree: DirtyTree, index: number): string => tree.describe?.() ?? `tree#${index}`;

/** Whether a dirty tree has anything to push. A tree without `hasUnsyncedChanges` counts as staged:
 * a flush of a clean tree is a safe no-op, whereas wrongly leaving a staged one out would drop DML. */
const isStaged = (tree: DirtyTree): boolean => tree.hasUnsyncedChanges?.() !== false;

/** What a commit wrote, from the per-collection answers gathered so far: `undefined` when none
 * was gathered — nothing was written, or no tree that wrote could say (a test double). */
const writtenDurability = (written: ReadonlyMap<CollectionId, WriteDurability | undefined>): TransactionDurability | undefined =>
  written.size === 0 ? undefined : transactionDurability(written);

/**
 * The committed revision to print for a dirty tree in the `commit:collections` trace.
 * Keeps the two "no number" cases apart, because they mean opposite things: `unknown`
 * is "nobody asked" (a double without the method), `none` is "asked, and this
 * collection has never adopted a committed revision" — i.e. it was invented locally,
 * which is itself a finding.
 */
const treeRevision = (tree: DirtyTree): number | 'none' | 'unknown' =>
  tree.committedRevision === undefined ? 'unknown' : (tree.committedRevision() ?? 'none');

/**
 * The lineage marker to print beside {@link treeRevision} — the action that produced the
 * revision the tree is reading at. Same two "no answer" words, meaning the same two
 * things: `unknown` is "nobody asked" (a double without the method), `none` is "asked,
 * and there is no action recorded at that revision" (an invented collection, or a
 * revision slot the log gave to a checkpoint or invalidation entry — see
 * `Collection.committedActionId`).
 *
 * The revision alone cannot separate "one collection, this node behind" from "two
 * separately-built collections under one id"; this can — see {@link revisionToken}.
 */
const treeActionId = (tree: DirtyTree): string | 'none' | 'unknown' =>
  tree.committedActionId === undefined ? 'unknown' : (tree.committedActionId() ?? 'none');

/** One collection's row in a {@link TransactionBridge} `commit:collections` trace line. */
interface CommitCollectionTrace {
  /** The collection id — the same string `openIndexTree`'s `index:tree-open` line prints. */
  id: string;
  /** Whether the collection still holds unflushed changes; `undefined` when unknowable. */
  staged: boolean | undefined;
  /**
   * The committed revision the collection READS at when the line is emitted — which is
   * BEFORE the flush, so the commit this line announces lands at this value plus one
   * (`none` lands at 1). Or:
   * - `'none'` — the collection is INVENTED: it has no committed revision because
   *   nothing was ever committed under its id and this process staged a fresh empty
   *   one (`Collection.createOrOpen`'s create branch).
   * - `'unknown'` — the source could not be asked (a {@link DirtyTree} double that
   *   omits `committedRevision`).
   *
   * Emitted in the line's `revs=` field, never folded into the id token — see
   * {@link TransactionBridge.logCommitCollections}.
   */
  rev: number | 'none' | 'unknown';
  /**
   * The action that produced {@link rev} — this collection's lineage marker at that
   * revision, printed as the `@` half of the `revs=` pair. `'none'` when the collection's
   * committed list holds no entry at that revision (an invented collection has none at
   * all); `'unknown'` when the source could not be asked.
   *
   * This is the discriminator between "two nodes committed into one lineage" and "each
   * node built its own separate collection under one id". The collection ID cannot fork
   * (a collection's header block id IS its id) and the revision alone cannot tell the two
   * apart — under "two copies" each copy honestly reports its own count, which reads as
   * ordinary lag. Same revision + same action id = one copy, one node behind; same
   * revision + different action ids = two copies.
   */
  action: string | 'none' | 'unknown';
}

/**
 * Thrown by {@link TransactionBridge.commitTransaction} in LEGACY (no-coordinator)
 * mode when the per-tree FALLBACK sweep ({@link TransactionBridge.sweepDirtyTreesLegacy})
 * fails AFTER at least one tree was already durably flushed to storage this commit.
 *
 * Only the fallback raises this. A legacy commit with several trees to push normally
 * pends all of them before committing any, through a per-commit coordinator, and a
 * commit-phase split there surfaces as db-core's `CoordinatorPartialCommitError` — the
 * same class session mode raises — so a caller that catches by class must handle both
 * (see `docs/transactions.md` § "Legacy (single-node) commit"). The sweep remains only
 * for a commit whose trees cannot share one pend batch: collections on different
 * transactor instances, or test doubles with no collection.
 *
 * ## Why this exists (and why we can't just "roll back")
 *
 * The sweep flushes each dirty tree with an independent `tree.sync()`
 * (its own pend+commit against the transactor). Those flushes are NOT a single
 * atomic unit: once tree N is committed to storage, a failure flushing tree N+1
 * cannot un-commit tree N locally (`StorageRepo.commit` is per-block; there is no
 * cross-tree undo outside the distributed consensus path). Silently restoring the
 * already-committed trees' in-memory snapshots would make memory disagree with
 * storage AND falsely report "rolled back" — so instead we surface THIS error,
 * naming exactly which trees persisted and which did not, and we deliberately do
 * NOT touch the persisted trees' in-memory state (it correctly reflects storage).
 *
 * The {@link persisted} trees and {@link unpersisted} trees are now out of sync on
 * disk; recovering them is a caller/operator concern (re-run the transaction, or
 * reconcile). See the commit-site comment in this file and `docs/transactions.md`
 * (§ "Legacy (single-node) commit").
 */
export class PartialCommitError extends Error {
  constructor(
    /** Ids of trees durably committed to storage before the failure (NOT rolled back). */
    public readonly persisted: readonly string[],
    /** Ids of trees never flushed this commit (rolled back in-memory only). */
    public readonly unpersisted: readonly string[],
    /** The underlying flush failure that aborted the commit sweep. */
    public readonly reason?: unknown,
    /**
     * Who holds the {@link persisted} half — the same shape, folded the same way, as the
     * report a successful commit delivers and as `CoordinatorPartialCommitError.durability`.
     * Absent only when no persisted tree reported one (a test double).
     */
    public readonly durability?: TransactionDurability,
  ) {
    super(
      `Legacy multi-tree commit was not atomic: ${persisted.length} tree(s) were durably ` +
      `committed to storage before the commit failed and CANNOT be rolled back. ` +
      `Persisted (now out of sync with the unpersisted trees): [${persisted.join(', ')}]. ` +
      `Not persisted (reverted in-memory only): [${unpersisted.join(', ')}]. ` +
      `Underlying failure: ${reason instanceof Error ? reason.message : String(reason)}`
    );
    this.name = 'PartialCommitError';
  }
}

/**
 * A commit refused because another writer changed or removed the row this statement read — the
 * lost-update refusal ({@link TransactionBridge.mapCommitRefusal} maps a `TreeEntryChangedError`
 * to it). Deliberately NOT a `ConstraintError`: no uniqueness or integrity rule was violated, and
 * dressing a lost update as one would misreport it to every client. It carries
 * `StatusCode.BUSY`, the code the engine's own memory table raises for the same
 * optimistic-concurrency loss, so a caller can classify by class (`instanceof`) or by code
 * (`code === StatusCode.BUSY`). The refusal is reachable through `cause`; retrying the statement
 * sequentially re-reads the row and decides again.
 */
export class ConcurrentModificationError extends QuereusError {
  constructor(message: string, cause?: Error) {
    super(message, StatusCode.BUSY, cause);
    this.name = 'ConcurrentModificationError';
    Object.setPrototypeOf(this, ConcurrentModificationError.prototype);
  }
}

/**
 * How one guard refusal renders to SQL: the message registered for its collection, and the
 * engine error type that class of refusal raises over it (see
 * {@link TransactionBridge.mapRefusal}). `raise` takes the failure being rewrapped as the
 * new error's `cause`, so the structured refusal stays reachable.
 */
interface MappedRefusal {
  readonly message: string;
  readonly raise: (cause: Error) => Error;
}

/**
 * The engine id stamped on a legacy multi-tree commit's transaction. Purely descriptive: the
 * pend carries no validation payload, so no member ever resolves an engine by it — it only
 * says, to anyone reading the stamp, that the rows were staged straight into the trees rather
 * than produced by re-executable statements.
 */
const LegacyCommitEngineId = 'legacy';

/** The collections a multi-tree legacy commit pends as one batch, on the one transactor
 * they all share. See {@link TransactionBridge.legacyBatch}. */
interface LegacyBatch {
  collections: readonly Collection<any>[];
  transactor: ITransactor;
}

/** How the offline queue takes one non-session commit; see {@link TransactionBridge.offlineRoute}. */
type OfflineRoute =
  /** Locally acknowledged: sealed into one queue entry, and the commit resolves once it is queued. */
  | { readonly kind: 'local'; readonly collections: readonly Collection<any>[] }
  /** Network-acknowledged behind queued transactions: queued, and the commit waits for it to settle. */
  | { readonly kind: 'behind-queue'; readonly collections: readonly Collection<any>[] };

/**
 * Transaction bridge between Quereus and Optimystic.
 *
 * This bridge handles both:
 * 1. Legacy mode: Direct collection sync (when no coordinator/engine is set)
 * 2. Transaction mode: Using TransactionSession for distributed consensus
 */
export class TransactionBridge {
  // NOTE: single-valued transaction state — ONE writer at a time is a standing
  // constraint of this bridge. `currentTransaction`, `session`, `dirtyTrees`,
  // `savepoints`, and `accumulatedStatements` all describe THE transaction, not a
  // transaction per connection; a second concurrent WRITER would overwrite them
  // wholesale. The bridge cannot enforce this itself without breaking SQLite's
  // "BEGIN inside a transaction is a no-op" semantics (beginTransaction
  // deliberately returns the existing transaction, so a second writer's BEGIN is
  // indistinguishable from a nested BEGIN). Quereus serializes writers behind its
  // exec mutex and the concurrent `_readCommitted` path is read-only, so the
  // constraint holds today. If a host ever drives two writers concurrently, each
  // needs its OWN bridge. See docs/transactions.md § "One writer at a time on the
  // shared TransactionBridge" for the shared-vs-single-writer state table.
  private currentTransaction: TransactionState | null = null;
  /** Who waits for the current transaction to end ({@link whenTransactionIdle}). */
  private readonly idleWaiters: (() => void)[] = [];
  /**
   * The libp2p peer id of the node this bridge writes from, resolved at {@link beginTransaction}
   * (undefined for a node with no exposed key: local, test and injected transactors). Session
   * mode stamps it on the session; legacy mode stamps it on the per-commit transaction a
   * multi-tree commit hands its coordinator ({@link legacyTransaction}).
   */
  private peerId: string | undefined;
  /**
   * Non-null while the store is in a known-degraded state: a partial commit
   * (`CoordinatorPartialCommitError` from a pended batch in either mode, or
   * {@link PartialCommitError} from the legacy per-tree fallback sweep) left some trees
   * durably committed and others not, so NO single
   * tree set is a coherent commit boundary. While latched, committed
   * (`_readCommitted`) reads must refuse to answer — the vtab checks
   * {@link getDegradedReason} at the first pull and throws, per upstream's
   * committed-snapshot contract ("throw rather than answer from a state that
   * cannot serve a coherent committed snapshot"). Live reads are unaffected: they
   * report whatever the trees hold, which honestly mirrors storage. Cleared by the
   * next successful commit or rollback — the point at which a reconciled local
   * state is back in view.
   *
   * NOTE: the latch is an advisory "I know I am broken" signal, not a repair. It
   * narrows the window in which committed reads serve an incoherent state; it does
   * not heal the split, and the clearing rule is deliberately coarse — an unrelated
   * transaction's clean commit or rollback releases it even though the durably-split
   * trees are untouched. Concretely, after a legacy split that persisted the main
   * table but not its index, a post-clear committed FULL SCAN and a committed
   * INDEX-DRIVEN scan of the same table disagree, and always will: only the
   * application-level reconciliation described in docs/correctness.md § "Partial
   * landing" fixes that. `readCommittedSnapshot` IS now declared, and deliberately
   * does NOT treat a cleared latch as proof of a coherent store: the declared
   * obligation is scoped to reads not tearing across a CONCURRENT commit, and the
   * at-rest split above afflicts the serialized path identically (documented at the
   * declaration site and in docs/transactions.md § "Committed reads run concurrently
   * with a stalled commit"). If the clearing rule is ever asked to certify at-rest
   * coherence, it needs to become a real reconciliation check first, not a
   * next-commit-wins heuristic.
   */
  private degradedReason: string | null = null;
  private collectionFactory: CollectionFactory;
  /** Accumulated SQL statements for the current transaction */
  private accumulatedStatements: string[] = [];
  /**
   * Trees with DML staged this transaction (main table + touched index trees),
   * each mapped to a snapshot of its staged state captured the first time it was
   * marked (i.e. before its first stage). Populated by {@link markDirty} at DML
   * time; flushed at commit (legacy mode) or restored from the snapshot at
   * rollback. This is the authoritative set rather than
   * `currentTransaction.collections` because the vtab's main collection is
   * long-lived (created before the txn) and index trees are created with a
   * throwaway txnState, so neither reliably lands in that map.
   */
  private dirtyTrees = new Map<DirtyTree, unknown>();
  /**
   * The description check of each table the current transaction wrote ({@link noteTableWrite}), by its
   * `schema.table` rendering; run at commit ahead of every route ({@link staleDescriptions}).
   * Cleared with {@link dirtyTrees}.
   */
  private descriptionChecks = new Map<string, TableDescriptionCheck>();
  /**
   * Live registry of every collection the vtab stages into (main table + each
   * index tree), keyed by collection id. Maintained unconditionally as tables
   * initialize — independent of transaction mode — because the coordinator a
   * host wires via {@link configureTransactionMode} is constructed from THIS
   * same map (see {@link getCollectionRegistry}). Sharing one live map is what
   * makes session-mode commit correct: `coordinator.commit()` iterates its
   * collection map and reads each `tracker.transforms`, so the trackers the vtab
   * stages into must BE the coordinator's collections. A tree created mid-run
   * (e.g. a new index) registers here and is therefore visible to the
   * already-constructed coordinator before commit.
   *
   * Typed `Collection<any>` to mirror {@link TransactionCoordinator}'s own
   * constructor signature (the trees registered here carry heterogeneous action
   * types — main-table rows vs. index entries — that the coordinator treats
   * uniformly).
   */
  private collectionRegistry = new Map<CollectionId, Collection<any>>();
  /**
   * The tables each registered collection backs — its main tree or one of its index trees —
   * recorded by {@link registerCollection}, keyed by their `schema.table` rendering
   * ({@link qualifiedTableName}) with the pair beside it. Several because two tables declared over
   * one collection URI share its collections. Read to build a commit report's per-table view
   * ({@link reportCommitDurability}) and, through {@link tablesOf}, the table-level statuses of the
   * offline queue and the tables it announces to `Database.watch` subscribers.
   */
  private collectionTables = new Map<CollectionId, Map<string, QualifiedTableName>>();
  /**
   * Listeners registered with {@link onCommitDurability}, called in registration order once per
   * commit that wrote something.
   */
  private durabilityListeners = new Set<SqlCommitDurabilityListener>();
  /** Listeners registered with {@link onCommitFullyHeld}. */
  private fullyHeldListeners = new Set<CommitFullyHeldListener>();
  /** Follows each reported commit saved below full replication until its whole cohort holds it. */
  private durabilityFollower = new DurabilityFollower({
    onFullyHeld: transactionId => this.reportFullyHeld(transactionId),
  });
  /**
   * The full-replication event source of the node this bridge writes through, resolved at
   * {@link beginTransaction} beside {@link peerId}; `undefined` for a transactor that keeps no
   * under-replication ledger.
   */
  private durabilityNotifier: IBlockDurabilityNotifier | undefined;
  /**
   * Per-collection SQL rendering of a concurrency-refused duplicate: the
   * `UNIQUE constraint failed: <table>.<col>[, …]` message the vtab registers for its
   * MAIN collection (naming the PRIMARY KEY columns) and for each UNIQUE-enforcing
   * index tree (naming that constraint's columns) as it initializes (see
   * OptimysticVirtualTable.registerCollections). A `TreeKeyTakenError` — or its
   * `TreeRangeTakenError` subclass out of a unique index tree — surfacing at commit,
   * the losing writer's conflict replay refusing a key (or a unique value) a rival
   * already committed, is rewrapped via {@link mapCommitRefusal} into the engine's
   * `ConstraintError` carrying the exact message a sequential duplicate INSERT produces,
   * so a client classifying by type or code sees no difference between the two.
   */
  private keyTakenMessages = new Map<CollectionId, string>();
  /**
   * Per-collection SQL rendering of a concurrency-refused ROW CHANGE: the
   * `concurrent modification: another writer changed or removed the row in <table> at
   * primary key (…)` message the vtab registers for its MAIN collection (see
   * OptimysticVirtualTable.registerCollections). A `TreeEntryChangedError` surfacing at
   * commit — the losing writer's conflict replay finding that the row image its UPDATE,
   * DELETE, or REPLACE was computed from is no longer what the collection holds — is
   * rewrapped via {@link mapCommitRefusal} through this renderer, which decodes the framed
   * key into the row's logical primary-key values, into a {@link ConcurrentModificationError}
   * — deliberately not a `ConstraintError`, since a lost update violates no constraint. A
   * renderer rather than a fixed string because the message names the refused row, which
   * only the error carries.
   */
  private entryChangedRenderers = new Map<CollectionId, (key: string) => string>();
  /**
   * Depth-indexed savepoint snapshots for LEGACY (staged-tracker) mode. Each
   * entry captures the staged state of EVERY registered collection (main table +
   * all index trees) at the moment the savepoint was created, keyed by the
   * numeric depth Quereus broadcasts (a stack index). {@link rollbackToSavepoint}
   * restores from the captured snapshots to discard exactly the DML staged since;
   * {@link releaseSavepoint} drops the snapshots without restoring.
   *
   * Snapshotting the full {@link collectionRegistry} — rather than only the trees
   * marked dirty so far — is what covers "the tree set the bridge could flush":
   * a tree still clean at create time but dirtied within the savepoint captures
   * its clean staged state here, so rollback returns it to clean. A tree
   * *registered* after the savepoint (e.g. a table that finishes initializing
   * mid-statement) is topped up into every open savepoint at registration time
   * instead — see {@link registerCollection} — which is sound because
   * registration always precedes any DML staged into that tree, so the top-up
   * capture holds no staged DML at any open depth, same as this create-time set.
   *
   * "No staged DML" is not the same as "empty": an INVENTED collection carries its
   * header/log blocks in the tracker from construction (see
   * `Collection.createOrOpen`), and both capture paths record those, so a rollback
   * returns such a tree to readable-but-unwritten rather than destroying it.
   * NOTE: that also means rolling back to a savepoint does NOT un-create a tree
   * invented while the savepoint was open — `CREATE INDEX` inside an explicit
   * transaction leaves the new tree's structural blocks staged even if the
   * statement is rolled back. Harmless today (addIndex's backfill flushes those
   * trees eagerly, so the create is already durable by then); if DDL ever becomes
   * savepoint-reversible, capture invented trees as absent instead.
   *
   * Empty in session mode: there the coordinator owns tracker rollback (see
   * {@link rollbackTransaction}), so a statement-level savepoint rollback is NOT
   * applied to the coordinator's staged transforms — a documented gap. The
   * primary bug this fixes (a failed/aborted statement flushing its partial rows
   * at commit) is a legacy / staged-tracker concern; session mode routes rollback
   * through the coordinator's own snapshot restore instead, and closing the
   * statement-level gap there means teaching the coordinator per-statement
   * checkpoints — out of scope here. See {@link createSavepoint}.
   *
   * NOTE: each savepoint re-snapshots every registered collection; the DML
   * executor opens a statement-level savepoint around every non-FAIL statement, so
   * this is O(collections × staged-transforms) per statement. Fine at current
   * scale; if a schema with many indexes shows savepoint overhead, capture only
   * the dirty set plus copy-on-first-dirty into open savepoints instead.
   */
  private savepoints = new Map<number, Map<Collection<any>, unknown>>();
  /** Optional transaction session for distributed consensus */
  private session: TransactionSession | null = null;
  /** Optional coordinator for transaction mode */
  private coordinator: TransactionCoordinator | null = null;
  /** Optional engine for transaction mode */
  private engine: ITransactionEngine | null = null;
  /** Schema hash provider function */
  private schemaHashProvider: (() => Promise<string>) | null = null;
  /**
   * The offline-mode controller of the `Database` this bridge serves ({@link attachOfflineMode}):
   * read when a transaction begins, to fix its acknowledgement, and at commit for the tables' offline
   * policies and whether transactions are queued ({@link offlineRoute}); handed the collections of a
   * commit the queue takes ({@link sealIntoQueue}). Absent for a bridge built bare (tests); every
   * transaction is then network-acknowledged and takes legacy direct sync.
   */
  private offline: OfflineMode | undefined;
  /**
   * The materialized-view follower of the `Database` this bridge serves
   * ({@link attachMaterializedViewFollower}): a table registers with it, and every caller of
   * `announceExternalChange` notes it, through here. Absent for a bridge built bare (tests).
   */
  private materializedViewFollower: MaterializedViewFollower | undefined;
  /**
   * The blob pins of this plugin registration ({@link attachBlobPins}): what pins a committing
   * transaction's references and releases them when it settles. Absent on a bridge built bare
   * (tests), which is what makes every spec that constructs `new TransactionBridge(factory)` keep
   * working — and correct, since such a bridge has no plugin to resolve a blob backend through.
   */
  private blobPins: SqlBlobPins | undefined;
  /** What the current transaction's {@link commitTransaction} pinned, until it is settled. */
  private heldBlobPins: HeldPins | undefined;
  /**
   * Whether this transaction's blob pins have already been settled — the once-guard
   * {@link settleBlobPins} needs, because two exits overlap: `afterFailedCommit`'s ordinary arm
   * reaches `rollbackTransaction`, which settles in its `finally`.
   */
  private blobPinsSettled = false;

  constructor(collectionFactory: CollectionFactory) {
    this.collectionFactory = collectionFactory;
  }

  /**
   * Attach the offline-mode controller. A setter rather than a constructor argument because the two
   * refer to each other (the controller reports drained commits through this bridge) and the bare
   * constructor is what tests build. Set once by the plugin's `register`.
   */
  attachOfflineMode(offline: OfflineMode): void {
    if (this.offline !== undefined) throw new Error('an offline-mode controller is already attached to this bridge');
    this.offline = offline;
  }

  /** The attached offline-mode controller, which a table publishes its `optimystic.offline` policy
   * to; `undefined` for a bridge built bare. */
  getOfflineMode(): OfflineMode | undefined {
    return this.offline;
  }

  /**
   * Attach this registration's blob pins; set once by the plugin's `register`, as the offline-mode
   * controller is. A bridge with none neither pins nor announces anything, which is what tests that
   * build a bare bridge rely on.
   */
  attachBlobPins(pins: SqlBlobPins): void {
    if (this.blobPins !== undefined) throw new Error('blob pins are already attached to this bridge');
    this.blobPins = pins;
  }

  /** Attach the materialized-view follower; set once by the plugin's `register`, as the offline-mode controller is. */
  attachMaterializedViewFollower(follower: MaterializedViewFollower): void {
    if (this.materializedViewFollower !== undefined) throw new Error('a materialized-view follower is already attached to this bridge');
    this.materializedViewFollower = follower;
  }

  /** The attached materialized-view follower; `undefined` for a bridge built bare. */
  getMaterializedViewFollower(): MaterializedViewFollower | undefined {
    return this.materializedViewFollower;
  }

  /**
   * Configure the transaction bridge for distributed consensus mode.
   *
   * When configured, transactions will use TransactionSession for
   * coordinated commit with validation.
   *
   * ## `schemaHashProvider` MUST be non-re-entrant, and the hash MUST be kept warm
   *
   * {@link beginTransaction} awaits this provider, and `begin` runs INSIDE a
   * statement's exec — the host's `db.exec(…)` (DML, an explicit `begin`, even a
   * `create table`/`create index`) is holding Quereus's exec mutex when the vtab's
   * transaction opens. A provider that re-enters the same `Database` to compute its
   * value (e.g. runs `db.eval('select … from schema()')`) would try to re-acquire
   * that mutex → circular wait → permanent hang. Quereus exposes
   * `Database._isExecuting()` as the sanctioned re-entrancy signal for exactly this.
   *
   * The intended wiring is `() => engine.getSchemaHash()` on a {@link QuereusEngine}.
   * That engine NEVER re-enters the db from `begin`: it serves a cached hash, and if
   * the cache is cold while a statement is in flight it THROWS an actionable error
   * rather than deadlocking. The flip side of that safety is a host obligation: keep
   * the hash warm OUT OF BAND. After your DDL (and after any later schema change made
   * while session mode is live), call `engine.getSchemaHash()` once outside any
   * statement to populate the cache before the next transaction. The engine
   * invalidates the cache on schema change but does NOT auto-recompute (a background
   * recompute would pollute `_isExecuting()` for other callers — see
   * {@link QuereusEngine.getSchemaHash}). Any custom provider passed here must offer
   * the same guarantee: resolve from a warm cache, never by re-entering the db while
   * a statement is in flight.
   *
   * ## Refused while offline mode is in use
   *
   * A queued session transaction would be stale by the time it drains (docs/offline-sync.md
   * §Session mode), so the two modes cannot be combined in either order: this throws
   * `SessionModeRefusedError` while offline mode is entered or locally acknowledged transactions are
   * queued, and `plugin.offline.enter()` throws while session mode is configured.
   *
   * @param coordinator - The transaction coordinator
   * @param engine - The transaction engine (e.g., QuereusEngine)
   * @param schemaHashProvider - Non-re-entrant function to get the current schema hash
   */
  configureTransactionMode(
    coordinator: TransactionCoordinator,
    engine: ITransactionEngine,
    schemaHashProvider: () => Promise<string>
  ): void {
    if (this.offline?.isEntered()) throw new SessionModeRefusedError('offline-mode');
    if (this.offline?.hasQueuedEntries()) throw new SessionModeRefusedError('queued-entries');
    // NOTE: a transaction begun 'local' and still open passes both checks (enter, begin, exit,
    // configure): its commit then queues an entry, and the session transactions that follow,
    // which never wait behind the queue (offlineRoute is not consulted in session mode), meet
    // SealedSegmentsError over its tables until it drains. Only a host that configures session mode
    // mid-transaction meets it; if one does, refuse here while the open transaction's
    // acknowledgement is 'local'.
    this.coordinator = coordinator;
    this.engine = engine;
    this.schemaHashProvider = schemaHashProvider;
  }

  /**
   * Check if transaction mode is enabled.
   */
  isTransactionModeEnabled(): boolean {
    return this.coordinator !== null && this.engine !== null;
  }

  /**
   * Register a collection the vtab stages into (main table or index tree) so a
   * session-mode coordinator can read its staged transforms at commit and revert
   * them at rollback, and so LEGACY-mode savepoints (see {@link savepoints}) cover
   * it too. Idempotent (keyed by collection id) and mode-agnostic: registration
   * must always precede any DML staged into the collection — a capture taken
   * after staging would record already-dirty state as "before" — which holds
   * because this is always called as a table initializes, before any DML.
   *
   * The registry is the live map handed to the coordinator, so registering after
   * the coordinator was constructed still makes the collection visible to it.
   *
   * Also tops up every currently-open legacy savepoint with a clean capture of
   * this collection, so a savepoint created before this collection existed still
   * restores it correctly (see {@link savepoints}).
   *
   * The load-bearing guard is the per-savepoint `has` check: registration is
   * idempotent (`reconcileMaintainedIndexes` re-registers already-open index
   * trees, by which point they may hold this statement's staged rows), and
   * re-capturing then would record that dirty state as "before" and defeat the
   * savepoint it belongs to. It is keyed by object IDENTITY, not id, so a NEW
   * instance registered under an already-known id (a table re-initializing
   * mid-transaction) still gets its own clean capture while the old instance's
   * capture is left alone.
   *
   * `table` is the table the collection backs, whose `schema.table` rendering a commit's durability
   * report groups its collections under (see {@link onCommitDurability}).
   */
  registerCollection(collection: Collection<any>, table?: QualifiedTableName): void {
    if (table !== undefined) {
      this.recordCollectionTable(collection.id, table);
    }
    const known = this.collectionRegistry.get(collection.id);
    this.collectionRegistry.set(collection.id, collection);
    // Fast path only: a re-registration of a known INSTANCE is already present in
    // every open savepoint (captured either by createSavepoint's sweep or by this
    // loop's first pass), so the `has` check below would skip it anyway.
    if (known === collection) {
      return;
    }
    // One snapshotPending() per open savepoint that doesn't already have this
    // collection. Savepoint depth is shallow (statement/row nesting) and a
    // just-registered collection has staged no DML, so this is negligible.
    for (const snapshots of this.savepoints.values()) {
      if (!snapshots.has(collection)) {
        snapshots.set(collection, collection.snapshotPending());
      }
    }
  }

  private recordCollectionTable(id: CollectionId, table: QualifiedTableName): void {
    const tables = this.collectionTables.get(id);
    const name = qualifiedTableName(table);
    if (tables === undefined) {
      this.collectionTables.set(id, new Map([[name, { ...table }]]));
    } else if (!tables.has(name)) {
      tables.set(name, { ...table });
    }
  }

  /**
   * Stop naming `table` in commit reports — for a table that was dropped, or whose CREATE was
   * refused. Its collections stay registered (a DROP has never unregistered them), so without this
   * a later table declared over the same URI would report its writes under the dropped table's name
   * as well as its own.
   */
  forgetTable(table: QualifiedTableName): void {
    const name = qualifiedTableName(table);
    for (const [id, tables] of this.collectionTables) {
      if (tables.delete(name) && tables.size === 0) {
        this.collectionTables.delete(id);
      }
    }
  }

  /** The tables collection `id` backs, as {@link registerCollection} recorded them, keyed by their
   * `schema.table` rendering; `undefined` for a collection no table was registered for (a test
   * double). Read by the offline-mode controller, which names the keys on its statuses and
   * announces the pairs when a queued transaction's rows leave this machine's view. */
  tablesOf(id: CollectionId): ReadonlyMap<string, Readonly<QualifiedTableName>> | undefined {
    return this.collectionTables.get(id);
  }

  /** The collections {@link registerCollection} recorded `table` as backing — its main tree, its
   * index trees and, for a table with a `blobref` column, its blob reference tree; empty for a table
   * none was registered for. Read by the offline-mode controller to find the queued transactions
   * that wrote a table (`OfflineMode.assertNoQueuedEntries`). */
  collectionsOf(table: QualifiedTableName): CollectionId[] {
    const name = qualifiedTableName(table);
    return [...this.collectionTables].filter(([, tables]) => tables.has(name)).map(([id]) => id);
  }

  /**
   * Subscribe to the durability of every SQL commit that wrote something: after the commit
   * succeeds and the bridge has torn its transaction down, and before `commitTransaction`
   * returns, each listener is called once, synchronously, in registration order, with a frozen
   * {@link SqlCommitDurability}. A commit that wrote nothing (a read-only transaction, a
   * statement that matched no rows) calls nobody, and a commit that fails reports through its
   * error instead (`CoordinatorPartialCommitError.durability`, {@link PartialCommitError.durability}).
   *
   * Quereus serializes writers behind its exec mutex, so every report delivered while a host's
   * `await db.exec(...)` is running belongs to that exec. A listener that throws is logged and
   * the rest still run; it never turns an acknowledged commit into a reported failure.
   *
   * Returns an idempotent unsubscribe.
   */
  onCommitDurability(listener: SqlCommitDurabilityListener): () => void {
    return addListener(this.durabilityListeners, listener);
  }

  /**
   * Subscribe to the moment a followed commit becomes fully held: one whose
   * {@link SqlCommitDurability} said `followed` while it was held below full replication. Each
   * listener is called once per such commit, synchronously, in registration order, with its
   * `transactionId` — from the event that covered the last of its blocks, or from a later commit
   * through this bridge that wrote those blocks at full replication. A commit already fully held
   * when reported is never reported here. Same listener discipline as {@link onCommitDurability}.
   *
   * Followed commits live in memory: a restart, {@link dispose}, or the follower's cap on pending
   * commits forgets them, and they are then never reported.
   *
   * Returns an idempotent unsubscribe.
   */
  onCommitFullyHeld(listener: CommitFullyHeldListener): () => void {
    return addListener(this.fullyHeldListeners, listener);
  }

  /**
   * Stop following commits: release the full-replication subscriptions and forget every pending
   * commit, so no {@link onCommitFullyHeld} listener is called again for one. Commits made after
   * this are followed afresh.
   */
  dispose(): void {
    this.durabilityFollower.dispose();
  }

  /**
   * The live collection registry. A host wiring session mode builds its
   * {@link TransactionCoordinator} from this exact map so the coordinator and the
   * vtab share one set of {@link Collection} instances (and thus one set of
   * trackers). See {@link registerCollection}.
   */
  getCollectionRegistry(): Map<CollectionId, Collection<any>> {
    return this.collectionRegistry;
  }

  /**
   * Register the SQL message a `TreeKeyTakenError` from `collectionId` maps to at
   * commit (see {@link keyTakenMessages}). Idempotent; called by the vtab as each
   * table initializes, alongside {@link registerCollection} — once for the main
   * collection (the PRIMARY KEY message) and once per UNIQUE-enforcing index tree
   * (that constraint's columns), since a `TreeRangeTakenError` out of an index
   * collection's replay names the violated UNIQUE constraint by its collection id.
   */
  registerKeyTakenMessage(collectionId: CollectionId, message: string): void {
    this.keyTakenMessages.set(collectionId, message);
  }

  /**
   * Register how a `TreeEntryChangedError` from `collectionId` renders at commit (see
   * {@link entryChangedRenderers}): `render` receives the refused entry's framed key and
   * returns the SQL-facing message. Idempotent; called by the vtab for its main
   * collection alongside {@link registerKeyTakenMessage}. Index trees register none —
   * no index-tree write carries an `unchanged` guard, because a stale index delta can
   * only be prevented by refusing the main-table action it was derived from, never
   * repaired from inside the index tree.
   */
  registerEntryChangedRenderer(collectionId: CollectionId, render: (key: string) => string): void {
    this.entryChangedRenderers.set(collectionId, render);
  }

  /**
   * Rewrap a commit failure caused by a guard refusal (`TreeGuardRefusedError` anywhere
   * in the cause chain — a losing writer's conflict replay refusing what a rival already
   * committed) into a typed engine error whose MESSAGE is the SQL rendering registered for
   * the refusing collection, keeping the structured refusal reachable via `cause`. Message
   * and type are both chosen by the refusal's class, because the two mean different things
   * to a client:
   *
   * - a `TreeKeyTakenError` (its `TreeRangeTakenError` subclass included) is a uniqueness
   *   violation. It renders as the registered `UNIQUE constraint failed: …` message and
   *   becomes the engine's `ConstraintError` (`StatusCode.CONSTRAINT`), so a refused
   *   concurrent duplicate differs from a sequential one in nothing a client can observe.
   * - a `TreeEntryChangedError` is a lost update — the row the statement read was changed
   *   or removed. It renders through the registered concurrent-modification renderer and
   *   becomes a {@link ConcurrentModificationError} (`StatusCode.BUSY`), NOT a
   *   `ConstraintError`: no integrity rule was violated, and a constraint error would also
   *   be rewrapped by the engine's `or fail` / `or rollback` handling into keeping the
   *   statement's prior rows, which is wrong for a lost update.
   *
   * Both types extend `QuereusError`, which is what makes the vtab's DML catch rethrow a
   * mapped error verbatim instead of wrapping it again. Anything else — no guard refusal in
   * the chain, an unregistered collection, or an error already carrying the mapped message
   * (the legacy sweep maps before rethrowing, and commitTransaction's catch maps again) —
   * passes through unchanged.
   *
   * Public because the vtab's DML catch maps through it too: a guard is enforced at
   * INITIAL staging as well as at replay, and a staging-time refusal (the tracker
   * fetched a rival's commit the pre-stage probe's view had not) must reach the client
   * as the same message a commit-time one does.
   *
   * NOTE: a STAGING-time `ConstraintError` is the one mapped error the engine may replace
   * rather than propagate — `translateConflictError` in
   * `@quereus/quereus/src/runtime/emit/dml-executor.ts` rebuilds it as `FailConflictError` /
   * `RollbackConflictError` under `or fail` / `or rollback`, copying message and code but NOT
   * `cause`, so the structured refusal is unreachable on those two dispositions. That is the
   * same treatment a sequential duplicate gets, which is the point; only the `cause` promise is
   * narrower there than at a commit-time refusal, which never passes through that translation.
   */
  mapCommitRefusal(error: unknown): unknown {
    const refusal = guardRefusalIn(error);
    if (refusal === undefined) return error;
    const mapped = this.mapRefusal(refusal);
    if (mapped === undefined || !(error instanceof Error) || error.message === mapped.message) {
      return error;
    }
    return mapped.raise(error);
  }

  /**
   * How one guard refusal surfaces to SQL — the registered message and the engine error type
   * that carries it — or `undefined` when its collection registered nothing for that class.
   * Both halves are dispatched here, in ONE place: a future `TreeGuardRefusedError` subclass
   * that registers a message must also say which error type raises it, rather than acquiring
   * a message in one dispatch and silently inheriting the lost-update type from another.
   */
  private mapRefusal(refusal: TreeGuardRefusedError): MappedRefusal | undefined {
    if (refusal instanceof TreeKeyTakenError) {
      const message = this.keyTakenMessages.get(refusal.collectionId);
      return message === undefined
        ? undefined
        : { message, raise: cause => new ConstraintError(message, StatusCode.CONSTRAINT, cause) };
    }
    if (refusal instanceof TreeEntryChangedError) {
      const message = this.entryChangedRenderers.get(refusal.collectionId)?.(String(refusal.key));
      return message === undefined
        ? undefined
        : { message, raise: cause => new ConcurrentModificationError(message, cause) };
    }
    return undefined;
  }

  /**
   * Begin a new transaction.
   *
   * If transaction mode is enabled, creates a TransactionSession for
   * distributed consensus. Otherwise, uses legacy direct sync mode.
   *
   * Following SQLite semantics: if a transaction is already active,
   * this is a no-op and returns the existing transaction.
   *
   * NOTE: reads only the BINDING out of `options` (transactor, key network, libp2p node, signer),
   * never `collectionUri`. `OptimysticModule.registerBridgeConnection` relies on that: the
   * connection hydration registers carries the schema catalog's options, not any table's, so a
   * `collectionUri` read added here would begin that connection's transactions against the
   * catalog's collection. If this ever needs the URI, give that connection a table's options.
   */
  async beginTransaction(options: ParsedOptimysticOptions): Promise<TransactionState> {
    if (this.currentTransaction?.isActive) {
      // Already in transaction - SQLite semantics: BEGIN is a no-op
      return this.currentTransaction;
    }

    const transactor = await this.collectionFactory.getOrCreateTransactor(options);
    const peerId = this.collectionFactory.getPeerId(options);
    this.peerId = peerId;
    this.durabilityNotifier = this.collectionFactory.getBlockDurabilityNotifier(options);
    // Before the commit is sent: an event for its blocks can fire before its answer reaches us.
    if (this.durabilityNotifier !== undefined) {
      this.durabilityFollower.watch(this.durabilityNotifier);
    }

    // Clear any previously accumulated statements + staged-tree tracking
    this.accumulatedStatements = [];
    this.dirtyTrees.clear();
    this.descriptionChecks.clear();
    this.savepoints.clear();
    this.heldBlobPins = undefined;
    this.blobPinsSettled = false;

    // Create TransactionSession if transaction mode is enabled
    if (this.coordinator && this.engine && this.schemaHashProvider) {
      const schemaHash = await this.schemaHashProvider();
      // Bind the client signer to this node's libp2p key when one exists. `undefined` (legacy/local
      // mode, or a node with no exposed key) leaves the session unsigned — unchanged behavior. Signing
      // is always safe: it only adds a `signature` field, verified only by nodes that enforce it.
      const signer = this.collectionFactory.getSigner(options);
      this.session = await TransactionSession.create(
        this.coordinator,
        this.engine,
        peerId,
        schemaHash,
        undefined,
        signer
      );
    } else {
      this.session = null;
    }

    // Generate transaction ID from session or legacy method
    const transactionId = this.session
      ? this.session.getStampId()
      : generateStampId(peerId);

    this.currentTransaction = {
      transactor,
      isActive: true,
      collections: new Map(),
      stampId: transactionId,
      // Fixed here, not at commit: a mode change during an open transaction changes nothing about
      // it (docs/offline-sync.md §Entering and leaving the mode). Never 'local' in session mode,
      // which offline mode refuses to enter beside, and vice versa.
      acknowledgement: this.offline?.isEntered() === true ? 'local' : 'network',
      writeFacts: emptyWriteFacts(),
      blobReferences: emptyBlobReferenceLedger(),
    };

    return this.currentTransaction;
  }

  /**
   * Commit the current transaction.
   *
   * If transaction mode is enabled, commits through TransactionSession for distributed consensus.
   * Otherwise the offline queue may take it ({@link offlineRoute}): a transaction that began with
   * local acknowledgement (offline mode, `TransactionState.acknowledgement`) is sealed into the queue
   * instead of reaching storage, and a network-acknowledged one made while transactions are queued is
   * queued behind them and waited for ({@link awaitQueuedCommit}). Everything else uses legacy direct
   * sync.
   */
  async commitTransaction(): Promise<void> {
    if (!this.currentTransaction?.isActive) {
      throw new Error('No active transaction to commit');
    }
    const transaction = this.currentTransaction;
    const transactionId = transaction.stampId;
    const route = this.session ? undefined : this.offlineRoute();
    // One fold, read once here and handed to whichever route runs, so the four routes cannot disagree
    // on the lane the write carries.
    const lane = this.openLane();

    let durability: TransactionDurability | undefined;
    let queued = false;
    let stale: StaleJudgement[] = [];
    try {
      stale = await this.staleDescriptions(route);
      if (stale.length > 0) {
        throw new StaleTableDescriptionError(staleTables(stale));
      }
      // AFTER the stale check and before any route sends anything: a transaction refused on a stale
      // table description writes no pin records at all, and a pin that fails to write fails the
      // commit while nothing is durable (`SqlBlobPins.holdForCommit`).
      this.heldBlobPins = await this.blobPins?.holdForCommit(transaction);
      if (this.session) {
        durability = await this.commitSession(this.session, lane);
      } else if (route !== undefined) {
        queued = await this.sealIntoQueue(route.collections, transactionId, lane);
      } else {
        // Legacy mode: push every tree that staged DML this transaction. This
        // replaces the inline updateAndSync that Tree.replace() used to perform
        // at DML time — deferring the flush to commit is what lets a deferred
        // (subquery-bearing) CHECK rejection roll back cleanly: the constraint
        // throws before this point, so the staged trees are rolled back never
        // having touched storage.
        //
        // A commit with several trees to push (a table and its indexes, or two
        // tables) pends ALL of them before committing ANY, through a per-commit
        // coordinator — so a refusal at pend (the common failure: a rival took a
        // key, a unique value, or changed a row this write read) leaves nothing
        // durable and rolls back cleanly. What remains is the commit-phase
        // residual session mode shares: a permanent loss on one tree's commit
        // after every pend succeeded, surfaced as CoordinatorPartialCommitError
        // rather than papered over. See commitDirtyTreesLegacy and
        // docs/transactions.md (§ "Legacy (single-node) commit").
        durability = await this.commitDirtyTreesLegacy(lane);
      }
    } catch (error) {
      const failure = await this.afterFailedCommit(transaction, error);
      // After the rollback, so the refused tables' trees are restored before their instances follow.
      followStaleDescriptions(stale);
      throw failure;
    }

    if (route?.kind === 'behind-queue' && queued) {
      // Before the wait, not after: the entry is the queue's now, and its reference pins are settled
      // with the queued transaction however this call ends (it throws for a failed or unanswered one).
      await this.settleBlobPins(transaction, 'queued');
      await this.awaitQueuedCommit(this.offline!, transactionId);
      return;
    }
    this.endTransaction();
    // Awaited before the commit returns, so a host's `await db.exec(…)` resolves only once every
    // reference this transaction added has been announced and its durability reported to every
    // `plugin.blobs.onDurability` listener — what the two-commit pattern of docs/blobs.md
    // §Committing a reference waits on. A queue route that queued NOTHING abandoned the
    // transaction, so its pins go.
    await this.settleBlobPins(transaction, route === undefined ? { committed: 'all' } : queued ? 'queued' : 'abandoned');
    // A clean commit reconciles the local view — release the degraded latch so committed reads
    // answer again (see degradedReason). A local acknowledgement reaches no storage, so it reconciles
    // nothing: the latch is left as it was.
    if (route?.kind !== 'local') this.degradedReason = null;
    if (durability !== undefined) this.reportCommitDurability(transactionId, durability);
  }

  /**
   * Settle the transaction's blob pins exactly ONCE, however it ended — announcing and releasing
   * what committed, keeping what a queued transaction still owes, dropping what was abandoned
   * (`SqlBlobPins`). Never throws: by the time this runs the write is durable or queued, and a
   * failure here must not turn a successful commit into a failed one.
   *
   * The once-guard is what makes the overlapping exits safe: `afterFailedCommit`'s ordinary arm
   * reaches {@link rollbackTransaction}, which settles in its `finally`, so one transaction is not
   * settled twice. A bridge with no pins attached (tests) returns at once.
   */
  private async settleBlobPins(transaction: TransactionState, settlement: BlobPinSettlement): Promise<void> {
    const pins = this.blobPins;
    if (pins === undefined || this.blobPinsSettled) {
      return;
    }
    this.blobPinsSettled = true;
    const held = this.heldBlobPins;
    this.heldBlobPins = undefined;
    try {
      if (settlement === 'queued') {
        await pins.queued(held, transaction);
      } else if (settlement === 'abandoned') {
        await pins.abandoned(held, transaction);
      } else {
        await pins.committed(held, transaction, settlement.committed);
      }
    } catch (error) {
      // Every arm already isolates each reference, so reaching here means the arm itself faulted.
      blobLog('blob:pin-settle-failed transaction=%s error=%s',
        transaction.stampId, error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The tables this transaction wrote whose catalog record another machine has since replaced or
   * dropped (`judgeTableDescriptions` in table-description-check.ts): one fresh catalog read for all
   * of them, before any route sends anything. A route of the offline queue (`route` set) leaves its
   * tables unchecked when the catalog cannot be reached, since such a transaction is acknowledged
   * without the cohort; every other commit fails with the read's error.
   *
   * NOTE: the catalog's blocks have their own cohort, so a network commit now also needs the
   * catalog's cohort reachable, not only its tables'. If writes are seen failing on an unreachable
   * catalog while the tables' cohorts answer, skip the check there too, as the offline routes do.
   */
  private async staleDescriptions(route: OfflineRoute | undefined): Promise<StaleJudgement[]> {
    if (this.descriptionChecks.size === 0) {
      return [];
    }
    return await judgeTableDescriptions(
      this.descriptionChecks.values(), this.currentTransaction!.transactor, route === undefined ? 'throw' : 'skip');
  }

  /**
   * After a commit route threw: clean up by what the failure left durable, and answer the error the
   * commit throws.
   *
   * `transaction` is the one the commit began on, because the blob pins of each arm settle by what
   * that arm left durable: the two partial-commit arms announce only the references whose reference
   * TREE committed and keep the rest pinned for the last part's reconciliation, and every other
   * failure reaches {@link rollbackTransaction}, which settles as abandoned in its `finally`.
   */
  private async afterFailedCommit(transaction: TransactionState, error: unknown): Promise<unknown> {
    if (error instanceof PartialCommitError) {
      // The legacy fallback sweep already cleaned up: it restored the trees that
      // never touched storage and left the durably-committed trees alone (their
      // in-memory state correctly mirrors storage). Running rollbackTransaction
      // here would restore the committed trees too, re-introducing exactly the
      // memory/storage divergence this error exists to prevent. Latch the
      // degraded state (committed reads must refuse until the next clean
      // commit/rollback) and propagate.
      this.degradedReason = error.message;
      // The sweep's labels ARE collection ids for a real tree: `treeLabel` answers `Tree.describe()`,
      // which renders `collection.id`.
      await this.settleBlobPins(transaction, { committed: new Set(error.persisted) });
      return error;
    }
    if (error instanceof CoordinatorPartialCommitError) {
      // A pended batch's commit half-landed — in session mode, or a legacy
      // multi-tree commit (commitBatchLegacy): some collections durably committed
      // via consensus and CANNOT be rolled back. The coordinator ALREADY did the
      // split local handling (folded the committed collections' trackers to cache
      // + reset, restored the failed ones to their pre-append state; the legacy
      // path then restored those failed trees to their pre-transaction snapshots,
      // as the fallback sweep does). Running rollbackTransaction here would
      // clean-restore the committed collections' trackers too, cementing the
      // memory/storage divergence and falsely reporting a rollback that did not
      // happen. So latch the degraded state (committed reads must refuse until the
      // next clean commit/rollback), tear down transaction state WITHOUT
      // restoring, and propagate the structured signal for reconciliation.
      this.degradedReason = error.message;
      this.endTransaction();
      await this.settleBlobPins(transaction, { committed: new Set(error.committedCollections) });
      return error;
    }
    // Nothing durably committed (a clean session-mode commit failure, a legacy
    // failure on the FIRST tree, or a queue that refused the entry): a clean
    // snapshot-restore rollback is correct.
    // A concurrency-refused duplicate key (TreeKeyTakenError anywhere in the cause
    // chain — session mode surfaces it raw out of the coordinator's inter-attempt
    // refresh; the legacy sweep has already mapped it, which mapCommitRefusal
    // detects and passes through) is rewrapped as the ordinary UNIQUE-constraint
    // error so the loser sees the same refusal a sequential duplicate produces.
    // The commit's failure is the answer; a restore that fails inside this rollback has
    // already been logged and latched by rollbackTransaction (which tears the transaction
    // down either way), and must not replace it.
    try {
      await this.rollbackTransaction();
    } catch (rollbackError) {
      log('commit:rollback-failed error=%s', rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
    }
    return this.mapCommitRefusal(error);
  }

  /**
   * End the current transaction without restoring anything: forget its dirty trees and their
   * snapshots, its savepoints, statements and session. Every commit route ends here, the failed ones
   * that must not restore included; {@link rollbackTransaction} restores first and then does the same.
   */
  private endTransaction(): void {
    this.currentTransaction!.collections.clear();
    this.currentTransaction!.isActive = false;
    this.accumulatedStatements = [];
    this.session = null;
    this.dirtyTrees.clear();
    this.descriptionChecks.clear();
    this.savepoints.clear();
    this.settleIdleWaiters();
  }

  /**
   * Whether the offline queue takes this commit, and how; `undefined` sends it down legacy direct
   * sync ({@link commitDirtyTreesLegacy}), which is every commit while offline mode is not entered and
   * nothing is queued.
   *
   * - **`local`**: the transaction began in offline mode and writes no table whose
   *   `optimystic.offline` tag is `'network'` ({@link networkPolicyTable}). One such table makes the
   *   whole transaction network-acknowledged, since it commits atomically; the policy only ever
   *   demotes local acknowledgement to network.
   * - **`behind-queue`**: a network-acknowledged transaction made while transactions are queued, or
   *   while a collection it writes still holds a sealed segment (a failed transaction's removal still
   *   dropping it). It was decided on a view that includes them, so it cannot commit ahead of them
   *   (docs/offline-sync.md §Network acknowledgement behind a non-empty queue).
   *
   * Both need a dirty set that can be one queue entry ({@link queueableSet}). One that cannot takes
   * legacy direct sync: a locally acknowledged transaction is then acknowledged by the network
   * (`offline:local-ack-unavailable`), and a network-acknowledged one commits ahead of the queue
   * (`offline:queue-bypassed`), refused with `SealedSegmentsError` when it writes a collection that
   * holds queued transactions.
   */
  private offlineRoute(): OfflineRoute | undefined {
    const offline = this.offline;
    if (offline === undefined) {
      return undefined;
    }
    const trees = [...this.dirtyTrees.keys()].filter(isStaged);
    const local = this.currentTransaction!.acknowledgement === 'local';
    const behindQueue = offline.hasQueuedEntries()
      || trees.some(tree => tree.getCollection?.()?.hasSealed() ?? false);
    if (!local && !behindQueue) {
      return undefined;
    }
    const set = this.queueableSet(trees);
    if ('unqueueable' in set) {
      if (local) {
        log('offline:local-ack-unavailable reason=%s: this transaction is acknowledged by the network', set.unqueueable);
      }
      if (behindQueue) {
        // NOTE: committing ahead breaks the design's "cannot commit ahead of them" rule when the set
        // writes only collections with nothing queued (one that writes a queued collection is refused
        // with SealedSegmentsError). Reachable today only with two tables declared over one URI; if
        // an unqueueable shape ever becomes ordinary, refuse it here while anything is queued.
        log('offline:queue-bypassed reason=%s: this network-acknowledged transaction commits ahead of the queued ones', set.unqueueable);
      }
      return undefined;
    }
    if (local) {
      const networkTable = this.networkPolicyTable(offline, set.collections);
      if (networkTable === undefined) {
        return { kind: 'local', collections: set.collections };
      }
      log('offline:network-policy table=%s: this transaction is acknowledged by the network', networkTable);
    }
    return behindQueue ? { kind: 'behind-queue', collections: set.collections } : undefined;
  }

  /**
   * The collections of `trees` (the staged dirty trees) as one queue entry, or why they cannot be:
   * a tree with no collection to seal, collections on different transactor instances (an entry is one
   * network transaction on one transactor), or two trees that are separate instances over one
   * collection id, whose two segments under one entry id the per-entry coordinator's id-keyed map
   * would collapse — the reason {@link legacyBatch} refuses to batch them too. The shape is
   * {@link legacyBatch}'s with the single-tree case allowed: the queue commits one collection through
   * `Collection.commitHead`.
   */
  private queueableSet(trees: readonly DirtyTree[]): { collections: Collection<any>[] } | { unqueueable: string } {
    const collections: Collection<any>[] = [];
    for (const [index, tree] of trees.entries()) {
      const collection = tree.getCollection?.();
      if (collection === undefined) {
        return { unqueueable: `${treeLabel(tree, index)} has no collection to seal` };
      }
      collections.push(collection);
    }
    const transactor = collections[0]?.transactor;
    if (collections.some(collection => collection.transactor !== transactor)) {
      return { unqueueable: 'the collections sit on different transactors' };
    }
    if (new Set(collections.map(collection => collection.id)).size !== collections.length) {
      return { unqueueable: 'two trees are separate instances over one collection id' };
    }
    return { collections };
  }

  /** The first table behind `collections` whose offline policy is `'network'`, by its `schema.table`
   * rendering, or `undefined` when there is none. A collection backs every table declared over it,
   * so writing it writes each of them. */
  private networkPolicyTable(offline: OfflineMode, collections: readonly Collection<any>[]): string | undefined {
    for (const collection of collections) {
      for (const name of this.collectionTables.get(collection.id)?.keys() ?? []) {
        if (offline.tablePolicy(name) === 'network') {
          return name;
        }
      }
    }
    return undefined;
  }

  /**
   * Seal every collection's open segment into one queue entry under the transaction's id
   * (docs/offline-sync.md §Entry lifecycle), which the drain commits later under that same id. The
   * `queued` status is delivered inside the enqueue, before this commit returns. Answers whether an
   * entry was queued: `false` when nothing was staged, which queues nothing and reports nothing, as a
   * commit that wrote nothing reports nothing. An enqueue the queue's journal refuses throws with
   * every segment unsealed again, and the commit then rolls the transaction back as for any failed
   * commit ({@link afterFailedCommit}). `lane` is the transaction's ({@link openLane}), fixed on the
   * entry at enqueue.
   */
  private async sealIntoQueue(collections: readonly Collection<any>[], transactionId: string, lane: Lane): Promise<boolean> {
    if (log.enabled) {
      this.logCommitCollections('offline', [...this.dirtyTrees.keys()].map((tree, i) => ({
        id: treeLabel(tree, i),
        staged: tree.hasUnsyncedChanges?.(),
        rev: treeRevision(tree),
        action: treeActionId(tree),
      })));
    }
    return await this.offline!.enqueue(collections, transactionId, this.openWriteFacts(), lane) !== undefined;
  }

  /**
   * The rest of a network-acknowledged commit queued behind earlier transactions: wait for it to
   * settle ({@link OfflineMode.awaitNetworkAcknowledgement}), then end the transaction without
   * restoring anything, whatever the answer — the transaction's staged state is the entry's now.
   *
   * - **committed**: the commit resolves. The drain already reported its durability to every
   *   `onCommitDurability` listener and delivered its statuses, so nothing is reported here.
   * - **failed**: throws the status's error, mapped as an online commit's would be. The queue has
   *   already dropped the entry's segments and replayed what remains, so a snapshot restore would put
   *   back a view the drop already reconciled. The degraded latch is set when part of the
   *   transaction committed first, and released otherwise, as a clean rollback releases it.
   * - **no answer** (`OfflineCommitTimeoutError`, `QueueDisposedError`): throws it, the latch as it
   *   was. A transaction withdrawn on the timeout has already been dropped; one that stays queued is
   *   a local acknowledgement.
   */
  private async awaitQueuedCommit(offline: OfflineMode, transactionId: string): Promise<void> {
    let outcome: TransactionOutcome;
    try {
      outcome = await offline.awaitNetworkAcknowledgement(transactionId);
    } finally {
      this.endTransaction();
    }
    if (outcome.kind === 'committed') {
      this.degradedReason = null;
      return;
    }
    this.degradedReason = outcome.committedTables === undefined ? null : outcome.error.message;
    throw outcome.error;
  }

  /**
   * Session-mode commit: hand the staged transforms to the session's coordinator for
   * distributed consensus, under the transaction's lane ({@link openLane}), which the session folds
   * into the transaction it signs. Resolves to who holds what the commit wrote, or `undefined` when
   * it wrote nothing.
   */
  private async commitSession(session: TransactionSession, lane: Lane): Promise<TransactionDurability | undefined> {
    // The DML path STAGES into the collection trackers (no inline sync), and
    // the coordinator's commit() iterates its collection map and reads each
    // `tracker.transforms` directly. Because that map is the SAME live
    // registry the vtab stages into (see registerCollection /
    // getCollectionRegistry), the staged transforms are exactly what
    // consensus pends/commits — so we deliberately do NOT tree.sync() here;
    // flushing would reset the trackers out from under consensus.
    // NOTE: session.commit() with only the lane set inherits the coordinator's default
    // bounded backoff+jitter retry of a clean stale loss (~10 attempts, up to a
    // few seconds under sustained contention) before surfacing an error. That is
    // the intended safe default; if the SQL layer ever needs faster failure here,
    // add the retry knobs ({ maxAttempts, deadlineMs, signal }) beside the lane.
    //
    // Trace what the coordinator is about to carry BEFORE handing off: in session
    // mode the commit set is the whole live registry (the coordinator iterates its
    // collection map), not just the trees the vtab happened to mark dirty.
    if (log.enabled) {
      this.logCommitCollections('session', [...this.collectionRegistry].map(([id, collection]) => ({
        id: String(id),
        staged: collection.hasUnsyncedChanges(),
        // A real Collection always implements these, so `unknown` is unreachable here;
        // `none` still is: for the revision it means the collection was invented in
        // this process, and for the action id it additionally covers a revision slot
        // the log gave to a checkpoint or invalidation entry.
        rev: collection.committedRevision() ?? 'none' as const,
        action: collection.committedActionId() ?? 'none' as const,
      })));
    }
    const result = await session.commit({ lane });
    if (!result.success) {
      throw new Error(result.error || 'Transaction commit failed');
    }
    return result.durability;
  }

  /**
   * Deliver one commit's durability to every {@link onCommitDurability} listener, following it
   * first so the report can say whether {@link onCommitFullyHeld} will fire for it, and answer the
   * report it built. With no listener of either kind, and nobody demanding the report, the commit is
   * neither followed nor reported (`undefined`). Each listener runs isolated: a throw is logged and
   * the next still runs.
   *
   * Whatever the listeners, the collections the commit wrote at full replication then cover any
   * earlier followed commit waiting on those blocks.
   *
   * Called for an online commit that wrote something by {@link commitTransaction}, and for a drained
   * offline-queue entry by the offline-mode controller, which `demands` the report (its `committed`
   * status IS the report, and it retains it), so a drained commit reaches `onCommitDurability`
   * listeners, the follower and `onCommitFullyHeld` exactly as an online one does
   * (docs/offline-sync.md §Durability reports and the full-replication event).
   */
  reportCommitDurability(transactionId: string, durability: TransactionDurability, demanded: true): SqlCommitDurability;
  reportCommitDurability(transactionId: string, durability: TransactionDurability, demanded?: boolean): SqlCommitDurability | undefined;
  reportCommitDurability(transactionId: string, durability: TransactionDurability, demanded = false): SqlCommitDurability | undefined {
    let report: SqlCommitDurability | undefined;
    if (demanded || this.durabilityListeners.size > 0 || this.fullyHeldListeners.size > 0) {
      const verdict = this.durabilityFollower.follow(
        transactionId, durability, { selfPeerId: this.peerId, notifier: this.durabilityNotifier });
      report = sqlCommitDurability(transactionId, durability, id => this.collectionTables.get(id)?.keys(), verdict !== 'unfollowed');
      notifyListeners(this.durabilityListeners, report,
        error => log('commit:durability-listener-threw transaction=%s: %o', transactionId, error));
      // Every block's event came before the commit's answer did: fully held already, but reported
      // so only after the commit itself has been.
      if (verdict === 'covered') {
        this.reportFullyHeld(transactionId);
      }
    }
    this.durabilityFollower.coverHeld(durability, this.durabilityNotifier);
    return report;
  }

  /** Tell every {@link onCommitFullyHeld} listener that a followed commit is fully held. */
  private reportFullyHeld(transactionId: string): void {
    notifyListeners(this.fullyHeldListeners, Object.freeze({ transactionId }),
      error => log('commit:fully-held-listener-threw transaction=%s: %o', transactionId, error));
  }

  /**
   * Emit the one line that answers "which collections did this write carry?" (`mode=offline` for a
   * commit sealed into the offline queue, which carries them to the network later) — a
   * table with a secondary index is backed by several collections (the table tree
   * plus one tree per maintained index, opened by `OptimysticTable.openIndexTree`,
   * which prints the companion `index:tree-open` line), and a write has to carry all
   * of them. How an operator reads the pair: `docs/debugging.md`
   * (§ "Which collections did a write carry?").
   *
   * Ids are real collection ids, not tree labels or array indexes, so the two lines
   * join. Sorted so two nodes' lines compare by eye (on a copy — the sweep's own
   * order is untouched). `count` precedes the list so a truncated line still reports
   * how many there were. `unknown` appears only for a {@link DirtyTree} double that
   * omits `hasUnsyncedChanges`.
   *
   * The revisions follow the id list as ONE trailing `revs=<id>:<rev>,...` field, in the
   * same sorted order. Each is the revision that collection is READING at as this line is
   * emitted, which is BEFORE the flush — so the commit being announced lands at that value
   * plus one (`none` lands at 1). Printing the pre-commit revision is deliberate: it is the
   * only revision that exists yet, and it is what the staged actions were computed against.
   * But it means a reader whose `index:seek` `rev=` equals the number here is one revision
   * STALE, not converged; `docs/debugging.md` (§ "Which collections did a write carry?")
   * spells the +1 out because reading it as the landing revision inverts the whole
   * two-worlds decision rule these lines exist to serve.
   *
   * Strictly ADDITIVE on purpose: the `<id>=staged|clean|unknown`
   * tokens stay byte-identical to what this line has always emitted, so an operator's
   * existing grep or parser keyed on a collection id keeps matching. Folding the
   * revision into the id token instead (`<id>@7=staged`) would have been shorter and
   * would silently break every such parser into reporting the collection ABSENT — the
   * exact false negative this line exists to rule out.
   *
   * Each revision is rendered `<rev>@<actionId>` ({@link revisionToken}). `:none` is an
   * invented collection (no committed revision at all); `:unknown` is a double that omits
   * `committedRevision`; the same two words carry the same two meanings in the action
   * half. The revision is the discriminator the id cannot be — a collection's header block
   * IS its id, so two nodes naming one id are addressing one header, and what can still
   * differ is which revision of it each reads — and the ACTION ID is the discriminator the
   * revision cannot be, because two nodes that each built their own copy of a collection
   * each count their own revisions and so report numbers that look like ordinary lag.
   *
   * SPLITTING A PAIR, in this order — `,` first, then the LAST `@`, then the LAST `:`.
   * The id half may contain `:` (it is a URI path) and, in principle, `@`; the revision
   * half contains neither; the action id half routinely contains `:` — db-core stamps
   * session-mode action ids as `tx:<hash>`, which is the mode a multi-node deployment
   * actually runs — but can contain neither `@` nor `,`, because {@link revisionToken}
   * escapes those. So: take everything after the LAST `@` as the action id, then split
   * what is left on its LAST `:` into id and revision. Splitting on the FIRST `@`, or on
   * the last `:` of the whole pair, tears a `tx:`-shaped action id in half.
   *
   * A trailing `node=` names the node that emitted the line
   * ({@link CollectionFactory.nodeTag}) — appended last for the same additive reason the
   * revisions were: every token that predates it stays where it was.
   *
   * NOTE: pairs are `,`-separated and the whole field is one whitespace-free token, but
   * nothing ENFORCES that a collection id contains neither — `parseCollectionId`
   * (collection-factory.ts) accepts a table's `collectionUri` verbatim after stripping
   * `tree://`. A URI like `tree://a,b` would make this field, and the `<id>=staged`
   * tokens that predate it, ambiguous to parse. Harmless while every id in practice is a
   * slash path; if arbitrary URIs ever become reachable, validate the id at parse time
   * rather than escaping it here — the id has to be greppable across all three lines.
   *
   * Costs nothing when the namespace is off: both call sites build their entry array
   * inside an `if (log.enabled)` guard.
   */
  private logCommitCollections(mode: 'legacy' | 'session' | 'offline', entries: readonly CommitCollectionTrace[]): void {
    const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const marks = sorted
      .map(e => `${e.id}=${e.staged === undefined ? 'unknown' : e.staged ? 'staged' : 'clean'}`)
      .join(' ');
    log(
      // `count=0` yields an empty mark list; the conditional space keeps that case from
      // emitting a double space, and leaves the count>0 spacing exactly as it always was.
      'commit:collections mode=%s count=%d%s revs=%s node=%s',
      mode,
      sorted.length,
      marks ? ` ${marks}` : '',
      sorted.map(e => `${e.id}:${revisionToken(e.rev, e.action)}`).join(','),
      this.collectionFactory.nodeTag()
    );
  }

  /**
   * Legacy (no-coordinator) commit: push every tree that staged DML this transaction.
   *
   * Which mechanism pushes them depends on how many trees actually have something to push:
   * - **One tree** (a single table with no index — the common write): that tree's own
   *   `sync()`, which is all-or-nothing by itself. Byte-identical to what this path has
   *   always done; the clean trees are swept exactly as before.
   * - **Several trees** (a table and its indexes, or two tables in one SQL transaction):
   *   one pend-all-then-commit-all batch through a per-commit coordinator over exactly
   *   those trees' collections ({@link commitBatchLegacy}). Two writers racing on a
   *   unique value collide at pend, where nothing is durable yet, so the loser is
   *   refused with nothing stored — the tear the per-tree sweep could not avoid.
   * - **The per-tree sweep** ({@link sweepDirtyTreesLegacy}) only when the trees cannot
   *   share one batch — see {@link legacyBatch} for the two cases.
   *
   * Resolves to who holds what the commit wrote, or `undefined` when no tree wrote anything.
   * `lane` is the transaction's ({@link openLane}), carried by whichever mechanism pushes.
   */
  private async commitDirtyTreesLegacy(lane: Lane): Promise<TransactionDurability | undefined> {
    const trees = [...this.dirtyTrees.keys()];

    // Trace what this commit is about to carry. Legacy mode's commit set is the
    // dirty set (a tree only lands here once markDirty saw DML stage into it), so
    // an index collection missing from THIS line means the index was never staged
    // into — which is exactly the question the trace exists to answer.
    if (log.enabled) {
      this.logCommitCollections('legacy', trees.map((tree, i) => ({
        id: treeLabel(tree, i),
        staged: tree.hasUnsyncedChanges?.(),
        // `unknown` (method absent on a double) and `none` (present, collection invented)
        // are deliberately different answers — collapsing them would hide the invention case.
        rev: treeRevision(tree),
        action: treeActionId(tree),
      })));
    }

    const batch = this.legacyBatch(trees);
    return batch === undefined
      ? await this.sweepDirtyTreesLegacy(trees, lane)
      : await this.commitBatchLegacy(batch, lane);
  }

  /**
   * The collections a legacy commit pends as one batch, on the transactor they all share —
   * or `undefined` when this commit takes the per-tree sweep instead. That is the case when:
   * - fewer than two trees have anything to push (a single tree's `sync()` is already
   *   all-or-nothing, and keeping it is what keeps the common write byte-identical);
   * - a tree is a test double with no collection to hand a coordinator;
   * - the collections sit on different transactor instances; or
   * - two trees are separate instances over one collection id (two tables declared over
   *   the same URI in one Database), which one id-keyed batch cannot hold.
   *
   * A tree without `hasUnsyncedChanges` counts as staged ({@link isStaged}).
   *
   * NOTE: tables declared on different transactors in one SQL transaction cannot share a
   * pend batch — each transactor is its own storage, with no consensus spanning them — so
   * that commit keeps the per-tree sweep and its tear window. No host declares such a mix
   * today; if one ever does, it needs one batch per transactor, committed in turn.
   */
  private legacyBatch(trees: readonly DirtyTree[]): LegacyBatch | undefined {
    const staged = trees.filter(isStaged);
    if (staged.length < 2) {
      return undefined;
    }
    const collections: Collection<any>[] = [];
    for (const tree of staged) {
      const collection = tree.getCollection?.();
      if (collection === undefined) {
        return undefined;
      }
      collections.push(collection);
    }
    const transactor = collections[0]!.transactor;
    if (collections.some(collection => collection.transactor !== transactor)) {
      return undefined;
    }
    // Two instances over ONE collection id would collapse in the coordinator's id-keyed
    // map, and the dropped instance's staged rows would be skipped by a commit that
    // reports success (test/legacy-batch-shared-collection-id.spec.ts). The sweep pushes
    // both: the second instance's sync refreshes onto the first's commit and replays.
    if (new Set(collections.map(collection => collection.id)).size !== collections.length) {
      return undefined;
    }
    return { collections, transactor };
  }

  /**
   * Pend every collection of `batch`, then commit every one, through a coordinator built
   * for this commit alone over exactly those collections — not the whole registry, whose
   * clean members would only cost the coordinator refreshes between attempts.
   *
   * `pendValidation: 'none'` is what makes the coordinator usable here: legacy staging has
   * no statements for a member to re-execute, so the pends carry bare transforms — the same
   * shape every legacy write has always sent — with the aged retry priority on the pend
   * itself. Members accept that shape under the default `unvalidatablePendPolicy`.
   *
   * Failures reach {@link commitTransaction}'s catch, which already handles both shapes:
   * - **Nothing durable** (a pend refused, the retry budget spent on clean losses, or a guard
   *   refusal thrown by the coordinator's refresh between attempts — the losing writer's
   *   replay of a key, unique value or row a rival won): the coordinator restored every
   *   tracker to its pre-append state and threw; the bridge rolls the trees back to their
   *   pre-transaction snapshots and maps a guard refusal to the ordinary constraint message.
   * - **A commit-phase split** (`CoordinatorPartialCommitError`: some collections committed
   *   durably after every pend succeeded, and one was still refused when the coordinator's
   *   retry budget ended — a returned refusal, such as this node's own replica being behind
   *   on that tree, is retried forward by the coordinator, re-driving the refused tree alone,
   *   so only a refusal that never clears or a hard failure after a sibling committed reaches
   *   here): the coordinator gave the committed collections the success-path fold and left
   *   the failed ones holding their staged DML; THIS method then restores the failed trees to
   *   their pre-transaction snapshots — memory mirrors storage for both halves, exactly as
   *   the fallback sweep leaves a torn commit — and the catch latches the degraded state.
   *   Nothing rolls the committed half back.
   *
   * On success, resolves to the coordinator's answer: who holds each collection it wrote.
   */
  private async commitBatchLegacy({ collections, transactor }: LegacyBatch, lane: Lane): Promise<TransactionDurability | undefined> {
    // NOTE: the batch pends each tree at the revision this handle currently holds for it — the
    // coordinator does not refresh before its first attempt, where the sweep's `updateAndSync`
    // did. A tree a rival advanced since this handle last refreshed it therefore costs one
    // refused attempt before the retry pends fresh: the refused pend, its cancel and the first
    // backoff, about 0.9 s on a link with a 300 ms round trip. A tree this node's own replica is
    // behind on is accepted at pend and costs a refused commit plus a retry round instead, which
    // the coordinator finishes forward. An index is not read before an insert, so this needs no
    // contention, only another machine having written last; the fix is backlog
    // `debt-an-insert-into-an-indexed-table-is-refused-once-after-another-machine-writes`.
    const coordinator = new TransactionCoordinator(
      transactor,
      new Map(collections.map(collection => [collection.id, collection])),
      { pendValidation: 'none' },
    );
    try {
      return await coordinator.commit(await this.legacyTransaction(transactor, lane));
    } catch (error) {
      if (error instanceof CoordinatorPartialCommitError) {
        await this.restoreUncommittedTrees(new Set(error.committedCollections));
      }
      throw error;
    }
  }

  /**
   * The transaction identity a legacy multi-tree commit hands its coordinator. Legacy
   * staging has no statements (the rows went straight into the trees) and records no
   * reads (the single-tree sync never did either), so the coordinator uses it for three
   * things only: the action id every participant's log entry carries (`id`), the expiry it
   * checks before each attempt (`stamp.expiration`), and its one-open-stamp check
   * (`stamp.id`); and it carries the HLC every participant's log entry is stamped with, minted
   * here from the batch's transactor clock exactly as `TransactionSession.commit` mints one, and
   * the transaction's lane ({@link openLane}), which the coordinator puts on every participant's
   * entry, pend and commit. No member ever sees it — the pend carries no validation payload — so
   * its expiry ({@link NetworkCommitBoundMs}) is only the coordinator's own ceiling.
   */
  private async legacyTransaction(transactor: ITransactor, lane: Lane): Promise<Transaction> {
    const stamp = await createTransactionStamp(this.peerId ?? 'local', Date.now(), '', LegacyCommitEngineId, NetworkCommitBoundMs);
    const hlc = clockOf(transactor).now();
    return { stamp, statements: [], reads: [], hlc, lane, id: await createTransactionId(stamp.id, [], [], hlc, lane) };
  }

  /**
   * After a pended batch half-landed: restore every dirty tree whose collection is NOT in
   * `committed` to the pre-transaction snapshot {@link markDirty} captured, so its memory
   * matches storage (nothing of this transaction reached that collection). The committed
   * trees are left alone — the coordinator already folded them, and their memory matches
   * storage too. Restoring a clean tree is a no-op, as in the fallback sweep.
   *
   * Never throws: the partial-commit error the caller is about to raise is the structured signal
   * the host reconciles from, and a restore's own failure must not replace it — a bare error in
   * its place would send `commitTransaction` down its clean-rollback path, which rewinds the
   * committed trees too. So every uncommitted tree is restored, and a failed restore is logged
   * (`commit:restore-failed`) and reflected in the degraded latch the caller is about to set.
   */
  private async restoreUncommittedTrees(committed: ReadonlySet<CollectionId>): Promise<void> {
    const uncommitted = [...this.dirtyTrees].filter(([tree]) => {
      const id = tree.getCollection?.()?.id;
      return id === undefined || !committed.has(id);
    });
    await this.restoreOrLog(uncommitted);
  }

  /**
   * Restore every tree in `entries`, letting no throw stop the rest, and log rather than raise a
   * failed restore — for the paths that already hold the error they will raise (a partial
   * commit, a failed commit's rollback), where the restore's own failure is a consequence to
   * record, not the answer. The paths whose answer IS the restore ({@link rollbackTransaction},
   * {@link rollbackToSavepoint}) let it propagate instead.
   */
  private async restoreOrLog(entries: Iterable<[DirtyTree, unknown]>): Promise<void> {
    try {
      await visitEveryThenThrow(entries, ([tree, snapshot]) => tree.restore(snapshot));
    } catch (error) {
      log('commit:restore-failed error=%s', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The per-tree FALLBACK: flush each dirty tree in turn with its own `sync()`. Reached
   * only when {@link legacyBatch} found no batch to pend, so in practice a commit whose
   * tables sit on different transactors, or one driven through test doubles.
   *
   * ⚠️ NOT DURABLY ATOMIC ACROSS TREES. Each `sync()` is its own pend+commit against the
   * transactor; there is no cross-tree undo here. On failure the correct recovery depends
   * on how far the sweep got:
   * - **No tree synced yet** (failure on the first tree): nothing is durably
   *   committed, so re-throw untouched and let {@link commitTransaction}'s catch
   *   run the ordinary snapshot-restore {@link rollbackTransaction} — a genuinely
   *   clean rollback.
   * - **At least one tree already synced**: trees 1..N are durably committed and
   *   cannot be un-committed locally. Restore ONLY the trees that never touched
   *   storage (they revert cleanly), leave the committed trees' in-memory state
   *   as-is (it matches storage), tear down the transaction, and throw a
   *   {@link PartialCommitError} naming both sets, with who holds the persisted half.
   *   We do NOT report success and do NOT falsely claim a rollback.
   *
   * On success, resolves to who holds what the sweep wrote — each tree's `sync()` answer,
   * keyed by its collection id (two trees over one id merge, weakest first) — or `undefined`
   * when no tree had anything to push. Every flush carries `lane`, the transaction's
   * ({@link openLane}), so the trees of one commit agree on it as a batch's participants do.
   */
  private async sweepDirtyTreesLegacy(trees: readonly DirtyTree[], lane: Lane): Promise<TransactionDurability | undefined> {
    const synced: DirtyTree[] = [];
    const written = new Map<CollectionId, WriteDurability | undefined>();

    // PRE-FLIGHT: refresh every staged tree against storage BEFORE the first flush, so a
    // guarded entry a rival has ALREADY contradicted (a duplicate key or unique value, a
    // row it changed or removed) is refused here — while nothing is durable — rather than
    // mid-sweep, after an earlier tree committed. Each `sync()` below opens with this same
    // refresh, but at flush time it fires only when that tree's turn comes, and the main
    // table always flushes before its index trees. Narrows the sweep's tear window to a
    // rival landing between this refresh and the tree's own flush; only a pended batch
    // closes it, which is why the batch is the normal path and this the fallback.
    if (trees.length > 1) {
      for (const tree of trees) {
        if (tree.update !== undefined && tree.hasUnsyncedChanges?.() !== false) {
          try {
            await tree.update();
          } catch (rawError) {
            // Nothing persisted: map a refusal and let commitTransaction's catch run
            // the ordinary clean rollback (same exit as a first-tree flush failure).
            throw this.mapCommitRefusal(rawError);
          }
        }
      }
    }

    for (const [index, tree] of trees.entries()) {
      // A tree marked dirty that staged nothing — an index the statement's rows left alone, a
      // partial index whose predicate admitted none of them — has nothing to commit, and its
      // `sync()` would still pay a refresh. Skipped, it reverts like any unsynced tree on a
      // later failure, which for a tree with nothing staged restores what it already holds.
      if (!isStaged(tree)) continue;
      try {
        const durability = await tree.sync({ lane });
        synced.push(tree);
        if (durability !== undefined) {
          recordCollectionDurability(written, tree.getCollection?.()?.id ?? treeLabel(tree, index), durability);
        }
      } catch (rawError) {
        // Map a concurrency-refused duplicate key (TreeKeyTakenError out of this
        // tree's conflict replay) to its table's UNIQUE-constraint message HERE, so
        // both exits below carry it: the first-tree rethrow reaches the client with
        // the ordinary duplicate-key message, and a mid-sweep refusal's
        // PartialCommitError names it as the underlying failure (the refusal stays
        // reachable as the cause either way).
        const error = this.mapCommitRefusal(rawError);
        if (synced.length === 0) {
          // First tree failed — nothing persisted. Let the caller roll back cleanly.
          throw error;
        }

        // Partial persistence. Restore only the trees that never synced; the
        // failed tree itself is among them (its sync cancelled its own pend, so it
        // never reached storage) and reverts cleanly.
        //
        // NOTE: this treats the failing tree as fully unpersisted. That holds while
        // a single tree's flush is all-or-nothing (a conflict/stale rejection
        // cancels its pend before any block commits). It stops holding if one
        // tree's OWN commit spans multiple block commits and fails mid-loop —
        // StorageRepo.commit emits per-block eagerly ("blocks that land before a
        // mid-loop failure stay durably committed"), so that tree would itself be
        // split and restoring its memory reintroduces divergence FOR THAT TREE. If
        // large single-collection commits ever fail mid-block-loop in practice,
        // classify a partially-committed failing tree as persisted here.
        const unsynced = trees.filter(t => !synced.includes(t));
        await this.restoreOrLog(unsynced.map(t => [t, this.dirtyTrees.get(t)]));

        const label = (t: DirtyTree) => treeLabel(t, trees.indexOf(t));
        const persisted = synced.map(label);
        const unpersisted = unsynced.map(label);

        // Tear down transaction state WITHOUT restoring the persisted trees (that is the
        // whole point).
        this.endTransaction();

        throw new PartialCommitError(persisted, unpersisted, error, writtenDurability(written));
      }
    }
    return writtenDurability(written);
  }

  /**
   * Rollback the current transaction.
   *
   * Discards local changes and clears session state.
   */
  async rollbackTransaction(): Promise<void> {
    if (!this.currentTransaction?.isActive) {
      throw new Error('No active transaction to rollback');
    }

    // Quereus ends its transaction whether or not this hook throws (its transaction manager
    // resets in a `finally` and logs a connection's throw), so the bridge's transaction ends
    // here too, whatever the restores below do: a transaction left active would make the next
    // BEGIN a no-op over this one's state. A restore that threw leaves its collection
    // un-reconciled (half re-staged, see Collection.updateInternal's note on a throw out of
    // replayActions), so the degraded latch is set from it rather than released, and the throw
    // propagates once every tree has been restored.
    const transaction = this.currentTransaction;
    let restoreFailure: unknown;
    try {
      await this.restoreForRollback();
    } catch (error) {
      restoreFailure = error;
      this.degradedReason = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.dirtyTrees.clear();
      this.descriptionChecks.clear();
      this.savepoints.clear();
      transaction.collections.clear();
      transaction.isActive = false;
      this.accumulatedStatements = [];
      this.session = null;
      // A clean rollback restores a reconciled local view (memory matches what each
      // tree's storage holds) — release the degraded latch (see degradedReason).
      if (restoreFailure === undefined) this.degradedReason = null;
      this.settleIdleWaiters();
      // After the restores: nothing of this transaction is durable or queued, so every reference pin
      // it took goes and every blob it put inside it loses its pin. An `unstaged` pin of a blob put
      // BEFORE the transaction stays, so an application that retries the insert need not put the
      // bytes again (`SqlBlobPins.abandoned`). Awaited inside the `finally`, so a rollback that
      // throws still settles.
      await this.settleBlobPins(transaction, 'abandoned');
    }

    // Note: We intentionally do NOT clear the collection factory cache here.
    // The transactor cache contains pre-registered transactors that should persist
    // across transactions. Clearing them would cause the factory to create new
    // disconnected transactors instead of using the registered ones.
  }

  /** The restoring half of {@link rollbackTransaction}: the session's own rollback in session
   * mode (the coordinator restores every participant, then throws the first failure), each dirty
   * tree's restore otherwise — every tree, even after one throws, since each restore is
   * independent and a tree left un-restored would carry the rolled-back statements into the next
   * transaction. Throws the first restore failure after every collection has been visited; the
   * caller tears the transaction down and latches the degraded state either way. */
  private async restoreForRollback(): Promise<void> {
    if (this.session && !this.session.isRolledBack()) {
      await this.session.rollback();
    }

    // Roll back staged-but-unsynced DML. Quereus runs deferred row constraints
    // BEFORE connection.commit(), so a constraint-failure rollback reaches here
    // while every staged tree is still un-synced. Tracker rollback has a single
    // owner per mode:
    //   - Session mode: the coordinator owns it. session.rollback() (above)
    //     already restored every registered collection's tracker AND its pending
    //     action queue to the coordinator's pre-stamp capture. The dirty trees ARE
    //     those registered collections, so a second per-tree restore is redundant
    //     in the usual case, where the two baselines coincide: markDirty snapshots
    //     a tree before its first stage, and the coordinator captured that same
    //     pre-stage state at or before then (optimystic-module.ts stages only after
    //     an awaited applyActions). Where the two can diverge, markDirty's is never
    //     the earlier — so restoring it over the already-rewound collection could
    //     only re-install staged state the coordinator just discarded. Skip it.
    //   - Legacy mode (no coordinator): restore each dirty tree from its
    //     pre-stage snapshot — this reverts in-memory reads and leaves storage
    //     untouched, the actual fix for the deferred-constraint atomicity bug.
    //     Restoring the snapshot (rather than clearing the tracker) keeps a
    //     never-synced collection's header/root intact so it stays readable.
    if (!this.session) {
      await visitEveryThenThrow(this.dirtyTrees, ([tree, snapshot]) => tree.restore(snapshot));
    }
  }

  /**
   * Get the current transaction state.
   */
  getCurrentTransaction(): TransactionState | null {
    return this.currentTransaction;
  }

  /**
   * True while a partial commit has left the trees split (some durably committed,
   * some not) and no clean commit/rollback has since restored a reconciled view.
   * Committed (`_readCommitted`) reads must refuse to answer while this holds —
   * see {@link degradedReason}.
   */
  isDegraded(): boolean {
    return this.degradedReason !== null;
  }

  /**
   * The reason the bridge is degraded (the partial-commit error's message, naming
   * the persisted vs. unpersisted trees/collections), or undefined when healthy.
   */
  getDegradedReason(): string | undefined {
    return this.degradedReason ?? undefined;
  }

  /**
   * Get the current transaction session (if in transaction mode).
   */
  getSession(): TransactionSession | null {
    return this.session;
  }

  /**
   * Check if a transaction is currently active.
   */
  isTransactionActive(): boolean {
    return this.currentTransaction?.isActive ?? false;
  }

  /**
   * Resolves once no transaction is active on this bridge: at once when none is, else when the
   * current one ends, by commit or rollback. For work that must run between transactions and is
   * scheduled from inside one — the offline-mode controller's restore pass, triggered by a table's
   * initialization inside a statement (`OfflineMode.tableReadable`), and the materialized-view
   * follower's rebuilds, which never run inside an explicit transaction. Every Optimystic connection
   * joins every transaction Quereus begins, so this hears every commit and rollback once one has
   * registered. Says nothing about the next
   * transaction, which may begin right after; the caller re-checks {@link isTransactionActive}.
   */
  whenTransactionIdle(): Promise<void> {
    if (!this.isTransactionActive()) return Promise.resolve();
    return new Promise(resolve => { this.idleWaiters.push(resolve); });
  }

  /** Resolve every {@link whenTransactionIdle} waiter: the transaction has ended. */
  private settleIdleWaiters(): void {
    for (const waiter of this.idleWaiters.splice(0)) waiter();
  }

  /**
   * Register a tree that is about to stage DML this transaction so it is flushed
   * at commit (legacy mode) or rolled back at rollback. MUST be called BEFORE the
   * tree is staged: the first mark snapshots the tree's current (pre-stage) state,
   * which rollback restores. Repeated marks of the same tree keep the original
   * snapshot, so a multi-statement transaction rolls back to its starting state.
   */
  markDirty(tree: DirtyTree): void {
    if (!this.dirtyTrees.has(tree)) {
      this.dirtyTrees.set(tree, tree.snapshot());
    }
  }

  /**
   * Have the current transaction's commit check `check`'s table against the catalog's record of it
   * ({@link staleDescriptions}). Called by the vtab beside {@link markDirty}, as a statement is about
   * to stage into the table, and kept and cleared with the dirty trees; a later call for the same
   * table replaces the earlier one.
   */
  noteTableWrite(check: TableDescriptionCheck): void {
    this.descriptionChecks.set(qualifiedTableName(check.table), check);
  }

  /**
   * The reverse of {@link markDirty} and {@link registerCollection}, for a tree the vtab has
   * stopped maintaining (`DROP INDEX`). It leaves the dirty set, so a legacy commit does not flush
   * what DML staged into it this transaction and a rollback does not restore it; and its collection
   * leaves the registry, with the tables recorded for it — only while the registered instance IS
   * this tree's, so a newer instance under the same id (a re-created index) is left alone. Without
   * the registry half a session-mode coordinator, which commits every registered collection with
   * unsynced changes, would carry a dropped index's staged entries into a tree nothing lists. Open
   * savepoints keep whatever they captured for it: restoring an abandoned tree changes nothing
   * anyone reads.
   */
  forgetTree(tree: DirtyTree): void {
    this.dirtyTrees.delete(tree);
    const collection = tree.getCollection?.();
    if (collection && this.collectionRegistry.get(collection.id) === collection) {
      this.collectionRegistry.delete(collection.id);
      this.collectionTables.delete(collection.id);
    }
  }

  /**
   * The pre-transaction snapshot captured for `tree` by {@link markDirty} this
   * transaction, or undefined when the tree has not been staged this transaction.
   *
   * This is the committed (pre-stage) state a `_readCommitted` scan must read from:
   * a dirtied tree's live tracker holds this transaction's in-flight inserts, while
   * the captured snapshot excludes them. A clean tree (undefined here) has no staged
   * changes this transaction, so its live state already IS the committed state and
   * the caller can read it directly. The snapshot is opaque; pass it back to the
   * originating tree's `readView` to materialise the committed view.
   */
  getDirtySnapshot(tree: DirtyTree): unknown | undefined {
    return this.dirtyTrees.get(tree);
  }

  /** The collections of the trees the current transaction has staged into ({@link markDirty}), each
   * once — what a commit would seal into one queue entry. Read by `OfflineMode.openTransactionOutlook`
   * for `CommitOutlook()`; a tree without a collection (a test double) is left out. */
  stagedCollections(): Collection<any>[] {
    const collections = new Set<Collection<any>>();
    for (const tree of this.dirtyTrees.keys()) {
      const collection = tree.getCollection?.();
      if (collection !== undefined) collections.add(collection);
    }
    return [...collections];
  }

  /**
   * Whether the engine should build a statement for each row a write touches: only a session-mode
   * transaction reads them, as the replicated record a validating member re-executes. Building one
   * spells every blob out in hex, so a transaction that will not read it asks for none. Read by the
   * vtab's `wantStatements` before every row.
   *
   * While no transaction is open, the answer is the mode the next one will begin in: a row can reach
   * `update()` before the bridge's transaction has begun, when it is that call's
   * `ensureConnectionRegistered` that joins the table's connection to the engine's transaction (a
   * table whose first touch this `Database` was a committed read registers no connection), and the
   * session that begin creates must still record that row. A transaction already open keeps the mode
   * it began in, so one open when session mode is configured records nothing.
   */
  recordsStatements(): boolean {
    return this.currentTransaction?.isActive ? this.session !== null : this.isTransactionModeEnabled();
  }

  /**
   * Add a SQL statement to the accumulated statements for the current transaction.
   * Statements are only accumulated when a transaction is active, and are built only when
   * {@link recordsStatements} says so — in legacy mode none arrive.
   *
   * In transaction mode, this also forwards the statement to the TransactionSession
   * for distributed consensus tracking. This MUST be awaited: `session.execute`
   * pushes the statement onto the session's own array (the source of truth the
   * replicated Transaction record is compiled from) only AFTER awaiting
   * `coordinator.applyActions`. Firing it off unawaited raced the finalize at
   * commit — a statement could be silently absent from the record validator peers
   * re-execute, diverging their operation set. The empty-actions apply also captures
   * the coordinator's rollback snapshots — on the first call for the stamp, and again
   * for any collection registered since the previous call — so awaiting here (before
   * the caller stages rows) makes that capture's timing deterministic: it records
   * pre-stage state, which session-mode rollback needs.
   *
   * NOTE: statements recorded here are engine-REBUILT from evaluated row values
   * (see buildInsertStatement / buildUpdateStatement in @quereus/quereus), NOT
   * from the source SQL text. A secret passed as a function ARGUMENT (e.g. the
   * private key in `sign(data, key)`) is evaluated away before the rebuild — it
   * never reaches the record. The only secret-exposure vector is a secret stored
   * as a persisted COLUMN VALUE (which any replicated store must replicate). See
   * docs/transactions.md § "Secrets and the replicated statement record" and the
   * regression guard in test/statement-secret-arg-redaction.spec.ts.
   *
   * @param statement The deterministic SQL statement to accumulate
   */
  async addStatement(statement: string): Promise<void> {
    if (!this.currentTransaction?.isActive) {
      return;
    }

    this.accumulatedStatements.push(statement);

    // In transaction mode, also track in session. We pass empty actions since the
    // virtual table already applied the changes directly to the collection tracker;
    // the session just needs to record the statement (and, on its first call, have
    // the coordinator snapshot state for rollback). Await so a failure surfaces as a
    // failed DML rather than a silently dropped statement or unhandled rejection.
    if (this.session) {
      const result = await this.session.execute(statement, []);
      if (!result.success) {
        throw new Error(`Failed to record statement in transaction: ${result.error}`);
      }
    }
  }

  /**
   * Get all accumulated SQL statements for the current transaction.
   * @returns Array of SQL statements in execution order
   */
  getStatements(): readonly string[] {
    return this.accumulatedStatements;
  }

  /**
   * Get the count of accumulated statements
   */
  getStatementCount(): number {
    return this.accumulatedStatements.length;
  }

  /**
   * Create a savepoint at the numeric `depth` Quereus broadcasts (a stack index).
   *
   * Captures the staged state of every registered collection so
   * {@link rollbackToSavepoint} can revert exactly the DML staged since. Quereus
   * wraps every non-FAIL DML statement (and every OR FAIL row) in an internal
   * savepoint and rolls back to it on a mid-statement violation, so this is what
   * makes an ordinary failed/aborted statement actually discard its partial rows
   * rather than leaving them staged to flush at the next commit.
   *
   * Idempotent per depth: ONE bridge is shared across every table connection and
   * Quereus broadcasts createSavepoint(depth) once per connection, so the bridge
   * sees the same depth N times — only the first capture is kept.
   *
   * Legacy (staged-tracker) mode only — see {@link savepoints}.
   */
  createSavepoint(depth: number): void {
    // Ahead of the session-mode return: facts are recorded in session mode too, for CommitOutlook().
    this.markWriteFacts(depth);
    if (this.session) {
      return;
    }
    // NOTE: keeping only the FIRST capture per depth is correct only while Quereus
    // releases/rolls-back a savepoint before any later savepoint reuses its depth
    // (verified by the primary-repro test: two statements in one txn reuse the same
    // __stmt_atomic depth, and row 1 survives). If Quereus ever left statement
    // savepoints open and reused a depth, this dedup would return a stale snapshot —
    // capture per (depth, generation) instead.
    if (this.savepoints.has(depth)) {
      return;
    }
    // Deliberately NOT beside markWriteFacts above, which marks in session mode too. What is
    // recorded in the ledger has to follow what will COMMIT, and in session mode a statement
    // savepoint rollback does not restore the trees (the documented gap below, and
    // `debt-optimystic-session-mode-statement-savepoint-gap`) — so truncating the ledger there
    // would leave a reference that WILL commit unpinned and unannounced. Legacy mode, where the
    // bridge restores the trees itself, is the only mode where the two agree.
    this.markBlobReferences(depth);
    const snapshots = new Map<Collection<any>, unknown>();
    for (const collection of this.collectionRegistry.values()) {
      snapshots.set(collection, collection.snapshotPending());
    }
    this.savepoints.set(depth, snapshots);
  }

  /**
   * Roll back to the savepoint at `depth`, restoring every collection to the
   * staged state captured at create time and discarding savepoints nested ABOVE
   * `depth`. The target itself is PRESERVED (SQL standard: it can be rolled back
   * to again), mirroring Quereus's own memory-layer connection.
   *
   * Idempotent / no-op when `depth` is absent (session mode, or already released).
   * `restorePending` is itself idempotent, so the repeated per-connection
   * broadcast restores to the same state each time.
   *
   * Awaited per collection: a restore across a change to the collection's sealed segments
   * (an offline-sync entry drained or refused while the transaction was open) replays them
   * (`Collection.restorePending`). Quereus awaits each connection's hook in turn
   * (`_rollbackToSavepointBroadcast` in `@quereus/quereus/src/core/database.ts`) before the
   * statement continues, so no two restores of one collection overlap and nothing is staged
   * into it while one runs — the latch-free contract `restorePending` relies on. While no
   * segment is sealed the restore is the verbatim arm, as it was when this was synchronous.
   */
  async rollbackToSavepoint(depth: number): Promise<void> {
    // Ahead of the snapshot check, which returns early in session mode (no snapshots there).
    this.truncateWriteFacts(depth);
    const snapshots = this.savepoints.get(depth);
    if (!snapshots) {
      return;
    }
    // Legacy mode only, for the reason {@link createSavepoint} states at its own mark.
    this.truncateBlobReferences(depth);
    // Every collection is restored even after one throws, and the deeper savepoints are
    // discarded either way: Quereus has already unwound its own savepoint stack to `depth`
    // before broadcasting, and a collection left un-restored would keep the statements the
    // savepoint was meant to discard — committed with the transaction, were the engine to
    // swallow this throw (its statement-level savepoint path does). The first failure
    // propagates once every collection has been visited.
    try {
      await visitEveryThenThrow(snapshots, ([collection, snapshot]) =>
        collection.restorePending(snapshot as Parameters<Collection<any>['restorePending']>[0]));
    } finally {
      for (const openDepth of this.savepoints.keys()) {
        if (openDepth > depth) {
          this.savepoints.delete(openDepth);
        }
      }
    }
  }

  /**
   * Release the savepoint at `depth` and every savepoint nested above it WITHOUT
   * restoring — the staged changes are absorbed into the enclosing scope and stay
   * staged (flushed at commit). Never flushes. Idempotent / no-op when absent.
   */
  releaseSavepoint(depth: number): void {
    this.releaseWriteFactMarks(depth);
    this.releaseBlobReferenceMarks(depth);
    for (const openDepth of this.savepoints.keys()) {
      if (openDepth >= depth) {
        this.savepoints.delete(openDepth);
      }
    }
  }

  /**
   * Record what the executing statement's write description said about the elements the vtab has just
   * staged (`freshElementsOf` in write-description.ts): kept with the transaction in staging order,
   * discarded by a savepoint rollback with the statements it discards ({@link rollbackToSavepoint}),
   * folded for the queue entry at {@link sealIntoQueue} and read live by {@link openWriteFacts}. A
   * no-op with no active transaction.
   */
  noteWriteFacts(facts: readonly WriteFact[]): void {
    const transaction = this.currentTransaction;
    if (!transaction?.isActive || facts.length === 0) return;
    transaction.writeFacts.records.push(...facts);
  }

  /**
   * Record what the executing statement's write description says it decided against other rows
   * (`uncheckedOf` in write-description.ts) and which lane the statement takes (`laneOf` in lane.ts,
   * over the description and `table`, the vtab's own `TableSchema` with its tags kept current), once
   * per described statement: the engine hands one `TableWrite` object per execution, shared by every
   * row's `update()`, so the first call for an object records the statement and later calls — the
   * other rows, the upsert `DO UPDATE` arm handed the INSERT's object — add nothing. A write with no
   * description (an FK cascade child write) records instead that a write of the transaction went
   * undescribed, after which its decisions cannot be listed in full and its lane is `serializable` —
   * once per run of such writes, since a cascade hands one per child row and the folds read the record
   * as a flag. Kept, discarded and folded as {@link noteWriteFacts}'s records are; a no-op with no
   * active transaction.
   */
  noteWriteDescription(write: TableWrite | undefined, table: TableSchema): void {
    const transaction = this.currentTransaction;
    if (!transaction?.isActive) return;
    const facts = transaction.writeFacts;
    if (write === undefined) {
      if (facts.records.at(-1)?.kind !== 'undescribed') facts.records.push({ kind: 'undescribed' });
      return;
    }
    if (facts.described.has(write)) return;
    facts.described.add(write);
    facts.records.push({ kind: 'statement', unchecked: uncheckedOf(write) }, { kind: 'lane', lane: laneOf(write, table) });
  }

  /**
   * The lane the open transaction's commit carries (`transactionLaneOf` in lane.ts): the stricter
   * over its described statements' lanes, `serializable` for a transaction with no described write
   * or with an undescribed one. Read once by {@link commitTransaction} and handed to whichever
   * commit route runs — the session's `commit`, the legacy batch's transaction, each flush of the
   * per-tree sweep, and the offline queue's entry — so the four cannot disagree. `serializable` with
   * no transaction.
   */
  openLane(): Lane {
    return transactionLaneOf(this.currentTransaction?.writeFacts.records ?? []);
  }

  /**
   * The facts the open transaction's statements have recorded so far, folded as the queue entry's are
   * (`foldWriteFacts`); empty with no transaction. Read by `OfflineMode.openTransactionOutlook` for
   * `CommitOutlook()`, which therefore sees the facts of the arms that completed before it, as it sees
   * their staged elements.
   */
  openWriteFacts(): EntryFacts {
    return foldWriteFacts(this.currentTransaction?.writeFacts.records ?? []);
  }

  /** Remember how many facts were recorded when the savepoint at `depth` was created — once per depth,
   * the dedup {@link createSavepoint}'s snapshots use — so a rollback to it can discard the rest. */
  private markWriteFacts(depth: number): void {
    const facts = this.currentTransaction?.writeFacts;
    if (facts !== undefined && !facts.marks.has(depth)) {
      facts.marks.set(depth, facts.records.length);
    }
  }

  /**
   * Discard the facts recorded since the savepoint at `depth` was created — those of the statements a
   * rollback to it discards, so a key a rolled-back statement minted fresh is never credited to a later
   * statement that supplies it as a literal — and the marks nested above it. The mark at `depth` stays,
   * as the savepoint does. A no-op when `depth` has no mark (released, or never created here).
   */
  private truncateWriteFacts(depth: number): void {
    const facts = this.currentTransaction?.writeFacts;
    const mark = facts?.marks.get(depth);
    if (facts === undefined || mark === undefined) return;
    facts.records.length = mark;
    for (const openDepth of facts.marks.keys()) {
      if (openDepth > depth) facts.marks.delete(openDepth);
    }
  }

  /** Drop the marks at and above `depth`: the facts recorded under a released savepoint stay, as its rows do. */
  private releaseWriteFactMarks(depth: number): void {
    const facts = this.currentTransaction?.writeFacts;
    if (facts === undefined) return;
    for (const openDepth of facts.marks.keys()) {
      if (openDepth >= depth) facts.marks.delete(openDepth);
    }
  }

  /**
   * Record what the executing statement just staged into a table's reference tree (`ReferenceChange`,
   * reported by `BlobReferenceMaintainer`'s `onStaged` hook), under `backendKey` — the transactor key
   * of the network whose blob store holds the bytes. Kept with the transaction in staging order and
   * folded at commit into the pins its references are held under ({@link settleBlobPins}). A no-op
   * with no active transaction or an empty list, as {@link noteWriteFacts} is.
   *
   * The vtab calls this only for its OWN writes: a validating member's re-execution runs under
   * `duringReplay`, and the recording site asks `isReplaying` (docs/blobs.md §Registering
   * references, *Under transaction validation*).
   */
  noteBlobReferences(backendKey: string, changes: readonly ReferenceChange[]): void {
    const transaction = this.currentTransaction;
    if (!transaction?.isActive || changes.length === 0) return;
    for (const change of changes) {
      transaction.blobReferences.records.push({ backendKey, change });
    }
  }

  /**
   * Record a blob `put` made through `plugin.blobs` while this transaction was open and pinned under
   * its `put` label, so settling the transaction releases that pin (`SqlBlobService.put`). A no-op
   * with no active transaction.
   *
   * Puts are never truncated by a savepoint rollback: a savepoint does not undo a put.
   */
  noteBlobPut(backendKey: string, ref: BlobRef): void {
    const transaction = this.currentTransaction;
    if (!transaction?.isActive) return;
    transaction.blobReferences.puts.push({ backendKey, ref });
  }

  /**
   * The references the OPEN transaction's ledger leaves added ({@link addedReferences}), as a set;
   * empty with no active transaction. What keeps a sweep of the `unstaged` holding period from
   * expiring a pin whose reference a long-open transaction has already staged
   * (`SqlBlobPins.sweepUnstaged`): a reference pin is not written until the commit starts, so until
   * then the ledger is the only thing that knows the reference is coming.
   *
   * Deliberately NOT keyed by the network the reference belongs to. A reference protected on the
   * wrong network only delays the expiry of an identically-addressed blob on another one, which
   * fails toward keeping bytes and costs one extra holding period.
   */
  openBlobReferences(): ReadonlySet<BlobRef> {
    const transaction = this.currentTransaction;
    // `isActive` matters: a transaction that has ended stays on this bridge until the next one begins
    // (only `cleanup()` clears it), and reading its ledger would protect its references for ever.
    if (!transaction?.isActive) return new Set();
    return new Set(addedReferences(transaction.blobReferences).map(added => added.ref));
  }

  /** Remember how many reference records were staged when the legacy savepoint at `depth` was
   *  created — once per depth, as {@link markWriteFacts} is. */
  private markBlobReferences(depth: number): void {
    const ledger = this.currentTransaction?.blobReferences;
    if (ledger !== undefined && !ledger.marks.has(depth)) {
      ledger.marks.set(depth, ledger.records.length);
    }
  }

  /** Discard the reference records staged since the legacy savepoint at `depth`, and the marks
   *  nested above it: a reference only a rolled-back statement staged will not commit, so it must
   *  be neither pinned nor announced. The mark at `depth` stays, as the savepoint does. */
  private truncateBlobReferences(depth: number): void {
    const ledger = this.currentTransaction?.blobReferences;
    const mark = ledger?.marks.get(depth);
    if (ledger === undefined || mark === undefined) return;
    ledger.records.length = mark;
    for (const openDepth of ledger.marks.keys()) {
      if (openDepth > depth) ledger.marks.delete(openDepth);
    }
  }

  /** Drop the marks at and above `depth`: records staged under a released savepoint stay, as its rows do. */
  private releaseBlobReferenceMarks(depth: number): void {
    const ledger = this.currentTransaction?.blobReferences;
    if (ledger === undefined) return;
    for (const openDepth of ledger.marks.keys()) {
      if (openDepth >= depth) ledger.marks.delete(openDepth);
    }
  }

  /**
   * Cleanup resources
   */
  async cleanup(): Promise<void> {
    if (this.currentTransaction?.isActive) {
      await this.rollbackTransaction();
    }
    this.currentTransaction = null;
  }
}
