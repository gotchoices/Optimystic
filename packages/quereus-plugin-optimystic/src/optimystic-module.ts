/**
 * Optimystic Virtual Table Module for Quereus
 *
 * This module implements the VirtualTableModule interface to create
 * virtual tables backed by Optimystic distributed tree collections.
 */

import { CollectionFactory } from './optimystic-adapter/collection-factory.js';
import { TransactionBridge } from './optimystic-adapter/txn-bridge.js';
import { announceExternalChange } from './optimystic-adapter/external-change.js';
import { OptimysticVirtualTableConnection } from './optimystic-adapter/vtab-connection.js';
import type { OfflineMode, OfflineTablePolicy, StorageShapeChange } from './optimystic-adapter/offline-mode.js';
import type { DescriptionVerdict, StaleVerdict, TableDescriptionCheck } from './optimystic-adapter/table-description-check.js';
import type { MainTreeDescription, MainTreeKeys, TableCollectionDescription, TableOutlookSource, UniqueIndexDescription } from './optimystic-adapter/commit-outlook.js';
import { emptyWriteFacts, freshElementsOf, insertAcceptsEqualRow, rewriteAcceptsEqualRow } from './optimystic-adapter/write-description.js';
import { emptyBlobReferenceLedger } from './optimystic-adapter/blob-reference-ledger.js';
import { isReplaying } from './transaction/replay-scope.js';
import type { LibP2PNodeOptions, ParsedOptimysticOptions, RowData, TransactionState } from './types.js';
import type { BlobPathMode, NodeStorage } from '@optimystic/db-p2p';
import { VirtualTable } from '@quereus/quereus';
import { ConflictResolution, IndexConstraintOp, QuereusError, StatusCode, buildCheckConstraintSchema, buildColumnIndexMap, collectTableConstraintNames, columnDefToSchema, combineConjunctive, decodeIdxStr, equalitySeekKeyCount, equalityServesKeyColumn, rangeServesKeyColumn, shiftSchemaIndicesForDrop } from '@quereus/quereus';
import type { VirtualTableModule, BaseModuleConfig, ColumnSchema, ContentStore, Database, DatabaseInternal, TableSchema, Row, FilterInfo, BestAccessPlanRequest, BestAccessPlanResult, IndexDescriptor, OrderingSpec, VirtualTableConnection, TableIndexSchema as IndexSchema, TableWrite, UniqueConstraintSchema, UpdateArgs, UpdateResult, SqlValue, SchemaChangeInfo, ModuleCostProfile, PredicateConstraint } from '@quereus/quereus';
import { BlobReferenceTree, Tree } from '@optimystic/db-core';
import { KeyRange, gateBlockIds, isCohortUnreachableRead } from '@optimystic/db-core';
import type { BlobReferenceEntry, BlobScope, Collection, CollectionId, ITransactor, TreeAlreadyAppliedGuard, TreeReadView, TreeUnchangedGuard, TreeUpsertGuard } from '@optimystic/db-core';
import { assertBlobRefTypeRegistered, isBlobRefColumn } from './schema/blobref-type.js';
import { BlobReferenceMaintainer } from './schema/blob-reference-maintainer.js';
import type { BlobRefColumn } from './schema/blob-reference-maintainer.js';
import { OptimysticContentStore } from './optimystic-adapter/content-store.js';
import { SqlBlobService } from './optimystic-adapter/sql-blob-service.js';
import { blobReferenceOptions } from './optimystic-adapter/blob-scope-registration.js';
import type { NetworkBinding } from './optimystic-adapter/blob-scope-registration.js';
import { SchemaManager, checkConstraintToStored, columnSchemaToStored, columnSetKey, mergeIndexLists, positionAfterRemoving, repositionIndexColumns, storedToColumnSchema, uniqueConstraintKey, uniqueEnforcementTreeName, withCheckConstraint, withColumn, withoutCheckConstraint, withoutColumn } from './schema/schema-manager.js';
import type { CatalogRecordState, PersistedIndexSchema, PersistedTableSchema, StoredTableSchema, StoredIndexSchema, StoredColumnSchema } from './schema/schema-manager.js';
import { descriptionDifference } from './schema/description-difference.js';
import { AdoptedChanges, adoptedChangeKey, classifyCheckChange, classifyColumnChange, columnDropBlockers, dropColumnRefusal, findNamed, positionOfNamed, tagsToSave, withoutNamed } from './schema/catalog-only-change.js';
import type { CatalogObject, CatalogObjectKind, CatalogOnlyVerdict } from './schema/catalog-only-change.js';
import { RowCodec, type EncodedRow } from './schema/row-codec.js';
import { defaultCollectionUri, qualifiedTableName, type QualifiedTableName } from './schema/table-identity.js';
import { tagChangesBetween, withTagsOf } from './schema/tag-overlay.js';
import type { TagSlots } from './schema/tag-overlay.js';
import { contentKeyed, freshTagged, MERGE_TAG, PROFILE_TAG, singleWriterTagged } from './schema/declared-tags.js';
import { laneDeclarationChanged, mergeTag, profileTag } from './optimystic-adapter/lane.js';
import { IndexManager, decodeIndexKey, hasNullIndexValue, indexEntryKey, indexKeyFromValues, indexValueRange, rowImpliesEntry, type IndexEntry, type IndexKey } from './schema/index-manager.js';
import { WALK_ROWS_BEFORE_SCAN, bytesOrderAsValues, inEngineOrder, indexRangeScan, indexSeekCanBeTrusted, restOfWalk, seekCanBeTrusted, walkDelivering, walkKeyPositions } from './schema/index-walk.js';
import type { KeyColumn, RangeBound } from './schema/index-walk.js';
import { IndexPredicate } from './schema/index-predicate.js';
import { compareTreeKeys, splitKeyTuple } from './schema/key-encoding.js';
import { compareIndexToRows, type IndexIntegrityReport } from './schema/index-integrity.js';
import type { PrimaryKeyTuple } from './schema/key-tuples.js';
import { createLogger, revisionToken } from './logger.js';

const log = createLogger('module');

/** Shared empty guard set — returned by {@link OptimysticVirtualTable.guardedUniqueIndexes}
 *  for the common no-secondary-UNIQUE table so the staging paths allocate nothing. */
const EMPTY_INDEX_SET: ReadonlySet<string> = new Set<string>();

/** A transaction state carrying nothing but `transactor`, for opening a collection on a transactor the
 *  factory should reuse (`CollectionFactory.createOrGetCollection`) outside any SQL transaction. */
function transactorOnlyState(transactor: ITransactor): TransactionState {
  return {
    transactor, isActive: true, collections: new Map(), stampId: '', acknowledgement: 'network',
    writeFacts: emptyWriteFacts(), blobReferences: emptyBlobReferenceLedger(),
  };
}

/** The collection handles a re-initialization reuses ({@link OptimysticVirtualTable.adoptCatalogEntry}). */
interface KeptHandles {
  readonly collection: Tree<string, any>;
  readonly indexTrees: ReadonlyMap<string, Tree<string, IndexEntry>>;
  /** The blob reference tree, for a table that has one. */
  readonly referenceTree?: BlobReferenceTree;
}

/** A UNIQUE constraint that binds a row, with the index tree enforcing it
 *  ({@link OptimysticVirtualTable.guardedUniqueConstraints}). */
type GuardedUniqueConstraint = {
  readonly constraint: UniqueConstraintSchema;
  readonly enforcing: { readonly descriptor: StoredIndexSchema; readonly tree: Tree<string, IndexEntry> };
};

/**
 * Every catch arm below that surfaces a caught error to the SQL layer funnels through
 * here, so the original error (a `BlockUnavailableError` with its `reason`, a
 * `BlockPossiblyStaleError` with its `claimedRev`, or any other typed failure db-core
 * raises) stays reachable via `Error.cause` instead of being flattened into the message
 * string. A caller reading through SQL can then walk `err.cause` to recover the typed
 * fields a plain `.message` cannot carry. The message text is identical to the
 * hand-rolled wraps this replaced, so `cause` is purely additive and message-matching
 * consumers are unaffected.
 */
function rewrapAsQueryError(prefix: string, error: unknown): Error {
  const message = `${prefix}: ${error instanceof Error ? error.message : String(error)}`;
  return new Error(message, { cause: error });
}

/**
 * Configuration interface for Optimystic module
 */
export interface OptimysticModuleConfig extends BaseModuleConfig {
  collectionUri: string;
  transactor?: string;
  keyNetwork?: string;
  port?: number;
  networkName?: string;
  cache?: boolean;
  encoding?: 'json' | 'msgpack';
}

/**
 * The named secondary index a scan reads through, resolved (schema + tree) BEFORE any
 * read view is built, so the committed arm of {@link OptimysticVirtualTable.runQuery}
 * can pin the index view in the same synchronous block as the main-table view.
 */
interface IndexScanTarget {
  schema: StoredIndexSchema;
  tree: Tree<string, IndexEntry>;
}

/** An {@link IndexScanTarget} plus the read view the scan actually walks. */
interface IndexScanSource extends IndexScanTarget {
  read: TreeReadView<string, IndexEntry>;
}

/**
 * How the `index:seek` trace names one range an index scan walked: the framed prefix it sought
 * (`''` for the whole index), or a range predicate's two tree keys, printed `low:high`
 * ({@link printableSeekTrace}). Raw keys; escaped only when the line is printed.
 */
type SeekTrace = { readonly prefix: IndexKey } | { readonly low: string; readonly high: string };

/** One tree-key range an index scan walks, with what the trace prints for it. */
interface ScanRange {
  readonly range: KeyRange<string>;
  readonly sought: SeekTrace;
}

/**
 * What an index scan reads: its ranges, in walk order, and the test rows must pass beyond what
 * the tree applied — a range bound the tree key could not bracket (`indexRangeScan`), checked on
 * every verified row. An equality seek, a multi-seek and a walk have none.
 */
interface IndexScanPlan {
  readonly ranges: readonly ScanRange[];
  readonly rowTest?: (row: Row) => boolean;
  /**
   * Whether the scan finishes by scanning the table once it has read {@link WALK_ROWS_BEFORE_SCAN}
   * entries: a walk of the whole index or a range predicate's span, one range at most, whose row
   * count the read cannot know, since no limit reaches `query()`. An equality seek or multi-seek
   * reads the statement's own rows and never does. Nor does a read of a partial index
   * ({@link holdsEveryRow}), whatever this says: the table holds rows the index never had.
   * `getBestAccessPlan` plans through none today.
   */
  readonly mayFinishByScanning?: boolean;
}

/**
 * Mutable scratch threaded into {@link OptimysticVirtualTable.executeIndexScan} so the
 * `index:seek` trace can report what the seek actually did, without the trace having to
 * rebuild the seek key or re-walk the entries:
 *
 * - `matched` — how many INDEX ENTRIES the seek produced across every key it sought, not how
 *   many rows the caller ended up keeping. The distinction is the point of the field: zero
 *   entries means the descent found nothing in the index tree, which is a different failure
 *   from "entries found, rows resolved, verification rejected them later".
 * - `rejected` — how many of those entries the scan did NOT yield: the row their primary
 *   key names is gone, it is there but does not imply the entry (see the verification in
 *   {@link OptimysticVirtualTable.verifiedIndexRows}), a multi-seek already yielded it under
 *   an earlier key, or the row failed a range bound the tree could not apply
 *   ({@link IndexScanPlan.rowTest}, a bound the `seek=` field prints as the open end of a
 *   `low:high` range). It is otherwise invisible from the read path, which now answers
 *   correctly over a broken tree instead of visibly wrongly. `matched - rejected` is what the
 *   scan yielded through the index. Apart from that last cause, a rejection means the index tree
 *   and the main table DISAGREED AS THIS SCAN READ THEM, which has two causes and the same line carries the
 *   fields that separate them: index damage (`rev`/`main_rev` consistent — confirm with
 *   `plugin.verifyIndexes`), or the views sitting at different moments, which rejects a
 *   perfectly healthy entry whose row the main view has not caught up to yet (see `main_rev=`
 *   in docs/debugging.md, and prefer `arm=committed`, where both views come from one moment).
 * - `sought` — what the scan bracketed on, one entry per range in the order sought, each added
 *   as its descent starts ({@link SeekTrace}). Stays empty if the scan sought nothing — every
 *   listed value, or a range bound, was NULL, which is a correct empty answer, not a fault —
 *   and prints as `unset` rather than as an empty seek (the empty PREFIX is a legitimate key
 *   meaning "the whole index", and the two must not read alike).
 * - `scanned` — whether the scan stopped reading the index and finished by scanning the table
 *   ({@link IndexScanPlan.mayFinishByScanning}). `matched` and `rejected` stay counts of index
 *   entries, so the rows the table scan then supplied are in neither.
 *
 * Passed only when the trace namespace is enabled; `undefined` otherwise, so a disabled
 * namespace costs one property read per scan.
 */
interface IndexSeekProbe {
  matched: number;
  rejected: number;
  sought: SeekTrace[];
  scanned: boolean;
}

/** The `plan=` code of a multi-seek: one seek per argument, in `FilterInfo.args`. */
const MULTI_SEEK_PLAN = 5;

/**
 * The `plan=` code of an ordered walk with no bounds and no arguments (`'scan'` in Quereus's
 * `IndexPlanKind`): what the engine's ordering-only arm emits for a plan that names an index
 * through `orderingIndexName` alone. Its direction travels on the access path's descriptor.
 */
const INDEX_WALK_PLAN = 0;

/**
 * The `plan=` codes of a range seek (`'rangeSeek'`: bounds on the index's first column) and a
 * prefix-range seek (`'prefixRangeSeek'`: equalities on the leading columns, then bounds on the
 * next, with the prefix's width as the `prefixLen` parameter of `idxStr`). Both carry their
 * values in `FilterInfo.args`, named by `FilterInfo.constraints`; {@link rangeSeekOf} reads them.
 */
const RANGE_SEEK_PLAN = 3;
const PREFIX_RANGE_SEEK_PLAN = 7;

const isRangeSeekPlan = (planType: number | undefined): boolean =>
  planType === RANGE_SEEK_PLAN || planType === PREFIX_RANGE_SEEK_PLAN;

/** One seek's values, in the column order of the index or primary key it seeks. */
type SeekTuple = readonly unknown[];

/**
 * The seeks a plan asks for: one tuple per seek of a multi-seek, otherwise the one tuple `args`.
 *
 * A multi-seek of more than one key column — an `in` beside another key column's `=` or `in`
 * (`matchEqualitySeek`) — flattens the cross-product's tuples into `args` and names their width as
 * the `seekWidth` parameter of `idxStr`; a single-column one names none. A width that does not
 * divide `args` is refused: read any other way it would seek on wrong values, and the engine has
 * dropped the predicate it replaces.
 */
function seekTuplesOf(filterInfo: FilterInfo, planType: number | undefined): readonly SeekTuple[] {
  if (planType !== MULTI_SEEK_PLAN) return [filterInfo.args];
  const declared = decodeIdxStr(filterInfo.idxStr)?.params.get('seekWidth');
  const width = declared === undefined ? 1 : Number(declared);
  if (!Number.isInteger(width) || width < 1 || filterInfo.args.length % width !== 0) {
    throw new QuereusError(`Multi-seek of width ${declared} over ${filterInfo.args.length} arguments: ${filterInfo.idxStr}`, StatusCode.INTERNAL);
  }
  const tuples: SeekTuple[] = [];
  for (let start = 0; start < filterInfo.args.length; start += width) {
    tuples.push(filterInfo.args.slice(start, start + width));
  }
  return tuples;
}

/**
 * The distinct keys to visit for a list of seeks, in the order to visit them.
 *
 * A seek with a NULL value is dropped: it makes the equality UNKNOWN under SQL three-valued logic,
 * so no row matches, even though key EQUALITY is NULL-self-equal and a NULL-keyed row really is
 * stored under the NULL tag (key-encoding.ts), where a seek would find it. The engine cannot
 * cover this for us: it folds only a *literal* NULL to an empty result at plan time
 * (`isLiteralNullEquality` in `@quereus/quereus/src/planner/rules/access/rule-select-access-path.ts`),
 * and leaves a dynamic value — parameter, correlated binding — to a per-module runtime guard (the
 * memory backend's `seekKeyHasNull`). getBestAccessPlan claims these filters as
 * handledFilters=true, and the engine drops the residual FILTER for every constraint a module
 * claims, so nothing above the seek would catch a leaked row. Reachable since Quereus 4.14:
 * PRIMARY KEY no longer implies NOT NULL, so `x integer null primary key` stores a NULL-keyed row
 * (quereus test/logic/43.3-nullable-primary-key.sqllogic pins `where x = null` → []).
 *
 * A key is visited once however many listed values frame to it, since the engine passes a list
 * with bound parameters through unreduced.
 *
 * NOTE: the order is the tree's byte order, which is the index's declared order only for ascending
 * BINARY text (`bytesOrderAsValues` in schema/index-walk.ts). Quereus requires a multi-seek to emit
 * in the index's key order because its isolation layer merges overlay rows by that order
 * (`docs/module-authoring.md` in the Quereus repository). This module is not wrapped by that layer,
 * so tree order is what it can offer and nothing here relies on more. If a table of this module is
 * ever wrapped in `using isolated`, a numeric or DESC multi-seek would be mis-merged: that needs
 * `debt-optimystic-true-key-ordering` first.
 *
 * NOTE: key framings of different storage classes can coincide: a text value with a blob's base64
 * or a number's exponent form in an index, a number or boolean with its decimal text in a primary
 * key. A seek value of another class than its column's can therefore find a row the predicate does
 * not match. The engine converts a list of one type, so this takes a mixed list (`t in (1, 'a')` on
 * a text primary key also returns the row `'1'`) or a bound string on a blob index. If that ever
 * matters, drop such values here by the column's physical type.
 */
function seekKeysInTreeOrder<TKey extends string>(
  seeks: readonly SeekTuple[],
  keyOf: (seek: SeekTuple) => TKey,
): TKey[] {
  const keys = new Set<TKey>();
  for (const seek of seeks) {
    if (!seek.some(value => value === null || value === undefined)) keys.add(keyOf(seek));
  }
  return [...keys].sort(compareTreeKeys);
}

/** Code units a framed index key may print verbatim: everything else is escaped, so
 *  the rendered key is always one whitespace-free, `=`-free token. */
const SEEK_KEY_SAFE = /[^A-Za-z0-9._-]/g;

/**
 * Render a framed index key for the `index:seek` trace.
 *
 * An index key is the output of `encodeKeyTuple`, so it carries control bytes as element
 * framing and can carry any character the indexed value did — including spaces and `=`.
 * Printing it raw would break the `key=value`, whitespace-separated shape every other
 * line in this package uses, so each unsafe code unit becomes `%XX` (or `%uXXXX` above
 * `\xff`); alphanumerics and `-._` survive verbatim, so `tok-a` stays readable and the
 * framing tags render as `%01`/`%00`. `u` is not a hex digit, so the two escape widths
 * cannot be confused and the mapping is injective — two nodes' escaped keys compare
 * exactly, which is the only thing the field is for.
 *
 * Escaping per code unit rather than via `encodeURIComponent` is deliberate: that
 * function throws `URIError` on a lone surrogate, which a SQL TEXT value can legally
 * contain (`serializeIndexValue` passes strings through verbatim). This runs inside the
 * scan's `finally`, so a throw here would fail — or mask the real error of — the very
 * query the operator turned tracing on to diagnose. Total by construction is the only
 * acceptable shape for it.
 */
const printableSeekKey = (key: string): string =>
  key.replace(SEEK_KEY_SAFE, ch => {
    const code = ch.charCodeAt(0);
    return code <= 0xff
      ? `%${code.toString(16).toUpperCase().padStart(2, '0')}`
      : `%u${code.toString(16).toUpperCase().padStart(4, '0')}`;
  });

/**
 * Render one {@link SeekTrace} for the `index:seek` line: the sought prefix as
 * {@link printableSeekKey} prints it, or a range's two keys as `low:high`. The escaping leaves no
 * key containing `:`, so the form is unambiguous.
 */
const printableSeekTrace = (sought: SeekTrace): string =>
  'prefix' in sought
    ? printableSeekKey(sought.prefix)
    : `${printableSeekKey(sought.low)}:${printableSeekKey(sought.high)}`;

/**
 * A range plan's seek, read off its `FilterInfo` by {@link rangeSeekOf}: the equality values of
 * the key columns before the range column (in key order, empty for `plan=3`), the table column the
 * bounds apply to, and the bounds themselves.
 */
interface RangeSeek {
  readonly prefix: SeekTuple;
  readonly column: number;
  readonly lower?: RangeBound;
  readonly upper?: RangeBound;
}

/**
 * Read a range plan's seek off its `FilterInfo`. The engine lists the prefix equalities first and
 * then the bounds, the lower before the upper, each with an `IndexConstraintOp` and an `argvIndex`
 * into `args` (`selectPhysicalNodeFromPlan` in
 * `@quereus/quereus/src/planner/rules/access/rule-select-access-path.ts`), and names the prefix's
 * width as the `prefixLen` parameter of `idxStr` on a prefix-range seek. A plan carries at most one
 * bound per side, both on the key column after the prefix, so any other shape is refused as
 * malformed rather than read as some narrower seek that drops a predicate.
 */
function rangeSeekOf(filterInfo: FilterInfo, schema: StoredIndexSchema): RangeSeek {
  const malformed = (what: string): QuereusError =>
    new QuereusError(`Range seek plan is malformed (${what}): ${filterInfo.idxStr}`, StatusCode.INTERNAL);
  const prefixLen = Number(decodeIdxStr(filterInfo.idxStr)?.params.get('prefixLen') ?? '0');
  if (!Number.isInteger(prefixLen) || prefixLen < 0) throw malformed('prefixLen is not a count');
  const column = schema.columns[prefixLen]?.index;
  if (column === undefined) throw malformed(`the index has no column after a prefix of ${prefixLen}`);

  const prefix: SqlValue[] = [];
  let lower: RangeBound | undefined;
  let upper: RangeBound | undefined;
  for (const { constraint, argvIndex } of filterInfo.constraints) {
    const value = filterInfo.args[argvIndex - 1];
    switch (constraint.op) {
      case IndexConstraintOp.EQ:
        if (constraint.iColumn !== schema.columns[prefix.length]?.index) throw malformed(`equality ${prefix.length} is not on the index's column there`);
        prefix.push(value ?? null);
        break;
      case IndexConstraintOp.GT:
      case IndexConstraintOp.GE:
        if (lower !== undefined || constraint.iColumn !== column) throw malformed('a second lower bound, or one off the range column');
        lower = { op: constraint.op, value };
        break;
      case IndexConstraintOp.LT:
      case IndexConstraintOp.LE:
        if (upper !== undefined || constraint.iColumn !== column) throw malformed('a second upper bound, or one off the range column');
        upper = { op: constraint.op, value };
        break;
      default:
        throw malformed(`constraint op ${constraint.op}`);
    }
  }
  if (prefix.length !== prefixLen) throw malformed(`${prefix.length} equalities under prefixLen ${prefixLen}`);
  if (lower === undefined && upper === undefined) throw malformed('no bound');
  return { prefix, column, lower, upper };
}

/**
 * Every row a main-table collection's CURRENT view holds, decoded, with its framed primary
 * key, in ascending key order. Never refreshes: a caller that needs the latest committed rows
 * `update()`s the collection first. The index backfill, the unique-tree populate and the
 * integrity check all do, and share this walk so a row reads the same to each of them.
 */
async function* walkDecodedRows(
  collection: Tree<string, unknown>,
  rowCodec: RowCodec,
): AsyncIterable<{ row: Row; primaryKey: string }> {
  for await (const path of collection.ascending(await collection.first())) {
    if (!collection.isValid(path)) continue;
    const entry = collection.at(path) as StoredRowEntry | undefined;
    if (!entry || entry.length < 2) continue;
    const row = rowCodec.decodeRow(entry[1]);
    yield { row, primaryKey: rowCodec.extractPrimaryKey(row) };
  }
}

/** A main-table entry as the collection stores it: `[framedPrimaryKey, encodedRow]`. */
type StoredRowEntry = [string, EncodedRow];

/**
 * The decoded row at `primaryKey` in a main-table read source, or `undefined` when the
 * source holds no usable entry there. Shared by the two seek paths — the primary-key point
 * lookup and the secondary-index scan — so "fetch the row this key names" has one meaning
 * and one set of skip conditions on both. Never refreshes the source; the caller resolved it.
 * A point read (`get`), which reads again rather than fail when the tree changes beneath it —
 * a refresh or an offline drain step on the same collection — where a `find` whose path a change
 * invalidated used to drop the row from the result without a word.
 */
async function readRowAt(
  read: TreeReadView<string, RowData>,
  rowCodec: RowCodec,
  primaryKey: string,
): Promise<Row | undefined> {
  const entry = await read.get(primaryKey) as StoredRowEntry | undefined;
  if (!entry || entry.length < 2) return undefined;
  return rowCodec.decodeRow(entry[1]);
}

/**
 * The row image a write is about to replace or remove: decoded for index maintenance,
 * and the stored entry itself for the `unchanged` guard (see {@link unchanged}). The
 * guard must carry the entry AS READ, never a re-encoding of the decoded row — the
 * comparison at replay is against the stored bytes, and a re-encoding is only equal to
 * them by luck. Holding the entry by reference is safe: the btree freezes every entry at
 * upsert and replaces, never mutates, the slot at a key.
 */
interface PreWriteImage {
  row: Row;
  entry: StoredRowEntry;
}

/**
 * The lost-update guard for a main-table upsert or delete whose staged index delta was
 * computed from `entry`: the replace handler refuses the action — at initial staging
 * and at every conflict replay — unless the entry at the key is still exactly `entry`
 * (absent counts as changed). Every main-table write derived from a pre-write image
 * carries one, so a rival's concurrent change to the same row refuses this writer
 * instead of letting its main-table action replay over the rival's row while its index
 * delta, computed against the old image, lands beside it (a stale index entry no row
 * implies, or a deleted row resurrected). See docs/internals.md, "Conflict replay
 * re-makes the uniqueness decision (entry guards)".
 */
function unchanged(entry: StoredRowEntry): TreeUnchangedGuard<StoredRowEntry> {
  return { kind: 'unchanged', expected: entry };
}

/**
 * {@link unchanged}, accepting also that the entry at the key already equals the element's own
 * entry — a rival made exactly this write, which the replay then skips as already applied rather
 * than refusing (`unchangedOrEqual` in `TreeAlreadyAppliedGuard`; docs/offline-sync.md §Guards
 * that make idempotent writes assured). Sound only for a statement whose re-application to its
 * own result changes nothing, which is what {@link OptimysticVirtualTable.rewriteGuard} checks
 * before staging it. The rows the replay reports as changed were changed by the rival; the queue
 * reports that as `effect: 'already-applied'` on the transaction's `committed` status.
 */
function unchangedOrEqual(entry: StoredRowEntry): Extract<TreeAlreadyAppliedGuard<StoredRowEntry>, { kind: 'unchangedOrEqual' }> {
  return { kind: 'unchangedOrEqual', expected: entry };
}

/**
 * {@link unchanged} for a delete, accepting also that the key is already absent — a rival deleted
 * the row first, and the replay skips the delete as already applied rather than refusing it
 * (`unchangedOrAbsent` in `TreeAlreadyAppliedGuard`). A delete's intent for the row is that it be
 * gone, whatever selected it, so every main-table delete carries this: the statement's DELETE and
 * each secondary-UNIQUE eviction's. A rival that CHANGED the row still refuses, as under
 * {@link unchanged}, since the index deletes staged beside the main-table delete were computed
 * from the image it read. The index deletes of an already-gone row find nothing and write nothing.
 */
function unchangedOrAbsent(entry: StoredRowEntry): Extract<TreeAlreadyAppliedGuard<StoredRowEntry>, { kind: 'unchangedOrAbsent' }> {
  return { kind: 'unchangedOrAbsent', expected: entry };
}

/** One existing row a secondary UNIQUE constraint collides with, keyed by its
 *  primary key so a REPLACE resolution can evict it — carrying the stored entry so
 *  the eviction's delete can be guarded {@link unchanged}. */
interface UniqueCollision extends PreWriteImage {
  pk: string;
}

/**
 * Outcome of resolving a DML row against the table's secondary UNIQUE
 * constraints (see {@link OptimysticVirtualTable.resolveSecondaryUniqueDecision}):
 * no collision (`clear`), swallow the write (a constraint resolved IGNORE),
 * reject it (`blocked`, carrying the structured constraint result), or evict the
 * colliding rows and proceed with the write (every hit resolved REPLACE).
 */
type SecondaryUniqueDecision =
  | { kind: 'clear' }
  | { kind: 'swallow' }
  | { kind: 'blocked'; result: UpdateResult }
  | { kind: 'evict'; collisions: UniqueCollision[] };

/**
 * Outcome of an UPDATE's PRIMARY KEY move onto `newKey` (see
 * {@link OptimysticVirtualTable.resolvePkMoveDecision}): the target slot is free
 * (`clear`), the move is swallowed (`swallow`, IGNORE), rejected (`blocked`), or
 * the row occupying the slot is displaced by it (`displace`, REPLACE — carrying the
 * displaced row's image, since the move's index delta is computed from it).
 */
type PkMoveDecision =
  | { kind: 'clear' }
  | { kind: 'swallow' }
  | { kind: 'blocked'; result: UpdateResult }
  | ({ kind: 'displace' } & PreWriteImage);

/**
 * THE message for a violation of the maintained-index invariant — a table asked to
 * read through a secondary index its own writes do not keep up to date.
 *
 * One builder for every site that can detect it (plan selection in
 * {@link OptimysticModule.getBestAccessPlan}, scan resolution in
 * {@link OptimysticVirtualTable.resolveIndexTarget}), so the recognizable phrase
 * `does not maintain index '<name>'` and the remediation stay identical no matter
 * which site fires. `detail` says which half of the maintained set is missing.
 */
function unmaintainedIndexMessage(tableName: string, indexName: string, detail: string): string {
  return (
    `Table '${tableName}' does not maintain index '${indexName}': ${detail}, so reading through ` +
    `it would silently return incomplete results. Re-declare the index on this connection ` +
    `(CREATE INDEX) to re-attach it — DROP INDEX it first if this connection still lists it.`
  );
}

/**
 * Whether a declared index holds an entry for every row: true unless it is a partial index
 * (`create index … where …`), which holds only the rows its predicate admits. Only an index that
 * holds every row can enforce a full UNIQUE constraint over its columns.
 */
function holdsEveryRow(index: StoredIndexSchema): boolean {
  return index.predicate === undefined;
}

/**
 * Hands one populated index tree to the open `APPLY SCHEMA` batch instead of flushing it
 * on the spot; the batch lands it at `endSchemaBatch`, before the catalog commit that lists
 * its index. Supplied by `OptimysticModule.createIndex` only while a batch is open — its
 * absence is what keeps every other path (direct DDL) unchanged.
 */
type DeferIndexFlush = (indexName: string, tree: Tree<string, IndexEntry>) => void;

/** Quereus's CHECK shape and its ADD CONSTRAINT AST node, reached through exported types (neither is exported by name). */
type RowConstraintSchema = TableSchema['checkConstraints'][number];
type AddedConstraint = Extract<SchemaChangeInfo, { type: 'addConstraint' }>['constraint'];
type AddColumnChange = Extract<SchemaChangeInfo, { type: 'addColumn' }>;

/**
 * How a catalog-only ALTER moves the table's columns: one appended, or the one at `position`
 * removed. A table instance rebuilds what it derived from its column list after either
 * ({@link OptimysticVirtualTable.applyCatalogOnlyEdit}).
 */
type ColumnLayoutChange = { readonly kind: 'append' } | { readonly kind: 'remove'; readonly position: number };

/**
 * The column constraints a catalog-only ADD COLUMN accepts — none that would need a value written
 * into the rows already stored (NOT NULL, DEFAULT, GENERATED), a key (PRIMARY KEY, UNIQUE), or the
 * stored rows checked (CHECK, FOREIGN KEY). An inline CHECK, UNIQUE or FOREIGN KEY would also be
 * installed by Quereus through a separate `addConstraint` call after the column, so refusing one
 * here is what keeps a later failure from leaving the column half-installed.
 */
const CATALOG_ONLY_COLUMN_CONSTRAINTS: ReadonlySet<string> = new Set(['null', 'notNull', 'collate']);

/** The tables a refused `APPLY SCHEMA` commit left owing their catalog records. */
interface OwedRecords {
  /** Their table keys. */
  readonly tables: ReadonlySet<string>;
  /** The engine's catalog entries when that apply began, which say whether it was taken back. */
  readonly engineAtStart: ReadonlyMap<string, TableSchema>;
}

/**
 * One catalog-only ALTER as `OptimysticModule.alterCatalogOnly` carries it out: the record object
 * it changes (`kind` and `name`, which key the open batch's adopted changes), that object as this
 * machine's engine holds it before and after the change (undefined: absent; record form), how the
 * record is judged, and the edit — made to the record when the change is this machine's to write,
 * and to the engine's catalog entry and the table instance's own schema whatever the record held.
 */
interface CatalogOnlyAlter {
  /** What the statement does, for the missing-record error: `add CHECK constraint`. */
  readonly operation: string;
  readonly kind: CatalogObjectKind;
  readonly name: string;
  readonly before: CatalogObject | undefined;
  readonly after: CatalogObject | undefined;
  classify(record: StoredTableSchema): CatalogOnlyVerdict;
  editRecord(record: StoredTableSchema): StoredTableSchema;
  editSchema(schema: TableSchema): TableSchema;
  /** How the change moves the table's columns; absent when it moves none. */
  readonly layout?: ColumnLayoutChange;
}

/** `schema` without the CHECK named `name`, compared case-insensitively as Quereus compares constraint names. */
function withoutCheck(schema: TableSchema, name: string | undefined): TableSchema {
  return { ...schema, checkConstraints: Object.freeze(withoutNamed(schema.checkConstraints, name)) };
}

/** `schema` with `check` added, replacing a CHECK of that name — the rule {@link withCheckConstraint} applies to the record. */
function withCheck(schema: TableSchema, check: RowConstraintSchema): TableSchema {
  return { ...schema, checkConstraints: Object.freeze([...withoutCheck(schema, check.name).checkConstraints, check]) };
}

/** `schema` with `column` appended — the rule {@link withColumn} applies to the record. */
function withColumnAppended(schema: TableSchema, column: ColumnSchema): TableSchema {
  const columns = Object.freeze([...schema.columns, column]);
  return { ...schema, columns, columnIndexMap: buildColumnIndexMap(columns) };
}

/**
 * `schema` without the column at `position`, every positional field renumbered over the slot —
 * the rule {@link withoutColumn} applies to the record. Quereus's own `shiftSchemaIndicesForDrop`
 * renumbers the key, indexes, UNIQUE constraints and FOREIGN KEYs; nothing it would remove can be
 * present, since a column any of them covers is refused first. The generated-column bookkeeping is
 * renumbered here as well: Quereus recomputes it for the engine's catalog entry after the module
 * returns, but a table instance keeps the schema this produces.
 */
function withoutColumnAt(schema: TableSchema, position: number): TableSchema {
  const shifted = shiftSchemaIndicesForDrop(schema, position);
  const reposition = positionAfterRemoving(position);
  return {
    ...schema,
    columns: shifted.columns,
    columnIndexMap: buildColumnIndexMap(shifted.columns),
    primaryKeyDefinition: shifted.primaryKeyDefinition,
    indexes: schema.indexes === undefined ? undefined : shifted.indexes,
    uniqueConstraints: shifted.uniqueConstraints,
    foreignKeys: shifted.foreignKeys,
    generatedColumnDependencies: schema.generatedColumnDependencies
      ? new Map([...schema.generatedColumnDependencies].map(([generated, dependencies]) =>
        [reposition(generated), dependencies.map(reposition)]))
      : undefined,
    generatedColumnTopoOrder: schema.generatedColumnTopoOrder?.map(reposition),
  };
}

/**
 * The transactor a table runs on when it names none: the plugin config's `default_transactor`,
 * else `'network'`. `register` chooses the module's cost profile from the same answer, so a
 * table's binding and the planner's view of its read cost cannot pick different defaults.
 */
export function defaultTransactorOf(aux: Readonly<Record<string, unknown>>): string {
  return (aux['default_transactor'] as string) || 'network';
}

/**
 * How a table reaches storage — the transactor and key network it goes through, the
 * network's name and port, and the storage factory — resolved the one way every path
 * resolves it: a `using optimystic(...)` argument (or, for a hydrated table, the session's
 * `default_vtab_args`) wins over the plugin's registration config (`default_transactor`
 * and friends, surfaced as `vtabAuxData`), which wins over the production defaults. The
 * argument names read here, plus `cache` (which `parseTableSchema` reads itself), are
 * exactly {@link SESSION_BINDING_VTAB_ARGS} — keep the two lists in step.
 */
function resolveBinding(
  args: Readonly<Record<string, SqlValue>>,
  aux: Readonly<Record<string, unknown>>,
): Pick<ParsedOptimysticOptions, 'transactor' | 'keyNetwork' | 'libp2pOptions' | 'storageFactory' | 'blobPaths'> {
  const transactor = (args['transactor'] as string) || defaultTransactorOf(aux);
  const keyNetwork = (args['keyNetwork'] as string) || (aux['default_key_network'] as string) || 'libp2p';
  const port = typeof args['port'] === 'number' ? args['port'] : (typeof aux['default_port'] === 'number' ? aux['default_port'] as number : 0);
  const networkName = (args['networkName'] as string) || (aux['default_network_name'] as string) || 'optimystic';
  // Plugin-level only (not exposed via per-table USING args because it's a function reference).
  // Every store this network persists to on this machine, as one value: the blocks behind a `local`
  // transactor, the pieces and blob records behind a blob service with no libp2p node, and the
  // node's own storage for `network`. See `OptimysticOptions.storageFactory`.
  const storageFactory = typeof aux['storageFactory'] === 'function'
    ? (aux['storageFactory'] as () => NodeStorage)
    : undefined;
  return {
    transactor,
    keyNetwork,
    libp2pOptions: {
      port,
      networkName,
      bootstrapNodes: [],
      linkRoundTripMs: declaredLinkRoundTripMs(aux),
      cohortTopic: declaredCohortTopic(aux),
      storageAllotment: declaredStorageAllotment(aux),
    },
    storageFactory,
    blobPaths: declaredBlobPaths(aux),
  };
}

/**
 * The three modes `blob_paths` accepts, as the setting and its error message list them.
 *
 * NOTE: this IS the accepted set, as {@link STORAGE_ALLOTMENT_KEYS} is for that setting and for the
 * same reason — `satisfies` catches a RENAME of a mode over in db-p2p as a compile error here, but
 * a mode ADDED there is refused by this plugin (and absent from `package.json`'s `quereus.settings`
 * and the README's table) until it is added to this list. If a fourth mode is ever added, those are
 * the three places it has to reach.
 */
const BLOB_PATH_MODES = ['off', 'verify', 'trust'] satisfies BlobPathMode[];

/**
 * The plugin-level `blob_paths` (the `paths` of the blob service a network's blobs go through), or
 * `undefined` when unset — which is what `'off'` also means downstream, since both services apply
 * `init.paths ?? 'off'`. `null` and `''` count as unset for the reason they do for `cost_profile`
 * and `blob_unstaged_holding_ms`: a plugin loader's settings form sends an untouched field as `''`.
 *
 * Anything else throws, naming the setting and all three modes, because a host that asked for path
 * access and got `undefined` back from `SqlBlobService.pathAccess()` cannot otherwise tell which of
 * the reasons it got — a mistyped mode, a store that cannot reach files, or a host-registered node.
 * A mode the STORE cannot honour is not refused here and never fails anything: `LocalBlobService`
 * resolves the mode and the store together and logs one `blob:paths mode=… available=…` line.
 */
export function declaredBlobPaths(aux: Readonly<Record<string, unknown>>): BlobPathMode | undefined {
  const declared = aux['blob_paths'];
  if (declared === undefined || declared === null || declared === '') return undefined;
  if (typeof declared === 'string' && (BLOB_PATH_MODES as readonly string[]).includes(declared)) {
    return declared as BlobPathMode;
  }
  throw new Error(`blob_paths must be one of ${quotedKeyList(BLOB_PATH_MODES)}; got ${typeof declared} ${String(declared)}`);
}

/**
 * The plugin-level `link_round_trip_ms`, or `undefined` when unset. Anything else that is not a
 * number throws: ignoring it would build the node on the LAN deadlines the setting exists to escape.
 * The node itself refuses a number that is not a usable round trip.
 */
function declaredLinkRoundTripMs(aux: Readonly<Record<string, unknown>>): number | undefined {
  const declared = aux['link_round_trip_ms'];
  if (declared === undefined || typeof declared === 'number') return declared;
  throw new Error(`link_round_trip_ms must be a number of milliseconds; got ${typeof declared} ${String(declared)}`);
}

/**
 * The plugin-level `cohort_topic` (the node's `cohortTopic` option), or `undefined` when unset.
 * Anything that is not an object with a boolean `enabled` throws: ignoring it would build a node
 * without the watch service a table tagged for network change notification needs. The node itself
 * validates the rest of the object.
 */
function declaredCohortTopic(aux: Readonly<Record<string, unknown>>): LibP2PNodeOptions['cohortTopic'] {
  const declared = aux['cohort_topic'];
  if (declared === undefined) return undefined;
  if (typeof declared === 'object' && declared !== null && typeof (declared as { enabled?: unknown }).enabled === 'boolean') {
    return declared as LibP2PNodeOptions['cohortTopic'];
  }
  throw new Error(`cohort_topic must be an object with a boolean 'enabled' (the node's cohortTopic option); got ${typeof declared} ${String(declared)}`);
}

type DeclaredStorageAllotment = NonNullable<LibP2PNodeOptions['storageAllotment']>;
type DeclaredStorageThresholds = NonNullable<DeclaredStorageAllotment['thresholds']>;

/**
 * The keys a `storage_allotment` takes, and the keys its `thresholds` takes.
 *
 * NOTE: these ARE the accepted shape, so a key ADDED to the node's `storageAllotment` over in
 * db-p2p is refused here until it is added to one of these lists — loud and stale, chosen over
 * passing an unknown key through to a node that would ignore it. `satisfies` ties each list to the
 * node's own keys, so a RENAME over there is a compile error here rather than a setting that
 * silently stops arriving.
 */
const STORAGE_ALLOTMENT_KEYS = ['bytes', 'thresholds', 'usedBytesCacheTtlMs'] satisfies (keyof DeclaredStorageAllotment)[];
const STORAGE_ALLOTMENT_THRESHOLD_KEYS = ['reclaimBelow', 'shedAbove', 'refuseAbove'] satisfies (keyof DeclaredStorageThresholds)[];

/** `'a', 'b' and 'c'` — the accepted keys, as an error message lists them. */
function quotedKeyList(keys: readonly string[]): string {
  const quoted = keys.map(key => `'${key}'`);
  return quoted.length <= 1 ? (quoted[0] ?? '') : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}

/**
 * The plugin-level `storage_allotment` (the node's `storageAllotment` option — how many bytes of
 * this machine the operator gave the network), or `undefined` when unset. The SHAPE is checked here
 * and the NUMBERS are not: `bytes: 0`, a fractional `bytes`, inverted `thresholds` and a non-finite
 * `usedBytesCacheTtlMs` are the node's `RangeError` at construction (`assertStorageAllotmentBytes`,
 * `resolveStoragePressureThresholds`, `assertUsedBytesCacheTtlMs`), and restating those rules here
 * would give an operator two voices to keep in step.
 *
 * An unknown key is refused rather than dropped, because a dropped key reaches the node as "no
 * allotment at all" — silently un-measured storage is exactly what this setting exists to end, so
 * `{ gigabytes: 20 }` has to say so. `{}` is accepted and means what unset means.
 */
export function declaredStorageAllotment(aux: Readonly<Record<string, unknown>>): LibP2PNodeOptions['storageAllotment'] {
  const declared = aux['storage_allotment'];
  if (declared === undefined) return undefined;
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) {
    throw new Error(`storage_allotment must be an object with an optional number 'bytes', an optional 'thresholds' and an optional number 'usedBytesCacheTtlMs' (the node's storageAllotment option); got ${typeof declared} ${String(declared)}`);
  }
  const fields = declared as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!(STORAGE_ALLOTMENT_KEYS as readonly string[]).includes(key)) {
      throw new Error(`storage_allotment has no '${key}' setting; it takes ${quotedKeyList(STORAGE_ALLOTMENT_KEYS)}`);
    }
  }
  if (fields['bytes'] !== undefined && typeof fields['bytes'] !== 'number') {
    throw new Error(`storage_allotment.bytes must be a number of bytes; got ${typeof fields['bytes']} ${String(fields['bytes'])}`);
  }
  if (fields['usedBytesCacheTtlMs'] !== undefined && typeof fields['usedBytesCacheTtlMs'] !== 'number') {
    throw new Error(`storage_allotment.usedBytesCacheTtlMs must be a number of milliseconds; got ${typeof fields['usedBytesCacheTtlMs']} ${String(fields['usedBytesCacheTtlMs'])}`);
  }
  const thresholds = fields['thresholds'];
  if (thresholds !== undefined) {
    if (typeof thresholds !== 'object' || thresholds === null || Array.isArray(thresholds)) {
      throw new Error(`storage_allotment.thresholds must be an object of fractions; it takes ${quotedKeyList(STORAGE_ALLOTMENT_THRESHOLD_KEYS)}; got ${typeof thresholds} ${String(thresholds)}`);
    }
    for (const key of Object.keys(thresholds)) {
      if (!(STORAGE_ALLOTMENT_THRESHOLD_KEYS as readonly string[]).includes(key)) {
        throw new Error(`storage_allotment.thresholds has no '${key}' setting; it takes ${quotedKeyList(STORAGE_ALLOTMENT_THRESHOLD_KEYS)}`);
      }
    }
  }
  return declared as DeclaredStorageAllotment;
}

/**
 * Stable structural compare of two StoredTableSchema values. Both sides are
 * produced by SchemaManager.tableSchemaToStored (the persisted side via a
 * prior store + JSON round-trip), so JSON.stringify with deterministic key
 * order yields the same byte string when the schemas are equivalent.
 */
function schemasEqual(a: StoredTableSchema, b: StoredTableSchema): boolean {
  return stableStringify(a) === stableStringify(b);
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
}

/**
 * Render primary-key values for a human-readable error message.
 *
 * Never report the ENCODED tree key here: encodeKeyTuple frames every element with
 * `\x00`/`\x02`/`\xff` control units, so an encoded key pasted into an error string
 * is unreadable and unsearchable in a log. The caller's logical values are what a
 * human can match back to their SQL. Must not throw — JSON.stringify rejects bigint,
 * and a formatter that dies turns a diagnostic into a second, worse failure.
 */
function formatKeyValues(values: readonly SqlValue[]): string {
  const parts = values.map(v => {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'string') return JSON.stringify(v);
    if (v instanceof Uint8Array) return `<blob ${v.length} bytes>`;
    return String(v);
  });
  return `(${parts.join(', ')})`;
}

/** Render a schema's column list for a storage-adoption refusal: `(id, a, b)`. */
function describeColumnList(columns: readonly StoredColumnSchema[]): string {
  return `(${columns.map(col => col.name).join(', ')})`;
}

/**
 * Render a schema's primary key — column names in key order, with direction — for
 * the storage-adoption guard's identity compare and its refusal messages: `(id, b desc)`.
 * Works on both the resolved and the persisted record shape (`columns` and
 * `primaryKeyDefinition` are positional in both).
 *
 * NOTE: names and direction only, not per-column COLLATION. Correct today because the
 * collation-aware key comparator is dead code — the tree is opened with a raw
 * lexicographic string comparator, so a PK column's collation does not decide where a
 * row sits. Once debt-optimystic-true-key-ordering wires that comparator up, a
 * re-declare that changes a PK column's collation relocates every stored row and must
 * be refused here too; fold `pk.collation` into this rendering then. Direction is
 * rendered and compared for the same reason and is, today, stricter than storage
 * requires — a direction-only change is refused although nothing has moved. Erring
 * strict is the safe side of that trade and becomes exactly right once the comparator
 * is live, so it stays.
 */
function describePrimaryKey(schema: Pick<StoredTableSchema, 'columns' | 'primaryKeyDefinition'>): string {
  const parts = schema.primaryKeyDefinition.map(pk => {
    const name = schema.columns[pk.index]?.name ?? `#${pk.index}`;
    return pk.desc ? `${name} desc` : name;
  });
  return `(${parts.join(', ')})`;
}

/**
 * What the stored rows of a table declared by `schema` are encoded and keyed by: its column names and
 * types in order, and its primary key ({@link describePrimaryKey}). Two declarations with the same
 * shape read and write the same rows; tags, constraints and indexes are not part of it.
 */
function storedRowShape(schema: TableSchema): string {
  const columns = schema.columns.map(columnSchemaToStored);
  const columnList = columns.map(col => `${col.name.toLowerCase()} ${col.affinity}`).join(', ');
  return `(${columnList}) keyed ${describePrimaryKey({ columns, primaryKeyDefinition: [...schema.primaryKeyDefinition] }).toLowerCase()}`;
}

/** The table tag that opts a table into network change notification (README § Reactive Watching). */
const NETWORK_WATCH_TAG = 'optimystic.network_watch';

/**
 * Whether a table's tags opt it into network change notification. Read with `=== true`, the rule
 * Quereus reads its own per-table boolean opt-ins by (`quereus.sync.replicate`): any other value,
 * a string `'true'` included, is off.
 */
function wantsNetworkWatch(tags: Readonly<Record<string, SqlValue>> | undefined): boolean {
  return tags?.[NETWORK_WATCH_TAG] === true;
}

/** The table tag that chooses which acknowledgement a transaction writing the table may get in
 * offline mode (docs/offline-sync.md §Per-table policy): `'queue'`, the default, or `'network'`. */
const OFFLINE_POLICY_TAG = 'optimystic.offline';

/**
 * The offline policy a table's tags choose, and whether the tag's value named one. An absent tag is
 * `'queue'`; so is any value other than `'queue'` and `'network'`, which cannot be refused because
 * Quereus applies a tag to its own catalog before the module hears of it, and which the vtab logs
 * instead ({@link OptimysticVirtualTable.followSchemaTags}).
 */
function offlinePolicyTag(tags: Readonly<Record<string, SqlValue>> | undefined): { policy: OfflineTablePolicy; recognised: boolean } {
  const value = tags?.[OFFLINE_POLICY_TAG];
  if (value === 'network') return { policy: 'network', recognised: true };
  return { policy: 'queue', recognised: value === undefined || value === 'queue' };
}

/**
 * Production-grade virtual table for Optimystic tree collections
 */
export class OptimysticVirtualTable extends VirtualTable {
  private collection?: Tree<string, any>;
  private isInitialized = false;
  private initializationPromise?: Promise<void>;
  /**
   * True after a PROVISIONAL (read-only) initialization completed — see
   * {@link initializeForCommittedRead}. The table can serve committed reads but has
   * not persisted schema, registered its collections with the bridge, or subscribed
   * to change notifications; the next {@link initialize} upgrades it fully.
   */
  private isProvisionallyInitialized = false;
  /** In-flight provisional initialization, shared by concurrent committed reads. */
  private provisionalInitPromise?: Promise<void>;
  /**
   * Whether the DDL that declared this table supplied columns (`CREATE TABLE`, or a
   * connect carrying columns) as opposed to a hydrate/connect that must load them from
   * storage. Captured at construction: doInitialize populates `tableSchema.columns` on
   * the load arm, so re-reading the length inside would make a re-run (a retry after a
   * failed attempt, or the provisional→full upgrade) take a different branch than the
   * first pass — specifically the DDL-wins arm, which can WRITE the schema where the
   * first pass intended a read-only load.
   *
   * It says only that the engine's entry carries columns, which is just as true of a copy
   * `hydrate` made of the record as of a `CREATE TABLE`; whether this instance may write that
   * description is {@link owesCatalogRecord}.
   */
  private readonly declaredColumns: boolean;
  /**
   * Whether this instance owes the catalog its description, so that its next initialization may
   * write it: a `CREATE TABLE`, whose declaration is meant to win, or a table a failed
   * `APPLY SCHEMA` left without its record ({@link markSchemaUnpersisted}). Cleared once a full
   * initialization has written it. Every other instance was built from the engine's copy of the
   * record, and on a machine that hydrated before another machine's change that copy is older than
   * the record, so it leaves any record or gravestone it finds alone; see {@link viewOfCatalogEntry}.
   */
  private owesRecord = false;
  private txnBridge: TransactionBridge;
  private collectionFactory: CollectionFactory;
  private options: ParsedOptimysticOptions;
  private schemaManager: SchemaManager;
  private rowCodec?: RowCodec;
  private indexManager?: IndexManager;
  /**
   * The table's blob reference tree and the `blobref` columns whose values it lists, staged beside
   * the index trees on every write ({@link BlobReferenceMaintainer}, docs/blobs.md §Registering
   * references). Absent for a table with no `blobref` column, which opens, registers and marks
   * nothing: every registered collection costs a snapshot per savepoint and a slot in the session
   * coordinator's map.
   */
  private blobReferences?: BlobReferenceMaintainer;
  /**
   * Synthesized index descriptors that back a secondary UNIQUE constraint lacking a
   * declared index (see {@link buildUniqueEnforcementIndexes}). Computed once in
   * doInitialize and handed to the IndexManager; kept here too so the probe can tell a
   * synthesized (needs one-time backfill) tree from a reused declared one.
   */
  private uniqueEnforcementIndexes: StoredIndexSchema[] = [];
  /**
   * Names of synthesized unique trees whose one-time population (for rows written by
   * an older build that never maintained the tree) has already run this process. Guards
   * {@link ensureUniquePopulated} so the backfill scan happens at most once per tree.
   */
  private populatedUniqueTrees = new Set<string>();
  private connection?: OptimysticVirtualTableConnection;
  /** Unsubscribe handle for the collection-change → watch bridge (set once after init). */
  private changeUnsubscribe?: () => void;
  /** Subscribe-once guard for the collection-change bridge across repeated initialize()/connect(). */
  private changeSubscribed = false;
  /**
   * Whether the table's tags opt it into network change notification. Taken from the declaration,
   * then kept current by the module on every `table_modified` of this table ({@link followSchemaTags}).
   */
  private networkWatchTagged: boolean;
  /** Whether the table is in the span it watches over: from full initialization until DROP TABLE. */
  private networkWatchArmed = false;
  /**
   * The open network watches, one per collection of this table ({@link wantedNetworkWatches}), each
   * keyed by its collection id and holding its close; empty while none is open.
   * NOTE: `CollectionFactory.dispose` closes these watches behind this field's back, so a tag flip on
   * a table still live after `plugin.dispose()` finds the map populated and reopens nothing; dispose
   * is end-of-life for the factory today — if it ever stops being, have dispose tell the tables.
   */
  private readonly networkWatchCloses = new Map<CollectionId, () => Promise<void>>();
  /**
   * Opening and closing the network watches, one step at a time, so a tag flipped (or the table
   * dropped, or an index created) while a step is in flight is applied after it rather than beside it.
   */
  private networkWatchSteps: Promise<void> = Promise.resolve();
  /** A reconcile step is queued and has not started, so a further request needs no second step. */
  private networkWatchStepQueued = false;
  /** The "tagged, but no watch service" warning was logged; it is logged once per table. */
  private networkWatchUnavailableLogged = false;
  /**
   * The table's `optimystic.offline` policy, taken from the declaration and kept current on every
   * `table_modified` ({@link followSchemaTags}), and published to the offline-mode controller
   * ({@link publishOfflinePolicy}), which the bridge asks at commit.
   */
  private offlinePolicy: OfflineTablePolicy;
  /** A tag value that names no policy was logged; it is logged once per table. */
  private unknownOfflinePolicyLogged = false;
  /** A profile tag value that names no profile was logged; once per table ({@link logUnrecognisedLaneTags}). */
  private unknownProfileLogged = false;
  /** The columns whose merge tag value named no merge were logged; once per column. */
  private readonly unknownMergeLogged = new Set<string>();
  /** Keys the delete arm removed, per open transaction. See {@link removedEarlierInTransaction}. */
  private readonly removedKeys = new WeakMap<TransactionState, Set<string>>();
  /** Handed to the bridge on every write ({@link markDirtyTrees}); built on the first. */
  private descriptionCheck?: TableDescriptionCheck;
  /**
   * The collection handles the next full {@link doInitialize} reuses instead of opening new ones, set
   * by {@link adoptCatalogEntry}: the main tree and each index tree by name. Kept so offline-queued
   * transactions sealed into those handles stay visible to this machine's reads, and their caches
   * stay warm.
   */
  private handlesToKeep?: KeptHandles;
  /** What the offline-mode controller asks to judge a transaction's checks on this table's trees,
   * published beside the policy ({@link publishOfflinePolicy}) and read at call time. */
  private readonly outlookSource: TableOutlookSource = {
    describe: collectionId => this.describeCollection(collectionId),
    mainTree: () => this.mainTreeKeys(),
  };
  /**
   * Live reads of this table are being served from this machine's own view because the cohort cannot
   * be reached ({@link refreshLive}): set by the first such read, which logs it, and cleared by the
   * next refresh that reaches the cohort, so each episode is logged once.
   */
  private readsServedLocally = false;
  public tableSchema: TableSchema; // Changed from private to public to match base class

  constructor(
    db: Database,
    module: VirtualTableModule<any, any>,
    schemaName: string,
    tableName: string,
    tableSchema: TableSchema,
    options: ParsedOptimysticOptions,
    collectionFactory: CollectionFactory,
    txnBridge: TransactionBridge,
    schemaManager: SchemaManager
  ) {
    super(db, module, schemaName, tableName);
    this.tableSchema = tableSchema;
    this.declaredColumns = tableSchema.columns.length > 0;
    this.networkWatchTagged = wantsNetworkWatch(tableSchema.tags);
    this.offlinePolicy = this.readOfflinePolicy(tableSchema.tags);
    this.logUnrecognisedLaneTags(tableSchema);
    this.options = options;
    this.collectionFactory = collectionFactory;
    this.txnBridge = txnBridge;
    this.schemaManager = schemaManager;

    // The engine builds a statement for each written row only while the bridge will read it (session
    // mode; see recordsStatements). Quereus declares `wantStatements` as a class field and compiles for
    // ES2022, so its constructor defines an own property that would shadow a getter on this class's
    // prototype: the getter goes on the instance. The engine reads it per row (dml-executor), so a
    // host that configures session mode after this table opened gets statements from its next
    // transaction.
    Object.defineProperty(this, 'wantStatements', {
      get: () => this.txnBridge.recordsStatements(),
      configurable: true,
      enumerable: true,
    });
    // Every update() of the statement's own write carries its description (UpdateArgs.writeScope), from
    // which the arms record which staged elements came from a fresh source (recordWriteFacts) for the
    // offline outlook (docs/offline-sync.md §Judging each guard).
    // NOTE: Quereus analyzes a write site once per plan and binds its parameters once per execution; a
    // plan built by `db.exec` of a new string is analyzed each time. If the analysis ever shows in a
    // profile, gate this on the offline controller having been entered, or on a plugin option.
    this.wantWriteScope = true;
  }

  /**
   * Initialize the table and its collection
   */
  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    // If initialization is already in progress, wait for it
    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    // Start initialization.
    //
    // The memo must never memoize its own REJECTION: a first touch that failed for a
    // passing reason (a network hiccup, a storage node answering late) would otherwise
    // replay that one stale error for every later statement, for the life of the
    // process, long after the cohort recovered. Clearing the field in a `finally` —
    // the shape initializeForCommittedRead already uses for its provisional pass —
    // leaves the next statement free to retry. Callers that arrive while the attempt
    // is still in flight hold the same object and keep sharing it; only the SETTLED
    // case changes.
    //
    // NOTE: accepted tradeoff — a table pointed at a genuinely dead cohort re-attempts
    // initialization on every statement rather than caching the failure for a cooldown
    // window; un-damped retry weighed over a window this layer has no basis to pick
    // (nothing here measures how long a cohort stays down — the module's `costProfile` is
    // a storage category, not a measurement, so it supplies no number either — and
    // damping would reintroduce this very bug in miniature, delaying recovery by up to
    // the window). A statement against an unreachable cohort was going to make network
    // calls and fail regardless, and every attempt is user-driven — nothing re-enters
    // initialize() in the background. Revisit if initialization storms against a dead
    // cohort ever show up in profiles — damp in the transactor layer that already
    // models unreachable blocks, not here.
    const attempt = (async () => {
      // An in-flight PROVISIONAL (read-only) initialization shares this table's
      // instance fields; let it settle before rebuilding fully so the two cannot
      // interleave half-assigned state. Its failure is irrelevant here — the full
      // pass redoes all of its work.
      if (this.provisionalInitPromise) {
        try {
          await this.provisionalInitPromise;
        } catch {
          // Full initialization below redoes the provisional pass's work.
        }
      }
      await this.doInitialize(false);
    })().finally(() => {
      // Cleared either way: on success `isInitialized` gates re-entry; on failure the
      // next statement is free to retry against a cohort that may have recovered. The
      // identity check is defensive — this `finally` runs before any awaiting caller
      // resumes, so no newer attempt can exist yet — but it costs nothing and survives
      // future reordering.
      if (this.initializationPromise === attempt) {
        this.initializationPromise = undefined;
      }
    });
    this.initializationPromise = attempt;
    return attempt;
  }

  /**
   * Initialization entry point for the COMMITTED (`_readCommitted`) connect path.
   *
   * A committed read must never join the writer's in-flight transaction — but plain
   * {@link initialize} does exactly that on a cold table: it opens collections under
   * the writer's transaction state, persists the schema when the local shape
   * disagrees with storage, registers collections into the live registry a
   * session-mode coordinator commits from, and subscribes to change notifications.
   * Serialized reads made that unobservable; with `readCommittedSnapshot` declared,
   * committed reads run OUTSIDE the execution mutex and a first touch can interleave
   * with an in-flight commit.
   *
   * So: when the bridge is quiescent (no active transaction — the overwhelmingly
   * common first touch), run the ordinary full initialization; there is nothing to
   * interleave with. When a writer transaction IS active, run a PROVISIONAL
   * read-only initialization instead: open collections with NO transaction state,
   * resolve the schema without writing it, and skip collection registration and
   * change subscription. The table stays un-memoized as initialized, so the next
   * touch on a quiescent bridge (or the next live touch) upgrades it fully.
   *
   * An initialization already in flight wins over both branches — a full one because
   * its caller owns the decision to join, a provisional one because awaiting it would
   * make the quiescence check below stale (see the comments at those checks).
   */
  async initializeForCommittedRead(): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    // A FULL initialization is already in flight (the writer's own create/connect
    // path — it owns the decision to join its transaction). Await it.
    if (this.initializationPromise) {
      return this.initializationPromise;
    }
    // A PROVISIONAL pass is already in flight: join it, whatever the bridge reads as
    // right now. Deferring to initialize() here instead would await this pass and only
    // THEN sample the transaction — a stale check, since a writer may have begun in the
    // meantime, which is exactly the transaction-joining first touch this method exists
    // to prevent. A read-only init is always a correct answer for a committed read; the
    // upgrade happens on the next touch.
    if (this.provisionalInitPromise) {
      return this.provisionalInitPromise;
    }
    if (!this.txnBridge.isTransactionActive()) {
      // Safe without a re-check: initialize() reaches doInitialize's
      // getCurrentTransaction() in this same microtask (no provisional pass to await),
      // so the transaction state it joins is the one just sampled.
      return this.initialize();
    }
    if (this.isProvisionallyInitialized) {
      return;
    }
    const pass = this.doInitialize(true).finally(() => {
      // Cleared on completion either way: on success isProvisionallyInitialized
      // gates re-entry; on failure the next committed read retries.
      this.provisionalInitPromise = undefined;
    });
    this.provisionalInitPromise = pass;
    return pass;
  }

  /**
   * Internal initialization logic.
   *
   * @param readOnly PROVISIONAL mode for a committed read arriving while a writer
   * transaction is in flight (see {@link initializeForCommittedRead}): never joins
   * the writer's transaction state, never writes the schema tree (a mismatched
   * local shape is honoured in memory and persisted by the later full pass), and
   * skips collection registration and change subscription.
   */
  private async doInitialize(readOnly: boolean): Promise<void> {
    try {
      // A failed attempt must leave no message behind for a successful retry to wear.
      // Diagnostics only (nothing in the engine reads `errorMessage` — see the note on
      // OptimysticModule), but it should not outlive the open it describes.
      this.setErrorMessage(undefined);
      const txnState = readOnly ? null : this.txnBridge.getCurrentTransaction();
      // Published before the first network read, since neither the policy nor the gate depends on
      // one: a table whose initialization fails because its cohort cannot be reached — one a
      // journaled offline transaction is deferred on — still has its gate's wakes reach the
      // controller, which retries the restore from them.
      if (!readOnly) this.publishOfflinePolicy();
      // NOTE: create-on-missing is intentional here, and stays. A table registered in the
      // schema catalog but never written to has NO committed header block — the header is
      // only committed on the first write — so "absent header" and "empty table" are
      // genuinely indistinguishable at the block layer on this path. Inventing the tree in
      // the local tracker is the correct representation of an empty table; switching this to
      // `getCollection` would make `select` from a created-but-never-written table fail.
      //
      // Built as a LOCAL, and published with the codec and index manager below only
      // once every await has succeeded — see the note at that publish point.
      //
      // Opened together with the catalog read: neither reads the other's result, and each
      // waits on its own network round trips.
      const kept = readOnly ? undefined : this.handlesToKeep;
      const [collection, persistedSchema] = await Promise.all([
        kept?.collection ?? this.collectionFactory.createOrGetCollection(this.options, txnState || undefined),
        this.schemaManager.getSchema(this.schemaName, this.tableName, txnState?.transactor),
      ]);

      // Resolve which schema to honour as the table's effective shape:
      //   - Built from the engine's catalog entry (a hydrated table's first touch), with a
      //     record or a gravestone in the catalog: keep the entry's columns and write nothing
      //     (viewOfCatalogEntry).
      //   - xCreate (DDL provided columns), or anything else with no catalog entry: keep the
      //     local DDL schema and (re-)write it to storage so this node's view is what's
      //     persisted. Multi-node hosts that intentionally re-CREATE the same table with
      //     a different shape rely on the local DDL winning over what a peer
      //     last wrote.
      //   - xConnect (no local columns): load the persisted schema
      //     and stamp it onto the placeholder tableSchema so query planning
      //     can see the real columns.
      //
      // The branch is a function of the DECLARATION ({@link declaredColumns}), not of
      // `this.tableSchema.columns.length` — the load arm below populates that list, so
      // reading it here would send a re-run (a retry after a failed attempt, or the
      // provisional→full upgrade) down the DDL-wins arm instead.
      let storedSchema: StoredTableSchema;
      const view = await this.viewOfCatalogEntry(persistedSchema, txnState?.transactor);

      if (view) {
        storedSchema = view;
      } else if (this.declaredColumns) {
        // Build the would-be-persisted form of the local DDL and short-circuit
        // when it matches what's already on disk, so a declaration that changes
        // nothing writes nothing.
        //
        // `CREATE TABLE` / `xConnect` arrives without its `CREATE INDEX`
        // siblings — those dispatch later as separate `addIndex()` calls. So
        // `candidateStored.indexes` is never authoritative about which indexes
        // the table HAS; it only says which ones this DDL statement mentioned.
        // The candidate therefore unions its index list with the persisted one
        // — the SAME rule storeStoredSchema applies at write time
        // (mergeWithPersisted), so what we compare against is what a write would
        // actually produce. Two things fall out: an index-free re-declare can
        // never write `indexes: []` over a real list (which would force every
        // later `addIndex()` to fail its dedupe and rebuild from scratch), and
        // a candidate that carries SOME indexes while the catalog carries more
        // still short-circuits once, instead of missing the compare and
        // re-writing a byte-identical record on every single open.
        //
        // Persisted indexes are identified by column NAME on disk and resolved
        // against whichever column list they are merged into, so a re-declare
        // that REORDERS columns re-points each surviving index at the column it
        // was declared on (its tree contents were always keyed on that column's
        // values, so nothing has to be rebuilt). A re-declare that DROPS a column
        // a persisted index still covers cannot be expressed and throws here —
        // the persisted index has to be dropped first, or the table.
        //
        // A schema persisted before uniqueness metadata was wired through misses
        // this short-circuit exactly once for a table that HAS unique
        // constraints (the candidate now carries `uniqueConstraints`; the
        // persisted side lacks the key). That single re-write persists them and
        // the second open short-circuits again. Constraint-free tables OMIT the
        // key on both sides (see tableSchemaToStored) and never miss. Likewise a
        // record persisted before indexes and CHECKs were kept in canonical (name)
        // order misses once when its lists are out of that order: both the
        // candidate and the merge come out sorted, the persisted side does not.
        const candidateStored = this.schemaManager.tableSchemaToStored(this.tableSchema);
        let mergedCandidate: StoredTableSchema = persistedSchema
          ? this.schemaManager.mergeWithPersisted(candidateStored, persistedSchema)
          : candidateStored;

        if (!persistedSchema) {
          // No live catalog record under this name, so this declaration is about to
          // ADOPT whatever the collection at its URI already holds. Storage must not
          // outlive the catalog record that describes it: check the declaration
          // against the record (gravestone, or a URI-sharing table) that still
          // describes that storage and refuse loudly rather than silently serving
          // rows the declaration cannot account for. Runs only on this arm — the
          // warm, hydrated and live-record paths never pay the catalog walk inside.
          // Returns the record's index-tree descriptions so addIndex can hold the
          // same rule over `<uri>/index/<name>` later (see that guard).
          const orphanedIndexes = await this.guardStorageAdoption(
            candidateStored,
            collection,
            txnState?.transactor,
          );
          if (orphanedIndexes) {
            mergedCandidate = { ...mergedCandidate, orphanedIndexes };
          }
        }

        if (persistedSchema && schemasEqual(mergedCandidate, persistedSchema)) {
          storedSchema = persistedSchema;
        } else if (readOnly) {
          // Provisional (committed-read) pass: honour the merged candidate in
          // memory but write NOTHING — a read must not persist schema, and the
          // schema tree's flush would race the in-flight commit this mode exists
          // to avoid. The later full initialization persists it.
          storedSchema = mergedCandidate;
        } else {
          // Structural mismatch (columns/PK/vtab args changed). Write the
          // merged candidate so a real DDL change still wins on columns
          // while persisted indexes survive — they're managed by addIndex().
          //
          // CONTRACT: `persistedSchema === undefined` does NOT prove the catalog
          // holds nothing for this table. A PROVABLY unreachable catalog throws
          // out of getSchema (BlockUnavailableError) and this initialization
          // fails loudly — but a silently-empty cohort answer still reads as
          // absent (see SchemaManager.getSchema). This write is safe against
          // that residual ambiguity only because storeStoredSchema re-reads the
          // entry at write time and unions `indexes`, so a persisted index list
          // this node's read could not see is never overwritten with the
          // candidate's empty one. The returned value is the schema actually
          // written (including any unioned-in indexes) and MUST be what this
          // table honours from here on.
          if (!persistedSchema && candidateStored.indexes.length === 0) {
            log(
              'doInitialize(%s): persisting local DDL schema with no persisted catalog entry visible; ' +
              'if an entry exists but was unreadable, the write-time index union preserves its indexes',
              this.tableName
            );
          }
          storedSchema = await this.schemaManager.storeStoredSchema(mergedCandidate, txnState?.transactor);
        }
      } else if (persistedSchema) {
        this.tableSchema.columns = persistedSchema.columns.map((col, index) => ({
          ...storedToColumnSchema(col, qualifiedTableName(this.qualifiedTable)),
          affinity: col.affinity as any,
          index,
        }));
        this.tableSchema.columnIndexMap = new Map(
          persistedSchema.columns.map((col, index) => [col.name.toLowerCase(), index])
        );
        this.tableSchema.primaryKeyDefinition = persistedSchema.primaryKeyDefinition.map(pk => ({
          index: pk.index,
          desc: pk.desc,
          collation: pk.collation,
        }));
        // The PK's declared conflict action must survive a hydrate-only open —
        // pkDeclaredConflict reads it from this rebuilt schema.
        this.tableSchema.primaryKeyDefaultConflict = persistedSchema.primaryKeyDefaultConflict;
        storedSchema = persistedSchema;
      } else {
        throw new Error('Cannot create table without column definitions');
      }

      // The table's shape is settled: refuse a `blobref` column this process cannot read as one
      // before the row codec below is built over it. The write side of the same rule sits in
      // `SchemaManager.storeStoredSchema`; this is the OPEN side, for a record already in storage
      // that this process never writes — the shape a build predating the type left behind.
      assertBlobRefTypeRegistered(
        storedSchema.columns,
        `table '${qualifiedTableName(this.qualifiedTable)}'`,
      );

      // Fold persisted uniqueness metadata into this.tableSchema BEFORE the
      // enforcement indexes are synthesized below, so enforcement never depends
      // on which DDL (if any) replayed this open — a hydrate-only open replays
      // none, and a re-declared CREATE TABLE arrives without the constraints
      // its CREATE UNIQUE INDEX siblings once derived.
      this.attachPersistedUniqueConstraints(storedSchema);

      const rowCodec = new RowCodec(storedSchema, this.options.encoding);

      // Create and initialize index manager
      const indexManager = new IndexManager(
        storedSchema,
        async (indexName, transactor) => kept?.indexTrees.get(indexName) ?? await this.openIndexTree(indexName, transactor)
      );

      // Give every point-enforceable secondary UNIQUE constraint a backing index tree
      // so probeUniqueConstraint can probe it instead of full-scanning the table per
      // DML row (an O(N) scan per row -> O(log n) point probe). Opened with the declared
      // index trees, BEFORE registerCollections, so the synthesized trees are present in
      // getIndexTrees() when the bridge snapshots this table's collections.
      const uniqueEnforcementIndexes = this.buildUniqueEnforcementIndexes(storedSchema);
      await indexManager.initialize(txnState?.transactor, uniqueEnforcementIndexes);

      // The table's reference tree, opened alongside the index trees and for the same reason
      // (create-on-missing: a table whose rows have never referenced a blob has never committed its
      // header, so "absent" and "empty" are indistinguishable at the block layer). A table with no
      // `blobref` column opens nothing and pays one column pass per initialization.
      const referenceColumns = BlobReferenceMaintainer.columnsOf(storedSchema.columns);
      const referenceTree = referenceColumns.length === 0
        ? undefined
        : kept?.referenceTree ?? await this.openBlobReferenceTree(txnState?.transactor);

      // Publish the rebuilt state in ONE synchronous step, after the last await.
      // doInitialize runs more than once for a table — the upgrade after a
      // provisional pass, and a retry after a failed attempt (see initialize()) — so
      // a rerun that throws part-way must leave the fields it would have replaced
      // exactly as the previous pass left them. Assigning as they were built instead
      // left, for example, an IndexManager that had been constructed but whose trees
      // never opened: `indexMaintenanceState` then reads 'unmaintained', and
      // OptimysticModule.assertIndexMaintained refuses every index-driven plan
      // against the table — at PLAN time, which no amount of re-initialization
      // downstream can rescue — until some non-index query happens to run a
      // successful full pass.
      const replaced = this.collection;
      this.collection = collection;
      this.rowCodec = rowCodec;
      this.indexManager = indexManager;
      this.uniqueEnforcementIndexes = uniqueEnforcementIndexes;
      this.blobReferences = referenceTree === undefined
        ? undefined
        : this.buildBlobReferences(referenceColumns, referenceTree);

      if (readOnly) {
        // Provisional pass: leave the bridge's collection registry untouched (a
        // live session-mode coordinator commits from that map) and defer the
        // change subscription. The next full initialization completes both.
        this.isProvisionallyInitialized = true;
        return;
      }

      // Register the main + index collections with the bridge so a session-mode
      // coordinator shares the very trackers this vtab stages into (see
      // registerCollections). Must happen before any DML so the coordinator
      // captures their pre-stage state at the next applyActions barrier.
      this.registerCollections();
      if (kept) {
        this.forgetUnmaintainedTrees(kept, indexManager);
      }
      this.followForMaterializedViews(replaced, collection);
      // A journaled offline transaction deferred because this table could not be reached is put back
      // now that it can (docs/offline-sync.md §Restore after a restart); scheduled, never awaited here.
      this.txnBridge.getOfflineMode()?.tableReadable(this.qualifiedTable);

      // This is one of two paths on which doInitialize runs TWICE for a table — the
      // upgrade after a provisional pass, and a retry after a failed attempt (see
      // initialize()) — so it replaces `rowCodec`/`indexManager` while a committed scan
      // started off the provisional state may still be iterating. A rerun that FAILS
      // cannot be seen half-applied (the publish above is one synchronous step), and one
      // that SUCCEEDS swaps the fields without reaching a running scan: every scan takes
      // its codec and index manager once, at its start (runQuery), alongside its pinned
      // views — which a catalog-only ADD or DROP COLUMN needs too, since it replaces both
      // under a committed read the same way (republishColumnLayout).
      this.isProvisionallyInitialized = false;
      this.isInitialized = true;
      this.owesRecord = false;

      // Bridge optimystic collection-change notifications to Quereus watch
      // invalidation so reactive consumers wake on commits without polling.
      // Self-isolating: a wiring failure here never blocks initialization.
      await this.ensureChangeSubscription();
    } catch (error) {
      const wrapped = rewrapAsQueryError('Failed to initialize Optimystic table', error);
      this.setErrorMessage(wrapped.message);
      throw wrapped;
    }
  }

  /**
   * The schema of an instance built from the engine's catalog entry that owes the catalog nothing
   * ({@link owesCatalogRecord}): the entry's columns plus the record's indexes
   * ({@link SchemaManager.viewOverRecord}), written nowhere. Undefined when the existing arms apply:
   * the instance owes its record, its declaration carried no columns, or the catalog holds neither
   * a live record nor a gravestone, which leaves the storage-adoption guard and the write.
   *
   * A gravestone says another machine dropped the table, so writing this machine's copy would bring
   * it back. It is read only when no live record was found, so the common path pays no extra read.
   */
  private async viewOfCatalogEntry(
    persisted: StoredTableSchema | undefined,
    transactor?: ITransactor
  ): Promise<StoredTableSchema | undefined> {
    if (!this.declaredColumns || this.owesRecord) {
      return undefined;
    }
    if (!persisted && !(await this.schemaManager.getDroppedSchemaRecord(this.schemaName, this.tableName, transactor))) {
      return undefined;
    }
    return this.viewOverRecord(persisted);
  }

  /** {@link SchemaManager.viewOverRecord} over this instance's own schema. */
  private viewOverRecord(record: StoredTableSchema | undefined): StoredTableSchema {
    return this.schemaManager.viewOverRecord(this.schemaManager.tableSchemaToStored(this.tableSchema), record);
  }

  /**
   * The declaration-time half of the rule "storage must not outlive the catalog
   * record that describes it": a `CREATE TABLE` (or a connect carrying columns) with
   * no live catalog record under its name is adopting whatever already sits at its
   * collection URI, and must be refused when the record that still describes that
   * storage contradicts it. Covers every shape of the problem with one rule — drop
   * then re-create under a different column list, two live tables declared over one
   * URI with no DROP anywhere, a URI reused across unrelated tables.
   *
   * Returns the record's index-tree descriptions (record.indexes ∪ its own
   * orphanedIndexes) for the caller to stash on the new live record as
   * `orphanedIndexes` — readable by addIndex's guard, never merged into `indexes`
   * (a DROP still sheds the catalog's index list; that shedding is what makes the
   * narrower-re-declare escape hatch work). Undefined when nothing describes the
   * storage or the record lists no indexes.
   *
   * HONEST LIMITS, not to be overclaimed: both lookups read the catalog, so a cohort
   * that silently answers "nothing" for the catalog while the data collection reads
   * fine leaves this guard blind — the same residual SchemaManager.getSchema
   * documents at length. And the guard compares against the RECORD, not the rows: a
   * record that has diverged from the rows it describes makes the answer wrong in
   * whichever direction the record is wrong. (Sampling rows instead cannot work: a
   * legitimately-supported re-declare that adds a column produces rows of mixed
   * shape, so "this row lacks a declared column" cannot distinguish supported from
   * corrupting.) The guard closes the local, reproducible corruption and invents no
   * certainty beyond that.
   */
  private async guardStorageAdoption(
    candidate: StoredTableSchema,
    collection: Tree<string, any>,
    transactor?: ITransactor
  ): Promise<PersistedIndexSchema[] | undefined> {
    // The record that still describes the storage this declaration adopts: the
    // gravestone under this table's own schema and name (DROP TABLE writes one — see
    // SchemaManager.deleteSchema), else any catalog record — live or gravestone —
    // declared over the same collection URI.
    const record = await this.schemaManager.getDroppedSchemaRecord(this.schemaName, this.tableName, transactor)
      ?? await this.schemaManager.findRecordForUri(this.options.collectionUri, transactor);
    // "No record" also covers the bare tombstones written by builds before
    // gravestones existed: a database dropped before this landed sails through
    // exactly as it used to. That degradation is intended — not a hole.
    if (!record) {
      return undefined;
    }

    // What the record says may still sit at `<uri>/index/<name>`. Collected BEFORE
    // the emptiness early-return below: each index tree is probed for emptiness
    // individually at CREATE INDEX time (an empty leftover tree adopts harmlessly),
    // so the descriptions must survive even when the main collection is empty today.
    const described = mergeIndexLists(record.indexes, record.orphanedIndexes ?? []);
    const orphanedIndexes = described.length > 0 ? described : undefined;

    // An EMPTY data collection cannot mangle anything — a table created, never
    // written, then dropped re-declares freely under any shape. Probed through the
    // collection the caller passes in, not `this.collection`: this guard runs mid-
    // initialization, before the pass publishes the fields it rebuilt.
    if (await this.hasNoRowsToBackfill(collection)) {
      return orphanedIndexes;
    }

    const held = record.droppedAt ? 'a dropped table' : `live table '${record.name}'`;

    // Clause (a): a declared column the record does not have. The surviving rows
    // carry no value for it, so decoding would invent NULL — including where this
    // declaration says NOT NULL.
    const recordColumns = new Map(record.columns.map(col => [col.name.toLowerCase(), col]));
    const invented = candidate.columns.filter(col => !recordColumns.has(col.name.toLowerCase()));
    if (invented.length > 0) {
      const columnWord = invented.length === 1 ? 'column' : 'columns';
      const names = invented.map(col => `'${col.name}'`).join(', ');
      throw new Error(
        `Cannot create table '${candidate.name}' over '${this.options.collectionUri}': that collection ` +
        `still holds rows from ${held} declared as ${describeColumnList(record.columns)}, and this ` +
        `declaration adds ${columnWord} ${names}, which those rows cannot supply. Use a different ` +
        `collection URI, or re-declare the columns the stored rows were written under.`
      );
    }

    // Clause (a2): a column the record HAS, re-declared under a different affinity.
    // A row is stored as a name-keyed JSON object with no type tag, so affinity is
    // the only thing that says what a stored value MEANS on the way out: RowCodec
    // base64-decodes a stored string into bytes for a BLOB-affinity column and
    // returns it verbatim for any other, so `a text` re-declared as `a blob` (or the
    // reverse) hands back a value that is neither what was written nor an error.
    // Same failure the clauses around it exist to stop — silently serving rows the
    // declaration cannot account for — so it is refused the same way.
    const retyped = candidate.columns.filter(col => {
      const stored = recordColumns.get(col.name.toLowerCase());
      return stored !== undefined && stored.affinity !== col.affinity;
    });
    if (retyped.length > 0) {
      const columnWord = retyped.length === 1 ? 'column' : 'columns';
      const changes = retyped.map(col => {
        const stored = recordColumns.get(col.name.toLowerCase())!;
        return `'${col.name}' as ${col.affinity} where the stored rows were written as ${stored.affinity}`;
      }).join(', ');
      throw new Error(
        `Cannot create table '${candidate.name}' over '${this.options.collectionUri}': that collection ` +
        `still holds rows from ${held}, and this declaration re-types ${columnWord} ${changes} — ` +
        `stored values are untagged, so they would be decoded as something other than what was ` +
        `written. Use a different collection URI, or re-declare the column types the stored rows ` +
        `were written under.`
      );
    }

    // Clause (b): a declared primary key that differs from the record's — column
    // names, order and direction. Every surviving row sits under a tree key computed
    // from the OLD primary key, so this declaration would never compute a key that
    // reaches them: point lookups miss, and the first re-write of such a row
    // relocates it.
    const declaredKey = describePrimaryKey(candidate);
    const recordKey = describePrimaryKey(record);
    if (declaredKey.toLowerCase() !== recordKey.toLowerCase()) {
      throw new Error(
        `Cannot create table '${candidate.name}' over '${this.options.collectionUri}': that collection ` +
        `still holds rows from ${held} keyed on ${recordKey}, and this declaration keys on ` +
        `${declaredKey} — rows written under the old key can never be reached through the new one. ` +
        `Use a different collection URI, or re-declare the primary key the stored rows were written under.`
      );
    }

    // Deliberately ALLOWED past this point:
    //  - a declaration that DROPS a column the record had: every declared column is
    //    still backed by real stored values, nothing is invented — and this is the
    //    documented way out of "cannot re-declare without column X: persisted index
    //    Y covers it" (README § Limitations);
    //  - an identical re-declare: declaring the same shape over the same URI is how
    //    a node states its view of a table, so the dropped rows come back (the
    //    README warns about this);
    //  - a live record under this table's OWN name never reaches this guard at all —
    //    that path goes through mergeWithPersisted, which already validates it.
    return orphanedIndexes;
  }

  /**
   * Subscribe (once) to optimystic collection-change notifications for this
   * table's collection and translate each into a coarse, whole-table Quereus
   * watch invalidation. Idempotent across repeated initialize()/connect();
   * failures are logged and swallowed so a missing/unsupported notifier never
   * blocks the table.
   *
   * Scope decisions:
   *   - Only the MAIN-table collection is subscribed to LOCALLY. Index sub-collections
   *     (`<uri>/index/<name>`) mutate under the same actionId but carry their
   *     own collection id; whole-table invalidation re-queries them anyway. The
   *     re-query reads the indexes too, so the storage layer holds the table's
   *     event on a node until every other collection of the same action that is
   *     pending there has landed (`StorageRepo.emitCollectionChanges`); a wake
   *     therefore sees the table and its indexes together, possibly later than the
   *     table's own commit applied.
   *   - The plugin-global schema tree (`tree://optimystic/schema`) is skipped —
   *     schema writes are not data-watch events.
   *
   * A table tagged `"optimystic.network_watch" = true` also gets network watches,
   * which hear commits made on any machine rather than only those this node's
   * storage applies — one per collection of the table ({@link wantedNetworkWatches}),
   * since the network notification for the table's own commit is never held and so can
   * arrive before an index's commit has applied anywhere. They are not awaited — a watch
   * does its network work in the background — and a failure to open one is logged and
   * leaves the local subscription working. Opening them here, before any statement reads
   * the table, is what the watch service asks of its callers: a commit the first read
   * missed still wakes the watchers.
   */
  private async ensureChangeSubscription(): Promise<void> {
    if (this.options.collectionUri === 'tree://optimystic/schema') {
      return;
    }
    // Outside the subscribe-once guard below, because a SECOND doInitialize — the upgrade after a
    // provisional pass, a retry after a failure, adoptCatalogEntry taking a description another
    // machine changed — leaves the subscription alone but may have opened index trees this table
    // is not yet watching. Runs after registerCollections and forgetUnmaintainedTrees have settled
    // the registry, which the existing order gives: this is the last step of doInitialize.
    this.networkWatchArmed = true;
    this.reconcileNetworkWatch();
    if (this.changeSubscribed) {
      return;
    }
    // Set the guard before awaiting so a concurrent initialize() cannot
    // double-subscribe; reset it on failure to allow a later retry.
    this.changeSubscribed = true;
    try {
      const collectionId = this.collectionFactory.getCollectionId(this.options);
      this.changeUnsubscribe = await this.collectionFactory.subscribeToCollectionChanges(
        this.options,
        collectionId,
        () => this.handleCollectionChange()
      );
    } catch (error) {
      this.changeSubscribed = false;
      log(
        `WARN: failed to subscribe '${this.tableName}' to collection changes: ` +
        `${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Translate a collection change — a local commit event, or a network watch's
   * wake — into a coarse whole-table Quereus watch invalidation, and a hint to the
   * materialized-view follower, which pulls the table to learn whether the commit
   * was another writer's. Errors are
   * isolated and logged — a watch-dispatch failure must not propagate into the
   * synchronous storage commit callback that invoked this listener (the
   * StorageRepo already isolates throwing listeners; this is a second line of
   * defence and, critically, prevents an unhandled rejection from the async
   * notifyExternalChange).
   */
  private handleCollectionChange(): void {
    announceExternalChange(this.db, this.qualifiedTable, 'hint', this.txnBridge.getMaterializedViewFollower(), (error: unknown) => {
      log(
        `WARN: notifyExternalChange failed for '${this.tableName}': ` +
        `${error instanceof Error ? error.message : String(error)}`
      );
    });
  }

  /**
   * Register this table with the materialized-view follower, which rebuilds the views reading it when
   * rows reach it from another writer ({@link pullEveryTree} is what it pulls with). On every full
   * initialization; a later one replaces the registration. When it replaces a handle an earlier pass
   * published (the upgrade after a provisional pass) at another revision, rows may have arrived that no
   * refresh walked, so the table is reported changed. The two revisions are of one collection, so they
   * compare; a lineage change between them reads as different too, which is the right answer.
   */
  private followForMaterializedViews(replaced: Tree<string, any> | undefined, collection: Tree<string, any>): void {
    const follower = this.txnBridge.getMaterializedViewFollower();
    if (follower === undefined || this.options.collectionUri === 'tree://optimystic/schema') return;
    follower.followTable(this.qualifiedTable, {
      pull: () => this.pullEveryTree(),
      toldOfRemoteCommits: () => this.options.transactor !== 'network' || this.networkWatchTagged,
    });
    if (replaced !== undefined && replaced !== collection
      && replaced.getCollection().committedRevision() !== collection.getCollection().committedRevision()) {
      follower.noteExternalChange(this.qualifiedTable, 'changed');
    }
  }

  /** Bring the table's main tree and every index tree up to date with the network, as a live read does
   * ({@link refreshLive}), so offline mode's degraded reads apply. */
  private async pullEveryTree(): Promise<void> {
    if (this.collection !== undefined) await this.refreshLive(this.collection);
    for (const tree of this.indexManager?.getIndexTrees() ?? []) {
      await this.refreshLive(tree);
    }
  }

  /**
   * Release what this instance registered beyond its own fields, for a table that is gone from this
   * machine: on DROP TABLE, on a refused CREATE, and when the catalog shows another machine dropped
   * it ({@link OptimysticModule.followCatalog}). The change subscription and the network watches, the
   * materialized-view follower's registration, the bridge's naming of the table in commit reports,
   * and its offline policy. Nothing in storage or the catalog is touched, and the collections stay
   * registered with the bridge, as a DROP has always left them. Idempotent.
   */
  releaseRegistrations(): void {
    this.teardownChangeSubscription();
    this.forgetInCommitReports();
    this.withdrawOfflinePolicy();
  }

  /**
   * Take `entry`, the engine's catalog entry rebuilt from the catalog's record after another machine
   * changed the table's description ({@link OptimysticModule.followCatalog}), as this instance's
   * description. The next touch re-runs {@link doInitialize}, which views the record (the instance
   * owes nothing) and rebuilds the row codec and index maintenance from it, the indexes another
   * machine created included, whose trees that machine has populated.
   *
   * Re-initialized in place rather than replaced by a new instance, as a failed `apply schema`
   * re-initializes one ({@link oweCatalogRecord}): the change subscription, the network watches,
   * materialized-view registration (with any signal it holds), offline policy and commit-report
   * naming stay as they are, and the tag-derived state follows through {@link followSchemaTags} when
   * the module announces the new entry. The open collection handles are reused too
   * ({@link handlesToKeep}) — the reference tree with the main tree and the index trees: a
   * transaction the offline queue holds is sealed into them, so a re-initialization that opened a
   * fresh handle would leave the queued entry staged into a tree nothing commits.
   */
  adoptCatalogEntry(entry: TableSchema): void {
    if (this.collection && this.indexManager) {
      const manager = this.indexManager;
      const indexTrees = new Map<string, Tree<string, IndexEntry>>();
      for (const { name } of manager.getAllMaintainedIndexes()) {
        const tree = manager.getIndexTree(name);
        if (tree) indexTrees.set(name, tree);
      }
      this.handlesToKeep = { collection: this.collection, indexTrees, referenceTree: this.blobReferences?.tree };
    }
    this.tableSchema = entry;
    this.isInitialized = false;
    this.isProvisionallyInitialized = false;
  }

  /**
   * After a re-initialization that reused `kept`: the index trees the new description no longer
   * maintains (an index another machine dropped) leave the transaction bridge, as a `DROP INDEX`
   * through this instance takes them out ({@link removeIndex}), and the handles are no longer kept.
   *
   * A kept reference tree leaves too when the adopted description has no `blobref` column. That is
   * unreachable today — the two re-declare refusals and the drop-column blocker keep a table from
   * losing such a column — and is cheap insurance against a future arm that can.
   */
  private forgetUnmaintainedTrees(kept: KeptHandles, manager: IndexManager): void {
    for (const [name, tree] of kept.indexTrees) {
      if (manager.getIndexTree(name) !== tree) {
        this.txnBridge.forgetTree(tree);
      }
    }
    if (kept.referenceTree !== undefined && this.blobReferences?.tree !== kept.referenceTree) {
      this.txnBridge.forgetTree(kept.referenceTree.tree);
    }
    this.handlesToKeep = undefined;
    // A collection out of the registry is a collection out of the watched set (see registerTree).
    this.reconcileNetworkWatch();
  }

  /**
   * Tear down the collection-change subscription, every open network watch and the materialized-view
   * follower's registration (idempotent). Part of {@link releaseRegistrations}. Disarming before the
   * reconcile is what empties the watch map: a leftover entry would be a watch that keeps renewing
   * and keeps invalidating a table that is gone.
   *
   * Deliberately NOT called from disconnect(): in this vtab, disconnect() is a
   * per-statement no-op that intentionally keeps the table initialized across
   * statements (see disconnect()). Unsubscribing there would silently kill
   * reactivity after the first scan. The storage listener therefore lives for
   * the table's lifetime and is released on destroy.
   */
  private teardownChangeSubscription(): void {
    if (this.changeUnsubscribe) {
      try {
        this.changeUnsubscribe();
      } catch (error) {
        log(
          `WARN: error tearing down change subscription for '${this.tableName}': ` +
          `${error instanceof Error ? error.message : String(error)}`
        );
      }
      this.changeUnsubscribe = undefined;
    }
    this.changeSubscribed = false;
    this.networkWatchArmed = false;
    this.reconcileNetworkWatch();
    this.txnBridge.getMaterializedViewFollower()?.unfollowTable(this.qualifiedTable);
  }

  /**
   * The module's hook for a `table_modified` of this table. Quereus applies a tag
   * change (`alter … set|add|drop tags` on the table, a column, a named constraint or
   * an index, and the same statements `apply schema` emits for a tag-only change) to
   * its own catalog without calling the module, so this is how the table learns of it.
   * The new schema's tags are copied onto this instance's own `tableSchema` — only the
   * tags, since `tableSchema` differs from the engine's object on purpose (UNIQUE
   * constraints folded in from the record, indexes withheld after a failed batch
   * commit) — so a re-initialize that rewrites the record from `tableSchema` writes the
   * new tags rather than the old ones. Then the network watches are started or stopped to
   * match, and the offline policy is published again — a transaction already queued keeps the
   * acknowledgement it got. Idempotent. A table not yet initialized only records the tags; its
   * initialization opens the watches. Saving the tags to the catalog record is the
   * module's job, not this instance's: a hydrated table may have no instance at all.
   */
  followSchemaTags(schema: TableSchema): void {
    const before = this.tableSchema;
    this.tableSchema = withTagsOf(this.tableSchema, schema);
    this.networkWatchTagged = wantsNetworkWatch(this.tableSchema.tags);
    this.reconcileNetworkWatch();
    this.offlinePolicy = this.readOfflinePolicy(this.tableSchema.tags);
    this.publishOfflinePolicy();
    this.logUnrecognisedLaneTags(this.tableSchema);
    this.reportLaneDeclarationChange(before);
  }

  /** The policy `tags` choose ({@link offlinePolicyTag}), logging once per table a value that names
   * none. */
  private readOfflinePolicy(tags: Readonly<Record<string, SqlValue>> | undefined): OfflineTablePolicy {
    const { policy, recognised } = offlinePolicyTag(tags);
    if (!recognised && !this.unknownOfflinePolicyLogged) {
      this.unknownOfflinePolicyLogged = true;
      log('offline:unknown-policy-tag table=%s value=%o: %s takes \'queue\' or \'network\'; read as \'queue\'',
        this.tableName, tags?.[OFFLINE_POLICY_TAG], OFFLINE_POLICY_TAG);
    }
    return policy;
  }

  /**
   * Log, once per table for the profile and once per column for the merge, a lane-bearing tag value
   * that names nothing (`profileTag`, `mergeTag` in optimystic-adapter/lane.ts). The value is read as
   * absent, fail safe: the table stays `strong`, the column declares no merge. Never a throw, since
   * Quereus has already applied the tag to its own catalog when the module hears of it.
   */
  private logUnrecognisedLaneTags(schema: TableSchema): void {
    if (!profileTag(schema.tags).recognised && !this.unknownProfileLogged) {
      this.unknownProfileLogged = true;
      log('optimystic:profile-tag-ignored table=%s value=%o: %s takes \'strong\' or \'replay-permitted\'; read as \'strong\'',
        this.tableName, schema.tags?.[PROFILE_TAG], PROFILE_TAG);
    }
    for (const column of schema.columns) {
      if (mergeTag(column.tags).recognised || this.unknownMergeLogged.has(column.name)) continue;
      this.unknownMergeLogged.add(column.name);
      log('optimystic:merge-tag-ignored table=%s column=%s value=%o: %s takes \'last-writer-wins\'; read as no merge',
        this.tableName, column.name, column.tags?.[MERGE_TAG], MERGE_TAG);
    }
  }

  /**
   * A tag change that moves the table's profile or a column's merge (`laneDeclarationChanged` in
   * optimystic-adapter/lane.ts) while transactions queued for the table have not reached the network:
   * each keeps the lane it was classified with, which was true of its statements when the application
   * made them and is journaled with it (docs/transactions.md §Which lane a transaction takes), so this
   * only names them. The change cannot be refused — Quereus applies a tag change to its own catalog
   * before the module hears of it — and no hazard follows while nothing admits by lane: the replay
   * stage reads an entry's lane under the table's profile at merge time, and a `strong` table never
   * merges whatever an entry says. The next transaction is classified under the new declarations.
   */
  private reportLaneDeclarationChange(before: TableSchema): void {
    if (!laneDeclarationChanged(before, this.tableSchema)) return;
    const queued = this.txnBridge.getOfflineMode()?.queuedTransactionsOf(this.qualifiedTable) ?? [];
    if (queued.length === 0) return;
    log('offline:profile-changed-with-entries-queued table=%s transactions=%o: each keeps the lane it was classified with',
      qualifiedTableName(this.qualifiedTable), queued);
  }

  /** Tell the offline-mode controller this table's policy, which decides the acknowledgement of a
   * transaction that writes it and whether a live read may be served locally, and the reachability
   * gate of its transactor, which the queue and those reads ask; a bridge built bare has no
   * controller to tell. */
  private publishOfflinePolicy(): void {
    this.txnBridge.getOfflineMode()?.setTablePolicy(
      this.qualifiedTable, this.offlinePolicy, this.collectionFactory.getCohortReachability(this.options), this.outlookSource);
  }

  /**
   * Which of this table's trees `collectionId` is (docs/offline-sync.md §Judging each guard): the main
   * tree, an index tree that enforces a UNIQUE constraint, or another index tree; `undefined` for none
   * of them, or before the table is initialized. Read from the live schema, codec and indexes, so a
   * tag changed, or an index created or dropped, since the table published this needs no
   * re-publication.
   */
  private describeCollection(collectionId: CollectionId): TableCollectionDescription | undefined {
    const rowCodec = this.rowCodec;
    if (!this.collection || !rowCodec) return undefined;
    const table = qualifiedTableName(this.qualifiedTable);
    if (this.collection.getCollection().id === collectionId) return this.describeMainTree(table, rowCodec);
    const unique = this.describeUniqueIndex(collectionId, table, rowCodec);
    if (unique) return unique;
    const indexed = this.indexManager?.getIndexTrees().some(tree => tree.getCollection().id === collectionId) ?? false;
    // The reference tree answers as this table's, so a collection of it is named by its table
    // rather than reading `unknown`. Honestly: the outlook never reads the description for these
    // elements, because `CollectionJudge.element` in `./optimystic-adapter/commit-outlook.ts`
    // returns before judging any element with no guard. It is for a restored entry's reported
    // description, nothing more.
    const references = this.blobReferences?.tree.tree.getCollection().id === collectionId;
    return indexed || references ? { kind: 'index', table } : undefined;
  }

  private describeMainTree(table: string, rowCodec: RowCodec): MainTreeDescription {
    const columns = this.tableSchema.columns;
    return {
      kind: 'main',
      table,
      freshKey: this.tableSchema.primaryKeyDefinition.some(pk => freshTagged(columns[pk.index])),
      singleWriter: singleWriterTagged(this.tableSchema),
      decodeKey: key => {
        // decodePrimaryKey answers one value per key column whatever it is given; a key with another
        // number of framed elements is not one of this table's.
        const values = rowCodec.decodePrimaryKey(key);
        return splitKeyTuple(key).length === values.length ? values : undefined;
      },
    };
  }

  /** The UNIQUE constraint whose enforcing index tree ({@link resolveEnforcingIndex}) is
   * `collectionId` — the trees {@link guardedUniqueIndexes} guards — described for the outlook. */
  private describeUniqueIndex(collectionId: CollectionId, table: string, rowCodec: RowCodec): UniqueIndexDescription | undefined {
    for (const uc of this.tableSchema.uniqueConstraints ?? []) {
      if (uc.predicate !== undefined || uc.columns.length === 0) continue;
      if (this.resolveEnforcingIndex(uc)?.tree.getCollection().id !== collectionId) continue;
      const affinities = uc.columns.map(ci => rowCodec.getSchema().columns[ci]?.affinity);
      return {
        kind: 'unique-index',
        table,
        columns: uc.columns.map(ci => this.tableSchema.columns[ci]?.name ?? `col${ci}`),
        freshValue: uc.columns.some(ci => freshTagged(this.tableSchema.columns[ci])),
        decodeValue: indexKey => {
          const values = decodeIndexKey(indexKey, affinities);
          return values.length === uc.columns.length ? values : undefined;
        },
      };
    }
    return undefined;
  }

  /** This table's main tree as a key encoder for the outlook's dependency rule
   * (`TableOutlookSource.mainTree`); `undefined` before the table is initialized. Read from the live
   * codec and schema at call time, as {@link describeCollection} is. */
  private mainTreeKeys(): MainTreeKeys | undefined {
    const collection = this.collection;
    const rowCodec = this.rowCodec;
    if (!collection || !rowCodec) return undefined;
    return {
      collectionId: collection.getCollection().id,
      rowKey: (key, values) => this.rowKeyOf(rowCodec, key, values),
    };
  }

  /**
   * The main-tree key of the row a read pinned by `key` = `values`, built exactly as a point lookup
   * builds its seek key ({@link executePointLookup}: the values reordered into primary-key order,
   * then `createPrimaryKey` over `asPrimaryKeyTuple`), so it matches the key the row was staged
   * under. `undefined` when `key` is not this table's primary key — compared lowercased, since Quereus
   * lowercases the names it reads, in any order — or when the codec refuses a value.
   */
  private rowKeyOf(rowCodec: RowCodec, key: readonly string[], values: readonly SqlValue[]): string | undefined {
    const primaryKey = this.tableSchema.primaryKeyDefinition;
    if (key.length !== primaryKey.length || values.length !== key.length) return undefined;
    const lowered = key.map(column => column.toLowerCase());
    const ordered: SqlValue[] = [];
    for (const column of primaryKey) {
      const at = lowered.indexOf((this.tableSchema.columns[column.index]?.name ?? '').toLowerCase());
      if (at < 0) return undefined;
      ordered.push(values[at] ?? null);
    }
    try {
      return rowCodec.createPrimaryKey(rowCodec.asPrimaryKeyTuple(ordered));
    } catch (error) {
      log('outlook:row-key-unencodable table=%s key=%o: %o', this.tableName, key, error);
      return undefined;
    }
  }

  /** Withdraw this table's offline policy from the controller. Part of {@link releaseRegistrations}. */
  private withdrawOfflinePolicy(): void {
    this.txnBridge.getOfflineMode()?.withdrawTablePolicy(this.qualifiedTable);
  }

  /**
   * Queue one step bringing the open network watches in line with the tags, the table's lifetime and
   * the collections it currently registers. Called from every path that changes one of those three:
   * {@link ensureChangeSubscription}, {@link teardownChangeSubscription}, {@link followSchemaTags},
   * {@link registerTree}, and each `forgetTree` of one of this table's trees.
   *
   * Coalesced: a step already queued and not yet started absorbs further requests, so the burst of
   * {@link registerTree} calls one initialization makes costs one or two reconciles rather than one
   * per index. Sound because a step reads the wanted set when it RUNS, not when it was queued.
   *
   * The chain is kept settled: a step that threw anyway — {@link applyNetworkWatch} catches each
   * open and each close, so only the wanted-set read or the trace could — would otherwise leave
   * `networkWatchSteps` rejected, and every later `.then` would skip its step, so the table would
   * never reconcile its watches again (and the rejection would surface unhandled, nothing awaits
   * this chain).
   */
  private reconcileNetworkWatch(): void {
    if (this.networkWatchStepQueued) {
      return;
    }
    this.networkWatchStepQueued = true;
    this.networkWatchSteps = this.networkWatchSteps
      .then(() => {
        this.networkWatchStepQueued = false;
        return this.applyNetworkWatch();
      })
      .catch(error => {
        log(
          `WARN: a network-watch reconcile step for '${this.tableName}' failed: ` +
          `${error instanceof Error ? error.message : String(error)}`
        );
      });
  }

  /**
   * The collections a network watch is wanted on: the table's own, unioned with every collection this
   * instance has registered with the transaction bridge under this table's name — the main tree, each
   * declared index tree, each synthesized unique-enforcement tree, and the blob reference tree.
   *
   * The table's own id is included explicitly so this can never LOSE the watch the table has had since
   * the feature shipped, whatever the registry holds (a table whose initialization failed before
   * `registerCollections`, say). The rest comes from the registry rather than from
   * `indexManager.getIndexTrees()` and `blobReferences` because {@link registerTree} and
   * `txnBridge.forgetTree` are already the one funnel every path goes through, so there is no second
   * list to keep in step and a table that grows a new kind of child collection is watched without
   * anyone remembering to add it here.
   *
   * Two kinds of collection in the set are never read by a watcher's re-query: a unique-enforcement
   * tree is consulted only while staging a write, and the blob reference tree is write-side
   * bookkeeping (reading a blob's bytes goes through the blob service by id). Watching them anyway is
   * deliberate — each costs one registration and one extra whole-table invalidation per write that
   * touches it, which is cheaper than a narrower rule that has to be re-derived every time the table's
   * shape changes.
   *
   * NOTE: a tagged table now holds one cohort registration and one watched tail per collection instead
   * of one per table, so on a machine that stores none of them the per-tick request fan-out
   * (`docs/reactivity.md` §The node's watch service, *What a tick costs*) grows with the table's
   * collection count — unmeasured, and structural rather than observed. If that ever shows up, add a
   * tag value that watches only the table's own collection, accepting the index gap this closes back.
   */
  private wantedNetworkWatches(): Set<CollectionId> {
    return new Set<CollectionId>([
      this.collectionFactory.getCollectionId(this.options),
      ...this.txnBridge.collectionsOf(this.qualifiedTable),
    ]);
  }

  /**
   * One reconcile step: open every wanted collection not already open and close every open collection
   * no longer wanted. When the table is not armed or not tagged nothing is wanted, so every entry
   * closes — which is what {@link teardownChangeSubscription} and a tag flipped off rely on, and why
   * this iterates the map rather than special-casing the table's own handle.
   */
  private async applyNetworkWatch(): Promise<void> {
    const wanted = this.networkWatchArmed && this.networkWatchTagged
      ? this.wantedNetworkWatches()
      : new Set<CollectionId>();
    const opened: CollectionId[] = [];
    const closed: CollectionId[] = [];
    for (const collectionId of wanted) {
      if (this.networkWatchCloses.has(collectionId)) continue;
      if (await this.openNetworkWatch(collectionId)) {
        opened.push(collectionId);
      }
    }
    for (const [collectionId, close] of [...this.networkWatchCloses]) {
      if (wanted.has(collectionId)) continue;
      this.networkWatchCloses.delete(collectionId);
      closed.push(collectionId);
      try {
        await close();
      } catch (error) {
        log(
          `WARN: failed to close the network watch on '${collectionId}' for '${this.tableName}': ` +
          `${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (opened.length > 0 || closed.length > 0) {
      log('watch:network-set table=%s opened=%o closed=%o', this.tableName, opened, closed);
    }
  }

  /**
   * Open one collection's network watch, recording its close. Returns whether a watch was opened — a
   * node with no cohort-topic watch service opens none (and is reported once per table, not once per
   * collection: there every collection resolves `undefined`, and the warning must not be multiplied by
   * the index count), and a failure is logged and left out of the map.
   *
   * Each collection is opened and caught on its own so one failure cannot cost the others. In practice
   * a failure is all-or-nothing — `watchCollectionOverNetwork` only rejects if the transactor cannot be
   * built, since `ReactivityCollectionWatch.watch` itself never fails for network reasons.
   *
   * NOTE: nothing retries a failed collection on its own; the next reconcile does, which happens when
   * the collection set or the tag next changes. That is how the single watch has always behaved.
   */
  private async openNetworkWatch(collectionId: CollectionId): Promise<boolean> {
    try {
      const close = await this.collectionFactory.watchCollectionOverNetwork(
        this.options,
        collectionId,
        () => this.handleCollectionChange()
      );
      if (close) {
        this.networkWatchCloses.set(collectionId, close);
        return true;
      }
      if (!this.networkWatchUnavailableLogged) {
        this.networkWatchUnavailableLogged = true;
        log(
          `WARN: '${this.tableName}' is tagged ${NETWORK_WATCH_TAG} but transactor '${this.options.transactor}' ` +
          `has no cohort-topic watch service (a 'network' transactor over a node built with cohort_topic ` +
          `enabled); only commits this node stores will wake its watchers`
        );
      }
    } catch (error) {
      log(
        `WARN: failed to open the network watch on '${collectionId}' for '${this.tableName}': ` +
        `${error instanceof Error ? error.message : String(error)}`
      );
    }
    return false;
  }

  /**
   * Disconnects from this virtual table connection instance
   * Note: We don't reset isInitialized or collection here because the table
   * should remain initialized across multiple statements/connections. For the
   * same reason we do NOT release the collection-change subscription here — it
   * is owned for the table's lifetime and torn down in destroy() (see
   * teardownChangeSubscription).
   */
  async disconnect(): Promise<void> {
    // Don't reset state - the table should remain initialized
  }

  /**
   * Ensures a connection is established and registered with the database
   * This is called automatically on first table access, but can also be called
   * explicitly to register the connection early (e.g., for transaction support)
   */
  async ensureConnectionRegistered(): Promise<OptimysticVirtualTableConnection> {
    if (!this.connection) {
      // Check if there's already an active connection for this table in the database.
      // registerConnection / getConnectionsForTable are declared on Quereus's
      // DatabaseInternal interface (the documented extension-point for custom
      // vtabs with transaction support), not the public Database type — cast once.
      const db = this.db as DatabaseInternal;
      const existingConnections = db.getConnectionsForTable(this.tableName);
      if (existingConnections.length > 0 && existingConnections[0] instanceof OptimysticVirtualTableConnection) {
        this.connection = existingConnections[0] as OptimysticVirtualTableConnection;
      } else {
        // Create a new connection and register it with the database
        this.connection = new OptimysticVirtualTableConnection(this.tableName, this.txnBridge, this.options);
        await db.registerConnection(this.connection);
      }
    }
    return this.connection;
  }

  /**
   * Creates a new VirtualTableConnection for transaction support
   */
  createConnection(): VirtualTableConnection {
    return new OptimysticVirtualTableConnection(this.tableName, this.txnBridge, this.options);
  }

  /**
   * Gets the current connection if this table maintains one internally
   */
  getConnection(): VirtualTableConnection | undefined {
    return this.connection;
  }

  /**
   * Opens a direct data stream for this virtual table based on filter criteria.
   * Reads the LIVE collection — sees rows committed by prior transactions plus any
   * staged by THIS transaction (the tracker merges staged inserts over committed
   * data).
   */
  async* query(filterInfo: FilterInfo): AsyncIterable<Row> {
    yield* this.runQuery(filterInfo, false);
  }

  /**
   * Opens a direct data stream that reads the COMMITTED (pre-transaction) snapshot,
   * excluding any rows the in-flight transaction has staged. This honours Quereus's
   * `_readCommitted` connect flag — the contract a `committed.<Table>` reference in a
   * deferred CHECK relies on (e.g. `FormationUsage.Monotonic`'s
   * `max(UseNumber) from committed.FormationUsage`, which must NOT count the row being
   * inserted). Mirrors the in-memory vtab's committed-snapshot connection.
   *
   * Invoked via the per-scan {@link OptimysticCommittedTable} wrapper returned from
   * {@link OptimysticModule.connect} so the committed view never mutates the shared,
   * cached table instance — a concurrent live scan of the same table during deferred
   * -constraint drain must keep seeing the live view. The committed path never
   * registers a connection (see {@link runQuery}): a `_readCommitted` read must not
   * mutate the engine's connection registry or join the writer's transaction.
   */
  async* queryCommitted(filterInfo: FilterInfo): AsyncIterable<Row> {
    yield* this.runQuery(filterInfo, true);
  }

  /**
   * Shared query dispatch for live and committed reads. The access-strategy parse is
   * identical for both; only the read SOURCE differs — `committed` routes each read
   * shape (full scan, point lookup, index seek) to a pre-transaction view of the
   * relevant tree (see {@link committedTreeView}).
   *
   * The committed arm builds EVERY view the scan will use — the main tree plus the
   * index tree, when the parsed plan drives one — in ONE synchronous block, so both
   * pin the same committed moment. Building them across an await boundary let a
   * commit land in between: the main view pinned one revision and the index view
   * another, so an index-driven plan and a full scan of the same nominal snapshot
   * could disagree — which the committed-snapshot contract forbids (see upstream
   * module-authoring.md § Committed-Snapshot Reads).
   */
  private async* runQuery(filterInfo: FilterInfo, committed: boolean): AsyncIterable<Row> {
    if (committed) {
      // Refuse to answer from a known-degraded state: after a partial commit some
      // trees are durably committed and others are not, so NO single tree set is a
      // coherent commit boundary. Upstream requires throwing from the first pull
      // rather than answering. Live reads are unaffected — they honestly mirror
      // whatever the trees hold.
      const degradedReason = this.txnBridge.getDegradedReason();
      if (degradedReason !== undefined) {
        throw new QuereusError(
          `Committed read refused: storage is in a partially-committed state and no ` +
          `coherent committed snapshot exists until the next successful commit or ` +
          `rollback. ${degradedReason}`,
          StatusCode.ERROR,
        );
      }
      // Deliberately NO ensureConnectionRegistered() here: a `_readCommitted` read
      // must not mutate the engine's connection registry — a first-touch committed
      // read running outside the exec mutex would otherwise register the writer's
      // connection mid-transaction. Initialization goes through the committed-read
      // entry point for the same reason (no joining the writer's transaction).
      await this.initializeForCommittedRead();
    } else {
      // Live reads join the writer's transaction; make sure the connection exists.
      await this.ensureConnectionRegistered();
      if (!this.isInitialized) {
        await this.initialize();
      }
    }

    if (!this.collection || !this.rowCodec || !this.indexManager) {
      throw new Error('Table not initialized');
    }
    // The codec and index descriptors this scan decodes and seeks with, taken once: a catalog-only
    // ADD or DROP COLUMN replaces both on the instance (republishColumnLayout), and a committed
    // read runs outside the engine's exec lock, so one can land while this scan is iterating.
    const rowCodec = this.rowCodec;
    const indexManager = this.indexManager;

    try {
      // Parse the access strategy FIRST (all synchronous), so the committed arm
      // below can resolve every tree this scan reads before building any view.
      // Quereus uses idxStr like 'idx=_primary_(0);plan=2' for equality seeks
      // or 'idx=idx_category(0);plan=2' for secondary index seeks.
      const planType = this.parsePlanType(filterInfo.idxStr);
      const indexName = this.parseIndexName(filterInfo.idxStr);
      const seeks = seekTuplesOf(filterInfo, planType);

      // Determine if this is a secondary index (not primary key)
      const isSecondaryIndex = indexName != null && indexName !== '_primary_';

      // The secondary index this scan reads through, if any: a modern index seek
      // (idx=<name> with args — an equality seek or multi-seek, or a range seek whose args
      // are its bounds, plan=3 and plan=7), an ordered walk of the whole index
      // (idx=<name>;plan=0 with no args, which the engine emits for a plan that named the
      // index through `orderingIndexName` alone — without this arm it would fall through to a
      // table scan and the promised order would be lost without a word), or a legacy index
      // scan (idxNum >= 10, idxStr is the bare index name). Mirrors the dispatch order below —
      // the legacy arm applies only when no modern plan matched first.
      let scanIndexName: string | undefined;
      if (isSecondaryIndex && (filterInfo.args.length > 0 || planType === INDEX_WALK_PLAN)) {
        scanIndexName = indexName;
      } else if (
        filterInfo.idxNum >= 10
        && !(planType === 2 && filterInfo.args.length > 0)
        && planType !== 3
      ) {
        if (!filterInfo.idxStr || typeof filterInfo.idxStr !== 'string') {
          throw new Error('Index name not provided for index scan');
        }
        scanIndexName = filterInfo.idxStr;
      }

      const mainTree = this.collection as unknown as Tree<string, RowData>;
      const indexTarget = scanIndexName !== undefined
        ? this.resolveIndexTarget(indexManager, scanIndexName)
        : undefined;

      let mainRead: TreeReadView<string, RowData>;
      let indexScan: IndexScanSource | undefined;
      if (committed) {
        // ONE synchronous block — no await between the two views — so both pin the
        // SAME committed moment (committedTreeView is synchronous). A committed read
        // never refreshes from the network: a mid-constraint pull would defeat the
        // point of reading committed state.
        mainRead = this.committedTreeView(mainTree);
        indexScan = indexTarget !== undefined
          ? { ...indexTarget, read: this.committedTreeView(indexTarget.tree) }
          : undefined;
      } else {
        // Live reads refresh each tree from the network first.
        await this.refreshLive(mainTree);
        mainRead = mainTree;
        if (indexTarget !== undefined) {
          await this.refreshLive(indexTarget.tree);
          indexScan = { ...indexTarget, read: indexTarget.tree };
        }
      }

      // Carrying the index schema, tree, and read view as ONE value keeps the
      // "index-driven plan" decision single-valued — there is no shape where the plan
      // says index-scan but a source is missing and the scan silently falls through to
      // a different access path.
      if (indexScan !== undefined) {
        // The direction comes from the structured access path: a backward walk is one whose
        // descriptor the planner marked `reverse` (walkDescriptor). A hand-built FilterInfo
        // with no access path walks forward.
        const reverse = filterInfo.accessPath?.kind === 'index' && filterInfo.accessPath.index.reverse === true;
        // A range plan's args are its bounds, not a key to seek: read the bounds, never `seeks`.
        const scan: IndexScanPlan = isRangeSeekPlan(planType)
          ? this.indexRangeScanOf(indexManager, indexScan.schema, filterInfo, reverse)
          : {
              ranges: this.indexScanRanges(indexManager, indexScan.schema, seeks, reverse),
              mayFinishByScanning: planType === INDEX_WALK_PLAN && filterInfo.args.length === 0,
            };
        // ONE site covers both arms, and neither view is rebuilt to trace it. The counter
        // is filled in by the scan as it produces entries; the line is emitted in a
        // `finally` so a consumer that abandons the iteration (a LIMIT, an error mid-scan)
        // still reports what the seek had produced by then.
        const probe: IndexSeekProbe | undefined = log.enabled ? { matched: 0, rejected: 0, sought: [], scanned: false } : undefined;
        try {
          yield* this.executeIndexScan(mainRead, rowCodec, indexManager, indexScan, scan, reverse, probe);
        } finally {
          if (probe !== undefined) {
            this.logIndexSeek(indexScan, mainTree, committed, reverse, probe);
          }
        }
      } else if (planType === MULTI_SEEK_PLAN) {
        // Primary key multi-seek (plan=5). Never falls through to a scan, even with no arguments:
        // the engine has dropped the filter, so a scan would return every row.
        yield* this.executePointLookup(mainRead, rowCodec, seeks);
      } else if (planType === 2 && filterInfo.args.length > 0) {
        // Primary key equality seek (plan=2)
        yield* this.executePointLookup(mainRead, rowCodec, seeks);
      } else if (planType === 3) {
        // Range query on primary key (plan=3)
        yield* this.executeRangeQuery(mainRead, rowCodec, filterInfo);
      } else if (filterInfo.idxNum === 1) {
        // Legacy: Point lookup on primary key
        yield* this.executePointLookup(mainRead, rowCodec, seeks);
      } else if (filterInfo.idxNum === 2) {
        // Legacy: Range query on primary key
        yield* this.executeRangeQuery(mainRead, rowCodec, filterInfo);
      } else {
        // Full table scan
        yield* this.executeTableScan(mainRead, rowCodec);
      }
    } catch (error) {
      // NOTE: a live read inside a doomed transaction can surface a concurrency
      // refusal EARLY — the tree.update() above replays this writer's pending actions,
      // and a guarded insert whose key a rival committed throws TreeKeyTakenError
      // mid-scan, as does a guarded UPDATE, DELETE or REPLACE whose row a rival changed
      // or removed (TreeEntryChangedError; test/external-commit-visibility-after-rollback.spec.ts
      // pins that shape). It reaches the client wrapped here as a plain Error reading
      // `Query failed: …`, not as the mapped `UNIQUE constraint failed: …` /
      // `concurrent modification: …` the same refusal gets at commit — and so with neither
      // the ConstraintError nor the ConcurrentModificationError type and code a commit-time
      // refusal carries (mapCommitRefusal sits only at the commit boundaries and the DML
      // catch). Not silent — the refusal stays reachable through `cause` — and the commit
      // would refuse anyway; if clients ever need the two shapes to match, map it here via
      // the bridge, as the DML catch does.
      const wrapped = rewrapAsQueryError('Query failed', error);
      this.setErrorMessage(wrapped.message);
      throw wrapped;
    }
  }

  /**
   * Refresh `tree` from the network before a live read, or a write's uniqueness probe, reads it. Every
   * such refresh in this class goes through here; a committed read never refreshes.
   *
   * Outside offline mode, and for a table tagged `'network'`, it is `tree.update()`, failing as it
   * always has. In offline mode, for a `'queue'` table, a cohort that cannot be reached leaves the read
   * to this machine's own view — the committed blocks it holds plus every queued transaction
   * (docs/offline-sync.md §Reads in offline mode): the refresh is skipped while the gate the queue asks
   * says the cohort is unreachable, so a read does not pay the dial timeouts, and a refresh that fails
   * for unreachability (`isCohortUnreachableRead`, the rule the drain sorts its failures by) is
   * absorbed. Every other failure propagates, and a block this machine does not hold still fails the
   * read that reaches it. Each outcome is reported to the controller, which keeps `readsServedLocally`.
   */
  private async refreshLive<TEntry>(tree: Tree<string, TEntry>): Promise<void> {
    const offline = this.txnBridge.getOfflineMode();
    const table = qualifiedTableName(this.qualifiedTable);
    if (offline === undefined || !offline.degradesLiveReads(table)) {
      await tree.update();
      this.reachedCohort(offline);
      return;
    }
    if (!await offline.cohortReachable(table, gateBlockIds(tree.getCollection()))) {
      this.servedLocally(offline, 'gate-closed');
      return;
    }
    try {
      await tree.update();
    } catch (error) {
      // A block whose every request failed in transport is typed by the transactor itself
      // (`NetworkTransactor.get` flags it `peers-unreachable`), so this predicate covers it.
      if (!isCohortUnreachableRead(error)) throw error;
      this.servedLocally(offline, error.reason);
      return;
    }
    this.reachedCohort(offline);
  }

  /** A live refresh of this table reached the cohort: its episode of locally served reads, if any, is
   * over, and a journaled offline transaction deferred because the table could not be reached can be
   * put back (`OfflineMode.tableReadable`). */
  private reachedCohort(offline: OfflineMode | undefined): void {
    this.readsServedLocally = false;
    offline?.noteLiveRefresh(false);
    offline?.tableReadable(this.qualifiedTable);
  }

  /** A live read of this table is served from this machine's own view; the first of an episode is logged. */
  private servedLocally(offline: OfflineMode, because: string): void {
    if (!this.readsServedLocally) {
      this.readsServedLocally = true;
      log('offline:read-served-locally table=%s because=%s: live reads serve this machine\'s own view until a refresh reaches the cohort',
        qualifiedTableName(this.qualifiedTable), because);
    }
    offline.noteLiveRefresh(true);
  }

  /**
   * Resolve the schema and tree behind a named secondary index, throwing when either
   * is unknown. Synchronous, so {@link runQuery}'s committed arm can resolve it inside
   * the single view-building block.
   */
  private resolveIndexTarget(indexManager: IndexManager, indexName: string): IndexScanTarget {
    // Scan-time backstop of the maintained-index invariant (the plan-time guard is
    // OptimysticModule.assertIndexMaintained): a scan routed through an index this
    // table does not maintain must fail loudly, naming table and index, instead of
    // descending a stale tree and honestly returning too few rows.
    const schema = indexManager.getIndexSchema(indexName);
    if (!schema) {
      throw new QuereusError(
        unmaintainedIndexMessage(
          this.tableName,
          indexName,
          'it has no descriptor in this table instance\'s maintained index set, so writes skip it',
        ),
        StatusCode.ERROR,
      );
    }
    const tree = indexManager.getIndexTree(indexName);
    if (!tree) {
      throw new QuereusError(
        unmaintainedIndexMessage(
          this.tableName,
          indexName,
          'its tree is not open on this table instance, so writes have nowhere to stage into',
        ),
        StatusCode.ERROR,
      );
    }
    return { schema, tree };
  }

  /**
   * Emit the one line that answers "which revision did this read descend, and was it
   * allowed to refresh?" — the read-side counterpart to the bridge's
   * `commit:collections` line. How an operator reads it: `docs/debugging.md`
   * (§ "Which revision did a read descend?").
   *
   * A table's main tree and its index trees are separate collections that refresh
   * through DIFFERENT call sites, and a collection's revision advances only on an
   * explicit call on that instance (`update()`/`sync()`, or `recordCommitted()` from the
   * coordinator in session mode). So an index tree can sit at a revision older than the
   * main tree's — or at none at all, having been invented locally — and a seek down it
   * silently returns nothing while a full scan of the same table returns the row.
   * Nothing about that is visible without printing both revisions, which is what this
   * does. The field-by-field reading guide, and the decision table an operator applies
   * to the result, live in `docs/debugging.md`; what matters at THIS site is only what
   * each field is sourced from:
   *
   * - `arm=committed` is a pinned pre-transaction view that never refreshes (deliberate
   *   — see {@link committedTreeView}); `arm=live` ran `update()` on both trees
   *   immediately before the scan.
   * - `rev=` / `main_rev=` — the index and main COLLECTIONS' committed revisions, each
   *   rendered `<rev>@<actionId>` by {@link revisionToken}: `none` for a collection that
   *   has never adopted a revision, and a `@none` action half for a revision slot the log
   *   gave to a checkpoint or invalidation entry. Every collection counts
   *   its own revisions, so the two NUMBERS are not on one scale and are routinely unequal
   *   on a healthy run; do not make them look comparable by deriving one from the other
   *   here. The action ids are the exception — they are comparable across collections and
   *   across nodes, which is the whole reason they are printed.
   * - `node=` — which node emitted the line ({@link CollectionFactory.nodeTag}). Two nodes
   *   writing one collection at the same instant used to emit byte-identical lines, so an
   *   operator could only attribute them positionally.
   * - `dir=` — `asc` or `desc`: the direction the index tree was walked in. A backward walk
   *   serves an `order by … desc`; a seek that claimed no ordering always walks forward.
   * - `seek=` — the framed index keys the descent bracketed on, in the order sought, each
   *   escaped by {@link printableSeekKey} and joined with commas (which the escaping leaves
   *   no key containing), so the line stays one whitespace-free token per field. Empty is
   *   the whole-index prefix — an ordered walk of every entry; `unset` means the scan sought
   *   nothing at all, and the two must not be collapsed. A range predicate prints the two
   *   tree keys it walked between as `low:high` ({@link printableSeekTrace}).
   * - `matched=` — index entries the seek produced across those keys, counted before the
   *   row fetch, so "descended a stale index" is distinguishable from "descended a current
   *   index that genuinely has no entry".
   * - `rejected=` — how many of those entries the scan then dropped because the row they
   *   name is gone, does not imply them, or was already returned under an earlier key.
   *   Nonzero means the index and the main table disagreed as this scan read them: either
   *   the tree is damaged — run `plugin.verifyIndexes` on this node to see which entries
   *   (docs/debugging.md, "Does an index agree with its table?") — or the views are at
   *   different moments, which `rev=`/`main_rev=` and `arm=` above are what distinguish.
   *
   * `collection=` and `main=` are the same id strings `index:tree-open` and
   * `commit:collections` print, so all three lines join on them — and they name BOTH
   * collections this scan touched, which is what makes the line answerable on its own
   * when the failure is "the index tree is behind the table tree".
   *
   * NOTE: `rev=`/`main_rev=` report the COLLECTIONS' current revisions. For
   * `arm=committed` over a tree that was staged into this transaction, the view is
   * pinned to the transaction's first-touch boundary, which can be older than the
   * collection's current revision; for a clean tree the two are the same moment. If a
   * committed-arm investigation ever turns on that difference, print the pinned
   * `CollectionSnapshot.context.rev` as a further field rather than reinterpreting these.
   *
   * NOTE: unlike `index:tree-open` (bring-up only), this is one line PER index-driven
   * scan, so a query loop that seeks per row emits one per row. Fine now — the namespace
   * is off by default and the line costs nothing when disabled — but if the `module`
   * namespace is ever left on over a hot seek path and the volume becomes the problem,
   * sample it (every Nth scan) or move it to a dedicated `index-seek` sub-namespace
   * rather than deleting it.
   *
   * NOTE: `matched=` and `rejected=` count what the seek had produced when the iteration
   * ENDED, which for an abandoned scan (a LIMIT satisfied early, an error mid-scan) is short
   * of what the index holds. Both are floors, never overcounts — so `matched=0` still proves
   * the descent found nothing, which is the reading the two-worlds decision rule turns on,
   * and `rejected>0` still proves the tree disagrees with the table. `scan=1` says the scan
   * stopped reading the index and finished by scanning the table, so `matched=` is then the
   * entries read before that and says nothing about how many rows the statement returned.
   */
  private logIndexSeek(
    index: IndexScanSource,
    mainTree: Tree<string, RowData>,
    committed: boolean,
    reverse: boolean,
    probe: IndexSeekProbe,
  ): void {
    const rev = (tree: {
      committedRevision(): number | undefined;
      committedActionId(): string | undefined;
    }): string => revisionToken(tree.committedRevision() ?? 'none', tree.committedActionId() ?? 'none');
    log(
      'index:seek table=%s index=%s collection=%s main=%s arm=%s rev=%s main_rev=%s dir=%s seek=%s matched=%d rejected=%d scan=%d node=%s',
      this.tableName,
      index.schema.name,
      String(index.tree.getCollection().id),
      String(mainTree.getCollection().id),
      committed ? 'committed' : 'live',
      rev(index.tree),
      rev(mainTree),
      reverse ? 'desc' : 'asc',
      probe.sought.length === 0 ? 'unset' : probe.sought.map(printableSeekTrace).join(','),
      probe.matched,
      probe.rejected,
      probe.scanned ? 1 : 0,
      this.collectionFactory.nodeTag(),
    );
  }

  /**
   * The committed (pre-transaction) read view of `tree`, ALWAYS built through
   * `readView` — which pins the view to the boundary the SNAPSHOT was captured on
   * (`CollectionSnapshot.context`), falling back to the collection's current boundary
   * only for a snapshot that records none (see `Collection.createReadTracker`). For a
   * dirty tree that boundary is the transaction's first touch, so the view stays
   * coherent even mid-commit-sweep; for a clean tree the snapshot is taken here, so
   * the two are the same moment.
   *
   * When the tree was staged this transaction, the source is the txn-bridge's captured
   * pre-stage snapshot (it excludes the in-flight mutations). When it was not, the
   * tree's current staged state already IS the committed state, so `tree.snapshot()`
   * supplies the same transforms the live tree would read. Returning the live tree
   * itself in that case is NOT equivalent: the live tree reads through the shared
   * cache and live action context, so an interleaved live read of the same table
   * (which runs `collection.update()`, clearing cached blocks when another writer has
   * committed) makes the committed walk finish against post-commit blocks — observed
   * as a mid-scan `Missing block` failure, not merely a torn row set.
   *
   * The view is per-scan and never mutates the live tree, so concurrent live scans of
   * the same table are unaffected.
   *
   * NOTE: pinning a clean tree costs a transforms copy plus a clone of the cached
   * blocks (LRU budget, currently 128) per committed scan, where returning the live
   * tree was free. Fine for per-statement committed reads; if a workload ever opens
   * committed scans per row over a large hot cache, cache the view per statement.
   *
   * NOTE: an index CREATED inside the in-flight transaction has no committed entries
   * at the pre-transaction boundary this view pins to, so a committed scan the
   * planner routes through that brand-new index returns nothing while a full scan
   * returns the pre-transaction rows — a disagreement, but only for DDL+DML in one
   * transaction with a committed read racing its own publish window. If that shape
   * ever becomes real, committed reads should refuse indexes younger than their
   * pinned boundary and fall back to a full scan.
   */
  private committedTreeView<TKey, TEntry>(tree: Tree<TKey, TEntry>): TreeReadView<TKey, TEntry> {
    const staged = this.txnBridge.getDirtySnapshot(tree);
    const snapshot = (staged ?? tree.snapshot()) as Parameters<Tree<TKey, TEntry>['readView']>[0];
    return tree.readView(snapshot);
  }

  /**
   * Parse the plan type from idxStr
   * Quereus uses format like 'idx=_primary_(0);plan=2'
   */
  private parsePlanType(idxStr: string | null): number | undefined {
    if (!idxStr) return undefined;
    const match = idxStr.match(/plan=(\d+)/);
    return match?.[1] ? parseInt(match[1], 10) : undefined;
  }

  /**
   * Parse the index name from idxStr
   * Quereus uses format like 'idx=idx_name(0);plan=2'
   */
  private parseIndexName(idxStr: string | null): string | undefined {
    if (!idxStr) return undefined;
    const match = idxStr.match(/idx=([^(;]+)/);
    return match?.[1] || undefined;
  }

  /**
   * Read the row at each primary key the seeks name, against the supplied read source (live
   * collection or a committed view): one for a point lookup, one per tuple of a multi-seek's
   * cross-product of listed values, the two ways getBestAccessPlan claims the key's
   * `=` and `in` filters. The read source is already network-refreshed (live) or a static
   * snapshot (committed); this method never refreshes it.
   */
  private async* executePointLookup(
    read: TreeReadView<string, RowData>,
    rowCodec: RowCodec,
    seeks: readonly SeekTuple[],
  ): AsyncIterable<Row> {
    // Assemble the full (possibly composite) primary key from ALL of a seek's values using
    // the SAME encoding the row codec uses to store keys (extractPrimaryKey).
    // Using only the first silently drops every PK column past it, so a
    // composite-PK point lookup builds a key that can never match a stored row.
    // Seek values are the key-ordered tuple shape, not a row — see schema/key-tuples.ts.
    const keys = seekKeysInTreeOrder(seeks, seek => rowCodec.createPrimaryKey(
      rowCodec.asPrimaryKeyTuple(seek as readonly SqlValue[]),
    ));

    for (const key of keys) {
      const row = await readRowAt(read, rowCodec, key);
      if (row !== undefined) {
        yield row;
      }
    }
  }

  /**
   * Execute a range query
   */
  private async* executeRangeQuery(
    read: TreeReadView<string, RowData>,
    rowCodec: RowCodec,
    _filterInfo: FilterInfo,
  ): AsyncIterable<Row> {
    // For now, fall back to full scan
    // TODO: Implement proper range queries based on filter args
    yield* this.executeTableScan(read, rowCodec);
  }

  /**
   * The tree-key ranges an index scan walks, in the order to walk them: one per distinct sought
   * key for an equality seek or multi-seek, and for a walk — no arguments, so one empty seek —
   * the one range bracketing every entry ({@link indexValueRange} of the empty prefix). Each is
   * built in the scan's direction; a backward multi-seek, which no plan claims today, would
   * visit its keys from the highest down.
   *
   * NULL-bearing seeks are dropped ABOVE the key framing on purpose: indexKeyFromValues frames a
   * NULL into a perfectly valid key — NULL has its own bare tag (key-encoding.ts) — which really
   * does find the NULL-keyed row an INSERT stored. The scan's verification would not reject it
   * either: the entry genuinely belongs to that row. Only refusing to seek at all is correct.
   */
  private indexScanRanges(
    indexManager: IndexManager,
    schema: StoredIndexSchema,
    seeks: readonly SeekTuple[],
    reverse: boolean,
  ): ScanRange[] {
    const indexKeys = seekKeysInTreeOrder(seeks, seek => this.indexSeekKey(indexManager, schema, seek));
    if (reverse) indexKeys.reverse();
    return indexKeys.map(indexKey => ({ range: indexValueRange(indexKey, !reverse), sought: { prefix: indexKey } }));
  }

  /**
   * What a range plan reads ({@link RANGE_SEEK_PLAN}, {@link PREFIX_RANGE_SEEK_PLAN}): the one
   * tree-key range `indexRangeScan` builds from the plan's bounds under the framed prefix of its
   * equality values, in the scan's direction, with the row test for a bound the tree cannot apply.
   * No range at all when a prefix value or a bound is NULL: the comparison is UNKNOWN, so no row
   * matches, and nothing is sought — as an equality seek with a NULL value seeks nothing.
   *
   * A prefix value is an exact-byte equality, so it is framed exactly as an equality seek frames
   * it ({@link indexSeekKey}, under the NULL rule of {@link seekKeysInTreeOrder}).
   */
  private indexRangeScanOf(
    indexManager: IndexManager,
    schema: StoredIndexSchema,
    filterInfo: FilterInfo,
    reverse: boolean,
  ): IndexScanPlan {
    const seek = rangeSeekOf(filterInfo, schema);
    const [prefix] = seekKeysInTreeOrder([seek.prefix], tuple => this.indexSeekKey(indexManager, schema, tuple));
    if (prefix === undefined) return { ranges: [] };
    const scan = indexRangeScan(prefix, seek.column, seek.lower, seek.upper, reverse);
    if (scan === undefined) return { ranges: [] };
    return {
      ranges: [{ range: scan.range, sought: { low: scan.low, high: scan.high } }],
      rowTest: scan.rowTest,
      mayFinishByScanning: true,
    };
  }

  /**
   * Execute an index-based scan over `ranges` ({@link indexScanRanges}). Both read sources are
   * resolved by {@link runQuery} BEFORE this is called — for a committed read, in the same
   * synchronous block as the main view, so the index entries and the rows they resolve to come
   * from one committed moment. This method never builds or refreshes a view itself.
   *
   * A multi-seek runs the same entry loop once per range over those same views: every seek reads
   * one refreshed or pinned moment, never a refresh per value.
   *
   * A single range — one sought key, a range predicate's span, or the whole index — is the shape
   * whose order the engine may trust (`getBestAccessPlan` claims an ordering for no other), so its
   * verified rows pass through {@link inEngineOrder}, which repairs the one text on which the
   * tree's order and the engine's differ. The rows of a multi-seek, which claims no ordering, pass
   * through as the tree yields them: in key order, as the engine asks of a multi-seek.
   *
   * A walk or range that moves on to scanning the table does so inside {@link verifiedIndexRows},
   * so its later rows reach the same `inEngineOrder`: a run it is holding at the switch flushes in
   * order with them, which a second one could not do.
   */
  private async* executeIndexScan(
    mainRead: TreeReadView<string, RowData>,
    rowCodec: RowCodec,
    indexManager: IndexManager,
    index: IndexScanSource,
    scan: IndexScanPlan,
    reverse: boolean,
    probe?: IndexSeekProbe,
  ): AsyncIterable<Row> {
    const rows = this.verifiedIndexRows(mainRead, rowCodec, indexManager, index, scan, probe);
    if (scan.ranges.length !== 1) {
      yield* rows;
      return;
    }
    yield* inEngineOrder(rows, walkKeyPositions(index.schema.columns, rowCodec.getPrimaryKeyIndices().map(position => ({ index: position }))), reverse);
  }

  /**
   * Every row an index scan's entries resolve to and imply, range by range, in the order the tree
   * yields the entries — the scan's loop proper, which {@link executeIndexScan} orders. A scan that
   * may finish by scanning stops after {@link WALK_ROWS_BEFORE_SCAN} entries and gets the rest from
   * the table, through the same main view, so a committed read stays at its one moment.
   */
  private async* verifiedIndexRows(
    mainRead: TreeReadView<string, RowData>,
    rowCodec: RowCodec,
    indexManager: IndexManager,
    index: IndexScanSource,
    scan: IndexScanPlan,
    probe?: IndexSeekProbe,
  ): AsyncIterable<Row> {
    // Each sought key's range is distinct, but a row can still have a valid entry under two of
    // them: on a live read, a row whose value moves from one listed value to a later one in the
    // gap between the two seeks has an entry under each and passes verification under the second.
    // A scan that has yielded throws for a change between its steps, so that gap is narrow.
    // `update t set c = 'b' where c in ('a', 'b')` is the same shape if a statement's staged
    // entries are ever visible to its later seek; today the engine finishes reading first. So a
    // row is tracked by primary key to be yielded, and so updated, once, at a memory cost
    // proportional to the rows returned. A scan that may finish by scanning tracks them for the same
    // reason, at a cost of at most WALK_ROWS_BEFORE_SCAN keys. An equality seek keeps nothing.
    const finishesByScanning = scan.mayFinishByScanning === true && holdsEveryRow(index.schema);
    const tracksYielded = scan.ranges.length > 1 || finishesByScanning;
    const yielded = new Set<string>();

    // Each entry is checked against the row it resolves to before that row is yielded, and
    // the check is the FULL one — `rowImpliesEntry`, the same predicate the integrity check
    // diffs on — not a prefix match against the seek key. Two things make it necessary:
    //
    //  - The engine is entitled to trust the seek. getBestAccessPlan claims the matched
    //    `=` and `in` filters as handledFilters=true, and `reattachUnconsumedConstraints` in
    //    `@quereus/quereus/src/planner/rules/access/rule-select-access-path.ts` reattaches a
    //    residual FILTER only for a claimed constraint the seek did NOT consume. A consumed
    //    one gets none, so whatever this yields is the answer.
    //  - An entry can outlive its row's value: a writer not maintaining this index UPDATEs
    //    the row, and backfillIndexTrees adds the new entry on re-attach without purging the
    //    old one. That entry resolves to a LIVE row holding a different value.
    //
    // Checking the whole entry rather than the seek's prefix is what also closes the
    // duplicate: on a seek narrower than the index (`where C = 'x'` over an index on
    // `(C, D)`), a row that moved from `('x', 2)` to `('x', 9)` has two entries, and BOTH
    // prefix-match `'x'` — so a prefix check would return that row twice. Its full implied
    // key can equal only one of them.
    //
    // NOTE: the check proves the entry belongs to its ROW, not that it sits under the key
    // SOUGHT — and those coincide only because indexValueRange is an exact byte-prefix
    // bracket: the index tree is opened with a raw lexicographic string comparator
    // (collection-factory.ts), so every entry the range yields has a tree key literally
    // beginning with `indexKey`, and the framing is injective. If `debt-optimystic-true-key-ordering`
    // ever gives the index tree a collation-aware comparator, the range can bracket entries
    // under a DIFFERENT framed value, which their own rows imply and this check would pass —
    // add a prefix check of the derived key against `indexKey` then.
    //
    // NOTE: this derives the row's full index key once per entry the seek produces — one
    // serialize-and-frame per index column, over a row the fetch above has already decoded.
    // Small beside the tree descent that fetched it, and paid only on index-routed reads. If
    // a hot seek path ever shows up in a profile, the derivation is the part to narrow, not
    // the fetch: a healthy entry's own tree key already carries the answer.
    const indexKeyOf = (row: Row): IndexKey => indexManager.createIndexKey(index.schema, row);
    const entriesBeforeScan = finishesByScanning ? WALK_ROWS_BEFORE_SCAN : Infinity;
    for (const { range, sought } of scan.ranges) {
      // Recorded for the `index:seek` trace BEFORE the descent, so a scan that throws
      // part-way still names the key it was seeking rather than reporting `unset`.
      probe?.sought.push(sought);
      let entries = 0;
      let lastKey: string | undefined;
      let stoppedAfter: string | undefined;
      for await (const entry of indexManager.walkEntriesIn(index.read, range)) {
        // Checked on the entry past the limit, not the one that reaches it, so a read that ends
        // exactly there has nothing left to scan for. Leaving the loop stops the entry iterator.
        if (entries === entriesBeforeScan) {
          stoppedAfter = lastKey;
          break;
        }
        entries++;
        lastKey = entry[0];
        // Counted HERE, before the row fetch: `matched` must mean "entries the index
        // descent produced", not "rows that survived". An entry whose row is missing or
        // that the verification rejects still proves the index held something.
        if (probe !== undefined) probe.matched++;
        if (yielded.has(entry[1])) {
          if (probe !== undefined) probe.rejected++;
          continue;
        }
        const row = await readRowAt(mainRead, rowCodec, entry[1]);
        if (row === undefined || !rowImpliesEntry(row, entry, indexKeyOf)) {
          // Both halves are index damage the read path can otherwise only correct silently:
          // the row is gone (a `no-row` orphan), or it no longer implies this entry (a
          // `stale-value` or `malformed` one). Counted so a seek quietly compensating for a
          // broken tree can be SEEN on the `index:seek` line rather than inferred.
          if (probe !== undefined) probe.rejected++;
          continue;
        }
        if (scan.rowTest !== undefined && !scan.rowTest(row)) {
          // A sound entry whose row the predicate excludes: a range bound the tree could not
          // apply (`indexRangeScan`), tested on the row, and counted so the trace's arithmetic
          // (`matched - rejected` is what the scan yielded) still holds.
          if (probe !== undefined) probe.rejected++;
          continue;
        }
        if (tracksYielded) yielded.add(entry[1]);
        yield row;
      }
      if (stoppedAfter !== undefined) {
        if (probe !== undefined) probe.scanned = true;
        // NOTE: this reads rows, not entries, so a row the index is missing (a damaged tree) comes
        // back from here and not from before the switch, and a stale entry is only ever rejected
        // before it. On such a tree the answer depends on where the row sits; `plugin.verifyIndexes`
        // reports the damage. A healthy tree answers alike on both sides.
        yield* restOfWalk(
          this.executeTableScan(mainRead, rowCodec),
          row => {
            const primaryKey = rowCodec.extractPrimaryKey(row);
            return [indexEntryKey(indexKeyOf(row), primaryKey), primaryKey];
          },
          { range, lastKey: stoppedAfter, yielded, rowTest: scan.rowTest },
        );
      }
    }
  }

  /**
   * The framed index key one seek brackets. Both this and IndexManager.createIndexKey route
   * through indexKeyFromValues, so the prefix range in findEntriesIn brackets exactly the tuple
   * an insert stored. A partial key (fewer values than index columns) frames only the provided
   * leading columns and prefix-matches the rest; the planner may also hand over MORE constraint
   * values than the index covers, so the excess is truncated rather than rejected.
   *
   * A boolean is sought as its number: the engine compares `true` equal to `1`, and a number column
   * stores the number's framing. No column that stores a boolean's own framing is ever sought
   * ({@link indexSeekCanBeTrusted}), and a text column must not match a boolean by its name.
   */
  private indexSeekKey(indexManager: IndexManager, schema: StoredIndexSchema, seek: SeekTuple): IndexKey {
    const width = Math.min(seek.length, schema.columns.length);
    // Zero constraint values mean the plan wants the whole index — an ordered walk, whose
    // FilterInfo carries no arguments: frame the empty prefix directly, since
    // asIndexColumnTuple deliberately rejects an empty tuple and this case must bypass it
    // rather than weaken that guard.
    return width === 0
      ? indexKeyFromValues([])
      : indexManager.createIndexKeyFromTuple(
          indexManager.asIndexColumnTuple(
            schema,
            seek.slice(0, width).map(value => typeof value === 'boolean' ? Number(value) : value) as readonly SqlValue[],
          ),
        );
  }

  /**
   * Execute a full table scan against the supplied read source with retry on path
   * invalidation. In a distributed system, incoming replicated changes can mutate a
   * LIVE tree during iteration; this handles path invalidation by restarting from the
   * last known key. A committed read view is a static snapshot, so the retry path is
   * simply never exercised for it (harmless). The read source is already
   * network-refreshed (live) or a snapshot (committed); this method never refreshes it.
   */
  private async* executeTableScan(read: TreeReadView<string, RowData>, rowCodec: RowCodec): AsyncIterable<Row> {
    const maxRetries = 5;
    let retryCount = 0;
    let lastKey: string | undefined;
    const yieldedKeys = new Set<string>();

    while (retryCount < maxRetries) {
      try {
        // Create range starting from lastKey (exclusive) if we're retrying
        const range = lastKey
          ? new KeyRange<string>({ key: lastKey, inclusive: false }, undefined, true)
          : new KeyRange<string>(undefined, undefined, true);

        const iterator = read.range(range);

        for await (const path of iterator) {
          if (!read.isValid(path)) {
            continue;
          }

          const entry = read.at(path);
          if (entry && Array.isArray(entry) && entry.length >= 2) {
            const key = entry[0] as string;
            // Skip if we've already yielded this key (shouldn't happen but safety check)
            if (yieldedKeys.has(key)) {
              lastKey = key;
              continue;
            }

            const encodedRow = entry[1];
            const row = rowCodec.decodeRow(encodedRow);
            yieldedKeys.add(key);
            lastKey = key;
            yield row;
          }
        }
        // Successfully completed iteration
        return;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (errorMessage.includes('Path is invalid due to mutation')) {
          // Tree was mutated during iteration, retry from last known position
          retryCount++;
          if (retryCount >= maxRetries) {
            throw new Error(`Table scan failed after ${maxRetries} retries due to concurrent mutations`);
          }
          // Small delay before retry to let mutations settle
          await new Promise(resolve => setTimeout(resolve, 50));
          continue;
        }
        // Re-throw non-mutation errors
        throw error;
      }
    }
  }

  /**
   * Register the main collection plus every index tree as dirty on the
   * transaction bridge BEFORE a DML statement stages its mutations. The first
   * mark snapshots each tree's pre-stage state; the bridge flushes the trees at
   * commit (legacy mode) and restores those snapshots on rollback, which is what
   * makes a deferred-constraint rejection atomic. Marking must precede staging so
   * the snapshot captures the state to revert to. Index trees a given statement
   * doesn't touch are snapshotted too — harmless: their flush is a no-op and
   * their restore is to an identical state.
   */
  private markDirtyTrees(): void {
    if (this.collection) {
      this.txnBridge.markDirty(this.collection);
    }
    if (this.indexManager) {
      for (const tree of this.indexManager.getIndexTrees()) {
        this.txnBridge.markDirty(tree);
      }
    }
    // Marking the reference tree dirty with the others is what carries it on every commit route
    // with no commit-route code of its own: a session-mode participant (the coordinator commits
    // every registered collection with staged changes), a member of the legacy batch, a tree of
    // the per-tree sweep, and a collection of an offline queue entry.
    if (this.blobReferences) {
      this.txnBridge.markDirty(this.blobReferences.tree.tree);
    }
    this.descriptionCheck ??= this.buildDescriptionCheck();
    this.txnBridge.noteTableWrite(this.descriptionCheck);
  }

  /**
   * This table's part in the commit-time check that a write was made under the description the
   * catalog holds now (`judgeTableDescriptions` in optimystic-adapter/table-description-check.ts).
   * Reads the instance's state when the commit runs, so one object serves every transaction.
   */
  private buildDescriptionCheck(): TableDescriptionCheck {
    return {
      table: this.qualifiedTable,
      catalog: this.schemaManager,
      staged: () => this.hasStagedWrites(),
      judge: state => this.judgeDescription(state),
      follow: verdict => this.followCatalog(verdict),
    };
  }

  /**
   * Whether any of this table's trees holds something not yet committed. The reference tree is
   * counted for the question to stay "any of this table's trees"; it changes no answer today,
   * since a statement that stages a reference entry always stages into the main tree too.
   */
  private hasStagedWrites(): boolean {
    return (this.collection?.hasUnsyncedChanges() ?? false)
      || (this.indexManager?.getIndexTrees().some(tree => tree.hasUnsyncedChanges()) ?? false)
      || (this.blobReferences?.tree.tree.hasUnsyncedChanges() ?? false);
  }

  /**
   * How this instance's description stands against what the catalog holds for the table. An instance
   * owing its record is current: its description is the one about to be written, and its
   * initialization, which writes it, runs before anything stages.
   */
  private judgeDescription(state: CatalogRecordState): DescriptionVerdict {
    if (this.owesRecord) {
      return { kind: 'current' };
    }
    switch (state.kind) {
      case 'absent':
        return { kind: 'unknown' };
      case 'dropped':
        return { kind: 'dropped' };
      case 'live': {
        const difference = descriptionDifference(this.writtenDescription(), state.record);
        return difference === undefined ? { kind: 'current' } : { kind: 'replaced', difference, record: state.record };
      }
    }
  }

  /**
   * The description this instance's writes honour: its own schema, which the engine plans and checks
   * every statement against, with the indexes it maintains — those its writes stage entries into, not
   * those the engine lists.
   */
  private writtenDescription(): StoredTableSchema {
    const manager = this.indexManager;
    const maintained = manager?.getDeclaredIndexes().filter(idx => manager.getIndexTree(idx.name) !== undefined) ?? [];
    return { ...this.schemaManager.tableSchemaToStored(this.tableSchema), indexes: maintained };
  }

  /** Follow the catalog after a refused commit ({@link OptimysticModule.followCatalog}). */
  private followCatalog(verdict: StaleVerdict): void {
    (this.module as OptimysticModule).followCatalog(this, verdict);
  }

  /**
   * Register this table's collections (main table + every index tree) with the
   * transaction bridge so a session-mode coordinator can read their staged
   * transforms at commit and revert them at rollback.
   *
   * Called as the table initializes — BEFORE any DML — so the collections are
   * present in the coordinator's (shared) map before anything stages into them.
   * The coordinator re-captures newly registered collections at each applyActions,
   * so registering late is recoverable; registering AFTER a stage is not, because
   * the capture would then record already-staged state as "before". Idempotent and
   * mode-agnostic: the registry is a plain map the bridge maintains regardless of
   * whether session mode is ever wired up.
   */
  private registerCollections(): void {
    if (this.collection) {
      this.registerTree(this.collection);
      // Teach the bridge how to render a concurrency-refused duplicate key for THIS
      // table (a TreeKeyTakenError surfacing at commit from the main collection's
      // conflict replay). Registered here — after doInitialize resolved the schema,
      // before any DML — so the rendered SQL message names the real PK columns.
      this.txnBridge.registerKeyTakenMessage(
        this.collection.getCollection().id,
        this.uniqueConstraintMessage(),
      );
      // And how to render a concurrency-refused ROW CHANGE (a TreeEntryChangedError
      // from the main collection's replay: the row an UPDATE, DELETE or REPLACE read
      // was changed or removed by a rival first). Only the main collection registers
      // one — no index-tree entry carries an `unchanged` guard.
      this.txnBridge.registerEntryChangedRenderer(
        this.collection.getCollection().id,
        key => this.concurrentModificationMessage(key),
      );
    }
    if (this.indexManager) {
      for (const tree of this.indexManager.getIndexTrees()) {
        this.registerTree(tree);
      }
    }
    // The reference tree, so it is in the session coordinator's live registry, in legacy
    // savepoints, and in `TransactionBridge.collectionsOf(table)` — which is how the offline
    // restore finds its journaled segment ({@link OptimysticModule.collectionsOfTable}) and how the
    // DDL gate `assertNoQueuedEntries` sees it. No key-taken or entry-changed renderer: its
    // elements carry no guard.
    if (this.blobReferences) {
      this.registerTree(this.blobReferences.tree.tree);
    }
    this.registerUniqueKeyTakenMessages();
  }

  /**
   * Register one of this table's trees with the bridge (see
   * {@link TransactionBridge.registerCollection}), under this table's qualified name — the key a
   * commit's durability report groups the tree's collection under.
   *
   * The registry is also what names the collections a tagged table watches over the network
   * ({@link wantedNetworkWatches}), so every registration reconciles the watches. The reconcile is
   * coalesced and a table not yet armed wants nothing, so the burst of calls one initialization makes
   * is free.
   */
  private registerTree(tree: Tree<any, any>): void {
    this.txnBridge.registerCollection(tree.getCollection(), this.qualifiedTable);
    this.reconcileNetworkWatch();
  }

  /** Stop the bridge naming this table in commit reports. Part of {@link releaseRegistrations}. */
  private forgetInCommitReports(): void {
    this.txnBridge.forgetTable(this.qualifiedTable);
  }

  /** This table as the bridge records it: a commit's durability report groups the table's
   * collections under its `schema.table` rendering. */
  private get qualifiedTable(): QualifiedTableName {
    return { schemaName: this.schemaName, tableName: this.tableName };
  }

  /**
   * Teach the bridge how to render a `TreeRangeTakenError` (a concurrency-refused
   * duplicate UNIQUE VALUE) fired from a UNIQUE-enforcing index tree: map that tree's
   * collection id to `uniqueConstraintMessage(uc.columns)`, naming the violated
   * constraint's columns rather than the PK. A row can bind several UNIQUE constraints,
   * each enforced by its own tree, so this registers one message per resolvable
   * constraint. Idempotent (the bridge keys by collection id); re-run after a
   * `CREATE UNIQUE INDEX` mirrors a new constraint (see {@link addIndex}). Constraints
   * whose enforcing tree cannot yet be resolved are skipped silently — they carry no
   * live tree to fire a refusal from, so there is nothing to name.
   */
  private registerUniqueKeyTakenMessages(): void {
    const constraints = this.tableSchema.uniqueConstraints;
    if (!constraints || constraints.length === 0) return;
    for (const uc of constraints) {
      if (uc.predicate !== undefined || uc.columns.length === 0) continue;
      const enforcing = this.resolveEnforcingIndex(uc);
      if (!enforcing) continue;
      this.txnBridge.registerKeyTakenMessage(
        enforcing.tree.getCollection().id,
        this.uniqueConstraintMessage(uc.columns),
      );
    }
  }

  /**
   * The names of this table's maintained indexes whose staged entry for a row carrying
   * `values` must carry the concurrency guard (see IndexManager.uniquePrefixGuard) —
   * every UNIQUE constraint that BINDS the row (non-partial, all columns present and
   * non-null), whatever conflict action it resolves to. Computed from the row alone —
   * independent of whether this writer's own snapshot saw a collision — because the
   * guard exists precisely for the collision this snapshot did NOT see (a rival
   * committing the value concurrently). Returns an EMPTY set for a table with no
   * secondary UNIQUE constraints, so the staging paths add no guard and no cost.
   *
   * IGNORE- and REPLACE-resolved constraints are guarded too, so a concurrent
   * duplicate under them is REFUSED rather than honoured at replay. Neither
   * disposition CAN be honoured there: the rival's row lives in the main collection,
   * and an index tree's replay can neither skip this row's main entry (IGNORE) nor
   * evict the rival's (REPLACE) — an unguarded entry would silently commit two rows
   * under one unique value, the very violation the guard exists to prevent. Refusing
   * is never silent, and the application-level retry re-probes and then honours the
   * disposition the sequential way (the call the PK-move guard already makes for
   * IGNORE; see the UPDATE arm). Every collision this snapshot CAN see is still
   * settled by the pre-stage probe, so sequential IGNORE/REPLACE semantics are untouched.
   * That holds only because EVERY write path that stages a guarded entry runs
   * {@link resolveSecondaryUniqueDecision} first (fresh INSERT, INSERT's PK-REPLACE
   * arm, UPDATE). A path that stages with this guard but no probe refuses a visible
   * collision it should have resolved — and its retry re-refuses forever.
   * NOTE: accepted tradeoff — a concurrent `insert or replace` loser sees a UNIQUE
   * error instead of displacing the rival; revisit if a cross-collection replay
   * disposition (skip/evict the rival's MAIN row from an index-tree guard) ever exists.
   */
  private guardedUniqueIndexes(values: Row): ReadonlySet<string> {
    const guarded = this.guardedUniqueConstraints(values);
    return guarded.length === 0 ? EMPTY_INDEX_SET : new Set(guarded.map(({ enforcing }) => enforcing.descriptor.name));
  }

  /**
   * The UNIQUE constraints that BIND the row carrying `values` — non-partial, every column present
   * and non-null — each with the index tree enforcing it ({@link resolveEnforcingIndex}); a
   * constraint whose tree cannot be resolved is left out. The one walk behind
   * {@link guardedUniqueIndexes}, which guards these trees' entries, and {@link recordWriteFacts},
   * which says which of those entries carry a fresh value, so the guarded element and the fact about
   * it come from one list.
   */
  private guardedUniqueConstraints(values: Row): GuardedUniqueConstraint[] {
    const constraints = this.tableSchema.uniqueConstraints;
    if (!constraints || constraints.length === 0) return [];
    const guarded: GuardedUniqueConstraint[] = [];
    for (const uc of constraints) {
      if (uc.predicate !== undefined || uc.columns.length === 0) continue;
      if (!uc.columns.every(ci => values[ci] !== null && values[ci] !== undefined)) continue;
      const enforcing = this.resolveEnforcingIndex(uc);
      if (enforcing) guarded.push({ constraint: uc, enforcing });
    }
    return guarded;
  }

  /**
   * Tell the bridge which of the elements an arm has just staged for the row carrying `values` came
   * from a fresh source, read from the executing statement's write description (`freshElementsOf` in
   * write-description.ts): the main-tree entry at `rowKey`, and the entry in each UNIQUE-enforcing
   * index tree {@link guardedUniqueIndexes} guarded — keyed exactly as `IndexManager.insertIndexEntries`
   * and `updateIndexEntries` key the entry, so the fact names the guarded element by construction.
   * Called after the arm's last stage. A write with no description (an FK cascade child write), or
   * one describing another operation (the upsert `DO UPDATE` arm receives the INSERT's), records
   * nothing; so does a DELETE, whose elements carry no check a fresh value could assure.
   */
  private recordWriteFacts(write: TableWrite | undefined, arm: 'insert' | 'update', rowKey: string, values: Row): void {
    const collection = this.collection;
    const indexManager = this.indexManager;
    if (write === undefined || !collection || !indexManager) return;
    const facts = freshElementsOf(write, arm, {
      mainCollectionId: collection.getCollection().id,
      key: rowKey,
      keyColumns: this.primaryKeyColumnNames(),
      uniqueEntries: this.guardedUniqueConstraints(values).map(({ constraint, enforcing }) => ({
        collectionId: enforcing.tree.getCollection().id,
        key: indexEntryKey(indexManager.createIndexKey(enforcing.descriptor, values), rowKey),
        columns: constraint.columns.map(index => this.columnName(index)),
      })),
    });
    if (facts.length > 0) this.txnBridge.noteWriteFacts(facts);
  }

  /**
   * The guard an INSERT whose probe found the key clear carries: `absentOrEqual` when a rival's
   * EQUAL row at the key is this write already made — the statement's disposition says a present
   * row is not an error (`insertAcceptsEqualRow` in write-description.ts: `or ignore`, `or replace`,
   * `on conflict do nothing` on the key), or the table is tagged `optimystic.content_key`
   * (`contentKeyed` in schema/declared-tags.ts), its key
   * being a function of the row's content — and `absent` otherwise. Either kind still refuses a
   * rival's DIFFERENT row at the key, which the sequential retry then resolves under the
   * disposition; `absentOrEqual` compares the whole row, so an equal key under other content
   * refuses as a plain insert would. A plain `insert` keeps `absent`: SQL says a duplicate is an
   * error, and an application may rely on that to learn that someone else got there first.
   */
  private insertGuard(write: TableWrite | undefined): TreeUpsertGuard<string, StoredRowEntry> {
    return contentKeyed(this.tableSchema) || insertAcceptsEqualRow(write, this.primaryKeyColumnNames())
      ? { kind: 'absentOrEqual' }
      : { kind: 'absent' };
  }

  /**
   * The guard a rewrite of an existing row carries — the same-key UPDATE (`arm` `'update'`) and the
   * INSERT OR REPLACE over an occupied key (`arm` `'insert'`): {@link unchangedOrEqual} on `entry`
   * when the statement's description says re-applying it to its own result changes nothing
   * (`rewriteAcceptsEqualRow` in write-description.ts), so a rival that already wrote exactly this
   * row is accepted as the write already made; {@link unchanged} otherwise — `set n = n + 1`, a
   * value read from other rows, no description, or a description of another arm (the upsert `DO
   * UPDATE` arm receives the INSERT's).
   */
  private rewriteGuard(write: TableWrite | undefined, arm: 'insert' | 'update', entry: StoredRowEntry): TreeUpsertGuard<string, StoredRowEntry> {
    return rewriteAcceptsEqualRow(write, arm) ? unchangedOrEqual(entry) : unchanged(entry);
  }

  /** The primary-key column names, in key order, as the gates compare them against a description. */
  private primaryKeyColumnNames(): string[] {
    return this.tableSchema.primaryKeyDefinition.map(pk => this.columnName(pk.index));
  }

  private columnName(index: number): string {
    return this.tableSchema.columns[index]?.name ?? `col${index}`;
  }

  /**
   * Render a SQLite-style UNIQUE-constraint message naming the offending columns:
   *   `UNIQUE constraint failed: <table>.<col>[, <table>.<col>…]`
   * This is the value clients see on a rejected duplicate, so it tracks SQLite's
   * wording for compatibility. With no argument it names the PRIMARY KEY columns (the
   * tree-key collision); pass the violated constraint's column indices for a secondary
   * UNIQUE violation.
   */
  private uniqueConstraintMessage(columnIndices?: readonly number[]): string {
    const indices = columnIndices
      ?? this.tableSchema.primaryKeyDefinition.map(pk => pk.index);
    const cols = indices
      .map(i => `${this.tableName}.${this.tableSchema.columns[i]?.name ?? `col${i}`}`)
      .join(', ');
    return `UNIQUE constraint failed: ${cols}`;
  }

  /**
   * Render a concurrency-refused row change — the `unchanged` guard on this table's
   * main collection finding, at commit, that a rival changed or removed the row the
   * statement read (see {@link unchanged}). `key` is the refused entry's framed primary
   * key, decoded back to the logical values a client can match to their SQL:
   *   `concurrent modification: another writer changed or removed the row in <table> at primary key (…)`
   * A plain message, deliberately NOT the UNIQUE wording: a lost update is not a
   * uniqueness violation, and the bridge likewise raises it as `ConcurrentModificationError`
   * rather than the `ConstraintError` a uniqueness refusal becomes. Registered with the
   * bridge in {@link registerCollections}.
   */
  private concurrentModificationMessage(key: string): string {
    const values = this.rowCodec?.decodePrimaryKey(key) ?? [];
    return `concurrent modification: another writer changed or removed the row in ` +
      `${this.tableName} at primary key ${formatKeyValues(values)}`;
  }

  /** Serialized composite key for a set of column indices of a FULL ROW, built by the
   *  same shared core the secondary-index layer keys on ({@link indexKeyFromValues}),
   *  so a uniqueness comparison agrees byte-for-byte with how the index would key it. */
  private uniqueKeyFor(columns: readonly number[], row: Row): string {
    return indexKeyFromValues(columns.map(ci => row[ci] ?? null));
  }

  /**
   * Merge the UNIQUE constraints reconstructable from the persisted schema
   * (explicit `uniqueConstraints` plus one derived per `unique` index — see
   * {@link SchemaManager.storedToUniqueConstraints}) into
   * `this.tableSchema.uniqueConstraints`, deduped against whatever the local DDL
   * already carries by {@link uniqueConstraintKey}. Idempotent. This is what keeps
   * {@link resolveSecondaryUniqueDecision} armed on opens where no `CREATE TABLE` /
   * `CREATE UNIQUE INDEX` DDL re-runs (the documented hydrate warm-restart flow),
   * and on re-declares that replay only the CREATE TABLE half.
   */
  private attachPersistedUniqueConstraints(storedSchema: StoredTableSchema): void {
    const persisted = this.schemaManager.storedToUniqueConstraints(storedSchema);
    if (!persisted) return;
    const existing = this.tableSchema.uniqueConstraints ?? [];
    const seen = new Set(existing.map(uniqueConstraintKey));
    const additions = persisted.filter(uc => !seen.has(uniqueConstraintKey(uc)));
    if (additions.length === 0) return;
    // Same copy-on-write pattern as the addIndex mirror: this vtab's enforcement
    // reads its OWN tableSchema reference, so replacing it never mutates the
    // schema object Quereus holds in its catalog.
    this.tableSchema = {
      ...this.tableSchema,
      uniqueConstraints: [...existing, ...additions],
    };
  }

  /**
   * Decide which secondary UNIQUE constraints need a synthesized backing index tree, and
   * return one descriptor per such constraint. A constraint is EXCLUDED when:
   *   - it is partial (`predicate !== undefined`, from `CREATE UNIQUE INDEX … WHERE …`) —
   *     never point-enforced here, matching the probe's own filter;
   *   - its columns match the PRIMARY KEY as a set — already structural (the tree key);
   *   - its columns match a declared index with no predicate as a set — reuse that tree (covers
   *     a `derivedFromIndex` UNIQUE index and any plain index over the same columns), so we
   *     never build a second tree for the same key. A partial declared index does not count: it
   *     holds only the rows its predicate admits, so a duplicate among the others would pass.
   * Everything else gets a descriptor with a reserved `_uniq_`-prefixed name (the prefix
   * is reserved for enforcement trees and must not collide with a user index) and the
   * constraint's columns in declared order. Two constraints over the same column set
   * collapse to one descriptor.
   *
   * Set matching within this one resolved schema is positional ({@link columnSetKey});
   * the descriptor's NAME is not, because it becomes the tree's URI and so outlives this
   * schema's column numbering — it is derived from the columns' names
   * ({@link uniqueEnforcementTreeName}), so a re-declare that reorders the table's
   * columns resolves to the same tree. Trees under the retired positional names
   * (`_uniq_1`) are left unreferenced in storage; a renamed tree starts empty and is
   * rebuilt from the table by {@link ensureUniquePopulated} on its first probe.
   */
  private buildUniqueEnforcementIndexes(storedSchema: StoredTableSchema): StoredIndexSchema[] {
    const constraints = this.tableSchema.uniqueConstraints;
    if (!constraints || constraints.length === 0) return [];

    const pkKey = columnSetKey(storedSchema.primaryKeyDefinition.map(pk => pk.index));
    const declaredKeys = new Set(
      storedSchema.indexes
        .filter(holdsEveryRow)
        .map(idx => columnSetKey(idx.columns.map(c => c.index))),
    );

    const synthesized: StoredIndexSchema[] = [];
    const seen = new Set<string>();
    for (const uc of constraints) {
      if (uc.predicate !== undefined || uc.columns.length === 0) continue;
      const setKey = columnSetKey(uc.columns);
      if (setKey === pkKey) continue;
      if (declaredKeys.has(setKey)) continue;
      if (seen.has(setKey)) continue;
      seen.add(setKey);
      synthesized.push({
        name: uniqueEnforcementTreeName(uc.columns.map(index => this.columnNameAt(storedSchema, index))),
        columns: uc.columns.map(index => ({ index })),
      });
    }
    return synthesized;
  }

  /** The declared name of the column at `index` in `storedSchema`; a constraint that addresses a position the schema lacks is corrupt, not NULL-keyed. */
  private columnNameAt(storedSchema: StoredTableSchema, index: number): string {
    const column = storedSchema.columns[index];
    if (column === undefined) {
      throw new Error(
        `Table '${this.tableName}': unique constraint addresses column position ${index}, ` +
        `which is out of range for its ${storedSchema.columns.length} columns`
      );
    }
    return column.name;
  }

  /**
   * Resolve the index tree that enforces `uc`, or undefined if none can be resolved. A
   * DECLARED index (in `schema.indexes`) is preferred over a synthesized `_uniq_` tree
   * covering the same columns, so a real `CREATE UNIQUE INDEX` wins if one lands on the
   * same column set as an already-synthesized plain UNIQUE. A partial declared index never
   * enforces: it holds only the rows its predicate admits ({@link holdsEveryRow}).
   * `synthesized` flags whether the resolved tree may need one-time backfill (see
   * {@link ensureUniquePopulated}).
   *
   * NOTE: when both a declared index and a synthesized tree cover the same columns, both
   * are still maintained on every DML (double writes to redundant trees). This can only
   * arise from `CREATE UNIQUE INDEX` over columns already carrying a plain UNIQUE — a
   * degenerate, rare DDL shape. If it ever shows up as a cost, drop the synthesized
   * descriptor from the maintained set when a declared index subsumes it.
   */
  private resolveEnforcingIndex(
    uc: { columns: readonly number[] },
  ): { descriptor: StoredIndexSchema; tree: Tree<string, IndexEntry>; synthesized: boolean } | undefined {
    if (!this.indexManager) return undefined;
    const setKey = columnSetKey(uc.columns);

    for (const idx of this.indexManager.getDeclaredIndexes().filter(holdsEveryRow)) {
      if (columnSetKey(idx.columns.map(c => c.index)) === setKey) {
        const tree = this.indexManager.getIndexTree(idx.name);
        if (tree) return { descriptor: idx, tree, synthesized: false };
      }
    }
    for (const idx of this.uniqueEnforcementIndexes) {
      if (columnSetKey(idx.columns.map(c => c.index)) === setKey) {
        const tree = this.indexManager.getIndexTree(idx.name);
        if (tree) return { descriptor: idx, tree, synthesized: true };
      }
    }
    return undefined;
  }

  /**
   * One-time backfill of a synthesized unique tree from the existing main-table rows.
   *
   * A table CREATED under this build maintains its unique tree from the first insert, so
   * the tree is always in sync and this is a fast no-op (guarded by the empty check). The
   * case that needs backfill is a table whose rows were written by an OLDER build that
   * never maintained such a tree: the tree is empty while the main table is populated, so
   * a probe would find no collision and silently admit a duplicate. Scan the main table
   * once and stage each non-exempt row's entry into the unique tree IN ISOLATION (stage +
   * sync only, never touching the caller's staged main-table mutations), mirroring
   * addIndex's populate loop. O(rows) once per tree per process lifetime.
   *
   * NOTE: a table whose unique columns are NULL in every row leaves the tree
   * legitimately empty (NULL rows are constraint-exempt and stage no entry), so this
   * cheap no-op-staging scan re-runs on every cold start until a non-null row exists. If
   * that ever matters, persist a "built" marker and check it here instead of emptiness.
   */
  private async ensureUniquePopulated(
    descriptor: StoredIndexSchema,
    tree: Tree<string, IndexEntry>,
  ): Promise<void> {
    if (this.populatedUniqueTrees.has(descriptor.name)) return;
    if (!this.collection || !this.rowCodec || !this.indexManager) return;

    // No rows to copy means every step below is a no-op reached the expensive way: two
    // cache-bypassing refreshes and a walk, to stage nothing. Checked before tree.update()
    // for that reason — the probe that called this refreshes the tree itself either way,
    // so skipping ahead costs the probe no freshness.
    //
    // Soundness here is NOT hasNoRowsToBackfill's (that argues about unindexed rows; a
    // missed populate on THIS path would instead admit a duplicate). The argument is:
    // the probe reads the tree after tree.update(), so entries any writer running this
    // build maintained are visible without a populate at all. Populate exists only for
    // rows an OLDER build wrote past an unmaintained tree — and those are collidable
    // only against rows this connection can see. An empty live view means it sees none.
    // The residual hole (a stale view missing an old-build sibling's rows) is the
    // pre-existing shape of this guard, which already ran once per tree per process and
    // never re-checked after that first probe.
    //
    // Deliberately does NOT mark the tree populated: nothing was verified, so a later
    // probe over a by-then-populated table still gets its one backfill.
    // NOTE: re-checked per probed row while the table is empty; that is a cached first()
    // read and the table stops being empty after one insert. If an empty-table DML burst
    // ever shows up in a profile, memoize the emptiness answer until the first stage.
    if (await this.hasNoRowsToBackfill()) return;

    await this.refreshLive(tree);
    // Emptiness is "the first path is not ON an entry" — isValid() only reports whether
    // a path survived a concurrent mutation (its version), NOT whether it points at a
    // row, so at()===undefined is the on-entry signal (an empty tree's first() is
    // version-valid but sits on no entry).
    const treeEmpty = tree.at(await tree.first()) === undefined;
    if (treeEmpty) {
      await this.populateUniqueTree(descriptor, tree);
    }
    this.populatedUniqueTrees.add(descriptor.name);
  }

  /**
   * Stage one entry per current row of the table into the synthesized unique tree `tree` and
   * flush it, in isolation from whatever the caller has staged elsewhere — the same populate
   * loop as addIndex's. NULL-bearing rows are exempt from the constraint and stage no entry,
   * matching the probe's null-exemption (and keeping an all-null tree legitimately empty).
   */
  private async populateUniqueTree(descriptor: StoredIndexSchema, tree: Tree<string, IndexEntry>): Promise<void> {
    if (!this.collection || !this.rowCodec || !this.indexManager) return;
    // NOTE: the refresh degrades in offline mode but the `tree.sync()` below still needs the cohort, so
    // the first write probing a synthesized tree an older build left empty fails while the cohort is
    // unreachable (and succeeds once it is reachable). Only tables an older build wrote reach this; if
    // offline writes to such tables matter, stage the populate into the caller's transaction instead.
    await this.refreshLive(this.collection);
    for await (const { row, primaryKey } of walkDecodedRows(this.collection, this.rowCodec)) {
      if (hasNullIndexValue(descriptor, row)) {
        continue;
      }
      const treeKey = indexEntryKey(this.indexManager.createIndexKey(descriptor, row), primaryKey);
      await tree.stage([[treeKey, [treeKey, primaryKey]]]);
    }
    await tree.sync();
  }

  /**
   * Defensive full-scan fallback for a single UNIQUE constraint whose enforcing tree
   * could not be resolved (should not happen — logged by the caller). Retains the
   * pre-index behaviour: compare every existing row's serialized unique key against the
   * new row's, honouring `excludeKeys`. Collects every colliding row (not just the
   * first) so a REPLACE resolution can evict them all.
   */
  private async scanUniqueConstraint(
    uc: { columns: readonly number[] },
    values: Row,
    excludeKeys?: ReadonlySet<string>,
  ): Promise<UniqueCollision[]> {
    if (!this.collection || !this.rowCodec) return [];
    const key = this.uniqueKeyFor(uc.columns, values);
    const collisions: UniqueCollision[] = [];
    for await (const path of this.collection.range(new KeyRange<string>(undefined, undefined, true))) {
      if (!this.collection.isValid(path)) continue;
      const entry = this.collection.at(path) as StoredRowEntry | undefined;
      if (!entry || entry.length < 2) continue;
      if (excludeKeys?.has(entry[0]!)) continue;
      const existing = this.rowCodec.decodeRow(entry[1]);
      if (this.uniqueKeyFor(uc.columns, existing) === key) {
        collisions.push({ pk: entry[0], row: existing, entry });
      }
    }
    return collisions;
  }

  /**
   * All existing rows a single secondary UNIQUE constraint would collide with if
   * `values` were written — each with its primary key, so a REPLACE resolution can
   * evict it. More than one collision is possible when the tree admitted duplicates
   * before the constraint was enforced (CREATE UNIQUE INDEX over duplicate data, or
   * rows written by a build that predates the constraint).
   *
   * The probe is a POINT PROBE of the constraint's backing index tree (the reused
   * declared index, or a synthesized `_uniq_` tree) rather than a full table scan —
   * ~O(log n) per constraint per row instead of O(rows). The tree is refreshed
   * (`update()`) for a LIVE read so the probe sees rows staged earlier in THIS
   * transaction plus committed rows; that is what makes two writes sharing a unique
   * value within one transaction collide exactly as a cross-transaction duplicate does
   * (the same immediate semantics PK uniqueness has, and the reason it does NOT read the
   * committed snapshot). `excludeKeys` holds the primary keys that must not count as
   * live collisions — see {@link resolveSecondaryUniqueDecision}.
   */
  private async probeUniqueConstraint(
    uc: UniqueConstraintSchema,
    values: Row,
    excludeKeys?: ReadonlySet<string>,
  ): Promise<UniqueCollision[]> {
    if (!this.collection || !this.rowCodec || !this.indexManager) return [];
    const enforcing = this.resolveEnforcingIndex(uc);
    if (!enforcing) {
      // Should not happen: buildUniqueEnforcementIndexes synthesizes a tree for every
      // point-enforceable constraint. Fall back to a full scan for this constraint
      // rather than silently skip enforcement.
      log(
        `WARN: no enforcing index for UNIQUE(${uc.columns.join(',')}) on ` +
        `'${this.tableName}'; falling back to full scan`,
      );
      return this.scanUniqueConstraint(uc, values, excludeKeys);
    }

    const { descriptor, tree, synthesized } = enforcing;
    if (synthesized) {
      await this.ensureUniquePopulated(descriptor, tree);
    }
    await this.refreshLive(tree);
    const probeKey = this.indexManager.createIndexKey(descriptor, values);
    // The index range is read whole, as one value, before any row is: the offline drain changes
    // both trees beneath this probe (docs/internals.md §The offline queue), and a scan held open
    // across the row reads would throw for that change once it had yielded.
    const hits = await this.indexManager.findByIndexIn(tree, probeKey);
    const collisions: UniqueCollision[] = [];
    for (const pk of hits) {
      if (excludeKeys?.has(pk)) continue;
      const entry = await this.collection.get(pk) as StoredRowEntry | undefined;
      if (!entry || entry.length < 2) continue;
      collisions.push({ pk, row: this.rowCodec.decodeRow(entry[1]), entry });
    }
    return collisions;
  }

  /**
   * Effective conflict action for a uniqueness collision: the statement-level
   * `OR <action>` clause first, else the action declared on the violated rule itself
   * (`… on conflict <action>`), else ABORT. The engine passes `undefined` when the
   * statement carries no OR clause precisely so the vtab can fall back to the
   * schema-declared action (see processInsertRow in quereus's dml-executor); the
   * memory module resolves the same `onConflict ?? declared ?? ABORT` chain.
   *
   * NOTE: FAIL and ROLLBACK resolve here but are honoured only as ABORT. The engine
   * picks the FAIL/ROLLBACK unwind branch from the error SUBCLASS
   * (`FailConflictError` / `RollbackConflictError`), which its
   * `translateConflictError` synthesizes only from the STATEMENT-level clause — a
   * vtab returning `{status: 'constraint'}` always lands on plain ABORT, and neither
   * subclass is exported for the vtab to throw. The engine's own memory module has
   * exactly the same limitation, so parity with it is the bar taken here.
   */
  private resolveConflictAction(
    stmt: ConflictResolution | undefined,
    declared: ConflictResolution | undefined,
  ): ConflictResolution {
    return stmt ?? declared ?? ConflictResolution.ABORT;
  }

  /**
   * The PRIMARY KEY's declared conflict action: a table-level
   * `primary key (…) on conflict <action>` first, else the column-level action on
   * ANY PK column (`Id integer primary key on conflict <action>`), else undefined.
   *
   * NOTE: mirrors quereus's `resolvePkDefaultConflict` (src/schema/table.ts), which
   * is not exported from the package entry point — the same few-line duplication its
   * own doc comment notes for the quereus-store and quereus-isolation packages. Keep
   * in sync with that upstream rule.
   */
  private pkDeclaredConflict(): ConflictResolution | undefined {
    if (this.tableSchema.primaryKeyDefaultConflict !== undefined) {
      return this.tableSchema.primaryKeyDefaultConflict;
    }
    for (const def of this.tableSchema.primaryKeyDefinition) {
      const col = this.tableSchema.columns[def.index];
      if (col?.defaultConflict !== undefined) return col.defaultConflict;
    }
    return undefined;
  }

  /**
   * Decide an UPDATE's PRIMARY KEY move onto `newKey` under the resolved PK action
   * ({@link resolveConflictAction}: statement-level OR > the PK's own declared
   * action > ABORT; quereus has no `update or <action>` grammar, so for UPDATE the
   * declared action is what makes IGNORE/REPLACE reachable).
   *
   * Staging is an upsert, so this pre-stage `get()` is the only thing that notices
   * the moving row is about to land on a key a DIFFERENT row already occupies (the
   * caller only calls this when `oldKey !== newKey`). Nothing is staged here — the
   * caller resolves the secondary UNIQUE constraints against this outcome first and
   * stages once both decisions are in, so a rejection on either front leaves the
   * trees untouched.
   *
   * Both paths still resolve the secondary UNIQUE constraints after a PK REPLACE
   * (SQLite's semantics), reporting `replacedRow` and `evictedRows` together when both
   * apply — the executor handles the pair (see quereus's common/types.ts on their
   * co-occurrence). Quereus's memory module does the same from 4.20.1 on.
   */
  private async resolvePkMoveDecision(
    newKey: string,
    stmtOnConflict: ConflictResolution | undefined,
  ): Promise<PkMoveDecision> {
    if (!this.collection || !this.rowCodec) {
      throw new Error('Table not initialized');
    }
    const existing = await this.collection.get(newKey) as StoredRowEntry | undefined;
    if (existing === undefined) return { kind: 'clear' };

    // Decode the displaced row once from the entry value [pk, encoded].
    const existingRow = this.rowCodec.decodeRow(existing[1]);
    const onConflict = this.resolveConflictAction(stmtOnConflict, this.pkDeclaredConflict());

    // IGNORE: leave both rows put — the moving row stays at oldKey, the row at
    // newKey is untouched.
    if (onConflict === ConflictResolution.IGNORE) return { kind: 'swallow' };
    if (onConflict === ConflictResolution.REPLACE) return { kind: 'displace', row: existingRow, entry: existing };

    // ABORT (default; FAIL/ROLLBACK land here too — see resolveConflictAction):
    // reject the move structurally rather than throwing.
    return {
      kind: 'blocked',
      result: {
        status: 'constraint',
        constraint: 'unique',
        message: this.uniqueConstraintMessage(),
        existingRow,
      },
    };
  }

  /**
   * Decide how a DML row resolves against every SECONDARY UNIQUE constraint, with
   * the conflict action resolved PER CONSTRAINT ({@link resolveConflictAction}:
   * statement-level OR > the constraint's own declared action > ABORT). Optimystic
   * enforces only the PRIMARY KEY structurally (it is the tree key); every other
   * declared UNIQUE constraint is decided here, mirroring the in-memory vtab. The
   * control schema's single-use `StampId` (and nullable `MemberPrivateKey`)
   * anti-replay columns depend on this enforcement.
   *
   * SQL semantics honoured: a partial UNIQUE (carrying a `predicate`, synthesized
   * from `CREATE UNIQUE INDEX … WHERE …`) is skipped, and a row is exempt from a
   * constraint when ANY of that constraint's columns is NULL (multiple NULLs are
   * allowed).
   *
   * Decision shape: EVERY binding constraint is probed and its action resolved
   * BEFORE anything is staged, so a blocking outcome (ABORT/FAIL/ROLLBACK) stages
   * nothing — statement atomicity never depends on undoing a partial eviction.
   * Constraints are processed in declared order and the first IGNORE or blocking
   * hit decides the row, matching the memory module; a REPLACE hit accumulates its
   * colliding rows and keeps scanning, so several constraints can each displace a
   * different row in one write (the caller stages the evictions via
   * {@link applyUniqueEvictions}).
   *
   * `excludeKeys` are the primary keys that must NOT count as live collisions:
   * the row an UPDATE is rewriting (it cannot conflict with itself) and, on a PK
   * move the {@link resolvePkMoveDecision} resolved to REPLACE, the row about to
   * be displaced at the target key — it is on its way out, so counting it would
   * reject (or swallow) a write that is in fact legal. That is why the PK-move
   * decision is taken FIRST and fed in here.
   *
   * NOTE: one deliberate divergence from the memory module in a degenerate
   * mixed-action shape (an earlier constraint resolves REPLACE, a later one IGNORE,
   * both colliding): memory physically deletes the REPLACE collision and THEN
   * swallows the write — and the DML executor skips its delete pipeline for
   * evictions reported on a row-less result, leaving those deletes untracked. Here
   * the swallow discards the pending evictions instead, so a swallowed write
   * changes nothing at all.
   */
  private async resolveSecondaryUniqueDecision(
    values: Row,
    stmtOnConflict: ConflictResolution | undefined,
    excludeKeys?: ReadonlySet<string>,
  ): Promise<SecondaryUniqueDecision> {
    const constraints = this.tableSchema.uniqueConstraints;
    if (!constraints || constraints.length === 0) return { kind: 'clear' };
    if (!this.collection || !this.rowCodec || !this.indexManager) return { kind: 'clear' };

    // Only the constraints that actually bind THIS row: non-partial, every column
    // present and non-null (a NULL-bearing row is exempt and never probes).
    const active = constraints.filter(uc =>
      uc.predicate === undefined && uc.columns.length > 0
      && uc.columns.every(ci => values[ci] !== null && values[ci] !== undefined));

    // Keyed by PK so one row violating two REPLACE-resolved constraints evicts once.
    const evictable = new Map<string, UniqueCollision>();
    for (const uc of active) {
      const collisions = await this.probeUniqueConstraint(uc, values, excludeKeys);
      if (collisions.length === 0) continue;
      const effective = this.resolveConflictAction(stmtOnConflict, uc.defaultConflict);
      if (effective === ConflictResolution.IGNORE) {
        return { kind: 'swallow' };
      }
      if (effective === ConflictResolution.REPLACE) {
        for (const collision of collisions) evictable.set(collision.pk, collision);
        continue;
      }
      // ABORT — and FAIL/ROLLBACK, honoured as ABORT (see resolveConflictAction).
      return {
        kind: 'blocked',
        result: {
          status: 'constraint',
          constraint: 'unique',
          message: this.uniqueConstraintMessage(uc.columns),
          existingRow: collisions[0]!.row,
        },
      };
    }
    if (evictable.size > 0) {
      return { kind: 'evict', collisions: [...evictable.values()] };
    }
    return { kind: 'clear' };
  }

  /**
   * Stage the physical removal of every REPLACE-evicted row — clear its main-table
   * slot and delete its index entries, exactly as the `case 'delete'` arm does —
   * and return the evicted rows for {@link UpdateResult}'s `evictedRows`, so the
   * DML executor runs its full delete pipeline (change-tracking, row-time
   * maintenance, FK cascade, delete auto-events) for each before the new row's own
   * bookkeeping. The caller must {@link markDirtyTrees} first so a rollback
   * restores the evicted rows, and must stage its own write AFTER (evict-then-write
   * journal order). Each eviction's main-table delete is guarded {@link unchangedOrAbsent}
   * on the collision's stored entry: its index deletes were computed from that image, so a
   * rival's concurrent change to the evicted row refuses this writer rather than
   * leaving the rival's index entries orphaned — while an evicted row a rival already
   * removed is accepted as gone, which is the REPLACE's intent for it, and the
   * replacement row then lands.
   */
  private async applyUniqueEvictions(
    collisions: readonly UniqueCollision[],
    transactor?: ITransactor,
  ): Promise<Row[]> {
    if (!this.collection || !this.indexManager) {
      throw new Error('Table not initialized');
    }
    const evicted: Row[] = [];
    for (const { pk, row, entry } of collisions) {
      await this.collection.stage([[pk, undefined, unchangedOrAbsent(entry)]]);
      await this.indexManager.deleteIndexEntries(row, pk, transactor);
      if (this.blobReferences) await this.blobReferences.stageDelete(row, pk);
      evicted.push(row);
    }
    return evicted;
  }

  /**
   * Fetch the pre-write row image an UPDATE or DELETE is about to replace — decoded,
   * and as stored — or throw if the collection has no row at that key.
   *
   * Both write paths need the decoded row so {@link IndexManager} can compute the old
   * index-tree keys, and the stored entry so the main-table action can be guarded
   * {@link unchanged} on it. Both must read it BEFORE any `collection.stage()` call,
   * which clears or overwrites the slot. `collection.get()` reads staged-this-tx +
   * committed state, so chained writes within one transaction see the right image —
   * and a later statement's guard expects the earlier statement's staged entry, which
   * replay, re-running the actions in order, has put there.
   *
   * A miss means the engine and the collection disagree about what exists. The
   * alternative — fabricating an image from the key tuple (one cell per PK column, not
   * a full row) — would feed index maintenance wrong-shape data and corrupt index
   * entries silently, so this fails loudly instead. `keyValues` is typed as the tuple
   * precisely so a full row cannot be handed over here by mistake; see
   * test/oldkeyvalues-compact-shape.spec.ts "missing pre-write row".
   */
  private async requirePreWriteRow(
    operation: 'UPDATE' | 'DELETE',
    key: string,
    keyValues: PrimaryKeyTuple,
  ): Promise<PreWriteImage> {
    if (!this.collection || !this.rowCodec) {
      throw new Error('Table not initialized');
    }
    const entry = await this.collection.get(key) as StoredRowEntry | undefined;
    if (!entry) {
      throw new QuereusError(
        `${operation} could not find the pre-write row in table ${this.tableSchema.name} ` +
        `at primary key ${formatKeyValues(keyValues)} — the engine and the collection ` +
        `disagree about what exists.`,
        StatusCode.ERROR,
      );
    }
    return { row: this.rowCodec.decodeRow(entry[1]), entry };
  }

  /**
   * Whether the row at `key` is gone because this table's delete arm already removed it in this
   * transaction. The source scan can yield a row that an earlier row of the same statement then
   * removes through a self-referencing cascade, and the engine's answer for that is "not found"
   * (`ok` with no row). Any other miss still throws in {@link requirePreWriteRow}: a transient read
   * miss answered as "not found" would lose the delete silently. A key put back since is present, so
   * it is deleted as usual, and a savepoint rollback leaving a stale key changes nothing for the same
   * reason.
   */
  private async removedEarlierInTransaction(key: string, transaction: TransactionState | null): Promise<boolean> {
    if (!transaction || !this.removedKeys.get(transaction)?.has(key)) return false;
    return !(await this.collection?.get(key));
  }

  private noteRemovedInTransaction(key: string, transaction: TransactionState | null): void {
    if (!transaction) return;
    const removed = this.removedKeys.get(transaction);
    if (removed) removed.add(key);
    else this.removedKeys.set(transaction, new Set([key]));
  }

  /**
   * Performs an INSERT, UPDATE, or DELETE operation
   */
  async update(args: UpdateArgs): Promise<UpdateResult> {
    // `args.oldKeyValues` is deliberately NOT destructured: an unbranded binding of the
    // key tuple sitting in scope is exactly the shape that gets handed to a row-taking
    // method by mistake. Each write case below converts it to a PrimaryKeyTuple and
    // binds only that. See schema/key-tuples.ts.
    const { operation, values, mutationStatement } = args;

    // Ensure connection is registered
    await this.ensureConnectionRegistered();

    // Wait for initialization if needed
    if (!this.isInitialized) {
      await this.initialize();
    }

    if (!this.collection || !this.rowCodec || !this.indexManager) {
      throw new Error('Table not initialized');
    }

    // Capture the mutation statement if provided (for transaction replication).
    // Await so recording lands in the session's statement array BEFORE any
    // collection.stage below (deterministic snapshot timing) and so a recording
    // failure aborts this DML instead of committing a record missing a statement.
    // NOTE: this await must stay ABOVE every collection.stage in this method.
    // addStatement is what drives coordinator.applyActions, which captures pre-stage
    // tracker state for rollback — for every collection registered since the last
    // call, not only on the transaction's first. Reordering a stage above it reopens
    // the non-deterministic-snapshot race and breaks session-mode rollback.
    // NOTE: recording precedes every throw below (requirePreWriteRow, the
    // 'requires values'/'requires old key values' guards), so a DML that fails
    // leaves its statement in the session record. Harmless today because the
    // engine aborts the transaction on a DML error, discarding the record. If a
    // caller ever swallows a DML error and commits anyway, that record replicates
    // a statement that never applied — at which point recording must move below
    // the guards, or the bridge needs a drop-last-statement on failure.
    if (mutationStatement) {
      await this.txnBridge.addStatement(mutationStatement);
    }

    const txnState = this.txnBridge.getCurrentTransaction();

    // Ahead of every arm's staging, DELETE's included: the statement's decisions against other rows
    // and its lane (classified over this table's schema, tags included) are recorded once per
    // description (the bridge keys on the object), and a statement that then fails is discarded with
    // its rows by the statement savepoint's rollback.
    this.txnBridge.noteWriteDescription(args.writeScope, this.tableSchema);

    try {
      switch (operation) {
        case 'insert':
          if (!values) {
            throw new Error('INSERT requires values');
          }
          {
            const insertKey = this.rowCodec.extractPrimaryKey(values);

            // Staging is an upsert, so a pre-stage get() is the only thing that
            // notices a duplicate key before it would silently overwrite the
            // existing entry. The get sees rows staged earlier in this
            // transaction and rows committed by prior ones. On a hit we RETURN a
            // structured constraint/ok result (never throw) so the engine can
            // apply SQL conflict semantics — IGNORE, REPLACE, or ON CONFLICT
            // upsert — per the contract in dml-executor's processInsertRow.
            const existing = await this.collection.get(insertKey) as StoredRowEntry | undefined;
            if (existing !== undefined) {
              // Decode the displaced row once from the entry value [pk, encoded];
              // reuse the entry already fetched above — do not re-read.
              const existingRow = this.rowCodec.decodeRow(existing[1]);
              // Statement-level OR wins; else the action declared on the PK
              // itself; else ABORT (see resolveConflictAction).
              const onConflict = this.resolveConflictAction(args.onConflict, this.pkDeclaredConflict());

              if (onConflict === ConflictResolution.IGNORE) {
                // INSERT OR IGNORE / ON CONFLICT DO NOTHING: preserve the
                // original row and stage nothing.
                return { status: 'ok' };
              }

              if (onConflict === ConflictResolution.REPLACE) {
                // INSERT OR REPLACE: overwrite the row in place. The replacement is a
                // new row image at the SAME key, so it must clear every secondary
                // UNIQUE constraint exactly as a fresh insert does — excluding the row
                // it overwrites, which is on its way out and cannot conflict with its
                // own replacement (the UPDATE arm excludes oldKey for the same reason).
                // Decided BEFORE anything is staged: without this probe the only thing
                // standing between the replacement and a rival holding the value is the
                // concurrency guard below, which refuses — and re-refuses on every retry
                // — a collision this snapshot can plainly see.
                const uniqueDecision = await this.resolveSecondaryUniqueDecision(
                  values, args.onConflict, new Set([insertKey]));
                if (uniqueDecision.kind === 'blocked') {
                  return uniqueDecision.result;
                }
                if (uniqueDecision.kind === 'swallow') {
                  // A secondary constraint resolved IGNORE: the existing row at
                  // insertKey stays as it was and nothing is staged.
                  return { status: 'ok' };
                }

                const replacementEncoded = this.rowCodec.encodeRow(values);
                this.markDirtyTrees();

                // REPLACE-resolved secondary collisions evict first (evict-then-write),
                // so the new entry's unique guard below finds its value range free.
                const evictedRows = uniqueDecision.kind === 'evict'
                  ? await this.applyUniqueEvictions(uniqueDecision.collisions, txnState?.transactor)
                  : [];

                // Same PK, so only changed indexed columns restage via updateIndexEntries —
                // computed from `existingRow`, so the replacement is guarded on that entry:
                // a rival that changes or removes the row first refuses this writer instead
                // of letting the replacement land beside an index delta for a row image the
                // collection no longer holds. Two machines running the same self-independent
                // `insert or replace into Settings …` is the idempotent-upsert pattern: the
                // guard then also accepts a rival that already wrote exactly this row (see
                // rewriteGuard). The index deletes computed from the displaced image find
                // nothing when the rival made the same replace, and the new entries are equal.
                await this.collection.stage([[insertKey, [insertKey, replacementEncoded], this.rewriteGuard(args.writeScope, 'insert', existing)]]);
                await this.indexManager.updateIndexEntries(
                  existingRow,
                  values,
                  insertKey,
                  insertKey,
                  txnState?.transactor,
                  this.guardedUniqueIndexes(values),
                );
                if (this.blobReferences) await this.blobReferences.stageUpdate(existingRow, values, insertKey, insertKey);
                this.recordWriteFacts(args.writeScope, 'insert', insertKey, values);
                // replacedRow (the same-PK slot) and evictedRows (rows at OTHER PKs)
                // co-occur here; the executor runs each eviction's delete pipeline
                // before modelling the replacement as an update of replacedRow.
                return {
                  status: 'ok',
                  row: values,
                  replacedRow: existingRow,
                  ...(evictedRows.length > 0 ? { evictedRows } : {}),
                };
              }

              // ABORT (default) / FAIL / ROLLBACK: report the violation
              // structurally. The engine's translateConflictError maps it to the
              // right subclass for FAIL/ROLLBACK, and when an ON CONFLICT (pk) DO
              // UPDATE/NOTHING clause is present it drives the upsert from
              // existingRow. The vtab no longer throws for these modes.
              return {
                status: 'constraint',
                constraint: 'unique',
                message: this.uniqueConstraintMessage(),
                existingRow,
              };
            }

            // PK is clear; now resolve any SECONDARY UNIQUE constraints (the tree
            // only guards the PK), each under its own declared action — e.g. the
            // control schema's single-use StampId column blocks, while a constraint
            // declared `on conflict replace` evicts the colliding row instead.
            const uniqueDecision = await this.resolveSecondaryUniqueDecision(values, args.onConflict);
            if (uniqueDecision.kind === 'blocked') {
              return uniqueDecision.result;
            }
            if (uniqueDecision.kind === 'swallow') {
              // IGNORE: preserve the existing row(s) and stage nothing.
              return { status: 'ok' };
            }

            const encodedRow = this.rowCodec.encodeRow(values);

            // Snapshot the trees before staging so a rollback can revert exactly
            // this mutation (flushed at commit / restored on rollback).
            this.markDirtyTrees();

            // REPLACE against a secondary UNIQUE: evict each colliding row at its
            // own PK before the new row lands (evict-then-write journal order).
            const evictedRows = uniqueDecision.kind === 'evict'
              ? await this.applyUniqueEvictions(uniqueDecision.collisions, txnState?.transactor)
              : [];

            // The probe above only proves the key is clear in THIS writer's snapshot; a
            // rival committing the same key concurrently would otherwise be silently
            // overwritten when the losing commit's conflict replay re-runs this staged
            // action as a bare upsert. Carry the INSERT's intent on the entry so the
            // replace handler re-makes the decision on every replay, against the newest
            // adopted committed state (see TreeEntryGuard). The intent is 'absent' under
            // EVERY resolved conflict action — ABORT (default; FAIL/ROLLBACK honoured as
            // ABORT), IGNORE and REPLACE alike — so a rival taking the key first refuses
            // the loser with the ordinary UNIQUE constraint error, and the disposition is
            // honoured by the sequential retry, whose probe then sees the rival's row:
            //  - IGNORE is NOT 'keepExisting': that kind skips only the main-tree entry
            //    at replay, while the index entries staged below replay independently
            //    and would land beside the rival's row, an entry no row implies.
            //  - REPLACE is NOT unguarded: an overwrite at replay would displace the
            //    rival's row without the index deletes a sequential REPLACE stages for
            //    it, leaving the rival's index entries orphaned.
            //  - ON CONFLICT (pk) DO UPDATE whose probe found no row is covered too:
            //    under concurrency the statement REFUSES rather than performing the
            //    upsert the sequential path would have; the retry takes the update arm.
            // Do not try to re-run SQL semantics inside the replay. One acceptance IS
            // re-made there, because it needs no SQL: a rival's row EQUAL to this one, under
            // a statement that said a present row is not an error (`or ignore`, `or
            // replace`, `on conflict do nothing` on the key) or on a content-keyed table,
            // is this write already made, and `absentOrEqual` skips it (see insertGuard).
            // Stage the row in the main table. Entry format: [primaryKey, encodedRow]
            await this.collection.stage([[insertKey, [insertKey, encodedRow], this.insertGuard(args.writeScope)]]);

            // Stage into all indexes. UNIQUE-enforcing index trees whose value this row
            // occupies carry the concurrency guard so a rival that commits the same value
            // under a different PK refuses the loser at replay (see guardedUniqueIndexes) —
            // a REPLACE-resolved constraint's tree included, its eviction staged above so the
            // range holds nothing this snapshot saw.
            await this.indexManager.insertIndexEntries(
              values,
              insertKey,
              txnState?.transactor,
              this.guardedUniqueIndexes(values),
            );
            if (this.blobReferences) await this.blobReferences.stageInsert(values, insertKey);
            this.recordWriteFacts(args.writeScope, 'insert', insertKey, values);

            return { status: 'ok', row: values, ...(evictedRows.length > 0 ? { evictedRows } : {}) };
          }

        case 'update':
          if (!values) {
            throw new Error('UPDATE requires values');
          }
          if (!args.oldKeyValues) {
            throw new Error('UPDATE requires old key values');
          }
          {
            // `oldKeyValues` is the key tuple (quereus's UpdateArgs contract,
            // vtab/table.ts), NOT a full row — see schema/key-tuples.ts. The
            // conversion stays HERE, after the guard and after addStatement, so the
            // arity error keeps its current ordering relative to both.
            const oldKeyTuple = this.rowCodec.asPrimaryKeyTuple(args.oldKeyValues);
            const oldKey = this.rowCodec.createPrimaryKey(oldKeyTuple);
            const newKey = this.rowCodec.extractPrimaryKey(values);

            // Must precede every collection.stage() below — see requirePreWriteRow.
            const { row: oldRow, entry: oldEntry } = await this.requirePreWriteRow('UPDATE', oldKey, oldKeyTuple);
            // Over the stored entry, so a column this machine's description does not name
            // keeps its value; the `unchanged` guards below hold that entry still.
            const encodedRow = this.rowCodec.encodeRow(values, oldEntry[1]);

            // Decide the PK move FIRST when the key changes: its outcome is an
            // input to the secondary-UNIQUE probe below. A REPLACE removes the row
            // at newKey, so that row must not be counted as a live secondary
            // collision (it would otherwise reject — or silently swallow — a move
            // that is legal), and a swallowed/rejected move needs no probe at all.
            const pkMove: PkMoveDecision = oldKey !== newKey
              ? await this.resolvePkMoveDecision(newKey, args.onConflict)
              : { kind: 'clear' };
            if (pkMove.kind === 'blocked') {
              return pkMove.result;
            }
            if (pkMove.kind === 'swallow') {
              // Stage nothing and skip markDirtyTrees so the ignored move costs nothing.
              return { status: 'ok' };
            }

            // Resolve SECONDARY UNIQUE constraints against the post-update values
            // BEFORE any staging, each under its own declared action, mirroring the
            // INSERT path. Excluded from the probe: the row being updated (it cannot
            // conflict with itself) and, on a displacing move, the row leaving
            // newKey. Nothing is staged until every blocking decision is in, so a
            // rejection on either front leaves the trees untouched.
            const excludeKeys = new Set([oldKey]);
            if (pkMove.kind === 'displace') excludeKeys.add(newKey);
            const uniqueDecision = await this.resolveSecondaryUniqueDecision(values, args.onConflict, excludeKeys);
            if (uniqueDecision.kind === 'blocked') {
              return uniqueDecision.result;
            }
            if (uniqueDecision.kind === 'swallow') {
              // IGNORE: leave every row put — the updated row keeps its old
              // values. Stage nothing so the ignored write costs nothing.
              return { status: 'ok' };
            }

            // Snapshot before staging so a rollback reverts exactly this change.
            this.markDirtyTrees();

            // REPLACE-resolved secondary collisions evict first (evict-then-write).
            const evictedRows = uniqueDecision.kind === 'evict'
              ? await this.applyUniqueEvictions(uniqueDecision.collisions, txnState?.transactor)
              : [];

            // Every main-table entry this UPDATE stages is guarded, because its index
            // delta below is computed from row images read in THIS writer's snapshot,
            // and a conflict replay would otherwise re-apply the main-table action over
            // whatever a rival committed while the delta lands beside it (see `unchanged`).
            //  - the slot the row leaves (a same-key rewrite, or the delete half of a PK
            //    move) is guarded `unchanged` on the pre-write entry: a rival that changed
            //    or removed the row refuses this writer, rather than being overwritten
            //    (or resurrected) with a stale index delta. A same-key rewrite whose
            //    statement is self-independent carries `unchangedOrEqual` instead (see
            //    rewriteGuard): two machines marking one task done both intended the row
            //    they find, so the second is accepted as already applied. The delete half
            //    of a PK move never is: if a rival deleted the old row, the sequential
            //    statement affects zero rows, and accepting the absent delete half while
            //    still inserting the new row would create a row the sequential execution
            //    never would;
            //  - a PK move's insert half at a key the probe found CLEAR is guarded
            //    'absent' under every resolved conflict action, exactly as an INSERT is
            //    (see the INSERT arm). IGNORE is not 'keepExisting': skipping only the
            //    insert half at replay would still apply the delete half and lose the row.
            //    REPLACE is not unguarded: a late rival displaced at replay would leave
            //    its index entries orphaned. Refusing is never silent, and the
            //    application-level retry re-probes and then honours the disposition the
            //    sequential way (IGNORE swallows the move; REPLACE displaces the rival);
            //  - a displacing move (REPLACE onto an OCCUPIED key) is guarded `unchanged`
            //    on the displaced entry: `deleteIndexEntries(pkMove.row, newKey)` below
            //    was computed from that image.
            const moveGuard: TreeUpsertGuard<string, StoredRowEntry> = pkMove.kind === 'displace'
              ? unchanged(pkMove.entry)
              : { kind: 'absent' };

            // Stage the main-table change (flushed at commit / restored on
            // rollback). A PK change is staged as delete-old + insert-new so both
            // index halves revert together on rollback; staging `undefined` at
            // oldKey clears the old slot and the upsert at newKey overwrites any
            // displaced row in one shot, so a displacing move needs no separate
            // main-table delete. The two halves are at DIFFERENT keys, which is what
            // lets the insert half's guard read the tree the delete half just wrote
            // without refusing itself.
            await this.collection.stage(oldKey !== newKey
              ? [[oldKey, undefined, unchanged(oldEntry)], [newKey, [newKey, encodedRow], moveGuard]]
              : [[newKey, [newKey, encodedRow], this.rewriteGuard(args.writeScope, 'update', oldEntry)]]);

            // Index maintenance for a displacing move needs both stagings, in this
            // order: first remove the DISPLACED row's entries (tree keys
            // frame(displacedIdx)‖frame(newKey)), THEN transition the MOVING row's
            // entries (frame(oldIdx)‖frame(oldKey) -> frame(newIdx)‖frame(newKey)).
            // When both rows share an indexed value they touch the identical tree
            // key frame(idx)‖frame(newKey); deleting first then re-inserting leaves
            // the surviving (moving-row) entry in place. The reverse order would
            // insert then delete, wrongly dropping the entry.
            if (pkMove.kind === 'displace') {
              await this.indexManager.deleteIndexEntries(pkMove.row, newKey, txnState?.transactor);
              // Same order, for the same reason: when the displaced row and the moving row hold the
              // same reference in the same column they stage the identical key, and
              // remove-then-add leaves it present.
              if (this.blobReferences) await this.blobReferences.stageDelete(pkMove.row, newKey);
            }
            await this.indexManager.updateIndexEntries(
              oldRow,
              values,
              oldKey,
              newKey,
              txnState?.transactor,
              // Guard the NEW entry on every binding UNIQUE constraint (see guardedUniqueIndexes) —
              // the moving row's own OLD entry is deleted first in the same tree action, so
              // a value-preserving move never refuses itself (see updateIndexEntries).
              this.guardedUniqueIndexes(values),
            );
            if (this.blobReferences) await this.blobReferences.stageUpdate(oldRow, values, oldKey, newKey);
            // Under newKey: its `absent` insert half is what a fresh key assures. A same-key update
            // records a main-tree fact only when an assigned key column is fresh, which is then true
            // of the key however it reached newKey (minted earlier in this transaction).
            this.recordWriteFacts(args.writeScope, 'update', newKey, values);

            return {
              status: 'ok',
              row: values,
              ...(pkMove.kind === 'displace' ? { replacedRow: pkMove.row } : {}),
              ...(evictedRows.length > 0 ? { evictedRows } : {}),
            };
          }

        case 'delete':
          if (!args.oldKeyValues) {
            throw new Error('DELETE requires old key values');
          }
          {
            // Key tuple, positional — see the note on the UPDATE path's oldKey and
            // schema/key-tuples.ts.
            const oldKeyTuple = this.rowCodec.asPrimaryKeyTuple(args.oldKeyValues);
            const deleteKey = this.rowCodec.createPrimaryKey(oldKeyTuple);

            if (await this.removedEarlierInTransaction(deleteKey, txnState)) {
              return { status: 'ok' };
            }

            // Must precede the stage() below (which clears the slot) — see
            // requirePreWriteRow.
            const { row: oldRow, entry: oldEntry } = await this.requirePreWriteRow('DELETE', deleteKey, oldKeyTuple);

            // Snapshot before staging so a rollback reverts exactly this delete.
            this.markDirtyTrees();

            // Stage the main-table delete (flushed at commit / restored on rollback),
            // guarded on the entry the index deletes below were computed from: a rival
            // that changed the row first refuses this writer (its index entries would
            // otherwise be orphaned). A rival that already deleted it is accepted — the
            // delete's intent for the row is that it be gone, whatever selected it (a
            // `global` selection's wider decision is reported as a `row-selection`
            // unchecked decision) — and the replay skips the delete as already applied,
            // its index deletes below finding nothing. No description is needed for that,
            // so a cascade child delete carries it too (see unchangedOrAbsent).
            await this.collection.stage([[deleteKey, undefined, unchangedOrAbsent(oldEntry)]]);
            this.noteRemovedInTransaction(deleteKey, txnState);

            // Stage deletes from all indexes
            await this.indexManager.deleteIndexEntries(oldRow, deleteKey, txnState?.transactor);
            // And every blob reference the row held. A cascade child delete reaches this arm too.
            if (this.blobReferences) await this.blobReferences.stageDelete(oldRow, deleteKey);

            // The engine skips its post-delete steps when `row` is absent.
            return { status: 'ok', row: oldRow };
          }

        default:
          throw new Error(`Unsupported operation: ${operation}`);
      }
    } catch (error) {
      // Rethrow QuereusErrors verbatim (e.g. a constraint violation surfaced by
      // an inner operation) so the engine keeps the error classification;
      // wrapping would mask it. Duplicate-key conflicts no longer reach here —
      // the INSERT and UPDATE paths return structured UpdateResults instead.
      if (error instanceof QuereusError) {
        throw error;
      }
      // A guard refusal at INITIAL staging: the tracker the guard scans fetched a
      // rival's commit that the pre-stage probe's view had not (observed on a two-node
      // mesh, never on one node). Same message a commit-time refusal carries; the
      // statement-level savepoint discards whatever this statement staged before it.
      // NOTE: accepted tradeoff — the already-applied guard kinds can meet their ACCEPTANCE at
      // initial staging the same way: a DELETE whose row such a fetched commit already removed
      // is skipped as already applied, yet the statement still reports the row and the engine's
      // post-delete steps run. This statement did see the row, the same acceptance at commit-time
      // replay has already reported it by then, and the rival's commit says nothing about the
      // children (it may have run with foreign keys off). Revisit if a client needs to know that
      // its own delete removed the row.
      const refusal = this.txnBridge.mapCommitRefusal(error);
      if (refusal !== error && refusal instanceof Error) {
        this.setErrorMessage(refusal.message);
        throw refusal;
      }
      const wrapped = rewrapAsQueryError(`${operation} failed`, error);
      this.setErrorMessage(wrapped.message);
      throw wrapped;
    }
  }

  /**
   * A CREATE UNIQUE INDEX carries a UNIQUE constraint this vtab must enforce: the
   * index tree keys on indexCols‖pk, so duplicate index values with distinct PKs
   * coexist — it does NOT structurally guard uniqueness. Quereus synthesizes the
   * derived uniqueConstraint on a NEW TableSchema it swaps into its catalog
   * (appendIndexToTableSchema), but this cached vtab keeps its ORIGINAL tableSchema
   * reference, so the derived constraint would never reach the uniqueness probe.
   * Mirror it onto this.tableSchema so the probe considers it active; enforcement
   * then routes through the declared index tree (resolveEnforcingIndex prefers a
   * declared index), so no synthesized _uniq_ tree is needed. No-ops for non-unique
   * indexes and for constraints already present (by derived-index name, or by
   * {@link uniqueConstraintKey} — which deliberately does NOT let an existing
   * partial constraint mask a full one over the same columns).
   */
  private mirrorDerivedUniqueConstraint(indexSchema: IndexSchema): void {
    if (!indexSchema.unique) return;
    const derived: UniqueConstraintSchema = {
      columns: indexSchema.columns.map((col: { index: number }) => col.index),
      predicate: indexSchema.predicate,
      derivedFromIndex: indexSchema.name,
    };
    const key = uniqueConstraintKey(derived);
    const already = (this.tableSchema.uniqueConstraints ?? []).some(
      uc => uc.derivedFromIndex === indexSchema.name || uniqueConstraintKey(uc) === key,
    );
    if (already) return;
    this.tableSchema = {
      ...this.tableSchema,
      uniqueConstraints: [...(this.tableSchema.uniqueConstraints ?? []), derived],
    };
  }

  /**
   * Add an index to the table schema.
   *
   * `deferFlush` is supplied only while an `APPLY SCHEMA` batch is open: the index trees this
   * call populates are then handed to the batch instead of flushed here (see
   * {@link backfillIndexTrees}). Absent, behaviour is exactly the unbatched one.
   */
  async addIndex(indexSchema: IndexSchema, deferFlush?: DeferIndexFlush): Promise<void> {
    // Wait for initialization if needed
    if (!this.isInitialized) {
      await this.initialize();
    }

    if (!this.schemaManager || !this.indexManager) {
      throw new Error('Table not initialized');
    }

    // MUTATING path: read the catalog fresh, not through the per-instance cache.
    // The dedupe below and the write-back both reason from this value, so serving
    // a cached copy would let an index a sibling instance persisted since our
    // first read be silently dropped (or rebuilt from scratch).
    const storedSchema = await this.schemaManager.getSchemaFresh(this.schemaName, this.tableName);
    if (!storedSchema) {
      throw new Error(`Schema not found for Optimystic table '${this.schemaName}.${this.tableName}'. Cannot create index '${indexSchema.name}'.`);
    }

    // A partial index whose predicate maintenance cannot evaluate is refused before anything is
    // written or mirrored: the statement fails with compilePredicate's own error, and no record
    // lists the index and no tree is attached for it.
    if (indexSchema.predicate !== undefined) {
      IndexPredicate.compile(indexSchema.predicate, storedSchema.columns, storedSchema.name);
    }

    const txnState = this.txnBridge.getCurrentTransaction();
    const existing = storedSchema.indexes.find(idx => idx.name === indexSchema.name);

    if (existing) {
      // A re-declared CREATE UNIQUE INDEX on a warm start writes no index, but this
      // cached vtab still needs the constraint in memory for the uniqueness probe
      // (see mirrorDerivedUniqueConstraint).
      this.mirrorDerivedUniqueConstraint(indexSchema);

      // Upgrade path: a schema persisted before `unique`/`predicate` were wired
      // through has the index but not its uniqueness metadata. Re-declaring the
      // index is the documented way to restore it, so persist the flags (one
      // write; subsequent re-declares see them present and skip).
      let effective = storedSchema;
      if (indexSchema.unique && !existing.unique) {
        const { unique, predicate } = this.schemaManager.indexSchemaToStored(indexSchema);
        const upgraded: StoredTableSchema = {
          ...storedSchema,
          indexes: storedSchema.indexes.map(idx =>
            idx.name === indexSchema.name
              ? { ...idx, unique, predicate }
              : idx,
          ),
        };
        // storeStoredSchema unions `indexes` with the current catalog entry at
        // write time, so honour its return value — it may carry indexes a
        // concurrent writer added after our read above. Folding it into the
        // IndexManager waits until after reconcile below has opened every tree
        // it declares: setSchema REPLACES the list the staging paths iterate,
        // and a listed index with no registered tree makes insertIndexEntries
        // throw.
        effective = await this.schemaManager.storeStoredSchema(upgraded, txnState?.transactor);
      }
      // The PERSISTED schema already carries the index, so there is nothing to
      // re-write — but that says nothing about THIS vtab's in-memory maintenance
      // state. A vtab whose IndexManager was built from a persisted schema that
      // did not yet carry the index (another writer added it since, or the schema
      // cache was refreshed in between) would take this branch and stay
      // permanently index-less for maintenance: writes silently skip the index
      // tree while the planner keeps routing seeks into it. Reconcile the
      // maintained set with the persisted one — idempotent, so the common warm
      // re-declare stays cheap.
      const maintained = this.viewOverRecord(effective);
      const attached = await this.reconcileMaintainedIndexes(maintained, txnState?.transactor);
      // With every tree in `effective` now open and registered, fold in the
      // upgraded descriptors (reconcile only re-sets the schema when an index
      // was missing entirely, which the unique-flag upgrade is not).
      if (effective !== storedSchema) {
        this.indexManager.setSchema(maintained);
      }
      // Rows this connection committed WHILE detached from a now-attached index
      // have no entry in it. Attaching alone would leave them invisible to every
      // index-driven lookup, forever and silently; backfill closes that gap. Runs
      // after the setSchema fold above so the helper resolves descriptors from the
      // final schema. No-op (no scan) when nothing was newly attached, which is the
      // warm re-declare.
      await this.backfillIndexTrees(attached, deferFlush);
      // A re-declared CREATE UNIQUE INDEX mirrored its constraint above; teach the
      // bridge that this (now open + registered) tree's refusal names those columns.
      this.registerUniqueKeyTakenMessages();
      return;
    }

    // Build path. Each refusal below comes before anything is written or mirrored, so it
    // leaves no trace. The record may have lost a column this machine still has. And
    // `<uri>/index/<name>` is adopted create-on-missing, so a tree a DROPPED table (or a
    // URI-sharing declaration) left behind under this name is silently reused: refuse when
    // the record that described that storage says the tree was built over DIFFERENT columns.
    const indexInRecord = this.indexOverRecord(indexSchema, storedSchema);
    await this.guardIndexAdoption(indexSchema, storedSchema, txnState?.transactor);
    this.mirrorDerivedUniqueConstraint(indexSchema);

    // Add the index to the stored schema, carrying its uniqueness metadata so a
    // later hydrate-only open can reconstruct the derived UNIQUE constraint.
    const updatedSchema: StoredTableSchema = {
      ...storedSchema,
      indexes: [...storedSchema.indexes, indexInRecord],
    };

    // Save the updated schema. Persist the merged stored form directly — the old
    // detour through `storeSchema({...this.tableSchema, indexes})` re-mapped each
    // index to bare `{name, columns}` and silently dropped `unique`/`predicate`.
    // The write-back is a name-keyed UNION, not an overwrite: storeStoredSchema
    // merges `indexes` with the catalog entry as it stands at write time, so an
    // index a concurrent writer persisted between our fresh read above and this
    // write survives. Honour the returned (possibly wider) schema from here on.
    const writtenSchema = await this.schemaManager.storeStoredSchema(updatedSchema, txnState?.transactor);

    // Initialize the new index tree
    const indexTree = await this.openIndexTree(indexSchema.name, txnState?.transactor);

    // Register our tree first (so reconcile does not open a second instance of
    // it), then reconcile against the WRITTEN schema: that folds the schema into
    // the manager, opens a tree for any union-added sibling index (setSchema
    // alone would make staging iterate an index with no registered tree and
    // throw), and registers every index collection with the transaction bridge
    // so a session-mode coordinator sees them. Registering mid-transaction is
    // fine for rollback: the coordinator re-captures newly registered collections
    // on every applyActions, not just the transaction's first. What it cannot
    // rewind is anything staged into the new tree BEFORE that next applyActions —
    // which is why backfillIndexTrees below flushes the trees it populates (or, inside
    // an `APPLY SCHEMA` batch, hands them to the batch's end-of-apply flush) instead
    // of leaving those entries staged for the enclosing transaction's commit.
    this.indexManager.registerIndexTree(indexSchema.name, indexTree);
    const attached = await this.reconcileMaintainedIndexes(this.viewOverRecord(writtenSchema), txnState?.transactor);

    // Populate the index with existing data. Reconcile reports the index just built
    // as newly attached (the manager carried no descriptor for it until the setSchema
    // inside reconcile), so this ONE call serves both the build path and the
    // re-attach path above — there is no second populate loop to keep in step.
    await this.backfillIndexTrees(attached, deferFlush);
    // A brand-new CREATE UNIQUE INDEX: register its tree's refusal message now that the
    // tree is open and its derived constraint is mirrored onto this.tableSchema.
    this.registerUniqueKeyTakenMessages();
  }

  /**
   * `indexSchema` as `record` will list it. Quereus numbers an index's columns by this machine's
   * column list, and another machine may have added or dropped a column in the record since, so
   * each column goes through its name. A column the record no longer has refuses the statement.
   */
  private indexOverRecord(indexSchema: IndexSchema, record: StoredTableSchema): StoredIndexSchema {
    const stored = this.schemaManager.indexSchemaToStored(indexSchema);
    return {
      ...stored,
      columns: stored.columns.map(col => {
        const name = this.tableSchema.columns[col.index]?.name ?? `#${col.index}`;
        const index = positionOfNamed(record.columns, name);
        if (index === undefined) {
          throw new QuereusError(
            `Cannot create index '${indexSchema.name}' on Optimystic table '${this.tableName}': column '${name}' is not ` +
            `in the table's stored description, so another machine has dropped it.`,
            StatusCode.ERROR,
          );
        }
        return { ...col, index };
      }),
    };
  }

  /**
   * The `DROP INDEX` half of {@link addIndex}. The catalog record loses the index — its
   * description moves to `orphanedIndexes`, because the tree at `<uri>/index/<name>` stays in
   * storage ({@link SchemaManager.removeIndex}) — and then this instance stops maintaining it:
   * the descriptor and tree leave the {@link IndexManager}, so no DML stages into it again; the
   * tree leaves the transaction bridge, so nothing flushes what was already staged into it; and
   * the index and the UNIQUE constraint {@link mirrorDerivedUniqueConstraint} derived from it leave
   * this instance's own `tableSchema`, which a later re-initialize would otherwise write back. The
   * catalog write goes first so a refused write leaves the instance maintaining the index exactly
   * as before. Quereus hands over the index's STORED casing; the record and the manager are
   * matched case-insensitively regardless and keep what they hold. Last, a UNIQUE constraint the
   * dropped index was enforcing gets a synthesized tree ({@link reassignUniqueEnforcement}).
   *
   * An index the engine lists but this connection never attached (one withheld after a failed
   * batch commit; see {@link markSchemaUnpersisted}) has no tree here to withdraw; the record
   * write and the schema filter still apply.
   *
   * NOTE: the index tree is left in storage. Nothing in this plugin deletes a collection, and
   * `DROP TABLE` leaves its trees the same way. A later `CREATE INDEX` of the same name adopts it
   * (the adoption guard checks its columns against the description kept here) and re-stages every
   * row idempotently. Entries for rows DELETED between the drop and that re-create are never
   * re-staged and survive it: an index-driven seek then resolves such an entry to a row that is
   * gone — `executeIndexScan` skips it, so results stay right, but a unique-enforcement probe
   * still counts it (`bug-stale-index-entry-causes-false-unique-refusal`). The same residual a
   * failed deferred flush already leaves, except that a deliberate drop can sit in front of the
   * re-create for much longer. Deleting the tree needs a collection-delete primitive first.
   */
  async removeIndex(indexName: string): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    if (!this.schemaManager || !this.indexManager) {
      throw new Error('Table not initialized');
    }

    const txnState = this.txnBridge.getCurrentTransaction();
    await this.schemaManager.removeIndex(this.schemaName, this.tableName, indexName, txnState?.transactor);

    const tree = this.indexManager.unregisterIndex(indexName);
    if (tree) {
      this.txnBridge.forgetTree(tree);
      // A collection out of the registry is a collection out of the watched set (see registerTree).
      this.reconcileNetworkWatch();
    }
    const lower = indexName.toLowerCase();
    const uniqueConstraints = (this.tableSchema.uniqueConstraints ?? []).filter(
      uc => uc.derivedFromIndex?.toLowerCase() !== lower,
    );
    this.tableSchema = {
      ...this.tableSchema,
      indexes: (this.tableSchema.indexes ?? []).filter(idx => idx.name.toLowerCase() !== lower),
      uniqueConstraints: uniqueConstraints.length > 0 ? uniqueConstraints : undefined,
    };
    await this.reassignUniqueEnforcement(txnState?.transactor);
  }

  /**
   * After a declared index left this instance: every point-enforceable UNIQUE constraint that
   * index was enforcing gets the synthesized `_uniq_` tree it would have had without the index.
   * {@link resolveEnforcingIndex} prefers a declared index over the constraint's columns, and
   * {@link buildUniqueEnforcementIndexes} synthesizes nothing for a constraint a declared index
   * covers at initialization — so with the index gone the constraint would resolve to no tree at
   * all: the probe would fall back to a full scan and the staged entry would carry no
   * concurrency guard, until this instance re-initializes. A fresh Database over the subtracted
   * record synthesizes exactly what is built here.
   *
   * The new tree is rebuilt from the table NOW rather than backfilled on its first probe.
   * {@link ensureUniquePopulated} trusts a non-empty tree, and this tree may already exist in
   * storage: a constraint declared before its covering index was created had the tree from the
   * start, and every initialization since the index existed stopped maintaining it. This flush
   * is what makes it current for every process that opens it after the drop (a sibling still
   * enforcing through the dropped index writes past it until it re-initializes — see the NOTE in
   * {@link reconcileMaintainedIndexes}). Entries are keyed `indexKey ‖ primaryKey`, so re-staging
   * the rows the tree already holds is idempotent. A tree this instance was maintaining all
   * along (a constraint whose index was created in THIS session, so both were kept) is current
   * already and is left alone; a constraint derived from the dropped index itself is gone by now.
   *
   * Runs after the catalog write and the unregistration, so a throw here (the tree failing to
   * open, or the rebuild failing to land) leaves the drop reported failed with this instance no
   * longer maintaining the index, and the engine still listing it. Every step of the retried
   * `DROP INDEX` is idempotent, this one included: a tree is recorded on this instance only once
   * its rebuild landed, so the retry rebuilds exactly the trees the failed attempt did not.
   */
  private async reassignUniqueEnforcement(transactor?: ITransactor): Promise<void> {
    if (!this.indexManager || !this.schemaManager) return;
    const stored: StoredTableSchema = {
      ...this.schemaManager.tableSchemaToStored(this.tableSchema),
      indexes: this.indexManager.getDeclaredIndexes(),
    };
    const maintained = new Set(this.uniqueEnforcementIndexes.map(idx => idx.name));
    const added = this.buildUniqueEnforcementIndexes(stored).filter(idx => !maintained.has(idx.name));
    if (added.length === 0) return;

    await this.indexManager.setUniqueEnforcementIndexes([...this.uniqueEnforcementIndexes, ...added], transactor);
    for (const descriptor of added) {
      const tree = this.indexManager.getIndexTree(descriptor.name);
      if (!tree) {
        throw new Error(`Index tree not found: ${descriptor.name}`);
      }
      this.registerTree(tree);
      await this.populateUniqueTree(descriptor, tree);
      this.populatedUniqueTrees.add(descriptor.name);
      this.uniqueEnforcementIndexes = [...this.uniqueEnforcementIndexes, descriptor];
    }
    this.registerUniqueKeyTakenMessages();
  }

  /**
   * Carry a catalog-only ALTER on this instance's own schema ({@link OptimysticModule.alterTable}
   * hands over the same edit it makes to the engine's catalog entry). Needed even though the
   * statement changed no row: an instance owing its record ({@link owesCatalogRecord}) rewrites it
   * from its own `tableSchema` when it re-initializes, so one that never learned of the change
   * would undo it in the record (after a failed `APPLY SCHEMA` batch commit, say). A change that
   * moves the columns (`layout`) also rebuilds what the instance derived from them
   * ({@link republishColumnLayout}).
   */
  applyCatalogOnlyEdit(edit: (schema: TableSchema) => TableSchema, layout?: ColumnLayoutChange): void {
    const tableSchema = edit(this.tableSchema);
    if (layout !== undefined) {
      this.republishColumnLayout(tableSchema, layout);
    }
    this.tableSchema = tableSchema;
  }

  /**
   * What an initialized instance derived from its column list, rebuilt for `tableSchema` after a
   * catalog-only ADD or DROP COLUMN ({@link applyCatalogOnlyEdit}), in one synchronous step as
   * {@link doInitialize}'s publish does. The row codec follows the new column list. After a DROP,
   * every maintained index — declared and unique-enforcement alike — is renumbered over the removed
   * slot; none covers it ({@link columnDropBlockers}), so the maintained set, the trees and their
   * registration with the transaction bridge are all unchanged (tree names come from index and
   * column names). A running scan keeps the codec and index descriptors it started with.
   *
   * Built from this instance's own schema, not from the catalog record: rows reach this instance
   * positioned by this machine's engine, whose column list the instance mirrors, and the record can
   * hold columns this engine has not seen ({@link SchemaManager.viewOverRecord}).
   * An uninitialized instance has nothing derived yet; its first initialize builds from `tableSchema`.
   */
  private republishColumnLayout(tableSchema: TableSchema, layout: ColumnLayoutChange): void {
    if (!this.rowCodec || !this.indexManager) {
      return;
    }
    const rowCodec = new RowCodec(this.schemaManager.tableSchemaToStored(tableSchema), this.options.encoding);
    if (layout.kind === 'remove') {
      const reposition = positionAfterRemoving(layout.position);
      const uniqueEnforcementIndexes = this.uniqueEnforcementIndexes.map(idx => repositionIndexColumns(idx, reposition));
      this.indexManager.repositionColumns(reposition);
      this.uniqueEnforcementIndexes = uniqueEnforcementIndexes;
    }
    // Rebuilt for BOTH layout kinds, and from the schema handed over rather than from
    // `this.tableSchema`, which `applyCatalogOnlyEdit` has not yet replaced: a DROP COLUMN of
    // another column moves the `blobref` columns' positions, and an ADD COLUMN of a second
    // `blobref` column extends the list.
    this.blobReferences = this.blobReferences?.withColumns(BlobReferenceMaintainer.columnsOf(tableSchema.columns));
    this.rowCodec = rowCodec;
  }

  /**
   * Why this instance cannot drop the column at `position` without rewriting stored data, as
   * {@link columnDropBlockers} phrases it: what its own schema keys on the column, else any index
   * tree it maintains over it. Mirrors the engine's catalog entry in the normal case; asked anyway,
   * since {@link republishColumnLayout} cannot renumber a maintained tree that covers the column.
   */
  columnDropBlockers(position: number): string[] {
    const own = columnDropBlockers(this.tableSchema, position);
    if (own.length > 0 || !this.indexManager) {
      return own;
    }
    const maintained = this.indexManager.getAllMaintainedIndexes();
    return columnDropBlockers({ columns: this.tableSchema.columns, primaryKeyDefinition: [], indexes: maintained }, position);
  }

  /**
   * The CREATE INDEX half of the rule "storage must not outlive the catalog record
   * that describes it" (the table half: {@link guardStorageAdoption}). On the build
   * path, `openIndexTree` is create-on-missing, so a leftover tree at
   * `<uri>/index/<name>` — from a dropped table's index, or a URI-sharing table's —
   * would be adopted silently; adopted under a CONTRADICTING column list, such a
   * tree answers every seek empty, including for rows written after the adoption
   * (measured in test/drop-table-orphan-rows.spec.ts).
   *
   * The comparison is against the `orphanedIndexes` descriptions the table's own
   * record carries (stashed by guardStorageAdoption when the declaration adopted
   * described storage — a snapshot as of that declare, which is this guard's honest
   * limit: an index a URI-sharing LIVE table creates later is not in it). Refusal is
   * column-mismatch only, deliberately: a peer that built the same index over the
   * same columns produces a matching description and is adopted exactly as before,
   * so the multi-node re-attach and heal paths are untouched. A mismatched but
   * EMPTY leftover tree adopts harmlessly (the build's populate pass fills it), so
   * emptiness is probed before refusing — the index-tree analogue of the table
   * guard's empty-collection early-return.
   */
  private async guardIndexAdoption(
    indexSchema: IndexSchema,
    storedSchema: StoredTableSchema,
    transactor?: ITransactor
  ): Promise<void> {
    const orphan = (storedSchema.orphanedIndexes ?? []).find(idx => idx.name === indexSchema.name);
    if (!orphan) {
      return;
    }
    const declaredColumns = indexSchema.columns.map(
      col => this.tableSchema.columns[col.index]?.name ?? `#${col.index}`
    );
    const orphanColumns = orphan.columns.map(col => col.name);
    const sameColumns = declaredColumns.length === orphanColumns.length
      && declaredColumns.every((name, i) => name.toLowerCase() === orphanColumns[i]!.toLowerCase());
    if (sameColumns) {
      return;
    }
    const tree = await this.openIndexTree(indexSchema.name, transactor);
    if (tree.at(await tree.first()) === undefined) {
      return;
    }
    throw new Error(
      `Cannot create index '${indexSchema.name}' over '${this.options.collectionUri}/index/${indexSchema.name}': ` +
      `that collection still holds entries from a dropped index of the same name declared on ` +
      `(${orphanColumns.join(', ')}), not (${declaredColumns.join(', ')}). Use a different index name, ` +
      `or a different collection URI for the table.`
    );
  }

  /**
   * Stage an entry for every committed row each named index admits into its tree, then flush
   * only those trees. The single populate path: `addIndex` uses it to build a
   * brand-new index, and the already-persisted branch uses it to close the gap for
   * rows committed while this connection was detached from an index it has now
   * re-attached to.
   *
   * Inside an `APPLY SCHEMA` batch (`deferFlush` supplied) nothing is flushed here. A tree
   * that received entries is handed to the batch, which lands it at `endSchemaBatch` BEFORE
   * the catalog commit that lists its index — one commit for the whole apply rather than one
   * per index, and never a listed index whose entries are missing. A tree this instance
   * INVENTED that received nothing (the table has no rows, or none its predicate admits) is
   * neither flushed nor deferred: it is left exactly as CREATE TABLE leaves an unwritten main
   * tree (see the create-on-missing NOTE in doInitialize). A later open of the never-committed collection
   * invents the same empty tree, and the first real write rides the next DML commit because
   * {@link reconcileMaintainedIndexes} has already registered it with the transaction bridge.
   *
   * Modelled on {@link ensureUniquePopulated}: stage into the target trees IN
   * ISOLATION and sync only those, never touching the caller's staged main-table
   * mutations. Idempotent by construction — entries are keyed `indexColumns‖primaryKey`,
   * so re-staging a row that already has an entry writes a byte-identical key and value.
   *
   * Two deliberate differences from the populate loop this replaced:
   *   - it stages per named index and syncs only those trees, rather than staging into
   *     every maintained index and flushing all of them;
   *   - it refreshes `this.collection` before scanning (the old loop did not), matching
   *     ensureUniquePopulated — but only once {@link hasNoRowsToBackfill} says there is
   *     something to scan, so the empty table pays neither the refresh nor the walk.
   *
   * NOTE: CREATE UNIQUE INDEX does not reject pre-existing duplicate values — entries
   * are keyed on indexCols‖pk, so duplicates coexist and the index builds successfully.
   * With the derived uniqueConstraint mirrored onto this.tableSchema, the probe rejects
   * FUTURE duplicates but the existing ones remain. This diverges from SQLite (which
   * fails the CREATE on dup data). If a pre-build integrity check is ever wanted,
   * validate uniqueness here before staging.
   *
   * NOTE: a CREATE INDEX issued inside an open transaction force-flushes the trees it
   * populates, so those entries survive a later ROLLBACK. The caveat predates this
   * helper (the old populate loop flushed every index tree; ensureUniquePopulated does
   * the same mid-DML) and is narrowed by it: only NEWLY ATTACHED trees are synced, and
   * the caller cannot have staged into those — they were attached microseconds ago.
   *
   * A partial index is given an entry only for the rows its predicate admits
   * (`IndexManager.admits`, the rule the live DML paths stage by).
   *
   * NOTE: backfill only ADDS entries, never purges. An entry a detached writer left
   * behind (its UPDATE moved the row off that indexed value, or its DELETE removed the
   * row) survives the re-attach. Queries are unaffected — {@link executeIndexScan} checks
   * every entry against the row it resolves to and skips the ones no row implies — but the
   * entry stays in the tree, where a unique-enforcement probe still counts it
   * (`bug-stale-index-entry-causes-false-unique-refusal`). `plugin.verifyIndexes` is how to
   * see it.
   *
   * NOTE: the walk stages one action per row per target index, holds them all pending
   * until the sync below, and re-stages EVERY row on every attach (an identical upsert
   * still rewrites the leaf). Fine while this is cold-path DDL on modest tables; if
   * building or re-attaching an index on a large table shows up as slow or
   * memory-hungry, batch the stage calls per chunk of rows and skip rows whose entry
   * the tree already carries.
   */
  private async backfillIndexTrees(indexNames: readonly string[], deferFlush?: DeferIndexFlush): Promise<void> {
    if (indexNames.length === 0) return;
    if (!this.collection || !this.rowCodec || !this.indexManager) return;
    const manager = this.indexManager;
    const collection = this.collection;
    const rowCodec = this.rowCodec;

    const targets = indexNames.map(name => {
      const descriptor = manager.getIndexSchema(name);
      const tree = manager.getIndexTree(name);
      if (!descriptor || !tree) {
        // reconcileMaintainedIndexes folds the descriptor in and opens the tree before
        // it reports a name as attached, so this is a wiring bug, not a data condition.
        throw new Error(
          `Cannot populate index '${name}' on '${this.tableName}': ` +
          `${descriptor ? 'tree' : 'descriptor'} not registered`,
        );
      }
      return { name, descriptor, tree };
    });

    // Decided ONCE per call, not per index: one scan serves every target, so the
    // question is only ever "is there anything to copy at all". Outside a batch the
    // flush below still runs when the scan is skipped — a freshly INVENTED tree holds
    // uncommitted header/root blocks even though no row staged anything into it.
    // What each target received is per target: a partial index admits only some rows,
    // so one target can receive nothing while another receives rows.
    const staged = new Set<string>();
    if (!await this.hasNoRowsToBackfill()) {
      await collection.update();
      for await (const { row, primaryKey } of walkDecodedRows(collection, rowCodec)) {
        for (const { name, descriptor, tree } of targets) {
          if (!manager.admits(descriptor, row)) continue;
          const treeKey = indexEntryKey(manager.createIndexKey(descriptor, row), primaryKey);
          await tree.stage([[treeKey, [treeKey, primaryKey]]]);
          staged.add(name);
        }
      }
    }

    if (deferFlush) {
      for (const { name, tree } of targets) {
        // Invented and given nothing: leave it unwritten, like an unwritten main tree (see
        // this method's doc). `committedRevision() === undefined` is the invented STATE,
        // which that accessor documents as safe to branch on for a freshly opened instance.
        if (!staged.has(name) && tree.committedRevision() === undefined) continue;
        if (!tree.hasUnsyncedChanges()) continue;
        deferFlush(name, tree);
      }
      return;
    }

    // Staging alone is not durable: addIndex runs outside the DML transaction's
    // commit, so flush the trees this call populated.
    await this.flushDirtyTrees(targets);
  }

  /**
   * Whether {@link backfillIndexTrees} provably has nothing to copy, checked WITHOUT the
   * cache-bypassing {@link Collection.update} the scan itself needs. Defaults to this
   * table's published collection; {@link guardStorageAdoption} passes its own, because it
   * runs mid-initialization before the pass publishes what it rebuilt. Attaching an index
   * to a table with no rows is the common cold-start shape (`CREATE TABLE` then
   * `CREATE INDEX`, both on an empty table), and the scan that follows is pure cost
   * there: it reads a whole log chain to copy zero rows.
   *
   * Read through the LIVE tree, so "no rows" covers both this connection's committed
   * rows and anything it has staged in an open transaction — a `CREATE INDEX` issued
   * mid-transaction still populates from the uncommitted inserts above it. Emptiness is
   * "the first path is not ON an entry": isValid() only reports whether a path survived a
   * concurrent mutation, so at()===undefined is the on-entry signal (an empty tree's
   * first() is version-valid but sits on no entry) — the same idiom as
   * {@link ensureUniquePopulated}.
   *
   * SOUNDNESS. The bar is the bug backfill exists to fix: rows THIS connection committed
   * while detached from a now-attached index must end up indexed. Those rows are by
   * construction in this collection's own view (its own commits advanced its context and
   * folded into its cache), so an empty live view proves this connection wrote none —
   * and the CREATE INDEX build path over a populated table reads non-empty and takes the
   * full scan unchanged.
   *
   * What the skip gives up against the pre-existing `update()`-first order is narrower:
   * rows a SIBLING connection committed since this one last pulled, where that sibling
   * was not itself maintaining the index. That widening was incidental, and it was never
   * general — see the note on {@link reconcileMaintainedIndexes}: a connection that opens
   * cold and finds the index already in the persisted schema attaches nothing and never
   * scans, so a divergent writer's orphans already survive every open that does not
   * re-declare. Healing those needs the explicit repair entry point named there, not a
   * refresh on this path.
   */
  private async hasNoRowsToBackfill(collection = this.collection): Promise<boolean> {
    if (!collection) return true;
    return collection.at(await collection.first()) === undefined;
  }

  /**
   * Compare every secondary index this table maintains against the table's rows, in both
   * directions: one {@link IndexIntegrityReport} per index, declared and unique-enforcement
   * alike ({@link compareIndexToRows} defines missing and orphaned). Hosts reach it through
   * `plugin.verifyIndexes`, via {@link OptimysticModule.verifyIndexes}, which resolves and
   * initializes the table first.
   *
   * Reads the LIVE trees: `update()` on the main collection and every index tree, then a full
   * walk of each. That is the view a live index seek descends (the live query arm refreshes
   * both trees immediately before scanning too). It is deliberately not a snapshot-pinned
   * committed read: the question is what THIS node's own seek sees, and a separately opened
   * tree could adopt a different lineage of the same collection id than the instance this
   * table holds (one collection id with two lineages is recorded in the blocked ticket
   * `secondary-index-repro-exhausted-upstream`). Inside an open transaction the live trees
   * include this connection's staged writes; a row and its index entries are staged together,
   * so a consistent table stays consistent mid-transaction.
   *
   * A unique-enforcement tree that has not yet been populated for rows an older build wrote
   * ({@link ensureUniquePopulated} runs at the first probe) reports those rows missing, which
   * is what the tree holds.
   *
   * Detection only: nothing is repaired. Healing an orphan needs the explicit repair entry
   * point the notes on {@link reconcileMaintainedIndexes} and {@link hasNoRowsToBackfill}
   * anticipate.
   */
  async verifyIndexes(): Promise<IndexIntegrityReport[]> {
    if (!this.collection || !this.rowCodec || !this.indexManager) {
      throw new Error('Table not initialized');
    }
    const manager = this.indexManager;
    const declared = new Set(manager.getDeclaredIndexes().map(index => index.name));
    const targets = manager.getAllMaintainedIndexes().map(index => {
      const tree = manager.getIndexTree(index.name);
      if (!tree) {
        throw new Error(`Index tree not found: ${index.name}`);
      }
      return { index, tree };
    });

    await this.collection.update();
    for (const { tree } of targets) {
      await tree.update();
    }

    const rows = new Map<string, Row>();
    for await (const { row, primaryKey } of walkDecodedRows(this.collection, this.rowCodec)) {
      rows.set(primaryKey, row);
    }

    const reports: IndexIntegrityReport[] = [];
    for (const { index, tree } of targets) {
      const entries: IndexEntry[] = [];
      for await (const entry of manager.allEntriesIn(tree)) {
        entries.push(entry);
      }
      reports.push(compareIndexToRows({
        table: this.tableName,
        index,
        kind: declared.has(index.name) ? 'declared' : 'unique-enforcement',
        rows,
        entries,
        indexKeyOf: row => manager.createIndexKey(index, row),
        admits: row => manager.admits(index, row),
      }));
    }
    return reports;
  }

  /**
   * Flush the trees that actually have something to push, skipping the ones that do not.
   *
   * `Tree.sync()` is `updateAndSync()`, so syncing a tree with an empty change set is not
   * free: the update half is a deliberately cache-bypassing log walk, paid in full before
   * the commit half discovers it has nothing to do. Skipping it is provably behaviour-
   * preserving — `hasUnsyncedChanges()` is the very predicate the commit loop iterates on.
   *
   * A newly built index tree that received no entries (CREATE INDEX on an empty table) is
   * still flushed when it was INVENTED, since its header/root blocks sit uncommitted in
   * the tracker and count as unsynced.
   *
   * NOTE: that flush is one commit per direct `CREATE INDEX` on an empty table, and it is
   * avoidable. The skip the `APPLY SCHEMA` batch takes ({@link backfillIndexTrees}) would be
   * just as sound here: the never-committed tree is re-invented empty on every open and its
   * first write rides the next DML commit. It was not taken, so that direct DDL outside
   * `apply schema` stays byte-identical to its behaviour before the batch work; take it if
   * direct CREATE INDEX on empty tables ever shows up as a cost.
   */
  private async flushDirtyTrees(
    targets: readonly { tree: Tree<string, IndexEntry> }[],
  ): Promise<void> {
    for (const { tree } of targets) {
      if (!tree.hasUnsyncedChanges()) continue;
      await tree.sync();
    }
  }

  /**
   * Open (create-on-missing) the tree behind a named secondary index. The ONE
   * place an index sub-collection URI is derived and opened — doInitialize's
   * IndexManager factory, addIndex's build path and the reconcile path all route
   * through here so they cannot drift.
   *
   * NOTE: create-on-missing is intentional — an index whose table has no rows yet
   * has never committed a header block, so an open-only fetch would report the
   * index as missing rather than as empty.
   *
   * Emits ONE `index:tree-open` line per open, naming the table, the index as THIS
   * vtab knows it, the derived URI, and the collection id it resolved to — the URI's
   * scheme is stripped to form the id, so the two differ and an operator joining this
   * against the bridge's `commit:collections` line (which prints ids) needs both. A
   * trailing `node=` says WHICH node resolved it ({@link CollectionFactory.nodeTag}) —
   * without it, two nodes resolving one logical index emit the same line and the
   * "did both machines mean the same collection?" question cannot be answered from a
   * merged log. How the pair is read: `docs/debugging.md` (§ "Which collections did a
   * write carry?"). Bring-up-time, not per write — callers hold the opened tree — and all
   * five arguments already exist, so a disabled namespace builds nothing worth guarding.
   */
  private async openIndexTree(indexName: string, transactor?: ITransactor): Promise<Tree<string, IndexEntry>> {
    const indexUri = `${this.options.collectionUri}/index/${indexName}`;
    const indexOptions: ParsedOptimysticOptions = {
      ...this.options,
      collectionUri: indexUri,
    };
    const tree = await this.collectionFactory.createOrGetCollection(
      indexOptions,
      transactor ? transactorOnlyState(transactor) : undefined
    );
    log(
      'index:tree-open table=%s index=%s uri=%s collection=%s node=%s',
      this.tableName,
      indexName,
      indexUri,
      String(tree.getCollection().id),
      this.collectionFactory.nodeTag()
    );
    return tree as unknown as Tree<string, IndexEntry>;
  }

  /**
   * Open (create-on-missing) the table's blob reference tree, at its collection's `/blobrefs`
   * child — the index precedent being `<uri>/index/<name>` ({@link openIndexTree}).
   *
   * Through the ORDINARY collection path, not through `BlobReferenceTree.createOrOpen`, and it is
   * the same tree that would have opened: db-core keys it on the entry's first element under the
   * default string comparator, and the factory keys it on the entry's first element under
   * `compareTreeKeys` (`./schema/key-encoding.ts`), which is that same expression. Going through
   * the factory is what applies the factory's `treeOptions` — the offline queue's sealed-segment
   * refusal callback and the materialized-view follower's adopted-commits callback — and the
   * per-transaction collection cache, to this tree exactly as to every other tree the table opens.
   *
   * NOTE: a table deliberately declared AT another table's `<uri>/blobrefs` would adopt that
   * table's reference tree as its main tree. The storage-adoption guard matches whole table URIs
   * ({@link SchemaManager.findRecordForUri}), so it does not see this, exactly as it does not see a
   * table declared at another's `<uri>/index/<name>`; revisit with that case, not before.
   */
  private async openBlobReferenceTree(transactor?: ITransactor): Promise<BlobReferenceTree> {
    const tree = await this.collectionFactory.createOrGetCollection(
      blobReferenceOptions(this.options),
      transactor ? transactorOnlyState(transactor) : undefined
    );
    return new BlobReferenceTree(tree as unknown as Tree<string, BlobReferenceEntry>);
  }

  /** The reference tree's collection id — this table's {@link BlobScope}, which the network's scope
   *  registry lists and a later announcement names. */
  private blobReferenceScope(): BlobScope {
    return this.collectionFactory.getCollectionId(blobReferenceOptions(this.options));
  }

  /**
   * The maintainer for this table's reference tree, reporting everything it stages to the
   * transaction bridge so a commit knows which references to pin and announce
   * (docs/blobs.md §Committing a reference).
   *
   * Nothing on this path touches the blob service: `update()` only RECORDS what it staged, and the
   * bridge pins at commit. A validating member re-executing the transaction's statements has no
   * bytes, so it must neither pin nor announce — which is what `isReplaying` asks, over the
   * `Database` the re-execution runs on (`duringReplay` in `./transaction/replay-scope.ts`).
   *
   * The backend key is read once, synchronously, because `onStaged` runs inside `update()`: it is a
   * pure function of the table's `transactor` and `keyNetwork`, which its options fix at declaration.
   */
  private buildBlobReferences(columns: readonly BlobRefColumn[], tree: BlobReferenceTree): BlobReferenceMaintainer {
    const backendKey = this.collectionFactory.transactorKeyOf(this.options);
    return new BlobReferenceMaintainer(
      qualifiedTableName(this.qualifiedTable),
      columns,
      tree,
      this.blobReferenceScope(),
      changes => {
        if (!isReplaying(this.db)) this.txnBridge.noteBlobReferences(backendKey, changes);
      },
    );
  }

  /**
   * Start maintaining this table's reference tree, for the ADD COLUMN that gives an already
   * initialized table its first `blobref` column: open the tree, build the maintainer from the
   * schema the instance now holds, and register the tree with the bridge. The instance then
   * maintains it from the next statement rather than from its next full initialization.
   *
   * Idempotent, and a no-op for an instance that is not initialized (its first initialization
   * builds the maintainer), whose schema has no `blobref` column, or that already has one — which
   * is every call but the one that matters, since it is awaited on the path every catalog-only
   * ALTER converges on ({@link OptimysticModule.alterCatalogOnly}).
   */
  async attachBlobReferences(): Promise<void> {
    if (!this.isInitialized || this.blobReferences !== undefined) {
      return;
    }
    const columns = BlobReferenceMaintainer.columnsOf(this.tableSchema.columns);
    if (columns.length === 0) {
      return;
    }
    const tree = await this.openBlobReferenceTree(this.txnBridge.getCurrentTransaction()?.transactor);
    this.blobReferences = this.buildBlobReferences(columns, tree);
    this.registerTree(tree.tree);
  }

  /**
   * Ensure this vtab's IndexManager maintains EVERY index the persisted schema
   * declares: descriptor folded into the manager's schema, tree open and
   * registered, collection registered with the transaction bridge — the same
   * three things addIndex's build path does for a brand-new index. Idempotent:
   * when nothing is missing this is a map lookup per index and a no-op re-set of
   * the bridge registry (itself keyed by collection id).
   *
   * RETURNS the names it newly attached — an index the manager had no descriptor for,
   * or no open tree for. Rows this vtab committed while detached from such an index
   * have no entry in it, so the caller (addIndex) must populate them: see
   * {@link backfillIndexTrees}. The set is computed BEFORE anything is mutated, since
   * the wiring below is exactly what erases the evidence. A re-declare with nothing
   * missing returns `[]`, so the warm path stays a map lookup per index and pays no
   * table scan; a re-declare that DOES attach something costs one scan of the table.
   *
   * NOTE: backfill runs only on a CREATE INDEX re-declare that actually attaches
   * something. A connection that opens the table cold and finds the index already in
   * the persisted schema attaches nothing here and therefore does NOT scan — so rows
   * orphaned by some other divergent writer stay orphaned until someone re-declares the
   * index. Making every table open pay an O(rows) verification scan is the wrong trade
   * for the common case. If orphaned entries ever show up in the field without a
   * re-declare to heal them, add an explicit repair entry point rather than a scan on
   * open.
   */
  private async reconcileMaintainedIndexes(
    storedSchema: StoredTableSchema,
    transactor?: ITransactor
  ): Promise<string[]> {
    if (!this.indexManager) {
      throw new Error('Table not initialized');
    }
    const manager = this.indexManager;
    const attached = storedSchema.indexes
      .filter(idx => manager.getIndexSchema(idx.name) === undefined
        || manager.getIndexTree(idx.name) === undefined)
      .map(idx => idx.name);
    // NOTE: setSchema REPLACES the manager's index list, so a `storedSchema` that is
    // missing an index the manager already maintains would narrow the maintained set
    // rather than widen it. The only write that shrinks a persisted list is DROP INDEX
    // (SchemaManager.removeIndex), and a drop through THIS instance unregisters the index
    // from the manager first, so the two agree. A drop by a SIBLING process narrows the
    // record while this manager keeps maintaining the tree until this instance
    // re-initializes: harmless (entries written into a tree nothing lists) unless the
    // dropped index was enforcing a UNIQUE constraint, whose synthesized tree (see
    // reassignUniqueEnforcement) then misses the rows this instance writes meanwhile — the
    // same stale-sibling shape as an index a sibling CREATED (producer three of
    // bug-stale-index-entry-causes-false-unique-refusal). The reads still fail loudly
    // (assertIndexMaintained) if it ever lands here narrower — switch this to a name-keyed
    // union of the two lists then.
    if (storedSchema.indexes.some(idx => manager.getIndexSchema(idx.name) === undefined)) {
      manager.setSchema(storedSchema);
    }
    for (const idx of storedSchema.indexes) {
      let tree = manager.getIndexTree(idx.name);
      if (!tree) {
        tree = await this.openIndexTree(idx.name, transactor);
        manager.registerIndexTree(idx.name, tree);
      }
      // Idempotent (keyed by collection id) — see TransactionBridge.registerCollection.
      this.registerTree(tree);
    }
    return attached;
  }

  /**
   * Whether this table instance actually maintains `indexName` — i.e. its
   * IndexManager carries the descriptor (so INSERT/UPDATE/DELETE stage into the
   * index) AND holds its tree open (so those stages have somewhere to land).
   *
   * 'unknown' while the table has not finished (even provisional) initialization:
   * the maintained set does not exist yet, so divergence cannot be judged — the
   * caller must defer to the scan-time backstop in resolveIndexTarget rather
   * than fail a plan against half-built state.
   */
  indexMaintenanceState(indexName: string): 'maintained' | 'unmaintained' | 'unknown' {
    if (!this.indexManager || (!this.isInitialized && !this.isProvisionallyInitialized)) {
      return 'unknown';
    }
    if (
      this.indexManager.getIndexSchema(indexName) === undefined
      || this.indexManager.getIndexTree(indexName) === undefined
    ) {
      return 'unmaintained';
    }
    return 'maintained';
  }

  /**
   * Begin a transaction on this virtual table
   */
  async begin(): Promise<void> {
    try {
      await this.ensureConnectionRegistered();
      await this.txnBridge.beginTransaction(this.options);
    } catch (error) {
      const wrapped = rewrapAsQueryError('Begin transaction failed', error);
      this.setErrorMessage(wrapped.message);
      throw wrapped;
    }
  }

  /**
   * Commit the virtual table transaction
   */
  async commit(): Promise<void> {
    try {
      await this.txnBridge.commitTransaction();
    } catch (error) {
      const wrapped = rewrapAsQueryError('Commit transaction failed', error);
      this.setErrorMessage(wrapped.message);
      throw wrapped;
    }
  }

  /**
   * Rollback the virtual table transaction
   */
  async rollback(): Promise<void> {
    try {
      await this.txnBridge.rollbackTransaction();
    } catch (error) {
      const wrapped = rewrapAsQueryError('Rollback transaction failed', error);
      this.setErrorMessage(wrapped.message);
      throw wrapped;
    }
  }

  /**
   * Delete this table's own persisted schema entry as part of teardown. Reads
   * its own transaction bridge for the active transactor and delegates to the
   * schema manager. Called from the module's destroy() on the resolved sibling
   * instance so the teardown path never reaches across this class's private
   * members. Best-effort by contract: the caller wraps this in a try/catch so a
   * schema-tree write failure can't stop teardown.
   */
  async deleteOwnSchema(): Promise<void> {
    const txnState = this.txnBridge.getCurrentTransaction();
    await this.schemaManager.deleteSchema(this.schemaName, this.tableName, txnState?.transactor);
  }

  /**
   * The plugin's catalog manager this table's schema reads and writes go through (NOT
   * Quereus's `db.schemaManager`). Exposed so the module can checkpoint the open
   * `APPLY SCHEMA` batch around each DDL statement that touches this table.
   */
  get catalogManager(): SchemaManager {
    return this.schemaManager;
  }

  /**
   * How this table reaches storage — the transactor, key network, libp2p options and storage
   * factories {@link resolveBinding} settled at construction. Exposed so the plugin can resolve
   * the blob backend of the network a named table uses
   * ({@link OptimysticModule.bindingOptionsOfTable}, `plugin.blobsFor`). Fixed for the life of the
   * instance, so reading it needs no initialization.
   */
  get bindingOptions(): ParsedOptimysticOptions {
    return this.options;
  }

  /**
   * Whether this instance owes the catalog its description, and so whether its next initialization
   * writes it. Cleared once a full initialization has; see {@link forgiveCatalogRecord} for the
   * other way out.
   */
  get owesCatalogRecord(): boolean {
    return this.owesRecord;
  }

  /**
   * Owe the catalog this instance's description: its next touch re-runs {@link doInitialize}, whose
   * declared-columns arm compares it with the record and writes it on any difference.
   */
  oweCatalogRecord(): void {
    this.owesRecord = true;
    this.isInitialized = false;
    this.isProvisionallyInitialized = false;
  }

  /**
   * Stop owing the catalog this instance's description: what it owed is no longer there to save,
   * or may not be written yet ({@link OptimysticModule.beginSchemaBatch}). A re-initialization still
   * pending stays pending, and views the record.
   */
  forgiveCatalogRecord(): void {
    this.owesRecord = false;
  }

  /**
   * Forget that this table's schema is persisted. Called by the module when the end-of-batch
   * catalog commit of an `APPLY SCHEMA` failed after this table was created or gained an
   * index inside it: the table is in Quereus's catalog and cached here as initialized, but
   * the record lacks what this machine's engine holds. The next touch re-runs {@link doInitialize},
   * whose declared-columns arm writes the schema — retrying the commit that failed, with the same
   * storage-adoption guard in front of it when no record exists. Nothing was cached in the
   * SchemaManager for this table (a batch seeds its cache only after its commit lands), so no stale
   * hit can mask the gap.
   *
   * The index list is refreshed from what the IndexManager maintains first: `tableSchema`
   * is the object CREATE TABLE handed over, and Quereus's CREATE INDEX REPLACES the engine's
   * TableSchema (`appendIndexToTableSchema` returns a new object) rather than mutating this
   * one — so without the refresh the re-persist would drop every index added since. The
   * IndexManager's descriptors carry the tags each index was CREATED with, so the engine's
   * current tags are copied back on afterwards; without that, the re-persist would undo an
   * `alter index … set tags` the failed commit was carrying.
   *
   * `withheldIndexes` names indexes whose tree the batch deferred and then failed to land.
   * They are left out of the refresh, along with any UNIQUE constraint derived from them
   * (in memory only — derived constraints are never persisted): re-persisting such an index
   * would list it in the catalog over a tree missing its entries, which is exactly the
   * silently-incomplete read the batch's tree-before-catalog order exists to prevent. The
   * re-initialized table then does not maintain it, so a read the planner routes through it
   * in THIS process refuses loudly (assertIndexMaintained) until the index is dropped and
   * re-created (DROP INDEX, then CREATE INDEX — the engine still lists it, so a re-apply plans
   * nothing and a bare CREATE INDEX is refused as a duplicate). A fresh Database's
   * `apply schema` rebuilds it too.
   */
  markSchemaUnpersisted(withheldIndexes: ReadonlySet<string> = new Set()): void {
    if (this.indexManager) {
      const kept = this.indexManager.getDeclaredIndexes().filter(idx => !withheldIndexes.has(idx.name));
      this.tableSchema = {
        ...this.tableSchema,
        indexes: this.schemaManager.storedIndexesToIndexSchemas(kept),
      };
      if (withheldIndexes.size > 0 && this.tableSchema.uniqueConstraints) {
        this.tableSchema = {
          ...this.tableSchema,
          uniqueConstraints: this.tableSchema.uniqueConstraints.filter(
            uc => uc.derivedFromIndex === undefined || !withheldIndexes.has(uc.derivedFromIndex),
          ),
        };
      }
      const current = this.db.schemaManager.findTable(this.tableName, this.schemaName);
      if (current) {
        this.tableSchema = withTagsOf(this.tableSchema, current);
      }
    }
    this.oweCatalogRecord();
  }
}

/**
 * Per-scan read-only wrapper exposing the COMMITTED (pre-transaction) view of an
 * already-initialized {@link OptimysticVirtualTable}.
 *
 * Returned by {@link OptimysticModule.connect} when Quereus passes
 * `_readCommitted: true` — the signal that this connection backs a `committed.<Table>`
 * reference inside a deferred CHECK (e.g. `FormationUsage.Monotonic`'s
 * `select max(UseNumber) from committed.FormationUsage`). Such a read MUST exclude the
 * rows the in-flight transaction has staged.
 *
 * Why a separate object rather than a flag on the shared table: `connect()` resolves to
 * a cached singleton per `schema.table`, and during deferred-constraint drain the engine
 * may scan the SAME table both live (e.g. `Strand.Authorized`'s `from FormationUsage`)
 * and committed. Storing committed-ness on the singleton would let one scan corrupt the
 * other's view. This wrapper is created per connect call and holds no mutable state — the
 * per-scan committed tracker is built and discarded inside the shared table's
 * {@link OptimysticVirtualTable.queryCommitted}. Mirrors the in-memory vtab's
 * unregistered committed-snapshot connection.
 */
class OptimysticCommittedTable extends VirtualTable {
  constructor(private readonly inner: OptimysticVirtualTable) {
    super(inner.db, inner.module, inner.schemaName, inner.tableName);
    this.tableSchema = inner.tableSchema;
  }

  async* query(filterInfo: FilterInfo): AsyncIterable<Row> {
    yield* this.inner.queryCommitted(filterInfo);
  }

  async update(): Promise<UpdateResult> {
    throw new QuereusError('Cannot modify committed-state snapshot', StatusCode.ERROR);
  }

  /**
   * A committed-read view must never enlist in the engine's transaction
   * coordination: upstream's `_readCommitted` contract forbids handing such a
   * connection to `Database.registerConnection` (it would receive the writer's
   * begin/commit/rollback/savepoint broadcasts — and this connection class drives
   * the SHARED TransactionBridge, so an enlisted committed view would drive the
   * writer's transaction). Refuse loudly rather than let a generic connection
   * helper enlist this view by accident.
   */
  createConnection(): VirtualTableConnection {
    throw new QuereusError(
      'A committed-read (_readCommitted) table cannot create a transaction connection',
      StatusCode.MISUSE,
    );
  }

  /** No connection, ever: the committed-read connect path registers nothing. */
  getConnection(): VirtualTableConnection | undefined {
    return undefined;
  }

  async disconnect(): Promise<void> {
    // No-op — and correct BECAUSE nothing was registered: the committed-read
    // connect path never calls registerConnection (see resolveConnectedTable's
    // `committed` arm) and createConnection/getConnection above make sure
    // nothing can enlist this view later, so there is genuinely nothing to tear
    // down and the engine's connection registry is left exactly as the writer had
    // it. The per-scan read tracker is created and dropped inside query().
  }
}

/** Rows assumed for a table nobody has analyzed — Quereus's memory and store modules' default. */
const UNKNOWN_TABLE_ROWS = 1000;

/** Fraction of a table one equality tuple is assumed to match when `analyze` statistics cannot say. */
const EQ_SELECTIVITY_WITHOUT_STATS = 0.1;

/**
 * Mirrors `SORT_COST_PER_COMPARISON` in `@quereus/quereus/src/vtab/memory/module.ts`, which that
 * module does not export, so this backend prices the Sort an access plan leaves above it as the
 * engine's own tables do.
 */
const SORT_COST_PER_COMPARISON = 0.1;

/**
 * One row an ordered walk fetches through the main tree by its primary key, against a scan's 1 per
 * row: a walk descends the main tree once per row, which GitHub #52 measured at about five times
 * what a scan costs per row when most of the table is wanted (docs/internals.md, *Finishing by
 * scanning*). It prices the walk with no filter alone ({@link unfilteredWalkCost}); with no filter
 * no seek competes, so it decides walk against scan and sort and tilts no comparison with a seek.
 */
const ROW_FETCH_COST = 5;

/** The cost of sorting `rows` rows above a plan that does not deliver the required ordering. */
function sortCost(rows: number): number {
  return rows <= 1 ? 0 : rows * Math.log2(rows) * SORT_COST_PER_COMPARISON;
}

/** The figures every candidate of one `getBestAccessPlan` call is priced from. */
interface PlanPricing {
  /** The table's row count: measured by `analyze`, else the default for an un-analyzed table. */
  readonly tableRowCount: number;
  /** One descent of a key's tree. */
  readonly seekCost: number;
  /** A full scan of the table, the plan that always works. */
  readonly tableScanCost: number;
}

/**
 * The rows a candidate reads under the licence `request.limit` grants: `limit + offset` when the
 * engine sent a limit, the candidate delivers whatever ordering is required, and it claims every
 * filter; `rows` otherwise. The engine sends a limit only when nothing between the scan and the
 * LIMIT can discard a row, and keeps a plan priced against it only when that plan claims every
 * filter — otherwise it asks again without one (`probeAccessPlan` in
 * `@quereus/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts`) — and a Sort above a plan
 * drains every row it produces. One rule for every candidate, because pricing some against the
 * bound and not others biases the comparison (`BestAccessPlanRequest.limit` in
 * `@quereus/quereus/src/vtab/best-access-plan.ts`); the counterpart of `rowsToProduce` in
 * `@quereus/quereus-store/src/common/store-module-access-plan.ts`.
 *
 * It sizes a candidate's per-row cost term only. A candidate's `rows` stays the cardinality,
 * since the engine applies the limit above it, and nothing truncates the read: its consumer stops
 * pulling.
 */
function rowsReadUnderLimit(
  request: BestAccessPlanRequest,
  rows: number,
  deliversOrdering: boolean,
  handledFilters: readonly boolean[],
): number {
  if (request.limit == null) return rows;
  if ((request.requiredOrdering?.length ?? 0) > 0 && !deliversOrdering) return rows;
  if (!handledFilters.every(handled => handled)) return rows;
  return Math.min(rows, request.limit + (request.offset ?? 0));
}

/**
 * What an ordered walk with no filter costs to read `wanted` rows, the scan it cannot avoid
 * included: one descent of the index, a fetch through the main tree for each of the first
 * {@link WALK_ROWS_BEFORE_SCAN} rows, and, when more are wanted, the table scan and sort the walk
 * then finishes with (`verifiedIndexRows`). So a read the switch covers is priced as the walk it
 * is, and a longer one above the scan and sort it turns into, by the fetches it made first.
 */
function unfilteredWalkCost(wanted: number, pricing: PlanPricing): number {
  const { seekCost, tableRowCount, tableScanCost } = pricing;
  const walked = seekCost + ROW_FETCH_COST * Math.min(wanted, WALK_ROWS_BEFORE_SCAN);
  return wanted > WALK_ROWS_BEFORE_SCAN ? walked + tableScanCost + sortCost(tableRowCount) : walked;
}

/** How a plan delivers the required ordering: the index whose tree it walks, and which way. */
interface OrderedWalk {
  readonly index: IndexSchema;
  readonly reverse: boolean;
}

/**
 * A plan `getBestAccessPlan` may answer with, before it is shaped into a `BestAccessPlanResult`.
 * Candidates are compared by {@link pricedWithSort}: `cost` is the plan's own and stays what the
 * engine is told, and a candidate that leaves the required ordering to a Sort above it is charged
 * for that Sort only when competing.
 */
interface PlanCandidate {
  readonly cost: number;
  readonly rows: number;
  readonly handledFilters: readonly boolean[];
  readonly isSet: boolean;
  readonly explains: string;
  readonly indexName?: string;
  readonly seekColumnIndexes?: readonly number[];
  /** Set when the plan delivers the request's whole required ordering. */
  readonly ordering?: OrderedWalk;
}

/**
 * What a candidate costs the statement when `required` is wanted above it: its own cost, plus the
 * Sort over its rows when it does not deliver the ordering. Only the comparison carries the sort
 * term; the plan's reported `cost` is its own.
 */
function pricedWithSort(candidate: PlanCandidate, required: readonly OrderingSpec[]): number {
  return required.length > 0 && candidate.ordering === undefined
    ? candidate.cost + sortCost(candidate.rows)
    : candidate.cost;
}

/**
 * The descriptor a plan that delivers an ordering returns, so the engine's structured access
 * path carries the walk's direction (`IndexDescriptor.reverse`) to `runQuery`; the engine takes
 * a supplied descriptor whenever its name is the plan's index (`resolveIndexDescriptor`).
 * `keyColumns` describes what the tree holds — ascending bytes, whatever the index declared.
 */
function walkDescriptor(walk: OrderedWalk): IndexDescriptor {
  return {
    name: walk.index.name,
    role: 'secondary',
    keyColumns: walk.index.columns.map(column => ({ columnIndex: column.index, desc: false, collation: column.collation })),
    unique: walk.index.unique === true,
    reverse: walk.reverse,
  };
}

/**
 * The position of the filter a seek claims for one key column: the first that fills the equality
 * role, since the engine seeks on the first and leaves a claim of any other unenforced (see
 * `findEqualityMatches` in `@quereus/quereus/src/vtab/memory/module.ts`). `-1` when there is none,
 * or when that filter compares under a collation the key column's does not refine
 * (`equalityServesKeyColumn`): a byte seek for `b = 'x' collate nocase` would miss `'X'`. A later
 * filter that would serve is not claimed in its place, for the same positional reason.
 *
 * A `runtimeSet` (`in (select …)`) is not claimed, which the contract allows; backlog
 * `feat-optimystic-in-subquery-seeks-the-index`.
 */
function firstEqualityRoleFilter(filters: readonly PredicateConstraint[], keyColumn: KeyColumn): number {
  const position = filters.findIndex(f =>
    f.usable && f.columnIndex === keyColumn.index && !f.runtimeSet && equalitySeekKeyCount(f) !== null,
  );
  return position >= 0 && equalityServesKeyColumn(filters[position]!, keyColumn) ? position : -1;
}

/** What a seek of a key's leading columns would claim. */
interface EqualitySeekMatch {
  /** Positions in the request's filters of the claimed filters, in key-column order. */
  readonly filterIndexes: readonly number[];
  /** How many keys the seek visits; more than one is a multi-seek. */
  readonly keyCount: number;
}

/**
 * The most keys a seek may visit once a later key column multiplies them. The first column's list
 * is the one the statement wrote and competes on cost alone; a later column's `in` multiplies it
 * (`a in (1..100) and b in (1..100)` is 10,000 seeks), so the column that would take the product
 * past this ends the match and stays a residual over the seek of the columns before it. The value
 * of `MAX_MULTI_SEEK_KEYS` in `@quereus/quereus-store/src/common/store-module-access-plan.ts`.
 */
const MAX_MULTI_SEEK_KEYS = 1000;

/**
 * The longest run of a key's leading columns a seek can serve: each must pass `canBeTrusted`
 * and carry an equality-role filter that compares under its collation ({@link firstEqualityRoleFilter}).
 * The seek visits the cross-product of the columns' values, so its key count is the product of
 * their counts, and a column whose count would take that product past {@link MAX_MULTI_SEEK_KEYS}
 * ends the match.
 */
function matchEqualitySeek(
  keyColumns: readonly KeyColumn[],
  tableInfo: TableSchema,
  filters: readonly PredicateConstraint[],
  canBeTrusted: (column: ColumnSchema | undefined, keyCollation: string | undefined) => boolean,
): EqualitySeekMatch {
  const filterIndexes: number[] = [];
  let keyCount = 1;
  for (const keyColumn of keyColumns) {
    if (!canBeTrusted(tableInfo.columns[keyColumn.index], keyColumn.collation)) break;
    const filterIndex = firstEqualityRoleFilter(filters, keyColumn);
    if (filterIndex < 0) break;
    const product = keyCount * equalitySeekKeyCount(filters[filterIndex]!)!;
    if (filterIndexes.length > 0 && product > keyCount && product > MAX_MULTI_SEEK_KEYS) break;
    filterIndexes.push(filterIndex);
    keyCount = product;
  }
  return { filterIndexes, keyCount };
}

/**
 * The fraction of the table one equality tuple over `eqColumns` is measured to match, by the
 * rule Quereus's memory and store modules use, so the backends agree and a seek's `rows`
 * matches what the engine would estimate for the same predicate: `1 / max(distinctCount, 1)`
 * per column, combined by the engine's own `combineConjunctive`.
 *
 * `undefined` without `analyze` statistics for every column, never a measured factor mixed with
 * a constant; the caller then takes {@link EQ_SELECTIVITY_WITHOUT_STATS}. A snapshot with
 * `rowCount` 0 (taken while the table was empty) counts as none: its `distinctCount`s of 0 would
 * read as "every row matches". `columnStats` is keyed by the lowercase current column name, so a
 * column added since the snapshot simply has no entry.
 */
function measuredEqualityTupleSelectivity(tableInfo: TableSchema, eqColumns: readonly number[]): number | undefined {
  const stats = tableInfo.statistics;
  if (!stats || stats.rowCount <= 0) return undefined;

  const factors: number[] = [];
  for (const colIdx of eqColumns) {
    const name = tableInfo.columns[colIdx]?.name;
    const colStats = name === undefined ? undefined : stats.columnStats.get(name.toLowerCase());
    if (!colStats) return undefined;
    factors.push(1 / Math.max(colStats.distinctCount, 1));
  }
  return factors.length > 0 ? combineConjunctive(factors) : undefined;
}

/**
 * An equality seek of `index`'s leading columns on `match` ({@link matchEqualitySeek}): one key, or
 * one per combination of the listed values of a multi-seek. It delivers the required ordering when a walk of the index
 * does (`walkDelivering`, which treats the sought columns as pinned) and the seek is of one key — a
 * multi-seek walks the index key by key, so it delivers none. The rows it is priced as reading
 * follow the one licence rule ({@link rowsReadUnderLimit}).
 */
function equalitySeekCandidate(
  index: IndexSchema,
  match: EqualitySeekMatch,
  tableInfo: TableSchema,
  request: BestAccessPlanRequest,
  pricing: PlanPricing,
): PlanCandidate {
  const { tableRowCount, seekCost } = pricing;
  const seekColumns = match.filterIndexes.map(fi => request.filters[fi]!.columnIndex);
  const multiSeek = match.keyCount > 1;
  // A prefix of a unique index is not unique.
  const uniqueSeek = seekColumns.length === index.columns.length && (index.unique ?? false);
  const measured = uniqueSeek ? undefined : measuredEqualityTupleSelectivity(tableInfo, seekColumns);
  const rowsPerKey = uniqueSeek ? 1 : tableRowCount * (measured ?? EQ_SELECTIVITY_WITHOUT_STATS);
  // The row count saturates at the table size: that is what makes a long list plan hash joins
  // above it, as it does over a memory table.
  const seekRows = Math.min(tableRowCount, match.keyCount * rowsPerKey);
  // The no-statistics constant is charged once rather than per key. It reaches the whole table
  // at ten values, so per key it would price every list of ten or more above a scan on an
  // un-analyzed table, and it would rank `a in (x, y)` below `b = ?` for no measured reason.
  // A measured figure reaches the table only as the list nears the column's distinct count,
  // which is where a scan really is cheaper.
  //
  // NOTE: at the un-analyzed default of 1000 rows this makes a list of 46 or more values cost
  // out as a scan, and under the in-process cost profile that goes back to a nested loop over
  // it. If pages of more than about 45 values show up slow on un-analyzed tables, the
  // no-statistics default is what to look at; `analyze` raises the crossover with the row count.
  const rowsRead = uniqueSeek || measured !== undefined ? seekRows : rowsPerKey;
  const indexRows = Math.max(1, Math.floor(seekRows));

  const required = request.requiredOrdering ?? [];
  const delivery = !multiSeek && required.length > 0 ? walkDelivering(required, index, tableInfo, request) : undefined;
  const handledFilters = request.filters.map((_, idx) => match.filterIndexes.includes(idx));
  const indexCost = match.keyCount * seekCost + rowsReadUnderLimit(request, rowsRead, delivery !== undefined, handledFilters);
  return {
    cost: indexCost,
    rows: indexRows,
    handledFilters,
    isSet: uniqueSeek && !multiSeek,
    indexName: index.name,
    seekColumnIndexes: seekColumns,
    explains: `${uniqueSeek ? 'Unique index' : 'Index'} ${multiSeek ? `multi-seek of ${match.keyCount} keys` : 'seek'} on ${index.name} ` +
      `(rows: ${indexRows}, cost: ${indexCost.toFixed(2)})`,
    ordering: delivery !== undefined ? { index, reverse: delivery.reverse } : undefined,
  };
}

/**
 * The fraction of the rows a seek's prefix admits that one range bound is assumed to keep. An
 * assumption, not a measurement — the one the primary-key range branch has always made — and a
 * read that outruns it finishes by scanning the table ({@link WALK_ROWS_BEFORE_SCAN}), which bounds
 * what a bad guess costs.
 */
const RANGE_BOUND_SELECTIVITY = 0.25;

/** The operators that bound a column from below, and the ones that bound it from above. */
const LOWER_BOUND_OPS: ReadonlySet<PredicateConstraint['op']> = new Set(['>', '>=']);
const UPPER_BOUND_OPS: ReadonlySet<PredicateConstraint['op']> = new Set(['<', '<=']);

/**
 * The position of the first filter on `columnIndex` whose operator is in `ops`, or -1. The first
 * whatever its value, because the engine seeks on the first lower and the first upper filter of a
 * column it is told is handled (`findLower` and `findUpper` in
 * `@quereus/quereus/src/planner/rules/access/rule-select-access-path.ts`), so a claim of any other
 * would have the engine seek on a bound this module never judged.
 */
function firstBoundFilter(filters: readonly PredicateConstraint[], columnIndex: number, ops: ReadonlySet<PredicateConstraint['op']>): number {
  return filters.findIndex(f => f.columnIndex === columnIndex && ops.has(f.op));
}

/**
 * Whether a range filter on `rangeColumn` can be claimed: usable, not a runtime set, compared under
 * the index column's own collation (`rangeServesKeyColumn`), and with a plan-time value that is a
 * string, NULL, or unknown until bound. The tree brackets bytes, which order `'X'` below `'w'`, so a
 * seek for `t > 'w' collate nocase` would miss `'X'`; such a bound stays with the engine, as a
 * residual over whatever else serves the statement. A literal of another type — `t > 5` on a text
 * column — stays with the engine over a scan: the tree cannot bracket it, and a plan that walked
 * the whole index to test every row would cost a scan while reporting a fraction of one. A
 * backstop today: the engine plans such a comparison as a cast of the column, which is no
 * constraint, so no filter of that shape reaches this module (docs/internals.md, the three kinds
 * of bound).
 */
function claimableBound(filter: PredicateConstraint, rangeColumn: KeyColumn): boolean {
  return filter.usable && !filter.runtimeSet && rangeServesKeyColumn(filter, rangeColumn)
    && (filter.value === undefined || filter.value === null || typeof filter.value === 'string');
}

/**
 * A range seek of `index`: the one-key equality seek `match` describes on its leading columns
 * ({@link matchEqualitySeek}; none for a range on the first column), then the first lower and the
 * first upper bound on the key column after them — the engine's `plan=3` or, with a prefix,
 * `plan=7`, told by `seekColumnIndexes` of the prefix columns followed by the range column.
 *
 * Undefined when the match is a multi-seek or already covers the whole index; when the range
 * column's bytes do not order as its values ({@link bytesOrderAsValues}); when it carries an `=`
 * or `in`, since the engine's equality arm would then seek on a filter this module did not claim;
 * when it carries no bound; or when either first bound is not claimable ({@link claimableBound}),
 * since the engine would seek on it whether or not it was claimed. A further bound on the same
 * side stays unclaimed, and the engine keeps it as a residual. The engine holds a prefix equality
 * of a range seek to the bounds' rule — the key column's own collation, not merely one it refines
 * (`rangeServesKeyColumn`) — which the prefix meets because {@link matchEqualitySeek} trusts only
 * BINARY key columns, over which the only refining collation is BINARY itself.
 *
 * Priced as one descent plus the rows the bounds are assumed to keep of what the prefix admits —
 * the prefix's measured or default equality selectivity, 1 with no prefix, times
 * {@link RANGE_BOUND_SELECTIVITY} per bound — or fewer, under the one licence rule
 * ({@link rowsReadUnderLimit}), when it delivers the ordering and nothing is left a residual: a
 * further bound on the same side, or a filter on another column, leaves the full count. It
 * delivers the required ordering when a walk of the index does (`walkDelivering`): a range filter
 * on the column satisfies that function's NULL rule.
 * At read time the bounds become tree keys, or a test on each row (`indexRangeScan`).
 */
function rangeSeekCandidate(
  index: IndexSchema,
  match: EqualitySeekMatch,
  tableInfo: TableSchema,
  request: BestAccessPlanRequest,
  pricing: PlanPricing,
): PlanCandidate | undefined {
  if (match.keyCount !== 1) return undefined;
  const rangeColumn = index.columns[match.filterIndexes.length];
  if (rangeColumn === undefined || !bytesOrderAsValues(rangeColumn, tableInfo)) return undefined;
  const filters = request.filters;
  if (filters.some(f => f.columnIndex === rangeColumn.index && (f.op === '=' || f.op === 'IN'))) return undefined;
  const bounds = [LOWER_BOUND_OPS, UPPER_BOUND_OPS]
    .map(ops => firstBoundFilter(filters, rangeColumn.index, ops))
    .filter(position => position >= 0);
  if (bounds.length === 0 || !bounds.every(position => claimableBound(filters[position]!, rangeColumn))) return undefined;

  const { tableRowCount, seekCost } = pricing;
  const prefixColumns = match.filterIndexes.map(fi => filters[fi]!.columnIndex);
  const prefixSelectivity = prefixColumns.length === 0
    ? 1
    : measuredEqualityTupleSelectivity(tableInfo, prefixColumns) ?? EQ_SELECTIVITY_WITHOUT_STATS;
  const rows = Math.max(1, Math.floor(tableRowCount * prefixSelectivity * RANGE_BOUND_SELECTIVITY ** bounds.length));
  const claimed = new Set([...match.filterIndexes, ...bounds]);
  const handledFilters = filters.map((_, idx) => claimed.has(idx));
  const required = request.requiredOrdering ?? [];
  const delivery = required.length > 0 ? walkDelivering(required, index, tableInfo, request) : undefined;
  const cost = seekCost + rowsReadUnderLimit(request, rows, delivery !== undefined, handledFilters);
  return {
    cost,
    rows,
    handledFilters,
    isSet: false,
    indexName: index.name,
    seekColumnIndexes: [...prefixColumns, rangeColumn.index],
    explains: `Index range seek on ${index.name} (prefix: ${prefixColumns.length}, bounds: ${bounds.length}, rows: ${rows}, cost: ${cost.toFixed(2)})`,
    ordering: delivery !== undefined ? { index, reverse: delivery.reverse } : undefined,
  };
}

/**
 * Optimystic Virtual Table Module
 */
export class OptimysticModule implements VirtualTableModule<VirtualTable, OptimysticModuleConfig> {
  /**
   * Concurrent `query()` calls on ONE connected table are safe (audited):
   *   - every scan's mutable state (read views, iterators, retry bookkeeping,
   *     `yieldedKeys`) is local to the generator invocation;
   *   - a committed scan reads a per-scan pinned view that never touches live state;
   *   - a live scan's `collection.update()` serializes behind the collection
   *     INSTANCE's latch (the latch key is scoped per `Collection` instance, not per
   *     collection id). Inside a transaction every scan on a table shares the one
   *     instance cached on the TransactionState, so that latch serializes them — and
   *     `TransactionCoordinator.commitOnce`/`execute` hold the same latch for the whole
   *     commit span, so a refresh cannot interleave with a mid-flight commit either.
   *     Outside a transaction `OptimysticCollectionFactory` caches nothing, so each scan
   *     resolves its OWN instance with its own tracker and source and there is no shared
   *     collection state left to serialize (the read cache beneath the instances is
   *     separately synchronized). Mid-scan tree mutation is tolerated regardless, via
   *     path-invalidation retry (replicated external commits impose the same interleaving
   *     with or without concurrent reads);
   *   - the one shared field a FAILING scan writes is `setErrorMessage(...)` —
   *     diagnostics only, last writer wins; accepted as-is.
   * Writes still serialize (this mode's contract); the bridge's single-writer
   * constraint is documented at `TransactionBridge.currentTransaction` and in
   * docs/transactions.md § "One writer at a time on the shared TransactionBridge".
   *
   * The read cost the planner prices these tables at is declared below, at {@link costProfile}.
   *
   * `readCommittedSnapshot` (declared below) routes eligible reads onto Quereus's
   * mutex-free concurrent path, so a committed read answers promptly and from a
   * coherent boundary even while another statement's commit is parked against an
   * unresponsive cohort. The obligation (upstream `VirtualTableModule` docs:
   * a `_readCommitted` connection serves ONE committed boundary for the life of the
   * scan; index-driven and full scans of the same connection agree) is held by:
   *   - per-scan pinned read views (`committedTreeView` → `Tree.readView`), built in
   *     one synchronous block per statement;
   *   - the snapshot-boundary pin (`CollectionSnapshot.context`): a dirty tree's
   *     committed view describes the PRE-transaction boundary even when the legacy
   *     multi-tree commit sweep has already flushed that tree but not its siblings;
   *   - session-mode publish being event-loop-atomic across collections
   *     (`TransactionCoordinator.commitOnce`'s fold loop has no await);
   *   - the degraded latch: after a partial commit, committed reads THROW until a
   *     clean commit/rollback restores a reconciled view;
   *   - first-touch isolation (`initializeForCommittedRead`): a committed read of a
   *     cold table never joins an in-flight writer transaction.
   * Proven by test/committed-read-stall.spec.ts (stalled-commit overlap in both
   * commit modes, driven through a gated transactor) and standing conformance cover
   * in test/committed-read-conformance.spec.ts. NOTE the residual, pre-existing
   * limit shared with the serialized path: after a partial commit durably splits a
   * table's trees, the cleared latch does NOT certify coherence — full-scan and
   * index-driven committed reads of the split table disagree until application-level
   * reconciliation (docs/correctness.md § "Partial landing"). The flag makes no
   * promise about a store that was already incoherent at rest.
   */
  readonly concurrencyMode = 'reentrant-reads' as const;
  readonly readCommittedSnapshot = true;

  /**
   * What reading this module's tables costs, as a Quereus storage category (`COST_PRESETS`),
   * which the planner prices index-nested-loop seeks with and gates its parallel, batched-outer
   * and eager-prefetch rules on. A cost hint only: no result depends on it. Chosen once, by
   * `register`, from the plugin config (`moduleCostProfile` in
   * `optimystic-adapter/cost-profile.ts`): the config's `cost_profile` when present, else the
   * category of the default transactor's storage — `distributed` for `network`, nothing
   * (Quereus's in-process `memory`) for the rest. Every `query()` pulls from the log first
   * (`collection.update()`), so on a remote table each seek pays at least one round trip.
   *
   * NOTE: accepted residual — the profile belongs to the module, so a table bound to another
   * transactor (`using optimystic(…, transactor=…)`, or a session's `default_vtab_args` that
   * differs from `default_transactor`) is priced as the default transactor's. A production
   * database runs every table on one transactor: the binding is never persisted and `hydrate`
   * binds every table alike (README § Warm Restart), so mixing is a test and development
   * arrangement, where a wrong hint changes no result. Revisit if a deployment genuinely mixes
   * transactors and plans badly — that needs a per-table cost from Quereus, an upstream request.
   */
  readonly costProfile?: ModuleCostProfile;

  private tables = new Map<string, OptimysticVirtualTable>();
  // The schema tree (`tree://optimystic/schema`) is plugin-global, so a single
  // SchemaManager per (transactor, key-network, network-name, raw-storage-
  // factory) tuple is enough. Sharing it means hydrateCatalog's `listTables`/
  // `getSchema` populate the same `schemaCache` that each table's
  // doInitialize will later consult, turning N per-table tree walks into N
  // cache hits.
  private schemaManagers = new Map<string, SchemaManager>();
  /**
   * The open `APPLY SCHEMA` catalog batch, between {@link beginSchemaBatch} and
   * {@link endSchemaBatch}. `managers` are the SchemaManagers whose catalog writes are being
   * held (every one that existed at begin, plus any created since); `written` records, per
   * manager, the tables that created or altered their persisted schema inside the batch —
   * the ones an end-commit failure on THAT manager leaves unpersisted; `dropped` the tables
   * whose DROP staged a gravestone — nothing can re-persist those, so the failure log names
   * them; `deferred` the populated index trees of each manager's tables whose flush was
   * handed to the end of the batch (keyed by tree, so a tree is flushed once however often
   * it was deferred), with the table and index each belongs to; `adopted` the catalog-only
   * changes the apply found already in a record, so their undo stays off it, and every tag change
   * it made, so their undo restores the record (see {@link alterCatalogOnly} and
   * {@link followTableTags}); `owed` what a refused batch before this one left owing, with the
   * engine's catalog as it stood before that apply, or before this one when none was refused.
   */
  private schemaBatch?: {
    managers: Set<SchemaManager>;
    written: Map<SchemaManager, Set<string>>;
    dropped: Map<SchemaManager, Set<string>>;
    deferred: Map<SchemaManager, Map<Tree<string, IndexEntry>, { tableKey: string; indexName: string }>>;
    adopted: AdoptedChanges;
    owed: OwedRecords;
  };

  /**
   * The adopted changes of a batch whose commit {@link endSchemaBatch} just refused, for the batch
   * Quereus opens next to run the undo DDL. The undo of an adopted change has to be recognised
   * there too, or it would remove from the record what another machine committed. The next
   * {@link beginSchemaBatch} takes it.
   *
   * NOTE: when a data-destroying step ran, Quereus opens no second batch, so these reach the next
   * apply instead. A change there that exactly reverses one of them, a tag change included, then
   * skips the record, and the next hydrate brings the change back. That takes an adopted change, a
   * refused commit and a data-destroying step in one apply, then the reversal in the next. The hook
   * is told nothing that separates the two batches; if Quereus ever says which batch is an unwind,
   * take these only then. The undo batch's own refusal reaches the same state:
   * `bug-optimystic-a-retry-after-two-refused-commits-leaves-the-change-out-of-the-record` (backlog).
   */
  private adoptedByRefusedBatch?: AdoptedChanges;

  /**
   * The tables a refused commit left owing their records, for the batch {@link beginSchemaBatch}
   * opens next. That batch is the unwind or, after a data-destroying step, the next apply, and the
   * hooks cannot tell which. {@link settleOwedRecords} does not need to: it compares the engine's
   * catalog with how it stood when the refused apply began.
   */
  private recordsOwedByRefusedBatch?: OwedRecords;

  /**
   * Tables a failed batch owes a record but which had no instance then: a tag change on a hydrated
   * table no statement has touched. The first statement that touches one builds an instance that
   * owes it ({@link instantiateTable}). Held in memory, so a restart loses the change; the next
   * `apply schema` then re-emits it.
   */
  private readonly tablesOwingRecords = new Set<string>();

  /** Databases whose schema changes this module listens to ({@link followTagChanges}). */
  private readonly followedDatabases = new WeakSet<Database>();

  /**
   * The tag saves {@link followTagChanges} has queued, one after another, so two tag statements
   * in one exec land in order. Never rejects: each step catches and logs its own failure.
   *
   * Every hook that writes the catalog ({@link create}, {@link createIndex}, {@link dropIndex},
   * {@link alterTable}, {@link destroy}) drains it ({@link whenCatalogPersisted}) at entry. Those
   * writes read the record and write it back whole, so a read made before a queued save landed
   * would put the old tags back; and inside `apply schema` the drain comes before the statement's
   * batch checkpoint ({@link underBatchCheckpoint}), so a later statement that fails cannot
   * withdraw an earlier one's save. Quereus runs statements one at a time and the listener fires
   * during the statement that made the change, so draining at the next hook is enough. The lazy
   * first-touch initialize does not drain: it writes only for a table owing its record, built from
   * the instance's `tableSchema`, which already carries the new tags, so whichever of the two writes
   * lands second writes them. `beginSchemaBatch` and `endSchemaBatch` drain too.
   */
  private catalogTagWrites: Promise<void> = Promise.resolve();

  constructor(
    private collectionFactory: CollectionFactory,
    private txnBridge: TransactionBridge,
    costProfile?: ModuleCostProfile,
  ) {
    this.costProfile = costProfile;
  }

  /** Quereus registered this module on `db`: listen for its tag changes from the first statement. */
  onRegister(db: Database): void {
    this.followTagChanges(db);
  }

  /**
   * Listen, once per `Database`, for `table_modified` of this module's tables, and save the tags
   * each changed. A tag change never reaches the module otherwise: Quereus swaps its own catalog entry
   * and announces the swap (`commitTagUpdate` in `@quereus/quereus/src/schema/manager.ts`).
   * Subscribed from {@link onRegister}, so a session that has only hydrated — no table
   * instantiated yet — hears its first `alter table … set tags` too.
   */
  private followTagChanges(db: Database): void {
    if (this.followedDatabases.has(db)) {
      return;
    }
    this.followedDatabases.add(db);
    db.schemaManager.getChangeNotifier().addListener(event => {
      if (event.type === 'table_modified' && this.ownsTable(db, event.newObject)) {
        this.followTableTags(event.oldObject, event.newObject);
      } else if (event.type === 'schema_removed') {
        this.forgetRemovedSchema(db, event.schemaName);
      }
    });
  }

  /**
   * A schema was removed from `db` (`SchemaManager.removeSchema`, the host-side detach): forget this
   * module's instances of its tables, as Quereus forgets its own per-table state. The engine fires no
   * per-table event for it, only this one, after the schema's tables are already gone from its catalog,
   * so the instances are found by the schema each was declared in — compared on the instance's own
   * `schemaName` rather than on the prefix of its key, which a dot inside a schema or table name would
   * make ambiguous.
   *
   * A detach is not a drop: nothing in storage or the catalog record is touched, and no scope leaves
   * the blob registry, so attaching the schema again and hydrating finds every table as it was. What is
   * released is what {@link OptimysticVirtualTable.releaseRegistrations} releases — the change
   * subscription and network watches, the materialized-view follower's registration, the commit-report
   * naming and the offline policy — and the instance itself, so a table re-created under the same name
   * is built afresh rather than refused as already existing. An offline entry already queued for such a
   * table still drains: the drain commits through the collections it sealed, which stay registered.
   *
   * Only instances whose `Database` is `db`: one module can serve several `Database`s, and a schema
   * of the same name in another stays as it is.
   */
  private forgetRemovedSchema(db: Database, schemaName: string): void {
    const removed = schemaName.toLowerCase();
    for (const [tableKey, table] of [...this.tables]) {
      if (table.db !== db || table.schemaName.toLowerCase() !== removed) continue;
      this.tables.delete(tableKey);
      table.releaseRegistrations();
      log('schema_removed(%s): released instance %s', schemaName, tableKey);
    }
  }

  /** Whether `schema` is a table of this module, judged as the engine resolves its module. */
  private ownsTable(db: Database, schema: TableSchema): boolean {
    return (schema.vtabModule ?? db.schemaManager.getModule(schema.vtabModuleName)?.module) === this;
  }

  /**
   * One `table_modified` of this module's table: the instance (when one exists) takes the new
   * tags, and a save of the tags the event changed joins {@link catalogTagWrites}. Only what the
   * event changed, judged against the record ({@link tagsToSave}) when the save runs: this machine's
   * whole view of the tags can be older than the record, and writing it would undo another machine's
   * change. So a structural `table_modified` (`ANALYZE`, a renamed column, the engine's follow-up
   * after CREATE INDEX or ADD CONSTRAINT, or any undo step of those) saves nothing and reads nothing.
   *
   * Synchronous, as Quereus's listeners are: nothing is awaited here. The open batch's adopted
   * changes are taken here too: after a refused commit they are that batch's, carried over by
   * {@link beginSchemaBatch}. A table no statement has touched since hydrate has no instance and
   * is saved through the manager it would be built with, created here so that a manager created
   * mid-apply joins the batch. (A table rename, the one `table_modified` that changes the name, is
   * refused for this module's tables, so the schema's name is the key the table is held under.)
   */
  private followTableTags(oldSchema: TableSchema, schema: TableSchema): void {
    const tableKey = `${schema.schemaName}.${schema.name}`.toLowerCase();
    try {
      const table = this.tables.get(tableKey);
      table?.followSchemaTags(schema);
      const changes = tagChangesBetween(oldSchema, schema);
      if (changes.length === 0) {
        return;
      }
      const manager = table?.catalogManager ?? this.createSchemaManager(this.parseTableSchema(schema));
      const adopted = this.schemaBatch?.adopted;
      const transactor = this.txnBridge.getCurrentTransaction()?.transactor;
      const slotsFor = (record: PersistedTableSchema) => tagsToSave(record, tableKey, changes, adopted);
      this.catalogTagWrites = this.catalogTagWrites.then(() => this.saveTableTags(manager, tableKey, schema, slotsFor, transactor));
    } catch (error) {
      log(`WARN: tag change on '${tableKey}' not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** One step of {@link catalogTagWrites}: save the tags `slotsFor` picks onto the table's catalog record. */
  private async saveTableTags(
    manager: SchemaManager,
    tableKey: string,
    schema: TableSchema,
    slotsFor: (record: PersistedTableSchema) => TagSlots,
    transactor: ITransactor | undefined
  ): Promise<void> {
    try {
      const outcome = await manager.persistTags(schema.schemaName, schema.name, slotsFor, transactor);
      if (outcome === 'saved') {
        // Inside `apply schema` the save staged into the batch, which is still open: endSchemaBatch
        // drains these saves before it closes it. A failed batch commit must mark the table
        // unpersisted like any other table the batch altered. A change that staged nothing must
        // not: that would re-persist this machine's older description.
        this.recordBatchEffect(manager, 'written', tableKey);
      } else if (outcome === 'no-record') {
        // An instance whose record never landed re-persists it, tags included, from its own
        // `tableSchema` on its next touch (see markSchemaUnpersisted).
        log(`tag change on '${tableKey}' not saved: the catalog holds no live record for the table`);
      }
    } catch (error) {
      // NOTE: accepted tradeoff — a failed tag save is logged, not reported: Quereus has no channel back from a schema-change listener, the same as the store module; revisit if Quereus gives listeners an async or error-reporting seam.
      // NOTE: accepted tradeoff — a failed tag save is not retried: it stays out of the record until the next change to those tags, or until `apply schema` after a restart re-emits a declared tag, so an imperative tag edit is lost at restart. Re-saving on the next event is what wrote one machine's older tags over another's. Revisit if hosts report lost tag saves: keep the failed changes per table and re-judge them on the next event.
      log(`WARN: failed to save tag change on '${tableKey}': ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Resolves once every tag change heard so far is saved to its table's catalog record (or its
   * save has failed and been logged). An imperative `alter … set|add|drop tags` returns before
   * its save lands, because Quereus does not await its schema-change listeners; a tag change an
   * `apply schema` makes lands before the apply returns. A host that closes a `Database` and
   * reopens the same storage in this process waits on this (or `plugin.dispose()`) in between.
   */
  async whenCatalogPersisted(): Promise<void> {
    let drained: Promise<void>;
    do {
      drained = this.catalogTagWrites;
      await drained;
    } while (drained !== this.catalogTagWrites);
  }

  /**
   * Refuse `operation` on `schemaName.tableName` while offline transactions that wrote the table are
   * queued (`OfflineMode.assertNoQueuedEntries`, docs/offline-sync.md §Schema changes). Each hook that
   * changes how a table's rows are stored calls it after its {@link whenCatalogPersisted} drain and
   * before it writes anything, so inside `apply schema` the refused step stages nothing into the
   * batch and the engine unwinds the apply as for any failed step. A bridge built bare has no queue.
   */
  private assertNoQueuedEntries(schemaName: string, tableName: string, operation: StorageShapeChange): void {
    this.txnBridge.getOfflineMode()?.assertNoQueuedEntries({ schemaName, tableName }, operation);
  }

  /**
   * {@link create}'s arm of the gate: a declaration over a collection that a live table already backs
   * is refused while that table has queued transactions, unless it declares the same columns and
   * primary key ({@link storedRowShape}) — such a re-declare reads and writes the queued rows exactly
   * as the live table does. Every live table over the collection is judged, since two tables declared
   * over one URI share its collections.
   */
  private assertRedeclarationKeepsShape(tableSchema: TableSchema): void {
    const collectionId = this.collectionFactory.getCollectionId(this.parseTableSchema(tableSchema));
    const shape = storedRowShape(tableSchema);
    for (const live of this.txnBridge.tablesOf(collectionId)?.values() ?? []) {
      const declared = this.tables.get(`${live.schemaName}.${live.tableName}`.toLowerCase())?.tableSchema;
      // NOTE: a table the bridge records with no instance here cannot be compared, and is treated as
      // differing. Unreachable while every queued transaction was staged through a live instance in
      // this process; revisit when queued transactions outlive a restart (offline-sync-journal).
      if (declared === undefined || storedRowShape(declared) !== shape) {
        this.assertNoQueuedEntries(live.schemaName, live.tableName, 'create table');
      }
    }
  }

  /**
   * Create a schema manager for a specific table's transactor configuration
   */
  private createSchemaManager(tableOptions: ParsedOptimysticOptions): SchemaManager {
    const fingerprint = [
      tableOptions.transactor ?? '',
      tableOptions.keyNetwork ?? '',
      tableOptions.libp2pOptions?.networkName ?? '',
      tableOptions.libp2pOptions?.port ?? 0,
      tableOptions.storageFactory ? '1' : '0',
    ].join('|');
    const cached = this.schemaManagers.get(fingerprint);
    if (cached) return cached;

    const manager = new SchemaManager(async (transactor, create) => {
      // Spread and override, as {@link openIndexTree} does, rather than copied field by field: the
      // catalog tree itself needs only the transactor fields, but the collection factory remembers
      // the FIRST options it sees per transactor key, and that record is what later builds the
      // network's BLOB store (`CollectionFactory.transactorOptions`). Assembled by hand, this
      // dropped the blob half of the storage options — two fields then, one `storageFactory` now —
      // so a `hydrate`, whose catalog read is the first thing to name the key in a restarted
      // process, built that network's blob store over fresh in-memory stores and found none of the
      // machine's pins. One field is a narrower hole, not a closed one; closing it is backlog
      // `debt-a-networks-storage-is-taken-from-one-collections-options`.
      const schemaOptions: ParsedOptimysticOptions = {
        ...tableOptions,
        collectionUri: 'tree://optimystic/schema',
        cache: true,
        encoding: 'json',
      };
      const txnState = transactor ? transactorOnlyState(transactor) : undefined;
      // Write paths bring the catalog into existence; read paths must observe an
      // absent catalog as absent (undefined) rather than as a table-less database.
      return create
        ? await this.collectionFactory.createOrGetCollection(schemaOptions, txnState)
        : await this.collectionFactory.getCollection(schemaOptions, txnState);
    });
    this.schemaManagers.set(fingerprint, manager);
    // A manager created mid-apply joins the open batch: its tables' catalog writes must
    // coalesce like every other's, and its commit runs from endSchemaBatch.
    if (this.schemaBatch) {
      manager.beginBatch();
      this.schemaBatch.managers.add(manager);
    }
    return manager;
  }

  /**
   * `APPLY SCHEMA` is starting its migration-DDL loop (Quereus fires this only when the loop
   * is non-empty, inside its execution lock). Open a catalog batch on every SchemaManager:
   * from here to {@link endSchemaBatch} their catalog writes collect in memory and their
   * catalog reads are served from that overlay plus one catalog tree opened once, instead of
   * one commit and a growing re-read per DDL statement (see `CatalogBatch`). No I/O here.
   *
   * `schemaName` is ignored: the optimystic catalog (`tree://optimystic/schema`) is ONE
   * tree for every engine schema — each record inside it is keyed by its table's schema and
   * name (`catalogKey`) — so the batch covers the whole catalog whichever schema is being
   * applied, and needs no per-schema scoping of its own. Batches never nest — the engine's lock
   * makes an overlapping apply impossible, so a second begin is a wiring bug and throws.
   *
   * What a refused batch left owing is forgiven for the length of this one, or the undo DDL's first
   * touch of such a table would write this machine's description, which can be older than the record,
   * into the overlay this batch commits. {@link endSchemaBatch} settles those tables again.
   */
  async beginSchemaBatch(db: Database, schemaName: string): Promise<void> {
    // A tag save already running reads and writes the catalog directly; let it land first, so
    // the batch reads the record it wrote rather than putting the old tags back at commit.
    await this.whenCatalogPersisted();
    if (this.schemaBatch) {
      throw new Error('Optimystic schema batch already open: beginSchemaBatch without a matching endSchemaBatch');
    }
    const managers = new Set<SchemaManager>();
    for (const manager of this.schemaManagers.values()) {
      manager.beginBatch();
      managers.add(manager);
    }
    const adopted = this.adoptedByRefusedBatch ?? new AdoptedChanges();
    this.adoptedByRefusedBatch = undefined;
    const owed = this.takeOwedRecords(db, schemaName);
    for (const tableKey of owed.tables) {
      this.tables.get(tableKey)?.forgiveCatalogRecord();
      this.tablesOwingRecords.delete(tableKey);
    }
    this.schemaBatch = { managers, written: new Map(), dropped: new Map(), deferred: new Map(), adopted, owed };
  }

  /**
   * What the batch now opening must settle. A table that wrote its record since the refusal has paid,
   * or {@link settleOwedRecords} would see the engine still differing from before the refused apply
   * and have it write this machine's description again, over whatever the record has gained since.
   * With nothing left owing, the batch compares against the engine's catalog as it stands now.
   */
  private takeOwedRecords(db: Database, schemaName: string): OwedRecords {
    const refused = this.recordsOwedByRefusedBatch;
    this.recordsOwedByRefusedBatch = undefined;
    const tables = new Set([...(refused?.tables ?? [])].filter(tableKey =>
      this.tables.get(tableKey)?.owesCatalogRecord ?? this.tablesOwingRecords.has(tableKey)));
    return { tables, engineAtStart: tables.size > 0 ? refused!.engineAtStart : this.engineEntries(db, schemaName) };
  }

  /** The engine's catalog entries of `schemaName`, by table key: what {@link settleOwedRecords} compares against. */
  private engineEntries(db: Database, schemaName: string): Map<string, TableSchema> {
    const entries = new Map<string, TableSchema>();
    for (const table of db.schemaManager.getSchema(schemaName)?.getAllTables() ?? []) {
      entries.set(`${table.schemaName}.${table.name}`.toLowerCase(), table);
    }
    return entries;
  }

  /**
   * Decide, for `tableKeys`, what is still owed once a batch has ended, and return the tables that
   * still owe. A table owes its record only while the engine's catalog holds what a refused commit
   * kept from the record. When the engine's entry describes the table as it did when the apply began
   * ({@link SchemaManager.describesSameTable}), the unwind has taken the apply back, and this
   * machine's description, possibly older than the record, must stay off it. Quereus's unwind of a
   * refused commit, its unwind of a failed step inside the same batch and a second refusal all arrive
   * here that way; a data-destroying step leaves the engine's entry changed, and the table owes.
   *
   * NOTE: accepted tradeoff — on a machine that hydrated before another machine's change, that owed
   * write still puts its older description over the record. It takes a data-destroying step and a
   * refused commit in one apply on a stale machine; revisit if the module ever learns which change a
   * refused commit kept from the record, so that only that change need be written.
   *
   * NOTE: accepted tradeoff — only the batch right after a refusal is compared with the entries from
   * before that refused apply. A table still owing later is compared with the entries from before
   * the apply being settled, so a later apply that touches it, is refused and is unwound forgives it,
   * and the record lacks the data-destroying apply's change until a restart's `apply schema` re-emits
   * it. Keeping an entry per owing table would close that; revisit if a host ever sees it.
   */
  private settleOwedRecords(db: Database, tableKeys: Iterable<string>, engineAtStart: ReadonlyMap<string, TableSchema>): Set<string> {
    const stillOwed = new Set<string>();
    for (const tableKey of tableKeys) {
      const table = this.tables.get(tableKey);
      if (this.engineKeptChanges(db, tableKey, engineAtStart.get(tableKey))) {
        stillOwed.add(tableKey);
        if (table) {
          table.oweCatalogRecord();
        } else {
          this.tablesOwingRecords.add(tableKey);
        }
      } else {
        table?.forgiveCatalogRecord();
        this.tablesOwingRecords.delete(tableKey);
      }
    }
    return stillOwed;
  }

  /**
   * Whether the engine's entry for `tableKey` differs from `atStart`, its entry when the apply began.
   * A table with no such entry was created by the apply, or sits in another schema than the one being
   * applied: it counts as changed while it exists, which only an instance can show here.
   */
  private engineKeptChanges(db: Database, tableKey: string, atStart: TableSchema | undefined): boolean {
    const table = this.tables.get(tableKey);
    if (!atStart) {
      return table !== undefined;
    }
    const now = db.schemaManager.findTable(atStart.name, atStart.schemaName);
    if (!now) {
      return false;
    }
    const manager = table?.catalogManager ?? this.createSchemaManager(this.parseTableSchema(now));
    return !manager.describesSameTable(atStart, now);
  }

  /**
   * The migration loop is over. For each joined SchemaManager in turn: land the populated index
   * trees its tables deferred ({@link OptimysticVirtualTable.addIndex}'s `deferFlush`), then
   * commit its catalog batch — ONE catalog commit per manager, zero I/O for a manager nothing
   * wrote through. Then close the batch. A cold apply over empty tables defers no tree at all
   * (an invented, empty index tree is left unwritten), so it costs exactly one commit.
   *
   * NOTE: commits on ERROR too, deliberately deviating from the upstream hook doc ("on error,
   * the module should discard the in-flight overlay"). The batch is a write-coalescing buffer,
   * not a transaction: the per-statement checkpoint in {@link underBatchCheckpoint} already
   * withdrew the failed statement's own catalog changes, and whatever the overlay holds when
   * this fires is what the engine's catalog holds too, so committing it is what keeps the two
   * describing the same tables. Since Quereus 4.20 an apply that fails part-way is normally
   * UNWOUND by the engine before this fires: each landed step's undo DDL (`DROP TABLE` for a
   * `CREATE TABLE`, `DROP INDEX IF EXISTS` for a `CREATE INDEX`) runs through this module's
   * ordinary hooks, inside the batch, so the overlay then holds the pre-apply state — a create
   * followed by its own gravestone, an index subtracted again — and committing it lands that
   * restored state (one commit; the create-then-gravestone pair is not elided). The exception is
   * a step the differ marks irreversible (`DROP TABLE`, which discards rows): it poisons the undo
   * journal before it runs, nothing is unwound, the apply reports the schema as partially
   * migrated, and the engine keeps the steps that landed — exactly the case the review NOTE on
   * `endSchemaBatch` in `@quereus/quereus/src/vtab/module.ts` warns about, for a module that
   * DISCARDS its overlay and so rewinds a substrate the catalog still describes as migrated.
   * Committing puts this module on the right side of that note by construction: partial or
   * restored, the overlay and the engine's catalog agree. Discarding would instead leave a
   * table the engine still lists (partial case), or one it has dropped (restored case, where the
   * gravestone is discarded with the create), in the engine's catalog and cached here as an
   * initialized instance with no matching record, so the next process hydrates something else.
   *
   * If one of a manager's deferred index trees fails to land, that manager's catalog is NOT
   * committed (see the ordering NOTE in the body) and its batch is discarded; if its catalog
   * commit itself fails, likewise nothing of it lands. Either way every table that created or
   * altered its schema through that manager is marked unpersisted
   * ({@link OptimysticVirtualTable.markSchemaUnpersisted}) so its next touch re-persists it —
   * WITHOUT any index whose tree did not land, since listing that index is the very failure the
   * ordering prevents — as long as the engine still holds what the record lacks
   * ({@link settleOwedRecords}). The remaining managers still land and commit, and the first failure is
   * rethrown. The engine logs and swallows it when there was a loop error. With no loop error it
   * is a refusal (Quereus 4.25): the apply fails and, unless a data-destroying step ran, the engine
   * opens a second batch and runs the undo DDL through this module's ordinary hooks, so a retry
   * re-sends the DDL. Those hooks accept the undo of a change the store never received: a drop of a
   * table with no record stages a gravestone, an index subtraction finds nothing to subtract, and a
   * catalog-only undo finds the record already agreeing. The marks above serve the data-destroying
   * case, where the engine keeps what landed; {@link beginSchemaBatch} forgives them while the undo
   * runs, and the end of that batch settles them against the engine's catalog.
   *
   * NOTE: Quereus requires that a refusal mean nothing from the batch reached the store. Across
   * several managers (tables over different transactors) that does not hold: a manager earlier in
   * the loop has committed when a later one refuses. The second batch's undo DDL takes that manager
   * back too, unless its own commit then fails, which leaves it holding the migration under a
   * restored engine catalog with only a log line, since the engine tolerates a second refusal from
   * a module that refused the first. Closing this needs one atomic commit across managers
   * (`feat-cross-collection-atomic-commit`, backlog).
   *
   * A table DROPPED inside the batch has no instance left to re-persist anything: its
   * gravestone is lost with the commit, the catalog keeps its live record past the DROP (the next
   * hydrate resurrects it, and a later CREATE over the same URI is not checked against it — the
   * same failure direction as the unbatched, best-effort {@link destroy}), so the log names those
   * tables too. A tag change on a hydrated table no statement has touched is listed with the
   * re-persisting tables but has no instance to mark, so it joins {@link tablesOwingRecords}: the
   * first statement that touches the table builds an instance from the engine's catalog entry, which
   * carries the new tags, and its initialization writes them.
   */
  async endSchemaBatch(db: Database, _schemaName: string, error?: unknown): Promise<void> {
    // The apply's tag changes stage into the batch, so they commit in its one catalog commit.
    await this.whenCatalogPersisted();
    const batch = this.schemaBatch;
    if (!batch) {
      throw new Error('Optimystic schema batch is not open: endSchemaBatch without a matching beginSchemaBatch');
    }
    this.schemaBatch = undefined;
    let failed = false;
    let firstFailure: unknown;
    const owed = new Set(batch.owed.tables);
    for (const manager of batch.managers) {
      // The deferred trees of this manager's tables that have not landed yet: each is removed as
      // it lands, so whatever remains when something throws is what the recovery must withhold.
      const unlanded = new Map(batch.deferred.get(manager));
      let step = 'index-tree flush';
      try {
        // NOTE: the index trees land BEFORE the catalog commit that lists their indexes, and a
        // tree that fails to land cancels that commit. The order is the point. Trees first, a
        // tree failing: no catalog record lists the index, and whatever the tree did receive is
        // harmless — a later CREATE INDEX of the same name adopts it and re-stages every row
        // idempotently (entries are keyed indexColumns‖primaryKey). Catalog first — the
        // unbatched order — a tree failing: the planner routes seeks through a listed index
        // whose entries are missing, and gets silently wrong results. Neither order is one
        // atomic commit (`feat-cross-collection-atomic-commit`, backlog).
        // NOTE: a tree whose table was DROPPED later in the same apply still lands here, as an
        // unlisted orphan (destroy never deletes index trees). If a migration ever plans CREATE
        // INDEX then DROP TABLE on one table and that sync throws, it cancels this manager's whole
        // catalog commit, gravestone included; then have destroy remove the table's `deferred`
        // entries the way dropIndex already removes a dropped index's.
        for (const tree of [...unlanded.keys()]) {
          if (tree.hasUnsyncedChanges()) {
            await tree.sync();
          }
          unlanded.delete(tree);
        }
        step = 'catalog commit';
        await manager.commitBatch();
      } catch (failure) {
        // Closes the batch when a tree flush threw before commitBatch ran; a no-op otherwise.
        manager.discardBatch();
        const withheld = new Map<string, Set<string>>();
        for (const { tableKey, indexName } of unlanded.values()) {
          withheld.set(tableKey, (withheld.get(tableKey) ?? new Set<string>()).add(indexName));
        }
        const unpersisted = [...(batch.written.get(manager) ?? [])];
        const dropped = [...(batch.dropped.get(manager) ?? [])];
        for (const tableKey of unpersisted) {
          this.tables.get(tableKey)?.markSchemaUnpersisted(withheld.get(tableKey));
          owed.add(tableKey);
        }
        log(
          'endSchemaBatch: %s failed: %s. The catalog batch was not committed. %d table(s) will re-persist ' +
          'their schema on next touch (%s), without the %d index(es) whose tree did not land (%s); %d dropped ' +
          'table(s) keep a live catalog record past their DROP — the next hydrate resurrects them and a later ' +
          'CREATE over the same URI is not checked against them (%s)',
          step, failure, unpersisted.length, unpersisted.join(', '), unlanded.size,
          [...unlanded.values()].map(({ tableKey, indexName }) => `${tableKey}.${indexName}`).join(', '),
          dropped.length, dropped.join(', ')
        );
        if (!failed) {
          failed = true;
          firstFailure = failure;
        }
      }
    }
    const stillOwed = this.settleOwedRecords(db, owed, batch.owed.engineAtStart);
    if (failed) {
      if (error === undefined) {
        this.adoptedByRefusedBatch = batch.adopted;
        this.recordsOwedByRefusedBatch = stillOwed.size > 0 ? { tables: stillOwed, engineAtStart: batch.owed.engineAtStart } : undefined;
      }
      throw firstFailure;
    }
  }

  /**
   * Run one DDL statement's work for `table` under the open schema batch's per-statement
   * checkpoint: a throw withdraws every catalog write the statement staged — and only those
   * — so a refused CREATE (the storage-adoption guard, or a failure later in doInitialize
   * after the schema already reached the overlay) leaves no record for the end-of-batch
   * commit to persist. On success — when `staged` says the work's result may have staged a write —
   * `tableKey` is recorded under `effect` for `manager`, the table's catalog manager
   * ({@link recordBatchEffect}) — taken rather than read off an instance, since a catalog-only
   * ALTER on a hydrated table no statement has touched has none. Outside a batch this is a plain
   * call.
   */
  private async underBatchCheckpoint<T>(
    manager: SchemaManager,
    effect: 'written' | 'dropped',
    tableKey: string,
    work: () => Promise<T>,
    staged: (result: T) => boolean = () => true
  ): Promise<T> {
    const checkpoint = manager.checkpointBatch();
    try {
      const result = await work();
      if (staged(result)) {
        this.recordBatchEffect(manager, effect, tableKey);
      }
      return result;
    } catch (error) {
      if (checkpoint) {
        manager.restoreBatch(checkpoint);
      }
      throw error;
    }
  }

  /**
   * Inside an open `APPLY SCHEMA` batch, record that `tableKey` (whose catalog record `manager`
   * holds) was `written` or `dropped` by it — the lists {@link endSchemaBatch} recovers from when
   * that manager's commit fails. Nothing outside a batch.
   */
  private recordBatchEffect(manager: SchemaManager, effect: 'written' | 'dropped', tableKey: string): void {
    const batch = this.schemaBatch;
    if (!batch) {
      return;
    }
    const affected = batch[effect].get(manager) ?? new Set<string>();
    batch[effect].set(manager, affected.add(tableKey));
  }

  /**
   * Parse table schema options into configuration
   */
  private parseTableSchema(tableSchema: TableSchema): ParsedOptimysticOptions {
    const args = tableSchema.vtabArgs || {};
    // Plugin-level defaults — configured via the `config` object passed to register()
    // and surfaced on the table schema as `vtabAuxData`. Per-table `USING optimystic(...)`
    // args override these; unset defaults fall back to production values.
    const aux = ((tableSchema as unknown as { vtabAuxData?: Record<string, unknown> }).vtabAuxData) ?? {};

    // Extract collection URI from first positional argument or use the default location,
    // which includes the engine schema so same-named tables in two schemas never share storage.
    const collectionUri = (args['0'] as string) || defaultCollectionUri(tableSchema.schemaName, tableSchema.name);

    return {
      collectionUri,
      ...resolveBinding(args, aux),
      cache: args['cache'] !== false,
      encoding: (args['encoding'] as 'json' | 'msgpack') || 'json',
    };
  }

  /**
   * Build (and cache) an OptimysticVirtualTable for the given TableSchema.
   * Shared by create() (new storage), connect() (catalog-bound after import or
   * via runtime query), and hydrateCatalog() (catalog warm-up).
   */
  private async instantiateTable(
    db: Database,
    tableSchema: TableSchema,
    options?: ParsedOptimysticOptions
  ): Promise<OptimysticVirtualTable> {
    const tableKey = `${tableSchema.schemaName}.${tableSchema.name}`.toLowerCase();
    const existing = this.tables.get(tableKey);
    if (existing) {
      // Initialization is the CALLER's job (create/resolveConnectedTable/createIndex do it,
      // each through the entry point its path requires) — initializing here would
      // force a full, transaction-joining initialize onto the committed-read path.
      return existing;
    }

    const tableOptions = options ?? this.parseTableSchema(tableSchema);
    const schemaManager = this.createSchemaManager(tableOptions);
    const table = new OptimysticVirtualTable(
      db,
      this,
      tableSchema.schemaName || 'main',
      tableSchema.name,
      tableSchema,
      tableOptions,
      this.collectionFactory,
      this.txnBridge,
      schemaManager
    );
    if (this.tablesOwingRecords.delete(tableKey)) {
      table.oweCatalogRecord();
    }

    this.tables.set(tableKey, table);
    return table;
  }

  /**
   * Creates the persistent definition of a virtual table
   */
  async create(
    db: Database,
    tableSchema: TableSchema
  ): Promise<OptimysticVirtualTable> {
    await this.whenCatalogPersisted();
    const tableKey = `${tableSchema.schemaName}.${tableSchema.name}`.toLowerCase();

    // Check if table already exists
    if (this.tables.has(tableKey)) {
      throw new Error(`Optimystic table '${tableSchema.name}' already exists in schema '${tableSchema.schemaName}'.`);
    }
    this.assertRedeclarationKeepsShape(tableSchema);

    const table = await this.instantiateTable(db, tableSchema);
    table.oweCatalogRecord();

    // Initialize table and register connection before returning
    // This ensures the table is fully ready for queries and transactions
    try {
      // Before the batch checkpoint that initializes the table, so a declaration whose reference
      // tree cannot be registered writes nothing else. Registering first is harmless if the create
      // then fails: an id whose tree was never written reads as an empty tree, certainly. A
      // re-declare of an existing table pays one registry read the first time in a process.
      if (tableSchema.columns.some(isBlobRefColumn)) {
        await this.registerBlobScope(tableSchema);
      }
      await this.underBatchCheckpoint(table.catalogManager, 'written', tableKey, async () => {
        await table.initialize();
        await table.ensureConnectionRegistered();
      });
    } catch (error) {
      // A refused CREATE must leave no cached instance behind. The storage-adoption
      // guard's message tells the user to re-declare (different columns, or a
      // different URI) — that retry arrives as another create() for the same key,
      // which the has-check above would reject as "already exists" if the failed
      // instance stayed cached. Nothing was registered with Quereus yet.
      this.tables.delete(tableKey);
      table.releaseRegistrations();
      throw error;
    }

    return table;
  }

  /**
   * Put a table's reference tree into its network's scope registry, and refuse the statement when
   * that cannot be confirmed: a scope the registry does not list is a scope a storage node never
   * reads, so a reference committed into it would not keep its blob alive.
   *
   * Called by the `CREATE TABLE` of a table that HAS a `blobref` column and by the ADD COLUMN that
   * gives a table its FIRST one — each caller judges that, since at ADD COLUMN time the table's own
   * column list does not have the new column yet.
   *
   * Deliberately NOT called by hydrate: docs/internals.md §A first touch writes only what the table owes
   * forbids a first touch writing what the table does not owe, and a hydrated table's tree was
   * registered by whichever machine created it. The remaining gap — a tree missing from the
   * registry, because it was created by a build that registered nothing, or dropped on another
   * machine while this one kept writing — is closed where it matters:
   * `SqlBlobPins` confirms the scope before any announcement names it, and a receiver only ever
   * reads a scope it was told about.
   */
  private async registerBlobScope(tableSchema: TableSchema): Promise<void> {
    const { network, scope } = await this.blobScopeOf(tableSchema);
    const outcome = await this.collectionFactory.blobScopes.ensure(network, scope);
    if (!outcome.registered) {
      throw new QuereusError(
        `Cannot register the blob reference tree of table '${tableSchema.schemaName}.${tableSchema.name}' `
        + `(scope '${scope}') in its network's scope registry, so the blobs its rows reference could not be `
        + `kept: ${outcome.cause instanceof Error ? outcome.cause.message : String(outcome.cause)}`,
        StatusCode.ERROR,
        outcome.cause instanceof Error ? outcome.cause : undefined,
      );
    }
  }

  /**
   * Take a dropped table's reference tree out of its network's scope registry, which makes the
   * blobs it listed unreferenced there. A failure is logged and does not stop the drop, like the
   * gravestone failure beside it: the blobs that tree lists then stay referenced, which keeps
   * bytes rather than losing them. The reference tree itself stays in storage, as a dropped
   * table's index trees do.
   *
   * NOTE: accepted tradeoff — a table re-created over the same URI re-registers the old tree,
   * whose leftover entries then keep their blobs alive; it never loses one. Revisit if reclaiming
   * those matters. Recorded in docs/blobs.md §Lifetime under *Accepted limits*.
   */
  private async unregisterBlobScope(tableSchema: TableSchema): Promise<void> {
    try {
      const { network, scope } = await this.blobScopeOf(tableSchema);
      await this.collectionFactory.blobScopes.unregister(network, scope);
    } catch (error) {
      log(
        'destroy(%s.%s): unregistering the blob reference tree failed; the blobs its rows referenced ' +
        'stay referenced in this network\'s scope registry: %s',
        tableSchema.schemaName, tableSchema.name, error
      );
    }
  }

  /** The network binding and reference-tree scope of `tableSchema`, resolved without a blob service. */
  private async blobScopeOf(tableSchema: TableSchema): Promise<{ network: NetworkBinding; scope: BlobScope }> {
    const options = this.parseTableSchema(tableSchema);
    return {
      network: await this.collectionFactory.networkBinding(options),
      scope: this.collectionFactory.getCollectionId(blobReferenceOptions(options)),
    };
  }

  /**
   * Connects to an existing virtual table definition.
   * If the table isn't yet cached (e.g. after catalog hydration on a fresh
   * `Database`, or when called by Quereus's runtime against an imported
   * schema), instantiate it from the supplied tableSchema and let
   * initialize() bind it to the persisted storage.
   *
   * When Quereus passes `_readCommitted: true` (a `committed.<Table>` reference in a
   * deferred CHECK), wrap the resolved table in a per-scan {@link OptimysticCommittedTable}
   * that reads the pre-transaction snapshot — see that class for why the committed view is
   * a distinct object rather than a flag on the cached singleton.
   */
  async connect(
    db: Database,
    _pAux: unknown,
    _moduleName: string,
    schemaName: string,
    tableName: string,
    options: OptimysticModuleConfig,
    tableSchema?: TableSchema
  ): Promise<VirtualTable> {
    const committed = options?._readCommitted === true;

    // The committed path resolves (and, on first touch, PROVISIONALLY initializes)
    // the table but never registers a connection: a `_readCommitted` connection must
    // not join the writer's transaction, and since such reads run outside the exec
    // mutex a first-touch committed read must not mutate the engine's connection
    // registry — or the bridge's transaction/collection state — mid-transaction
    // (see OptimysticVirtualTable.initializeForCommittedRead).
    const baseTable = await this.resolveConnectedTable(db, schemaName, tableName, committed, tableSchema);

    // Honour the committed-read flag with a per-scan read-only view; the shared table
    // is unchanged, so a concurrent live scan of it keeps its live view.
    if (committed) {
      return new OptimysticCommittedTable(baseTable);
    }
    return baseTable;
  }

  /**
   * Compare every secondary index of `schemaName.tableName` against the table's rows, in both
   * directions; see {@link OptimysticVirtualTable.verifyIndexes} for what is read and what is
   * reported. Resolves the table the way {@link connect} does, so a table hydrated into the
   * catalog that no statement has touched yet is initialized first. Throws for a table neither
   * this module's cache nor the engine's catalog knows, and for a catalog table another module
   * owns (resolving that one would build an Optimystic instance over somebody else's table).
   */
  async verifyIndexes(db: Database, tableName: string, schemaName = 'main'): Promise<IndexIntegrityReport[]> {
    const catalogEntry = db.schemaManager.findTable(tableName, schemaName);
    if (catalogEntry) {
      if (!this.ownsTable(db, catalogEntry)) {
        throw new Error(
          `Cannot verify indexes of '${schemaName}.${tableName}': it is not an Optimystic table ` +
          `(module '${catalogEntry.vtabModuleName}').`,
        );
      }
    }
    const table = await this.resolveConnectedTable(db, schemaName, tableName, false);
    return await table.verifyIndexes();
  }

  /**
   * Resolve (and initialize) the cached {@link OptimysticVirtualTable} for a
   * schema.table, instantiating it from the supplied/looked-up schema on first
   * connect. Shared by {@link connect} for both the live and committed-read paths.
   * The committed path (`committed: true`) initializes through
   * {@link OptimysticVirtualTable.initializeForCommittedRead} (which refuses to
   * join an in-flight writer transaction) and never registers a connection.
   *
   * NOTE: a connect is not run under the open `APPLY SCHEMA` batch's per-statement
   * checkpoint ({@link underBatchCheckpoint} wraps create, createIndex, dropIndex, alterTable's
   * catalog-only arms and destroy — and the first-touch initialize of createIndex and dropIndex
   * runs inside it — but not plain connects). A first touch mid-apply writes nothing unless the
   * table owes its record ({@link OptimysticVirtualTable.owesCatalogRecord}); one that does
   * re-persists it from here, and that write stays in the overlay if the statement then throws.
   * Two statements reach this today, both reading rows before alterTable runs: an ADD COLUMN of a
   * NOT NULL column with no default (refused after the read), and ADD CONSTRAINT … CHECK, whose
   * stored rows Quereus checks against the new CHECK (see `addCheckConstraint`). Fine while a
   * failure after the connect stays rare — before the batch that write was committed before the
   * throw anyway. If a mid-apply statement that commonly fails after its connect appears, wrap it too.
   */
  private async resolveConnectedTable(
    db: Database,
    schemaName: string,
    tableName: string,
    committed: boolean,
    tableSchema?: TableSchema
  ): Promise<OptimysticVirtualTable> {
    const resolved = await this.lookupOrInstantiate(db, schemaName, tableName, tableSchema);
    if (!resolved) {
      throw new Error(`Optimystic table definition for '${tableName}' not found. Cannot connect.`);
    }

    const { table, fresh } = resolved;
    if (committed) {
      await table.initializeForCommittedRead();
    } else {
      await table.initialize();
      if (fresh) {
        await table.ensureConnectionRegistered();
      }
    }

    return table;
  }

  /**
   * The cached {@link OptimysticVirtualTable} for schema.table or, on this process's first
   * touch of it (a table hydrated into Quereus's catalog that no statement has used yet), a
   * new UNINITIALIZED instance built from `tableSchema` or else the engine's catalog entry.
   * `fresh` says which. Initializing — and through which entry point — is the caller's job
   * ({@link resolveConnectedTable}, {@link createIndex}). Undefined when neither the cache
   * nor the engine's catalog knows the table. {@link destroy} deliberately does not use
   * this: see {@link instantiateForTeardown}.
   */
  private async lookupOrInstantiate(
    db: Database,
    schemaName: string,
    tableName: string,
    tableSchema?: TableSchema
  ): Promise<{ table: OptimysticVirtualTable; fresh: boolean } | undefined> {
    const tableKey = `${schemaName}.${tableName}`.toLowerCase();
    const cached = this.tables.get(tableKey);
    if (cached) {
      return { table: cached, fresh: false };
    }

    const resolvedSchema = tableSchema ?? db.schemaManager.findTable(tableName, schemaName);
    if (!resolvedSchema) {
      return undefined;
    }
    return { table: await this.instantiateTable(db, resolvedSchema), fresh: true };
  }

  /**
   * Hydrate Quereus's in-memory catalog from persisted vtab schemas, so a
   * subsequent `apply schema` (or `CREATE TABLE IF NOT EXISTS`) sees existing
   * tables and avoids re-emitting per-table CREATE/CREATE INDEX statements
   * against storage on every cold start.
   *
   * Idempotent — tables already present in the catalog are skipped.
   * Returns the count of tables and indexes added to the catalog.
   */
  async hydrateCatalog(
    db: Database,
    config: Record<string, SqlValue> = {},
    auxData?: unknown
  ): Promise<{ tables: number; indexes: number }> {
    // How THIS session reaches storage. The record carries no binding (see
    // `identityVtabArgs`), so a hydrated table gets the session's, the way a `create table`
    // without a `using` clause would — and the catalog is opened through the same one.
    const sessionVtabArgs = this.sessionDefaultVtabArgs(db);
    const options = this.deriveDefaultOptions(config, sessionVtabArgs);
    const schemaManager = this.createSchemaManager(options);

    let tableNames: QualifiedTableName[];
    try {
      tableNames = await schemaManager.listTables();
    } catch (error) {
      // No persisted schema tree yet (cold start) — nothing to hydrate.
      const message = error instanceof Error ? error.message : String(error);
      if (/not found|missing|empty/i.test(message)) {
        return { tables: 0, indexes: 0 };
      }
      throw error;
    }

    let tables = 0;
    let indexes = 0;
    let firstHydrated: QualifiedTableName | undefined;
    for (const { schemaName, tableName } of tableNames) {
      // Each table goes back into the engine schema it was declared in — never the host's
      // current schema. Its schema is part of its storage location (`defaultCollectionUri`)
      // and of its catalog key, so re-stamping it elsewhere would open a different, empty
      // collection and file its next write under a different record. A schema that holds no
      // tables yet in this process is created, as a later `apply schema` of it would.
      const targetSchema = db.schemaManager.getSchema(schemaName);
      if (targetSchema?.getTable(tableName)) continue;

      const stored = await schemaManager.getSchema(schemaName, tableName);
      if (!stored) continue;

      const hydratedSchema = schemaManager.storedToTableSchema(stored, this, auxData, sessionVtabArgs);
      (targetSchema ?? db.schemaManager.addSchema(schemaName)).addTable(hydratedSchema);
      tables++;
      firstHydrated ??= { schemaName, tableName };
      indexes += hydratedSchema.indexes?.length ?? 0;
    }

    if (firstHydrated) await this.registerBridgeConnection(db, firstHydrated, options);

    return { tables, indexes };
  }

  /**
   * Register ONE connection with the engine, so this `Database` has an Optimystic connection
   * listening before any statement runs.
   *
   * Quereus begins an autocommit write statement's transaction before it evaluates the statement,
   * and broadcasts that `begin` to every connection registered with the `Database` — which is what
   * makes `StampId()` inside `insert … values (StampId(), …)` answer that statement's stamp rather
   * than NULL. A `create table` and a table's first touch each register a connection; hydration put
   * the tables back in the engine's catalog but registered none, so the first write statement of a
   * restarted process evaluated its rows with no Optimystic transaction open, and a `StampId()`
   * primary key arrived NULL.
   *
   * One connection is enough: every Optimystic connection drives the same {@link TransactionBridge},
   * and {@link beginTransaction} reads only the binding out of the options it is handed (transactor,
   * key network, signer — never the collection URI), which for a hydrated table is this session's
   * default either way (a catalog record carries no binding; see `identityVtabArgs`). More would
   * cost — see the note on `OptimysticVirtualTableConnection.commit` for what each extra registered
   * connection adds to every later commit — hence one, not one per hydrated table.
   *
   * Registered under a hydrated table's name, so that table's first touch ADOPTS this connection
   * ({@link OptimysticVirtualTable.ensureConnectionRegistered} reuses an Optimystic connection
   * already registered for the name) instead of adding a second one. No table instance is built:
   * caching an uninitialized one here would make that table's first `connect` ignore the
   * `tableSchema` Quereus supplies for it, which is the schema that path is documented to build from.
   *
   * The guard is per `Database`, not per table name: a host that declared an Optimystic table
   * before hydrating already has one listening, and a second beside it would only add the
   * per-commit cost above for reach this `Database` already has.
   */
  private async registerBridgeConnection(
    db: Database,
    table: QualifiedTableName,
    options: ParsedOptimysticOptions,
  ): Promise<void> {
    const internal = db as DatabaseInternal;
    const existing: readonly VirtualTableConnection[] = internal.getAllConnections();
    if (existing.some(connection => connection instanceof OptimysticVirtualTableConnection)) return;
    await internal.registerConnection(
      new OptimysticVirtualTableConnection(table.tableName, this.txnBridge, options),
    );
  }

  /**
   * The collections `table` backs — its main tree and its index trees, the instances every statement
   * reads and stages through — after initializing the table as a statement's first touch would
   * ({@link resolveConnectedTable}'s live path: instantiated from the engine's catalog if no statement
   * has used it yet, initialized, its connection registered). `undefined` when the engine's catalog
   * does not know the table. For the offline mode's restore after a restart
   * (`OfflineMode.restore`), which re-stages a journaled transaction's segments into these instances
   * (docs/offline-sync.md §Restore after a restart). Whatever initialization throws propagates: the
   * restore reads a `BlockUnavailableError` along the cause chain as "defer", anything else as a fault.
   */
  async collectionsOfTable(db: Database, table: QualifiedTableName): Promise<readonly Collection<any>[] | undefined> {
    const resolved = await this.lookupOrInstantiate(db, table.schemaName, table.tableName);
    if (!resolved) return undefined;
    await resolved.table.initialize();
    if (resolved.fresh) await resolved.table.ensureConnectionRegistered();
    const registry = this.txnBridge.getCollectionRegistry();
    return this.txnBridge.collectionsOf(table).flatMap(id => {
      const collection = registry.get(id);
      return collection === undefined ? [] : [collection];
    });
  }

  /**
   * How a table declared with no `using` clause reaches storage: the session's `default_vtab_args`
   * and the plugin's registration config, resolved the one way every path resolves a binding
   * ({@link resolveBinding}). Resolved on each call rather than at registration, because a host may
   * set the session's `default_vtab_args` after `register` returns.
   *
   * The `collectionUri` is the plugin catalog's and means nothing to a caller that only wants the
   * binding — a blob backend reads the transactor, the key network and the libp2p options and
   * nothing else (`plugin.blobs`, `CollectionFactory.getBlobBackend`).
   */
  defaultBindingOptions(db: Database, config: Record<string, SqlValue>): ParsedOptimysticOptions {
    return this.deriveDefaultOptions(config, this.sessionDefaultVtabArgs(db));
  }

  /**
   * How `schemaName.tableName` reaches storage ({@link OptimysticVirtualTable.bindingOptions}),
   * derived by {@link tryBindingOptionsOfTable}, with that method's `undefined` turned into the
   * refusal it stands for.
   *
   * Throws a `QuereusError` for a table neither this module's cache nor the engine's catalog knows,
   * and for a catalog table another module owns — answering for that one would report somebody
   * else's table as an Optimystic binding, as {@link verifyIndexes} explains. The two messages are
   * `plugin.blobsFor`'s documented refusals, which
   * `packages/quereus-plugin-optimystic/test/blob-functions.spec.ts` pins.
   */
  bindingOptionsOfTable(db: Database, tableName: string, schemaName = 'main'): ParsedOptimysticOptions {
    const options = this.tryBindingOptionsOfTable(db, tableName, schemaName);
    if (options) return options;
    // Only on the refusal path, and only to say WHICH refusal it is: the lookup above answers
    // `undefined` for both, where `plugin.blobsFor`'s two documented messages differ.
    const catalogEntry = db.schemaManager.findTable(tableName, schemaName);
    if (!catalogEntry) {
      throw new QuereusError(
        `Optimystic table '${schemaName}.${tableName}' not found.`,
        StatusCode.ERROR,
      );
    }
    throw new QuereusError(
      `'${schemaName}.${tableName}' is not an Optimystic table (module '${catalogEntry.vtabModuleName}').`,
      StatusCode.ERROR,
    );
  }

  /**
   * The whole binding derivation, and the one place it lives: read off the cached instance when a
   * statement has already touched the table, and otherwise parsed straight from the engine's
   * catalog entry ({@link parseTableSchema}) — which is the same derivation
   * {@link instantiateTable} would perform, and the whole of what a binding depends on. `undefined`
   * for a table neither this module's cache nor the engine's catalog knows, and for a catalog table
   * another module owns.
   *
   * Deliberately builds NO instance for an untouched table: an uninitialized one left in
   * {@link tables} would make that table's first `connect` ignore the `tableSchema` Quereus supplies
   * for it, which is the schema that path is documented to build from (the same reason
   * {@link registerBridgeConnection} caches none). Nothing here reads storage or registers anything.
   *
   * Answering `undefined` rather than throwing is what {@link getContentStore} needs, following
   * `getBackingHost`'s rule — a module answers `undefined` for a table it does not own.
   * {@link bindingOptionsOfTable} is the throwing form, for the callers that want one.
   */
  private tryBindingOptionsOfTable(db: Database, tableName: string, schemaName = 'main'): ParsedOptimysticOptions | undefined {
    const cached = this.tables.get(`${schemaName}.${tableName}`.toLowerCase());
    if (cached) return cached.bindingOptions;
    const catalogEntry = db.schemaManager.findTable(tableName, schemaName);
    if (!catalogEntry || !this.ownsTable(db, catalogEntry)) return undefined;
    return this.parseTableSchema(catalogEntry);
  }

  /**
   * The blob service of one network — the ONE place a {@link SqlBlobService} is built, so
   * `plugin.blobs`, `plugin.blobsFor(table)` and {@link getContentStore} cannot come to differ
   * about how a service is built.
   *
   * @param bindingOf The network's binding, derived on each use rather than taken once: that is
   *   what lets `plugin.blobs` follow a session `default_vtab_args` the host sets AFTER `register`
   *   returns. A caller that has already read a table's fixed binding passes `() => options`.
   */
  blobServiceForBinding(bindingOf: () => ParsedOptimysticOptions): SqlBlobService {
    return new SqlBlobService(() => this.collectionFactory.getBlobBackend(bindingOf()), this.txnBridge);
  }

  /**
   * The content store that keeps this table's `blobref` content outside its rows — Quereus's
   * narrower view of the same service `plugin.blobsFor(tableName)` hands out
   * (`@quereus/quereus/docs/module-content-store.md`, docs/blobs.md §SQL). Reached by a host as
   * `db.getTable('main', 'Attachment')!.getContentStore()`.
   *
   * Synchronous and does no I/O, as the contract requires: every store method is already
   * asynchronous and {@link SqlBlobService} resolves its network lazily on each call.
   *
   * Builds NO table instance, for the reason {@link tryBindingOptionsOfTable} documents, so a table
   * no statement has touched still answers a store. Runs no SQL on `db` either — a host may call
   * this from inside its own `db.eval` loop.
   *
   * NOTE: accepted tradeoff — a store is answered for EVERY table this module owns, whether or not
   * it has a `blobref` column today, where the contract says to return `undefined` for a table that
   * keeps no content outside its rows. A reference means something only in the network whose
   * machines hold the bytes, so the store belongs to the network rather than to the column; gating
   * on "has a reference column" would add a rule with no benefit and would deny a host the store
   * for a table it is about to add the column to. Revisit if the engine ever gives the answer a
   * meaning beyond the capability check.
   *
   * NOTE: every call builds a fresh store and a fresh {@link SqlBlobService} —
   * `Table.getContentStore` (`@quereus/quereus/src/core/table-handle.ts`) caches nothing — and for
   * a table no statement has touched it re-parses the catalog entry each time. Harmless where a
   * host takes the store once, which is how the contract's own example reads, but the contract also
   * anticipates a host calling it for each row of a `db.eval` loop; if that ever shows up, memoize
   * the store per `schemaName.tableName` beside {@link tables} rather than caching the parse alone.
   */
  getContentStore(db: Database, schemaName: string, tableName: string): ContentStore | undefined {
    const options = this.tryBindingOptionsOfTable(db, tableName, schemaName);
    if (options === undefined) return undefined;
    return new OptimysticContentStore(this.blobServiceForBinding(() => options));
  }

  /**
   * The session's `default_vtab_args` when THIS module is the session's default module —
   * the arguments a `create table` without a `using` clause would run with — else nothing.
   * A different default module's arguments say nothing about how optimystic tables bind.
   */
  private sessionDefaultVtabArgs(db: Database): Readonly<Record<string, SqlValue>> {
    const { name, args } = db.schemaManager.getDefaultVTabModule();
    return db.schemaManager.getModule(name)?.module === this ? args : {};
  }

  /**
   * The options the plugin-global schema catalog is opened with: the same binding
   * resolution a table goes through ({@link resolveBinding}) over the session's default
   * args and the plugin's registration config, so hydrateCatalog reaches the catalog
   * through the transactor and network the tables themselves will use.
   */
  private deriveDefaultOptions(
    config: Record<string, SqlValue>,
    sessionVtabArgs: Readonly<Record<string, SqlValue>> = {},
  ): ParsedOptimysticOptions {
    return {
      collectionUri: 'tree://optimystic/schema',
      ...resolveBinding(sessionVtabArgs, config as Record<string, unknown>),
      cache: true,
      encoding: 'json',
    };
  }

  /**
   * Creates an index on an Optimystic virtual table.
   *
   * The table need not have been touched yet: after `hydrate()` the engine's catalog lists
   * every persisted table but no instance exists until a statement uses one, and an
   * `apply schema` that only adds an index plans a lone CREATE INDEX. So an uncached table is
   * instantiated from the engine's catalog entry exactly as {@link connect} would. That entry
   * is still the PRE-index shape here — Quereus calls this hook before it appends the new
   * index to the table schema — so the first-touch initialize cannot persist the index before
   * its tree is built. It writes nothing unless the table owes its record, and it runs inside the
   * statement's batch checkpoint, so a record it re-persists is withdrawn with the rest of the
   * statement if the statement throws.
   */
  async createIndex(
    db: Database,
    schemaName: string,
    tableName: string,
    indexSchema: IndexSchema
  ): Promise<void> {
    await this.whenCatalogPersisted();
    const tableKey = `${schemaName}.${tableName}`.toLowerCase();
    const resolved = await this.lookupOrInstantiate(db, schemaName, tableName);

    if (!resolved) {
      throw new Error(`Optimystic table '${tableName}' not found in schema '${schemaName}'. Cannot create index.`);
    }
    this.assertNoQueuedEntries(schemaName, tableName, 'create index');
    const { table, fresh } = resolved;

    // Inside an `APPLY SCHEMA` batch the index trees this statement populates land at
    // endSchemaBatch, before the catalog commit that lists them, instead of one commit here.
    // NOTE: the per-statement checkpoint below does NOT withdraw a tree deferred here when a
    // later part of this statement throws — it still lands at the end, unlisted (harmless:
    // adopted and re-staged by a later CREATE INDEX of the same name). That is today's
    // semantics kept, not a new gap: unbatched, the tree had already flushed by then. A tree
    // deferred by a statement that SUCCEEDED and is then unwound by the engine's undo journal
    // (a later step failed) is withdrawn by the unwind's DROP INDEX — see dropIndex.
    const batch = this.schemaBatch;
    const deferFlush: DeferIndexFlush | undefined = batch
      ? (indexName, tree) => {
          const manager = table.catalogManager;
          const trees = batch.deferred.get(manager) ?? new Map();
          batch.deferred.set(manager, trees.set(tree, { tableKey, indexName }));
        }
      : undefined;

    // Update the stored schema with the new index. A first touch initializes and registers
    // its connection the way connect's live path does (addIndex would initialize on its own,
    // but not register); if that initialize throws, the instance stays cached uninitialized
    // and the next touch retries, exactly as after a failed connect.
    await this.underBatchCheckpoint(table.catalogManager, 'written', tableKey, async () => {
      if (fresh) {
        await table.initialize();
        await table.ensureConnectionRegistered();
      }
      await table.addIndex(indexSchema, deferFlush);
    });
  }

  /**
   * `DROP INDEX` on an Optimystic table, shaped like {@link createIndex}: the table is resolved
   * the same way (a hydrated table no statement has touched yet is instantiated, and initialized
   * and registered inside the statement's batch checkpoint), and the catalog write
   * ({@link OptimysticVirtualTable.removeIndex}) runs under that checkpoint, so an open
   * `APPLY SCHEMA` batch coalesces it and a throw withdraws it. Quereus passes the index's stored
   * casing (`storedIndexName` in `@quereus/quereus/src/schema/manager.ts`) and removes the index
   * from its own catalog only after this returns.
   *
   * Inside a batch the drop also withdraws the index's tree from the batch's deferred flush.
   * Quereus 4.20 reaches this hook from its own undo journal: when a later step of an
   * `apply schema` fails, each landed `CREATE INDEX` is unwound as `DROP INDEX IF EXISTS` before
   * `endSchemaBatch` fires, and without the withdrawal the tree that `CREATE INDEX` deferred would
   * still land at the end — unlisted, and at the cost of a commit. Withdrawn only once the drop
   * succeeded: a refused drop leaves the index, tree flush included, exactly as it was.
   */
  async dropIndex(
    db: Database,
    schemaName: string,
    tableName: string,
    indexName: string
  ): Promise<void> {
    await this.whenCatalogPersisted();
    const tableKey = `${schemaName}.${tableName}`.toLowerCase();
    const resolved = await this.lookupOrInstantiate(db, schemaName, tableName);

    if (!resolved) {
      throw new Error(`Optimystic table '${tableName}' not found in schema '${schemaName}'. Cannot drop index.`);
    }
    this.assertNoQueuedEntries(schemaName, tableName, 'drop index');
    const { table, fresh } = resolved;

    await this.underBatchCheckpoint(table.catalogManager, 'written', tableKey, async () => {
      if (fresh) {
        await table.initialize();
        await table.ensureConnectionRegistered();
      }
      await table.removeIndex(indexName);
    });

    const deferred = this.schemaBatch?.deferred.get(table.catalogManager);
    if (deferred) {
      const lower = indexName.toLowerCase();
      for (const [tree, entry] of deferred) {
        if (entry.tableKey === tableKey && entry.indexName.toLowerCase() === lower) {
          deferred.delete(tree);
        }
      }
    }
  }

  /**
   * ALTER TABLE on an Optimystic table. The hook exists for the arms that change nothing but the
   * table's catalog record ({@link alterCatalogOnly}): a CHECK added by `ADD CONSTRAINT` and one
   * removed by `DROP CONSTRAINT`, a nullable column added by `ADD COLUMN` ({@link addColumn}) and
   * a column no key, index or constraint uses removed by `DROP COLUMN` ({@link dropColumn}) — what
   * `apply schema` emits when a later schema version changes a table that way. Each must reach the
   * record: without the hook Quereus keeps such a change in its in-memory catalog only, and a
   * restarted machine that only hydrates gets the old table back.
   *
   * Having the hook takes every other arm off Quereus's path for modules without one, so each
   * answers here as it did there, refused as UNSUPPORTED in Quereus's own words — DROP CONSTRAINT
   * of a UNIQUE or FOREIGN KEY, and the column shapes the two column arms do not accept, included.
   * RENAME COLUMN is refused too: a row is stored keyed by its column names, so this instance must
   * keep the stored names, and Quereus refuses every later statement on a module with this hook
   * whose instance reports names its catalog entry does not (`assertCatalogMatchesModule` in
   * `@quereus/quereus/src/runtime/stale-catalog-guard.ts`). A rename that is saved is backlog
   * `feat-optimystic-rename-column`. ALTER PRIMARY KEY's final refusal is still Quereus's: it takes
   * UNSUPPORTED from here as "fall back to a rebuild", which it then refuses because this module
   * has no `renameTable`.
   *
   * NOTE: what does change is precedence. Quereus runs an arm's pre-dispatch checks only for a
   * module that has the hook, and those now come before these refusals — ADD COLUMN of a
   * NOT NULL column with no default over a table with rows reports the missing default (after
   * reading one row), a malformed ADD UNIQUE / FOREIGN KEY reports what is malformed, and DROP
   * COLUMN of a column a CHECK or a generated column names reports that. All are still refused
   * and change nothing; only the message differs.
   *
   * NOTE: Quereus's materialized-view reshape paths also call this hook, but only for a module
   * with `getBackingHost`, which this one lacks. If it ever gains it, those reshapes get these
   * refusals mid-sequence — revisit the arms then.
   *
   * Returns the engine's catalog entry with the change applied, built as the engine's own
   * fallbacks built it. Emits no schema-change event: this module has no emitter, so Quereus
   * announces the statement itself.
   */
  async alterTable(
    db: Database,
    schemaName: string,
    tableName: string,
    change: SchemaChangeInfo
  ): Promise<TableSchema> {
    await this.whenCatalogPersisted();
    const tableSchema = db.schemaManager.findTable(tableName, schemaName);
    if (!tableSchema) {
      throw new QuereusError(`Optimystic table '${tableName}' not found in schema '${schemaName}'. Cannot alter.`, StatusCode.ERROR);
    }
    const refuse = (operation: string): never => {
      throw new QuereusError(`Module for table '${tableSchema.name}' does not support ${operation}`, StatusCode.UNSUPPORTED);
    };

    switch (change.type) {
      case 'addConstraint':
        return change.constraint.type === 'check'
          ? await this.addCheckConstraint(tableSchema, change.constraint)
          : refuse('ADD CONSTRAINT');
      case 'renameColumn':
        return refuse('ALTER TABLE RENAME COLUMN');
      case 'addColumn':
        return await this.addColumn(db, tableSchema, change, refuse);
      case 'dropColumn':
        return await this.dropColumn(tableSchema, change.columnName);
      case 'dropConstraint': {
        // Quereus has resolved the name to one constraint class (NOTFOUND / ambiguity raised) before calling.
        const check = findNamed(tableSchema.checkConstraints, change.constraintName);
        return check
          ? await this.dropCheckConstraint(tableSchema, check, change.constraintName)
          : refuse('ALTER TABLE DROP CONSTRAINT');
      }
      case 'renameConstraint':
        return refuse('ALTER TABLE RENAME CONSTRAINT');
      case 'alterColumn':
        return refuse('ALTER COLUMN');
      case 'alterPrimaryKey':
        return refuse('ALTER PRIMARY KEY');
    }
  }

  /**
   * The ADD CONSTRAINT … CHECK arm of {@link alterTable}, through {@link alterCatalogOnly}. The
   * constraint is built by Quereus's own builder over the engine's catalog entry, exactly as its
   * CHECK arm for a module without `alterTable` did, so an unnamed CHECK gets the same minted
   * name. Enforced from the next statement; Quereus has already checked the stored rows against
   * it before calling, and nothing here reads or rewrites a row.
   *
   * NOTE: accepted tradeoff — a record holding a CHECK of this name with another body is
   * overwritten (local DDL wins, {@link withCheckConstraint}), so a machine applying an OLDER body
   * over a newer one another machine committed puts the older one back, and if a later step of
   * that apply fails, the undo of this owned write removes the CHECK from the record altogether.
   * Reaching it takes two different upgrades of one table racing; revisit if hosts ever apply
   * schema versions out of order.
   *
   * Quereus's check of the stored rows is a `select` over the table, so on a hydrated table no
   * statement has touched it builds the table instance before this arm runs. That instance owes the
   * record nothing, so it writes nothing, even over a record another machine upgraded since this one
   * hydrated.
   */
  private addCheckConstraint(tableSchema: TableSchema, constraint: AddedConstraint): Promise<TableSchema> {
    const check = buildCheckConstraintSchema(
      constraint,
      tableSchema.checkConstraints.length,
      collectTableConstraintNames(tableSchema),
    );
    const after = checkConstraintToStored(check);
    return this.alterCatalogOnly(tableSchema, {
      operation: 'add CHECK constraint',
      kind: 'check',
      // buildCheckConstraintSchema always names the CHECK: it mints `check_<n>` for an unnamed one.
      name: check.name!,
      before: undefined,
      after,
      classify: record => classifyCheckChange(record, { op: 'add', after }),
      editRecord: record => withCheckConstraint(record, check),
      editSchema: schema => withCheck(schema, check),
    });
  }

  /**
   * The DROP CONSTRAINT arm of {@link alterTable} for a CHECK, through {@link alterCatalogOnly}:
   * `check` is the engine's, matched by `name` case-insensitively. An unnamed CHECK is dropped by
   * the name Quereus minted for it, which the record carries too.
   */
  private dropCheckConstraint(tableSchema: TableSchema, check: RowConstraintSchema, name: string): Promise<TableSchema> {
    const before = checkConstraintToStored(check);
    return this.alterCatalogOnly(tableSchema, {
      operation: 'drop CHECK constraint',
      kind: 'check',
      name,
      before,
      after: undefined,
      classify: record => classifyCheckChange(record, { op: 'drop', before }),
      editRecord: record => withoutCheckConstraint(record, name),
      editSchema: schema => withoutCheck(schema, name),
    });
  }

  /**
   * The ADD COLUMN arm of {@link alterTable}, through {@link alterCatalogOnly}, for a column that
   * needs nothing written into the rows already stored: one that is nullable, has no DEFAULT, is
   * not GENERATED and declares no inline CHECK, UNIQUE, FOREIGN KEY or key, appended at the end.
   * Rows are stored keyed by column name ({@link RowCodec}), so a row written before the column
   * existed reads it as NULL and no row is rewritten. An explicit COLLATE and column tags are
   * accepted. Any other column is refused in Quereus's words for a module without the hook.
   *
   * The column is resolved exactly as Quereus's memory module resolves it — `columnDefToSchema`
   * under the session's `default_column_nullability` and `default_collation` — so the column this
   * machine saves is the one every machine running the same statement saves, and a second machine
   * finds its own column already in the record ({@link classifyColumnChange}).
   */
  private async addColumn(
    db: Database,
    tableSchema: TableSchema,
    change: AddColumnChange,
    refuse: (operation: string) => never
  ): Promise<TableSchema> {
    const column = columnDefToSchema(
      change.columnDef,
      db.options.getStringOption('default_column_nullability') === 'not_null',
      db.options.getStringOption('default_collation'),
      name => db.isCollationRegistered(name),
    );
    const appends = change.insertAtIndex === undefined || change.insertAtIndex === tableSchema.columns.length;
    const needsNoRowWritten = !column.notNull && column.defaultValue === null && !column.generated && !column.primaryKey
      && change.columnDef.constraints.every(constraint => CATALOG_ONLY_COLUMN_CONSTRAINTS.has(constraint.type));
    if (!appends || !needsNoRowWritten) {
      refuse('ALTER TABLE ADD COLUMN');
    }
    if (change.backfillEvaluator !== undefined) {
      // Quereus builds one only from a DEFAULT or a generated expression, both refused above.
      throw new QuereusError(
        `ALTER TABLE ADD COLUMN '${column.name}' on Optimystic table '${tableSchema.name}' carried a per-row backfill for a column with no value source`,
        StatusCode.INTERNAL,
      );
    }
    const after = columnSchemaToStored(column);
    this.assertNoQueuedEntries(tableSchema.schemaName, tableSchema.name, 'add column');
    // A column that gives the table its first `blobref` one: its reference tree joins the scope
    // registry before the record names the column, and `attachBlobReferences` (below, through
    // `alterCatalogOnly`) then gives the instance its maintainer. ADD COLUMN already refuses a
    // DEFAULT, so no stored row gains a reference and nothing is backfilled.
    if (isBlobRefColumn(after) && !tableSchema.columns.some(isBlobRefColumn)) {
      await this.registerBlobScope(tableSchema);
    }
    return await this.alterCatalogOnly(tableSchema, {
      operation: 'add column',
      kind: 'column',
      name: column.name,
      before: undefined,
      after,
      classify: record => classifyColumnChange(record, { op: 'add', after }),
      editRecord: record => withColumn(record, column),
      editSchema: schema => withColumnAppended(schema, column),
      layout: { kind: 'append' },
    });
  }

  /**
   * The DROP COLUMN arm of {@link alterTable}, through {@link alterCatalogOnly}, for a column
   * nothing keys stored data on: not in the primary key, any index (declared, or a tree enforcing
   * a UNIQUE constraint), any UNIQUE constraint or this table's own FOREIGN KEY, and not GENERATED
   * ({@link columnDropBlockers}). Rows keep the dropped column's field until they are rewritten;
   * nothing reads it. Quereus has already refused a column a CHECK, a DEFAULT, a generated
   * expression, a partial index's predicate, another table's FOREIGN KEY or an assertion names.
   *
   * Judged here against this machine's catalog entry and table instance, and again against the
   * fresh record ({@link classifyColumnChange}), which can hold an index another machine added that
   * this machine has not hydrated.
   *
   * Quereus marks DROP COLUMN irreversible: a failed `apply schema` never re-adds the column. It
   * runs here as an undo only as the undo of an ADD COLUMN, which {@link alterCatalogOnly} keeps off
   * the record when that ADD was adopted.
   *
   * NOTE: accepted tradeoff — a later ADD COLUMN of a dropped name reads the values rows still
   * carry under it, as they were stored (the row codec does not convert them to the new column's
   * type), since no row is rewritten on the drop. Refusing the name would need a permanent list of
   * dropped names in the record, and rewriting every row on the drop defeats catalog-only; a table
   * re-declared with a different column list reads stale fields the same way. Revisit if a host
   * needs to reuse a dropped column name.
   */
  private dropColumn(tableSchema: TableSchema, columnName: string): Promise<TableSchema> {
    const position = tableSchema.columnIndexMap.get(columnName.toLowerCase());
    if (position === undefined) {
      // Quereus resolves the column before calling; kept as its own words in case it ever does not.
      throw new QuereusError(`Column '${columnName}' not found in table '${tableSchema.name}'`, StatusCode.ERROR);
    }
    const column = tableSchema.columns[position]!;
    const table = this.tables.get(`${tableSchema.schemaName}.${tableSchema.name}`.toLowerCase());
    const blockers = new Set([...columnDropBlockers(tableSchema, position), ...(table?.columnDropBlockers(position) ?? [])]);
    if (blockers.size > 0) {
      throw new QuereusError(dropColumnRefusal(tableSchema.name, column.name, [...blockers], 'engine'), StatusCode.UNSUPPORTED);
    }
    const before = columnSchemaToStored(column);
    this.assertNoQueuedEntries(tableSchema.schemaName, tableSchema.name, 'drop column');
    return this.alterCatalogOnly(tableSchema, {
      operation: 'drop column',
      kind: 'column',
      name: column.name,
      before,
      after: undefined,
      classify: record => classifyColumnChange(record, { op: 'drop', before }),
      editRecord: record => withoutColumn(record, column.name),
      editSchema: schema => withoutColumnAt(schema, position),
      layout: { kind: 'remove', position },
    });
  }

  /**
   * Carry out one catalog-only ALTER ({@link CatalogOnlyAlter}): the change reaches the table's
   * catalog record — or is found there already — and this machine's engine catalog and table
   * instance. No row is read or written.
   *
   * The table's catalog manager is its instance's when one exists, else the one it would be built
   * with, as {@link followTableTags} resolves it. A table with no instance is not instantiated:
   * nothing here reads a row. An instance that exists but is not initialized is initialized first,
   * inside the statement's batch checkpoint, so a record that never landed
   * (`markSchemaUnpersisted`) is re-persisted before it is extended.
   *
   * The record is read fresh and judged ({@link CatalogOnlyAlter.classify}). An owned change is
   * written under the batch checkpoint, so a throw withdraws it and a failed batch commit marks
   * the table unpersisted; an adopted one writes nothing. Either way the instance and the engine's
   * entry take the edit. The returned schema is built from the engine's entry, never the
   * instance's, which differs from it on purpose (see {@link OptimysticVirtualTable.followSchemaTags}).
   *
   * Inside `apply schema` a change the record already held is recorded as adopted, and a later
   * change that undoes it ({@link AdoptedChanges}) — Quereus unwinding the apply after a later step
   * failed — changes this machine's engine catalog and instance only: the record holds what another
   * machine committed, and undoing a change this machine did not make would remove it. Outside a
   * batch no undo follows, so nothing is recorded.
   */
  private async alterCatalogOnly(tableSchema: TableSchema, change: CatalogOnlyAlter): Promise<TableSchema> {
    const { schemaName, name: tableName } = tableSchema;
    const tableKey = `${schemaName}.${tableName}`.toLowerCase();
    const table = this.tables.get(tableKey);
    const manager = table?.catalogManager ?? this.createSchemaManager(this.parseTableSchema(tableSchema));
    const adopted = this.schemaBatch?.adopted;
    const adoptedKey = adoptedChangeKey(tableKey, change.kind, change.name);
    const undoesAdopted = adopted?.undoes(adoptedKey, change.after) ?? false;

    // An adopted or undone change stages nothing, so it must not mark the table `written`: a failed
    // batch commit would then re-persist this machine's description, which after an undo kept off
    // the record is older than the record. An initialization stages a write only for a table owing its record.
    const initializeWrites = table?.owesCatalogRecord ?? false;
    const outcome = await this.underBatchCheckpoint(manager, 'written', tableKey, async () => {
      await table?.initialize();
      if (undoesAdopted) {
        log('%s %s on %s: undoes a change this apply found already saved; this machine\'s catalog only', change.operation, change.name, tableKey);
        return 'undone';
      }
      return await this.saveCatalogOnly(manager, tableSchema, change);
    }, outcome => outcome === 'owned' || initializeWrites);
    table?.applyCatalogOnlyEdit(change.editSchema, change.layout);
    // Where every catalog-only arm converges, so the ADD COLUMN that gives a table its first
    // `blobref` column leaves the instance maintaining the tree from the next statement. A no-op
    // for every other arm.
    await table?.attachBlobReferences();
    if (adopted) {
      if (outcome === 'undone') {
        adopted.release(adoptedKey);
      } else if (outcome === 'adopted') {
        adopted.adopt(adoptedKey, change.before);
      }
    }
    return change.editSchema(tableSchema);
  }

  /** The record half of {@link alterCatalogOnly}: read the record fresh, judge it, and write an owned change. */
  private async saveCatalogOnly(
    manager: SchemaManager,
    tableSchema: TableSchema,
    change: CatalogOnlyAlter
  ): Promise<'owned' | 'adopted'> {
    const { schemaName, name: tableName } = tableSchema;
    const transactor = this.txnBridge.getCurrentTransaction()?.transactor;
    const record = await manager.getSchemaFresh(schemaName, tableName, transactor);
    if (!record) {
      throw new Error(`Schema not found for Optimystic table '${schemaName}.${tableName}'. Cannot ${change.operation}.`);
    }
    const verdict = change.classify(record);
    switch (verdict.kind) {
      case 'refused':
        throw new QuereusError(verdict.message, verdict.code);
      case 'owned':
        await manager.storeStoredSchema(change.editRecord(record), transactor);
        break;
      case 'adopted':
        log('%s %s on %s.%s: the catalog record already holds it; nothing written', change.operation, change.name, schemaName, tableName);
        break;
    }
    return verdict.kind;
  }

  /**
   * Modern access planning interface using BestAccessPlanRequest/Result
   */
  getBestAccessPlan(
    _db: Database,
    tableInfo: TableSchema,
    request: BestAccessPlanRequest
  ): BestAccessPlanResult {
    // The row count reaches a module through the REQUEST: `rule-select-access-path` passes the
    // catalog's `analyze` figure down as `request.estimatedRows`, `undefined` when nobody has
    // analyzed the table. `??`, not `||`: a measured 0 is an empty table and is priced as one.
    //
    // An unknown size must be the SAME number for every access to this table. Quereus takes an
    // index seek's row count from this answer but a sequential scan's from the catalog, which
    // for an un-analyzed table is unknown and becomes the join rule's own default. A fallback
    // larger than the engine's put the two sides of a join on different scales: a filtered seek
    // reported 1000× the rows of the unfiltered scan of a table of equal unknown size, and the
    // join planned as a nested loop issuing one seek per outer row (GitHub #44). 1000 is the
    // last-resort default Quereus's memory and store modules both use.
    //
    // NOTE: a network-backed table's reads are priced as costlier than local ones through the
    // per-read cost the module declares (`costProfile`, chosen at registration). Anything more
    // belongs there or in sizing the table (backlog `feat-optimystic-persisted-planner-statistics`)
    // — never in inflating this row count, which every join and aggregate above the access reads
    // as cardinality.
    const tableRowCount = request.estimatedRows ?? UNKNOWN_TABLE_ROWS;
    const tableScanCost = Math.max(1000, tableRowCount);
    // One descent of a key's tree.
    const seekCost = Math.log2(Math.max(2, tableRowCount)) * 2;
    const pricing: PlanPricing = { tableRowCount, seekCost, tableScanCost };
    const required = request.requiredOrdering ?? [];

    const claiming = (match: EqualitySeekMatch): boolean[] =>
      request.filters.map((_, idx) => match.filterIndexes.includes(idx));

    const pkColumns = tableInfo.primaryKeyDefinition.map(pk => pk.index);
    const pkMatch = matchEqualitySeek(
      tableInfo.primaryKeyDefinition.map(pk => ({ index: pk.index, collation: tableInfo.columns[pk.index]?.collation })),
      tableInfo,
      request.filters,
      seekCanBeTrusted,
    );
    const pkFullyMatched = pkColumns.length > 0 && pkMatch.filterIndexes.length === pkColumns.length;

    // One value for every primary key column: a point lookup, O(log n). Nothing beats it, and a
    // fully matched unique index prices within a fraction of it, so secondary indexes never compete.
    if (pkFullyMatched && pkMatch.keyCount === 1) {
      return {
        handledFilters: claiming(pkMatch),
        cost: seekCost,
        rows: 1,
        // Point lookup always satisfies any ORDER BY (single row)
        providesOrdering: required.length > 0 ? [...required] : undefined,
        orderingIndexName: required.length > 0 ? '_primary_' : undefined,
        indexName: '_primary_',
        seekColumnIndexes: [...pkColumns],
        isSet: true, // PK lookup guarantees unique row
        explains: `Primary key equality seek (cost: ${seekCost.toFixed(2)})`,
      };
    }

    // The cheapest candidate so far, starting from the plan that always works. Candidates compete
    // on what they cost the statement (`pricedWithSort`): with an ordering required, one that does
    // not deliver it is charged for the Sort the engine keeps above it, so a page read by walking an
    // index wins over a scan the engine then sorts, and a selective seek on another index that
    // leaves a small sort still beats the walk.
    let best: PlanCandidate = {
      cost: tableScanCost,
      rows: Math.max(1, tableRowCount),
      handledFilters: request.filters.map(() => false),
      isSet: false,
      explains: `Full table scan (${tableRowCount} rows)`,
    };
    const consider = (candidate: PlanCandidate): void => {
      const price = pricedWithSort(candidate, required);
      const bestPrice = pricedWithSort(best, required);
      // On a cost tie the longer seek wins: without statistics every equality tuple estimates
      // the same rows, but the longer seek reads fewer and leaves less residual.
      const longerMatch = (candidate.seekColumnIndexes?.length ?? 0) > (best.seekColumnIndexes?.length ?? 0);
      if (price < bestPrice || (price === bestPrice && longerMatch)) best = candidate;
    };

    for (let i = 0; i < request.filters.length; i++) {
      const filter = request.filters[i];
      if (!filter || !filter.usable) continue;

      // Check if this is a primary key column
      const isPkColumn = pkColumns.includes(filter.columnIndex);

      if (isPkColumn && filter.op === '=') {
        // A column no seek can serve, or an equality compared under a collation the column's does not
        // refine (`id = 'x' collate nocase`), is a plain scan with a residual, not a cheaper partial
        // match — priced as one, it would beat the walk of another index that serves the ordering.
        const column = tableInfo.columns[filter.columnIndex];
        if (column === undefined || !seekCanBeTrusted(column, column.collation)
          || !equalityServesKeyColumn(filter, { index: filter.columnIndex, collation: column.collation })) continue;
        // Partial PK match - don't mark as handled, let Quereus apply the filter
        // but still estimate reduced selectivity for cost calculation
        const partialPkCost = tableRowCount * 0.3;
        consider({
          cost: partialPkCost,
          rows: Math.max(1, Math.floor(tableRowCount * 0.3)),
          handledFilters: request.filters.map(() => false), // NOT handled
          isSet: false,
          explains: `Partial primary key scan (cost: ${partialPkCost.toFixed(2)})`,
        });
      } else if (isPkColumn && ['>', '>=', '<', '<='].includes(filter.op)) {
        // NOTE: Range seek deliberately not pushed down. RowCodec encodes numbers as toString()
        // (not order-preserving) and the tree uses a raw lexicographic comparator, so a seek span
        // would return wrong results for numeric/DESC keys. Let Quereus apply the predicate over a
        // full scan instead. Revisit when debt-optimystic-pk-range-seek lands (prereq:
        // optimystic-tree-comparator-lexicographic-missort).
        const selectivity = RANGE_BOUND_SELECTIVITY;
        const rangeCost = seekCost + tableRowCount * selectivity;
        consider({
          cost: rangeCost,
          rows: Math.max(1, Math.floor(tableRowCount * selectivity)),
          handledFilters: request.filters.map(() => false), // NOT handled — engine applies predicate
          isSet: false,
          explains: `Primary key range scan (selectivity: ${selectivity.toFixed(2)}, cost: ${rangeCost.toFixed(2)})`,
          // No indexName / seekColumnIndexes / ordering — no seek until comparator is correct
        });
      }
    }

    // A list of primary keys: a long one may lose to a scan or a secondary index, so it competes on
    // cost. A multi-seek reports no set and no ordering, as both Quereus backends do.
    if (pkFullyMatched) {
      const multiSeekCost = pkMatch.keyCount * seekCost;
      consider({
        cost: multiSeekCost,
        rows: Math.max(1, Math.min(tableRowCount, pkMatch.keyCount)),
        handledFilters: claiming(pkMatch),
        isSet: false,
        indexName: '_primary_',
        seekColumnIndexes: [...pkColumns],
        explains: `Primary key multi-seek of ${pkMatch.keyCount} keys (cost: ${multiSeekCost.toFixed(2)})`,
      });
    }

    for (const index of tableInfo.indexes ?? []) {
      // A partial index holds only the rows its predicate admits, so a seek or walk through it
      // drops matching rows outside the predicate. Never planned through, as Quereus's memory
      // module (`gatherAvailableIndexes` in `@quereus/quereus/src/vtab/memory/module.ts`) does;
      // backlog `feat-optimystic-plan-through-a-partial-index-whose-predicate-the-query-implies`.
      if (index.predicate !== undefined) continue;

      const match = matchEqualitySeek(index.columns, tableInfo, request.filters, indexSeekCanBeTrusted);
      if (match.filterIndexes.length > 0) {
        consider(equalitySeekCandidate(index, match, tableInfo, request, pricing));
      }
      // Skipped, like a walk, for an index this instance does not maintain: the range used to
      // scan correctly, and a plan chosen only to be refused would be a regression.
      const range = rangeSeekCandidate(index, match, tableInfo, request, pricing);
      if (range !== undefined && this.indexMaintenanceStateOf(tableInfo, index.name) !== 'unmaintained') consider(range);
      const walk = this.orderedWalkCandidate(index, tableInfo, request, pricing);
      if (walk !== undefined) consider(walk);
    }

    // Invariant: the planner may only route a scan through an index this table
    // actually maintains. Checked at plan selection so the query fails BEFORE it
    // silently answers from a stale tree (see assertIndexMaintained).
    if (best.indexName !== undefined && best.indexName !== '_primary_') {
      this.assertIndexMaintained(tableInfo, best.indexName);
    }

    return {
      handledFilters: [...best.handledFilters],
      cost: best.cost,
      rows: best.rows,
      providesOrdering: best.ordering !== undefined ? [...required] : undefined,
      orderingIndexName: best.ordering?.index.name,
      indexDescriptor: best.ordering !== undefined ? walkDescriptor(best.ordering) : undefined,
      indexName: best.indexName,
      seekColumnIndexes: best.seekColumnIndexes !== undefined ? [...best.seekColumnIndexes] : undefined,
      isSet: best.isSet,
      explains: best.explains,
    };
  }

  /**
   * An ordered walk of `index`'s whole tree, when it delivers the required ordering: forwards or
   * backwards, claiming no filters (the engine keeps every one as a residual above it), so the
   * walk's rows come out in the order the statement asked for and nothing above it has to sort.
   * Undefined when the index cannot deliver the ordering, when every ordered column is pinned by
   * the filters (any access path then delivers it, and reading the table through an index would
   * buy nothing), or when this table instance does not maintain the index: that one is skipped
   * rather than chosen and refused, since a scan answers the query correctly today and failing it
   * would be a regression. The equality path keeps its throw ({@link assertIndexMaintained}).
   *
   * The engine sends a constant `order by … limit n` as `request.limit`, and a `limit ?` as one
   * request per bound it tries (`tryLimitedSortAbsorb` and `tryRuntimeLimitChoice` in
   * `@quereus/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts`), so a walk is priced as
   * what it reads. A walk with no filter claims every filter and so holds the licence
   * ({@link rowsReadUnderLimit}): it is priced by {@link unfilteredWalkCost}, the scan it finishes
   * with past {@link WALK_ROWS_BEFORE_SCAN} included, so a page of up to that many rows is walked
   * and an unlimited ordered read of a larger table is left to the engine's scan and sort. Its cost
   * rises with the bound up to the switch and then jumps above the scan and sort, which keeps the
   * engine's bisection of a `limit ?` monotone.
   *
   * The walk truncates nothing at `limit + offset`: its consumer stops pulling, and the first
   * entries in tree order are not the first rows in the engine's order wherever
   * {@link inEngineOrder} reorders a run.
   *
   * NOTE: a sort key that spells out its NULLs (`order by t nulls first limit 20`, the default
   * written out) reaches this module without its limit: `sortKeysAsTableOrdering` in
   * `@quereus/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts` absorbs no Sort with an
   * explicit `nulls`, and only the limit-free request of the physical pass carries the ordering. So
   * such a page is priced as the whole read, and on a table over 256 rows the engine sorts it. The
   * fix belongs in Quereus: treat an explicit `nulls first` there as the default it is.
   *
   * NOTE: accepted tradeoff — a walk under residual filters is priced at one unit a row over the
   * whole table, whatever the limit, as a bet rather than an estimate. The engine strips the limit
   * from a plan that leaves a residual, so such a walk can never be priced as a page, and pricing it
   * at the full fetch-and-switch cost would make every filtered page (`where status = 'open' order
   * by created desc limit 20` over an index on `created` alone) a scan and sort of the whole table.
   * The switch bounds what the bet costs when no limit was there: at most WALK_ROWS_BEFORE_SCAN
   * fetches on top of the scan and sort. Revisit when the walk claims its residual filters itself
   * (backlog `feat-an-ordered-walk-tests-its-own-residual-filters`), after which it is priced as a
   * walk with no filter.
   */
  private orderedWalkCandidate(
    index: IndexSchema,
    tableInfo: TableSchema,
    request: BestAccessPlanRequest,
    pricing: PlanPricing,
  ): PlanCandidate | undefined {
    const required = request.requiredOrdering ?? [];
    if (required.length === 0) return undefined;
    const delivery = walkDelivering(required, index, tableInfo, request);
    if (delivery === undefined || delivery.orders === 0) return undefined;
    if (this.indexMaintenanceStateOf(tableInfo, index.name) === 'unmaintained') return undefined;

    const { tableRowCount, seekCost } = pricing;
    const handledFilters = request.filters.map(() => false);
    const cost = request.filters.length === 0
      ? unfilteredWalkCost(rowsReadUnderLimit(request, tableRowCount, true, handledFilters), pricing)
      : seekCost + tableRowCount;
    return {
      cost,
      rows: Math.max(1, tableRowCount),
      handledFilters,
      isSet: false,
      explains: `Ordered ${delivery.reverse ? 'backward' : 'forward'} walk of ${index.name} (rows: ${tableRowCount}, cost: ${cost.toFixed(2)})`,
      ordering: { index, reverse: delivery.reverse },
    };
  }

  /** What this table's instance says about maintaining `indexName`; see {@link assertIndexMaintained}. */
  private indexMaintenanceStateOf(tableInfo: TableSchema, indexName: string): 'maintained' | 'unmaintained' | 'unknown' {
    const tableKey = `${tableInfo.schemaName}.${tableInfo.name}`.toLowerCase();
    return this.tables.get(tableKey)?.indexMaintenanceState(indexName) ?? 'unknown';
  }

  /**
   * Guard for the maintained-index invariant at plan selection.
   *
   * Every table carries two independent notions of "which secondary indexes
   * exist": Quereus's catalog (`TableSchema.indexes` — what the planner offers)
   * and the vtab's IndexManager (what DML actually stages into). Collapsing them
   * into one set is not feasible here: Quereus owns the catalog, and the vtab
   * initializes lazily/asynchronously, so the maintained set may not even exist
   * at (synchronous) plan time. Instead, the moment a plan selects a secondary
   * index, require the table to maintain it — a query routed through an
   * unmaintained index would descend a tree that writes silently skip and
   * honestly return too few rows, forever, with no error anywhere.
   *
   * 'unknown' (table not yet instantiated/initialized) deliberately passes: the
   * divergence cannot be judged yet, and the scan-time backstop in
   * resolveIndexTarget throws the same named error after initialization.
   *
   * NOTE: a committed read planned CONCURRENTLY with an in-flight CREATE INDEX on
   * the same table can transiently observe 'unmaintained' and fail; the window is
   * the same one resolveIndexTarget already had, and retrying the query resolves it.
   */
  private assertIndexMaintained(tableInfo: TableSchema, indexName: string): void {
    if (this.indexMaintenanceStateOf(tableInfo, indexName) === 'unmaintained') {
      throw new QuereusError(
        unmaintainedIndexMessage(
          tableInfo.name,
          indexName,
          'the catalog offers it to query planning, but this table instance\'s writes do not keep it up to date',
        ),
        StatusCode.ERROR,
      );
    }
  }

  /**
   * After a commit was refused because the catalog describes `table` differently, or holds its
   * gravestone (`judgeTableDescriptions` in optimystic-adapter/table-description-check.ts): take what
   * the catalog holds into the engine's catalog and the instance, writing nothing, so the next
   * statement is planned under it.
   *
   * - **replaced** — the engine's entry is rebuilt from the record as {@link hydrateCatalog} builds one,
   *   keeping the entry's own module, aux data and session binding, registered, and announced as
   *   `table_modified`. Quereus re-plans every prepared statement that reads the table, and this
   *   module's listener ({@link followTableTags}) hands the instance the new tags and saves none, since
   *   the record already holds them. The instance re-initializes from the record on its next touch
   *   ({@link OptimysticVirtualTable.adoptCatalogEntry}).
   * - **dropped** — the instance is released and forgotten, and the engine's entry removed and
   *   announced as `table_removed`, so the next statement on the table fails as on a machine that never
   *   had it.
   *
   * A materialized view over the table is left to Quereus's own handling of those events. A no-op for
   * an instance this module no longer holds under the table's name.
   */
  followCatalog(table: OptimysticVirtualTable, verdict: StaleVerdict): void {
    const tableKey = `${table.schemaName}.${table.tableName}`.toLowerCase();
    if (this.tables.get(tableKey) !== table) {
      return;
    }
    const engine = table.db.schemaManager;
    const entry = engine.getTable(table.schemaName, table.tableName);
    const schema = entry && engine.getSchema(entry.schemaName);
    if (verdict.kind === 'dropped') {
      this.tables.delete(tableKey);
      table.releaseRegistrations();
      if (entry && schema?.removeTable(entry.name)) {
        engine.getChangeNotifier().notifyChange({ type: 'table_removed', schemaName: entry.schemaName, objectName: entry.name, oldObject: entry });
      }
      return;
    }
    if (!entry || !schema) {
      return;
    }
    // NOTE: the rebuilt entry carries no statistics, as a hydrated one carries none, so the planner
    // sizes the table by its defaults until the next `analyze`; if a followed table plans badly, carry
    // `entry.statistics` over (`Schema.addTable` prunes those of columns the record no longer has).
    const rebuilt = table.catalogManager.storedToTableSchema(verdict.record, entry.vtabModule ?? this, entry.vtabAuxData, entry.vtabArgs ?? {});
    const registered = schema.addTable(rebuilt);
    table.adoptCatalogEntry(registered);
    engine.getChangeNotifier().notifyChange({
      type: 'table_modified', schemaName: registered.schemaName, objectName: registered.name, oldObject: entry, newObject: registered,
    });
  }

  /**
   * Destroys the underlying persistent representation of the virtual table.
   * Removes the table from the internal registry so the name can be re-used,
   * and gravestones the persisted schema entry so a subsequent CREATE TABLE with
   * the same name picks up the new shape rather than the old one, and so the
   * storage the drop leaves behind stays described (see
   * {@link SchemaManager.deleteSchema} and the storage-adoption guards).
   *
   * The catalog write must happen whether or not this session ever TOUCHED the
   * table: a table hydrated into Quereus's catalog and dropped without being
   * queried has no cached instance here, and skipping the write in that case
   * leaves the record LIVE past its own DROP — the next `hydrate()` resurrects
   * the table, and a later CREATE at the same URI reads a live persisted schema
   * and so never reaches {@link OptimysticVirtualTable.guardStorageAdoption}.
   * So the uncached path instantiates from the catalog entry Quereus still holds
   * at destroy time. That instance is deliberately NOT initialized: deleting its
   * own schema needs only its SchemaManager and the bridge's current transactor,
   * and initializing a table on its way out would re-persist the record being
   * deleted.
   */
  async destroy(
    db: Database,
    _pAux: unknown,
    _moduleName: string,
    schemaName: string,
    tableName: string
  ): Promise<void> {
    await this.whenCatalogPersisted();
    this.assertNoQueuedEntries(schemaName, tableName, 'drop table');
    const tableKey = `${schemaName}.${tableName}`.toLowerCase();
    // Read before the drop, while the engine still describes the table: whether it had a `blobref`
    // column is what decides the unregistration below.
    const entry = db.schemaManager.findTable(tableName, schemaName);
    const table = this.tables.get(tableKey)
      ?? await this.instantiateForTeardown(db, schemaName, tableName);
    if (table) {
      // Release the collection-change → watch bridge before forgetting the table
      // so the storage listener doesn't leak past the table's lifetime.
      table.releaseRegistrations();
      try {
        await this.underBatchCheckpoint(table.catalogManager, 'dropped', tableKey, () => table.deleteOwnSchema());
      } catch (error) {
        // Best-effort: a schema-tree write failure shouldn't stop teardown. But it
        // does leave the record LIVE past its own DROP, which blinds the
        // storage-adoption guards for this table's URI, so say so rather than
        // dropping in silence.
        log(
          'destroy(%s.%s): gravestone write failed; the catalog record outlives its DROP ' +
          'and a later CREATE over the same URI will not be checked against it: %s',
          schemaName, tableName, error
        );
      }
      if (entry?.columns.some(isBlobRefColumn)) {
        await this.unregisterBlobScope(entry);
      }
    }
    this.tables.delete(tableKey);
  }

  /**
   * Build an UNINITIALIZED table instance for {@link destroy}'s benefit when the
   * drop is the first thing this session does to the table. Returns undefined when
   * the catalog no longer describes it (nothing to delete) or when the schema
   * cannot be parsed into options — a drop must never fail on teardown bookkeeping,
   * and the pre-existing behaviour for an unresolvable table was to skip the
   * catalog write entirely.
   */
  private async instantiateForTeardown(
    db: Database,
    schemaName: string,
    tableName: string
  ): Promise<OptimysticVirtualTable | undefined> {
    const resolvedSchema = db.schemaManager.findTable(tableName, schemaName);
    if (!resolvedSchema) {
      return undefined;
    }
    try {
      return await this.instantiateTable(db, resolvedSchema);
    } catch {
      return undefined;
    }
  }
}
