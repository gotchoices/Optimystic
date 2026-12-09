description: A machine used to write the same network addresses for the same few peers into its own address list dozens of times per save. It now remembers what it last wrote for each peer and skips the repeat, which removed every one of those repeated writes from a save.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/test/peer-address-book.spec.ts, packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts, docs/internals.md, docs/debugging.md
difficulty: medium
----

Implements `implement/a-commit-skips-the-cohorts-unchanged-address-merges` (GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70)). The redundant merges are gone: **a steady-state commit across three real libp2p nodes sent 32 address merges before and 0 after**, measured on the same harness, with nothing else in the merge path changed.

## What was built

One mechanism, entirely inside `mergePeerAddresses` (`packages/db-p2p/src/peer-address-book.ts`).

A module-level `WeakMap<PeerAddressBookHost, LruMap<string, MergedOffer>>` remembers, per host and per peer id, the address set that host last dispatched to the peer store. The check sits after the self / empty / no-`merge` guards and **before** `validMultiaddrStrings`, keyed on the raw `addrs` the caller handed over, so a skip takes the validation parse, the per-address `multiaddr()` and the whole peer-store round trip with it. Everything below the check is byte-for-byte as it was: `MAX_MERGED_ADDRS_PER_PEER`, the `peer-address-book:capped` line, both `WARN: invalid multiaddr` lines, the `WARN: peerStore.merge failed` line. `MAX_LEARNED_PEERS_PER_RECORD` and `mergeRecordPeerAddresses` are untouched.

Three exported constants, with the doc prose that says what each is for: `MERGED_ADDRS_TTL_MS` (60 s), `MERGED_ADDRS_TRACKED_PEERS` (256), `MERGED_ADDRS_MEMO_MAX_OFFERED` (16 — an offer longer than this is never remembered and behaves exactly as it did before the memo). The entry is recorded at dispatch and deleted in the existing `.catch`, so a `peerStore.merge` that rejects is retried on the next offer instead of being suppressed for a TTL. A skipped merge logs nothing.

Two accepted-tradeoff `NOTE:`s sit on the memo, both as the ticket specified: the rejected placement in the `peerStore.merge` wrapper chain (tidier, but downstream of this module's own two parse passes, so it would remove only half the cost), and the un-wrapped `peerStore.delete` (the TTL is the only bound on a record an embedding application deletes directly; this memo is not a peerStore wrapper and cannot hook `delete`).

## Three deviations from the ticket, each deliberate

**The memo key is `JSON.stringify(sorted)`, not `sorted.join(' ')`.** The ticket's stated goal — "no multiaddr's own text can forge a separator" — does not hold for a joined key, because the key is computed on the **raw** offer, before validation has had a say. An offer of `[a, "b c"]` joins to the same text as the honest `[a, b, c]`, and it *is* dispatched (its `a` parses), so it would record the honest set's key and suppress that set's merge for a full TTL, losing two of the peer's addresses. JSON escaping closes it at the same cost. Pinned by `cannot be fooled by an offered address that imitates two others` — that test fails against a joined key.

**`mergePeerAddresses` grew a fifth parameter, `options: MergePeerAddressesOptions = {}`,** carrying only the injectable `now`. All three production call sites are unchanged.

**The `.catch` deletes only its own entry** (`peek(peerKey)?.key === memo.key`), rather than the peer's entry unconditionally: a later offer may already have recorded a different set, which this failure says nothing about. Either way is safe — the unguarded version just causes one extra merge — this one is exact.

## What was measured, and how to re-measure it

Harness: `packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts` — three real libp2p nodes over loopback TCP in one process, `clusterSize: 3`, `responsibilityK: 3`, full-mesh dial, FRET stabilized to one agreed 3-peer cohort on all three nodes, a four-row `Tree.replace` as a warm-up commit, then a second four-row `Tree.replace` with `node.peerStore.merge` wrapped on every node. A merge is attributed to `peer-address-book.ts` by its shape — exactly one key, `multiaddrs` — the same idiom `isProtocolOnlyMerge` uses from the other end. No `node_modules` instrumentation.

| | address merges on the counted commit |
|---|---|
| with `MERGED_ADDRS_TTL_MS` temporarily set to `0` (the memo never skips) | **32** |
| as shipped | **0** |

The 32 is exactly the count the fix ticket measured by hand, which is the strongest evidence the harness is looking at the same thing. The spec's failure message lists every merge it saw (source peer, target peer, addresses), so a regression names its own cause.

**Not re-measured: the `multiaddr()` and `peerIdFromString()` counts.** The ticket predicted ~1032 → ~180 parses per commit, and the arithmetic follows from where the check sits (the skip is above both parse passes), but confirming it needs the counter patched into `node_modules/@multiformats/multiaddr` that the fix ticket used, which the ticket explicitly said was unnecessary for this one. Treat the parse figures in `docs/internals.md` as the *before* measurement they are; only the merge count is verified after.

## Tests added

`packages/db-p2p/test/peer-address-book.spec.ts`, in a new `describe('mergePeerAddresses — the unchanged-set memo')` — the block builds a fresh host per test via the existing `makeHost`, so no test above it is affected by a per-host memo:

- `skips a second offer of the same set, whatever order it arrives in` — the mechanism itself, plus the key's order-independence (the second offer is the first reversed: the inbound and outbound record paths build their lists independently) and that a skip emits no log line.
- `merges at once when the set really changes` — the correctness case the whole design rests on: a phone that moved networks needs no event wiring, because a different set simply keys differently.
- `lets the skip lapse once MERGED_ADDRS_TTL_MS has passed` — asserts both sides of the boundary (`TTL - 1` still skips, `TTL` merges), with an injected clock and no timers.
- `never remembers an offer longer than MERGED_ADDRS_MEMO_MAX_OFFERED (16)` — above the bound, two identical offers both merge; the memory bound cannot be set by a record.
- `keeps one memo per host, so one node cannot answer for another` — two hosts, same peer, same set, one merge each: what the `WeakMap` buys over a module-global keyed by peer id, and what this package's multi-node specs would otherwise trip over.
- `retries on the next offer after a peerStore.merge that rejected` — a merge that never landed taught the store nothing and must not count as a merge.
- `cannot be fooled by an offered address that imitates two others` — the key deviation above; fails against a joined-string key.

`packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts` (new, `*.integration.spec.ts` so it stays out of the default `test` run, gated on `OPTIMYSTIC_INTEGRATION=1`):

- `a steady-state commit sends no address merge` — the target itself, and the only expression of it that a future caller re-introducing the redundancy from **outside** `mergePeerAddresses` would trip. Asserts zero, not "fewer": every address in the second commit's records is one its recipient wrote during the first.

## Commands run

From `packages/db-p2p`:

```
yarn build                                                      # clean
yarn typecheck                                                   # clean (covers the specs)
node --import ./register.mjs node_modules/mocha/bin/mocha.js "test/peer-address-book.spec.ts" --reporter spec
    # 58 passing (the 7 new ones included)
OPTIMYSTIC_INTEGRATION=1 node --import ./register.mjs node_modules/mocha/bin/mocha.js "test/unchanged-cohort-merges-nothing.integration.spec.ts" --reporter spec
    # 1 passing, 2.9 s
node --import ./register.mjs node_modules/mocha/bin/mocha.js "test/peer-address-learning.spec.ts" "test/cluster-service-node-resolvers.spec.ts" "test/cluster-service-redirect.spec.ts" "test/coordinator-cache-hint.spec.ts" "test/relay-self-relay-only-dial.spec.ts" "test/relay-third-party-address-gap.spec.ts" --reporter min
    # 37 passing — every other spec that exercises the merge path
node --import ./register.mjs node_modules/mocha/bin/mocha.js "test/logger.spec.ts" --reporter min   # 30 passing
```

From the repo root: `yarn lint:docs` (49 documents, all citations resolve) and `yarn lint:deps` (every import declared — this added `LruMap` from `@optimystic/db-core` to `peer-address-book.ts`, which `protocol-merge-throttle.ts` already imports, so the react-native entry's pure-import rule still holds). No full package suite, per `tickets/rules/testing.md`.

## What a reviewer should look at

- **The key spelling.** The deviation above is the one judgment call in the change. If the reviewer prefers the ticket's joined key, the test that pins it says exactly what is given up.
- **The attribution in the integration spec.** It identifies our merges by data shape. A `NOTE:` in that spec records the tripwire: if a libp2p release starts merging a lone `multiaddrs` of its own, the spec fails with *that* merge in its message rather than one of ours.
- **An all-garbage offer still re-validates on every arrival.** Nothing is recorded when `valid.length === 0`, because the memo records only what was dispatched. This is the pre-existing cost, bounded by `MAX_MERGED_ADDRS_PER_PEER` and `MAX_LEARNED_PEERS_PER_RECORD`, and outside the 32 merges this ticket measured — but it is the one path the memo deliberately does not shorten.
- **`MERGED_ADDRS_TRACKED_PEERS` has no test of its own.** `LruMap`'s eviction is tested in db-core, and the constant is a guard against an unbounded ring rather than a working limit (a real set is a cohort plus redirect targets plus bootstrap peers), so a 256-peer eviction test would pin `LruMap`, not this module.

## Downstream

`implement/a-parsed-address-is-not-stringified-and-reparsed` names this ticket as its prereq and goes after the residue this one leaves (`findCluster`'s producer-side validation and `routesThroughRelay`). Nothing in that ticket's premise moved: the memo changed only how often an address merge is offered, not how any address is parsed on the way to one.

`fix/a-learned-address-expires-after-an-hour-and-cannot-be-relearned` stays independent and still true. The memo cannot make it worse (a repeat merge could not restore an aged-out address before this change either), and when that fix lands, `MERGED_ADDRS_TTL_MS` is what bounds how long a remembered set delays the merge that would then do the restoring — which is the TTL's stated job, documented at both the constant and in `docs/internals.md`.
