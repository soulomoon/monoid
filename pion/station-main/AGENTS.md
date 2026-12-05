# Working in `pion/station-main` (for agents)

Standalone sibling Pion workspace (`pion.toml`) holding the 23 shared station domain packages linked by `pion/station-host` (which releases ship on every platform as `stillfail-station-pion`, `scripts/native.ts` `station-pion`) and `pion/station-test-harness`. The legacy `station_main`, `station_pool`, `station_whole`, `station_api`, `station_browser`, `station_screens`, and `station_passwords` packages were deleted after all 5 platforms moved to `pion/station-host`. It is kept apart from `pion/station/` (`stillfail-pion` reader/worker) so changes here never invalidate the `pion-reader` native cache key.

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`. Never add a second toolchain pin.
- Depend only on shared packages from `pion/station/packages/`, `pion/rules/packages/`, and `pion/base/packages/base_codec`. Never depend on `pion/client-core/`, `pion/app/`, or UI packages.
- `stillfail-station-pion --version` advertises a role or CLI command (`roles:` / `commands:`) only after its implementation and verification gates have landed.
- `--version` prints one line of exactly 4 whitespace-separated tokens: `stillfail-station-pion <version> roles:a,b commands:c,d`. No spaces after the colons. Empty lists are `roles:` and `commands:`.
- This fork adds CodeBuddy (`codebuddy --acp`) as a runtime: fully wired on the Node station engine (default). Here it keeps the driver definition (`station_drivers`: `codebuddy.pion`, `RuntimeKind::Codebuddy`, `build_codebuddy_launch`) and the session actor's queue-instead-of-steer rule; the legacy whole-daemon wiring was deleted upstream (#10253) and has not been re-done on `pion/station-host`.

### Static invariants (`scripts/check.sh`, `scripts/mesh-base.ts`)

- No polling timer without a `timer:` reason on the line or the line before it.
- Business code spawns child processes through the `station_sys` process-spawning primitive and never invokes `"proc.run"` directly. Mark any required blocking `shell_sync*` / `shell_call_wait` call with `sync:` and a reason.
- No raw SQLite transaction SQL (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`) outside `pion/station/packages/sql_db/`.
- Every listener stays local (`"127.0.0.1"`, `"::1"`, `"localhost"`, `unix_listen`, `tcp_listen_fd`, or `{ "fd": ... }`), and no tunnel names appear in station code.
- The mesh base packages (`mesh_wire`, `mesh_door`, `mesh_accept`) import no station-domain packages and do not mention `still.fail` in code.
- A Chinese, Japanese or Korean literal in a production source stands in `scripts/pion-station-words.allow` (which only falls) or carries `// non-ui: <reason>` (`node scripts/i18n-words.ts --target pion-station`).

### Production file names and test hooks

`scripts/pion-station-hygiene.mjs` checks production files in `pion/station-main/` and `pion/station/` against `hygiene-exceptions.json`.

- No file named for a wave, patch or part (`w7_…`, `w17…`, `wave_…`, `…_patch`, `…_part2`, `…_extra.pion`): name it for what it does. Listed ones may only be deleted.
- No `selftest`, `smoke_`, `in_memory` or `mem_*port` fn in production code; tests and fakes go in `*_test.pion`. Listed counts may only fall.
- Run `node scripts/pion-station-hygiene.mjs --update-ratchet` to remove obsolete exceptions. The check rejects new exceptions and increases to existing hook counts.

Review and PR rules:

- Small byte, string and JSON helpers (`ascii_lower`, `trim_ascii`, `str_contains`, `json_str_field`, …) come from `packages/station_common`. Never write a private copy; delete the copies you touch.
- Keep native code minimal. Put new platform IO in `client/shell` (Rust) and reach it through the shell before writing a large C11 file.
- Review treats bloat, duplicated helpers, and old code left beside its replacement as P0 blockers. After 4 review rounds that still find new P0/P1s, stop and change the design rather than patch again.

## Packages

### `packages/station_sys`

Cross-platform C11 + Rust system primitives plus a Pion wrapper (`packages/station_sys/src/station_sys.pion`) over `host_shim`'s event queue. Native C sources: `packages/station_sys/native/station_sys.h`, `packages/station_sys/native/station_sys.c`, `packages/station_sys/native/station_js_lower.h`, `packages/station_sys/native/station_sqlite_ext.c`, test `packages/station_sys/native/station_sys_test.c`. Filesystem, nofollow walker, `flock`, atomic write, CoW clone, streaming RO/RW handles, and async fsync/publish primitives live in Rust `client/shell/src/station_fs.rs` (tests in `client/shell/src/station_fs_tests.rs`).

- `sts_js_lower_utf8` and deterministic SQLite `js_lower(x)` auto-extension registration.
- Non-recursive, single-file `fs.watch` (`FsChangeKind::Rename`, `Change`, `Overflow`, `Error`). macOS watches by path (CoreServices `FSEvents`), Linux by inode (`inotify`), Windows with `ReadDirectoryChangesW`.
- Async child process manager:
  - `PROC_EXPLICIT_ENV`; `ChildProcess::kill` signals through the handle, with no PID-reuse window.
  - Windows `STS_PROC_NEW_PGID` creates processes `CREATE_SUSPENDED`, assigns a Job Object without `KILL_ON_JOB_CLOSE` before `ResumeThread` (fail-closed), and ends the whole process tree non-blockingly with `TerminateJobObject`.
- Launcher control fd (> 4) / named pipe, signals, `process_usage`, `sts_exec_replace`, `sts_resolve_host_for_tunnel`, machine/OS/PSI (C11 in `station_sys.c`).
- Filesystem, `flock`/`LockFileEx`, atomic write, positioned file I/O, streaming RO/RW handles, and error-preserving fs metadata (`client/shell/src/station_fs.rs`): `sts_mkdir_mode`, `sts_symlink`, `sts_is_dir_symlink`, `sts_getcwd`, `sts_read_file_strict`, `sts_write_file_atomic`, `sts_read_dir_under_nofollow` (a directory under a root listed and each entry stat'd on one descriptor reached with no link or reparse point followed), `sts_read_public_under_nofollow` (`sts_read_under_nofollow` refusing an owner-only file by the opened descriptor's mode), `sts_file_open_ro`/`sts_open_ro_under_nofollow`/`sts_file_pread`/`sts_file_close` (one read-only streaming handle, tear-free across atomic renames), `sts_create_excl_open_under_nofollow`/`sts_file_pwrite`/`sts_file_rw_close`, `sts_write_at`, `sts_stat_err`, `sts_lstat_err`, `sts_realpath_err`, `sts_mkdir_exclusive`, `sts_getuid`, `sts_geteuid`.
  - POSIX: `O_NONBLOCK` + `S_ISREG` guard against FIFOs, `O_NOFOLLOW` on `.part` writes.
  - Windows: `FILE_TYPE_DISK` + `FILE_FLAG_OPEN_REPARSE_POINT` + `FileAttributeTagInfo` reject name-surrogate reparse points (`ReparseTag & 0x20000000`) on every write/sync path, while OneDrive/Dedup files stay allowed.
  - Directory reads return `-4` (`EISDIR`) on POSIX and Windows.
  - Error codes: `-1` IO, `-2` ENOENT, `-3` EACCES, `-4` EISDIR, `-5` non-regular/symlink/name-surrogate reparse point, `-6` overflow/EINVAL, `-7` EEXIST, `-8` unsupported/cross-volume.
- Copy-on-write clones (`client/shell/src/station_fs.rs`): `sts_same_cloneable_volume`, `sts_clone_file`, `sts_clone_tree` (APFS `clonefile`; Linux `FICLONE` plus recursive tree clone; on Windows `sts_clone_file` uses `CopyFileW` and rejects name-surrogate reparse points, while `sts_clone_tree` returns `-8`).
- Bounded-queue close contract:
  - `sts_proc_close` detaches teardown and returns at once, even when `sth_push_sys_bounded` is full.
  - Each reader thread parked in `sth_push_sys_bounded` may still surface at most one in-flight data frame for the closed `event_id`, plus frames queued before the close. Callers must discard frames for closed `event_id`s.
  - Shutdown is complete once `sth_wait` is drained until `sts_active_workers() == 0` and `sth_wait(0) == NULL`.
  - Terminate children meant to exit with the station through `sts_proc_kill_handle` before `close`. A background child left alive after `close` keeps only a silent reaper (`closing == 1`, no events), not counted in `sts_active_workers()`.

### Transport, store and platform

- `packages/station_http`: async HTTP/1.1 + chunked SSE + RFC 6455 WebSocket server (`HttpServer`, `SseStream`, `WsConn`, `Router`, `Middleware`) and async clients (`HttpClient`, `WsClient`) over `builders_core::ShellMux` / `SerialOutbox` and pinned `pion-packages/{http1,websocket,url,sse}`. Zero RC cycles. Listeners are strictly local: loopback `127.0.0.1`, launcher-inherited fd, Unix domain socket.
- `packages/station_ops`: `config.json` reload and `handoff-error`; files and paths; held lock; build-time generated `i18n` catalog (`scripts/gen-i18n.mjs`) and notice codes (`notice_code`: what a station notice stores in `entries.notice` and sends as `noticeCode`); version; launcher control channel state machine; `health`/`awake`/`disk`/`previous`/`restart`; platform helpers; loopback `/healthz` + `/admin` redirect.
- `packages/station_store`: forward-only SQLite primary writer and idempotent schema migration core over `sql_db` / `station_conv`: `schema`, `store`, `conversations`, `archive`, `card_outbox` (`rig` CHECK widening + `AFTER DELETE` done trigger), `jobs_store`, `handover`, `chat_shares` (store.ts' chats shared with other workspaces: what a chat is shared with, its uses and lapses, the one chat a share gives), `timed`, `read_indexes` (the read indexes store.ts installs as the store opens, shared by station-host's store open) (SQLite integration harnesses live in `pion/station-test-harness/`).
- `packages/station_rules_bridge`: native `libcrux` adapters for `lock::Crypto` and `vault::Crypto` (Ed25519, WebAuthn DER P-256), and a lossless `form::Json`↔`base_codec::Json` bridge over `pion/rules/packages/*`.
- `packages/station_cloud`: cloud control-plane client: `key`, `state`, `provider`, bounded `presence` WS, `log_keep`, `lock_bodies`, `signed`, `vault_lock`, `joinWorkspace`.
- `packages/mesh_wire`, `packages/mesh_door`, `packages/mesh_accept`: isolated mesh base (no station-domain imports, enforced by `scripts/mesh-base.ts`): length-framed stream wire codecs, Unix `front.sock` / direct iroh door protocol, stream acceptance.
- `packages/station_mesh`: station mesh runtime: `alpns`, `enrollment_scope`, `hub` (Monoid Hub control frames, settings, routing, cursor and mailbox), `hub_stream_frame` and `hub_link` (shared binary protocol and link machine driven by `station-host/host_mesh`), `lan` UDP discovery, `peer`, `peer_http`, `relays` (Ed25519 interop), `serve`, `sync`, `ways`.
- `packages/station_jobs`: background `jobs` (lifecycle, persistence, notify/screen/preview endpoints); remote station tasks, mirrors, adoption and sweep (`remote`); directory walk and mirror sync (`walk`); machine load and pressure (`load`); disk/cache/repo upkeep (`upkeep`); portable `station_sys` process-group stop/cont, `readlink`/`realpath`, CSPRNG.

### Station domains

- `packages/station_vault`: secret vault runtime: `vault`, `grants`, `proxy` (HTTP/CONNECT injector), `ssh_agent` (RFC-compliant Unix/named-pipe signer), `scrub` (output redactor).
- `packages/station_rig`: rig grant and revocation policy (`grants`, `revoked`, `role` checks, workspace-scoped authorization over `pion/rules/packages/{form,lock,role}`), and `rig_carry` (`RigRetries`: what could not be brought to a rig, due again with a backoff).
- `packages/station_hooks_tui`: native replacements for the 3 station `.mjs` helpers: `mcp` stdio JSON-RPC bridge, `repo_rules_hook` AGENTS.md/CLAUDE.md injector, `subagent_hook` guard, `tui_session` interactive driver.
- `packages/station_cli`: the 9 station CLI subcommands: `id`, `status`, `lock`, `channel`, `enroll`, `update` (Ed25519 `update_signed`, `SFDELTA1`), `heap`, `admin`, `worktree` (CoW `--detach`/`-b`/`-B`/checkout). Production wiring must supply:
  - a CSPRNG, verbatim-symlink `copy_dir`, and `run_git` (through `station_sys::proc_spawn`, stripping repo-pinning `GIT_*` env vars);
  - `same_cloneable_volume` / `clone_file` / `clone_tree`;
  - for `admin`: bundled Mozilla WebPKI roots (`client/shell/src/tls.rs` `webpki-roots`) plus explicit `ca_pem` TLS.
- `packages/station_tools`: MCP tool catalog, `station_tool` lazy-schema dispatch, `SPEAKS` / tool budget / bearer token / `AgentsDoor` HTTP endpoint, and control-plane-managed MCP server config (`managed: true`, `auth: "station_ed25519"`, `authScope`, protected from local `PUT /mcp-servers`).
- `packages/station_connects`: connectors with pre-ACK deduplication and card/event framing:
  - Slack Socket Mode.
  - Feishu WebSocket/protobuf: `FeishuThreadsState` delivery and catch-up holds with a bounded 10-page `catch_up` (#6911); `reply_to` validation and thread-root override (#9045); `StatusLineState`, and `feishu_should_open_status_card` skips the card when there is no chat message (#9052).
  - Comma Tasks: `PeerChangeNotifier` + `CommaUnreadRetry` (#8886); `CommaConnector` cancels its ask timer on settle/close (#8908); `task.read_file` and `task_read_file: 1` (#9001); CMFT v2 `/v1/connect` dispatch (`cmft_v2: 1` and `session_scoped_mcp: 1` gated by `in_scope`, `cmft.dispatch` enforcing `in_scope` + strict same-origin SSRF validation + `channel:c:<connect_id>:<thread_key>` namespacing, `cmft.usage`, `cmft.draft`) reusing the unified CMFT session engine without requiring `STILLFAIL_MANAGED_PROFILES=1`.
  - Group Ed25519 IM.
  - Cloud-Channel (`packages/station_connects/src/cloud_channel.pion`): generic WS `channel_inbound` / `channel_inbound_ack` / `channel_outbound` / `channel_outbound_ack` + `cmft_turn_usage` / `cmft_draft` (token usage from `usage_totals` turn deltas, the turn's model and Fast those of the `(runtime, model, fast)` bucket it added most to; a report its socket refused is kept, bounded, and sent again under the same `id` before the next and on the tick with backoff) for headless managed stations, reusing the presence socket (gated by `ProviderSpec.control_plane && unlocked` plus explicit local opt-in `STILLFAIL_MANAGED_PROFILES=1` or `"managedProfiles": true`), mapping each `thread_key` to `channel:<thread_key>` (or `channel:c:<connect_id>:<thread_key>` on `/v1/connect`) with SQLite-backed `cloud_channel_sessions` (`thread_key`, `outbound_mode` with `mcp_only` skipping `cloud_channel_outbox_after_entry` and `chat_post` outbox, non-monotonic `context_rev`, `system_instructions` injected via `session_instructions` with `actor_changed(restart=true)` on update, per-session isolated `session_mcp_json` with pending-wake readiness gate, `transport`, `connect_id`), dedupe-first `cloud_channel_inbound` / `cloud_channel_outbox` persistence, active-turn steer-union `_meta.source_message_ids` binding (only for managed MCP servers), and reconnect outbox flush. The `/v1/station` managed cloud-channel path is Pion-station-only; `/v1/connect` BYO CMFT v2 (`cmft_v2: 1`, `session_scoped_mcp: 1`, `cmft.dispatch`, `cmft.usage`, `cmft.draft`) is mirrored in the default Node station (`station/src/comma/cmft.ts`).
- `packages/station_replica`: chat replica backup/restore (`SFB1` binary framing, rendezvous placement, lazy transcript streaming), station-to-station `move` handover, workspace `share` (memory/skills/presets 3-way merge via `pion/station/packages/memory`).
- `packages/station_devices`: interactive CLI `logins` VT100 flow, member `terminals` (`native/runner --pty` adoption, exclusive driver), `adb` device door/tunneling, AirPlay / Android TV `devices` pairing and control.
- `packages/station_sessions`: session hub (`hub`), turn actor state machine (`actor`: `all_done`/`need_human`/`waiting`, FIFO steer queue), archive policy (`archive`), image-size/path helpers (`files_links`), model-tier/fallback selection (`config_models`), skill discovery and invocation parsing (`skills`, `skill_invocations`).
- `packages/station_drivers`: the 11 coding-agent runtime drivers, `instructions`, `migrations`, `providers`, `accounts` with workspace profile isolation, `runner` adoption. A `served` source (Portato, `station/src/agents/model-servers.ts`) is listed with its endpoints, runtimes, share refusal and check rule. Production wiring must inject an OS CSPRNG `next_uuid` through `OpenOptions::new`.

### `packages/station_sessions_host`

In-process sessions host driving `reader_sessions::SessionsApp` directly inside `stillfail-station-pion` (no `stillfail-pion --sessions` child process). It is the default and only runtime path for sessions (fail-fast on `STILLFAIL_PION_SESSIONS_HOST=0`).

- Transport: `InProcessSessionsTransport` (in-process `reader_sessions::SessionsApp` over `EdgeMuxHub` `shell_call`, `host_shim` clocks/sync, and `sql_db::Db::attach`) bypasses stdout/stdin line framing (`WireSink`/`SaidParser`) via `on_direct_frame` / `heard_json` / `told_agent_json` with re-entrancy-safe `drain`, while keeping JSON-RPC message envelopes compatible with the Node `--sessions` production CLI.
- Hosts, all async and callback-replied:
  - `ActorsHost`/`ActorShell`/`ProgramShell` (`actors_types.pion`, `actors_host.pion`, `actors_rpc.pion`); `AgentsHost`/`HostedProcess` with FIFO `in_turn`.
  - `#live`: `LiveHost`/`LiveFsWatchHub`.
  - `#jobs`: `JobsHost` with generation-guarded `running` tracking, `running` removed at once on `store.jobEnded`, and `grace`/`endLeftBehind` running snapshots.
  - `#remote`: `RemoteHost` (`remote_landing.pion`, `remote_host.pion`, the landing root's `landing_dir.pion`; a `sync.put` its host spooled lands at that file) with `handle_peer_request` (`landed` stripping, async sandbox gate, host-counter `<landing>/<pid>/<counter>.zst` landing that is `O_NOFOLLOW`, `0600`, `PACKED`-capped, async, cleaned up in `finally`; `inBytes`/`outBytes`).
- Barriers and queues: `asking` plus `writing`/`wrote` `when_written` barriers; `syncPut`-only `RemoteBulkQueue` with opt-in tick timeout and active-cancel head advancement; non-blocking coalesced `workspaceSize`; `usedAsked`/`usedHeld` cache guard.
- Paths: `PlacesPort` maps `Gone`/`NotADirectory`; `portable_component` plus OS-aware, per-file `bringBack` validation; `SessionsHostBundle`.
- `{"db"}` epoch-rotation cleanup; async 30 s `/mcp` `StateWriteBusy` deadline with commit-boundary idempotency.
- Startup and `SIGUSR2` handover are pure event-loop async state machines (zero nested `pump_one`), with full pre-landing peer auth and bulk `land_sync_put_async` / `sync_put` reads.
- Handover state lives in `<data>/run/handover.json`; the legacy `whole-handover.json` / `adopted-runners.db` are migrated safely. Which snapshot a starting station claims (`handover.json` or a dead process's claim, the newest) is `handover_discovery.pion`, shared with station-host.

## Scripts

- `scripts/gen-i18n.mjs`: runs the repository's `scripts/gen-pion-i18n.mjs --station`, which generates `packages/station_ops/src/i18n_catalog.pion` (one `catalog_entries` arm per key carrying all five languages) from `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json` and `client/i18n/brand.ts`. `--check` verifies zero drift in CI.

## Borrowed Copilot subscriptions

The host authorizes each credential exchange against the current workspace and share. Keep the GitHub sign-in on the host. Route borrowed SDK requests through the session-bound local agents endpoint. Keep expiring Copilot credentials in memory.

## Verification

- `sh pion/station/scripts/ensure-pionc.sh`
- `node pion/station-main/scripts/gen-i18n.mjs --check`
- `pionc fmt --check pion/station-main`
- `pionc check --json pion/station-main`
- `pionc test --json pion/station-main`
