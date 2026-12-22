# Optimystic Technical Architecture

Optimystic is a distributed database for peer-to-peer networks. It provides ACID transactions over versioned, replicated block storage with strong consistency guarantees, Byzantine fault tolerance, and adaptive topology management — all without centralized coordination.

Optimystic is a **substrate**, not a network: independent parties each build their own network on top of it, rather than everyone joining one particular well-known network the way a public blockchain is built around its own chain. A network built on Optimystic may be tiny and private (one family's devices) or large and public (a shared registry, a voting system) — the same protocol applies unchanged at whatever scale a deployer chooses. See *Supported deployment sizes* below for the size floor and *Byzantine Fault Tolerance* / the Arachnode ring hierarchy for how the same topology scales up.

This document is the top-level architectural map. It explains the layers, names the parts, and points to the deep-dive docs for each subsystem.

## Design Principles

* **ACID over distributed, versioned block storage.** Related blocks live on independent peers — placement follows each block's ID, not its logical relationships — and transactions span blocks and collections.
* **Log-first ordering.** A transaction's position in the log is decided by a collection's *log-tail cluster*; propagation to other blocks follows.
* **Optimistic concurrency.** Reads are captured as revision dependencies; validators re-check them at commit. Conflicts trigger replay, not blocking locks.
* **Pluggable execution engines.** The transaction payload is engine-specific — SQL statements for Quereus, JSON actions for the built-in ActionsEngine — and every cluster member re-executes deterministically to validate.
* **Byzantine resilience.** Cluster consensus uses Ed25519 signatures; validity disagreements escalate through a widening audience until consensus emerges; misbehaving peers are demoted or ejected via a reputation subsystem.
* **Self-healing topology.** Peer discovery, block replication, and capacity rebalancing react to churn automatically through FRET and the Arachnode ring hierarchy.
* **Cross-platform.** Node.js, browsers, and React Native are first-class. The core is transport-agnostic; libp2p and storage backends plug in at the edges.

## Package Layering

The monorepo is layered from abstract to concrete, with optional front-ends on top:

```
┌──────────────────────────────────────────────────────────────────┐
│ Applications                                                     │
│   demo · reference-peer · user apps                              │
├──────────────────────────────────────────────────────────────────┤
│ SQL / Query Front-End (optional)                                 │
│   quereus-plugin-optimystic · quereus-plugin-crypto              │
├──────────────────────────────────────────────────────────────────┤
│ Core Abstractions                                                │
│   db-core — Blocks, Chains, BTrees, Logs, Collections,           │
│            Trackers, TransactionCoordinator, NetworkTransactor   │
├──────────────────────────────────────────────────────────────────┤
│ P2P Implementation                                               │
│   db-p2p — libp2p wiring, cluster 2PC, dispute protocol,         │
│           rebalance/spread-on-churn, Arachnode adapter           │
├──────────────────────────────────────────────────────────────────┤
│ Storage Adapters                                                 │
│   db-p2p-storage-fs (Node fs) · db-p2p-storage-rn (LevelDB)      │
│   db-p2p-storage-web (IndexedDB) · db-p2p-storage-ns (SQLite)    │
├──────────────────────────────────────────────────────────────────┤
│ Network Substrate                                                │
│   libp2p + FRET DHT                                              │
└──────────────────────────────────────────────────────────────────┘
```

| Package | Role |
|---------|------|
| [`@optimystic/db-core`](../packages/db-core/README.md) | Interfaces, data structures, transaction coordination — no network or disk assumptions |
| [`@optimystic/db-p2p`](../packages/db-p2p/readme.md) | Concrete libp2p node, cluster consensus, dispute protocol, Arachnode ring discovery |
| `@optimystic/db-p2p-storage-fs` | Filesystem persistence (Node.js) |
| `@optimystic/db-p2p-storage-ns` | NativeScript persistence via SQLite |
| `@optimystic/db-p2p-storage-rn` | React Native persistence via LevelDB (`@optimystic/rn-leveldb`) |
| `@optimystic/db-p2p-storage-web` | Browser persistence via IndexedDB |
| [`@optimystic/quereus-plugin-optimystic`](../packages/quereus-plugin-optimystic/README.md) | Virtual-table module binding SQL tables to Optimystic tree collections; `StampId()` UDF; `QuereusEngine` validator |
| `@optimystic/quereus-plugin-crypto` | SQL UDFs for `digest`, `sign`, `verify`, `hash_mod`, `random_bytes` |
| `@optimystic/reference-peer` | Interactive/batch/service CLI (`optimystic-peer`) for development, testing, and meshed experimentation |
| `@optimystic/demo` | Minimal Tree+Diary sample against `TestTransactor` |

`db-p2p` also exports an `@optimystic/db-p2p/rn` subpath that omits the Node-only TCP transport for Metro/Hermes compatibility.

The **cohort-topic substrate** (and its reactivity / matchmaking applications) deliberately *spans* both layers rather than living in one. The pure logic — wire formats, tier addressing, registration/willingness/promotion state machines, gossip-merge and walk *decisions* — lives in `db-core` (`packages/db-core/src/cohort-topic`) behind transport **ports** (`ITopicRouter`, `ICohortGossipTransport`, `IMembershipSource`, `ISizeEstimator`, `IRingHash`) and depends only on a hash function and byte-array peer IDs, so **db-core stays network-free**. The concrete FRET + libp2p implementations of those ports live in `db-p2p` (`packages/db-p2p/src/cohort-topic`). A test guard (`packages/db-core/test/no-fret-import.spec.ts`) enforces that `db-core/src/**` never imports `p2p-fret` or `libp2p`.

## Core Concepts

| Term | Meaning |
|------|---------|
| **Block** | Versioned storage unit identified by a stable base64url `BlockId` (random for data blocks, derived from the collection name for header blocks). Its revisions are immutable, but not content-addressed: each revision maps to an `ActionId`, which on the plain `Collection.sync` path is itself random (`randomBytes(16)`, `packages/db-core/src/collection/collection.ts`) — only the coordinator-level `transaction.id` is content-addressed. The `BlockId` itself is not a content hash either, since a block's content changes across revisions. |
| **Operation** | Splice-style mutation on one block: `[entity, index, deleteCount, inserted]`. |
| **Transform** | A set of inserts/updates/deletes applied to a single block. |
| **Action** | A logical mutation scoped to one *collection*, realized as one or more operations. |
| **Transaction** | A logical mutation spanning one or more collections, carrying statements, a read set, and a stamp. |
| **Collection** | A logical grouping of blocks with a header block, a transaction log, and a data structure (Tree, Diary, …). |
| **Cluster** | The *K* peers responsible for a block, chosen deterministically by FRET ring distance from the block ID. |
| **Coordinator** | The peer (or the local process) that orchestrates a transaction round with the cluster. |
| **Log tail / critical block** | The latest block in a collection's transaction log — the rendezvous for ordering and consensus. |
| **Stamp ID** | Hash of the transaction stamp (peer, timestamp, schema hash, engine, TTL); stable from BEGIN to COMMIT. Exposed to SQL via `StampId()`. |
| **Transaction ID** | Hash of stamp ID + statements + read dependencies; the final content-addressed identity, computed at COMMIT. |
| **Read dependency** | `(blockId, revision)` observed during execution; verified at commit for optimistic concurrency. |

## Storage Model

Block storage (see [repository.md](repository.md)) is versioned and reconstructive:

* Each block retains a revision chain: `(actionId, rev, transform, [materialized], conditions)`.
* On read, the storage materializes the requested revision by applying transforms from the nearest materialized ancestor.
* Pending transforms coexist with committed revisions and can be explicitly read, committed, or cancelled.
* Forward transforms are retained for every revision, but full *materialized* copies are pruned to periodic checkpoints (plus each range floor and the tip) incrementally as commits land, so any held revision is reconstructed by replaying transforms from the nearest checkpoint (see [repository.md](repository.md)). Revisions outside the locally-held ranges can be restored from archival storage.

![Block Storage Repository](figures/storage-repo.svg)

## Data Structures

Built on the block layer (see `db-core` [documentation index](../packages/db-core/README.md#documentation)):

* **Chains** — linked blocks used as stacks, queues, or logs (at most 32 entries per block; a log block also rolls over at 1 MiB of entries, so large entries never build a block too large to copy between machines).
* **BTrees** — B+trees with path-based cursors, range queries, and automatic rebalancing.
* **Logs** — SHA-256-hashed transaction logs built on chains; every entry carries the transaction ID, revision, affected blocks, and action payload.
* **Collections** — high-level wrappers combining a data structure with a log:
  * **Tree** — indexed key/value, range scans, batched `replace()`
  * **Diary** — append-only event log
  * **Hashed Tree** *(planned)* — Merkle-style tree with per-node hashes

Each collection's header block ID *is* the collection name, passed through unchanged, so every peer in a network resolves the same collection to the same header block without coordination. This is name-derivation, not content addressing: the ID says nothing about the block's contents.

## Transaction Model

Optimystic transactions are **coordinator-centric**, **log-tail-ordered**, and **multi-collection-capable**. Detailed spec: [transactions.md](transactions.md).

### Identity & snapshot isolation

* A `TransactionStamp` is created at BEGIN with `{peerId, timestamp, schemaHash, engineId, expiration}`; its hash is the **stamp ID** — stable for the transaction's lifetime.
* Actions execute immediately against local trackers, giving snapshot isolation to the initiating process before any network round-trip.
* At COMMIT, the **transaction ID** is computed from stamp ID + statements + reads + HLC + lane and becomes the log-addressable identity.

### Five-phase lifecycle

```
         GATHER           PEND              COMMIT            PROPAGATE         CHECKPOINT
        (only if      (all clusters     (critical log-       (managed by       (managed by
         multi-       receive ops +      tail clusters         clusters)         clusters)
         collection)   full Transaction  achieve consensus)
```

1. **GATHER** *(multi-collection only)* — each affected collection's log-tail cluster nominates consensus participants; the coordinator merges the lists into a temporary **supercluster** for the round.
2. **PEND** — every affected block cluster receives the operations hash and the full `Transaction`. Each cluster member independently re-executes through its engine, validates reads against current revisions, and signs a promise.
3. **COMMIT** — the coordinator drives consensus at each critical log-tail cluster; all must succeed or the transaction aborts.
4. **PROPAGATE** — clusters finalize local block revisions.
5. **CHECKPOINT** — each collection's log appends a checkpoint entry referencing the transaction CID.

![Transaction flow](figures/transaction-flow.png)

### Pluggable engines

The `ITransactionEngine` interface turns statements into actions and validates re-execution. Two engines ship today:

* **ActionsEngine** — native JSON actions; used by the built-in collections and the test harness.
* **QuereusEngine** — SQL statements executed through [Quereus](https://github.com/nicktobey/quereus); validators re-parse and replay the SQL against the same schema.

Determinism is a hard requirement: non-deterministic SQL (`RANDOM`, `now()`) is rejected at schema time so that every validator produces the same block operations.

### Conflict resolution

If PEND detects stale reads or a conflicting concurrent transaction, the coordinator abandons pending work, pulls the winning actions, replays the client's own actions atop the new state, and retries. A collection declares, with `merge`, which of its actions are convergent and how such an action is rebased over concurrent updates; every write carries the resulting lane, `serializable` or `convergent` (see [`Collection`](../packages/db-core/docs/collections.md)).

## Network & Consensus Layer

`db-p2p` realizes the abstractions over libp2p and FRET (Flexible Routing Efficient Transport — a Kademlia-style DHT). Full detail in [db-p2p README](../packages/db-p2p/readme.md).

### Three-protocol split

| Protocol | Who uses it | Purpose |
|----------|-------------|---------|
| `/{prefix}/repo/1.0.0` | External client ↔ coordinator node | Client-facing `IRepo` operations (`get`, `pend`, `commit`, `cancel`). |
| `/{prefix}/cluster/1.0.0` | Coordinator ↔ cluster peers | Cluster-record exchange for 2-phase commit. |
| `/{prefix}/dispute/1.0.0` | Dissenting member ↔ enlistees | Validity dispute escalation (opt-in, see below). |

`{prefix}` is `/optimystic/<network>` for a node built by `createLibp2pNode` — the full id inventory
and the conventions behind it are in `packages/db-p2p/docs/repo.md` § Protocol id conventions.

These protocols are open to any peer that can connect. An embedder whose database is private can
supply `createLibp2pNode({ authorizeInboundStream })` — one optional, fail-closed predicate consulted
once per inbound stream on the `repo`, `cluster`, `sync` and `block-transfer` protocols, before any
decoding or execution. See [internals](internals.md) § Inbound Stream Authorization. That gates
who may send to this node; who this node chooses to hold and coordinate its writes is gated
separately, by `createLibp2pNode({ isNetworkMember })` — see
[internals § Network Membership Predicate](internals.md#network-membership-predicate).

```mermaid
graph LR
    Client[Client Process] -->|/db-p2p/repo| Coord[Coordinator Node]
    Coord --> SR1[Local StorageRepo]
    Coord -->|"/{prefix}/cluster"| P1[Cluster Peer 1]
    Coord -->|"/{prefix}/cluster"| P2[Cluster Peer 2]
    Coord -->|"/{prefix}/cluster"| P3[Cluster Peer N]
```

### Two-phase commit inside a cluster

A `ClusterMember` runs the protocol:

1. **Promise** — each member validates the operation, signs the promise hash with its Ed25519 private key, and returns it in the `ClusterRecord`.
2. **Commit** — once a qualifying set of promises has been collected, members sign the commit hash and apply the operation to their local `StorageRepo`.

Every incoming record is verified end-to-end: `validateSignatures()` checks every promise and commit signature against `record.peers[peerId].publicKey`, so a coordinator cannot forge votes. Reputation, equivocation, and dispute mechanisms extend this baseline.

### Proximity verification

`CoordinatorRepo` refuses writes for blocks the local node is not responsible for, and refuses them too when the cohort lookup fails (`pend`, `cancel`, `commit` throw `ResponsibilityRefusalError`, of kind `not-responsible` or `undetermined`). Reads log a warning but still serve best-effort. `RepoService` redirects a misrouted inbound request by the same rule — the node's own key network — before it reaches the repo. A 60-second, 1000-entry LRU caches each check's cohort lookups to keep them cheap. See [internals.md](internals.md#proximity-verification).

### Read dependency validation

Every read of an existing block records a `ReadDependency` — at `TransactorSource.tryGet()` on a miss, and at `CacheSource.tryGet()` on a hit, both feeding one shared collector so a cached read is not silently exempt. At commit, validators ensure no observed block has advanced — preventing write-skew anomalies in optimistic concurrency. Reads of a block that does not exist record nothing, so creating it later does not invalidate the reader.

## Byzantine Fault Tolerance

Two complementary mechanisms keep the network honest.

### Right-is-Right — cascading validity disputes

When cluster peers disagree on transaction *validity* (not merely staleness), the transaction is blocked and disagreeing members deterministically elect a **dissent coordinator** (nearest dissenter to the block ID in FRET distance). The dissent coordinator draws arbitrators from across the whole keyspace to re-execute and vote. If they also split, the next round draws twice as many, up to a fixed number of rounds; the losing side is ejected, and a dispute still split at the cap fails closed. Dissent the commit quorum never saw is challenged after commit and, if upheld, reversed durably. Honest disagreements resolve in one round; coordinated attacks pay a rising cost curve. Full design, scenarios, and current-vs-target state: [right-is-right.md](right-is-right.md).

### Reputation & equivocation

Each node tracks peer behavior through a `PeerReputation` service:

| Reason | Weight |
|--------|--------|
| `Equivocation` (flipped vote for same phase) | 100 — immediate ban |
| `FalseApproval` (approved a tx the wider audience rejected) | 40 |
| `DisputeLost` (rejection overturned) | 30 |

Scores ≥ 20 trigger deprioritization; ≥ 80 trigger banning; penalties decay exponentially. The table describes *other* machines only: a report naming the node's own identifier is logged (with a running count) and never scored, which is what stops a local fault — or a stranger's forged message attributed to this node — from removing it from its own coordinator selection. The table is bounded (`maxPeers`, default 1024), because the names in it come off the wire and a stranger can mint one per message: at the cap a new name displaces the lowest-scoring record that is not banned, a banned record is never evicted (spraying fresh names cannot launder an offender out), and a table holding nothing but bans refuses the new name until a ban decays — see `getOrCreateRecord` in `packages/db-p2p/src/reputation/peer-reputation.ts`. An **EngineHealthMonitor** tracks a node's own dispute losses and, above threshold, suppresses outbound disputes to stop self-harming.

## Topology & Storage Management

### Supported deployment sizes — one machine and two are ordinary, not degenerate

A group of machines sharing responsibility for a block (a *cohort*; in Sereus terms, a user's
*cadre*) may be **any** size, and small sizes are first-class rather than a development convenience:

* **One machine.** Where every group starts — typically a phone. It is the sole holder of everything
  it writes and there is nobody to corroborate with; reads are served from its own copy without a
  cohort consult.
* **Two machines.** The ordinary next step, reached by a *user* action rather than an operator one:
  "add a backup" — a pod in the cloud, or a desktop or Linux box for an advanced user. Alternatively
  a second machine arrives by joining another member's group, which may itself be a single phone.
  Two phones cannot dial each other directly, so that pairing runs over a circuit relay.
* **Three or more.** Groups combine: a group of any size may join up with another member's group of
  any size, and the result is an ordinary larger cohort.

Two consequences worth stating up front, because parts of the codebase were written before this was
settled and are still catching up:

* **Small does not mean local or trusted.** The second machine may be a rented pod, or a stranger's
  phone reached through a relay. A two-machine group spans a real network with real adversaries, and
  its safety properties matter as much as a large deployment's.
* **A group of two has exactly one possible corroborator**, so every rule that asks two independent
  peers to agree degenerates there. What the system does about that is documented under *Corroboration
  floor* in [transactions.md](transactions.md) and, with the full size table, in
  [internals.md](internals.md). The design is settled (ticket `small-cohort-arming-rule`): a
  two-machine group must still **declare** its size (`clusterPolicy.repairCorroborationClusterSize: 2`
  — the field that raises the repair floor without also raising the membership admission gate's
  low-confidence write floor) before its members can repair *proof-less* data off each other, but the
  declaration should come from the host application's own membership records — the application
  performed the enrollment, so it knows the count from authenticated state — rather than from an end
  user. The number is read once, when the node is built, so a group that grows or shrinks applies the
  new count at its next node construction (a restart, or a wake from hibernation) rather than through
  a live reconfiguration call. An undeclared pair already
  transacts, reads quietly (one cohort consult per read-repair window), and self-repairs
  proof-carrying data with zero configuration. See
  [optimystic.md](optimystic.md#deployment-sizes) for what that means operationally and
  [cluster.md](../packages/db-p2p/docs/cluster.md) for the recommendation's caveats, including what
  a group of two does and does not protect against (fabrication is caught; withholding is not).

The ordinary growth path runs end to end over real sockets, in exactly the recommended two-machine
configuration, in `packages/db-p2p/test/small-deployment-lifecycle.integration.spec.ts` (part of
`yarn test:integration`): one machine writes alone and restarts, a second joins as a backup and must
end up holding the first one's data locally, both write, one is away for a while, and both restart.
The two-phone pairing gets the same treatment with every byte between the machines crossing a circuit
relay, in `packages/db-p2p/test/two-phones-over-relay.integration.spec.ts`, which also restarts the relay
itself. A node listening on `<relay>/p2p-circuit` keeps its reservation on that relay itself, re-reserving
after a relay restart, a dropped relay connection, or the routine renewal of the slot, and re-sending the
request every few minutes so a relay that forgot the slot while the connection stayed open holds it again
(`superviseRelayReservation` in `packages/db-p2p/src/network/relay-reservation.ts`).

### Machines that store nothing

A machine in a group need not store anything. One built with `servesBlocks: false` is a **client**: it reads
and writes through the group's storing machines but registers none of the storage protocols, so no machine puts
it in a cohort or picks it to coordinate, and a client that sleeps never holds up another machine's write. It
cannot found a group alone. A group may hold a minority of clients; one that is mostly clients needs FRET to stop
counting them as ring members. What a client builds, what each of its writes costs and its limits are in
[internals.md §Client nodes](internals.md#client-nodes).

### Arachnode — concentric storage rings

Long-term storage is organized into nested DHTs where each outer ring partitions the keyspace on one more bit:

* **Ring Zulu** — the transaction ring; handles all transaction traffic and short-term caching.
* **Ring 0** — innermost; a node here stores the entire keyspace (only feasible on small networks).
* **Ring N** — each outer ring halves the per-node range. Nodes shift outward as they fill, inward when underutilized.

Each node records its target ring via `ringDepth = ceil(-log2(capacity / demand))`. The capacity/demand signals are gossiped via FRET, so ring membership is discovered alongside normal peer exchange. See [arachnode.md](arachnode.md).

### Block restoration

When a node is missing a block or revision, the `RestorationCoordinator`:

1. Hashes the block ID to a keyspace coordinate.
2. Uses FRET's `assembleCohort()` to order candidate peers (connected first, then by distance).
3. Queries Ring Zulu; if no hits, walks inward to finer storage rings.
4. Filters candidates by their advertised partition so restoration targets only responsible peers.

`db-p2p` wraps FRET in an `ArachnodeFretAdapter` that layers ring-aware semantics on top of the pure DHT. Enable via `arachnode: { enableRingZulu: true }` (the default).

### Churn response: Rebalance & Spread-on-Churn

Two `Startable` monitors react to `connection:open` / `connection:close` events (see [internals.md](internals.md#cluster-health-monitors)):

* **RebalanceMonitor** — after topology shifts, scans tracked blocks and emits `gained` / `lost` / `newOwners` / `grown`, throttled to one scan per minute. `grown` is the cohort-*growth* arm: blocks this node keeps whose cohort acquired new co-responsible peers, which the reaction pushes a copy to — the only path that ever gives a second copy to a block written while the deployment was a single machine.
* **SpreadOnChurnMonitor** — when peers leave, middle-ranked peers proactively push replicas outward using `BlockTransferClient.pushBlocks()`. Fan-out is bounded to `2·d` where `d` grows under rapid churn or low cluster health, capped at `clusterSize / 2`.

A third, `UnderReplicationDrain`, reacts to the same connection events but from a different source of truth: the durable under-replication ledger, where a coordinator writes down which cohort members still miss a block it acknowledged below `full`. A write held by fewer than every member — a lone survivor's write, a member that did not confirm — is pushed to the missing members as they become reachable, including after the writer itself restarts, and the node's `storageRepo` fires `onBlockDurabilityReached` when a block finally has every copy, so a host can move a change from "pending" to "saved". So a below-full write now heals itself and reports when it has; see [packages/db-p2p/docs/repo.md §The under-replication drain and the full-replication event](../packages/db-p2p/docs/repo.md#the-under-replication-drain-and-the-full-replication-event).

All three are suppressed during detected network partitions (`PartitionDetector`), and all three send blocks through the one `pushBlockToPeers` loop in `packages/db-p2p/src/cluster/block-transfer-service.ts`.

## Cohort Topics, Reactivity, and Matchmaking

A shared **cohort-topic** substrate ([cohort-topic.md](cohort-topic.md)) is the project's **networked change-notification primitive** — the single mechanism on which reactivity and matchmaking build, replacing the ad-hoc, per-subsystem discovery and fan-out approaches that preceded it. It provides FRET-backed topic trees for any subsystem that needs to find, attach to, or fan out from a named set of peers. Topic trees grow from a single root cohort outward in tiers, sharded by peer-ID prefix; participants walk toward the root from an estimated max tier and only follow explicit promotion redirects outward, giving anti-flood behavior by construction. The layer supplies addressing, willingness-gated admission, TTL-refreshed soft state, cohort threshold signatures, and a tier ladder (T0 essential → T3 luxury) that lets nodes prioritize transaction work over discretionary forwarding.

The cohort-topic substrate itself is now **implemented** — its protocol-agnostic logic (walk, registration, willingness, promotion, gossip, threshold sigs, membership, traffic, anti-flood/anti-DoS, the participant-facing `CohortTopicService`, and the cohort-side `CohortMemberEngine`) lives in `packages/db-core/src/cohort-topic/`, with the FRET/libp2p host in `packages/db-p2p/src/cohort-topic/`; mock-tier end-to-end coverage now lands an in-process multi-node cohort (real Ed25519 keys, mock transport routing the five cohort protocols + FRET `routeAct`/`assembleCohort`) in `packages/db-p2p/test/cohort-topic/live-tier.spec.ts` — a real cohort registers, threshold-signs, gossips, and promotes end-to-end; the real-libp2p (socket) e2e now lands the substrate over real TCP (`substrate-real-libp2p.integration.spec.ts` — real FRET assembly, `/sign` threshold-cert + `/membership` verify, `/cohort-gossip` replication), and the two application transports built on it (reactivity notification delivery and recover, the matchmaking query RPC) run over real sockets in the same spec. The two applications below are still being built out on the substrate: **matchmaking is now implemented at the unit/typecheck level across its full surface** (`packages/db-core/src/matchmaking/`, `packages/db-p2p/src/matchmaking/`) — wire codecs, the stable topic anchor, provider/seeker registration, query/filter evaluation, the hang-out decision engine, the hot-topic multi-cohort sweep + threshold-signed aggregate counts, the seeker-side adversarial-traffic bounds (with reputation cross-check hooks), and the cohesive public module (`MatchmakingProviderSession` / `MatchmakingSeekerSession` + the voting `QuorumDiscovery` binding) — with only its mock-tier e2e still pending; **reactivity is implemented** (`packages/db-core/src/reactivity/`, `packages/db-p2p/src/reactivity/`) and reaches an application through the node's collection watch service (`ReactivityCollectionWatch` in `packages/db-p2p/src/reactivity/collection-watch.ts`), though the Quereus plugin does not use it yet (ticket `quereus-tables-opt-in-to-network-change-notification`) and a notification verifies today only where every machine is in every cohort (blocked ticket `reactivity-notifications-need-the-tail-cohort-to-be-the-topic-cohort`). A **simulator phase validated the design's quantitative claims before the core protocols landed**; see the specs ([cohort-topic.md](cohort-topic.md), [reactivity.md](reactivity.md), [matchmaking.md](matchmaking.md)) and the per-subsystem status table below.

Two applications are designed to run on the substrate:

* **Reactivity** ([reactivity.md](reactivity.md)) — push-tree mode. Notifications about collection commits are designed to fan out through a tree rooted at the tail block's coordinate (rotating, to deny attackers a persistent target). Threshold signatures reuse the commit certificate; subscribers backfill from a replay buffer at the nearest forwarder. T3 (luxury) — never starves transaction processing.
* **Matchmaking** ([matchmaking.md](matchmaking.md)) — directory mode. Providers and seekers register at a stable per-task topic; cohorts return advisory provider sets to seekers. Designed for cluster formation, task distribution, capability lookup, and voting-quorum assembly. T2 (functional).

Both are built on a **single-node, in-process** change-notification primitive, which is also all the Quereus plugin uses today. The `IBlockChangeNotifier` interface (`packages/db-core/src/transactor/change-notifier.ts`) emits a `CollectionChangeEvent` when a commit's critical section completes on that node (`packages/db-p2p/src/storage/storage-repo.ts`) — or, for a transaction spanning several collections, once every collection of it that the node is due to store has landed there ([internals.md §Change Notification](internals.md#change-notification-reactive-wake)); `network-transactor.ts` forwards it to an optional `localChangeNotifier` (else a logged no-op), and the Quereus plugin bridges that local signal into vtab reactivity. That signal only reaches listeners in the **same process** where the commit was applied. On a node built with `cohortTopic.enabled` the same signal is also where a network notification originates, and `node.reactivityWatch` is how an application on another machine is woken by it ([reactivity.md §The node's watch service](reactivity.md#the-nodes-watch-service)).

### Implementation / Doc Sync Status

The networked cohort-topic substrate, reactivity, and matchmaking are validated and rolled out in milestones. The **Simulator validation** column is flipped to `done` by `fold-simulator-findings-into-design-docs` — the design simulator (`packages/substrate-simulator`) has measured every quantitative claim in the three specs and folded the results back (depth law confirmed at N ∈ {100 … 1M}, `coord_d` collision rate ~0, promotion overshoot/convergence characterized, replay/checkpoint coverage and the adaptive-`W` finding settled, hang-out math and `contention_factor_cap` justified). `fold-envelope-into-design-docs` then extends that column with the **operating envelope**: the validity-envelope finder (`boundary.ts` + the `boundary-*` axis modules) measured, per claim, the edge at which it flips pass→fail along a worsening-condition axis and the margin from that edge to the design's operating point, now written into each spec as an **Operating envelope** subsection (e.g. the depth law holds to arrivals-per-round `R < 666` and prefix-skew `s < 0.042`; revision-continuity to `cps < 72.5` on the layered `W + W_checkpoint` window; plus one honest **negative**-margin caveat — matchmaking hang-out-fairness misfires at seeker:provider ratio `ρ < 2.5`, *below* the `cap − 1 = 3` saturation point, which is the principled signal that the deferred exact-`Σ wantCount` contention refinement is warranted). The cohort-topic **Mock-tier e2e** column is flipped to `done` by `cohort-topic-live-tier-e2e` (`live-tier.spec.ts` — an in-process multi-node cohort over real Ed25519 keys + a mock transport) and completed at scale by `cohort-topic-e2e-mock-tier`: the extracted, reusable `src/testing/cohort-topic-mesh-harness.ts` drives production-shaped cohorts (`k = 16`, `minSigs = 14`) in 48–64-node rings through registration/TTL-renewal, per-tier willingness gating, promotion + sticky/root-never-demote hysteresis, crash failover, gossip replication, and the §Anti-flood / §Anti-DoS disciplines (`cohort-topic-scale-lifecycle.spec.ts`, `cohort-topic-scale-antiflood.spec.ts`), driven by an explicit virtual clock (no wall-clock sleeps). Doc expectations the single-tier-0 milestone cannot yet satisfy are tagged `it.skip([… DOC EXPECTATION NOT YET IMPLEMENTED …])` against their parking ticket rather than omitted (multi-tier depth/follow-on, tier-(d>0) demotion notice, rotation handoff, and the participant-coord prefix-collision fan). The matchmaking **Mock-tier e2e** column is flipped to `done` by `matchmaking-e2e-mock-tier`: `src/testing/matchmaking-mesh-harness.ts` (layered on the cohort-topic mesh harness) drives the real provider/seeker managers, the real cohort `QueryV1` handler, and the real seeker walk client over the in-process mesh — provider register → cohort store → query round-trip + `registrationSig` re-validation, capacity self-throttling / TTL-withdrawal, the cold/sparse-walk-to-root and borderline hang-out regimes (modeled traffic over the real walk), adversarial over-report bounds, and the multi-cohort sweep binding (`runMultiCohortSweep` over the real `buildAggregateCount` + real shard records — the port-binding the sweep ticket deferred). Doc expectations needing a *serving* promoted tier-`d ≥ 1` cohort (hot-deep-tier, tree-promotion depth tracking) or membership-rotation primary handoff are tagged `it.skip([… DOC EXPECTATION NOT YET IMPLEMENTED …])` against their cohort-topic parking tickets. The reactivity **Mock-tier e2e** column is flipped to `done` by `reactivity-e2e-mock-tier`: `src/testing/reactivity-mesh-harness.ts` (layered on the cohort-topic mesh harness) drives the **real** reactivity hot path over the in-process mesh — commits flow through the real local-change-notifier bridge → real origination (reusing the commit cert's threshold signature unchanged) → real forwarder receive path (verify → dedupe → replay ring + rolling checkpoint) → the real `ReactivitySubscriptionManager` delivery, **verified end-to-end against the tail cohort's `MembershipCertV1` with real Ed25519 collected-multisig crypto** (no pass-crypto stub). The suites cover cold-to-hot growth + contiguous/deduped/verified delivery, the four mobile-resume variants over the stacked `W`/`W_checkpoint` windows (backfill/checkpoint/out-of-window/tail-rotated), tail-rotation continuity (pre-announce → handoff checkpoint → gap-free revision stream, jittered re-registration within `cap_promote_fast`, drain gate), partition healing (no loss / no double-delivery, sliding dedupe window), and slow-subscriber drop-without-stall + Edge-never-forwards (`reactivity/mesh-{cold-to-hot,mobile-resume,tail-rotation,partition-healing,slow-subscriber}.spec.ts`). It **supersedes the intent** of the single networked reactive-watch test that ticket `quereus-tables-opt-in-to-network-change-notification` now carries, generalizing it to the full reactivity surface at scale. Doc expectations needing a *serving* multi-tier forwarder fan-out (deep-tree depth tracking) or the at-scale rotation burst / coverage-window magnitudes (the design simulator's quantitative claims) are tagged `[unimplemented:mock-tier]` in the suites rather than faked. The **Real-libp2p e2e** column is flipped by `substrate-e2e-real-libp2p-tier` (`packages/db-p2p/test/substrate-real-libp2p.integration.spec.ts`, env-gated on `OPTIMYSTIC_INTEGRATION=1` / `RUN_LONG_TESTS=1`, 3–16 production `createLibp2pNode({ cohortTopic: { enabled: true } })` nodes over real TCP, validated at N ∈ {3,4,8,16}): real FRET two-sided stabilization assembles the whole-mesh tier-0 cohort with one agreed coord/epoch on every node (the piece the mock mesh stubs); a routed primary collects a genuine `(N−1)`-of-`N` threshold `MembershipCertV1` over the real `/sign` RPC, serves it over `/membership`, and a remote participant's verifier verifies it end-to-end (including the one-fetch-and-retry on a stale cached cert); a record replicates into a sibling store over real `/cohort-gossip`; the production reactivity origination bridge is installed and the root group at a tail's root coordinate is the tail's storage group on every node (one placement rule); a matchmaking provider record lands in + replicates across a real cohort. **Both application transports have since been wired and run in that spec:** a reactivity notification is delivered to a remote subscriber over the notify socket, a subscriber resumes over the recover socket, a remote node reads a cohort's provider set over the matchmaking `QueryV1` RPC, and a seeker's hang-out walk converges to a match. The spec's last two `describe`s run the node's collection watch service with nothing hand-built: a watch opened on one node wakes when another node commits through its own `NetworkTransactor`, which also exercises the root-placed participant `service.register` walk — first where every machine is in every cohort, then on a six-machine mesh with three-member storage groups, where a watcher outside the tail's storage group is woken by the group's notification. Still tagged `it.skip`: the recover redirect a draining old tail returns after a rotation, and multi-tier promotion, which stays mock-tier-deterministic to avoid small-N routing flakiness.

| Subsystem | Simulator validation | Mock-tier e2e | Real-libp2p e2e |
|-----------|----------------------|---------------|-----------------|
| cohort-topic substrate | done — claims + operating envelope (depth-law `R*`/`s*`, churn/walk/partition margins) | done (`live-tier.spec.ts` + at-scale `cohort-topic-scale-{lifecycle,antiflood}.spec.ts` over `cohort-topic-mesh-harness.ts`) | done (`substrate-real-libp2p.integration.spec.ts` — real FRET assembly + coord derivation, `/sign` threshold-cert + `/membership` verify incl. stale-refetch, `/cohort-gossip` replication; multi-tier/promotion + full FRET-routed walk tagged `it.skip`) |
| reactivity | done — claims + operating envelope (continuity `cps*` on the layered window, drain-ratio margin) | done (`reactivity/mesh-{cold-to-hot,mobile-resume,tail-rotation,partition-healing,slow-subscriber}.spec.ts` over `reactivity-mesh-harness.ts`) | done (`substrate-real-libp2p.integration.spec.ts` — the root group at a tail's root coordinate is its storage group on every node, notification delivery over the notify socket, resume over the recover socket, and the node's collection watch service woken by another node's real commit, both where every machine is in every cohort and on a mesh wider than one storage group; the post-rotation recover redirect is `it.skip`, and the `Database.watch` wakeup is ticket `quereus-tables-opt-in-to-network-change-notification`) |
| matchmaking | done — claims + operating envelope (bounded-harm `f*`; **negative**-margin hang-out-fairness `ρ*`) | done (`matchmaking/mesh-{lifecycle,walk,sweep}.spec.ts` over `matchmaking-mesh-harness.ts`) | done (`substrate-real-libp2p.integration.spec.ts` — provider register + `/cohort-gossip` replication over a real cohort, the `QueryV1` RPC read by a remote node, and a seeker hang-out walk converging to a match) |

## SQL Integration

`@optimystic/quereus-plugin-optimystic` registers an `optimystic` virtual-table module with [Quereus](https://github.com/nicktobey/quereus). Tables declared `USING optimystic('tree://app/name', transactor='network', keyNetwork='libp2p')` are backed by a distributed Tree collection — the plugin serializes the primary key as the tree key, JSON-encodes the row, and maps Quereus `BEGIN` / `COMMIT` / `ROLLBACK` to Optimystic transaction sessions.

* A `StampId()` UDF exposes the current transaction's stamp ID for application use.
* `QuereusEngine` implements `ITransactionEngine`: it re-executes SQL statements through Quereus for validation and computes schema hashes from the catalog.
* Custom `keyNetwork` and `transactor` implementations are registered via `registerKeyNetwork` / `registerTransactor`.

Quereus is **not** SQLite — columns default to NOT NULL, all tables are virtual, temporal/JSON are native types, and there are no triggers. See the [plugin README](../packages/quereus-plugin-optimystic/README.md#quereus-sql-dialect) and Quereus's [SQL Reference §11](https://github.com/nicktobey/quereus/blob/main/docs/sql.md).

## Application Integration

Typical patterns:

| Use case | Tools |
|----------|-------|
| Append-only event log | `Diary` collection |
| Indexed key/value or documents | `Tree` collection |
| Custom merge semantics | `Collection` with a `merge` declaration |
| SQL front-end | Quereus + `quereus-plugin-optimystic` |
| Multi-collection mutation (atomic-intent) | `TransactionCoordinator` / `TransactionSession` |

Nodes can be run as transaction nodes (Ring Zulu only), storage nodes (inner rings), public gateways, or bootstrap nodes. A node with no peers and no listen addresses is a valid solo / mobile configuration.

## Downstream Projects

[**Sereus**](https://github.com/gotchoices/sereus) is a consent-based Web3 fabric that uses Optimystic as its storage engine and Quereus as its SQL processor, layering invitation-only or public trust domains ("strands") and per-user device groups ("cadres") over the Optimystic stack.

## Observability

Instrumentation is built on the `debug` library (see [debugging.md](debugging.md)):

* Base namespaces: `optimystic:db-core:*` and `optimystic:db-p2p:*`.
* Sub-namespaces isolate each subsystem: `network-transactor`, `batch-coordinator`, `cluster`, `cluster-member`, `storage-repo`, `block-storage`, `storage:restoration`, `coordinator-repo`, etc.
* Correlation IDs: `trxId` at the coordinator, `actionId` inside the network transactor, `messageHash` in cluster consensus.
* `OPTIMYSTIC_VERBOSE=1` enables batch, peer, and FRET-candidate tracing.

## Document Map

| Document | Focus |
|----------|-------|
| [optimystic.md](optimystic.md) | Application developer's guide — setup, collections, transactions, SQL, deployment |
| [transactions.md](transactions.md) | Transaction protocol: lifecycle, client sync, multi-collection coordination, pluggable engines |
| [repository.md](repository.md) | Block repository operations and lifecycle |
| [right-is-right.md](right-is-right.md) | Validity dispute escalation and reputation |
| [arachnode.md](arachnode.md) | Concentric ring storage architecture |
| [cohort-topic.md](cohort-topic.md) | Shared topic-tree substrate for reactivity, matchmaking, and future directory services |
| [reactivity.md](reactivity.md) | Push-based change notifications (cohort-topic push-tree application) |
| [matchmaking.md](matchmaking.md) | Peer discovery and quorum assembly (cohort-topic directory application) |
| [crdt-sync.md](crdt-sync.md) | Convergent replicated state sync underpinning partition recovery |
| [partition-healing.md](partition-healing.md) | Partition-induced invariant reconciliation: two-tier intent/invariant rules, deterministic application-defined merge |
| [blobs.md](blobs.md) | Large values (proposed design, not implemented): content-addressed pieces stored and moved outside transactions, kept alive by the rows that reference them |
| [offline-sync.md](offline-sync.md) | Offline mode (design; stages 1–3 implemented): SQL commits acknowledged once queued locally, optionally journaled, drained to the network in order with per-transaction status |
| [schema-migration.md](schema-migration.md) | Schema changes on a running network: how a change reaches other machines, what a new release reads of older data, and the open design (who may migrate, versions, lenses) |
| [correctness.md](correctness.md) | Formal safety and liveness properties |
| [internals.md](internals.md) | Developer guide: data flow, invariants, pitfalls |
| [debugging.md](debugging.md) | DEBUG namespaces and logging conventions |
| [releasing.md](releasing.md) | Release process |
| [db-core README](../packages/db-core/README.md) | Core package API |
| [db-p2p README](../packages/db-p2p/readme.md) | P2P package architecture |
| [quereus-plugin-optimystic README](../packages/quereus-plugin-optimystic/README.md) | SQL integration |

## Glossary

* **Action** — logical mutation to one collection; compiles to one or more operations. Carries a stamp ID.
* **Arachnode** — the concentric-ring storage architecture layered over FRET.
* **Authority** — an entity controlling specific collections or operations at the application layer.
* **Block** — versioned storage unit with a stable base64url `BlockId` (random for data blocks, name-derived for collection headers); its revisions are immutable but not content-addressed (each maps to an `ActionId`, itself typically random — see Transaction ID for the one content-addressed identifier), and the `BlockId` is not a content hash either.
* **Cluster** — the peers responsible for a block, selected by FRET ring distance.
* **Coordinator** — the peer orchestrating a transaction round with a cluster.
* **Collection** — a named group of blocks with a header, data structure, and transaction log.
* **Critical block** — the log-tail block whose cluster gates a collection's transaction ordering.
* **DHT / FRET** — Flexible Routing Efficient Transport — the Kademlia-style DHT overlay on libp2p providing peer discovery, cohort assembly, and ring metadata.
* **Dissent coordinator** — the dissenting member (deterministically selected by FRET distance) that leads a dispute escalation.
* **Engine** — component that turns statements into actions and re-executes them for validation (`ActionsEngine`, `QuereusEngine`).
* **Matchmaking** — rendezvous-based pairing of peers at DHT keys derived from local bits + task hash.
* **Operation** — splice on one block; `[entity, index, deleteCount, inserted]`.
* **Pool** — a forming block not yet finalized or committed.
* **Read dependency** — `(blockId, revision)` observed during execution, verified at commit.
* **Rendezvous point** — DHT location where peers meet to coordinate; derived from a rendezvous key.
* **Ring Zulu** — the outermost ring; the transaction ring. Inner rings (0, 1, …) partition the keyspace more finely.
* **Stamp ID** — hash of a `TransactionStamp`; stable from BEGIN to COMMIT. Exposed by `StampId()` in SQL.
* **Supercluster** — temporary peer set aggregated from multiple critical clusters during a multi-collection transaction.
* **Transaction** — logical mutation spanning one or more collections; identified by the hash of stamp ID + statements + reads + HLC + lane.
* **Transaction ID** — final content-addressed transaction identity, computed at COMMIT.
* **Transform** — set of inserts/updates/deletes for one block.

## Status & Evolution

Parts of the system — notably cascading dispute escalation with synchronous blocking, client-signed transactions, and full cross-collection transactions — are partially implemented. The target designs are captured in the referenced docs; the implementation tracks toward them. Current behaviour is always the authoritative reference; check the cited source files before assuming a target mechanism is in place.

**Provenance.** The logical-log-plus-blocks transaction model derives from the design of [AliveBase](https://github.com/Digithought)'s transaction system. Optimystic's peer-to-peer substrate, cluster consensus, dispute escalation, and Arachnode ring hierarchy extend that foundation into a decentralized setting.
