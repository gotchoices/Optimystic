description: Quereus now has one standard way for a table column to point at a large file kept outside the row and read as a stream. The Optimystic plugin already stores and streams such files through its own service; offer that same service through the standard interface, so an application can reach it from the table it declared instead of through plugin-specific calls.
architecture: docs/blobs.md#sql
files: packages/quereus-plugin-optimystic/src/schema/blobref-type.ts (`BLOBREF_TYPE`), packages/quereus-plugin-optimystic/src/optimystic-adapter/content-store.ts (new), packages/quereus-plugin-optimystic/src/optimystic-module.ts (`OptimysticModule`, `bindingOptionsOfTable`), packages/quereus-plugin-optimystic/src/plugin.ts (`blobsFor`, the `blobs` construction in `register`), packages/quereus-plugin-optimystic/src/index.ts, packages/quereus-plugin-optimystic/src/optimystic-adapter/sql-blob-service.ts (`SqlBlobService`), packages/quereus-plugin-optimystic/src/optimystic-adapter/collection-factory.ts (`BlobBackend`, `getBlobBackend`), packages/quereus-plugin-optimystic/test/content-store.spec.ts (new), packages/quereus-plugin-optimystic/test/blobref-column.spec.ts (the `openSession` harness and the `REF` vector to copy), packages/db-core/src/blob/blob-ref.ts (`parseBlobRef`, `isBlobRef`), packages/db-core/src/blob/errors.ts (`BlobUnavailableError`, `BlobCorruptError`, `BlobRefError`), packages/db-core/src/blob/reader.ts ("is past the end of a"), packages/db-p2p/src/blob/local-piece-source.ts (`localPieceSource`), docs/blobs.md, packages/quereus-plugin-optimystic/README.md, .release-notes.pending.md, @quereus/quereus/docs/module-content-store.md, @quereus/quereus/src/vtab/content-store.ts, @quereus/quereus/src/vtab/test-support/content-store-conformance.ts, @quereus/quereus/src/common/errors.ts
difficulty: hard
----

# The plugin offers its blobs through Quereus's content store

Quereus 6.2.0 ships the **content-store contract**: a marker on a column type saying its values are references to content kept outside the row, one optional module method that hands out the store for a table, three methods on that store (`put`, `stat`, `read`), two error classes, two shared helpers for a read's options and range arithmetic, and a conformance suite. The whole contract is `@quereus/quereus/docs/module-content-store.md`; read it before starting. This ticket makes the Optimystic plugin a module that has one, over the blob service it already has.

Nothing about how blobs are stored, pinned, swept or moved changes. This is an adapter plus a declaration: the plugin's own `plugin.blobs` and `plugin.blobsFor(table)` keep their present surface and their present error types, and the new interface is a second, narrower view of the same service with Quereus's error vocabulary at its edge.

## The design, settled

### 1. `blobref` declares itself a reference type

`BLOBREF_TYPE` (`packages/quereus-plugin-optimystic/src/schema/blobref-type.ts`) gains `contentReference: true`. `registerType` requires `physicalType: PhysicalType.TEXT` for that flag, which the type already has. Nothing in planning or execution reads the flag; its one reader is a DDL check.

**That check is a behaviour change, and it is the point of the flag.** The engine now refuses `create table`, `alter table … add column`, `alter table … alter column … set data type` and `alter table … drop maintained` when a column of a reference type lands on a table whose module provides no content store (`StatusCode.UNSUPPORTED`). Our module will provide one, so every Optimystic table is unaffected. What is refused is a `blobref` column declared on somebody else's module — a host that registered `plugin.types` by hand and then declared `Content blobref` on a memory table. That used to be accepted and silently broken (the row and the bytes could never be connected); it is now refused at the declaration. Reopening a stored catalog is never checked, so a table declared before this change opens exactly as before.

Nothing else about the type changes. In particular do **not** add `version` to it: that would change the derivation stamp of any maintained table whose body uses the column, and it is nobody's ask here.

### 2. `OptimysticModule.getContentStore` answers the table's store

```ts
getContentStore(db: Database, schemaName: string, tableName: string): ContentStore | undefined
```

Synchronous, and it does no I/O — every store method is already asynchronous, and the store resolves its network lazily on each call as `SqlBlobService` already does.

- **It answers a store for every table this module owns**, whether or not that table has a `blobref` column today. A reference means something only in the network whose machines hold the bytes, and the store belongs to the network, not to the column; gating on "has a reference column" would add a rule with no benefit and would deny a host the store for a table it is about to add the column to. Leave an accepted-tradeoff `NOTE:` at the site saying so, because a reviewer reading the contract's "return `undefined` for a table that keeps no content outside its rows" will otherwise raise it.
- **It answers `undefined` for a table this module does not own** — an unknown name, or a catalog table another module owns — following `getBackingHost`'s rule in `@quereus/quereus/src/vtab/module.ts`. `bindingOptionsOfTable` *throws* for both, which is right for `plugin.blobsFor` and wrong here, so split it: a non-throwing lookup that answers `ParsedOptimysticOptions | undefined`, with the present `bindingOptionsOfTable` throwing its present two messages on top of it. Do not change those messages — `plugin.blobsFor`'s rejection is documented behaviour.
- **One construction site for the service.** Add a public `blobServiceForBinding(options: ParsedOptimysticOptions): SqlBlobService` to the module and route all three callers through it: `register`'s default-network `blobs`, `plugin.blobsFor`, and `getContentStore`. Today `register` and `blobsFor` each call `new SqlBlobService(...)`, and the two must not come to differ about how a service is built.
- **`plugin.blobsFor` stays `async`.** It is published API whose contract is "rejects for a table that is not a known Optimystic table"; making it synchronous would break that for no gain. The method is async only by declaration, as it is today.
- **A client node (`servesBlocks: false`) offers a store like any other**, because it has `node.blobs`; nothing here branches on it.

### 3. The store itself: `OptimysticContentStore`

A new class in `packages/quereus-plugin-optimystic/src/optimystic-adapter/content-store.ts`, wrapping one `SqlBlobService`. A separate object rather than making `SqlBlobService` implement `ContentStore` directly: the two surfaces share method names but not error vocabularies — `plugin.blobs.read` goes on throwing `BlobUnavailableError` and `BlobCorruptError`, which existing callers match on — so one object cannot be both.

It carries `readonly blobs: SqlBlobService` as a documented extra. The contract anticipates this ("a module may return an object with more on it … a host that wants them narrows the type itself"), and it closes a real gap: `ContentPutOptions` carries only `signal`, so a host that needs an explicit pin owner, path access, pins or durability events has nowhere else to reach from a table handle.

**`put`** forwards straight to `SqlBlobService.put` with the caller's `signal`, and returns `{ ref, size }`. The pin rules are therefore exactly `plugin.blobs.put`'s — the owner label is chosen when the put starts, naming the transaction open at that moment — because both go through one method.

**`stat`** parses the reference (below), forwards `{ probe }`, and returns the underlying `BlobStat` unchanged: its `ref`, `size` and `locality` are already the contract's three fields with the contract's exact locality union, and its extra `heldBytes` and `durability` are the richer-object case the contract permits.

**`read`** is an `async function*`, which is what makes the call itself infallible ([D1]), and its body is ordered by the contract:

1. `resolveContentReadRange(options)` first, so a bad `offset`, `length`, `waitMs` or `from` arrives through the iterator as a `MisuseError` ([D2]). Our own reader throws `RangeError` for the same bad arguments, over the same `Number.isSafeInteger && >= 0` predicate; checking here means the engine's message is what a host sees and `rangeArguments` in `packages/db-core/src/blob/reader.ts` can no longer fire.
2. Then `parseBlobRef`, so the options are checked *before* the reference's form ([D2]).
3. Then `if (range.length === 0) return;` — **required, not an optimization.** [D3] says a `length` of 0 completes without consulting the content, and the conformance suite checks it against a reference the store does not hold. Our reader loads the root piece before it looks at the range, so without this early return a length-0 read of an unheld reference fails with `ContentUnavailableError`.
4. Then `yield*` the service's read, with `offset` and `length` from the resolved range and `from`, `waitMs` and `signal` passed through.

**The one range divergence, and how it is closed.** `clipContentRange`'s rule is that an `offset` at or past the size selects nothing; `clampRange` in `packages/db-core/src/blob/reader.ts` throws `RangeError` ("is past the end of a") for an `offset` strictly past the size, and that behaviour is relied on across `packages/db-p2p/src/blob/blob-fetcher.ts` and `blob-fetch-session.ts` and pinned by `packages/db-core/test/blob-reader.spec.ts`, so it is not this ticket's to change. Close it in the adapter instead: catch `RangeError` out of the read and, **only if a non-probing `stat` confirms a known size that the requested offset is at or past**, return (the generator completes, having yielded nothing — `clampRange` runs before the first chunk, so there is nothing yielded to take back). Any other `RangeError` is rethrown. Confirming the cause rather than blanket-swallowing matters: `blob-fetch-session.ts` raises a `RangeError` of its own for a piece outside a fetched range, and a blanket catch would turn that into a silently empty read. An `offset === size` exactly already completes empty with no error, and an offset past the end of content this machine does not hold still fails unavailable, which is honest — the size is not knowable without the content.

### 4. Errors at the boundary

One mapper, used by `stat` and by `read`'s `yield*`. It converts exactly three types and rethrows everything else untouched (an abort must stay an abort: the suite checks `isAbortError`):

| Out of the blob service | Out of the store |
| --- | --- |
| `BlobUnavailableError` | `new ContentUnavailableError(ref, locality, error.message, error)` |
| `BlobCorruptError` | `new ContentCorruptError(ref, error.message, error)` |
| `BlobRefError` | `new QuereusError(error.message, StatusCode.MISMATCH, error)` |

The original is always the `cause`, so `BlobUnavailableReason` and `BlobCorruptReason` stay reachable; the original message is reused, so the reason is also in the text.

**`locality` comes from a non-probing `stat` taken at the moment of mapping**, not from a static map of `BlobUnavailableReason`: `'here'` is clamped to `'partial'` (`ContentUnavailableError`'s locality excludes `'here'`), and a `stat` that itself fails gives `'unknown'`. The reasons do not determine locality — `not-here` means "`from: 'here'` was asked and the blob is not whole here", which is `'partial'` for a half-held blob and `'unknown'` for one this machine has never seen, and `cohort-unreachable` is what a single-machine backend answers for a reference it simply does not have. A static map would lie in one direction or the other; this costs one record read on a failure path only. Leave a `NOTE:` at the site recording that the static map was weighed and rejected, with this reason.

`ContentCorruptError` requires a `ref`, where `BlobCorruptError.ref` is optional (a piece can be checked without knowing which blob asked): use the reference the caller passed.

`BlobRefError` is what a malformed reference produces, and `StatusCode.MISMATCH` is the code the contract names for it — the same code `BLOBREF_TYPE.validate` already produces when such text is written to a row. The store is therefore consistent with the column: text the column refuses, the store refuses too.

### 5. The conformance suite

A new `packages/quereus-plugin-optimystic/test/content-store.spec.ts` runs `runContentStoreConformance` against the store **reached the way a host reaches it** — `db.getTable('main', 'Attachment')!.getContentStore()` — over the single-machine backend, on the `local` transactor with in-memory storage. Build each case's store from a fresh `Database` + `register(...)` pair over a shared `storageFactory`, following `openSession` in `packages/quereus-plugin-optimystic/test/blobref-column.spec.ts` (which already registers `plugin.types`, needed for the `blobref` column to resolve) and `buildSharedLocalTransactor` in `packages/quereus-plugin-optimystic/test/shared-local-transactor.ts`. `createStore` is called once per case — about thirty times — so keep the per-case setup to a database, a plugin and one `create table`.

Hooks to supply:

- `store` — the table's content store.
- `dispose` — close the database and dispose the plugin's collection factory.
- `unheldReference` — a fixed canonical reference whose bytes no case stores. Reuse the vector `REF` in `packages/quereus-plugin-optimystic/test/blobref-column.spec.ts` (the 1,000-byte file from `packages/db-core/test/blob-builder.spec.ts`); the suite's content is seeded so no case can collide with it.
- `malformedReference` — any text `isBlobRef` rejects.
- `transaction` — `db.exec('begin')` / `db.exec('rollback')`, which runs the [T1] case: a put inside a transaction that then rolls back stays readable, and `stat` and `read` work while a transaction is open.

Hooks deliberately **not** supplied, each with its reason in a comment at the hook's absence:

- `damage` — a local read does not hash a data piece it already holds (`localPieceSource` in `packages/db-p2p/src/blob/local-piece-source.ts`, an accepted tradeoff recorded there: pure-JavaScript hashing costs about 19 s per MB on an older phone). A flipped byte of equal length in a stored data piece is served unnoticed, so this store cannot honestly satisfy the case. Supplying a hook that truncated the piece instead would pass the case by doing something other than what the hook is defined to do.
- `reopen`, `lifetime` — out of scope; filed as backlog `debt-a-single-machine-blob-store-never-reclaims-what-it-announced`, which is also where the real question behind `lifetime` lives.

Assert that `result.skipped` names only cases needing those three hooks, so a later Quereus release that adds a case we *can* run shows up as a failure rather than slipping into the skip list unnoticed.

### 6. Documentation

- **`docs/blobs.md` status paragraph**, last sentences: today they say what is left to build is the two steps §SQL names, one of which is "reading or writing a RANGE of a column value through the engine, which needs an interface Quereus does not have (gotchoices/quereus#40)". That interface now exists and this ticket implements it: say so, naming `OptimysticModule.getContentStore` and Quereus 6.2.0, and leave the out-of-line `blob` values step exactly as it stands (a separate decision — see *Not this ticket*).
- **`docs/blobs.md` §SQL**: restate the second of the two further steps as built, and add a bullet for the content store beside the `plugin.blobs` bullet. It should say: how a host reaches it (`db.getTable('main','Attachment')!.getContentStore()`); that the three methods are the common part of `plugin.blobs` and the richer object is still reachable through the store's `blobs`; that the errors at that edge are Quereus's with the plugin's own on `cause`; that a `blobref` column is now refused at its declaration on a module with no content store; and **this store's holding period**, which the contract requires each module to state — the registration's `blob_unstaged_holding_ms` (24 hours by default) for content put outside any transaction, and the open transaction's own lifetime for content put while one is open, since that put is pinned under the transaction's identity and the pin goes when the transaction settles. Point a host that needs longer at `plugin.blobs.put` with an explicit `owner`, which `ContentPutOptions` has no field for.
- **`packages/quereus-plugin-optimystic/README.md` § Large values**: show reaching the store from `db.getTable(…)` beside the `plugin.blobs` example, and state the declaration refusal.
- **`.release-notes.pending.md`**, under the existing `# Unreleased — since v1.32.0`: the new capability, and the behaviour change — a `blobref` column on a table whose module has no content store is now refused where it is declared.

Doc citations are linted (`yarn lint:docs`): a repository path must be a tracked file and an anchored citation's anchor must be present in the file it names. `@quereus/...` paths are not verified, so they may be cited freely.

## Edge cases & interactions

- **A reference whose content this machine does not hold** — the state of a row that arrived before its bytes — is accepted in the row and reads as `ContentUnavailableError` with the plugin's `BlobUnavailableError` on `cause`. *Verified by:* the conformance cases `stat: reference not held` and `read: reference not held`, plus one test that inserts the unheld reference into the table, reads it back out of the row, and reads it through that table's store (the suite explicitly does not check that a reference reaches the store *through a row*).
- **A length-0 read of a reference the store does not hold** completes empty rather than failing. *Verified by:* `read: reference not held`'s [D3] clause — and it is the reason step 3 of `read` exists.
- **An `offset` at or past the size** yields nothing and completes, for held content, whether or not a `length` is given. *Verified by:* `read: ranges`, which walks `offset at the size` and `offset past the size`.
- **Bad read options** arrive through the iterator, never out of the `read` call, and are checked before the reference's form. *Verified by:* `read: bad options arrive through the iterator` and `read: options are checked before the reference`.
- **A `RangeError` that is not an offset past the end** — `blob-fetch-session.ts` raises one for a piece outside a fetched range — must still surface. *Verified by:* inspection of the catch, which rethrows unless a known size confirms the offset is past it.
- **Corrupt stored content** maps to `ContentCorruptError`. The conformance `damage` hook is not supplied (above), so *verified by:* one test that damages a stored piece in a way this store does check — change its length, which `PieceLoader.data` catches as `size-mismatch` — and asserts the store's read ends with `ContentCorruptError` carrying the `BlobCorruptError` as `cause`.
- **An abort is not translated.** A caller's `signal` must still end a read and a put with an error `isAbortError` accepts. *Verified by:* `read: signal already aborted`, `read: the signal aborts mid-read`, `put: abort stops and releases the source`, `put: signal already aborted`.
- **Two tables on two networks have two stores**, and a reference put to one and inserted into the other reads as not held. *Verified by:* inspection — `getContentStore` resolves the table's own binding and `CollectionFactory.getBlobBackend` keys the backend by transactor key.
- **A table a statement has never touched** still answers a store: `getContentStore` must not build or initialize a table instance, for the reason `bindingOptionsOfTable` already documents (an uninitialized instance left in the module's cache makes that table's first `connect` ignore the `tableSchema` Quereus supplies). *Verified by:* inspection — the non-throwing lookup is the same derivation, over the cache then the catalog entry, and registers nothing.
- **A table another module owns, and an unknown name**, answer `undefined`, not a throw. *Verified by:* the type, plus inspection of the split lookup; `plugin.blobsFor`'s two existing messages are unchanged.
- **A client node** (`servesBlocks: false`) offers a store as a serving node does. *Verified by:* inspection — the backend resolution is the same path and a client node carries `node.blobs`.
- **A put through the store follows the same pin rules as `plugin.blobs.put`**, including the footgun that a put inside a transaction the transaction never references loses its bytes when the transaction ends. *Verified by:* inspection (one method, `SqlBlobService.pinnedPut`) and by the conformance `transaction` case for the rollback half.
- **Neither `getContentStore` nor any store method may run SQL on `db`.** A host may call them from inside its own `db.eval` loop. *Verified by:* inspection — nothing in the adapter or the lookup touches the engine.
- **A table declared with a `blobref` column before this change opens unchanged**, since the new check never runs on catalog import. *Verified by:* the existing `packages/upgrade-check` suite over older stored data, plus `test/catalog-hydration.spec.ts`.
- **`BlobLocality` and `BlobSize` are untouched** and still read the default network. *Verified by:* inspection; `test/blob-functions.spec.ts` stands as it is.

## Tests

Three additions, all in `packages/quereus-plugin-optimystic/test/content-store.spec.ts`:

- the conformance run described above, asserting both that it passes and which hooks the skips name;
- a reference this machine does not hold, carried in a row, read through `Table.getContentStore()` → `ContentUnavailableError` whose `cause` is the `BlobUnavailableError`;
- stored content damaged by length → `ContentCorruptError` whose `cause` is the `BlobCorruptError`.

Nothing else. Do not test the registration wiring, the `contentReference` flag's presence, or that `getContentStore` returns an object — a type, `yarn check` and the conformance run already cover those. Per `tickets/rules/testing.md`, the package's full suite runs in review, not here; run only the new file and anything your edits plainly touch.

## Not this ticket

- **Whether `docs/blobs.md` still plans out-of-line storage of plain `blob` values** is a maintainer decision, filed as `tickets/blocked/does-the-blob-design-still-plan-out-of-line-blob-columns.md` with this ticket as its prereq. Leave that bullet's text alone; edit only the streaming step beside it.
- **Reclaiming on a single-machine host, and the `reopen`/`lifetime` conformance hooks** — backlog `debt-a-single-machine-blob-store-never-reclaims-what-it-announced`.
- **SQL functions routed by the argument's column.** Quereus 6.2 offers none, and its contract rejects the idea for now (a scalar function sees only a value, so the engine would have to find the store from the column the argument came from). `BlobLocality` and `BlobSize` stay on the default network.
- **`FilterInfo.requiredColumns`**, which would let a scan skip base64-decoding an unread `blob` column. Not measured, so not filed.

## TODO

### Phase 1 — the store

- Add `contentReference: true` to `BLOBREF_TYPE`, with a comment saying what the flag does and that its one reader is the DDL check.
- Write `packages/quereus-plugin-optimystic/src/optimystic-adapter/content-store.ts`: `OptimysticContentStore implements ContentStore`, with `blobs`, `put`, `stat`, `read` and the shared error mapper, each as specified above.
- Carry the two `NOTE:`s the design asks for: a store for every owned table whatever its columns, and locality from a `stat` rather than from a static reason map.

### Phase 2 — wiring

- Split `bindingOptionsOfTable` into a non-throwing lookup plus the throwing wrapper, leaving both existing messages word for word.
- Add `blobServiceForBinding` to `OptimysticModule` and route `register`'s `blobs`, `plugin.blobsFor` and the new `getContentStore` through it.
- Add `getContentStore` to `OptimysticModule`, returning `undefined` for a table it does not own.
- Export `OptimysticContentStore` from `packages/quereus-plugin-optimystic/src/index.ts`.
- `yarn workspace @optimystic/quereus-plugin-optimystic typecheck`, and `yarn lint`.

### Phase 3 — tests

- Write `test/content-store.spec.ts`: the conformance run with the five hooks, the skip-list assertion, and the two focused error-mapping tests.
- Run that one file; fix what it finds. Expect the range and option checks of §3 to be exactly what it exercises.

### Phase 4 — documentation

- `docs/blobs.md`: the status paragraph's closing sentences, the second of §SQL's two further steps, and the new §SQL bullet including this store's holding period.
- `packages/quereus-plugin-optimystic/README.md` § Large values: the `getContentStore` example and the declaration refusal.
- `.release-notes.pending.md` under `# Unreleased — since v1.32.0`.
- `yarn lint:docs`.
