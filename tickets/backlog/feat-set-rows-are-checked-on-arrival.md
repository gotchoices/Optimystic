description: Records that spread without a vote must be checked by each machine that receives them, or one modified app could spread records that break the rules. Each machine would check a record on arrival, set it aside if something it depends on has not arrived, and ignore it if it is invalid.
prereq: feat-set-collection-keeps-rows-without-an-order
architecture: docs/crdt-sync.md#byzantine-resilience-under-crdt-sync
files: packages/quereus-plugin-optimystic/src/optimystic-module.ts, packages/quereus-plugin-optimystic/src/transaction/quereus-validator.ts, packages/db-core/src/transaction/validator.ts, packages/db-p2p/src/sync/service.ts, docs/transactions.md
difficulty: hard
tradeoffs: Checking every arriving row costs processor time on phones, mostly for signatures. The alternative, trusting the writer, is what ordered tables do in every deployment today.
----

# Rows in a set table are checked by the machine that receives them

**Also needs work in Quereus**, which a `prereq` here cannot track: `feat-a-host-checks-an-arriving-row-against-its-rules` in that repository's backlog. Do not promote this before that has shipped.

## The idea

An ordered table is guarded by the machines that approve a commit. A set table has no approval step, so the guard moves to the reader: a machine decides for itself, once per row, whether an arriving row may appear in its tables.

This also settles a problem that ordered tables have. A machine that stores data for an application it does not run has no schema, so it cannot check rows. For a set table that does no harm. It stores rows without vouching for them, and each reader checks what it receives.

## Three outcomes

| Outcome | When | What happens |
| --- | --- | --- |
| Accepted | Every rule holds | The row appears in the table |
| Waiting | A rule needs another row that has not arrived | Held out of the table, and checked again when a row arrives in a table it needs |
| Rejected | The row breaks a rule nothing can repair, such as a bad signature | Never appears, and is remembered so it is not checked again |

Waiting is safe because the tables that qualify (`feat-table-asks-for-set-storage-by-tag`) have no rule that a later row can break. So once accepted, a row stays accepted.

## What must hold

- **The result does not depend on arrival order.** Two machines with the same rows show the same table.
- **The check uses only what travels with the row.** The writer's context values must travel with it. A rule such as "within five minutes of now" is checked against the writer's stated time, not the receiver's clock, or every late row would fail. That time is then only the writer's claim, and the documentation must say so.
- **Waiting rows are bounded.** A sender could supply rows whose parents never arrive. Limit them per sender, and never drop one that other machines are owed.
- **The outcome is visible.** An application can see how many rows are waiting or rejected and why.

## Relation to `feat-no-deployment-validates-transactions-at-pend`

That ticket turns on checking for ordered commits, by re-running whole transactions before a vote. This one checks rows after storage, for set tables only. Either can ship without the other.

## Questions this pass must settle

- Whether a holder that has the schema refuses to store an invalid row, or stores it and leaves it to readers. Recommendation: refuse, and say why, since it saves space. Readers must not rely on it.
- What happens to accepted, waiting and rejected rows when the schema changes. Recommendation: check waiting and rejected rows again, and leave accepted ones.
- Whether rows of one envelope are accepted together. Recommendation: yes, so a transaction appears as one.
- Checking many signatures at once when a machine joins and receives a large table.

## Tests that pay for themselves

A child that arrives before its parent appears once the parent does. A property test that every arrival order gives the same accepted set. A row with a bad signature never appears on an honest machine even when a storage-only machine passes it on.
