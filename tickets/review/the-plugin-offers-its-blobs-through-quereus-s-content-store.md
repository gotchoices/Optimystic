description: The Optimystic plugin now offers its large-file service through the standard interface Quereus added for it, so an application can reach a table's files from the table itself instead of through a plugin-specific call. Review the adapter, the wiring and the behaviour change it brings.
architecture: docs/blobs.md#sql
files: packages/quereus-plugin-optimystic/src/optimystic-adapter/content-store.ts (new — `OptimysticContentStore`), packages/quereus-plugin-optimystic/src/optimystic-module.ts (`getContentStore`, `tryBindingOptionsOfTable`, `blobServiceForBinding`, `bindingOptionsOfTable`), packages/quereus-plugin-optimystic/src/plugin.ts (the `blobs` construction in `register`, `blobsFor`), packages/quereus-plugin-optimystic/src/schema/blobref-type.ts (`BLOBREF_TYPE`), packages/quereus-plugin-optimystic/src/index.ts, packages/quereus-plugin-optimystic/test/content-store.spec.ts (new), docs/blobs.md, packages/quereus-plugin-optimystic/README.md, .release-notes.pending.md, tickets/blocked/does-the-blob-design-still-plan-out-of-line-blob-columns.md (two stale locators re-pointed), @quereus/quereus/docs/module-content-store.md, @quereus/quereus/src/vtab/content-store.ts, @quereus/quereus/src/vtab/test-support/content-store-conformance.ts
----

# Review: the plugin offers its blobs through Quereus's content store

Quereus 6.2.0 ships the content-store contract — a marker on a column type, one optional module method, three methods on the store it answers, two error classes, two shared range helpers and a conformance suite. The whole contract is `@quereus/quereus/docs/module-content-store.md`; read it before reviewing. This ticket made the Optimystic plugin a module that has one, over the blob service it already had.

Nothing about how blobs are stored, pinned, swept or moved changed. `plugin.blobs` and `plugin.blobsFor(table)` keep their present surface and their present error types; the new interface is a second, narrower view of the same service with Quereus's error vocabulary at its edge.

## What was built

**`BLOBREF_TYPE` declares itself a reference type** (`contentReference: true`, in `packages/quereus-plugin-optimystic/src/schema/blobref-type.ts`). No `version` was added — that would change the derivation stamp of any maintained table whose body uses the column.

**`OptimysticModule.getContentStore(db, schemaName, tableName)`** answers an `OptimysticContentStore` for every table the module owns and `undefined` for one it does not, following `getBackingHost`'s rule. It is synchronous and does no I/O, builds no table instance, and runs no SQL.

**`tryBindingOptionsOfTable`** is the non-throwing lookup `bindingOptionsOfTable` is now a wrapper over. The whole derivation lives in the new method; the wrapper re-asks the catalog **only on the refusal path** to decide which of its two messages to raise. Both messages are unchanged word for word — `plugin.blobsFor`'s rejection is documented behaviour, and `test/blob-functions.spec.ts` pins them.

**`blobServiceForBinding`** is now the one place a `SqlBlobService` is constructed, and all three callers route through it.

**`OptimysticContentStore`** (`packages/quereus-plugin-optimystic/src/optimystic-adapter/content-store.ts`) wraps one `SqlBlobService`, keeps it reachable as its own `blobs`, and forwards `put`, `stat` and `read` with one error mapper at the edge. Two accepted-tradeoff `NOTE:`s are carried, as the implement ticket asked: a store for every owned table whatever its columns (at `getContentStore`), and locality read from a `stat` rather than from a static reason map (at `localityNow`).

## One deliberate deviation from the implement ticket — please check this first

The implement ticket specified `blobServiceForBinding(options: ParsedOptimysticOptions)`. **It takes `bindingOf: () => ParsedOptimysticOptions` instead.** The reason: `register`'s default-network `blobs` derives its binding *on each use*, not at registration, because a host may set the session's `default_vtab_args` after `register` returns — which the comment at that site states and the README promises ("The network is resolved on first use, not when `register` returns, so you may still set the session's `default_vtab_args` afterwards"). A method taking fixed options would have frozen that binding at registration and quietly broken the promise. `plugin.blobsFor` and `getContentStore` each read their table's fixed binding once, as before, and pass `() => options`.

Worth a reviewer's judgement on two counts: whether the thunk is the right shape (versus, say, leaving `register` outside the shared constructor), and whether the laziness is in fact load-bearing — **no test pins it.** Nothing in `packages/quereus-plugin-optimystic/test/` sets `default_vtab_args` and then reads `plugin.blobs`, so the behaviour the deviation protects rests on the comment and the README alone. If a reviewer thinks that promise deserves a test, it is a one-case addition; it was not added here because the implement ticket's test list was explicit and closed.

## What to exercise

The conformance suite is the bulk of the contract and it runs green, so the useful review attention is on the places the suite cannot reach and on judgement calls:

- **The `RangeError` catch in `read`** (`selectsNothingPastTheEnd`). `clipContentRange`'s rule is that an `offset` at or past the size selects nothing; `clampRange` in `packages/db-core/src/blob/reader.ts` throws `RangeError` for an offset strictly past the size, and that throw is relied on across `packages/db-p2p/src/blob/blob-fetcher.ts` and `blob-fetch-session.ts` and pinned by `packages/db-core/test/blob-reader.spec.ts`, so it was closed in the adapter rather than changed at the source. The catch swallows a `RangeError` **only** when a non-probing `stat` confirms a known size the offset is at or past; anything else is rethrown, because `blob-fetch-session.ts` raises a `RangeError` of its own for a piece outside a fetched range and a blanket catch would turn that into a silently empty read. **Only the happy half is tested** — the conformance `read: ranges` case walks `offset at the size` and `offset past the size` on held content. That a fetch-session `RangeError` still surfaces is argued by inspection, not exercised: on a single-machine backend there is no fetch session to raise one. A reviewer who wants that arm covered would need a two-machine or injected-source setup.
- **The error mapper** (`asContentError`). Three types converted, everything else returned untouched — an abort must stay an abort, which `isAbortError` tests by name. Each conversion carries the original as `cause` and reuses its message. Check that nothing else coming out of `SqlBlobService` deserves a mapping, and that `localityNow`'s clamp of `'here'` to `'partial'` reads right (`ContentUnavailableError`'s locality excludes `'here'`; a blob the service calls whole-here yet could not read is, as far as the read got, partly here).
- **The order inside `read`.** `resolveContentReadRange` first, then `parseBlobRef`, then the length-0 return, then the service. The length-0 return is load-bearing, not an optimization: [D3] completes a length-0 read without consulting the content and our reader loads the root piece before it looks at the range. Note that a **malformed** reference with `length: 0` still rejects, because the parse comes first — that is what [D2] asks for ("options, then the reference's form"), and the implement ticket specified this order, but it is a reviewable judgement.
- **The DDL behaviour change.** A `blobref` column on a table whose module has no content store is now refused where it is declared (`StatusCode.UNSUPPORTED`). Every Optimystic table passes. What is refused is `Content blobref` on somebody else's module — a host that registered `plugin.types` by hand and then declared the column on a memory table. Reopening a stored catalog is never checked. Nothing in this repository declares such a column on a foreign module (grepped), so no existing test changed; the refusal itself belongs to Quereus and is tested there.
- **The pin rules through the new surface.** A put through the store goes through the same `SqlBlobService.pinnedPut`, including the footgun that a put inside a transaction the transaction never references loses its bytes when the transaction ends. Argued by inspection (one method) plus the conformance `transaction` case for the rollback half.
- **Docs.** `docs/blobs.md`'s status paragraph and §SQL, the README's § *Large values*, and `.release-notes.pending.md`. The §SQL bullet states this store's holding period, which the contract requires each module to state: `blob_unstaged_holding_ms` (24 hours by default) for a put outside any transaction, and the open transaction's own lifetime for a put made while one is open. Check that claim against `SqlBlobPins` — it is a restatement of the bullets below it, not a new rule, but it is the one normative sentence the contract demanded and it should be right.

## Tests added

All three are in `packages/quereus-plugin-optimystic/test/content-store.spec.ts`. Nothing else was added — not the registration wiring, not the `contentReference` flag's presence, not that `getContentStore` returns an object; a type, `yarn check` and the conformance run cover those.

| Test | What it verifies |
| --- | --- |
| `passes Quereus's content-store conformance suite` | The contract itself — 23 cases, run against the store reached as a host reaches it (`db.getTable('main', 'Attachment<n>')!.getContentStore()`) over the single-machine backend on the `local` transactor. Covers [P1]–[P5], [S2], [S3], [D1]–[D8] and [T1]/[U1] as far as the suite reaches them. Also asserts that the hooks named in `result.skipped` are exactly `damage`, `lifetime` and `reopen`, so a later Quereus release adding a case we *could* run fails here rather than slipping into the skip list. |
| `reads a reference a row carries but this machine does not hold as unavailable` | [U1] *through a row*, which the suite deliberately does not check: the reference is inserted, read back out of the row, and read through that table's store → `ContentUnavailableError` with `locality: 'unknown'` and the `BlobUnavailableError` (reason `cohort-unreachable`) on `cause`. |
| `reads damaged content as corrupt` | The corrupt mapping, on damage this store actually detects: a stored data piece shortened by one byte, which `PieceLoader.data` catches as `size-mismatch` → `ContentCorruptError` carrying the `BlobCorruptError` on `cause`. |

Three conformance hooks are deliberately **not** supplied, each with its reason in a comment at the hook's absence:

- **`damage`** — a local read does not hash a data piece it already holds (`localPieceSource` in `packages/db-p2p/src/blob/local-piece-source.ts`, an accepted tradeoff recorded there: pure-JavaScript hashing costs about 19 s per MB on an older phone). A flipped byte of equal length is served unnoticed, so this store cannot honestly satisfy the case. Supplying a hook that truncated the piece instead would pass the case by doing something other than what the hook is defined to do — the truncation this store *does* catch is the third test above.
- **`reopen`, `lifetime`** — out of scope; backlog `debt-a-single-machine-blob-store-never-reclaims-what-it-announced`, which is also where the real question behind `lifetime` lives.

## Commands run

Per `tickets/rules/testing.md`, the package's full suite is review's to run, not implement's. What was run here:

```
yarn workspace @optimystic/quereus-plugin-optimystic run build
yarn workspace @optimystic/quereus-plugin-optimystic run typecheck
yarn typecheck            # from the root
yarn lint
yarn lint:docs
yarn lint:deps
# from packages/quereus-plugin-optimystic:
node --import ./register.mjs node_modules/mocha/bin/mocha.js test/content-store.spec.ts
node --import ./register.mjs node_modules/mocha/bin/mocha.js test/blobref-column.spec.ts test/blob-functions.spec.ts test/blob-reference-tree.spec.ts
node --import ./register.mjs node_modules/mocha/bin/mocha.js test/blob-pins-online.spec.ts test/blob-pins-unstaged.spec.ts test/blob-pins-queued.spec.ts test/blob-pins-reconcile.spec.ts test/blob-paths-setting.spec.ts
node --import ./register.mjs node_modules/mocha/bin/mocha.js test/entry-identity.spec.ts test/browser-bundle.spec.ts
node --import ./register.mjs node_modules/mocha/bin/mocha.js test/catalog-hydration.spec.ts
```

All green: 3 + 34 + 32 + 4 + 5 passing, every lint and typecheck clean. No pre-existing failure was met, so `tickets/.pre-existing-error.md` was not written.

## Honest gaps

- **The spec runs were green against code that then took two comment-only edits.** Near the end of the run the sibling `../quereus` checkout acquired another agent's uncommitted source edits (a semi-join planner fix), which makes its `dist` stale and makes the plugin's test harness refuse to run. Rebuilding it would have compiled somebody else's in-flight work into the artifact under test, so it was not done. The code handed off therefore differs from the last green run by exactly two comments in `content-store.ts` (one added line, one reworded doc line); `build`, `typecheck` and `lint` are green on the handed-off state. **A reviewer must rebuild `@quereus/quereus` before running anything** (`cd ../quereus && yarn workspace @quereus/quereus clean && yarn workspace @quereus/quereus build`) and should re-run `test/content-store.spec.ts` first.
- **`upgrade-check` was not run.** The implement ticket cites it as what verifies that a table declared with a `blobref` column before this change still opens. The argument is sound — the new check never runs on catalog import — but the suite belongs to another package and was left to review.
- **No test pins the lazy default-network binding** the `blobServiceForBinding` deviation protects; see above.
- **`result.passed` is not asserted by name.** The skip assertion is on the hook names in the skip reasons, which is what the implement ticket asked for. A new conformance case that needs `lifetime` would therefore still join the skip list silently — acceptable, since we genuinely cannot run it, but worth knowing.

## Out of scope, by the implement ticket

- Whether `docs/blobs.md` still plans out-of-line storage of plain `blob` values — a maintainer decision, `tickets/blocked/does-the-blob-design-still-plan-out-of-line-blob-columns.md`, which has this ticket as its prereq. That bullet's text was left alone; only the streaming step beside it was restated as built. **Two stale locators in that blocked ticket were re-pointed** (its `files:` fragment and one body quote), because this ticket's edit to §SQL changed the sentence they quoted — the options, recommendation and body argument are untouched.
- Reclaiming on a single-machine host and the `reopen`/`lifetime` hooks — backlog `debt-a-single-machine-blob-store-never-reclaims-what-it-announced`.
- SQL functions routed by the argument's column; `BlobLocality` and `BlobSize` stay on the default network.
- `FilterInfo.requiredColumns`.
