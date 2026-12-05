// Anti-regression performance & power benchmark suite covering Connection, Loading, and Power/Battery.
// Shared between the deterministic CI gate (`test/perf-budget.test.ts`) and the CLI runner (`scripts/perf-bench.ts`).
// All CI-asserted budgets use deterministic virtual-clock ms, counts, and byte totals so busy runners never flake;
// wall-clock timings are reported alongside for local before/after profiling.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { STORAGE_KEY, type StoredAccount } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import type { HostError } from "../src/error.ts";
import type { Sql, SqlRow, SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import type { Iroh } from "../src/iroh.ts";
import {
  DIRECT,
  HEALTH_REPORT_MS,
  HOT_SETTLE_MS,
  IDLE_TICK_MS,
  LONG_SLEEP_RECONNECT_RELAYS_MS,
  Mesh,
  TICK_MS,
  type CredentialSource,
} from "../src/mesh.ts";
import { TRACES } from "../src/route.ts";
import { Runner } from "../src/runtime.ts";
import { ALPN, presented } from "../src/station/mesh-wire.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { EXPORT_MS, Tracer } from "../src/trace.ts";
import { parseJson } from "../src/util.ts";
import { STREAM_AWAY_MS, Wake, Wakes } from "../src/wake.ts";
import { Station } from "./mesh-station.ts";
import { run } from "./run.ts";
import { SimNet, SimTime, type RelaySpec } from "./sim-iroh.ts";
import { started } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

export type Pillar = "connect" | "load" | "power";

export type MetricResult = {
  name: string;
  value: number;
  budget: number | null;
  op: "<=" | ">=" | "===" | "info";
  unit: string;
  pass: boolean;
};

export type BenchResult = {
  id: string;
  pillar: Pillar;
  label: string;
  wallMs: number;
  metrics: MetricResult[];
  error?: string;
};

type OtlpAttr = { key: string; value: { stringValue?: string; intValue?: string; boolValue?: boolean } };
type OtlpSpan = { name: string; attributes: OtlpAttr[] };

function metric(
  name: string,
  value: number,
  budget: number | null,
  op: MetricResult["op"],
  unit: string,
): MetricResult {
  const pass =
    budget === null || op === "info"
      ? true
      : op === "<="
        ? value <= budget
        : op === ">="
          ? value >= budget
          : value === budget;
  return { name, value, budget, op, unit, pass };
}

function grants(token: string, extra?: Record<string, unknown>): CredentialSource {
  const value = presented({
    credential: token,
    issued_at: 0,
    expires_at: Number.MAX_SAFE_INTEGER,
    relay_url: "",
    ...(extra ?? {}),
  } as J);
  return () => Effect.succeed(value);
}

function extractSpans(bodies: unknown[]): { name: string; attrs: Record<string, string | number | boolean> }[] {
  const spans = bodies.flatMap((b) =>
    (b as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] }).resourceSpans.flatMap((r) =>
      r.scopeSpans.flatMap((x) => x.spans),
    ),
  );
  return spans.map((sp) => {
    const attrs: Record<string, string | number | boolean> = {};
    for (const a of sp.attributes ?? []) {
      const k = a.key.startsWith("stillfail.") ? a.key.slice("stillfail.".length) : a.key;
      attrs[k] = a.value.stringValue ?? a.value.boolValue ?? Number(a.value.intValue);
    }
    return { name: sp.name, attrs };
  });
}

function makeSim(seed = 1) {
  const time = new SimTime();
  const net = new SimNet(time.clock, seed);
  const host = new FakeHost(time);
  const wakes = new Wakes();
  const runner = new Runner(time.clock);
  const world = net.world();
  const bodies: unknown[] = [];
  const tracer = new Tracer(host, runner, 1, TRACES);
  tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  let iroh: Iroh = net.iroh({ relayControls: true });
  return {
    time,
    net,
    host,
    wakes,
    runner,
    tracer,
    bodies,
    get iroh() {
      return iroh;
    },
    set iroh(v: Iroh) {
      iroh = v;
    },
    settle: <A>(p: Promise<A>, limitMs?: number) => time.settle(p, limitMs),
    run: <A, E>(effect: Effect.Effect<A, E>, limitMs?: number) => time.settle(runner.run(effect), limitMs),
    until: (cond: () => boolean, limitMs = 10 * 60_000) => time.until(cond, limitMs),
    stationBound: (options: J) => time.settle(Station.bound(options, world)),
    relay: (url: string, spec?: RelaySpec) => net.relay(url, spec),
    env: (extra?: { hotRelays?: number; idle?: () => boolean }) => ({
      iroh,
      host,
      runner,
      wakes,
      tracer,
      alpn: ALPN,
      ...(extra ?? {}),
    }),
    spans: async () => {
      tracer.flush();
      await time.pass(EXPORT_MS + 20);
      return extractSpans(bodies);
    },
  };
}

class CountingSql implements Sql {
  readonly inner: NodeSql;
  reads = 0;
  writes = 0;
  constructor(inner: NodeSql) {
    this.inner = inner;
  }
  exec(sql: string): void {
    if (/\b(BEGIN|COMMIT|CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i.test(sql)) this.writes++;
    this.inner.exec(sql);
  }
  run(sql: string, params?: readonly SqlValue[]): number {
    this.writes++;
    return this.inner.run(sql, params);
  }
  all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
    this.reads++;
    return this.inner.all(sql, params);
  }
  close(): void {}
}

function askedPaths(host: { requests: { method: string; url: string; body?: Uint8Array | null }[] }, from = 0): string[] {
  return host.requests.slice(from).flatMap((r) => {
    const path = r.url.replace("https://stillfail.test/admin/api", "").split("?")[0]!;
    if (r.method === "POST" && path === "/batch") {
      return (JSON.parse(new TextDecoder().decode(r.body ?? new Uint8Array())) as { gets: string[] }).gets.map(
        (g) => g.split("?")[0]!,
      );
    }
    return [path];
  });
}

/// 1. Connection: Cold connect when primary relay is blackholed (guards Happy Eyeballs 3s hedge).
export async function benchConnColdDeadPrimary(): Promise<BenchResult> {
  const t0 = performance.now();
  const s = makeSim(1);
  const rDead = s.relay("https://r-dead.bench.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const rFast = s.relay("https://r-fast.bench.test/", { device: { ms: 25 }, station: { ms: 25 } });
  const rSlow = s.relay("https://r-slow.bench.test/", { device: { ms: 55 }, station: { ms: 55 } });
  const st = await s.stationBound({
    alpns: [Buffer.from(ALPN)],
    relayUrls: [rDead, rFast, rSlow],
    discovery: false,
    bindAddr: "127.0.0.1:0",
  });
  await s.settle(st.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  let dialCount = 0;
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const isMain = !o.relayOnly;
        const isDead = o.relayOnly && o.relayUrls.length === 1 && o.relayUrls[0] === rDead;
        const origConnect = ep.connect.bind(ep);
        return {
          ...ep,
          connect: (addr, alpn, extra, givenUp) => {
            dialCount++;
            if (isMain || isDead) return Effect.never;
            return origConnect(addr, alpn, extra, givenUp);
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(s.env({ hotRelays: 2 }), [rDead, rFast, rSlow]));
  const startMs = s.time.now();
  const link = await s.run(mesh.link(st.id(), grants("ok", { n: 0 }), [rDead, rFast, rSlow]));
  await s.run(link.admitted());
  const connectMs = Math.round(s.time.now() - startMs);
  await s.run(mesh.close());

  return {
    id: "conn.cold_dead_primary",
    pillar: "connect",
    label: "Cold connect with blackholed main/primary relay (Happy Eyeballs)",
    wallMs: Math.round(performance.now() - t0),
    metrics: [
      metric("connect_ms", connectMs, 3_600, "<=", "ms"),
      metric("hedge_exercised", connectMs >= 3_000 ? 1 : 0, 1, "===", "bool"),
      metric("dial_attempts", dialCount, 4, "<=", "count"),
    ],
  };
}

/// 2. Connection: Same-network long-background wake over half-open main + previously poisoned r2.
export async function benchConnLongWakeHalfOpen(): Promise<BenchResult> {
  const t0 = performance.now();
  const s = makeSim(1);
  const r1 = s.relay("https://r1.wakebench.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r2 = s.relay("https://r2.wakebench.test/", { device: { ms: 30 }, station: { ms: 30 } });
  const st1 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1, r2], discovery: false, bindAddr: "127.0.0.1:0" });
  const st2 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1, r2], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(st1.endpoint.online());
  await s.settle(st2.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  let blackholeSt2 = false;
  let blackholeSt1MainAndR1 = false;
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const isMain = !o.relayOnly;
        const isR1 = o.relayOnly && o.relayUrls.length === 1 && o.relayUrls[0] === r1;
        const origConnect = ep.connect.bind(ep);
        return {
          ...ep,
          connect: (addr, alpn, extra, givenUp) => {
            const isSt2 = addr.id === st2.id();
            const isSt1 = addr.id === st1.id();
            if (isSt2 && blackholeSt2) return Effect.never;
            if (isSt1 && blackholeSt1MainAndR1 && (isMain || isR1)) return Effect.never;
            return Effect.map(origConnect(addr, alpn, extra, givenUp), (conn) =>
              isMain && isSt1
                ? {
                    ...conn,
                    openBi: () =>
                      blackholeSt1MainAndR1
                        ? Effect.never
                        : Effect.map(conn.openBi(), (bi) => ({
                            ...bi,
                            write: (data) => (blackholeSt1MainAndR1 ? Effect.void : bi.write(data)),
                            read: () => (blackholeSt1MainAndR1 ? Effect.never : bi.read()),
                          })),
                  }
                : conn,
            );
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(s.env({ hotRelays: 2 }), [r1, r2]));
  const link1 = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 }), [r1, r2]));
  await s.run(link1.admitted());

  // Poison #deadRelays during simulated Doze
  blackholeSt2 = true;
  const f1 = s.run(Effect.result(mesh.link(st2.id(), grants("ok", { n: 0 }), [r1, r2], [DIRECT])));
  await s.time.pass(15_000);
  await f1;
  const f2 = s.run(Effect.result(mesh.link(st2.id(), grants("ok", { n: 0 }), [r1, r2], [DIRECT])));
  await s.time.pass(15_000);
  await f2;

  // Same-network 60s wake while main + r1 are half-open
  blackholeSt1MainAndR1 = true;
  const wakeAt = s.time.now();
  s.wakes.wake(new Wake(wakeAt, 60_000, false, false));
  await s.until(() => {
    const cur = mesh.current(st1.id());
    return cur !== null && cur.usable() && cur.pinned === r2;
  }, 6_000);
  const recoverMs = Math.round(s.time.now() - wakeAt);
  const spans = await s.spans();
  const wakeSpan = spans.find((x) => x.name === "mesh.wake");
  const raceSpan = spans.find((x) => x.name === "mesh.race" && x.attrs.wake === true);
  await s.run(mesh.close());

  return {
    id: "conn.long_wake_half_open_main",
    pillar: "connect",
    label: "Same-network 60s wake over half-open main + poisoned r2",
    wallMs: Math.round(performance.now() - t0),
    metrics: [
      metric("recover_ms", recoverMs, 1_450, "<=", "ms"),
      metric("dead_relays_cleared", Number(wakeSpan?.attrs.dead_relays_cleared ?? 0), 1, ">=", "count"),
      metric("race_pinned_fallback", raceSpan?.attrs.pinned === true ? 1 : 0, 1, "===", "bool"),
    ],
  };
}

/// 3. Connection: Wedged main endpoint across 10-min wake triggers #markStuck + rebind.
export async function benchConnWedgedMainRebind(): Promise<BenchResult> {
  const t0 = performance.now();
  const s = makeSim(1);
  const r1 = s.relay("https://r1.rebindbench.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const st1 = await s.stationBound({ alpns: [Buffer.from(ALPN)], relayUrls: [r1], discovery: false, bindAddr: "127.0.0.1:0" });
  await s.settle(st1.endpoint.online());

  const base = s.net.iroh({ relayControls: true });
  let mainBinds = 0;
  let wedgeFirstMain = false;
  let reconnectTrueCalls = 0;
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const idx = !o.relayOnly ? ++mainBinds : 0;
        const origConnect = ep.connect.bind(ep);
        const origNetChange = ep.networkChange.bind(ep);
        return {
          ...ep,
          networkChange: (reconnectRelays?: boolean) => {
            if (idx === 1 && reconnectRelays === true) reconnectTrueCalls++;
            return origNetChange(reconnectRelays);
          },
          connect: (addr, alpn, extra, givenUp) => {
            if (idx === 1 && wedgeFirstMain) return Effect.never;
            return Effect.map(origConnect(addr, alpn, extra, givenUp), (conn) =>
              idx === 1
                ? {
                    ...conn,
                    openBi: () =>
                      wedgeFirstMain
                        ? Effect.never
                        : Effect.map(conn.openBi(), (bi) => ({
                            ...bi,
                            write: (data) => (wedgeFirstMain ? Effect.void : bi.write(data)),
                            read: () => (wedgeFirstMain ? Effect.never : bi.read()),
                          })),
                  }
                : conn,
            );
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(s.env(), [r1]));
  const link1 = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 })));
  await s.run(link1.admitted());

  wedgeFirstMain = true;
  const wakeAt = s.time.now();
  s.wakes.wake(new Wake(wakeAt, LONG_SLEEP_RECONNECT_RELAYS_MS, false, false));
  // Advance in 50ms increments until #race marks endpoint #1 stuck and drops link1 (no hardcoded 15s wait).
  for (let i = 0; i < 400 && link1.usable(); i++) {
    await s.time.pass(50);
  }
  if (link1.usable()) throw new Error("wedged link1 was not dropped within 20s");
  const fresh = await s.run(mesh.link(st1.id(), grants("ok", { n: 0 })));
  await s.run(fresh.admitted());
  const rebindMs = Math.round(s.time.now() - wakeAt);
  await s.run(mesh.close());

  return {
    id: "conn.wedged_main_rebind",
    pillar: "connect",
    label: "10-min wake with wedged main endpoint marks #stuck and rebinds",
    wallMs: Math.round(performance.now() - t0),
    metrics: [
      metric("rebind_ms", rebindMs, 11_500, "<=", "ms"),
      metric("main_binds", mainBinds, 2, "===", "count"),
      metric("reconnect_relays_true", reconnectTrueCalls, 1, ">=", "count"),
    ],
  };
}

/// 4. Connection: Multi-station wake storm (5 stations) coalesces networkChange to 1 call.
export async function benchConnMultiStationWakeStorm(): Promise<BenchResult> {
  const t0 = performance.now();
  const s = makeSim(1);
  const r1 = s.relay("https://r1.stormbench.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const r2 = s.relay("https://r2.stormbench.test/", { device: { ms: 35 }, station: { ms: 35 } });
  const stations: Station[] = [];
  for (let i = 0; i < 5; i++) {
    const st = await s.stationBound({
      alpns: [Buffer.from(ALPN)],
      relayUrls: [r1, r2],
      discovery: false,
      bindAddr: "127.0.0.1:0",
    });
    await s.settle(st.endpoint.online());
    stations.push(st);
  }

  const base = s.net.iroh({ relayControls: true });
  let mainNetChanges = 0;
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const isMain = !o.relayOnly;
        const origNetChange = ep.networkChange.bind(ep);
        return {
          ...ep,
          networkChange: (reconnectRelays?: boolean) => {
            if (isMain) mainNetChanges++;
            return origNetChange(reconnectRelays);
          },
        };
      }),
  };

  const mesh = await s.run(Mesh.make(s.env({ hotRelays: 2 }), [r1, r2]));
  for (const st of stations) {
    const l = await s.run(mesh.link(st.id(), grants("ok", { n: 0 }), [r1, r2]));
    await s.run(l.admitted());
  }

  mainNetChanges = 0;
  const wakeAt = s.time.now();
  s.wakes.wake(new Wake(wakeAt, 60_000, false, false));
  await s.time.pass(2_000);
  const spans = await s.spans();
  const wakeSpan = spans.find((x) => x.name === "mesh.wake");
  const openCount = stations.filter((st) => mesh.current(st.id())?.usable()).length;
  await s.run(mesh.close());

  return {
    id: "conn.multi_station_wake_storm",
    pillar: "connect",
    label: "5-station simultaneous 60s wake coalesces networkChange",
    wallMs: Math.round(performance.now() - t0),
    metrics: [
      metric("main_network_changes", mainNetChanges, 1, "===", "count"),
      metric("stations_open", openCount, 5, "===", "count"),
      metric("links_raced", Number(wakeSpan?.attrs.links_raced ?? 0), 5, "===", "count"),
    ],
  };
}

/// 5. Loading: Multi-account real-SQLite cold start (0 writes, <=1 account DB opened before first chats).
export async function benchLoadColdStartMultiAccount(): Promise<BenchResult> {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-perf-coldstart-"));
  const dbPath = (name: string) => join(dir, `${name}.sqlite`);
  const storedAccount = (sub: string, expires: number): StoredAccount => ({
    sub,
    email: `${sub}@example.com`,
    name: sub,
    picture: "",
    access: `access-${sub}`,
    refresh: `refresh-${sub}`,
    access_expires: expires,
  });

  const host = new FakeHost();
  const expires = host.nowMs() / 1000 + 3600;
  host.store(STORAGE_KEY, [storedAccount("s1", expires), storedAccount("s2", expires), storedAccount("s3", expires)]);
  host.store("device/prefs", { device: { workspace: "ws2" } });
  let counting: { opens: string[]; reads: number; accountWrites: number; otherWrites: number } | null = null;
  host.openDb = (name: string): Effect.Effect<Sql, HostError> =>
    Effect.sync(() => {
      if (counting) counting.opens.push(name);
      const raw = new NodeSql(new DatabaseSync(dbPath(name)));
      if (!counting) return raw;
      const c = counting;
      return {
        exec: (sql: string) => {
          if (/\b(BEGIN|COMMIT|CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i.test(sql)) {
            if (name.startsWith("account-")) c.accountWrites += 1;
            else c.otherWrites += 1;
          }
          return raw.exec(sql);
        },
        run: (sql: string, params?: readonly SqlValue[]) => {
          if (name.startsWith("account-")) c.accountWrites += 1;
          else c.otherWrites += 1;
          return raw.run(sql, params);
        },
        all: (sql: string, params?: readonly SqlValue[]) => {
          c.reads += 1;
          return raw.all(sql, params);
        },
        close: () => raw.close(),
      };
    });
  host.onFetch((req) => {
    const auth = req.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    if (req.url.endsWith("/v1/me")) {
      if (auth === "Bearer access-s1") return jsonResponse(200, { user: { sub: "s1" }, workspaces: [{ id: "ws1", name: "WS 1" }], invitations: [], relay_url: "https://relay.test" });
      if (auth === "Bearer access-s2") return jsonResponse(200, { user: { sub: "s2" }, workspaces: [{ id: "ws2", name: "WS 2" }], invitations: [], relay_url: "https://relay.test" });
      return jsonResponse(200, { user: { sub: "s3" }, workspaces: [{ id: "ws3", name: "WS 3" }], invitations: [], relay_url: "https://relay.test" });
    }
    if (req.url.includes("/v1/workspaces/ws2")) {
      return jsonResponse(200, { id: "ws2", name: "WS 2", members: [], stations: [{ id: "st2", name: "Station 2", online: true }] });
    }
    return jsonResponse(200, { id: "ws", name: "WS", members: [], stations: [] });
  });

  try {
    // Phase 1: warm session populates device storage (workspaceOwners) and 3 real on-disk SQLite DBs with 50 cached chats on active account.
    const warm = await Core.create(host, { sample: 0, reports: false, clock: host.time.clock });
    warm.inner.data.put("me", "s1", { user: { sub: "s1" }, workspaces: [{ id: "ws1", name: "WS 1" }] });
    warm.inner.data.put("me", "s2", { user: { sub: "s2" }, workspaces: [{ id: "ws2", name: "WS 2" }] });
    warm.inner.data.put("me", "s3", { user: { sub: "s3" }, workspaces: [{ id: "ws3", name: "WS 3" }] });
    warm.inner.cloudSync.recomputeOwners();
    warm.inner.data.set(
      { topic: "workspace", workspace: "ws2" },
      { id: "ws2", name: "WS 2", members: [], stations: [{ id: "st2", name: "Station 2", online: true }] },
    );
    const chats = Array.from({ length: 50 }, (_, idx) => ({
      id: `c${idx}`,
      session: `c${idx}`,
      title: `Cached Chat ${idx}`,
      agents: [],
      unread: idx < 5,
      lastActiveAt: 1000 + idx,
      thread: 1,
    }));
    warm.inner.data.db("s2")!.setChats("ws2/st2", false, chats, 5000);
    await run(warm.inner.data.written);
    await warm.close();

    // Phase 2: cold start on the same persisted device storage + real on-disk SQLite DBs.
    counting = { opens: [], reads: 0, accountWrites: 0, otherWrites: 0 };
    const t0 = performance.now();
    const cold = await Core.create(host, { sample: 0, reports: false, clock: host.time.clock });
    const wallMs = Math.round((performance.now() - t0) * 10) / 10;
    const openedAccountDbs = counting.opens.filter((n) => n.startsWith("account-")).length;
    const deferredAccounts = (cold.inner.data.isDeferred("s1") ? 1 : 0) + (cold.inner.data.isDeferred("s3") ? 1 : 0);
    const cachedReady = cold.inner.data.chat("ws2/st2", "c0") !== undefined && cold.inner.data.chat("ws2/st2", "c49") !== undefined ? 1 : 0;
    const sqlReads = counting.reads;
    const accountSqlWrites = counting.accountWrites;
    const otherSqlWrites = counting.otherWrites;
    await cold.close();

    return {
      id: "load.cold_start_multi_account",
      pillar: "load",
      label: "3-account real SQLite cold start (active-first DB open, 0 account SQL writes, 50 cached chats)",
      wallMs,
      metrics: [
        metric("opened_account_dbs", openedAccountDbs, 1, "<=", "count"),
        metric("deferred_accounts", deferredAccounts, 2, "===", "count"),
        metric("account_sql_writes", accountSqlWrites, 0, "===", "count"),
        metric("other_sql_writes", otherSqlWrites, 4, "<=", "count"),
        metric("sql_reads", sqlReads, 60, "<=", "count"),
        metric("cached_chats_ready", cachedReady, 1, "===", "bool"),
        metric("wall_ms", wallMs, null, "info", "ms"),
      ],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function benchLoadWakeHttpFanout(): Promise<BenchResult> {
  const t0 = performance.now();
  const s = await started(undefined, 1, undefined, (f) => {
    f.gate.marks = true;
    f.gate.resumes = true;
  });
  const bodies: unknown[] = [];
  s.core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  await s.host.time.pass(1_000, 50);

  const EAGER_FORBIDDEN = new Set(["/rigs", "/devices", "/screens", "/terminals", "/drive/transfers", "/machine-logins"]);
  const coldPaths = askedPaths(s.host);
  const coldUnshown = coldPaths.filter((p) => EAGER_FORBIDDEN.has(p)).length;

  // Simulate long silence -> 40s away wake where stream re-opens and catches up.
  s.push("overview", {}, "abcdef.40");
  await s.host.time.pass(STREAM_AWAY_MS + 1_000, 500);
  const wakeFetchIdx = s.host.requests.length;
  s.core.inner.wakes.wake(new Wake(s.host.nowMs(), 40_000, false, false));
  await s.host.time.pass(500, 50);
  s.push("overview", {}, "abcdef.41");
  await s.host.time.pass(100, 50);
  const postWakeReqs = s.host.requests.slice(wakeFetchIdx);
  const postWakeStationReqs = postWakeReqs.filter((r) => r.url.includes("/admin/api/"));
  const postWakeCloudReqs = postWakeReqs.filter((r) => r.url.includes("/v1/"));
  const postWakePaths = askedPaths(s.host, wakeFetchIdx);
  const postWakeUnshown = postWakePaths.filter((p) => EAGER_FORBIDDEN.has(p)).length;

  s.core.inner.tracer.flush();
  await s.host.time.pass(EXPORT_MS + 20, 100);

  const spans = extractSpans(bodies);
  const backSpan = spans.find((x) => x.name === "station.back");
  const backEnd = backSpan?.attrs["back.end"];
  const backOpened = typeof backSpan?.attrs["back.opened_ms"] === "number";
  const backRequests = Number(backSpan?.attrs["back.requests"] ?? -1);
  const backBytes = Number(backSpan?.attrs["back.bytes"] ?? -1);
  await s.core.close();

  return {
    id: "load.wake_http_fanout",
    pillar: "load",
    label: "Cold start & 40s wake post-wake HTTP fanout + station.back telemetry",
    wallMs: Math.round(performance.now() - t0),
    metrics: [
      metric("cold_unshown_requests", coldUnshown, 0, "===", "count"),
      metric("post_wake_station_requests", postWakeStationReqs.length, 2, "<=", "count"),
      metric("post_wake_cloud_requests", postWakeCloudReqs.length, 6, "<=", "count"),
      metric("post_wake_unshown_requests", postWakeUnshown, 0, "===", "count"),
      metric("back_requests", backRequests, 0, "===", "count"),
      metric("back_bytes", backBytes, 0, "===", "bytes"),
      metric("back_span_event", backEnd === "event" ? 1 : 0, 1, "===", "bool"),
      metric("back_span_opened", backOpened ? 1 : 0, 1, "===", "bool"),
    ],
  };
}

/// 7. Power: 15-min steady-state idle wakeup/ping rate (counted on simulated network),
///    zero background HTTPS trace exports while idle, hotRelays=2 real narrowing, and 0 pinned endpoints.
export async function benchPowerSteadyIdleBudget(): Promise<BenchResult> {
  const t0 = performance.now();
  const s = makeSim(1);
  const relays = [
    s.relay("https://r1.idlebench.test/", { device: { ms: 20 }, station: { ms: 20 } }),
    s.relay("https://r2.idlebench.test/", { device: { ms: 30 }, station: { ms: 30 } }),
    s.relay("https://r3.idlebench.test/", { device: { ms: 45 }, station: { ms: 45 } }),
    s.relay("https://r4.idlebench.test/", { device: { ms: 60 }, station: { ms: 60 } }),
    s.relay("https://r5.idlebench.test/", { device: { ms: 80 }, station: { ms: 80 } }),
  ];
  const stations: Station[] = [];
  for (let i = 0; i < 3; i++) {
    const st = await s.stationBound({
      alpns: [Buffer.from(ALPN)],
      relayUrls: relays,
      discovery: false,
      bindAddr: "127.0.0.1:0",
    });
    await s.settle(st.endpoint.online());
    stations.push(st);
  }

  let idle = false;
  let connectCalls = 0;
  let activeMainRelays = relays.length;
  const base = s.net.iroh({ relayControls: true });
  s.iroh = {
    bind: (o) =>
      Effect.map(base.bind(o), (ep) => {
        const isMain = !o.relayOnly;
        const origConnect = ep.connect.bind(ep);
        const origRemove = ep.removeRelay?.bind(ep);
        const origInsert = ep.insertRelay?.bind(ep);
        const tracked = new Set(o.relayUrls);
        if (isMain) activeMainRelays = tracked.size;
        return {
          ...ep,
          connect: (addr, alpn, extra, givenUp) => {
            connectCalls++;
            return origConnect(addr, alpn, extra, givenUp);
          },
          ...(origRemove && {
            removeRelay: (url: string) => {
              if (isMain) {
                tracked.delete(url);
                activeMainRelays = tracked.size;
              }
              return origRemove(url);
            },
          }),
          ...(origInsert && {
            insertRelay: (url: string) => {
              if (isMain) {
                tracked.add(url);
                activeMainRelays = tracked.size;
              }
              return origInsert(url);
            },
          }),
        };
      }),
  };

  const mesh = await s.run(Mesh.make(s.env({ hotRelays: 2, idle: () => idle }), relays));
  for (const st of stations) {
    const l = await s.run(mesh.link(st.id(), grants("ok", { n: 0 }), relays));
    await s.run(l.admitted());
  }

  idle = true;
  await s.time.pass(HOT_SETTLE_MS + TICK_MS * 4);
  // Snapshot simulated network pings + trace exports BEFORE the 15-min steady idle window.
  const simPingsBefore = stations.reduce((acc, st) => acc + Math.max(0, st.grants.length - st.firsts.length), 0);
  const connectsBeforeIdle = connectCalls;
  const traceBodiesBeforeIdle = s.bodies.length;
  const idleStartMs = s.time.now();

  await s.time.pass(HEALTH_REPORT_MS + IDLE_TICK_MS);

  const idleWindowMin = (s.time.now() - idleStartMs) / 60_000;
  const simPingsDuringIdle =
    stations.reduce((acc, st) => acc + Math.max(0, st.grants.length - st.firsts.length), 0) - simPingsBefore;
  const simPingsPerStationMin = Number((simPingsDuringIdle / stations.length / Math.max(idleWindowMin, 1)).toFixed(2));
  const connectsDuringIdle = connectCalls - connectsBeforeIdle;
  // Wait EXPORT_MS to confirm mesh.health did NOT fire a background HTTPS upload during idle.
  await s.time.pass(EXPORT_MS + 100);
  const bgHealthSpansDuringIdle = extractSpans(s.bodies.slice(traceBodiesBeforeIdle)).filter(
    (x) => x.name === "mesh.health",
  ).length;

  // Closing flushes the accumulated idle window cleanly with real narrowed hot_relays.
  await s.run(mesh.close());
  const spans = await s.spans();
  const healthSpans = spans.filter((x) => x.name === "mesh.health");
  const lastHealth = healthSpans.at(-1);
  const pinnedEndpoints = Number(lastHealth?.attrs.pinned_endpoints ?? -1);
  const idleTicks = Number(lastHealth?.attrs.idle_ticks ?? 0);
  const healthHotRelays = Number(lastHealth?.attrs.hot_relays ?? -1);
  const healthSteerPings = Number(lastHealth?.attrs.steer_pings ?? 0);

  return {
    id: "power.steady_idle_wakeup_budget",
    pillar: "power",
    label: "3-station 15-min steady idle (sim-net pings, 0 bg health uploads, real hotRelays=2)",
    wallMs: Math.round(performance.now() - t0),
    metrics: [
      metric("sim_pings_per_station_min", simPingsPerStationMin, 2.3, "<=", "pings/min"),
      metric("health_pings_recorded", healthSteerPings >= simPingsDuringIdle && simPingsDuringIdle > 0 ? 1 : 0, 1, "===", "bool"),
      metric("bg_idle_health_uploads", bgHealthSpansDuringIdle, 0, "===", "count"),
      metric("idle_ticks", idleTicks, 80, ">=", "count"),
      metric("pinned_endpoints", pinnedEndpoints, 0, "===", "count"),
      metric("active_main_relays", activeMainRelays, 2, "<=", "count"),
      metric("telemetry_hot_relays", healthHotRelays, 2, "<=", "count"),
      metric("spurious_dials", connectsDuringIdle, 0, "===", "count"),
    ],
  };
}

/// 8. Power: Zero-timer guarantee — an idle mesh with 0 open links schedules 0 timers and emits 0 spans over 30 min.
export async function benchPowerZeroLinkZeroTimers(): Promise<BenchResult> {
  const t0 = performance.now();
  const s = makeSim(1);
  const r1 = s.relay("https://r1.zerotimer.test/", { device: { ms: 20 }, station: { ms: 20 } });
  const mesh = await s.run(Mesh.make(s.env({ hotRelays: 2, idle: () => true }), [r1]));
  const sleepsBefore = s.time.sleeps.length;
  await s.time.pass(30 * 60_000);
  const windowSleeps = s.time.sleeps.slice(sleepsBefore);
  const subMinuteTimers = windowSleeps.filter((ms) => ms < 60_000).length;
  const spans = await s.spans();
  const healthSpans = spans.filter((x) => x.name === "mesh.health");
  await s.run(mesh.close());

  return {
    id: "power.zero_link_zero_timers",
    pillar: "power",
    label: "0-link idle mesh over 30 min stays at baseline 1/min tally (0 sub-min timers, 0 health spans)",
    wallMs: Math.round(performance.now() - t0),
    metrics: [
      metric("timer_sleeps", windowSleeps.length, 30, "<=", "count"),
      metric("sub_minute_timers", subMinuteTimers, 0, "===", "count"),
      metric("spurious_health_spans", healthSpans.length, 0, "===", "count"),
    ],
  };
}

const SCENARIOS: { id: string; pillar: Pillar; label: string; run: () => Promise<BenchResult> }[] = [
  { id: "conn.cold_dead_primary", pillar: "connect", label: "Cold connect Happy Eyeballs hedge", run: benchConnColdDeadPrimary },
  { id: "conn.long_wake_half_open_main", pillar: "connect", label: "Long-background wake recovery", run: benchConnLongWakeHalfOpen },
  { id: "conn.wedged_main_rebind", pillar: "connect", label: "Wedged main endpoint rebind", run: benchConnWedgedMainRebind },
  { id: "conn.multi_station_wake_storm", pillar: "connect", label: "5-station wake coalescing", run: benchConnMultiStationWakeStorm },
  { id: "load.cold_start_multi_account", pillar: "load", label: "3-account real SQLite cold start", run: benchLoadColdStartMultiAccount },
  { id: "load.wake_http_fanout", pillar: "load", label: "Post-wake HTTP fanout & station.back", run: benchLoadWakeHttpFanout },
  { id: "power.steady_idle_wakeup_budget", pillar: "power", label: "3-station 15-min steady idle budget", run: benchPowerSteadyIdleBudget },
  { id: "power.zero_link_zero_timers", pillar: "power", label: "0-link 30-min zero-timer guarantee", run: benchPowerZeroLinkZeroTimers },
];

export async function runAllBenchmarks(): Promise<BenchResult[]> {
  const out: BenchResult[] = [];
  for (const sc of SCENARIOS) {
    const t0 = performance.now();
    try {
      out.push(await sc.run());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      out.push({
        id: sc.id,
        pillar: sc.pillar,
        label: sc.label,
        wallMs: Math.round(performance.now() - t0),
        error: msg,
        metrics: [metric("error", 1, 0, "===", "err")],
      });
    }
  }
  return out;
}
