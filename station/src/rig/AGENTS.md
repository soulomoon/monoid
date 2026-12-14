# Task-only stations (rigs) (for agents)

## Whole vs. rig mode

- A station can be whole (`full`), task-only (`tasks` / `rig`), or mixed across multiple workspaces (e.g., whole in WS A and task-only in WS B). A pure-rig process (`RigLive`) runs only when every workspace the machine belongs to is task-only; a mixed-mode station runs `StationLive` with `RigSide` mounted so rig-mode workspaces enforce rig grants, explicit peer method allowlists, and refuse member HTTP connections while full-mode workspaces operate normally.
- Both modes share one release and one station list. Enroll directly as a rig with `enroll --rig <owner personal lock hash>`, join additional workspaces as a rig (`enroll --join --rig <hash>`, `POST /workspaces/join`, or `rig.join`), or switch modes per workspace in the app without reinstalling. Apps do not connect to rigs directly: workspace stations report rig status (`station/src/rigs/`).

## Ownership and mode switching

- A whole station may be converted to a rig in a workspace by the member who added it or by any workspace owner or admin; whoever converts it becomes the rig's owner in that workspace. An existing rig is never taken over: only its owner changes its grants, settings, devices, or converts it back to whole, and converting back also requires workspace owner or admin permission (regular members cannot add a whole station). `cloud/src/directory/stations.ts` `setStationMode` enforces this per workspace because the machine does not know who added it.
- Changing mode requires two matching signals per workspace, never one alone:
  1. An out-of-band machine request (kept for 1 hour): whole to rig via `POST /mode` from a member's device carrying their lock hash to pin, or rig to whole via the owner's signed `rig.full`.
  2. The control plane listing the new mode under that same owner (`station/src/cloud/presence.ts`).
- Before switching a workspace from whole to rig, stop agents for that workspace (or all agents, connects, and jobs if no full workspaces remain) (`station/src/sessions/agents.ts`). Keep existing chats in the database, hidden until the station becomes whole in that workspace again.

## Signed grants and moved workspaces

- A chat uses a rig only with a statement signed by the rig owner's personal lock (`client/core-ts/src/rig-form.ts`): a fixed or idle-timed grant, a revocation, or 免批准 (open to every chat in the workspace). The rig verifies signatures against its pinned lock itself. Neither cloud nor another station can bypass this.
- Across a launcher's handover the next process holds the grants it read as it started and answers, tells and admits nothing by them until the previous process is gone and they are read again (`station/src/rig/module.ts` `beforeServe`, `station/src/rig/grants.ts` `reload`), because the previous one may still take a grant back or turn 免批准 on. A rig process writes and clears the mark of who holds the data directory (`hub.json`, `station/src/ops/previous.ts`) as a station does, so the process after it knows to wait.
- In safe mode, stations accept a rig only after its owner signs for it (`station/src/rigs/adds.ts`) or the lock already lists it.
- A rig that joined before safe mode was turned on pins no workspace lock. Its owner's add names one (`AddBody.lock`), and the rig names it to pin only when a key on its owner's personal lock signed it (the add, or `pin` beside a workspace-lock-signed add). It never replaces a lock already pinned or named (`station/src/rig/grants.ts` `added`, `station/src/rig/module.ts`).
- In a moved workspace (or while an unpinned/pending joined rig awaits its workspace lock), the rig admits control-plane-listed workspace peers strictly on a least-privilege bootstrap surface (`station/src/mesh/peer.ts` `bootstrapPeer` / `answerLockBootstrap`):
  - Only `rig.added` (verified against the owner's pinned personal lock before persisting; dual-signature outer workspace-key `signed` is held ephemerally and promoted only after workspace-lock verification via `addRefusal`), `rig.proof`, and head-only (`fork: false`, `reveal: false`) `lock.person.{kept,heads,offer,put}` + `lock.bodies.{kept,offer}` are admitted.
  - Bootstrap personal-log writes are scoped to geneses named/bound by this workspace's pinned lock (pre-binding offers are staged ephemerally on `Cloud.bootstrapStaged`, never touching shared `PersonChains`/`heard` until bound by workspace bodies, and cleared once `!syncingMoved`). Stations excluded by an in-force `station.remove` (`Cloud.outOf`) are never admitted.
  - Once verified in the effective workspace lock, normal peer membership takes over (`station/test/rig-moved.test.ts`, `station/test/rig-bootstrap-admission.test.ts`).

## Minimal rig surface and attached devices

- A rig never sends requests to stations in the workspace it is a rig of. It only pushes notifications (`RIG_TELLS` and `task.changed` in `station/src/mesh/peer.ts`). The one exception is a request naming another workspace of its own (`as`), where it is a whole station: a station that hears outsiders answers it as one (chats shared across workspaces, `station/src/xshare/index.ts`), and one that does not refuses it. It says `rig.hello` only as it attaches or its workspaces change, not after a network blip, so a station brings what waits for a rig (an approved grant, `rig_outbox`) again itself: with a backoff after a failure while something waits, and at once as the rig answers station_list or a chat asks again (`station/src/rigs/carry.ts`). Nothing waiting, no timer runs.
- Every rig method requires a grant unless listed in `UNGATED` (`station/src/rig/module.ts`), which is restricted to reading back and stopping work a chat already started there. Never add new methods to `UNGATED` for convenience.
- Devices requiring owner approval attach to a rig and are signed by its owner (`client/core-ts/src/rig-form.ts` `DeviceBody`). `station/src/rig/grants.ts` stores and checks device grants (granted alone, with the rig, or 免批准).
