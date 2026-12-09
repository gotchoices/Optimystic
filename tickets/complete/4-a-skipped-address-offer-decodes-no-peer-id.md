description: One machine tells another how to reach the rest of the group. The listener used to work out each machine's identity from text before deciding whether it already knew those addresses — and in normal running it always does, so about forty of those calculations per save were thrown away. The identity is now worked out only when something is actually about to be written.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-core/src/network/i-peer-network.ts, packages/db-p2p/src/libp2p-key-network.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/cluster/service.ts, packages/db-p2p/src/cluster/client.ts, packages/db-p2p/src/repo/client.ts, packages/db-p2p/src/matchmaking/arrival-push-send.ts, packages/db-p2p/test/peer-address-book.spec.ts, docs/internals.md, docs/debugging.md
----

# A skipped address offer decodes no peer id — complete

The peer-id half of GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70). Implemented in `ticket(implement): a-skipped-address-offer-decodes-no-peer-id`; reviewed and landed with six small fixes, no new tickets, two tripwires and one accepted-tradeoff note.

## What shipped

A peer identity now crosses `IPeerNetwork.recordPeerAddresses` as **text** and is decoded exactly once, inside `mergePeerAddresses`, on an offer it is about to write. The guard order is: cheap spelling self-compare → empty-addrs → no `peerStore.merge` → memo gate → `peerIdFromString` → canonical self-compare → address validation → cap → log → memo write → `beforeMerge` → dispatch → repair window. An offer the memo skips, an addressless one, a self offer and a host with no peer store all cost no decode; an id that cannot be read is still rejected before a single address is parsed for it.

Two keys address two different things and must not be crossed: `offeredKey` (the caller's spelling) addresses the **memo**, and `peerKey` (canonical `PeerId.toString()`) is used for every log prefix, for the stored-address comparisons, for `restoreAgedOutAddresses` and for the new `beforeMerge` hook.

`MergePeerAddressesOptions.beforeMerge?: (peerKey: string) => void` fires immediately before the dispatch and nowhere else. `Libp2pKeyPeerNetwork.recordPeerAddresses` drops its `PeerRecordCache` entry through that hook instead of unconditionally, so a skipped offer no longer throws away a fresh record. `mergeRecordPeerAddresses` stops decoding entirely and hands the record's key on as text; its `MAX_LEARNED_PEERS_PER_RECORD` cap, `skipId` filter, addressless skip and candidate-counting rule are unchanged. Both redirect sites pass `nextId.toString()` rather than the payload's raw `id`, so the memo sees one spelling per peer.

Measured on three real libp2p nodes over loopback (`clusterSize: 3`, a four-row `Tree.replace` after a warm-up commit): the `mergeRecordPeerAddresses` bucket went **40 → 0** `peerIdFromString` calls per steady-state commit, total ~115 → ~75. The 40 reproduced exactly on every before-run; the totals varied by a few across runs. The record-cache half of the win is unmeasured and no figure is claimed for it.

## Review findings

Read the implement diff first, with the handoff set aside. One functional regression was looked for hard and **not** found: every early-return path was walked against the old canonical-first ordering and the outcomes match, the `beforeMerge` hook fires on exactly the dispatches the old unconditional `invalidate` covered plus none of the skips, `PeerRecordCache` keys canonically at every entry point so the hook's `peerKey` is the right spelling, and the `peer:update` listener the hook's doc leans on does exist (`peer-record-cache.ts`, `addEventListener("peer:update", …)`).

**Minor — fixed in this pass (six):**

- **`forgetOffer` and `claimRepairWindow` took a parameter named `peerKey` but are called with `offeredKey`.** These two address the memo, and the diff's own "TWO KEYS … must not be crossed" comment establishes `peerKey` as *canonical* — so the signatures named the one thing a future edit must not pass, at the two sites where passing it would silently break the repair window. Renamed to `offeredKey` in both, with a line of doc saying why. This was the review's single most load-bearing fix: nothing else in the diff made the crossing mistake easy.
- **`docs/debugging.md` claimed the new `WARN: unparseable peer id offered for address learning` line comes from "the inbound record path and the matchmaking hint" under `peer-address-book`.** Wrong twice: that path's `mergePeerAddresses` call is given the `matchmaking:arrival-push` logger, not the address-book one (and the same table's own `matchmaking:arrival-push` row already says so), and it can never emit the line at all, because `contactHintTarget` has already decoded the id before the merge sees it. Corrected to name the inbound record path only, and to say why the matchmaking hint cannot produce it.
- **A test title contradicted its own assertion.** `counts candidates, not successes, so unparseable ids cannot spend the budget` now asserts that 64 unparseable ids *do* each take a candidate slot and reach the sink. Retitled `hands unreadable ids to the sink undecoded, and still caps the record at the same budget`.
- **The measured total disagreed with itself.** The module header and `docs/internals.md` carried the plan ticket's "114 `peerIdFromString` calls", while the implement stage's own final bucketing measured 115 and its handoff said so. Both now read `~115`, and both state which part of the measurement was stable (the 40) and which was not (the total), so the number cannot be read as more precise than it is.
- Two comment paragraphs I introduced were re-wrapped after the fact; no behaviour.

**Tripwires parked (two):**

- `NOTE:` at the memo site in `mergePeerAddresses` — keying the memo by the *offered* spelling makes its skip depend on an invariant held outside the file (every producer writes `PeerId.toString()`). One peer named in two accepted spellings takes two memo slots and merges twice. Revisit condition and the remedy (key on `peerKey`, accept a decode per skipped offer) are stated at the site. The handoff raised this and left it to the reviewer's judgment; it belongs at the site because the dependency is invisible there.
- `NOTE: accepted tradeoff` at `arrival-push-send.ts`'s merge call — this is the one caller that already holds a decoded `PeerId`, so passing text has the merge decode it again. The alternatives (keep the seam at `PeerId`; pass a `() => PeerId` thunk) were argued and declined in the implement ticket, which asked that a note be added only if a reviewer actually raised it. Raised, so it is now recorded where the next reviewer will meet it, with its revisit condition.

**Checked and deliberately not acted on, with reasons:**

- **Is the spelling-keyed memo an attacker amplification?** Walked it properly: `peerIdFromString` with no explicit decoder accepts about four distinct text forms of one id (base58btc multihash, and CIDs prefixed `b`/`z`/`F`), so a hostile record could take four memo slots per peer rather than one. It buys nothing — the merges-per-record ceiling is `MAX_LEARNED_PEERS_PER_RECORD` either way, and an attacker who wants that ceiling just varies the offered *addresses*, which misses the memo regardless of spelling. Not a regression, so no ticket; the honest-traffic half is the tripwire above.
- **A garbage id now reaches `mergePeerAddresses` and pays `memoizableOffer` + `offeredSetKey` before its decode fails,** where the old traversal failed the decode first. Bounded at 64 candidates × a sort and join of ≤4096 characters, which is negligible beside the failed base-x decode itself and the frame that delivered the record. The function's own comment claims only that the *address parse* is still avoided, and that claim is accurate.
- **`mergePeerAddresses` is 109 lines, 46 of them code** (`awk` over the function body). At the edge of the project's "small, single-purpose functions" rule, but the growth from this diff is three guard clauses at the same altitude as the ones around them, and the one obvious extraction — the `.then` repair continuation — closes over eight values, so a named subroutine would be a worse signature than the inline block. The comments there say *why* (ordering constraints, which key addresses what), not *what*, so there is no narrated run to extract. `peer-address-book.ts` is 1157 lines; no project rule sets a threshold, the file has one stated purpose, and a split seam exists if one is ever wanted (memo + repair machinery vs. the producer-side predicates).
- **No tests added or cut.** The implement stage's two additions both pay for themselves — the non-canonical self-spelling case is the one behaviour the decode-late restructure could silently lose (the canonical compare now sits below the memo gate), and the `beforeMerge`-on-a-skip case pins the hook's contract. Its three reshaped tests follow contracts that genuinely moved. The near-duplicate it flagged for a reviewer's eye (`hands unreadable ids to the sink undecoded`) was kept: it is nearly the cap test's code path, but re-introducing a decode into the traversal sends its offers to 0 while leaving the cap test green, so it pins the ticket's actual contract. Only its title needed fixing.
- No `files:` site had an open ticket claiming it (grepped `backlog`, `fix`, `plan`, `implement`, `review`). The sibling `4.5-a-cohort-members-key-comes-from-the-record-already-read` is independent and sits in `implement/`.
- Docs: read every file the change touches and the ones it should have touched. `docs/internals.md` § Third-Party Address Learning and the `peer-address-book.ts` module header both carry the identity half of the representation rule; `packages/db-p2p/docs/cluster.md`'s "`mergeRecordPeerAddresses` drops only empty lists" is now *more* accurate than before the change and needed no edit.

**Major findings: none.** Nothing cleared the filing bar, and nothing was demoted to a tripwire that should have been a ticket — the two tripwires are genuinely conditional ("fine now; only matters if a producer writes a non-canonical spelling" / "only matters if a bulk caller holding decoded ids appears"), not latent defects waiting on a dormant path.

## Validation

Run after the review's fixes were in, per `tickets/rules/testing.md`:

```
yarn workspace @optimystic/db-core test            # 2139 passing
yarn workspace @optimystic/db-p2p test             # 3982 passing, 105 pending
yarn workspace @optimystic/quereus-plugin-optimystic test   # 1470 passing, 16 pending; smoke ok quereus@6.1.1
yarn workspace @optimystic/db-p2p test:integration # 61 passing, 2 pending
yarn lint && yarn lint:docs && yarn typecheck      # clean; 49 documents, all citations resolve
```

Zero failures anywhere. `yarn check:rn` was skipped deliberately: the diff adds and removes no import in any file, and the review's own edits are comments, a doc sentence, a test title and two local parameter renames. `yarn lint:deps` likewise — no manifest changed.

The intermittent integration failure the implement stage reported (`unchanged-cohort-merges-nothing.integration.spec.ts`, ~1 run in 6) was **fixed in place by the triage pass** (`tess: triage pre-existing test failure`), which found the dominant source was not `@libp2p/bootstrap`'s one-shot timer but FRET's 5 s discovery sweep, and added `quiesceDiscovery` to empty the measured window of every `peerDiscoverySymbol` service. That spec passed in this review's integration run. Its ledger entry in `tickets/.pre-existing-known.md` carries the confirm protocol.
