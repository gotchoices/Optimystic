description: An address the program had already decoded was turned back into text and decoded again before being published or judged; it now carries the decoded form through, and only text arriving from another node is still decoded to check it is an address.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/src/network/peer-record-cache.ts, packages/db-p2p/src/libp2p-key-network.ts, packages/db-p2p/src/cluster/service.ts, packages/db-p2p/src/repo/service.ts, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/network/relay-reservation.ts, packages/db-p2p/test/peer-address-book.spec.ts, packages/quereus-plugin-optimystic/test/collection-factory-key-network.spec.ts, docs/internals.md, packages/db-p2p/docs/cluster.md
----

# A parsed address is not stringified and reparsed

From GitHub [#70](https://github.com/gotchoices/Optimystic/issues/70). Implemented in `ticket(implement): a-parsed-address-is-not-stringified-and-reparsed`; reviewed and completed here.

## What landed

`packages/db-p2p/src/peer-address-book.ts` gained a module header stating one rule, and the rest of the change follows from it:

- **Arrived parsed** — a `Multiaddr` libp2p itself built (`Connection.remoteAddr`, a peerStore record's `addresses`, this node's own `getMultiaddrs()`) is carried as a `Multiaddr` and never stringified-and-reparsed to re-establish what it already is.
- **Arrived from the wire** — a string another node handed us (a `ClusterRecord.peers[*].multiaddrs` entry, a redirect payload's `addrs`, a matchmaking contact hint) is still parsed, by `parseCarriableMultiaddrs` (was `validMultiaddrStrings`), reached only through `mergePeerAddresses`. That parse is the trust boundary and stayed.
- An address becomes wire text only where it goes on the wire: `findCluster` filling `ClusterPeers.multiaddrs`, and the three redirect resolvers filling a payload's `addrs`.

Mechanically: `parseCarriableMultiaddrs` returns the `Multiaddr[]` it parsed rather than the strings it was handed, so `mergePeerAddresses` no longer re-parses them; `publishableConnectionAddr`, `unionPublishableAddrs`, `publishableAddrsForPeer`, `advertisedAddrsForPeer`, `routesThroughRelay` and `classifySelfDialability` all work in `Multiaddr`; `PeerStoreRecord.addrs` is `readonly Multiaddr[]` and `readPeerStoreRecord` no longer calls `toString()`; `routesThroughRelay`'s fail-open `catch` is deleted because no caller can now pass an unparseable address; and `log` is gone from the four functions whose only use of it was a rejection arm nothing can reach. The wire formats did not change — `ClusterPeers.multiaddrs` and a redirect's `addrs` are still `string[]` carrying the same text.

`docs/internals.md` § Third-Party Address Learning and `packages/db-p2p/docs/cluster.md` § Access Control record the parsed/wire asymmetry and the renamed validator.

## Review findings

### Found and fixed in this pass

**1. A regression in the dependent package — two failing tests (the one real defect).** `packages/quereus-plugin-optimystic/test/collection-factory-key-network.spec.ts`'s `createMockLibp2p` stubbed the peer store with `addresses: [{ multiaddr: { toString: () => '/ip4/127.0.0.1/tcp/4001' } }]`. With `readPeerStoreRecord` now passing the stored instance through untouched, that literal reaches `classifySelfDialability` → `routesThroughRelay`, which calls `getComponents()` on it, so `findCluster` **threw** `TypeError: addr.getComponents is not a function` and the suite came back 1468 passing / 2 failing. The implement handoff converted six such stubs inside db-p2p and predicted its own full-suite run would catch any it had missed — it missed this one because the ticket ran no dependent package's suite at all. Fixed by making the stub a real `multiaddr('/ip4/127.0.0.1/tcp/4001')`, the same conversion the six got, with a comment saying why the parsed form is required. The suite is now 1470 passing / 0 failing.

No production exposure behind it: `PeerStoreReader` types that field `Multiaddr` and both call sites reach it through a typed `Libp2p`, so only the spec's `as unknown as Libp2p` cast let the lie through. I deliberately did **not** add a runtime guard — that would reintroduce the fail-open arm this ticket set out to delete, and the type is already the right enforcement rung.

**2. The module header over-claimed the invariant it asks to be reviewed first.** It said an address becomes text "at exactly one place: the wire … and nowhere else", while `unionPublishableAddrs` reads `toString()` to build its de-duplication keys and `getSelfMultiaddrs` produces the self entry's text on the very same `findCluster` path. Reworded to say where text is *produced for the wire*, and to name the de-duplication read as the memoized-text case it is.

**3. `libp2p-key-network.ts`'s wire-boundary comment claimed to be "the one place on this path that produces it"** — the self branch twenty lines above produces wire text on the same path. Reworded to name both.

### Recorded as a tripwire, not a ticket

**The empty/root-multiaddr rejection is gone from both non-wire paths.** `publishableConnectionAddr` lost it (the handoff flagged this as its one real behaviour narrowing) and so did `unionPublishableAddrs`'s advertised half, whose test was deleted — that second one the handoff did not call out separately. These are the two rules where its "every rule they pinned still has exactly one home" claim does not hold: both now have none, by design.

I checked the exposure and it is nil rather than merely small. Every source that feeds either half already drops an empty address: libp2p's `identify` filters them out of both `listenAddrs` and a signed peer record (`isEmptyMultiaddr`, `@libp2p/identify` as vendored under `packages/db-p2p/node_modules`, `dist/src/utils.js:29-40` and `:109`), and `parseCarriableMultiaddrs` rejects one from the wire. So no reachable path puts one in the peer store, and the worst case if one appeared is a wasted slot in a record *we* publish, which the recipient's own validator rejects on arrival rather than merging. Recorded as a `NOTE:` on `unionPublishableAddrs` with that revisit condition ("if a peerStore address source turns up that does not filter empty addresses").

### Checked, nothing found

- **The representation rule itself.** Audited every `multiaddr()` call in the `src/` of db-p2p, db-core and quereus-plugin-optimystic. Four remain, all legitimate: `peer-address-book.ts`'s own wire validator, `matchmaking/arrival-push-send.ts` (a wire hint), and `network/bootstrap-contact.ts` and `network/hole-punching.ts` (configuration strings, parsed once at node construction). This also confirms the ticket's central claim statically: the only `multiaddr()` in `peer-address-book.ts` is reachable solely through `mergePeerAddresses` *below* the memo, so in the steady state the file contributes zero parses.
- **The deleted fail-open `catch` in `routesThroughRelay`.** Verified against the vendored library rather than assumed: `Multiaddr#getComponents()` in `@multiformats/multiaddr@13.0.3` (`dist/src/multiaddr.js:63`) is a pure `map` over already-decoded components and cannot throw, and the one throwable call left on that path, `peerIdFromString` inside `isRelayComponent`, keeps its own `catch`. Deleting the arm is safe.
- **De-duplication semantics.** The old `unionPublishableAddrs` deduped a `Set` of raw strings; the new one keys a `Map` on `toString()`. Those are the same strings — the old producers obtained them by the same `toString()` calls — so ordering, survivorship on truncation, and connection-first precedence are unchanged.
- **Sharing peer-store `Multiaddr` instances.** `PeerStoreRecord.addrs` now holds the peer store's own instances, cached in `PeerRecordCache`. A `Multiaddr` is immutable, the cache is TTL- and event-invalidated, and nothing mutates an address, so the sharing is safe and retains nothing the decode did not already allocate.
- **Every dependent package.** Eight packages depend on db-p2p; only `quereus-plugin-optimystic` touches the changed surface (finding 1). The five storage/reference packages have no source mention of it, and their suites, the root build, the root typecheck and `yarn check:rn` all pass.
- Happy path, edge cases and error paths through the changed functions were read and exercised: the peerStore-miss / throws / absent arms of `publishableAddrsForPeer`, the per-peer and per-record caps, the memo skip and its failure-path forget, and the `direction !== 'outbound'` rule all behave as before and keep their own assertions.

### Checked and deliberately left alone

- **`SupervisedRelay.dialAddr` in `network/relay-reservation.ts` is parsed, stringified (`:123`) and re-parsed at dial time (`:708`)** — literally the shape this ticket set out to remove. Left as a string: fourteen of its fifteen uses are log and error text, the single parse is one per dial attempt on the cold reservation path, and it is absent from the measured commit path. Not a defect, and no condition that could later make it one, so not a tripwire either.
- **`test/relay-self-relay-only-dial.spec.ts` stringifies the peer store and re-parses for `routesThroughRelay`.** Test-only, and the text is what its failure messages print; the implementer's comment at the site already says so.
- **The `log` parameter dropped from four exported functions.** The handoff explicitly invited a reviewer to object. I did not: in each case the only use was a rejection arm no input can now reach, and keeping a parameter nothing ever writes to is worse than the churn of removing it.
- **`publishableConnectionAddr` reduced to two statements.** Kept as a function: it is the single home of the direction rule and carries the accepted-tradeoff `NOTE:` about circuit addresses that its two call sites need to meet.
- **Three call sites each repeat `(await publishableAddrsForPeer(...)).map(a => a.toString())`.** Not extracted into a string-returning helper. The module's rule wants the stringify *visible* at each wire boundary; hiding it behind a helper would defeat the thing the change is trying to make legible, and each site already carries a one-line comment saying so.
- **File size.** `packages/db-p2p/src/peer-address-book.ts` is 617 lines (`wc -l`), comfortably inside this package's norms — seven `src/` files run from 1997 to 4651 lines.

### Tests

Added none, and that is the right answer here. The one defect found was a stub lying about a type the compiler already enforces at the real boundary; a test asserting that a `Multiaddr` has `getComponents` would be testing the library, and the fixed stub is itself what now exercises the contract.

I audited the handoff's "check for lost coverage" claim, which removed six behavioural assertions against one extended. Four are legitimately re-homed or unrepresentable: the two unparseable-address rows are now ruled out by the type, and the fail-open row plus its two `classifySelfDialability` dependents covered a branch that is deleted and provably unreachable (see above). Two are not re-homed — the empty-connection-address row and `unionPublishableAddrs`'s "validates the advertised half" — because the change removes those rules by design; that is the tripwire recorded above rather than coverage to restore.

### Not re-verified

The **96 `multiaddr()` parses per steady-state commit** figure now in `docs/internals.md` rests on a counter the implementer patched into the vendored `@multiformats/multiaddr` and then reverted. I confirmed the working tree is clean of that patch but did not re-run the three-node harness to reproduce the number. The static half of the same claim — that this repository's own code contributes none of those parses — I did verify, by the call-site audit above.

### Pre-existing / environment

`@optimystic/upgrade-check`'s build-freshness guard failed once with `@quereus/quereus: not built (missing dist/src/index.js)`, naming the sibling repository `C:\Projects\quereus`. The file is present and the portal symlink resolves correctly (checked both directly), and an immediate re-run of the same suite passed 395/395. Transient and undiagnosed — most likely a Windows filesystem hiccup in the guard's `stat` — and nothing in this change can reach a sibling repository's build output, so no `.pre-existing-error.md` was written and nothing was added to `.pre-existing-known.md`.

## Commands run

All from the repository root unless noted; all green.

- `yarn lint`, `yarn lint:docs` (49 documents, 919 citations, all resolve), `yarn lint:deps`
- `yarn build`, `yarn typecheck` (every workspace; db-p2p's tsconfig includes `test`, so the specs are typechecked too)
- `yarn workspace @optimystic/db-p2p test` — **3978 passing, 105 pending, 0 failing**
- `yarn workspace @optimystic/db-p2p test:integration` — **61 passing, 2 pending, 0 failing**
- `yarn workspace @optimystic/quereus-plugin-optimystic test` — **1470 passing, 16 pending, 0 failing** (1468 passing / 2 failing before the stub fix)
- `yarn workspace @optimystic/db-p2p-storage-fs test` (156), `…-ns` (89), `…-web` (85), `@optimystic/reference-peer` (6), `@optimystic/upgrade-check` (395) — all passing
- `yarn check:rn` — passed (Metro 20.4 s, hermesc 12.3 s)
