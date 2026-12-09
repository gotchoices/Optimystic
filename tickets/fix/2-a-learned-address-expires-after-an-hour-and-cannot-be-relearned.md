description: A machine learns how to reach another machine from the messages its peers send it, but an hour after it first learns an address that address silently stops being usable, and being told it again does not bring it back. A peer that can only be reached that way becomes permanently unreachable, with healthy-looking logs.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/libp2p-key-network.ts, packages/db-p2p/src/network/peer-record-cache.ts, packages/db-p2p/test/relay-third-party-address-gap.spec.ts, docs/internals.md
difficulty: medium
repro: verified
----

Found while investigating GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70) in `fix/a-commit-reparses-the-cohorts-addresses`. Not the cost problem that ticket is about — a correctness defect in the same mechanism, discovered because the investigation had to answer "can a skipped merge stop an address coming back?" and the answer turned out to be that the merge cannot bring it back either.

## What is wrong

Everything in `docs/internals.md` § Third-Party Address Learning rests on this: libp2p tells a peer's addresses only to the peers it is directly connected to, so a node learns a cohort sibling's address from its own protocol messages (`ClusterRecord.peers[*].multiaddrs`, a redirect payload's `addrs`) and writes it into libp2p's peer store through `mergePeerAddresses`. For a sibling reachable only through a circuit relay — a phone, a laptop behind NAT — that write is the only thing that makes the sibling dialable at all.

libp2p's peer store expires an address one hour after it was **first** written (`MAX_ADDRESS_AGE`), and **writing the same address again does not refresh it**. Once expired, the address is filtered out of every read of that peer's record, and no later `merge`, and no `patch` either, can put it back. The node is then exactly where the mechanism exists to prevent it being: it holds no address for the sibling, `findCluster` logs `findCluster:addressless-members`, and every dial fails instantly — except that now re-learning the address, which is the designed remedy, has no effect.

There is no self-heal while traffic continues. The peer store deletes a record only when `updated` is older than six hours **and** the record has no unexpired address; `updated` is refreshed by every write to the record, including our own repeated merges and libp2p's own per-connection protocol merges, so a cohort sibling we keep being told about never ages out of the store and never gets a clean slate.

## How it was verified

Against `@libp2p/peer-store` as vendored under `packages/db-p2p/node_modules` (`maxAddressAge` lowered to 500 ms so the hour is observable, `maxPeerAge` left long):

```
immediately after merge, addrs = [ '/ip4/10.0.0.7/tcp/4001' ]
after ageing,            addrs = []
after RE-MERGE of the same address, addrs = []
after PATCH  of the same address, addrs = []
after merging a NEW address,  addrs = [ '/ip4/10.0.0.8/tcp/4001' ]
```

A *different* address merges normally, which rules out the record being broken or deleted: it is specifically the previously-known address that cannot be restored.

The mechanism, read from the same vendored copy: `toPeerPB` (`dist/src/utils/to-peer-pb.js`) stamps each address it is about to write with the `observed` it finds for those same address bytes in `options.existingPeer.peerPB.addresses`, falling back to `Date.now()` — the **raw** stored protobuf, which still holds the expired entry with its original `observed`. (Read on `@libp2p/peer-store` 12.0.28; 12.0.35, which libp2p 3.5.4 pulls, builds a lookup map of those stamps instead of scanning per address, and preserves exactly the same ones, so the defect is unchanged.) So the re-written address carries the original stamp. `pbToPeer` (`dist/src/utils/bytes-to-peer.js:35`) then filters every read by `observed > Date.now() - maxAddressAge`, so the address stays invisible. The `?? Date.now()` fallback is reached only for an address whose bytes are not in the stored record at all, which is why a new address works and a returning one does not. `'merge'` and `'patch'` both go through that same stamping step, so neither strategy escapes it.

## What a fix has to decide

The defect is in a dependency's semantics, so the remedy is a choice between local workarounds, and the choice is what this ticket is for. Nothing has been judged yet; these are the candidates the investigation surfaced.

- **Reset the stamp by removing the stored entry first.** A `peerStore.patch` with an address list that omits the returning address, then a `merge` that includes it, would make `toPeerPB`'s lookup miss and stamp it `Date.now()`. Needs checking: whether the omitted address really leaves the raw protobuf (`patch` replaces the address list, so it should), and whether doing this routinely would clobber addresses libp2p itself put there. Note `filterStorageClaimMerges` already wraps `peerStore.merge`, so a two-step write must not confuse it.
- **Only do it when it is needed.** The condition is cheap to detect: we are about to merge an address that a read of the peer's record does not report. `Libp2pKeyPeerNetwork` already reads records through `PeerRecordCache`, and `mergePeerAddresses` would need that read, which it does not do today — weigh the added read against doing the two-step write unconditionally.
- **Raise `maxAddressAge` for this node's peer store.** libp2p's `peerStore` accepts it; a value past the record's own six-hour expiry would make the address outlive the record instead of outliving its own validity. One line, but it changes the ageing of every address the node holds, not just learned ones, and it does not fix the case — it moves the hour.
- **Report upstream.** Preserving the original `observed` for an address that has already expired looks unintended: it makes an address permanently unrestorable while leaving a never-before-seen address restorable. Worth an issue against `js-libp2p` regardless of which local workaround lands, in the same shape as libp2p/js-libp2p#3692, which was accepted and shipped in libp2p 3.5.4 (tracked here by `libp2p-carries-the-per-stream-merge-fix`, now complete).

Whatever is chosen must keep the trust boundary and the caps in `mergePeerAddresses` exactly as they are (`MAX_MERGED_ADDRS_PER_PEER`, `MAX_LEARNED_PEERS_PER_RECORD`, the self skip), and must not let an attacker-supplied address list cost more writes than it does now.

## Relationship to the other #70 tickets

Independent of `implement/a-commit-skips-the-cohorts-unchanged-address-merges` and `implement/a-parsed-address-is-not-stringified-and-reparsed`, and neither blocks nor is blocked by them. That memo remembers an offer for at most a minute, far inside the hour, so it neither causes this nor makes it worse — and this finding is the reason that ticket can state plainly that a repeat merge buys nothing.

## Fix stage

- Reproduce at the db-p2p level rather than against the vendored library alone: a spec that merges an address through `mergePeerAddresses`, advances past a lowered `maxAddressAge`, merges the same address again, and shows the peer reads as addressless. `test/relay-third-party-address-gap.spec.ts` is the closest existing fixture — it pins the libp2p-level premise this whole mechanism rests on, and is the natural place for the companion assertion. Check first whether this node's peer store's `maxAddressAge` is reachable from `NodeOptions`; if it is not, that is itself part of the answer.
- Establish how a relay-only cohort sibling behaves in practice over the hour boundary: does an intervening successful connection refresh the stamp (identify's `patch` goes through the same stamping step, so probably not), and does the under-replication / read-repair path mask the symptom or just slow it down?
- Judge the candidates above and write the implement ticket with the chosen remedy, the condition it triggers on, and the edge cases: a peer whose address genuinely changed inside the hour, a peer with a mix of expired and live addresses, an address libp2p put there itself, and the interaction with `filterStorageClaimMerges`, which wraps `peerStore.merge`.
- Decide whether an upstream issue is filed as part of this, and say so in the implement ticket so it is not forgotten once the workaround lands.

## TODO

- Reproduce at the db-p2p layer and establish the real-world window.
- Choose the remedy; write the implement ticket.
