description: On a machine that keeps its database to itself, with no peer network, the large files a row pointed at are kept for ever after the row is deleted. The pass that frees them is built only for a machine that is part of a network, so a single-machine application's disk use only ever grows.
architecture: docs/blobs.md#lifetime
files: packages/db-p2p/src/blob/reclaim-pass.ts (`BlobReclaimPass`), packages/db-p2p/src/libp2p-node-base.ts (the only place a `BlobReclaimPass` is built), packages/db-p2p/src/blob/single-machine-blob-service.ts (`announce`, and its note that an `owed` hold "is released only by reclaiming"), packages/quereus-plugin-optimystic/src/optimystic-adapter/collection-factory.ts (`resolveBlobBackend`), packages/quereus-plugin-optimystic/src/optimystic-adapter/blob-pins.ts (`SqlBlobPins`), packages/quereus-plugin-optimystic/test/content-store.spec.ts, @quereus/quereus/src/vtab/test-support/content-store-conformance.ts (the `lifetime` and `reopen` hooks)
severity: wrong-result
likelihood: normal-use
tradeoffs: docs/blobs.md opens its own Lifetime section with "nothing reclaims block storage today, so a blob that is never reclaimed is no worse than a base64 value in a row" — on that reading a single-machine host simply has the same unreclaimed storage its rows already have, and building a second reclaim path for the one deployment shape with no cohort is a new scheduled deleter of data in a codebase that deliberately keeps exactly one.
----

# A single-machine blob store never reclaims what it announced

## What happens

A host that runs the Quereus plugin on a transactor with no libp2p node — `local`, `test`, `mesh-test`, or one of its own — gets a `SingleMachineBlobService` for its large values. When a transaction commits a row that references a blob, the plugin announces it; on that service `announce` takes the **`owed` hold**, which is what keeps the bytes on the machine for as long as a committed row needs them.

Nothing ever releases that hold. The service's own comment says so plainly: there is nobody to copy to, so the hold "is released only by reclaiming, once `scope` stops listing the reference". The pass that does that reclaiming, `BlobReclaimPass`, is built in exactly one place — `packages/db-p2p/src/libp2p-node-base.ts`, when a node is built. A single-machine host has no node, so no pass, so the hold stays for the life of the storage.

The effect: delete the row, and the file's bytes stay. Delete every row, and every file's bytes stay. The pin machinery (`SqlBlobPins`) is unaffected and does its job — it releases what a transaction took, and sweeps the holding period of a put nothing referenced — but a pin is not what keeps an announced blob alive; the `owed` hold is, and that is the one with no reader. Over a long-lived application this is disk that only grows, until the storage layer refuses a write.

Not the same thing as backlog `feat-a-local-only-host-measures-nothing-it-stores`, which is about a single-machine host having no allotment, no reading of its own use and no refusal before the disk fills. That ticket is about *knowing*; this one is about *freeing*. They meet at the same deployment shape and touch `single-machine-blob-service.ts` from different sides.

## What should be true

On a machine with no peer network, a blob that no registered reference tree lists any longer loses its hold and its pieces, by the same two-pass, grace-period rule a networked node follows. A single machine is in fact the easy case for that rule: the four confirmation reasons that make a networked pass decline to count — partition, an uncertain registry, an uncertain tree read, an answer nobody vouched for — collapse, because this machine *is* the whole cohort and there is nobody to disagree with. What has to be decided when this is taken up:

- whether `BlobReclaimPass` is reusable as it stands over a reader of committed state and a blob record store with no node behind them, or whether the single-machine case wants something smaller;
- who schedules it, and on what, given the plugin has no node lifecycle to hang five-minutes-after-start on;
- whether `whyPassDoesNotCount`'s confirmation arm is satisfiable at all without `KeyNetworkCohortReachability`, or needs an explicit "this machine is alone" answer.

## Second arm: the conformance hooks this blocks

Quereus's content-store conformance suite (`runContentStoreConformance`) has a `lifetime` hook — `reclaim`, `expireHolding`, `addReference`, `removeReference` — which drives the five cases that check [L1], [L2] and [P6]: content kept inside its holding period, kept while a committed row references it, reclaimed once no row does, reclaimed after the last reference is removed, and its period restarted by a repeated put. The plugin's run of the suite (`packages/quereus-plugin-optimystic/test/content-store.spec.ts`) supplies no `lifetime` hook and those five cases are skipped, because there is no reclamation to drive — which is the arm above. `expireHolding`, `addReference` and `removeReference` are each straightforward on their own (`SqlBlobPins.sweepUnstaged(now)` with an advanced clock, and an insert or delete of a row committed through SQL); `reclaim` is the one that does not exist.

The same run skips `reopen` (a store over the same storage, as after a restart), which needs only a second `Database` and `register(...)` over the same `storageFactory` output and is worth adding whenever this file is next opened. It is listed here rather than filed on its own because it is one hook in the same test file.

The `damage` hook stays unsupplied permanently and is **not** part of this ticket: a local read deliberately does not hash a data piece it already holds, an accepted tradeoff recorded at `localPieceSource` in `packages/db-p2p/src/blob/local-piece-source.ts`.

## Evidence

Read on 2026-12-12. `grep -rn "BlobReclaimPass" packages/*/src` finds the class, its own doc references, and one construction — in `libp2p-node-base.ts`. `SingleMachineBlobService.announce` takes the `owed` hold through `holdOwed` and records durability `local`; no other member of that class, and nothing in the plugin, releases it. Not run as a scenario: the ticket is from reading the code and the design, so the figure for how much storage a given application would retain is unmeasured.
