description: A machine used to write the same network addresses for the same few peers into its own address list dozens of times per save. It now remembers what it last wrote for each peer and skips the repeat, which removed every one of those repeated writes from a save.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/test/peer-address-book.spec.ts, packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts, docs/internals.md, docs/debugging.md
----

Reviewed and completed. Implemented by `ticket(implement): a-commit-skips-the-cohorts-unchanged-address-merges` (GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70)); the review pass added one memory bound, two site comments and one test on top of it.

## What shipped

`mergePeerAddresses` (`packages/db-p2p/src/peer-address-book.ts`) remembers, per host and per peer id, the address set it last dispatched to the libp2p peer store, and returns without doing anything when an identical set is offered again inside `MERGED_ADDRS_TTL_MS` (60 s). The memo lives in a module-level `WeakMap<PeerAddressBookHost, LruMap<string, MergedOffer>>`, so several nodes in one process keep separate memos and a stopped node's memo is collected with it.

The check sits after the self / empty / no-`merge` guards and **above** `validMultiaddrStrings`, keyed on the raw strings the caller handed over (sorted, JSON-encoded so no address's own text can key as two others). A skip therefore takes the validation parse, the per-address `multiaddr()` and the whole peer-store round trip with it, rather than paying them to discard the result. Everything below the check behaves as it did: the per-peer cap and its `capped` line, both `WARN: invalid multiaddr` lines, and the `WARN: peerStore.merge failed` line. A skipped merge logs nothing, so `peer-address-book:merge` is now the count of merges actually sent rather than of addresses carried in.

The entry is recorded at dispatch and removed again by the existing `.catch`, so a `peerStore.merge` that rejects is retried on the next offer instead of being suppressed for a TTL.

Four exported constants carry the rationale at their definitions: `MERGED_ADDRS_TTL_MS`, `MERGED_ADDRS_TRACKED_PEERS` (256), `MERGED_ADDRS_MEMO_MAX_OFFERED` (16 entries) and `MERGED_ADDRS_MEMO_MAX_CHARS` (4096 characters, added in review). `MAX_MERGED_ADDRS_PER_PEER`, `MAX_LEARNED_PEERS_PER_RECORD` and `mergeRecordPeerAddresses` are untouched.

## Measured

| | address merges on the counted commit |
|---|---|
| memo disabled (`MERGED_ADDRS_TTL_MS` temporarily `0`) | **34**, three runs, no spread |
| as shipped | **0**, every run |

Measured by the review pass on `packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts` — three real libp2p nodes over loopback TCP in one process, `clusterSize: 3`, `responsibilityK: 3`, a warm-up `Tree.replace` and then a counted one, with `node.peerStore.merge` wrapped on every node. The implement stage reported 32 for the same harness; 34 is what three consecutive runs give now, so the figure is stable per run but the two counts differ by a couple of merges — a magnitude, not an exact constant. Both are the same order as the 32 the preceding fix ticket counted by hand, which is the evidence that the harness is watching the right thing.

Not re-measured: the `multiaddr()` and `peerIdFromString()` per-commit parse counts. The implement ticket predicted ~1032 → ~180 and the arithmetic follows from where the check sits, but confirming it needs a counter patched into `node_modules/@multiformats/multiaddr`. The parse figures in `docs/internals.md` are the *before* measurement; only the merge count is verified after.

## Review findings

**The implement-stage diff was read first and in full, before the handoff summary.**

### Major — fixed inline (none filed as tickets)

- **The memo's stated memory bound did not hold, and nothing bounded one offered address string.** `MERGED_ADDRS_MEMO_MAX_OFFERED` capped the *number* of entries the memo would remember at 16, and the doc comment put the worst case at "about 400 KB". But the key is built from the **raw** offer, above `validMultiaddrStrings`, and no cap anywhere — not in `mergeRecordPeerAddresses`, not in the wire decode — limits the length of a single offered string. A cluster record arrives in an 8 MiB frame (`MAX_BLOCK_MESSAGE_BYTES`) and may introduce 64 peers; giving each peer one valid address plus fifteen entries of junk text gets each entry dispatched and therefore remembered, so the memo would retain a frame's worth of attacker-authored text per record, for a TTL, up to 256 peers' worth — tens of megabytes, not 400 KB, on a path `docs/internals.md` itself describes as unvalidated ingress.

  Fixed by bounding the text as well as the count: `MERGED_ADDRS_MEMO_MAX_CHARS` (4096) in a new `memoizableOffer` predicate that checks both and short-circuits. An offer failing either bound bypasses the memo entirely, exactly as an over-long one already did. With both bounds the memo holds at most 256 × 4096 characters, about 2 MB. 4096 is generous for honest traffic: the longest address form that occurs — a DNS name with a relay hop and two peer ids — is around 250 characters, so a full 16-entry honest offer comes to about 4000. The wrong magnitude was removed from the constant's doc comment and from `docs/internals.md`.

  Pinned by one new test (below). The existing `MERGED_ADDRS_MEMO_MAX_OFFERED` test passes either way, which is why the gap survived implement.

### Minor — fixed inline

- **Nothing said why this is a hand-rolled `LruMap` of stamped entries rather than db-core's existing `ExpiringLruMap`**, which is `LruMap` + per-entry timestamp + TTL and takes an injectable clock. The reuse is genuinely wrong here and the reason is not obvious: `ExpiringLruMap`'s expiry is an *idle* one, refreshed on every read, so a peer offered the same set every ten seconds would keep its entry alive indefinitely and the TTL — whose whole job is to re-merge eventually, in case the peer store dropped the record — would never fire. (It also lacks the `peek`/`delete` the `.catch` needs.) Recorded at the `MergedOffer` interface so the next reader, and the next reviewer, meets the answer where the question arises.

### Tripwires — recorded at the site, not filed

- **The memo keys a set order-independently, but the `MAX_MERGED_ADDRS_PER_PEER` truncation below it is order-dependent.** An offer longer than 8, re-arriving as the same set in a different order, is skipped even though it would have merged a different eight. Fine now and genuinely conditional: an honest offer is a cohort member's publishable set, which `publishableAddrsForPeer` emits in one fixed order (connection addresses, then peerStore) and which is single digits in a real deployment, so the cap never bites on one. `NOTE:` at the truncation line, naming the fix if offers ever do exceed the cap — key the memo on the truncated list, at the cost of the validation parse the skip currently saves.

### Checked and found sound — no change

- **The three deviations the handoff declared.** The `JSON.stringify` key spelling is right and the joined-string alternative is a real hole, exactly as argued: the key is computed on the raw offer, so `[a, "b c"]` is dispatched (its `a` parses) and would record the honest `[a, b, c]` set's key, suppressing that set for a TTL. The `options.now` fifth parameter matches this repository's established clock-injection convention (`now?: () => number` in `blob/announce-limiter.ts`, `cohort-topic/gossip/bus.ts`, `offline/queue.ts` and six more). The `.catch`'s `peek(peerKey)?.key === memo.key` guard is exact rather than merely safe.
- **Guard ordering and the fall-through paths.** Self, empty and absent-`merge` all return before the memo is touched; a key mismatch or a lapsed TTL falls through and `set` overwrites; `LruMap.get`'s recency refresh affects eviction order only, never expiry; `valid.length === 0` records nothing, so an all-garbage offer re-validates every time — the one path the memo deliberately does not shorten, a pre-existing cost bounded by the two caps and outside the merges this ticket measured.
- **Resource cleanup.** The `WeakMap` on the host is the whole teardown story; nothing registers a timer or a listener.
- **Malformed wire data below the memo.** A record sending `multiaddrs` as a non-array reaches `validMultiaddrStrings` and throws, but that is pre-existing, unchanged by the memo (`memoizableOffer` and `offeredSetKey` tolerate both a string and an array of non-strings without throwing), and contained: `ClusterService.handleIncomingStream` catches per stream, logs and aborts that one stream. Not a finding.
- **Docs.** Read every file the change touches and the ones it should have: `docs/internals.md` § third-party-address-learning (the anchor, updated by implement — and corrected here), `docs/debugging.md`'s `peer-address-book` tag row (updated, and `test/logger.spec.ts` checks that table against the code), `docs/matchmaking.md`'s reference to the single address-book writer (still accurate) and `packages/db-p2p/docs/cluster.md` § Access Control (producer-side rules only; the memo is consumer-side, so nothing there went stale).
- **Source hygiene.** `peer-address-book.ts` is 548 lines after this pass (`wc -l packages/db-p2p/src/peer-address-book.ts`), well inside what its neighbours run to, and the new code is three small functions plus constants. The comment density is high but matches the house style around it (`protocol-limits.ts`, `network/protocol-merge-throttle.ts`), and every block says a why, a constraint or a measurement rather than narrating a statement. The "32 of 32 merges / 548 of 1032 parses" paragraph is repeated across the source, the two specs and `docs/internals.md`; left as is, since each reader arrives from a different direction and that repetition is this repository's deliberate convention.

### Tests

The implementer's seven unit tests were reviewed as code, not taken as a floor. All seven pay for themselves and were kept: the mechanism and its order-independence, the change-detected case the whole design rests on, both sides of the TTL boundary, the entry-count bound, the per-host `WeakMap` keying, the rejected-merge retry, and the key-spelling hole. None restates the implementation or verifies a mock — the recording host is the seam under test. None cut.

**One test added**, for the defect found above: `never remembers an offer whose address text passes MERGED_ADDRS_MEMO_MAX_CHARS (4096)` — few enough entries to clear the count bound, one valid address so the offer is dispatched and would be remembered, and enough text to fail the new one; both offers must merge. It fails against the implement-stage code.

The integration spec was kept and independently verified to bite rather than pass vacuously (the 34-vs-0 table above). Its `isAddressMerge` attribution-by-data-shape already carries its own `NOTE:` tripwire for a libp2p release that starts merging a lone `multiaddrs`; nothing to add.

`MERGED_ADDRS_TRACKED_PEERS` still has no test of its own, and correctly so: `LruMap`'s eviction is tested in db-core, and the constant guards against an unbounded ring rather than acting as a working limit.

### Commands run — all green, after the review's own fixes were in

From the repo root:

```
yarn typecheck                                       # all workspaces, clean
yarn lint                                            # clean
yarn lint:docs                                       # 49 documents, 918 citations, all resolve
yarn lint:deps                                       # 1335 files, every import declared
yarn check:rn                                        # Metro bundle + Hermes compile, passed
```

Per `tickets/rules/testing.md`, the full suite of each package the change touches and each package downstream of one:

```
yarn workspace @optimystic/db-p2p test                       # 3984 passing, 105 pending, 0 failing
yarn workspace @optimystic/db-p2p test:integration           # 61 passing, 2 pending, 0 failing
yarn workspace @optimystic/quereus-plugin-optimystic test    # 1470 passing, 16 pending, 0 failing (+ smoke ok)
```

`test:integration` because the change is on the networking and cohort-assembly path; `check:rn` because the implement stage added a `LruMap` import from db-core to a module that ships to React Native. No pre-existing failures surfaced, so no `tickets/.pre-existing-error.md` was written. db-p2p needed a `clean && build` before the downstream suite, whose guard refuses to run against a stale `dist`.

## Downstream, unchanged by this review

`implement/a-parsed-address-is-not-stringified-and-reparsed` names this ticket as its prereq and goes after the residue this one leaves (`findCluster`'s producer-side validation and `routesThroughRelay`). Its premise still holds: the memo changed only how often an address merge is offered, never how any address is parsed on the way to one. The `MERGED_ADDRS_MEMO_MAX_CHARS` bound added here is a length check on strings, not a parse, so it does not become one of that ticket's targets.

`fix/a-learned-address-expires-after-an-hour-and-cannot-be-relearned` stays independent and still true. The memo cannot worsen it — a repeat merge could not restore an aged-out address before this change either — and once that fix lands, `MERGED_ADDRS_TTL_MS` is what bounds how long a remembered set delays the merge that would do the restoring, which is the TTL's stated job, documented at the constant and in `docs/internals.md`.
