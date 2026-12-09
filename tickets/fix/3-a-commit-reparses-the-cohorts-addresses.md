description: Every cluster record a commit sends or receives carries the cohort's addresses, and each record's addresses are parsed (twice) and written into libp2p's peer store again even when nothing changed. One small commit among three machines parses about 790 addresses and 113 peer ids and makes 48 peer-store writes; on a Galaxy S7 that is about 2 s of a save. An unchanged cohort should cost close to nothing per commit.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/src/libp2p-key-network.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/cluster/service.ts, packages/db-p2p/src/cluster/client.ts, packages/db-p2p/src/repo/client.ts, packages/db-p2p/test/peer-address-book.spec.ts, docs/internals.md
difficulty: medium
----

GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70). The issue body has a Node repro (needs Sereus packages) that counts calls with V8 precise coverage, and a Hermes CPU profile from a Galaxy S7.

## What was measured

Per small commit (one row plus three child rows, cohort of three, Optimystic 1.30.0), commit window minus an idle window of the same length:

```
     8.0  mergeRecordPeerAddresses  (peer-address-book.js)
    16.0  mergePeerAddresses        (peer-address-book.js)
    72.4  validMultiaddrStrings     (peer-address-book.js)
   790.8  multiaddr                 (@multiformats/multiaddr)
   112.8  peerIdFromString          (@libp2p/peer-id)
    48.0  peerStore.merge           (@libp2p/peer-store)
```

On the S7 profile: multiaddr parsing 1,266 ms called from `peer-address-book` < `libp2p-key-network`, base-x decoding 254 ms from `peerIdFromString` in `libp2p-key-network`, `@chainsafe/is-ip` 367 ms under the same multiaddr path. The addresses did not change during the run.

## What is known from reading

- `mergePeerAddresses` in `packages/db-p2p/src/peer-address-book.ts` validates with `validMultiaddrStrings` (one `multiaddr()` parse each, in `isCarriableMultiaddrString`) and then parses each kept string again with `multiaddr(a)` for the merge, then sends `peerStore.merge` unconditionally.
- Its callers: `Libp2pKeyPeerNetwork.recordPeerAddresses` (fed by `mergeRecordPeerAddresses` from `ClusterService` and `ClusterClient` for every record, and by redirects in `RepoClient`/`ClusterClient`), the `recordPeerAddresses` component in `createLibp2pNodeBase`, and `arrival-push-send.ts`.
- 8 records × 16 merges accounts for only part of the 790 parses. The rest likely comes from the producer side (`publishableAddrsForPeer`, `unionPublishableAddrs`, `Libp2pKeyPeerNetwork.parseMultiaddrs`, `findCluster` building each record's peer map) and from `peerIdFromString` calls in `libp2p-key-network.ts`. Establish where the remaining calls come from before designing.

## Fix stage

1. Reproduce the count without Sereus: a db-p2p test (or a counting script under the scratch area, not committed if it is only a measurement) that runs a few commits on a small real mesh (`packages/db-p2p/test` has two- and three-node fixtures) and counts `multiaddr()`, `peerIdFromString` and `peerStore.merge` calls per commit. Attribute every call site.
2. Design the fix at the address book, not per caller. Candidates the reporter suggested, to be judged:
   - Skip a merge whose (peer, address set) equals the last one this node merged for that peer, remembered in a bounded per-peer map (an `LruMap`, like the protocol-merge throttle's), cleared on peer deletion and when libp2p reports the peer's record changed. Must stay correct when the peer store loses addresses on its own (address ageing): a remembered set must not stop a later merge from putting an address back for long. A time bound on the memory, as the throttle has, is one answer.
   - Parse each string once per call (validate and keep the parsed `Multiaddr`), and cache parsed `Multiaddr` / `PeerId` per string in a bounded map where the same strings recur.
   - Keep parsed forms in what cohort assembly returns.
3. Keep the existing bounds and trust rules in `mergePeerAddresses` (`MAX_MERGED_ADDRS_PER_PEER`, `MAX_LEARNED_PEERS_PER_RECORD`, self skip, logging of rejected merges) exactly as they are; a cache keyed on attacker-supplied strings needs a size bound.
4. Write the implement ticket(s) with the measured before-counts, the target (an unchanged cohort costs no merges and no repeated parses per commit after the first), and the edge cases: a peer whose addresses really change (a phone moving networks) must be merged promptly; two peers with overlapping strings; a record carrying more than the per-peer cap; a node restart (empty memory, so the first commit merges as today); interaction with `throttleProtocolMerges` and `filterStorageClaimMerges`, which also wrap `peerStore.merge`.

## TODO

- Reproduce and attribute the counts.
- Choose the design; write implement ticket(s) with the measurement as the test of success.
