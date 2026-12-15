# Schema Migration on a Running Network

How a SQL schema changes once machines are already running against it: what each machine stores
about a table, how a change made on one machine reaches the others, what a new release can read of
what an older one stored, and what is not yet designed. Most of this document describes what ships;
the last three sections are open design. The first of those — who may migrate a database — has to be
settled before the rest can be.

Neighbouring documents: [transactions.md](transactions.md) (the commit-time description check and
`apply schema`), [offline-sync.md](offline-sync.md) (queued transactions and schema changes),
[internals.md](internals.md) (the catalog's place in the SQL layer), and the Quereus plugin's
[README](../packages/quereus-plugin-optimystic/README.md) (what a host sees).

## Four separate questions

"Migration" covers four questions with different answers and different owners.

| Question | Where it is handled | State |
|---|---|---|
| A table's SQL schema changes while several machines use it | The catalog collection, `hydrate`, `apply schema`, the commit-time description check | Works for a limited set of changes, with known gaps ([below](#how-a-schema-change-reaches-other-machines-today)) |
| A new release reads what an older release stored | `packages/upgrade-check`, one fixture per release | Every format break is either documented as an upgrade step or its fixture is retired; stored records carry no format version ([below](#what-a-new-release-reads-of-what-an-older-one-stored)) |
| Two builds talk to each other in one cohort | Nothing | Untested ([below](#two-builds-in-one-cohort)) |
| Two versions of an application's schema are in use at once | Sereus's `schemaVersion` lockout; Quereus lenses as the direction | Not supported by Optimystic ([below](#two-schema-versions-in-use-at-once)) |

## How a schema change reaches other machines today

### What a change is saved as

Every table's description is one record in the network's catalog collection,
`tree://optimystic/schema`, keyed by schema and table name (`catalogKey` in
`packages/quereus-plugin-optimystic/src/schema/schema-manager.ts`). The record holds what the
declaration determines: columns, primary key, indexes, UNIQUE and foreign-key constraints, CHECKs,
defaults, generated columns, tags, and the collection URI. It does not hold how a process reaches
storage (transactor, network, port). `hydrate` rebuilds the engine's catalog from these records, so
`apply schema` of the same declaration afterwards changes nothing.

A record is written by `SchemaManager.storeStoredSchema`, which reads the committed record first and
merges the new one into it (`mergeForWrite`, same file) — an index another machine added is kept —
and commits it as an ordinary tree write. Inside `apply schema` the writes of the whole apply collect
in `CatalogBatch` (`packages/quereus-plugin-optimystic/src/schema/catalog-batch.ts`) and commit once,
at `endSchemaBatch` in `packages/quereus-plugin-optimystic/src/optimystic-module.ts`
([transactions.md §`APPLY SCHEMA` coalesces catalog writes](transactions.md#apply-schema-coalesces-catalog-writes)).

The record carries no version number and no reference to the record it replaces.

### Which changes are supported

Rows are stored keyed by column name (`RowCodec.encodeRow` in
`packages/quereus-plugin-optimystic/src/schema/row-codec.ts`), so a change that needs no stored row
rewritten is a catalog change only:

| Supported | Refused |
|---|---|
| Add a column that is nullable, has no default, is not generated and declares no inline constraint | Add any other column, including `not null` or with a default |
| Drop a column in no key, index, constraint or foreign key | Rename a column |
| Create or drop an index, plain or unique | Add a UNIQUE or foreign-key constraint to an existing table |
| Add, drop or change a named CHECK | Change a column's type, collation or nullability |
| Change tags on a table, column, constraint or index | Change the primary key |

A dropped column's values stay in the stored rows, unread, and come back if a column of that name is
added again. An `UPDATE` keeps every stored value whose column this machine does not know; an
`INSERT OR REPLACE` replaces the row whole. The full rules are in the plugin README's
[Warm Restart](../packages/quereus-plugin-optimystic/README.md#warm-restart--pluginhydratedb)
section.

### How the other machines learn of it

A machine copies the catalog into its engine when it hydrates and then works from that copy. It
learns of a later change in one of three ways:

- **Its own `apply schema`.** A change another machine already saved is adopted without a write, and
  a failed apply's undo leaves alone what the record held before it, CHECKs excepted (gap 4 below).
- **A refused commit.** A transaction that wrote a table is compared at commit with a fresh read of
  that table's record (`judgeTableDescriptions` in
  `packages/quereus-plugin-optimystic/src/optimystic-adapter/table-description-check.ts`, comparing
  by `descriptionDifference` in `packages/quereus-plugin-optimystic/src/schema/description-difference.ts`).
  A difference refuses the commit with `StaleTableDescriptionError`, and the machine then takes the
  record's description into its engine (`OptimysticModule.followCatalog` in
  `packages/quereus-plugin-optimystic/src/optimystic-module.ts`). The retried statement runs under the
  new description. See
  [transactions.md §A write is checked against the table's current description](transactions.md#a-write-is-checked-against-the-tables-current-description).
- **A restart.** `hydrate` reads the current records.

A machine that only reads learns of a change only through the third.

### Schema changes and the offline queue

A change to how a table's rows are stored (an index, a column, a dropped table) is refused while a
queued offline transaction wrote that table, with `QueuedEntriesBlockSchemaChangeError`
(`OfflineMode.assertNoQueuedEntries` in
`packages/quereus-plugin-optimystic/src/optimystic-adapter/offline-mode.ts`). DDL is never queued
itself: a catalog write needs the catalog's cohort reachable. See
[offline-sync.md §Schema changes](offline-sync.md#schema-changes).

### What is not prevented

1. **An older declaration undoes a newer one.** The plugin cannot tell an older declaration from a
   deliberate change. A machine that applies an older declaration — including one still running an
   older release of its application — drops the newer columns and CHECKs from the record. Sereus
   guards against this with its own version row ([below](#sereus-locks-the-older-version-out)); a
   host without such a guard has none.
2. **A row written during another machine's index build can miss the index**, permanently and
   silently. Inside `apply schema` the record lands after the build, so the window is the whole build
   (backlog `bug-optimystic-a-write-during-another-machines-index-build-can-miss-the-index`, verified).
3. **Queued offline transactions are checked once**, when they are queued, and commit under the
   description they were written with whatever changed while they waited.
4. **Several catalog writes from different machines can lose part of a change:** a failed apply over
   a CHECK another machine changed removes the CHECK
   (`bug-optimystic-a-failed-apply-over-a-check-it-has-not-seen-removes-the-check`); a retry after two
   refused commits leaves part of the change out of the record
   (`bug-optimystic-a-retry-after-two-refused-commits-leaves-the-change-out-of-the-record`); an
   imperative tag edit from a machine holding older tags writes those older tags back
   (`bug-optimystic-an-imperative-tag-edit-on-an-older-machine-puts-its-other-tags-back`).
5. **Machines can maintain different sets of UNIQUE-enforcement trees** for one table, because the set
   is decided per handle at open and not recorded (`bug-unique-enforcement-tree-set-differs-across-handles`).
6. **Two machines migrating from the same record both commit.** Nothing compares a write against the
   record its author started from, so two concurrent migrations merge field by field rather than one
   being refused.

## What a new release reads of what an older one stored

`packages/upgrade-check` starts the working tree's build over data each published release wrote,
one fixture per release and storage backend, and runs in `yarn test`
([packages/upgrade-check/readme.md](../packages/upgrade-check/readme.md)). A change that stops reading
an older release's data fails it until the change either documents an upgrade step
(`DOCUMENTED_UPGRADE_STEPS` in `packages/upgrade-check/test/upgrade-over-older-data.spec.ts`) or
retires that fixture. That makes every format break a recorded decision. It does not make one
survivable at run time:

- **Most stored formats carry no version.** The catalog record, the key encoding (`encodeKeyElement`
  in `packages/quereus-plugin-optimystic/src/schema/key-encoding.ts`) and the names of
  UNIQUE-enforcement trees (`uniqueEnforcementTreeName` in
  `packages/quereus-plugin-optimystic/src/schema/schema-manager.ts`) have each changed shape once, and
  a reader cannot tell which shape it holds. Three formats do record a version and refuse one written
  by a newer build: the offline journal (`JOURNAL_RECORD_VERSION` in
  `packages/quereus-plugin-optimystic/src/optimystic-adapter/offline-journal.ts`), the storage
  journal codec (`JOURNAL_RECORD_FORMAT_VERSION` in
  `packages/db-p2p/src/storage/journal-record-codec.ts`) and the file store's write-ahead log
  (`WRITE_LOG_FORMAT_VERSION` in `packages/db-p2p-storage-fs/src/file-write-log.ts`). Whether to stamp
  the others is backlog `debt-optimystic-key-format-migration`.
- **The fixtures are a solo node's,** on the `fs` and LevelDB backends, from 1.0.0-beta.3 on.

## Two builds in one cohort

A network upgrades one machine at a time unless its operator coordinates otherwise, so for a while an
older and a newer build pend, commit, read and repair with each other. Messages are JSON with optional
fields, which keeps many changes compatible by construction; a change to a signed byte layout or to
the libp2p handshake is not. Nothing runs two builds against each other (backlog
`debt-no-scenario-runs-two-builds-in-one-cohort`), and one shipped incompatibility was found by reading
code (`debt-mixed-version-identify-incompatibility`). The project's standing advice is to upgrade
every machine together.

## Two schema versions in use at once

### Session mode requires one schema

In session mode every transaction's stamp carries a schema hash, and a validating member refuses a
transaction whose hash differs from its own (`TransactionValidator` in
`packages/db-core/src/transaction/validator.ts`). The hash is SHA-256 over everything Quereus's
`schema()` returns (`QuereusEngine.computeSchemaHash` in
`packages/quereus-plugin-optimystic/src/transaction/quereus-engine.ts`): the whole local catalog,
tags included, not only the tables a transaction writes. The stamp also carries an engine id fixed to
the Quereus version the plugin was built against (`QUEREUS_ENGINE_ID`, same file). So during any
schema change, validators refuse every write from machines on the other side of it, and the refusal
is not marked as a validity judgement, so the writer retries until its budget is spent.

This does not happen today only because no deployment gives its nodes a validator (backlog
`feat-no-deployment-validates-transactions-at-pend`).

### Sereus locks the older version out

Sereus (sereus repository, docs/strands/app-schema.md) declares an application schema version
signed by the application's author, records the highest version any member has applied in a row
whose value only rises, refuses a member on a lower version with `AppSchemaOutdatedError`, and stops
a running member when a higher version is recorded. Its document calls this a stopgap.

### Lenses, and why they do not fit yet

The stated direction, in both this repository (backlog `6.5-schema-versioning`) and Sereus, is
Quereus's lenses: a shared **basis** of stored tables that only grows, with each application version
keeping its own logical schema and lens over it, locally. Quereus's migration design
([Schema Migration in a Synced Database](https://github.com/nicktobey/quereus/blob/main/docs/migration.md))
evolves the basis by an expand → converge → flip → contract pattern, which assumes three things
Optimystic does not provide:

| Quereus's migration design assumes | Optimystic |
|---|---|
| A basis table's layout never changes once published | Changes stored tables in place (add and drop columns, indexes) |
| Replication by `@quereus/sync`, last writer wins per column | Replication by cohort consensus |
| Migration-target tables held by a module that replicates the writes keeping them current | Implements no backing host; a materialized view is rebuilt on each machine (`MaterializedViewFollower` in `packages/quereus-plugin-optimystic/src/optimystic-adapter/materialized-view-follower.ts`) |

Nothing yet says how the pattern maps onto Optimystic, or — the question the 6.5 ticket leaves open —
who authorizes a change to the basis.

## Who may migrate a database

**Status: open.** This is the decision every later one depends on: a version number needs someone
entitled to raise it, a lens model needs someone entitled to change the basis, and a validator needs
a rule to check.

### Today: any machine that can write

A catalog record is an ordinary tree write. Any machine that can send writes to the catalog's cohort
can commit any record — every machine, unless the host restricts inbound streams
([internals.md §Inbound Stream Authorization](internals.md#inbound-stream-authorization)). The
write carries no SQL statements, so even a member with a validator configured has nothing to
re-execute; it falls to `unvalidatablePendPolicy` in `packages/db-p2p/src/cluster/cluster-policy.ts`,
which accepts it by default (`checkPendValidation` in `packages/db-p2p/src/pend-validation.ts`).
"Valid" today means only what the applying machine's plugin and Quereus accept against that
machine's view of the rows.

That is adequate for one owner's machines. It is not adequate for a network shared by several
parties, or for any network with a machine running an older application release (gap 1 above).

### What the decision has to answer

1. **Authority.** Whose say-so makes a schema version legitimate.
2. **Rules.** What any migration must satisfy, whoever makes it. Authority without rules lets an
   authorized party destroy data; rules without authority let anyone make an unwanted change that
   happens to follow them.
3. **Enforcement.** Where 1 and 2 are checked (next section).
4. **Scope.** Whether authority is per network, per declared schema (Sereus has a `Strand` schema
   shipped with its own release and an `App` schema shipped by an application's author), or per
   table.
5. **An invalid record in storage.** What a machine does on finding one: refuse to open the table,
   or keep using the last valid record, which the catalog's log still holds.

### Where a rule can be enforced

| Enforced by | Protects against | Does not protect against |
|---|---|---|
| The machine applying the change (in the plugin, at `apply schema`) | An honest machine running an older declaration | Any machine that skips the check — a modified build, or a direct tree write |
| Every machine adopting a record (at `hydrate` and `followCatalog`) | A record no authority signed, whoever wrote it; each machine protects itself | Nothing stops the record being written, so a hostile writer can still make the table unusable |
| The catalog's cohort, at pend | A hostile or faulty writer, up to the cohort's fault bound ([correctness.md §1.5 Global Honest Majority](correctness.md#15-global-honest-majority)) | A hostile cohort; and it needs validation turned on, which no deployment does yet |

A rule that is a pure function of the new record and the record it replaces — a signature check, a
version comparison — can be checked at all three without re-executing anything. That makes it the
easiest check to give the cohort once validation is enabled.

Schema authority cannot be stronger than write authority in general: a machine that may write a
table's collection can write rows that ignore the schema. Enforcement at adoption is the only one of
the three that protects a machine from a hostile writer on its own.

### The rule is set when the network is founded

**Direction under discussion.** A network's migration rule is fixed when the network is founded, as
its admission is, and every later catalog change is judged by it. Optimystic supplies the mechanism
and the kinds of rule it can check; each network's founder picks one. The sources of authority in the
next section are then what a founding rule can name, not a choice Optimystic makes for every network.

What this settles:

- **The first authority.** Any rule needs something trusted first. The founding rule is the one
  unsigned thing, and every later change is checked against it. Sereus's strand membership already
  works this way: its founding `Member` and `Manager` rows are the only unsigned ones, and every later
  row needs a seated manager's signature. The cohort-topic design trusts its root cohorts by a genesis
  hash known out-of-band ([cohort-topic.md §Bootstrapping trust](cohort-topic.md#bootstrapping-trust)).
- **Different deployments, different rules.** One person's phones, a strand shared by several
  parties, and an application whose publisher manages the schema each get the rule that fits.
- **Older application releases.** A rule that requires a rising version refuses an older declaration
  in every network that has one, not only in Sereus.

What it leaves open:

1. **Where the rule lives.**
   - *In each machine's configuration*, as admission is today (`authorizeInboundStream`, and
     `IsNetworkMember` in `packages/db-p2p/src/network-membership-gate.ts`). Nothing stored needs protecting,
     but every machine must be configured alike, and nothing detects one that is not.
   - *As the catalog's first record*, written by the founder. Every machine reads the same rule, but
     the first write is taken on trust: two machines founding at once each write one (the same fork as
     a joiner founding its own catalog, GitHub #27), and a hostile first writer chooses the rule.
   - *Both*: the record holds the rule and each machine is given its hash out-of-band, in
     configuration or as the network's name, so a joiner cannot be handed a different rule. A network
     named by its rule's hash is identified by its rule.
2. **Whether the rule can change.** Fixed for the network's life, so changing it means founding a new
   network and copying the data; or changeable only on its own terms, such as a change signed by the
   authority it names, with an optional seal as Sereus seals a strand.
3. **What a rule can say.** At least: which keys may migrate, or which table holds them (a table whose
   own writes the rule governs, as Sereus's `Manager` table governs administration); the version and
   predecessor requirements below; and separate entries per declared schema. A rule that reads a table
   has to be judged against one revision of that table, the same on every machine and cohort member,
   so the catalog write would have to name the revision it was judged at.
4. **Scope beyond schema.** Admission is the same kind of founding decision and is per-machine
   configuration today. Schema authority cannot exceed write authority, so a founding rule for
   migrations alone leaves the larger question — who may write at all — where it is. Whether the
   founding record should come to carry admission too.
5. **Networks founded before the rule exists.** Read as the any-writer rule, or required to be
   founded again; backwards compatibility is not yet a constraint.

### Alternative: views over shared facts, with no single migration path

**Direction under discussion.** A founding rule still makes some party the authority over every later
change, which sits poorly in a decentralized system. The alternative is to stop requiring one
migration path at all: stored data is a set of facts nothing overwrites, each application version
reads and writes it through its own lens, and divergent versions are legitimate views of the same
facts rather than conflicts one of them must lose.

**A constraint is an agreement to refuse writes.** Quereus already carries a logical schema's
constraints down through its lens to the stored tables
([Lens Constraint Attachment](https://github.com/nicktobey/quereus/blob/main/docs/lens-constraints.md)):
row-local CHECK and NOT NULL are rewritten into stored-table terms, UNIQUE is checked through a
covering index or by a count at commit, and a foreign key becomes a deferred existence check. Its
invariant LENS-003 says those rules bind only writes made through that lens. With one lens that costs
nothing. With several versions in use, version 2's rules do not bind a machine writing through
version 1, so the shared facts will hold data that breaks them. Every rule therefore falls on one side
of a line:

- **It refuses writes.** Every writer must enforce it, so it belongs to the shared stored layer, and
  changing it needs agreement.
- **It is one view's reading of the data.** The view enforces it on its own writes, and on reading
  other parties' facts hides them, flags them, or picks a winner by a fixed rule. It never refuses
  another party's write.

This does not remove the authority question; it shrinks it to the rules that must refuse writes. Which
rules those are is the classification [partition-healing.md §I-Confluence Classification](partition-healing.md#i-confluence-classification)
already makes for partitions. Two machines writing under different schema versions is the same problem
as two machines writing on either side of a partition:

| Rule | As one view's reading | Must it refuse writes? |
|---|---|---|
| Row-local CHECK, NOT NULL | Hide or flag facts that fail it | No |
| UNIQUE | The earliest write by HLC wins; the others are flagged | Only when the loser must be told before it commits |
| Foreign key | Hide or flag orphans | No; under concurrency it is not enforced today either ([offline-sync.md §What is re-judged when an entry is rebased](offline-sync.md#what-is-re-judged-when-an-entry-is-rebased)) |
| A bound, such as `balance ≥ 0` | Not workable | Yes, through escrow |

**Optimystic can make fewer rules refuse writes than Quereus can.** A rule refuses a concurrent write
only if a guard can state it: a claim about one key or one key range in one tree, judged again on
every replay (`TreeEntryGuard` in `packages/db-core/src/collections/tree/struct.ts`;
[internals.md §Conflict replay re-makes the uniqueness decision](internals.md#conflict-replay-re-makes-the-uniqueness-decision-entry-guards)).
Quereus's commit-time count and deferred existence checks have no equivalent, since no single commit
point spans collections. So pushing every logical constraint down to storage is not possible in
general, with or without lenses; only rules of those shapes can refuse writes.

**A row store is less of an obstacle than it looks.** A stored row is already a map keyed by column
name, and an UPDATE keeps the names it does not know (`RowCodec.encodeRow` in
`packages/quereus-plugin-optimystic/src/schema/row-codec.ts`). Three things stand between it and a
store of lossless facts:

1. **A row's identity is its logical primary key.** The tree key is the framed primary key, so no
   version can change which columns identify a row.
2. **An update overwrites values in place.** Earlier values survive only in the log, where nothing
   queries them.
3. **A delete removes the data.**

A fact store fits on the same B-tree. A key is the entity id, then the attribute id, then the
writing transaction's HLC. Every write inserts a key no other writer can produce, so writes never
conflict, which makes them convergent by construction (`Lane` in `packages/db-core/src/lane/lane.ts`).
Reading a row is a short range scan over keys that share a prefix. Quereus's default lens mapper
already accepts this layout as an EAV pivot member. Each logical primary key becomes a UNIQUE rule
over a surrogate entity id. The costs:

- **Reads do more work.** Each view assembles its rows and picks the current value of each attribute.
- **Storage only grows.** An old fact can be dropped only once every view agrees it is no longer
  needed, which is agreement again.
- **Each view's indexes are its own materializations.**

**A design with no migration authority** would take four rules:

1. **Attributes are named by id, not by name.** The id is the hash of the declaration that introduced
   the attribute, and each view maps its names to ids, so two parties that each add a `status` with a
   different meaning never collide.
2. **Anyone may introduce an attribute or a view.** Neither can break another party's data.
3. **A rule that refuses writes is fixed when its attribute is introduced**, and none is added later,
   so no party can invalidate another's writes after the fact. Each is enforced by a guard.
4. **Every other rule belongs to one view.** It is enforced on that view's writes and applied when
   reading other parties' facts.

The price is in what an application can claim: "my view shows no X", never "the database contains no
X". It fits the two lanes of [crdt-sync.md §Stage 5 — Tunable per-collection](crdt-sync.md#stage-5--tunable-per-collection):
convergent writes and per-view rules by default, the serializable lane or escrow for the few
attributes whose rules must refuse writes.

What it leaves open:

1. **Who may retire facts**, since storage cannot shrink without it.
2. **How a view resolves a conflict it cannot hide** — two current values of one attribute, or two
   entities claiming one key — and whether every view must resolve it the same way.
3. **Whether the fact store replaces the row tree** or sits beside it as a per-collection choice, as
   the lanes are.
4. **What reading costs** against today's rows, measured.

### Sources of authority

**A. Any machine that can write (today).** No new machinery. Fits a single owner's machines. Needs at
least a version rule to stop an older declaration undoing a newer one.

**B. The schema's author, by key.** The declaration is a signed artifact — text, version, author
signature — as Sereus's application schemas already are. The first record of a schema names the
author key; a later record is valid only if signed by that key with a higher version. Matches how
applications are distributed: the publisher ships the schema and a host cannot choose it. Verifiable
offline and by the cohort. Costs: key management and rotation, a compromised key can push any change,
and the people whose data it is have no say over its shape.

**C. A role held in the network.** The catalog holds a set of keys allowed to migrate, and a change to
that set must itself be signed by a current member of it. Authority sits with the network's owners,
not the publisher. If the set starts as one author key, this is option B with rotation and delegation
added, not a separate mechanism. Costs: the publisher's schema and the owners' can disagree, and the
application must then run a schema its publisher did not ship.

**D. Agreement among members.** A proposed version needs approval from a quorum of members or parties.
No single key decides. Costs: slow and unavailable while members are offline (phones), and a member
that voted no still cannot run a schema its application does not have. Plausible for retiring part of
a shared basis, too heavy for every change.

**E. Split by kind of change.** Under the lens model only the basis needs authority — each
application version's lens is local. If the basis only grows, an addition costs storage but harms no
reader, and could need only an author signature (B); removing from the basis destroys what older
versions read, and could need consent (C or D).

### Rules that hold whoever migrates

- **The version rises.** Each record carries the version it was written under; a record with a lower
  or equal version is refused.
- **Each record names its predecessor.** A record carries the hash of the record it replaces, so two
  migrations from the same record are a detected conflict, one refused, rather than merged field by
  field (gap 6 above).
- **The change fits the rows.** Quereus refuses a change the applying machine's rows violate; another
  machine's rows, or rows still queued, are not checked.
- **Under lenses, the basis only grows** except through whatever retirement process is chosen.

### Proposal

Not decided; recorded to start the discussion.

- **The rule is founded with the network**, stored as the catalog's first record and pinned by a hash
  each machine is given out-of-band (in configuration for now; whether the network's name should be
  derived from it is open). It changes only on its own terms, and can be sealed.
- **The default kind of rule:** B, with the key set held in the catalog so it extends to C without a
  new mechanism. Scoped per declared schema, since one network can hold schemas from different
  authors.
- **Unsigned mode** stays available as an explicit founding choice for a single owner's machines (A,
  plus the version and predecessor rules).
- **Enforcement:** at apply and at adoption now, at the cohort once validation is enabled. A machine
  finding an invalid record keeps the last valid one and refuses writes to the table until the record
  is valid again.
- **Lenses:** adopt E's split if and when the basis model is taken up.
- **Or no authority over the logical schema at all**, if views over shared facts are taken up
  ([above](#alternative-views-over-shared-facts-with-no-single-migration-path)): authority then
  covers only the rules that must refuse writes, and only when they are first declared.

## Decisions that follow

Each depends on the answer above.

- **A version in the catalog,** and the plugin refusing a lower one — moving Sereus's guard into
  Optimystic for every host.
- **The session-mode schema hash:** hash only the descriptions, from the catalog, of the Optimystic
  tables a transaction touches; or accept a set of versions; and mark a schema-mismatch refusal so a
  writer stops retrying.
- **The index-build race:** the backlog ticket's direction of a description version asserted inside
  the table's own collection is the same version number, enforced per write.
- **Format versions** stamped on the catalog record and the key encoding.
- **How lenses map onto Optimystic:** whether Optimystic holds migration-target tables and replicates
  the writes that keep them current, or the parallel-table pattern runs on ordinary tables written by
  the application.
- **The mixed-build scenario,** before rolling upgrades are claimed to work.

Related backlog: `6.5-schema-versioning`, `debt-optimystic-key-format-migration`,
`debt-no-scenario-runs-two-builds-in-one-cohort`, `feat-no-deployment-validates-transactions-at-pend`,
`feat-optimystic-alter-add-unique-and-foreign-key`, `feat-optimystic-rename-column`,
`feat-session-mode-apply-schema-tree-commits`, and the bugs listed under
[What is not prevented](#what-is-not-prevented).
