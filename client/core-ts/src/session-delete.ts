// A chat deleted with the sub-chats it leads (连锁删除): what would go with it, read (`session.deletePreview {station,
// key}`), and it deleted with them (`session.delete {station, key, cascade: true, targets?, keptByPreview?}`). A chat
// deleted without `cascade` is ops.ts's one `DELETE /sessions/:key`, as it always was.
//
// The preview walks the stations from the chat's own, breadth first: each asked `POST /sessions/subchats` (a read,
// `stillfail-reads`) with remaining depth/node budgets (and `subchats: true` on hops > 0 so the remote station validates
// and includes each led sub-chat in `deletable` itself, carrying `expectedParentStation`/`expectedParent`/`createdAt`).
// `asked` and `emitted` are tracked separately per `(station, key)`. At most `HOPS_MOST` hops, `DEPTH_MOST` total depth,
// and `NODES_MOST` total sub-chats; anything cut by those limits increments `truncatedCount` and keeps the root. A batch
// 404 on a remote station with multiple keys splits into per-key reads so surviving siblings are not lost; an outdated
// root station sets `rootOutdated: true` without inflating `outdatedCount`.
//
// Deleting with them asks each other station `POST /sessions/delete {subchats}` at once, reconciling every requested
// target key against the response `deleted` list. The chat itself (`root`) is included on its own station only when
// preview saw no blockers (`!keptByPreview`) and every other station acknowledged every requested target (`left === 0`);
// otherwise the chat stays (`cascade_kept`) to be deleted again from the archive. No station deletes for another: the
// core asks each itself. pion/client-core cc_calls_session_delete.pion is 1:1 with it.
import { Effect } from "effect";
import type { Inner } from "./core.ts";
import { handlers } from "./core/execute.ts";
import type { Call } from "./core/calls.ts";
import { CoreError, asCoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { noRoute } from "./notice-code.ts";
import { encode } from "./ops.ts";
import { StationAddr } from "./station/addr.ts";
import { READS } from "./station/requests.ts";
import type { SpanContext } from "./trace.ts";
import { get, isObject } from "./util.ts";
import { ofAddress } from "./workspace.ts";

/// One target sub-chat in a plan: a plain key, or a key bound to its expected parent/creation stamp.
export type DeleteTarget =
  | string
  | {
    key: string;
    expectedParentStation?: string;
    expectedParent?: string;
    createdAt?: number;
  };

/// One station's part of a plan: its address, optional BFS hop, and the targets it deletes, leaves first.
export type DeleteGroup = { station: string; keys: DeleteTarget[]; hop?: number };

export type SessionDeleteCall =
  | { kind: "preview"; station: string; key: string }
  | { kind: "cascade"; station: string; key: string; targets: DeleteGroup[] | null; keptByPreview: boolean };

/// How many stations away from the chat's own a sub-chat is still looked for.
export const HOPS_MOST = 4;
/// Total depth across stations from the root chat.
export const DEPTH_MOST = 16;
/// How many sub-chats a plan holds at most across all stations.
export const NODES_MOST = 512;

/// What a station from before `/sessions/subchats` and `/sessions/delete` answers them.
const before = (e: CoreError) => e.status === 405 || e.status === 501 || (e.status === 404 && noRoute(e));

const missing = (field: string) => CoreError.invalid(t("core-misc.params.missing", { field }));

function textOf(params: unknown, field: string): string {
  const v = get(params, field);
  if (typeof v !== "string" || v === "") throw missing(field);
  return v;
}

function targetKey(t: DeleteTarget): string {
  return typeof t === "string" ? t : t.key;
}

function parseTarget(v: unknown): DeleteTarget | null {
  if (typeof v === "string") return v === "" ? null : v;
  if (!isObject(v)) return null;
  const key = get(v, "key");
  if (typeof key !== "string" || key === "") return null;
  const eps = get(v, "expectedParentStation");
  const ep = get(v, "expectedParent");
  const createdAt = get(v, "createdAt");
  if (eps !== undefined && typeof eps !== "string") return null;
  if (ep !== undefined && typeof ep !== "string") return null;
  if (createdAt !== undefined && (typeof createdAt !== "number" || !Number.isFinite(createdAt))) return null;
  if (eps === undefined && ep === undefined && createdAt === undefined) return key;
  return {
    key,
    ...(eps !== undefined ? { expectedParentStation: eps } : {}),
    ...(ep !== undefined ? { expectedParent: ep } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

/// `targets` as a plan gave them: each `{station, keys}` of the chat's workspace, keys strings or target objects.
function targetsOf(params: unknown, ws: string): DeleteGroup[] | null {
  const v = get(params, "targets");
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) throw missing("targets");
  const out: DeleteGroup[] = [];
  for (const g of v) {
    const station = get(g, "station");
    const rawKeys = get(g, "keys");
    const rawHop = get(g, "hop");
    if (typeof station !== "string" || !Array.isArray(rawKeys)) throw missing("targets");
    if (rawHop !== undefined && (typeof rawHop !== "number" || !Number.isInteger(rawHop) || rawHop < 0)) throw missing("targets");
    const keys: DeleteTarget[] = [];
    for (const k of rawKeys) {
      const parsed = parseTarget(k);
      if (parsed === null) throw missing("targets");
      keys.push(parsed);
    }
    StationAddr.parse(station);
    if (ofAddress(station) !== ws) throw missing("targets");
    out.push(rawHop !== undefined ? { station, keys, hop: rawHop } : { station, keys });
  }
  return out;
}

export function parseSessionDelete(name: string, params: unknown): SessionDeleteCall | null {
  if (name === "session.deletePreview") {
    const station = textOf(params, "station");
    StationAddr.parse(station);
    return { kind: "preview", station, key: textOf(params, "key") };
  }
  if (name === "session.delete" && get(params, "cascade") === true) {
    const station = textOf(params, "station");
    StationAddr.parse(station);
    return {
      kind: "cascade",
      station,
      key: textOf(params, "key"),
      targets: targetsOf(params, ofAddress(station)),
      keptByPreview: get(params, "keptByPreview") === true,
    };
  }
  return null;
}

export function install(): void {
  handlers.sessionDelete = (inner, call, _progress, _at, ctx) => {
    const c = (call as Extract<Call, { kind: "sessionDelete" }>).call;
    return c.kind === "preview" ? preview(inner, c.station, c.key, ctx) : cascade(inner, c, ctx);
  };
}

const count = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s !== "") : []);

type AskEntry = { key: string; depth: number };

/// What deleting `key` on `station` would take with it (the module's head).
export function preview(inner: Inner, station: string, key: string, ctx: SpanContext | null): Effect.Effect<Record<string, unknown>, CoreError> {
  return Effect.gen(function* () {
    const ws = ofAddress(station);
    const gen = inner.store.authGen.workspaceAuthGen(ws);
    const rootNorm = `${station}\u0001${key}`;
    const askedSet = new Set<string>([rootNorm]);
    const emittedSet = new Set<string>([rootNorm]);
    // (targets grouped by BFS hop then station; emitted in reverse hop order max..1 then hop 0 root station last)
    const hopGroups = new Map<number, Map<string, DeleteTarget[]>>([[0, new Map([[station, []]])]]);
    let maxHop = 0;
    let nodes = 0;
    let rootOutdated = false;
    const sum = { running: 0, unarchived: 0, protected: 0, independent: 0, unreachable: 0, outdated: 0, truncated: 0 };

    const askStation = (at: string, keys: string[], hop: number, maxDepth: number, maxNodes: number) =>
      Effect.result(Effect.flatMap(
        Effect.try({ try: () => inner.stations.link(at)?.addr ?? StationAddr.parse(at), catch: asCoreError }),
        (addr) => inner.stations.requests.call(
          addr,
          "POST",
          "/sessions/subchats",
          hop > 0 ? { keys, subchats: true, maxDepth, maxNodes } : { keys, maxDepth, maxNodes },
          { quiet: true, ctx, headers: [[READS, "1"]], guard: () => inner.store.authGen.workspaceAuthGen(ws) === gen },
        ),
      ));

    const consumeItems = (at: string, hop: number, depthByKey: Map<string, number>, res: unknown, next: Map<string, AskEntry[]>) => {
      const items = get(res, "items");
      if (hop > maxHop) maxHop = hop;
      let byStation = hopGroups.get(hop);
      if (!byStation) {
        byStation = new Map();
        hopGroups.set(hop, byStation);
      }
      for (const item of Array.isArray(items) ? items : []) {
        if (!isObject(item)) continue;
        const root = get(item, "root");
        const baseDepth = typeof root === "string" ? (depthByKey.get(root) ?? 0) : 0;
        const group = byStation.get(at) ?? [];
        const rawDeletable = get(item, "deletable");
        for (const raw of Array.isArray(rawDeletable) ? rawDeletable : []) {
          const parsed = parseTarget(raw);
          if (parsed === null) continue;
          const dk = targetKey(parsed);
          const k = `${at}\u0001${dk}`;
          if (emittedSet.has(k)) continue;
          if (nodes >= NODES_MOST) {
            sum.truncated++;
            continue;
          }
          emittedSet.add(k);
          askedSet.add(k);
          nodes++;
          group.push(parsed);
        }
        if (group.length > 0) byStation.set(at, group);
        sum.running += count(get(item, "runningCount"));
        sum.unarchived += count(get(item, "unarchivedCount"));
        const kept = get(item, "protected");
        sum.protected += count(get(kept, "held")) + count(get(kept, "moving"));
        sum.independent += count(get(item, "independentCount"));
        const truncCount = count(get(item, "truncatedCount")) + count(get(item, "truncated"));
        if (truncCount > 0) sum.truncated += truncCount;
        else if (get(item, "truncated") === true) sum.truncated++;
        const remote = get(item, "remote");
        for (const r of Array.isArray(remote) ? remote : []) {
          const there = get(r, "station");
          const session = get(r, "session");
          if (typeof there !== "string" || there === "" || there.includes("/") || typeof session !== "string" || session === "") continue;
          const addr = `${ws}/${there}`;
          const k = `${addr}\u0001${session}`;
          if (askedSet.has(k)) continue;
          const step = count(get(r, "depth")) || 1;
          const nextDepth = baseDepth + step;
          if (nextDepth >= DEPTH_MOST) {
            sum.truncated++;
            continue;
          }
          askedSet.add(k);
          const ks = next.get(addr) ?? [];
          ks.push({ key: session, depth: nextDepth });
          next.set(addr, ks);
        }
      }
    };

    let asks = new Map<string, AskEntry[]>([[station, [{ key, depth: 0 }]]]);
    for (let hop = 0; asks.size > 0; hop++) {
      if (hop > HOPS_MOST) {
        for (const entries of asks.values()) sum.truncated += entries.length;
        break;
      }
      const remainingNodes = NODES_MOST - nodes;
      if (remainingNodes <= 0) {
        for (const entries of asks.values()) sum.truncated += entries.length;
        break;
      }
      const next = new Map<string, AskEntry[]>();
      const asked = [...asks];
      const said = yield* Effect.all(
        asked.map(([at, entries]) => {
          const minDepth = entries.reduce((m, e) => Math.min(m, e.depth), DEPTH_MOST);
          const maxDepth = Math.max(1, DEPTH_MOST - minDepth);
          return askStation(at, entries.map((e) => e.key), hop, maxDepth, remainingNodes);
        }),
        { concurrency: "unbounded" },
      );
      if (inner.store.authGen.workspaceAuthGen(ws) !== gen) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      for (let i = 0; i < asked.length; i++) {
        const [at, entries] = asked[i]!;
        const got = said[i]!;
        const depthByKey = new Map(entries.map((e) => [e.key, e.depth]));
        if (got._tag === "Failure") {
          const e = got.failure;
          if (hop === 0) {
            if (before(e)) {
              rootOutdated = true;
              continue;
            }
            return yield* Effect.fail(e);
          }
          if (e.status === 404 && !noRoute(e)) {
            if (entries.length > 1) {
              // (batch 404 on a remote station: split per key so surviving siblings on the same station are not lost)
              const splits = yield* Effect.all(
                entries.map((entry) => askStation(at, [entry.key], hop, Math.max(1, DEPTH_MOST - entry.depth), Math.max(1, NODES_MOST - nodes))),
                { concurrency: "unbounded" },
              );
              if (inner.store.authGen.workspaceAuthGen(ws) !== gen) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
              for (let j = 0; j < entries.length; j++) {
                const sg = splits[j]!;
                if (sg._tag === "Failure") {
                  const se = sg.failure;
                  if (se.status === 404 && !noRoute(se)) continue;
                  if (before(se)) sum.outdated++;
                  else sum.unreachable++;
                } else {
                  consumeItems(at, hop, depthByKey, sg.success, next);
                }
              }
            }
            continue;
          }
          if (before(e)) sum.outdated += entries.length;
          else sum.unreachable += entries.length;
          continue;
        }
        consumeItems(at, hop, depthByKey, got.success, next);
      }
      asks = next;
    }
    // (reverse hop order: hop = max .. 1 first, then hop = 0 root station last so children always go before parents)
    const targets: DeleteGroup[] = [];
    for (let h = maxHop; h >= 1; h--) {
      const byStation = hopGroups.get(h);
      if (!byStation) continue;
      for (const [at, keys] of byStation) {
        if (keys.length > 0) targets.push({ station: at, keys, hop: h });
      }
    }
    targets.push({ station, keys: hopGroups.get(0)?.get(station) ?? [], hop: 0 });
    let remoteCount = 0;
    for (const g of targets) if (g.station !== station) remoteCount += g.keys.length;
    return {
      station,
      key,
      targets,
      deletableCount: nodes,
      remoteCount,
      runningCount: sum.running,
      unarchivedCount: sum.unarchived,
      protectedCount: sum.protected,
      independentCount: sum.independent,
      unreachableCount: sum.unreachable,
      outdatedCount: sum.outdated,
      truncatedCount: sum.truncated,
      rootOutdated,
    };
  });
}

/// Reconcile a `POST /sessions/delete` response against the exact keys requested: unacknowledged keys count as left.
function reconcile(resp: unknown, requested: readonly DeleteTarget[]): { acked: number; left: number; deletedSet: Set<string> } {
  const deletedSet = new Set(isObject(resp) ? strings(get(resp, "deleted")) : []);
  let acked = 0;
  for (const item of requested) {
    if (deletedSet.has(targetKey(item))) acked++;
  }
  return { acked, left: requested.length - acked, deletedSet };
}

/// `key` deleted with what `c.targets` (else a preview read now) says goes with it (the module's head).
export function cascade(inner: Inner, c: Extract<SessionDeleteCall, { kind: "cascade" }>, ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    let targets: DeleteGroup[];
    let keptByPreview = c.keptByPreview;
    if (c.targets !== null) {
      targets = c.targets;
    } else {
      const plan = yield* preview(inner, c.station, c.key, ctx);
      targets = plan.targets as DeleteGroup[];
      keptByPreview =
        keptByPreview ||
        count(plan.protectedCount) > 0 ||
        count(plan.unreachableCount) > 0 ||
        count(plan.outdatedCount) > 0 ||
        count(plan.truncatedCount) > 0 ||
        plan.rootOutdated === true;
    }
    const own = targets.filter((g) => g.station === c.station && (g.hop === undefined || g.hop === 0)).flatMap((g) => g.keys);
    const waveMap = new Map<number, DeleteGroup[]>();
    for (const g of targets) {
      if (g.keys.length === 0) continue;
      if (g.station === c.station && (g.hop === undefined || g.hop === 0)) continue;
      const h = g.hop !== undefined && g.hop > 0 ? g.hop : 1;
      const list = waveMap.get(h) ?? [];
      list.push(g);
      waveMap.set(h, list);
    }
    const waveHops = [...waveMap.keys()].sort((a, b) => b - a);
    const asked = (station: string, body: Record<string, unknown>) =>
      inner.stations.perform({ target: { station }, method: "POST", path: "/sessions/delete", body, fallback: null, effect: { kind: "session", key: null } }, ctx);
    let deleted = 0;
    let left = 0;
    for (const h of waveHops) {
      const wave = waveMap.get(h)!;
      const said = yield* Effect.all(wave.map((g) => Effect.result(asked(g.station, { subchats: g.keys }))), { concurrency: "unbounded" });
      for (let i = 0; i < wave.length; i++) {
        const got = said[i]!;
        const reqKeys = wave[i]!.keys;
        if (got._tag === "Failure") {
          left += reqKeys.length;
          continue;
        }
        const rec = reconcile(got.success, reqKeys);
        deleted += rec.acked;
        left += rec.left;
      }
    }
    // (the chat itself only where preview had no blockers and every hop > 0 wave deleted all of its own;
    // when keeping root, still pass `root` with `keepRoot: true` so the root station anchors local parent-chain checks)
    const withRoot = !keptByPreview && left === 0;
    let rootKept = !withRoot;
    if (withRoot || own.length > 0) {
      const body: Record<string, unknown> = withRoot
        ? { root: c.key, subchats: own }
        : { root: c.key, keepRoot: true, subchats: own };
      const got = yield* Effect.result(asked(c.station, body));
      if (got._tag === "Failure") {
        // (its station from before the route, nothing of its own to go with it: deleted alone, as ever)
        if (withRoot && own.length === 0 && before(got.failure)) {
          yield* inner.stations.perform({ target: { station: c.station }, method: "DELETE", path: `/sessions/${encode(c.key)}`, body: null, fallback: null, effect: { kind: "session", key: c.key } }, ctx);
          return { deleted, rootKept: false };
        }
        if (deleted === 0 && !keptByPreview) return yield* Effect.fail(got.failure);
        left += own.length;
        rootKept = true;
      } else {
        const a = got.success;
        const rec = reconcile(a, own);
        deleted += rec.acked;
        left += rec.left;
        if (withRoot) {
          rootKept = !isObject(a) || get(a, "rootKept") === true || !rec.deletedSet.has(c.key) || rec.left > 0;
        }
      }
    }
    if (rootKept) {
      const msg = left > 0
        ? t("core-misc.sessionDelete.kept", { deleted: String(deleted), left: String(left) })
        : t("core-misc.sessionDelete.keptPreview", { deleted: String(deleted) });
      return yield* Effect.fail(new CoreError("cascade_kept", msg));
    }
    return { deleted, rootKept: false };
  });
}
