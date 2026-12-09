description: When a machine is told again how to reach another machine, make that address usable again. Today the networking library retires an address an hour after it first learned it, and being told it a second time has no effect, so a machine reachable only that way stays unreachable for good.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/test/a-relearned-address-comes-back.spec.ts, packages/db-p2p/test/peer-address-book.spec.ts, docs/internals.md
difficulty: medium
repro: verified
----

From `fix/a-learned-address-expires-after-an-hour-and-cannot-be-relearned`, which found this while investigating GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70). The companion ticket `a-connected-peers-address-does-not-lapse` handles the same root cause at the other site and depends on the function this one introduces.

## The root cause, verified

`@libp2p/peer-store` 12.0.35 (what libp2p 3.5.4 pulls; vendored under `packages/db-p2p/node_modules`) hides an address an hour after it was **first** written, and **no later write of the same address brings it back**.

Two steps in the library do it, and together they make the state permanent:

- `pbToPeer` (`src/utils/bytes-to-peer.ts`) filters every read of a peer's record by `observed > Date.now() - maxAddressAge`, where `maxAddressAge` is one hour. `load`, `all` and the `Peer` that `merge` resolves to all go through it; the only exemption is this node's own record. An **open connection to the peer is not an exemption** — the connection exemption added in 12.0.35 (`markConnected`) applies to deleting a whole *record*, not to filtering an address out of one.
- `toPeerPB` (`src/utils/to-peer-pb.ts`) decides each written address's `observed` by looking it up, by address bytes, in `options.existingPeer.peerPB.addresses` — the **raw stored protobuf**, which still holds the expired entry with its original stamp — and falls back to `Date.now()` only for bytes that are not in the stored record at all. Both `'merge'` and `'patch'` reach that same step, so neither strategy escapes it, and the expired entry is never removed from storage on its own: `touch` keeps expired addresses by design, and `#saveIfDifferent` writes nothing when the rebuilt record matches what is stored.

So the address is stored, invisible, and self-perpetuating. The `?? Date.now()` fallback is why a **different** address merges normally — which is what rules out the record being broken or deleted.

There is no self-heal while offers keep arriving. `#peerIsExpired` deletes a record only when `updated` is older than `maxPeerAge` (6 h) **and** the record holds no unexpired address, and `#saveIfDifferent` → `#needsRefresh` rewrites `updated` on any merge once per `maxPeerAge / 10` (36 min). `MERGED_ADDRS_TTL_MS` has this node re-offering an unchanged set once a minute, so `updated` is refreshed far faster than it can lapse and the record — with its one invisible address — lives indefinitely. (Read from `store.ts`; not timed.)

### Reproduced at this package's layer

A real libp2p node with `peerStore: { maxAddressAge: 500 }`, offers made through `mergePeerAddresses` with its injected clock stepped past `MERGED_ADDRS_TTL_MS`:

```
1. after first merge      : [ '/ip4/10.0.0.7/tcp/4001', '/ip4/.../p2p/<relay>/p2p-circuit/p2p/<peer>' ]
2. after ageing           : []
3. after RE-merge, same   : []      <- mergePeerAddresses, memo stepped past its TTL
4. after patch, same      : []      <- the shape identify writes
5. merge() resolved addrs : []      <- the detection channel this ticket uses
6. after patch(live)+merge: [ '/ip4/10.0.0.7/tcp/4001', '/ip4/.../p2p-circuit/p2p/<peer>' ]
7. a NEW addr after ageing: [ '/ip4/10.0.0.8/tcp/4001' ]
```

What the node is left holding is exactly the state the whole mechanism exists to prevent: no address for the sibling, `findCluster:addressless-members` on every assembly, instant dial failures — except that re-learning the address, the designed remedy, now does nothing.

## The remedy

Reset the stamp by making the stored record **not contain** the address, then writing it again. Two further facts from the same run make that cheap and safe:

- **Detection is free.** `peerStore.merge` resolves to the post-merge `Peer`, filtered by the same rule that hides the address (line 5 above). `mergePeerAddresses` already holds that promise and throws the value away, so "did the address I just offered actually land?" costs no extra read.
- **The repair never removes a readable address.** `patch(peerId, { addresses: <the live set the merge just reported> })` drops every expired entry from storage and keeps the live ones **with their own original stamps**, so they go on ageing on their own schedule; the following `merge` of the offered list then gets `Date.now()`. Verified lossless for `protocols`, `metadata`, `tags` and `isCertified` (a `patch` replaces only the fields present in its `data`), and verified in the mixed case where one address is live and two are returning.

So, inside the merge's existing continuation:

```ts
const peer = await merge(peerId, { multiaddrs })          // already happens; stop discarding the result
if (<every offered address is in peer.addresses>) return  // the normal path, unchanged
await patch(peerId, { addresses: peer.addresses })        // live set only - the returning ones leave storage
await merge(peerId, { multiaddrs })                       // same validated, truncated list; fresh stamps
```

Details that matter:

- **Comparing offered against stored must normalise a trailing `/p2p/<peer>`.** `dedupeFilterAndSortAddresses` strips a trailing peer-id component only when the address's **first** `p2p` component is the record's own peer. Verified: a plain `/ip4/10.1.0.1/tcp/4001/p2p/<peer>` is stored as `/ip4/10.1.0.1/tcp/4001`, while a circuit address keeps its trailing `/p2p/<peer>` because its first `p2p` component is the *relay*. Normalise both sides (drop a trailing `p2p` component whose value is this peer) rather than comparing raw text. `isRelayComponent` next door shows the component-walking style and the CIDv1-versus-base58 compare; a mismatch here is not a correctness bug, only a repair that fires when it need not, which the window below bounds.
- **A resolution that is not a `Peer` means "cannot tell" — skip the check.** `PeerAddressBookHost.peerStore.merge` is declared as returning `Promise<unknown>`, and the double in `test/peer-address-book.spec.ts` resolves `undefined`. Widen the type so `addresses` is readable when present, and treat a value without an `addresses` array as no information, so the 32 existing tests in that spec keep passing untouched.
- **At most one repair per peer per `MERGED_ADDRS_TTL_MS`, and only for an offer the memo remembered.** Two levers would otherwise let a crafted offer buy extra writes: libp2p's own 100-address cap per peer (fillable at 8 addresses per message) and an embedder's `addressFilter` both make an offered address legitimately absent from the result, so without a bound the repair would fire on every offer and never succeed. Hold the window on the existing per-host `LruMap` entry (a `repairedAt` beside `mergedAt`) and **carry it over when a new offer replaces the entry for the same peer** — otherwise an attacker varying the set each message gets a fresh window every time. An offer too large for the memo (`MERGED_ADDRS_MEMO_MAX_OFFERED` / `MERGED_ADDRS_MEMO_MAX_CHARS`) keeps behaving exactly as it does today, repair included: the memo is already the thing that bounds this.
- **Memo bookkeeping on the repair's own outcome.** A repair whose second `merge` rejects is a merge failure: forget the peer's memo entry so the next offer retries rather than being suppressed for a TTL, exactly as the existing `.catch` does. A repair that lands and still does not show the address gets one `WARN:` line and the window, not a retry loop.
- **The caps and the trust boundary do not move.** The repair re-merges the list that `parseCarriableMultiaddrs` validated and `MAX_MERGED_ADDRS_PER_PEER` truncated — no second parse, no new address from the wire, no path around `MAX_LEARNED_PEERS_PER_RECORD`. The `patch` writes back only what the store itself just reported.
- **`filterStorageClaimMerges` is unaffected.** It wraps `merge` and drops only a one-protocol merge (`isProtocolOnlyMerge`); a `{ multiaddrs }` merge passes straight through, and `patch` is not wrapped at all.

### Rejected, with reasons

- **Raise `maxAddressAge` for this node's peer store.** It is reachable (`createLibp2p`'s `peerStore` init takes it; this repository passes no `peerStore` init today, so `NodeOptions` would need a new option). But any finite value only moves the hour — the stamp is still never refreshed — and `Infinity` makes `#peerIsExpired` unsatisfiable for any record holding an address, so no peer record ever expires again: a correctness bug traded for unbounded growth of the peer store.
- **`peerStore.save`.** One write, and it does reset every stamp (it calls `toPeerPB` *without* `existingPeer`), but it replaces the whole record, so protocols, metadata, tags and the signed envelope survive only if we read and re-supply them. Strictly more clobber risk than the `patch` + `merge` pair, for no saving worth having.
- **Repair unconditionally on every merge.** Two writes and an address-free window on the hot path — the cost the memo ticket just removed — to fix a case that arises once an hour per address.

## Interaction with the other #70 work

`a-commit-skips-the-cohorts-unchanged-address-merges` (the memo) and `a-parsed-address-is-not-stringified-and-reparsed` have both landed; this builds on the memo rather than against it, and the memo's one-minute TTL is what bounds the invisibility window after the hour to a minute. `plan/4-debt-a-cohorts-peer-ids-are-reparsed-on-every-record` also names `peer-address-book.ts` but is about peer-id parsing and touches none of this.

The upstream half is not forgotten and does not gate this: `blocked/libp2p-cannot-restore-an-address-it-aged-out` carries the report for js-libp2p, in the same shape as libp2p/js-libp2p#3692, and says how to retire this repair if the fix ships. Write the code as a workaround over a dependency's behaviour, naming the version it was read on, so that retirement is a deletion rather than an investigation.

The doc paragraph on `MERGED_ADDRS_TTL_MS` says that TTL "exists for the one thing libp2p reports by no event — the peer store dropping a record, or **ageing an address out of one**, from under us". The ageing half of that sentence is aspirational today: the TTL makes the re-offer happen, and the re-offer does nothing. This ticket is what makes it true, so the sentence can stay and gain a reference to the repair.

## TODO

- Widen `PeerAddressBookHost.peerStore` so `merge`'s resolved value exposes `addresses` when it has them, and add `patch`. Keep both optional-shaped: a host without `patch` does the merge and skips the repair.
- In `mergePeerAddresses`, stop discarding the merge's resolved `Peer`: compare the offered (validated, truncated) list against the record it reports, normalising a trailing `/p2p/<peer>` on both sides.
- On a miss, run `patch(live set)` then `merge(offered)` once, bounded to one repair per peer per `MERGED_ADDRS_TTL_MS` via a `repairedAt` on the memo entry that is carried over when the entry is replaced, and only for an offer the memo remembered. Log the repair under the `peer-address-book:` tag family, and a repair that did not take under `WARN:`.
- On a repair whose merge rejects, forget the peer's memo entry as the existing failure path does.
- Add `test/a-relearned-address-comes-back.spec.ts`: a real libp2p node (tcp/noise/yamux, no listen addresses) with `peerStore: { maxAddressAge: 500 }`, a plain address and a circuit address with a trailing `/p2p/<peer>` offered through `mergePeerAddresses` with an injected clock; assert both read back, assert they are gone after ageing (the libp2p premise — if a future libp2p stops ageing them, this is the assertion that says the repair has become redundant), then step the clock past `MERGED_ADDRS_TTL_MS`, offer the same set, and assert both are readable again and the record's protocols are untouched. About a second, not env-gated; follow the premise-spec header style of `relay-third-party-address-gap.spec.ts`.
- Leave `test/peer-address-book.spec.ts` otherwise alone; add a case there only if the bookkeeping rules (one repair per peer per TTL; an unmemoizable offer behaves as today) are not already visible from the new spec.
- Add a paragraph to `docs/internals.md` § Third-Party Address Learning: the ageing rule, why re-writing cannot restore an address, the remove-then-rewrite repair, its one-per-peer-per-TTL bound, and the property that it never removes a readable address. Tie the existing `MERGED_ADDRS_TTL_MS` sentence to it.
- Run only the new spec and `test/peer-address-book.spec.ts` (by file), plus `yarn build` in `packages/db-p2p` and `yarn lint:docs`. List the commands in the handoff.
