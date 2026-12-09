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
