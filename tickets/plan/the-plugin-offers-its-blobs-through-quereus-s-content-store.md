description: Quereus 6.2 added one standard way for a table column to reference large content kept outside the row and read or written as a stream. The Optimystic plugin already stores and streams such content through its own blob service; offer that same service through Quereus's interface, so an application can reach it from the table without plugin-specific calls.
architecture: docs/blobs.md#sql
files: docs/blobs.md, packages/quereus-plugin-optimystic/README.md, packages/quereus-plugin-optimystic/src/schema/blobref-type.ts (`BLOBREF_TYPE`), packages/quereus-plugin-optimystic/src/plugin.ts (`blobsFor`), packages/quereus-plugin-optimystic/src/optimystic-adapter/sql-blob-service.ts (`SqlBlobService`), packages/quereus-plugin-optimystic/src/optimystic-module.ts (`OptimysticModule`, `OptimysticModule.bindingOptionsOfTable`), packages/quereus-plugin-optimystic/src/functions/blob-functions.ts, packages/db-core/src/blob/errors.ts (`BlobUnavailableError`, `BlobCorruptError`), packages/db-core/src/blob/service.ts (`BlobService`), @quereus/quereus/src/vtab/content-store.ts (`ContentStore`, `resolveContentReadRange`, `clipContentRange`), @quereus/quereus/src/vtab/module.ts (`VirtualTableModule.getContentStore`), @quereus/quereus/src/core/table-handle.ts (`Table.getContentStore`), @quereus/quereus/src/common/errors.ts (`ContentUnavailableError`, `ContentCorruptError`), @quereus/quereus/src/vtab/test-support/content-store-conformance.ts (`runContentStoreConformance`), @quereus/quereus/docs/module-content-store.md
difficulty: medium
----

Unblocked 2026-12-12: Quereus 6.2.0 (published that day, adopted by this repository the same day) ships the content-store contract this ticket waited on — the Quereus side of gotchoices/quereus#40, from the proposal filed there 2026-12-11.

# The plugin offers its blobs through Quereus's content store

## What Quereus 6.2 provides

`@quereus/quereus/docs/module-content-store.md` is the contract. In short:

- `LogicalType.contentReference?: true` marks a type whose values are references to content the table's module keeps. `registerType` requires `physicalType: PhysicalType.TEXT` for it. Nothing in planning or execution reads it.
- **The engine refuses a reference column on a table whose module has no content store**, at declaration. Once `BLOBREF_TYPE` carries the trait, a `blobref` column on any module other than ours is refused — a host that registered `plugin.types` by hand and declared a `blobref` column on a memory table, say. That is a behaviour change the release notes must state.
- `ContentStore` is `put`, `stat` and `read`: deliberately the common part of this repository's `BlobService` (`packages/db-core/src/blob/service.ts`). A store may return a richer object; pins, `announce`, durability events and path access stay ours.
- `VirtualTableModule.getContentStore?(db, schemaName, tableName): ContentStore | undefined` is **synchronous**. `plugin.blobsFor(table)` is asynchronous today only by declaration: `bindingOptionsOfTable` is synchronous and `SqlBlobService` resolves its network on each call, so the service can be built synchronously.
- `resolveContentReadRange` and `clipContentRange` are the shared read-option check and range arithmetic every store is expected to call, so two stores cannot differ on a bad argument or on how a range past the end is cut. Whether our reader already agrees with them, or must route through them, is for this plan to check.
- `ContentUnavailableError(ref, locality, message?, cause?)` (`StatusCode.UNAVAILABLE`, 31; `locality` is never `'here'`) and `ContentCorruptError` are the typed errors a host matches on.
- `runContentStoreConformance(options)` checks a store against the contract and throws one `Error` on failure; its harness wants a store per case, an optional `unheldReference`, and text the reference type rejects.

## What to settle and build

- `BLOBREF_TYPE` declares the trait. Nothing else about the type changes.
- `OptimysticModule.getContentStore` answers each table's store: the service `blobsFor` builds for that table's network, from one shared constructor so the two cannot differ. Decide whether `blobsFor` stays asynchronous for compatibility.
- At that boundary, `BlobUnavailableError` and `BlobCorruptError` become Quereus's errors, with the original as `cause` and its reason kept. Decide the mapping from `BlobUnavailableReason` (`not-here`, `not-held`, `peers-unreachable`, `cohort-unreachable`) to `ContentLocality`. `plugin.blobs` goes on throwing its own types, so existing callers are unaffected.
- A `BlobRefError` from a malformed reference: decide what the store answers, since Quereus's `validate` already refuses one on write.
- Run `runContentStoreConformance` against the store over the single-machine backend.
- If Quereus offers SQL functions routed by the argument's column, `BlobSize` and `BlobLocality` stop being limited to the default network (`packages/quereus-plugin-optimystic/src/functions/blob-functions.ts`). Quereus 6.2 does not; leave them.
- docs/blobs.md: restate the second of §SQL's "two further steps" and the status paragraph's last sentences as what was built; show reaching the store from `db.getTable(…)` beside `plugin.blobs` in the README.

## Edge cases and interactions

- A reference to content this machine does not hold is accepted on write and reads as `ContentUnavailableError` with the plugin's reason in `cause`: the state of a row that arrived before its bytes. Conformance suite plus one test through `Table.getContentStore()`.
- Two tables on two networks have two stores; a reference put to one and inserted into the other reads as not held. By inspection against `blobsFor`.
- A client node (`servesBlocks: false`) offers the store as a serving node does, since it has `node.blobs`. By inspection.
- A put through the new interface follows the pin rules of `plugin.blobs.put` (the owner label chosen when the put starts), because both go through `SqlBlobService.put`. By inspection.
- A table declared with a `blobref` column before this change opens unchanged: the trait adds a declaration-time check that our module always passes. The `upgrade-check` suite covers the stored records.

## Not this ticket

- **docs/blobs.md still lists "out-of-line storage of plain `blob` values" as left to build**, but its ticket (`feat-large-blob-column-values-are-stored-out-of-line`) was deleted from the board on 2026-11-18 (commit 763b42d2) and nothing replaced it. The 2026-12-11 review recommended against building it, and Quereus's contract now rules it out as a rule ("Reading by reference is a property of the column's type, not of a value's size"). Whether the document drops that step is the maintainer's call.
- **Quereus tells a module which columns a scan reads** (`FilterInfo.requiredColumns`, since 5.2.0), which the plugin does not use; it would let a scan skip base64-decoding an unread `blob` column. Not measured, so not filed.
