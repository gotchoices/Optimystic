description: The networking library's maintainers now have a written report of the bug this project works around locally — once the library has retired an address as too old, writing that same address again has no effect — and our own notes point at that report, so whoever next upgrades the library knows the workaround can go.
architecture: docs/internals.md#third-party-address-learning
files: docs/internals.md, packages/db-p2p/src/peer-address-book.ts, packages/db-p2p/test/a-relearned-address-comes-back.spec.ts
difficulty: easy
----

Decided `maintainer, 2026-12-09`: the step this ticket waited on was performed — the report was filed as [libp2p/js-libp2p#3772](https://github.com/libp2p/js-libp2p/issues/3772), with the report as drafted in the ticket, the version fields of the project's issue template, and a pointer to the unrelated #3051.

# What shipped

The upstream report exists, and the three places in this repository that used to point at the ticket carrying it now point at the issue instead.

Nothing about the running system changed. This ticket's whole deliverable was the filing — which only a human with a GitHub account could do — plus the bookkeeping that makes the filing findable from the code it concerns. The local workaround (`restoreAgedOutAddresses` and `refreshConnectedPeerAddresses` in `packages/db-p2p/src/peer-address-book.ts`) is untouched and still load-bearing: #3772 is open, and nothing in a published libp2p carries a fix for it.

## The report

That an address `@libp2p/peer-store` has aged out can never be restored by re-writing it: `pbToPeer` hides an address whose `observed` stamp is older than `maxAddressAge`, and `toPeerPB` stamps each address it writes with the stamp it finds for those same address *bytes* in the raw stored protobuf — which still holds the expired entry carrying its original stamp. So the write that should restore the address re-writes the very stamp that hides it, by `merge` or by `patch` alike, and the entry is never cleaned up on its own either. Read on `@libp2p/peer-store` 12.0.35, the version libp2p 3.5.4 requires, vendored under `packages/db-p2p/node_modules/@libp2p/peer-store/src/utils/`. The report carries the observed transcript (with `maxAddressAge` lowered to 500 ms), the reason it matters to a stack that registers no peer routing, and the suggested fix — treat an already-expired stamp as absent and stamp the address `Date.now()`.

## What changed in the tree

- `docs/internals.md` §Third-Party Address Learning: the "written to be deleted" sentence at the end of the repair paragraph now names **libp2p/js-libp2p#3772** and the date it was filed, in place of the path of a ticket that is now archived and will eventually be pruned. The retirement rule the ticket carried under *When it lands* is recorded there in the same sentence, matching how the per-stream merge stopgap's retirement is recorded later in the same section: delete the repair with the libp2p version bump that carries the fix, and leave the removing commit named in that document so `git show` still has the whole of it if the fix is ever reverted. The refresh pass for connected peers stays either way, being prevention rather than repair.
- `packages/db-p2p/src/peer-address-book.ts`: the comment on `restampStoredAddresses` names the issue and points at the doc section for the retirement rule, rather than at the ticket path.
- `packages/db-p2p/test/a-relearned-address-comes-back.spec.ts`: the same substitution in its header comment.

## How the fix will be noticed

No board ticket tracks the wait, deliberately — the signal is already in the tree, and is stronger than a parked card. `packages/db-p2p/test/a-relearned-address-comes-back.spec.ts` asserts the broken libp2p behaviour as an executable fact: the first libp2p release that carries a fix makes its middle assertion fail, and the spec's own header says that failure means the repair has become redundant rather than load-bearing. `docs/internals.md` then says what to delete. That is the whole mechanism; the ticket itself asked for nothing more than the filing, and `#3692`'s adoption ticket (`libp2p-carries-the-per-stream-merge-fix`, complete) was filed by hand when that release landed rather than parked for months in advance.

# Validation

Comment and prose changes only, so there was nothing new to test and no test was added or removed.

- `yarn lint:docs` — 49 documents, 919 anchored citations, 966 file mentions, 892 links, all resolve.
- `yarn build` in `packages/db-p2p` — clean.
- `node --import ./register.mjs node_modules/mocha/bin/mocha.js test/a-relearned-address-comes-back.spec.ts` in `packages/db-p2p` — 2 passing (3s), confirming the spec whose comment changed still compiles and that the libp2p premise it pins is unchanged.

Not run, per `tickets/rules/testing.md`: the package's full suite, `test:integration`, `check:rn`. `yarn typecheck` from the root does not apply — neither Quereus plugin was touched. `yarn lint:deps` does not apply — no manifest changed and no import was added.

# Not done, and why

- **No release note.** Nothing a host installs behaves differently. The next release's notes may want a *Not in this release* bullet naming libp2p/js-libp2p#3772 as still open, the way v1.27.0's notes carried one for #3692 while it was unmerged; that is the release pass's call, and `.release-notes.pending.md` has no open section to put it in.
- **No review pass.** The ticket declared `review: skip`, and the work was as mechanical as that estimate assumed — one sentence of prose and two comment references, with no behaviour to get wrong. The one judgment call is the paragraph above about tracking the wait with a test rather than a board ticket.
