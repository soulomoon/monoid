# host_mesh

The station's mesh for `pion/station-host`: the presence socket and the one iroh endpoint (`Plane`), requests
between stations, forwarded ports, and the PeerAuth, Joined-Lock and `stationFile` actor.

## Architecture

- Single serial OS-thread `MeshActor` (`src/actor.pion`) owning `host_runtime::Mailbox[MeshCmd]`
  and in-memory authorization/lock state (zero disk I/O in the actor thread).
  `MeshHandle::stop()` drains and exits the actor cleanly without requiring `CancelToken`.
- Cryptographic lock verification (`src/lock_crypto.pion`, `src/lock_state.pion`) delegates to
  `pion/rules/packages/lock` (`lock_chain` + `fold`) over `crypto` (RFC 8032 Ed25519 / SHA-256 /
  P-256). Unverified `pending_pins` block all non-lock-sync peer capabilities; active pinned
  locks enforce membership in the cryptographically verified `LockState.stations`.
- Wire protocol types (`src/protocol.pion`) use `pion/tools/codecgen` to generate
  `src/protocol_codec_gen.pion` (5 types, `--check` verified, zero hand-rolled JSON).
- `src/enroll.pion` provides atomic `enroll_join(...)` matching `station/src/cli.ts:89-216`
  (clone-and-verify before commit, locked-workspace invariant, `kept another` 409 protection,
  64-hex pin/rig checks, existing rig preservation, and rig-only -> full home promotion).
- `Plane` (`src/presence.pion`, one OS thread) is the only owner of the endpoint and the only transport between
  stations. Other actors reach it through `PlaneInbox` messages that are `Send`: closures and `Bytes` never cross
  threads (a request's or an answer's bytes travel as a `String`, which keeps every byte). Its shell calls use
  negative ids (`PLANE_SHELL_LO` to -1), answered in the shell's side lane and handed here at once by
  `run_shell_side` (`src/shell_side.pion`, a thread of its own; both the lane via `open_shell_side` and the
  consumer thread start in the outer scope before the sessions actor says it is ready, and stay alive until inner-scope
  workers join on shutdown), never through the sessions actor, which takes the main
  queue: a sessions actor that stalls never keeps the station off the mesh.
- `PlaneInbox::stop` closes the endpoint and waits (bounded) for its close while `run_shell_side` still
  hands it the shell's answers: the main package stops the plane before the sessions actor, so peers and devices are told at
  once instead of waiting out QUIC's idle timeout.
- `src/peer_rpc.pion`/`peer_pool.pion` (`stillfail/station/2`, peer.ts): `PeerReply.unreached`/`stopped`/`stopping`
  type transport/drop/`STOPPING` failures; outbound pooling gates on `describe.peerPool: true` (legacy peers keep 1
  conn/req; 50 s client < 60 s Node / 120 s Pion server idle when `in_flight == 0`); inbound `acceptBi` never pauses
  (excess streams past 8/peer or 24/global reply `busy` immediately). `PlaneInbox::serve` queues admitted requests;
  unadmitted peers get `peer not admitted` (`MAX_OUTSIDERS`, unspooled, except `src/outside.pion`). Parts register
  there and in `describe` (no second transport); `rosters_to`/`watch_rosters` report roster changes.
- `src/outside.pion` hears stations of other workspaces a chat is shared with (peer.ts `answerPeerRequest`'s outside
  branch): a request of a station no workspace here admits, or of one asking in a workspace it is not of here, goes to
  the part registered with `PlaneInbox::serve_outside` (host_sessions `xshare*.pion`) as `PeerRequest::outside` only for
  `OUTSIDE_METHODS`, only in a workspace this station is a full one of, only while the roster is current (a file's bytes
  for `session.put` alone, spooled as the workspace's own stations' are); everything else stays `peer not admitted`.
  Which of them it may ask (and in which workspace) is that part's word (`PlaneInbox::reach`, `Reaches`), set before it
  asks: an ask in a workspace not this station's goes there only while reached, dialed at the addresses a shared
  workspace lists, and its exchanges (asked or heard) end once that no longer holds (`outside_still`).
- `src/peer_stream.pion` carries a request's bytes of any size a piece at a time both ways (peer.ts `sendBytes`,
  `Incoming`): `PlaneInbox::ask_file` sends a file the asker opened, read as the stream takes it while concurrently
  listening for an early peer answer (`Promise.race([sending, answered])` via duplex `read_call_id`/`write_call_id`),
  aborting immediately on early structured errors without degrading to `unreached`; the bytes after a request of a
  method `serve` names `spooled` go as they come, hashed as they are written, into a file of their own in the part's
  `spool_dir` under the data directory as it really is (`PeerRequest.spool`: path and SHA-256, or why nothing was
  kept), which its part takes away by a rename or is removed once answered, all of it as the part registers. Only a
  request the part's `SpoolGate` admits (by station, workspace and the request's `id`, set by the part before it
  answers what opens it) has a byte written; `SpoolBudget` enforces the 1 GiB free-space floor pre-write across
  concurrent writers on the same filesystem (`st_dev`) and fails closed if `disk_of_json`/`lstat_raw` fails. Early
  refusals, disk-budget breaches, write failures, handover drops (`SpoolGate::set(..., false)`/`reset` firing the
  in-flight stream's `CancelToken`), and peer membership revocations (`peer_exchanges_check`) abort immediately without
  draining EOF, cleaning up `.part` files, fds, gate watches, and reserved budget (in mixed-version runs, a legacy
  pre-duplex Pion sender that only reads after `Finish` may hit flow-control timeout on early rejection until upgraded;
  current Pion and Node `peer.ts:534` senders read concurrently and receive the structured error immediately). Only an
  admitted file's bytes move a
  read's deadline on (a head, a body in memory or refused bytes keep their 30 s); a stop answers every ask still queued
  and closes its file. Never hold a file's bytes whole in the plane. `station_sys.c` is compiled in this package alone,
  the lowest of the workspace's packages that uses `station_sys`: one above that lists it again links it twice.
- `src/forward_plane.pion` serves multi-stream `stillfail/http/1` connections (station/src/mesh/peer-http.ts): `serve_forwarded` keeps an `acceptBi` loop per control connection (`Forwards.conns`) so single-stream reclamation never closes the parent connection. `head.device` + `tcp: true` streams are admitted across both full and rig workspaces (`eligible_peer_http`) and handed non-blockingly via `DuplexQueue::try_reserve` into `MemberDuplexKind::PeerRig` (`member_duplex_plane.pion`), cut immediately on workspace leave or peer eviction (`peer_duplex_check`). `port` forwards (`tcp: true`) carry bytes a chunk at a time each way: `istream.pipe` frames what it writes for the mesh front, so it cannot carry a plain TCP socket.
- `src/front_link.pion` speaks the launcher's mesh front (`STILLFAIL_MESH_FRONT`, station/src/mesh/front.ts) in
  place of the shell's iroh, connection and stream calls. Its answers are queued and given after the call that
  made them returns (`front_drain`): the plane registers a call only once `issue` returned its id. Its streams' socket
  is named as Node's (`mesh-<pid>-<n>.sock`) so either engine sweeps one a dead process left; a listen, link or bind
  that fails is said in the log and tried again with a backoff, never left silent; a bind unanswered for 45 s too
  (`BIND_ANSWER_MS`; a late answer taken only while none other is bound or asked, else let go, and closed only
  for an endpoint of its own here, never with the front's `close`, which ends its client whole).
- `src/bind_options.pion` matches `front.ts` `FrontEndpoint.bind`: six ALPNs in order, `dht` only if false, no `relayOnly`, optional `bindAddr`/`dscp` (1–63), `network.congestion`, `relayToken`, and `beta`-only `backupKeepAliveMs`/`backupIdleMs` (`mesh_door::BACKUP_KEEP_ALIVE_MS`/`BACKUP_IDLE_MS`, `network.backupSlowTiming`, `STILLFAIL_NO_BACKUP_SLOW_TIMING`). Keep front `identity_of` identical or handovers rebind. `stillfail/station/1` serves `/1` RPCs; `comma/tools/1` -> `mesh_tools.pion` and `stillfail/mesh-enrollment/1` -> `mesh_enroll.pion`.
- `src/member.pion` is the member door (`stillfail/admin/1`, station/src/mesh/serve.ts): `mesh_door::DoorConn` runs the
  hello, renewals and one request a stream; `credential_member` checks the credential as credential.ts `verifyMember`
  does, `lock::admit` the device where the workspace's lock is pinned; an app device of a member the lock binds by a
  lock of their own goes by that lock (`src/member_person.pion`: the chain the rules choose among the kept one and the
  hello's `lock.person`, kept once brought). A pending lock file that cannot be read counts as one named. Admitted
  requests go to the part registered with `PlaneInbox::members` as a `MemberNote::Asked` carrying the `Viewer`; never
  trust a header or body for who asks. A keyed write of the door's own routes (`/lock*`, `/ways`, `/workspaces*`) is
  answered once here (`src/member_once.pion`), settled by its own answer (`member_reply`, `member_reply_stream` for one
  whose asker went), its retries meanwhile waiting each on its own deadline; a part keeps its own after checking what
  is asked (`OnceBook`, settled as the `MemberAsk` it handed is answered, on whatever thread). An answer told as it goes (an event stream) is `MemberAsk::stream` then
  `more` (`src/member_stream.pion`), bounded behind its reader and ended once its door's member is another (a renewal or check changing their workspace, role or person); its end is told back as `MemberNote::Gone`. Full-duplex member streams (`head.terminal` Terminal and `head.adb` Phone; `head.rig` Rig is planned for a follow-up single-protocol track) are classified on the first head line in `src/member.pion` and handed to `PlaneInbox::member_duplex` (`MemberDuplexOpen` in `src/member_duplex_pump.pion`) with per-stream bounded backpressure, FIN half-close preservation, immediate cut on `streams_held` / `member_close`, and authorized reverse QUIC bi-stream opening (`ReverseBiOpener::open` -> `conn.openBi()`) for Phone shares. The plane answers itself what its
  store holds: `GET/POST /lock` (including moved-workspace `pinBrought`, unconditional `builds`, Node-aligned 12-item `serves` with `told`/`rootout`/`carried`/`bind`/`heads`, and Ed25519 reset receipts), `GET/POST /lock/person` (Node-aligned 6-item `serves`), `GET/POST /lock/bodies`, `GET/POST /ways` (`src/ways_sync.pion`, `<data>/mesh/ways.json` persistence, `ways.get`/`ways.put` peer RPC, and `followWays` backoff sync with the workspace's rigs in unlocked workspaces, whose answer is taken for `ways.*` alone (`src/peer_admit.pion` `exchange_admitted`), and a peer from before taken as level), and `GET /workspaces`, `POST /workspaces/join` (`src/member_lock.pion`, `src/member_moved.pion`, `src/member_builds.pion`, `src/member_refusal.pion`, the
  control plane's redemption fetched through the shell, never blocking the plane); `src/lock_events.pion` (`LockEvents`, 1:1 with `lock-events.ts` `tellLocks`) pushes `event: lock` (`to: { workspace }`) and `event: person` (`to: { subs: [sub] }`) to members' event streams via `MemberNote::ToldTo` (latest-wins coalesced by key in `MemberQueue`) whenever a workspace's lock head, cached moved `force_word`, or kept personal lock changes; peer `lock.*`, `lock.person.*` and `lock.bodies.*` sync (`src/peer_lock_sync.pion`, `src/peer_person_sync.pion`; none asked or taken where `lock_cloud_level` says the control plane keeps the lock level), presence `person_lock` sync, and non-blocking presence-socket device tools (`src/presence_tools.pion`: 64 MiB `STDIN_MOST` backpressure kill, 4 MiB output ring buffer, exited-slot eviction, and process-group teardown without PID-reuse races) run in `src/presence.pion` without blocking `Plane`. A tool process's stdin pipe is made non-blocking as it starts (`mesh_stdin_writer_of`), so its writer waits on a full pipe only until told to stop and a grandchild of another session holding the pipe never holds the tools' scope; an idle writer waits on its wake alone. The ways take effect where they are kept (`src/ways_relays.pion`): the endpoint keeps `wantedRelays` (bound with them, `iroh.insertRelay`/`removeRelay`/`keep` as they change and once a bind under way is done, kept as bound only as the endpoint answers and asked again after a failure; each relay put in carries the station's relay token, `src/relay_token.pion`: the presence socket's `relay_token` kept in `<data>/mesh/relay-token.json`, bound with, given every relay as it comes and handed on to the rescue, a front's endpoint given it before its keepers are asked for), a peer is dialed by `stationAddr` (`disabledRelays`), each workspace's record is told to still.fail's cloud once a presence socket (`ways.put`, `waysTeller`), and a change is told to its members' streams (`MemberNote::Told`, `tellWays`). `config.json`'s `cloudEntry` (`src/cloud_entry.pion`) is checked before the presence socket dials, and the socket and a join's redemption to its canonical origin race it (the shell's `race`, a 1 s hedge).
- `src/hub_*.pion` keep the station's one hub socket (mesh/hub-client.ts): `hub_peer.pion` asks, tells and the
  state puts (answered by id, `state.put.ok`/`.err`), `hub_fanout.pion` `fanout.ask` (`PlaneInbox::fanout_to`) and a
  serverless station's `sleep.req` on station_mesh's `HubSleepState`. Frames of another role (`wake.pending`,
  `client.stations`) are never sent by a station.
- `src/mesh_dir.pion`, `mesh_dir_sync.pion`, `mesh_dir_jobs.pion` are the mesh directory's thread (scope-sync.ts): it
  never touches the endpoint itself, only through the plane (`mesh_plane.pion`: `MeshRosters`, `MeshOp`, `MeshWatch`); an
  operation asked before the endpoint is bound waits for it, and one the endpoint refuses is asked again only with the
  roster's backoff, never at once (a loop of them once filled the plane's inbox before the station was ready); no peer
  is asked to exchange before the endpoint answered one of them (asked earlier, each says only that this station is not
  on the mesh yet). `src/member_leaf.pion` serves `GET/POST /mesh/leaf` and `GET /mesh/leaf/events` (leaf.ts) over
  directory scope snapshots and `iroh.meshAttachLeaf`/`meshDetachLeaf` (forwarded by `front_link.pion`), advertising
  `meshLeaf: true` in the member hello only while both the directory and native endpoint are available, rechecking
  admission after native attachment with automatic `meshDetachLeaf` rollback on drift, and detaching active leases on
  disconnect.
- `src/rescue_plane.pion`, `rescue_dial.pion` are the station's side of the rescue: `describe`'s binding, the trust
  snapshot, the verified peers, and one-shot `stillfail/rescue/1` dials (`RescueTarget`, `RescueDial`), never a peer
  request's connection.
- `src/peer_door.pion` is the agents' door's `/peer/<station>/<port>/…` (tools/http.ts): the door's thread sends the
  request through the plane's loopback gateway, which carries it as a forwarded connection (`tcp: true`), one request
  a connection; the gateway takes only a door's JSON line, so a web page's request is refused there too.
- `src/file_transfer.pion` implements off-actor streaming `FileStore` with authenticated caller
  identity, per-`(workspace, session_id)` root isolation, `O_NOFOLLOW` path walks (zero symlink
  escape), bounded staging quota, and offset `pread`/`pwrite` I/O.

Screen duplex streams negotiate `istream.mediaDatagrams` through the mesh front or the shell before reading screen input. The successful reply carries `x-screen-dgram`. Previews and requests with pipelined input stay on the stream so datagram acknowledgements start at a known frame boundary.

## Verification

```sh
PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)
PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check \
  --pkg pion/station-host/host_mesh \
  --out pion/station-host/host_mesh/src/protocol_codec_gen.pion
"$PIONC" fmt --check pion/station-host/host_mesh
"$PIONC" fmt --check pion/station-host/host_mesh/integration
"$PIONC" check --json pion/station-host/host_mesh
"$PIONC" check --json pion/station-host/host_mesh/integration
"$PIONC" test --json pion/station-host/host_mesh
"$PIONC" run pion/station-host/host_mesh/integration
```
