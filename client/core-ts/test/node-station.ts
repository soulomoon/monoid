// The stand-in station the core's tests ask (`./harness.ts`) for the modes the station's own Node code answers in this
// process: `harness-lock` (station/src/cloud/state.ts `Cloud`, mesh/serve.ts's admission and `/lock` routes,
// mesh/device-builds.ts) and `harness-core-routes` (api/routes/board.ts, presets.ts, stars.ts over
// sessions/board-drafts.ts and sessions/presets.ts). The same ops and answers as the stand-in processes: what goes in
// and what comes out is passed through JSON (a Map or Set as its entries), as a line between processes would be.
// The stations' clock (station/src/ops/fibers.ts `wall`) is the `nowMs` the test last said.
import { mock } from "node:test";
import { Cloud, writeState } from "../../../station/src/cloud/state.ts";
import { deviceBuildsOf } from "../../../station/src/mesh/device-builds.ts";
import { inLock, inLockBringing, lockPartRoute, lockRoute, movedTooOld, personChainsOf, refusalOf, sawBuild } from "../../../station/src/mesh/serve.ts";
import { wall } from "../../../station/src/ops/fibers.ts";
import type { Route } from "../../../station/src/api/admin.ts";
import type { Request } from "../../../station/src/api/request.ts";
import { BUILD_HEADER } from "../../../station/src/api/oldest.ts";
import { routes as boardRoutes } from "../../../station/src/api/routes/board.ts";
import { routes as presetRoutes } from "../../../station/src/api/routes/presets.ts";
import { routes as starRoutes } from "../../../station/src/api/routes/stars.ts";
import { BoardDrafts } from "../../../station/src/sessions/board-drafts.ts";
import { Presets, readPresetsFile } from "../../../station/src/sessions/presets.ts";
import { LockRefusal } from "../../../shared/lock.ts";
import { join } from "node:path";

type Json = any;

let nowMs = 0;
mock.method(wall, "now", () => nowMs);
const nowSecs = () => Math.floor(nowMs / 1000);

/// `v` as a line between processes carries it.
export function wire(v: unknown): Json {
  if (v === undefined) return null;
  return JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof Map ? [...x.entries()] : x instanceof Set ? [...x.values()] : x instanceof Error ? x.message : x)));
}

const opt = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

// ── harness-lock ──

function lockOps(): (op: string, a: Json) => Json {
  const stations = new Map<number, Cloud>();
  let next = 0;
  const station = (a: Json): Cloud => {
    const c = stations.get(a.handle);
    if (c === undefined) throw new Error(`no lock station handle ${a.handle}`);
    return c;
  };
  const refused = (c: Cloud, a: Json, hello: unknown, e: unknown): Json => {
    if (!(e instanceof LockRefusal)) throw e;
    return { ok: false, refusal: true, message: e.message, body: refusalOf(c, hello, a.device, e, undefined, opt(a.sub)) };
  };
  return (op, a) => {
    switch (op) {
      case "setClock":
        return true;
      case "create": {
        writeState(a.data, a.state);
        stations.set(++next, new Cloud(a.data, false));
        return { handle: next };
      }
      case "takeLock": {
        const t = station(a).keepLock(a.entries ?? [], opt(a.ws), a.fork === true);
        return { taken: t.taken, off: t.off, refusal: t.refusal?.message ?? null };
      }
      case "lockKept":
        return station(a).lockKept(opt(a.ws));
      case "lockAfter":
        return station(a).lockAfter(typeof a.seq === "number" ? a.seq : -1, opt(a.ws));
      case "chain": {
        const c = station(a).chain(opt(a.ws));
        return c === null ? null : { state: c.state, waiting: false };
      }
      case "locked": {
        const l = station(a).locked(opt(a.ws));
        return l === null ? null : { state: l.state, waiting: l.waiting === true };
      }
      case "bodiesAll":
        return [...station(a).bodies(opt(a.ws)).all().entries()];
      case "takeBodies":
        return station(a).takeBodies(opt(a.ws), a.bodies ?? []);
      case "lockRoute": {
        const [status, body] = lockRoute(station(a), a.method, a.query ?? [], Buffer.from(a.body ?? ""), a.viewer);
        return { status, body };
      }
      case "lockPartRoute": {
        const [status, body] = lockPartRoute(station(a), a.part, a.method, Buffer.from(a.body ?? ""), a.viewer);
        return { status, body };
      }
      case "inLock":
      case "inLockBringing": {
        const c = station(a);
        const hello = a.hello ?? null;
        try {
          const out = op === "inLock" ? inLock(c, a.admitted, a.role, a.device, hello) : inLockBringing(c, a.admitted, a.role, a.device, hello);
          return { ok: true, viewer: out.viewer };
        } catch (e) {
          return refused(c, a, hello, e);
        }
      }
      case "personChainsEvery":
        return personChainsOf(station(a)).every();
      case "personChainsOf":
        return personChainsOf(station(a)).of(a.sub);
      case "personChainsKeep":
        personChainsOf(station(a)).keep(a.genesis, a.entries ?? [], opt(a.ws));
        return true;
      case "sawBuild":
        return sawBuild(station(a), a.viewer, a.build === null || a.build === undefined ? {} : { [BUILD_HEADER]: a.build });
      case "deviceBuildsSaw":
        deviceBuildsOf(station(a)).saw(a.device, a.build ?? null, typeof a.nowSec === "number" ? a.nowSec : nowSecs());
        return true;
      case "movedTooOld":
        return movedTooOld(station(a), { workspace: a.ws } as never, a.build ?? null);
      case "close": {
        station(a).close();
        stations.delete(a.handle);
        return true;
      }
      default:
        throw new Error(`unknown op ${op}`);
    }
  };
}

// ── harness-core-routes ──

type Site = { routes: Route[]; told: string[]; presets?: Presets; legacy: boolean };

/// What `routes` answer a request, as the station's admin API matches one: by its method and the path's pattern.
async function routed(routes: Route[], r: Request): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  for (const route of routes) {
    const m = route.method === r.method ? route.pattern.exec(r.path) : null;
    if (m === null) continue;
    return (await route.handle(r, m.slice(1) as never)) as never;
  }
  return { status: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: `no route ${r.method} ${r.path}` }) };
}

/// A preset as a station from before lists it: none of `owner`, `rev`, `home`.
const before = (p: Record<string, unknown>) => {
  const { owner: _o, rev: _r, home: _h, ...rest } = p;
  return rest;
};

function coreRouteOps(): (op: string, a: Json) => Promise<Json> {
  const sites = new Map<number, Site>();
  let next = 0;
  const site = (a: Json): Site => {
    const s = sites.get(a.handle);
    if (s === undefined) throw new Error(`no site handle ${a.handle}`);
    return s;
  };
  const presetsOf = (a: Json): Presets => {
    const p = site(a).presets;
    if (p === undefined) throw new Error("handle is not a presets site");
    return p;
  };
  return async (op, a) => {
    switch (op) {
      case "createBoard": {
        const rows = new Map<string, string>();
        const told: string[] = [];
        const drafts = new BoardDrafts({
          store: () => ({ boardDrafts: (w, s) => rows.get(`${w}/${s}`) ?? null, putBoardDrafts: (w, s, d) => void rows.set(`${w}/${s}`, d) }),
          dir: () => join(a.data, "board-files"),
          uploads: () => join(a.data, "uploads"),
          now: () => nowMs,
        });
        sites.set(++next, { routes: boardRoutes({ drafts, told: () => told.push("boardDrafts") }), told, legacy: false });
        return { handle: next };
      }
      case "createPresets": {
        const presets = new Presets(() => a.home, () => nowMs, { station: () => a.stationId, workspace: () => a.workspace, stationName: (s) => s });
        const stars = new Map<string, string>();
        const told: string[] = [];
        const routes = a.legacy === true
          ? [
            { method: "GET", pattern: /^\/presets$/, handle: async () => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ presets: (await presets.list(null)).map((p) => before(p as never)), candidates: [], clones: [] })) }) },
            ...presetRoutes({ presets, reposDir: () => a.repos }).filter((r) => r.method !== "GET" && !String(r.pattern).includes("kept") && !String(r.pattern).includes("clone")),
          ]
          : [
            ...presetRoutes({ presets, reposDir: () => a.repos, changed: () => told.push("presets") }),
            ...starRoutes({ kept: { modelStars: (w, s) => stars.get(`${w}/${s}`) ?? null, putModelStars: (w, s, t) => void stars.set(`${w}/${s}`, t) }, told: () => told.push("stars") }),
          ];
        sites.set(++next, { routes, told, presets, legacy: a.legacy === true });
        return { handle: next };
      }
      case "request": {
        const s = site(a);
        const raw = String(a.path ?? "");
        const at = raw.indexOf("?");
        const path = at < 0 ? raw : raw.slice(0, at);
        const search = at < 0 ? "" : raw.slice(at);
        const query: [string, string][] = Array.isArray(a.query) ? a.query : [...new URLSearchParams(search)];
        const body = typeof a.bodyBase64 === "string" ? Buffer.from(a.bodyBase64, "base64") : Buffer.from(a.body ?? "");
        s.told.length = 0;
        const ans = await routed(s.routes, { method: a.method, path, query, search, headers: {}, body, viewer: a.viewer, lang: a.lang ?? "en" } as Request);
        const told = [...s.told];
        s.told.length = 0;
        const bytes = ans.body === undefined || ans.body === null ? Buffer.alloc(0) : Buffer.from(ans.body as never);
        return { status: ans.status, headers: ans.headers ?? {}, bodyBase64: bytes.toString("base64"), told };
      }
      case "presetsKept":
        return presetsOf(a).kept(a.ws ?? null, a.who);
      case "presetsList":
        return presetsOf(a).list(a.ws ?? null);
      case "presetsGet":
        return presetsOf(a).get(a.ws ?? null, a.presetId);
      case "presetsAdd":
        return presetsOf(a).add(a.ws ?? null, a.input, a.email, a.sub ?? "");
      case "presetsDelete":
        await presetsOf(a).delete(a.ws ?? null, a.presetId, a.who ?? undefined);
        return true;
      case "readPresetsFile":
        return readPresetsFile(a.home, a.station);
      case "close":
        sites.delete(a.handle);
        return true;
      default:
        throw new Error(`unknown op ${op}`);
    }
  };
}

/// The answerer of `builder`'s ops here, or null where this process answers none of them.
export function nodeStation(builder: string): ((op: string, params: Json) => Promise<Json>) | null {
  const answer = builder === "harness-lock" ? lockOps() : builder === "harness-core-routes" ? coreRouteOps() : null;
  if (answer === null) return null;
  return async (op, params) => {
    const a = wire(params);
    if (typeof a?.nowMs === "number") nowMs = a.nowMs;
    return wire(await answer(op, a));
  };
}
