// The agents' search: what a few words find in the workspace, on every station of it at once: chats,
// messages, execution history, services and tasks, skills and memory, profiles, looked through as they are then. Each
// station answers for its own (`search.query`, asked over the mesh as session.read is), with the links of its chats.
import type { Asker, Group, Hit } from "./match.ts";
import type { Search } from "./search.ts";
import type { Tool } from "../tools/mcp.ts";
import { Refused } from "../mesh/bus.ts";
import { skillTools } from "./skills.ts";
import { wall } from "../ops/fibers.ts";

/// What another station is asked.
export const SEARCH = "search.query";
/// How long an explicitly named station has to answer before it is said not to have.
export const WAIT_MS = 20_000;
/// How long each peer has to answer during an all-station fan-out before it is skipped so offline or stalled peers do
/// not block every workspace search for 20 s; callers can still ask any skipped station alone for the full WAIT_MS.
export const FANOUT_WAIT_MS = 6_000;
/// How long an unreachable peer (no active mesh connection when fan-out fails) is skipped on subsequent all-station
/// fan-outs, avoiding repeated multi-second dials on back-to-back searches. Cleared on inbound traffic or direct retry.
export const UNREACHABLE_COOLDOWN_MS = 60_000;
/// What is said of each kind at most, and of each hit.
const SHOWN = 5;
const TEXT_CHARS = 200;

const KINDS = ["chat", "message", "history", "job", "skill", "memory", "profile", "file"];
/// Kinds kept level across every station of a workspace (`share/memory.ts`): searched on this station alone unless
/// the caller names another station explicitly, avoiding duplicate hits and slow peer waits.
const SYNCED_KINDS = new Set(["skill", "memory"]);

export type SearchDeps = {
  search: Search;
  readSkill(workspace: string | undefined, name: string, file: string): Promise<string> | string;
  /// The workspace a session's chat is in (null: the station's home one) and whether that is the station's home one.
  workspaceOf(session: string): { workspace: string; home: boolean } | null;
  /// A chat's link (`…/o/<workspace>/<station>/<key>`), the one to give people.
  link(session: string): string | undefined;
  /// The other stations of the workspace, by id and name.
  stations(workspace: string): Promise<{ id: string; name: string; here: boolean }[]>;
  ask(station: string, request: Record<string, unknown>): Promise<any>;
  /// Whether this station currently holds a live connection to `station` (optional; distinguishes slow live peers from
  /// unreachable/offline ones when deciding fan-out cooldown).
  connected?(station: string): boolean;
  /// Subscribe to inbound traffic from peers so a newly reachable peer leaves fan-out cooldown immediately.
  onPeerHeard?(cb: (station: string) => void): void;
  /// Test clock override (defaults to `wall.now`).
  now?(): number;
  /// Every station of `workspace` online asked `request` at once (the hub's `fanout.ask`, mesh/hub-client.ts), each
  /// one's answer by its id; null where there is no such way (each is asked, as ever).
  fanout?(workspace: string, request: any, timeoutMs: number): Promise<Record<string, { ok: any } | { error: string; code?: string }> | null>;
  waitMs?: number;
  fanoutWaitMs?: number;
  unreachableCooldownMs?: number;
};

/// Each hit with the link of its chat, where it is in one.
function linked(groups: Group[], link: (session: string) => string | undefined): Group[] {
  return groups.map((g) => ({ ...g, hits: g.hits.map((h) => (typeof h.chat === "string" && link(h.chat) ? { ...h, link: link(h.chat) } : h)) }));
}

/// What `request` asks of this station from another (`ws`: the workspace it was asked in; none: the home one).
export async function searchForPeer(deps: Pick<SearchDeps, "search" | "link">, request: any, ws: string | null, home: string | null): Promise<unknown> {
  const query = typeof request?.query === "string" ? request.query : "";
  const asked = Array.isArray(request?.kinds) ? request.kinds.filter((k: unknown): k is string => typeof k === "string") : [];
  // All of them, the execution history too, when none is named.
  const kinds = asked.length > 0 ? asked : KINDS;
  const limit = typeof request?.limit === "number" ? request.limit : SHOWN;
  const asker: Asker = { workspace: ws ?? home ?? "", home: ws === null || ws === home, scopes: ["write"] };
  const found = await deps.search.query(query, asker, { kinds, limit });
  return { groups: linked(found.groups, deps.link), building: found.building };
}

const one = (text: string) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > TEXT_CHARS ? `${flat.slice(0, TEXT_CHARS)}…` : flat;
};

const time = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const aTime = (v: unknown): v is number => typeof v === "number" && v > 0 && v < 8.64e15;

/// What a profile has left as its station last read it (the reader's search_quota.pion), in a few words.
function quotaSaid(q: any): string | null {
  if (q === null || typeof q !== "object" || typeof q.state !== "string") return null;
  const parts: string[] = q.state === "ok" ? [] : [one(q.state)];
  for (const w of Array.isArray(q.windows) ? q.windows : []) {
    if (typeof w?.leftPercent !== "number") continue;
    const length = w.kind === "rolling" && typeof w.minutes === "number" ? (w.minutes % 1440 === 0 ? `${w.minutes / 1440} d` : `${Math.round(w.minutes / 6) / 10} h`) : (w.kind ?? w.label);
    const name = [w.group, w.scope, length].filter((s) => typeof s === "string" && s !== "").map(one).join(" ");
    parts.push(`${name !== "" ? `${name} ` : ""}${w.leftPercent}% left${aTime(w.resetsAt) ? ` (resets ${time(w.resetsAt)})` : ""}`);
  }
  if (q.unlimited === true) parts.push("unlimited credits");
  else if (typeof q.balance === "string") parts.push(`balance ${one(q.balance)}`);
  if (parts.length === 0) return null;
  return `quota${aTime(q.checkedAt) ? ` read ${time(q.checkedAt)}` : ""}: ${parts.join("; ")}`;
}

function hitLine(h: Hit): string {
  const where: string[] = [];
  if (typeof h.chatTitle === "string" && h.chatTitle !== "") where.push(`in “${h.chatTitle}”`);
  if (typeof h.link === "string") where.push(String(h.link));
  if (typeof h.seq === "number") where.push(`message #${h.seq}`);
  if (typeof h.index === "number") where.push(`history #${h.index}`);
  if (typeof h.job === "string") where.push(`job ${h.job}${typeof h.port === "number" ? ` (port ${h.port})` : ""}`);
  if (typeof h.path === "string") where.push(String(h.path));
  if (h.archived === true) where.push("archived");
  const quota = h.kind === "profile" ? quotaSaid(h.quota) : null;
  if (quota !== null) where.push(quota);
  const at = typeof h.at === "number" ? ` (${new Date(h.at).toISOString().slice(0, 16).replace("T", " ")} UTC)` : "";
  const title = h.title !== "" ? `${h.title}: ` : "";
  return `- ${title}${one(h.text)}${at}${where.length > 0 ? ` — ${where.join(", ")}` : ""}`;
}

function said(name: string, groups: Group[], station: string): string {
  if (groups.length === 0) return `## ${name}\nNothing found.`;
  const parts = groups.map((g) => {
    const left = g.left ? `\n- … ${g.left} older sessions' history not looked through (out of time): narrow the words, or ask this station alone` : "";
    const more = g.more && !g.left ? "\n- … more: ask with kinds=[\"" + g.kind + "\"] and a higher limit" : "";
    return `### ${g.kind}\n${g.hits.map((h) => hitLine(h) + (g.kind === "skill" && typeof h.skill === "string" ? ` — read with skill_read ${JSON.stringify({ station, name: h.skill })}` : "")).join("\n")}${more}${left}`;
  });
  return `## ${name}\n${parts.join("\n")}`;
}

export function searchTools(deps: SearchDeps): Tool[] {
  const now = deps.now ?? (() => wall.now());
  const singleWaitMs = deps.waitMs ?? WAIT_MS;
  const fanoutWaitMs = deps.fanoutWaitMs ?? FANOUT_WAIT_MS;
  const cooldownMs = deps.unreachableCooldownMs ?? UNREACHABLE_COOLDOWN_MS;
  /// Peer ids that failed to connect during an all-station fan-out, skipped on further fan-outs until `until`.
  const unreachableUntil = new Map<string, number>();
  deps.onPeerHeard?.((peer) => {
    unreachableUntil.delete(peer);
  });
  const isConnected = (stationId: string) => deps.connected?.(stationId) === true;
  const inCooldown = (stationId: string, at: number): boolean => {
    const until = unreachableUntil.get(stationId);
    if (until === undefined) return false;
    if (until <= at || isConnected(stationId)) {
      unreachableUntil.delete(stationId);
      return false;
    }
    return true;
  };
  return [
    ...skillTools(deps),
    {
      name: "search",
      description:
        "Search everything in this workspace, on all its stations at once: chats (titles, archived ones too), every message, agents' execution histories, services and tasks, skills and memory, profiles, and the files on each station's machine (names and what they say). Words are matched anywhere in the text, case aside; every word must match. Results are grouped by station and kind, with chat links to give people or read with chat_read and session_history; a skill found is read in full with skill_read. Skill stillfail-chats says more.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "The words to find (at most 200 characters)." },
          kinds: { type: "array", items: { type: "string", enum: KINDS }, description: "Only these kinds. Left out: all." },
          limit: { type: "integer", description: `At most this many of each kind on each station (default ${SHOWN}, at most 50).` },
          station: { type: "string", description: "Only this station, by its name or id. Left out: every station of the workspace." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      run: async (session, args) => {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (query === "") throw new Error("query is required");
        if (query.length > 200) throw new Error("a search is at most 200 characters");
        const asked = Array.isArray(args.kinds) ? args.kinds.filter((k): k is string => typeof k === "string") : [];
        const kinds = asked.length > 0 ? asked : KINDS;
        const limit = Math.max(1, Math.min(typeof args.limit === "number" ? Math.floor(args.limit) : SHOWN, 50));
        const place = deps.workspaceOf(session);
        if (place === null) throw new Error("unknown session");
        const only = typeof args.station === "string" ? args.station.trim().toLowerCase() : "";
        let stations: { id: string; name: string; here: boolean }[] = [];
        try {
          stations = await deps.stations(place.workspace);
        } catch {
          // In no workspace's mesh yet: this station alone.
        }
        if (!stations.some((s) => s.here)) stations.unshift({ id: "", name: "this station", here: true });
        const remoteKinds = only === "" ? kinds.filter((k) => !SYNCED_KINDS.has(k)) : kinds;
        const chosen = only !== ""
          ? stations.filter((s) => s.id.toLowerCase() === only || s.name.toLowerCase() === only)
          : remoteKinds.length === 0
            ? stations.filter((s) => s.here)
            : stations;
        if (chosen.length === 0) throw new Error(`no station ${JSON.stringify(args.station)} in this workspace`);
        const isFanout = only === "";
        const peerTimeoutMs = isFanout ? fanoutWaitMs : singleWaitMs;
        const timeoutMsg = isFanout
          ? `did not answer within ${Math.round(peerTimeoutMs / 1000)} s; ask this station alone`
          : `did not answer within ${Math.round(peerTimeoutMs / 1000)} s`;
        // (through the hub: every station online asked in one request, one asleep or away said so, none waited on)
        const request = { method: SEARCH, session, workspace: place.workspace, query, kinds: remoteKinds, limit };
        const viaHub = isFanout && deps.fanout && chosen.some((s) => !s.here)
          ? await deps.fanout(place.workspace, request, peerTimeoutMs).catch(() => null)
          : null;
        const parts = await Promise.all(
          chosen.map(async (s) => {
            const name = s.here ? `${s.name} (this station)` : s.name;
            try {
              if (s.here) {
                const found = await deps.search.query(query, { ...place, scopes: ["write"] }, { kinds, limit });
                return said(name, linked(found.groups, deps.link), s.id || s.name);
              }
              if (viaHub !== null) {
                const got = viaHub[s.id];
                if (got === undefined) return `## ${name}\nNot searched: not connected to the workspace's hub now; ask this station alone`;
                if ("error" in got) return `## ${name}\nNot searched: ${got.code === "sleeping" ? "asleep; ask this station alone to wake it" : got.error}`;
                return said(name, Array.isArray(got.ok?.groups) ? got.ok.groups : [], s.id);
              }
              if (isFanout && inCooldown(s.id, now())) {
                return `## ${name}\nNot searched: unreachable recently; ask this station alone to retry`;
              }
              const answer = await wall.within(peerTimeoutMs, deps.ask(s.id, request), timeoutMsg);
              unreachableUntil.delete(s.id);
              return said(name, Array.isArray(answer?.groups) ? answer.groups : [], s.id);
            } catch (error) {
              // A refusal is the peer answering: it is reachable, whatever cooldown it had ends.
              if (error instanceof Refused) unreachableUntil.delete(s.id);
              else if (isFanout && cooldownMs > 0 && !isConnected(s.id)) {
                unreachableUntil.set(s.id, now() + cooldownMs);
              }
              return `## ${name}\nNot searched: ${(error as Error).message}`;
            }
          }),
        );
        return `Search for ${JSON.stringify(query)}:\n\n${parts.join("\n\n")}`;
      },
    },
  ];
}
