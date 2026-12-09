description: When one machine tells another how to reach the rest of the group, the listener decodes each machine's identity from text before deciding whether it already knows those addresses — and in normal running it always does, so the decoding is thrown away about forty times per save. Decode only when something is actually about to be written.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-core/src/network/i-peer-network.ts, packages/db-p2p/src/libp2p-key-network.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/cluster/service.ts, packages/db-p2p/src/cluster/client.ts, packages/db-p2p/src/repo/client.ts, packages/db-p2p/test/peer-address-book.spec.ts, packages/db-p2p/test/cluster-service-redirect.spec.ts, packages/db-p2p/test/peer-address-learning.spec.ts, packages/db-p2p/test/coordinator-cache-hint.spec.ts, packages/db-p2p/test/logger.spec.ts, docs/internals.md, docs/debugging.md
difficulty: medium
----

# A skipped address offer decodes no peer id

The peer-id half of GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70), planned from `plan/debt-a-cohorts-peer-ids-are-reparsed-on-every-record`. The address half is done: `complete/a-commit-skips-the-cohorts-unchanged-address-merges` added the per-peer offer memo, and `complete/a-parsed-address-is-not-stringified-and-reparsed` settled the parsed-vs-wire rule for addresses. This ticket applies that same rule to a peer *identity*, at the one site that spends the most on it. Its sibling, `implement/a-cohort-members-key-comes-from-the-record-already-read`, takes the second site; the two do not overlap and either can land first.

## What was measured, and by whom

The plan ticket's figures, measured by the fix ticket that separated out this residue (three real libp2p nodes over loopback in one process, `clusterSize: 3`, a four-row `Tree.replace` as one commit, counted after a warm-up commit, `peerIdFromString` counted by a temporary counter in the vendored `@libp2p/peer-id` and bucketed by calling frame, summed over all three nodes):

```
   114  peerIdFromString()  total, per commit
    40    mergeRecordPeerAddresses   <- this ticket
    38    peerIdBindsPublicKey       — signature validation, real crypto, NOT this ticket
    24    Libp2pKeyPeerNetwork.findCluster   <- the sibling ticket
     8    ClusterCoordinator.requestMember   — at the dial boundary, left alone
     4    PeerRecordCache.fetch              — at the peerStore boundary, left alone
```

On the reporter's Galaxy S7 a Hermes profile attributed 254 ms of base-x decoding to `peerIdFromString` across this path. Divided evenly that is about 2.2 ms per decode, so the 40 here are worth roughly 90 ms of that 254 ms. That division is an attribution over a bucketed profile, not a per-call measurement — treat it as a magnitude.

## Why all forty are waste

`mergeRecordPeerAddresses` (`packages/db-p2p/src/peer-address-book.ts`) walks a cluster record's peer map and calls `peerIdFromString` on every entry's key before handing the entry to its `sink`. The sink leads, by either ingress, to `mergePeerAddresses` — whose **first real act is to decide the offer is identical to the last one and return**. The sibling ticket measured that outcome: a steady-state commit now dispatches **zero** address merges. So in the steady state every one of those 40 decodes is paid in order to be discarded, and the memo that was added to make the offer free cannot reach them, because they happen upstream of it.

That is the same shape the address ticket already fixed one layer down. `mergePeerAddresses`'s memo check deliberately sits **above** `parseCarriableMultiaddrs`, so a skipped offer takes the address parse with it rather than paying it to discard the result. The peer id simply never got the same treatment.

## The decision: the seam carries text, and the decode happens at the peer store

The plan ticket framed the fix as "carry the decoded identity instead of the text". **That direction is wrong for this seam and the ticket resolves it the other way**: decode as *late* as possible, once, at the boundary that needs the decoded form. Three reasons, and they are worth stating because a reviewer will ask:

- The waste here is an *early* decode that is thrown away, not a late one that is repeated. Nothing between the record's peer map and `peerStore.merge` wants a `PeerId`; the intervening code wants a map key and a log prefix, both of which are the text.
- This layer already runs in peer-id-string space by design — see the module header of `packages/db-p2p/src/reactivity/forwarder-host.ts`, which says so explicitly for the reactivity host. Pushing decoded ids up through the record ingress would fight that, and would be the wide cross-package diff the plan ticket warned about.
- The only consumer of the decoded id is `host.peerStore.merge(peerId, …)`, which is exactly one call.

So: **`mergePeerAddresses` takes the peer id as text and decodes it immediately before it dispatches a merge.** A skipped offer, an addressless offer, a self offer and a host without a peer store all cost no decode at all.

Rejected, in one line each: a bounded memo over `peerIdFromString` (a cache standing in for an ordering that is simply wrong, needing its own size bound and its own justification, over attacker-supplied strings); and keeping `IPeerNetwork.recordPeerAddresses` at `PeerId` while passing a thunk (`() => PeerId`) to defer the decode (same effect, obscured). These are argued here, not at a code site — add an accepted-tradeoff `NOTE:` only if a reviewer actually raises one.

## The shape

### `mergePeerAddresses` takes a string

```ts
export function mergePeerAddresses(
	host: PeerAddressBookHost,
	peerIdStr: string,
	addrs: string[],
	log: AddressLog,
	options: MergePeerAddressesOptions = {}
): void
```

Its body runs in this order, and the order is the whole ticket:

1. **Cheap self check** — `peerIdStr === host.peerId.toString()` then return. The fast path for the only spelling that occurs in practice.
2. `addrs.length === 0` then return.
3. `host.peerStore?.merge` is not a function then return. (Several test doubles build a node without a peer store; they must still cost nothing.)
4. **Memo gate**, keyed on `peerIdStr` and `offeredSetKey(addrs)` — return when the key matches and the entry is inside `MERGED_ADDRS_TTL_MS`.
5. **Decode**: `peerIdFromString(peerIdStr)`. On a throw, log a `WARN:` and return. This is the only decode in the function, and it is reached only by an offer that is about to be written.
6. **Canonical self check** — `peerId.toString() === host.peerId.toString()` then return. The exact compare that runs only when the cheap one above failed, mirroring how `isRelayComponent` defers to `samePeerId` in this same file.
7. `parseCarriableMultiaddrs`, then the `MAX_MERGED_ADDRS_PER_PEER` truncation, the `peer-address-book:merge` log, the memo `set`, the dispatch, the repair window and the `.catch` — all exactly as today.

Steps 5 and 6 go **above** step 7, not below it: today an unparseable id is rejected before any address is parsed, and that ordering must survive, or a record of garbage ids starts paying the address validation too.

**Two keys, and they must not be crossed.** The memo is keyed on the text the caller handed over; the repair path's `peerKey` — `everyOfferedIsStored` and `addrTextAsStored`, which compare against the `/p2p/<id>` text inside a stored address — must be the *canonical* `peerId.toString()` from step 5. `claimRepairWindow` and `forgetOffer` address the memo, so they take the memo's key. Name the two variables distinctly and say in a comment which is which; this is the one place in the change where a silent mistake is possible.

### A skipped offer no longer disturbs the peer record cache

`Libp2pKeyPeerNetwork.recordPeerAddresses` today drops the peer's `PeerRecordCache` entry *before* calling `mergePeerAddresses`, to close the window between the synchronous call and the merge's asynchronous `peer:update`. With the memo skipping nearly every offer, that drop is now pure loss: it throws away a fresh record and makes the next cohort assembly re-read the peer store — a protobuf decode plus a `Multiaddr` per stored address, which is the cost `PeerRecordCache` exists to avoid and which `docs/internals.md` already attributes 16 `multiaddr()` parses per commit to.

So `MergePeerAddressesOptions` gains:

```ts
/**
 * Called with the canonical peer key immediately before the peerStore merge is dispatched — and
 * not at all for an offer the memo skipped, a self offer, or an undecodable id. A cache keyed on
 * the peer is dropped here, so it is dropped exactly when the record is about to change.
 */
beforeMerge?: (peerKey: string) => void
```

`Libp2pKeyPeerNetwork.recordPeerAddresses` passes `peerKey => this.peerRecords.invalidate(peerKey)` and no longer invalidates on its own. It fires for the dispatch only, not for `restoreAgedOutAddresses`'s writes: the repair runs inside the merge's `.then`, where the `peer:update` listener on `PeerRecordCache` is the whole of what is needed.

This half is a second-order win and is **unmeasured**: between 13 and 40 of the 40 sink calls per commit reach a `Libp2pKeyPeerNetwork` (the rest go through the cluster service's resolver, which holds no such cache), and each one it reaches costs a later peerStore read. Say so in the handoff and do not claim a figure for it unless you measure one.

### The seam carries text

`IPeerNetwork.recordPeerAddresses` (`packages/db-core/src/network/i-peer-network.ts`) becomes:

```ts
recordPeerAddresses?(peerIdStr: string, multiaddrs: string[]): void;
```

Its doc comment already explains why the addresses cross as strings ("so db-core needs no multiaddr dependency"); extend it to say the identity crosses as text for the same kind of reason — the implementation decodes it once, where libp2p needs the decoded form — and note the deliberate asymmetry with `connect(peerId: PeerId, …)` on the same interface, whose callers hold a decoded id because they are about to dial with it.

Call sites:

- `mergeRecordPeerAddresses`'s `sink` becomes `(peerIdStr: string, addrs: string[]) => void`, and the function **stops decoding**. Its per-entry `try`/`catch` and its `WARN: record carried an unparseable peer id` line go away; the `MAX_LEARNED_PEERS_PER_RECORD` cap, the `skipId` filter and the addressless-entry skip all stay exactly as they are, and the cap still counts **candidates, not successes** — the invariant the plan ticket calls out, and the reason a record of nothing but garbage ids still cannot spend unbounded work.
- `ClusterService`'s `recordPeerAddresses` component type (`packages/db-p2p/src/cluster/service.ts`) and the resolver injected in `packages/db-p2p/src/libp2p-node-base.ts` take the string. The node-base resolver is currently typed `(peerId: any, …)` — give it the real type while you are there.
- `ClusterClient` and `RepoClient` redirect sites pass **`nextId.toString()`**, not the raw `next.id` off the payload. They have already decoded the target to build the next client, so the canonical spelling is free there (`@libp2p/peer-id` memoizes `toString()`), and passing it keeps the memo and the record-cache invalidation keyed canonically on that path.

### Where the unparseable-id warning now comes from

The `WARN:` moves from `mergeRecordPeerAddresses` to `mergePeerAddresses`, so reword it to something that does not claim to know it came from a record — it no longer does. That moves the line's **logging namespace on the outbound path**: today `ClusterClient` passes its own logger into `mergeRecordPeerAddresses`, so the warning appears under `cluster-client`; afterwards the outbound sink is `Libp2pKeyPeerNetwork.recordPeerAddresses`, whose `addressLog` puts it under `libp2p-key-network`. The inbound path is unchanged (`ClusterService` and the node-base resolver both use the `peer-address-book` logger).

Three places record that and all three need updating: the `cluster-client` row in `docs/debugging.md` (it currently claims unparseable-peer-id warnings), the `peer-address-book` row beside it, and the prose below the table that contrasts the inbound and outbound namespaces. `packages/db-p2p/test/logger.spec.ts` checks that every emitted namespace has *a* row, not that a row's prose is true, so this will not fail a test — it is yours to get right by hand.

### Documentation

`docs/internals.md` § Third-Party Address Learning is the anchor. Two edits: the paragraph describing the arrived-parsed / arrived-from-the-wire asymmetry gains its peer-id half (an identity crosses this seam as text and is decoded once, at the peer store), and the sentence naming the seam — "the optional `recordPeerAddresses?(peerId, multiaddrs: string[])` on `IPeerNetwork`" — takes the new signature. The module header of `packages/db-p2p/src/peer-address-book.ts` states the rule for addresses; add the identity sentence there too, since that header is what the sibling ticket's review treated as the invariant the representation rests on.

## Edge cases & interactions

| Case | What must hold | How it is verified |
|---|---|---|
| A record naming **this node**, canonical spelling | Dropped before any decode. Two filters cover it: `skipId` in `mergeRecordPeerAddresses` (inbound only — `ClusterClient` passes none) and the cheap self check, step 1. | Existing self tests in `peer-address-book.spec.ts`. |
| A record naming this node in a **CIDv1 libp2p-key spelling** | Still dropped. Today the single normalizing self check catches it; after the change only step 6 does, and it sits below the memo gate. Losing it would have the node merging wire-supplied addresses into its own peer-store record. | One new test (below). |
| An **undecodable** id | One failed decode, a `WARN:`, no merge, no memo entry, no address parse — the same cost and the same outcome as today, at a different site. | The existing assertion, re-homed to `mergePeerAddresses`. |
| A record of **64 garbage ids** | Total decodes unchanged: the cap stops the traversal at `MAX_LEARNED_PEERS_PER_RECORD` candidates, and each candidate costs one failed decode wherever it happens. No address parsing, no memo entries, bounded log lines. | The existing "counts candidates, not successes" test, with its assertion moved from *where* the warnings come from to *how many candidates* reach the sink. |
| **Memo growth under hostile input** | Entries are still written only at dispatch, so an undecodable id can never occupy one, and `MERGED_ADDRS_TRACKED_PEERS`, `MERGED_ADDRS_MEMO_MAX_OFFERED` and `MERGED_ADDRS_MEMO_MAX_CHARS` keep their stated bounds. | Inspection plus the existing memo-bound tests. |
| **Two spellings of one peer** arriving in different records | Two memo slots instead of one; each suppresses its own spelling correctly and the first offer of each dispatches. Acceptable, and unreachable in practice — every producer writes `PeerId.toString()` keys (`findCluster`), and both redirect sites now pass `nextId.toString()`. | Inspection; state it in the handoff. |
| `PeerRecordCache.invalidate` now keyed on the **offered text** | A non-canonical spelling invalidates nothing. Bounded by the cache's own `peer:update` listener, which fires on the merge that follows. Same practical reach as the row above. | Inspection. |
| A host with **no peer store** (test doubles) | Costs no decode: step 3 precedes step 5. | Typecheck plus the existing double-driven specs. |
| The **repair path**'s two keys | `everyOfferedIsStored` and `addrTextAsStored` get the canonical key; `claimRepairWindow` and `forgetOffer` get the memo's. | The existing repair and TTL tests in `peer-address-book.spec.ts` cover both arms; crossing the keys fails them. |
| `beforeMerge` | Fires once per dispatched merge, never for a skip, never for the repair's writes. | One new test (below). |
| **React Native** | No import changes anywhere in the diff, so the RN surface is untouched. `yarn check:rn` is the reviewer's run, not yours. | Inspection. |

## Tests

Per `tickets/rules/testing.md`, run only the specs you change plus the ones covering what you changed. Three test movements and two new tests; nothing else.

**Re-homed, not added** — the unparseable-id assertion moves from `mergeRecordPeerAddresses` to `mergePeerAddresses`, because that is where the rejection now lives. The "counts candidates, not successes" test keeps its name and its point, but asserts on the number of sink calls and the presence of the cap line rather than on a count of warnings the traversal no longer emits. `makeSink` in `peer-address-book.spec.ts` stops stringifying a `PeerId`.

**Two new, each pinning one named invariant with real branching that no type enforces:**

- *a record naming this node in a non-canonical spelling merges nothing* — build the self id's CIDv1 form with `peerId.toCID().toString()`, offer an address under it, assert `peerStore.merge` was never called. This is the one behaviour the restructure can silently lose, and it is the difference between a node writing its own record from wire data and not.
- *an offer the memo skips does not drop the peer's record-cache entry* — drive `mergePeerAddresses` twice with the same set and a recording `beforeMerge`, and assert it fired exactly once.

Do **not** add a test asserting a decode count: it is not observable without patching `node_modules`, and the two tests above pin the behaviour that matters. The signature changes are the compiler's business.

## Measurement, which is this ticket's whole justification

Re-count on `packages/db-p2p/test/unchanged-cohort-merges-nothing.integration.spec.ts` — the three-node loopback harness the sibling ticket built, which already wraps per-node hooks on a warm-up-then-counted commit. Patch a temporary counter into the vendored `@libp2p/peer-id` (under `packages/db-p2p/node_modules`), bucket by calling frame as the fix ticket did, run the spec before and after your change, and report both totals and the per-frame breakdown in the handoff. **Revert the vendored patch and confirm the working tree is clean of it before you hand off** — the sibling ticket's review had to check that by hand.

Expected: the `mergeRecordPeerAddresses` bucket goes to **0**, and the total from **114 to about 74**. If the before-run does not reproduce roughly 40 in that bucket, stop and say so in the handoff rather than reporting the predicted figure — the two address tickets have landed since the original count, and a changed baseline is a finding.

Write any log you need to grep under `tickets/.logs/`, nowhere else.

## TODO

- [ ] Change `mergePeerAddresses` to take `peerIdStr: string` and move the decode to step 5 of the order above; add the canonical self check at step 6.
- [ ] Separate the memo key from the canonical peer key, name both distinctly, and comment which is which.
- [ ] Add `beforeMerge` to `MergePeerAddressesOptions`; call it immediately before the dispatch only.
- [ ] Strip the decode, the `try`/`catch` and the unparseable-id `WARN:` out of `mergeRecordPeerAddresses`; change its `sink` type; leave the cap, the `skipId` filter and the candidate-counting rule untouched.
- [ ] Change `IPeerNetwork.recordPeerAddresses` to take the id as text and extend its doc comment (why text, and the asymmetry with `connect`).
- [ ] Update `Libp2pKeyPeerNetwork.recordPeerAddresses` (string parameter, `beforeMerge` instead of its own invalidate), `ClusterService`'s component type, the `libp2p-node-base.ts` resolver (and give it a real type), and both redirect sites to pass `nextId.toString()`.
- [ ] Re-home the unparseable-id assertion; rework the candidate-counting assertion; fix `makeSink` and the `PeerId`-typed doubles in `cluster-service-redirect.spec.ts`, `peer-address-learning.spec.ts` and `coordinator-cache-hint.spec.ts`.
- [ ] Add the two new tests.
- [ ] Reword the unparseable-id `WARN:`; update the `cluster-client` and `peer-address-book` rows in `docs/debugging.md` and the inbound/outbound namespace prose below the table; check `test/logger.spec.ts`'s inbound warning test still matches the new wording.
- [ ] Update `docs/internals.md` § Third-Party Address Learning (the asymmetry paragraph, the seam signature) and the module header of `peer-address-book.ts`.
- [ ] Build db-core and db-p2p, `yarn typecheck` from the root, run the specs you touched plus `peer-address-book.spec.ts` and `logger.spec.ts` by file, and `yarn lint:docs` for the doc edits.
- [ ] Measure before and after as above; revert the vendored counter; report both numbers, and say plainly that the record-cache half is unmeasured.
