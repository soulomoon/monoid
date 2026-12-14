# Working in `pion/station/packages/sql_db` (for agents)

- Run a statement under a budget only through `Db::*_within` (`meter.pion`; its steps and snapshots, as every
  transaction here, in `sql_db.pion`): outside any transaction or in the step it opens, a `SELECT`/`WITH` read alone
  also inside another's. SQLite rolls a whole transaction back when a write in it is
  interrupted; the rest is refused, never run unbudgeted.
- Once an armed budget runs out, the connection fails every new query and write (`preempted_error`) and runs only what
  closes a transaction, till the `*_within` call ends: a read that swallows errors (readops' `Err(_) =>`) must answer
  `Out`, never what it made of a half-read snapshot. Never arm a budget by hand (`sqlite_ffi::Db::budget_arm`).
- A connection stopped on a word (`Db::stop_on`) is looked at by the same handler as a budget, armed or not: arming and
  letting go of a budget never drops it, nor the busy timeout it read.
- Every statement is measured into `sqlite_ffi`'s meter by its fingerprint (literals and parameters made `?`): never
  put a value it was given in what the meter says.
- Ask what `sqlite_master` holds through `Db::has_schema`/`sqlite_master_sql` (`schema.pion`): kept by the connection
  across reads while `PRAGMA schema_version` stays, no other station package scanning it itself (the reads there were
  only fall: `station/test/pion-static-guards.test.ts`). Nothing seen while the connection has a write of its own
  open is kept: a rolled-back change's cookie is handed again to the next one. Outside a transaction what a read of
  it brought is kept only if the cookie, read again after it, has not moved.
