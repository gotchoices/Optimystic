description: A stored summary of a table, such as a running total, is recomputed from scratch each time another machine adds a record. For tables whose records are only ever added, update the summary with just the new records.
prereq: feat-table-asks-for-set-storage-by-tag
architecture: docs/internals.md#reactive-watch-bridge-quereus-vtab
files: packages/quereus-plugin-optimystic/src/optimystic-adapter/materialized-view-follower.ts, packages/quereus-plugin-optimystic/src/optimystic-adapter/external-change.ts, ../quereus/docs/mv-ingestion.md (read-only), docs/internals.md, docs/schema-migration.md
tradeoffs: Full rebuilds are simple and correct. For small tables the rebuild may never be noticeable, so this is worth doing only once a view over a large set table exists.
----

# Views over set tables apply arriving rows

## Why

With a set table, current-state answers come from views over the rows, so view upkeep is where the work moves. Today `MaterializedViewFollower` runs `refresh materialized view` after another machine's commit, which reads the whole source again. A table receiving many rows would rebuild repeatedly.

## Why it is possible here and not for ordered tables

`docs/internals.md` records why row-by-row upkeep was ruled out: a log entry does not reliably carry the old row, which an update or delete needs. A set table has only inserts, and an insert has no old row. Quereus already accepts rows that arrived from elsewhere through `Database.ingestExternalRowChanges` and `ingestExternalRowWrite`, which update views incrementally and notify watchers. No Quereus change is expected.

## What must hold

- Only rows accepted by the arrival check (`feat-set-rows-are-checked-on-arrival`) reach a view, and each reaches it once.
- A view equals a full rebuild over the same rows, whatever the arrival order.
- A row this machine wrote itself is not counted twice.
- A crash between storing a row and updating a view leaves the view rebuilt or corrected, never silently short.
- A view that also reads an ordered table still rebuilds when that table changes.
- Views whose body cannot be maintained incrementally are rebuilt once per batch, as now.
- If a colliding key changes which row is shown, that is an update, not an insert, and the view must be rebuilt.

## Open question: restarts

Views over Optimystic tables are held in memory, so each start rebuilds them. For a large set table that is a full read at every launch. Decide whether to keep a view on disk together with a digest of the rows it covers, so that a restart applies only what is new. Split this out if it grows.

## Tests that pay for themselves

A sum and a "latest per key" view match a rebuild after rows arrive in random order. A source of many rows is not read again when one row arrives.
