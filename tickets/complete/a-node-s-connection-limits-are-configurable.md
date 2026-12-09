description: A node used to accept at most 16 network connections, a number written into the code that nothing could change, so a relay many machines reach at once refused the 17th and every later one. A host can now set that limit, and libp2p's two limits on how fast it admits new inbound connections, through the same option that already carried the connection timeouts; 16 is still the default.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/connection-monitor.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/test/connection-limits-node-wiring.spec.ts, packages/db-p2p/readme.md
----

Implements GitHub [#73](https://github.com/gotchoices/Optimystic/issues/73). Built by `ticket(implement): a-node-s-connection-limits-are-configurable`; this ticket records that commit plus the review pass over it.

## What landed

`NodeOptions.connectionManager` is typed `Libp2pConnectionLimits` (`packages/db-p2p/src/connection-monitor.ts`, renamed from `Libp2pConnectionTimeouts`) and now picks six fields from libp2p's `ConnectionManagerInit`: the three deadlines it always carried, plus `maxConnections`, `inboundConnectionThreshold` and `maxIncomingPendingConnections`.

```ts
const relay = await createLibp2pNode({ /* … */ relay: true, connectionManager: { maxConnections: 256 } });
```

- `maxConnections` resolves to `DEFAULT_MAX_CONNECTIONS` (16) when unset — deliberately far under libp2p's own (300 on Node, 100 in a browser build), because the common node here is a leaf machine that talks to its cohort and a relay and nothing else. A relay, bootstrap node or coordinator has to raise it; past the limit libp2p refuses the inbound connection outright.
- The two admission limits are spread in **only when declared**, so an absent one reaches libp2p as absent and keeps libp2p's own default (5 per second per remote host, 10 mid-upgrade). Unlike the deadlines there is no link-derived value of ours to prefer.
- All three go through `assertConnectionCount` in the node factory's prologue, before anything is acquired: a value that is not a whole number at or above 1 throws a `RangeError` naming the field. libp2p's own check is `maxConnections < 1`, which `NaN` passes — and a `NaN` limit then fails libp2p's "do we have room?" comparison too, so the node would refuse every inbound connection for its whole life in silence. `Number(…)` of a mis-typed configuration value is how a host arrives at one.
- `packages/db-p2p/readme.md` documents the three counts, who must raise `maxConnections`, and the reporter's measured before/after (20 peers through one relay: 534 refusals and 133–214 s joins at 16; no refusals and 31–56 s at 256).

The Quereus plugin forwards no `connectionManager` and has no registration setting for one, so nothing there needed changing — this was an inspection item on the implement ticket, confirmed again in review.

## Review findings

### Checked and sound — no change

- **The two inspection claims the implement ticket rested on, verified independently against libp2p 3.3.11.** `DefaultConnectionManager`'s constructor throws `InvalidParametersError` on `maxConnections < 1` and `NaN` passes that comparison; the admission path is `getConnections().length < this.maxConnections`, which `NaN` also fails — so the guard is warranted, not defensive padding. `maxIncomingPendingConnections: 0` refuses every connection because its check is an equality against a pending count that starts at 0. The connection pruner (`connection-manager/connection-pruner.js`) returns early unless the count exceeds `maxConnections`, and its last sort is by summed peer-tag value ascending, so a `bootstrap`-tagged peer is pruned last at any limit — the `// … pruned first under \`maxConnections\`` comment in the factory still holds, as the implementer reported.
- **Guard placement.** `assertConnectionCount` runs in the prologue that the file's own comment marks as "before anything is acquired", and `createLibp2pNode` (the wrapper above it) only assembles transport and listen-address arrays — so a refused value leaks no store, socket or timer. Confirmed by reading both functions, not by inference from the comment.
- **A client node** (`servesBlocks: false`) reaches the same resolution through the same `NodeOptions`; nothing about the limits is role-specific.
- **The three implementer questions in the handoff, answered.** (1) There is no public accessor for the connection manager: libp2p's `Libp2p` interface in `dist/src/index.d.ts` exposes `connectionManager` only as an *init* field, so the spec's cast through `node.components` is the only route, and it matches the `fretDialTimeoutMs` precedent two functions above it. It fails loudly (a `TypeError`) if libp2p ever renames that, which is the right failure. (2) The `.release-notes.pending.md` reading is correct: the file's own header says it holds notes *not yet published as GitHub release pages*, its newest section is `# v1.27.0` against a repo at 1.31.0, and `docs/releasing.md` §5 only ever consumes a `# v{version}` or `# Unreleased — since …` section — there is no unreleased section to add to, so nothing was owed. (3) `DEFAULT_MAX_CONNECTIONS` and `assertConnectionCount` are in the right file: `connection-monitor.ts` is already the home of the type they serve, and `rpc-deadline.ts` is about deadlines derived from the link round trip, which a count is not.
- **Source hygiene.** `connection-monitor.ts` is 53 lines, the spec 116 (`wc -l`). `libp2p-node-base.ts` is 3924 lines, which is real size debt — but it is already tracked by `backlog/debt-node-factory-wiring-steps-own-their-teardown`, which measures the same file, and this change added no logic there, only the resolution expression and comments. Nothing re-filed.

### Found and fixed in this pass

- **`assertConnectionCount`'s message was wrong for one of its three fields.** It read "must be a whole number **of connections** at or above 1", but `inboundConnectionThreshold` is a per-second rate — libp2p spends one rate-limiter point per inbound connection against it — not a count of connections held. Message now reads "must be a whole number at or above 1", and the function's doc comment says per field why each breaks below 1 instead of asserting that "a fraction is meaningless for a count of connections".
- **`field` was typed `string`.** A call site could pass `'dialTimeout'`, or a typo, and the only symptom would be an error message naming a field the caller never set. It now takes a new exported `ConnectionCountField` union of the three count fields, so the compiler checks it.
- **"libp2p's own default of 300" is only true off the browser build.** libp2p ships `connection-manager/constants.browser.js` with `MAX_CONNECTIONS = 100`, and this package ships to React Native (`packages/rn-bundle-check` depends on it). The comparison is the whole justification for the low default, so it now reads "300 on Node, 100 in a browser build" in `DEFAULT_MAX_CONNECTIONS`, in the `NodeOptions` doc comment, at the resolution site and in the readme.
- **Two doc sentences the widened type left behind.** The readme's existing claim that "the other two `connectionManager` fields reach libp2p unchecked" was written when the option had three fields and read as nonsense at six — it now names `inboundUpgradeTimeout` and `addressDialTimeout`. In `NodeOptions`, the inserted counts block split a deadline paragraph from its continuation, leaving "Unset, each is derived from the declared round trip" to read as if it covered the counts; it now says "each deadline".
- **Comment-block hygiene at the resolution site.** The new `maxConnections` comment had been appended to the unrelated pre-existing note about stale libp2p option keys, so the two ran together as one block. Separated.

### Parked as a tripwire, not a ticket

- **`clusterSize` is a second pressure on `maxConnections`, and nothing couples them.** A node holds a connection per cohort member it is talking to, and `clusterSize` defaults to 10 (`DEFAULT_CLUSTER_SIZE`, `cluster/cluster-policy.ts`) against this 16. A deployment that raises `clusterSize` well above the limit will see libp2p prune and refuse cohort connections rather than report a misconfiguration. This is conditional — nothing is wrong at the defaults, and the connections are not held one-to-one and permanently — and coupling the two automatically would need a measured figure for what else a node holds (relay, bootstrap, FRET probes) that no deployment has reported. Recorded as a `NOTE:` at the resolution site in `libp2p-node-base.ts`, with one operator-facing sentence in `packages/db-p2p/readme.md`.

### Filed

- `backlog/feat-a-relay-run-from-the-peer-program-cannot-be-told-its-connection-limit` — the capability does not reach the one relay this repository can actually run. `packages/reference-peer/src/cli.ts` builds its node with `relay: effectiveRelay` (on by default for any peer with an inbound listen address) and passes **no** `connectionManager`, and none of its ~20 command-line options concerns connection limits. So a relay started from the peer program still stops at 16 with nothing the operator can type. Filed rather than fixed here because it carries two real questions — whether `relay` being on should itself raise the default (and to what number), and which of the three limits a reference program should expose — and minting a permanent user-facing flag is not a review's call. Filed to `backlog/` rather than `fix/` because #73's own reporter builds their own node and is unblocked by what landed, and nothing in this repository runs a large mesh through a reference-peer relay (`test-harness/` is build and release checks; no mesh launcher in `scripts/`). Cross-referenced from there to `debt-reference-peer-cli-flags-untestable` and `feat-no-deployment-validates-transactions-at-pend`, the same call site.

### Empty categories, and why

- **No correctness defect in the landed code.** The resolution, the conditional spread (which correctly keeps libp2p's default for an absent admission limit rather than forcing one of ours) and the guard all do what the ticket specified, and the readme's claims were checked line by line against libp2p's source rather than taken as read. Everything above is wording, typing and reach.
- **No resource-cleanup or error-path finding.** The only new failure path is a throw in the prologue, before acquisition; there is nothing to release and no handler to get wrong.
- **No new test, and none cut.** The implementer's three cases were reviewed as code: *applies the declared maxConnections* is the reproduction of #73 and stays; *holds maxConnections at the package default when unset* is the one assertion that would catch a future edit handing libp2p's 300 (or a browser's 100) to every phone, and stays; *refuses a NaN maxConnections at construction* pins a guard whose absence is silent, and stays — its manual `let thrown` / try-catch shape is this package's idiom, not a gap (no `chai-as-promised` here). The review's own fixes were comment, message and type changes with no new branch to cover, so nothing was added. No test was added for `inboundConnectionThreshold` or `maxIncomingPendingConnections` for the reason the implementer gave: both are pass-through with no default of ours, the type makes a typo unrepresentable, and provoking either needs a real burst of inbound dials.

## Validation

Run after the review fixes were in:

- `yarn workspace @optimystic/db-p2p test` — **3976 passing, 104 pending, 0 failing** (3m).
- `yarn workspace @optimystic/db-p2p test:integration` — **60 passing, 2 pending, 0 failing** (2m). Run because the change is networking; it covers the relay and two-phones-over-a-relay phases.
- `yarn lint` (root) — clean.
- `yarn check:rn` — passed (Metro 26.0s, hermesc 12.2s). Run because the change turned a type-only import of `connection-monitor.js` into a value import in code that ships to React Native.
- `packages/db-p2p` `yarn build` — clean; the connection-limits spec alone, 7 passing.

**`yarn workspace @optimystic/quereus-plugin-optimystic test` could not run, for a cause outside this change**, and is written up in `tickets/.pre-existing-error.md`: the plugin declares `@quereus/quereus: ^5.7.1` while the root `resolutions` portal points at the sibling checkout `../quereus/packages/quereus`, now at v6.1.0, and four of the plugin's files no longer compile against that major (`IndexColumnSchema.index`, `TableSchema.synthesizedPrimaryKey`). Nothing was skipped or loosened to get past it. The suite was already unrunnable before this review — it refused on a stale-build guard; following that guard's own instruction to rebuild the sibling is what let the compile get far enough to report the real skew.
