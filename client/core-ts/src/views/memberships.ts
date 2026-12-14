// One station in several workspaces, as the clients show it: which stations of the viewer's
// other workspaces could be added to this one, the workspaces a station is in, and `station.join`, which adds one.
//
// Topics:
//   joinable {workspace}     the stations to pick in 添加 station: those of a workspace (its home one or one it joined)
//                            the viewer is an owner or admin of, not in this workspace already; from what is held of
//                            the viewer's workspaces only (nothing is asked for it)
//   memberships {station}    the workspaces the station is in (its `GET /workspaces`), for the owners and admins of the
//                            workspace it is addressed in: read while a page shows it, kept by its address
// Calls:
//   station.join {workspace, station, name?}   the station (its address in one of its workspaces) added to
//                            `workspace`: an enrollment made there, then the station told to join with it, over that link
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import { handlers } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { encode } from "../ops.ts";
import type { Topic } from "../protocol.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import { markOf, places, type Place } from "./xshare.ts";
import { enrolled, safeMode, takeInJoined } from "./lock.ts";
import { down } from "./views.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

type Of = Extract<Call, { kind: "stationJoin" }>;

/// What is held of a station's workspaces (the `memberships` record, by its address): its `GET /workspaces`; `old`: a
/// station from before several workspaces (it has no such route).
type Held = { workspaces: J[]; canJoin: boolean } | { old: true };

const RECORD = "memberships";

/// Why a station's workspaces could not be read this run, by core and address.
const failures = new WeakMap<Inner, Map<string, string>>();
const failed = (inner: Inner): Map<string, string> => {
  let m = failures.get(inner);
  if (!m) failures.set(inner, (m = new Map()));
  return m;
};

const manager = (role: string | null) => role === "owner" || role === "admin";

/// A workspace's stations as the cloud lists them there (held), or null while it is not read.
function stationsOf(inner: Inner, workspace: string): J[] | null {
  const v = inner.data.shared({ topic: "workspace", workspace });
  return isObject(v) && Array.isArray(v.stations) ? v.stations : null;
}

/// A workspace's rigs as the cloud lists them there (held), or null while it is not read.
function rigsOf(inner: Inner, workspace: string): J[] | null {
  const v = inner.data.shared({ topic: "workspace", workspace });
  return isObject(v) ? arr(v.rigs) : null;
}

/// The name of a station's home workspace, when it is one of the viewer's: the one listing it but not as joined. None
/// where the station's home is this workspace, or one the viewer is not in.
export function homeName(inner: Inner, workspace: string, id: string): string | null {
  for (const p of places(inner)) {
    if (p.id === workspace) continue;
    const s = stationsOf(inner, p.id)?.find((s) => get(s, "id") === id);
    if (s !== undefined && get(s, "joined") !== true) return p.name;
  }
  return null;
}

/// The `joinable` topic.
export function joinable(inner: Inner, workspace: string): J {
  const all = places(inner);
  const hereRole = all.find((p) => p.id === workspace)?.role ?? null;
  const isManagerHere = manager(hereRole);
  const canAddTasksHere = isManagerHere || hereRole === "member";
  if (!canAddTasksHere) return { offered: false, loading: false, items: [] };

  const here = new Set([
    ...(stationsOf(inner, workspace) ?? []),
    ...(rigsOf(inner, workspace) ?? []),
  ].map((s) => get(s, "id")));
  const others = all.filter((p) => p.id !== workspace);
  let loading = stationsOf(inner, workspace) === null;
  // A station in any workspace with security mode joins only workspaces in it too: listed, not to be picked, saying so.
  // (each by the lock this device holds there, the cloud's word only where it holds none: views/lock.ts `safeMode`)
  const locked = safeMode(inner, workspace);
  let lockedById: Map<string, string> | null = null;
  const lockedElsewhere = (id: string): string | null => {
    if (locked) return null;
    if (lockedById === null) {
      lockedById = new Map();
      for (const q of others) {
        if (!safeMode(inner, q.id)) continue;
        for (const s of stationsOf(inner, q.id) ?? []) {
          const sid = str(get(s, "id"));
          if (sid !== null && !lockedById.has(sid)) lockedById.set(sid, q.name);
        }
        for (const r of rigsOf(inner, q.id) ?? []) {
          const rid = str(get(r, "id"));
          if (rid !== null && !lockedById.has(rid)) lockedById.set(rid, q.name);
        }
      }
    }
    return lockedById.get(id) ?? null;
  };

  let hasSource = false;
  const items: J[] = [];
  const seen = new Set<string>();

  // First collect full stations from other workspaces the viewer manages.
  for (const p of others) {
    if (!manager(p.role)) continue;
    hasSource = true;
    const stations = stationsOf(inner, p.id);
    if (stations === null) {
      loading = true;
      continue;
    }
    for (const s of stations) {
      const id = str(get(s, "id"));
      if (id === null || here.has(id) || seen.has(id)) continue;
      seen.add(id);
      // As its link finds it, as every list of stations says it: still.fail cloud lists no `online` of its own.
      inner.stations.seen.read(`${p.id}/${id}`, "link");
      const online = !down(inner.stations.link(`${p.id}/${id}`)?.state ?? { state: "offline" });
      const lockedWsName = lockedElsewhere(id);
      const needsLock = lockedWsName !== null;
      items.push({
        station: `${p.id}/${id}`,
        id,
        name: str(get(s, "name")) ?? id,
        ...(str(get(s, "emoji")) ? { emoji: get(s, "emoji") } : {}),
        ...(str(get(s, "icon")) ? { icon: get(s, "icon") } : {}),
        workspace: p.id,
        workspaceName: p.name,
        ...markOf(p, "workspace"),
        online,
        rig: false,
        canFull: isManagerHere,
        line: needsLock ? t("core-views.joinable.needsLock", { workspace: lockedWsName }) : `${p.name} · ${online ? t("core-views.joinable.online") : t("core-views.joinable.offline")}`,
        ...(needsLock ? { needsLock: true } : {}),
      });
    }
  }

  // Then collect tasks-only stations (rigs) owned by the viewer in any other workspace (no manager role required there).
  for (const p of others) {
    if (p.role === "viewer") continue;
    const rigs = rigsOf(inner, p.id);
    if (rigs === null) continue;
    const owner = inner.workspaces.owner(p.id);
    if (owner === null) continue;
    const rigViews = arr(inner.rigs?.value(p.id)?.rigs);
    const rigViewById = new Map<string, J>();
    for (const rv of rigViews) {
      const rid = str(get(rv, "id"));
      if (rid !== null && !rigViewById.has(rid)) rigViewById.set(rid, rv);
    }
    let wsAnyOnline: boolean | null = null;
    const anyOnlineInWs = (): boolean => {
      if (wsAnyOnline === null) {
        const ps = stationsOf(inner, p.id) ?? [];
        wsAnyOnline = ps.some((st) => {
          const sid = str(get(st, "id"));
          if (sid === null) return false;
          inner.stations.seen.read(`${p.id}/${sid}`, "link");
          return !down(inner.stations.link(`${p.id}/${sid}`)?.state ?? { state: "offline" });
        });
      }
      return wsAnyOnline;
    };
    for (const r of rigs) {
      if (get(r, "owner") !== owner) continue;
      hasSource = true;
      const id = str(get(r, "id"));
      if (id === null || here.has(id) || seen.has(id)) continue;
      seen.add(id);
      const rv = rigViewById.get(id);
      const online = rv !== undefined && typeof rv.reached === "boolean" ? rv.reached : anyOnlineInWs();
      const lockedWsName = lockedElsewhere(id);
      const needsLock = lockedWsName !== null;
      items.push({
        station: `${p.id}/${id}`,
        id,
        name: str(get(r, "name")) ?? id,
        ...(str(get(r, "emoji")) ? { emoji: get(r, "emoji") } : {}),
        ...(str(get(r, "icon")) ? { icon: get(r, "icon") } : {}),
        workspace: p.id,
        workspaceName: p.name,
        ...markOf(p, "workspace"),
        online,
        rig: true,
        canFull: false,
        line: needsLock
          ? t("core-views.joinable.needsLock", { workspace: lockedWsName })
          : `${p.name} · ${t("web-pages.rigs.mode.tasks")} · ${online ? t("core-views.joinable.online") : t("core-views.joinable.offline")}`,
        ...(needsLock ? { needsLock: true } : {}),
      });
    }
  }

  return { offered: hasSource && canAddTasksHere, loading, items };
}

/// Whether the viewer manages the station (or rig) at `address`: an owner or admin of the workspace it is addressed in,
/// its home one or one it joined alike.
function manages(inner: Inner, address: string, all: Place[] = places(inner)): boolean {
  const at = address.indexOf("/");
  if (at < 0) return false;
  const workspace = address.slice(0, at);
  const id = address.slice(at + 1);
  const has = stationsOf(inner, workspace)?.some((s) => get(s, "id") === id) === true
    || rigsOf(inner, workspace)?.some((r) => get(r, "id") === id) === true;
  return has && manager(all.find((p) => p.id === workspace)?.role ?? null);
}

/// Whether `address` is a tasks-only rig (not a full station) in its addressed workspace.
function isRigOnly(inner: Inner, address: string): boolean {
  const at = address.indexOf("/");
  if (at < 0) return false;
  const workspace = address.slice(0, at);
  const id = address.slice(at + 1);
  const inStations = stationsOf(inner, workspace)?.some((s) => get(s, "id") === id) === true;
  const inRigs = rigsOf(inner, workspace)?.some((r) => get(r, "id") === id) === true;
  return inRigs && !inStations;
}

type OwnerView = { name: string; email: string };

function ownersOf(raw: unknown): OwnerView[] {
  return arr(raw).flatMap((o) => {
    const name = str(get(o, "name")) ?? "";
    const email = str(get(o, "email")) ?? "";
    return name !== "" || email !== ""
      ? [{ name, email }]
      : [];
  });
}

function workspaceOwnersFromHeld(inner: Inner, workspace: string): OwnerView[] {
  const v = inner.data.shared({ topic: "workspace", workspace });
  if (!isObject(v) || !Array.isArray(v.members)) return [];
  return v.members
    .filter((m) => isObject(m) && get(m, "role") === "owner")
    .map((m) => ({
      name: str(get(m, "name")) ?? "",
      email: str(get(m, "email")) ?? "",
    }))
    .filter((o) => o.name !== "" || o.email !== "");
}

function formatOwner(o: OwnerView): string {
  const name = o.name.trim();
  const email = o.email.trim();
  if (name !== "" && email !== "" && name.toLowerCase() !== email.toLowerCase()) {
    return `${name} (${email})`;
  }
  return name || email;
}

function formatOwnersText(owners: OwnerView[]): string {
  return owners.map(formatOwner).filter(Boolean).join(", ");
}

/// Station memberships reported by the cloud in `WorkspaceView.station_memberships`, or null when absent (older cloud).
/// Single-workspace stations are omitted from `station_memberships` to keep `WorkspaceView` compact; when the array is
/// present and a station of this workspace is absent from it, it belongs solely to this workspace.
function cloudMembershipsOf(inner: Inner, address: string): J[] | null {
  const at = address.indexOf("/");
  if (at < 0) return null;
  const workspace = address.slice(0, at);
  const id = address.slice(at + 1);
  const v = inner.data.shared({ topic: "workspace", workspace });
  if (!isObject(v)) return null;
  const sm = inner.data.workspaceMemberships(workspace) ?? v.station_memberships;
  if (!Array.isArray(sm)) return null;
  const entry = sm.find((e) => isObject(e) && get(e, "id") === id);
  if (isObject(entry) && Array.isArray(entry.workspaces) && entry.workspaces.length > 0) {
    return entry.workspaces;
  }
  return [{ workspace, workspace_name: str(v.name) ?? "", home: true, here: true }];
}

/// Maps one authoritative cloud `station_memberships` item (minimal peer projection: no peer workspace ID, alias, mark, mode, or owner sub).
function mapCloudMembership(inner: Inner, all: Place[], here: string, address: string, w: J): J | null {
  const rawWs = str(get(w, "workspace"));
  const isHere = get(w, "here") === true || rawWs === here;
  const workspace = isHere ? here : (rawWs ?? "");
  const nameRaw = str(get(w, "workspace_name")) ?? str(get(w, "workspaceName"));
  const place = workspace !== "" ? all.find((p) => p.id === workspace) : undefined;
  const name = place?.name ?? nameRaw ?? workspace;
  if (name === "") return null;
  const home = get(w, "home") === true;
  const rawMode = str(get(w, "mode"));
  const mode = isHere
    ? (isRigOnly(inner, address) ? "tasks" : "full")
    : (rawMode === "tasks" || rawMode === "full" ? rawMode : undefined);
  const line = t(
    home
      ? mode === "tasks" ? "core-views.memberships.homeTasks" : "core-views.memberships.home"
      : mode === "tasks" ? "core-views.memberships.joinedTasks" : "core-views.memberships.joined",
  );
  // Only show the viewer's own workspace mark (never peer workspace marks).
  const placeMark = markOf(place);
  const emoji = placeMark.emoji;
  const icon = placeMark.icon;
  const rawOwners = ownersOf(get(w, "owners"));
  const owners = rawOwners.length > 0 ? rawOwners : (isHere ? workspaceOwnersFromHeld(inner, here) : []);
  const ownersText = formatOwnersText(owners);
  return {
    workspace,
    name,
    ...(emoji ? { emoji } : {}),
    ...(icon ? { icon } : {}),
    stationName: "",
    home,
    here: isHere,
    ...(mode !== undefined ? { mode } : {}),
    line,
    ...(owners.length > 0 ? { owners, ownersText } : {}),
  };
}

/// Maps station-reported `GET /workspaces` rows into the station-authorized list (real IDs and modes, never station owners).
function stationWorkspacesOf(all: Place[], here: string, held: Held | undefined): J[] | undefined {
  if (held === undefined || "old" in held) return undefined;
  const list = held.workspaces.flatMap((w) => {
    const m = mapStationMembership(all, here, w);
    return m === null ? [] : [m];
  });
  list.sort((a, b) => Number(b.home) - Number(a.home));
  return list;
}

/// Maps one station-reported `GET /workspaces` entry on older clouds (never trusts station-supplied owners).
function mapStationMembership(all: Place[], here: string, w: J): J | null {
  const workspace = str(get(w, "workspace"));
  if (workspace === null) return null;
  const place = all.find((p) => p.id === workspace);
  const home = get(w, "home") === true;
  const mode = str(get(w, "mode")) === "tasks" ? "tasks" : "full";
  const line = t(
    home
      ? mode === "tasks" ? "core-views.memberships.homeTasks" : "core-views.memberships.home"
      : mode === "tasks" ? "core-views.memberships.joinedTasks" : "core-views.memberships.joined",
  );
  return {
    workspace,
    name: place?.name ?? str(get(w, "workspaceName")) ?? workspace,
    ...markOf(place),
    stationName: str(get(w, "name")) ?? "",
    home,
    here: workspace === here,
    mode,
    line,
  };
}

/// The `memberships` topic.
export function memberships(inner: Inner, address: string): J {
  const all = places(inner);
  const none = { manages: false, loading: false, canJoin: false, workspaces: [] };
  if (!manages(inner, address, all)) return none;
  const here = address.slice(0, address.indexOf("/"));
  const rigOnly = isRigOnly(inner, address);
  const cloudWs = cloudMembershipsOf(inner, address);
  const held = inner.data.record(RECORD, address) as Held | undefined;
  const stationWorkspaces = rigOnly ? undefined : stationWorkspacesOf(all, here, held);
  const error = failed(inner).get(address);
  if (cloudWs !== null) {
    const workspaces = cloudWs.flatMap((w) => {
      const m = mapCloudMembership(inner, all, here, address, w);
      return m === null ? [] : [m];
    });
    workspaces.sort((a, b) => Number(b.home) - Number(a.home));
    const canJoin = rigOnly ? false : held === undefined ? true : "old" in held ? false : held.canJoin;
    return {
      manages: true,
      loading: false,
      canJoin,
      workspaces,
      ...(stationWorkspaces !== undefined ? { stationWorkspaces } : {}),
    };
  }
  const wsView = inner.data.shared({ topic: "workspace", workspace: here });
  if (!isObject(wsView)) {
    return { ...none, manages: true, loading: true };
  }
  // Older cloud without authoritative `station_memberships`: explicitly mark full membership unavailable
  // rather than showing a partial or station-reported list as complete (and never fabricate a rig list).
  const unavailable = t("core-views.memberships.unavailable");
  if (rigOnly) {
    return { manages: true, loading: false, canJoin: false, unavailable, workspaces: [] };
  }
  if (held === undefined) {
    return { ...none, manages: true, loading: error === undefined, unavailable, ...(error !== undefined ? { error } : {}) };
  }
  if ("old" in held) return { ...none, manages: true, unavailable, error: t("core-misc.join.oldStation") };
  const workspaces = stationWorkspaces ?? [];
  return { manages: true, loading: false, canJoin: held.canJoin, unavailable, workspaces, stationWorkspaces: workspaces, ...(error !== undefined ? { error } : {}) };
}

const invalidate = (inner: Inner, address: string) => inner.store.invalidateAll((t) => t.topic === "memberships" && t.station === address);

/// What the station's admin API says of its workspaces, held.
function read(inner: Inner, address: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!manages(inner, address) || isRigOnly(inner, address)) return;
    const addr = StationAddr.parse(address);
    const answer = yield* Effect.result(inner.stations.requests.call(addr, "GET", "/workspaces", null, { quiet: true }));
    if (answer._tag === "Failure") {
      const e = answer.failure;
      // A station from before several workspaces: it is in its home one alone.
      if (e.status === 404) {
        failed(inner).delete(address);
        inner.data.put(RECORD, address, { old: true });
      } else failed(inner).set(address, e.message);
      invalidate(inner, address);
      return;
    }
    failed(inner).delete(address);
    inner.data.put(RECORD, address, { workspaces: arr(get(answer.success, "workspaces")), canJoin: get(answer.success, "canJoin") === true });
    invalidate(inner, address);
  });
}

/// What the station's refusal to join says, in words.
function joinError(e: CoreError): CoreError {
  const m = e.message;
  const as = (key: string, args?: Record<string, unknown>) => new CoreError(e.code, t(key, args), e.status);
  // A station from before several workspaces has no such route.
  if (e.status === 404) return as("core-misc.join.oldStation");
  if (e.status === 403) return as("core-misc.join.notManager");
  if (m.includes("more than one workspace yet")) return as("core-misc.join.oldCloud");
  if (m.includes("locked_workspace")) return as("core-misc.join.lockedTarget");
  if (m.includes("workspace is locked")) return as("core-misc.join.lockedStation");
  if (m.includes("too_many_stations")) return as("core-misc.join.tooMany");
  if (m.includes("too_many_rigs")) return as("core-misc.join.tooManyRigs");
  if (m.includes("enrollment_not_found")) return as("core-misc.join.expired");
  if (m.includes("rig_enrollment")) return as("core-misc.join.rigEnrollment");
  if (m.includes("station_enrollment")) return as("core-misc.join.stationEnrollment");
  return e.status === undefined ? e : as("core-misc.join.failed", { error: m });
}

/// `station.join`: an enrollment made in the workspace, as the account that reaches it; the station told to join with it,
/// over the link of its home workspace (or via signed `rig.join` when the source is a rig); then the workspaces read
/// again, so the station is listed in the one it joined.
function join(inner: Inner, c: Of, ctx: J): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const addr = yield* Effect.try({ try: () => StationAddr.parse(c.station), catch: (e) => e as CoreError });
    if (addr.workspace === c.workspace) return yield* Effect.fail(CoreError.invalid(t("core-misc.join.same")));
    const sub = inner.workspaces.owner(c.workspace);
    if (sub === null) return yield* Effect.fail(new CoreError("not_found", t("core-misc.account.no_access"), 404));
    const sourceInStations = stationsOf(inner, addr.workspace)?.some((s) => get(s, "id") === addr.station) === true;
    const sourceInRigs = rigsOf(inner, addr.workspace)?.some((r) => get(r, "id") === addr.station) === true;
    const sourceIsRig = sourceInRigs && !sourceInStations;
    const mode: "full" | "tasks" = sourceIsRig ? "tasks" : (c.mode === "tasks" ? "tasks" : "full");
    const rigName = sourceIsRig ? str(rigsOf(inner, addr.workspace)?.find((r) => get(r, "id") === addr.station)?.name) : null;
    const name = c.name ?? inner.cloudSync.nameOf(c.station) ?? rigName ?? addr.station;

    if (sourceIsRig) {
      // An existing rig joins another workspace in tasks-only mode via a signed rig.join relayed by a source station.
      const made = yield* enrolled(inner, sub, c.workspace, yield* inner.provider.request(sub, "POST", `/v1/workspaces/${encode(c.workspace)}/rigs/enrollments`, { name }, ctx), true);
      const token = str(get(made, "token"));
      if (token === null) return yield* Effect.fail(new CoreError("invalid", t("core-misc.join.noToken")));
      const lock = str(get(made, "lock"));
      const answer = yield* Effect.mapError(inner.rigs.join(addr.workspace, addr.station, c.workspace, token, lock), joinError);
      yield* inner.cloudSync.refreshAll();
      const joined = get(answer, "joined") ?? (str(get(answer, "workspace")) !== null
        ? { workspace: get(answer, "workspace"), workspaceName: get(answer, "workspace_name") ?? get(answer, "workspaceName"), name: get(answer, "name") ?? name }
        : null);
      return { joined };
    }

    if (mode === "tasks") {
      // A full station joins another workspace in tasks-only mode (mixed mode).
      const person = yield* inner.rigs.person(sub, c.workspace);
      const made = yield* enrolled(inner, sub, c.workspace, yield* inner.provider.request(sub, "POST", `/v1/workspaces/${encode(c.workspace)}/rigs/enrollments`, { name }, ctx), true);
      const token = str(get(made, "token"));
      if (token === null) return yield* Effect.fail(new CoreError("invalid", t("core-misc.join.noToken")));
      const lock = str(get(made, "lock"));
      const body = lock === null ? { token, rig: true, person } : { token, lock, rig: true, person };
      const answer = yield* Effect.mapError(inner.stations.requests.call(addr, "POST", "/workspaces/join", body, { ctx }), joinError);
      inner.data.put(RECORD, c.station, { workspaces: arr(get(answer, "workspaces")), canJoin: get(answer, "canJoin") === true });
      invalidate(inner, c.station);
      yield* inner.cloudSync.refreshAll();
      readSoon(inner, c.station);
      return { joined: get(answer, "joined") ?? null };
    }

    // A locked workspace's enrollment names its lock's head as this device has it: the station pins that lock there.
    const made = yield* enrolled(inner, sub, c.workspace, yield* inner.provider.request(sub, "POST", `/v1/workspaces/${encode(c.workspace)}/enrollments`, { name }, ctx));
    const token = str(get(made, "token"));
    if (token === null) return yield* Effect.fail(new CoreError("invalid", t("core-misc.join.noToken")));
    const lock = str(get(made, "lock"));
    const answer = yield* Effect.mapError(inner.stations.requests.call(addr, "POST", "/workspaces/join", lock === null ? { token } : { token, lock }, { ctx }), joinError);
    // Then taken into that lock, where this device may sign it in; else that workspace's owner confirms it by its code.
    if (lock !== null) yield* Effect.ignore(takeInJoined(inner, sub, c.workspace, addr.station), { log: "Unhandled", message: "joined taken in" });
    inner.data.put(RECORD, c.station, { workspaces: arr(get(answer, "workspaces")), canJoin: get(answer, "canJoin") === true });
    invalidate(inner, c.station);
    // Listed in the workspace it joined.
    yield* inner.cloudSync.refreshAll();
    readSoon(inner, c.station);
    return { joined: get(answer, "joined") ?? null };
  });
}

/// Reads a station's workspaces behind what a page shows (one read at a time for it: the scheduler folds asks).
const readSoon = (inner: Inner, address: string) => inner.scheduler.enqueue(address, `${address} memberships`, Priority.shown, read(inner, address));

/// Whether this station should fetch `GET /workspaces`: always for managed full stations on older clouds without
/// `station_memberships`, and on newer clouds when the full station is online (so the profile editor receives
/// station-authorized workspace IDs and modes without dialing offline stations or tasks-only rigs).
function shouldReadStation(inner: Inner, address: string): boolean {
  if (!manages(inner, address) || isRigOnly(inner, address)) return false;
  return cloudMembershipsOf(inner, address) === null || inner.stations.online(address);
}

/// Fingerprint of a station's cloud memberships and per-workspace full/rig mode across held workspaces.
/// Changes on join/leave, home transfer, peer workspace rename, or mode transitions (full <-> tasks) in any
/// workspace the viewer holds, without firing on unrelated workspace edits.
function membershipFingerprint(inner: Inner, address: string): string {
  const at = address.indexOf("/");
  if (at < 0) return "";
  const id = address.slice(at + 1);
  const cw = cloudMembershipsOf(inner, address);
  const cloudPart = cw === null
    ? "none"
    : cw.map((w) => `${str(get(w, "workspace_name")) ?? str(get(w, "workspaceName")) ?? ""}|${get(w, "home") === true ? "1" : "0"}|${get(w, "here") === true ? "1" : "0"}`).join(";");
  const modesPart = places(inner)
    .map((p) => {
      const inStations = stationsOf(inner, p.id)?.some((s) => get(s, "id") === id) === true;
      const inRigs = rigsOf(inner, p.id)?.some((r) => get(r, "id") === id) === true;
      return inStations || inRigs ? `${p.id}:${inStations ? "f" : ""}${inRigs ? "r" : ""}` : "";
    })
    .filter(Boolean)
    .join(";");
  return `${cloudPart}##${modesPart}`;
}

export function install(inner: Inner): void {
  handlers.stationJoin = (_inner, call, _progress, _at, ctx) => join(inner, call as Of, ctx);
  // The stations whose workspaces a page shows.
  const live = new Set<string>();
  // Last seen membership/mode fingerprint per live station, so joining, leaving, home transfer, or mode changes
  // refresh `stationWorkspaces` on an online station without re-reading on unrelated workspace updates.
  const fingerprints = new Map<string, string>();
  // What is listed in each workspace changed: who manages which (one shown that was not known to be managed is read
  // now). What shows the workspaces reads them as it is made.
  inner.data.onChange((topic) => {
    if (topic.topic !== "workspace") return;
    for (const address of live) {
      invalidate(inner, address);
      const fp = membershipFingerprint(inner, address);
      const changed = fingerprints.get(address) !== fp;
      if (changed) fingerprints.set(address, fp);
      if (shouldReadStation(inner, address) && ((inner.data.record(RECORD, address) === undefined && !failed(inner).has(address)) || changed)) {
        readSoon(inner, address);
      }
    }
  });
  inner.membershipsBack = (address: string) => {
    if (!live.has(address)) return;
    if (shouldReadStation(inner, address)) readSoon(inner, address);
  };
  inner.membershipsHint = (workspace: string) => {
    for (const address of live) {
      if (address.startsWith(`${workspace}/`) && shouldReadStation(inner, address)) {
        readSoon(inner, address);
      }
    }
  };
  inner.router.owners.push(owner(inner, live, fingerprints));
}

function owner(inner: Inner, live: Set<string>, fingerprints: Map<string, string>): Owner {
  return {
    owns: (t: Topic) => t.topic === "joinable" || t.topic === "memberships",
    start: (t: Topic) => {
      if (t.topic !== "memberships") return;
      const address = t.station as string;
      live.add(address);
      fingerprints.set(address, membershipFingerprint(inner, address));
      if (shouldReadStation(inner, address)) {
        readSoon(inner, address);
      }
    },
    stop: (t: Topic) => {
      if (t.topic === "memberships") {
        const address = t.station as string;
        live.delete(address);
        fingerprints.delete(address);
      }
    },
    compute: (t: Topic) => (t.topic === "joinable" ? { ok: joinable(inner, t.workspace as string) } : { ok: memberships(inner, t.station as string) }),
  };
}
