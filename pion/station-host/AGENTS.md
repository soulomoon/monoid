# Station host

Each subsystem owns its typed mailbox, OS thread and mutable state. The main
package starts the actors in a scope, closes their inputs and joins them before
releasing shared resources. Keep packages and files small (600–800 lines per
file at most). Pass cancellation through blocking operations.

Build on the standard network poller and write queue. Keep bounded buffering,
read deadlines and write half-close in host_runtime. Keep HTTP wire parsing
and event replay in host_http. Business packages register typed routes and
call station libraries directly in process. Do not introduce role-number
tables, Port/Effect/Whole/Daemon wrappers or a sessions subprocess protocol.

Keep every listener local. Check the request authority and Origin before
dispatch on TCP. Report readiness only after the advertised resource exists.
An HTTP door is one actor: a handler that waits on another actor (`/mcp`,
`POST /admin-api/updates/check` on an `AdminPool` thread) answers
through `Handler::Later`, never by blocking it. Standalone `update` CLI
(`host_main/src/update_cli.pion`) delegates to `station_cli::run_update_command`.

The station's and its runtimes' updates (station/src/updates/updates.ts) are host_main's updates thread
(`updates*.pion`), reached through host_upkeep's `UpdatesDoor`: pages' asks (members' `POST /updates…`, the local
admin's `/updates/check`, the launcher's `hup` for `channel` and `replace --wait`) and the plane's `release` go in its
queue; what blocks (a feed, a registry, `--version`, an installer, an npm) runs on a worker of its scope, what it came to
kept under `Works`' lock and the thread woken once. Its lines are kept in the door for the overview (said in each
reader's language, `Said`), each change telling the sessions actor to publish it. The settings are config.json's
(`autoUpdate`, `autoUpdateAfter`, `autoUpdateWhen`, `updateChannel`) through `update_config`; the station updates itself
by station_cli's `plan_update`/`take_delta` and the installer the running release carries (run/update.started, .step,
.exit, .log, followed by whichever process runs then), back to an earlier release by host_upkeep's `install_back`.
Runtimes are installed, updated and removed the way they were installed (POSIX and Windows PATH rules; their latest read
from the registry npm is told to use, `npm_config_registry`), including Codex repair (`repair_codex`) and the Windows
scheduled-task station installer (`start_installer_windows`). Not yet here: a Node of the station's own for npm.

Members' devices reach the station only through host_mesh's member door: a business package serves the
`MemberAsk`s it is handed (host_sessions: chats, the vault's routes, the drive's) for the `Viewer` they carry, within that
viewer's workspace, answering with headers of its own where it has them (`MemberAsk::answer_headers`: a drive read's
`stillfail-total`; a keyed write's retry given them again, host_mesh `told_headers`). Members' `/drive/*` (api/routes/drive.ts, routes/transfers.ts) is host_connects' drive on
host_sessions' wait pool, sharing the station door's transfers and grants (`ConnectsHandle.drive`): a joined
workspace has its own pinned folders (`drive.workspaces[<id>]`), every folder (the picker, pinning roots, zips) only a
home member who may write, roots pinned through host_upkeep's `update_config`, a member's transfers their own, `GET
/overview`'s drive `GET /drive`'s (host_connects `drive_view.pion`); a zip is made apart in the temporary files and read
from its own `root`; a file or folder sent in a chat (`POST /drive/stage`) waits where uploads wait, named and placed
by host_sessions `upload_place` as an upload is, so a message takes it as it takes one; a folder a device shows is
watched (`GET /drive/watch`, drive/watch.ts) by host_connects' `DriveWatches` (`drive_watches.pion`, one thread for all,
a reactor over their descriptors): followed as events, a keepalive written so a stream gone is found and let go on its
`MemberNote::Gone`, or asked again and again by a device from before (`id`). Copies into the drive (drive/transfers.ts, grants.ts,
module.ts) are host_connects' `DriveService`: a grant signed with `<data>/drive-grant.key` in Node's form (`drive_grants.pion`,
so either engine checks the other's), other stations' `drive.walk`/`drive.part`/`drive.release` answered over
`PlaneInbox::serve` as the member the grant names would read, and the transfers run one at a time on a thread of their
own, kept in `<data>/drive-transfers/<id>.json` in Node's form and taken up after a restart (`drive_transfer_*.pion`),
another station's files read a part at a time; told to the asker's streams as `drive-transfers` by host_sessions' event
samples (`member_event_samples.pion`, the sessions actor woken as one changes). A removal goes to the machine's trash
(`drive_trash.pion`: Finder's, the freedesktop one with its `.trashinfo`), for good only when asked. Session attachment reads (`GET /sessions/:key/files`,
`GET /sessions/:key/parts` with `stillfail-total` and archived `workspace.tar.zst` fallback) and staged uploads
(`POST /uploads`, `POST /uploads/parts` with per-`id` serialization, `O_NOFOLLOW` `.part-<id>` assembly, overlap
idempotency, and optional `sha256` dedup) run on `host_sessions`' `WaitPool` (`member_files.pion`, `uploads.pion`),
while `host_mesh/src/member.pion` drains and discards trailing inbound bytes on early 413/floor rejections so
sequential senders never block on QUIC receive flow control.
Full-duplex member streams (`head.terminal`, `head.adb`) are classified on the first head line
and dispatched via `DuplexQueue[MemberDuplexOpen]`; Phone `op: "share"` hands private `AF_UNIX` `socketpair(2)`
endpoints directly from the authorized `host_devices` actor to reverse QUIC bi-streams (`ReverseBiOpener::open` on
`door.conn`, zero bare TCP listener), persists signed `adb_revokes` in SQLite (256/owner cap, surviving restart),
cuts in-flight tunnels immediately on revoke, and publishes `adb-grant`/`adb-revoke` events to `host_sessions` via
non-blocking `DeviceEventsQueue`. MCP calls that block (a grant's command, a station looked up, an answer another actor gives)
run on host_sessions' fixed pools (`WaitPool`), refused once full, never a thread a call.

host_sessions serves members' event streams (`member_events.pion`, the log in host_http's `event_log.pion`), including
local-admin `GET /admin-api/events` (via hijack) and `PUT /admin-api/threads/:id/title`, and keeps the
`<data>/run/events.json` handover in Node's format both ways: what it does not make (overviews, the chat list as told) is
handed on as it came. It runs the machine's CLI logins (`logins.pion`, the `login` tool and `login.call`/`login.told`
between stations), admin profile sign-ins (`profile_logins.pion`: `POST /admin-api/logins`, `DELETE /admin-api/logins/:id`,
`overview.logins`), and machine-login profiles (`host_upkeep::MachineLogins::overview_json`/`refresh_now`,
`POST /admin-api/profiles/machine`). Claude Code's, Antigravity CLI's and DeepSeek Harness's processes run under
`stillfail-runner`, kept warm between turns (`warm_agents.pion`: a turn on one whose session is open is prompted at
once, over `agent_io.pion`'s lines whether a runner or a child carries them); every other runtime's process is the
turn's. At a handover it leaves those runners running and takes up those it finds (`warm.pion` `left_runner`, checked
to run as the session would now: `runner_identity.pion` `runs_as`, by the 0600 `<id>.who` digest this host writes
beside a runner it starts, else, for a Node station's, the agent's environment and directory as the system says them:
Linux `/proc`, macOS the kernel's; a DeepSeek Harness process with no digest is not taken up idle, its model and level
told in its open and said nowhere else, its session opened again on the settings asked now; one told the station's
tools at another port is not taken up, hub.ts `toolsAt`; the digest carries the settings it was started for, `warm_signature`, so a process here and one taken
up are kept for the same settings alone), and adopts jobs
the store lists as running. A process still opening its session, its prompt not written, is ended at a handover, never
left: no next process could follow its turn. A turn followed on a process told the station's tools at a door that
moved since goes on to its end, its process not kept, and one that ended with no state goes on once in a process told
this door with the TOOLS_LOST words (`nudge.pion`, a `resume` turn), or with a nudge where its reply is in the thread. An Antigravity CLI process is handed over in Node's agent snapshot both
ways (`acp_warm.pion`: its session, the request its turn under way answers, its models, the station's tools it was
opened with): its model is set in the running process when another is asked (agy.ts `retune`), and its session opened
again on it when the station's tools are told elsewhere since. The station's listeners and
its launcher's channel are kept from every process it starts (`host_runtime::keep_from_children`): an agent that
inherited the agents' door kept its port taking connections no one answered once the station had handed over. A turn under way is handed over both ways, never
ended or given again: as it stops, the host lets its warm runners go and settles what their turns said (the input written
acknowledged) before the store and the sessions' transport close, ends every other turn under way, and writes
`<data>/run/handover.json` in Node's format (`handover_file.pion`): each session whose runner it leaves, with the turn
under way on it by its id and no agent (an Antigravity CLI one's agent snapshot), which Node takes up as a runner found
after a crash (hub.ts `adopt`), or as handed over. As it starts it
claims the newest snapshot (`handover.json`, or a claim a dead process left: station_sessions_host `discover_handover_os`),
follows each turn it names (or a running session's open one) on its runner to its end (`adopt_turn.pion`, ending one whose
runner is gone, and every other turn the store says was under way, as cut off, after it ended the runners of every
runtime it keeps no process of), and only then lets the
file go; a corrupt or oversized one is set aside as Node sets it aside. What is left of a wait a session's last turn
ended in goes in its snapshot (`waitingMs`, `waitingSeconds`) both ways, and `waiting_timers.pion` arms monotonic
waiting-turn timers (including `watch: true`, defaulting to 60 s; when due, re-arming while `has_session_active_watch`
is true unless `wait_watch` is explicitly false, else firing once with `waitOver` or `GO_ON_AFTER_OVERLOADED`; keeping
due timers across `rooms.held` until `Release(key)`, preserving them across `Evict`, persisting `stopWait` on stop/downgrade,
and restoring both snapshot entries and any uncovered SQLite waits on startup with elapsed waits clamped to 0 ms). A runner's output is acknowledged only once whole lines of it were taken in (`RunnerSocket::consumed`), so the
next process reads on from a line's start.

A member's reads (mesh/served.ts `SERVED_ROUTES`: chats, sessions, threads, jobs) are the reader's own readops
(`member_reads.pion`: reader_serve `route_read`, reader_data `answer_in_result`) on the sessions actor's connection in one
read snapshot, a read refused for an index still to be made asked again once its builder made it (`bring_on`); the
indexes those reads go by are installed as the store opens, as store.ts installs them (station_store `read_indexes.pion`),
or by the first read after where another writer held the store then.
A session, thread or job the member does not see (another workspace's, one handed away, another station's task of
another workspace) is none for them before anything is read, written or answered from a kept key (`unseen`, seen.ts
`elsewhere`); a write to a chat handed to a station of their workspace is told where it went (409 `moved`, `went`). `GET /status` says what of this host's own parts there is in the member's workspace (`edge`),
never a part it does not have. Every member's write with an `idempotency-key` is answered once (host_mesh
`member_once.pion`, api/admin.ts `once`), after what it asks was checked theirs (`member_refused`: `readOnly`,
`elsewhere`): the door's own routes by the door, the sessions actor's by its `OnceBook`, settled by its own answer
however late on whatever thread, a retry meanwhile waiting for it, ten minutes by the wall clock; every answer says so
(`stillfail-idempotent`, with `stillfail-build`: a core keeps the mark for the whole station). Its messages go to the
next process in Node's kept-sends file in `<data>/run` both ways. A lost station's chats staged in `<data>/restore/` are taken back by the copy's
restore builder before any actor opens the store (host_main `take_back.pion`, main.ts `beforeStore`).

The machine's own Claude Code, Codex and Antigravity CLI sessions (`machine_sessions.pion`, `agy_machine.pion`:
usage.ts `GET /machine-sessions`, `/machine-sessions/:runtime/:id`, hub.ts `POST /machine-sessions`) are read from the
station's `HOME` by the reader's readops on the wait pool, never the sessions actor. Going on with one keeps the
member's ask on the actor (`MachineDoor`): the pool finds it and looks at its folder, the actor chooses its profile
(unarchiving an already-continued archived chat in the viewer's workspace via `show_again`), the pool copies its
transcript (for Codex, every rollout of its thread, rejecting traversal and cleaning `.jsonl.part` on error; for
Antigravity, in-process SQLite `VACUUM INTO` snapshot + JSONL export + exclusive hard-link publish under
`.machine-import.lock`) and counts it, and the actor makes its chat with the coded `station.session.continued` /
`station.session.imported` notice (`tests/e2e/machine-sessions.test.ts`).

Members' settings (`member_settings.pion`: api/routes/workspace-settings.ts, progress.ts, network.ts, agent-env.ts,
context.ts, diagnostics.ts, search.ts, tools.ts) are kept where Node keeps them: the store's `workspace_settings` and
`progress_prefs`, config.json through `update_config`, each change told as events.ts tells it. A congestion controller
saved is set on the bound endpoint (`PlaneInbox::network_changed`, `iroh.setCongestion`, the front's `setCongestion`);
the cloud origin is switched by the plane, which owns cloud.json (`PlaneInbox::switch_origin`, on the wait pool). The
agents' variables (`agent_env.pion`, config.json `agentEnv`) go to every runtime the host launches; a change ends each
idle warm runner and makes a busy one start again before its next turn (`every_changed`, hub.ts `everyChanged`). Marks
on chats and sessions (`member_chat_marks.pion`, marks.ts: kept, dismissed, named by hand, widget states) are written
straight to the store; a read-only member may still mark their own (`own_mark`, admin.ts `OWN_MARKS`).

A member's archive and show-again (`member_unarchive.pion`: `POST|DELETE /threads/:id/archive`, `DELETE
/sessions/:key/archive`, lifecycle.ts `archiveBy`, `archiveChat`) write the store on the sessions actor at once and bring
the files back on a thread of the actor's scope once it holds the session's room (host_upkeep `unarchive.pion`, `unarchive_session.pion`:
archive.ts `restoreWorkspace`, `restoreFile`, `unlockWorktrees` under the room's `archive.lock`, the current runtime
session's transcripts found by the locator); a turn of a session whose room is still cold waits for that restore
(`files_wait` in `deliver_pending`, hub.ts `restoreArchive`), and one whose restore failed fails once with why. A chat's
title made anew and a selection's intent (`member_infer.pion`, `infer_job.pion`, `infer_run.pion`: regenerate-title.ts,
selection-intent.ts) ask a model on the wait pool, text-only, on a process or Codex app-server of their own (`run_child`
reporting to mailboxes of the helper's own, never the sessions actor's) or a keyed profile's chat completions; a title is
kept by the sessions actor only while no person named the chat and no later request asked for one meanwhile.

What a member asks of a session's run (`session_actions.pion`, api/routes/hub.ts) goes as Node's actor takes it. A stop
lets go of its wait and of what it had yet to take; a turn under way is asked to end (Claude Code an `interrupt` control
request, its process ended after `STOP_GRACE_MS`; other runtimes their process) and ends `aborted`, never failed, its
chat told `station.notice.stopped` (`owner.stopping`). A retry's notice is let go (`cancel-retry`), a limit's failure
moved to another account of its runtime (`reassign`, `select_profile`, a `resume` turn told GO_ON_AFTER_SPENT), an idle
process ended (`evict`), a session's ended jobs taken off its record (`DELETE /sessions/:key/jobs`, `JobManager::forget`).
Turns a restart cut off (`adopt_turn.pion` `end_cut_off`) wait in `owner.interrupted`, said in the overview
(`interrupted`) to their workspace's members, until one is taken up again (RESUME_AFTER_RESTART) or let be. A session
waking from its own waits without posting is reminded as its starter asked (`silent_progress.pion`, store.ts
`progressOf`). A conversation's own chat is made once and other sessions brought into a chat of the pages
(`member_threads.pion`, lifecycle.ts `ensureConversationChat`, `addToThread`); `POST /dev/inject` is a development
station's alone (STILLFAIL_DEV=1), for its managers. A session's process is started ahead of a message (`warm`: a
`warm_only` turn on its runner, waiting for its first) and its context cleared (`clear`, `session_context.pion`: its
conversation kept as one it ran in and none now); the next conversation that starts with none is told so (actor.ts
`wasCleared`: instructions.ts `cleared`, or `afresh` where cleared to go on afresh, and `longChat`).

The overview is one for the station's own door and a member's (`overview_admin.pion`, `profiles_view.pion`: Node's
`profilesView` shape, which the core's `Overview` shape checks). A member's is of their workspace alone
(`overview_scope.pion`: its connects, chats counted and at work, the mesh's name; the copies that serve it and, of the
stations a share names, this one and those of their workspace, a home member's too), told to each member stream's
device whenever it changes for them, and whole to a stream that comes back (`first_told`). Members' profile routes
(`profiles_member.pion`: `GET /overview`, `POST /profiles/claude-token`, `/profiles/:id/login-token`, `/check`,
`/quota`, `/reset-quota`, `/share`) keep what comes of them on the sessions actor, the store's one writer; what blocks (Anthropic asked
of a token, `claude auth status`, a `claude setup-token` login's one-turn `claude -p` probe, multi-runtime `CheckAny`/`QuotaAny` probes in `profile_check.pion`/`profile_quota.pion`/`profile_quota_agy_kiro.pion`, a copy's host asked
`share.status`) runs on the wait pool (`profile_jobs.pion`, `claude_token.pion`) and names the member it answers by a
token alone. A token login's allowance follows accounts/index.ts (`TokenQuotas`: probed at once when none was told of
this login, by hand a minute after the last, else hourly and not while a turn tells it, asked every five minutes while a
stream follows the station, one kept from before the run taken for the login now); a check or probe begun before
another, or of the login before, is dropped by its ticket and the login's generation, never kept over the newer; one
used up or usable again raises its share's version (host_upkeep `share_status.pion`) so every copy asks its host again
at once.

Cue's CMFT v2 over a Comma connect's `/v1/connect` socket (station/src/comma/cmft.ts) is host_sessions' `cmft_*.pion`,
advertised (`cmft_v2`, `session_scoped_mcp`) where the connect is in scope: `cmft.dispatch` makes or converges a
session `channel:c:<connect>:<thread>` on the connect's bind (a Worker's `workerBind`) under Cue's overrides, its
target's fingerprint kept in `meta_json` as Node writes it, and puts Cue's message in with what Cue said of the session
(`cloud_channel_sessions`, `cloud_channel_inbound`, by its id once) in one write. An `mcp_only` session is host-isolated
(its owner's instructions alone, none of the host's chat tools). Its own MCP servers, only on the connect's origin, are
spoken to over Streamable HTTP on the connect pool (`cmft_mcp.pion`: a legacy SSE server is refused with the reason),
its turn held until they answer or five seconds pass, each call carrying the turn's `source_message_ids`. Its turn's
`cmft.draft` and `cmft.usage` go over the connect's socket (host_connects `comma_notices.pion`: a usage report the
socket could not take is kept, 256 at most, and sent again first).

Comma's copy of the workspace (station/src/comma/stats.ts, peer.ts) is host_sessions' index keeper
(`comma_indexes.pion`, its own thread): the Stats and Task indexes in `<data>/comma-indexes/<sha256 of the workspace>.db`
with Node's tables, meta keys and prune trigger (`comma_index_db.pion`, so a hand-over between the engines keeps Comma's
epoch), built on a thread of a build's own from this station's `outflowUsage`/`outflowChats` and each roster station's
`outflow.read` (refused whole when the roster is not current, as Node's), rows made field by field in Node's order
(`comma_index_rows.pion`); it answers other stations' `outflow.read` of usage and chats off the sessions actor and tells
them `comma.changed` with this station's reads (`comma_activity.pion`, `OwnerActivity`). host_connects' Comma worker
pages both indexes to Comma (`comma_index_io.pion`) through `CommaBridge.index_in`; with no keeper running none is sent.
A Task Comma asks a connect to run on another station of its workspace (`task.invite` `start.station`,
station/src/comma/relayed.ts) is asked there as `comma.task` (host_connects `comma_relay_io.pion`, `CommaRpcKind::Relay`
answered by host_sessions `comma_relay.pion` off the worker), its place kept in comma-tasks.json in Node's shape
(`targetStation`; there `relayStation` and `workspace`, the connect known as `<connect>@<station>`); what that station's
sessions ask of Comma goes to `CommaBridge.relayed_out` and back as `comma.task_back`, answered on the connect's station
only for a Task that runs on the asking station (`CommaOutboundCmd::Ask`).

Chats shared with other workspaces (station/src/xshare/index.ts, api/routes/xshare.ts) are host_sessions' `XShares`
(`xshare*.pion`, a thread of its own and one more reading and writing for other workspaces' stations): it keeps
`<data>/xshare/state.json` in Node's format (its seven tables in the order written, read once the run lock is this
process's), writes `chat_shares` through station_store `chat_shares.pion` on a connection of its own (the views of a
share's chats told through the sessions actor, `Request::SharesChanged`), serves `xshare.trusts` to the workspace's own
stations and `xshare.list`/`roster`/`changed` and `session.read`/`file`/`put`/`message` to other workspaces' (host_mesh
`outside.pion`) for what is shared with the workspace they name (`as`) or under a reply grant, and answers what it asks
by token, never waiting on another station (`xshare_reconcile.pion`: a round at a time, its trust asks fanned out to the
workspace's stations). The members' `PUT /sessions/:key/xshare` and `PUT /xshare/hosts` go to it on the wait pool, the
station's own door's `/admin-api/…` as `Handler::LaterText`; the agents' chat_list, chat_read and session_send reach
another workspace's chat through it (`XshareHandle::send_to`, `borrowed`, which never waits on the actor).

Profiles shared between stations are host_upkeep's share actor (`share*.pion`, its own thread): it serves `share.*`
over `PlaneInbox::serve`, tells borrowers on the plane's roster watch, keeps `<data>/share/state.json` and the borrowed
copies in `config.json` in Node's format, and lends a subscription's login for each process a borrower starts
(host_sessions `borrow.pion`: a turn on a copy waits for its lend; a Codex login is renewed first by the app-server
running on it here, an Antigravity CLI sign-in by `agy models` on the share actor's renewer thread (`share_agy.pion`),
a borrowed Copilot subscription leases an expiring API credential via `share.copilotLease` offloaded to `CopilotExchanger` (`share_copilot.pion`) and streams through the hijacked `/copilot-api/:key/:profile/*` door (`host_main/src/copilot_door.pion` + `hn_http_stream_to_fd`),
a lend waiting 10 s at most). Cross-station account concurrency limits coordinate over `share.slotClaim`, `share.slotRelease`, `share.slotRenew`, and `share.slots` (`share_slots.pion`, combining host local active sessions with remote peer slots and waking `host_sessions` on slot release); `share.quotaReset` lives in `share_quota_reset.pion`. A share is lent only in the workspace its request was admitted in (a lend no session names, an allowance's reset: the first workspace, the home one first, that the copy serves and its host is in).
Team skills are shared there too (`share_skills.pion` the host's half, `share_skill_copies.pion` a copy's): config.json `sharedSkills` told to the home workspace's stations, copied into `<data>/share/<id>/skill` and linked into the skills of the workspace it was had in, an edit there sent back on its version (`share.put`, an older one kept beside as `SKILL.conflict-<station>.md`), its files read, hashed and checked by the memory program's rules (`share_skill_files.pion` over `memory::skill_hash`/`skill_given`); `POST /skills/:name/share` (member door and `/admin-api`) is the share actor's. Edits are followed by host_connects' `follow_shared_skills` (its own thread, one watch per directory as `skill_watch_dirs` says, told through `ShareHandle.skill_watch`), never by looking on a timer.
A Claude login an allowance's reset or read uses is renewed as oauth.ts renews it (host_sessions `claude_oauth.pion`: under Claude Code's locks, the machine's in the Keychain on macOS, saved where it was); a Codex reset's app-server runs on the station's environment less `codex_scrubbed`, its profile's over it (`codex_reset_launch`).
It writes credentials 0600 through `upkeep_write_private`. Every writer of `config.json` in this process goes through
host_upkeep's `update_config`, one at a time.

The vault's member routes (host_vault `member_routes.pion`): its plain items (`plain_routes.pion`: `GET /vault/plain`,
`/vault/plain/item`, `PUT /vault/plain`, `/vault/plain/lasts`, a locked vault taking deletions alone), `POST /vault/browses`
(an owner device's signed answer kept in `vault_cross_listings`, `browse.pion`), `GET /vault/cross-uses`, `GET /vault/uses`
and `PUT /vault/joins/dismiss`. A use asked by an agent (`secret_use`, `secret_save`, `secret_reask`) posts its card in the
asking chat as it is asked (host_sessions `vault_cards.pion`), and a person's decision is told to that session before the
answer goes (`told.pion` `VaultDoor::decided`, `Request::Notified`): never an answer that says a card was posted when none was.

Managed MCP servers (station/src/tools/managed-mcp*.ts) are host_upkeep's `ManagedMcp` actor (`managed_mcp*.pion`,
`mcp_client.pion`: stdio and streamable HTTP; a legacy `type: "sse"` server is refused by name), restarted with a backoff
and given up after five short crashes, served to the workspace's stations as `mcp.list`/`mcp.call` and listed and called
from theirs (`<6 hex of the station>_<server>`); members' `GET/PUT /mcp-servers`, `POST /mcp-servers/reload` and
`/mcp-servers/:name/reload` and the `mcp_servers` tool are host_sessions' `managed_mcp_door.pion`, a call or list that
waits on a server run on the wait pool (`McpListJob`, `McpCallJob`).

The agents' memory (share/memory.ts) is host_upkeep's memory thread (`memory_*.pion`): `memory.get`, `memory.blobs` and
`memory.put` served and asked one exchange at a time, the reader's `--builder memory` doing the reads, hashes and merges,
a narrow inotify/kqueue watch on what `memoryFollowed` names (`memory_watch.pion`, `host_upkeep/native/memory_watch.c`, none on
Windows), a person's edit from a page (`PUT /memory`, host_sessions `member_memory.pion` on the wait pool) and the parts'
door's `memory.level`, `memory.kept` and the peer `memory.get` (host_main `admin_memory_skills.pion`) answered on that thread.

What of this machine the station uses (station/src/resources/watch.ts) is host_upkeep's process watch
(`process_watch*.pion`, its own thread): looked at only while a page asks, each process put to a chat, the agents or
the station; `GET /parts/route/resources` waits on it through `Handler::Later`. A member's `POST
/resources/processes/:pid/end` (usage.ts `resourceRoutes`) is checked against `resourceChats` for them on the sessions
actor, then ended on the watch's thread (`ProcessWatchHandle::end`: SIGTERM to a chat's process, never an agent's
runner, SIGKILL `KILL_AFTER_MS` later where the same is still there).

Members' routes Node serves through its parts (host_sessions `member_ops.pion`): `GET /usage/calls/:session` and `GET
/usage/workload` read on the sessions actor's connection (`answer_read`, their cursors checked as usage.ts
`cursorInteger`, with `host_workload.pion` sampling whole-machine CPU/memory beats in `run_host_load` and flushing into
`host_15m` before workload reads and on shutdown); `PUT /auto-chats` and `PUT /runtimes` kept in config.json through
`update_config`, the share actor told at once (`ShareHandle::config_changed`) and a turned-off runtime refused where a
profile is picked (`select_profile`, sessions/accounts.ts `runOn`); `POST /mode` writes `rig_pending` through the plane,
the one writer of cloud.json (`PlaneInbox::persist_rig_pending`); `PUT /automatic-decisions`, `/automatic-decisions/policy`,
`POST /automatic-decisions/review`, and `/automatic-decisions/refresh` (`decisions_engine.pion`, `decisions_member.pion`:
`jev` and `chat_logprobs` discovery/review off-thread on the wait pool, persisted in `config.json`, `archive_policy`,
`decision_checks`, `archive_verdicts`, and `archive_suggestions`, reflected in `overview.automaticDecisions`); and on
Windows `PUT /elevation` (`host_upkeep/src/elevation.pion`, `overview.elevation`: UAC prompt, `elevation-apply.ps1` /
`elevation-restart.ps1`, `<data>/run/elevation.json`, `windows.json`). `GET /link-preview` (`link_preview.pion`,
`link_page.pion`, `link_fetch.pion`) runs on the wait pool: a name resolved once (host_native `lookup_all`), every
address checked public, the connection made to those addresses over the host's own shell sockets (never a proxy, never
the shell's `fetch`, whose entry race would dial the name again), each redirect checked again, `identity` asked and any
other coding not read; `gh api` through host_upkeep `run_output`, a big picture boxed by the shell's `image.thumb`.

This station's copies (station/src/replica/copies.ts, peers.ts, places.ts) are host_upkeep's copies actor
(`copies*.pion`). Nothing waits on it: what others tell it (the sessions program's changes, what the sessions actor
wrote by its connection's `total_changes()`, a chat changed in place or deleted with its threads, a station's
`replica.hello`) is kept under a lock and wakes it once. One thread hands that to the export (`builders_replica`'s
`replica-export`, the main package's process: `ExportAsk`; given up two seconds after the station stops) a second
after, then brings each workspace's copy to the stations `backup.stations` names, or else the ones it falls to by
rendezvous (`ranked`, the next standing in while one does not answer), one level of a station at a time, each file it
sends opened as Node's sender opens it (its directory as it really is, the file without following a link, its hash
checked: what may go the export alone says, path_guard.pion `export_attachment_allowed`); each is
`replica.hello`'d as this station starts and as rosters change, and brought level again when it says it is up. A second
thread alone answers `replica.*` and writes `<data>/replicas` (`copies_serve.pion`, `copies_place.pion`: Node's
`FolderPlace` layout through descriptors opened from the root without following a link, a head only over batches and
chunks there and never older, files by hash, a fold only by the station a copy is of, a corrupt head or manifest keeping
every batch and file, no copy taken while the disk is low). A separate worker sends this station's own copies to
`backup.s3` with SigV4 and SFB1. It lists each target on startup and after a failed request, then sends missing objects.
It publishes a chat head before sending transcripts. Changes to `config.json` wake the worker and cancel any old request.
The backup settings read shows target progress without credentials; members change them (`PUT /copies/settings`,
written to config.json's `backup` in Node's form through `update_config`), try an S3 target (`POST /copies/s3/test`) and
read the backup history (`GET /copies/history`: `<data>/replica/history.json` in Node's form, written by both threads
and the S3 worker, `copies_history.pion`) on host_sessions' wait pool (`member_copies.pion`). One chat of a copy kept here is read for another
station's handoff (`replica.chat`, `copies_chat.pion`: `--builder replica-chat` in a process of its own, one at a time,
three waiting at most, one asked again meanwhile sharing its reading, the last four kept), and for this station's own
(`POST /copies/handoff`, host_sessions `member_handoff.pion`: refused while that station answers `replica.hello`, the
newest copy read first among the keepers, the chat opened on the sessions actor as the member's with the handoff prompt,
its key made of the client's so a retry finds it). A lost station's copy is brought from a station that keeps it into
`<data>/restore/` (`POST /copies/restore`, `copies_restore.pion`, only into a station with no chat of its own), and the
station asks the launcher to start it again (`CopiesHandle.restarts`) for `take_back.pion` to put it in; from an S3
target (`s3:<id>`) each object is read and opened as the S3 worker sealed it. Copies are not handed over between keepers here yet.

Moving chats between stations (station/src/move/, station/src/replica/handover.ts) is host_sessions' mover
(`move.pion`, three threads: the front pages `GET /move` and checks `POST /move`, `/move/back` and `/move/stop` (station_move
`stop`, `move_stop.pion`: nothing further of the turn starts, the chat under way finishes); one turn at a time;
the peers' `handover.*`, `move.*`, `session.message` over `PlaneInbox::serve`) on host_upkeep's
`handover_*.pion`: Node's request names and shapes (no packs; `move.back` is a told step both ways, `move_told.pion`:
answered `under` at once, its end told by `move.told`, since a Node station answers a request in 30 s at most and its
show of the chat waits on that turn). A chat moved `withNeeds` is checked as this workspace's first, then has the login
it runs on lent for that workspace where it goes, never moved (`move_lend.pion` both sides, the share actor's
`share_move.pion`: `share.borrow`), one login to one station at a time; kept in `<data>/move/accounts-lent.log` in Node's
`LentLog` format as the one record of it (a begun lend noted first, put right at start), and taken back only once its
last chat is home by any way and `move.uses` there says none runs on it, looked at again as stations are settled with
and on `move.unused`. A chat moved without what it needs whose login the other station lacks is refused in Node's
words (`needsFirst`) unless asked to go ahead (`arriveStopped`, `move_arrive.pion` both sides): it goes saying what it
waits for (`stoppedFor`), and the station taking it holds it (`<data>/move/stopped.log` in Node's `KeptLog` format, reading legacy `stopped.json`, held again as it starts)
till `move.arrived` says that login came, which a whole move tells as it moves each login's host. Logins are known across stations by one rule for plan and hand-over (`accounts_of.pion`, Node's
`accountOf`). A chat is held through the sessions
actor's lease (`Request::Hold`) and never runs while `handed_over` names it. The receiver admits only the station and
workspace the mesh authenticated, rows of its own sessions and their threads, and keeps what it put in with each
page's rows (`handover_in`), so a drop after a restart takes all of it out; shown (kept first), it keeps only what maps
the pages that may still come, however late, and lets that go once its chat is gone from here or begun again here, as
`recycled`, never `done`, which only its sender says (`handover_recycle.pion`): a Node sender never does. Files go by builders_replica's carry in
process, twice as Node's go: a first pass while the chat works, a file that changed or went meanwhile left for the second, held one
(`handover_out.pion`, the second gathering over the first's lists); each file a piece at a time both ways, whatever its size
(host_mesh `peer_stream.pion`), written only for a hand-over begun here and still taking files (the mover's `SpoolGate`)
into `<data>/replica/handover/spool`, beside where it is put by a rename once its hash, taken as it came, is its name; one
that changed refused (`changed:`) without dropping the hand-over, one this station's disk failed dropping it. The mover keeps `<data>/move/turn.json` (the turn under way) and `<data>/move/last.json` (each workspace's last) in
Node's format (`move_last.pion`); words come from the config's language and the plane's brand where they are said (`Words`), never
station_ops' process-wide cells, which other threads cannot read.

A whole station's move (`all`, `move_station.pion`) first stops the workspace's connects taking what their platforms
say (each worker ended, what it took in the store: the sessions actor says so), then takes its plan: a chat of a
platform's thread among its chats (archived ones too), or a thread its connects' move would route elsewhere, refuses the
whole move before anything goes, since this host hands none of its own connects'
messages on to another station's chat (it takes another station's: below). Else it hands every chat (their
logins lent first), then moves the hosts of the logins of one plan (`whole_accounts`, the move page's and the retire
preview's too: those its chats run on, its connects are bound to, its service accounts; the share actor's
`share_take.pion`: `share.take` with every sign-in file of the login, refused whole for one it does not know; each move
kept in `<data>/move/hosts-moving.json` till all of it is done and asked again the same; a share the move made kept in
`<data>/move/accounts-shared.json` and undone as it comes home, unless a person opened it further), then its connects,
each bound to its login as the station it goes to names it (`<data>/move/accounts-mapped.json`, kept till the move is
done; a copy of a login that station hosts, as it says by `move.accounts`) (host_upkeep `connects_move.pion`: `connect.take` with `drained`, sent only for one as it was stopped, the only
kind this host takes; `connect.holds` by workspace and secret, `verified` only for the hand-over it took (`transferId`,
kept with the connect as `movedIn`), a bare word of a station from before never taken as holding it; the entry one
`epoch` on each move; a Feishu connect's part of `<data>/feishu-threads.json` (`feishu_threads_slice.pion`, the file's one
lock) sent as `feishuThreads`, written there before its entry (its login checked first) and let go here only once the
taker says `feishuThreadsTaken`, or its `connect.holds` proves the hand-over and says `feishuThreads` (only where the
entry kept `movedInFeishuThreads` with the hand-over it came by: one a host of before took says not, and the one copy
stays here), an unreadable file on
either side refusing the move, never written over; the move kept in `<data>/replica/connects-moving/` until either answer settles it, settled before
it is asked again, the connect taking nothing here meanwhile), and runs its
connects again as config.json says (one gone let go from the registry too). The workspace's connect directory (Node's
`connects-directory.json`, host_upkeep `connect_directory.pion`: claims ordered by `epoch` then `claimHash`, Node's
vectors, each add, edit, delete, move, take and takeover one term past every one seen) is kept by the mover
(`connect_claims.pion`): brought in line with config.json as stations are settled with, exchanged as `connect.directory`
before the actor starts its connects (`fence`, 2.5 s at most, none answering lets it start; on a thread of its own,
the actor serving meanwhile and starting them on `ConnectsFenced`, at once where config.json names no connect, whose
station fences all the same to have the workspace's directory: `tests/e2e/connect-directory.test.ts`) and with a station heard
from that was not told its latest, `connect.claim` told on every change; a claim that takes a connect of this
station's yields it (config.json, its threads and move let go, `remote-connects.json` pointing its chats at the holder),
never while a move of it to that very holder settles it; nothing is taken because a station went quiet. Only full
stations take part (the roster's `mode: "tasks"` or `rig` ones neither told nor heard, a claim one holds dropped); a
station pushes only claims it holds (the taker of a move tells it), directories and a takeover's threads go a page at a
time by cursor (`directory_page`, `threads_owned_answer` of the workspace asked alone), told whole only once every page
went both ways. Full stations trust each other here as for `connect.take`, `share.*` and `move.*`: no claim is signed
and the cloud neither issues nor arbitrates one; task-only stations and rigs are what is kept out. Every connect here
whose claim lost to the directory's is let go at each merge (`directory_yields`), so one cut short is done with the same
claim next time; a merge or let-go that fails fails the exchange (`exchange_directory` false) and keeps the move, and
`settle_connect_moves` lets go, never resumes, one the directory says another holds; a station heard from is asked once a
directory version (`tried:`), never at each request; one whose exchange failed is asked again on the turns' thread
with a backoff (`retry:`, `retries_due`), and one never told as the rosters change (`rosters_changed`); one exchange with a station at a time, and none
asked beside one whose answer is still coming (`ask_directory`), so they never take the ordinary exchanges a move's
`move.open` needs. Only an
owner's or admin's `POST /connects/takeover` (its holder asked `connect.holds` first, 2 s; another bot's credentials
only with `confirmRotate`; refused where the directory changed meanwhile; its entry written before its claim) takes a
down station's connect here under its own id, then routes the threads the stations
that answer `connect.threadsOwned` run chats of; `POST /connects/drain` moves every connect of the workspace here to one
station as a whole move moves them. A connect whose move is kept is neither edited nor deleted (409). It takes no connect that is not routed
(Comma, single-session) nor one whose threads are routed to chats on other stations. `POST /retire` stays refused
(replica/module.ts `RETIRE_STARTS`), `DELETE /retire` answers that nothing retires here and `POST /retire/again` that
nothing is to try again, as does station_retire (`retire_tool.pion`, hidden from tools/list); of the peers' `retire.*` (`retire_asked.pion`) only `retire.ask`'s `preview`,
`status` and `cancel` and `retire.room` are answered, every step of a retirement refused in station_retire's words for one
switched off. What a move carries besides chats and logins, as the station taking it answers, is host_sessions'
`MoveItems` (`move_items.pion`, its own threads and sink): `move.repo.*` (host_upkeep `move_repos.pion`: a clone in
`<data>/repos` answered at once and its end told by `move.repo.made`, a bundle's bytes spooled, its fetch and a clone's
removal told steps; `<data>/move/repos.json`), `move.setting.put`/`.back` (`move_settings.pion`, `<data>/move/settings.json`),
`move.job.start`/`.stop` (asked of the sessions actor) and `move.sizes` (`move_sizes.pion`); `handover.still` and
`handover.usage` beside the hand-over a chat takes (`handover_asked.pion`). Each profile home's transcript directories (every runtime it runs) are links to
`<data>/transcripts/<runtime>` (`agent_transcripts.pion`: as the station starts and as the share actor makes a home), so
a hand-over carries every transcript of a chat whichever home wrote it; a file there of its own bytes is kept aside,
never taken for another.

An ACP turn (Antigravity CLI, Devin, Hermes Agent, Kiro, Grok Build: `acp.pion`, each runtime's own ways in
`acp_runtimes.pion` as acp.ts's driver hooks) keeps the station's transcript of its session, but Grok Build's, which
keeps its own (`kept.pion`, acp.ts `KeptTranscript`: `<home>/<runtime>/sessions/<id>.jsonl`, written where that
directory links, never through a link at the file, 0600 in a 0700 directory), its lines said by parse_acp's `Session`
but the opening, the usage and an end by the process going away; a session is loaded again only where the station keeps
it (and Antigravity CLI its conversation, Grok Build its directory), and goes on in a new one when the load is refused.
Antigravity CLI's model catalog is checked before the session id is kept anywhere. The station gives each hosted chat
its workspace's instructions and memory at launch, with the deployment file named by
`STILLFAIL_SITE_INSTRUCTIONS` read at startup and any saved preset added after the station's instructions.
A chat continued from a terminal keeps its original prompt until its context is cleared. A host-isolated Comma session
gets only its isolated instructions and the owner's instructions. Claude Code gets the
instructions in a private file and the station's tool restrictions with them. Its `init` or `result` frame confirms
the runtime ID for the next cold launch. Devin and Kiro get rules written for the session, Hermes Agent gets the rules
with each prompt, and Grok Build gets them as `_meta.rules`. Kiro on macOS runs in the `HOME` its launch names,
prepared as the full Pion station prepares it (station_drivers `kiro_mac_home.pion`). Only an Antigravity CLI turn follows a
background state directory, whatever another runtime's environment says. A turn that ends without a state
(any runtime) is closed as completed and followed by a `nudge` turn of its own with the NUDGE words (`nudge.pion`,
sessions_actors `maxNudges`), the session running between them; past the last its first result is forwarded.

Sessions drives the SessionsApp's `#remote` and `#jobs` programs (station_task,
station_file, `bring_back`; station_task's `run` is the tool's prepare then start, tools/remote.ts, as
`station_tools::run_station_task`) through station_sessions_host's hosts; their asks are answered in
host_sessions over host_mesh (and in-process for `self`/local `sandbox:*` targets) and the station's `JobManager`
records. A `sync.put`'s packed pieces are spooled by host_mesh as they come (PACKED at most) and given to the program as
`landed`; pieces landed or packed here go in `<data>/run/landing/<pid>` (0700, what dead processes left removed as it starts). Configured l4es sandboxes (`sandbox.pion`) appear in `station_list` (`host_mesh/src/directory.pion`, with
`here.version`) and run through the host's own sandbox bridge (`sandbox_bridge.pion`, invoked as
`<exe> <...>/sandbox-bridge.mjs host '<json>'`). Peer admission in `host_mesh` follows `peers_current` (allowing
offline `cloud.json` static peers when the control plane is unreachable).

What the station tells an agent apart from its chat (a job's end, restart or `stillfail-job notify` words, its
workspace over its limit, another station's chat's state) is a station notice in the sessions actor's `InboxNotices`,
never an entry people read: the local `JobManager`'s `on_notify` and the patrol thread's `Request::StationNotice` reach
it as `Remoting::notify` does. `stillfail-job screen` (`POST /jobs/screen`) is the #jobs program's one screen queue
(`JobsHost::screen_asked`), its held claims kept in `<data>/jobs/screen.json` in Node's format and taken up as the
station starts (`screen_claims.pion`). A session_send's files are copied on the wait pool (`letter_files.pion`) and
its letter kept by the actor (`Request::LetterFiled`); feedback_send/feedback_reply post signed to the cloud there too
(`feedback.pion`, declared only on a stable still.fail station). Each member's Git commit identity is Node's
`<data>/git-identities.json` (v2), given each process and job as GIT_CONFIG_* (`git_identities.pion`, a warm runner's
signature carrying it); a draft's files on the board are `<data>/board-files` shared with Node (`board_files.pion`,
looked at and carried on the wait pool, the drafts kept by the actor); chat_configure's `for` says the change in the led
chat, coded, and tells a leader on another station to let it go (`lead_notice.pion`);
the station's own door reads a chat's files as a member's does (`session_files_local.pion` over `member_files.pion`).
`tests/e2e/member-workspaces.test.ts` checks these and each workspace's routes on the real host.

A workspace's projects are its agent home's PROJECTS.jsonl in Node's lines byte for byte (`projects_jsonl.pion`,
`projects_info.pion`: info.ts's watermarks, deletions and decision ids; each write made on what it read and read again
when the file changed meanwhile, a private file kept 0600): `GET/PUT /projects/info`, a person's
`PUT /threads/:id/classification` (locked against agents, its project registered), `POST /threads/:id/proposals/:id/resolve`
(`proposals_resolve.pion`), `POST /projects/rename` and `POST /projects/merge` (`projects_rename*.pion`, peer
`thread.classify` rename fan-out), and the `project_manage` MCP tool (`project_manage.pion`, 6 actions) live in
`projects_routes.pion` and `host_sessions`; each person's default project per preset is the store's `preset_projects`
with its rename watermarks (`preset_projects.pion`, preset-records.ts and preset-projects.ts); presets and background
git clones (`POST /presets/clone`, `DELETE /presets/clones/:id`) are `presets*.pion`, `preset_records.pion`, and
`preset_clones.pion`, chat_configure's `preset` taken from it. `tests/e2e/projects-members.test.ts` checks them on the
real host.

Rig device tunnels run over `host_mesh`'s multi-stream `stillfail/http/1` acceptor (`forward_plane.pion`, keeping the control connection accept loop alive and reclaiming single streams via `DuplexQueue` + `front_link` dual-FIN without closing the parent connection), authorized strictly by authenticated mesh peer station ID into `host_devices` (`rig_cloud.pion` + `rig_handlers.pion`). `host_devices` aligns 1:1 with Node `<data>/mesh/cloud.json` (`rig` + `joined[].rig`) and `<data>/rig/grants.json` (Ed25519-signed devices defaulting to `open: false`, signed `settings`/`deviceSettings`, `scopedGrants`/`scopedRevoked`), partitions rigs strictly by `(workspace, station)`, keeps `probe: true` zero-dial without renewing `last-used`, and cuts active tunnels immediately on `reload_rig_grants`, revocation, device detach/rebind, or workspace leave (`run_rig_cloud_sync_watcher` + `peer_duplex_check`).

The workspaces' mesh directory (mesh/scope-sync.ts, scope-directory.ts, relay-records.ts, announcements.ts) is
host_mesh's `MeshDirHandle` (`mesh_dir*.pion`, a thread of its own with its own connection to the store): each full
workspace a scope of the endpoint's mesh (`iroh.meshConfigure`/`meshRemove` asked of the plane, the front's
`meshScopes` told back), relay records and announcements checked by Ed25519 as Node checks them (`mesh_records.pion`)
and kept in the store's `mesh_*` tables (`mesh_store.pion`), each peer brought level by `meshRelays.exchange` then
`meshScopes.exchange` only as a roster or a record changes, `meshRelays.revoke` answered by the issuer alone. The
`relays` tool (host_sessions `relays_tool.pion`) changes the ways through the plane after reaching the relay
(`probe_relay`) and lists, enrolls and revokes mesh relays through the directory. Through a hub, station_list's
describes and a search ask every station at once (`fanout.ask`), and a serverless station sleeps as hub-sleep.ts says
(host_mesh `hub_fanout.pion`: idle when no turn, job, terminal or mailbox message runs, `StationBusy` said by
the sessions actor and the terminals' pump; let sleep, it stops as at any stop and never dials the hub again).
This station's side of `stillfail-rescue` (rescue/trust.ts, client.ts) is the plane's (host_mesh `rescue_plane.pion`,
`rescue_dial.pion`): its rescue's id bound by the station's key in `describe` (v2 with the rescue's direct addresses
while they hold), `<data>/rescue/trust.json` written a second after the roster or the ways change, the peers' bindings
kept in `<data>/rescue/peers.json` only as their own signature verifies them, and `station_rescue` (host_sessions
`rescue_tool.pion`, on the wait pool) calling a peer's rescue on a connection of its own, refused while that station
still answers `describe` unless forced with a reason; `upgrade_rescue` hands the rescue the signed feed and the build,
which it checks itself.

host_native compiles the station shell shim and SQLite shim once. Sessions
owns the completion queue but the plane's answers, which host_mesh's `run_shell_side` takes from the shell's side lane
on a thread of its own (the native stdin and system-event byte limits stay with the main queue). `actor_watch.pion` says in the log where the sessions actor stalled once it
has not gone round for 10 s outside a wait (on macOS with every thread's stack sampled into `<data>/run/`, the newest five kept), and
ends the process once the actor, told to stop, has not begun stopping in 8 s or is still stopping after 20 s, so the
station after it takes over at once instead of after the launcher's 30 s and a SIGKILL. Synchronous search users acquire the shared shell
for the same data directory and release it when their scan ends.

The connects' routes through the pages (api/routes/connects.ts `POST /connects`, `/connects/:id/session`, `/reconnect`,
`/slack-app`; slack.ts, feishu.ts, comma.ts, group.ts; connects/workspace.ts `POST /connects/:id/move`) are host_sessions'
`ConnectsDoor` (`connects_door.pion`), a member's and the station's own door's (`/admin-api/...`) alike: a connect of
another workspace none of the asker's, a read-only member refused by `member_refused`; what writes only the store (a
single-session connect's binding, the viewer's Slack identities) on the sessions actor, everything that asks Slack,
Feishu or another station on `connect_pool` (`connects_calls.pion`, `connects_feishu.pion`), which writes config.json
through `update_config` and hands the actor `Request::ConnectsDone` (the connects run again, a reconnect's worker
started anew, the overview told and put in the answer). A connect is added as `putConnect` adds it (`connect_put.pion`:
its run checked against the profiles, its owner, its stations a manager's, a joined workspace's its own, each kind's part,
none another station of its workspace runs already: `connect.list` asked and answered by fingerprint). Slack's app API
goes with the asker's own configuration tokens, rotated and kept in `slackConfigTokens` (`slack_apps.pion`); apps made
wait in `slackApps`; both and Feishu's scans are the overview's `slackApps`, `slackTeams`, `feishuRegistrations`, of the
viewer's own. A Feishu scan (`feishu_apps.pion`) is kept in Node's `<data>/feishu-registrations.json` (0600) from its
link to its connect, asked on by one registrar thread (`run_registrar`, Feishu's interval, resumed as the station starts)
and saved as its connect by itself where its context was given, once (`complete_registration`, under the registrations'
lock, shared with an older client's save). Slack's and Feishu's stand-ins are `STILLFAIL_SLACK_API` and
`STILLFAIL_FEISHU_API` (`tests/e2e/connects-routes.test.ts`). A chat relayed (api/routes/hub.ts `/threads/:id/relay`,
`/relay/people`; sessions/relay.ts) goes the same way (`relay.pion`, `relay_platforms.pion`): its places, people and
first message asked of Slack, Feishu or the group connect's worker (`GroupOutboundCmd::Places`, `People`, `OpenTopic`)
on the pool, the store read there through a connection of its own, what is kept (the thread, its agent joined,
`relayed_to`, the station's words both sides, the agent told) written by the actor (`keep_relay`). Its thread is kept
where that connect's messages find theirs (`slack:<team>`, `feishu:<tenant>`, `group:<connect>`; a Feishu reply's root
message), so replies there reach the agent. Not here yet: the agent's first post folded into the opening message
(`hub.openings`), and a Slack bot's own `channels:join` (the shell gives no headers, so no open channel is offered;
one asked to join by id is joined). Not here yet: an effort checked against what the profiles
report (accounts.ts `modelEfforts`) and a Slack 429's own `Retry-After` (the shell gives no headers: a second is waited).

A chat here of a thread of a connect another station runs (connects/remote.ts, workspace.ts `taken`) takes that
connect's events as that station hands them (`connect.event`, host_sessions `remote_connects.pion`: the connect known here
as `<id>@<origin>`, what its station said of it kept in `<data>/remote-connects.json` in Node's shape), and its
`chat_post` there goes back through that station (`connect.call` `post` in Node's arguments, on the wait pool); a file
with it is refused with the reason, never dropped.

For a workspace with a connector-capable Hub, an owner or admin can prepare, finish, or abort a move to the
Hub, or import a stopped Hub connector (`POST /connects/:id/hub/{prepare,finish,abort,import}`). Prepare pauses the
local socket before exporting credentials, routes, and the Feishu checkpoint. The admin client coordinates Hub
writes. An owner or admin that lost its transfer token can finish or abort a pending move with `{"resume":true}`
after the same Hub state checks. Overview summaries mark pending moves with `hubTransferPending: true`.
Stations check active connector fingerprints, serve Hub mailbox events, and use `connect.route` CAS after
the destination takes a moved chat. Hub attachments use high stream IDs. A destination must confirm connector
support before a Hub connector chat moves there.

A Slack connect's `chat_post` card (options, text) goes out as Block Kit (host_sessions `slack_cards.pion`, cards.ts),
its words through station_connects' `slack_markdown_blocks`; a press (Socket Mode `interactive`, acknowledged by the
worker at once and handed on as `slack-press`) is the person's message in the thread, the card changed to say who
answered what, a second press told so to them alone. A card that stops waiting otherwise (a person's message after it,
a newer card, withdrawn, closed: card-ends.ts) is changed there to say why, its buttons gone (`SlackCardsShown`, each
card followed from its entry, looked at as the sessions actor goes round); a press of a card no longer waiting in the
store is refused.

As it stops, the host removes from `<data>/run` only what is still its own (`leave_run`): hub.json and health.json by
the pid they name, ports.json, mcp.json and status.sock by the file it wrote (`host_file_id`), and never the
launcher's ports.json; a station taking over writes its own there before this one has gone.

The host links no system library for SQLite, HTTP, TLS or crypto: SQLite is the one `libstillfail_shell.a` bundles,
and every outbound request, WebSocket and TLS socket (connects, the update feed and command, the admin CLI, the vault's
proxy) goes through host_native's private shell (`host_native/native/net.h`: `hn_http`, `host_native/native/sock.c`,
`host_native/src/net.pion`), each call answered on the thread that waits for it. Web PKI uses Mozilla's roots plus the CA file `SSL_CERT_FILE` (else `NODE_EXTRA_CA_CERTS`), as the full Pion
station does. Android TV Remote v2 pairs with a fresh client identity and verifies the TV's saved certificate
fingerprint for control. Randomness is the system's (`hn_random`). Keep it so:
`scripts/build.sh` refuses a binary that needs anything but the C library (glibc 2.28 at most), Apple's own or
Windows' own DLLs.

## Parity audit

`scripts/parity_audit.py` (its rules in `scripts/parity_audit_lib/`, each file 800 lines at most) is the one account
of what this host still lacks of the Node station: `--summary`, `--json` (the same bytes for the same tree),
`--self-test` (run by `scripts/check.sh` push and full when the station, its tests, this host or the audit change). A
route, request or tool counts only where dispatch code answers it: never a file's existence, a hand-kept route table, a
served prefix, a string a request sends, or a test naming a binary it does not start. A member dispatcher reached
through a cut path is a `MOUNTS` entry with the caller's code that proves it. A fix that makes a golden stale updates
its condition, never the rule.

## Linux checks

Use the Pion revision pinned for `std/net` in `pion.lock`. From the repository root:

```sh
node scripts/native.ts ensure shell-station:linux-x64
export LIBRARY_PATH="$(node scripts/native.ts path shell-station linux-x64)"
python3 pion/station-host/host_sessions/codecs.py check
pionc fmt --check pion/station-host
pionc check --json pion/station-host
pionc test --json pion/station-host
pionc run pion/station-host/tests/runtime
pionc run pion/station-host/tests/streams
pionc build pion/station-host/host_main -o /tmp/stillfail-station-host-linux-x64
bash pion/station-host/scripts/build.sh linux-x64   # the portable release build (also linux-arm64, darwin-arm64, win32-x64, win32-arm64)
```

Releases ship this build as `stillfail-station-pion` on every platform (`scripts/native.ts` `station-pion`, keyed by
this workspace, the packages it links and its pion.lock's compiler). Its pion.lock pins the compiler revision of
`pion/station/TOOLCHAIN`, the first with `arm64_win`. On Windows its C calls go through each package's native files
(`_WIN32` halves), never a POSIX function Pion declares itself (`kill`, `waitpid`, `link`, `renameat`: MinGW has none
of them, and the link fails). `tests/windows_lifecycle.mjs` runs it where Windows runs it (`pipeline.yml`'s `ui-windows`
on x64, `station-win-arm64` on ARM64): its id, a start on the launcher's named pipe with its status socket and run
lock, two hand-overs (what the launcher gave each handed on as it came) and a stop ending 0. `ui-windows` also runs
`host_upkeep/native/command_win_test.c` (a program found on an inherited PATH of Chinese directory names under code
page 1252: the wide API throughout, machine_logins.pion's `env_of` and `found_on` too, the C runtime's getenv giving
`?`s) and `host_runtime/native/tree_win_test.c` (a stop's watcher ends a turn's agent's whole tree by `ChildTree`: std/proc's
Job Object, made before the child ran, the agent exited at once and a write to what it left blocked; built with
std/proc's `proc_win.c` of pion.toml's revision) and `host_main/native/identity_win_test.c` (512 first starts racing
for `secret.key`: linked, never replaced, opened sharing all); a change to these tests alone runs both jobs
(`scripts/plan.sh` `station_windows_test`).

The native stream contract uses small socket buffers, real OS threads and a
child process group. Run it with assertions enabled. Set
`STILLFAIL_MB_STATION_BIN` to the absolute path of the resulting host when
running the station tests. The host runs the `replica-*` builders itself unless
a reader is there (the release's, or one `STILLFAIL_PION_READER` or
`STILLFAIL_MB_READER` names, as the `replica-export` protocol stub of
`pion-station-main.yml`'s `station-host` job); only the harness cases need the
MoonBit harness.

`tests/e2e/` holds the multi-station black-box suites restored from the deleted `station/test/mb-*` files with their
assertions unchanged (`fault-replica-retire-faults.test.ts`: a 48 MiB room changing under its first pass, the station taking it
killed mid-transfer); `pion-station-main.yml`'s `station-host-e2e` job (three shards, apart from `station-host`'s build and
CLI cases, to keep each in its 3 minutes) runs the cases the host passes, skipping by name those it does not do yet; `copies-named-data.test.ts`, on the same harness, has a chat's files where they may be (data
directories named through links, a room outside the data directory, uploads linked to another disk). The cross-engine ones (`cross-engine-*.test.ts`: the real launcher handing a station between
Node and this host, a chat moved between a Node station and this host; `cross-engine-front.test.ts` the same with the
launcher's mesh front, its endpoint taken up as bound at each hop, members and a peer answered over it; `cross-engine-front-stall.test.ts` a host whose sessions actor stands still (`STILLFAIL_TEST_SESSIONS_STALL_MS`) on the mesh all the same, the stall said, and gone with 0 within 3 s of handing back to Node once it goes on, or within 15 s of being handed back while it still stands still; `warm-runners-handover.test.ts`: Antigravity
CLI's and DeepSeek Harness's processes, idle, opening and under way, handed both ways on their runners) run in its `station-host-engines` job, as does
`whole-move-workspaces.test.ts`, whose member's door takes the mesh addon (STILLFAIL_MESH_NATIVE); Node's reader is
given in the release's `main.js`, never as STILLFAIL_PION_READER, which the launcher takes for a front's. `station/side/claude-token-e2e.ts`
with `STILLFAIL_MB_STATION_BIN` (a dev cloud, a real iroh relay, the owner's real core) runs in its own
`station-host-token` job, as does `overview-workspaces.test.ts` (each member's overview of their own workspace alone,
asked and told on a stream coming back, put through the real core's `Overview` shape; the member door's client is
`member-door.ts`). `xshare-workspaces.test.ts` (in `station-host-e2e`'s `faults` shard) shares a chat of one host's workspace with two hosts of another and a station of none: what each may reach, read and write, trusts vouched, reply grants, a share lapsed and one stopped. `ways-told.test.ts` (in `station-host-e2e`'s `faults` shard) has a member change a workspace's ways on one
of two hosts: each tells the test's cloud `ways.put`, once a socket, and the other's devices are told `event: ways`. A cloud
entry's race (the shell's `race`, from curl's `CONNECT_TO` form that `cloud_entry.pion` gives: the release feed, rollbacks
and the `update` command) is checked against mock TLS servers by `host_upkeep/tests/integration.mjs`; the presence device tools on
real processes by `host_mesh/integration -- --presence-tools`.
