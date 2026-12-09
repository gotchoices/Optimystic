description: Every message describing a group of machines carries each member's signing key, and the receiver's first act is to check that key against the member's identity — which means recomputing it from scratch. The key is therefore always derivable and never informative, so carrying it adds bytes and a chance to disagree, for nothing.
architecture: docs/internals.md#cluster-authentication
files: packages/db-core/src/cluster/structs.ts (`ClusterPeers`), packages/db-p2p/src/cluster/cluster-repo.ts (`verifySignature`), packages/db-p2p/src/cluster/peer-key-binding.ts (`peerIdBindsPublicKey`), packages/db-p2p/src/libp2p-key-network.ts (`findCluster`), packages/db-p2p/src/dispute/invalidation.ts, packages/db-p2p/src/cohort-topic/peer-sig.ts
tradeoffs: It changes a wire shape and touches the two signature-verification paths most of the system's safety rests on, to remove bytes nobody has complained about and a confusion nobody has hit — and `peerIdBindsPublicKey` already makes the field harmless, so a maintainer could reasonably say the check is cheaper to keep than the shape is to change.
----

# A group record carries a key its reader derives anyway

Noticed while planning the peer-id half of GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70) (`implement/a-cohort-members-key-comes-from-the-record-already-read`). Adjacent to that work and out of its scope.

## What is the case

A `ClusterPeers` entry — the per-member block of every cluster record on the wire — is `{ multiaddrs: string[], publicKey: string }`, where `publicKey` is the member's raw Ed25519 public key in base64url (`packages/db-core/src/cluster/structs.ts`).

A libp2p Ed25519 peer id **is** the multihash of that public key. So the receiver can compute the field's only legitimate value from the map key beside it — and it does exactly that, before trusting it. `ClusterRepo.verifySignature` reads `peers[peerId].publicKey`, then calls `peerIdBindsPublicKey(peerId, keyBytes)`, which decodes the id and compares the two byte for byte, rejecting on any mismatch. The field can therefore only ever hold one acceptable value, and that value is a pure function of data already present.

That makes the field, as it stands, three things at once:

- **wire bytes for nothing** — 43 base64url characters per member per record, on the two-phase-commit path that sends a record per member per phase;
- **a producer-side derivation for nothing** — `findCluster` decodes each member's id purely to fill it in, which is the measured cost the sibling ticket addresses by caching, rather than by removing the need;
- **a way for the record to be wrong** — a member can be described with no key, or with a key that does not match its id, and both are states the shape permits and the reader must handle. Each has its own rejection arm in `verifySignature` (missing key and binding failure both yield "reject without penalty"), and both arms exist only because the field exists.

Only Ed25519 identities ever pass the binding check, so the field carries no information for any identity type, not merely for most.

## What is wanted

A member's signing key is derived from the member's identity at the point of use, and the cluster record stops carrying it. Concretely, the expectations a solution should meet:

- **A member's key cannot disagree with its identity**, because there is nothing to disagree — the "wrong key for this id" and "no key for this id" states stop being representable, rather than being detected.
- **A member whose identity names no usable key is still refused, and still without penalty.** That is the arm a non-Ed25519 member falls into today via the binding check; after the change it is the arm "the id names no Ed25519 key" falls into. The distinction matters: a refusal that penalizes an unproven identity is a framing vector, and the existing code is careful about it.
- **The existing residual stays understood, not quietly changed.** The `NOTE:` in `verifySignature` records that an attacker can attach a victim's *real* key with a garbage signature and trip an `InvalidSignature` penalty on the victim. Deriving the key from the id rather than reading it does not close that — it is the same key either way — so the note must survive, correctly worded, wherever the key comes from.
- **The same question is asked of the neighbouring paths before anything changes.** The dispute path (`packages/db-p2p/src/dispute/invalidation.ts`) derives a challenger's and an arbitrator's key from their ids already, with no field to check; the cohort-topic substrate (`packages/db-p2p/src/cohort-topic/peer-sig.ts`) does the same. So the cluster record is the outlier, and whether the end state is "one shared derivation helper, three callers" or something narrower is part of the design, not settled here.

## What this is not

**Not a performance ticket.** It removes a producer-side derivation but replaces the reader's check with a derivation of its own, so the per-commit decode count is roughly unchanged. The measured cost of the producer side is already handled by `implement/a-cohort-members-key-comes-from-the-record-already-read`, which this would make redundant rather than build on — if this ever lands, that ticket's `PeerStoreRecord.id` field loses its only consumer and should go with it.

**Not urgent, and not a defect.** `peerIdBindsPublicKey` is a correct gate and nothing is known to get past it. This is the shape being wrong, not the behaviour.

## Worth knowing before picking it up

- `AGENTS.md` says wire compatibility is not yet a constraint in this repository, which is the main thing that makes the change thinkable at all.
- `peerIdBindsPublicKey` exists to gate exactly this field. If the field goes, that function's reason to exist goes with it, and whatever replaces it is a *derivation* ("the key this id names, or none") rather than a *predicate* — a different shape with a different name.
- The `multiaddrs` half of the same entry is genuinely informative and is the reason the map exists (see `docs/internals.md` § Third-Party Address Learning). Nothing here touches it.
