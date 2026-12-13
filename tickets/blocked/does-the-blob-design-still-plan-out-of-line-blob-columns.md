description: Our large-file design still lists one planned feature: letting an ordinary binary column quietly keep big values outside the row. Quereus has since adopted a rule that says values should not behave differently just because they are big, which contradicts that plan, so someone has to decide whether we still want it.
prereq: the-plugin-offers-its-blobs-through-quereus-s-content-store
architecture: docs/blobs.md#sql
files: docs/blobs.md (§SQL, "One further step builds on the explicit type"; and the status paragraph's closing sentences), @quereus/quereus/docs/module-content-store.md (its rule 2, and its *Rejected alternatives*)
needs: decision
question: Does our large-file design still plan to store big ordinary binary values outside the row automatically, or does that plan come out of the document?
options:
  - A: Drop the plan. The document stops listing it, and records that a value's size no longer changes how it is read. → implement
  - B: Keep it as planned work, with a sentence noting that Quereus's own design argues against it, so nobody re-discovers the tension. → implement
  - C: Keep it and build it, as a capability of our own that Quereus's rule does not bind. → plan
recommend: A — a value whose read works for small rows and waits on storage for the one large row is the failure mode Quereus's rule exists to prevent, and a review already recommended against building it.
if-nothing: The document goes on advertising planned work that the design it is built on argues against; the next person to read it files the same question again. Nothing breaks.
reversible: yes — it is a paragraph of a design document; putting the plan back costs one edit.
confidence: low — the recommendation is a roadmap call about a capability nobody has asked for, not a fact I could check.
checked: 2026-12-12
----

Blocked because the specification contradicts itself: `docs/blobs.md` lists a planned capability that the content-store contract we have since adopted rejects as a rule. Unblocks the moment a maintainer picks an option — nothing outside this repository is awaited.

# Does the blob design still plan out-of-line `blob` columns?

## The contradiction

`docs/blobs.md` §SQL closes with "One further step builds on the explicit type and is separate work" — the streaming step beside it has since been built — and that one step is:

> **Out-of-line storage of plain `blob` values.** A `blob` value over a threshold is stored as a blob and its reference kept in the row, invisibly to SQL. This removes the size limit and most of the cost for existing schemas, but a row read then depends on a fetch.

The status paragraph at the top of the document repeats it as work that is left.

Quereus 6.2.0's content-store contract, which this repository adopted on 2026-12-12 and which the Optimystic plugin now implements, states the opposite as a design rule:

> **Reading by reference is a property of the column's type, not of a value's size.** A `blob` column stays inline and whole. A query never works for small rows and fails for the one large row.

and lists "storing a plain `blob` value outside the row above a size threshold, invisibly" among its rejected alternatives, with the reason: the query that works on small rows would wait on a network or fail on the large one, and an update of another column would fetch the value and store it again.

So the document plans something the design it now rests on argues against. Our own history points the same way: the ticket for this step, `feat-large-blob-column-values-are-stored-out-of-line`, was deleted from the board on 2026-11-18 (commit 763b42d2), nothing replaced it, and the review of 2026-12-11 recommended against building it.

Worth being exact about what is *not* in question. Quereus's rule constrains what the engine and a column type promise, not what a module may do privately: its own rejected-alternatives entry ends "a module may still keep medium values outside its row structure privately, since a scan is told which columns it need not produce". A module-private encoding that is invisible to SQL *and* never makes a read wait on another machine is a different thing from the planned step, which was explicitly about a row read depending on a fetch. If that private form is what anyone wants, it is option C's territory and wants its own description.

## Option A — drop the plan (recommended)

`docs/blobs.md` stops listing out-of-line `blob` values as work to be done. In its place, one sentence in §SQL stating the rule the design now keeps: a value is read by reference because its column's type says so, never because the value turned out to be large, so a `blob` column stays inline and whole and an application that wants a file outside the row declares the column `blobref`. The status paragraph's closing sentences lose their last remaining "left to build".

What this costs: an application with an existing schema full of `blob` columns gets no relief without a schema change. That is the trade the rule makes, and `blobref` is the migration path.

## Option B — keep it, and record the tension

The bullet stays as planned work, with a sentence added saying that Quereus's contract rejects the invisible-threshold form, so anyone who takes it up knows they are either arguing with that rule or building the module-private form instead. Cheapest in effort and leaves the roadmap as it is; the cost is that the document keeps advertising a step whose shape is unsettled.

## Option C — keep it and build it

The plan survives as a module-private arrangement: the plugin stores a large `blob` column value outside its row structure and reads it back, never telling SQL, and `FilterInfo.requiredColumns` lets a scan skip producing the column at all when a statement does not read it. This needs its own design pass — above all, whether a read of such a value can be guaranteed never to wait on another machine, because the moment it can, the failure Quereus's rule names is back. Goes to `plan`.

## If the answer is A or B

The edit is a few lines of `docs/blobs.md` and nothing else; no code, no tests. `yarn lint:docs` must pass (anchors and doc-to-doc links are checked). Do it after `the-plugin-offers-its-blobs-through-quereus-s-content-store` lands — that ticket rewrites the *other* of the two further steps and the same closing sentences of the status paragraph, and was told to leave this bullet alone so the two edits do not collide.
