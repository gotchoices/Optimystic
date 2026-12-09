description: When a machine is told again how to reach another machine, that address is now usable again. The networking library used to retire an address an hour after it first learned it and ignore being told it a second time, so a machine reachable only that way stayed unreachable for good.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/test/a-relearned-address-comes-back.spec.ts, packages/db-p2p/test/peer-address-book.spec.ts, docs/internals.md
difficulty: medium
----

Implements `implement/a-relearned-address-comes-back` (GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70)). The companion `implement/a-connected-peers-address-does-not-lapse` covers the other site of the same root cause and depends on this one.

## What landed

`mergePeerAddresses` stopped discarding the value its `peerStore.merge` resolves to. That value is the post-merge record, filtered by the very rule that hides an aged-out address, so "did the address I just offered actually land?" is now answered for free on every merge that is actually dispatched. When an offered address is **not** in it, `restoreAgedOutAddresses` runs the one sequence `@libp2p/peer-store` 12.0.35 allows: `patch(peerId, { addresses: <the live set the merge just reported> })`, which drops the aged-out entries from the stored protobuf and puts the live ones back carrying their own original stamps, then `merge(peerId, { multiaddrs })` of the same validated, truncated list, which now gets `Date.now()`.

Supporting changes in `packages/db-p2p/src/peer-address-book.ts`:

- `PeerAddressBookHost.peerStore` gained an optional `patch`, and a new exported `StoredAddress` names the `{ multiaddr, isCertified }` shape both a stored record and `patch`'s input use. `merge`'s declared return stays `Promise<unknown>` — the reason is on the field: a host may be a double that resolves nothing, and `unknown` cannot be "widened" to also be readable. `storedAddressesOf` is the runtime reading instead, and it is deliberately **three-valued**: a resolution with no readable `addresses` array means *no information*, never "the record holds nothing". That is what keeps every existing double (which resolves `undefined`) from repairing on every offer.
- `addrTextAsStored` normalises a trailing `/p2p/<peer>` off both sides of the comparison, because the peer store strips that component only when an address's **first** `p2p` component is the record's own peer — so a plain address loses it and a circuit address keeps it.
- `MergedOffer` gained `repairedAt`, and `claimRepairWindow` bounds the repair to one per peer per `MERGED_ADDRS_TTL_MS`. `mergePeerAddresses` carries `repairedAt` across a replacement memo entry for the same peer, so varying the offered set per message buys no extra window. An offer too large for the memo to remember is never repaired, exactly as it is never memoised.
- A repair whose own writes reject forgets the peer's memo entry (as the existing merge-failure path does) and logs `WARN: peer-store address repair failed`. A repair that lands and still does not show the address gets one `WARN:` and the window, not a retry.
- `isRelayComponent`'s base58-versus-CIDv1 peer-id compare was extracted as `samePeerId` so the new normalisation and `routesThroughRelay` share one definition. Behaviour identical; the existing `routesThroughRelay` / `classifySelfDialability` tests cover it.

`docs/internals.md` § Third-Party Address Learning gained two paragraphs — the ageing rule, why re-writing cannot restore an address, the remove-then-rewrite repair and its bound, and the "never removes a readable address" property — and the existing `MERGED_ADDRS_TTL_MS` sentence now says the TTL also bounds how long an address stays unreadable and how often the repair may run.

## The libp2p premise, re-confirmed

Run against a real `@libp2p/peer-store` 12.0.35 with `maxAddressAge: 1000` during this work, offering a plain address with a trailing `/p2p/<peer>` and a circuit address with one:

```
1 after merge          : [ '/ip4/10.0.0.7/tcp/4001', '/ip4/127.0.0.1/tcp/4002/p2p/<relay>/p2p-circuit/p2p/<peer>' ]
2 after ageing         : []
3 after RE-merge, same : []
4 after patch,    same : []
5 after patch(live)+mg : [ '/ip4/10.0.0.7/tcp/4001', '/ip4/127.0.0.1/tcp/4002/p2p/<relay>/p2p-circuit/p2p/<peer>' ]
5 protocols            : [ '/x/1.0.0' ]
```

That also confirms the storage spelling the normalisation rests on: the plain address lost its trailing `/p2p/<peer>`, the circuit one kept it.

## What to exercise

- **The premise and the cure, end to end** — `test/a-relearned-address-comes-back.spec.ts`. One real libp2p node, `peerStore: { maxAddressAge: 1000 }`, no listen addresses, nothing dialled. The peer whose record is written is never connected, which is the case that matters: an open connection is not an exemption from the per-address filter.
- **The bookkeeping** — `test/peer-address-book.spec.ts` § `mergePeerAddresses — restoring an address libp2p aged out`. A double that answers `patch` and whose `merge` resolves a record reporting no addresses.
- **Nothing else changed** — the 53 cases already in `test/peer-address-book.spec.ts` pass untouched, which is the check that a host whose peer store resolves nothing behaves exactly as before.

### Tests added

| Test | What it verifies |
|---|---|
| `a-relearned-address-comes-back.spec.ts` → *restores an address libp2p aged out, on the re-offer that used to do nothing* | On a real peer store: both offered addresses read back; **the repair did not fire** on that first (landed) offer, which is what pins the trailing-`/p2p/<peer>` normalisation; the addresses are gone after `maxAddressAge` (the libp2p premise — this is the assertion that fails and says the repair is redundant if libp2p ever fixes it); the re-offer past `MERGED_ADDRS_TTL_MS` brings both back, with one `peer-address-book:repaired` line; and the record's protocols survive the repair. |
| `peer-address-book.spec.ts` → *repairs an offer the record does not report back, at most once per peer per TTL* | One repair (one `patch`, two merges) on the first offer; **no second repair** when a different set is offered inside the TTL, which is the carry-over of `repairedAt` across a replaced memo entry; a repair again once the clock passes the TTL. |
| `peer-address-book.spec.ts` → *never repairs on a store whose write resolves nothing to read* | A host that has `patch` but resolves `undefined` from `merge` is never patched — the "no information ≠ no addresses" rule, without which every such host would pay two extra writes per offer. |

No test was added for the `patch`-absent host path (a `typeof` guard on an optional member) or for the log text of a failed repair.

## Honest gaps

- **Only `protocols` is asserted preserved across the repair.** `isCertified`, `metadata`, `tags` and `peerRecordEnvelope` are preserved **by construction** — `toPeerPB`'s `patch` branch replaces only the fields its `data` names, read at `packages/db-p2p/node_modules/@libp2p/peer-store/src/utils/to-peer-pb.ts` — but no assertion pins them. A reviewer may judge one combined assertion worth adding to the real-peer-store spec; four separate ones would not pay for themselves.
- **The normalisation can disagree with the store in odd corners, and that is deliberately not a correctness claim.** A bare `/p2p/<peer>` offer, or a self-relay circuit address (whose first `p2p` component *is* the record's peer, so libp2p's own `decapsulate` cuts the address at the wrong place), can read as missing from a record that holds something. The cost is one unnecessary repair per peer per TTL, which is the bound the window exists for; it is stated as such on `addrTextAsStored`. Untested.
- **`addrTextAsStored` reads the last component off the address text** rather than from `getComponents()`, to avoid cloning every component on each dispatched merge. That is exact only because a multiaddr's text is `/name/value` pairs and a peer-id value contains no `/` — true for base58btc and CIDv1 libp2p-key. The reasoning is on the function; worth a second pair of eyes.
- **The identify-learned half is untouched**, by design: an address nobody re-offers is never detected as missing here. That is `implement/a-connected-peers-address-does-not-lapse`, which also asks for this sequence to be extracted into an exported function taking a keep-set and a refresh-set — so `restoreAgedOutAddresses` is deliberately module-private for now rather than exported half-generalised.
- **Timing in the new spec.** `maxAddressAge` is 1000 ms (not the 500 ms the reproduction used) because the assertions have to *read* a restored address before it ages out again, and the repair is two datastore awaits. A very loaded box would fail on the 2 s `waitForValue` timeout rather than pass falsely, but this is the spec's one flake surface. Runtime measured at 1.3 s.
- **Not run here:** `test/unchanged-cohort-merges-nothing.integration.spec.ts`, which is the spec that would catch the repair adding merges to a steady-state commit. On real nodes inside the hour nothing goes missing, so no repair should fire — but that is reasoning, not a measurement, and the integration suite is review's to run.

## Commands run

```
yarn build                                  # in packages/db-p2p
npx eslint src/peer-address-book.ts test/peer-address-book.spec.ts test/a-relearned-address-comes-back.spec.ts
node --import ./register.mjs node_modules/mocha/bin/mocha.js test/peer-address-book.spec.ts test/a-relearned-address-comes-back.spec.ts test/relay-self-relay-only-dial.spec.ts test/relay-reservation-seam.spec.ts test/relay-reservation-supervisor.spec.ts test/logger.spec.ts test/peer-address-learning.spec.ts
yarn lint:docs                              # from the root
yarn lint:deps                              # from the root
```

All green: 98 passing across the specs that cover this module (plus 67 on the re-run including the reservation supervisor), 49 documents and every citation resolving, every import declared. No pre-existing failures surfaced.
