# host_sessions

- Every decision of pion/sched this package makes goes through `sched_decide_with_plugins` or
  `sched_decide_actor_soft` (scheduling_door.pion), and `scheduling_signals_test.pion` refuses any other
  `sched_core::decide_json`. Off the sessions actor (a wait pool's or `connect_pool`'s thread) the workspace's schedule
  plugins are loaded on that thread for the decision alone (`sched_plugins_load`, once for every ask of one placement)
  and let go after it (`sched_plugins_done`). On the sessions actor (`account_route_sched.pion`,
  `session_admit_sched.pion`) no plugin runs, however well compiled: one spending its fuel would stall the actor. There
  the plugins' schedule signals alone are read, from memory.
- A world a member gave (`/scheduling/explain` or `/simulate` with `world`) is decided with no schedule signal, so the
  same input gives the same bytes on every end; only a world of the stations as they are now reads them.
- With no policy kept, `GET /scheduling/policy` and a live `/scheduling/explain` or `/simulate` say the default the
  stations compile to now (`sched_default_policy_of`, scheduling_default.pion): it is shown and explained, never kept,
  synced or enforced, so what places chats and picks accounts with none in force stays as it was.
- A schedule signal only orders (`PreferNoSchedule`): it never refuses a candidate, and with no policy in force the
  account pick reads none.
- Prefer another healthy subscription for the same model when a new chat would take the last free slot on a busy
  account. For a chat with context, including a local import, wait on its account when only concurrency blocks it.
  Only an explicit choice may switch it, since this starts a new model session even though chat history stays available.
- An account's circuit (`circuit_breaker.pion`) is one with its `spent` mark: whatever takes an account out of use for a
  while opens it, and nothing keeps a second count of the same failures. It changes only as it is asked or told, at the
  actor's clock, never by a timer of its own, and fails open: a probe that is not under way, or is for too long, holds
  nobody back, and an account with no other to go to still runs what a person says. An account left out for its circuit
  alone stays in every world and summary with `circuit` "open", so a rule spills over on `circuit_open`; a station that
  refuses a connect's chat for its circuits alone stays in that placement with them open, as a full one stays in as full.
- A connect plugin's external user (`plugin:<id>:<uid>`) is no member, whatever the uid looks like: a chat one began
  or that is in such a connect's thread gets no person, Git identity, workspace memory or skills, and is shown and
  allowed only its own threads' tools (`PLUGIN_EXTERNAL_TOOLS`, an allow list: never a deny list), refused both where
  tools are listed and called and where each is served (`plugin_external.pion`). Its agent is launched with no shell or
  file tool and no permission skipped (station_drivers `no_local_tools`, the MCP tools allowed named), on Claude Code
  alone: every other runtime is refused, never started with a shell. Connect plugins run
  from `plugin_connects.pion` once the connect directory was fenced, never config.json's `connects`, held by the
  station whose claim the directory keeps; one let go is drained before another starts, and all before a hand-over's
  turns are settled. One no station claimed yet is claimed only by the leader of the full stations that answered they
  could run it (`plugin_connect_leader`), and started only once a fence begun after the claim was written went through
  with every full station that answers anything and the claim is still this station's (`plugin_connect_first.pion`):
  never two dialing out while they reach each other. A station that answers but not the fence holds the start back,
  across a restart too; a leader that has not claimed it in `PLUGIN_CLAIM_DEFER_MS` is left out of the next choice. One
  whose claim another station's takes from here is drained before that station is answered (`yield_plugin_connects`).
  Each wait is one deadline on the monotonic clock, never a look on a timer, and the mesh is asked with nothing held
  that a pause waits for.
- The one external user who is a member is one a member claimed as themselves through a plugin granted to
  (`identityMode: "claimed"`, station_store `plugin_identity.pion`): judged anew at every message and every thing given a
  session, by the one `external_plugin_session` the vault asks too, and external whenever any of it is missing. Only a
  workspace with a lock claims: without one no list of members here can be trusted, so one who left would keep a shell;
  a read-only member's account claims nothing. Their
  messages are in a thread of their own, never the channel's external one, or an outsider's words would reach an agent
  with a member's tools. A claim is made by that member alone, as the mesh names them, and let go by them or an owner or admin;
  as it goes, the turn, the wait, the process with a member's tools and every job of its chats end.
- A connect plugin's connect goes to another station drained first, its threads told, then its claim written here in the
  other's name, and only then is the other told (`hand_plugin_connect`): never two holders, never a message taken twice.
  Only an options or text card's own words go out with it (`plugin_card_out`, an allow list), never whom it is for nor who
  answered.
- fx's `<id>.instructions` beside its kept transcript, written by both engines (`acp_runtimes.pion` `fx_note`, fx.ts
  `#noteGiven`), is a cache: one missing, unreadable or not a hash says the station's instructions again with the next
  prompt, and it is written only after that prompt went. Never let it fail an opening or a turn.
- A member's read of the routes the door hands on (`route_read`, `changed_read`, the batch's lines) never runs on the
  sessions actor: it goes on the read lane (`member_read_lane.pion`), whose threads each keep a `query_only` connection
  of their own, behind what the actor must do first on its own thread (`member_refused` with its `unseen` gate,
  `once`, `record_owner_active`, the workload's flush, `drain_archived`). Only the gate and the routes the actor
  answers itself read on its connection, and GET /status says what they ran there by the meter (`actorGate`,
  `actorReads`), never a count of its own. Reads take a `ReadConn`, made in that file
  alone (`scripts/check.sh`), so a read on the actor's connection does not compile; one the actor's code makes is kept
  (`read_later`) and handed on by whoever answers its ask, after what it changed was told. The only writes beside the
  actor's and `ReadIndexBuilder`'s are what a read lacks and brings on itself (`bring_on`): small steps, at most
  `BRING_STEPS` and `BRING_MS` a read, the rest the builder's, only a `shown` read's ahead of the builder's background
  work. Add none: give the builder the entry instead. A read's result for the actor goes back as a `Request` with one
  `wake()` for each send: the actor takes one request a wake. Both of a lane thread's connections are stopped on the
  lane's word (`sql_db::Db::stop_on`), said as it closes before its queues: no statement starts after it, the one
  running and any wait for a lock end at SQLite's next look, and what was read then is answered as the station
  stopping, never as read.
- `sqlite_ffi` looks handles up with no lock: a connection and its statements are used and closed only by the thread
  holding its `sql_db::Db` (head of `station_sqlite.c`). Never hand a raw handle to another thread.
- A member's keyed message keeps its answer in `kept_sends` in the message's own transaction (delivery.pion
  `message`, host_mesh `member_once_store.pion`): a keep that fails rolls the message back. The actor reads the table
  before any member is served (`OnceBook::recover`) and takes no message's key while it cannot; Node's
  `<data>/run/kept-sends.json` is written once as it hands over, before handover.json, never as a message is kept: a file
  written later would be taken up again by the next process after it removed the first.
- A Telegram connect's `users` are written only on the sessions actor (`telegram_redeem`, `telegram_unbind`), never by the worker, which asks a pairing through `telegram-pair` and sends the reply itself: the actor never calls the Bot API. Codes are compared in constant time and live in `telegram-state.json` (Node's bytes), and a plain edit never changes a connect's bot, token or users (`telegram_entry`).
- The station's own words in a chat (a turn that failed or was cut off, an account changed or spent, a stop) are written
  through `station_says_in_tx` alone, which keeps them and says them in the platform thread they are in, marked as the
  station's (`station_says.pion`); `station_says_test.pion` refuses a station entry written any other way but those it
  lists with why. An entry kept for the app alone (a card's, an agent's word) is never posted by default. Why: notices
  written straight to the store never reached the Slack or Feishu thread people were in.
- A connect message is told taken to its platform's reader (`ack`) only once it is kept: written here, or answered by
  the station its thread went to (any answer, whatever its `delivered` says); one whose route is not settled is left
  untold, so the platform gives it again and the store keeps it once by its ts. A thread's first station is pinned and
  marked (`connect_route_intents`) by the actor before any job hands it the message; the mark goes only as that
  station takes it, refuses it outright, or the tidy finds its pin changed, its station gone or it too old, never
  because a station went quiet.
