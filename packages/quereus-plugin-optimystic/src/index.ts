/**
 * Optimystic Plugin for Quereus
 *
 * This plugin provides a virtual table module for Quereus that allows
 * querying Optimystic distributed tree collections using SQL.
 *
 * Usage:
 *   CREATE TABLE users USING optimystic(
 *     'tree://myapp/users',
 *     transactor='network',
 *     keyNetwork='libp2p'
 *   );
 */

// Re-export the plugin register function
export { default as register } from './plugin.js';

// Export virtual table classes
export { OptimysticModule, OptimysticVirtualTable } from './optimystic-module.js';

// Error raised when a legacy (no-coordinator) multi-tree commit fails after at
// least one tree was already durably persisted — i.e. the commit was NOT atomic
// across trees. Exported so hosts can catch it and reconcile the split. It and the
// db-core errors callers classify commit failures by are exported from `./plugin`
// too; test/entry-identity.spec.ts holds both entries to the same objects.
export { PartialCommitError, ConcurrentModificationError } from './optimystic-adapter/txn-bridge.js';
export { StaleTableDescriptionError } from './optimystic-adapter/table-description-check.js';
export type { StaleTableDescription } from './optimystic-adapter/table-description-check.js';
export { CoordinatorPartialCommitError, SyncRetryExhaustedError, TornActionError } from '@optimystic/db-core';
// The predicate an `onCommitDurability` listener tests "saved" with, so a host needs no db-core import for it.
export { isFullyDurable } from '@optimystic/db-core';
// What the plugin's `onCommitDurability` listener receives after each SQL commit, and what its
// `onCommitFullyHeld` listener receives when a followed commit becomes fully held.
export type {
	SqlCommitDurability, SqlCommitDurabilityListener, CommitFullyHeld, CommitFullyHeldListener,
} from './optimystic-adapter/commit-durability.js';
// Offline mode (README § Offline mode): the controller under `plugin.offline`, its two refusals, the
// timeout a commit waiting behind the queue throws, the refusal of DDL while queued transactions wrote
// the table, the db-core errors its queries throw, and the statuses it reports. Exported from `./plugin` too.
export { OfflineMode, OfflineModeRefusedError, SessionModeRefusedError, OfflineCommitTimeoutError, QueuedEntriesBlockSchemaChangeError } from './optimystic-adapter/offline-mode.js';
export type { StorageShapeChange } from './optimystic-adapter/offline-mode.js';
export { OfflineJournalError } from './optimystic-adapter/offline-journal.js';
export type { OfflineConfig } from './optimystic-adapter/offline-config.js';
export { EntryNotDiscardableError, UnknownEntryError, QueueDisposedError } from '@optimystic/db-core';
export type {
	QueuedTransactionStatus, QueuedTransaction, TransactionOutcome, OfflineModeState, QueuedFailureReason,
} from './optimystic-adapter/offline-status.js';
// Whether a queued transaction can be made to fail by another writer (README § Offline mode, "Will it
// go in?"): on the `queued` status, and as the JSON `CommitOutlook()` answers. Exported from `./plugin` too.
export type { CommitOutlook, Exposure, OutlookDependency, UncheckedDecision } from './optimystic-adapter/commit-outlook.js';

// The `blobref` column type (docs/blobs.md §SQL): text whose value must be a well-formed blob
// reference. `register` returns it under `types`, so a host loading the plugin through
// `registerPlugin` needs none of this; a host registering the plugin's parts by hand registers
// `BLOBREF_TYPE` with `db.registerType`, and `isBlobRefColumn` tells whether a column is one.
export { BLOBREF_TYPE, BLOBREF_TYPE_NAME, isBlobRefColumn } from './schema/blobref-type.js';

// How a table's reference tree names the row and column that hold one reference (docs/blobs.md
// §Registering references). A host reading a reference tree back — to see which rows reference a
// blob — decodes a key with `decodeBlobReferenceKey` (db-core) and splits the referrer with
// `splitKeyTuple`: the last element is the column name, the ones before it the primary key's.
export { blobReferrer } from './schema/blob-reference-maintainer.js';
export type { BlobRefColumn, ReferenceChange } from './schema/blob-reference-maintainer.js';

// The blob service `plugin.blobs` and `plugin.blobsFor(table)` hand out (docs/blobs.md §SQL), and
// the per-network backend every table and service on one transactor key shares. Exported from
// `./plugin` too. A host needs none of this to USE the services — only to name their types.
export { SqlBlobService } from './optimystic-adapter/sql-blob-service.js';
export type { BlobBackend, SqlBlobBackendService } from './optimystic-adapter/collection-factory.js';
// The same service seen through Quereus's content-store contract — what
// `db.getTable(schema, table)!.getContentStore()` hands a host. Named here so a host can narrow
// the `ContentStore` it gets back to reach the richer service on its `blobs`.
export { OptimysticContentStore } from './optimystic-adapter/content-store.js';
// The owner labels the plugin holds blob pins under, and the parser that reads one back — for a
// host inspecting `plugin.blobs.pinsOf(ref)` or `listPins(prefix)`, which answer raw labels.
export {
	TRANSACTION_PIN_PREFIX,
	UNSTAGED_PIN_PREFIX,
	parsePinLabel,
	transactionPinPrefix,
	transactionPutPinLabel,
	transactionReferencePinLabel,
	unstagedPinLabel,
} from './optimystic-adapter/blob-pin-labels.js';
export type { ParsedPinLabel } from './optimystic-adapter/blob-pin-labels.js';
// How long a blob put outside any transaction and never referenced keeps its `unstaged` pin, when
// the registration declares no `blob_unstaged_holding_ms` — for a host reasoning about when
// `plugin.blobPins.sweepUnstaged` would release one.
export { DEFAULT_UNSTAGED_HOLDING_MS } from './optimystic-adapter/blob-pins.js';

// Export schema utilities
export { RowCodec, type EncodedRow, type PrimaryKeyValue, type EncodingFormat } from './schema/row-codec.js';

// Nominal (branded) types that keep the key-ordered tuple shapes distinct from a full
// row, so substituting one for the other is a compile error rather than a silently
// wrong tree key. Obtainable only from their checked constructors
// (RowCodec.asPrimaryKeyTuple / IndexManager.asIndexColumnTuple) — exported so callers
// can name them in their own signatures.
export type { PrimaryKeyTuple, IndexColumnTuple, UnbrandedValues } from './schema/key-tuples.js';
export type { StoredTableSchema, StoredColumnSchema, StoredPrimaryKeyColumn, StoredIndexSchema, StoredIndexColumn, StoredUniqueConstraint } from './schema/schema-manager.js';
// The catalog's on-disk shape (index columns by NAME) and its runtime counterpart's
// conversions — see PersistedTableSchema for why the two differ.
export type { PersistedTableSchema, PersistedIndexSchema, PersistedIndexColumn } from './schema/schema-manager.js';
export { toPersistedSchema, toStoredSchema, uniqueEnforcementTreeName } from './schema/schema-manager.js';
// Where a table declared without an explicit `using optimystic('<uri>')` stores its rows
// (`tree://default/<schema>/<table>`) and the key its catalog record is filed under.
export { defaultCollectionUri, catalogKey, type QualifiedTableName } from './schema/table-identity.js';

// Reports from the two-way index-versus-table check (`verifyIndexes` on the plugin and on
// OptimysticModule).
export type {
	IndexIntegrityReport,
	IndexKind,
	MissingIndexEntry,
	OrphanedIndexEntry,
	OrphanReason,
	DecodedIndexTreeKey,
} from './schema/index-integrity.js';

// Export the order-preserving, injective key-framing primitives (shared by the
// primary-key and secondary-index encoders).
export {
	encodeKeyElement,
	encodeKeyTuple,
	splitKeyTuple,
	KEY_PREFIX_END,
	type DecodedKeyElement,
} from './schema/key-encoding.js';

// Export types for TypeScript users
export type {
	OptimysticOptions as OptimysticTreeOptions,
	ParsedOptimysticOptions as ParsedOptimysticTreeOptions,
	LibP2PNodeOptions,
	ColumnDefinition,
	RowData,
	TransactionState,
} from './types.js';

// Export transaction engine and validator
export {
	QuereusEngine,
	QUEREUS_ENGINE_ID,
	createQuereusStatement,
	createQuereusStatements,
	createQuereusValidator,
} from './transaction/index.js';

export type { QuereusStatement, QuereusValidatorOptions } from './transaction/index.js';
