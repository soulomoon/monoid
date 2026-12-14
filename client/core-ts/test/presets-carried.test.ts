// A person's presets and starred models carried between a workspace's stations by their own devices
// (src/views/presets.ts, src/presets-kept.ts), on the stations' own code (station/src in this
// process via `harness-core-routes`, ./node-station.ts): two stations that never talk and devices that
// each reach some of them come to the same records by the devices alone; a deletion is not brought back; what was
// changed with a station away reaches it as its link opens; a missing route leaves the carry owed;
// someone else's preset is read at a press, picked, kept with its station away and copied; a chat
// opens with what the device holds; starred models' union, unstarring and the defaults of a device that never starred.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { Data } from "../src/data.ts";
import { SqlError } from "../src/host.ts";
import { run } from "./run.ts";
import { Effect } from "effect";
import { Choose } from "../src/choose.ts";
import type { Inner } from "../src/core.ts";
import { handlers } from "../src/core/execute.ts";
import { AuthGenTracker } from "../src/auth-gen.ts";
import { CoreError } from "../src/error.ts";
import { GONE_KEPT, type KeptRecord, type PresetProjects, type PresetRecord, canonical, isGone, mergePresetProjects, presetProjectsOf } from "../src/preset-records.ts";
import { TABLE, heldOf, presetProjectsHeld, starredKeys, starsHeld } from "../src/presets-kept.ts";
import { OTHERS_WAIT_MS, PresetViews, carryAll, install, likedKey, presetProjectsKey } from "../src/views/presets.ts";
import { overview } from "./station-fixture.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { startHarness } from "./harness.ts";

const WS = "ws";
const ME = { sub: "s1", email: "a@x.com", name: "阿一" };
const YOU = { sub: "s2", email: "b@x.com", name: "Bo" };
const clock = { now: 1_000 };

const harness = startHarness("harness-core-routes");
after(() => harness.close());

type Viewer = { sub: string; email: string; name: string; role: string; workspace: string; device: string };
type Ask = (method: string, path: string, body: unknown) => Effect.Effect<unknown, CoreError>;
type PresetsProxy = {
  kept: (ws: string | null, who: { sub: string; email: string }) => Promise<KeptRecord[]>;
  list: (ws: string | null) => Promise<{ id: string; name: string }[]>;
  get: (ws: string | null, id: string) => Promise<{ id: string; name: string; owner: string } | null>;
  add: (ws: string | null, input: Record<string, unknown>, email: string, sub?: string) => Promise<{ id: string; owner: string }>;
  delete: (ws: string | null, id: string, who?: { sub: string; email: string }) => Promise<void>;
};
type Rig = { id: string; address: string; presets: PresetsProxy; answer: (viewer: Viewer) => Ask; told: string[]; home: string };

function readPresetsFile(home: string, station: string): Promise<{ presets: KeptRecord[]; gone: KeptRecord[] }> {
  return harness.call("readPresetsFile", { home, station });
}

function presetsProxy(handlePromise: Promise<number>): PresetsProxy {
  return {
    kept: async (ws, who) => harness.call("presetsKept", { handle: await handlePromise, ws, who, nowMs: clock.now }),
    list: async (ws) => harness.call("presetsList", { handle: await handlePromise, ws, nowMs: clock.now }),
    get: async (ws, presetId) => harness.call("presetsGet", { handle: await handlePromise, ws, presetId, nowMs: clock.now }),
    add: async (ws, input, email, sub) => harness.call("presetsAdd", { handle: await handlePromise, ws, input, email, sub: sub ?? "", nowMs: clock.now }),
    delete: async (ws, presetId, who) => {
      await harness.call("presetsDelete", { handle: await handlePromise, ws, presetId, who: who ?? null, nowMs: clock.now });
    },
  };
}

/// What the station's routes answer `r`, as the mesh would: its JSON, or its refusal as the core's requests make one.
function served(handlePromise: Promise<number>, told: string[] | null, viewer: Viewer): Ask {
  return (method, path, body) =>
    Effect.flatMap(
      Effect.promise(async () => {
        const res = await harness.call<{ status: number; headers: Record<string, string>; bodyBase64: string; told: string[] }>("request", {
          handle: await handlePromise,
          method,
          path,
          body: body === null || body === undefined ? null : JSON.stringify(body),
          viewer,
          nowMs: clock.now,
        });
        if (told !== null) {
          for (const t of res.told) told.push(t);
        }
        return res;
      }),
      (a) => {
        const text = Buffer.from(a.bodyBase64, "base64").toString("utf8");
        return a.status >= 400 ? Effect.fail(new CoreError(`http_${a.status}`, (JSON.parse(text) as { error: string }).error, a.status)) : Effect.succeed(JSON.parse(text) as unknown);
      },
    );
}

/// A station of today, on its own code: its presets in a folder of its own, its stars in memory,
/// and its per-user `/preset-projects` (played here: the stand-in station answers no route of it).
function station(id: string): Rig {
  const home = mkdtempSync(join(tmpdir(), "prc-home-"));
  const repos = mkdtempSync(join(tmpdir(), "prc-repos-"));
  const handle = harness.call<{ handle: number }>("createPresets", { stationId: id, workspace: WS, home, repos, legacy: false, nowMs: clock.now }).then((r) => r.handle);
  const told: string[] = [];
  const ppBySub = new Map<string, PresetProjects>();
  return {
    id,
    address: `${WS}/${id}`,
    presets: presetsProxy(handle),
    told,
    home,
    answer: (viewer) => {
      const base = served(handle, told, viewer);
      return (method, path, body) => {
        if (path === "/preset-projects") {
          const sub = viewer.sub ?? "";
          if (sub === "") return Effect.fail(new CoreError("http_403", "viewer sub required", 403));
          if (method === "GET") {
            return Effect.succeed({ presetProjects: ppBySub.get(sub) ?? {} });
          }
          if (method === "PUT") {
            try {
              const incoming = presetProjectsOf((body as { presetProjects?: unknown } | null)?.presetProjects ?? {});
              const merged = mergePresetProjects(ppBySub.get(sub) ?? {}, incoming);
              ppBySub.set(sub, merged);
              told.push(sub);
              return Effect.succeed({ presetProjects: merged });
            } catch (e) {
              return Effect.fail(new CoreError("http_400", (e as Error).message, 400));
            }
          }
        }
        return base(method, path, body);
      };
    },
  };
}

/// A station from before: GET /presets lists every preset of the workspace (none of `owner`, `rev`, `home`), POST,
/// PUT and DELETE /presets change one; nothing else (`no route`).
function before(id: string): Rig {
  const home = mkdtempSync(join(tmpdir(), "prc-old-"));
  const handle = harness.call<{ handle: number }>("createPresets", { stationId: id, workspace: WS, home, repos: home, legacy: true, nowMs: clock.now }).then((r) => r.handle);
  const asked: string[] = [];
  return {
    id,
    address: `${WS}/${id}`,
    presets: presetsProxy(handle),
    home,
    told: asked,
    answer: (viewer) => {
      const ask = served(handle, null, viewer);
      return (method, path, body) => {
        asked.push(`${method} ${path}`);
        return ask(method, path, body);
      };
    },
  };
}

/// One device of `who`'s, reaching `stations` (those `up`): its kept records, a scheduler and forks run by `settle`.
function device(who: { sub: string; email: string; name: string }, stations: Rig[], live = false) {
  // (the core's fibers on a test's clock: a deadline waits for it, never for the wall's)
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const records = new Map<string, unknown>();
  const up = new Set(stations.map((s) => s.address));
  const queue: Effect.Effect<unknown, unknown>[] = [];
  const lists = new Map<string, unknown>();
  const byAddress = new Map(stations.map((s) => [s.address, s]));
  const viewer = { sub: who.sub, email: who.email, name: who.name, role: "member", workspace: WS, device: "d" } as Viewer;
  // (each request asked, and those to refuse as a station gone away would: `${method} ${address}`)
  const asked: string[] = [];
  const refuse = new Set<string>();
  const call = (address: string, method: string, path: string, body: unknown) => {
    asked.push(`${method} ${address} ${path}`);
    if (refuse.has(`${method} ${address}`)) return Effect.fail(new CoreError("offline", "not reached"));
    return byAddress.get(address)!.answer(viewer)(method, path, body);
  };
  const inner = {
    provider: { kind: "stillfail" },
    data: {
      record: (table: string, key: string) => records.get(`${table}:${key}`),
      put: (table: string, key: string, value: unknown) => void records.set(`${table}:${key}`, value),
      shared: (topic: { workspace?: string }) =>
        topic.workspace === WS ? { name: "W", stations: stations.map((s) => ({ id: s.id, name: s.id.toUpperCase() })), members: [ME, YOU].map((m) => ({ ...m, role: "member" })) } : undefined,
      overviewPart: (address: string) => ({ features: address.endsWith("/old") ? [] : ["projects"] }),
    },
    stations: {
      also: [] as { read: (a: string) => Effect.Effect<void, CoreError>; event: (a: string, n: string, d: unknown) => void }[],
      link: (address: string) => (byAddress.has(address) ? { addr: { toString: () => address } } : undefined),
      reachable: (address: string) => up.has(address),
      requests: { call: (addr: { toString(): string }, method: string, path: string, body: unknown) => call(addr.toString(), method, path, body) },
      presetsShown: (address: string) =>
        void queue.push(Effect.tap(call(address, "GET", "/presets", null), (v) => Effect.sync(() => lists.set(address, v)))),
      perform: (op: { target: { station: string }; method: string; path: string; body: unknown }) => call(op.target.station, op.method, op.path, op.body),
    },
    store: {
      authGen: new AuthGenTracker(),
      get: (t: { topic: string; station?: string }) => (t.topic === "presets" ? lists.get(t.station!) : undefined),
      select(this: { get: (t: { topic: string; station?: string }) => unknown }, t: { topic: string; station?: string }, pick: (v: unknown) => unknown) {
        const v = this.get(t);
        return pick(v === undefined ? undefined : { ok: v });
      },
      value: (t: { topic: string; scope?: string }) =>
        t.topic === "stations" ? { ok: stations.map((s) => ({ id: s.id, name: s.id.toUpperCase(), station: s.address, online: up.has(s.address) })) } : t.topic === "overview" ? { ok: lists.get(`overview`) } : undefined,
      inUse: () => false,
    },
    // (`live`: what is enqueued runs as the core runs it, each a fiber of its own, the test moving the clock on)
    scheduler: { enqueue: (_l: string, _k: string, _p: number, e: Effect.Effect<unknown, unknown>) => void (live ? runner.fork(Effect.ignore(e)) : queue.push(e)) },
    runner: { fork: (e: Effect.Effect<unknown, unknown>) => runner.fork(e) },
    workspaces: { owner: () => who.sub },
    accounts: { list: () => [who] },
    host: { nowMs: () => clock.now },
    router: { owners: [] as unknown[] },
  } as unknown as Inner;
  const views: PresetViews = install(inner);
  /// What is queued run in turn, and what was forked let run (the clock moved on a few milliseconds), until none is left.
  const settle = async () => {
    do {
      while (queue.length > 0) await Effect.runPromise(Effect.ignore(queue.shift()!));
      await host.time.pass(20);
    } while (queue.length > 0);
  };
  const also = () => (inner.stations as unknown as { also: { read: (a: string) => Effect.Effect<void, CoreError>; event: (a: string, n: string, d: unknown) => void }[] }).also;
  return {
    inner,
    host,
    views,
    records,
    asked,
    refuse,
    up,
    lists,
    settle,
    /// Its link to `s` opened: what the sync reads of a station then.
    open: async (s: Rig) => {
      up.add(s.address);
      for (const part of also()) await Effect.runPromise(Effect.ignore(part.read(s.address)));
      await settle();
    },
    away: (s: Rig) => void up.delete(s.address),
    /// Its stream come back resumed (told all it missed): what the sync asks of a part then (sync.ts `#goesOn`).
    resumed: async (s: Rig) => {
      up.add(s.address);
      for (const part of also() as { read: (a: string) => Effect.Effect<void, CoreError>; resume?: boolean; resumed?: (a: string) => Effect.Effect<void, CoreError> }[]) {
        if (part.resumed) await Effect.runPromise(Effect.ignore(part.resumed(s.address)));
        else if (part.resume) await Effect.runPromise(Effect.ignore(part.read(s.address)));
      }
      await settle();
    },
    tell: async (s: Rig, name: string, data: unknown = {}) => {
      for (const part of also()) part.event(s.address, name, data);
      await settle();
    },
    call: async (name: "add" | "put" | "delete" | "copy", station: string, params: Record<string, unknown>) => {
      const done = await Effect.runPromise(Effect.result(handlers.presets!(inner, { kind: "presets", name, station, params: { station, ...params } }, (() => {}) as never, ["c", 1] as never, null as never)));
      await settle();
      return done;
    },
    held: () => heldOf(inner.data, WS),
    live: () => Object.values(heldOf(inner.data, WS).records).filter((r): r is PresetRecord => !isGone(r)),
  };
}

const ok = <A>(r: { _tag: string; success?: A; failure?: unknown }): A => {
  assert.equal(r._tag, "Success", JSON.stringify(r.failure));
  return r.success as A;
};
const canon = (rs: KeptRecord[]) => rs.map(canonical).sort().join("\n");
const stationRecords = (s: Rig, who = ME) => s.presets.kept(null, who);

test("two stations that never talk come to the same records by one device; a deletion stays deleted; what changed with one away reaches it as its link opens", async () => {
  const a = station("a");
  const b = station("b");
  const d = device(ME, [a, b]);
  await d.open(a);
  await d.open(b);
  const made = ok(await d.call("add", a.address, { name: "App", dirs: ["/src/app", { path: "/src/lib", station: b.address }], instructions: "test first" })) as { id: string; home: string; rev: number };
  assert.equal(made.home, "a", "made on the page's station");
  assert.equal(made.rev, 1);
  assert.deepEqual(d.live().map((r) => r.id), [made.id], "kept on the device at once");
  assert.equal(canon(await stationRecords(a)), canon(d.live()), "carried to a");
  assert.equal(canon(await stationRecords(b)), canon(d.live()), "and to b, which never heard of a");

  // Changed with b away: kept here and on a; b brought it as its link opens again.
  d.away(b);
  ok(await d.call("put", a.address, { id: made.id, name: "App 2", dirs: ["/src/app"] }));
  assert.equal((await stationRecords(a))[0]!.rev, 2);
  assert.equal((await stationRecords(b))[0]!.rev, 1, "b away: not reached");
  await d.open(b);
  assert.equal(canon(await stationRecords(b)), canon(await stationRecords(a)), "b brought it as its link opened");

  // Deleted: a deletion is a record, and a station that held it live does not bring it back.
  d.away(b);
  ok(await d.call("delete", a.address, { id: made.id }));
  assert.equal(d.live().length, 0);
  const stale = (await stationRecords(b))[0]!;
  assert.ok(!isGone(stale), "b still holds it live");
  await d.open(b);
  assert.ok(isGone((await stationRecords(b))[0]!), "b took the deletion");
  assert.equal(d.live().length, 0, "not brought back");

  // No loop: told again with nothing changed, nothing is brought.
  const putsBefore = a.told.length;
  await d.tell(a, "presets");
  assert.equal(a.told.length, putsBefore, "nothing brought a station that holds it all");
});

test("two devices of one person meet through a station; one of theirs from before is said again as theirs", async () => {
  const a = station("a");
  const phone = device(ME, [a]);
  const laptop = device(ME, [a]);
  await phone.open(a);
  const made = ok(await phone.call("add", a.address, { name: "Infra", dirs: [] })) as { id: string };
  await laptop.open(a);
  assert.deepEqual(laptop.live().map((r) => r.id), [made.id], "the laptop took it of the station");
  ok(await laptop.call("put", a.address, { id: made.id, name: "Infra v2", dirs: [] }));
  await phone.tell(a, "presets");
  assert.equal(phone.live()[0]!.name, "Infra v2");

  // A preset made by an app from before on a station of today (no owner): theirs by their email, said again with
  // their owner and one change more, so that every station comes to hold it as theirs.
  const old = await a.presets.add(null, { name: "Old", dirs: [] }, ME.email);
  assert.equal(old.owner, "");
  await phone.tell(a, "presets");
  const taken = phone.held().records[old.id]!;
  assert.deepEqual([taken.owner, taken.rev], [ME.sub, 2]);
  assert.equal((await stationRecords(a)).find((r) => r.id === old.id)!.owner, ME.sub, "the station holds it as theirs now");
  // Someone else's is not taken.
  await a.presets.add(null, { name: "Bo's", dirs: [] }, YOU.email, YOU.sub);
  await phone.tell(a, "presets");
  assert.equal(phone.live().some((r) => r.name === "Bo's"), false);
});

test("resuming after an upgrade rechecks only the stations previously marked as lacking presets and stars", async () => {
  const a = station("a");
  const b = station("b");
  const d = device(ME, [a, b]);
  const previous = { records: {}, before: ["a"], met: ["a", "b"], metStars: ["a", "b"], metPresetProjects: ["a", "b"] };
  d.records.set(`${TABLE}:${WS}`, previous);
  await d.resumed(b);
  assert.deepEqual(d.asked, []);
  assert.equal(d.records.get(`${TABLE}:${WS}`), previous, "reading alone writes nothing");
  await d.resumed(a);
  assert.deepEqual(d.asked, [`GET ${a.address} /presets/kept`, `GET ${a.address} /stars`]);
  assert.equal(Object.hasOwn(d.records.get(`${TABLE}:${WS}`) as object, "before"), false);
  const count = d.asked.length;
  await d.resumed(a);
  await d.resumed(b);
  assert.equal(d.asked.length, count, "both stations met, including their project preferences");
});

for (const raw of ["[]", "null", '{"records":', '{"records":{}}']) {
  const busy = raw === '{"records":{}}';
  test(`presetRecords: ${busy ? "failed SQL read" : raw} survives resume and a refused edit`, async (t) => {
    const a = station("a");
    const phone = device(ME, [a]);
    phone.records.set(`choice:${likedKey(WS)}`, ["gpt-6-astra"]);
    await phone.open(a);
    ok(await phone.call("add", a.address, { name: "Remote", dirs: [] }));

    const d = device(ME, [a]);
    const data = await withDatabase(d, t);
    const sql = data.db(ME.sub)!.sql;
    sql.run("INSERT INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", [WS, TABLE, raw]);
    const all = sql.all.bind(sql);
    if (busy) sql.all = (q, params) => {
      if (q.startsWith("SELECT json FROM workspace_pref") && params?.[1] === TABLE) throw new SqlError("database is locked", "busy");
      return all(q, params);
    };
    const saved = () => all("SELECT json FROM workspace_pref WHERE workspace = ? AND key = ?", [WS, TABLE])[0]?.[0];
    assert.deepEqual(d.live(), []);
    assert.deepEqual(d.live(), [], "a cached null must not turn into a missing row");
    assert.equal(saved(), raw);
    await d.resumed(a);
    assert.deepEqual(d.asked, [`GET ${a.address} /presets/kept`, `GET ${a.address} /stars`, `GET ${a.address} /preset-projects`]);
    assert.equal(saved(), raw);
    assert.deepEqual([d.held().met, d.held().metStars], [[], []]);
    assert.deepEqual(starredKeys(starsHeld(data.record("choice", likedKey(WS)))!), ["gpt-6-astra"]);
    const refused = await d.call("add", a.address, { name: "Local", dirs: [] });
    assert.equal(refused._tag, "Failure");
    assert.equal(refused.failure.code, "sql_error");
    assert.equal(saved(), raw);
    assert.equal(d.asked.length, 3);
  });
}

// Use the real account's preference cache and SQL writer behind the same station and resume fixture.
async function withDatabase(d: ReturnType<typeof device>, t: TestContext) {
  const runner = new Runner(d.host.time.clock);
  t.after(() => runner.shutdown());
  const data = new Data(d.host, runner, { owner: () => ME.sub });
  await run(data.open([ME.sub]));
  Object.assign(d.inner.data, { record: data.record.bind(data), put: data.put.bind(data) });
  return data;
}

test("presetRecords: the write transaction accepts the same object and refuses damage behind the cache", async (t) => {
  const d = device(ME, []);
  const data = await withDatabase(d, t);
  const sql = data.db(ME.sub)!.sql;
  const held = { records: {} };
  data.put(TABLE, WS, held);
  data.put(TABLE, WS, held);
  assert.deepEqual(data.record(TABLE, WS), held);
  for (const raw of ['{"records":', "null", "[]", "false", "1", '"text"']) {
    sql.run("UPDATE workspace_pref SET json = ? WHERE workspace = ? AND key = ?", [raw, WS, TABLE]);
    assert.throws(() => data.put(TABLE, WS, held), /presetRecords/);
    assert.equal(sql.all("SELECT json FROM workspace_pref WHERE workspace = ? AND key = ?", [WS, TABLE])[0]?.[0], raw);
  }
});

test("presetRecords: put and delete refuse a row damaged after a successful read", async (t) => {
  const a = station("a");
  const d = device(ME, [a]);
  const data = await withDatabase(d, t);
  const local = ok(await d.call("add", a.address, { name: "Local", dirs: [] })) as PresetRecord;
  assert.deepEqual(d.live(), [local], "a missing row can be created");
  const sql = data.db(ME.sub)!.sql;
  sql.run("UPDATE workspace_pref SET json = ? WHERE workspace = ? AND key = ?", ["[]", WS, TABLE]);
  const count = d.asked.length;
  const update = await d.call("put", a.address, { id: local.id, name: "Changed", dirs: [] });
  assert.equal(update._tag, "Failure");
  assert.equal(update.failure.code, "sql_error");
  const refused = await d.call("delete", a.address, { id: local.id });
  assert.equal(refused._tag, "Failure");
  assert.equal(refused.failure.code, "sql_error");
  assert.equal(sql.all("SELECT json FROM workspace_pref WHERE workspace = ? AND key = ?", [WS, TABLE])[0]?.[0], "[]");
  assert.equal(d.asked.length, count);
});

test("malformed preset and star replies leave both carries owed until a valid retry", async () => {
  const a = station("old");
  const d = device(ME, [a]);
  d.away(a);
  ok(await d.call("add", a.address, { name: "Local", dirs: [] }));
  d.records.set(`choice:${likedKey(WS)}`, ["gpt-6"]);
  const answer = a.answer;
  a.answer = () => () => Effect.succeed({ records: {}, stars: [] });
  await d.resumed(a);
  assert.deepEqual(d.asked, [`GET ${a.address} /presets/kept`, `GET ${a.address} /stars`]);
  assert.deepEqual([d.held().met, d.held().metStars], [[], []]);
  assert.deepEqual([d.held().owed, d.held().owedStars], [[a.id], [a.id]]);

  a.answer = (viewer) => (method, path, body) => method === "PUT" ? Effect.succeed({}) : answer(viewer)(method, path, body);
  const retry = [`GET ${a.address} /presets/kept`, `PUT ${a.address} /presets/kept`, `GET ${a.address} /stars`, `PUT ${a.address} /stars`];
  await d.resumed(a);
  assert.deepEqual(d.asked.slice(2), retry);
  assert.deepEqual([d.held().met, d.held().metStars], [[a.id], [a.id]]);
  assert.deepEqual([d.held().owed, d.held().owedStars], [[a.id], [a.id]]);

  a.answer = answer;
  await d.resumed(a);
  assert.deepEqual(d.asked.slice(2 + retry.length), retry);
  assert.deepEqual([d.held().owed, d.held().owedStars], [[], []]);
  assert.equal(canon(await stationRecords(a)), canon(d.live()));
});

test("no route keeps presets and stars owed without falling back to a station's list or writes", async () => {
  const a = station("a");
  const o = before("old");
  const d = device(ME, [a, o]);
  d.away(o);
  const old = await o.presets.add(null, { name: "Legacy", dirs: [] }, ME.email);
  const theirs = await o.presets.add(null, { name: "Theirs", dirs: [] }, YOU.email);
  d.inner.stations.presetsShown(o.address);
  await d.settle();
  o.told.length = 0;
  const record = { id: old.id, name: "Local", dirs: [], instructions: "", createdBy: ME.email, createdAt: 1, updatedAt: 1, owner: ME.sub, rev: 1, home: o.id };
  d.records.set(`${TABLE}:${WS}`, { records: { [old.id]: record } });
  d.records.set(`choice:${likedKey(WS)}`, ["gpt-6"]);
  await d.open(o);
  assert.deepEqual(o.told, ["GET /presets/kept", "GET /stars"]);
  assert.deepEqual([d.held().met, d.held().metStars], [[], []]);
  assert.deepEqual([d.held().owed, d.held().owedStars], [[o.id], [o.id]]);
  d.views.start({ topic: "otherPresets", scope: WS });
  await d.settle();
  assert.deepEqual(o.told.slice(2), ["GET /presets/others"]);
  assert.equal(d.views.othersFound(WS, theirs.id), undefined);
  const choose = new Choose({ store: d.inner.store, data: d.inner.data, now: () => clock.now, agent: () => null });
  const listed = () => (choose as unknown as { compute(t: unknown): { ok: { presets: { name: string }[] } } }).compute({ topic: "newChat", scope: WS }).ok.presets;
  assert.deepEqual(listed().map((p) => p.name), ["Local"]);
  ok(await d.call("put", o.address, { id: old.id, name: "Legacy 2", dirs: [] }));
  assert.deepEqual([d.held().records[old.id]!.rev, d.held().records[old.id]!.owner], [2, ME.sub]);
  assert.equal((await stationRecords(a)).find((r) => r.id === old.id)?.rev, 2);
  assert.deepEqual(listed().map((p) => p.name), ["Legacy 2"]);
  ok(await d.call("delete", o.address, { id: old.id }));
  assert.ok(isGone(d.held().records[old.id]!));
  assert.deepEqual(listed(), []);
  assert.equal((await o.presets.get(null, old.id))?.name, "Legacy");
  const made = ok(await d.call("add", o.address, { name: "New", dirs: [] })) as PresetRecord;
  assert.equal(d.held().records[made.id]?.owner, ME.sub);
  assert.ok(o.told.every((x) => x.startsWith("GET ")), o.told.join(", "));
  const current = station(o.id);
  o.answer = current.answer;
  const at = d.asked.length;
  await d.resumed(o);
  assert.deepEqual(d.asked.slice(at), [`GET ${o.address} /presets/kept`, `PUT ${o.address} /presets/kept`, `GET ${o.address} /stars`, `PUT ${o.address} /stars`]);
  assert.equal(canon(await stationRecords(current)), canon(Object.values(d.held().records)));
  assert.deepEqual([d.held().owed, d.held().owedStars], [[], []]);
});

test("others' presets are read at a press; someone else's picked survives its station going away, is copied as one's own, and is not changed from here", async () => {
  const a = station("a");
  const b = station("b");
  const bo = device(YOU, [a]);
  await bo.open(a);
  const theirs = ok(await bo.call("add", a.address, { name: "Bo's review", dirs: ["/src/app"], instructions: "be kind" })) as { id: string };
  const d = device(ME, [a, b]);
  await d.open(a);
  await d.open(b);
  assert.deepEqual(d.live(), [], "not one's own: not kept");
  const others = () => (d.views.compute({ topic: "otherPresets", scope: WS }) as { ok: { reading: boolean; presets: { id: string; whose: string; station: string }[] } }).ok;
  assert.deepEqual(others().presets, [], "nothing read before the press");
  d.views.start({ topic: "otherPresets", scope: WS });
  await d.settle();
  assert.deepEqual(others(), { reading: false, presets: [{ id: theirs.id, name: "Bo's review", whose: "Bo", station: a.address, stationName: "A", summary: "app · 含指令", dirName: "app" }] });

  // Picked for the new chat's page: kept with its content, so that it and what opens a chat hold with a away.
  const choose = new Choose({ store: d.inner.store, data: d.inner.data, now: () => clock.now, agent: () => null, othersFound: (s, id) => d.views.othersFound(s, id) });
  choose.pickNew(WS, { preset: theirs.id, presetStation: a.address });
  d.away(a);
  const fresh = new PresetViews(d.inner);
  const one = fresh.compute({ topic: "preset", scope: WS, id: theirs.id }) as { ok: { name: string; mine: boolean; whose: string } };
  assert.deepEqual([one.ok.name, one.ok.mine, one.ok.whose], ["Bo's review", false, "Bo"], "a core started anew finds it kept with the pick");

  // Not changed from here; copied into one's own: a new id, theirs, one change.
  const refused = await d.call("put", b.address, { id: theirs.id, name: "mine now", dirs: [] });
  assert.equal(refused._tag, "Failure");
  assert.equal((refused as { failure: CoreError }).failure.status, 403, (refused as { failure: CoreError }).failure.message);
  const copy = ok(await d.call("copy", b.address, { id: theirs.id })) as { id: string; owner: string; rev: number; createdBy: string; home: string };
  assert.notEqual(copy.id, theirs.id);
  assert.deepEqual([copy.owner, copy.rev, copy.createdBy, copy.home], [ME.sub, 1, ME.email, "b"]);
  assert.equal((await stationRecords(b)).find((r) => r.id === copy.id)?.rev, 1, "carried");
});

test("a chat is opened with the preset as the device holds it, whether or not its station was brought it", async () => {
  const a = station("a");
  const b = station("b");
  const d = device(ME, [a, b]);
  await d.open(a);
  d.away(b);
  const made = ok(await d.call("add", a.address, { name: "Both", dirs: ["/src/app", { path: "/src/web", repo: "github.com/acme/web", station: b.address }], instructions: "hi" })) as { id: string };
  const profile = { id: "p1", name: "p1", runtime: "claude", runtimes: ["claude"], access: { kind: "subscription", key: "" }, home: "/h", homeExists: true, model: null, models: ["claude-opus-5-5"], env: [], usedBy: [], loginCommand: "", check: { state: "ok", detail: "", checkedAt: 1 }, quota: { state: "ok", windows: [], detail: null, checkedAt: 1 } };
  const store = { ...(d.inner.store as object), get: (t: { topic: string; station?: string }) => (t.topic === "overview" ? { ...overview, profiles: [profile] } : (d.inner.store as unknown as { get: (t: unknown) => unknown }).get(t)) };
  const choose = new Choose({ store: store as never, data: d.inner.data, now: () => clock.now, agent: () => null });
  choose.pickNew(WS, { preset: made.id, presetStation: a.address });
  const ask = choose.create(b.address);
  assert.equal((await stationRecords(b)).length, 0, "b was never brought it");
  assert.equal(ask.preset, undefined, "never by its id: a station of today takes its copy");
  assert.deepEqual(ask.presetCopy, { id: made.id, name: "Both", dirs: [{ path: "/src/app", repo: null, elsewhere: "A" }, { path: "/src/web", repo: "github.com/acme/web" }], instructions: "hi" });
  // A picked one from before (`{id, station}` of before this core) keeps picking the same.
  d.records.set(`choice:ws:${WS}:preset`, { id: made.id, station: "ws/a" });
  assert.equal(choose.create(a.address).presetCopy.id, made.id);
  // An old pick with no record on this device still resolves from its own station's cached list.
  d.records.set(`${TABLE}:${WS}`, { records: {}, before: [a.id] });
  d.lists.set(a.address, { presets: [{ id: made.id, name: "Saved", dirs: [{ path: "/app" }], instructions: "first" }] });
  const saved = choose.create(a.address);
  assert.equal(saved.preset, undefined);
  assert.deepEqual(saved.presetCopy, { id: made.id, name: "Saved", dirs: [{ path: "/app", repo: null }], instructions: "first" });
});

test("starred models: two devices' stars from before meet as their union, an unstarring is carried, and a device that never starred shows the defaults until it stars", async () => {
  const a = station("a");
  const phone = device(ME, [a]);
  const laptop = device(ME, [a]);
  phone.records.set(`choice:${likedKey(WS)}`, ["claude-opus-5-5", "gpt-6"]);
  laptop.records.set(`choice:${likedKey(WS)}`, ["gpt-6", "gemini-4"]);
  await phone.open(a);
  await laptop.open(a);
  await phone.tell(a, "stars", { workspace: WS });
  const keys = (d: ReturnType<typeof device>) => starredKeys(starsHeld(d.records.get(`choice:${likedKey(WS)}`))!).sort();
  assert.deepEqual(keys(phone), ["claude-opus-5-5", "gemini-4", "gpt-6"], "the union, key by key");
  assert.deepEqual(keys(laptop), keys(phone));

  // Unstarred on the laptop: carried, and the phone unstars it as it is told.
  const profile = { id: "p1", runtime: "claude", named: [] };
  const store = { ...(laptop.inner.store as object), get: (t: { topic: string }) => (t.topic === "overview" ? { ...overview, profiles: [profile] } : undefined) };
  const carried: string[] = [];
  const choose = new Choose({ store: store as never, data: laptop.inner.data, now: () => clock.now, agent: () => null, starsChanged: (s) => carried.push(s) });
  clock.now += 1000;
  choose.like(a.address, "gpt-6", false);
  assert.deepEqual(carried, [WS], "carried as it is unstarred");
  carryAll(laptop.inner, WS, "stars");
  await laptop.settle();
  await phone.tell(a, "stars", { workspace: WS });
  assert.deepEqual(keys(phone), ["claude-opus-5-5", "gemini-4"]);
  await phone.tell(a, "stars", { workspace: "other" });

  // A device that never starred, the station holding none: nothing kept, the defaults shown; once it stars, kept.
  const b = station("b");
  const fresh = device(ME, [b]);
  await fresh.open(b);
  assert.equal(fresh.records.get(`choice:${likedKey(WS)}`), undefined, "nothing kept: the defaults shown");
  const named = { id: "p1", runtime: "claude", named: ["claude-opus-5-5"] };
  const freshStore = { ...(fresh.inner.store as object), get: (t: { topic: string }) => (t.topic === "overview" ? { ...overview, profiles: [named] } : undefined) };
  const c2 = new Choose({ store: freshStore as never, data: fresh.inner.data, now: () => clock.now, agent: () => null });
  c2.like(b.address, "gpt-6", true);
  assert.deepEqual(starredKeys(starsHeld(fresh.records.get(`choice:${likedKey(WS)}`))!), ["claude-opus-5-5", "gpt-6"], "the defaults kept, then the one starred");
  assert.equal(TABLE, "presetRecords");
});

/// Each station told `presets` (its `told` grew) tells its devices, as its stream would, until none tells any more: the
/// rounds it took, or null where it never came to rest in `most`.
async function toRest(devices: ReturnType<typeof device>[], stations: Rig[], most = 12): Promise<number | null> {
  // (from the first: what they told as the device first carried is told it too)
  const seen = new Map(stations.map((s) => [s, 0]));
  for (let round = 1; round <= most; round++) {
    const telling = stations.filter((s) => s.told.length !== seen.get(s));
    if (telling.length === 0) return round - 1;
    for (const s of telling) seen.set(s, s.told.length);
    for (const s of telling) for (const d of devices) await d.tell(s, "presets");
  }
  return null;
}

test("more deletions than a keeper keeps: device and stations keep the same of each owner's and come to rest", async () => {
  const a = station("a");
  const b = station("b");
  const d = device(ME, [a, b]);
  // (a person who deleted more presets than an owner's are kept: the latest GONE_KEPT of them, and some live)
  const MANY = 520;
  const records: Record<string, KeptRecord> = {};
  for (let i = 0; i < MANY; i++) records[`p-g${i}`] = { id: `p-g${i}`, owner: ME.sub, rev: 2, gone: true, updatedAt: 10_000 + i };
  records["p-live"] = { id: "p-live", name: "Live", dirs: [], instructions: "", createdBy: ME.email, createdAt: 1, updatedAt: 1, owner: ME.sub, rev: 1, home: "a" };
  d.records.set(`${TABLE}:${WS}`, { records, before: [] });
  await d.open(a);
  await d.open(b);
  const rounds = await toRest([d], [a, b]);
  assert.notEqual(rounds, null, "the stations kept telling and the device kept bringing: no rest");
  // At rest: told again, nothing is brought and nothing more is told.
  const before = d.asked.length;
  const told = [a.told.length, b.told.length];
  await d.tell(a, "presets");
  await d.tell(b, "presets");
  assert.deepEqual(d.asked.slice(before).filter((x) => x.startsWith("PUT")), [], "nothing brought at rest");
  assert.deepEqual([a.told.length, b.told.length], told, "nothing more told");
  // Both hold the same deletions, the latest GONE_KEPT of the owner's; the station's file is bounded by owner.
  const goneOf = (rs: KeptRecord[]) => rs.filter(isGone).map((r) => r.id).sort();
  const held = goneOf(Object.values(d.held().records));
  assert.equal(held.length, GONE_KEPT);
  assert.deepEqual(held, Array.from({ length: GONE_KEPT }, (_, i) => `p-g${MANY - GONE_KEPT + i}`).sort(), "the latest");
  assert.deepEqual(goneOf(await stationRecords(a)), held);
  assert.deepEqual(goneOf(await stationRecords(b)), held);
  // (another owner's, and those of nobody said, are bounded apart: one person's many push out nobody else's)
  await a.presets.add(null, { name: "Bo's", dirs: [] }, YOU.email, YOU.sub);
  const bos = (await a.presets.list(null)).find((p) => p.name === "Bo's")!;
  await a.presets.delete(null, bos.id, { sub: YOU.sub, email: YOU.email });
  const file = await readPresetsFile(a.home, "a");
  assert.equal(file.gone.filter((g) => g.owner === ME.sub).length, GONE_KEPT);
  assert.equal(file.gone.filter((g) => g.owner === YOU.sub).length, 1);
});

test("a preset of nobody said yet, deleted on one station by someone else's app from before, reaches its maker's device and every station", async () => {
  const s1 = station("s1");
  const s2 = station("s2");
  // A's from before on S1; A's new device reads it there and carries it to S2, its PUT to S1 not reaching it.
  const old = await s1.presets.add(null, { name: "Old", dirs: [] }, ME.email);
  const d = device(ME, [s1, s2]);
  d.refuse.add(`PUT ${s1.address}`);
  await d.open(s1);
  await d.open(s2);
  d.refuse.clear();
  assert.equal((await stationRecords(s2)).find((r) => r.id === old.id)?.owner, ME.sub, "S2 holds it as A's");
  assert.equal((await s1.presets.get(null, old.id))?.owner, "", "S1 still of nobody said");
  // B's app from before deletes it on S1: a deletion of nobody said.
  await s1.presets.delete(null, old.id, { sub: YOU.sub, email: YOU.email });
  // A third person's device, holding nothing of it, changes nothing and brings nothing.
  const c = device({ sub: "s3", email: "c@x.com", name: "C" }, [s1, s2]);
  await c.open(s1);
  await c.open(s2);
  assert.deepEqual(Object.keys(c.held().records), []);
  assert.deepEqual(c.asked.filter((x) => x.startsWith("PUT")), []);
  // A's device, told by S1: holds it deleted as its own, and brings that to both.
  await d.tell(s1, "presets");
  assert.notEqual(await toRest([d, c], [s1, s2]), null);
  const gone = d.held().records[old.id]!;
  assert.ok(isGone(gone), "deleted on A's device");
  assert.equal(gone.owner, ME.sub);
  const at = async (s: Rig) => (await s.presets.kept(null, { sub: ME.sub, email: ME.email })).find((r) => r.id === old.id);
  const onS2 = await at(s2);
  assert.deepEqual([onS2?.owner, onS2 !== undefined && isGone(onS2)], [ME.sub, true], "and on S2");
  const onS1 = await at(s1);
  assert.deepEqual([onS1?.owner, onS1 !== undefined && isGone(onS1)], [ME.sub, true], "S1's of nobody replaced by A's");
});

test("others' presets wait for a slow station only so long: the press is let go, what it says later still joins the list", async () => {
  const a = station("a");
  const slow = station("b");
  await a.presets.add(null, { name: "Bo's on a", dirs: [] }, YOU.email, YOU.sub);
  await slow.presets.add(null, { name: "Bo's on b", dirs: [] }, YOU.email, YOU.sub);
  // (b linked and reached, its answer held until the test lets it go)
  let letGo = () => {};
  const gate = new Promise<void>((resolve) => (letGo = resolve));
  // (each station's answer of others' presets said when it is made: the station reads its file off the thread, so the
  // test waits for that answer, never for a number of turns of the loop)
  const answered = (s: Rig, held?: Promise<void>) => {
    let done = () => {};
    const made = new Promise<void>((resolve) => (done = resolve));
    const answer = s.answer;
    s.answer = (viewer) => (method, path, body) => {
      if (path !== "/presets/others") return answer(viewer)(method, path, body);
      const asked = Effect.ensuring(answer(viewer)(method, path, body), Effect.sync(done));
      return held === undefined ? asked : Effect.flatMap(Effect.promise(() => held), () => asked);
    };
    return made;
  };
  const aAnswered = answered(a);
  const slowAnswered = answered(slow, gate);
  const d = device(ME, [a, slow], true);
  const others = () => (d.views.compute({ topic: "otherPresets", scope: WS }) as { ok: { reading: boolean; presets: { name: string }[] } }).ok;
  d.views.start({ topic: "otherPresets", scope: WS });
  await aAnswered;
  await d.host.time.pass(10);
  assert.deepEqual([others().reading, others().presets.map((p) => p.name)], [true, ["Bo's on a"]], "a answered, b still waited for");
  await d.host.time.pass(OTHERS_WAIT_MS);
  assert.deepEqual([others().reading, others().presets.map((p) => p.name)], [false, ["Bo's on a"]], "b no longer holds the press");
  letGo();
  await slowAnswered;
  await d.host.time.pass(10);
  assert.deepEqual([others().reading, others().presets.map((p) => p.name).sort()], [false, ["Bo's on a", "Bo's on b"]], "b's joins the list as it comes");
});

test("a stream come back resumed is asked only what the device owes its station: a change made with it away, once; nothing owed, nothing asked", async () => {
  const a = station("a");
  const b = station("b");
  const d = device(ME, [a, b]);
  await d.open(a);
  await d.open(b);
  const asks = (s: Rig, from: number) => d.asked.slice(from).filter((x) => x.includes(` ${s.address} `));
  // Nothing owed: a resumed stream asks neither /presets/kept nor /stars.
  let at = d.asked.length;
  await d.resumed(b);
  assert.deepEqual(asks(b, at), [], "nothing owed, nothing asked");
  // A preset made with b away: b is owed it, and brought it as its stream comes back, by the carry's requests alone.
  d.away(b);
  const made = ok(await d.call("add", a.address, { name: "While away", dirs: [] })) as { id: string };
  assert.deepEqual(d.held().owed, ["b"], "kept as owed (in the database: it holds across a restart)");
  at = d.asked.length;
  await d.resumed(b);
  assert.deepEqual(asks(b, at), [`GET ${b.address} /presets/kept`, `PUT ${b.address} /presets/kept`]);
  assert.equal((await stationRecords(b)).find((r) => r.id === made.id)?.rev, 1, "b brought it");
  assert.deepEqual(d.held().owed, [], "owed no more");
  at = d.asked.length;
  await d.resumed(b);
  assert.deepEqual(asks(b, at), [], "and asked nothing the next time");
  // The same for a star.
  const choose = new Choose({ store: d.inner.store, data: d.inner.data, now: () => clock.now, agent: () => null, starsChanged: (ws) => carryAll(d.inner, ws, "stars") });
  d.away(b);
  choose.like(a.address, "gpt-6", true);
  await d.settle();
  assert.deepEqual(d.held().owedStars, ["b"]);
  at = d.asked.length;
  await d.resumed(b);
  assert.deepEqual(asks(b, at), [`GET ${b.address} /stars`, `PUT ${b.address} /stars`]);
  assert.deepEqual(d.held().owedStars, []);
  at = d.asked.length;
  await d.resumed(b);
  assert.deepEqual(asks(b, at), []);
});

test("a core updated to this, its stream restored from the cursor its last one kept, reads each station once: what the person's other devices carried is listed", async () => {
  const a = station("a");
  // (another device of theirs carried a preset and a star to a)
  const phone = device(ME, [a]);
  await phone.open(a);
  const made = ok(await phone.call("add", a.address, { name: "From the phone", dirs: [] })) as { id: string };
  const starring = new Choose({ store: phone.inner.store, data: phone.inner.data, now: () => clock.now, agent: () => null, starsChanged: (ws) => carryAll(phone.inner, ws, "stars") });
  starring.like(a.address, "gpt-6", true);
  await phone.settle();
  // This device: its database holds nothing of these (as a core from before wrote it); its stream to a comes back
  // restored, never read whole.
  const d = device(ME, [a]);
  d.away(a);
  const at = d.asked.length;
  await d.resumed(a);
  assert.deepEqual(d.asked.slice(at), [`GET ${a.address} /presets/kept`, `GET ${a.address} /stars`, `GET ${a.address} /preset-projects`], "each read once, nothing brought");
  const choose = new Choose({ store: d.inner.store, data: d.inner.data, now: () => clock.now, agent: () => null });
  const listed = (choose as unknown as { compute(t: unknown): { ok: { presets: { id: string }[] } } }).compute({ topic: "newChat", scope: WS }).ok.presets;
  assert.deepEqual(listed.map((p) => p.id), [made.id], "listed on the new chat's page");
  assert.deepEqual(starredKeys(starsHeld(d.records.get(`choice:${likedKey(WS)}`))!), ["gpt-6"], "the star taken");
  const again = d.asked.length;
  await d.resumed(a);
  assert.deepEqual(d.asked.slice(again), [], "met: nothing asked the next time");
});

test("preset.setProject carries per-user /preset-projects between stations without mutating PresetRecord, retains null key on reset, and tolerates legacy 404 stations", async () => {
  const a = station("a");
  const b = station("b");
  const old = before("old");
  const d = device(ME, [a, b, old]);
  await d.open(a);
  await d.open(b);
  await d.open(old);
  const made = ok(await d.call("add", a.address, { name: "Monoid Dev", dirs: [] })) as { id: string; rev: number };
  assert.equal(made.rev, 1);

  // Set preset project via preset.setProject operation (b away to test owed + resume)
  d.away(b);
  const res1 = await Effect.runPromise(
    Effect.result(handlers.presets!(d.inner, { kind: "presets", name: "setProject", scope: WS, params: { scope: WS, presetId: made.id, project: "monoid" } } as never, (() => {}) as never, ["c", 1] as never, null as never)),
  );
  ok(res1);
  await d.settle();
  // PresetRecord rev was NOT bumped (no PresetRecord mutation)
  assert.equal((await stationRecords(a)).find((r) => r.id === made.id)?.rev, 1);
  // Kept locally and owed to b
  assert.equal(presetProjectsHeld(d.records.get(`choice:${presetProjectsKey(WS)}`))?.[made.id]?.project, "monoid");
  assert.deepEqual(d.held().owedPresetProjects, ["b"]);
  // Exposed on preset view and newChat presets
  const one = (d.views.compute({ topic: "preset", scope: WS, id: made.id }) as { ok: { id: string; project?: string | null } }).ok;
  assert.equal(one.project, "monoid");
  const choose = new Choose({ store: d.inner.store, data: d.inner.data, now: () => clock.now, agent: () => null });
  const newChatPresets = (choose as unknown as { compute(t: unknown): { ok: { presets: { id: string; project?: string | null }[] } } }).compute({ topic: "newChat", scope: WS }).ok.presets;
  assert.equal(newChatPresets.find((p) => p.id === made.id)?.project, "monoid");

  // b comes back resumed -> receives carried /preset-projects
  await d.resumed(b);
  assert.deepEqual(d.held().owedPresetProjects, []);
  const phone = device(ME, [b]);
  await phone.open(b);
  assert.equal(presetProjectsHeld(phone.records.get(`choice:${presetProjectsKey(WS)}`))?.[made.id]?.project, "monoid");

  // Resetting to null increments rev and retains key across stations
  clock.now += 50;
  const res2 = await Effect.runPromise(
    Effect.result(handlers.presets!(d.inner, { kind: "presets", name: "setProject", scope: WS, params: { scope: WS, presetId: made.id, project: null } } as never, (() => {}) as never, ["c", 2] as never, null as never)),
  );
  ok(res2);
  await d.settle();
  await phone.open(b);
  const afterReset = presetProjectsHeld(phone.records.get(`choice:${presetProjectsKey(WS)}`))?.[made.id];
  assert.equal(afterReset?.project, null);
  assert.equal(afterReset?.rev, 2);

  // R17: optional `ren` validation, `(rev, at, ren ?? 0, project)` merge total order, and explicit setProject clears `ren` & bumps `rev`
  const { mergePresetProjects, presetProjectsOf, RecordRefusal } = await import("../src/preset-records.ts");
  assert.throws(() => presetProjectsOf({ p1: { project: "A", rev: 1, at: 10, ren: -1 } }), RecordRefusal);
  assert.throws(() => presetProjectsOf({ p1: { project: "A", rev: 1, at: 10, ren: 1.5 } }), RecordRefusal);
  const parsedWithRen = presetProjectsOf({ p1: { project: "Beta", rev: 1, at: 90, ren: 102 }, p2: { project: "Plain", rev: 1, at: 90 } });
  assert.equal(parsedWithRen.p1?.ren, 102);
  assert.equal("ren" in parsedWithRen.p2!, false);
  // Higher ren beats lower ren / no ren for same (rev, at), even when project name is lex-smaller ("Beta" < "Zulu")
  const mRen = mergePresetProjects(
    { p1: { project: "Zulu", rev: 1, at: 90, ren: 101 } },
    { p1: { project: "Beta", rev: 1, at: 90, ren: 102 } },
  );
  assert.equal(mRen.p1?.project, "Beta");
  assert.equal(mRen.p1?.ren, 102);
  // Higher at beats higher ren for same rev; higher rev beats everything
  const mAt = mergePresetProjects(
    { p1: { project: "Beta", rev: 1, at: 90, ren: 500 } },
    { p1: { project: "NewerAt", rev: 1, at: 95 } },
  );
  assert.equal(mAt.p1?.project, "NewerAt");
  const mRev = mergePresetProjects(
    { p1: { project: "Beta", rev: 1, at: 500, ren: 900 } },
    { p1: { project: "UserEdit", rev: 2, at: 90 } },
  );
  assert.equal(mRev.p1?.project, "UserEdit");
  // Seed a server-migrated entry with `ren` locally, then explicit setProject clears `ren` and bumps `rev`
  d.inner.data.put("choice", presetProjectsKey(WS), { [made.id]: { project: "Beta", rev: 2, at: clock.now, ren: clock.now + 5 } }, false);
  clock.now += 10;
  ok(
    await Effect.runPromise(
      Effect.result(handlers.presets!(d.inner, { kind: "presets", name: "setProject", scope: WS, params: { scope: WS, presetId: made.id, project: "Fresh" } } as never, (() => {}) as never, ["c", 3] as never, null as never)),
    ),
  );
  const afterExplicit = presetProjectsHeld(d.records.get(`choice:${presetProjectsKey(WS)}`))?.[made.id];
  assert.equal(afterExplicit?.project, "Fresh");
  assert.equal(afterExplicit?.rev, 3);
  assert.equal(afterExplicit?.ren, undefined, "explicit setProject must clear server ren watermark");
});

test("otherPresets_clears_cache_on_auth_boundary_and_drops_stale_inflight_response", async () => {
  const a = station("a");
  const bo = device(YOU, [a]);
  await bo.open(a);
  const theirs = ok(await bo.call("add", a.address, { name: "Bo's review", dirs: ["/src/app"], instructions: "be kind" })) as { id: string };
  const d = device(ME, [a]);
  await d.open(a);
  d.inner.store.authGen.syncWorkspace(WS, "owner:me:role:member");
  const others = () => (d.views.compute({ topic: "otherPresets", scope: WS }) as { ok: { reading: boolean; presets: { id: string }[] } }).ok;

  d.views.start({ topic: "otherPresets", scope: WS });
  await d.settle();
  assert.deepEqual(others().presets.map((p) => p.id), [theirs.id]);

  // Workspace auth boundary clears #others cache synchronously.
  d.inner.store.authGen.syncWorkspace(WS, "owner:me:role:downgraded");
  assert.deepEqual(others().presets, [], "auth boundary must clear #others cache synchronously");

  // In-flight read started under old generation must be dropped when authGen bumps before completion.
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => { release = resolve; });
  const origAnswer = a.answer;
  let holding = true;
  a.answer = (viewer) => (method, path, body) => {
    if (path === "/presets/others" && holding) {
      holding = false;
      return Effect.flatMap(Effect.promise(() => inflight), () => origAnswer(viewer)(method, path, body));
    }
    return origAnswer(viewer)(method, path, body);
  };

  d.views.start({ topic: "otherPresets", scope: WS });
  await d.host.time.pass(10);
  d.inner.store.authGen.syncWorkspace(WS, "owner:me:role:changed-again");
  release();
  await d.settle();
  assert.deepEqual(others().presets.map((p) => p.id), [theirs.id], "active subscription auto-recovers after authGen boundary");

  // Once stopped, subsequent boundary clears cache without auto-restarting a read.
  d.views.stop({ topic: "otherPresets", scope: WS });
  d.inner.store.authGen.syncWorkspace(WS, "owner:me:role:stopped-boundary");
  assert.deepEqual(others().presets, [], "stopped subscription stays cleared after boundary");
  await d.settle();
  assert.deepEqual(others().presets, [], "stopped subscription must not auto-refetch after boundary");
});

test("readOthers_routine_refresh_while_queued_preserves_at_and_never_drops_stations", async () => {
  const a = station("a");
  const b = station("b");
  const boA = device(YOU, [a]);
  const boB = device(YOU, [b]);
  await boA.open(a);
  await boB.open(b);
  const onA = ok(await boA.call("add", a.address, { name: "Bo on A", dirs: ["/src/a"] })) as { id: string };
  const onB = ok(await boB.call("add", b.address, { name: "Bo on B", dirs: ["/src/b"] })) as { id: string };

  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  const origB = b.answer;
  let holdB = true;
  b.answer = (viewer) => (method, path, body) => {
    if (path === "/presets/others" && holdB) {
      holdB = false;
      return Effect.flatMap(Effect.promise(() => gateB), () => origB(viewer)(method, path, body));
    }
    return origB(viewer)(method, path, body);
  };

  const d = device(ME, [a, b], true);
  const others = () => (d.views.compute({ topic: "otherPresets", scope: WS }) as { ok: { reading: boolean; presets: { id: string }[] } }).ok;
  d.views.start({ topic: "otherPresets", scope: WS });
  await d.host.time.pass(20);
  assert.deepEqual(others().presets.map((p) => p.id), [onA.id], "station a answered while b is still in flight");

  // Routine presets event triggers readOthers while b is still in flight: must NOT flash empty or drop b.
  d.views.readOthers(WS);
  assert.deepEqual(others().presets.map((p) => p.id), [onA.id], "routine readOthers must preserve already-received presets");

  releaseB();
  await d.host.time.pass(20);
  await d.settle();
  assert.deepEqual(others().presets.map((p) => p.id).sort(), [onA.id, onB.id].sort(), "both station a and station b presets must be present");
});

test("otherPresets_prunes_removed_station_and_drops_late_response", async () => {
  const a = station("a");
  const b = station("b");
  const boA = device(YOU, [a]);
  const boB = device(YOU, [b]);
  await boA.open(a);
  await boB.open(b);
  const onA = ok(await boA.call("add", a.address, { name: "Bo on A", dirs: ["/src/a"] })) as { id: string };
  const onB = ok(await boB.call("add", b.address, { name: "Bo on B", dirs: ["/src/b"] })) as { id: string };

  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  const origB = b.answer;
  let holdB = true;
  b.answer = (viewer) => (method, path, body) => {
    if (path === "/presets/others" && holdB) {
      holdB = false;
      return Effect.flatMap(Effect.promise(() => gateB), () => origB(viewer)(method, path, body));
    }
    return origB(viewer)(method, path, body);
  };

  const d = device(ME, [a, b], true);
  const others = () => (d.views.compute({ topic: "otherPresets", scope: WS }) as { ok: { reading: boolean; presets: { id: string }[] } }).ok;
  d.views.start({ topic: "otherPresets", scope: WS });
  await d.host.time.pass(20);
  assert.deepEqual(others().presets.map((p) => p.id), [onA.id]);

  // Remove station b from workspace membership while b's read is still in flight, then trigger readOthers.
  const origShared = d.inner.data.shared.bind(d.inner.data);
  d.inner.data.shared = ((topic: { workspace?: string }) => {
    if (topic.workspace === WS) return { name: "W", stations: [{ id: a.id, name: "A" }], members: [ME, YOU].map((m) => ({ ...m, role: "member" })) };
    return origShared(topic as never);
  }) as typeof d.inner.data.shared;
  d.views.readOthers(WS);

  // Release b's late response: must be dropped because b is no longer in ws.
  releaseB();
  await d.host.time.pass(20);
  await d.settle();
  assert.deepEqual(others().presets.map((p) => p.id), [onA.id], "removed station's late response must be dropped");
  assert.ok(!others().presets.some((p) => p.id === onB.id));
});

test("otherPresets_and_othersFound_filter_removed_station_immediately_without_readOthers", async () => {
  const a = station("a");
  const b = station("b");
  const boA = device(YOU, [a]);
  const boB = device(YOU, [b]);
  await boA.open(a);
  await boB.open(b);
  const onA = ok(await boA.call("add", a.address, { name: "Bo on A", dirs: ["/src/a"] })) as { id: string };
  const onB = ok(await boB.call("add", b.address, { name: "Bo on B", dirs: ["/src/b"] })) as { id: string };

  const d = device(ME, [a, b], true);
  const others = () => (d.views.compute({ topic: "otherPresets", scope: WS }) as { ok: { reading: boolean; presets: { id: string }[] } }).ok;
  d.views.start({ topic: "otherPresets", scope: WS });
  await d.host.time.pass(20);
  await d.settle();
  assert.deepEqual(others().presets.map((p) => p.id).sort(), [onA.id, onB.id].sort());
  assert.ok(d.views.othersFound(WS, onB.id) !== undefined);

  // Remove station b from workspace membership WITHOUT calling readOthers:
  // #othersView and othersFound must filter out b immediately.
  const origShared = d.inner.data.shared.bind(d.inner.data);
  d.inner.data.shared = ((topic: { workspace?: string }) => {
    if (topic.workspace === WS) return { name: "W", stations: [{ id: a.id, name: "A" }], members: [ME, YOU].map((m) => ({ ...m, role: "member" })) };
    return origShared(topic as never);
  }) as typeof d.inner.data.shared;
  assert.deepEqual(others().presets.map((p) => p.id), [onA.id], "removed station's presets must disappear immediately without readOthers");
  assert.equal(d.views.othersFound(WS, onB.id), undefined, "othersFound must ignore removed station's cached presets");
});

test("unstarring an early at=0 model with 500 existing tombstones uses current time so it never self-evicts or resurrects", async () => {
  const clock = { now: 10_000 };
  const a = station("a");
  const d = device(ME, [a]);
  const initial: Record<string, { on: boolean; rev: number; at: number }> = {
    "claude-opus-5-5": { on: true, rev: 1, at: 0 },
  };
  for (let i = 0; i < 500; i++) initial[`old-gone-${i}`] = { on: false, rev: 2, at: 100 + i };
  d.records.set(`choice:${likedKey(WS)}`, initial);
  const c = new Choose({ store: d.inner.store, data: d.inner.data, now: () => clock.now, agent: () => null });
  c.like(a.address, "claude-opus-5-5", false);
  const after = starsHeld(d.records.get(`choice:${likedKey(WS)}`))!;
  assert.deepEqual(after["claude-opus-5-5"], { on: false, rev: 2, at: 10_000 }, "unstarring stamps current clock so it survives tombstone trim");
  assert.equal(after["old-gone-0"], undefined, "oldest existing tombstone evicted instead");
  // Another device puts the old active star rev=1, at=0 on station a; carrying must not resurrect it.
  const other = device(ME, [a]);
  other.records.set(`choice:${likedKey(WS)}`, ["claude-opus-5-5"]);
  await other.open(a);
  await d.open(a);
  const finalStars = starsHeld(d.records.get(`choice:${likedKey(WS)}`))!;
  assert.equal(finalStars["claude-opus-5-5"]?.on, false, "unstarred model stays unstarred after carry");
});
