description: libp2p rewrites what a node knows about the other machine on every network stream, on both ends, even when nothing changed; on a phone that cost a noticeable share of the processor (GitHub #40). We capped it with a stopgap wrapper and sent the real fix upstream. Unblocked when a libp2p release includes libp2p/js-libp2p#3692; the stopgap is then deleted.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/network/protocol-merge-throttle.ts, packages/db-p2p/src/network/storage-claim-filter.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/test/protocol-merge-throttle.spec.ts, packages/db-p2p/test/libp2p-merges-protocol-per-stream.spec.ts, packages/db-p2p/src/network/prepared-streams.ts, packages/db-p2p/package.json, packages/quereus-plugin-optimystic/package.json, packages/substrate-simulator/package.json, docs/internals.md, docs/debugging.md
difficulty: easy
decision: done
decision-note: Confirmed by the maintainer: libp2p/js-libp2p#3692 is merged and released. libp2p 3.5.4 (2026-12-04) lists "stop rewriting the peer record on every stream (#3692)" in its release notes, with @libp2p/peer-store raised to ^12.0.35. Raise libp2p to ^3.5.4 and remove the stopgap as below; check the @libp2p/interface minor in scripts/shared-majors.cjs moves with it and that every @libp2p/* dependency resolves on one interface major (yarn lint:deps).
decided: maintainer, 2026-12-09
----

**Blocked: a dependency outside this repository.** Unblocks when a published `libp2p` release contains [libp2p/js-libp2p#3692](https://github.com/libp2p/js-libp2p/pull/3692) ("fix: stop rewriting the peer record on every stream"). As of 2026-10-31 the PR is open and unmerged; we depend on `libp2p` `^3.3.11`.

# libp2p carries the per-stream merge fix

## The problem

libp2p 3.3.11 merges each stream's protocol into the remote peer's peer-store record on every stream it opens or accepts (`Connection.newStream` and `onIncomingStream` in `libp2p/dist/src/connection.js`). The peer store decodes, rebuilds and rewrites the record even when the protocol is already listed. On a Galaxy S7 that was about 7% of the JavaScript thread (GitHub [#40](https://github.com/gotchoices/Optimystic/issues/40)); the connection monitor's ping alone costs six such rewrites a minute per connection.

## The upstream fix (the recommended path)

#3692 merges each protocol into the peer record once per connection rather than once per stream. That is the whole change this repository needs from upstream. Nothing else is proposed.

## The stopgap in place

`throttleProtocolMerges` in `packages/db-p2p/src/network/protocol-merge-throttle.ts`, installed by `createLibp2pNodeBase` before `node.start()`, wraps `node.peerStore.merge` and `delete`: a merge into a remote peer's record whose data is exactly one protocol reaches the store at most once a minute per peer and protocol; every other merge, and every merge into this node's own record, passes through. Its cost: a protocol that identify removes from a record can be put back by a later stream up to a minute late rather than at once. Landed by the completed ticket `protocol-merge-throttle`; described in `docs/internals.md` §Third-Party Address Learning.

`packages/db-p2p/test/libp2p-merges-protocol-per-stream.spec.ts` pins the libp2p behaviour on two real loopback nodes. It is expected to **fail** on the first libp2p release that carries #3692 — that failure is the signal to do the work below.

If upstream never takes the fix, the stopgap stays; it is self-contained and costs one map lookup per stream.

## Work here once it lands

- Raise `libp2p` in `packages/db-p2p`, `packages/quereus-plugin-optimystic` and `packages/substrate-simulator` package manifests to the release; run `yarn lint:deps` (the `@libp2p/interface` minor may move with it — see `scripts/shared-majors.cjs`).
- Delete `protocol-merge-throttle.ts`, its spec, and its install call in `createLibp2pNodeBase`.
- Invert `libp2p-merges-protocol-per-stream.spec.ts` rather than delete it: keep it asserting the merge's shape for the storage-claim filter (see the arm below), and the record written once per connection if that premise is worth guarding.
- Remove the throttle paragraph from `docs/internals.md` §Third-Party Address Learning (and its "only other code in front of the peerStore's writes" aside), the row in `docs/debugging.md`, and the throttle sentence in the `PreparedStreams` doc comment in `packages/db-p2p/src/network/prepared-streams.ts`.
- Optionally re-measure on a phone that the per-stream rewrite is gone.

## Arm (2026-11-17): the storage-claim filter is not part of the stopgap

Ticket `a-peer-is-judged-serving-only-by-its-own-identify` added a second wrapper over `peerStore.merge`, `filterStorageClaimMerges` in `packages/db-p2p/src/network/storage-claim-filter.ts` (installed in `createLibp2pNodeBase` right after `throttleProtocolMerges`), that drops a per-stream merge of this network's `cluster` or `repo` protocol into a remote peer's record, because libp2p's `onIncomingStream` merge makes a peer that merely sends a request read as serving storage. #3692 still merges once per connection on the receiving end, so that filter stays when the throttle is deleted. `isProtocolOnlyMerge` already lives in `storage-claim-filter.ts`, and the throttle imports it from there. When deleting the throttle, do not delete `libp2p-merges-protocol-per-stream.spec.ts` outright: keep its assertion that libp2p's per-stream (or per-connection) merge is in the `isProtocolOnlyMerge` shape, re-aimed at the filter (its header says so), and update the filter's header comment and `docs/internals.md` §Third-Party Address Learning, which name the throttle. `packages/db-p2p/test/storage-claim-filter.spec.ts` is the filter's own behaviour spec and stays.
