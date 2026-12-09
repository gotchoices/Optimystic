description: Every node accepts at most 16 network connections, a number written into the code that no option can change, so a relay or bootstrap node that many machines must reach at once refuses the 17th and every later one. A host can now set the limit, and libp2p's two limits on how fast it admits new inbound connections, through the option that already carries the connection timeouts; 16 stays the default.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/connection-monitor.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/test/connection-timeouts-node-wiring.spec.ts, packages/db-p2p/README.md, packages/db-p2p/src/index.ts
difficulty: easy
----

GitHub [#73](https://github.com/gotchoices/Optimystic/issues/73), with a red-green Node repro in the issue body.

## The problem

`createLibp2pNodeBase` in `packages/db-p2p/src/libp2p-node-base.ts` passes libp2p `connectionManager.maxConnections: 16` as a literal. `NodeOptions.connectionManager` is typed `Libp2pConnectionTimeouts` (`packages/db-p2p/src/connection-monitor.ts`), a `Pick` of libp2p's `ConnectionManagerInit` holding only `dialTimeout`, `inboundUpgradeTimeout` and `addressDialTimeout`, and only those are read. libp2p's own default is 300.

Field evidence from the reporter (20 peers through one relay built on a db-p2p node): the relay refused 534 inbound connections in about 3 minutes (`connection from … refused - maxConnections exceeded`), and joins took 133–214 s. Raising the relay's limit to 256 through libp2p internals (`node.components.connectionManager.setMaxConnections`) gave 0 refusals and joins of 31–56 s.

A related, smaller wall: libp2p's `inboundConnectionThreshold` (inbound connections per second per remote host, default 5) and `maxIncomingPendingConnections` (default 10) are also unreachable. When many machines behind one address (one NAT, or one test host) reconnect after a relay restart, the threshold refuses most of them for a few seconds.

## The change

- Widen the option type to also pick `maxConnections`, `inboundConnectionThreshold` and `maxIncomingPendingConnections` from `ConnectionManagerInit`. The name no longer describes it: rename `Libp2pConnectionTimeouts` to `Libp2pConnectionLimits` (it is exported from the package, so update the export and every use; backwards compatibility is not required yet), and update its doc comment.
- In `createLibp2pNodeBase`: `maxConnections: options.connectionManager?.maxConnections ?? 16`, and pass the two admission limits only when given, so libp2p's own defaults apply otherwise (unlike the timeouts, there is no link-derived value to prefer).
- Name the default as a constant beside the other connection constants rather than leaving a bare `16`, with a one-line comment on why it is low (a leaf machine, often a phone, keeps few connections) and that a relay, bootstrap or coordinator node should raise it.
- `packages/db-p2p/README.md` documents `connectionManager`; add the three limits there, saying who should raise `maxConnections` and that the other two govern bursts of reconnections from one address.

## Edge cases & interactions

- **An invalid value** (0, negative, `NaN`, non-integer): libp2p's own validation decides. Check what libp2p 3.3.11 does with `maxConnections: 0` (inspection); if it silently accepts a value that makes the node unreachable, refuse it at node construction with a clear error, the way `assertUsedBytesCacheTtlMs` refuses a bad TTL. Otherwise pass it through.
- **Interaction with pruning:** a comment in `createLibp2pNodeBase` (search "pruned first under `maxConnections`") relies on the connection manager pruning under this limit. Read it and confirm it still holds for a raised limit (inspection).
- **A client node** (`servesBlocks: false`) takes the same option; nothing role-specific (inspection).
- **The Quereus plugin's own node**: check whether the plugin builds a node with a `connectionManager` option of its own or a registration setting that should reach it (`packages/quereus-plugin-optimystic/src/optimystic-adapter/collection-factory.ts`). If it already forwards `connectionManager` whole, nothing to do; if it forwards only the timeouts, forward the limits too. Do not add a new registration setting unless one already exists for the timeouts.

## Tests

The issue's repro is the behaviour; one test is worth keeping. `packages/db-p2p/test/connection-timeouts-node-wiring.spec.ts` already checks that the timeouts reach libp2p; extend it (and rename it to match the type) to assert that `maxConnections` reaches the running connection manager (`getMaxConnections()`), and that it is 16 when unset. Dialling 20 real peers is not needed; the wiring check is enough.

## TODO

- Widen and rename the type; update exports and uses.
- Read the option in `createLibp2pNodeBase`; name the default constant.
- Decide on invalid values after checking libp2p's behaviour.
- Check the plugin's forwarding.
- Extend the wiring spec.
- README; and add a line to `.release-notes.pending.md` under the unreleased section if one exists.
- `yarn build`, `yarn typecheck`, `yarn test` in db-p2p (and the plugin if touched).
