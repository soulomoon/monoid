// The connects of a station that is down, as the stations up know them (their overview's `connectDirectory`,
// station/src/connects/directory.ts `shownClaim`): shown in the connects' list and on a connect's page so an owner or
// admin can take one over to a station up (`connect.takeover`), and the stations a connect may go to.
// (Pion core: pion/client-core/packages/present/src/connect_directory.pion, the same rules.)

import * as present from "../present.ts";
import { arr, get, isObject, str } from "../util.ts";

// biome-ignore lint/suspicious/noExplicitAny: JSON as the overview says it
type J = any;

/// A station of the scope as these rules read it: `full` where it runs connects (neither `tasks` nor a rig).
export type DirectoryStation = { address: string; id: string; name: string; online: boolean; full: boolean };

/// One connect of the directory: its id and origin (`<id>@<origin>`), what its row shows, the station holding it and
/// its term.
export type DirectoryClaim = {
  id: string;
  origin: string;
  local: string;
  kind: string;
  name: string;
  botImage: string | null;
  team: string | null;
  mode: string;
  allowlist: J;
  holder: string;
  epoch: number;
};

/// A connect of a station that is down: its claim and the station holding it (its address, else `<scope>/<holder>`
/// where the workspace's view names no such station).
export type OfflineConnect = { claim: DirectoryClaim; station: string; stationName: string };

/// A claim as an overview says it, or null where it is not one (a Hub-hosted one never is: the Hub runs it).
export function claimOf(c: J): DirectoryClaim | null {
  if (!isObject(c)) return null;
  if (get(c, "hubHosted") === true || get(c, "station") === "hub") return null;
  const id = str(get(c, "id"));
  const origin = str(get(c, "origin"));
  const holder = str(get(c, "holder"));
  const epoch = get(c, "epoch");
  if (!id || !origin || !holder || holder === "hub" || typeof epoch !== "number" || !Number.isFinite(epoch)) return null;
  return {
    id,
    origin,
    local: str(get(c, "local")) ?? id,
    kind: str(get(c, "kind")) ?? "",
    name: str(get(c, "name")) ?? id,
    botImage: str(get(c, "botImage")) ?? null,
    team: str(get(c, "team")) ?? null,
    mode: str(get(c, "mode")) ?? "multi-session",
    allowlist: get(c, "allowlist") ?? null,
    holder,
    epoch,
  };
}

/// The connect kinds a station takes over (station/src/connects/workspace.ts `takeoverCredentials`: Slack's tokens,
/// a Feishu or Lark app's), the others refused.
export const TAKEOVER_KINDS = new Set(["slack", "feishu", "lark"]);

/// A connect's id as its holder names it (its own id where it made it, else `<id>@<origin>`): what its row and page
/// go by, the same whichever station up told of it, and what it is called again once its holder is back.
export const holderLocal = (claim: DirectoryClaim): string => (claim.origin === claim.holder ? claim.id : keyOf(claim.id, claim.origin));

/// A connect's key: `<id>@<origin>`. A station's own connect (`c.id` with no `@`) is of its own id.
export const keyOf = (id: string, origin: string): string => `${id}@${origin}`;
export const ownKey = (connectId: string, stationId: string): string => (connectId.includes("@") ? connectId : keyOf(connectId, stationId));

/// Of two claims of one connect, the one that stands: the higher term, then the one whose fields sort first (every
/// device keeps the same).
function better(a: DirectoryClaim, b: DirectoryClaim): DirectoryClaim {
  if (a.epoch !== b.epoch) return a.epoch > b.epoch ? a : b;
  const x = `${a.holder}\n${a.origin}\n${a.id}`;
  const y = `${b.holder}\n${b.origin}\n${b.id}`;
  return x <= y ? a : b;
}

/// The connects of the scope's stations that are down, of what the stations up say (`parts`: each station up's
/// connects and directory as its overview has them, by address; one not read is absent). A connect any station up
/// runs, or the Hub runs (`hubIds`: the Hub's connect ids, each the id it had on the station it was moved in from: its
/// `<id>@<origin>`, or its bare id where that station made it), is left out; so is one whose holder is up (its own
/// overview says it, or will once read). In the order the stations list them, then by name.
export function offlineConnects(
  stations: DirectoryStation[],
  parts: Map<string, { connects: J[]; directory: J[] }>,
  hubIds: Set<string>,
  scope: string,
): OfflineConnect[] {
  const running = new Set<string>();
  const best = new Map<string, DirectoryClaim>();
  for (const s of stations) {
    if (!s.online) continue;
    const part = parts.get(s.address);
    if (part === undefined) continue;
    for (const c of part.connects) {
      const id = str(get(c, "id"));
      if (id) running.add(ownKey(id, s.id));
    }
    for (const raw of part.directory) {
      const claim = claimOf(raw);
      if (claim === null) continue;
      const key = keyOf(claim.id, claim.origin);
      const was = best.get(key);
      best.set(key, was === undefined ? claim : better(was, claim));
    }
  }
  const byId = new Map(stations.map((s) => [s.id, s] as const));
  const order = new Map(stations.map((s, i) => [s.id, i] as const));
  const out: OfflineConnect[] = [];
  for (const [key, claim] of best) {
    if (running.has(key) || hubIds.has(key) || (claim.origin === claim.holder && hubIds.has(claim.id))) continue;
    const holder = byId.get(claim.holder);
    if (holder !== undefined && holder.online) continue;
    out.push({ claim, station: holder?.address ?? `${scope}/${claim.holder}`, stationName: holder?.name ?? claim.holder });
  }
  out.sort((a, b) => {
    const x = order.get(a.claim.holder) ?? stations.length;
    const y = order.get(b.claim.holder) ?? stations.length;
    return x !== y ? x - y : a.claim.name < b.claim.name ? -1 : a.claim.name > b.claim.name ? 1 : 0;
  });
  return out;
}

/// The stations a connect may go to (taken over, or moved before maintenance): full stations up, but `except`.
export function targetsOf(stations: DirectoryStation[], except?: string): { station: string; stationName: string }[] {
  return stations.filter((s) => s.online && s.full && s.address !== except && s.id !== except).map((s) => ({ station: s.address, stationName: s.name }));
}

/// A connect of the directory as its row and page show it (Connect, present.ts `connect`): what the directory says,
/// its connection offline; its runtime is not known, so nothing is said of it.
export function connectOfClaim(claim: DirectoryClaim): J {
  // (its kind as the station says it: Lark a Feishu connect of Lark's domain)
  const feishu = claim.kind === "feishu" || claim.kind === "lark";
  const shown = present.connect({
    id: holderLocal(claim),
    name: claim.name,
    kind: feishu ? "feishu" : claim.kind,
    mode: claim.mode,
    team: claim.team,
    botImage: claim.botImage,
    enabled: true,
    requireMention: true,
    bind: { runtime: "claude" },
    slack: { appToken: "", botToken: "" },
    ...(feishu ? { feishu: { appId: "", appSecret: "", domain: claim.kind === "lark" ? "lark" : "feishu", threads: false, directThreads: false } } : {}),
    connection: { state: "offline" },
    sessions: 0,
  });
  return { ...shown, runtimeText: "", runText: "" };
}

/// The down station's connect a page names (`station`, `id`): by the id its holder names it, else by `<id>@<origin>`,
/// never by a bare id of another origin.
export function offlineOf(offline: OfflineConnect[], station: string, id: string): OfflineConnect | undefined {
  return offline.find((o) => o.station === station && holderLocal(o.claim) === id) ?? offline.find((o) => o.station === station && keyOf(o.claim.id, o.claim.origin) === id);
}

/// The stations of a workspace's view as these rules read them.
export function directoryStations(stations: { address: string; id: string; name: string; online: boolean }[], wsStations: J): DirectoryStation[] {
  const notFull = new Set(
    (arr(wsStations) ?? [])
      .filter((x) => get(x, "mode") === "tasks" || get(x, "mode") === "rig")
      .map((x) => str(get(x, "id")))
      .filter((x): x is string => x !== undefined),
  );
  return stations.map((s) => ({ address: s.address, id: s.id, name: s.name, online: s.online, full: !notFull.has(s.id) }));
}
