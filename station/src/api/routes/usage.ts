// What the agents spent, the machine's own sessions, the agents' memory and the machine itself
// (admin/mod.rs: GET /usage, /machine-sessions, /machine-sessions/:runtime/:id, /memory, /host), and what
// still.fail uses of the machine (GET /resources, POST /resources/processes/:pid/end).
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { agyMachineRoot } from "../../read/machine.ts";
import { catalog } from "../../accounts/catalog.ts";
import { type Request, type Answer, codedError, error, input, json, param, Refused, refusedAnswer, segment } from "../request.ts";
import { matchesIfNoneMatch, s1aTag, viewerScopeOf } from "../s1a-tag.ts";
import type { Route, Tools } from "../admin.ts";
import { cpus, totalmem } from "node:os";
import { NotEndable, type ResourceWatch } from "../../resources/watch.ts";
import { log } from "../../ops/log.ts";
import { wall } from "../../ops/fibers.ts";

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

/// `v.parse::<f64>().ok().map(|v| v as i64)`: Rust's float syntax (inf, infinity and nan too, any case), then as an i64
/// (NaN 0, beyond its range its ends, the fraction dropped). None when it does not read.
function number(r: Request, name: string): bigint | null {
  const v = param(r, name);
  if (v === undefined || !/^[+-]?(?:inf|infinity|nan|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)$/i.test(v)) return null;
  const body = v.replace(/^[+-]/, "").toLowerCase();
  const x = body === "nan" ? NaN : body === "inf" || body === "infinity" ? (v.startsWith("-") ? -Infinity : Infinity) : Number(v);
  if (Number.isNaN(x)) return 0n;
  if (x >= 2 ** 63) return I64_MAX;
  if (x < -(2 ** 63)) return I64_MIN;
  return BigInt(Math.trunc(x));
}

/// A page cursor is an exact SQLite i64. Going through a JavaScript number can skip rows above 2^53.
function cursorInteger(r: Request, name: string): bigint | null {
  const value = param(r, name);
  if (value === undefined) return null;
  if (!/^[+-]?\d{1,19}$/.test(value)) throw new Refused(400, `${name} must be an integer`);
  const n = BigInt(value);
  if (n < I64_MIN || n > I64_MAX) throw new Refused(400, `${name} is out of range`);
  return n;
}

/// A path segment (admin/mod.rs segment_decode): `+` stays itself there.

const MEMORY_KEYS = new Set(["changed", "tooLarge", "linkedSkill", "privateFile", "exists", "sharedSkill"].map((k) => `station.refused.memory.${k}`));

/// A page's write of the memory (share/memory.ts `edit`, `create`, `remove`) answered: a Refused with its code only for
/// this route's own (MEMORY_KEYS), the rest, as `input`'s, text alone.
async function memoryWrite(r: Request, tools: Tools, write: (memory: NonNullable<NonNullable<Tools["agents"]>["memory"]>, ws: string | null) => Promise<object>): Promise<Answer> {
  const memory = tools.agents?.memory;
  if (!memory) return codedError(503, "station starting", "station.refused.station.starting");
  if (r.viewer.home === false && typeof r.viewer.workspace !== "string") return error(400, "not a workspace id");
  try {
    const done = await write(memory, r.viewer.home === false ? (r.viewer.workspace as string) : null);
    return json(200, JSON.stringify({ ok: true, ...done }));
  } catch (e) {
    if (e instanceof Refused) return MEMORY_KEYS.has(e.errorCode?.key ?? "") ? refusedAnswer(e) : error(e.status, e.message);
    throw e;
  }
}

export const routes = (tools: Tools): Route[] => {
  const { read, host } = tools;
  return [
    // Sessions this machine's own Claude Code and Codex kept (in a terminal), to go on with one in a chat.
    { method: "GET", pattern: /^\/machine-sessions$/, handle: async (r: Request) => read(r, "machineSessions", agyMachineRoot(r.viewer)) },
    // One of them, to look at before going on with it: what was said, the latest `limit`. As the Rust matches its
    // segments (empty ones dropped, any after the third ignored).
    {
      method: "GET",
      pattern: /^\/+machine-sessions\/+([^/]+)\/+([^/]+)(?:\/.*)?$/,
      handle: async (r: Request, [runtime, id]: string[]) =>
        read(r, "machineSession", { ...agyMachineRoot(r.viewer), lang: r.lang, runtime: segment(runtime!), id: segment(id!), limit: param(r, "limit") }),
    },
    // The agents' memory, for the pages to show: the global one, and the shared skills (projects' memories among them).
    // A member of a workspace the station joined sees that workspace's.
    {
      method: "GET",
      pattern: /^\/memory$/,
      handle: async (r: Request): Promise<Answer> => {
        if (r.viewer.home !== false) return read(r, "memory", {});
        if (!tools.agents) return codedError(503, "station starting", "station.refused.station.starting");
        if (typeof r.viewer.workspace !== "string") return error(400, "not a workspace id");
        return read(r, "memory", { workspace: r.viewer.workspace });
      },
    },
    // A file of it as a person wrote it from the page (share/memory.ts `edit`): `{path, text, baseHash?,
    // resolveConflict?}`. Read-only members are refused before it (admin.ts `readOnlyMay`), as before the two below.
    {
      method: "PUT",
      pattern: /^\/memory$/,
      handle: (r: Request): Promise<Answer> => memoryWrite(r, tools, (memory, ws) => {
        const { path, text, baseHash, resolveConflict } = input(r);
        return memory.edit(ws, path, text, baseHash, resolveConflict);
      }),
    },
    // A team skill a person made from the page (share/memory.ts `create`): `{name, text}`, its SKILL.md.
    {
      method: "POST",
      pattern: /^\/memory$/,
      handle: (r: Request): Promise<Answer> => memoryWrite(r, tools, (memory, ws) => {
        const { name, text } = input(r);
        return memory.create(ws, name, text);
      }),
    },
    // A team skill, or a copy kept beside one, a person deleted from the page (share/memory.ts `remove`): `?path=`
    // (`skills/<name>` or `skills/<name>/SKILL.conflict-<station>.md`), `&baseHash=` the copy's version read.
    {
      method: "DELETE",
      pattern: /^\/memory$/,
      handle: (r: Request): Promise<Answer> => memoryWrite(r, tools, async (memory, ws) => {
        await memory.remove(ws, param(r, "path") ?? null, param(r, "baseHash") ?? null);
        return {};
      }),
    },
    // The machine's state, at most ten seconds old.
    {
      method: "GET",
      pattern: /^\/host$/,
      handle: async (r: Request): Promise<Answer> => {
        try {
          return json(200, JSON.stringify(await host.sample(r.lang)));
        } catch (e) {
          return error(500, (e as Error).message);
        }
      },
    },
    // Retired: old clients' route kept, without scanning.
  ];
};

const USAGE_ETAG_CACHE_CAP = 32;
/// The `asOf` a 304 of `GET /usage/workload` stands for: the asker moves the window it holds on to it, its buckets
/// unchanged (the Pion station's `WORKLOAD_AS_OF_HEADER`).
export const WORKLOAD_AS_OF_HEADER = "x-stillfail-as-of";
/// Workload windows answered, kept for a read again with nothing written since (`workloadTag`): at most this many.
const WORKLOAD_CACHE_CAP = 32;

/// A workload window's ETag: of its window and the asker, and of what it says but `asOf` (the read's own clock, moving
/// with every read of a window still running), so a window nothing was written to since is answered 304 (0 B) however
/// late it is asked again; `matches s1a_etag`'s `workload` in the Pion station (`member_ops.pion` `workload_tag`).
export function workloadTag(viewer: Parameters<typeof s1aTag>[1], extra: string, body: Buffer): string {
  let said: unknown;
  try {
    said = JSON.parse(body.toString("utf8"));
  } catch {
    return s1aTag("workload", viewer, extra, body);
  }
  const plain = said !== null && typeof said === "object" && !Array.isArray(said) ? { ...(said as Record<string, unknown>), asOf: null } : said;
  return s1aTag("workload", viewer, extra, JSON.stringify(plain));
}

/// Keeps `value` under `key` in a map held to `cap` entries, the one used longest ago going first.
function keepRecent<V>(cache: Map<string, V>, key: string, value: V, cap: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= cap) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

async function fileSig(path: string): Promise<string> {
  try {
    const s = await stat(path);
    return `${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}`;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "-" : "?";
  }
}

function namesSigOf(names: ReadonlyMap<string, string> | undefined): string {
  if (!names || names.size === 0) return "";
  const pairs: string[] = [];
  for (const [k, v] of names) pairs.push(`${k}=${v}`);
  pairs.sort();
  return createHash("sha256").update(pairs.join("\0")).digest("hex").slice(0, 12);
}

const USAGE_AUX_FILES = [
  ["config.json"],
  ["model-catalog.json"],
  ["move", "accounts-known.json"],
  ["remote-connects.json"],
  ["slack-names.json"],
  ["feishu-names.json"],
  ["comma-names.json"],
  ["group-names.json"],
  ["weixin-names.json"],
  ["telegram-names.json"],
] as const;

async function usageAuxSig(dataDir: string | undefined, names: ReadonlyMap<string, string> | undefined, isReading: boolean): Promise<string | null> {
  if (!dataDir) return null;
  const sigs = await Promise.all(USAGE_AUX_FILES.map((parts) => fileSig(join(dataDir, ...parts))));
  if (sigs.some((s) => s === "?")) return null;
  return `${isReading ? "1" : "0"}\0${sigs.join("\0")}\0${namesSigOf(names)}\0${catalog().version}`;
}

// Daily reads name at most 16 pages. Only an index for a full 60-day
// window can say that the dates it leaves out have no usage.
function validParts(parts: string): boolean {
  if (parts.length > 16 * 21) return false;
  const keys = parts.split(",");
  return keys.length <= 16 && new Set(keys).size === keys.length && keys.every((key) => {
    if (!/^\d{4}-\d\d-\d\d\.(0|[1-9]\d{0,8})$/.test(key)) return false;
    const day = key.slice(0, 10); // cap: YYYY-MM-DD before the part number
    const ms = Date.parse(day);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day; // cap: compare the date without the time
  });
}

/// GET /usage and /usage/workload, the usage part's (usage/module.ts): `reading`, whether the counter is still reading what was spent.
export const usageRoutes = ({ read, host, store, data, names }: Tools, reading: () => boolean): Route[] => {
  const etagCache = new Map<string, { etag: string; dbSig: string; auxSig: string }>();
  const workloadCache = new Map<string, { etag: string; dbSig: string; asOf: string; body: Buffer }>();
  return [
  // A bounded page of one session's original calls; aggregates remain a separate, statistics-only read.
  {
    method: "GET",
    pattern: /^\/usage\/calls\/([^/]+)\/?$/,
    handle: (r: Request, [session]: string[]) => read(r, "usageCalls", {
      session: segment(session!), from: String(cursorInteger(r, "from") ?? I64_MIN), to: String(cursorInteger(r, "to") ?? I64_MAX),
      beforeAt: String(cursorInteger(r, "beforeAt") ?? I64_MAX), beforeSeq: String(cursorInteger(r, "beforeSeq") ?? I64_MAX),
      limit: Number(number(r, "limit") ?? 100n), viewer: r.viewer,
    }),
  },
  // What the agents spent from `from` until `to` (ms), by day as the asker's clock has them (`tz`: minutes east of
  // UTC), with whom, where and on what; `history=1`, everything since counting began by day as well (a station from
  // before answers without it). Read as it is kept, at once (store/usage-15m.ts): no statistic to wait for. The tasks
  // other stations' chats ran here are those from `remoteFrom` (ms; `from` where not given) until `to`, one a day and
  // chat with how many (`count`) where there were more.
  {
    method: "GET",
    pattern: /^\/usage$/,
    handle: async (r: Request) => {
      const to = number(r, "to") ?? I64_MAX;
      const from = number(r, "from") ?? 0n;
      const tz = number(r, "tz") ?? 0n;
      const clamped = tz < -1440n ? -1440n : tz > 1440n ? 1440n : tz;
      const remoteFrom = cursorInteger(r, "remoteFrom");
      const historyFrom = cursorInteger(r, "historyFrom"), historyTo = cursorInteger(r, "historyTo");
      if ((historyFrom === null) !== (historyTo === null)) throw new Refused(400, "history range needs both bounds");
      if (historyFrom !== null && historyTo !== null) {
        const localEnd = historyTo + clamped * 60_000n;
        if (historyFrom > historyTo || historyTo - historyFrom > 370n * 86_400_000n || historyFrom % 60_000n !== 0n
          || historyTo % 60_000n !== 0n || localEnd % 86_400_000n !== 0n
          || localEnd < -8_640_000_000_000_000n || localEnd > 8_640_000_000_000_000n) throw new Refused(400, "invalid history range");
      }
      const history = param(r, "history") === "1";
      const remoteRuns = param(r, "remoteRuns") !== "0";
      const daily = param(r, "daily"), parts = param(r, "parts");
      if (daily === "index") {
        if (parts !== undefined || !history || historyTo === null || historyTo - from !== 60n * 86_400_000n || to !== I64_MAX)
          throw new Refused(400, "invalid usage window");
      } else if (daily === "blocks") {
        if (!parts || !validParts(parts)) throw new Refused(400, "invalid usage parts");
      } else if (daily !== undefined) throw new Refused(400, "invalid usage request");
      const isReading = reading();
      const prefix = param(r, "prefix"), owners = param(r, "owners");
      const args = { lang: r.lang, from: String(from), to: String(to), tz: String(clamped), reading: isReading, viewer: r.viewer, history, remoteRuns,
        ...(daily === "index" && prefix?.length === 64 ? { prefix } : {}),
        ...(daily === "index" && owners?.length === 64 ? { owners } : {}),
        ...(daily !== undefined ? { daily, ...(parts !== undefined ? { parts } : {}) } : {}),
        ...(remoteFrom !== null ? { remoteFrom: String(remoteFrom) } : {}),
        ...(historyFrom !== null && historyTo !== null ? { historyRange: { from: String(historyFrom), to: String(historyTo) } } : {}) };
      const run = (request: Request) => read(request, "usage", args);
      // A client from before asks it as a stream (when a range was prepared a batch at a time): its one answer, told
      // as the event it waits for.
      if ((r.headers["accept"] ?? "").includes("text/event-stream")) return followedUsage(r, run);

      const extra = `${r.lang}\0${String(from)}\0${String(to)}\0${String(clamped)}\0${history ? "1" : "0"}\0${historyFrom !== null ? String(historyFrom) : ""}\0${historyTo !== null ? String(historyTo) : ""}\0${remoteRuns ? "1" : "0"}\0${remoteFrom !== null ? String(remoteFrom) : ""}\0${isReading ? "1" : "0"}${daily === undefined ? "" : `\0${daily}\0${parts ?? ""}`}`;
      const cacheKey = `${viewerScopeOf(r.viewer)}\0${extra}`;

      // Pre-check 304 without calling reader when DB + aux file/names/catalog signatures are provably unchanged.
      const beforeDbSig = store ? store.usageDbSig() : null;
      const beforeAuxSig = beforeDbSig !== null ? await usageAuxSig(data, names, isReading) : null;
      if (beforeDbSig !== null && beforeAuxSig !== null) {
        const cached = etagCache.get(cacheKey);
        if (
          cached !== undefined &&
          cached.dbSig === beforeDbSig &&
          cached.auxSig === beforeAuxSig &&
          matchesIfNoneMatch(r.headers, cached.etag)
        ) {
          return { status: 304, headers: { etag: cached.etag }, body: Buffer.alloc(0) };
        }
      }

      const ans = await run(r);
      if (ans.status === 200 && Buffer.isBuffer(ans.body)) {
        // The reader puts the logical index digest first. Keep the exact i64s
        // and profile strings on the wire without parsing the whole index.
        const digest = daily === "index" ? /^\{"indexSha":"([a-f0-9]{64})"/.exec(ans.body.toString("ascii", 0, 78))?.[1] : undefined;
        const tag = s1aTag("usage", r.viewer, extra, digest ?? ans.body);
        if (beforeDbSig !== null && beforeAuxSig !== null && store) {
          const afterDbSig = store.usageDbSig();
          const afterAuxSig = afterDbSig === beforeDbSig ? await usageAuxSig(data, names, reading()) : null;
          if (afterDbSig === beforeDbSig && afterAuxSig === beforeAuxSig) {
            if (etagCache.has(cacheKey)) etagCache.delete(cacheKey);
            else if (etagCache.size >= USAGE_ETAG_CACHE_CAP) {
              const oldest = etagCache.keys().next().value;
              if (oldest !== undefined) etagCache.delete(oldest);
            }
            etagCache.set(cacheKey, { etag: tag, dbSig: afterDbSig, auxSig: afterAuxSig });
          }
        }
        if (matchesIfNoneMatch(r.headers, tag)) return { status: 304, headers: { etag: tag }, body: Buffer.alloc(0) };
        return { ...ans, headers: { ...ans.headers, etag: tag } };
      }
      return ans;
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/workload\/?$/,
    handle: async (r: Request): Promise<Answer> => {
      const from = cursorInteger(r, "from");
      const to = cursorInteger(r, "to");
      const stepMs = cursorInteger(r, "stepMs");
      const rawAsOf = cursorInteger(r, "asOf");
      if (from === null || to === null || stepMs === null) throw new Refused(400, "from, to and stepMs are required");
      const quarter = 900_000n;
      const maxSpan = 35n * 86_400_000n;
      if (stepMs < quarter || stepMs % quarter !== 0n || from % quarter !== 0n || to % quarter !== 0n || to <= from || to - from > maxSpan) {
        throw new Refused(400, "invalid workload window");
      }
      const buckets = (to - from + stepMs - 1n) / stepMs;
      if (buckets > 160n) throw new Refused(400, "too many workload buckets");
      const serverNow = BigInt(Math.trunc(wall.now()));
      const upper = to < serverNow ? to : serverNow;
      const requestedAsOf = rawAsOf ?? upper;
      const asOf = requestedAsOf < from ? from : requestedAsOf > upper ? upper : requestedAsOf;
      if (to > serverNow - quarter) {
        await host.flushWorkload();
      }
      // Asked again as of the same moment with nothing written since (the store's change counter as it was): 304 where
      // the asker holds it, else what was answered, with no read. A window still running asked as of later is read again
      // (a turn or job under way writes nothing yet counts to its `asOf`): its tag, which leaves `asOf` out, still 304s
      // where what it says did not move. Otherwise read, its ETag kept beside it.
      const extra = `${String(from)}\0${String(to)}\0${String(stepMs)}`;
      const cacheKey = `${viewerScopeOf(r.viewer)}\0${extra}`;
      const dbSig = store ? store.usageDbSig() : null;
      const cached = workloadCache.get(cacheKey);
      if (dbSig !== null && cached !== undefined && cached.dbSig === dbSig && cached.asOf === String(asOf)) {
        if (matchesIfNoneMatch(r.headers, cached.etag)) return { status: 304, headers: { etag: cached.etag, [WORKLOAD_AS_OF_HEADER]: String(asOf) }, body: Buffer.alloc(0) };
        return { status: 200, headers: { "content-type": "application/json", etag: cached.etag }, body: cached.body };
      }
      const ans = await read(r, "usageWorkload", {
        from: String(from),
        to: String(to),
        stepMs: String(stepMs),
        asOf: String(asOf),
        viewer: r.viewer,
      });
      if (ans.status !== 200 || !Buffer.isBuffer(ans.body)) return ans;
      const tag = workloadTag(r.viewer, extra, ans.body);
      if (dbSig !== null && store?.usageDbSig() === dbSig) keepRecent(workloadCache, cacheKey, { etag: tag, dbSig, asOf: String(asOf), body: ans.body }, WORKLOAD_CACHE_CAP);
      if (matchesIfNoneMatch(r.headers, tag)) return { status: 304, headers: { etag: tag, [WORKLOAD_AS_OF_HEADER]: String(asOf) }, body: Buffer.alloc(0) };
      return { ...ans, headers: { ...ans.headers, etag: tag } };
    },
  },
];
};

/// The usage as an event stream, for a client from before that asks it so: the answer as a `usage` event (an `error`
/// one where it failed), then the end; its heartbeats while it is read.
function followedUsage(r: Request, run: (request: Request) => Promise<Answer>): Answer {
  const controller = new AbortController();
  const queue: Buffer[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let finished = false;
  const notify = () => { const ready = wake; wake = null; ready?.(); };
  const tell = (answer: Answer) => {
    if (closed) return;
    if (answer.status === 200 && Buffer.isBuffer(answer.body)) {
      queue.push(Buffer.from(`event: usage\ndata: ${answer.body.toString("utf8")}\n\n`));
    } else {
      let body: unknown = {};
      if (Buffer.isBuffer(answer.body)) {
        try { body = JSON.parse(answer.body.toString("utf8")); } catch { /* A non-JSON failure. */ }
      }
      queue.push(Buffer.from(`event: error\ndata: ${JSON.stringify({ status: answer.status, body })}\n\n`));
    }
    notify();
  };
  const stopHeartbeat = wall.every(15_000, () => {
    if (!closed && !finished && queue.length === 0) { queue.push(Buffer.from(": ping\n\n")); notify(); }
  });
  const end = () => {
    if (closed) return;
    closed = true;
    stopHeartbeat();
    r.signal?.removeEventListener("abort", end);
    controller.abort();
    queue.length = 0;
    notify();
  };
  if (r.signal?.aborted) end();
  else r.signal?.addEventListener("abort", end, { once: true });
  void run({ ...r, signal: controller.signal }).then(tell, (cause) => tell(error(500, (cause as Error).message))).finally(() => {
    finished = true;
    stopHeartbeat();
    r.signal?.removeEventListener("abort", end);
    notify();
  });
  const body: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => body,
    next: async () => {
      while (!closed && !finished && queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
      if (queue.length > 0) return { done: false, value: queue.shift()! };
      end();
      return { done: true, value: undefined };
    },
    return: async () => { end(); return { done: true, value: undefined }; },
  };
  return { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" }, body };
}

/// What still.fail uses of this machine now as `r`'s asker sees it (GET /resources): by whose and process, and the
/// last minutes' totals (resources/watch.ts), the chats named. A chat the asker does not see (another workspace's) is
/// the agents', none of its processes endable.
async function shownTo(r: Request, read: Tools["read"], watch: ResourceWatch | null): Promise<Answer> {
  const shot = watch?.snapshot() ?? { at: null, everyMs: 0, counted: false, net: false, disk: false, total: { cpu: 0, memory: 0, netIn: 0, netOut: 0, diskRead: 0, diskWrite: 0 }, groups: [], history: [] };
  const sessions = [...new Set(shot.groups.flatMap((g) => (g.session ? [g.session] : [])))];
  const named = await read(r, "resourceChats", { sessions, viewer: r.viewer });
  if (named.status !== 200) return named;
  const chats = JSON.parse((named.body as Buffer).toString("utf8")) as Record<string, { thread: number | null; title: string | null } | null>;
  const seen = (key: string) => !key.startsWith("chat:") || chats[key.slice(5)] != null;
  // Chats not seen: the agents' (their processes together).
  const groups: typeof shot.groups = [];
  for (const g of shot.groups) {
    if (seen(g.key)) {
      groups.push(g);
      continue;
    }
    const agents = groups.find((d) => d.key === "agents");
    if (agents) {
      agents.cpu += g.cpu;
      agents.memory += g.memory;
      agents.netIn += g.netIn;
      agents.netOut += g.netOut;
      agents.diskRead += g.diskRead;
      agents.diskWrite += g.diskWrite;
      agents.processes = [...agents.processes, ...g.processes.map((p) => ({ ...p, endable: false }))];
    } else groups.push({ ...g, key: "agents", kind: "agents", session: null, processes: g.processes.map((p) => ({ ...p, endable: false })) });
  }
  const shown = Object.fromEntries(Object.entries(chats).filter(([, c]) => c != null));
  // The machine, for what is used to be said against.
  return json(200, JSON.stringify({ ...shot, groups, chats: shown, machine: { cores: cpus().length, memory: totalmem() } }));
}

/// GET /resources as events (asked with `accept: text/event-stream`): a `resources` event, what GET /resources answers,
/// after each look while the stream is open; the station looks for as long. A client from before asks GET /resources
/// again and again, and is answered as before.
function followed(r: Request, read: Tools["read"], watch: ResourceWatch | null): Answer {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  // One telling at a time, the latest look's: a look while one is being read is told once that is.
  let telling = false;
  let again = false;
  const tell = async () => {
    if (telling) return void (again = true);
    telling = true;
    try {
      do {
        again = false;
        const a = await shownTo(r, read, watch).catch(() => null);
        if (closed || a === null || a.status !== 200) continue;
        queue.push(`event: resources\ndata: ${(a.body as Buffer).toString("utf8")}\n\n`);
        wake?.();
      } while (again && !closed);
    } finally {
      telling = false;
    }
  };
  // Where processes are not read: what there is, once.
  const stop = watch ? watch.follow(() => void tell()) : (void tell(), () => {});
  const end = () => {
    if (closed) return;
    closed = true;
    stop();
    wake?.();
  };
  const body: AsyncIterableIterator<Buffer> = {
    [Symbol.asyncIterator]: () => body,
    next: async () => {
      while (!closed && queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      wake = null;
      if (queue.length === 0) return { done: true, value: undefined };
      return { done: false, value: Buffer.from(queue.shift()!) };
    },
    return: async () => {
      end();
      return { done: true, value: undefined };
    },
  };
  return { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" }, body };
}

/// GET /resources, the resources part's (resources/module.ts): what still.fail uses of this machine now (`shownTo`);
/// asked, the station looks often for a while. Asked as events, it is told as it looks (`followed`). POST
/// /resources/processes/:pid/end ({session}): ends a process of a chat the asker sees (watch.ts `end`).
/// `watch`: none where processes are not read (not macOS).
export const resourceRoutes = ({ read }: Tools, watch: ResourceWatch | null): Route[] => [
  {
    method: "GET",
    pattern: /^\/resources$/,
    handle: async (r: Request): Promise<Answer> => {
      if ((r.headers["accept"] ?? "").includes("text/event-stream")) return followed(r, read, watch);
      await watch?.want();
      return shownTo(r, read, watch);
    },
  },
  {
    method: "POST",
    pattern: /^\/resources\/processes\/(\d+)\/end$/,
    handle: async (r: Request, [rawPid]: string[]): Promise<Answer> => {
      if (!watch) return error(404, "processes are not read here");
      let session: unknown;
      try {
        session = r.body.length > 0 ? (JSON.parse(r.body.toString("utf8")) as { session?: unknown }).session : undefined;
      } catch {
        return error(400, "invalid JSON");
      }
      if (typeof session !== "string" || session === "") return error(400, "session required");
      // Its chat as the asker sees it: none (another workspace's), no such process for them.
      const named = await read(r, "resourceChats", { sessions: [session], viewer: r.viewer });
      if (named.status !== 200) return named;
      const chats = JSON.parse((named.body as Buffer).toString("utf8")) as Record<string, unknown>;
      if (chats[session] == null) return error(404, "no such process");
      const pid = Number(rawPid);
      try {
        const ended = await watch.end(pid, session);
        log.info("resources", "a chat's process ended from its station's page", { pid, name: ended.name, session, by: r.viewer.email });
        return json(200, JSON.stringify({ pid, ...ended }));
      } catch (e) {
        if (e instanceof NotEndable) return error(409, e.message, e.errorCode);
        throw e;
      }
    },
  },
];
