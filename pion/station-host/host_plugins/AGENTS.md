# host_plugins

A workspace's installed plugins on this station: `<data>/workspaces/<ws>/plugins` and the `plugin.*` requests
between its full stations, on `pion/plugin_registry` (the model, the approval checks and the requests' steps).

- The syncing thread holding a workspace (claimed from the shared `SyncBox`, never two at once) is the one writer of
  its plugins' directory; the serving thread only reads it and hands a winning offer to the box, which keeps one copy
  a workspace and is bounded in workspaces and bytes. Off the mesh (`PlaneInbox::on_mesh`) nothing is asked and
  nothing waited for but the plane's word that the rosters changed or a `Local`: an error said then would be a false
  alarm, and a deadline then would spin. Every other writer (a member's install or quarantine lifted, what a plugin's
  runs leave in `local-state.json`) goes through the box, never beside it; a plugin's KV lives outside the plugins'
  directory.
- What every surface's runs come to (a tool, hook, connect or provider op, a schedule plugin's load or placement) is
  one state a plugin, changed in the order the runs end by `local-state.json`'s own steps (`local_traps.pion`): every
  reckoning reads the disk with it over it (a running connect asks it before every op), the box only marks a workspace
  due, and its syncing thread writes each plugin's latest state, marked written only once the file is, so no run is
  let go for room. It is a module's: another module's runs never touch it, and it goes as that module does.
- A member's install is a whole registry their device made and signed: the station signs nothing, takes it only
  through `commit_from` (`policy_of` deciding) at `expectedEpoch + 1` or as the same body signed again, and answers
  409 for anything else that is not a refusal (an epoch moved on meanwhile, a copy as good here), never a silent 200.
- Schedule plugins are taken for each decision on its own thread from one reckoning (whether each may run asked every
  time), each started in a clean instance whose memory is let go after it; no instance is kept. A compiled module is
  kept by the deciding thread alone (`CompiledSchedCache`: not `Send`, never handed to another thread), by its
  module's and manifest's hashes and while `lstat` says its file is unchanged, so a file changed on disk is read and
  checked again. Every failure is fail-open. A trap is a module failing as it loads while still the one installed and
  usable (never a plugin doing more than schedule whose module imports what its other surfaces may: its hooks are left
  out alone), or a called plugin's first fault in a placement the station acts on (`keep_faults`: a task sent, a
  connect's chat begun; once for all its decisions, never its shadow's), kept as every surface's runs are and only
  while its module is installed; what a plugin does in a member's question (explain, simulate, place) or a dry run is
  said in the answer alone, or any member could quarantine it.
- A plugin's schedule signals (`EmitSchedSignal`, granted `sched.signal`) live in this process alone (`SignalStore`:
  never on disk, another station or `cloud/`), bounded per run, plugin, target, workspace and in all, each a
  `PreferNoSchedule` taint living `HOST_MAX_SIGNAL_TTL_MS` at most, so no plugin can take a candidate away. The
  syncing thread settles a workspace's gate after every change it makes or hears of that could stop a plugin running
  (`settle_gates`, the rosters and locks too): a plugin the gate leaves out has its signals dropped, any it asks for later
  (a call still under way) refused, and none read, on the sessions actor too. A decision off the actor also reads
  only those of plugins its own reckoning finds usable and granted.
- A member's ask waits in the box without its body or headers, every `Local` counted in its bytes, and reads have a
  bound of their own so they never crowd a write out.
- A copy is committed only once its modules were read back and checked, the safe-mode policy (a pending lock
  approves nothing) and the stations' places asked again right before the write; whatever fails after a
  module was written, the modules the registry on disk does not name are removed (and as the station starts).
- A file read here is never trusted for having been written here: the registry is parsed strictly, a module served
  only while it hashes to its name (`BlobCache`, keyed by what `lstat` says), and handed to be loaded only by
  `load_entry` (`verify_install` on the bytes it just read; `load_plugin` is it from a reckoning of its own). A
  registry that cannot be read is an error, never taken for empty, so it is never written over. Nothing is written
  larger than it may be read back.
- Safe mode's approving keys come from the lock in force here (`policy_of`), never from a request or the cloud; a
  workspace said to be locked whose lock this station cannot read approves nothing.
- `plugin.*` is answered for the request's workspace's full stations alone: the plane keeps rigs and stations of other
  workspaces out (`is_rig_allowed_rpc_method`, `OUTSIDE_METHODS`), and a request flagged as theirs is refused here.
  Methods answering with bytes stay off the hub (`station_mesh::HUB_STREAM_ONLY_METHODS`). Nothing of it goes to
  `cloud/`.
- A failed exchange is tried again with a backoff and said once until it works; never a timer to look for changes.
- A plugin's tool is listed and called from one reckoning (`reckon`: the registry read and its head checked once;
  `Reckoning::usable`, not quarantined, `tool:<name>` granted; a listing reads no module, a call its own through
  `load_entry`), and every policy check of a call is given the effective manifest
  (`plugin_proto::effective_manifest`) alone, never the manifest the plugin asked with. A call runs off the
  sessions actor in an instance of its own, let go of as it ends whatever happened, holding its own plugin's module
  alone, within a whole-call deadline and the station's stop (its token's wake given to every socket; with no wake,
  no call).
- A plugin's request is made to an address checked after resolving, TLS verified for the name; nothing is exempt for
  loopback or tests (they inject `Net`). Its secret is added by the host and nothing echoing one reaches the plugin.
- Every deadline of a call (the whole call's 60 s, each request's 15 s, a name's resolving within `DNS_MS`, 3 s) is
  read from `CallEnv.clock`, never the wall clock beside it: tests hold the clock and never sleep.
- `echoes_secret` is an exact substring match of the secret's bytes: a result holding it anywhere (status, a header's
  name or value, a body, an error's words) is withheld whole, but a secret split, re-encoded or cased otherwise is not
  seen, so a secret is never handed to anything that could transform it before it reaches a plugin.
- A call's instance runs its start function on the sandbox's `initial_fuel` (10M for 4 MiB, 50M for 16 MiB), then
  each export it calls on a full tank of `min(fuelPerCall, HOST_FUEL_MOST)`: the ABI check, init, the call and each
  continuation. A call may burn `initial_fuel + (3 + steps) × min(fuelPerCall, HOST_FUEL_MOST)` (19 tanks under the
  host's 16 steps); that and its deadline bound its work, never `fuelPerCall` alone.
- A plugin's event hook (`hooks.pion`) is fed from the station's own writes (`host_sessions`
  `plugin_hooks_door.pion`), never `ActorHooks` or a bus of its own. The writer only puts the event in the
  `HookQueue`, in memory (one waiting a subject and event, bounded, a subject's burst bounded so a hook that starts a
  turn cannot loop unbounded), and the hooks' own pool takes it: nothing is read, waited for or run on the sessions
  actor, and what does not fit, or waits as the station stops, is dropped and counted. The pool takes an event as the
  store kept it (a turn's committed declared state, a chat of no workspace of its own the home's only while the home
  is the one the station started with: after a change of home it is told to no one). Two threads take events, so no
  order across events is kept: a plugin orders them by `atMs`. `chat.created` is fed where a chat is made, once its rows
  are committed (`chat_made`); Comma's silent close of a card by a reply is not, nor what a restart's take-up
  (`adopt_turn`) or a failover's recheck writes to the store directly.
- A tool, hook, connect, provider or schedule plugin runs only at an API version this station speaks (`api_gate.pion`, asked of
  the effective manifest before a module is read): one of another is refused for that surface alone, never a trap (a
  connect of another is not listed to run, so this station never claims it from one that runs it), and `GET /plugins`
  says why (`apiIssues`, each point the manifest names that this build does not know too); an agent's package none of
  whose surfaces runs here is not asked, before its module is audited. The experimental points (`connect`,
  `provider.*`) run only with `STILLFAIL_PLUGIN_ALPHA=1` (`station_alpha_enabled`, off by default), else are refused
  as `api_alpha_disabled` alike. Each op beginning a surface's work tells the plugin `hostApi` and `capabilities`.
- A hook is dispatched as a tool is called (one reckoning, `load_entry`, its own instance, `Run` of class `Hook`),
  within one deadline for the whole dispatch (past it no further module is read or started), and is given no secret:
  no session's lease stands behind an event. It is told the least that names what happened, never a message or an
  error's detail, and a chat's title only under `workspaceRead: chats.meta`. Its traps count with its tool calls': a
  quarantined plugin's tools and hooks stop alike. Whatever a hook comes to, the write it followed stands.
- `GET /plugins` says each plugin's diagnostics, to every member of the workspace, from the one reckoning it reads
  its states from (no module read): what the effective manifest grants, the secrets' keys, the KV store's size and
  the traps `local-state.json` keeps now, never a secret's value or a KV key or value. It runs on the syncing thread,
  so a KV store is `lstat`ed and read only when small, within a budget for the answer; one that cannot be read is said
  for that plugin, never failing the whole answer.
- An agent's ask to install (`asks.pion`, `plugin_asks` in the station's database) is no install: only a registry a
  member's device made commits one, the ask naming the module it keeps here in place of `blobs`, and only where its
  entry runs under the policy now (`entry_state` `Ready`). What an ask stages lives in
  `<data>/workspaces/<ws>/plugin-asks/<ask id>`, never under `plugins/` (`prune_blobs` removes every module no
  registry names, and that directory has one writer): staged only once the chat and the quotas were read, before its
  row is written, and removed only after the row left `pending`. A package is checked whole
  (`build_approval_request`) before anything is staged or a card posted, and the card goes only in a still.fail chat
  of the ask's workspace.
- The asks' table is made, and what no pending ask stages swept, by the sessions actor on its own connection once
  the store is ready (`host_sessions` `actor.pion`): nothing here opens or writes `stillfail.db` before that, and no
  read makes schema.
- An ask leaves `pending` once, in one transaction with its card's close (the row changed counted as exactly one),
  its outcome queued for the card (`card_outbox` field `plugin`: an edit entry, never the card's entry rewritten) and,
  for one approved, rejected or expired, a station message delivered to the asking session while it is live in the
  card's thread, so no restart or hand-over loses the word. `closed_cards.viewer` is the person who decided (their email, else their id), or the
  asking session itself for one expired or withdrawn. What was settled is told the sessions actor after the commit
  (`SyncBox::settled`, `host_sessions` `plugin_asks_settled`), never waited on. Past `ASK_TTL_SECS` an ask is read as
  gone; a member's read writes nothing; the next write, or the system cards' clock as its day ends (quiet in the
  start's pass), makes it `expired`. An archived or deleted chat's are withdrawn, its agent not told.
- A member is told an ask's row and its bytes alone (hashed against the row each time they are served or installed),
  never a permission, tier or grant worked out here: a device in safe mode works those out from the bytes it read.
- `GET /plugins/module` serves a pending ask's module to its workspace's members, and an installed one by its hash
  only while a plugin naming it is `Reckoning::usable` (judged before any module is read), each piece cut from bytes
  hashed whole for that answer.
- `plugin_install` stays off (`STILLFAIL_PLUGIN_INSTALL_TOOL=1` turns it on) while the apps draw its card only behind
  the experimental `plugins` feature: an agent offered it where nobody turned that on would wait on a card nobody sees.
- A connect plugin runs on a driver of its own (`connect_driver.pion`): each op in a fresh instance as a tool's call
  runs, the plugin told its sockets (`wsConns`) and its timers kept by the host, so it holds no state of its own between
  ops. It dials out only (`ws_link.pion`: the request's checks, a WebSocket's head and frames), never listens; a socket
  is read on a thread of its own that holds nothing but its handle and writes only its pongs. A driver waits on its
  inbox until its earliest deadline, never on a timer looking for work, and redials only as the host starts it again
  after a backoff. What a plugin posts is named by the host (`connect_author`, `connect_thread`), never by the plugin.
  A connect has no session behind it, so no lease or person's item backs its secret: it is a `credentials` provider's of
  the workspace, else the vault item its owner opened to the workspace (host_sessions `connect_secret`), and with neither
  the socket is refused and dialed again at the longest backoff. One granted otherwise since is started anew, never
  left running on the grants it had. A timer is at least `MIN_TIMER_MS` and fires once a call; one external user posts at most
  `MAX_EMITS_PER_USER` a minute, all of a connect's users `MAX_EMITS_PER_CONNECT`.
- A provider plugin (`providers.pion`) is asked or run only as granted (`provider`). A `credentials` provider is told who
  asks (`plugin`) beside the key and host, or any plugin declaring the same key would be given the secret; its own
  requests' secrets never come from a provider; what it gives is never logged, kept or told an agent, nor are its
  errors' words. A `signal` provider runs on every full station (signals are a station's own) as a connect with no
  socket; a plugin with a connect signals from that.
- Whether a plugin may take external users for members is reckoned with the signals' gate (`settle_gates`) after every
  change of the registry, `local-state.json`, the rosters or a lock (`watch_member_authority`: a lock changes with no
  roster changing), and kept in memory for station_store `plugin_identity.pion`: never read from a manifest alone, never from disk
  by a judgment itself, and nothing until reckoned.
- A member's speech-to-text session (`stt_driver.pion`, `stt_hub.pion`) runs on host_sessions' fixed STT pool, never
  the actor, each op in a fresh instance as a connect's, its secret the workspace's as a connect's (no agent's lease
  stands behind a member's voice). What it hears is told only to the member's device that began it, in memory (never the
  event log or disk); a session another member names is not found. A batch's recording is held to
  `MAX_STT_BATCH_AUDIO` (cancelled past it, never cut), and the hub's close as the station stops ends every session.
