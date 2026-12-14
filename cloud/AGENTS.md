# Working on still.fail cloud (for agents)

- It keeps only what is about people: accounts and sign-in (with their plans: a referral counts by a station identity,
  its public key, once and only as this cloud first enrolls it, `src/directory/referrals.ts`), workspaces, members and
  roles, invitations, the list of a workspace's stations, each whole or one that only runs tasks (a rig, listed with
  the member whose it is; who may use it is that member's signature, checked by the machine, never the cloud's to say;
  listing it as the other kind changes nothing on the machine by itself, `station/AGENTS.md`), members' credentials and their revocation, the
  provisioning keys a workspace's managers give a console to enroll whole stations with (`src/directory/stations.ts`:
  each works only while its maker manages the workspace and is not blocked, and opens `/v1/provision/*` alone),
  still.fail's relays: its own (`RELAY_URL`) and a list its operator keeps as it runs, never a deploy's config, a relay putting itself on it only with a token the operator
  made for it (`src/relay-registry.ts`), so deploying a relay puts it on no cloud's list. An enrolled IPv4 relay whose row
  has an operator-configured `move_to` allowlist may move its own URL to an allowed target IPv4 (or IPv4:port) via
  `x-stillfail-relay-now` on `POST /v1/relays/load` when the request comes from that IP and the previous URL has been quiet. A workspace's own relays and the ways it turned off are its stations'
  (`station/src/mesh/ways.ts`): what is kept of them here is for the stations and devices from before, and for a
  browser or a device that reaches no station yet (its relays only `/v1/me` names), told to stations once as their
  first. The stations say theirs on their presence sockets (`ways.put`), the newest record kept (`#waysPut`). A
  station's chats, sessions, runtime accounts and usage are the station's; the cloud never holds them nor passes a
  request on to a station (the root AGENTS.md, No way into a station from outside).
- The API Worker supplies the compiled rules module at startup. Keep Wasm instantiation and RNG calls out of module evaluation.
- Workers, each deployed on its own (`deploy.py` lists them, `wrangler*.jsonc` route them): the API
  (`src/index.ts`), the relay (`src/relay-worker.ts`: deploying it drops every relay connection, so it is deployed
  only when it changed), the static web, admin, preview, status and site. Their
  names, Durable Objects, bucket and secrets keep their names from before the rename: a renamed one would be new and
  empty.
- `src/directory.ts` (one SQLite Durable Object, `primary`) is who belongs where, every change one transaction: the
  rows stay together, as splitting them would make most changes span objects. What grows with devices, stations or
  requests is kept off it: a device's `/v1/events` socket is on its account's object (`src/account.ts`, also its
  sessions and whether it is let into the test channel), a station's presence socket on the station's own
  (`src/station.ts`, also whether it is enrolled). After each change the Directory tells those objects from an outbox
  (in order, again until it gets there); whatever keeps someone's access is awaited before the answer. A hint to
  read again that a reconnect or the next one makes up for (a release out, the console's minute) is sent once,
  outside the outbox: every write there holds each answer of the Directory behind the storage's output gate.
  For the same gate what is only read by the day is held in memory and written together, at most every ten
  minutes by the cron's minute and at once by what reads it: the calls counted (`keepCounts`, `hits`) and the devices
  that asked for credentials (`src/directory/locks.ts` `flushDevices`, `devices`), so a credential writes nothing.
  `DIRECTORY_SOCKETS=primary` puts the sockets back on the Directory, the way back while nothing else depends on the
  objects. Whether a station is up is not the cloud's to say: devices find out over the mesh.
- A member's credential is a JWT the cloud signs (Ed25519, 30 days, bound to the device's key); stations check it
  offline with the key the presence socket's `state` frame gives, so a signed-in device works with the cloud down.
  A relay token (`src/grants.ts` `signRelayToken`, its own `typ`, bound to an endpoint id) rides with each credential
  and on each station's presence socket (`relay_token`): still.fail's relays check it offline (`docs/operations.md`).
  A station's membership token (`membershipFrame`, its own `typ`, `aud` the origin it is told on) names its whole
  workspaces whose lock lets it in (`lockAllowsStation`; never a rig's, never a moved lock's), so a station of another
  workspace checks it offline with the same keys. It lasts ten minutes, the most a station taken out and cut off can
  show an old one: given (`src/membership.ts`) for the state as it is now, as the socket opens, as that state changes
  and at half its life, a signing that finished after a newer one was asked never sent.
  Monoid Hub configuration (URL, `off` / `allowlist` / `all` rollout mode, per-workspace `hub_enabled`) and its
  dynamically generated ML-DSA-87 signing seed (with 24 h overlap key rotation) live in `Directory` SQLite
  (`src/directory/hub.ts`), never in Workers env vars; public verification keys are published at
  `GET /.well-known/monoid-hub-keys`, changes push live to station presence sockets (`state.hub`) and admin/member
  sockets, and stations/clients mint short-lived `monoid-hub+jwt` tokens via `POST /v1/stations/hub/token` and
  `POST /v1/hub/token`.
  Hub pods send operational counters to `POST /v1/hub/load` and serverless wake requests to `POST /v1/hub/wake`.
  Hub's last wake attempt reads the sandbox once more (3 s, within Hub's 15 s) to say why, never the token or target.
  Both routes authenticate Hub pods with zero static secrets: Hub signs short-lived, request-bound ML-DSA-87 JWTs
  (`monoid-hub-service+jwt`, bound to `aud`, `htm`, `htu`, `bsh`, and `jti`), and Directory fetches and caches Hub's
  ML-DSA-87 public keys from `<hub_config.url origin>/.well-known/monoid-hub-identity` behind a config-version fence
  (`src/hub-identity.ts`, `src/directory/hub.ts`), recording wake `jti`s in `hub_wake_jtis` to prevent replay.
  RelayLoad keeps two samples per pod and eight days of minute history. UTC-day totals are kept separately so a
  long gap within one day still counts toward that day without a rate. RelayLoad notifies connected admin consoles.
  RelayLoad also keeps eight days of client performance and network aggregates from accepted client trace batches.
  The network dimension uses only the Worker's country and carrier. Aggregate rows carry no trace or account IDs.
  Hub and client metrics each coalesce notifications for a minute, with independent due times on RelayLoad's shared alarm.
  A workspace's connected compute provider (L4ES, `src/l4es.ts`, `src/directory/l4es.ts`) is granted by a manager over
  standard OAuth 2.0 (authorization code with PKCE S256, RFC 8414 discovery, RFC 7009 revocation on disconnect, through
  `oauth4webapi`), never by a pasted token: still.fail is a confidential client of L4ES (`client_secret_basic`, the id and
  secret a deploy's secrets), never its identity provider. The callback
  exchanges nothing: the browser's own core finishes the code as the account that began (`/l4es/finish`, RFC 9700
  §4.7), and the token is kept sealed (`src/sealed.ts`). A serverless
  station is one record (station, provider, the provider's sandbox id) that creating, deleting and waking all read;
  its system image is Monoid's (`station/l4es`, published to the releases bucket), added to the L4ES workspace as a
  custom image as a station is made, never an image L4ES builds for Monoid;
  a wake goes by that record, never by what a station advertises. Every way a binding goes (replaced, disconnected,
  its workspace deleted by anyone) retires its token by a trigger into `l4es_retired`, which the API Worker revokes at
  L4ES as the binding goes and by the cron's minute: L4ES never revokes a client's earlier tokens itself. Only the API
  Worker calls L4ES; the Directory keeps the token and never returns it to a client. A create whose outcome is not
  known keeps its record `failed`, deleted by name at L4ES only as its managers delete it. Removing what Monoid keeps
  never depends on L4ES: a station L4ES cannot be reached for (`l4es_unreachable`) is removed from Monoid alone with
  an explicit `force` on its own delete; disconnecting, deleting a workspace or an account is refused while any is
  left, and only the operator's delete goes past them (`src/directory/l4es.ts` `managedGuard`).
  Personal locks (`src/personal-lock.ts`, `src/account.ts`, `/v1/me/personal-lock`) and workspace locks
  (`src/lock.ts`, `src/directory/locks.ts`, `/v1/workspaces/:id/lock`) are checked by `pion/rules` Wasm (`shared/lock.ts`)
  without trusting the cloud: devices and stations verify signatures locally and pin monotonically. Both locks always use linear CAS. For personal locks,
  conflicting writes return 409 with `{ head, entries }`, and replacing an active genesis requires explicit
  `replace: <currentGenesis>` (while a terminally retired active chain may be replaced by a fresh active `seq === 0`
  genesis, archiving the retired chain under `personal-lock-root:<root>`; `extendReplacedRevoke` accepts `device.remove`
  and `chain.retire`, `Account` keeps up to 32 non-evicting external retired tombstones in
  `personal-lock-external-retired` without ever evicting active or `personal-lock-root:*` entries,
  and `GET /v1/me/personal-lock` advertises `serves: ["person-retire"]`). A write with `reconcile: true` that does not extend the kept chain replaces it only with
  the chain `personChain` chooses among both, where that holds every entry written, hangs off the kept genesis or an
  entry kept, differs from it and brings back nothing the kept chain took off (`shared/revocations.ts`), sent in one write (`tryReconcile`): a fork from before the CAS settled by the rules, never by the cloud. `Account` DO pushes `personal_lock` on `/v1/events` and sends a stateless
  `person_lock` wakeup hint to member workspaces' stations (which read authoritative chains from `Account` DO via
  `person_lock.get`; when an Account DO stays unreachable past inline retries, Cloud replies with
  `{ type: "person_lock_retry", sub, root }` instead of closing the socket so stations back off per root). Workspace writes ignore `keep` and need no flag for CAS.
  Conflicts return 409 with `{ head, entries }`. A new root only restarts an
  already-persisted `disable` chain (never in the same unverified batch). A device's lock write (`appendLock`) that
  leaves the chain holding, by the rules' own state, a station it did not hold past `stationCap(workspace)` is refused
  with 429 `too_many_stations` before anything is written (a restart counts from nothing); past a lowered cap, writes
  that add no station still go on, so a plan going down never strands a lock. It is defense in depth: the hard cap is
  enrollment's and joining's; a station's presence `lock.put` is never refused by it (refused, a chain the stations
  took would part from the cloud's, put again on every state frame), and a moved lock is not held to it (stations pass each
  other nothing of a chain that did not move, `station/src/cloud/AGENTS.md`). A `moved` this cloud does not keep already is refused 403
  `handover_disabled` before anything is written, from a device or a station (no chain is handed over any more); a chain
  that moved before keeps its entries, their idempotent re-submission and its reset by receipts. `ALLOW_MOVED_FOR_TESTS=1`
  is the tests' cloud's alone (`test/harness.ts` `allowMoved`), never a deployed var. Conditional `DELETE /v1/workspaces/:id/lock?genesis=...&head=...`
  on a moved lock (`kind === "moved"`), and on a linear one whenever the body carries `resets` (without it, clients
  from before receipts still clear by genesis and head), acts as defense-in-depth against stale/buggy clients: it
  requires 1..64 Ed25519-verified station reset receipts (`stillfail-lock-reset-v1:<ws>:<station>:<genesis>:<at>`)
  from allowed workspace stations (`fullStationsIn` or pre-move lock stations — non-member or rig receipts fail 409)
  and atomically re-verifies head and station authorization inside SQLite `transactionSync`. Plaintext moved-workspace
  statement bodies never enter `cloud/` (they stay workspace-only per `pion/rules/AGENTS.md`), so Cloud cannot derive the
  moved station roster; full moved-roster completeness (`lackingOf === 0`, verified receipts from EVERY in-force
  `inForce.f.stations` member, post-DELETE re-check) and per-station fail-closed pinning are enforced by Client Core
  and stations. A linear lock on keeps the roster: a role (`setRole`), another member or added email out, a whole
  station it holds out are refused 409 (`lock_role_required`, `lock_member_required`, `lock_station_required`) until
  a device signs it there, lest the cloud's roster part from the stations'; leaving, and a managed station its provider
  deleted, go at once. Once a chain moved (`moved` its last entry) whether it is on is said in its root's log: its
  `locked` stays true, only an invitation raising a member's role refused by it (as by any lock).
- Admin API keys (`sfa_`, `src/admin.ts`) default to `["read"]` on `POST /v1/admin/keys`, require explicit `scopes` on
  `POST /v1/admin/keys/scoped` (used by scoped consoles so older rolled-back servers fail 404 before writing), reject
  `/v1/admin/keys*` unconditionally for API keys, and fail closed (`403 insufficient_scope`) for any route not
  explicitly mapped in `adminRouteScope` — add every new `/v1/admin/*` route there in the same change. Single-sided Cloudflare Access config (`ACCESS_TEAM_DOMAIN` xor
  `ACCESS_AUD`) fails closed without falling back to `ADMIN_EMAIL`, and `apple_`/`pw-` accounts are never console admins.
  `POST /v1/admin/hub/rotate-key` refuses 409 `rotation_in_progress` while a previous key is still in its 24 h grace
  window unless `{ force: true }`, and `POST /v1/admin/move/export` requires `MOVING` (passed through from the process
  environment by `selfhost/config.ts` too, unset by default).
- One cloud answers as the other product too (`src/guests.ts`: still.fail's accounts moved into
  monoid's cloud, each app keeping its name): still.fail's hosts stay in still.fail's account, its API
  Worker forwarding there (`FORWARD_TO`), monoid's answering a forwarded request as still.fail's (`GUESTS`, under
  `FORWARD_SECRET`). The move itself is `src/move.ts`, run by `.github/workflows/move-cloud.yml`.
- `selfhost/` runs the same Workers on workerd outside Cloudflare (its README.md). Its config is made from the
  wrangler files, so a Worker, Durable Object, var or route added there is self-hosted too; a binding of a kind it has
  no stand-in for (only R2 and send_email have one) needs one there. Whatever names the cloud stays a var, never a
  host written in code: a self-hosted cloud's names are only known as it runs. `pnpm side` (side/selfhost.test.ts,
  the side run's) runs it on workerd for real, signing in through an SMTP relay and an OpenID provider.
- The control plane's contract is shared with Comma (AFK-surf/Cue): `station/src/cloud/provider.ts` holds what differs.
  A change to a station-facing route keeps both working.
- Tests run in Miniflare with everything outside mocked: `pnpm run types && pnpm run check && pnpm test`, one file
  `pnpm exec tsx --test test/<file>.test.ts` (or `pnpm test test/<file>.test.ts`). `pnpm test` is `test/run.ts`: it
  bundles the tests' Workers once for every file (`test/bundles.ts`) and, on Linux, gives them a temporary directory
  in memory, where the Durable Objects' SQLite syncs cost nothing. What the Directory tells after a change answers is
  waited for with `h.settled()` (test/harness.ts), never a while; a socket is read after `h.heard(ws)`, never after a ping of a
  test's own (what a station says on its socket is answered by a call to the Directory, later than a pong).
  `test/dev.ts` runs every Worker locally (`docs/development.md`). Deploying is main's pipeline's, never by hand
  from a branch.
