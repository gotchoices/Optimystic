description: One machine tells another how to reach the rest of the group. The listener used to work out each machine's identity from text before deciding whether it already knew those addresses — and in normal running it always does, so about forty of those calculations per save were thrown away. The identity is now worked out only when something is actually about to be written.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-core/src/network/i-peer-network.ts, packages/db-p2p/src/libp2p-key-network.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/cluster/service.ts, packages/db-p2p/src/cluster/client.ts, packages/db-p2p/src/repo/client.ts, packages/db-p2p/src/matchmaking/arrival-push-send.ts, packages/db-p2p/test/peer-address-book.spec.ts, packages/db-p2p/test/cluster-service-redirect.spec.ts, packages/db-p2p/test/peer-address-learning.spec.ts, packages/db-p2p/test/coordinator-cache-hint.spec.ts, packages/db-p2p/test/logger.spec.ts, packages/db-p2p/test/a-relearned-address-comes-back.spec.ts, docs/internals.md, docs/debugging.md
difficulty: medium
----

# A skipped address offer decodes no peer id — review handoff

The peer-id half of GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70). Built as specified by `implement/4-a-skipped-address-offer-decodes-no-peer-id`: the identity now crosses `IPeerNetwork.recordPeerAddresses` as **text** and is decoded once, inside `mergePeerAddresses`, on an offer it is about to write. Its sibling, `a-cohort-members-key-comes-from-the-record-already-read`, is independent and had not landed when this was built.

## What changed

`mergePeerAddresses` (`packages/db-p2p/src/peer-address-book.ts:828`) takes `peerIdStr: string` and runs in the specified order: cheap self compare → empty-addrs → no-`peerStore.merge` → **memo gate** → **`peerIdFromString`** → **canonical self compare** → validation, cap, log, memo `set`, `beforeMerge`, dispatch, repair window. The decode sits above `parseCarriableMultiaddrs` deliberately, so an unreadable id still costs no address parsing.

The two keys are separate variables with a comment naming which is which: `offeredKey` (the caller's spelling) addresses the **memo** — `offers.get`/`set`, `claimRepairWindow`, `forgetOffer` — and `peerKey` (canonical `PeerId.toString()`) is used for every log prefix, for `everyOfferedIsStored`/`addrTextAsStored`, for `restoreAgedOutAddresses` and for `beforeMerge`.

`MergePeerAddressesOptions.beforeMerge?: (peerKey: string) => void` fires immediately before the dispatch and nowhere else. `Libp2pKeyPeerNetwork.recordPeerAddresses` passes `peerKey => this.peerRecords.invalidate(peerKey)` and no longer invalidates on its own.

`mergeRecordPeerAddresses` stops decoding: no `try`/`catch`, no `WARN: record carried an unparseable peer id`, and `sink: (peerIdStr: string, addrs: string[])`. The `MAX_LEARNED_PEERS_PER_RECORD` cap, the `skipId` filter, the addressless skip and the candidate-counting rule are untouched.

Callers: `IPeerNetwork.recordPeerAddresses?(peerIdStr: string, …)` with its doc comment extended (why text, and the asymmetry with `connect(peerId: PeerId, …)`); `ClusterService`'s component type; the `libp2p-node-base.ts` resolver, now typed `(peerIdStr: string, …)` instead of `(peerId: any, …)`; both redirect sites pass `nextId.toString()`; and `matchmaking/arrival-push-send.ts` passes `target.peerId.toString()` — a call site the implement ticket's TODO did not list, and the third `mergePeerAddresses` ingress.

The warning is reworded to `WARN: unparseable peer id offered for address learning <id> <err>`: it no longer claims to come from a record.

## Measurement — the ticket's justification, and it landed on the predicted figure

`test/unchanged-cohort-merges-nothing.integration.spec.ts` (three real libp2p nodes over loopback, `clusterSize: 3`, a four-row `Tree.replace` counted after a warm-up commit), with a temporary counter in the vendored `@libp2p/peer-id` bucketed by calling frame:

| frame | before | after |
|---|---|---|
| `mergeRecordPeerAddresses` | **40** | **0** |
| `peerIdBindsPublicKey` | 38 | 38 |
| `Libp2pKeyPeerNetwork.findCluster` | 28 | 28 |
| `ClusterCoordinator.requestMember` | 8 | 8 |
| `Libp2pKeyPeerNetwork.findCoordinator` | 1 | 1 |
| **total** | **115** | **75** |

The predicted "114 → about 74" holds. Across six after-runs the total varied 70–75 (`PeerRecordCache.fetch` moves between 0 and 9, `findCluster` between 24 and 28); the 40 in the target bucket reproduced exactly on every before-run.

**How the "before" column was obtained, since a reviewer will want to know:** by a temporary env-gated line in `mergeRecordPeerAddresses` that performed the decode the old code performed per candidate and discarded it, rather than by a second checkout. That is exact rather than approximate because the measured commit dispatches **zero** address merges (the spec asserts it), so `mergePeerAddresses`'s own decode — which sits below the memo gate — ran zero times in both columns. The shim and the vendored counter are both reverted: `git status` carries neither, and the one `node_modules` file touched was restored byte-for-byte from a copy taken before patching.

**The record-cache half is unmeasured.** Between 13 and 40 of the 40 sink calls per commit reach a `Libp2pKeyPeerNetwork` (the rest go through the cluster service's resolver, which holds no such cache), and each one that does used to drop a fresh `PeerRecordCache` entry. No figure is claimed for it. The `PeerRecordCache.fetch` bucket reading 0 in some after-runs and 9 in others is consistent with entries now surviving, but that is an observation, not a measurement.

## Tests — what to exercise, and what was deliberately not added

Commands run (per `tickets/rules/testing.md` — no full suite):

```
yarn workspace @optimystic/db-core build
yarn workspace @optimystic/db-p2p build          # tsconfig includes test/, so this typechecks the specs too
yarn workspace @optimystic/db-p2p typecheck
yarn lint:docs                                   # 49 documents, all citations resolve
cd packages/db-p2p && node --import ./register.mjs node_modules/mocha/bin/mocha.js test/peer-address-book.spec.ts test/a-relearned-address-comes-back.spec.ts test/cluster-service-redirect.spec.ts test/peer-address-learning.spec.ts test/coordinator-cache-hint.spec.ts test/logger.spec.ts test/cluster-service-node-resolvers.spec.ts
```

That last line is 123 passing. `yarn lint:deps` was not run: no manifest changed and no import was added or removed. `yarn check:rn` is the reviewer's — the diff changes no import anywhere.

**Two tests added**, each pinning one named invariant with real branching that no type enforces:

- `peer-address-book.spec.ts` › `mergePeerAddresses` › *never merges for this node named in a non-canonical spelling* — offers an address under `self.toCID().toString()` and asserts `peerStore.merge` was never called. This is the one behaviour the restructure could silently lose, because the canonical self check now sits below the memo gate; losing it has a node merging wire-supplied addresses into its own peerStore record.
- `peer-address-book.spec.ts` › the memo describe › *does not drop a cache entry through beforeMerge for an offer it skips* — two identical offers with a recording `beforeMerge`; asserts one merge and one hook call.

**One test re-homed:** the unparseable-id rejection moved from the `mergeRecordPeerAddresses` describe to `mergePeerAddresses` (*logs and skips an id that is not a peer id, above the address validation*). It now also asserts **no** `WARN: invalid multiaddr` line, which is what pins the decode-above-validation ordering.

**Three existing tests were reshaped because the contract moved, not because they broke:**

- `peer-address-book.spec.ts` › *counts candidates, not successes* — asserts `MAX_LEARNED_PEERS_PER_RECORD` sink calls plus the cap line, instead of a count of warnings the traversal no longer emits. **Worth a reviewer's eye:** at the traversal level this now exercises the same code path as the `caps one record at …` test above it, since the traversal no longer looks at an id at all. It is kept because it still guards something that test does not — re-introducing a decode into the traversal sends its offers to 0 and leaves the cap test green — and its comment says so. Cut it if you disagree.
- `cluster-service-redirect.spec.ts` › *skips peers with no multiaddrs, and hands an unreadable id to the sink to judge* (was "…and unparseable peer ids") — the service's sink is a recording double, so `not-a-peer-id` now reaches it and is asserted present.
- `peer-address-learning.spec.ts` › *carries an unreadable peer id through as text without derailing the traversal* (was "skips unparseable peer ids without throwing") — same reason on the outbound path. What this layer still owes is that one bad entry neither throws nor costs the good entry behind it its offer.

`makeSink` in both `peer-address-book.spec.ts` and `cluster-service-redirect.spec.ts` stops stringifying a `PeerId`. `logger.spec.ts`'s inbound-warning test matches the new wording; that file's namespace guard checks only that each emitted namespace HAS a row, so the `docs/debugging.md` prose was corrected by hand, not by a test.

No test asserts a decode count: it is not observable without patching `node_modules`, and the signature changes are the compiler's business.

## Known gaps and things to look at

- **A pre-existing intermittent failure was found and reported, not fixed.** `tickets/.pre-existing-error.md` carries the full write-up: `test/unchanged-cohort-merges-nothing.integration.spec.ts` fails about 1 run in 6 (unmodified, at this tree) because libp2p's own `#onDiscoveryPeer` merges a lone `{ multiaddrs }` for every peer a discovery service announces — exactly the shape the spec's `isAddressMerge` claims as ours — and `@libp2p/bootstrap`'s one-shot 1000 ms timer sometimes fires inside the measured window. A captured stack names `libp2p/dist/src/libp2p.js:340` ← `@libp2p/bootstrap/dist/src/index.js:127`, so it is not on any path in this diff. Honest caveat: this change makes the pre-window work cheaper, so it can make that window open sooner and lose the race more often. **A full `test:integration` run may hit it.** Nothing was skipped, disabled or loosened.
- **Two spellings of one peer** occupy two memo slots, and `PeerRecordCache.invalidate` keyed on a non-canonical spelling invalidates nothing. Unreachable in practice — every producer writes `PeerId.toString()` (`findCluster`), and both redirect sites now pass `nextId.toString()` — and bounded by the cache's own `peer:update` listener either way. Stated here rather than as a code comment; add one if you think a future reader needs it at the site.
- The declined alternatives (a bounded memo over `peerIdFromString`; keeping the seam at `PeerId` and passing a `() => PeerId` thunk) are argued in the implement ticket only. No accepted-tradeoff `NOTE:` was added, per that ticket's instruction to add one only if a reviewer actually raises one.
- `docs/internals.md` § Third-Party Address Learning now carries the identity half of the representation rule and the new seam signature; the module header of `peer-address-book.ts` carries the same rule for a code reader. The handoff's 115/75 differ from the implement ticket's 114/74 by one `Libp2pKeyPeerNetwork.findCoordinator` call the original bucketing did not list.
