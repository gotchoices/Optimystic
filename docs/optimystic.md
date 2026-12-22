# Building on Optimystic

This guide is for developers writing applications on top of Optimystic — choosing a front-end, running a node, opening collections, making mutations, handling conflicts, and picking a deployment target. For the architectural overview see [architecture.md](architecture.md); for the transaction protocol spec see [transactions.md](transactions.md).

Optimystic is a substrate you build *your own* network on, not a single network you join — see [architecture.md](architecture.md) for the fuller statement of what that means at small and large scale alike.

## Two Paths In

You can access Optimystic through either a **native TypeScript API** or through **SQL via Quereus**. The same underlying collections back both — a Quereus table is a `Tree` with a schema-aware encoding layer.

| | Native API | SQL via Quereus |
|---|---|---|
| Packages | `@optimystic/db-core` + `@optimystic/db-p2p` | add `@optimystic/quereus-plugin-optimystic` |
| Schema | Application-defined per collection | Declared with `create table ... using optimystic(...)` |
| Mutations | `collection.act(...)`, `tree.replace(...)` | `insert` / `update` / `delete` |
| Reads | `tree.range(...)`, `diary.select()` | `select` with optimized primary-key lookup and range scan |
| Multi-collection (atomic-intent) | `TransactionSession` + `ActionsEngine` | `begin` / `commit` / `rollback` |
| Good fit when | Custom data structures, per-collection conflict policies, mobile footprint | Table-shaped data, declarative constraints, SQL tooling |

## Running a Node

Every application needs at least one Optimystic peer. Roles are orthogonal — a single node may combine them:

* **Solo / offline.** No bootstrap peers, no listen addresses. Common for mobile first launch, unit tests, and local development.
* **Dial-only.** Dials bootstrap peers but does not accept inbound connections.
* **Client (holds no blocks).** Reads and writes through the network's serving machines, but stores no blocks for others and takes no part in agreeing on writes, so a sleeping phone or a browser tab is never on the path of another machine's write. Built with `servesBlocks: false`; see below.
* **Full peer.** Participates in transaction routing, consensus, and (if configured) storage.
* **Public gateway** or **bootstrap node.** Provides a stable public address for mobile and NAT'd clients.

Minimal setup:

```typescript
import { createLibp2pNode } from '@optimystic/db-p2p';

const node = await createLibp2pNode({
  networkName: 'myapp',
  bootstrapNodes: ['/dns4/relay.example.com/tcp/443/wss/p2p/12D3...'],
  clusterSize: 10,
  arachnode: { enableRingZulu: true },
});
```

A **solo** configuration — zero bootstrap, zero listen — is a valid first-launch shape; `CoordinatorRepo` short-circuits cluster consensus when `clusterSize ≤ 1`:

```typescript
import { webSockets } from '@libp2p/websockets';

const solo = await createLibp2pNode({
  networkName: 'myapp',
  bootstrapNodes: [],
  listenAddrs: [],
  transports: [webSockets()],
  clusterSize: 1,
});
```

A **client** sets `servesBlocks: false`. It registers none of the storage protocols, so every other node leaves it out of the groups that store and agree on blocks, and `createLibp2pNode` returns an `OptimysticClientNode`, which has no `storageRepo` or `coordinatedRepo`. A client cannot found a network alone: with no serving machine reachable, a write or a collection open fails, retryably, with `FindCoordinatorError`. What it builds, what it costs and its limits are in [internals.md §Client nodes](internals.md#client-nodes).

```typescript
const client = await createLibp2pNode({
  networkName: 'myapp',
  bootstrapNodes: ['/dns4/relay.example.com/tcp/443/wss/p2p/12D3...'],
  servesBlocks: false,
});
```

The node transitions out of solo mode automatically once FRET discovers peers. A node given `bootstrapNodes` is the opposite case: it dials them the moment it starts, and until each has answered once it will not create a collection it cannot find, failing with a retryable `BlockUnavailableError` (`'cohort-unreachable'`) rather than founding a second copy of one another machine holds. See [db-p2p §Joining through bootstrap peers](../packages/db-p2p/readme.md#joining-through-bootstrap-peers). For interactive development, the [`reference-peer`](../packages/reference-peer) CLI (`optimystic-peer`) offers REPL, service, and mesh-orchestrator modes.

Browsers and React Native clients cannot dial raw TCP, so a public bootstrap intended for them must listen on a WebSocket. Pass `wsPort` to `createLibp2pNode` (or `--ws-port` on the CLI) to add a `/ws` listen alongside (or instead of, with `disableTcp` / `--no-tcp`) the TCP listener; in production this is typically fronted by a TLS-terminating proxy and reached by clients as `/dns4/<host>/tcp/443/wss/p2p/<id>`. See the reference-peer [Browser Bootstrap recipe](../packages/reference-peer/README.md#browser-bootstrap-websocket--wss) for a full Caddy snippet. A node fronted that way binds one address and is reachable at another, so it must also *advertise* the reachable one: pass `announceAddrs: ['/dns4/<host>/tcp/443/wss']` (CLI: `--announce-addr`) to advertise it instead of the bound addresses, or `appendAnnounceAddrs` (CLI: `--append-announce-addr`) to advertise it alongside them. Both are repeatable on the CLI.

## Native API

### Wire up a transactor

A `NetworkTransactor` is the bridge between collections and the network:

```typescript
import { NetworkTransactor } from '@optimystic/db-core';
import { RepoClient } from '@optimystic/db-p2p';

const transactor = new NetworkTransactor({
  timeoutMs: node.linkDeadlines.transactionTimeoutMs, // all four derived from the node's `linkRoundTripMs`
  abortOrCancelTimeoutMs: Math.max(5_000, node.linkDeadlines.dialTimeoutMs),
  dialTimeoutMs: node.linkDeadlines.dialTimeoutMs,
  retryBackoffBaseMs: node.linkDeadlines.retryBackoffBaseMs, // 0 (no wait before a retry) when undeclared
  keyNetwork: node.keyNetwork,   // the instance createLibp2pNode already built with this
                                 // node's cluster size and network scoping
  getRepo: peerId => peerId.equals(node.peerId)
    ? node.coordinatedRepo       // this node: its own repo, no network hop
    : RepoClient.create(peerId, node.keyNetwork, `/optimystic/${networkName}`),
  localPeerId: node.peerId,      // which peer `getRepo` serves locally
});
```

A node is responsible for a block only when it is among the block's nearest `clusterSize` serving peers, so a writer on a network wider than that sends some writes to other machines. `localPeerId` keeps the rest local: when several responsible peers could coordinate a write equally well, the transactor picks its own node. Omit it for a transactor with no co-located repo.

For tests, `TestTransactor` from `@optimystic/db-core/test` runs everything in-process with no network.

### Open a collection

`Tree` gives indexed key/value access with range scans; `Diary` is append-only. The header block's ID *is* the collection name, so every peer in the network resolves to the same collection without coordination. (Name-derivation, not content addressing — a block ID is never a hash of block contents.)

Both offer two entry points:

- `createOrOpen` attaches to an existing collection, or stages a fresh empty one when nothing has ever been committed under that name. Nothing reaches storage until the first sync. Use it for first writes and bootstrap paths.
- `open` attaches to an existing collection only, resolving to `undefined` when nothing has ever been committed under that name. Use it wherever reading — not creating — is what you meant, so an unreachable collection can't read back as an empty one.

```typescript
import { Tree, Diary } from '@optimystic/db-core';

const users = await Tree.createOrOpen<string, User>(
  transactor,
  'users',
  user => user.id,
  (a, b) => a.localeCompare(b)
);

const events = await Diary.createOrOpen<Event>(transactor, 'events');
```

### Apply actions locally

Actions are the unit of intent. Collection methods (`replace`, `append`, `act`) execute them immediately against a local `Tracker` — subsequent reads see the change before anything has been sent over the network.

```typescript
await users.replace([
  ['u1', { id: 'u1', name: 'Alice' }],
  ['u2', { id: 'u2', name: 'Bob' }],
]);

await events.append({ type: 'user_created', userId: 'u1' });
```

### Read

Data-structure APIs work against the combined view (cached blocks + local pending actions). A pure reader opens the collection rather than creating it, so a name that was never written to reports as absent instead of as empty:

```typescript
const usersView = await Tree.open<string, User>(
  transactor,
  'users',
  user => user.id,
  (a, b) => a.localeCompare(b)
);
if (!usersView) {
  throw new Error('no such collection: users');
}

for await (const path of usersView.range({ from: 'u1', to: 'u9' })) {
  const entry = usersView.at(path);
  render(entry);
}

for await (const event of events.select()) {
  process(event);
}
```

Reads are captured as `ReadDependency` records (`blockId`, `revision`) and verified at commit — this is what makes concurrent modifications safe without locks.

### Sync

Local changes are not visible to other peers until they sync. `Tree.sync()` (and `Collection.updateAndSync()` beneath it) drives the PEND → COMMIT loop, reconciles with any transactions that landed in the meantime, and replays local actions on top if needed.

```typescript
await users.sync();
```

#### Was it really saved?

A sync resolves to a `WriteDurability` (`packages/db-core/src/network/struct.ts`) saying who holds what it just committed: `full` when every machine in the block's cohort confirmed, `majority` when a strict majority did, `local` when this machine is the whole cohort, and `unrouted` when the cohort never resolved at all. That is what lets an app show a change as *pending* rather than saved.

```typescript
import { isFullyDurable } from '@optimystic/db-core';

const durability = await users.sync();
if (durability && !isFullyDurable(durability)) {
  // Only some machines hold this yet — show the row as pending.
}
```

Always test it with `isFullyDurable` (`packages/db-core/src/network/durability.ts`) rather than comparing `quorum` yourself: an action whose cohort reported `full` can still have abandoned blocks (listed in `WriteDurability.torn`), and only `isFullyDurable` accounts for both. A result of `undefined` means nothing was written — there was nothing staged, so there is no durability to report, and it is never a failure. `Tree.replace`, `Tree.sync` and `Diary.append` forward the same value without interpreting it.

A commit spanning several collections (`TransactionSession`, below) reports the same thing per collection, plus one `overall` class that is the weakest of them:

```typescript
const result = await session.commit();
const overall = result.durability?.overall;
if (result.durability && (overall === undefined || !isFullyDurable(overall))) {
  // Saved, but not yet by every machine — show the change as pending.
}
```

`result.durability.collections` names each collection the commit wrote, with its own class. An absent `overall` on a present `durability` means the commit is saved but who holds some collection is unknown, so show it as pending; an absent `durability` means nothing was written.

The full sync lifecycle — block mirroring, when to sync, replay on rejection — is documented in [transactions.md](transactions.md#client-synchronization).

### Handle conflicts

When PEND or COMMIT is rejected (stale read, concurrent write), the client re-syncs and replays. By default every local action is kept and replayed over the winning state, and a tree's guards re-make its uniqueness and lost-update decisions on that replay. A custom collection can instead declare which of its actions are **convergent** — safe to merge with other machines' concurrent writes — and how one is rebased, with `merge`:

```typescript
import { Collection } from '@optimystic/db-core';

const counter = await Collection.createOrOpen(transactor, 'counter', {
  modules: {
    increment: async (action, store) => {
      /* mutate the counter block */
    },
  },
  merge: {
    laneOf: () => 'convergent',   // an increment merges with concurrent increments
    filterConflict: (local, remote) => {
      // Sum concurrent increments instead of replaying the local one as-is
      const remoteSum = remote.reduce((n, r) => n + r.data.value, 0);
      return { ...local, data: { ...local.data, value: local.data.value + remoteSum } };
    },
  },
});
```

Every write carries the resulting lane (`serializable` or `convergent`) on its log entry, its transaction and its pend; nothing admits a write by it yet.

See [`collections.md`](../packages/db-core/docs/collections.md) for the full `CollectionInitOptions` shape.

## Transactions Across Collections

Single-collection mutations commit via `collection.updateAndSync()`. Atomic changes spanning multiple collections — a row in a main table plus two secondary indexes, or an event log update plus a counter — go through a `TransactionSession`.

The session opens against a `TransactionCoordinator` with a chosen execution engine:

```typescript
import {
  TransactionCoordinator,
  TransactionSession,
  ActionsEngine,
} from '@optimystic/db-core';

const coordinator = new TransactionCoordinator(transactor, collectionsById);
const engine = new ActionsEngine(); // engines are pure translators — no coordinator needed
const session = await TransactionSession.create(coordinator, engine);

// Apply actions through the engine — each batch updates its collection's local snapshot
await session.execute('', actionsForTable);
await session.execute('', actionsForIndex1);
await session.execute('', actionsForIndex2);

// One commit round — GATHER + PEND + COMMIT across all affected collections (atomic in intent)
await session.commit();
```

Two engines ship today:

- **`ActionsEngine`** — takes JSON actions directly. Used by native callers and tests.
- **`QuereusEngine`** — accepts SQL statements; used by the Quereus plugin.

On commit, the coordinator identifies the log-tail cluster for every collection touched and drives one consensus round across them all. Normally every collection advances; a rare permanent partial landing is reported (`committedCollections` / `failedCollections`) for reconciliation rather than silently claimed — the guarantee is atomicity of intent with eventual, reported visibility, not literal all-or-nothing. Full protocol: [transactions.md](transactions.md); formal statement: [correctness.md](correctness.md) Theorem 3.

## SQL via Quereus

Register the plugin against a Quereus database, then declare tables backed by Optimystic:

```typescript
import { Database } from '@quereus/quereus';
import { register } from '@optimystic/quereus-plugin-optimystic';

const db = new Database();
register(db);

await db.exec(`
  create table users (
    id text primary key,
    name text not null,
    email text null
  ) using optimystic('tree://myapp/users', transactor='network', keyNetwork='libp2p');
`);

await db.exec("insert into users values ('u1', 'Alice', 'alice@example.com')");
const rows = await db.all("select * from users where id = 'u1'");
```

Transaction semantics map directly:

```sql
begin;
update users set email = 'alice@work.com' where id = 'u1';
select StampId();  -- stable identifier for this transaction
commit;            -- syncs all touched collections under one intent (partial landings reported, not silent)
```

Quereus is a distinct SQL engine — columns default to `not null`, tables are always virtual, temporal and JSON are native types, and there are no triggers. See the [plugin README](../packages/quereus-plugin-optimystic/README.md) and Quereus's [SQL Reference §11](https://github.com/nicktobey/quereus/blob/main/docs/sql.md) for the full contrast with SQLite.

For cryptographic UDFs (`digest`, `sign`, `verify`, `hash_mod`, `random_bytes`), register [`@optimystic/quereus-plugin-crypto`](../packages/quereus-plugin-crypto) alongside.

## Custom Collections

Build on `Collection` when `Tree` and `Diary` don't fit the access pattern. A custom collection defines:

- **Action types** specific to the domain
- **Action handlers** in `modules` that mutate blocks through the provided `BlockStore`
- A **`merge`** declaration naming which actions are convergent and how one is rebased over concurrent updates
- Optionally, composed data structures (chains, B-trees) via `BlockStore`

Counters, append-only queues with metadata, specialized indexes, and CRDT-style mergers all fit here. See [`collections.md`](../packages/db-core/docs/collections.md) for the API, [`btree.md`](../packages/db-core/docs/btree.md) and [`chains.md`](../packages/db-core/docs/chains.md) for the primitives.

## Deployment Sizes

A cohort may be any size, and one or two machines are supported topologies — not development-only
shapes. The expected growth path is a single phone, then a second machine added as a backup (a cloud
pod, a desktop, a box in the basement), then joining other members' groups of whatever size they are.
See [architecture.md](architecture.md#supported-deployment-sizes--one-machine-and-two-are-ordinary-not-degenerate).

**What that costs you today, in one setting.** Block repair asks two independent peers to agree
before it trusts a copy, and it takes the number of peers a cohort *ought* to have from configuration
rather than from what the node can currently see — deliberately, because the observed view comes from
unauthenticated routing and an attacker who can shrink it must not be able to talk the safety floor
down. Undeclared, that number defaults to the replication factor (10), so **a two-machine deployment
that declares nothing can never satisfy its own repair check for proof-less data**: it transacts and
votes fine, and data whose claims carry verified commit proofs still repairs, but its members cannot
repair proof-less blocks off each other — each such attempt logs `cluster-fetch:no-quorum` (rate-
limited to one attempt per read-repair window, since the decline is provably permanent), and the
permanence is named once per block as `cluster-fetch:repair-deadlock`.

```ts
// A two-machine cohort: declare the size so the corroboration floor relaxes to one.
// Moves ONLY the repair yardstick; does NOT lower the replication factor, and does NOT
// raise the membership admission gate's low-confidence write floor.
createLibp2pNode({ /* … */ clusterPolicy: { repairCorroborationClusterSize: 2 } })
```

`clusterPolicy.assumedClusterSize: 2` has the same effect on repair *and* moves the admission gate's
write floor with it; an honest `clusterSize: 2` has the same effect on repair and lowers the
replication factor. Prefer `repairCorroborationClusterSize` unless you mean one of those side effects.
One machine on its own needs nothing — it has no cohort to consult. Three or more needs nothing
either; the default floor is already satisfiable.

Two log lines tell you which situation you are in without reading code: `repair-fault-tolerance`
(once per node construction, whenever the cohort size is undeclared or resolves to three or fewer)
and `cluster-fetch:repair-deadlock` (once per block, when a decline is provably permanent, with a
`reason` naming which shape). [transactions.md](transactions.md) has the full rule and
[internals.md](internals.md) the size table.

**Who declares it, and which field.** Requiring an explicit setting looks like a poor fit for a
machine that joins because a *user* tapped "add a backup" rather than because an operator configured a
deployment — but the setting need not come from a person. The application that offers "add a backup"
performed the enrollment, so it knows the machine count from its own authenticated membership records:
derive `clusterPolicy.repairCorroborationClusterSize` from those and pass it at node construction, and
no end user ever sees the number. Derive it from the machines that **serve the network in question**,
though, not from the whole membership roll — a host running several networks over one roll, each served
by a subset, makes that network's blocks unrepairable by declaring the roll, and should declare nothing
rather than over-declare (settled by ticket `small-cohort-arming-rule`; see
[cluster.md](../packages/db-p2p/docs/cluster.md) for the recommendation's caveats).

Feed the machine count to *that* field rather than to `clusterPolicy.assumedClusterSize`. Both raise
the repair corroboration floor's yardstick, but `assumedClusterSize` also raises the membership
admission gate's low-confidence write floor — a node with no confident network-size estimate then
demands `ceil(0.75 × the declared size)` declared peers and refuses writes below that, which can turn
an honest count into refused writes. Raising the repair yardstick alone is a pure tightening: the
worst outcome is a block that stays unrepaired, which is degraded rather than dead. An undeclared
two-machine deployment is also no longer noisy while it waits for that: certified claims repair at
any size, and a repair the cohort provably cannot satisfy now arms the lazy read-repair window —
one consult per window instead of one per read — while still logging the deadlock once per episode.

**Applying a new count: rebuild the node.** Both size yardsticks are read once, when the node is
built, and there is no API for changing either while it runs. A group that gains or loses a machine
applies the new number the next time its node is constructed — on restart, or on wake from
hibernation, which host applications already do routinely. This is the design, not a missing feature:
a construction-time argument is the thing that keeps the number reachable only by the host process
that built the node, acting on its own authenticated membership records, and never by anything on the
network.

A rebuild is cheap and safe. Every block, every stored commit proof and every executed-transaction
marker survives it, as does in-flight transaction state for hosts that wired a transaction state
store (hosts that did not already lose in-flight transactions on any crash). What resets — the
read-repair freshness window, recorded doubt about peers running ahead, and the responsibility caches
— all resets in the cautious direction: the first read of each held block after a rebuild consults the
cohort again, so doubt is rediscovered rather than lost. From other peers' side, a pend this node was
coordinating is abandoned; refused pends drop immediately and live ones age out on the staleness
window, so a departed coordinator never wedges a block. And since the direction that matters is
raise-only, a group waiting for its next rebuild is running at exactly the value it runs at today.

## Deployment Targets

**Server / desktop (Node.js):** use `@optimystic/db-p2p-storage-fs` for disk persistence. A public-reachable node serves as a bootstrap or gateway by listening on a TCP or WebSocket port.

**Mobile (React Native):** use `@optimystic/db-p2p/rn` and `@optimystic/db-p2p-storage-rn` for LevelDB-backed persistence on iOS and Android — including a `loadOrCreateRNPeerKey` helper for a stable, restart-surviving libp2p identity. Storage uses `@optimystic/rn-leveldb` 3.12 or later (peer dependency), which the host app pins. The same native binding is shared with `@quereus/plugin-react-native-leveldb` (from 6.4.0), so apps embedding both Optimystic and Quereus install one module. Hermes needs polyfills (`crypto`, `structuredClone`, `Promise.withResolvers`, `EventTarget`, …) and Metro aliases for Node built-ins (`os`, `crypto`, `stream`, `buffer`); the [db-p2p README](../packages/db-p2p/readme.md#react-native) has the full checklist. First-launch mobile apps typically start in solo mode and attach on first connectivity.

**Mobile (NativeScript):** use `@optimystic/db-p2p/rn` (the Node-free entrypoint) and `@optimystic/db-p2p-storage-ns` for SQLite-backed persistence on iOS and Android — including a `loadOrCreateNSPeerKey` helper for a stable, restart-surviving libp2p identity. Storage uses `@nativescript-community/sqlite` `^4.1.0` (peer dependency), which the host app pins. As with React Native, use WebSockets and circuit-relay transports; NativeScript apps cannot accept inbound TCP and usually reach the network through a public gateway.

**Browser:** use `@optimystic/db-p2p/rn` (the Node-free entrypoint, which works for browsers as well as React Native) and `@optimystic/db-p2p-storage-web` for IndexedDB-backed persistence — including a `loadOrCreateBrowserPeerKey` helper for a stable, reload-surviving libp2p identity. Use WebSockets and circuit-relay transports; browsers cannot accept inbound connections and usually reach the network through a public gateway.

**Relay restarts (mobile and browser).** A node given `<relay>/p2p-circuit` as a listen address keeps its reservation on that relay itself: it re-reserves after the relay restarts, after the connection to the relay drops, and across libp2p's routine renewal of the slot, retrying on a backoff capped at 30 s so a lone phone is reachable again within about that long of its relay coming back (`superviseRelayReservation` in `packages/db-p2p/src/network/relay-reservation.ts`). A relay can also forget a reservation while the connection to it stays open, which the node cannot see, so the node re-sends its reservation request every 5 minutes by default (`relayReservation.renewMs` on the node options): such a relay holds the slot again within that interval, and the node's circuit address stays advertised throughout. Startup still fails if the relay cannot be reserved at all. A host that listens on a bare `/p2p-circuit` itself owns that reservation and is left alone, which is how Sereus runs. One side effect to know about: a node supervised this way also runs libp2p's relay discovery, so if it is directly connected to a second relay server, that server may take the slot first and the node is then reachable through it rather than through the relay it was given. See [architecture.md](architecture.md#supported-deployment-sizes--one-machine-and-two-are-ordinary-not-degenerate).

**Test harness:** `TestTransactor` runs everything in-process with no network. Two wrappers around it (all from `@optimystic/db-core/test`) drive concurrency failures deterministically: `FlakyCommitTransactor` forces a bounded number of commit-phase losses, and `CompetingWriterTransactor` runs a *real* second writer to a durable commit in the middle of a transaction, so the loser takes a genuine optimistic-concurrency loss and has to rebase. Both extend `DelegatingTransactor`, which forwards the rest of the transactor surface — extend it rather than hand-rolling a wrapper, or optional members like `queryClusterNominees` get silently dropped and the wrapped test quietly stops exercising the path it names. For multi-node integration tests, the `MeshHarness` under `packages/db-p2p/src/testing` spins up a configurable in-memory mesh. It places blocks by the same ring rule production uses (pinned by `packages/db-p2p/test/mesh-harness-cohort-parity.spec.ts`), so with `responsibilityK` below the node count a node's coordinator refuses writes for blocks it is not responsible for; `responsibleNodes` and `nodeWithBlocksInCohort` choose nodes and blocks without assuming an index.

## Operational Basics

**Debug logging** is controlled via the `DEBUG` environment variable on Node, or by calling `enableOptimysticLogging` from `@optimystic/db-core` on runtimes that have no environment variables, React Native included ([debugging.md §Turning logging on](debugging.md#turning-logging-on) explains both; the rest of that file has the full namespace list):

```bash
DEBUG='optimystic:*'                            node app.js  # everything
DEBUG='optimystic:db-core:network-transactor'   node app.js  # client-side transactions
DEBUG='optimystic:db-p2p:cluster*'              node app.js  # consensus
DEBUG='optimystic:quereus-plugin:*'             node app.js  # which collections each SQL write carried
```

A table with a secondary index is stored as several collections (the table tree plus one tree per
index), and the `optimystic:quereus-plugin` namespace is what says whether a given write actually
carried all of them — see [debugging.md](debugging.md#which-collections-did-a-write-carry).

`OPTIMYSTIC_VERBOSE=1` enables batch and peer tracing. Correlation IDs (`trxId`, `actionId`, `messageHash`) tie log entries to specific transactions.

**Development flow.** Start with a solo node + `TestTransactor`, validate the data-structure choices and action handlers, then swap in `NetworkTransactor` and bootstrap peers. The `reference-peer` CLI and `MeshHarness` help exercise multi-node scenarios before real deployment.

## Write Throughput and Collection Sharding

### Per-collection throughput ceiling

Every write to a collection is ordered by a single **log-tail cluster** — the K peers responsible for the tail block of that collection's transaction log. Each write must clear a super-majority promise+commit round before it completes (the `resolveRace` path in `race-resolution.ts`). That consensus round is the hard throughput ceiling: roughly one completed write per super-majority round-trip, regardless of how many clients are writing.

This is a CP design choice — strong linearizability per collection, with a structural cap on write rate. There is no way to raise the ceiling for a single collection. The only relief is to spread writes across more collections, each with its own log-tail cluster.

### Recognizing a hot collection

A collection is hot when its log-tail cluster becomes the bottleneck:

- **OCC retry rate climbs.** Conflict-losers from the consensus race are logged under `DEBUG='optimystic:db-p2p:cluster*'` with key `cluster-member:consensus-pend-diverged`. A rising count here means writes are stacking up waiting for the cluster.
- **PEND/COMMIT latency grows on one collection while others are unaffected.** Cross-collection isolation means a slow collection does not drag others; asymmetric latency is the tell.
- **Large transactions lose to small ones.** Under OCC priority ordering, larger transactions are more likely to be the conflict-loser. Priority aging and structural read exclusion (both implemented) reduce starvation but do not remove the ceiling — they improve fairness within the collection, not throughput.

### How to shard

Partition the logical key-space across N collections, each keyed by a stable attribute of the data:

```typescript
// 8 shards keyed by a stable hash of userId (works for any string id)
const SHARDS = 8;
const shard = (userId: string) => {
  let h = 0;
  for (const c of userId) h = (h * 31 + c.charCodeAt(0)) | 0;
  return `messages-${((h % SHARDS) + SHARDS) % SHARDS}`;
};
const collection = await Tree.createOrOpen(transactor, shard(userId), ...);
```

Each sub-collection has its own log-tail cluster, so write throughput scales with the number of shards. The partitioning key should distribute writes evenly — hash the whole key rather than slicing a suffix (a suffix skews if ids share a common tail, and a hex parse of a non-hex id collapses every write into one shard). Avoid time-based shards for near-real-time hot writes, because all writes land in one bucket until it rotates.

### Tradeoff: cross-shard atomicity

A write that must touch two shards requires a multi-collection transaction (`TransactionSession` with `ActionsEngine` or `QuereusEngine`). The guarantee is atomicity-of-intent with eventual, reported visibility — not literal all-or-nothing. A permanent partial landing is reported via `committedCollections` / `failedCollections` for reconciliation. See [transactions.md](transactions.md) and [correctness.md](correctness.md) Theorem 3 for the formal statement.

Design writes to be shard-local wherever possible. Cross-shard operations are safe but carry the GATHER overhead and reintroduce the cross-collection partial-landing possibility. Shard boundaries should align with the natural ownership or access units in the domain (user, tenant, time bucket) so that most operations touch a single shard.

### OCC starvation interaction

A hot collection is precisely where large transactions lose to small ones under OCC priority ordering. Priority aging and structural read exclusion (already implemented) reduce starvation but do not remove the throughput ceiling. Use both together: sharding addresses the ceiling; the starvation mitigations address fairness within a shard.

### Long-term fix

The HLC (hybrid logical clock) redesign in [crdt-sync.md](crdt-sync.md) removes the single-cluster ordering bottleneck by replacing consensus-based sequencing with deterministic replay over an HLC-ordered log. It is unimplemented. Sharding is the current production relief until that migration lands.

## See Also

* [architecture.md](architecture.md) — subsystem map and mental model
* [transactions.md](transactions.md) — transaction protocol and multi-collection spec
* [repository.md](repository.md) — block repository operations
* [right-is-right.md](right-is-right.md) — dispute escalation and reputation
* [arachnode.md](arachnode.md) — storage ring architecture
* [correctness.md](correctness.md) — formal safety and liveness properties
* [internals.md](internals.md) — invariants, mutation contracts, pitfalls
* [debugging.md](debugging.md) — logging namespaces
* [db-core README](../packages/db-core/README.md) · [db-p2p README](../packages/db-p2p/readme.md) · [quereus-plugin-optimystic README](../packages/quereus-plugin-optimystic/README.md)
