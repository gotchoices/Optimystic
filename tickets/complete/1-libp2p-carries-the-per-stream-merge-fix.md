description: libp2p used to rewrite what a node knows about the other machine on every network stream, which cost a noticeable share of a phone's processor. The upstream fix has shipped, so we upgraded to it and deleted the stopgap we were carrying.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/package.json, packages/quereus-plugin-optimystic/package.json, packages/substrate-simulator/package.json, yarn.lock, scripts/shared-majors.cjs, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/network/storage-claim-filter.ts, packages/db-p2p/src/network/storage-protocols.ts, packages/db-p2p/src/network/prepared-streams.ts, packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/test/libp2p-merges-protocol-per-connection.spec.ts, packages/db-p2p/test/storage-claim-filter.spec.ts, packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts, docs/internals.md, docs/debugging.md
----

Decided `maintainer, 2026-12-09`: the step this ticket waited on is done — libp2p/js-libp2p#3692 is merged and released in libp2p 3.5.4 (2026-12-04). Raised libp2p to `^3.5.4`, removed the stopgap, and checked that every `@libp2p/*` dependency resolves on one `@libp2p/interface`.

# libp2p carries the per-connection merge fix — complete

## What shipped

`libp2p` moved from `^3.3.11` to `^3.5.4` in `packages/db-p2p`, `packages/quereus-plugin-optimystic` and `packages/substrate-simulator`. `Connection.recordProtocol` in the installed release keeps a per-connection set of protocols it has recorded and merges each into the remote peer's peerStore record only until one merge resolves, so the merge is once per connection and protocol on each end instead of once per stream. The stopgap that capped the per-stream merges at one a minute per peer and protocol — module, spec and installation — is deleted. `filterStorageClaimMerges` stays: `onIncomingStream` still merges before it looks up the handler, so without it a peer that merely sends this node a storage request would still be recorded as serving storage.

The premise spec was inverted rather than deleted (`test/libp2p-merges-protocol-per-connection.spec.ts`, a git-tracked rename): same two real loopback nodes, now pinning one merge per end and the merge's shape, with its two failure modes documented. The upgrade also split `@libp2p/interface` across two minors, which `yarn dedupe` collapsed onto one; the "minor drift is allowed" paragraph in `scripts/shared-majors.cjs` now says why the workspaces declare the floor.

## Review findings

The implement-stage diff is `ticket(implement): libp2p-carries-the-per-stream-merge-fix`.

### Fixed in this pass

- **`yarn lint:docs` failed at the implement commit.** `docs/internals.md` pointed at the deleted module by its backticked repo path, which the citation check rejects ("does not name any tracked file"). The handoff reports this check as passing; it does not pass on that text. The sentence now names the commit that removed the module instead, and `check-doc-citations` reports 49 documents, 917 anchored citations, 962 file mentions and 892 links all resolving.
- **A dangling reference to a deleted constant.** `peer-address-book.ts`'s `MERGED_ADDRS_TTL_MS` comment still justified its one minute by matching `PROTOCOL_MERGE_INTERVAL_MS`, which went with the throttle. Now cites `PEER_RECORD_TTL_MS` alone.
- **The upgrade moved `@libp2p/peer-store` 12.0.28 → 12.0.35, and that invalidated a measured claim the handoff does not mention.** Two places — `docs/internals.md` § Third-Party Address Learning and the `mergedOffers` header in `peer-address-book.ts` — said `merge` "re-encodes it and writes it back **unconditionally**, `#saveIfDifferent` names only the `updated` flag", and counted 32 protobuf encodes and 32 datastore writes for a commit. In 12.0.35 `#saveIfDifferent` encodes and writes only when the record changed, when an address's `observed` stamp moved, or once per `maxPeerAge / 10` (36 min) to refresh `updated`. The write lock, the decode and both record rebuilds are unchanged, so the 548-of-1032 `multiaddr()` parse measurement and the whole justification for the address memo stand; the encode and write counts do not. Both passages now say which version each half was measured on.
- **The knowledge the throttle's deletion lost.** The deleted module documented a second duty of the per-stream merges: each stamped the record's `updated`, which is what kept a long-lived connection's peer from being evicted on read once `updated` passed `maxPeerAge` (6 h) with no address observed inside `maxAddressAge` (1 h). Merging once per connection leaves that unrefreshed for the life of the connection, and nothing in the implement pass says why that is safe. It is safe, and the same upgrade is why: `@libp2p/peer-store` 12.0.35 adds `markConnected`, which treats a peer with an open connection as unexpired however old its stamp, stamps the record from `markDisconnected` via `touch`, and refreshes `updated` on any merge once per `maxPeerAge / 10`. 12.0.28 has none of that (checked against both versions in the Yarn cache). The two halves cannot come apart — no workspace here declares `@libp2p/peer-store`, and libp2p 3.5.4 requires `^12.0.35` itself. Recorded in the internals paragraph, since it is the argument for the deletion.
- **Two stale wrapper references** in the same internals paragraph, left behind by the deletion: "not a wrapper on `peerStore.merge` beside the **two** below" (there is one now) and "cannot hook `peerStore.delete` the way the protocol-merge throttle does".
- **A latent race in the premise spec.** It opened both streams and only then asserted exactly one merge per end. `recordProtocol` adds to its recorded set *after* the merge resolves, so a second stream that negotiates while the first merge is still pending merges again — a second merge that says nothing about whether libp2p records per connection or per stream, and a spec that fails for the wrong reason. The loop now waits for the listener's handler per stream, which is the point after the mark is set. Static, not observed: five runs of an unserialized variant over loopback with an in-memory datastore gave one merge per end every time; a slower store is where it would bite.
- **Stale premises in an open sibling ticket.** `fix/2-a-learned-address-expires-after-an-hour-and-cannot-be-relearned` named `throttleProtocolMerges` twice as live code a fix must not confuse, cited `to-peer-pb.js` by line number with the 12.0.28 source text, and called this ticket `blocked/`. Corrected, including the one thing that mattered for it: 12.0.35 rewrites that stamping step as a lookup map instead of a per-address scan but preserves exactly the same `observed` values, so the defect that ticket describes is unchanged.
- **Source hygiene.** One run-on comment line in `unchanged-cohort-merges-nothing.integration.spec.ts` reflowed. No file in the diff grew: `storage-claim-filter.ts` is 104 lines, `peer-address-book.ts` 618, the premise spec 106, and `libp2p-node-base.ts` lost an import and four comment lines (`wc -l`).

### Checked, nothing to change

- **The upstream fix is in, and the filter is still load-bearing.** Read `Connection.recordProtocol` and both call sites in the installed 3.5.4: `onIncomingStream` still merges before `registrar.getHandler`, so the receiving end would still record a requester's storage protocol. The handoff's reading of the dropped merge is right too — the filter resolves rather than throwing, so libp2p adds the protocol to its recorded set and does not retry on the next stream.
- **The key network's record cache is unaffected.** `#saveIfDifferent` still computes its `updated` flag by `peerEquals`, so an unchanged merge still emits no `peer:update`, which is what `prepared-streams.ts` claims and what `peer-record-cache.ts` rests on.
- **The lockfile dedupe.** The handoff flags it for a reviewer: `yarn dedupe` dropped 23 duplicate resolutions beyond `@libp2p/interface`. Every one is a collapse of two ranges within one major onto the highest version already resolved (`@types/node` 25.1.0→25.2.0, `uint8arraylist@^2.4.3` 2.4.8→2.4.9, `lru-cache`, `semver`, `yaml`, and nine `@libp2p/*` satellites), and the deliberate uint8arraylist 2-and-3 split that `shared-majors.cjs` documents is still there. Validated by the suites below rather than by inspection alone; not worth splitting out, since narrowing it would mean re-splitting `@libp2p/interface`.
- **Workspaces declaring `@libp2p/interface@^3.3.0` against a resolved 3.4.0.** Defensible as the implementer argues: the floor is satisfiable, a fresh install resolves both descriptors to the same highest 3.x, and `check-libp2p-majors` reports 6 guarded packages on 6 installed versions.
- **A new upstream address cap.** 12.0.35 limits a remote peer's stored addresses to 100 (`MAX_ADDRESSES`); this repository's own `MAX_MERGED_ADDRS_PER_PEER` is 8, so nothing here comes near it.
- **The 3.3.11 version stamps elsewhere**, which the handoff lists as a known gap: `libp2p-node-base.ts`, `network/relay-reservation.ts` and four spec headers. Each reads as a measurement or an observation made at that version, which is what it is, and the specs pinning those premises pass on 3.5.4. Re-stamping means re-measuring; left alone deliberately.
- **Not re-measured on a phone.** The ~7% of the JavaScript thread on a Galaxy S7 is not confirmed recovered, only that libp2p merges once per connection. The ticket listed that measurement as optional and the internals paragraph says the parse figure above it has not been re-measured, so the claim in the tree is honest about what is known.

### Tickets filed, tripwires

None of either, and both for a reason. Nothing in the pass reached the filing bar: every finding was a doc or comment claim falsified by the upgrade, a stale reference the deletion left, or a spec hardening — all fixed here, none naming a class-level invariant or an unserved anchor. No finding was conditional ("fine now, only matters if X"), so there was nothing to park as a `NOTE:` either. The two accepted-tradeoff `NOTE:`s in `peer-address-book.ts` that named the throttle were rewritten by the implement pass, not re-argued: neither one's revisit condition has tripped.

### Tests

No new test. The premise spec's stream loop is hardened as described, and that spec remains the only guard that the upgrade bought what the ticket claimed — correct layer (two real libp2p nodes, no wrapper installed), one behaviour. The deleted throttle's own behaviour spec went with the module, which is right: it tested code that no longer exists. Nothing else in the diff needed a test — the upgrade itself is a version range, and the storage-claim filter's behaviour is already pinned by `storage-claim-filter.spec.ts`.

## Validation

- `yarn lint` — clean; `yarn typecheck` (root, all workspaces) — clean
- `yarn lint:docs` — 49 documents, 917 anchored citations, 962 file mentions, 892 links, all resolving
- `yarn lint:deps` — `check-libp2p-majors: 6 guarded packages, 6 installed versions`; `check-undeclared-deps: 1333 files across 13 packages`
- `yarn check:rn` — passed (Metro bundle 28.9 s, hermesc compile 13.9 s), after rebuilding db-p2p's `dist`
- `yarn workspace @optimystic/db-p2p run test` — 3975 passing, 105 pending
- `yarn workspace @optimystic/quereus-plugin-optimystic run test` — 1470 passing, 16 pending, plus `smoke ok quereus@6.1.0`
- `yarn workspace @optimystic/substrate-simulator run test` — 258 passing
- `yarn workspace @optimystic/db-p2p run test:integration` — 61 passing, 2 pending

No pre-existing failures surfaced.
