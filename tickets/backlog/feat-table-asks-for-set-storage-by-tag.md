description: Let a database author mark a table as "records are only ever added, in any order", have the system confirm from the table's own rules that this is safe, and refuse with a clear reason if it is not.
prereq: feat-set-write-finishes-on-storage-receipts, feat-set-read-says-how-complete-it-is, feat-set-rows-are-checked-on-arrival
architecture: docs/transactions.md#which-lane-a-transaction-takes
files: packages/quereus-plugin-optimystic/src/schema/declared-tags.ts (`PROFILE_TAG`), packages/quereus-plugin-optimystic/src/optimystic-adapter/lane.ts (`TableProfile`, `profileTag`, `laneCeilingOf`, `decidedAgainstOtherRows`), packages/quereus-plugin-optimystic/src/optimystic-module.ts, packages/quereus-plugin-optimystic/src/schema/schema-manager.ts, docs/offline-sync.md (§Declared hints), docs/transactions.md, packages/quereus-plugin-optimystic/README.md
difficulty: hard
tradeoffs: An author has to understand a new choice, and a false tag about a key breaks integrity without an error. The default stays exactly as it is now, so nobody is affected who does not ask.
----

# `"optimystic.profile" = 'set'`

**Also needs work in Quereus**, which a `prereq` here cannot track: `feat-schema-reports-which-tables-only-ever-grow` in that repository's backlog. Do not promote this before that has shipped.

## What an author writes

```sql
create table SealedBallot (
	ElectionId text,
	BallotId text,
	primary key (ElectionId, BallotId),
	constraint InsertOnly check on update, delete (false)
) with tags ("optimystic.profile" = 'set');
```

`'set'` is a third value beside `'strong'` and `'replay-permitted'`. Table reads and inserts then go through a set collection. Nothing else about the SQL changes.

## The tag requests, and the schema proves

A table qualifies when all of these hold:

1. Its declared rules make update and delete impossible.
2. Its key cannot collide: it covers every column, or a key column is tagged `optimystic.fresh`, or the table is tagged `optimystic.content_key`.
3. Every rule uses only the row itself, or needs a row to **exist** in a table whose rows also never change or disappear.
4. It has no `unique` constraint beyond the primary key, unless that constraint includes a column that cannot collide.
5. No other rule in the schema depends on a row being **absent** from it.

Rule 5 is easy to miss. A list of revoked keys is insert-only and looks ideal, but another table that requires "this key is not in the revoked list" would then accept a key whose revocation has not arrived.

Quereus supplies the facts about rules. Whether a key can collide rests on these tags, which only this plugin knows.

## What must hold

- **A table that does not qualify is refused**, naming the rule or constraint responsible. This is unlike today's unknown profile values, which are logged and treated as `strong`. Settle where the refusal can happen: Quereus applies a tag to its own catalog before the module hears of it, but creation does reach the module.
- **The choice is fixed at creation.** Quereus allows a tag to change at any time without a schema-change event. For this value that would leave stored rows in the wrong form. Record the storage kind with the collection, and refuse a tag that disagrees. Changing it needs a migration.
- **A schema change cannot quietly disqualify a table.** Adding a constraint anywhere that depends on absence from a set table (rule 5) must be refused, or refuse to apply until the author migrates the table.
- **Every machine reaches the same verdict** from the same schema.
- **Unknown means no.**

## Suggesting, not switching

Give authors a way to list which tables would qualify and what stops the rest. Never switch a table automatically: ordinary queries may assume a complete table, and the schema does not show that. Ship this report first, since it is useful before any set table exists.

## Refining the existing lane rule

`laneCeilingOf` treats every foreign key and every check that reads another table as needing agreement. The same facts allow a narrower rule for `'replay-permitted'` tables: a check that only needs a row to exist, in a table whose rows never disappear, can merge. Use one implementation for both.

## Edge cases & interactions

- `insert or replace` and `on conflict do update` on a set table. Refuse both.
- A plain insert of a row already present, from a retried save. It is the same row, so it succeeds.
- `insert … select` from another table: the row records a value read at the time. Decide whether that is acceptable. Recommendation: yes, because the row states a fact as its writer saw it.
- Large values stored as blobs, whose references a set row may hold.
- `optimystic.offline` settings on the same table.

## Tests that pay for themselves

One table per rule that fails only that rule and is refused by name. The chat schema in the Sereus repository's `schemas/chat-simple.qsql`, once adjusted, qualifies.
