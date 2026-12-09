# Working in `pion/client-core` (for agents)

Pure-Pion client core workspace (`pion.toml`) on top of `pion/base` and official `AFK-surf/pion-packages` Git tags, built for two goals at once:

1. Strongly typed, immutable internal domain structures, zero-write cold chat open, and zero-serialization `FrameOutbox[T]` ready to feed the Invar render thread directly.
2. A removable thin JSON protocol adapter (`packages/protocol`) and C ABI bridge (`packages/core_abi/native/core_pion.c`) implementing all 6 functions of `client/hermes-host/core_api.h`, so an app built on that header mounts it in the TypeScript core's place without changing a line.

This file holds rules only. What each source does, and which `client/core-ts` file and functions it is 1:1 with, is in that source's head comment: read it there (and `grep` the package) instead of listing files here. Never add a per-file inventory, a changelog or a wave's progress to this file.

## Packages

- `i18n`: the words people read, in their language (`tr`, `tr_branded`), 1:1 with `client/core-ts/src/lang.ts` and `client/i18n/brand.ts`.
- `outbox`: `FrameOutbox[T]`, the typed core-to-frame batching queue.
- `store`: the account's SQLite (schema, chat list, transcripts, `MdStore`, prefs), byte-compatible with `client/core-ts/src/db/`.
- `protocol`: `CoreRequest` / `CoreEvent` / `Topic`, the JSON wire codec of `client/core-ts/src/protocol.ts`, keyed deltas, topic policy and the local router.
- `views`: pure view projections, the safe-mode lock state machine and the rows each page reads.
- `present`: what `sync` shows, made only of what it is given: no state, database, station or clock of its own. It imports only `base_codec`, `crypto`, `i18n`, `mermaid`, `protocol`, `qrcode`, `regex` and `views`; `sync` and `parity_cli` import it, never the other way. Code that needs `ClientCore`, the database or a station stays in `sync`.
- `sync`: `ClientCore`, the sync engine, the optimistic outbox, station transports and every call and topic (`cc_*.pion`).
- `core_runtime` (standalone, outside the default workspace tests): the real `core_api.h` engine, its natives and the device's storage.
- `core_abi`: Pion-side bridge types and `packages/core_abi/native/core_pion.c`.
- `vault` (package `vault_core`, `packages/vault/AGENTS.md`) and `passwords` (package `passwords_core`, `packages/passwords/AGENTS.md`): the vault's and a third-party password manager's cryptography as pure steps. No IO in either; every secret and derived key in hand is wiped.
- `parity_cli`, `live_shell_smoke`, `alloc_gate`: test drivers only (`alloc_gate` is only ever built `--profile=alloc,rc`).

## Rules

### Parity with the TypeScript core

- Every behavior here is 1:1 with the `client/core-ts` source its head comment names: the same answers, refusals, words, SQL statements and limits. A change to one core's behavior changes the other's in the same PR, and its parity test (`test/parity*.test.mjs`, the generated `*_parity_test.pion`) shows both agree.
- Keep `md_key`, `entry_min_rows` and the SQLite schema byte-compatible with `client/core-ts` and `libs/client-core`: tables, indexes and triggers are made by the same statements whichever core makes them, so neither core makes the other's again. `test/schema-chat-tag.test.mjs` holds them on real SQLite.
- Lengths, slices and regular expressions are read in UTF-16 units as JavaScript reads them (a slice cutting a surrogate pair keeps U+FFFD for its half); each regular expression is written out by hand as JavaScript's engine reads it (`\s`, `.`, `\d`, `\b`, `/i`). Letters' case is folded in ASCII alone unless the TypeScript core folds otherwise. Doubles that the TypeScript core computes match it bit for bit.
- Generated sources are never edited by hand; rerun their generator and its `--check`: `packages/i18n/src/catalog_gen*.pion` and `station_codes_gen.pion` (`node scripts/gen-pion-i18n.mjs --client-core`), `shapes_gen.pion` (`gen-pion-shapes.mjs`), `mermaid_widths_gen.pion` (`gen-mermaid-widths.mjs`), `math_font_gen.pion` (`gen-math-font.mjs`), `hub_open_contract_gen_test.pion` (`gen-hub-open-contract.mjs`, from `test/fixtures/hub-open.json`, the Hub OPEN contract the station's `hub-streams.test.ts` sends too), `unreached_topics_gen_test.pion` (`gen-unreached-topics.mjs`, from `test/fixtures/unreached-topics.json`), and the parity data written by `gen-topic-policy-parity.mjs`, `gen-notice-parity.mjs`, `gen-notice-vectors.mjs`, `gen-passwords-parity.mjs`, `gen-plugins-parity.mjs` and `gen-tofu-vectors.mjs` (all in `pion/client-core/scripts/`).

### What is kept

- A kept record that cannot be read, or is not of the shape written, is never taken as none: nothing is written over it, and what depends on it waits or refuses. A write reads again first, and a write that cannot be written down fails: it is never answered as done.
- Writes of one record go one at a time, each in a turn of its own, each answered before the next. A read begun before a write never puts what it read over it.
- Personal lock loading and ADB grant checks verify signatures through the vault's one strict cache (`vault_verify_host.pion`, the device's `device/verified`), never a cache of their own.
- A key or seed is made only where none is kept, never where one could not be read. The box key (`user: true`) is never read in the background. Every secret in hand is wiped as it is let go of, as the account goes and as the session stops.
- The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document (`scripts/check-structure.mjs` refuses `get_account_doc`/`put_account_doc` of it), `account.doc` answers `null` for it, and `vaultItems` lists only the encrypted vault's items. Tests plant such a document and check that none of it comes out.
- An account rebuild (`db-damaged/<name>`, both cores): read the six local action and preference tables into memory before deleting the database, restore them and the import stamp in one transaction, checkpoint, then clear the flag. Sign-out deletes the account database before cleaning up its flag. Where the old Rust database exists, keep a signed-out receipt so it is never imported again. A former-history import publishes its completion receipt only after its checkpoint.
- `secure.delete` leaves `<data>/secure/<hex>[.user].deleted`, so Electron's sealed file never brings a key back. A migration's write-back, a set and a delete run one at a time under `cs_keep_lock`, never held while the person is asked.
- Opening a chat writes nothing before its first view is built (`open_chat` performs 0 SQL writes, preloads `md_kept` in 1 statement, and keeps its statement count constant as the account's chats grow 5×). Pending `log_use` / `md_kept` writes flush afterward in one `Burst` transaction via `MdStore::flush_turn`.
- Never scan `chat` whole; keep every list read bounded by an index (`chat_recent`, `chat_thread`, `chat_session`, the primary key, a filter's own index).
- Each data directory `<dir>` is owned by one `core_runtime` at a time (`pion_core_dir_owner_lock_acquire`: `<dir>/.core.lock` by a non-blocking exclusive `flock` on POSIX, `LockFileEx` on Windows). A second instance fails fast (`data_dir_locked`) without touching any database or blocking the worker thread. `<dir>/accounts` is the provider's sole persisted account source, written only by the atomic temp + `fsync` + `rename` + directory `fsync` path (`pion_core_accounts_write_atomic`) or removed by `pion_core_accounts_remove_atomic`, behind a startup `pion_core_accounts_sync_dir` fence, serialized by `AccountRefreshCoordinator`. Where the filesystem refuses every write, the live process closes the read gate at once and the cloud stays the authority on a cold restart (as `client/core-ts/src/accounts.ts`); no second lease or marker file is layered on.

### What a call acts under

- Every step after a wait goes on only while what it was asked under stands: the account and its turn, the workspace (held, not being confirmed again), its `authGen` / `vaultGen`, the station's link and its read or write permission, `PendingAuthConfirm`. Otherwise the step does nothing and answers `auth_stale` (or the call's own refusal), and an answer that comes after is dropped. A request whose capability moved before its task ran is never sent.
- A station request that may have been sent but has no known answer is never taken as refused: it is held until the station says what happened.
- Nothing here polls the cloud or a station: what changes is told by events, a link opening again, or the page first showing it (root `AGENTS.md`). A timer is only for a backoff, a deadline or a debounce.
- `core_runtime` answers no `client/core-ts/src/protocol.ts` topic with a static placeholder: `test/sfreplay-audit.test.mjs` holds the ledger's `static-stub` at 0 (`node pion/client-core/scripts/coverage-ledger.mjs` counts what is missing).
- `chatWatch` follows at most three running agents of the watched chat even while the app is hidden, over the existing transcript stream; its watch is let go as the last subscription ends, the chat leaves the list or access is lost, and a chat is declared absent only after the workspace roster and the first chat list came.
- Last contact writes use the account's delayed SQLite commit. A station's cadence timer saves its latest observation. Link teardown, account switch and stop commit pending contact writes.
- A connection shares one bounded kept-value store between the router and the runtime topics. A first reply consumes the saved delta base. Tokens for objects identify a value in this connection's run.
- `core_runtime` holds the app's subscriptions itself: a change `sync` tells only through `self.router` reaches none of them, so it is also handed to the runtime's drain (a `take_*` it reads) and said with `emit_topic_refresh`. Whatever changes which database is mounted says again every topic read of it (`emit_account_switch_refresh`).
- The prefs are the device's one record (`prefs.ts`): mounting an account, or the signed-out database, puts the device's over that database's, but its own workspace in view.
- Routing a page to an account's slot (`slot_routing.pion`) answers as `cloudSync.workspaceError` does whatever the number of accounts running: once every account answered and none reaches the workspace, each page of it is told what `client/core-ts` tells it (`test/fixtures/unreached-topics.json`, every scoped topic, held by both cores' tests): refused `not_found` (`UNREACHED_NOT_FOUND`), a watched chat's `{ authorized: false }`, or the primary's own answer, and what was refused or waiting is said again after each authorization boundary (the app drops what a boundary covers). An account runs in one slot at a time, and a slot let go of says nothing more and never takes the device's station mesh.

### Pion

- A production source (`packages/*/src/*.pion`, not `*_test.pion`) is at most 1,500 lines: a new topic or call is a function of its own in its domain's file (`cc_topics_*.pion`, `cc_calls_*.pion`), and a domain that outgrows its file is split into files of the same package. `scripts/check-structure.mjs` (run in `pion-ui.yml`'s `pion-ui-check`) fails a file over it unless listed in its `OVER` with the most lines it may have, which may only fall.
- Pion counts references and collects no cycles: a loop of steps (retries, parts, pages, a stream opened again) is a call of its own each, over a small private struct of what it carries, or handed its next step (`loop_int`, `loop_unit` in `sync`), never a closure kept in a cell it reads itself back from (`step[0] = fn(…) { … (step[0])(…) }`, `let mut f = fn(…) { … f(…) }`), which keeps it and all it captured until the process ends (`scripts/check-structure.mjs` refuses both in every `.pion` file under `packages/`). What a call holds while it runs is let go of as it ends.
- No package here or in `pion/rules` calls `debug_assert`, which `pionc test --release` leaves out (`scripts/check-structure.mjs` refuses it): tests check with a `panic` of their own, and `pion-ui.yml`'s `pion-client-core-test` runs this workspace's and `pion/rules`' tests as `--release` builds alone.
- Property and command-sequence tests use `prop` (`pion/base/packages/prop`) from a package's `[dev-dependencies]` alone. A command test's steps carry every choice they make (which pending call, socket or stream, the fault, the clock's step), never drawing from the runtime's `rng` as they replay, so a shrunk case still means what it said; a failure's `PROP-FAIL` steps are pasted as a fixed replay (`prop::replay_commands`).
- Use qualified `crypto::sha256_hex` / `crypto::sha256` (an unqualified `sha256_hex` is shadowed in `pionc 0.1.0`).
- What the hot steps allocate and count over the real-size pages is held exactly by `test/core-alloc-gate.test.mjs` (`ALLOC_BUDGET`, which only falls): a change that raises a count is made cheaper instead, and one that lowers it takes the budget down in the same PR. A shared constant (`shapes_gen.pion`'s shapes) is never written: threads read it with no lock.

### Words

- Every user-visible word is `i18n::tr(lang, "<key>", …)` (or `tr_branded` where still.fail's name depends on the cloud) with the key the TypeScript core says for the same output, and `lang` threaded from `ClientCore.lang`. Name every key whole (a table or a `match`), never `"prefix." + x`, and use no string interpolation (`\{…}`) in a scanned source: `scripts/gen-pion-i18n.mjs` refuses those, a literal key missing from the catalog, a plain `tr` of words naming still.fail (use `tr_branded`), and a test's key no production file names. Rerun the generator after adding a key.
- A Chinese, Japanese or Korean literal in a production source stands in `scripts/pion-core-words.allow` (which only falls) or carries `// non-ui: <reason>` (`node scripts/i18n-words.ts --target pion-core`).

## Verify

- `pionc fmt --check pion/client-core`, `pionc check --json pion/client-core`, `pionc test --json pion/client-core`
- `node scripts/gen-pion-i18n.mjs --check` and each `pion/client-core/scripts/gen-*.mjs --check` for what you touched (several need `client/core-ts`'s `node_modules`)
- `node --test pion/client-core/test/parity.test.mjs pion/client-core/test/parity-l3.test.mjs pion/client-core/test/parity-l4.test.mjs pion/client-core/test/parity-l5.test.mjs`, and the `test/parity-*.test.mjs` of the domain you changed
- `node --test pion/client-core/test/schema-chat-tag.test.mjs`, `pion/client-core/test/core-perf-gate.test.mjs` and `pion/client-core/test/core-alloc-gate.test.mjs` (no `pnpm install` needed), and `node pion/client-core/scripts/core-perf-bench.mjs --self-test`
- `node --test pion/client-core/test/live-contract-cloud-station.test.mjs` (`pion-ui.yml`'s `pion-client-core-contract`): a new request the core sends the cloud or a station is added there
- `pionc build --target wasm32` of `pion/client-core/packages/sync`, `views`, `present`, `vault` and `passwords`
- After changing `core_runtime`'s cloud or account flows: `sh pion/client-core/packages/core_runtime/run_e2e.sh` (not in CI; needs `libstillfail_shell`). Its natives have C tests beside them in `packages/core_runtime/native/` and `packages/core_abi/native/core_abi_test.c`; `core_secure_win_test.c` runs in `pion-ui.yml`'s `pion-app-host-windows`.
