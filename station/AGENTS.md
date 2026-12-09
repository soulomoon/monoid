# Working on the station (for agents)

Narrower rules:

- `station/src/agents/AGENTS.md`: runtime drivers, output parsers, MCP tools, silent subagents, bug-report replies, sandboxes
- `station/src/sessions/AGENTS.md`: actors, `--sessions` `#jobs`/`#remote`/`#live`, turn states, cards, usage, cold storage, footprint
- `station/src/cloud/AGENTS.md`: lock pinning, fork choice, moved workspaces, lock tests, cloud TCP entries
- `station/src/mesh/AGENTS.md`: mesh base, ways and relays, station name and icon
- `station/src/rig/AGENTS.md`: task-only stations, ownership, signed grants, mode switch, devices
- `station/src/share/AGENTS.md`: shared agent memory, team skills, presets, starred models, profiles following the whitelist
- `station/src/ops/AGENTS.md`: storage manifest, logs, background yielding, bounded walks, self-memory, stdin backpressure
- `station/src/move/AGENTS.md`, `station/src/replica/AGENTS.md`: migration, chat handovers, backups, retirement (off)
- `station/docker/AGENTS.md`: Docker
- `station/src/screens/AGENTS.md`: clipboard privacy marks, pointer lock, gamepads

## Its shape

- A release holds the TypeScript station on its own Node (`main.js`, `pnpm run build:node`, `NODE_VERSION` from `cloud/src/install.ts`), the reader/builder (`stillfail-pion`, `pion/station`: every read, builder, `--serve`, `--sessions` and the mesh front, with no other engine and no TypeScript fallback), the opt-in Pion station (`stillfail-station-pion`: `pion/station-host` on every platform; default engine remains `node`, enabled only when `config.json` sets `"engine": "pion"` and its `--version` capability probe passes), launcher, runner, Helper (`scripts/station-bundle.sh`).
- Comma `/v1/connect` BYO CMFT v2 parity (`station/src/comma/cmft.ts`, `station/src/comma/surface.ts`, `station/src/tools/mcp.ts`): mirrors `pion/station-main`'s `/v1/connect` CMFT v2 surface (`cmft_v2: 1`, `session_scoped_mcp: 1`, `cmft.dispatch`, `cmft.usage` (a report the connect's socket refused kept, bounded, and sent again under the same `id` before the next and as Comma dispatches again), `cmft.draft`, per-session isolated MCP with strict same-origin validation and global shadowing, and shared `cloud_channel_sessions`/`cloud_channel_inbound` SQLite schema) so default Node stations work with Comma for Teams before Pion becomes default.
- A Comma Task Comma asks to run on another station of the connect's workspace (`start.station`) runs there (`station/src/comma/relayed.ts`: `comma.task` out, `comma.task_back` back through the connect's station, which alone holds Comma's socket and keeps how far Comma gave it); the Pion station speaks the same wire (`pion/station-host/AGENTS.md`).
- **Pion station cutover sync rule**: while cutting over to the Pion station (`pion/station-host/`, on `pion/station-main/`'s packages), do not land unilateral behavioral changes in `station/src/`. Any modification to `station/src/` TypeScript files (outside legacy `station/src/read/`, V8-only `station/src/ops/heap.ts` and `station/src/ops/cpu-profile.ts`, and `*.test.ts`) must include the matching `.pion`/`.c`/`.h` update under `pion/station-host/`, `pion/station-main/` or `pion/station/packages/` in the same PR (`scripts/station-pion-sync.ts`, enforced in `.githooks/commit-msg` and `scripts/check.sh`). Only strictly Node-runtime-only fixes (V8/Node API quirks or emergency rollbacks with no Pion counterpart) may exempt with a specific `Node-Station-Only: <reason>` commit trailer.
- Processes:
  - Launcher (`station/native/launcher`, Rust) owns the pid, data-dir lock, ports; it starts the next station, then stops the old.
  - Runner (`station/native/runner`) hosts each agent so turns survive restarts (`station/src/agents/runner.ts`, `station/src/agents/mb-agents.ts` `HostedProcess.adopt`); unowned runners end (`ownedRunners`, `station/src/sessions/hub.ts` `takeUp`, `endOrphan`).
  - Windows has no OOM killer (whoever asks when commit runs out fails, the station too): each job object (a job's, an agent's, a terminal's) carries the runner's memory fence (`station/native/runner/src/job_memory.rs`), which the Pion station repeats byte for byte (`pion/station/packages/host_shim/native/job_memory_fence.h`); change both together.
  - The mesh front (`stillfail-pion --builder mesh`) keeps iroh's endpoint over Node handovers (`station/native/launcher/src/front.rs`, `station/src/mesh/front.ts`); a front of an older `GENERATION` or `STREAMS`, or one an older launcher started that is not `stillfail-pion`, is replaced once. Where `stillfail-pion` is not in the release, Node binds iroh itself via `station/native/mesh` (also image codecs), as on Windows and some checkouts; where it is there but fails its `--version` probe or does not listen, Node binds it too and the launcher tries the front again later.
  - `station/native/launcher/src/lifecycle.rs` restarts a Node silent on `--launcher-heartbeat` or a dead front, and retries a given-up front later. A Node (or Pion station) that says it is alive but whose `health.json` says it is off its own endpoint (`frontAttached: false` or `front: "reconnecting"`) while the machine is in a workspace gets the front restarted or a handover, with a doubling floor (`watch_mesh`); the cloud's word does not count (the presence socket opens only after the endpoint binds), nor a peer's failed probe or `relayConflict`, being another station's. So `frontAttached` must fall when a mesh run ends (`PeerBus.detach`). It runs the updater when Node cannot (`--launcher-installer`, `run.rs` `run_installer`; Windows: a scheduled task). `stillfail status` reads Node's `<data>/run/health.json` (`station/src/ops/health.ts`).
  - The front routes device requests (`station/src/mesh/served.ts`) to the reader's `--serve` (Node gives member identity, core floor, idempotency `claim`, handles `changes`/`said`), streams compressed `GET /events` via `relay`. Background `POST /batch` reads stay on Node behind interactive ones (`station/src/read/pool.ts`).
  - Native parts are prebuilt (`scripts/native.ts`): any edit, a comment too, rebuilds them everywhere, so change them only for function.
- Helper UI (`station/native/helper`) uses still.fail's design (`web/ui/src/palette.ts`, corners, capsule buttons, `s.` mark), not system controls.
- `station/src/main.ts` is the composition root: each part an Effect 4 `Layer` (`station/src/services.ts`), no self-registration or globals; scoped fibers, `Schedule` backoff, streams for pushes, plain functions.
- Mesh wire and door (`station/src/mesh/AGENTS.md`) stay independent of still.fail admission and routes (`scripts/mesh-base.ts`).
- The main thread waits on nothing: no synchronous `node:fs`, `child_process`, or `zlib` in `station/src/` unless marked `sync:` with a reason (startup or atomic step), except `*worker.ts`, off-main-thread `station/src/read/`, `station/src/cli.ts`, `station/src/updates/command.ts` (`scripts/check.sh`; `station/test/main-thread-waits.test.ts` counts only fall; `station/test/src-sync-calls.test.ts`, config writes via `updateSoon`, its list only shrinks).
- Effect `Clock` (`TestClock` in tests). `Date.now`, `new Date()`, `setTimeout`, `setInterval` only in `station/src/ops/fibers.ts` (`wall`: external mtimes, expiries, deadlines); `scripts/check.sh` rejects them elsewhere.

## Its data

- State is one SQLite file, `stillfail.db` (`station/src/store/store.ts`, `station/src/store/schema.ts`), one writer on the main thread. Reads, card pages, checkpoints, backfills, replica export/restore run in the reader and its builders (`pion/station`, `station/src/read/pool.ts`, `station/src/read/mb-reader.ts`, `station/src/replica/`): no JS workers, no TypeScript fallback. Schema repairs (`Readers.repairEdits`) run on the writer, retrying on busy without blocking. Parity references: `station/test/reference/`, `station/test/workers/`.
- Two processes open `stillfail.db` during a handover: each connection sets a busy timeout, each writing transaction starts `BEGIN IMMEDIATE` (`scripts/check.sh`).
- Station reads carry no UI words (the core's: `client/core-ts/src/chat-row.ts` `worded`, `entries.ts` `authorNameOf`, local pages, `station.files.*` refusals, `inScript`); only station notices and Comma messages do (`station/src/read/pool.ts` `SAID`).
- Every read uses an index and a limit; a new read gets a bounded test (`station/test/*-bounded.test.ts`). New indexes come from background backfills sharing one permit (`station/src/read/*-builder.ts`, `station/src/store/backfill.ts`); bound reads another way until then.
- Threads are append-only logs (edits append, Slack deletes ignored, readers merge); migrations go forward only; every change is pushed on `GET /events` (`station/src/api/events.ts`).
- No per-person or per-chat permission inside a workspace: every member and agent reads every chat (private too); agents share one OS user and database. Only workspaces are isolated. Never propose or build per-chat visibility: it is by design unless the owner changes it.

## Core invariants

- Subagents never speak in a chat; agent plain text is never forwarded; turns end with a state; bug-report replies never reach agents by themselves (`station/src/agents/AGENTS.md`, `station/src/sessions/AGENTS.md`).
- Workspace `MEMORY.md` and team skills sync to all stations by `--builder memory` 3-way merges. Every reader and builder is `stillfail-pion` (`station/src/read/mb-reader.ts` `readerBinary`: `STILLFAIL_PION_READER`, beside `main.js`, or what `pion/station/scripts/build.sh` built in a checkout); `config.json` `readers` and `STILLFAIL_READER_*` choose nothing any more. Each person's devices carry presets and starred models (`station/src/share/AGENTS.md`).
- Relays: kept on stations, added by agents without approval after a probe; disabled ones apply to stations too (`station/src/mesh/AGENTS.md`).
- A system card (login, vault, password, phone, rig, sign-in, plugin install) waits only while its request waits on this station: each part says which do (`station/src/sessions/system-cards.ts` `holds`, Pion `host_sessions` `system_cards.pion`), the rest are closed: quietly once the station has taken up what the process before left (`start`, no chat woken for what was left), their agent told as a chat is handed in or later; a pending request ends at its own deadline timer, armed after that start, not only as it is read (no sweep); a station notice that asks nothing (`said-state.ts` `SAID_INFORMATIONAL`) leaves its chat read; a login's end told another station is told again until taken, and that station's cards asked of it as it is heard from (`station/src/logins/card-sync.ts`). Why: cards whose request was gone kept their chats' dots on for ever.
- Rigs run tasks only under owner-signed grants; a whole station becomes a rig by its adder or a workspace owner/admin, who then owns it, and only that owner makes it whole again (`station/src/rig/AGENTS.md`).
- Pinned locks are released only by `disable` or the local CLI, follow fork choice, enforce moved-workspace build floors (`station/src/cloud/AGENTS.md`).
- Heavy work goes to L4ES task sandboxes via `station_task`; no station or agent runs in a task sandbox (`station/src/agents/AGENTS.md`).
- Active browser sign-ins (`station/src/browser/browsers.ts`, `farview.ts`, `station/src/vault/secrets.ts`): `contexts.json` is written durably before injection and fails closed if unreadable; crash-lost encrypted grants stripped during startup reconciliation intentionally suppress `onTakenOut` cookie renewal writeback because `vault_requests` does not record the approving device signer to prove it was not revoked while offline.

## Screens

- One view drives a screen; any number watch (`station/src/screens/hub.ts` `drive`). Taking control (控制 / 接管, `taken`) makes every other driver (the person's other devices too) watch, told who took it; reconnects and resizes never take it.
- Agent input waits while a person drives (`station/src/tools/computer.ts`); both sides are told.

## Terminals

- Member terminals (`station/src/terminals/`) run under `native/runner --pty` (`term-…`, metadata in `<data>/run/terminals/`), adopted across restarts apart from agent runners (`isTerminalRunner`).
- Members not read-only type (exclusive with 接管); read-only ones watch; each workspace sees its own. A new viewer gets the libghostty-vt screen (`native/runner` `screen`), then live output.
- Terminals are offered on every station (stable and beta, graduated 2026-12-04; overview `features` includes `terminal`); none on rigs yet.

## Devices (设备)

- Devices: USB, network, serial, AirPlay, or Android TV devices on a station (`station/src/devices/`, `connect.ts`, `airplay/`, `android-tv/`), or a member's phone lent by its app (`station/src/adb/`). One list (`device_list`), one request flow (`device_use`), plus `device_control` for AirPlay and Android TV actions (Android TV multiplexes HTTP control and isolated ADB on the same forwarded port). A chat gets a `127.0.0.1` port for its processes alone (`station/src/adb/door.ts`), tunneled over the mesh (`station/src/mesh/peer-http.ts`).
- A whole station's devices need no grant (all workspace chats share it); ones needing owner approval attach to a rig (`station/src/rig/AGENTS.md`).

## Tests

- Typecheck `pnpm exec tsgo --noEmit`; one file: `node ../scripts/native.ts run mesh runner archive-rs launcher pion-reader cli -- node --import ./test/setup-env.mjs --test test/<file>.test.ts` (`cli`: each job's `stillfail-job`, `STILLFAIL_CLI`) (all: `pnpm test`). Fake agents on `TestClock`; real processes, signals, sockets in `station/side/`.
- CI runs `station/test/` on Linux, sliced (`scripts/check.sh`, `station-tests`). Tests pass on Linux and macOS or skip naming what is missing. File-backed vault tests use `station/test/vault-no-reader.ts` unless testing the reader process.
- The lock's and vault's rules come through `shared/rules-runtime.ts`: `pion` (`pion/rules`) by default in Node when `pion-rules/` or `pion/rules/js/` is present (`rules/js/rules.js` in Workers or without the Pion build); `STILLFAIL_RULES_MODE=moonbit` rolls back immediately, and `STILLFAIL_RULES_MODE=shadow` (with `STILLFAIL_RULES_SHADOW_STRICT=1` to throw on a difference) diffs both ports. Tests that call the rules import that module, not `rules/js/rules.js`, except `rules-fork-check.ts` when `pion/rules/test/parity.test.mjs` intercepts it via `__PION_RULES_DUAL__`.
- Wait on off-main-thread work with `settle()` (`station/test/hub-fakes.ts`), not turn counts. Guard events that may never come with `given()` to fail at once.
