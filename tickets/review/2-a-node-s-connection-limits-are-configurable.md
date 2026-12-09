description: A node used to accept at most 16 network connections, a number written into the code that nothing could change, so a relay many machines reach at once refused the 17th and every later one. A host can now set that limit, and libp2p's two limits on how fast it admits new inbound connections, through the same option that already carried the connection timeouts; 16 is still the default.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/connection-monitor.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/test/connection-limits-node-wiring.spec.ts, packages/db-p2p/readme.md
----

Implements GitHub [#73](https://github.com/gotchoices/Optimystic/issues/73).

## What changed

**`packages/db-p2p/src/connection-monitor.ts`** — `Libp2pConnectionTimeouts` is renamed `Libp2pConnectionLimits` and widened to also pick `maxConnections`, `inboundConnectionThreshold` and `maxIncomingPendingConnections` from libp2p's `ConnectionManagerInit`. Two new exports beside it: `DEFAULT_MAX_CONNECTIONS = 16` (with a comment on why a leaf machine keeps few connections and who must raise it) and `assertConnectionCount(field, declared)`. The package's `index.ts` re-exports this module with `export *`, so no export list needed editing; nothing else in the repo referenced the old type name (the Quereus plugin does not forward `connectionManager` at all, and has no registration setting for it — so, per the ticket, nothing to do there).

**`packages/db-p2p/src/libp2p-node-base.ts`** — `NodeOptions.connectionManager` is now typed `Libp2pConnectionLimits`, and its doc comment gained a section on the three counts. In `createLibp2pNodeBase`: `maxConnections: options.connectionManager?.maxConnections ?? DEFAULT_MAX_CONNECTIONS`; the other two are spread in only when defined, so an absent one reaches libp2p as absent and keeps libp2p's own default (5 and 10 respectively) — unlike the timeouts, there is no link-derived value of ours to prefer. All three are checked by `assertConnectionCount` next to where the dial timeout is resolved, before `createLibp2p` is called.

**`packages/db-p2p/readme.md`** — the deadlines section gained a paragraph on the three counts, who must raise `maxConnections`, the reporter's measured before/after, and what the two admission counts govern. The `Libp2pConnectionTimeouts` mention in the existing paragraph was renamed.

## The two inspection questions the ticket asked

**Invalid values.** Checked libp2p 3.3.11 (`packages/db-p2p/node_modules/libp2p/dist/src/connection-manager/index.js`). Its constructor does `if (this.maxConnections < 1) throw new InvalidParametersError(...)` — so 0 and negatives are already refused with a clear message, but **`NaN` passes that comparison**, and the admission check is `this.getConnections().length < this.maxConnections`, which `NaN` also fails — a node with `maxConnections: NaN` refuses every inbound connection for its whole life, silently. `Number(…)` of a mis-typed configuration value is exactly how a host arrives at one, so `assertConnectionCount` refuses a non-integer or sub-1 value with a `RangeError`, following `assertUsedBytesCacheTtlMs`'s shape. libp2p checks neither of the other two counts at all; both refuse every inbound connection at 0 (`incomingPendingConnections === maxIncomingPendingConnections` is true from the start at 0; a 0-point rate limiter admits nothing), so the same guard covers all three.

**Interaction with pruning.** The `// … pruned first under \`maxConnections\`` comment (around line 1800) still holds: libp2p's connection pruner runs when the connection count exceeds `maxConnections` whatever that number is, and sorts tagged peers (the `bootstrap` tag among them) last. Nothing in the pruner is sensitive to the limit's magnitude. No change made.

**A client node** (`servesBlocks: false`) takes the same option through the same `NodeOptions`; nothing about the limits is role-specific.

## Tests

`packages/db-p2p/test/connection-timeouts-node-wiring.spec.ts` renamed to `connection-limits-node-wiring.spec.ts` (its describe block, its network name and its type import follow), and three cases added:

- *applies the declared maxConnections* — spawns a node with `maxConnections: 256` and reads `components.connectionManager.getMaxConnections()` on the running node. Verifies the option reaches libp2p's connection manager, which is the whole of the bug.
- *holds maxConnections at the package default when unset* — same read with nothing declared, asserting `DEFAULT_MAX_CONNECTIONS`. Pins the "16 stays the default" half of the specification; it is the one assertion that would catch a future edit silently handing libp2p's 300 to every phone.
- *refuses a NaN maxConnections at construction* — asserts a `RangeError` whose message names the field. This is the guard above; without it the failure mode is a node that accepts nothing and logs nothing unusual.

No test was added for `inboundConnectionThreshold` or `maxIncomingPendingConnections`: both are pure pass-through with no default of ours, the type makes a typo unrepresentable, and provoking either would mean a real burst of inbound dials. Called out here rather than papered over.

Commands run (per `tickets/rules/testing.md` — the full suite is review's job, not implement's):

- `yarn build` in `packages/db-p2p` — clean.
- `node --import ./register.mjs node_modules/mocha/bin/mocha.js test/connection-limits-node-wiring.spec.ts` — 7 passing.
- `yarn lint:docs` from the root (readme changed) — all citations resolve.
- `yarn lint:deps` from the root (an import changed from type-only to a value import) — every import declared.

No root `yarn typecheck`: neither Quereus plugin was touched.

## For the reviewer

- The `getMaxConnections()` read in the spec reaches through `node.components`, which `OptimysticNode` does not declare, via a cast — the same shape as the existing `fretDialTimeoutMs` helper two functions above it, which reaches a private `cfg`. Worth a look if there is a public accessor I missed.
- The ticket's last TODO mentions adding a line to `.release-notes.pending.md` "if an unreleased section exists". That file's newest section is `# v1.27.0` and the repo is at v1.31.0 — the file holds notes awaiting GitHub publication, not an unreleased-changes section — so nothing was added. Confirm that reading.
- `DEFAULT_MAX_CONNECTIONS` and `assertConnectionCount` live in `connection-monitor.ts`, with the type they serve, rather than in `rpc-deadline.ts` where the other connection constants are. `rpc-deadline.ts` is about deadlines derived from the link round trip; a connection count is neither. Say so if the other placement reads better.
- Nothing here raises any deployed node's limit. A relay operator still has to pass `connectionManager: { maxConnections: … }`; the field evidence in #73 used 256.
