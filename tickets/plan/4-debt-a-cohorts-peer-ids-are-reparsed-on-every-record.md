description: Machine identities travel between machines as text, and the code decodes that text back into an identity every time it touches it — about seventy times per save for the same three or four machines. Carry the decoded identity instead of the text so each one is decoded once.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/src/libp2p-key-network.ts, packages/db-p2p/src/network/peer-record-cache.ts, packages/db-p2p/src/repo/cluster-coordinator.ts, packages/db-core/src/network/i-peer-network.ts
tradeoffs: It is the smallest of the three costs GitHub #70 turned up, the two bigger ones are already fixed, and converting an identity-shaped string to a parsed identity reaches across the db-core network interface and both protocol clients — a wide diff for a benefit nobody has measured on a phone since the bigger fixes landed.
----

Residue from GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70), separated out in `fix/a-commit-reparses-the-cohorts-addresses`. The address half of that issue is handled by `implement/a-commit-skips-the-cohorts-unchanged-address-merges` and `implement/a-parsed-address-is-not-stringified-and-reparsed`; this is the peer-id half, which is the same kind of waste at a different boundary and is smaller.

## What was measured

Three real libp2p nodes over loopback in one process, `clusterSize: 3`, a four-row `Tree.replace` as one commit, counted after a warm-up commit; `peerIdFromString` counted by a temporary counter in the vendored `@libp2p/peer-id` factory, bucketed by the calling stack frame; sum over all three nodes, per commit:

```
   114  peerIdFromString()  total
    40    mergeRecordPeerAddresses   — one per peer-map entry, on every record that passes through
    38    peerIdBindsPublicKey       — signature validation; real crypto work, NOT this ticket
    24    Libp2pKeyPeerNetwork.findCluster
     8    ClusterCoordinator.requestMember
     4    PeerRecordCache.fetch
```

On a Galaxy S7 the reporter's Hermes profile attributed 254 ms of base-x decoding to `peerIdFromString` in this path, against 1,266 ms of multiaddr parsing — so roughly a fifth of the cost the two address tickets address, for the same three cohort members over and over.

## Why it happens

A peer identity crosses every seam in this stack as a string, and each consumer parses it back:

- `ClusterRecord.peers` is keyed by peer-id string, so `mergeRecordPeerAddresses` parses each key on every record — eight record traversals per commit, each re-parsing the same two or three cohort members. After the merge memo lands this parse happens *before* the memo is consulted, so it survives a skipped merge entirely.
- `findCluster` holds the cohort as the strings FRET hands it and parses each one purely to read `remotePeerId.publicKey?.raw` for the record's `publicKey` field. The public key is derivable from the id and never changes.
- `PeerRecordCache` keys its entries by string and parses the id again inside `fetch` for the `peerStore.get`.
- `recordPeerAddresses?(peerId: PeerId, …)` on `IPeerNetwork` (`packages/db-core/src/network/i-peer-network.ts`) takes a parsed id, so both record ingress points must parse before they can call it, and `ClusterClient`/`RepoClient` parse a redirect target's id for the same reason.

The honest fix is representational, the way the sibling ticket treats addresses: carry the parsed identity (or a derived public key) alongside or instead of the string from the point it is first parsed, rather than re-deriving it at each use. A bounded memo over `peerIdFromString` would also work and is far smaller, but it is a cache over attacker-supplied strings standing in for a representation that is simply wrong, and it would need its own size bound and its own justification.

## Why it is deferred rather than filed into the active lane

The two address tickets remove roughly 85% of the per-commit parsing cost #70 reported. What is left is worth doing but is not what makes a save slow, and the clean version of it reaches across `db-core`'s network interface, both protocol clients, the key network and the cluster record shape — a wide change for a benefit that should be re-measured on a phone **after** the address work lands, not assumed from today's profile. If that re-measurement shows peer-id decoding still material, promote this; if it does not, the right outcome may be to close it.

Requirements if it is taken up: the cohort's identities are parsed once per commit rather than once per use; the signature-validation parses in `peerIdBindsPublicKey` are left alone, since they are genuine crypto on a different path; and nothing weakens the rule that an unparseable id from a record is logged and skipped rather than thrown on (`mergeRecordPeerAddresses` counts candidates, not successes, so a record full of garbage ids cannot spend unbounded work).
