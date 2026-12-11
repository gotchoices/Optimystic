description: Quereus is being asked for one standard way for a table column to reference large content kept outside the row and read or written as a stream. Once it ships, the Optimystic plugin should offer its existing blob storage through that interface, so an application is not tied to plugin-specific calls; applications can already stream and range-read large values through the plugin's own blob service.
architecture: docs/blobs.md#sql
files: docs/blobs.md, ../quereus/tickets/plan/feat-a-row-references-large-content-held-outside-it.md, packages/quereus-plugin-optimystic/src/schema/blobref-type.ts (`BLOBREF_TYPE`), packages/quereus-plugin-optimystic/src/plugin.ts (`blobsFor`), packages/quereus-plugin-optimystic/src/optimystic-adapter/sql-blob-service.ts (`SqlBlobService`), packages/quereus-plugin-optimystic/src/optimystic-module.ts (`OptimysticModule.bindingOptionsOfTable`), packages/quereus-plugin-optimystic/src/functions/blob-functions.ts, packages/db-core/src/blob/errors.ts (`BlobUnavailableError`, `BlobCorruptError`), packages/db-core/src/blob/service.ts (`BlobService`)
difficulty: medium
needs: upstream
question: Waiting for Quereus to ship the content-store contract filed there as `feat-a-row-references-large-content-held-outside-it`.
if-nothing: Nothing is lost; applications keep streaming and range-reading large values through `blobref` columns and `plugin.blobs`.
then: plan
checked: 2026-12-11
----

**Blocked: a dependency outside this repository.** Unblocks when Quereus ships the first slice of its ticket `feat-a-row-references-large-content-held-outside-it` (the Quereus side of gotchoices/quereus#40): a trait marking a column type as a reference to large content, a `ContentStore` interface (`put`, `stat`, `read`), routing from a table to its module's store, and the typed errors.

# The plugin offers its blobs through Quereus's content store

## What the review changed (2026-12-11)

This ticket first proposed three additions to Quereus modelled on SQLite's incremental blob I/O: a capability flag, `Database.openValue(table, column, key)` returning a handle, and a stream bound as a statement parameter. Reviewed against Quereus v6.1.1 and against what other databases did with the same ideas, that proposal is withdrawn. The Quereus ticket carries the full reasoning and the replacement; the points that matter here:

- **The problem this ticket stated is already solved for `blobref` columns.** `plugin.blobs.put` takes a stream and `plugin.blobs.read` takes `offset` and `length` (docs/blobs.md §The node's blob service), so no application has to hold a whole value in memory to write it or to read part of it.
- **A stream as a statement parameter cannot work with validated transactions.** In session mode the engine rebuilds each statement from its row values (`UpdateArgs.mutationStatement`) and members re-execute it without the bytes (`TransactionBridge.addStatement` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/txn-bridge.ts`). A consumed stream can be neither written into that record nor replayed. It also contradicts docs/blobs.md §SQL, "Content does not pass through SQL".
- **Opening a value by table, key and column adds a lookup and nothing else** once the row holds a reference, and it only ever helped the other case — a plain `blob` column stored out of line — whose ticket is no longer on the board (below).
- **"Not here yet" was to be reported as `BUSY`**, the code this plugin already raises for a lost write race (`ConcurrentModificationError`), which a caller answers by retrying its transaction.

What Quereus is asked for instead is the design this repository already follows, made standard: the row holds a reference, the bytes are stored before the transaction, and a store that belongs to the table reads and writes them as streams. Its `ContentStore` is deliberately the `put`, `stat` and `read` of `BlobService` in `packages/db-core/src/blob/service.ts`.

## Work here once it lands

- `BLOBREF_TYPE` declares the trait. Nothing else about the type changes.
- `OptimysticModule` offers the table's content store: the service `blobsFor` in `packages/quereus-plugin-optimystic/src/plugin.ts` builds for that table's network, from one shared constructor so the two cannot differ. Pins, `announce`, durability events and path access stay on `plugin.blobs`, which the interface does not cover.
- At that boundary, `BlobUnavailableError` and `BlobCorruptError` become Quereus's typed errors with the original as `cause` and its reason kept. `plugin.blobs` goes on throwing its own types, so existing callers are unaffected.
- Run the conformance suite Quereus exports against the store, over the single-machine backend.
- If Quereus adds SQL functions routed by the argument's column, `BlobSize` and `BlobLocality` stop being limited to the default network (`packages/quereus-plugin-optimystic/src/functions/blob-functions.ts`).
- Raise the Quereus dependency, peer range and `engines.quereus` together (`yarn lint:deps`, AGENTS.md §Dependencies).
- docs/blobs.md: restate the second of §SQL's "two further steps" and the status paragraph's last sentences as what was built, and show reaching the store from `db.getTable(…)` beside `plugin.blobs` in the README.

## Edge cases and interactions

- A reference to content this machine does not hold is accepted on write and reads as "not here" with the plugin's reason: the state of a row that arrived before its bytes. Test through the new interface.
- Two tables on two networks have two stores; a reference put to one and inserted into the other reads as not held. By inspection against `blobsFor`.
- A client node (`servesBlocks: false`) offers the store exactly as a serving node does, since it has `node.blobs`. By inspection.
- A put through the new interface follows the same pin rules as `plugin.blobs.put` (the owner label chosen when the put starts), because both go through `SqlBlobService.put`. By inspection.

## Two things the review found beside this ticket

- **docs/blobs.md still lists "out-of-line storage of plain `blob` values" as left to build**, but its ticket (`feat-large-blob-column-values-are-stored-out-of-line`) was deleted from the board on 2026-11-18 (commit 763b42d2, a salvaged working-tree deletion) and nothing replaced it. The review recommends against building it: a `select` over an ordinary column would wait on the network or fail for the one large row, and an `update` of another column would fetch the value and store it again. Whether the document should drop that step or the ticket should come back is the maintainer's call.
- **Quereus now tells a module which columns a scan reads** (`FilterInfo.requiredColumns`, since Quereus 5.2.0), which the plugin does not use. It would let a scan skip base64-decoding a `blob` column nothing reads. Not measured, so not filed.
