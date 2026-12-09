description: libp2p used to rewrite what a node knows about the other machine on every network stream, which cost a noticeable share of a phone's processor. The upstream fix has shipped, so we upgraded to it and deleted the stopgap we were carrying.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/package.json, packages/quereus-plugin-optimystic/package.json, packages/substrate-simulator/package.json, yarn.lock, scripts/shared-majors.cjs, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/network/storage-claim-filter.ts, packages/db-p2p/src/network/storage-protocols.ts, packages/db-p2p/src/network/prepared-streams.ts, packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/test/libp2p-merges-protocol-per-connection.spec.ts, packages/db-p2p/test/storage-claim-filter.spec.ts, packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts, docs/internals.md, docs/debugging.md
difficulty: easy
----

Decided `maintainer, 2026-12-09`: the step this ticket waited on is done — libp2p/js-libp2p#3692 is merged and released in libp2p 3.5.4 (2026-12-04). Raised libp2p to `^3.5.4`, removed the stopgap, and checked that every `@libp2p/*` dependency resolves on one `@libp2p/interface`.

# libp2p carries the per-connection merge fix — implemented

## What changed

**The upgrade.** `libp2p` went from `^3.3.11` to `^3.5.4` in `packages/db-p2p`, `packages/quereus-plugin-optimystic` and `packages/substrate-simulator`. Verified in the installed tree that the fix is in: `Connection.recordProtocol` (`libp2p/dist/src/connection.js`) keeps a per-connection `recordedProtocols` set and calls `peerStore.merge(remotePeer, { protocols: [protocol] })` only until one merge for that protocol succeeds; `newStream` and `onIncomingStream` both go through it, and `onIncomingStream` still merges before `registrar.getHandler`.

**The stopgap is gone.** Deleted `packages/db-p2p/src/network/protocol-merge-throttle.ts`, its spec `packages/db-p2p/test/protocol-merge-throttle.spec.ts`, and its install call, import and comment in `createLibp2pNodeBase`.

**The storage-claim filter stays**, as the ticket's arm required: #3692 still records a dialer's storage protocol on the receiving end, once per connection, so a peer that merely sends this node a request would still read as serving storage. `isProtocolOnlyMerge` already lived in `storage-claim-filter.ts`, so nothing moved.

**The premise spec was inverted, not deleted** — renamed `libp2p-merges-protocol-per-stream.spec.ts` to `libp2p-merges-protocol-per-connection.spec.ts` (git-tracked rename). Same two real loopback nodes and two streams; it now asserts **one** merge per end rather than one per stream, and still asserts the merge's shape for the filter. Its header names both failure modes: a merge that moves off `peerStore.merge` or out of the `isProtocolOnlyMerge` shape (re-aim the filter), and one merge per stream again (the upstream fix was reverted — `git log` for `protocol-merge-throttle.ts` has the wrapper).

**A dependency split the upgrade exposed, and the fix for it.** libp2p 3.5.4 requires `@libp2p/interface@^3.4.0` while our workspaces declare `^3.3.0` and the other `@libp2p/*` satellites still ask for `^3.3.0` or `^3.0.0`. Yarn resolved two minors — 3.3.0 for our side and 3.4.0 under `libp2p` — and `yarn build` in db-p2p failed with exactly the structural-typing errors `scripts/shared-majors.cjs` exists to describe (`Types have separate declarations of a private property 'map'`, a `Transport` missing `[transportSymbol]`). Fixed with `yarn dedupe`, which collapses each range onto the highest satisfying version already resolved: the lockfile now holds **one** `@libp2p/interface`, 3.4.0, and `check-libp2p-majors` reports 6 guarded packages on 6 installed versions. Workspace declarations were left at `^3.3.0` (the floor, satisfiable by 3.4.0); the "minor drift is allowed" paragraph in `shared-majors.cjs` was updated to say that and why.

**Documentation.** Rewrote the two throttle paragraphs in `docs/internals.md` §Third-Party Address Learning into one about the upstream fix and one about the filter that remains, dropped the "pair of wrappers" aside, dropped the throttle row from `docs/debugging.md`, and updated the throttle sentence in the `PreparedStreams` header plus the stale wording in `storage-claim-filter.ts`, `storage-protocols.ts`, `peer-address-book.ts` (two accepted-tradeoff `NOTE:`s named the throttle), `storage-claim-filter.spec.ts` and `unchanged-cohort-merges-nothing.integration.spec.ts`.

## Tests

No new test. The one test change is the inversion above — the spec that pinned "once per stream" now pins "once per connection", at the same layer (two real libp2p nodes, no wrapper installed), which is the premise the storage-claim filter rests on. The deleted throttle's own behaviour spec went with the module.

## What to check

- `packages/db-p2p/test/libp2p-merges-protocol-per-connection.spec.ts` — that one-merge-per-connection is what we want pinned, and that its two documented failure modes say the right thing to a future reader. It is the only guard that the upgrade actually bought what the ticket claimed.
- The header of `storage-claim-filter.ts`: it now claims a dropped merge, because it resolves rather than throwing, makes libp2p mark the protocol recorded for that connection and not retry it on a later stream. That reading comes from `recordProtocol` adding to `recordedProtocols` after the awaited merge returns; it is a behaviour improvement (one dropped merge per connection instead of one per stream) but it is a claim about libp2p internals, not something a test of ours pins.
- `docs/internals.md` §Third-Party Address Learning, both new paragraphs, and the measured-parse sentence above them: the 96-of-1032 `multiaddr()` parse figure was measured on libp2p 3.3.11 with per-stream merges. Rather than restate a number that no longer holds, that sentence now says it was measured then, that the 80 peer-store parses are fewer now, and that it has not been re-measured. Re-measuring was not done.
- `yarn.lock` and `scripts/shared-majors.cjs`: the dedupe touched more than `@libp2p/interface` (it dropped 23 duplicate resolutions). Worth a reviewer's eye on whether collapsing those belongs in this ticket or in its own.

## Known gaps

- **Not re-measured on a phone.** The ticket listed that as optional; nothing here confirms the ~7% of the JavaScript thread is actually gone, only that libp2p now merges once per connection.
- **Version-stamped comments elsewhere still say 3.3.11.** `libp2p-node-base.ts:707` and `:2938`, `network/relay-reservation.ts:161`, and four specs' headers (`relay-reservation-seam`, `connection-monitor-node-wiring`, `address-dial-timeout-cuts-off-a-signalled-dial`, `cold-relayed-dial-fits-the-address-limit`) stamp measurements and libp2p-internals observations at 3.3.11. The specs that pin those premises all pass on 3.5.4, but none of the stamps was re-verified or re-measured, so they were left as the historical measurements they are. Re-stamping them means re-measuring, which is its own pass.
- **Full suites not run** (per `tickets/rules/testing.md`), and `yarn check:rn` not run — the react-native bundle check reaches `libp2p-node-base.ts`, whose import list lost one pure module, so there is no new bundle surface, but the bump moved libp2p's own code under it.

## Commands run

- `yarn install`, then `yarn dedupe` (after the interface split appeared)
- `yarn build` in `packages/db-p2p`; `yarn workspace @optimystic/quereus-plugin-optimystic run build`; `yarn workspace @optimystic/substrate-simulator run build`
- `yarn typecheck` (root) — clean
- `yarn lint:deps` — `check-libp2p-majors: 6 guarded packages, 6 installed versions — each on its expected major`; `check-undeclared-deps: 1333 files across 13 packages`
- `yarn lint:docs` — `49 documents, 917 anchored citations, 963 file mentions, 892 links — all resolve`
- `node --import ./register.mjs node_modules/mocha/bin/mocha.js test/libp2p-merges-protocol-per-connection.spec.ts test/storage-claim-filter.spec.ts` — 2 passing
- `node --import ./register.mjs node_modules/mocha/bin/mocha.js test/relay-reservation-seam.spec.ts test/connection-monitor-node-wiring.spec.ts test/address-dial-timeout-cuts-off-a-signalled-dial.spec.ts test/relay-third-party-address-gap.spec.ts test/peer-address-book.spec.ts` — 63 passing (the other libp2p-premise pins, run because the bump could have moved any of them)

No pre-existing failures surfaced.
