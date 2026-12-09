// One station in several workspaces (views/memberships.ts): which stations of the viewer's
// other workspaces could be added to one (`joinable`), `station.join` (an enrollment made there, the station told to
// join with it over its home link) and what it says when it cannot, and the workspaces a station is in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { CoreError } from "../src/error.ts";
import type { HttpRequest } from "../src/host.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HostWire, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import { jsonResponse, type FakeHost } from "../src/testing.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, overview, started } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ORIGIN = "https://stillfail.test";

/// What a station other than `ws/st` answers, by `<address> <METHOD> <path>`: a body (200), or `[status, body]`.
type Table = Record<string, unknown>;

/// `ws/st` as the fixture has it; every other station answers from `table`, what it was asked kept, and one of `up`
/// what the table does not say as the fixture's station does (it is reached); the rest are not reached.
class Wire implements StationWire {
  readonly asked: { station: string; method: string; path: string; body: J }[] = [];
  readonly table: Table = {};
  readonly up = new Set<string>();
  readonly #host: HostWire;
  constructor(host: FakeHost) {
    this.#host = new HostWire(host);
  }
  request(station: StationAddr, head: RequestHead, body: Uint8Array) {
    const at = station.toString();
    if (at === "ws/st") return this.#host.request(station, head, body);
    const path = head.path.replace("/admin/api", "");
    this.asked.push({ station: at, method: head.method, path, body: body.length > 0 ? JSON.parse(new TextDecoder().decode(body)) : null });
    const key = `${at} ${head.method} ${path}`;
    if (!(key in this.table)) return this.up.has(at) ? this.#host.request(station, head, body) : Effect.fail(CoreError.host("连不上"));
    const said = this.table[key];
    const [code, answer] = Array.isArray(said) ? (said as [number, unknown]) : [200, said];
    const bytes = new TextEncoder().encode(JSON.stringify(answer));
    let given = false;
    const reply: WireReply = { status: code, headers: [], body: { take: Effect.sync(() => (given ? null : ((given = true), bytes))) }, via: null };
    return Effect.succeed(reply);
  }
}

/// The viewer: an admin of W (`ws`, the fixture's `st`, and x1, which W joined: its home is 甲), the owner of 甲 (`wa`:
/// a1 up, a2 joined from elsewhere and up, st which 甲 joined, x1), a member of 丙 (`wc`, c1) and an admin of 乙 (`wb`,
/// b1 down). Up or down as their links find them: still.fail cloud lists no `online`. What still.fail cloud was asked
/// to make (enrollments) is kept.
/// `wbLocked`: 乙 in security mode (W is not).
async function setUp(o: { stJoined?: boolean; wbLocked?: boolean; answers?: ReturnType<typeof base> } = {}) {
  let wire: Wire | null = null;
  const made: { path: string; body: J }[] = [];
  const s = await started(o.answers ?? base(), 0, (host) => {
    wire = new Wire(host);
    for (const up of ["wa/a1", "wa/a2"]) wire.up.add(up);
    return wire;
  }, ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      const ws = (id: string, stations: J[]) => Effect.succeed(jsonResponse(200, { id, stations }));
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role: "admin" }, { id: "wa", name: "甲", role: "owner" }, { id: "wc", name: "丙", role: "member" }, { id: "wb", name: "乙", role: "admin" }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") return ws("ws", [{ id: "st", name: "studio", online: true, last_seen: null, ...(o.stJoined ? { joined: true } : {}) }, { id: "x1", name: "X1", online: true, last_seen: null, joined: true }]);
      if (path === "/v1/workspaces/wa") {
        return ws("wa", [
          { id: "a1", name: "A1", last_seen: null },
          { id: "a2", name: "A2", last_seen: null, joined: true },
          { id: "st", name: "studio", online: true, last_seen: null, ...(o.stJoined ? {} : { joined: true }) },
          { id: "x1", name: "X1", online: true, last_seen: null },
        ]);
      }
      if (path === "/v1/workspaces/wc") return ws("wc", [{ id: "c1", name: "C1", online: true, last_seen: null }]);
      if (path === "/v1/workspaces/wb") return Effect.succeed(jsonResponse(200, { id: "wb", stations: [{ id: "b1", name: "B1", last_seen: null }], ...(o.wbLocked ? { locked: true } : {}) }));
      if (req.method === "POST" && path === "/v1/workspaces/ws/enrollments") {
        made.push({ path, body: JSON.parse(new TextDecoder().decode(req.body!)) });
        return Effect.succeed(jsonResponse(200, { token: "tok-1", expires_at: 1, install: "", command: "" }));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);
  return { ...s, wire: wire!, made };
}

function answerOf(host: FakeHost, values: Map<number, unknown>, id: number): J {
  const said = host.takeEmitted();
  const found = said.map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m));
  host.emitted.push(...said);
  apply(host, values);
  return found;
}

/// The workspaces `wa/a1` is in once it joined W, as its admin API answers.
const BOTH = [{ workspace: "wa", workspaceName: "甲", name: "A1", home: true }, { workspace: "ws", workspaceName: "W", name: "A1", home: false }];

test("the stations to add are those of a workspace the viewer manages (their home one or one they joined) not in the workspace", async () => {
  const { host, core } = await setUp();
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "joinable", workspace: "ws" });
  subscribe(core, ui, 2, { topic: "stations", scope: "ws" });
  await host.settle();
  apply(host, values);
  // a2 joined 甲 from elsewhere, as listable as 甲's own; st and x1 are in W already; 丙's the viewer does not manage.
  assert.deepEqual(v(values, 1), {
    offered: true,
    loading: false,
    items: [
      { station: "wa/a1", id: "a1", name: "A1", workspace: "wa", workspaceName: "甲", online: true, rig: false, canFull: true, line: "甲 · 在线", needsLock: false },
      { station: "wa/a2", id: "a2", name: "A2", workspace: "wa", workspaceName: "甲", online: true, rig: false, canFull: true, line: "甲 · 在线", needsLock: false },
      { station: "wb/b1", id: "b1", name: "B1", workspace: "wb", workspaceName: "乙", online: false, rig: false, canFull: true, line: "乙 · 离线", needsLock: false },
    ],
  });
  // In W's list, the one W joined says so, and where it is from.
  const listed = (v(values, 2) as J[]).map((s) => [s.id, s.joined, s.home ?? null]);
  assert.deepEqual(listed, [["st", false, null], ["x1", true, "甲"]]);
  core.close();
});

test("a station to add that comes up is said to be online, as its link finds it", async () => {
  const { host, core, wire } = await setUp();
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "joinable", workspace: "ws" });
  await host.settle();
  apply(host, values);
  const b1 = () => (v(values, 1) as J).items.find((s: J) => s.id === "b1").line;
  assert.equal(b1(), "乙 · 离线");
  wire.up.add("wb/b1");
  core.inner.stations.cameOnline("wb/b1");
  await host.settle();
  apply(host, values);
  assert.equal(b1(), "乙 · 在线");
  core.close();
});

test("a station whose home is in security mode is listed for a workspace not in it, but not to be picked, saying why", async () => {
  const { host, core } = await setUp({ wbLocked: true });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "joinable", workspace: "ws" });
  await host.settle();
  apply(host, values);
  assert.deepEqual((v(values, 1) as J).items.map((s: J) => [s.id, s.needsLock, s.line]), [
    ["a1", false, "甲 · 在线"],
    ["a2", false, "甲 · 在线"],
    ["b1", true, "所属 workspace「乙」已开启安全模式，请先在当前 workspace 开启安全模式后再添加"],
  ]);
  core.close();
});

test("a_station_joins_with_an_enrollment_of_the_workspace_over_its_home_link", async () => {
  const { host, core, wire, made } = await setUp();
  wire.table["wa/a1 POST /workspaces/join"] = { joined: { workspace: "ws", workspaceName: "W", name: "A1" }, workspaces: BOTH, canJoin: true };
  wire.table["wa/a1 GET /workspaces"] = { workspaces: BOTH, canJoin: true };
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "doing" });
  await host.settle();
  call(core, ui, 2, "station.join", { workspace: "ws", station: "wa/a1" });
  await host.settle();
  const answered = answerOf(host, values, 2);
  assert.deepEqual(answered.ok, { joined: { workspace: "ws", workspaceName: "W", name: "A1" } });
  // Made in W under its name in 甲; the token taken to the station over 甲's link.
  assert.deepEqual(made, [{ path: "/v1/workspaces/ws/enrollments", body: { name: "A1" } }]);
  assert.deepEqual(wire.asked.filter((a) => a.path === "/workspaces/join"), [{ station: "wa/a1", method: "POST", path: "/workspaces/join", body: { token: "tok-1" } }]);
  assert.deepEqual(v(values, 1).doing, []);

  // Its workspaces, its home first.
  subscribe(core, ui, 3, { topic: "memberships", station: "wa/a1" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 3), {
    manages: true,
    loading: false,
    canJoin: true,
    unavailable: "当前云端版本暂不支持查看完整的所属 workspace 与 owner 信息",
    workspaces: [
      { workspace: "wa", name: "甲", stationName: "A1", home: true, here: true, mode: "full", line: "主 workspace" },
      { workspace: "ws", name: "W", stationName: "A1", home: false, here: false, mode: "full", line: "加入的 workspace" },
    ],
    stationWorkspaces: [
      { workspace: "wa", name: "甲", stationName: "A1", home: true, here: true, mode: "full", line: "主 workspace" },
      { workspace: "ws", name: "W", stationName: "A1", home: false, here: false, mode: "full", line: "加入的 workspace" },
    ],
  });

  core.close();
});

test("a_station_that_cannot_join_says_why_in_words", async () => {
  const cases: [unknown, string][] = [
    // A station from before several workspaces: no such route.
    [[404, { error: "no route POST /workspaces/join" }], "此 station 尚不支持加入多个 workspace，请先更新"],
    // A cloud from before them: the station says so.
    [[409, { error: "still.fail cannot add a station to more than one workspace yet; nothing changed" }], "cloud 尚不支持一台 station 加入多个 workspace，未做任何更改"],
    [[409, { error: "still.fail answered 409: {\"error\":\"locked_workspace\"}" }], "此 station 所在的 workspace 已开启安全模式，只能加入同样开启安全模式的 workspace"],
    [[409, { error: "still.fail answered 409: {\"error\":\"rig_enrollment\"}" }], "此登记码仅适用于只执行任务的 station，请重试"],
    [[409, { error: "still.fail answered 409: {\"error\":\"station_enrollment\"}" }], "此登记码仅适用于完整 station，请重试"],
    [[429, { error: "still.fail answered 429: {\"error\":\"too_many_stations\"}" }], "此 workspace 的 station 数量已达上限（免费版 3 台，标准版 10 台）。请移除闲置的 station，或升级套餐"],
    [[429, { error: "still.fail answered 429: {\"error\":\"too_many_rigs\"}" }], "此 workspace 的只执行任务 station 数量已达上限（免费版 3 台，标准版 10 台）。请移除闲置的机器，或升级套餐"],
    [[409, { error: "something else" }], "无法加入：something else"],
  ];
  for (const [said, words] of cases) {
    const { host, core, wire } = await setUp();
    wire.table["wa/a1 POST /workspaces/join"] = said;
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "doing" });
    await host.settle();
    call(core, ui, 2, "station.join", { workspace: "ws", station: "wa/a1" });
    await host.settle();
    assert.equal(answerOf(host, values, 2).error.message, words);
    assert.deepEqual(v(values, 1).doing.map((d: J) => [d.call, d.params.workspace, d.params.station, d.stage, d.error]), [["station.join", "ws", "wa/a1", "failed", words]]);
    core.close();
  }
});

test("only_the_managers_of_a_workspace_a_station_is_in_see_its_workspaces", async () => {
  const { host, core, wire } = await setUp();
  wire.table["wc/c1 GET /workspaces"] = { workspaces: [{ workspace: "wc", workspaceName: "丙", name: "C1", home: true }], canJoin: false };
  wire.table["ws/x1 GET /workspaces"] = { workspaces: [{ workspace: "wa", workspaceName: "甲", name: "X1", home: true }, { workspace: "ws", workspaceName: "W", name: "X1", home: false }], canJoin: true };
  const ui = core.connect();
  const values = new Map<number, unknown>();
  // A member of 丙: not asked. x1 in W, which W joined (its home is 甲): W's admin manages it as 甲's do.
  subscribe(core, ui, 1, { topic: "memberships", station: "wc/c1" });
  subscribe(core, ui, 2, { topic: "memberships", station: "ws/x1" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 1), { manages: false, loading: false, canJoin: false, workspaces: [] });
  assert.equal((v(values, 2) as J).manages, true);
  assert.equal((v(values, 2) as J).workspaces.length, 2);
  assert.deepEqual(wire.asked.filter((a) => a.path === "/workspaces").map((a) => a.station), ["ws/x1"]);
  // A station from before several workspaces: in its home one alone, said so.
  wire.table["wa/a1 GET /workspaces"] = [404, { error: "no route GET /workspaces" }];
  subscribe(core, ui, 3, { topic: "memberships", station: "wa/a1" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 3), { manages: true, loading: false, canJoin: false, unavailable: "当前云端版本暂不支持查看完整的所属 workspace 与 owner 信息", workspaces: [], error: "此 station 尚不支持加入多个 workspace，请先更新" });
  core.close();
});

test("a_new_chat_runs_on_the_profiles_the_station_says_serve_this_workspace_on_its_home_station_too", async () => {
  // st is at home in W; its one profile a copy of another station's, which shares it in other workspaces only.
  const copy = {
    id: "cc", name: "a@x.com", runtime: "claude", runtimes: ["claude"], access: { kind: "subscription", key: "" }, home: "/h", homeExists: true, model: null,
    models: ["claude-opus-5-5"], env: [], usedBy: [], loginCommand: "", check: { state: "ok", detail: "", checkedAt: 1 }, quota: null, workspaces: [],
  };
  const blocked = async (profile: object) => {
    const { host, core } = await setUp({ answers: { ...base(), "GET /overview": { ...overview, profiles: [profile] } } });
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "newChat", scope: "ws" });
    await host.settle();
    apply(host, values);
    core.close();
    return v(values, 1).blocked ?? null;
  };
  assert.equal(await blocked({ ...copy, serves: false }), "shared", "an unavailable profile reports its workspace sharing scope");
  assert.equal(await blocked({ ...copy, serves: true }), null);
  assert.equal(await blocked({ ...copy, serves: true, enabled: false }), "disabled", "a disabled profile can be enabled again");
  assert.equal(await blocked({ ...copy, serves: false, enabled: false }), "profile", "one not shared here cannot be enabled here");
  // A station of before it says nothing: every profile of its own serves its home.
  assert.equal(await blocked(copy), null);
});

test("a_new_chat_on_a_joined_station_none_of_whose_profiles_is_open_here_says_where_to_turn_one_on", async () => {
  // st's home is 甲; W joined it, and none of its profiles is open to W (each serves other workspaces only).
  const profile = {
    id: "cc", name: "a@x.com", runtime: "claude", runtimes: ["claude"], access: { kind: "subscription", key: "" }, home: "/h", homeExists: true, model: null,
    models: ["claude-opus-5-5"], env: [], usedBy: [], loginCommand: "", check: { state: "ok", detail: "", checkedAt: 1 }, quota: null, workspaces: ["wz"],
  };
  const { host, core } = await setUp({ stJoined: true, answers: { ...base(), "GET /overview": { ...overview, profiles: [profile] } } });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "newChat", scope: "ws" });
  await host.settle();
  apply(host, values);
  const n = v(values, 1);
  assert.equal(n.station.id, "st");
  assert.equal(n.blocked, "shared");
  assert.equal(n.problem, "studio 属于 甲，其 Profile 尚未对此 workspace 开放：在 Profile 页开启「同时用于 W」");
  core.close();
});

test("joinable includes own rigs from non-manager workspaces, excludes rigs already here, enforces cross-ws safe mode, and respects target role", async () => {
  const RIG_OWN = "aa".repeat(32);
  const RIG_OTHER = "bb".repeat(32);
  const RIG_HERE = "cc".repeat(32);
  const s = await started(base(), 0, (host) => {
    const wire = new Wire(host);
    wire.up.add("wa/a1");
    wire.up.add("wc/c1");
    return wire;
  }, ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [
            { id: "ws", name: "W", role: "member" },
            { id: "wa", name: "甲", role: "owner" },
            { id: "wc", name: "丙", role: "member" },
            { id: "wb", name: "乙", role: "admin" },
            { id: "wv", name: "丁", role: "viewer" },
          ],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") return Effect.succeed(jsonResponse(200, { id: "ws", stations: [{ id: "st", name: "studio", online: true, last_seen: null }], rigs: [{ id: RIG_HERE, name: "AlreadyHere", owner: "s1" }] }));
      if (path === "/v1/workspaces/wa") return Effect.succeed(jsonResponse(200, { id: "wa", stations: [{ id: "a1", name: "A1", last_seen: null }], rigs: [{ id: RIG_HERE, name: "AlreadyHere", owner: "s1" }] }));
      if (path === "/v1/workspaces/wc") return Effect.succeed(jsonResponse(200, { id: "wc", stations: [{ id: "c1", name: "C1", last_seen: null }], rigs: [{ id: RIG_OWN, name: "BuildBox", owner: "s1" }, { id: RIG_OTHER, name: "Theirs", owner: "someone-else" }] }));
      if (path === "/v1/workspaces/wb") return Effect.succeed(jsonResponse(200, { id: "wb", locked: true, stations: [], rigs: [{ id: RIG_OWN, name: "BuildBox", owner: "s1" }] }));
      if (path === "/v1/workspaces/wv") return Effect.succeed(jsonResponse(200, { id: "wv", stations: [] }));
      return fetch(req);
    };
  });
  await s.host.time.pass(500);
  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "joinable", workspace: "ws" });
  subscribe(s.core, ui, 2, { topic: "joinable", workspace: "wv" });
  await s.host.settle();
  apply(s.host, values);
  // In W (role=member): offered is true, a1 has canFull=false, RIG_OWN is listed with rig=true and needsLock=true (because wb is locked!), RIG_HERE & RIG_OTHER excluded.
  const wsJoinable = v(values, 1) as J;
  assert.equal(wsJoinable.offered, true);
  assert.deepEqual(wsJoinable.items.map((x: J) => [x.station, x.rig, x.canFull, x.needsLock, x.line]), [
    ["wa/a1", false, false, false, "甲 · 在线"],
    [`wc/${RIG_OWN}`, true, false, true, "所属 workspace「乙」已开启安全模式，请先在当前 workspace 开启安全模式后再添加"],
  ]);
  // Viewer cannot add any station.
  assert.deepEqual(v(values, 2), { offered: false, loading: false, items: [] });
  s.core.close();
});

test("station.join supports mixed mode (full station joining as tasks-only) and rig.join (existing rig joining another workspace)", async () => {
  const RIG = "aa".repeat(32);
  let wire: Wire | null = null;
  const made: { path: string; body: J }[] = [];
  const s = await started(base(), 0, (host) => {
    wire = new Wire(host);
    wire.up.add("wa/a1");
    wire.up.add("wc/c1");
    return wire;
  }, ({ host }) => {
    host.appKeys = true;
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [
            { id: "ws", name: "W", role: "admin" },
            { id: "wa", name: "甲", role: "owner" },
            { id: "wc", name: "丙", role: "member" },
          ],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") return Effect.succeed(jsonResponse(200, { id: "ws", stations: [{ id: "st", name: "studio", online: true, last_seen: null }] }));
      if (path === "/v1/workspaces/wa") return Effect.succeed(jsonResponse(200, { id: "wa", stations: [{ id: "a1", name: "A1", last_seen: null }] }));
      if (path === "/v1/workspaces/wc") return Effect.succeed(jsonResponse(200, { id: "wc", stations: [{ id: "c1", name: "C1", last_seen: null }], rigs: [{ id: RIG, name: "BuildBox", owner: "s1" }] }));
      if (req.method === "POST" && path === "/v1/workspaces/ws/rigs/enrollments") {
        made.push({ path, body: JSON.parse(new TextDecoder().decode(req.body!)) });
        return Effect.succeed(jsonResponse(200, { token: `rig-tok-${made.length}`, expires_at: 1, install: "", command: "" }));
      }
      return fetch(req);
    };
  });
  // Stub personal lock as already approved on this device.
  const real = s.core.inner.adb.personal();
  const mine: Record<string, unknown> = {
    refresh: () => Effect.void,
    standing: () => "member",
    root: () => "11".repeat(32),
    signRig: (_sub: string, _kind: string, body: unknown) => Effect.succeed({ body, sig: { key: "ed25519:k", sig: "sig" } }),
    entries: () => [],
  };
  const personal = new Proxy(real, {
    get: (to, key) => (typeof key === "string" && key in mine ? mine[key] : typeof (to as J)[key] === "function" ? (to as J)[key].bind(to) : (to as J)[key]),
  });
  s.core.inner.adb.personal = () => personal;
  await s.host.time.pass(500);

  const MIXED = [
    { workspace: "wa", workspaceName: "甲", name: "A1", home: true, mode: "full" },
    { workspace: "ws", workspaceName: "W", name: "A1", home: false, mode: "tasks" },
  ];
  wire!.table["wa/a1 POST /workspaces/join"] = { joined: { workspace: "ws", workspaceName: "W", name: "A1", mode: "tasks" }, workspaces: MIXED, canJoin: true };
  wire!.table["wa/a1 GET /workspaces"] = { workspaces: MIXED, canJoin: true };
  wire!.table[`wc/c1 POST /rigs/${RIG}/join`] = { ok: true, workspace: "ws", workspace_name: "W", name: "BuildBox" };

  const ui = s.core.connect();
  const values = new Map<number, unknown>();

  // 1) Full station wa/a1 joins ws in tasks-only mode.
  call(s.core, ui, 1, "station.join", { workspace: "ws", station: "wa/a1", mode: "tasks" });
  await s.host.settle();
  const r1 = answerOf(s.host, values, 1);
  assert.deepEqual(r1.ok, { joined: { workspace: "ws", workspaceName: "W", name: "A1", mode: "tasks" } });
  assert.deepEqual(made[0], { path: "/v1/workspaces/ws/rigs/enrollments", body: { name: "A1" } });
  assert.deepEqual(wire!.asked.find((a) => a.path === "/workspaces/join"), {
    station: "wa/a1",
    method: "POST",
    path: "/workspaces/join",
    body: { token: "rig-tok-1", rig: true, person: "11".repeat(32) },
  });

  // Verify memberships topic renders mixed mode line.
  subscribe(s.core, ui, 2, { topic: "memberships", station: "wa/a1" });
  await s.host.settle();
  apply(s.host, values);
  assert.deepEqual((v(values, 2) as J).workspaces.map((w: J) => [w.workspace, w.mode, w.line]), [
    ["wa", "full", "主 workspace"],
    ["ws", "tasks", "加入的 workspace · 只执行任务"],
  ]);

  // 2) Existing rig wc/RIG joins ws (forced tasks-only even if mode: "full" is requested).
  call(s.core, ui, 3, "station.join", { workspace: "ws", station: `wc/${RIG}`, mode: "full" });
  await s.host.settle();
  const r3 = answerOf(s.host, values, 3);
  assert.deepEqual(r3.ok, { joined: { workspace: "ws", workspaceName: "W", name: "BuildBox" } });
  assert.deepEqual(made[1], { path: "/v1/workspaces/ws/rigs/enrollments", body: { name: "BuildBox" } });
  const rigJoinAsk = wire!.asked.find((a) => a.path === `/rigs/${RIG}/join`);
  assert.ok(rigJoinAsk !== undefined);
  assert.equal(rigJoinAsk!.station, "wc/c1");
  assert.equal(rigJoinAsk!.body.signed.body.ws, "ws");
  assert.equal(rigJoinAsk!.body.signed.body.rig, RIG);
  assert.equal(rigJoinAsk!.body.signed.body.token, "rig-tok-2");

  // 3) Invalid mode is rejected.
  call(s.core, ui, 4, "station.join", { workspace: "ws", station: "wa/a1", mode: "bogus" });
  await s.host.settle();
  const r4 = answerOf(s.host, values, 4);
  assert.ok("error" in r4);

  s.core.close();
});

test("memberships reads minimal cloud station_memberships with workspace owners for offline stations and rigs without mesh RPC", async () => {
  const RIG = "aa".repeat(32);
  let wire: Wire | null = null;
  const s = await started(base(), 0, (host) => {
    wire = new Wire(host);
    return wire;
  }, ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role: "owner" }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") {
        return Effect.succeed(jsonResponse(200, {
          id: "ws",
          members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
          stations: [{ id: "off1", name: "OfflineBox", last_seen: null }],
          rigs: [{ id: RIG, name: "RigBox", owner: "u1", owner_email: "alice@example.com", owner_name: "Alice" }],
          station_memberships: [
            {
              id: "off1",
              workspaces: [
                { workspace_name: "W", home: true, here: true, owners: [{ name: "Alice", email: "alice@example.com" }] },
                { workspace_name: "External Lab", workspace_emoji: "🧪", workspace_icon: "https://stillfail.test/v1/icons/deadbeef.png", home: false, owners: [{ name: "", email: "bob@example.com" }, { name: "Carol", email: "carol@example.com" }] },
              ],
            },
            {
              id: RIG,
              workspaces: [
                { workspace_name: "External Lab", home: true, owners: [{ name: "Bob", email: "bob@example.com" }] },
                { workspace_name: "W", home: false, here: true, owners: [{ name: "Alice", email: "alice@example.com" }] },
              ],
            },
          ],
        }));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);

  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "memberships", station: "ws/off1" });
  subscribe(s.core, ui, 2, { topic: "memberships", station: `ws/${RIG}` });
  await s.host.settle();
  apply(s.host, values);

  assert.deepEqual(wire!.asked.filter((a) => a.path === "/workspaces"), [], "cloud station_memberships requires zero mesh RPCs");
  assert.deepEqual(v(values, 1), {
    manages: true,
    loading: false,
    canJoin: true,
    workspaces: [
      {
        workspace: "ws",
        name: "W",
        stationName: "",
        home: true,
        here: true,
        mode: "full",
        line: "主 workspace",
        owners: [{ name: "Alice", email: "alice@example.com" }],
        ownersText: "Alice (alice@example.com)",
      },
      {
        workspace: "",
        name: "External Lab",
        stationName: "",
        home: false,
        here: false,
        line: "加入的 workspace",
        owners: [
          { name: "", email: "bob@example.com" },
          { name: "Carol", email: "carol@example.com" },
        ],
        ownersText: "bob@example.com, Carol (carol@example.com)",
      },
    ],
  });
  assert.deepEqual(v(values, 2), {
    manages: true,
    loading: false,
    canJoin: false,
    workspaces: [
      {
        workspace: "",
        name: "External Lab",
        stationName: "",
        home: true,
        here: false,
        line: "主 workspace",
        owners: [{ name: "Bob", email: "bob@example.com" }],
        ownersText: "Bob (bob@example.com)",
      },
      {
        workspace: "ws",
        name: "W",
        stationName: "",
        home: false,
        here: true,
        mode: "tasks",
        line: "加入的 workspace · 只执行任务",
        owners: [{ name: "Alice", email: "alice@example.com" }],
        ownersText: "Alice (alice@example.com)",
      },
    ],
  });

  s.core.close();
});

test("older cloud without station_memberships marks full membership unavailable, rejects station-invented owners, and never fabricates a rig home", async () => {
  const RIG = "bb".repeat(32);
  let wire: Wire | null = null;
  const s = await started(base(), 0, (host) => {
    wire = new Wire(host);
    wire.up.add("ws/st1");
    wire.table["ws/st1 GET /workspaces"] = {
      workspaces: [
        { workspace: "ws", workspaceName: "W", name: "Box", home: true, mode: "full", owners: [{ name: "Spoofed", email: "spoof@evil.test" }] },
      ],
      canJoin: true,
    };
    return wire;
  }, ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role: "owner" }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") {
        // Older cloud: no `station_memberships` field.
        return Effect.succeed(jsonResponse(200, {
          id: "ws",
          members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
          stations: [{ id: "st1", name: "Box", last_seen: null }],
          rigs: [{ id: RIG, name: "ForeignRig", owner: "u2", owner_email: "bob@example.com", owner_name: "Bob" }],
        }));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);

  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "memberships", station: "ws/st1" });
  subscribe(s.core, ui, 2, { topic: "memberships", station: `ws/${RIG}` });
  await s.host.settle();
  apply(s.host, values);

  const stView = v(values, 1) as J;
  assert.equal(stView.unavailable, "当前云端版本暂不支持查看完整的所属 workspace 与 owner 信息");
  assert.equal(stView.workspaces[0].owners, undefined, "station-reported owners are never trusted");
  assert.equal(stView.workspaces[0].ownersText, undefined, "station-reported ownersText is never synthesized");

  const rigView = v(values, 2) as J;
  assert.deepEqual(rigView, {
    manages: true,
    loading: false,
    canJoin: false,
    unavailable: "当前云端版本暂不支持查看完整的所属 workspace 与 owner 信息",
    workspaces: [],
  }, "older cloud rig never fabricates a one-row list with current workspace promoted to home");

  s.core.close();
});

test("online full station keeps stationWorkspaces with real peer IDs and modes while display workspaces stay minimal; cached old 404 yields canJoin false", async () => {
  let wire: Wire | null = null;
  const s = await started(base(), 0, (host) => {
    wire = new Wire(host);
    wire.up.add("ws/st1");
    wire.up.add("ws/old1");
    wire.table["ws/st1 GET /workspaces"] = {
      workspaces: [
        { workspace: "ws", workspaceName: "W", name: "Box", home: true, mode: "full" },
        { workspace: "peer-ws", workspaceName: "External Lab", name: "lab-box", home: false, mode: "full" },
        { workspace: "tasks-ws", workspaceName: "Tasks Lab", name: "tasks-box", home: false, mode: "tasks" },
      ],
      canJoin: true,
    };
    wire.table["ws/old1 GET /workspaces"] = [404, { error: "no route GET /workspaces" }];
    return wire;
  }, ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role: "owner" }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") {
        return Effect.succeed(jsonResponse(200, {
          id: "ws",
          name: "W",
          members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
          stations: [
            { id: "st1", name: "Box", last_seen: null },
            { id: "old1", name: "LegacyBox", last_seen: null },
            { id: "solo", name: "SoloBox", last_seen: null },
          ],
          station_memberships: [
            {
              id: "st1",
              workspaces: [
                { workspace_name: "W", home: true, here: true, owners: [{ name: "Alice", email: "alice@example.com" }] },
                { workspace_name: "External Lab", home: false, owners: [{ name: "Bob", email: "bob@example.com" }] },
                { workspace_name: "Tasks Lab", home: false, owners: [{ name: "Carol", email: "carol@example.com" }] },
              ],
            },
          ],
        }));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);

  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "memberships", station: "ws/st1" });
  subscribe(s.core, ui, 2, { topic: "memberships", station: "ws/old1" });
  subscribe(s.core, ui, 3, { topic: "memberships", station: "ws/solo" });
  await s.host.settle();
  apply(s.host, values);

  // Online full station: display `workspaces` is minimal cloud projection, while `stationWorkspaces` keeps real peer IDs and modes for the profile editor.
  const st1 = v(values, 1) as J;
  assert.equal(st1.canJoin, true);
  assert.deepEqual(st1.workspaces.map((w: J) => [w.workspace, w.name, w.mode ?? null, w.ownersText ?? null]), [
    ["ws", "W", "full", "Alice (alice@example.com)"],
    ["", "External Lab", null, "Bob (bob@example.com)"],
    ["", "Tasks Lab", null, "Carol (carol@example.com)"],
  ]);
  assert.deepEqual(st1.stationWorkspaces.map((w: J) => [w.workspace, w.name, w.mode, w.owners ?? null]), [
    ["ws", "W", "full", null],
    ["peer-ws", "External Lab", "full", null],
    ["tasks-ws", "Tasks Lab", "tasks", null],
  ]);

  // Station returning 404 for GET /workspaces caches `{ old: true }`: `canJoin` must be false even when cloud supplies `station_memberships`.
  const old1 = v(values, 2) as J;
  assert.equal(old1.canJoin, false, "cached {old: true} from 404 must not claim canJoin: true");
  assert.equal(old1.stationWorkspaces, undefined);

  // Single-workspace station omitted from compact `station_memberships`: synthesizes authoritative single-workspace display entry.
  const solo = v(values, 3) as J;
  assert.deepEqual(solo.workspaces, [
    {
      workspace: "ws",
      name: "W",
      stationName: "",
      home: true,
      here: true,
      mode: "full",
      line: "主 workspace",
      owners: [{ name: "Alice", email: "alice@example.com" }],
      ownersText: "Alice (alice@example.com)",
    },
  ]);

  s.core.close();
});

test("open memberships subscription refreshes stationWorkspaces on mode changes (held peer mode flip and no-diff cloud notification) without spurious reads", async () => {
  let wire: Wire | null = null;
  let peerIsFull = false;
  let extIsFull = false;
  let wsRev = 1;
  const s = await started(base(), 0, (host) => {
    wire = new Wire(host);
    wire.up.add("ws/st1");
    wire.table["ws/st1 GET /workspaces"] = {
      workspaces: [
        { workspace: "ws", workspaceName: "W", name: "Box", home: true, mode: "full" },
        { workspace: "peer", workspaceName: "Peer", name: "peer-box", home: false, mode: "tasks" },
        { workspace: "ext", workspaceName: "External", name: "ext-box", home: false, mode: "tasks" },
      ],
      canJoin: true,
    };
    return wire;
  }, ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [
            { id: "ws", name: "W", role: "owner" },
            { id: "peer", name: "Peer", role: "owner" },
          ],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") {
        return Effect.succeed(jsonResponse(200, {
          id: "ws",
          name: "W",
          rev: wsRev,
          members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
          stations: [{ id: "st1", name: "Box", last_seen: null }],
          station_memberships: [
            {
              id: "st1",
              workspaces: [
                { workspace_name: "W", home: true, here: true, owners: [{ name: "Alice", email: "alice@example.com" }] },
                { workspace_name: "Peer", home: false, owners: [{ name: "Alice", email: "alice@example.com" }] },
                { workspace_name: "External", home: false, owners: [{ name: "Bob", email: "bob@example.com" }] },
              ],
            },
          ],
        }));
      }
      if (path === "/v1/workspaces/peer") {
        return Effect.succeed(jsonResponse(200, {
          id: "peer",
          name: "Peer",
          rev: 1,
          members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
          stations: peerIsFull ? [{ id: "st1", name: "peer-box", last_seen: null, joined: true }] : [],
          rigs: peerIsFull ? [] : [{ id: "st1", name: "peer-box", owner: "u1", owner_email: "alice@example.com", owner_name: "Alice" }],
        }));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);

  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "memberships", station: "ws/st1" });
  await s.host.settle();
  apply(s.host, values);

  const countReads = () => wire!.asked.filter((a) => a.station === "ws/st1" && a.path === "/workspaces").length;
  assert.equal(countReads(), 1);
  assert.deepEqual((v(values, 1) as J).stationWorkspaces.map((w: J) => [w.workspace, w.mode]), [
    ["ws", "full"],
    ["peer", "tasks"],
    ["ext", "tasks"],
  ]);

  // 1) Unrelated workspace edit (member added in `ws`, rev 1 -> 2): must NOT re-read `GET /workspaces`.
  wsRev = 2;
  s.host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws", rev: [1, 2], put: { members: [{ sub: "u2", name: "Carol", email: "carol@example.com", role: "member" }] } }));
  await s.host.settle();
  apply(s.host, values);
  assert.equal(countReads(), 1, "unrelated workspace diff must not trigger GET /workspaces");

  // 2) Held peer workspace changes st1 from tasks-only to full (membership count stays 3): refreshes stationWorkspaces!
  peerIsFull = true;
  wire!.table["ws/st1 GET /workspaces"] = {
    workspaces: [
      { workspace: "ws", workspaceName: "W", name: "Box", home: true, mode: "full" },
      { workspace: "peer", workspaceName: "Peer", name: "peer-box", home: false, mode: "full" },
      { workspace: "ext", workspaceName: "External", name: "ext-box", home: false, mode: "tasks" },
    ],
    canJoin: true,
  };
  s.host.socketSend("/v1/events", JSON.stringify({
    type: "workspace",
    id: "peer",
    rev: [1, 2],
    put: { stations: [{ id: "st1", name: "peer-box", last_seen: null, joined: true }] },
    gone: { rigs: ["st1"] },
  }));
  await s.host.settle();
  apply(s.host, values);
  assert.equal(countReads(), 2, "held peer mode change refreshes GET /workspaces even when membership count is unchanged");
  assert.deepEqual((v(values, 1) as J).stationWorkspaces.map((w: J) => [w.workspace, w.mode]), [
    ["ws", "full"],
    ["peer", "full"],
    ["ext", "tasks"],
  ]);

  // 3) External peer workspace (viewer not a member) switches from tasks-only to full:
  //    cloud delivers urgent state to the station first, then notifies `ws` with a plain `{ type: "workspace", id: "ws" }`
  //    refresh hint (no `rev`, no `station_memberships`). Client reads fresh `GET /v1/workspaces/ws` AND refreshes `GET /workspaces`.
  let wsGetCount = 0;
  const prevFetch = s.host.fetch.bind(s.host);
  s.host.fetch = (req: HttpRequest) => {
    if (req.url.replace(ORIGIN, "") === "/v1/workspaces/ws") wsGetCount++;
    return prevFetch(req);
  };
  extIsFull = true;
  wsRev = 3;
  wire!.table["ws/st1 GET /workspaces"] = {
    workspaces: [
      { workspace: "ws", workspaceName: "W", name: "Box", home: true, mode: "full" },
      { workspace: "peer", workspaceName: "Peer", name: "peer-box", home: false, mode: "full" },
      { workspace: "ext", workspaceName: "External", name: "ext-box", home: false, mode: extIsFull ? "full" : "tasks" },
    ],
    canJoin: true,
  };
  s.host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await s.host.settle();
  apply(s.host, values);
  assert.equal(wsGetCount, 1, "plain workspace refresh hint triggers fresh GET /v1/workspaces/ws");
  assert.equal(countReads(), 3, "plain workspace refresh hint refreshes GET /workspaces after fresh workspace GET");
  assert.deepEqual((v(values, 1) as J).stationWorkspaces.map((w: J) => [w.workspace, w.mode]), [
    ["ws", "full"],
    ["peer", "full"],
    ["ext", "full"],
  ]);

  s.core.close();
});

test("full station converted to rig suppresses cached stationWorkspaces (peer IDs/modes) and canJoin until converted back", async () => {
  let wire: Wire | null = null;
  let isRig = false;
  let wsRev = 1;
  const s = await started(base(), 0, (host) => {
    wire = new Wire(host);
    wire.up.add("ws/st1");
    wire.table["ws/st1 GET /workspaces"] = {
      workspaces: [
        { workspace: "ws", workspaceName: "W", name: "Box", home: true, mode: "full" },
        { workspace: "peer-ws", workspaceName: "External Lab", name: "lab-box", home: false, mode: "full" },
      ],
      canJoin: true,
    };
    return wire;
  }, ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role: "owner" }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") {
        return Effect.succeed(jsonResponse(200, {
          id: "ws",
          name: "W",
          rev: wsRev,
          members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
          stations: isRig ? [] : [{ id: "st1", name: "Box", last_seen: null }],
          rigs: isRig ? [{ id: "st1", name: "Box", owner: "u1", owner_email: "alice@example.com", owner_name: "Alice" }] : [],
          station_memberships: [
            {
              id: "st1",
              workspaces: [
                { workspace_name: "W", home: !isRig, here: true, owners: [{ name: "Alice", email: "alice@example.com" }] },
                { workspace_name: "External Lab", home: isRig, owners: [{ name: "Bob", email: "bob@example.com" }] },
              ],
            },
          ],
        }));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);

  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "memberships", station: "ws/st1" });
  await s.host.settle();
  apply(s.host, values);

  const countReads = () => wire!.asked.filter((a) => a.station === "ws/st1" && a.path === "/workspaces").length;
  assert.equal(countReads(), 1);
  const fullView = v(values, 1) as J;
  assert.equal(fullView.canJoin, true);
  assert.deepEqual(fullView.stationWorkspaces.map((w: J) => [w.workspace, w.mode]), [
    ["ws", "full"],
    ["peer-ws", "full"],
  ]);

  // Convert full station to rig-only in `ws`: cloud pushes a plain `{ type: "workspace", id: "ws" }` refresh hint
  // (never carrying `station_memberships`), client performs a fresh GET, and cached `held` must NOT keep old peer IDs,
  // modes, or `canJoin: true`, nor dial `GET /workspaces` once the fresh GET shows rig-only.
  isRig = true;
  wsRev = 2;
  s.host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await s.host.settle();
  apply(s.host, values);

  const rigView = v(values, 1) as J;
  assert.equal(rigView.manages, true);
  assert.equal(rigView.canJoin, false, "rig-only station must suppress cached canJoin: true");
  assert.equal(rigView.stationWorkspaces, undefined, "rig-only station must suppress cached stationWorkspaces (old peer IDs/modes)");
  assert.deepEqual(rigView.workspaces.map((w: J) => [w.workspace, w.name, w.home, w.mode ?? null]), [
    ["", "External Lab", true, null],
    ["ws", "W", false, "tasks"],
  ]);
  assert.equal(countReads(), 1, "must not dial GET /workspaces while station is rig-only");

  // Convert back to full: plain refresh hint -> fresh GET -> refreshes stationWorkspaces from station.
  isRig = false;
  wsRev = 3;
  wire!.table["ws/st1 GET /workspaces"] = {
    workspaces: [
      { workspace: "peer-ws", workspaceName: "External Lab", name: "lab-box", home: true, mode: "full" },
      { workspace: "ws", workspaceName: "W", name: "Box", home: false, mode: "full" },
    ],
    canJoin: true,
  };
  s.host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await s.host.settle();
  apply(s.host, values);

  const restoredView = v(values, 1) as J;
  assert.ok(countReads() >= 2, "converting rig back to full refreshes GET /workspaces");
  assert.equal(restoredView.canJoin, true);
  assert.deepEqual(restoredView.stationWorkspaces.map((w: J) => [w.workspace, w.home, w.mode]), [
    ["peer-ws", true, "full"],
    ["ws", false, "full"],
  ]);

  s.core.close();
});

test("mutation response omitting station_memberships preserves manager cache; demotion GET clears memory and SQLite", async () => {
  let role: "owner" | "member" = "owner";
  let wsRev = 1;
  const s = await started(base(), 0, (host) => new Wire(host), ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") {
        return Effect.succeed(jsonResponse(200, {
          id: "ws",
          name: "W",
          rev: wsRev,
          role,
          members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role }],
          stations: [{ id: "st1", name: "Box", last_seen: null }],
          ...(role === "owner"
            ? {
                station_memberships: [
                  {
                    id: "st1",
                    workspaces: [
                      { workspace_name: "W", home: true, here: true, owners: [{ name: "Alice", email: "alice@example.com" }] },
                      { workspace_name: "External Lab", home: false, owners: [{ name: "Bob", email: "bob@example.com" }] },
                    ],
                  },
                ],
              }
            : {}),
        }));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);

  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "memberships", station: "ws/st1" });
  await s.host.settle();
  apply(s.host, values);

  assert.equal((v(values, 1) as J).workspaces.length, 2);
  assert.equal((v(values, 1) as J).workspaces[1].ownersText, "Bob (bob@example.com)");

  // Mutation response omits `station_memberships`: must preserve cached memberships for a manager (never treat as older cloud).
  const ownerSub = s.core.inner.workspaces.owner("ws")!;
  await Effect.runPromise(
    s.core.inner.cloudSync.afterWrite(ownerSub, "PATCH", "/v1/workspaces/ws/stations/st1", {
      id: "ws",
      name: "W",
      rev: 2,
      role: "owner",
      members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
      stations: [{ id: "st1", name: "Box Renamed", last_seen: null }],
    }),
  );
  await s.host.settle();
  apply(s.host, values);
  const afterMut = v(values, 1) as J;
  assert.equal(afterMut.unavailable, undefined, "mutation response omitting station_memberships must not degrade to unavailable");
  assert.equal(afterMut.workspaces.length, 2);
  assert.equal(afterMut.workspaces[1].ownersText, "Bob (bob@example.com)");
  assert.ok(Array.isArray(s.core.inner.data.workspaceMemberships("ws")));

  // Demotion to ordinary member: fresh GET omits `station_memberships` and must clear both cache and SQLite.
  role = "member";
  wsRev = 3;
  s.host.socketSend("/v1/events", JSON.stringify({ type: "workspaces" }));
  s.host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await s.host.settle();
  apply(s.host, values);
  assert.equal((v(values, 1) as J).manages, false);
  assert.equal(s.core.inner.data.workspaceMemberships("ws"), undefined, "demotion GET must clear cached station_memberships");
  const heldAfterDemote = s.core.inner.data.held({ topic: "workspace", workspace: "ws" }) as J;
  assert.equal(heldAfterDemote.station_memberships, undefined);

  s.core.close();
});

test("late revision-N GET response is rejected and cannot restore former peer owners after revision-N+1 unshare in memory or SQLite", async () => {
  let getMode: "rev1-shared" | "rev2-unshared" | "rev1-held" = "rev1-shared";
  let heldGate: Deferred.Deferred<void> | null = null;
  let heldStarted: Deferred.Deferred<void> | null = null;
  const rev1Payload = {
    id: "ws",
    name: "W",
    rev: 1,
    role: "owner",
    members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
    stations: [{ id: "st1", name: "Box", last_seen: null }],
    station_memberships: [
      {
        id: "st1",
        workspaces: [
          { workspace_name: "W", home: true, here: true, owners: [{ name: "Alice", email: "alice@example.com" }] },
          { workspace_name: "External Lab", home: false, owners: [{ name: "Bob", email: "bob@example.com" }] },
        ],
      },
    ],
  };
  const rev2Payload = {
    id: "ws",
    name: "W",
    rev: 2,
    role: "owner",
    members: [{ sub: "u1", name: "Alice", email: "alice@example.com", role: "owner" }],
    stations: [{ id: "st1", name: "Box", last_seen: null }],
    station_memberships: [],
  };

  const s = await started(base(), 0, (host) => new Wire(host), ({ host }) => {
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role: "owner" }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") {
        if (getMode === "rev1-held") {
          const gate = heldGate!;
          const startedDef = heldStarted!;
          return Effect.gen(function* () {
            Deferred.doneUnsafe(startedDef, Effect.succeed(undefined));
            yield* Deferred.await(gate);
            return jsonResponse(200, rev1Payload);
          });
        }
        return Effect.succeed(jsonResponse(200, getMode === "rev1-shared" ? rev1Payload : rev2Payload));
      }
      return fetch(req);
    };
  });
  await s.host.time.pass(500);

  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  subscribe(s.core, ui, 1, { topic: "memberships", station: "ws/st1" });
  await s.host.settle();
  apply(s.host, values);

  // Initial state at rev 1 shows External Lab and Bob.
  assert.equal((v(values, 1) as J).workspaces.length, 2);
  assert.equal((v(values, 1) as J).workspaces[1].ownersText, "Bob (bob@example.com)");

  // Unshare occurs on cloud (rev 2, station_memberships: []): plain refresh hint fetches rev 2.
  getMode = "rev2-unshared";
  s.host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await s.host.settle();
  apply(s.host, values);
  assert.deepEqual((v(values, 1) as J).workspaces.map((w: J) => w.name), ["W"]);
  assert.deepEqual(s.core.inner.data.workspaceMemberships("ws"), []);
  assert.equal((s.core.inner.data.held({ topic: "workspace", workspace: "ws" }) as J).rev, 2);

  // Now a late/stale revision-1 GET response arrives (carrying Bob's former peer ownership).
  getMode = "rev1-held";
  heldGate = Deferred.makeUnsafe<void>();
  heldStarted = Deferred.makeUnsafe<void>();
  s.core.inner.cloudSync.refreshWorkspace("ws");
  await s.host.settle();
  assert.equal(Deferred.isDoneUnsafe(heldStarted), true, "stale rev-1 GET started");
  Deferred.doneUnsafe(heldGate, Effect.succeed(undefined));
  await s.host.settle();
  apply(s.host, values);

  // Memory cache, memberships topic, AND SQLite MUST stay at rev 2 with empty station_memberships (Bob never restored).
  const heldAfter = s.core.inner.data.held({ topic: "workspace", workspace: "ws" }) as J;
  assert.equal(heldAfter.rev, 2, "stale rev-1 GET must not regress held rev from 2 to 1");
  assert.deepEqual(heldAfter.station_memberships, [], "stale rev-1 GET must not restore former peer owners in cache");
  assert.deepEqual(s.core.inner.data.workspaceMemberships("ws"), []);
  assert.deepEqual((v(values, 1) as J).workspaces.map((w: J) => w.name), ["W"]);
  assert.equal(JSON.stringify(v(values, 1)).includes("bob@example.com"), false);
  // Confirm persisted SQLite rows directly.
  const db = s.core.inner.data.db(s.core.inner.workspaces.owner("ws")!)!;
  const wsRow = db.workspace("ws") as J;
  assert.equal(wsRow.rev, 2, "SQLite workspace row must keep rev 2");
  assert.deepEqual(db.workspaceMemberships("ws"), [], "SQLite workspace_pref must not restore former peer owners");

  s.core.close();
});
