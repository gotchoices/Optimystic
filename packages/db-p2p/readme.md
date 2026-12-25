# Optimystic DB-P2P

A distributed peer-to-peer database system that provides concrete implementations of the Optimystic database abstractions using pluggable storage backends and libp2p networking. This package transforms the interfaces and abstractions from `@optimystic/db-core` into a fully operational distributed database system.

> **Storage is pluggable.** `db-p2p` owns the distributed layer (repo/cluster/coordination) and the storage *interfaces* (`IRawStorage`, `IBlockStorage`, `IKVStore`) plus an in-memory backend. Concrete persistent backends live in separate packages — filesystem persistence is [`@optimystic/db-p2p-storage-fs`](../db-p2p-storage-fs); see also `-storage-ns` (NativeScript/SQLite), `-storage-rn` (React Native/LevelDB), and `-storage-web` (IndexedDB).

## Overview

The `@optimystic/db-core` package provides abstractions and interfaces for database operations—immutable blocks, versioned transactions, repository interfaces, and collection data structures. However, it doesn't provide concrete implementations for storage or distribution. `db-p2p` provides concrete implementations of the core abstractions using:

- **Versioned block storage** (`StorageRepo` / `BlockStorage`) layered over a pluggable `IRawStorage` backend — an in-memory backend ships here; filesystem persistence lives in `@optimystic/db-p2p-storage-fs`
- **libp2p networking** for decentralized peer-to-peer communication
- **Distributed consensus** using 2-phase commit protocols for consistency
- **Fault-tolerant coordination** with automatic recovery and data restoration

The result is a fully operational distributed database system that implements the interfaces defined in the core abstractions to provide a complete distributed database system.

## Architecture Overview

The system provides three distinct communication interfaces, each serving different roles in the distributed architecture:

```mermaid
graph TD
    subgraph "External Client Process"
        A[Application Code]
        B[RepoClient]
        A --> B
    end
    
    subgraph "Coordinator Node Process<br/>(Orchestrates Transactions)"
        C[RepoService]
        D[CoordinatorRepo]
        E[ClusterClient]
        F[StorageRepo]
        subgraph "Local Storage"
            F1[BlockStorage]
            F2[IRawStorage backend]
            F3[Backend store]
        end
        C --> D
        D --> E
        D --> F
        F --> F1
        F1 --> F2
        F2 --> F3
    end
    
    subgraph "Cluster Peer 1 Process<br/>(Participates in Consensus)"
        G1[ClusterService]
        H1[ClusterMember]
        I1[StorageRepo]
        subgraph "Local Storage 1"
            I1A[BlockStorage]
            I1B[IRawStorage backend]
            I1C[Backend store]
        end
        G1 --> H1
        H1 --> I1
        I1 --> I1A
        I1A --> I1B
        I1B --> I1C
    end
    
    subgraph "Cluster Peer 2 Process<br/>(Participates in Consensus)"
        G2[ClusterService]
        H2[ClusterMember]
        I2[StorageRepo]
        subgraph "Local Storage 2"
            I2A[BlockStorage]
            I2B[IRawStorage backend]
            I2C[Backend store]
        end
        G2 --> H2
        H2 --> I2
        I2 --> I2A
        I2A --> I2B
        I2B --> I2C
    end
    
    subgraph "Cluster Peer N Process<br/>(Participates in Consensus)"
        G3[ClusterService]
        H3[ClusterMember]
        I3[StorageRepo]
        subgraph "Local Storage N"
            I3A[BlockStorage]
            I3B[IRawStorage backend]
            I3C[Backend store]
        end
        G3 --> H3
        H3 --> I3
        I3 --> I3A
        I3A --> I3B
        I3B --> I3C
    end
    
    %% Network communication
    B -.->|"/optimystic/&lt;network&gt;/repo/1.0.0"| C
    E -.->|"/optimystic/&lt;network&gt;/cluster/1.0.0"| G1
    E -.->|"/optimystic/&lt;network&gt;/cluster/1.0.0"| G2
    E -.->|"/optimystic/&lt;network&gt;/cluster/1.0.0"| G3
```

### Repo Layer: External Client Interface

The repo layer provides the interface for external clients to communicate with the distributed database:

- **RepoClient**: Allows external clients to connect to any coordinator node
- **RepoService**: Handles incoming requests from external clients
- **CoordinatorRepo**: Orchestrates distributed transactions by coordinating with cluster peers
- **Network transparency**: Same `IRepo` interface whether local or distributed

### Cluster Layer: Peer-to-Peer Coordination Interface

The cluster layer provides the interface for coordinators to communicate with other peers in the cluster:

- **ClusterClient**: Allows coordinators to send consensus requests to cluster peers
- **ClusterService**: Handles incoming consensus requests from coordinators
- **ClusterMember**: Implements 2-phase commit protocol for distributed consensus
- **Byzantine fault tolerance**: Ensures consistency even with peer failures

### Storage Layer: Persistent Data Implementation

The storage layer implements the core database abstractions over a pluggable raw-storage backend:

- **StorageRepo**: Implements the `IRepo` interface on top of `BlockStorage` — backend-agnostic
- **BlockStorage**: Provides versioned block storage with conflict resolution, reading/writing through an injected `IRawStorage`
- **`IRawStorage`**: The raw persistence interface. An in-memory backend ships in this package; the filesystem backend (`FileRawStorage`) lives in `@optimystic/db-p2p-storage-fs`. Every backend reports a fixed `durability` — what a write survives once a later `flush()` has resolved: `'none'` for the in-memory backend, `'power-loss'` for the filesystem, SQLite, LevelDB and IndexedDB ones (`'process-crash'` for IndexedDB in a browser that ignores strict transactions) — and a node logs it once at start-up. See [docs/storage.md §6](docs/storage.md#6-a-write-survives-a-crash-once-a-flush-called-after-it-has-resolved)
- **Data restoration**: Pluggable restoration for missing data from network peers

## Detailed Component Architecture

### Repo Layer Components

#### `RepoClient`
Allows external clients to connect to coordinator nodes:

```typescript
class RepoClient extends ProtocolClient implements IRepo {
  static create(peerId: PeerId, peerNetwork: IPeerNetwork): RepoClient
  // Implements same IRepo interface as local storage
}
```

**Key Features:**
- Network-transparent database operations for external clients
- Automatic protocol handling and message serialization
- Error handling for network failures and timeouts
- Connection pooling and optimization

#### `RepoService`
Handles incoming repository protocol messages from external clients:

```typescript
class RepoService implements Startable {
  // Protocol: /optimystic/<network>/repo/1.0.0 (see docs/repo.md § Protocol id conventions)
  // Transport: Length-prefixed JSON over libp2p streams
  async start(): Promise<void>
  async stop(): Promise<void>
}
```

**Key Features:**
- Registers and handles the repository protocol
- Routes operations from external clients to coordinator implementation
- Manages concurrent connections and stream processing
- Provides comprehensive error handling and logging

#### `CoordinatorRepo`
Orchestrates distributed transactions by coordinating with cluster peers:

```typescript
class CoordinatorRepo implements IRepo {
  constructor(
    keyNetwork: IKeyNetwork,
    createClusterClient: (peerId: PeerId) => ClusterClient,
    storageRepo: IRepo
  )
}
```

**Key Features:**
- Manages distributed transactions using cluster consensus
- Integrates with key network for peer discovery
- Uses cluster layer to coordinate with other peers
- Maintains local storage directly while coordinating remote operations

### Cluster Layer Components

#### `ClusterClient`
Allows coordinators to send consensus requests to cluster peers:

```typescript
class ClusterClient extends ProtocolClient implements ICluster {
  async update(record: ClusterRecord): Promise<ClusterRecord>
}
```

**Key Features:**
- Network communication for consensus operations
- Handles cluster record updates and responses
- Manages timeouts and retries for consensus requests

#### `ClusterService`
Handles incoming consensus requests from coordinators:

```typescript
class ClusterService implements Startable {
  // Protocol: /optimystic/<network>/cluster/1.0.0 (built from protocolPrefix)
  // Handles ClusterRecord updates for consensus
}
```

**Key Features:**
- Registers and handles the cluster consensus protocol
- Routes consensus requests to local cluster member
- Manages concurrent consensus operations

#### `ClusterMember`
Implements 2-phase commit protocol for distributed consensus:

```typescript
class ClusterMember implements ICluster {
  async update(record: ClusterRecord): Promise<ClusterRecord>
  // Handles: Promise collection → Majority consensus → Commit execution
}
```

**Key Features:**
- Complete 2-phase commit protocol implementation
- Conflict detection and resolution
- Cryptographic signature verification
- Automatic timeout and cleanup management
- Uses storage layer to execute operations when consensus is reached

### Storage Layer Components

#### `StorageRepo`
Implements the `IRepo` interface over `BlockStorage` — independent of any particular storage backend:

```typescript
class StorageRepo implements IRepo {
  async get(blockGets: BlockGets): Promise<GetBlockResults>
  async pend(request: PendRequest): Promise<PendResult>  
  async commit(request: CommitRequest): Promise<CommitResult>
  async cancel(actionRef: ActionBlocks): Promise<void>
}
```

**Key Features:**
- Concrete implementation of core database abstractions
- Orchestrates transactions across multiple blocks
- Handles revision conflicts and missing transaction detection
- Provides atomic commit operations under one write latch per block, acquired in sorted block-id order so two commits over overlapping batches cannot deadlock

#### `BlockStorage`
Provides versioned block storage with conflict resolution, reading and writing through an injected `IRawStorage` backend:

```typescript
class BlockStorage implements IBlockStorage {
  constructor(blockId: BlockId, storage: IRawStorage, restoreCallback?: RestoreCallback, /* … */)

  // Reads take no latch.
  async getBlock(rev?: number): Promise<{ block: IBlock, actionRev: ActionRev } | undefined>

  // Every write takes a BlockWriteLatch token, minted only by acquiring the
  // block's write latch — so an unlatched write does not compile.
  async savePendingTransaction(actionId: ActionId, transform: Transform, latch: BlockWriteLatch): Promise<void>
  async promotePendingTransaction(actionId: ActionId, latch: BlockWriteLatch): Promise<void>
  async restoreRevision(rev: number, latch: BlockWriteLatch): Promise<void>
}
```

**Key Features:**
- Maintains complete revision history for each block
- Reconstructs blocks by applying transforms to base versions
- `getBlock` is **local-only** — it never fetches from a peer. A revision outside the
  block's recorded coverage raises `RevisionNotCoveredError`; `StorageRepo.get` is the
  one caller that heals that, by calling `restoreRevision` (which does consult the
  restoration callback) under the block's write latch and re-reading. The commit path
  never restores in line: it holds every batch block's latch and must do no network I/O
  there, so an unreachable base is refused with `MissingBaseRevisionError` and healed
  out-of-band by cohort reconcile plus a retry.
- Concurrency is one write latch per block (`Block.write:<blockId>`). The caller acquires
  it and passes the resulting token into each write; `BlockStorage` rejects a token minted
  for a different block, or one whose latch has already been released.

#### `IRawStorage` backends
`BlockStorage` persists through the `IRawStorage` interface, so the backing store is pluggable:

- **In-memory** (`MemoryRawStorage`) — ships in this package; used for tests and ephemeral nodes.
- **Filesystem** (`FileRawStorage`) — lives in the separate [`@optimystic/db-p2p-storage-fs`](../db-p2p-storage-fs) package; JSON files written through a write-ahead log, organized per block:

```typescript
// Filesystem backend layout (@optimystic/db-p2p-storage-fs)
{basePath}/
├── write-ahead.log              # Groups written since the last checkpoint
├── write-ahead.log.sealed       # Present only while a checkpoint runs, or after a crash in one
├── store.lock                   # { pid, hostname } of the process holding the store
├── {blockId}/
│   ├── meta.json                # Block metadata and revision ranges
│   ├── revs/{rev}.json          # Revision → ActionId mappings
│   ├── pend/{actionId}.json     # Pending actions
│   ├── actions/{actionId}.json  # Committed actions
│   ├── proofs/{rev}.json        # Retained BlockCommitProof per revision
│   └── blocks/{actionId}.json   # Materialized blocks
```

- **Other backends** — SQLite (`-storage-ns`), LevelDB (`-storage-rn`), IndexedDB (`-storage-web`), each in its own package.

## Integration Patterns

### Relationship to `@optimystic/db-core`

The `db-p2p` package provides concrete implementations of the core database abstractions:

```typescript
// Core provides interfaces and abstractions
import { IRepo, IBlock, Transform, IBlockStorage } from '@optimystic/db-core';

// P2P provides concrete implementations
class StorageRepo implements IRepo { /* backend-agnostic versioned repo */ }
class BlockStorage implements IBlockStorage { /* versioned block storage over IRawStorage */ }
class RepoClient implements IRepo { /* network-transparent repo */ }
class CoordinatorRepo implements IRepo { /* distributed consensus repo */ }
```

**Implementation Points:**
- **Storage Layer**: Implements the core storage interfaces over a pluggable `IRawStorage` backend (in-memory here; filesystem in `@optimystic/db-p2p-storage-fs`)
- **Network Layer**: Implements peer-to-peer communication using libp2p
- **Consensus Layer**: Adds distributed consensus while maintaining core interfaces
- **API Compatibility**: Same interfaces as core abstractions for seamless integration

### Libp2p Integration

The package integrates deeply with libp2p for networking:

```typescript
// Node creation with integrated services
const node = await createLibp2pNode({
  services: {
    repo: repoService({ protocolPrefix: '/optimystic/<network>' }),
    cluster: clusterService({ protocolPrefix: '/optimystic/<network>' })
  }
});

// Key network integration — use the node's OWN key network, do not construct a second one.
// `createLibp2pNode` returns an `OptimysticNode`, which declares this handle (and
// `coordinatedRepo`, `storageRepo`, `blockChangeNotifier`, `reputation`, `peerPrivateKey`).
// The attached instance carries the node's resolved cluster size and its network-namespaced
// protocol prefix; a separately constructed one selects a different-width cohort and has the
// "does this peer serve my network?" filter switched off.
const keyNetwork = node.keyNetwork;
```

**Integration Features:**
- **Protocol Management**: Registers custom protocols for repo and cluster operations
- **Stream Handling**: Uses libp2p streams for reliable message transport
- **Peer Discovery**: Integrates with libp2p DHT for peer discovery
- **Security**: Leverages libp2p's cryptographic peer identity

**Inbound stream authorization (optional).** The `repo`, `cluster`, `sync` and `block-transfer`
protocols are open to any peer that can connect. An embedder whose database is private supplies one
node-level, fail-closed predicate, consulted once per inbound stream before any decoding or execution:

```typescript
const node = await createLibp2pNode({
  networkName: 'my-net',
  bootstrapNodes: [],
  // remotePeerId is the dialing peer's PeerId.toString(); only a literal `true` allows.
  // false / throw / rejection / timeout all deny and abort the stream.
  authorizeInboundStream: (remotePeerId, protocol) => memberSet.has(remotePeerId)
});
```

Omitting it is the default and leaves behavior unchanged. See
[internals](../../docs/internals.md) § Inbound Stream Authorization for the full contract.

**Network membership (optional).** Authorization decides who may send to this node, not who this
node sends to: a peer counts as a member of the network, and so as a candidate cohort member or
coordinator, or a target of background replication, when its advertised protocol list names this network's protocols, and any connected
peer can fill that list. A private database therefore also supplies `isNetworkMember`, a
synchronous, fail-closed predicate (this node is always a member):

```typescript
const node = await createLibp2pNode({
  networkName: 'my-net',
  bootstrapNodes: [],
  authorizeInboundStream: (remotePeerId) => memberSet.has(remotePeerId),
  isNetworkMember: (peerId) => memberSet.has(peerId)
});
```

See [internals § Network Membership Predicate](../../docs/internals.md#network-membership-predicate).

**Announcing a different address than you bind (optional).** A node behind a NAT, port forward,
reverse proxy or DNS front binds one address but is reachable at another. `announceAddrs` advertises
the reachable address *instead of* whatever the transports report; `appendAnnounceAddrs` advertises
it *in addition to* them:

```typescript
const node = await createLibp2pNode({
  networkName: 'my-net',
  bootstrapNodes: ['...'],
  listenAddrs: ['/ip4/0.0.0.0/tcp/4001'],       // what the process binds
  announceAddrs: ['/dns4/mynode.example.com/tcp/4001']  // what peers are told
});
```

`announceAddrs` replaces the advertised set **entirely** — observed and relayed addresses are
dropped from it, and `appendAnnounceAddrs` is ignored while it is non-empty. Use
`appendAnnounceAddrs` alone when the automatically discovered addresses are still worth advertising.
Both are straight passthroughs to libp2p's `addresses.announce` / `addresses.appendAnnounce`; an
empty array means "unset". Because it hides relayed addresses, `announceAddrs` cannot be combined
with a listen address naming a relay (the circuit address would never be advertised, so the
reservation could never be confirmed); node creation rejects that combination before anything
starts. Use `appendAnnounceAddrs` for such a node.

## Usage Examples

### Setting Up a Coordinator Node

`createLibp2pNode` assembles the whole stack and **starts** the node: it builds the storage layer,
the consensus coordinator and the key network from one resolved config, and hands them back on the
returned `OptimysticNode`. Read them off the node — do not construct your own, or the two copies
disagree about the same key's cohort.

```typescript
import { createLibp2pNode } from '@optimystic/db-p2p';
import { FileRawStorage, FileKVStore, FilePieceStore } from '@optimystic/db-p2p-storage-fs';

// A node takes ALL of its storage as one value (`NodeStorage`): the blocks, the node-local records
// and the blob pieces. None of the three can be left out — omitting the whole option is the only
// way to get memory storage, and the node says so in one `node-wiring` WARN: line. The filesystem
// backend puts all three over one base path; options such as
// { idleFlushMs, checkpointBytes, checkpointIdleMs } are in that package's README.
const storage = {
  blocks: new FileRawStorage('/var/lib/optimystic'),
  kv: new FileKVStore('/var/lib/optimystic'),
  pieces: new FilePieceStore('/var/lib/optimystic'),
};

// Create (and start) a libp2p node. The repo and cluster protocol services are registered by the
// factory itself — there is no `services` option to pass them in.
const node = await createLibp2pNode({
  networkName: 'my-net',
  bootstrapNodes: ['...'],
  storage,
});

// The handles the node already owns (see `OptimysticNodeAttachments`)
const storageRepo = node.storageRepo;          // Local block storage
const coordinatedRepo = node.coordinatedRepo;  // Cluster-consensus writes and reads
const keyNetwork = node.keyNetwork;            // Peer/coordinator discovery

// ... use them, then:
await node.stop();
// The node closes no store it was handed: closing flushes, checkpoints and releases the directory's lock
await storage.pieces.close();
await storage.kv.close();
await storage.blocks.close();
```

`createLibp2pNode` is all-or-nothing: the node is started early and then wired, so if any wiring step
fails the factory stops the node before rejecting and surfaces the original error. A rejection
therefore never leaves a running node behind — which matters because the caller gets no handle to
stop one. Retrying on the same port is safe.

Constructing a `StorageRepo`, `CoordinatorRepo` or `Libp2pKeyPeerNetwork` yourself is only for a
host assembling a stack *without* `createLibp2pNode`. A standalone `CoordinatorRepo` or
`Libp2pKeyPeerNetwork` must be told its cluster size; pass `DEFAULT_CLUSTER_SIZE` (exported from
this package) to match what an unconfigured node resolves to.

### Setting Up a Client Node

A machine that should read and write without storing blocks for others — a phone that sleeps, a
browser tab — is built with `servesBlocks: false`. It registers none of the storage protocols, so no
other node puts it in a cohort or picks it to coordinate. `createLibp2pNode` then returns an
`OptimysticClientNode`: no `storageRepo`, `coordinatedRepo` or `blockChangeNotifier`, since nothing
lands in storage it does not have. Write through it with a `NetworkTransactor` whose every repo is a
`RepoClient`:

```typescript
import { NetworkTransactor } from '@optimystic/db-core';
import { createLibp2pNode, RepoClient } from '@optimystic/db-p2p';

const client = await createLibp2pNode({ networkName: 'my-net', bootstrapNodes: ['...'], servesBlocks: false });
const transactor = new NetworkTransactor({
  timeoutMs: client.linkDeadlines.transactionTimeoutMs,
  abortOrCancelTimeoutMs: Math.max(5_000, client.linkDeadlines.dialTimeoutMs),
  dialTimeoutMs: client.linkDeadlines.dialTimeoutMs,
  retryBackoffBaseMs: client.linkDeadlines.retryBackoffBaseMs,
  keyNetwork: client.keyNetwork,
  getRepo: (peerId) => RepoClient.create(peerId, client.keyNetwork, '/optimystic/my-net'),
  clock: client.hlcClock,
});
```

Options that configure only the serving role (`arachnode`, `rebalance`, `storageDurability` and the
rest) are ignored on a client, with one log line naming them. `storage` is not one of them: a client
uses that value's `kv` and `pieces` — the HLC clock's high-water mark and the blobs its own host put
— and leaves only its `blocks` untouched. With no serving machine reachable a write, or opening a
collection, fails with a retryable `FindCoordinatorError`. What a client builds, what a write costs
and its limits are in [docs/internals.md §Client nodes](../../docs/internals.md#client-nodes).

### How long a write may wait for its sync (`storageDurability`)

A node may leave a storage write unsynced for a short window before forcing it onto disk; how long is computed per write from the size of the cohort the write's consensus ran on, as the longest wait for which every machine that would have to lose the write losing power within it stays less likely than the accepted loss chance (`durabilityWindowMs` in `src/storage/durability-window.ts`). A write only this machine holds — every solo pend and commit — is synced before it is reported. The formula, its table, and which writes carry a window are in [docs/storage.md §How long a write may wait for its sync](docs/storage.md#how-long-a-write-may-wait-for-its-sync); what an acknowledged write survives on each backend is in [§What an acknowledged write survives](docs/storage.md#what-an-acknowledged-write-survives).

```typescript
const node = await createLibp2pNode({
  networkName: 'my-net',
  storage,
  storageDurability: {
    independentFailures: true,  // default; false when machines share power — every write then syncs first
    lossRatePerHour: 1 / 720,   // default: one power cut or OS crash per machine per 30 days
    lossTarget: 1e-9,           // default: accepted chance of losing one acknowledged write
    maxWindowMs: 5000,          // default: cap on any window
  },
});
```

At the defaults every cohort of two or more members gets the 5000 ms cap. The window matters only on storage that can sync (`durability: 'power-loss'`); a `'process-crash'` backend cannot sync at all, so a power cut may lose any write the operating system has not yet written out, whatever the window. The node's start-up storage line reports the windows in force. An out-of-range value throws at node construction.

### Storing and reading blobs by file path (`blobs.paths`)

`node.blobs.put` takes a stream of byte arrays and `read` yields one, because Optimystic owns no file access. On a phone that is the expensive part: the bytes cross a native bridge, usually as base64, and are copied again to be hashed, which the Sereus Chat team measured at 1.1–1.4 s to store a 1 MB photo on a Galaxy S7 against 0.18–0.57 s for the same work in native code. A piece store whose host can reach files itself may offer to cut, hash and join them there, and `blobs.paths` is how a host turns that on. It is **off by default**: this is the code that decides which bytes a node vouches for, so using it is a deliberate choice.

```typescript
const node = await createLibp2pNode({
  networkName: 'my-net',
  storage,                 // its `pieces` store is what has to offer the capability
  blobs: { paths: 'verify' },  // 'off' (default) | 'verify' | 'trust'
});

// May be undefined: no store in a browser offers file access, and `paths: 'off'` has no forms at all.
const paths = node.blobs.paths;
if (paths !== undefined) {
  const { ref } = await paths.putFile('/data/incoming/photo.jpg');
  await paths.readToFile(ref, '/data/outgoing/photo.jpg');
} else {
  // Fall back to the stream forms, which every node has.
}
```

- **`'off'`** — `node.blobs.paths` is undefined and nothing about storage, hashing or checking differs from a build without the capability. Turning the option back to `'off'`, or removing it, is the whole of turning this off; blobs already stored are ordinary blobs and nothing has to be re-stored.
- **`'verify'`** — the store imports the file natively, then the node reads each imported piece back and hashes it, so it still checks every piece it stores. The crossing and the hash cost something; the base64 trip and the copy out of the file library, which cost more, are gone.
- **`'trust'`** — the node takes the store's ids as given. Sound for the network, because every machine that fetches a piece checks it against its id, but this machine will then serve and locally read a piece it never checked itself.

`node.blobs.paths` is undefined whenever the piece store offers no file access, whatever the option says — so a host checks it once rather than catching a failure. The node logs one `blob:paths` line with the mode it was given and whether the store offered the capability; what each mode guarantees, what `trust` gives up, and what a store must do to offer the capability are in [docs/blobs.md §Putting and reading by file path](../../docs/blobs.md#putting-and-reading-by-file-path).

### External Client Operations

```typescript
// External clients connect to coordinator nodes
const client = RepoClient.create(coordinatorPeerId, peerNetwork);

// Operations work the same as core database interfaces
const blocks = await client.get({
  blockIds: ['block1', 'block2'],
  context: { rev: 10 }
});

// But automatically coordinate across the cluster
const pendResult = await client.pend({
  actionId: 'tx1',
  transforms: { block1: [/* operations */] },
  rev: 11
});

const commitResult = await client.commit({
  actionId: 'tx1',
  blockIds: ['block1'],
  rev: 11
});
```

### How Coordination Works

```mermaid
sequenceDiagram
    participant Client as External Client
    participant RC as RepoClient
    participant CR as CoordinatorRepo
    participant CC as ClusterClient
    participant CS as ClusterService
    participant CM as ClusterMember
    participant SR as StorageRepo
    
    Client->>RC: pend(transaction)
    RC->>CR: pend(transaction)
    CR->>CC: consensus request
    CC->>CS: cluster protocol
    CS->>CM: update(ClusterRecord)
    CM->>CM: 2-phase commit
    CM->>SR: execute operation
    SR-->>CM: result
    CM-->>CS: consensus result
    CS-->>CC: response
    CC-->>CR: consensus complete
    CR-->>RC: transaction result
    RC-->>Client: pend result
```

## Documentation

For detailed information about specific components:

- **[Storage System](./docs/storage.md)**: Versioned block storage and persistence
- **[Repo Interface](./docs/repo.md)**: Distributed database operations
- **[Cluster Consensus](./docs/cluster.md)**: 2-phase commit and distributed consensus

## Block Restoration & Arachnode Integration

The db-p2p package includes **dynamic Arachnode ring discovery** for automatic block restoration across storage tiers.

### How Block Restoration Works

When a node is missing a block or revision, the restoration system:

1. **Determines storage rings** - Nodes self-select ring depth based on capacity
2. **Discovers peers via FRET** - Ring membership propagates via existing neighbor exchange
3. **Queries rings intelligently** - Tries transaction ring first, then inner storage rings
4. **Filters by partition** - Only queries peers responsible for the block's keyspace

### Ring Selection

Nodes calculate their appropriate ring depth using:

```
ringDepth = ceil(-log2(available_capacity / estimated_demand))
```

**Examples:**
- 100% coverage → Ring 0 (full keyspace)
- 50% coverage → Ring 1 (2 partitions)  
- 1% coverage → Ring 7 (128 partitions)

### Architecture

```
FRET (Pure DHT)
  - Generic metadata transport
  - Peer discovery & routing
  
ArachnodeFretAdapter (Plugin Layer)
  - Arachnode-specific semantics
  - Ring discovery methods
  
Restoration Components
  - RingSelector: Capacity-based ring selection
  - RestorationCoordinator: Multi-ring queries
  - StorageAccount: The node's allotment and what it has used
  - SyncService/Client: Block request protocol
```

### Configuration

```typescript
const node = await createLibp2pNode({
    port: 9000,
    networkName: 'mynet',
    bootstrapNodes: ['...'],
    clusterSize: 10,  // Cluster size for peer discovery
    arachnode: {
        enableRingZulu: true  // Default: enabled
    }
});
```

#### Solo / bootstrap / mobile nodes (no remote peers)

A node can operate fully on its own — no bootstrap peers, no listen addresses, no
connectivity to other peers. This is the common shape for a mobile app on first
launch or for a local-only sanity test.

```typescript
const soloNode = await createLibp2pNode({
    networkName: 'mynet',
    bootstrapNodes: [],           // no bootstrap
    listenAddrs: [],              // no incoming connections
    transports: [webSockets()],   // transports still required
    clusterSize: 1,
});
```

In solo mode:

- The node is its own coordinator. `CoordinatorRepo` short-circuits to local
  storage when the cluster size is ≤ 1, so `pend`, `commit` and `cancel` do not
  require cluster consensus and do not attempt to dial self. `pend` and `commit`
  decide once (from the coordinating block); `cancel` decides per block id,
  because a multi-block cancel can span cohorts of different sizes.
- Block restoration is skipped when the only discovered peer is self.
  `RestorationCoordinator` will return `undefined` immediately rather than
  attempt to dial self (which would hang on a node with no listen addrs).
- If an operation fails for some other reason, `findCoordinator` surfaces a
  distinguishable `FindCoordinatorError` with `code ===
  FIND_COORDINATOR_ERROR_CODES.SELF_COORDINATION_EXHAUSTED` rather than the
  generic "all candidates excluded". The aggregate error thrown by
  `NetworkTransactor` preserves the ORIGINAL first-attempt cause so callers can
  diagnose the real problem.

Once remote peers become reachable, the node transitions out of solo mode
automatically as FRET discovers them. Persisted network state (HWM, FRET
table, and `servingPeers` — which peers in that table were seen serving this
network) carries across restarts when an `options.persistence` is supplied.
Without `servingPeers` a restored table would still give a self-only cohort
until every remembered peer reconnected and re-identified, and the node would
answer reads of blocks it lacks as absent rather than as unreachable.

#### Joining through bootstrap peers

`bootstrapNodes` is both where the node dials and a statement that those peers may hold what the
node is about to look for. The node dials them the moment it has started
(`BootstrapContactTracker` in `src/network/bootstrap-contact.ts`), and holds itself to the
statement in two ways:

- A lookup of who is responsible for a block that would come back with nobody but this node waits
  while a bootstrap peer is on its way into view: its dial, or identify on its connection, is in
  flight. The wait is bounded by `bootstrapContactTimeoutMs` (derived from `linkRoundTripMs`, 10 s
  when that is not declared) and is taken at most once per process; on a LAN it lasts a few tens
  of milliseconds.
- Until every bootstrap peer has been heard from at least once, the node does not conclude that a
  block it lacks was never created. Opening or creating a collection then fails with a
  `BlockUnavailableError` whose `reason` is `'cohort-unreachable'` instead of founding a second
  copy of a collection another machine already holds. The error is retryable: it clears once the
  peer answers.

A peer has been heard from once identify has settled what it is. A peer on another network, such
as a relay or another group's node used as infrastructure, refuses this network's identify, and
that refusal is its answer: the node then founds what it needs without waiting. What does keep a
node waiting is a peer it cannot reach at all, including one its own `connectionGater` refuses to
dial. So a peer that is gone for good should be taken out of `bootstrapNodes`, and a node meant to
found its own network before talking to anyone is built with an empty list and dials later. An
entry naming the node itself is ignored, so one list can be shared by every machine of a
deployment. With `options.persistence`, a bootstrap peer the node saw serving before a restart
counts as heard from after it.

#### Custom transports (including React Native)

By default, `createLibp2pNode()` uses TCP + circuit-relay transport.

To use non-default transports, pass `transports` (and typically `listenAddrs`):

```typescript
import { webSockets } from '@libp2p/websockets';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { createLibp2pNode } from '@optimystic/db-p2p';

const node = await createLibp2pNode({
    networkName: 'mynet',
    bootstrapNodes: ['/dns4/relay.example.com/tcp/443/wss/p2p/12D3...'],
    transports: [webSockets(), circuitRelayTransport()],
    listenAddrs: [],  // client-only; no incoming connections
});
```

To be reachable through a relay instead, listen on `<relay address>/p2p-circuit` (the relay's
full dial address, `/p2p/<relay id>` included). The node reserves a slot on that relay at start and
keeps it itself afterwards, re-reserving after the relay restarts, after the connection to it drops,
and across libp2p's routine renewal (`superviseRelayReservation` in `src/network/relay-reservation.ts`);
node creation still rejects if the relay cannot be reserved at all. A relay can also forget a
reservation while the connection to it stays open, which the node cannot see from its side, so it
re-sends its reservation request every 5 minutes by default: a relay that forgot it holds it again
within that interval, and `relayReservation.renewMs` changes the interval. A bare `/p2p-circuit`
listen address is left to the host, which then owns that reservation.

#### React Native

For React Native, import from `@optimystic/db-p2p/rn` instead of the root entrypoint.
The `/rn` entrypoint does **not** import `@libp2p/tcp`, so Metro/Hermes won't try to
bundle Node-only native modules. It requires `options.transports` explicitly:

```typescript
import { webSockets } from '@libp2p/websockets';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { createLibp2pNode } from '@optimystic/db-p2p/rn';

const node = await createLibp2pNode({
    networkName: 'mynet',
    bootstrapNodes: ['/dns4/relay.example.com/tcp/443/wss/p2p/12D3...'],
    transports: [webSockets(), circuitRelayTransport()],
});
```

Apart from that transport wiring, `/rn` exports exactly the same API as the root entrypoint,
so anything importable from `@optimystic/db-p2p` is importable from `@optimystic/db-p2p/rn`.
`test/entry-parity.spec.ts` fails if the two ever diverge.

RN environments (Hermes) need polyfills for globals that libp2p and its
dependencies expect. Install these early (e.g. in your app's entry file
before any other imports).

**Global polyfills** (patch `globalThis` before any library code):

| API | Required by | Notes |
|-----|-------------|-------|
| `crypto.getRandomValues()` | @noble/hashes, @libp2p/crypto | RN 0.76+ New Architecture provides natively; fallback via e.g. `react-native-get-random-values` |
| `crypto.subtle.digest()` | multiformats/hashes/sha2-browser, @optimystic/db-core (blob pieces) | Async SHA-256/SHA-512 — implement via @noble/hashes. Blob pieces hash through it whenever it exists (`defaultBlobDigest`), so a native implementation here, rather than a JavaScript one, is what makes storing and receiving blobs fast on a phone |
| `crypto.subtle` with Ed25519 (`generateKey`, `importKey`, `sign`, `verify`) | @libp2p/crypto | Optional, and what makes signature checks native. @libp2p/crypto probes for it once, when it is first imported, by calling `subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])`, so install it **before** that import and include `generateKey`: a later install, or a polyfill with `verify` alone, is not seen. Once the probe passes, signing and verifying both go through it, so `importKey` must take the `jwk` format (signing) as well as `raw` (verifying): a polyfill with `raw` alone passes the probe and then fails every signature this node makes. Without it every peer signature is checked by @noble/curves in pure JavaScript, which blocks the JS thread for each one. Inbound cohort-topic gossip, registers, re-attaches and withdraws are verified through it, so on a runtime without it they cost the same per check as the synchronous path |
| `structuredClone()` | @optimystic/db-core | JSON round-trip is sufficient. Still required: db-core calls it on ordinary read and write paths (applying an update to a block, for one), though never while a module loads |
| `Promise.withResolvers()` | @libp2p/utils, @chainsafe/libp2p-yamux, it-queue | ES2024 — simple shim |
| `AbortSignal.prototype.throwIfAborted()` | libp2p, @libp2p/circuit-relay-v2, it-pushable | DOM spec addition — simple shim |
| Timer `.ref()` / `.unref()` | undici | Wrap Hermes numeric timer IDs in objects with no-op `.ref()`/`.unref()` methods; patch `clearTimeout`/`clearInterval` to unwrap |
| `Event`, `CustomEvent`, `EventTarget` | libp2p, @libp2p/interface | Custom shim or npm `event-target-polyfill` |
| `Intl.PluralRules` | moat-maker | English-only ordinal/cardinal shim is sufficient |
| `TextDecoder` | multiformats, cborg, @optimystic/db-core, @optimystic/db-p2p, @optimystic/db-p2p-storage-rn | **multiformats and cborg construct it at module load, so without it the app fails at startup.** Optimystic's own packages construct it only on first use (see below), which does not make it optional. Stored values on the LevelDB backend (`@optimystic/db-p2p-storage-rn`) are decoded in native code and never reach it, but that backend still uses it to decode keys in listings and for journal recovery at open. Expo SDK 52+ provides it; bare React Native's Hermes does not. A UTF-8-only shim is sufficient |
| `WebSocket.prototype.bufferedAmount` | @libp2p/websockets | **RN declares the field but never assigns it, so it reads `undefined`.** See below — without this every WebSocket write hangs. |

**`WebSocket.bufferedAmount` deserves its own note, because the symptom does not look like a
missing polyfill.** React Native declares `bufferedAmount` as a type annotation with no
initializer and never assigns it, so at runtime it is `undefined`. `@libp2p/websockets` computes
back-pressure as `websocket.bufferedAmount < maxBufferedAmount`, and `undefined < n` is `false`,
so **every** send reports "cannot send more" and waits for a `'drain'` event. The drain check is
`bufferedAmount === 0`, which is also `false` forever, so the event never fires: the write parks
until the socket closes and then rejects with a bare `undefined`, which libp2p's upgrader reports
as a misleading `TypeError`.

A phone cannot listen, so WebSockets are how it reaches a drone or a relay. The practical result
is **no relay reservation and a node that is never dialable** — which matters most for exactly the
small topologies Optimystic supports: a two-phone cadre has no path to its partner except a relay
(see [architecture.md](../../docs/architecture.md)). Patch `bufferedAmount` to a real number
(tracking sent bytes, or simply `0` if your app never needs genuine back-pressure) before any
libp2p code loads. Reported downstream as
[gotchoices/sereus#11](https://github.com/gotchoices/sereus/issues/11), which carries the full
mechanism.

**Node.js built-in module shims** (via Metro `extraNodeModules` or bundler aliases):

| Module | Required by | Recommended shim |
|--------|-------------|------------------|
| `os` / `node:os` | @libp2p/utils | Custom shim: `networkInterfaces()` → `{}`, `platform()` → `Platform.OS` |
| `crypto` / `node:crypto` | multiformats/hashes/sha2 | Custom shim: `createHash()` via @noble/hashes |
| `stream` / `node:stream` | libp2p | `readable-stream` (npm) |
| `buffer` / `node:buffer` | libp2p, multiformats | `buffer` (npm) |

These four rows are known to be enough for a React Native build to accept the code: `yarn check:rn`
(the private `packages/rn-bundle-check` workspace) bundles the `/rn` entry with exactly these aliases
and the React Native 0.83 toolchain, then compiles the bundle with legacy Hermes. Its
`test/shim-table-parity.test.mjs` fails if its aliases and this table drift apart, so change them
together. It never runs the bundle, so the global polyfills above are not verified by it.

**Built-in (no polyfill needed):**
- `TextEncoder` — built-in to Hermes
- `BigInt` — built-in to Hermes since RN 0.70

Optimystic's own code does not require a global `Buffer` — it encodes with `uint8arrays`, and lint (`no-restricted-globals` in `eslint.config.js`) keeps it that way.

Optimystic's own code never touches `TextDecoder` or `structuredClone` while a module is loading: each `TextDecoder` is built the first time something decodes, and then reused. So importing `@optimystic/db-p2p/rn` (or db-core, or db-p2p-storage-rn) does not throw *because of Optimystic* on a runtime whose polyfill is not installed yet. **Both are still required polyfills**, and should still be installed before any other import: the third-party dependencies in the table construct `TextDecoder` at load and fail startup without it, and Optimystic needs both as soon as it decodes or applies an update. `NO_MODULE_SCOPE_TEXT_DECODER` in `eslint.config.js` keeps `TextDecoder` construction out of module scope in every package, and `test/module-load-globals.spec.ts` checks both globals at runtime (for the `/rn` entry's load path only, which includes db-core but not db-p2p-storage-rn). The spec loads the `/rn` entry in a fresh process and fails if any first-party module uses either global during the load.

Optimystic's own code also does not call `AbortSignal.timeout` or `AbortSignal.any`, call `Promise.withResolvers`, or construct `DOMException` — none of those are guaranteed under Hermes. (It does call `signal.throwIfAborted()`, which stays a required host polyfill per the table above because libp2p needs it anyway.) Every deadline is an explicit `AbortController` plus a timer, cleared on every exit path (see `dialRelay` in `src/network/relay-reservation.ts` and `RepoClient.processRepoMessage` in `src/repo/client.ts`, which hand-rolls the "abort on any of several signals" case rather than using `AbortSignal.any` or the `any-signal` package — the code comment there explains why). `no-restricted-syntax` in `eslint.config.js` keeps it that way. It also never calls `.unref()` on a timer directly: every call goes through `unrefTimer` (defined in `@optimystic/db-core`, re-exported here from `src/unref-timer.ts`), which skips the call where the handle is a number (browsers, React Native), and the same lint rule bans any other `.unref` access.

**Dormant, not yet reached:** `crypto.subtle` on React Native provides only `digest`. `@libp2p/crypto`'s ECDSA/RSA import-export and `@libp2p/keychain`'s AES-GCM call other `crypto.subtle` methods and would throw if a host application reached them; nothing in Optimystic's own code path does — peer identity uses Ed25519 through `@noble/curves`/`@noble/hashes`, not the platform `crypto.subtle`. Revisit if a host ever adds a feature that reaches `@libp2p/keychain` or a non-Ed25519 key type on React Native.

**Connection encryption runs in pure JavaScript unless you supply native crypto.** `@chainsafe/libp2p-noise` declares a `browser` field that maps its default crypto to `pureJsCrypto`, and Metro honours it, so on React Native every Noise handshake and every ChaCha20-Poly1305 frame is computed in JavaScript, where Node gets OpenSSL and WebAssembly. On an old phone that cost dominates a sync. Pass `noiseCrypto` with native primitives to avoid it; the value must implement all of Noise's crypto interface, so the usual shape spreads `noisePureJsCrypto` and overrides the hot functions. Both names are exported from this package, so the app need not depend on `@chainsafe/libp2p-noise` itself. Only local computation changes — the wire protocol is the same, so a node with native crypto talks to one without.

```typescript
import { createLibp2pNode, noisePureJsCrypto, type NoiseCryptoInterface } from '@optimystic/db-p2p/rn';

const noiseCrypto: NoiseCryptoInterface = {
    ...noisePureJsCrypto,
    hashSHA256: data => nativeSha256(data.subarray()),
    chaCha20Poly1305Encrypt: (plaintext, nonce, ad, key) => nativeSeal(plaintext.subarray(), nonce, ad, key),
    chaCha20Poly1305Decrypt: (ciphertext, nonce, ad, key, dst) => nativeOpen(ciphertext.subarray(), nonce, ad, key, dst),
};

const node = await createLibp2pNode({ /* … */ transports, noiseCrypto });
```

**A phone this slow also needs a patient connection monitor.** libp2p pings every open connection every 10 seconds and aborts it on the first ping whose reply is late. That deadline is 5 seconds by default, and a phone whose event loop is saturated by pure-JavaScript Noise misses it while perfectly healthy — so the connection is dropped, the phone re-dials, pays another handshake, and a sync never converges. Pass `connectionMonitor` to widen it. Measured on a phone at full device crypto cost, a sync that failed all 3 attempts on the stock setting passed 2 of 3 with only the relay configured, and 4 of 4 — about 90 seconds each, slow but correct — once the relay and the clients were both configured:

```typescript
import { createLibp2pNode, type Libp2pConnectionMonitorInit } from '@optimystic/db-p2p/rn';

const connectionMonitor: Libp2pConnectionMonitorInit = {
    pingInterval: 35_000,
    pingTimeout: { minTimeout: 30_000, maxTimeout: 30_000 }
};

const node = await createLibp2pNode({ /* … */ transports, connectionMonitor });
```

The value is libp2p's own connection-monitor init, passed through unchanged; unset leaves libp2p's defaults alone. The type is re-exported here so the app need not depend on `libp2p` itself.

**`pingInterval` has to be longer than the deadline, or the deadline does not apply.** The monitor opens a ping stream every `pingInterval` whether or not the previous ping has answered, and it pings on `/ipfs/ping/1.0.0` — the same protocol the `@libp2p/ping` service that every node here registers serves, and that service allows one outbound ping stream per connection. So the second ping to a peer that has not yet answered the first is refused before it leaves the phone, the monitor cannot tell that from a late reply, and it aborts the connection. A peer really gets `min(minTimeout, pingInterval)` to answer, so leaving the interval at its 10-second default caps a 30-second deadline at 10 seconds — which is what the measurement above actually ran with. `test/connection-monitor-ping-overlap.spec.ts` reproduces both halves on two real nodes.

**The answering side's ping timeout is the third bound.** Every node's `@libp2p/ping` service aborts an inbound ping stream after its own handler timeout — the timer covers the echo, waiting for the pinger to close, and the close itself — and the pinging node's monitor reads that reset as a dead peer and aborts the connection. So a peer's deadline is also capped at the handler timeout of the node it pings. That library fixes it at 10 seconds; here it now follows the declared deadline: unset, it is twice `connectionMonitor.pingTimeout.maxTimeout` (60 seconds for the shape above, never below 10) — twice libp2p's 60-second default `maxTimeout` when only `minTimeout` is declared, since that default is what caps the monitor then — and 10 seconds when `pingTimeout` declares neither bound. Set `pingHandlerTimeoutMs` to choose it outright; a declared value is used as given (`resolvePingHandlerTimeoutMs` in `src/rpc-deadline.ts`). The default assumes the peers pinging this node have the same monitor setting, as the advice below already does. The cost is that a stalled inbound ping stream is held that long.

**What the patient shape costs is how long a dead peer is held.** The next ping after a peer freezes is due within `pingInterval`, and then waits out `minTimeout`, so the connection is reclaimed within about `pingInterval + minTimeout` — a little over a minute for the numbers above. A large `maxTimeout` does not extend that; it is not a grace period, and the shape above sets it equal to `minTimeout`, which pins the deadline there.

**Slow relayed links: declare the round trip, and every deadline follows.** Opening a relayed connection costs about four link round trips (eight one-way delays; measured: 7.3 s at 900 ms one-way, 12.1 s at 1500 ms) when the dialer already has a connection to the relay. When it does not — the ordinary case for a node joining through an invitation, which dials through the inviter's relay — libp2p opens the relay connection first, inside the same per-address limit, and the whole open costs up to about 6.6 round trips when the dialer's leg to the relay carries most of the delay (`test/cold-relayed-dial-fits-the-address-limit.spec.ts`). That measurement leaves out the socket setup on the dialer's leg, one leg round trip each for TCP, a WebSocket upgrade and TLS under `wss`, so a real cold open costs up to about 8.6 round trips over WebSocket and 9.6 over `wss`, taking the leg's round trip to be at most the declared one. Opening a stream costs one more round trip even on a connection that is already open (`test/stream-open-costs-a-round-trip.spec.ts`); a node keeps the next stream to a peer it is talking to negotiated in advance (`src/network/prepared-streams.ts`), so a request in a busy spell skips it, but the first after a quiet spell pays it. The deadlines this package applies by default are sized for a LAN: its RPC clients give a dial 3 s, so a relayed connection cannot open above about 375 ms one-way, and above a 3 s round trip even an open connection fails every request that has to negotiate its stream; libp2p gives a connection 10 s at each end, and when only the listener's limit is exceeded the dialer's dial succeeds against a connection the listener has already discarded, so every stream on it dies with `Unexpected EOF`. Declare `linkRoundTripMs` — the slowest round trip, in milliseconds, between any two nodes that will talk to each other, relayed hops included — on every node, with the same value, and each deadline is derived from it (`resolveLinkDeadlines` in `src/rpc-deadline.ts`):

| Deadline | Derived as (`r` = `linkRoundTripMs`) | Why |
|---|---|---|
| RPC dial — cluster consensus, sync, dispute, block pushes | `max(3000, 11 × r)` | a cold connection open (10 r, below), then stream negotiation 1 r |
| RPC response, and block pushes' | `max(10000, 3 × r)` | request plus reply is 1 r; the rest covers payload and the peer's own work |
| libp2p `connectionManager.addressDialTimeout` | `max(6000, 10 × r)` | one address must carry a whole cold connection open, relay connection included (up to ≈ 8.6 r over WebSocket, 9.6 r over `wss`); libp2p applies it inside every dial, RPC dials included |
| libp2p `connectionManager.dialTimeout`, and FRET's `dialTimeoutMs` | `max(10000, 10 × r)` | governs every dial that carries no signal of its own, so never shorter than the per-address limit; FRET's maintenance redial always passes a signal, so the node hands it the same value as its whole-dial limit |
| libp2p `connectionManager.inboundUpgradeTimeout` | `max(10000, 5 × r)` | the listener's timer covers only its own upgrade, never the dialer's relay open: ≈ 4 r plus margin |
| `clusterPolicy.cohortQueryTimeoutMs`, when not declared | `max(1000, 3 × r)` | a read-path request over an open connection is 2 r |
| Stream hedge (`hedgeDelayMs`) | `max(250, 1.5 × r)` | a stream open on one connection to a peer that has not answered within this is hedged with the next open connection, then a fresh dial, without cancelling it, so one dead connection cannot strand a peer; stream negotiation is 1 r, so a merely slow connection keeps its chance |
| Dead connection (`deadConnectionDelayMs`) | `dial` | a stream open on an existing connection that stays pending for a whole RPC dial deadline has that connection aborted as dead (`open-stream:connection-dead`), on its own timer rather than the request's |
| FRET's maintenance deadlines, derived inside FRET (`resolveMaintenanceDeadlines` in `../Fret/packages/fret/src/service/maintenance-deadlines.ts`) | ping and announce `max(2000, 2 × r)`; neighbour snapshot `max(1000, 3 × r)`; stabilization phase 1 `max(3000, 5 × r)` (ping plus snapshot); whole tick `max(5000, 7 × r)` (phase 1 plus a ping); outbound maybe-act route budget `max(5000, 4 × r)` | a ping is stream negotiation plus the echo, 2 r; a ping that outlives its deadline is a strike against the peer, and strikes mark a live peer dead, which drops it from every cohort `findCluster` assembles |
| Rebalance push and confirm (`transferTimeoutMs`) | `max(30000, dial)` | never shorter than a dial |
| A host's `NetworkTransactor` `timeoutMs` (`transactionTimeoutMs`), not applied by the node | `max(30000, 4 × dial)` | a dial to a dead coordinator that runs out, a cold dial to the next, its cold dial to a cohort member, and the warm consensus round trips |
| A host's `NetworkTransactor` `retryBackoffBaseMs` (retry backoff base), and the node's first hold before re-sending a read-repair consult a silent cohort peer left unanswered | `r`, 0 when undeclared | the first wait before a retry of an unanswered request, doubling per further coordinator, and the first hold, doubling per consecutive silent consult up to the reconcile pass bound; a request given up on is usually still in this node's send queue, so a retry sent at once lengthens it. No floor: undeclared means no wait, and `rpcDeadlines` does not move it |

At a 3 s round trip that is a 30 s per-address limit and libp2p dial, a 33 s RPC dial, transfer and dead-connection delay, a 15 s inbound upgrade, a 10 s response, a 9 s cohort query, a 4.5 s stream hedge, a 132 s transaction budget, and for FRET a 6 s ping, a 9 s snapshot fetch, a 15 s stabilization phase 1, a 21 s tick and a 12 s route budget. The time an application's own admission checks take — a relay or a target deciding whether to accept the dialer — is not part of `r`: add it on top through three of the explicit overrides below, `connectionManager.addressDialTimeout`, `connectionManager.dialTimeout` and `rpcDeadlines.dialTimeoutMs`.

```typescript
const node = await createLibp2pNode({ /* … */ transports, linkRoundTripMs: 3_000 });
```

Every derived value floors at the one it replaces, so leaving the option unset keeps the LAN deadlines exactly. A value that is not a finite number above zero, or one so large that a derived deadline would overflow the 32-bit delay `setTimeout` accepts (above `MAX_LINK_ROUND_TRIP_MS`, about 13 hours), throws when the node is built rather than falling back to the LAN deadlines. An explicit per-deadline setting still wins over the derived value: `connectionManager: { dialTimeout, inboundUpgradeTimeout, addressDialTimeout }` (typed `Libp2pConnectionLimits`), `rpcDeadlines: { dialTimeoutMs, responseTimeoutMs }` (typed `RpcDeadlineDefaults`, either field alone), the `push*` fields of `spreadOnChurn` and `underReplicationDrain`, `clusterPolicy.cohortQueryTimeoutMs`, and a caller's own `dialTimeoutMs`. An `rpcDeadlines` value is used exactly as given, with no floor; the transfer deadline, the transaction budget and the dead-connection delay are derived from the dial deadline, so they follow an explicit one (the first two keeping their 30 s floor). The `push*` fields and a caller's own value still win over it. Keep `rpcDeadlines.dialTimeoutMs` no longer than `connectionManager.addressDialTimeout`, which libp2p applies to each address inside every RPC dial. A field that is not a finite number above zero throws when the node is built, as does a dial above `MAX_RPC_DIAL_TIMEOUT_MS` (about 5 days, so that four dials and a few seconds fit a 32-bit timer) or a response above 2^31 − 1. `connectionManager.dialTimeout` is checked the same way (above zero, at most 2^31 − 1), because FRET takes it too and refuses what libp2p alone would accept; the other two deadlines, `inboundUpgradeTimeout` and `addressDialTimeout`, reach libp2p unchecked. The resolved values are attached to the node as `node.linkDeadlines`, so a host that dials through the node — a `NetworkTransactor`'s `dialTimeoutMs`, its `timeoutMs` from `transactionTimeoutMs`, and its `retryBackoffBaseMs` — reads them there rather than restating a LAN number.

**A relay or bootstrap node has to be told how many machines may reach it.** The same `connectionManager` option carries three counts, which decide which inbound connections the node accepts at all: `maxConnections` (connections held before libp2p refuses any further inbound one), `inboundConnectionThreshold` (inbound connections per second accepted from one remote host, libp2p's default 5) and `maxIncomingPendingConnections` (inbound connections that may be mid-upgrade at once, libp2p's default 10). No link round trip derives a count, so the latter two are passed on only when set; `maxConnections` defaults to 16 rather than libp2p's own (300 on Node, 100 in a browser build), because the common node here is a leaf machine — often a phone — that talks to its cohort and a relay and nothing else, and every connection it holds costs it memory and keep-alive traffic. **A node many machines reach at once — a relay, a bootstrap node, a cluster coordinator — must raise `maxConnections`:** past the limit libp2p refuses the connection outright, logging `connection from … refused - maxConnections exceeded`, so a relay left at the default stalls the 17th peer trying to reach the network through it. Measured with 20 peers through one relay: at the default the relay refused 534 inbound connections in about 3 minutes and joins took 133–214 s; at 256 there were no refusals and joins took 31–56 s. The inbound side is not the only pressure on the count: a node also holds a connection per cohort member it is talking to, and `clusterSize` defaults to 10 against this 16, so a deployment that raises `clusterSize` much above it has to raise `maxConnections` too. The other two govern bursts of reconnections from one address — many machines behind one NAT, or one test host, all re-dialling after a relay restart, which the 5-per-second threshold refuses for the first few seconds. Each count must be a whole number at or above 1, or the node throws when it is built; a bootstrap peer's connection carries libp2p's `bootstrap` tag, which keeps it from being pruned first when the limit is reached.

**Set `maxTimeout` equal to `minTimeout`, and the deadline is exactly that.** `pingTimeout` is an adaptive-timeout init: the connection monitor reports each ping's duration back to it, and the next ping's deadline is 1.2 times the moving average of those durations (a ping that ran out its deadline is entered at twice its duration), held between `minTimeout` and `maxTimeout`. With the two equal, as above, the deadline is always exactly `minTimeout`. A `maxTimeout` left above `minTimeout` would let a slow reply widen the deadline for one ping before the next fast one brought it back — tolerance of a single slow ping, not a deadline that grows toward `maxTimeout`.

**Both ends need it:** a connection either peer's monitor gives up on is closed for both, so the relay the phone talks through has to be given the same setting.

See the [Sereus reference-app-rn](https://github.com/gotchoices/sereus/tree/master/packages/reference-app-rn/polyfills) for working polyfill implementations.

### Ring Transitions

Nodes automatically transition between rings based on capacity thresholds:
- **Move OUT** (to more granular ring) when > 85% capacity used
- **Move IN** (to broader ring) when < 40% capacity used

## Related Packages

- **[@optimystic/db-core](../db-core)**: Core database interfaces and local operations
- **[@optimystic/db-p2p-storage-fs](../db-p2p-storage-fs)**: Filesystem `IRawStorage` backend (Node)
- **[@optimystic/db-p2p-storage-ns](../db-p2p-storage-ns)**: NativeScript SQLite storage backend
- **[@optimystic/db-p2p-storage-rn](../db-p2p-storage-rn)**: React Native LevelDB storage backend
- **[@optimystic/db-p2p-storage-web](../db-p2p-storage-web)**: Browser IndexedDB storage backend
- **[@optimystic/quereus-plugin-optimystic](../quereus-plugin-optimystic)**: Quereus query-engine plugin and data access patterns
- **p2p-fret**: DHT implementation for peer discovery — an external package, not a workspace here

### Internal Architecture

For developers and AI agents working on internals, see [Internals Guide](../../docs/internals.md) for:
- Data flow diagrams (read/write/commit paths)
- Mutation contracts (which functions mutate vs clone)
- Key invariants and common pitfalls
- Type glossary and debugging tips
