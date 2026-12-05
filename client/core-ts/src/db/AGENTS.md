# Client core database reads, kept derivations, and cold-open work (for agents)

## The chat table is read by what a view shows

- Never read a station's `chat` table whole. Declare every read in `client/core-ts/src/db/chat-reads.ts` (statement, bound: `one`, `first`, or `count`, invalidation keys read and written) and run it through `Data.chatFound` or `Data.chatCounted`, pulling records from cache by key.
- `client/core-ts/scripts/whole-lists.ts` rejects whole-list reads (`WHOLE` lists remaining exceptions and how they retire).
- Bounds hold for SQLite query work, not just returned rows. `client/core-ts/test/chat-plans.test.ts` checks every declaration's plan without `ANALYZE`: `one` uses an index key lookup, `first` walks index order so `LIMIT` stops it, `count` uses covering indexes only. `OVER_PLAN` only falls. Create needed indexes on every open (`client/core-ts/src/db/schema.ts` `ensureChatColumns`).
- Re-run a read only when invalidated (`#chatRows` revision cache). Declare which row properties a station read depends on (`by`) so unrelated updates (like agent state changes) do not wake list windows. Rows reach lists by key (`$chat-row`, `$chat-record`). `client/core-ts/test/chat-told.test.ts` enforces invalidation accuracy (`TOLD_SAME` only falls).
- Keep the chat list as an index window (`client/core-ts/src/views/views.ts` `#window`) with local overlays read separately by key (`client/core-ts/src/views/local.ts` `overlaid`). Keep link status outside row computation (`#chatsMade` reads no link) and keep per-station counts separate (`client/core-ts/test/hot-paths.test.ts`) so link catch-up rebuilds no rows, windows, or counts.
- Derive indexed columns on write: SQLite JSON columns (`client/core-ts/src/db/schema.ts` `CHAT_COLUMNS`, matched against JS in `client/core-ts/test/list-rows.test.ts`) and core `Derive` columns (`state`, `watched`). Backfill rows written by older cores (`made` neither `CHAT_MADE` nor `CHAT_MADE_ALT`, which this core's upsert alternates so `chat_made_set` tells its writes from an older core's in-place update) on open. Every host opens SQLite with `locking_mode EXCLUSIVE`, so older rows are migrated before reads.

## A log's numbers are read apart from its items

- Each `entry`, `letter` and `transcript` row holds its item's JSON beside its number (WITHOUT ROWID), so a statement that reads a log's numbers, span or count by the primary key reads every leaf page of that log. Read them of the covering indexes `schema.ts` `LOG_NUMBERS` makes (`client/core-ts/test/log-numbers.test.ts` — created synchronously on open for empty tables and deferred to `Data.#ensureLogNumbers` after first views for non-empty upgrading tables so cold start never blocks on `CREATE INDEX`), and say what a channel lacks from its span where it has no hole (`client/core-ts/src/channels/channels.ts` `behind`, `#fillNext`), its every number only where it has one.

## What is made of a record is kept beside it

- Store per-record derived views through one mechanism (`client/core-ts/src/db/kept.ts` `KEPT`): declare the source table, trigger mode (`read` computes lazily on first read then updates on write, and `written` computes on every write), and `making` version. Views register makers via `Data.makes`.
- Triggers invalidate kept rows whenever any writer updates the source record. A cache hit reads no source record.
- Register every declaration in `client/core-ts/test/kept.test.ts` `HOW`. Makers must read only their record and key (verified by `list-rows.test.ts`, `profile-rows.test.ts`). Bump `making` whenever derivation output changes.
- Keep reader-specific overlays out of kept rows: pending local edits (`client/core-ts/src/views/local.ts`), unsent messages (`#unsentRow`), cross-chat opens, and cross-station account merges/refills.

## Cold-open database work (`client/core-ts/test/cold-open.test.ts`)

- Opening a settings page first (with Home shown) must not read or decorate full station overviews: read only needed `station_part` columns (`schema.ts` `PART_COLUMNS`) with statement counts constant at 5x chat logs.
- The room (`data.ts` `TRANSCRIPTS_KEPT_PHONE`/`TRANSCRIPTS_KEPT_DESKTOP`) counts agents' transcripts alone, of `log_bytes` (`kept-cache.ts` `transcriptsUsed`, characters of their JSON as every `log_bytes` count is), never the file: messages, kept files and Markdown trees never take it. Letting a transcript go drops only its own cached items (`logs.ts` `evict`).
- Read `cache.usage` from trigger-maintained `log_bytes` (`schema.ts` `ensureLogBytes`) and kept files from `part_bytes` (`client/core-ts/src/drive-kept.ts` `ensurePartBytes`), never summing raw rows. Let read-only calls yield to the page's first values (`store.ts` `turn`). Mutating calls never wait (rule 5).
- Opening a chat first performs zero writes before its first values: buffer view notes, Markdown trees, and opened-log markers in `Data` and flush in one transaction afterward (`data.ts` `flushMd` at `store.ts` `turn` and on close). Preload reply trees in one query (`MdStore.preload`) with constant statements at 5x chats. Replies read ahead (`md-ahead.ts`) must not be re-read on open.

## Writes that may wait (`client/core-ts/src/db/account.ts` `soon`)

- A write that need not be committed by itself (a station's event cursor, a transcript nothing reads) still runs in SQLite at once, in the burst's transaction, and only its commit waits. Never hold such a value in memory beside the database to write it later: every read, delete, account change and rollback would have to know of the copy, and the cursor must be in the transaction of what its events changed (`client/core-ts/test/data.test.ts`).
- If a write fails, roll back the burst and hold the cursors of its stations. A write outside a station event can affect any station in that account. After SQLite accepts a write transaction again, reopen the affected streams from their last committed cursors. Back off between attempts. The device's own writes (`PRECIOUS`) are retried separately.

## Jobs over are kept few (`client/core-ts/src/db/jobs.ts` `CLOSED_JOBS_KEPT`)

- Keep at most `CLOSED_JOBS_KEPT` jobs with `open = 0` per account database, the latest by `rowid` (a row going over is written anew for a new one, `jobs.ts` `#close`), never one whose `job` topic is shown (`Data.jobShown`). A job over that was never held is written only while shown (`putJob` `keepClosed`); a card of one not held reads `GET /jobs/:id` (`client/core-ts/src/station/sync.ts` `jobUnheld`). Hundreds of stations' short background jobs, each kept and written, made one device's `job` table 297,000 rows and 848 MB.
- Let them go in steps of `CLOSED_JOBS_STEP` rows (`data.ts` `#pruneClosedJobs`), each its own transaction after the first views (`mdTurn`), walking the table by `rowid` (no index scan, no new index, no schema version): at open and once as many more were written. Give the pages back after (`#giveBackRoom`). Never tell `jobs`: only rows of no open list go.
