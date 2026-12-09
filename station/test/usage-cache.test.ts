// The cache statistic (store/usage-cache.ts) is what its rules make of the main calls in order, whatever order the calls
// are written, grown, moved and taken out in, whenever its steps run, and whether a read finds sessions still noted.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  CACHE_BACK_MS, CACHE_FROM, CACHE_KEEP_MS, CACHE_KEPT_PCT, CACHE_TTL_LONG_MS, CACHE_TTL_SHORT_MS, CACHE_TURN_RUNTIMES, CACHE_TURN_SLACK,
  CACHE_HOURS_READ, CACHE_QUARTERS_READ, CALLS_READ, DIRTY_READ, FILL_READ_ON, FILL_READ_SAME, OLD_QUARTERS, PREV_AT_READ, PREV_READ, SCOPE_READ, SESSION_DROP,
  dirtyCache, installUsageCache, keptFrom, moveUsageCache, usageCacheStep, writeSession, CACHE_STEP_SESSIONS,
} from "./reference/backfill/usage-cache.ts";
import { readCacheBuckets } from "../src/store/profile-hours.ts";
import { QUARTER_MS, installUsage15m } from "../src/store/usage-15m.ts";
import { key as modelKey } from "../../client/core-ts/src/shapes/model-key.ts";

type Call = {
  id: string; at: number; session: string; profile: string; runtime: string; model: string; subagent: number; fast: number;
  input: number; cache_read: number; cache_write: number; cache_write_long: number; context: number; calls: number;
};

function db(path = ":memory:") {
  const d = new DatabaseSync(path);
  d.exec(`CREATE TABLE sessions (key TEXT PRIMARY KEY, ws TEXT);
    CREATE TABLE usage (id TEXT PRIMARY KEY, at INTEGER NOT NULL, session TEXT NOT NULL, turn TEXT, thread INTEGER, person TEXT, profile TEXT,
    runtime TEXT NOT NULL, model TEXT, subagent INTEGER NOT NULL DEFAULT 0, fast INTEGER NOT NULL DEFAULT 0, input INTEGER NOT NULL,
    cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_write_long INTEGER NOT NULL, output INTEGER NOT NULL,
    calls INTEGER NOT NULL DEFAULT 1, context INTEGER, context_window INTEGER);
    CREATE INDEX usage_at ON usage (at);
    CREATE INDEX usage_session ON usage (session, at);`);
  installUsage15m(d, 0);
  return d;
}

const COLS = ["id", "at", "session", "profile", "runtime", "model", "subagent", "fast", "input", "cache_read", "cache_write", "cache_write_long", "context", "calls"] as const;
function put(d: DatabaseSync, c: Call, verb = "INSERT") {
  d.prepare(`${verb} INTO usage (${COLS.join(", ")}, output) VALUES (${COLS.map(() => "?").join(", ")}, 1)`).run(...COLS.map((k) => c[k]));
}

type Agg = Record<string, number>;
const METRICS = ["records", "calls", "total_in", "cache_read", "cont", "drop_count", "drop_hot", "drop_ttl", "drop_switch", "expected_tok", "lost_tok", "lost_1h", "lost_5m", "lost_in"];

/// The rules, written again plainly: every main call by session in (at, id) order, a pair of one and the main call
/// before it where both are of one runtime and model (model-key.ts `key`), counted for the calls from `fromAt` on
/// (`scopes`: each session's workspace, '' none).
function expected(calls: Call[], fromAt = -Infinity, scopes: Record<string, string> = {}): Map<string, Agg> {
  const out = new Map<string, Agg>();
  const at = (c: Call) => {
    const q = Math.floor(c.at / QUARTER_MS);
    const k = `${scopes[c.session] ?? ""}|${q}|${c.session}|${c.profile}|${c.runtime}|${c.model}|${c.fast ? 1 : 0}`;
    let a = out.get(k);
    if (!a) out.set(k, a = Object.fromEntries(METRICS.map((m) => [m, 0])));
    return a;
  };
  const groups = new Map<string, Call[]>();
  for (const c of calls) {
    if (c.subagent !== 0) continue;
    (groups.get(c.session) ?? groups.set(c.session, []).get(c.session)!).push(c);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    list.forEach((c, i) => {
      if (c.at < fromAt) return;
      const a = at(c);
      a.records += 1; a.calls += c.calls; a.total_in += c.input + c.cache_read + c.cache_write + c.cache_write_long; a.cache_read += c.cache_read;
      const p = list[i - 1];
      if (!p || p.runtime !== c.runtime || modelKey(p.model) !== modelKey(c.model) || modelKey(c.model) === "") return;
      if (p.context < CACHE_FROM || c.context < CACHE_FROM || c.context * 100 < p.context * CACHE_KEPT_PCT) return;
      const exp = Math.min(p.context, c.context);
      const turn = (CACHE_TURN_RUNTIMES as readonly string[]).includes(c.runtime);
      const re = Math.max(0, c.input + c.cache_write + c.cache_write_long - Math.max(0, c.context - p.context) - CACHE_TURN_SLACK);
      const lost = turn ? Math.min(re, exp) : Math.max(0, exp - c.cache_read);
      const drop = turn ? re * 2 >= exp : c.cache_read * 2 < exp;
      const sw = c.profile !== p.profile;
      const tl = c.at - p.at > (p.cache_write_long > 0 ? CACHE_TTL_LONG_MS : CACHE_TTL_SHORT_MS);
      a.cont += 1; a.expected_tok += exp; a.lost_tok += lost;
      const l1 = Math.min(lost, c.cache_write_long);
      const l5 = Math.min(Math.max(0, lost - l1), c.cache_write);
      a.lost_1h += l1; a.lost_5m += l5; a.lost_in += Math.max(0, lost - l1 - l5);
      if (drop) { a.drop_count += 1; if (sw) a.drop_switch += 1; else if (tl) a.drop_ttl += 1; else a.drop_hot += 1; }
    });
  }
  return out;
}

function kept(d: DatabaseSync): Map<string, Agg> {
  const rows = d.prepare("SELECT * FROM usage_cache_15m").all() as Record<string, number | string>[];
  return new Map(rows.map((r) => [`${r.scope}|${r.quarter}|${r.session}|${r.profile}|${r.runtime}|${r.model}|${r.fast}`,
    Object.fromEntries(METRICS.map((m) => [m, Number(r[m])]))]));
}

/// Every noted session made again at `now` (ms).
function flush(d: DatabaseSync, now = 0, limit = 256) {
  for (let n = 0; ; n++) {
    assert.ok(n < 10_000, "steps end");
    if (usageCacheStep(d, now, limit).done) break;
  }
  assert.equal((d.prepare("SELECT COUNT(*) AS n FROM usage_cache_dirty").get() as { n: number }).n, 0, "none left noted");
}

/// What a read says from the hour `from` on, by hour and by quarter.
const read = (d: DatabaseSync, from = 0) => JSON.stringify([readCacheBuckets(d, true, from * 4), readCacheBuckets(d, false, from * 4)]);
const rows15m = (d: DatabaseSync) => JSON.stringify(d.prepare("SELECT * FROM usage_cache_15m ORDER BY scope, quarter, session, profile, runtime, model, fast").all());

/// What is kept is what the rules make of what is there, and a read before the noted sessions are made again says the same.
function same(d: DatabaseSync, calls: Call[], what: string, scopes?: Record<string, string>, now = 0) {
  const from = Math.ceil(keptFrom(now) / 4);
  const before = read(d, from);
  flush(d, now);
  assert.equal(read(d, from), before, `${what}: a read with sessions noted says what it says once they are made`);
  const want = expected(calls, keptFrom(now) * QUARTER_MS, scopes);
  const have = kept(d);
  assert.deepEqual([...have.keys()].sort(), [...want.keys()].sort(), `${what}: the same quarters`);
  for (const [k, w] of want) assert.deepEqual(have.get(k), w, `${what}: ${k}`);
  assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM usage_cache_15m WHERE ${METRICS.map((m) => `${m} < 0`).join(" OR ")}`).get() as { n: number }).n, 0, `${what}: nothing below nothing`);
}

const call = (over: Partial<Call> & { id: string; at: number }): Call => ({
  session: "s1", profile: "p1", runtime: "claude", model: "claude-opus-5-5", subagent: 0, fast: 0,
  input: 10, cache_read: 0, cache_write: 0, cache_write_long: 0, context: 50_000, calls: 1, ...over,
});

test("each rule: a hit, a hot drop, a 5-minute and an hour's TTL, an account switch, a compaction, a small context", () => {
  const d = db();
  installUsageCache(d, 0);
  const T = 10 * QUARTER_MS;
  const calls = [
    call({ id: "a", at: T, context: 40_000, cache_write: 40_000 }),
    call({ id: "b", at: T + 60_000, context: 42_000, cache_read: 40_000, cache_write: 2_000 }), // hit
    call({ id: "c", at: T + 120_000, context: 44_000, cache_read: 1_000, cache_write: 43_000 }), // hot drop, 5m write
    call({ id: "d", at: T + 120_000 + CACHE_TTL_SHORT_MS + 1, context: 45_000, cache_read: 0, cache_write_long: 45_000 }), // ttl
    call({ id: "e", at: T + 120_000 + CACHE_TTL_SHORT_MS + 1 + CACHE_TTL_SHORT_MS * 2, context: 46_000, cache_read: 45_000 }), // 1h kept: hit
    call({ id: "f", at: T + 3 * 3_600_000, context: 47_000, profile: "p2", cache_read: 0, cache_write: 47_000 }), // switch
    call({ id: "g", at: T + 3 * 3_600_000 + 1_000, context: 12_000, cache_read: 0, cache_write: 12_000 }), // compacted: none
    call({ id: "h", at: T + 3 * 3_600_000 + 2_000, context: 9_000, cache_read: 0 }), // small: none
    call({ id: "x", at: T + 30_000, subagent: 1, context: 99_000 }), // a subagent: none
  ];
  for (const c of calls) put(d, c);
  same(d, calls, "in order");
  const all = [...kept(d).values()].reduce((s, a) => { for (const m of METRICS) s[m] = (s[m] ?? 0) + a[m]!; return s; }, {} as Agg);
  assert.deepEqual([all.cont, all.drop_count, all.drop_hot, all.drop_ttl, all.drop_switch], [5, 3, 1, 1, 1]);
  assert.equal(all.lost_1h, 44_000, "the hour's write the TTL drop made");
  assert.equal(all.lost_5m, 41_000 + 46_000, "five minutes' writes: the hot drop and the switch");
});

test("a turn's row (agy) is lost by what it sent uncached past its growth, its cache read past its context counting nothing", () => {
  const d = db();
  installUsageCache(d, 0);
  const calls = [
    call({ id: "a", at: 1_000, runtime: "agy", model: "claude-opus-5-5", context: 60_000, input: 60_000 }),
    call({ id: "b", at: 2_000, runtime: "agy", model: "claude-opus-5-5", context: 70_000, input: 11_000, cache_read: 400_000 }), // grew: kept
    call({ id: "c", at: 3_000, runtime: "agy", model: "claude-opus-5-5", context: 71_000, input: 70_000, cache_read: 300_000 }), // sent again
    call({ id: "d", at: 1_500, session: "s2", runtime: "claude", model: "claude-opus-5-5", context: 60_000, cache_read: 0 }), // another session: apart
  ];
  for (const c of calls) put(d, c);
  same(d, calls, "agy");
  const agy = [...kept(d).entries()].filter(([k]) => k.includes("|agy|")).map(([, a]) => a);
  assert.deepEqual(agy.map((a) => [a.cont, a.drop_count, a.lost_tok]), [[2, 1, 67_000]]);
});

test("written in any order, grown, replaced, moved and taken out, it stays what the rules make of what is there", () => {
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const d = db();
  installUsageCache(d, 0);
  const live = new Map<string, Call>();
  const runtimes = ["claude", "codex", "agy", "kiro"];
  const models = ["m1", "m1", "m1", "m2", "claude-opus-5-5", "anthropic/claude-opus-5.5", "claude-opus-5-5-20251101"];
  const scopes: Record<string, string> = { s0: "", s1: "wa", s2: "wb", s3: "" };
  for (const [k, ws] of Object.entries(scopes)) d.prepare("INSERT INTO sessions (key, ws) VALUES (?, ?)").run(k, ws === "" ? null : ws);
  for (let i = 0; i < 1500; i++) {
    const r = rand();
    if (r < 0.55 || live.size < 10) {
      const c = call({
        id: `c${i}`, at: Math.floor(rand() * 40) * 200_000 + Math.floor(rand() * 3), session: `s${Math.floor(rand() * 4)}`,
        profile: `p${Math.floor(rand() * 2)}`, runtime: runtimes[Math.floor(rand() * runtimes.length)]!, model: models[Math.floor(rand() * models.length)]!,
        subagent: rand() < 0.15 ? 1 : 0, fast: rand() < 0.2 ? 1 : 0, input: Math.floor(rand() * 30_000),
        cache_read: Math.floor(rand() * 80_000), cache_write: rand() < 0.5 ? Math.floor(rand() * 20_000) : 0,
        cache_write_long: rand() < 0.2 ? Math.floor(rand() * 20_000) : 0, context: Math.floor(rand() * 90_000), calls: 1 + Math.floor(rand() * 3),
      });
      put(d, c);
      live.set(c.id, c);
    } else {
      const ids = [...live.keys()];
      const id = ids[Math.floor(rand() * ids.length)]!;
      const was = live.get(id)!;
      if (r < 0.7) { d.prepare("DELETE FROM usage WHERE id = ?").run(id); live.delete(id); }
      else if (r < 0.8) {
        const c = { ...was, cache_read: was.cache_read + 1_000, context: was.context + 500 };
        d.prepare("UPDATE usage SET cache_read = ?, context = ? WHERE id = ?").run(c.cache_read, c.context, id);
        live.set(id, c);
      } else if (r < 0.9) {
        const c = { ...was, at: was.at + 300_000, session: `s${Math.floor(rand() * 4)}`, subagent: rand() < 0.3 ? 1 : 0 };
        put(d, c, "INSERT OR REPLACE");
        live.set(id, c);
      } else if (r < 0.95) {
        const c = { ...was, profile: was.profile === "p0" ? "p1" : "p0" };
        d.prepare("UPDATE usage SET profile = ? WHERE id = ?").run(c.profile, id);
        live.set(id, c);
      } else {
        // (a session's workspace moved: its quarters with it)
        const k = `s${Math.floor(rand() * 4)}`;
        scopes[k] = ["", "wa", "wb"][Math.floor(rand() * 3)]!;
        d.prepare("UPDATE sessions SET ws = ? WHERE key = ?").run(scopes[k] === "" ? null : scopes[k], k);
      }
    }
    // (now and then a step makes some of what is noted again, as a station between bursts)
    if (i % 37 === 36) usageCacheStep(d, 0, 2);
    if (i % 100 === 99) same(d, [...live.values()], `after ${i + 1} writes`, scopes);
  }
  same(d, [...live.values()], "at the end", scopes);
  for (const id of [...live.keys()]) d.prepare("DELETE FROM usage WHERE id = ?").run(id);
  flush(d);
  assert.equal((d.prepare("SELECT COUNT(*) AS n FROM usage_cache_15m").get() as { n: number }).n, 0, "nothing left of calls gone");
});

test("calls from before it was installed have their sessions noted by bounded steps and made once; old quarters let go of", () => {
  const d = db();
  const NOW = 400 * 3_600_000;
  const calls: Call[] = [];
  for (let i = 0; i < 300; i++) {
    calls.push(call({ id: `o${String(i).padStart(3, "0")}`, at: NOW - CACHE_BACK_MS - 3_600_000 + i * 2_000_000, session: `s${i % 3}`,
      context: 20_000 + (i % 7) * 1_000, cache_read: i % 5 === 0 ? 0 : 20_000, cache_write: 1_000 }));
  }
  for (const c of calls) put(d, c);
  installUsageCache(d, NOW);
  assert.equal((d.prepare("SELECT COUNT(*) AS n FROM usage_cache_15m").get() as { n: number }).n, 0, "nothing read as it opens");
  // (a call written while it fills: counted once)
  const late = call({ id: "zz", at: NOW + 1_000, session: "s1", context: 30_000, cache_read: 25_000 });
  put(d, late);
  calls.push(late);
  let steps = 0;
  for (;;) {
    const s = usageCacheStep(d, NOW, 16);
    steps++;
    assert.ok(s.noted <= 16 && s.made <= 16);
    if (s.done) break;
    assert.ok(steps < 100);
  }
  assert.ok(steps > 5, "in steps");
  same(d, calls, "taken in", {}, NOW);
  const before = kept(d);
  assert.deepEqual(usageCacheStep(d, NOW, 16), { done: true, noted: 0, made: 0 }, "again: nothing");
  assert.deepEqual(kept(d), before);
  // Two days later the oldest quarters go: none kept before 9 days, every one made as the rules make it of what is there
  const LATER = NOW + 2 * 24 * 3_600_000;
  usageCacheStep(d, LATER, 16);
  assert.ok([...kept(d).keys()].every((k) => Number(k.split("|")[1]) >= keptFrom(LATER)));
  assert.ok(keptFrom(LATER) * QUARTER_MS > LATER - 9 * 24 * 3_600_000, "never past 9 days");
  same(d, calls, "two days on", {}, LATER);
  // only its three tables, no call kept of its own
  assert.deepEqual((d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'usage_cache%' ORDER BY name").all() as { name: string }[])
    .map((r) => r.name), ["usage_cache_15m", "usage_cache_dirty", "usage_cache_fill"]);
});

test("a new database is done at once; a step on one without the statistic does nothing", () => {
  const d = db();
  assert.deepEqual(usageCacheStep(d, 0), { done: true, noted: 0, made: 0 });
  assert.deepEqual(readCacheBuckets(d, true, 0), []);
  installUsageCache(d, 5);
  assert.deepEqual({ ...d.prepare("SELECT done FROM usage_cache_fill").get() }, { done: 1 });
  installUsageCache(d, 6);
});

test("GET /profiles/pace's cacheHours add up the accounts shown by runtime and model, with what the losses cost", async () => {
  const { paceView, cachePenalty } = await import("../src/accounts/pace.ts");
  const d = db();
  installUsageCache(d, 0);
  const H = 3_600_000;
  const calls = [
    // claude-opus-5-5: input $4, cache read $0.2; five minutes' write $5 (1.25×): a hot drop of 40,000 written for 5m
    call({ id: "a", at: H, profile: "p1", context: 40_000, cache_write: 40_000 }),
    call({ id: "b", at: H + 60_000, profile: "p1", context: 41_000, cache_read: 0, cache_write: 41_000 }),
    // the same model on another account of the station: counted together
    call({ id: "c", at: H, session: "s2", profile: "p2", context: 30_000, cache_write: 30_000 }),
    call({ id: "d", at: H + 60_000, session: "s2", profile: "p2", context: 31_000, cache_read: 30_000, cache_write: 1_000 }),
    // an account not shown, and a model with no price
    call({ id: "e", at: H, session: "s3", profile: "hidden", context: 30_000 }),
    call({ id: "f", at: H + 1, session: "s3", profile: "hidden", context: 30_000 }),
    call({ id: "g", at: H, session: "s4", runtime: "codex", model: "no-such-model", context: 30_000 }),
    call({ id: "h", at: H + 1, session: "s4", runtime: "codex", model: "no-such-model", context: 30_000, input: 30_000 }),
  ];
  for (const c of calls) put(d, c);
  const viewOf = () => paceView(2 * H, { quotas: [], spend: [], cacheHours: readCacheBuckets(d, true, 0) }, (p) => p !== "hidden");
  const noted = viewOf();
  flush(d);
  const view = viewOf();
  assert.deepEqual(view, noted, "the same read before and after its sessions are made");
  const opus = view.cacheHours.find((c) => c.model === "claude-opus-5-5")!;
  assert.deepEqual([opus.at, opus.runtime, opus.cont, opus.drop, opus.dropHot, opus.lostTok, opus.expTok], [1, "claude", 2, 1, 1, 40_000, 70_000]);
  assert.equal(opus.penaltyUsd, 40_000 * (5 - 0.2) / 1e6, "five minutes' write less a cache read, a million tokens");
  const unpriced = view.cacheHours.find((c) => c.model === "no-such-model")!;
  assert.equal("penaltyUsd" in unpriced, false, "no price: no penalty said");
  assert.equal(view.cacheHours.length, 2);
  assert.equal(cachePenalty("claude-opus-5-5", { lost1h: 1e6, lost5m: 0, lostIn: 0, fast: true }), (8 - 0.2) * 2, "an hour's write, fast");
  assert.equal(cachePenalty("gpt-6.1-terra", { lost1h: 0, lost5m: 0, lostIn: 1e6, fast: false }), 1 - 0.05, "input less a cache read");
});

test("a catalog's cache write price is what a five-minute write costs; without one, 1.25× input", async () => {
  const { learn } = await import("../src/accounts/catalog.ts");
  const { cost, price } = await import("../src/read/usage.ts");
  const { spendWeight } = await import("../src/accounts/pace.ts");
  learn({ "kimi-k3-test": { cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 } }, "glm-test": { cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 } } });
  try {
    assert.equal(price("kimi-k3-test")!.cacheWrite, 1);
    const g = { model: "kimi-k3-test", fast: false, calls: 1, input: 0, cacheRead: 0, cacheWrite: 1e6, cacheWriteLong: 0, output: 0 } as never;
    assert.equal(cost(g), 1, "1M five-minute writes at the catalog's $1");
    assert.equal(cost({ ...(g as object), model: "glm-test" } as never), 0, "a catalog's free write");
    assert.equal(cost({ ...(g as object), model: "claude-opus-5-5" } as never), 5, "no catalog write: 1.25× input");
    assert.equal(spendWeight({ hour: 0, profile: "p", runtime: "x", model: "kimi-k3-test", fast: false, calls: 1, input: 0, cacheRead: 0,
      cacheWrite: 1e6, cacheWriteLong: 0, output: 0 }), 1);
  } finally { learn({}); }
});

test("transcript cache cost honors catalog writes, long writes, and AGY fast input", async () => {
  const { learn } = await import("../src/accounts/catalog.ts");
  const { usageNow } = await import("../src/read/usage.ts");
  learn({
    "test-write-three": { cost: { input: 4, output: 20, cacheWrite: 3 } },
    "test-write-free": { cost: { input: 4, output: 20, cacheWrite: 0 } },
    "test-write-default": { cost: { input: 4, output: 20 } },
  });
  try {
    for (const [model, short] of [["test-write-three", 3], ["test-write-free", 0], ["test-write-default", 5]] as const) {
      for (const fast of [false, true]) {
        for (const mode of ["short", "long", "agy"] as const) {
          const runtime = mode === "agy" ? "agy" : "claude";
          const cacheWrite = mode === "short" ? 100_000 : 0;
          const cacheWriteLong = mode === "long" ? 100_000 : 0;
          const call = { turn: null, profile: "example", model, runtime, context: 100_000, window: null, at: 10, fast, cacheWrite, cacheWriteLong };
          const group = { ...call, day: "", session: "s", thread: null, person: null, calls: 1, input: mode === "agy" ? 100_000 : 0, cacheRead: 0, output: 0 };
          const result = usageNow({
            usageOfSession: () => [group], lastContexts: () => [call], conversationSince: () => 0, getSession: () => ({ runtime }),
          }, "s")!;
          const expected = (mode === "agy" ? 4 : mode === "long" ? 8 : short) * 100_000 / 1e6 * (fast ? 2 : 1);
          assert.deepEqual([result.cost, result.rereadCost, result.cacheMs], [expected, expected, mode === "short" ? 300_000 : 3_600_000], `${model}/${mode}/${fast}`);
        }
      }
    }
  } finally { learn({}); }
});

test("the Pion station makes the statistic of the same statements (scripts/gen-usage-cache-pion.ts)", async () => {
  const { readFileSync } = await import("node:fs");
  const { PION_FILE, pionSource } = await import("../../scripts/gen-usage-cache-pion.ts");
  assert.equal(readFileSync(PION_FILE, "utf8"), pionSource(), "run node scripts/gen-usage-cache-pion.ts");
});

test("a call of another model between two ends their pair; one model however spelled (model-key.ts key) pairs", () => {
  const d = db();
  installUsageCache(d, 0);
  const abA = [
    call({ id: "a1", at: 1_000, model: "claude-opus-5-5", context: 20_000, cache_write: 20_000 }),
    call({ id: "b1", at: 2_000, model: "gpt-6.1-terra", runtime: "claude", context: 20_000, cache_read: 20_000 }),
    call({ id: "a2", at: 3_000, model: "claude-opus-5-5", context: 20_000, cache_read: 20_000 }),
  ];
  for (const c of abA) put(d, c);
  same(d, abA, "A, B, A");
  assert.equal([...kept(d).values()].reduce((n, a) => n + a.cont!, 0), 0, "A → B → A: no continuation");
  const spellings = ["anthropic/claude-opus-5.5", "global.us.aws.anthropic.claude-opus-5.5", "us.anthropic.claude-opus-5-5-v1:0",
    "bedrock/us.anthropic.claude-opus-5.5@v2", "claude-opus-5-5-20251101", "a.b.c.d.e.claude-opus-5.5"];
  for (const m of spellings) {
    assert.equal(modelKey(m), "claude-opus-5-5", `key() ${m}`);
    const e = db();
    installUsageCache(e, 0);
    const alias = [
      call({ id: "x1", at: 1_000, model: "claude-opus-5-5", context: 20_000, cache_write: 20_000 }),
      call({ id: "x2", at: 2_000, model: m, context: 20_000, cache_read: 20_000 }),
    ];
    for (const c of alias) put(e, c);
    same(e, alias, m);
    assert.equal([...kept(e).values()].reduce((n, a) => n + a.cont!, 0), 1, `claude-opus-5-5 → ${m}: one`);
  }
});

test("a mixed write is paid as written: an hour's first, five minutes' next, input last", () => {
  const d = db();
  installUsageCache(d, 0);
  const calls = [
    call({ id: "a", at: 1_000, context: 20_000, cache_write: 20_000 }),
    call({ id: "b", at: 2_000, context: 20_000, input: 19_999, cache_read: 0, cache_write: 0, cache_write_long: 1 }),
  ];
  for (const c of calls) put(d, c);
  same(d, calls, "mixed");
  const b = [...kept(d).values()].find((a) => a.cont === 1)!;
  assert.deepEqual([b.lost_tok, b.lost_1h, b.lost_5m, b.lost_in], [20_000, 1, 0, 19_999]);
});

test("Devin writes a row a call: what it sent past its read is lost", () => {
  assert.equal((CACHE_TURN_RUNTIMES as readonly string[]).includes("devin"), false);
  const d = db();
  installUsageCache(d, 0);
  const calls = [
    call({ id: "a", at: 1_000, runtime: "devin", model: "swe-2", context: 20_000, input: 20_000 }),
    call({ id: "b", at: 2_000, runtime: "devin", model: "swe-2", context: 20_000, input: 11_000, cache_read: 9_000 }),
  ];
  for (const c of calls) put(d, c);
  same(d, calls, "devin");
  const b = [...kept(d).values()].find((a) => a.cont === 1)!;
  assert.deepEqual([b.lost_tok, b.drop_count], [11_000, 1]);
});

test("a call written late before one whose call before it was let go of pairs with it, counted once", () => {
  const d = db();
  const DAY = 24 * 3_600_000;
  installUsageCache(d, 0);
  const at = (day: number) => day * DAY;
  const calls = [call({ id: "d1", at: at(1), context: 20_000 }), call({ id: "d10", at: at(10), context: 20_000 })];
  for (const c of calls) put(d, c);
  // day 11: the first day's quarters let go of, the tenth's pair with it kept
  flush(d, at(11), 16);
  assert.deepEqual([...kept(d).values()].map((a) => [a.records, a.cont]), [[1, 1]]);
  // and one of the ninth written late, between them
  const late = call({ id: "d9", at: at(9), context: 20_000 });
  put(d, late);
  calls.push(late);
  same(d, calls, "late", {}, at(11));
  const q10 = Math.floor(at(10) / QUARTER_MS);
  const tenth = d.prepare("SELECT records, cont, expected_tok FROM usage_cache_15m WHERE quarter = ?").get(q10) as Agg;
  assert.deepEqual({ ...tenth }, { records: 1, cont: 1, expected_tok: 20_000 });
  // a station running on lets go of what grows old each time it steps, with nothing noted
  usageCacheStep(d, at(18) + 1, 16);
  assert.equal((d.prepare("SELECT COUNT(*) AS n FROM usage_cache_15m WHERE quarter < ?").get(keptFrom(at(18) + 1)) as { n: number }).n, 0);
  assert.equal((d.prepare("SELECT COUNT(*) AS n FROM usage_cache_15m").get() as { n: number }).n, 1, "the tenth's quarter kept, the ninth's gone");
});

test("every read and write of it seeks one index: no OR of two, no sort of the whole history", () => {
  const d = db();
  installUsageCache(d, 0);
  const plan = (sql: string, args: (number | string | null)[]) => (d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join("; ");
  // (the fill, a session's reads and writes, the noted, the letting go)
  for (const [sql, args] of [[FILL_READ_SAME, [0, -1, 5]], [FILL_READ_ON, [0, 10, 5]], [PREV_AT_READ, ["s", 0]],
    [SCOPE_READ, ["s"]], [DIRTY_READ, [5]], [OLD_QUARTERS, [3]], [SESSION_DROP, ["s"]]] as const) {
    const p = plan(sql, [...args]);
    assert.ok(!/MULTI-INDEX OR|TEMP B-TREE|SCAN usage\b|SCAN usage_cache_15m\b/.test(p), `${sql}: ${p}`);
    assert.ok(/SEARCH|SCAN usage_cache_dirty/.test(p), `${sql}: ${p}`);
  }
  // (the calls of one session at one time put in id order: a sort of those alone)
  assert.match(plan(PREV_READ, ["s", 5]), /SEARCH usage USING INDEX usage_session \(session=\? AND at=\?\)/);
  const calls = plan(CALLS_READ, ["s", 0]);
  assert.match(calls, /SEARCH usage USING INDEX usage_session \(session=\? AND at>\?\)/, calls);
  assert.ok(!/MULTI-INDEX OR|SCAN usage\b/.test(calls), calls);
  assert.ok(!/TEMP B-TREE FOR ORDER BY/.test(calls), `only the ids of one time sorted: ${calls}`);
  // (a read: the quarters from where it asks on, grouped as it says them)
  for (const sql of [CACHE_HOURS_READ, CACHE_QUARTERS_READ]) {
    const p = plan(sql, [0, JSON.stringify(["s1", "s2"])]);
    assert.ok(!/MULTI-INDEX OR|SCAN c\b/.test(p), p);
    assert.match(p, /SEARCH c USING INDEX usage_cache_15m_quarter \(quarter>\?\)/, p);
    assert.match(p, /json_each/, p);
  }
});

test("an account two workspaces share says to each only its own calls", async () => {
  const { paceView, cacheSees } = await import("../src/accounts/pace.ts");
  const d = db();
  installUsageCache(d, 0);
  d.prepare("INSERT INTO sessions (key, ws) VALUES ('sa', 'wsA'), ('sb', 'wsB')").run();
  const H = 3_600_000;
  for (const c of [
    call({ id: "a1", at: H, session: "sa", profile: "shared", context: 40_000, cache_write: 40_000 }),
    call({ id: "a2", at: H + 60_000, session: "sa", profile: "shared", context: 41_000, cache_read: 0, cache_write: 41_000 }),
  ]) put(d, c);
  for (const when of ["noted", "made"]) {
    if (when === "made") flush(d);
    const cacheHours = readCacheBuckets(d, true, 0);
    const a = paceView(2 * H, { quotas: [], spend: [], cacheHours }, () => true, cacheSees({ workspace: "wsA", home: false }));
    const b = paceView(2 * H, { quotas: [], spend: [], cacheHours }, () => true, cacheSees({ workspace: "wsB", home: false }));
    assert.equal(a.cacheHours.length, 1, when);
    assert.equal(a.cacheHours[0]!.cont, 1, when);
    assert.ok((a.cacheHours[0]!.penaltyUsd ?? 0) > 0, when);
    assert.deepEqual(b.cacheHours, [], `${when}: B sees nothing of A's calls`);
  }
  // a session's workspace moving takes its quarters with it; the station's home workspace moving, those of its sessions gone
  d.prepare("UPDATE sessions SET ws = 'wsB' WHERE key = 'sa'").run();
  assert.deepEqual((d.prepare("SELECT DISTINCT scope FROM usage_cache_15m").all() as { scope: string }[]).map((r) => r.scope), ["wsB"]);
  d.prepare("DELETE FROM sessions WHERE key = 'sa'").run();
  moveUsageCache(d, "wsB", "wsC");
  assert.deepEqual((d.prepare("SELECT DISTINCT scope FROM usage_cache_15m").all() as { scope: string }[]).map((r) => r.scope), ["wsC"]);
});

test("the reader's builder steps it as usageCacheStep does, and reads it as readCacheBuckets does", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { MbProcess, pionBinary } = await import("../src/read/mb-reader.ts");
  const binary = pionBinary();
  assert.notEqual(binary, null, "the reader is built (pion/station/scripts/build.sh, or STILLFAIL_PION_READER)");
  const dir = mkdtempSync(join(tmpdir(), "usage-cache-"));
  const NOW = 400 * 3_600_000;
  const made = (name: string) => {
    const d = db(join(dir, `${name}.db`));
    d.prepare("INSERT INTO sessions (key, ws) VALUES ('s0', NULL), ('s1', 'wa'), ('s2', 'wb')").run();
    for (let i = 0; i < 400; i++) {
      put(d, call({ id: `o${String(i).padStart(3, "0")}`, at: NOW - CACHE_KEEP_MS - 6 * 3_600_000 + i * 2_100_000, session: `s${i % 3}`,
        model: i % 4 === 0 ? "global.us.aws.anthropic.claude-opus-5.5" : "claude-opus-5-5", context: 20_000 + (i % 7) * 1_000,
        runtime: i % 9 === 0 ? "agy" : "claude", cache_read: i % 5 === 0 ? 0 : 20_000, cache_write: i % 3 === 0 ? 1_000 : 0,
        cache_write_long: i % 11 === 0 ? 500 : 0, fast: i % 13 === 0 ? 1 : 0 }));
    }
    installUsageCache(d, NOW);
    return d;
  };
  const ts = made("ts"), mb = made("mb");
  const builder = new MbProcess(binary!, ["--builder", "usage-cache", "--db", join(dir, "mb.db")]);
  try {
    for (const at of [NOW, NOW + 3 * 24 * 3_600_000]) {
      for (;;) if (usageCacheStep(ts, at).done) break;
      for (let n = 0; ; n++) {
        assert.ok(n < 50);
        const answered = new Promise<{ done: boolean; error?: string }>((resolve) => builder.once("message", resolve));
        builder.postMessage({ now: at });
        const said = await answered;
        assert.equal(said.error, undefined);
        if (said.done) break;
      }
      const all = (d: DatabaseSync, sql: string) => JSON.stringify(d.prepare(sql).all());
      for (const sql of ["SELECT * FROM usage_cache_15m ORDER BY scope, quarter, session, profile, runtime, model, fast",
        "SELECT * FROM usage_cache_dirty", "SELECT after_at, until, done FROM usage_cache_fill"]) {
        assert.equal(all(mb, sql), all(ts, sql), `${at}: ${sql}`);
      }
      // (a call written, its session noted: what the reader reads is what this one reads)
      put(ts, call({ id: `w${at}`, at: at - 1_000, session: "s1", context: 21_000, cache_read: 20_000 }));
      put(mb, call({ id: `w${at}`, at: at - 1_000, session: "s1", context: 21_000, cache_read: 20_000 }));
    }
    assert.ok((ts.prepare("SELECT COUNT(*) AS n FROM usage_cache_15m").get() as { n: number }).n > 0);
  } finally {
    await builder.terminate();
    ts.close(); mb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Bedrock stamp is the model it names: a continuation", () => {
  const d = db();
  installUsageCache(d, 0);
  const calls = [
    call({ id: "a", at: 1_000, model: "claude-opus-5-5", context: 20_000, cache_write: 20_000 }),
    call({ id: "b", at: 2_000, model: "us.anthropic.claude-opus-5-5-v1:0", context: 20_000, cache_read: 20_000 }),
  ];
  for (const c of calls) put(d, c);
  same(d, calls, "stamp");
  assert.equal([...kept(d).values()].reduce((n, a) => n + a.cont!, 0), 1);
});

test("a session gone keeps its workspace whether its calls are noted by the fill first, written again before, or between steps", () => {
  const DAY = 24 * 3_600_000;
  const NOW = 30 * DAY;
  const make = () => {
    const d = db();
    d.prepare("INSERT INTO sessions (key, ws) VALUES ('sb', 'B'), ('sh', NULL)").run();
    for (let i = 0; i < 6; i++) put(d, call({ id: `b${i}`, at: NOW - DAY + i * 60_000, session: "sb", profile: "shared", context: 20_000, cache_write: 20_000 }));
    put(d, call({ id: "h0", at: NOW - DAY, session: "sh", profile: "shared", context: 20_000 }));
    d.prepare("DELETE FROM sessions WHERE key = 'sb'").run();
    installUsageCache(d, NOW);
    return d;
  };
  const late = call({ id: "b9", at: NOW - DAY + 9 * 60_000, session: "sb", profile: "shared", context: 20_000, cache_read: 0, cache_write: 20_000 });
  const orders: Record<string, DatabaseSync> = {};
  { const d = make(); flush(d, NOW); put(d, late); d.prepare("UPDATE usage SET cache_read = 5 WHERE id = 'b2'").run(); orders.first = d; }
  { const d = make(); put(d, late); d.prepare("UPDATE usage SET cache_read = 5 WHERE id = 'b2'").run(); orders.before = d; }
  { const d = make(); usageCacheStep(d, NOW, 3); put(d, late); d.prepare("UPDATE usage SET cache_read = 5 WHERE id = 'b2'").run(); usageCacheStep(d, NOW, 3); orders.between = d; }
  // (once the fill has looked at everything, a read with sessions noted says what they will be made into; before it has,
  // nothing is said of the calls from before it was installed that it has yet to look at)
  const from = Math.floor((NOW - 2 * DAY) / 3_600_000);
  const noted = read(orders.first!, from);
  assert.ok((orders.first!.prepare("SELECT COUNT(*) AS n FROM usage_cache_dirty").get() as { n: number }).n > 0, "sessions noted");
  for (const d of Object.values(orders)) flush(d, NOW, 3);
  assert.equal(read(orders.first!, from), noted, "read with sessions noted: the same as once made");
  assert.equal(rows15m(orders.before!), rows15m(orders.first!), "written again before the fill");
  assert.equal(rows15m(orders.between!), rows15m(orders.first!), "written again between its steps");
  assert.equal(read(orders.before!, from), noted);
  assert.equal(read(orders.between!, from), noted);
  for (const d of Object.values(orders)) {
    const byScope = d.prepare("SELECT scope, SUM(records) AS n FROM usage_cache_15m GROUP BY scope ORDER BY scope").all() as { scope: string; n: number }[];
    assert.deepEqual(byScope.map((r) => [r.scope, r.n]), [["", 1], ["B", 7]], "B's calls B's alone; the home one's its own");
  }
});

test("any order of writes, changes, removals and steps, before and after a letting go, comes to the same quarters and the same read", async () => {
  const { paceView } = await import("../src/accounts/pace.ts");
  const DAY = 24 * 3_600_000;
  const H = 3_600_000;
  const END = 12 * DAY;
  type Op = [string, (d: DatabaseSync) => void];
  const base = (runtime: string) => [
    call({ id: "d1", at: DAY, context: 20_000, runtime }),
    call({ id: "d5", at: 5 * DAY, context: 20_000, runtime, cache_read: 20_000 }),
    call({ id: "d10", at: 10 * DAY, context: 20_000, runtime, cache_write: 20_000 }),
    call({ id: "d11", at: 10 * DAY + 60_000, context: 21_000, runtime, cache_read: 20_000, session: "s1" }),
  ];
  const ops = (runtime: string): Op[] => [
    ["write", (d) => put(d, call({ id: "w3", at: 3 * DAY, context: 20_000, runtime, cache_read: 19_000 }))],
    ["late day 0", (d) => put(d, call({ id: "d0", at: 0, context: 20_000, runtime }))],
    ["delete day 1", (d) => d.prepare("DELETE FROM usage WHERE id = 'd1'").run()],
    ["day 10 +1ms", (d) => d.prepare("UPDATE usage SET at = at + 1 WHERE id = 'd10'").run()],
    ["calls", (d) => d.prepare("UPDATE usage SET calls = calls + 1 WHERE id = 'd11'").run()],
    ["fast", (d) => d.prepare("UPDATE usage SET fast = 1 WHERE id = 'd11'").run()],
    ["input", (d) => d.prepare("UPDATE usage SET input = 5000 WHERE id = 'd11'").run()],
    ["cache_read", (d) => d.prepare("UPDATE usage SET cache_read = 15000 WHERE id = 'd11'").run()],
    ["profile", (d) => d.prepare("UPDATE usage SET profile = 'p2' WHERE id = 'd11'").run()],
    ["model", (d) => d.prepare("UPDATE usage SET model = 'gpt-6.2-sol' WHERE id = 'd5'").run()],
    ["replace elsewhere", (d) => put(d, call({ id: "d5", at: 5 * DAY, context: 20_000, runtime, session: "s2" }), "INSERT OR REPLACE")],
    ["replace as a subagent", (d) => put(d, call({ id: "d10", at: 10 * DAY, context: 20_000, runtime, subagent: 1 }), "INSERT OR REPLACE")],
    ["session gone", (d) => d.prepare("DELETE FROM sessions WHERE key = 's1'").run()],
    ["step", (d) => usageCacheStep(d, 11 * DAY, 1)],
    ["let go (day 11)", (d) => flush(d, 11 * DAY)],
  ];
  const outcome = (d: DatabaseSync) => {
    const cacheHours = readCacheBuckets(d, true, Math.floor((END - CACHE_KEEP_MS) / H) * 4 + 4);
    const pace = JSON.stringify(paceView(END, { quotas: [], spend: [], cacheHours }, () => true));
    flush(d, END);
    return { pace, rows: rows15m(d) };
  };
  let seed = 11;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (const runtime of ["claude", "agy"]) {
    const all = ops(runtime);
    for (let t = 0; t < 60; t++) {
      // (a few of the changes, in an order, then the same in another, and all of them at once before any step)
      const picked = all.filter(() => rand() < 0.45);
      const shuffled = [...picked].sort(() => rand() - 0.5);
      const run = (order: Op[], steps: boolean) => {
        const d = db();
        d.prepare("INSERT INTO sessions (key, ws) VALUES ('s1', 'wa'), ('s2', NULL)").run();
        installUsageCache(d, 0);
        for (const c of base(runtime)) put(d, c);
        for (const [name, op] of order) if (steps || !name.startsWith("step") && !name.startsWith("let go")) op(d);
        return outcome(d);
      };
      const want = run(picked, false);
      const a = run(picked, true);
      const b = run(shuffled, true);
      const names = picked.map(([n]) => n).join(", ");
      assert.equal(a.rows, want.rows, `${runtime}: ${names}`);
      assert.equal(a.pace, want.pace, `${runtime}: /profiles/pace with sessions noted: ${names}`);
      const want2 = run(shuffled, false);
      assert.equal(b.rows, want2.rows, `${runtime} shuffled: ${shuffled.map(([n]) => n).join(", ")}`);
      assert.equal(b.pace, want2.pace, `${runtime} shuffled, /profiles/pace: ${shuffled.map(([n]) => n).join(", ")}`);
      // (the same calls in the end whichever order they came in, but where a replace has the last word over a change of
      // the same call: the same quarters)
      if (!picked.some(([n]) => n.startsWith("replace"))) assert.equal(b.rows, a.rows, `${runtime}: ${names} in two orders`);
    }
  }
});

test("the fill goes on by one seek however many calls share a time", () => {
  const d = db();
  installUsageCache(d, 0);
  const plan = (d.prepare(`EXPLAIN QUERY PLAN ${FILL_READ_SAME}`).all(0, -1, 5) as { detail: string }[]).map((r) => r.detail).join("; ");
  assert.match(plan, /at=\? AND rowid>\?/, plan);
  // 20,000 calls of one time: looked at, every one once, in steps that each read what they look at
  const put1 = d.prepare("INSERT INTO usage (id, at, session, runtime, model, input, cache_read, cache_write, cache_write_long, output, context) VALUES (?, 5, ?, 'claude', 'm', 1, 0, 0, 0, 1, 0)");
  d.exec("BEGIN");
  for (let i = 0; i < 20_000; i++) put1.run(`s${String(i).padStart(5, "0")}`, `s${i % 40}`);
  d.exec("COMMIT");
  d.exec(`DELETE FROM usage_cache_dirty; DELETE FROM usage_cache_15m; UPDATE usage_cache_fill SET after_at = NULL, after_rowid = NULL, until = 10, done = 0`);
  let steps = 0;
  for (;;) { steps++; if (usageCacheStep(d, 10, 1_000).done) break; assert.ok(steps < 40); }
  assert.equal((d.prepare("SELECT SUM(records) AS n FROM usage_cache_15m").get() as { n: number }).n, 20_000);
});

test("a step making a session again between a read's noted sessions and its read of what is kept never counts it twice", () => {
  const d = db();
  installUsageCache(d, 0);
  const H = 3_600_000;
  const calls = [
    call({ id: "a", at: H, context: 40_000, cache_write: 40_000 }),
    call({ id: "b", at: H + 60_000, context: 41_000, cache_read: 40_000, cache_write: 1_000 }),
    call({ id: "c", at: H, session: "s2", context: 30_000 }),
  ];
  for (const c of calls) put(d, c);
  usageCacheStep(d, 0, 1); // (s1 made, s2 still noted)
  put(d, call({ id: "d", at: H + 120_000, context: 42_000, cache_read: 41_000 })); // (s1 noted again)
  const noted = dirtyCache(d, 0);
  assert.deepEqual(JSON.parse(noted.sessions), ["s1", "s2"]);
  // (the step another process runs lands between the two reads: s1 made, its note let go of)
  writeSession(d, "s1", 0);
  const kept = d.prepare(CACHE_HOURS_READ).all(0, noted.sessions) as { calls: number }[];
  assert.deepEqual(kept, [], "neither of the sessions made in memory read again as kept");
  const keptQ = d.prepare(CACHE_QUARTERS_READ).all(0, noted.sessions) as unknown[];
  assert.deepEqual(keptQ, []);
  // and a read as a whole, at any point of it, says what the rules make of the calls
  const whole = read(d);
  flush(d);
  assert.equal(read(d), whole);
  assert.equal(readCacheBuckets(d, true, 0).reduce((n, b) => n + b.calls, 0), 4, "four calls, each once");
});

test("a read makes every noted session in memory, however many: 65 written, then all taken out, before any step", () => {
  const d = db();
  installUsageCache(d, 0);
  const H = 3_600_000;
  for (let i = 0; i < 65; i++) put(d, call({ id: `c${i}`, at: H, session: `s${String(i).padStart(2, "0")}`, input: 20_000 }));
  const sum = (hours: boolean) => readCacheBuckets(d, hours, 0).reduce((n, b) => n + b.totalIn, 0);
  assert.equal(sum(true), 1_300_000);
  assert.equal(sum(false), 1_300_000);
  flush(d);
  for (let i = 0; i < 65; i++) d.prepare("DELETE FROM usage WHERE id = ?").run(`c${i}`);
  assert.equal(sum(true), 0, "the quarters kept of all 65 left out, none made of what is gone");
  assert.equal(sum(false), 0);
});

test("a read is one snapshot: a write another connection commits in the middle of it is seen whole or not at all", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "usage-cache-snap-"));
  try {
    const path = join(dir, "s.db");
    const a = db(path);
    a.exec("PRAGMA journal_mode = WAL");
    installUsageCache(a, 0);
    const H = 3_600_000;
    put(a, call({ id: "x", at: H, session: "s1" }));
    put(a, call({ id: "y", at: H, session: "s2" }));
    const b = new DatabaseSync(path, { timeout: 5_000 });
    // (as the read has made the first noted session, the other connection makes both of two calls)
    let made = 0;
    const seen = new Proxy(a, {
      get(target, key) {
        if (key !== "prepare") { const v = Reflect.get(target, key, target); return typeof v === "function" ? v.bind(target) : v; }
        return (sql: string) => {
          const st = target.prepare(sql);
          if (sql !== CALLS_READ) return st;
          return { all: (...args: never[]) => {
            const out = st.all(...args);
            if (++made === 1) b.exec("BEGIN IMMEDIATE; UPDATE usage SET calls = 2 WHERE id IN ('x', 'y'); COMMIT;");
            return out;
          } };
        };
      },
    });
    const total = readCacheBuckets(seen as DatabaseSync, true, 0).reduce((n, x) => n + x.calls, 0);
    assert.equal(made, 2);
    assert.ok(total === 2 || total === 4, `whole or not at all: ${total}`);
    assert.equal(readCacheBuckets(a, true, 0).reduce((n, x) => n + x.calls, 0), 4, "and the next read sees it");
    b.close(); a.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the fill makes a long session once, not again for each page of its calls; one written meanwhile is made again", () => {
  const d = db();
  const NOW = 400 * 3_600_000;
  const put1 = d.prepare("INSERT INTO usage (id, at, session, runtime, model, input, cache_read, cache_write, cache_write_long, output, context) VALUES (?, ?, 'long', 'claude', 'm', 1, 0, 0, 0, 1, 20000)");
  d.exec("BEGIN");
  for (let i = 0; i < 4_096; i++) put1.run(`l${String(i).padStart(4, "0")}`, NOW - 100 * 3_600_000 + i * 1_000);
  d.exec("COMMIT");
  installUsageCache(d, NOW);
  // (each read of a session's calls counted, and the rows it gave)
  let reads = 0, rows = 0, late = false;
  const counted = new Proxy(d, {
    get(target, key) {
      if (key !== "prepare") { const v = Reflect.get(target, key, target); return typeof v === "function" ? v.bind(target) : v; }
      return (sql: string) => {
        const st = target.prepare(sql);
        if (sql !== CALLS_READ) return st;
        return { all: (...args: never[]) => { const out = st.all(...args) as unknown[]; reads++; rows += out.length; return out; } };
      };
    },
  });
  for (let n = 0; ; n++) {
    assert.ok(n < 100);
    const s = usageCacheStep(counted as DatabaseSync, NOW, 256);
    if (n === 3 && !late) {
      // (a call of it written while the fill goes on: noted by its trigger, made again)
      put(d, call({ id: "l-late", at: NOW + 1_000, session: "long", runtime: "claude", model: "m", context: 20_000 }));
      late = true;
    }
    if (s.done) break;
  }
  assert.equal(reads, 2, "made once by the fill, once for the call written meanwhile");
  assert.equal(rows, 4_096 + 4_097);
  assert.equal((d.prepare("SELECT SUM(records) AS n FROM usage_cache_15m").get() as { n: number }).n, 4_097);
  assert.ok(CACHE_STEP_SESSIONS >= 1);
});

test("calls of one time come in id order however they were written", () => {
  const d = db();
  installUsageCache(d, 0);
  const calls: Call[] = [];
  for (let i = 2_047; i >= 0; i--) {
    const c = call({ id: `t${String(i).padStart(4, "0")}`, at: 5_000, context: 20_000 + (i % 3) * 1_000, cache_read: i % 2 === 0 ? 20_000 : 0 });
    put(d, c);
    calls.push(c);
  }
  const ids = (d.prepare(CALLS_READ).all("s1", 0) as { id: string }[]).map((r) => r.id);
  assert.deepEqual(ids, [...ids].sort(), "by id");
  assert.equal(ids.length, 2_048);
  same(d, calls, "one time, written backwards");
});

test("the reader's builder handles NULL fields, multi-bucket switching, and interleaved WAL writes without losing calls", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { MbProcess, pionBinary } = await import("../src/read/mb-reader.ts");
  const binary = pionBinary();
  assert.notEqual(binary, null, "the reader is built (pion/station/scripts/build.sh, or STILLFAIL_PION_READER)");
  const dir = mkdtempSync(join(tmpdir(), "usage-cache-wal-"));
  const NOW = 400 * 3_600_000;
  const mbPath = join(dir, "mb.db");
  const tsPath = join(dir, "ts.db");
  const seed = (path: string) => {
    const d = db(path);
    d.exec("PRAGMA journal_mode = WAL");
    d.prepare("INSERT INTO sessions (key, ws) VALUES ('s0', NULL), ('s1', 'wa'), ('s2', 'wb')").run();
    installUsageCache(d, NOW);
    const ins = d.prepare(
      "INSERT INTO usage (id, at, session, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, context, calls) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 1, ?, ?)",
    );
    d.exec("BEGIN IMMEDIATE");
    // Prev calls before keptFrom(NOW) to verify prev_at + prev_read carry-over
    const prevAt = keptFrom(NOW) * QUARTER_MS - 60_000;
    ins.run("prev-0", prevAt, "s0", "p1", "claude", "anthropic/claude-opus-5.5", 0, 10, 0, 40_000, 0, 40_000, 1);
    ins.run("prev-null", prevAt, "s1", null, "claude", null, 0, 10, 0, 0, 0, null, 1);
    const models = ["claude-opus-5-5", "anthropic/claude-opus-5.5", "us.anthropic.claude-opus-5-5-v1:0", "gpt-6.2-sol", null];
    const profiles = ["p1", "p2", null];
    for (let i = 0; i < 3_000; i++) {
      const s = `s${i % 3}`;
      const at = keptFrom(NOW) * QUARTER_MS + Math.floor(i / 5) * 60_000 + (i % 5);
      const model = models[i % models.length]!;
      const profile = profiles[i % profiles.length]!;
      const runtime = i % 7 === 0 ? "agy" : "claude";
      const fast = i % 11 === 0 ? 1 : 0;
      const ctx = i % 13 === 0 ? null : 20_000 + (i % 9) * 5_000;
      ins.run(`c${String(i).padStart(4, "0")}`, at, s, profile, runtime, model, fast, 100, i % 4 === 0 ? 0 : 20_000, 500, i % 17 === 0 ? 200 : 0, ctx, 1 + (i % 2));
    }
    d.exec("COMMIT");
    return d;
  };
  const ts = seed(tsPath);
  const mb = seed(mbPath);
  const writer = new DatabaseSync(mbPath, { timeout: 5_000 });
  const builder = new MbProcess(binary!, ["--builder", "usage-cache", "--db", mbPath]);
  try {
    const stepOnce = () => new Promise<{ done: boolean; error?: string }>((resolve) => {
      builder.once("message", resolve);
      builder.postMessage({ now: NOW });
    });
    const inFlight = stepOnce();
    // Issue concurrent WAL writes on a second connection while the builder is stepping
    const concurrent: Call[] = [];
    for (let j = 0; j < 20; j++) {
      const c = call({
        id: `conc-${j}`,
        at: NOW - 30_000 + j * 1_000,
        session: `s${j % 3}`,
        profile: j % 2 === 0 ? "p1" : "p2",
        model: "claude-opus-5-5",
        context: 45_000 + j * 100,
        cache_read: 40_000,
        cache_write: 5_000,
      });
      concurrent.push(c);
      writer.exec("BEGIN IMMEDIATE");
      put(writer, c);
      writer.exec("COMMIT");
      put(ts, c);
    }
    const first = await inFlight;
    assert.equal(first.error, undefined);
    // Drain any dirty sessions marked after the first step's snapshot
    for (let n = 0; n < 20; n++) {
      const dirty = (mb.prepare("SELECT COUNT(*) AS n FROM usage_cache_dirty").get() as { n: number }).n;
      if (dirty === 0) break;
      const next = await stepOnce();
      assert.equal(next.error, undefined);
    }
    for (;;) if (usageCacheStep(ts, NOW).done) break;
    assert.equal((mb.prepare("SELECT COUNT(*) AS n FROM usage_cache_dirty").get() as { n: number }).n, 0, "no dirty sessions left");
    assert.equal(rows15m(mb), rows15m(ts), "Pion short-lock builder matches TS reference including concurrent WAL writes");
    assert.equal(read(mb, Math.ceil(keptFrom(NOW) / 4)), read(ts, Math.ceil(keptFrom(NOW) / 4)), "reads match");
  } finally {
    await builder.terminate();
    writer.close();
    ts.close();
    mb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
