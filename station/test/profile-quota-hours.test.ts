// An account's last hours (store/profile-hours.ts, accounts/pace.ts, GET /profiles/pace): an allowance kept as its
// hour's and cut where it is written, the calls' spending read of usage_15m by hour and model, and the
// read given only the accounts the viewer's workspace may run on.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Accounts } from "../src/accounts/index.ts";
import { learn as learnCatalog } from "../src/accounts/catalog.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { agyAllowance, agyScopeForModel } from "../src/accounts/agy-quota.ts";
import { compactWindow, encodePaceCompact, pacePrefixSha, paceView, sameQuotaHours, spendScopes, spendWeight, type PaceCompactFull, type PaceCompactTail, type PaceHourWindowV2, type PaceProfileV2, type PaceViewV2 } from "../src/accounts/pace.ts";
import { routes } from "../src/api/routes/accounts.ts";
import type { Request } from "../src/api/request.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { HOUR_MS, hourWindows, PACE_HOURS, type QuotaHour, SPEED_QUARTER_HOURS } from "../src/store/profile-hours.ts";
import { fingerprint } from "../src/sessions/decision.ts";
import { temp } from "./accounts-fakes.ts";
import { testClock } from "./hub-fakes.ts";

/// A store on a clock the test sets.
function storeAt(start: number) {
  const time = { now: start };
  const clock = { ...testClock().clock, currentTimeMillisUnsafe: () => time.now };
  return { store: Store.open(":memory:", null, clock), time, clock };
}

const quota = (at: number, used: number, fable = 10) => ({
  state: "ok", checkedAt: at, detail: null,
  windows: [{ label: "5 小时", usedPercent: used / 2, resetsAt: at + 2 * HOUR_MS, minutes: 300 }, { label: "每周", usedPercent: used, resetsAt: at + 50 * HOUR_MS, minutes: 10080 }],
  scoped: [{ label: "每周 · Fable", usedPercent: fable, resetsAt: at + 50 * HOUR_MS, minutes: 10080, scope: "Fable" }],
});

let ids = 0;
function call(store: Store, at: number, profile: string | null, runtime: string, model: string | null, tokens: { input?: number; output?: number; cacheRead?: number } = {}) {
  store.db.prepare(`INSERT INTO usage (id, at, session, profile, runtime, model, input, cache_read, cache_write, cache_write_long, output)
    VALUES (?, ?, 's', ?, ?, ?, ?, ?, 0, 0, ?)`).run(`u${ids++}`, at, profile, runtime, model, tokens.input ?? 0, tokens.cacheRead ?? 0, tokens.output ?? 0);
}

describe("an account's last hours", () => {
  test("an allowance read is kept as its hour's, the last reading of the hour, and those PACE_HOURS before it go as it is written", () => {
    const start = 500_000 * HOUR_MS;
    const { store, time } = storeAt(start);
    store.setProfileQuota("cc", quota(start + 60_000, 20));
    store.setProfileQuota("cc", quota(start + 30 * 60_000, 24));
    // Unread or refused says nothing of an hour.
    store.setProfileQuota("cc", { state: "unavailable", windows: [], checkedAt: start + 40 * 60_000 });
    let read = store.profileHours(start / HOUR_MS);
    assert.equal(read.quotas.length, 1);
    assert.deepEqual(read.quotas[0]!.windows.map((w) => [w.label, w.scope, w.usedPercent, w.minutes]), [
      ["5 小时", null, 12, 300], ["每周", null, 24, 10080], ["每周 · Fable", "Fable", 10, 10080],
    ]);
    // An hour each, up to 193 hours later: the oldest goes as the newest is written.
    for (let h = 1; h <= PACE_HOURS + 1; h++) store.setProfileQuota("cc", quota(start + h * HOUR_MS, 30));
    const rows = store.db.prepare("SELECT hour FROM profile_quota_hours WHERE profile = 'cc' ORDER BY hour").all() as { hour: number }[];
    assert.equal(rows.length, PACE_HOURS + 1);
    assert.equal(rows[0]!.hour, start / HOUR_MS + 1);
    time.now = start + (PACE_HOURS + 1) * HOUR_MS;
    read = store.profileHours(time.now / HOUR_MS);
    assert.equal(read.quotas.length, PACE_HOURS + 1);
    store.forgetProfileHours("cc");
    assert.equal(store.profileHours(time.now / HOUR_MS).quotas.length, 0);
    store.close();
  });

  test("an hour keeps what a window is and whose only where its allowance said them, and pace says them as kept", () => {
    const start = 500_000 * HOUR_MS;
    const { store } = storeAt(start);
    store.setProfileQuota("cc", {
      state: "ok", checkedAt: start + 60_000, detail: null,
      windows: [
        { label: "5 小时", kind: "rolling", usedPercent: 10, resetsAt: null, minutes: 300 },
        { label: "每周 · Opus", kind: "weekly", group: " Opus ", usedPercent: 20, resetsAt: null, minutes: 10080 },
        { label: "每周", usedPercent: 30, resetsAt: null, minutes: 10080 },
      ],
      scoped: [{ label: "每周 · Fable", kind: "weekly", group: "Fable", usedPercent: 5, resetsAt: null, minutes: 10080, scope: "Fable" }],
    });
    const kept = store.profileHours(start / HOUR_MS).quotas[0]!.windows;
    assert.deepEqual(kept, [
      { label: "5 小时", kind: "rolling", scope: null, usedPercent: 10, resetsAt: null, minutes: 300 },
      { label: "每周 · Opus", kind: "weekly", group: "Opus", scope: null, usedPercent: 20, resetsAt: null, minutes: 10080 },
      // (an allowance that said neither: kept as an hour was before, byte for byte)
      { label: "每周", scope: null, usedPercent: 30, resetsAt: null, minutes: 10080 },
      { label: "每周 · Fable", kind: "weekly", group: "Fable", scope: "Fable", usedPercent: 5, resetsAt: null, minutes: 10080 },
    ]);
    assert.equal(JSON.stringify(kept[2]), '{"label":"每周","scope":null,"usedPercent":30,"resetsAt":null,"minutes":10080}');
    // A kind no station says, or a group of nothing: not kept.
    assert.deepEqual(hourWindows({ windows: [{ label: "x", kind: "hourly", group: "  ", usedPercent: 1, resetsAt: null }] }), [
      { label: "x", scope: null, usedPercent: 1, resetsAt: null, minutes: null },
    ]);
    // GET /profiles/pace?v=2: what it is and whose beside, the label left out where it was before.
    assert.deepEqual(kept.map(compactWindow), [
      { kind: "rolling", scope: null, usedPercent: 10, resetsAt: null, minutes: 300 },
      { label: "每周 · Opus", kind: "weekly", group: "Opus", scope: null, usedPercent: 20, resetsAt: null, minutes: 10080 },
      { scope: null, usedPercent: 30, resetsAt: null, minutes: 10080 },
      { kind: "weekly", group: "Fable", scope: "Fable", usedPercent: 5, resetsAt: null, minutes: 10080 },
    ]);
    // An hour the same but for what a window is, or whose, is another.
    const hour = (w: QuotaHour["windows"][number]): QuotaHour[] => [{ profile: "cc", hour: 1, at: 1, windows: [w] }];
    const w = kept[1]!;
    assert.equal(sameQuotaHours(hour(w), hour({ ...w })), true);
    assert.equal(sameQuotaHours(hour(w), hour({ ...w, kind: "monthly" })), false);
    assert.equal(sameQuotaHours(hour(w), hour({ ...w, group: "Sonnet" })), false);
    const { kind: _k, group: _g, ...before } = w;
    assert.equal(sameQuotaHours(hour(w), hour(before)), false);
    store.close();
  });

  test("every profile's allowances' hours from an hour on are those kept from it on, by profile and hour, none with none kept", () => {
    const start = 520_000 * HOUR_MS;
    const { store } = storeAt(start);
    const from = start / HOUR_MS;
    assert.deepEqual(store.profileQuotaHours(from), []);
    const put = store.db.prepare("INSERT INTO profile_quota_hours (profile, hour, windows_json, at) VALUES (?, ?, ?, ?)");
    // (one profile's hours all older than asked, one's first at the hour asked, others older and newer, written apart)
    for (const [profile, hours] of [["mid", [-3, -1, 0, 2, 5]], ["old", [-10, -2, -1]], ["edge", [0, 1]], ["a", [-1, 3]], ["zz", [7, -7, 0]]] as const) {
      for (const h of hours) put.run(profile, from + h, JSON.stringify([{ label: `${profile}${h}`, scope: null, usedPercent: h + 50, resetsAt: null, minutes: null }]), (from + h) * HOUR_MS + 1);
    }
    const want = (store.db.prepare("SELECT profile, hour, at, windows_json FROM profile_quota_hours WHERE hour >= ? ORDER BY profile, hour").all(from) as
      { profile: string; hour: number; at: number; windows_json: string }[]).map((r) => ({ profile: r.profile, hour: r.hour, at: r.at, windows: JSON.parse(r.windows_json) }));
    const got = store.profileQuotaHours(from);
    assert.deepEqual(got, want);
    assert.deepEqual(got.map((q) => [q.profile, q.hour - from]), [["a", 3], ["edge", 0], ["edge", 1], ["mid", 0], ["mid", 2], ["mid", 5], ["zz", 0], ["zz", 7]]);
    store.close();
  });

  test("an allowance with windows is kept in one transaction, one without in one statement", () => {
    const start = 550_000 * HOUR_MS;
    const { store } = storeAt(start);
    store.setProfileQuota("cc", quota(start - PACE_HOURS * HOUR_MS - HOUR_MS, 5));
    const said: string[] = [];
    // (on the database under the store's timing proxy, which calls its exec)
    const exec = DatabaseSync.prototype.exec;
    store.db.exec = function (this: DatabaseSync, sql: string) { said.push(sql); return exec.call(this, sql); };
    store.setProfileQuota("cc", quota(start + 60_000, 20));
    assert.deepEqual(said, ["BEGIN IMMEDIATE", "COMMIT"], "the status, its hour and the old hours' cut committed once");
    const rows = store.db.prepare("SELECT hour FROM profile_quota_hours WHERE profile = 'cc'").all() as { hour: number }[];
    assert.deepEqual(rows.map((r) => r.hour), [start / HOUR_MS], "the hour PACE_HOURS before it let go");
    assert.equal((store.profileStatus().get("cc")!.quota as { checkedAt: number }).checkedAt, start + 60_000);
    said.length = 0;
    store.setProfileQuota("cc", { state: "unavailable", windows: [], checkedAt: start + 120_000 });
    assert.deepEqual(said, [], "no hour to keep: a single write, no transaction");
    assert.equal((store.profileStatus().get("cc")!.quota as { state: string }).state, "unavailable");
    store.close();
  });

  test("the calls' spending is usage_15m's, added up by hour and model, as they are written, grown, replaced and taken", () => {
    const start = 600_000 * HOUR_MS;
    const { store } = storeAt(start);
    // (the hour's four quarters added up: two of them here)
    call(store, start + 5, "cc", "claude", "claude-opus-5-5", { input: 1_000_000 });
    call(store, start + 20 * 60_000, "cc", "claude", "claude-opus-5-5", { output: 1_000_000 });
    call(store, start + HOUR_MS, "cc", "claude", "claude-fable-5-2", { output: 100_000 });
    call(store, start + HOUR_MS, null, "claude", "claude-opus-5-5", { output: 100_000 });
    const of = () => store.profileHours(start / HOUR_MS + 1).spend.map((s) => [s.hour - start / HOUR_MS, s.model, s.calls, s.input, s.output]);
    assert.deepEqual(of(), [[0, "claude-opus-5-5", 2, 1_000_000, 1_000_000], [1, "claude-fable-5-2", 1, 0, 100_000]]);
    // A response grown, one taken off, and one written again in its place.
    store.db.prepare("UPDATE usage SET output = 2000000 WHERE id = ?").run(`u${ids - 3}`);
    store.db.prepare("DELETE FROM usage WHERE id = ?").run(`u${ids - 4}`);
    assert.deepEqual(of(), [[0, "claude-opus-5-5", 1, 0, 2_000_000], [1, "claude-fable-5-2", 1, 0, 100_000]]);
    store.db.prepare(`INSERT OR REPLACE INTO usage (id, at, session, profile, runtime, model, input, cache_read, cache_write, cache_write_long, output)
      VALUES (?, ?, 's', 'cc', 'claude', 'claude-fable-5-2', 0, 0, 0, 0, 300000)`).run(`u${ids - 2}`, start + HOUR_MS);
    assert.deepEqual(of(), [[0, "claude-opus-5-5", 1, 0, 2_000_000], [1, "claude-fable-5-2", 1, 0, 300_000]]);
    // Hours before the PACE_HOURS asked are not read.
    assert.deepEqual(store.profileHours(start / HOUR_MS + PACE_HOURS + 1).spend.map((s) => s.hour - start / HOUR_MS), [1]);
    store.close();
  });

  test("an hour's spending weighs its list price, a model without one a middling price, and counts against its model's window", () => {
    const of = (model: string | null, t: Partial<{ input: number; output: number; cacheRead: number; fast: boolean }>) =>
      spendWeight({ hour: 0, profile: "p", runtime: "claude", model, calls: 1, input: t.input ?? 0, cacheRead: t.cacheRead ?? 0, cacheWrite: 0, cacheWriteLong: 0, output: t.output ?? 0, fast: t.fast ?? false });
    assert.equal(of("claude-opus-5-5", { output: 1_000_000 }), 20);
    assert.equal(of("claude-opus-5-5", { output: 1_000_000, fast: true }), 40);
    assert.equal(of("no-such-model", { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 }), 6.1);
    assert.deepEqual(spendScopes("claude", "claude-fable-5-2"), ["Fable", ""]);
    assert.deepEqual(spendScopes("claude", "claude-opus-5-5"), [""]);
    assert.deepEqual(spendScopes("codex", "gpt-6.1-terra"), [""]);
  });

  test("an Antigravity account's calls count against the windows its allowance names, by the scope it gives them", () => {
    assert.deepEqual(spendScopes("agy", "gemini-4-carbon"), ["gemini"]);
    assert.deepEqual(spendScopes("agy", "gemini-4-hydrogen-high"), ["gemini"]);
    assert.deepEqual(spendScopes("agy", "google/gemini-4-argon[high]"), ["gemini", "Argon"]);
    assert.deepEqual(spendScopes("agy", "us.google.gemma-3-27b"), ["gemini"]);
    assert.deepEqual(spendScopes("agy", null), ["gemini"]);
    assert.deepEqual(spendScopes("agy", "claude-opus-5-5"), ["3p"]);
    assert.deepEqual(spendScopes("agy", "anthropic/claude-fable-5-2"), ["3p"]);
    assert.deepEqual(spendScopes("agy", "gpt-6.1-terra"), ["3p"]);
    // (the rule the station's pool picks an account's window by, the same)
    for (const m of [null, "", "gemini-4-carbon", "google/gemini-4-argon[high]", "us.google.gemma-3-27b", "claude-opus-5-5", "gpt-6.1-terra", "grok-5"]) {
      assert.equal(spendScopes("agy", m)[0], agyScopeForModel(m), String(m));
    }
    // An hour of each kept as the allowance said it, and the hours spent: each scope spent is one of a window kept.
    const H0 = 700_000;
    const { windows, scoped } = agyAllowance({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.6, reset_time: "2026-11-23T04:49:34Z" },
        { id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: "2026-11-16T09:49:34Z" },
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-11-22T13:43:14Z" },
        { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-11-16T09:58:00Z" },
      ] },
      { name: "Gemini 4 Argon", buckets: [{ id: "gemini-argon-wtu-weekly", window: "weekly", remaining_fraction: 0.87, reset_time: "2026-11-23T04:25:54Z" }] },
    ] } } });
    const hour = (model: string) => ({ hour: H0 - 1, profile: "ag", runtime: "agy", model, calls: 1, input: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 1_000_000, fast: false });
    const view = paceView(H0 * HOUR_MS, {
      quotas: [{ profile: "ag", hour: H0 - 1, at: H0 * HOUR_MS - 1, windows: [...windows, ...scoped].map((w) => ({ label: w.label, scope: w.scope ?? null, usedPercent: w.usedPercent, resetsAt: w.resetsAt, minutes: w.minutes ?? null })) }],
      spend: [hour("gemini-4-carbon"), hour("gemini-4-argon"), hour("claude-opus-5-5")],
    }, () => true);
    const kept = new Set(view.profiles.ag!.quotas[0]!.windows.map((w) => w.scope));
    const spent = view.profiles.ag!.spend.map((s) => s.scope);
    assert.deepEqual(spent, ["3p", "Argon", "gemini"]);
    for (const scope of spent) assert.ok(kept.has(scope), `${scope} of ${[...kept]}`);
  });

  test("GET /profiles/pace gives the hours of the accounts the viewer's workspace may run on, none of another's", async () => {
    const data = temp("pace-routes");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [
        { id: "cc", runtime: "claude", home: "homes/cc", withheld: ["W2"] },
        { id: "cx", runtime: "codex", home: "homes/cx" },
      ],
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const start = 800_000 * HOUR_MS;
    const { store, time } = storeAt(start);
    const accounts = new Accounts({
      data, store, config, loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never, machine: null, checkOnStart: false,
      check: async () => ({ state: "ok", detail: "", models: [], checkedAt: 0 }),
      quota: null,
      discover: async (profile) => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: fingerprint(profile) }),
      workspaces: () => ["W1", "W2"],
    });
    accounts.start();
    const table = routes({ accounts, overview: () => ({}) });
    const get = async (viewer: Request["viewer"]): Promise<any> => {
      const r: Request = { method: "GET", path: "/profiles/pace", query: [], headers: {}, body: Buffer.from(""), viewer, lang: "zh" };
      for (const route of table) {
        const found = route.method === "GET" ? route.pattern.exec(r.path) : null;
        if (found) return JSON.parse(String((await route.handle(r, found.slice(1))).body));
      }
      throw new Error("no route");
    };
    try {
      store.setProfileQuota("cc", quota(start - 2 * HOUR_MS, 40));
      store.setProfileQuota("cx", quota(start - HOUR_MS, 10));
      call(store, start - HOUR_MS + 1, "cc", "claude", "claude-fable-5-2", { output: 1_000_000 });
      call(store, start - HOUR_MS + 2, "cx", "codex", "gpt-6.1-terra", { output: 1_000_000 });
      const home = { sub: "s", email: "o@example.com", name: "", role: "owner", workspace: "W1", device: "d" };
      const seen = await get(home);
      assert.equal(seen.nowAt, start);
      assert.equal(seen.fromHour, start / HOUR_MS - PACE_HOURS);
      assert.deepEqual(Object.keys(seen.profiles).sort(), ["cc", "cx"]);
      assert.deepEqual(seen.profiles.cc.quotas.map((q: any) => q.hour - start / HOUR_MS), [-2]);
      assert.deepEqual(seen.profiles.cc.spend, [{ hour: start / HOUR_MS - 1, scope: "", weight: 40 }, { hour: start / HOUR_MS - 1, scope: "Fable", weight: 40 }]);
      assert.deepEqual(seen.profiles.cx.spend, [{ hour: start / HOUR_MS - 1, scope: "", weight: 5 }]);
      // A joined workspace the account is withheld from sees none of it.
      const joined = { ...home, workspace: "W2", home: false };
      assert.deepEqual(Object.keys((await get(joined)).profiles), ["cx"]);
      // Read again in the same minute: what was read then, until an allowance is kept.
      call(store, start - HOUR_MS + 3, "cx", "codex", "gpt-6.1-terra", { output: 1_000_000 });
      assert.deepEqual((await get(home)).profiles.cx.spend, [{ hour: start / HOUR_MS - 1, scope: "", weight: 5 }]);
      time.now = start + 60_000;
      assert.deepEqual((await get(home)).profiles.cx.spend, [{ hour: start / HOUR_MS - 1, scope: "", weight: 10 }]);
    } finally {
      accounts.close();
      store.close();
    }
  });

  test("GET /profiles/pace reads again only what changed: an allowance kept its profile's hours, each minute the calls' last two hours, every 15 minutes or as the clock goes back all", async () => {
    const data = temp("pace-cache");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }, { id: "cx", runtime: "codex", home: "homes/cx" }],
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 810_000;
    const t0 = H * HOUR_MS + 50 * 60_000;
    const { store, time, clock } = storeAt(t0);
    const used = { cc: 40 };
    const accounts = new Accounts({
      data, store, config, loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never, machine: null, checkOnStart: false, clock,
      check: async () => ({ state: "ok", detail: "", models: [], checkedAt: 0 }),
      quota: async () => quota(time.now, used.cc) as never,
      discover: async (profile) => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: fingerprint(profile) }),
      workspaces: () => ["W1"],
    });
    accounts.start();
    // What the accounts asked of the store, while `record` says so.
    const asked: [string, ...unknown[]][] = [];
    let record = true;
    // A read that throws once, as the database refusing it would (SQLITE_BUSY, an I/O error).
    const failing = new Set<string>();
    for (const name of ["profileHours", "profileQuotaHours", "profileQuotaHoursFor", "profileSpendHours", "profileSpeedQuarters"] as const) {
      const real = (store[name] as (...a: unknown[]) => unknown).bind(store);
      (store as any)[name] = (...args: unknown[]) => {
        if (record) asked.push([name, ...args]);
        if (failing.delete(name)) throw new Error("database is locked");
        return real(...args);
      };
    }
    const table = routes({ accounts, overview: () => ({}) });
    const home = { sub: "s", email: "o@example.com", name: "", role: "owner", workspace: "W1", device: "d" } as Request["viewer"];
    const get = async (): Promise<any> => {
      asked.length = 0;
      const r: Request = { method: "GET", path: "/profiles/pace", query: [], headers: {}, body: Buffer.from(""), viewer: home, lang: "zh" };
      for (const route of table) {
        const found = route.method === "GET" ? route.pattern.exec(r.path) : null;
        if (found) return JSON.parse(String((await route.handle(r, found.slice(1))).body));
      }
      throw new Error("no route");
    };
    // What a read of all of it now gives.
    const fresh = () => {
      record = false;
      try { return JSON.parse(JSON.stringify(paceView(time.now, store.profileHours(Math.floor(time.now / HOUR_MS)), () => true))); }
      finally { record = true; }
    };
    const spendHours = (view: any, profile: string) => view.profiles[profile].spend.filter((s: any) => s.scope === "").map((s: any) => [s.hour - H, s.weight]);
    try {
      // (an allowance's hour that leaves PACE_HOURS as the next hour comes, and calls of an old hour and the last two)
      store.setProfileQuota("cc", quota((H - PACE_HOURS) * HOUR_MS + 1, 5));
      store.setProfileQuota("cx", quota(t0 - HOUR_MS, 10));
      call(store, (H - PACE_HOURS) * HOUR_MS + 1, "cc", "claude", "claude-opus-5-5", { output: 1_000_000 });
      call(store, (H - 5) * HOUR_MS + 1, "cc", "claude", "claude-opus-5-5", { output: 1_000_000 });
      call(store, (H - 1) * HOUR_MS + 1, "cx", "codex", "gpt-6.1-terra", { output: 1_000_000 });
      let seen = await get();
      assert.deepEqual(asked.map((a) => a[0]), ["profileHours", "profileQuotaHours", "profileSpendHours", "profileSpeedQuarters"]);
      assert.deepEqual(seen, fresh());

      // The same minute, an allowance kept: updated in memory with zero SQLite reads.
      time.now = t0 + 1_000;
      used.cc = 60;
      await accounts.refreshQuota("cc");
      seen = await get();
      assert.deepEqual([...asked], []);
      assert.deepEqual(seen.profiles.cc.quotas.map((q: any) => [q.hour - H, q.windows[1].usedPercent]), [[-PACE_HOURS, 5], [0, 60]]);
      assert.equal(seen.nowAt, time.now);
      assert.deepEqual(seen, fresh());

      // The next minute: a read that fails leaves the minute unadvanced and is asked again; then the last two hours are read.
      time.now = t0 + 60_000;
      call(store, H * HOUR_MS + 2, "cc", "claude", "claude-opus-5-5", { output: 1_000_000 });
      call(store, (H - 1) * HOUR_MS + 2, "cx", "codex", "gpt-6.1-terra", { output: 1_000_000 });
      failing.add("profileSpendHours");
      assert.throws(() => accounts.paceView(home), /database is locked/);
      seen = await get();
      assert.deepEqual(asked, [["profileSpendHours", H - 1], ["profileSpeedQuarters", (H - SPEED_QUARTER_HOURS) * 4]]);
      assert.deepEqual(spendHours(seen, "cc"), [[-PACE_HOURS, 20], [-5, 20], [0, 20]]);
      assert.deepEqual(spendHours(seen, "cx"), [[-1, 10]]);
      assert.deepEqual(seen, fresh());

      // Into the next hour, 11 minutes on: the hour that left PACE_HOURS let go of the allowances' and the calls' alike.
      time.now = (H + 1) * HOUR_MS + 60_000;
      seen = await get();
      assert.deepEqual(asked, [["profileSpendHours", H], ["profileSpeedQuarters", (H + 1 - SPEED_QUARTER_HOURS) * 4]]);
      assert.deepEqual(seen.profiles.cc.quotas.map((q: any) => q.hour - H), [0]);
      assert.deepEqual(spendHours(seen, "cc"), [[-5, 20], [0, 20]]);
      assert.deepEqual(seen, fresh());

      // A call taken in late in an hour three before (the calls from before, usagefill): not read the next minute...
      call(store, (H - 3) * HOUR_MS + 1, "cc", "claude", "claude-opus-5-5", { output: 1_000_000 });
      time.now = (H + 1) * HOUR_MS + 2 * 60_000;
      seen = await get();
      assert.deepEqual(asked.map((a) => a.slice(0, 2)), [["profileSpendHours", H], ["profileSpeedQuarters", (H + 1 - SPEED_QUARTER_HOURS) * 4]]);
      assert.deepEqual(spendHours(seen, "cc"), [[-5, 20], [0, 20]]);
      // ...and read once 15 minutes have gone since all of them were.
      time.now = t0 + 15 * 60_000;
      seen = await get();
      // (the allowances' hours read again with them: what another process kept shows too)
      assert.deepEqual(asked, [["profileQuotaHours", H + 1 - PACE_HOURS], ["profileSpendHours", H + 1 - PACE_HOURS], ["profileSpeedQuarters", (H + 1 - SPEED_QUARTER_HOURS) * 4]]);
      assert.deepEqual(spendHours(seen, "cc"), [[-5, 20], [-3, 20], [0, 20]]);
      assert.deepEqual(seen, fresh());
      // The minute after: the last two hours again, all of them not till 15 minutes on.
      time.now += 60_000;
      seen = await get();
      assert.deepEqual(asked, [["profileSpendHours", H], ["profileSpeedQuarters", (H + 1 - SPEED_QUARTER_HOURS) * 4]]);
      assert.deepEqual(seen, fresh());
      // Back over the hour, a few minutes: all of it read again.
      time.now = H * HOUR_MS + 59 * 60_000;
      seen = await get();
      assert.deepEqual(asked, [["profileQuotaHours", H - PACE_HOURS], ["profileSpendHours", H - PACE_HOURS], ["profileSpeedQuarters", (H - SPEED_QUARTER_HOURS) * 4]]);
      assert.deepEqual(seen, fresh());

      // The clock two hours on: all of it read again.
      time.now += 2 * HOUR_MS + 60_000;
      seen = await get();
      assert.deepEqual(asked.map((a) => a[0]), ["profileQuotaHours", "profileSpendHours", "profileSpeedQuarters"]);
      assert.equal(asked[1]![1], Math.floor(time.now / HOUR_MS) - PACE_HOURS);
      assert.deepEqual(seen, fresh());
      // Gone back three hours: the allowances' hours and the calls' all read again.
      time.now -= 3 * HOUR_MS;
      seen = await get();
      const back = Math.floor(time.now / HOUR_MS) - PACE_HOURS;
      assert.deepEqual(asked, [["profileQuotaHours", back], ["profileSpendHours", back], ["profileSpeedQuarters", (back + PACE_HOURS - SPEED_QUARTER_HOURS) * 4]]);
      assert.deepEqual(seen, fresh());

      // A profile deleted, in the same minute: dropped in memory with zero SQLite reads.
      time.now += 1_000;
      await accounts.deleteProfile("cx", home!);
      seen = await get();
      assert.deepEqual([...asked], []);
      assert.equal(seen.profiles.cx, undefined);
    } finally {
      accounts.close();
      store.close();
    }
  });

  test("GET /profiles/pace?v=2 compresses safely, serves unchanged and profile-level deltas, and preserves v1 compatibility", async () => {
    const data = temp("pace-v2");
    const writeCfg = (profiles: unknown[]) => writeFileSync(join(data, "config.json"), JSON.stringify({ profiles, connects: [] }));
    writeCfg([
      { id: "cc", runtime: "claude", home: "homes/cc" },
      { id: "cx", runtime: "codex", home: "homes/cx" },
    ]);
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 820_000;
    const t0 = H * HOUR_MS + 10 * 60_000;
    const { store, time, clock } = storeAt(t0);
    const used = { cc: 40 };
    const makeAccounts = () => {
      const a = new Accounts({
        data, store, config, loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never, machine: null, checkOnStart: false, clock,
        check: async () => ({ state: "ok", detail: "", models: [], checkedAt: 0 }),
        quota: async () => quota(time.now, used.cc) as never,
        discover: async (profile) => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: fingerprint(profile) }),
        workspaces: () => ["W1", "W2"],
      });
      a.start();
      return a;
    };
    const accounts = makeAccounts();
    const failing = new Set<string>();
    const realSpend = store.profileSpendHours.bind(store);
    (store as any).profileSpendHours = (...args: [number]) => {
      if (failing.delete("profileSpendHours")) throw new Error("database is locked");
      return realSpend(...args);
    };
    const table = routes({ accounts, overview: () => ({}) });
    const home = { sub: "s", email: "o@example.com", name: "", role: "owner", workspace: "W1", device: "d" } as Request["viewer"];
    const joined = { ...home, workspace: "W2", home: false } as Request["viewer"];
    const get = async (viewer: Request["viewer"], query: [string, string][] = []): Promise<any> => {
      const r: Request = { method: "GET", path: "/profiles/pace", query, headers: {}, body: Buffer.from(""), viewer, lang: "zh" };
      for (const route of table) {
        const found = route.method === "GET" ? route.pattern.exec(r.path) : null;
        if (found) return JSON.parse(String((await route.handle(r, found.slice(1))).body));
      }
      throw new Error("no route");
    };
    const applyDelta = (base: any, delta: any) => {
      assert.equal(delta.delta, true);
      assert.equal(delta.base, base.rev);
      const profiles: Record<string, any> = {};
      for (const id of delta.keep) profiles[id] = base.profiles[id];
      for (const [id, p] of Object.entries(delta.profiles)) profiles[id] = p;
      return {
        rev: delta.rev,
        nowAt: delta.nowAt,
        fromHour: delta.fromHour,
        profiles,
        speedHours: delta.speedHours ?? base.speedHours,
        speedQuarters: delta.speedQuarters ?? base.speedQuarters,
        cacheHours: delta.cacheHours ?? base.cacheHours,
        cacheQuarters: delta.cacheQuarters ?? base.cacheQuarters,
      };
    };
    try {
      // Seed quotas including scope: null with "Weekly · Fable" and minutes: null.
      store.setProfileQuota("cc", {
        state: "ok", checkedAt: t0 - HOUR_MS, detail: null,
        windows: [
          { label: "5 小时", usedPercent: 10, resetsAt: t0 + 2 * HOUR_MS, minutes: 300 },
          { label: "Weekly · Fable", usedPercent: 15, resetsAt: t0 + 50 * HOUR_MS, minutes: 10080 },
          { label: "5 小时", usedPercent: 20, resetsAt: t0 + 2 * HOUR_MS, minutes: null },
        ],
        scoped: [{ label: "每周 · Fable", usedPercent: 25, resetsAt: t0 + 50 * HOUR_MS, minutes: 10080, scope: "Fable" }],
      });
      store.setProfileQuota("cx", quota(t0 - HOUR_MS, 20));
      store.db.prepare(`INSERT INTO usage (id, at, session, profile, runtime, model, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output)
        VALUES ('sp1', ?, 's', 'cc', 'claude', 'claude-opus-5-5', 0, 0, 0, 0, 1000, 1000, 1000)`).run(t0 - HOUR_MS);

      // v1 keeps all labels intact and is never mutated by v2.
      const v1Before = await get(home);
      const v2Full = await get(home, [["v", "2"]]);
      const v1After = await get(home);
      assert.deepEqual(v1After, v1Before);
      assert.equal(v1After.profiles.cc.quotas[0].windows[0].label, "5 小时");
      assert.equal(v1After.profiles.cc.quotas[0].windows[3].label, "每周 · Fable");

      // v2 window compression rules:
      const w = v2Full.profiles.cc.quotas[0].windows;
      assert.equal("label" in w[0], false, "minutes!=null & scope=null & no ' · ' omits label");
      assert.equal(w[1].label, "Weekly · Fable", "scope=null & ' · ' MUST keep label");
      assert.equal(w[2].label, "5 小时", "minutes=null MUST keep label");
      assert.equal("label" in w[3], false, "minutes!=null & non-empty scope omits label");
      assert.equal(w[3].scope, "Fable");

      // Same rev -> unchanged.
      const unch = await get(home, [["v", "2"], ["sinceRev", v2Full.rev]]);
      assert.deepEqual(unch, { unchanged: true, rev: v2Full.rev });

      // nextMinute with no data change does NOT advance v2 rev, while legacy v1 nowAt still advances.
      time.now += 60_000;
      const unchMin = await get(home, [["v", "2"], ["sinceRev", v2Full.rev]]);
      assert.deepEqual(unchMin, { unchanged: true, rev: v2Full.rev });
      const v1NextMin = await get(home);
      assert.equal(v1NextMin.nowAt, time.now, "legacy v1 nowAt advances on nextMinute");

      // Legacy v1 reflects label-only changes even when v2 omits that label and keeps its rev.
      store.setProfileQuota("cc", {
        state: "ok", checkedAt: t0 - HOUR_MS, detail: null,
        windows: [
          { label: "5 Hours", usedPercent: 10, resetsAt: t0 + 2 * HOUR_MS, minutes: 300 },
          { label: "Weekly · Fable", usedPercent: 15, resetsAt: t0 + 50 * HOUR_MS, minutes: 10080 },
          { label: "5 小时", usedPercent: 20, resetsAt: t0 + 2 * HOUR_MS, minutes: null },
        ],
        scoped: [{ label: "每周 · Fable", usedPercent: 25, resetsAt: t0 + 50 * HOUR_MS, minutes: 10080, scope: "Fable" }],
      });
      time.now += 15 * 60_000;
      const v1Relabeled = await get(home);
      assert.equal(v1Relabeled.profiles.cc.quotas[0].windows[0].label, "5 Hours", "legacy v1 sees updated label");
      const v2Relabeled = await get(home, [["v", "2"], ["sinceRev", v2Full.rev]]);
      assert.deepEqual(v2Relabeled, { unchanged: true, rev: v2Full.rev }, "v2 rev stays unchanged when omitted label changes");

      // Model catalog price update invalidates cached v2 spend weight and advances rev.
      store.db.prepare(`INSERT INTO usage (id, at, session, profile, runtime, model, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output)
        VALUES ('sp_cat', ?, 's', 'cc', 'claude', 'custom-priced-model', 1000000, 0, 0, 0, 0, 0, 0)`).run(t0 - HOUR_MS);
      try {
        learnCatalog({ "custom-priced-model": { cost: { input: 1, output: 5 } } });
        time.now += 15 * 60_000;
        const cat1 = await get(home, [["v", "2"]]);
        learnCatalog({ "custom-priced-model": { cost: { input: 10, output: 5 } } });
        const cat2 = await get(home, [["v", "2"], ["sinceRev", cat1.rev]]);
        assert.equal(cat2.unchanged, undefined, "catalog price change must invalidate cached v2 rev");
        assert.equal(cat2.delta, true);
        assert.ok(cat2.profiles.cc, "affected profile cc must be sent in delta");
      } finally {
        learnCatalog({});
      }
      const v2PreDirty = await get(home, [["v", "2"]]);

      // Quota refresh updates cache in memory and serves a profile-level delta with cx in keep, cc in profiles.
      time.now += 1_000;
      used.cc = 55;
      await accounts.refreshQuota("cc");
      const delta1 = await get(home, [["v", "2"], ["sinceRev", v2PreDirty.rev]]);
      const full1 = await get(home, [["v", "2"]]);
      assert.equal(delta1.delta, true);
      assert.deepEqual(delta1.keep, ["cx"]);
      assert.deepEqual(Object.keys(delta1.profiles), ["cc"]);
      assert.equal("speedHours" in delta1, false);
      assert.equal("speedQuarters" in delta1, false);
      assert.deepEqual(applyDelta(v2PreDirty, delta1), full1);

      // DB read error on next minute does NOT advance rev or drop the pending refresh.
      store.db.prepare(`INSERT INTO usage (id, at, session, profile, runtime, model, input, cache_read, cache_write, cache_write_long, output, gen_ms, gen_output)
        VALUES ('sp2', ?, 's', 'cx', 'codex', 'gpt-6.1-sol', 0, 0, 0, 0, 500, 500, 500)`).run(t0 - 3 * HOUR_MS);
      time.now += 60_000;
      failing.add("profileSpendHours");
      assert.throws(() => accounts.paceResponse(home, { v: "2", sinceRev: full1.rev }), /database is locked/);
      const delta2 = await get(home, [["v", "2"], ["sinceRev", full1.rev]]);
      const full2 = await get(home, [["v", "2"]]);
      assert.equal(delta2.delta, true);
      assert.ok(Array.isArray(delta2.speedQuarters) && delta2.speedQuarters.length >= 2);
      assert.deepEqual(applyDelta(full1, delta2), full2);

      // Joined workspace sees both, then withholding cc removes it via delta.
      const jFull1 = await get(joined, [["v", "2"]]);
      assert.deepEqual(Object.keys(jFull1.profiles).sort(), ["cc", "cx"]);
      config.update((raw) => {
        raw.profiles = [
          { id: "cc", runtime: "claude", home: "homes/cc", withheld: ["W2"] },
          { id: "cx", runtime: "codex", home: "homes/cx" },
        ];
      });
      const jDelta = await get(joined, [["v", "2"], ["sinceRev", jFull1.rev]]);
      const jFull2 = await get(joined, [["v", "2"]]);
      assert.equal(jDelta.delta, true);
      assert.deepEqual(jDelta.keep, ["cx"]);
      assert.deepEqual(Object.keys(jDelta.profiles), []);
      assert.deepEqual(applyDelta(jFull1, jDelta), jFull2);
      assert.deepEqual(Object.keys(jFull2.profiles), ["cx"]);

      // Unknown sinceRev falls back to full.
      const unknownFallback = await get(home, [["v", "2"], ["sinceRev", "deadbeef:00000000:1"]]);
      assert.equal(unknownFallback.delta, undefined);
      assert.equal(unknownFallback.unchanged, undefined);
      assert.deepEqual(unknownFallback, full2);

      // Scope cache eviction past 16 workspaces allocates a strictly fresh rev on recreation.
      const firstScope = await get({ ...home, workspace: "WE0", home: false } as Request["viewer"], [["v", "2"]]);
      for (let i = 1; i <= 17; i++) {
        await get({ ...home, workspace: `WE${i}`, home: false } as Request["viewer"], [["v", "2"]]);
      }
      const recreated = await get({ ...home, workspace: "WE0", home: false } as Request["viewer"], [["v", "2"], ["sinceRev", firstScope.rev]]);
      assert.equal(recreated.unchanged, undefined, "evicted scope must fall back to full");
      assert.equal(recreated.delta, undefined);
      assert.notEqual(recreated.rev, firstScope.rev, "recreated scope must allocate a strictly new rev");

      // New Accounts instance (new bootEpoch) falls back to full for old sinceRev.
      const accounts2 = makeAccounts();
      try {
        const res2 = accounts2.paceResponse(home, { v: "2", sinceRev: full2.rev }) as any;
        assert.equal(res2.delta, undefined);
        assert.equal(res2.unchanged, undefined);
        assert.notEqual(res2.rev.split(":")[0], full2.rev.split(":")[0]);
      } finally {
        accounts2.close();
      }
    } finally {
      accounts.close();
      store.close();
    }
  });

  test("GET /profiles/pace offloads SQLite reads via readProfileHours with single-flight coalescing and in-flight mutation replay", async () => {
    const data = temp("pace-async");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [
        { id: "cc", runtime: "claude", home: "homes/cc" },
        { id: "cx", runtime: "codex", home: "homes/cx" },
      ],
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 820_500;
    const t0 = H * HOUR_MS + 10 * 60_000;
    const { store, time, clock } = storeAt(t0);
    store.setProfileQuota("cc", quota(t0 - HOUR_MS, 20));
    store.setProfileQuota("cx", quota(t0 - HOUR_MS, 30));
    // Guard: sync store pace reads must never be called on the main thread when readProfileHours is wired.
    for (const name of ["profileHours", "profileQuotaHours", "profileQuotaHoursFor", "profileSpendHours", "profileSpeedQuarters"] as const) {
      (store as any)[name] = () => { throw new Error(`unexpected main-thread ${name}`); };
    }
    const calls: unknown[] = [];
    let releaseRead: (() => void) | null = null;
    let failNext = false;
    const readProfileHours = async (req: any) => {
      calls.push(req);
      // Snapshot BEFORE waiting so concurrent writes during the await are NOT in the reader's snapshot.
      const snap = {
        ...(req.quotaFromHour !== undefined ? { quotas: store.db.prepare("SELECT profile, hour, at, windows_json FROM profile_quota_hours WHERE hour >= ? ORDER BY profile, hour").all(req.quotaFromHour).map((r: any) => ({ profile: r.profile, hour: r.hour, at: r.at, windows: JSON.parse(r.windows_json) })) } : {}),
        ...(req.spendFromHour !== undefined ? { spend: [] } : {}),
        ...(req.speedFromQuarter !== undefined ? { speed: [] } : {}),
      };
      if (releaseRead !== null) {
        await new Promise<void>((resolve) => {
          const prev = releaseRead;
          releaseRead = () => { prev?.(); resolve(); };
        });
      }
      if (failNext) {
        failNext = false;
        throw new Error("reader busy");
      }
      return snap;
    };
    let usedCc = 77;
    const accounts = new Accounts({
      data, store, config, readProfileHours, loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never, machine: null, checkOnStart: false, clock,
      quota: async () => quota(time.now, usedCc),
    });
    accounts.start();
    const home = { sub: "s", email: "o@example.com", name: "", role: "owner", workspace: "W1", device: "d" } as Request["viewer"];
    const table = routes({ accounts, overview: () => ({}) });
    const get = async (query: [string, string][] = []): Promise<{ status: number; body: any }> => {
      const r: Request = { method: "GET", path: "/profiles/pace", query, headers: {}, body: Buffer.from(""), viewer: home, lang: "zh" };
      for (const route of table) {
        const found = route.method === "GET" ? route.pattern.exec(r.path) : null;
        if (found) {
          const ans = await route.handle(r, found.slice(1));
          return { status: ans.status, body: JSON.parse(String(ans.body)) };
        }
      }
      throw new Error("no route");
    };
    try {
      // 1. Concurrent cold-start requests coalesce into a single reader call, and a quota write + profile deletion
      // committed while the reader snapshot is in flight are replayed onto the result rather than lost.
      releaseRead = () => {};
      const p1 = get([["v", "2"]]);
      const p2 = get([["v", "2"]]);
      await Promise.resolve();
      assert.equal(calls.length, 1, "concurrent cold-start requests must single-flight into one reader call");
      await accounts.refreshQuota("cc");
      await accounts.deleteProfile("cx", home);
      releaseRead();
      releaseRead = null;
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(calls.length, 1, "coalesced request must not trigger a second reader call");
      assert.deepEqual(r1.body, r2.body);
      assert.equal(r1.body.profiles.cx, undefined, "in-flight deleteProfile must be replayed onto cold-start snapshot");
      assert.deepEqual(
        r1.body.profiles.cc.quotas.map((q: any) => [q.hour - H, q.windows[1].usedPercent]),
        [[-1, 20], [0, 77]],
        "in-flight refreshQuota must be replayed onto cold-start snapshot",
      );

      // 2. Routine quota refresh updates memory with zero reader calls and serves v2 delta.
      time.now += 1_000;
      usedCc = 88;
      await accounts.refreshQuota("cc");
      const delta = await get([["v", "2"], ["sinceRev", r1.body.rev]]);
      assert.equal(delta.status, 200);
      assert.equal(calls.length, 1, "refreshQuota must not call readProfileHours");
      assert.equal(delta.body.delta, true);
      assert.equal(delta.body.profiles.cc.quotas[1].windows[1].usedPercent, 88);

      // 3. Reader failure on next minute returns 500 without advancing cache state; next request retries and succeeds.
      time.now += 60_000;
      failNext = true;
      const errRes = await get([["v", "2"], ["sinceRev", delta.body.rev]]);
      assert.equal(errRes.status, 500);
      assert.equal(calls.length, 2);
      const okRes = await get([["v", "2"], ["sinceRev", delta.body.rev]]);
      assert.equal(okRes.status, 200);
      assert.equal(calls.length, 3);
      assert.equal(okRes.body.unchanged, true);
    } finally {
      await accounts.close();
      store.close();
    }
  });

  test("setProfileStatuses commits a multi-profile check+quota batch in a single transaction", () => {
    const start = 830_000 * HOUR_MS;
    const { store } = storeAt(start);
    store.setProfileQuota("p0", quota(start - PACE_HOURS * HOUR_MS - HOUR_MS, 5));
    const said: string[] = [];
    const exec = DatabaseSync.prototype.exec;
    store.db.exec = function (this: DatabaseSync, sql: string) { said.push(sql); return exec.call(this, sql); };
    store.setProfileStatuses([
      { profile: "p0", check: { state: "ok", detail: "a", models: ["m1"], checkedAt: start + 1 }, quota: quota(start + 1_000, 20) },
      { profile: "p1", check: { state: "ok", detail: "b", models: ["m2"], checkedAt: start + 2 }, quota: quota(start + 2_000, 40) },
      { profile: "p2", check: { state: "ok", detail: "c", models: null, checkedAt: start + 3 } },
      { profile: "p3", quota: { state: "unavailable", windows: [], checkedAt: start + 4 } },
    ]);
    assert.deepEqual(said, ["BEGIN IMMEDIATE", "COMMIT"], "all 4 profiles and quota-hour prunes commit in one transaction");
    const st = store.profileStatus();
    assert.equal((st.get("p0")!.check as any).detail, "a");
    assert.equal((st.get("p0")!.quota as any).windows[1].usedPercent, 20);
    assert.equal((st.get("p1")!.quota as any).windows[1].usedPercent, 40);
    assert.equal((st.get("p2")!.check as any).detail, "c");
    assert.equal((st.get("p3")!.quota as any).state, "unavailable");
    const p0Hours = store.db.prepare("SELECT hour FROM profile_quota_hours WHERE profile = 'p0'").all() as { hour: number }[];
    assert.deepEqual(p0Hours.map((r) => r.hour), [start / HOUR_MS], "old quota hour pruned inside the same batch tx");
    store.close();
  });

  test("a check a person asks again is stamped as checked now though it says the same; the station's own keep the time it had", async () => {
    const data = temp("profile-check-anew");
    writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }], connects: [] }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const t0 = 833_000 * HOUR_MS;
    const { store, time, clock } = storeAt(t0);
    let asked = 0;
    const accounts = new Accounts({
      data, store, config, loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never, machine: null, checkOnStart: false, clock,
      check: async () => {
        asked++;
        return { state: "ok", detail: "ready", models: ["claude-sonnet-4-5"], checkedAt: 0 };
      },
      quota: null,
      discover: async (profile) => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: fingerprint(profile) }),
    });
    let changes = 0;
    accounts.onChange(() => { changes++; });
    const kept = () => (store.profileStatus().get("cc")!.check as { checkedAt: number }).checkedAt;
    try {
      await accounts.check("cc", "zh");
      assert.deepEqual([accounts.health("cc").check?.checkedAt, kept()], [t0, t0]);
      time.now += 19 * 60_000;
      changes = 0;
      // The station's own (a round's, a core's of an account it has not seen checked): the same answer keeps its time.
      await accounts.check("cc", "zh", false, true);
      await accounts.askedCheck("cc", "zh");
      assert.equal(asked, 3, "each was asked of the provider");
      assert.deepEqual([accounts.health("cc").check?.checkedAt, kept(), changes], [t0, t0, 0]);
      // A person presses it again: the same answer, checked now, kept and told to the pages.
      const pressed = await accounts.askedCheck("cc", "zh", true);
      assert.equal(asked, 4);
      assert.equal(pressed.checkedAt, time.now);
      assert.deepEqual([accounts.health("cc").check?.checkedAt, kept()], [time.now, time.now]);
      assert.ok(changes > 0, "the pages are told the new time");
    } finally {
      await accounts.close();
      store.close();
    }
  });

  test("background borrowed refresh wave coalesces DB commits, skips unchanged check writes, and flushes on close", async () => {
    const data = temp("profile-status-batch");
    const ids = Array.from({ length: 8 }, (_, i) => `b${i}`);
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: ids.map((id) => ({
        id, runtime: "claude", home: `homes/${id}`,
        access: { kind: "subscription" },
        share: { borrowed: true, host: "host-a" },
      })),
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 831_000;
    const t0 = H * HOUR_MS + 10 * 60_000;
    const tc = testClock();
    const time = { now: t0 };
    const clock = { ...tc.clock, currentTimeMillisUnsafe: () => time.now };
    const store = Store.open(":memory:", null, clock);

    let wave = 1;
    let checkDetail = "ready";
    const shared = {
      status: async (profile: any) => ({
        check: { state: "ok", detail: checkDetail, models: ["claude-sonnet-4-5"], checkedAt: t0 },
        quota: quota(time.now, wave * 10 + Number(profile.id.slice(1))),
      }),
    };
    const accounts = new Accounts({
      data, store, config, shared: shared as never,
      loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never,
      machine: null, checkOnStart: false, clock,
      quota: async () => quota(time.now, 1),
    });
    const txs: string[] = [];
    const exec = DatabaseSync.prototype.exec;
    store.db.exec = function (this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE" || sql === "COMMIT") txs.push(sql);
      return exec.call(this, sql);
    };
    let batchCalls = 0;
    const origBatch = store.setProfileStatuses.bind(store);
    store.setProfileStatuses = (writes) => {
      batchCalls++;
      return origBatch(writes);
    };
    let singleCheckCalls = 0;
    const origCheck = store.setProfileCheck.bind(store);
    store.setProfileCheck = (id, c) => {
      singleCheckCalls++;
      return origCheck(id, c);
    };
    let changes = 0;
    accounts.onChange(() => { changes++; });

    try {
      // Wave 1: all 8 borrowed profiles refresh in background (stands=true).
      await Promise.all(ids.map((id) => accounts.refreshQuota(id)));
      assert.equal(batchCalls, 0, "background wave writes are coalesced until batch window elapses");
      assert.equal(singleCheckCalls, 0, "background wave never falls back to per-profile setProfileCheck");
      // In-memory state is immediately visible before the DB batch flushes.
      assert.equal(accounts.health("b0").quota?.windows[1]?.usedPercent, 10);
      assert.equal(accounts.health("b7").quota?.windows[1]?.usedPercent, 17);

      // Advancing test clock flushes all 8 profiles (check + quota + quota_hours) in ONE SQLite transaction.
      await tc.adjust(250);
      assert.equal(batchCalls, 1, "all 8 profiles flushed in a single batch call");
      assert.deepEqual(txs, ["BEGIN IMMEDIATE", "COMMIT"], "all 8 profiles committed in one SQLite transaction");
      assert.equal(store.profileStatus().size, 8);

      // Wave 2: host returns identical check + identical quota -> zero DB writes and zero onChange broadcasts.
      txs.length = 0;
      batchCalls = 0;
      changes = 0;
      await Promise.all(ids.map((id) => accounts.refreshQuota(id)));
      await tc.adjust(250);
      assert.equal(batchCalls, 0, "unchanged check+quota recheck skips DB writes entirely");
      assert.equal(txs.length, 0);
      assert.equal(changes, 0, "unchanged check+quota recheck emits zero overview changes");

      // Wave 3: quota changes while check stays identical -> onChange fires, check is not rewritten, and
      // accounts.close() flushes pending writes synchronously even before the 250ms timer elapses.
      wave = 2;
      time.now += 60_000;
      const recordedBatches: any[][] = [];
      store.setProfileStatuses = (writes) => {
        batchCalls++;
        recordedBatches.push([...writes]);
        return origBatch(writes);
      };
      await Promise.all(ids.map((id) => accounts.refreshQuota(id)));
      assert.equal(changes, 8, "quota-only update still notifies listeners even when check was unchanged");
      assert.equal(batchCalls, 0, "pending quota wave waits for coalescing window");
      // Explicit close flushes synchronously before timer fires.
      await accounts.close();
      assert.equal(batchCalls, 1, "close() flushes pending batch synchronously");
      assert.equal(recordedBatches[0]!.length, 8);
      assert.ok(recordedBatches[0]!.every((w) => w.check === undefined && w.quota !== undefined), "unchanged checks omitted from quota-only batch");
      assert.equal((store.profileStatus().get("b3")!.quota as any).windows[1].usedPercent, 23);
    } finally {
      await accounts.close();
      store.close();
    }
  });

  test("same-profile multi-reading batching preserves hour history across ok->blocked and hour rollover, and deleteProfile drops queued writes", async () => {
    const data = temp("profile-status-multi");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [
        { id: "b0", runtime: "claude", home: "homes/b0", access: { kind: "subscription" }, share: { borrowed: true, host: "host-a" } },
        { id: "b1", runtime: "claude", home: "homes/b1", access: { kind: "subscription" }, share: { borrowed: true, host: "host-a" } },
        { id: "b2", runtime: "claude", home: "homes/b2", access: { kind: "subscription" } },
      ],
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 832_000;
    const t0 = H * HOUR_MS + 59 * 60_000;
    const tc = testClock();
    const time = { now: t0 };
    const clock = { ...tc.clock, currentTimeMillisUnsafe: () => time.now };
    const store = Store.open(":memory:", null, clock);
    const nextQuota: Record<string, any> = {
      b0: quota(t0, 22),
      b1: quota(t0, 33),
      b2: quota(t0, 44),
    };
    const shared = {
      status: async (profile: any) => ({
        check: { state: "ok", detail: "ready", models: ["claude-sonnet-4-5"], checkedAt: t0 },
        quota: nextQuota[profile.id],
      }),
    };
    const accounts = new Accounts({
      data, store, config, shared: shared as never,
      loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never,
      machine: null, checkOnStart: false, clock,
      quota: async () => quota(time.now, 1),
    });
    const home = { sub: "s", email: "o@example.com", name: "", role: "owner", workspace: "W1", device: "d" } as Request["viewer"];
    try {
      // First background reading at hour H for all 3 profiles (still buffered within 250ms window).
      await Promise.all(["b0", "b1", "b2"].map((id) => accounts.refreshQuota(id)));
      // Second reading within the same batch window:
      // - b0 transitions ok -> blocked (no windows)
      // - b1 rolls over into hour H+1 with a new ok reading
      // - b2 is deleted while its write is still queued
      time.now = (H + 1) * HOUR_MS + 1_000;
      nextQuota.b0 = { state: "blocked", windows: [], detail: "restricted", checkedAt: time.now };
      nextQuota.b1 = quota(time.now, 55);
      await Promise.all(["b0", "b1"].map((id) => accounts.refreshQuota(id)));
      await accounts.deleteProfile("b2", home);

      await tc.adjust(250);
      // b0 kept its hour-H history even though its latest status became blocked.
      assert.equal((store.profileStatus().get("b0")!.quota as any).state, "blocked");
      assert.deepEqual(
        store.profileQuotaHoursFor("b0", H - 1).map((r) => [r.hour - H, r.windows[1]!.usedPercent]),
        [[0, 22]],
        "ok->blocked within one batch preserves earlier hour row",
      );
      // b1 persisted both hour H and hour H+1 rows in the same batch commit.
      assert.deepEqual(
        store.profileQuotaHoursFor("b1", H - 1).map((r) => [r.hour - H, r.windows[1]!.usedPercent]),
        [[0, 33], [1, 55]],
        "cross-hour ok readings within one batch persist both hours",
      );
      // b2's pending write was dropped on deleteProfile and never resurrected profile_quota_hours.
      assert.deepEqual(store.profileQuotaHoursFor("b2", H - 1), []);
    } finally {
      await accounts.close();
      store.close();
    }
  });

  test("failed batch flush retries in background, propagates errors on explicit read/close, and explicit check flushes pending writes for independent SQLite readers", async () => {
    const data = temp("profile-status-retry-explicit");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [
        { id: "b0", runtime: "claude", home: "homes/b0", access: { kind: "subscription" }, share: { borrowed: true, host: "host-a" } },
      ],
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 833_000;
    const t0 = H * HOUR_MS + 5 * 60_000;
    const tc = testClock();
    const time = { now: t0 };
    const clock = { ...tc.clock, currentTimeMillisUnsafe: () => time.now };
    const dbPath = join(data, "stillfail.db");
    const store = Store.open(dbPath, null, clock);
    const readerDb = new DatabaseSync(dbPath, { open: true });

    let qUsed = 25;
    const shared = {
      status: async () => ({
        check: { state: "ok", detail: "ready", models: ["claude-sonnet-4-5"], checkedAt: t0 },
        quota: quota(time.now, qUsed),
      }),
    };
    const accounts = new Accounts({
      data, store, config, shared: shared as never,
      loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never,
      machine: null, checkOnStart: false, clock,
      quota: async () => quota(time.now, 1),
    });

    const origBatch = store.setProfileStatuses.bind(store);
    let failWrites = true;
    store.setProfileStatuses = (writes) => {
      if (failWrites) throw new Error("database is locked");
      return origBatch(writes);
    };

    try {
      // 1. Background flush fails transiently -> retry timer is re-armed and commits once unlocked.
      await accounts.refreshQuota("b0");
      await tc.adjust(250);
      assert.equal(readerDb.prepare("SELECT profile FROM profile_status WHERE profile = 'b0'").get(), undefined, "failed flush left DB untouched");
      // Direct store read while flush is still failing surfaces the error instead of returning stale rows.
      assert.throws(() => store.profileStatus(), /database is locked/);
      // Unlock DB and advance retry backoff (1000ms) -> background retry commits pending batch.
      failWrites = false;
      await tc.adjust(1_000);
      const row1 = readerDb.prepare("SELECT quota_json FROM profile_status WHERE profile = 'b0'").get() as { quota_json: string } | undefined;
      assert.ok(row1 && JSON.parse(row1.quota_json).windows[1].usedPercent === 25, "background retry committed buffered batch");

      // 2. Background update followed within 250ms by explicit check (stands=false) returning identical check+quota:
      // explicit check flushes buffered background write so an independent SQLite connection sees it before check() returns.
      time.now += 60_000;
      qUsed = 60;
      await accounts.refreshQuota("b0");
      const beforeExplicit = readerDb.prepare("SELECT quota_json FROM profile_status WHERE profile = 'b0'").get() as { quota_json: string };
      assert.equal(JSON.parse(beforeExplicit.quota_json).windows[1].usedPercent, 25, "still buffered before explicit check");
      await accounts.check("b0");
      const afterExplicit = readerDb.prepare("SELECT quota_json FROM profile_status WHERE profile = 'b0'").get() as { quota_json: string };
      assert.equal(JSON.parse(afterExplicit.quota_json).windows[1].usedPercent, 60, "explicit check flushed earlier pending write for independent SQLite readers");

      // 3. Persistent SQLite error at close() rejects instead of silently dropping pending writes.
      time.now += 60_000;
      qUsed = 80;
      await accounts.refreshQuota("b0");
      failWrites = true;
      await assert.rejects(() => accounts.close(), /database is locked/);
      // Clean up after verifying rejection.
      failWrites = false;
      accounts.flushStatusWrites(true);
    } finally {
      failWrites = false;
      await accounts.close().catch(() => {});
      readerDb.close();
      store.close();
    }
  });

  test("direct store.close() propagates SQLite lock errors without closing or dropping pending writes, and commits on retry after unlock", async () => {
    const data = temp("profile-status-store-close-lock");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [
        { id: "b0", runtime: "claude", home: "homes/b0", access: { kind: "subscription" }, share: { borrowed: true, host: "host-a" } },
      ],
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 834_000;
    const t0 = H * HOUR_MS + 5 * 60_000;
    const tc = testClock();
    const time = { now: t0 };
    const clock = { ...tc.clock, currentTimeMillisUnsafe: () => time.now };
    const dbPath = join(data, "stillfail.db");
    const store = Store.open(dbPath, null, clock);
    store.db.exec("PRAGMA busy_timeout = 0");
    const lockerDb = new DatabaseSync(dbPath, { open: true });

    const shared = {
      status: async () => ({
        check: { state: "ok", detail: "ready", models: ["claude-sonnet-4-5"], checkedAt: t0 },
        quota: quota(t0, 42),
      }),
    };
    const accounts = new Accounts({
      data, store, config, shared: shared as never,
      loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never,
      machine: null, checkOnStart: false, clock,
      quota: async () => quota(time.now, 1),
    });

    let locked = false;
    let storeClosed = false;
    try {
      await accounts.refreshQuota("b0");
      assert.equal(lockerDb.prepare("SELECT profile FROM profile_status WHERE profile = 'b0'").get(), undefined, "write buffered before flush");

      // Hold a real SQLite write lock from a second connection.
      lockerDb.exec("BEGIN IMMEDIATE");
      locked = true;
      assert.throws(() => store.close(), /database is locked/, "direct store.close() must surface flush failure and not silently drop pending writes");

      // Release the write lock; store stayed open and retained pending writes, so a second close() commits and closes cleanly.
      lockerDb.exec("ROLLBACK");
      locked = false;
      store.close();
      storeClosed = true;

      const row = lockerDb.prepare("SELECT quota_json FROM profile_status WHERE profile = 'b0'").get() as { quota_json: string } | undefined;
      assert.ok(row, "retried store.close() committed pending profile_status row");
      assert.equal(JSON.parse(row.quota_json).windows[1].usedPercent, 42);
      const hourRows = lockerDb.prepare("SELECT hour FROM profile_quota_hours WHERE profile = 'b0'").all() as { hour: number }[];
      assert.deepEqual(hourRows.map((r) => r.hour), [H]);
    } finally {
      if (locked) {
        try { lockerDb.exec("ROLLBACK"); } catch {}
      }
      await accounts.close().catch(() => {});
      if (!storeClosed) store.close();
      lockerDb.close();
    }
  });

  test("explicit check flushes newer background result even when checks complete out of order (B before A) for both borrowed and local profiles", async () => {
    const data = temp("profile-status-ooo-explicit");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profiles: [
        { id: "b0", runtime: "claude", home: "homes/b0", access: { kind: "subscription" }, share: { borrowed: true, host: "host-a" } },
        { id: "l0", runtime: "claude", home: "homes/l0", access: { kind: "api_key", key: "k" } },
      ],
      connects: [],
    }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const H = 835_000;
    const t0 = H * HOUR_MS + 5 * 60_000;
    const tc = testClock();
    const time = { now: t0 };
    const clock = { ...tc.clock, currentTimeMillisUnsafe: () => time.now };
    const dbPath = join(data, "stillfail.db");
    const store = Store.open(dbPath, null, clock);
    const readerDb = new DatabaseSync(dbPath, { open: true });

    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      let reject!: (e: Error) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const borrowedWaiters = [deferred<any>(), deferred<any>(), deferred<any>(), deferred<any>()];
    let borrowedCall = 0;
    const shared = {
      status: () => borrowedWaiters[borrowedCall++]!.promise,
    };
    const localWaiters = [deferred<any>(), deferred<any>()];
    let localCall = 0;
    const accounts = new Accounts({
      data, store, config, shared: shared as never,
      loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never,
      machine: null, checkOnStart: false, clock,
      check: () => localWaiters[localCall++]!.promise,
      discover: async (profile) => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: fingerprint(profile) }),
      quota: async () => quota(time.now, 1),
    });

    try {
      // 1. Borrowed out-of-order (A succeeds after B): explicit A starts first, background B starts second and finishes first.
      const borrowedExplicitA = accounts.check("b0", "zh", false, false);
      const borrowedBackgroundB = accounts.check("b0", "zh", false, true);
      borrowedWaiters[1]!.resolve({
        check: { state: "ok", detail: "fresh-b", models: ["claude-sonnet-4-5"], checkedAt: t0 },
        quota: quota(t0, 67),
      });
      await borrowedBackgroundB;
      assert.equal(readerDb.prepare("SELECT profile FROM profile_status WHERE profile = 'b0'").get(), undefined, "B is still buffered before A returns");
      borrowedWaiters[0]!.resolve({
        check: { state: "ok", detail: "older-a", models: ["claude-sonnet-4-5"], checkedAt: t0 },
        quota: quota(t0, 11),
      });
      const resA = await borrowedExplicitA;
      assert.equal(resA.detail, "fresh-b");
      const bRow1 = readerDb.prepare("SELECT check_json, quota_json FROM profile_status WHERE profile = 'b0'").get() as { check_json: string; quota_json: string } | undefined;
      assert.ok(bRow1, "explicit borrowed A flushed B's buffered write on stale-return path");
      assert.equal(JSON.parse(bRow1.check_json).detail, "fresh-b");
      assert.equal(JSON.parse(bRow1.quota_json).windows[1].usedPercent, 67);

      // 2. Borrowed out-of-order (A rejects after B succeeds): catch -> checkStale -> older() still flushes B's buffered write.
      time.now += 60_000;
      const borrowedExplicitA2 = accounts.check("b0", "zh", false, false);
      const borrowedBackgroundB2 = accounts.check("b0", "zh", false, true);
      borrowedWaiters[3]!.resolve({
        check: { state: "ok", detail: "fresh-b2", models: ["claude-sonnet-4-5"], checkedAt: time.now },
        quota: quota(time.now, 79),
      });
      await borrowedBackgroundB2;
      const bRowBeforeA2 = readerDb.prepare("SELECT check_json FROM profile_status WHERE profile = 'b0'").get() as { check_json: string };
      assert.equal(JSON.parse(bRowBeforeA2.check_json).detail, "fresh-b", "B2 is still buffered before A2 returns");
      borrowedWaiters[2]!.reject(new Error("host timeout"));
      const resA2 = await borrowedExplicitA2;
      assert.equal(resA2.detail, "fresh-b2");
      const bRow2 = readerDb.prepare("SELECT check_json, quota_json FROM profile_status WHERE profile = 'b0'").get() as { check_json: string; quota_json: string };
      assert.equal(JSON.parse(bRow2.check_json).detail, "fresh-b2");
      assert.equal(JSON.parse(bRow2.quota_json).windows[1].usedPercent, 79);

      // 3. Local out-of-order: explicit A starts first, background B starts second and finishes first.
      const localExplicitA = accounts.check("l0", "zh", false, false);
      const localBackgroundB = accounts.check("l0", "zh", false, true);
      localWaiters[1]!.resolve({ state: "ok", detail: "local-fresh-b", models: ["claude-sonnet-4-5"], checkedAt: 0 });
      await localBackgroundB;
      assert.equal(readerDb.prepare("SELECT profile FROM profile_status WHERE profile = 'l0'").get(), undefined, "local B is still buffered before A returns");
      localWaiters[0]!.resolve({ state: "ok", detail: "local-older-a", models: ["claude-sonnet-4-5"], checkedAt: 0 });
      const resLocalA = await localExplicitA;
      assert.equal(resLocalA.detail, "local-fresh-b");
      const lRow = readerDb.prepare("SELECT check_json FROM profile_status WHERE profile = 'l0'").get() as { check_json: string } | undefined;
      assert.ok(lRow, "explicit local A flushed B's buffered write on stale-return path");
      assert.equal(JSON.parse(lRow.check_json).detail, "local-fresh-b");
    } finally {
      await accounts.close();
      readerDb.close();
      store.close();
    }
  });

  test("GET /profiles/pace compact=1 round-trip, ETag/304, nowAt invariance, tail increment & fail-open fallback, and v1/v2 compat", async () => {
    const data = temp("pace-compact-etag");
    const writeCfg = (profiles: Record<string, unknown>[]) =>
      writeFileSync(join(data, "config.json"), JSON.stringify({ profiles, connects: [] }));
    writeCfg([
      { id: "p-b", runtime: "claude", home: "homes/p-b" },
      { id: "p-a", runtime: "codex", home: "homes/p-a" },
      { id: "p-empty", runtime: "claude", home: "homes/p-empty" },
    ]);
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const start = 900_000 * HOUR_MS;
    const { store, time } = storeAt(start);
    const accounts = new Accounts({
      data, store, config, loginCommands: { claude: "/bin/false", codex: "/bin/false" } as never, machine: null, checkOnStart: false,
      check: async () => ({ state: "ok", detail: "", models: [], checkedAt: 0 }),
      quota: null,
      discover: async (profile) => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: fingerprint(profile) }),
      workspaces: () => ["W1"],
    });
    accounts.start();
    const table = routes({ accounts, overview: () => ({}) });
    const viewer: Request["viewer"] = { sub: "u1", email: "alice@example.com", name: "Alice", role: "owner", workspace: "W1", home: true, device: "d1" };
    const getRaw = async (query: [string, string][], headers: Record<string, string> = {}) => {
      const r: Request = { method: "GET", path: "/profiles/pace", query, headers, body: Buffer.from(""), viewer, lang: "en" };
      for (const route of table) {
        const found = route.method === "GET" ? route.pattern.exec(r.path) : null;
        if (found) {
          const ans = await route.handle(r, found.slice(1));
          return { status: ans.status, headers: ans.headers, body: ans.body as Buffer };
        }
      }
      throw new Error("no route");
    };
    const unpackWindow = (t: any[]): PaceHourWindowV2 => {
      const w: PaceHourWindowV2 = { usedPercent: t[0], resetsAt: t[1], minutes: t[2], scope: t[3] };
      if (typeof t[4] === "string") w.label = t[4];
      if (typeof t[5] === "string") w.kind = t[5] as PaceHourWindowV2["kind"];
      if (typeof t[6] === "string") w.group = t[6];
      return w;
    };
    const unpackProfiles = (ps: PaceCompactFull["profiles"]): Record<string, PaceProfileV2> => {
      const out: Record<string, PaceProfileV2> = {};
      for (const [id, [qs, ss]] of Object.entries(ps)) {
        out[id] = {
          quotas: qs.map(([hour, at, ws]) => ({ hour, at, windows: ws.map(unpackWindow) })),
          spend: ss.map(([hour, scope, weight]) => ({ hour, scope, weight })),
        };
      }
      return out;
    };
    try {
      // Seed 24 hours of quota + usage across p-b and p-a (p-empty stays empty).
      for (let h = 24; h >= 1; h--) {
        const at = start - h * HOUR_MS;
        store.setProfileQuota("p-b", {
          state: "ok", checkedAt: at + 1000, detail: null,
          windows: [
            { label: "5 小时", kind: "rolling", usedPercent: h, resetsAt: at + 5 * HOUR_MS, minutes: 300 },
            { label: "每周 · Opus", kind: "weekly", group: "Opus", usedPercent: h * 2, resetsAt: null, minutes: 10080 },
          ],
          scoped: [{ label: "每周 · Fable", kind: "weekly", group: "Fable", usedPercent: 5, resetsAt: null, minutes: 10080, scope: "Fable" }],
        });
        call(store, at + 5000, "p-b", "claude", "claude-opus-5-5", { input: 200_000, output: 100_000 });
        call(store, at + 7000, "p-a", "codex", "gpt-6.1-terra", { input: 100_000, output: 50_000 });
      }
      // 1. compact=1 full round-trip equals v2 field-by-field; profile keys sorted; p-empty excluded.
      const v2Ans = await getRaw([["v", "2"]]);
      const v2 = JSON.parse(String(v2Ans.body)) as PaceViewV2;
      const cAns = await getRaw([["v", "2"], ["compact", "1"]]);
      assert.equal(cAns.status, 200);
      const etag1 = cAns.headers["etag"];
      assert.ok(etag1 && /^"[0-9a-f]{32}"$/.test(etag1), `expected 32-hex quoted etag, got ${etag1}`);
      const cf = JSON.parse(String(cAns.body)) as PaceCompactFull;
      assert.equal(cf.compact, 1);
      assert.equal(cf.rev, etag1.slice(1, -1));
      assert.deepEqual(Object.keys(cf.profiles), ["p-a", "p-b"], "profile keys sorted, p-empty omitted");
      assert.deepEqual(unpackProfiles(cf.profiles), v2.profiles);
      assert.equal(cAns.body.length < v2Ans.body.length, true, "compact body must be smaller than v2");

      // 2. If-None-Match returns 304 with empty body + ETag + X-Stillfail-Now-At; advancing nowAt within same hour keeps ETag!
      time.now += 15_000;
      const hit304 = await getRaw([["v", "2"], ["compact", "1"]], { "If-None-Match": etag1 });
      assert.equal(hit304.status, 304);
      assert.equal(hit304.body.length, 0);
      assert.equal(hit304.headers["etag"], etag1);
      assert.equal(hit304.headers["x-stillfail-now-at"], String(time.now));

      // 3. Legacy v1 & v2&sinceRev remain 100% compatible.
      const v1Ans = await getRaw([]);
      assert.equal(v1Ans.status, 200);
      assert.ok("profiles" in JSON.parse(String(v1Ans.body)));
      const v2Unchanged = await getRaw([["v", "2"], ["sinceRev", v2.rev]]);
      assert.deepEqual(JSON.parse(String(v2Unchanged.body)), { unchanged: true, rev: v2.rev });

      // 4. Tail increment: advance 2 minutes and add new usage in current hour -> tail: true returns only >= sinceHour!
      const sinceHour = Math.floor(time.now / HOUR_MS);
      const sinceQuarter = Math.floor(time.now / 900_000);
      const logical = encodePaceCompact(v2);
      const prefix = pacePrefixSha(logical, cf.fromHour, sinceHour, sinceQuarter);
      time.now += 120_000;
      call(store, time.now, "p-b", "claude", "claude-opus-5-5", { input: 500_000, output: 200_000 });
      const tailAns = await getRaw([
        ["v", "2"], ["compact", "1"],
        ["fromHour", String(cf.fromHour)],
        ["sinceHour", String(sinceHour)],
        ["sinceQuarter", String(sinceQuarter)],
        ["prefix", prefix],
      ], { "If-None-Match": etag1 });
      assert.equal(tailAns.status, 200);
      const tail = JSON.parse(String(tailAns.body)) as PaceCompactTail;
      assert.equal(tail.compact, 1);
      assert.equal(tail.tail, true);
      assert.equal(tail.prefix, prefix);
      assert.notEqual(tailAns.headers["etag"], etag1);
      assert.deepEqual(Object.keys(tail.profiles), ["p-b"], "only mutated profile in tail");
      assert.ok(tailAns.body.length < cAns.body.length * 0.2, `tail (${tailAns.body.length}B) should be << full (${cAns.body.length}B)`);

      // 5. Fail-open fallback (0 extra RTT): historical backfill (< sinceHour) invalidates prefix -> returns full compact body in same 200!
      store.setProfileQuota("p-a", quota(start - 10 * HOUR_MS, 99));
      time.now += 16 * 60_000;
      const backfillAns = await getRaw([
        ["v", "2"], ["compact", "1"],
        ["fromHour", String(cf.fromHour)],
        ["sinceHour", String(sinceHour)],
        ["sinceQuarter", String(sinceQuarter)],
        ["prefix", prefix],
      ]);
      assert.equal(backfillAns.status, 200);
      const bf = JSON.parse(String(backfillAns.body)) as PaceCompactFull & { tail?: boolean };
      assert.equal(bf.compact, 1);
      assert.equal(bf.tail, undefined, "historical backfill must fail-open to full compact in same 200");
      assert.deepEqual(Object.keys(bf.profiles), ["p-a", "p-b"]);

      // 6. Fail-open fallback on fromHour mismatch and profile removal.
      const wrongFrom = await getRaw([
        ["v", "2"], ["compact", "1"],
        ["fromHour", String(cf.fromHour - 1)],
        ["sinceHour", String(sinceHour)],
        ["sinceQuarter", String(sinceQuarter)],
        ["prefix", prefix],
      ]);
      assert.equal((JSON.parse(String(wrongFrom.body)) as any).tail, undefined);

      config.update((raw) => { raw.profiles = [{ id: "p-b", runtime: "claude", home: "homes/p-b" }]; });
      const afterRemove = await getRaw([
        ["v", "2"], ["compact", "1"],
        ["fromHour", String(cf.fromHour)],
        ["sinceHour", String(sinceHour)],
        ["sinceQuarter", String(sinceQuarter)],
        ["prefix", prefix],
      ]);
      const arBody = JSON.parse(String(afterRemove.body)) as PaceCompactFull & { tail?: boolean };
      assert.equal(arBody.tail, undefined, "profile removal must fail-open to full compact");
      assert.deepEqual(Object.keys(arBody.profiles), ["p-b"]);
    } finally {
      await accounts.close();
      store.close();
    }
  });
});
