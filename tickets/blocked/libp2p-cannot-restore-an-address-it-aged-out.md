description: Ask the networking library's maintainers to fix the cause of a bug we are working around locally: once the library has retired an address as too old, writing that same address again has no effect, so the address can never be used again.
architecture: docs/internals.md#third-party-address-learning
files: packages/db-p2p/node_modules/@libp2p/peer-store/src/utils/to-peer-pb.ts, packages/db-p2p/node_modules/@libp2p/peer-store/src/utils/bytes-to-peer.ts, packages/db-p2p/src/peer-address-book.ts
needs: action
question: File the issue below on js-libp2p — an expired address keeps its old timestamp, so no later write restores it — and paste its number here.
if-nothing: Nothing breaks: the two local workarounds carry it indefinitely, as code an upstream fix would have retired.
then: complete
checked: 2026-12-09
----

**Blocked: a step that needs a human's GitHub account.** Unblocks the moment the issue is filed; `decision: done` with the issue number in `decision-note:` is the whole of what is wanted, and the ticket then goes straight to `complete`.

Found in `fix/a-learned-address-expires-after-an-hour-and-cannot-be-relearned`. The local workarounds are `implement/a-relearned-address-comes-back` (the addresses this node is told about) and `implement/a-connected-peers-address-does-not-lapse` (the ones it learned from a peer's own `identify`). Both stand on their own and neither waits for this.

Worth filing because the last report of this shape was accepted and shipped: libp2p/js-libp2p#3692 became libp2p 3.5.4, tracked here by `libp2p-carries-the-per-stream-merge-fix` (complete). The behaviour below also looks unintended rather than designed — it leaves a never-before-seen address restorable and a returning one permanently unrestorable, which is the opposite of what an ageing policy would want.

## The report, ready to send

Read on `@libp2p/peer-store` 12.0.35, the version libp2p 3.5.4 requires.

> **An address the peer store has aged out can never be restored.**
>
> `pbToPeer` (`src/utils/bytes-to-peer.ts`) filters a record's addresses on read by `observed > Date.now() - maxAddressAge`. `toPeerPB` (`src/utils/to-peer-pb.ts`) stamps each address it is about to write with the `observed` it finds for those same address bytes in `options.existingPeer.peerPB.addresses` — the raw stored protobuf, which still holds the expired entry with its original stamp — and falls back to `Date.now()` only for bytes absent from the stored record.
>
> So re-writing an address that has already expired re-writes its original stamp, and the address stays filtered out of every read. `merge` and `patch` both reach that step, so neither strategy escapes it; `#saveIfDifferent` then finds the rebuilt record unchanged and writes nothing. The entry is not cleaned up either: `touch` keeps expired addresses, and `#peerIsExpired` deletes the record only when `updated` is older than `maxPeerAge` **and** no address is unexpired — while any write refreshes `updated` once per `maxPeerAge / 10`, so a peer whose address keeps being re-offered never ages out and never gets a clean slate.
>
> Observed with `maxAddressAge` lowered to 500 ms so the hour is watchable:
>
> ```
> immediately after merge          : [ '/ip4/10.0.0.7/tcp/4001' ]
> after ageing                     : []
> after RE-merge of the same addr  : []
> after patch   of the same addr   : []
> after merging a NEW address      : [ '/ip4/10.0.0.8/tcp/4001' ]
> ```
>
> A different address merges normally, which rules out the record being broken or deleted: it is specifically the previously-known address that cannot be restored.
>
> Why it matters to a stack with no peer routing: ageing assumes an address can be re-fetched through peer routing, but a node that registers no `peerRouters` re-learns addresses from its own application messages instead. Re-offering the address is the designed remedy there, and it silently does nothing — so a peer reachable only through a circuit relay becomes permanently undialable while every log still reads healthy. It also means an address learned from a long-lived connection's `identify` lapses an hour in and stays unreadable for as long as that connection lasts, since on an established connection every write touching the address is a re-offer of the same unchanged bytes — for a phone parked on a relay, hours of being undialable by everyone it has not met.
>
> Suggested fix: when the stamp found for an address is already older than `maxAddressAge`, treat the address as new and stamp it `Date.now()`, rather than preserving a stamp that makes it unreadable. Preserving stamps for *live* addresses — which is what that lookup is for, so an unchanged record is not rewritten — is unaffected.

## When it lands

An upstream fix makes the local repair in `peer-address-book.ts` redundant, not wrong — it would simply never find an offered address missing. Retire it the way the per-stream merge wrapper was retired: delete it with the version bump, and leave the removing commit named in `docs/internals.md` so `git show` still has it if the fix is ever reverted. The connected-peers refresh pass stays useful regardless, since it is prevention rather than repair.
