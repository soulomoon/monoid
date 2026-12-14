// What of a station moves to another (the `stationMove` topic, move.ts; the station's move/routes.ts): read as its page
// shows it and again as its station tells `move`, shaped to what the page draws (a module's items only for the module
// open, each row's state and why in words, the stations it may go to); `move.start` and `move.back` answered at once,
// what they do shown through the topic, a refusal in its words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Queue } from "effect";
import type { HttpRequest } from "../src/host.ts";
import { BRIEF_MAX_MS } from "../src/station/link.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { flush, jsonResponse, type FakeHost } from "../src/testing.ts";
import { apply as applyOps } from "../src/delta.ts";
import { Core } from "../src/core.ts";
import { moveWhy } from "../src/move.ts";
import { call, subscribe } from "./helpers.ts";
import { chatsOf as chatAnswers, overview, started, stationLater, stationReplies, status } from "./station-fixture.ts";
import { CoreError } from "../src/error.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// Which station a request is for, as the wire says it (all answer at the same origin here).
const AT = "x-test-station";
const S = "ws/st";
const GB = 1024 ** 3;

const item = (id: string, label: string, state: string, more: Record<string, unknown> = {}) => ({ id, label, state, needs: [], ...more });
/// What a station's GET /move says: accounts (one there), chats (four, in each state), jobs (none).
const moved = (over: Record<string, unknown> = {}): J => ({
  ws: "ws", to: "st2",
  modules: [
    { id: "accounts", needs: [], done: 1, total: 2, items: [item("p-work", "Claude 工作", "there"), item("p-me", "本机登录", "here", { cannot: "这台机器自己的登录不迁：在那台上登录" })], more: null },
    {
      id: "chats", needs: ["accounts", "connects"], done: 1, total: 5,
      items: [
        item("k1", "修复登录", "moving", { progress: { done: 12 * 1024 ** 2, total: 40 * 1024 ** 2, unit: "bytes" } }),
        item("k2", "发版", "stopped", { waitsFor: "accounts p-work" }),
        item("k3", "整理文档", "failed", { error: "盘满了：在 mini 上腾出 2 GB 再试" }),
        item("k4", "周报", "there"),
        item("k5", "草稿", "here"),
      ],
      more: null,
    },
    { id: "jobs", needs: ["chats"], done: 0, total: 0, items: [], more: null },
  ],
  moving: { module: "chats", id: "k1", label: "修复登录", progress: { done: 12 * 1024 ** 2, total: 40 * 1024 ** 2, unit: "bytes" } },
  stopped: [{ item: "chats k2", waitsFor: "accounts p-work" }],
  last: { at: 1, by: "a@x.com", done: ["accounts p-work"], refused: [{ item: "chats k5", why: "它要的连接还没迁过去：先迁连接" }], stopped: [], resumed: [], failed: null },
  ...over,
});

/// A core reaching `ws/st` (studio, the one moved from), `ws/st2` (mini, offering moving) and `ws/st3` (lab, which
/// does not); each answers `answer(station, key, body)` for /move, and its overview as given.
async function rig(answer: (station: string, key: string, body: J) => unknown, role = "owner") {
  const asked: { station: string; key: string; body: J }[] = [];
  const reads: string[] = [];
  const wire = (host: FakeHost) => {
    const inner = new HostWire(host);
    return { request: (station: StationAddr, head: RequestHead, body: Uint8Array) => inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body) } as StationWire;
  };
  const s = await started(undefined, 0, wire, (x) => {
    x.cloud.role = role;
    x.cloud.also = { stations: [{ id: "st", name: "studio", online: true, last_seen: null }, { id: "st2", name: "mini", online: true, last_seen: null }, { id: "st3", name: "lab", online: true, last_seen: null }] };
    stationReplies(x.host, (req: HttpRequest) => {
      const station = req.headers.find(([k]) => k === AT)?.[1] ?? "st";
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      if (path === "/overview") return { ...overview, move: { offered: station !== "st3" }, disk: { freeBytes: (station === "st2" ? 120 : 30) * GB, totalBytes: 500 * GB } };
      if (!/^\/move(\/|\?|$)/.test(path)) return undefined;
      const key = `${req.method} ${path}`;
      const body = req.body && req.body.length ? JSON.parse(new TextDecoder().decode(req.body)) : null;
      if (req.method === "GET") reads.push(`${station} ${path}`);
      else asked.push({ station, key, body });
      return answer(station, key, body);
    });
  });
  const ui = s.core.connect();
  const values = new Map<number, J>();
  const done = new Map<number, J>();
  const take = () => {
    for (const [, m] of s.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      if ("value" in msg) values.set(msg.id as number, msg.value);
      else if ("delta" in msg) values.set(msg.id as number, applyOps(values.get(msg.id as number), msg.delta as never));
      else if ("ok" in msg || "error" in msg) done.set(msg.id as number, msg);
    }
  };
  let n = 100;
  const ask = async (name: string, params: Record<string, unknown>) => {
    const id = ++n;
    call(s.core, ui, id, name, params);
    await s.host.time.passUntil(2000, () => (take(), done.has(id)));
    await s.host.time.pass(100);
    take();
    return done.get(id);
  };
  const show = async (id: number, topic: Record<string, unknown>) => {
    subscribe(s.core, ui, id, { topic: "stationMove", station: S, ...topic } as never);
    await s.host.time.pass(500);
    take();
    return values.get(id);
  };
  return { ...s, ui, asked, reads, ask, show, view: (id: number) => (take(), values.get(id)) };
}

test("the page's value is what the station's GET /move says, a module's items only for the module open, each row in words", async () => {
  let said = moved();
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  assert.equal(r.reads.length, 0, "not read until a page shows it");
  const v = await r.show(1, { to: "st2", module: "chats" });
  assert.deepEqual(r.reads, ["st /move?to=st2&module=chats&limit=50"]);
  // (the other stations, each with its room, those it may go to first; lab offers none: why, and what makes it one)
  assert.deepEqual(v.targets, [
    { station: "st2", name: "mini", free: "空闲 120 GB", why: "" },
    { station: "st3", name: "lab", free: "空闲 30 GB", why: "正式版：在它的「软件与更新」里打开「测试版」后可选" },
  ]);
  assert.equal(v.toName, "mini");
  assert.equal(v.canMove, true);
  assert.equal(v.moving.line, "聊天 · 修复登录 · 12 MB / 40 MB");
  assert.equal(v.active, true);
  // (the modules that have items in the station's order, their needs, done of total; jobs, empty, not shown; while
  // a turn runs no action anywhere, the station answering any a 409: 停止 is the action then)
  assert.deepEqual(v.modules.map((m: J) => [m.id, m.needs, m.count, m.action, m.opens, m.items.length]), [
    ["accounts", [], "1 / 2", "", false, 0],
    ["chats", ["accounts", "connects"], "1 / 5", "", true, 5],
  ]);
  assert.equal(v.nothing, "");
  // (each row: where it stands at its end, why under it)
  assert.deepEqual(v.modules[1].items.map((x: J) => [x.label, x.state, x.stateText, x.note, x.progress?.text ?? null, x.action]), [
    ["修复登录", "moving", "迁移中", "", "12 MB / 40 MB", ""],
    ["发版", "stopped", "已停 · 等「Claude 工作」", "", null, ""],
    ["整理文档", "failed", "失败", "盘满了：在 mini 上腾出 2 GB 再试", null, ""],
    ["周报", "there", "已迁移", "", null, ""],
    ["草稿", "here", "", "它要的连接还没迁过去：先迁连接", null, ""],
  ]);
  assert.equal(v.allMove ?? null, null, "a turn runs: no 全部迁移");
  assert.equal(v.allBack ?? null, null, "a turn runs: no 全部迁回");
  // (its station's page's one row: where, done of total of all of it, what stands out the worst first)
  assert.deepEqual([v.title, v.count, v.note], ["迁移到 mini", "2 / 7", "1 项失败 · 1 项已停 · 迁移中 · 聊天「修复登录」"]);
  assert.equal(v.allThere, false);

  // The turn ended: each row's action back at its end (迁移 here, 迁回 there, 重试 failed; none stopped or where it
  // cannot move), each module's, 全部迁移 with how many cannot move on its line, 全部迁回.
  said = moved({ moving: null, modules: moved().modules.map((m: J) => (m.id === "chats" ? { ...m, items: m.items.map((x: J) => (x.id === "k1" ? item("k1", "修复登录", "here") : x)) } : m)) });
  r.pushOn([AT, "st"], "move", { changed: true });
  await r.host.time.pass(500);
  const idle = r.view(1);
  assert.deepEqual(idle.modules.map((m: J) => m.action), ["move", "move"]);
  assert.deepEqual(idle.modules[1].items.map((x: J) => [x.label, x.action]), [["修复登录", "move"], ["发版", ""], ["整理文档", "retry"], ["周报", "back"], ["草稿", "move"]]);
  assert.deepEqual([idle.allMove.n, idle.allMove.title, idle.allMove.text], [5, "全部迁移到 mini", "5 项 · 1 项无法迁移"]);
  assert.deepEqual([idle.allBack.n, idle.allBack.title], [2, "从 mini 全部迁回"]);

  // Another module open: its items alone, what cannot move said so.
  const a = await r.show(2, { to: "st2", module: "accounts" });
  assert.deepEqual(a.modules[0].items.map((x: J) => [x.label, x.state, x.stateText, x.note, x.action]), [
    ["Claude 工作", "there", "已迁移", "", "back"],
    ["本机登录", "cannot", "无法迁移", "这台机器自己的登录不迁：在那台上登录", ""],
  ]);
  assert.equal(a.modules[1].items.length, 0);

  // Every module empty: none shown, the card's one line.
  said = moved({ modules: [{ id: "jobs", needs: [], done: 0, total: 0, items: [], more: null }], moving: null, stopped: [], last: null });
  const none = await r.show(5, { to: "st2", module: "jobs" });
  assert.deepEqual([none.modules, none.nothing, none.allMove ?? null], [[], "没有要迁移的", null]);

  // A module all of which is there offers moving it back; the station's page, no target, says only whether it shows.
  said = moved({ modules: [{ id: "accounts", needs: [], done: 2, total: 2, items: [], more: null }], moving: null, stopped: [], last: null });
  const back = await r.show(3, { to: "st2" });
  assert.equal(back.modules[0].action, "back");
  const page = await r.show(4, {});
  assert.equal(page.active, false, "something of it there alone: no 迁移 on its page");
  assert.equal(page.title, "迁移", "no move said where it went");
  assert.equal(page.allMove ?? null, null, "no target: nothing offered");
  said = moved({ modules: [{ id: "accounts", needs: [], done: 0, total: 2, items: [item("p", "x", "here")], more: null }], moving: null, stopped: [], last: null });
  r.pushOn([AT, "st"], "move", { changed: true });
  await r.host.time.pass(500);
  assert.equal(r.view(4).active, false, "all of it here: no 迁移 on its page");
  r.core.close();
});

test("a chat at a third station says where it is, a stopped one where what it waits for is", async () => {
  // (the station names them: `at` of one on another station than the two this page is between, `waitsAt` of what a
  // stopped one waits for)
  const said = moved({
    moving: null,
    modules: [
      { id: "accounts", needs: [], done: 1, total: 1, items: [item("p-kimi", "Kimi Code", "there")], more: null },
      {
        id: "chats", needs: ["accounts"], done: 1, total: 3,
        items: [
          item("k1", "周报", "there", { at: "lab" }),
          item("k2", "发版", "stopped", { waitsFor: "accounts p-kimi", waitsAt: "mini" }),
          item("k3", "草稿", "stopped", { waitsFor: "accounts p-kimi" }),
        ],
        more: null,
      },
    ],
    stopped: [], last: null,
  });
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  const v = await r.show(1, { to: "st2", module: "chats" });
  assert.deepEqual(v.modules[1].items.map((x: J) => [x.label, x.state, x.stateText]), [
    ["周报", "there", "在「lab」"],
    ["发版", "stopped", "已停，等「Kimi Code」（在「mini」）"],
    ["草稿", "stopped", "已停 · 等「Kimi Code」"],
  ]);
  r.core.close();
});

test("a chat moving says what it waits for: its turn's end, or the station it comes from", async () => {
  const said = moved({
    moving: null,
    modules: [
      {
        id: "chats", needs: [], done: 0, total: 3,
        items: [
          item("k1", "修复登录", "moving", { waits: "turn" }),
          item("k2", "发版", "moving", { waits: "station", from: "mini", waitsAt: "mini" }),
          item("k3", "草稿", "moving"),
        ],
        more: null,
      },
    ],
    stopped: [], last: null,
  });
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  const v = await r.show(1, { to: "st2", module: "chats" });
  assert.deepEqual(v.modules[0].items.map((x: J) => [x.label, x.state, x.stateText]), [
    ["修复登录", "moving", "正在等这一轮对话结束"],
    ["发版", "moving", "正在从「mini」迁来，等「mini」应答"],
    ["草稿", "moving", "迁移中"],
  ]);
  r.core.close();
});

test("a stopped chat offers 迁移 where what it waits for is, its note the other way; one whose need is on a third station says where to go", async () => {
  const said = moved({
    moving: null,
    modules: [
      { id: "accounts", needs: [], done: 1, total: 1, items: [item("p-kimi", "Kimi Code", "there")], more: null },
      {
        id: "chats", needs: ["accounts"], done: 0, total: 3,
        items: [
          item("k1", "发版", "stopped", { waitsFor: "accounts p-kimi", waitsAt: "mini" }),
          item("k2", "周报", "stopped", { waitsFor: "accounts p-kimi", waitsAt: "lab" }),
          item("k3", "草稿", "stopped", { waitsFor: "accounts p-kimi" }),
        ],
        more: null,
      },
    ],
    stopped: [], last: null,
  });
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  // (the page toward mini: Kimi Code is there)
  const v = await r.show(1, { to: "st2", module: "chats" });
  assert.equal(v.toName, "mini");
  assert.deepEqual(v.modules[1].items.map((x: J) => [x.label, x.action, x.note]), [
    ["发版", "move", "把「Kimi Code」迁回这里：在账号那一行"],
    ["周报", "", "在「lab」的迁移页上迁回「Kimi Code」，或把这个对话迁到「lab」"],
    ["草稿", "", ""],
  ]);
  r.core.close();
});

test("a login here that the other station borrows says so, and can still be moved", async () => {
  const said = moved({
    moving: null,
    modules: [
      { id: "accounts", needs: [], done: 0, total: 2, items: [item("p-work", "Claude 工作", "here", { lentTo: "mini" }), item("p-me", "本机登录", "here")], more: null },
    ],
    stopped: [], last: null,
  });
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  const v = await r.show(1, { to: "st2", module: "accounts" });
  assert.deepEqual(v.modules[0].items.map((x: J) => [x.label, x.state, x.stateText, x.action]), [
    ["Claude 工作", "here", "在这里，「mini」可借用", "move"],
    ["本机登录", "here", "", "move"],
  ]);
  r.core.close();
});

test("its station's page shows 迁移 while a move runs, something is stopped waiting or a module's last turn failed, each with its words; something of it there alone shows none", async () => {
  // (no module open, no station named: the station's page's own read)
  const elsewhere = { modules: [{ id: "accounts", needs: [], done: 2, total: 2, items: [], more: null }, { id: "chats", needs: [], done: 1, total: 5, items: [], more: null }] };
  let said = moved({ ...elsewhere, moving: null, stopped: [], last: null });
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  const shown = async (over: Record<string, unknown>) => {
    said = moved({ ...elsewhere, ...over });
    r.pushOn([AT, "st"], "move", { changed: true });
    await r.host.time.pass(500);
    const v = r.view(1);
    return [v.active, v.title, v.count, v.note];
  };
  const first = await r.show(1, {});
  assert.deepEqual([first.active, first.count], [false, "3 / 7"], "three of seven there, nothing else: no 迁移");
  assert.deepEqual(await shown({ stopped: [], last: null }), [true, "迁移", "3 / 7", "迁移中 · 聊天「修复登录」"]);
  assert.deepEqual(await shown({ moving: null, last: null }), [true, "迁移", "3 / 7", "1 项已停"]);
  const failed = { at: 2, by: "a@x.com", done: [], refused: [], stopped: [], resumed: [], failed: { item: "chats k3", error: "盘满了：在 mini 上腾出 2 GB 再试" } };
  assert.deepEqual(await shown({ moving: null, stopped: [], last: failed }), [true, "迁移", "3 / 7", "1 项失败"]);
  assert.deepEqual(await shown({ moving: null, stopped: [], last: null }), [false, "迁移", "3 / 7", ""], "back to there alone: none again");
  r.core.close();
});

test("the modules in the page's order whatever order the station answers them in: what the chats need, the station's settings, the chats, their jobs; one not known last", async () => {
  // (as a station answers them, move/station.ts `modules`: accounts, chats, jobs, connects, repos, vault, settings; and
  // one this core does not know)
  const one = (id: string, needs: string[] = []) => ({ id, needs, done: 0, total: 1, items: [], more: null });
  const said = moved({
    modules: [one("accounts"), one("chats", ["accounts", "connects", "repos", "vault"]), one("later"), one("jobs", ["chats"]), one("connects"), one("repos"), one("vault"), one("settings")],
    moving: null, stopped: [], last: null,
  });
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  const v = await r.show(1, { to: "st2" });
  assert.deepEqual(v.modules.map((m: J) => m.id), ["accounts", "connects", "repos", "vault", "settings", "chats", "jobs", "later"]);
  r.core.close();
});

test("told `move` changed, what is shown is read again and changes by its rows", async () => {
  let said = moved();
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  await r.show(1, { to: "st2", module: "chats" });
  const before = r.reads.length;
  said = moved({
    modules: moved().modules.map((m: J) => (m.id === "chats" ? { ...m, done: 2, items: m.items.map((x: J) => (x.id === "k1" ? item("k1", "修复登录", "there") : x)) } : m)),
    moving: null,
  });
  r.pushOn([AT, "st"], "move", { changed: true });
  await r.host.time.pass(500);
  assert.equal(r.reads.length, before + 1, "read once again");
  const v = r.view(1);
  assert.equal(v.moving ?? null, null);
  assert.deepEqual([v.modules[1].count, v.modules[1].items[0].stateText, v.modules[1].items[0].action], ["2 / 5", "已迁移", "back"]);
  r.core.close();
});

test("told `move` changed, only the pages shown are read again; one let go of is read as it is shown again", async () => {
  let said = moved();
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? said : undefined));
  await r.show(1, { to: "st2", module: "chats" });
  // (another size of the same page, shown and let go of: kept a while by the store, not shown)
  await r.show(2, { to: "st2", module: "chats", limit: 7 });
  r.core.receive(r.ui, { kind: "unsubscribe", id: 2, unsubscribe: true } as never);
  await r.host.time.pass(500);
  const before = r.reads.length;
  said = moved({ moving: null });
  r.pushOn([AT, "st"], "move", { changed: true });
  await r.host.time.pass(500);
  assert.deepEqual(r.reads.slice(before), ["st /move?to=st2&module=chats&limit=50"], "the page shown alone");
  // Shown again while still kept: read then, not left as it was.
  const again = r.reads.length;
  await r.show(3, { to: "st2", module: "chats", limit: 7 });
  assert.deepEqual(r.reads.slice(again), ["st /move?to=st2&module=chats&limit=7"], "read as it is shown again");
  r.core.close();
});

test("a module's items a page after another, as far as the page asked", async () => {
  const many = Array.from({ length: 120 }, (_, i) => item(`k${i}`, `聊天 ${i}`, "here"));
  const r = await rig((_station, key) => {
    if (!key.startsWith("GET /move")) return undefined;
    const q = new URLSearchParams(key.slice(key.indexOf("?") + 1));
    const after = q.get("after");
    const from = after === null ? 0 : many.findIndex((x) => x.id === after) + 1;
    const page = many.slice(from, from + Number(q.get("limit") ?? 50));
    return moved({ modules: [{ id: "chats", needs: [], done: 0, total: 120, items: page, more: from + page.length < many.length ? page.at(-1)!.id : null }], moving: null, stopped: [], last: null });
  });
  const v = await r.show(1, { to: "st2", module: "chats", limit: 100 });
  assert.deepEqual(r.reads, ["st /move?to=st2&module=chats&limit=50", "st /move?to=st2&module=chats&limit=50&after=k49"]);
  assert.equal(v.modules[0].items.length, 100);
  assert.equal(v.modules[0].more, true);
  const all = await r.show(2, { to: "st2", module: "chats", limit: 200 });
  assert.equal(all.modules[0].items.length, 120);
  assert.equal(all.modules[0].more, false);
  r.core.close();
});

test("move and move back go to the station at once, what they did read again; a refusal is said in its words", async () => {
  let said = moved();
  const r = await rig((_station, key) => {
    if (key.startsWith("GET /move")) return said;
    if (key === "POST /move" || key === "POST /move/back") return { started: true };
    return undefined;
  });
  await r.show(1, { to: "st2", module: "chats" });
  const before = r.reads.length;
  said = moved({ moving: { module: "chats", id: "k5", label: "草稿", progress: null } });
  const ok = await r.ask("move.start", { station: S, to: "st2", module: "chats", item: "k5", withNeeds: true });
  assert.ok("ok" in ok, JSON.stringify(ok));
  assert.deepEqual(r.asked.at(-1), { station: "st", key: "POST /move", body: { to: "st2", module: "chats", item: "k5", withNeeds: true } });
  assert.ok(r.reads.length > before, "what it does read again");
  assert.equal(r.view(1).moving.line, "聊天 · 草稿");
  await r.ask("move.back", { station: S, from: "st2", module: "accounts" });
  assert.deepEqual(r.asked.at(-1), { station: "st", key: "POST /move/back", body: { from: "st2", module: "accounts" } });
  await r.ask("move.start", { station: S, to: "st2", all: true });
  assert.deepEqual(r.asked.at(-1)?.body, { to: "st2", all: true });
  r.core.close();

  // Refused (moving switched off there): the call says why, as the station says it.
  const off = await rig((_station, key) => {
    if (key.startsWith("GET /move")) return moved();
    if (key === "POST /move") return status(409, { error: "这台 station 还没开放在 station 之间迁移聊天：没有迁移任何内容。" });
    return undefined;
  });
  const refused = await off.ask("move.start", { station: S, to: "st2", module: "chats", item: "k5" });
  assert.equal(refused.error?.message, "这台 station 还没开放在 station 之间迁移聊天：没有迁移任何内容。");
  off.core.close();
});

test("one who is not an owner or admin is offered no action", async () => {
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? moved({ moving: null }) : undefined), "member");
  const v = await r.show(1, { to: "st2", module: "chats" });
  assert.equal(v.canMove, false);
  assert.deepEqual(v.modules.map((m: J) => m.action), ["", ""]);
  assert.deepEqual([...new Set(v.modules[1].items.map((x: J) => x.action))], [""]);
  assert.equal(v.allMove ?? null, null);
  r.core.close();
});

test("the station a station's things go to is kept on this device, by that station", async () => {
  const r = await rig((_station, key) => (key.startsWith("GET /move") ? moved() : undefined));
  subscribe(r.core, r.core.connect(), 9, { topic: "prefs" } as never);
  const done = await r.ask("prefs.set", { moveTo: { [S]: "st2" } });
  assert.ok("ok" in done, JSON.stringify(done));
  assert.equal(r.view(9)?.moveTo?.[S], "st2");
  await r.ask("prefs.set", { moveTo: { [S]: null } });
  assert.equal(r.view(9)?.moveTo?.[S], undefined);
  r.core.close();
});

test("the turn under way stopped: move.stop at once, stopping said till it ends; its station's page names where the last move went; all of it there", async () => {
  let said = moved({ last: { at: 1, by: "a@x.com", station: "st2", done: [], refused: [], stopped: [], resumed: [], failed: null } });
  const r = await rig((_station, key) => {
    if (key.startsWith("GET /move")) return said;
    if (key === "POST /move/stop") return { stopping: true };
    return undefined;
  });
  const page = await r.show(1, {});
  assert.equal(page.title, "迁移到 mini");
  await r.show(2, { to: "st2" });
  said = moved({ moving: { ...moved().moving, stopping: true } });
  const ok = await r.ask("move.stop", { station: S });
  assert.ok("ok" in ok, JSON.stringify(ok));
  assert.deepEqual(r.asked.at(-1), { station: "st", key: "POST /move/stop", body: {} });
  assert.equal(r.view(2).moving.stopping, true);
  said = moved({ modules: [{ id: "accounts", needs: [], done: 2, total: 2, items: [], more: null }], moving: null, stopped: [], last: null });
  r.pushOn([AT, "st"], "move", { changed: true });
  await r.host.time.pass(500);
  assert.equal(r.view(2).allThere, true);
  assert.equal(r.view(2).allMove ?? null, null);
  r.core.close();
});

test("a station it may not go to says why and what makes it one", () => {
  const stable = { move: { offered: false }, updates: [{ id: "station", channel: "stable" }] };
  assert.equal(moveWhy(true, { move: { offered: true } }), "");
  assert.equal(moveWhy(false, { move: { offered: true } }), "离线：它上线后可选");
  assert.equal(moveWhy(true, undefined), "正在读取…");
  assert.equal(moveWhy(true, { disk: {} }), "版本太旧：更新后可选");
  assert.equal(moveWhy(true, stable), "正式版：在它的「软件与更新」里打开「测试版」后可选");
  assert.equal(moveWhy(true, { move: { offered: false } }), "正式版：在它的「软件与更新」里打开「测试版」后可选");
  assert.equal(moveWhy(true, { ...stable, updates: [{ id: "station", channel: "beta" }] }), "它的 config.json 关掉了迁移（move: false）：去掉后可选");
});

test("overview.move.failed drives live chat, chats, and chatRow updates; chat.dismissMoveFailed hides until a newer failure; moving takes precedence", async () => {
  let moveOverview: Record<string, unknown> = { offered: true, chats: [] };
  const wire = (host: FakeHost) => {
    const inner = new HostWire(host);
    return { request: (station: StationAddr, head: RequestHead, body: Uint8Array) => inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body) } as StationWire;
  };
  const chatData = chatAnswers([{ thread: 1, session: "k1", agents: [{ key: "k1" }, { key: "alias" }], title: "测试迁移失败" }]);
  const s = await started(
    {
      ...chatData,
      "GET /threads/1": (chatData["GET /threads"] as J[])[0],
      "GET /threads/1/entries": { last: 0, entries: [] },
      "GET /sessions/k1": { session: (chatData["GET /sessions"] as J[])[0], threads: [(chatData["GET /threads"] as J[])[0]], turns: [], jobs: [] },
    },
    0,
    wire,
    (x) => {
      x.cloud.role = "owner";
      x.cloud.also = {
        stations: [
          { id: "st", name: "studio", online: true, last_seen: null },
          { id: "st2", name: "Cedar", online: true, last_seen: null },
        ],
      };
      stationReplies(x.host, (req: HttpRequest) => {
        const station = req.headers.find(([k]) => k === AT)?.[1] ?? "st";
        const path = req.url.replace("https://stillfail.test/admin/api", "");
        if (path === "/move" && req.method === "POST") return status(202, { started: true });
        if (path === "/overview") return { ...overview, move: station === "st" ? moveOverview : { offered: true, chats: [] } };
        return undefined;
      });
    },
  );
  const ui = s.core.connect();
  const values = new Map<number, J>();
  const done = new Map<number, J>();
  const frames: number[] = [];
  let atSuccess: J[] = [];
  const take = () => {
    for (const [, m] of s.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      frames.push(msg.id as number);
      if (msg.id === 101 && "ok" in msg) atSuccess = [rowIn(values.get(1))?.moving, values.get(2)?.moving, values.get(3)?.moving];
      if ("value" in msg) values.set(msg.id as number, msg.value);
      else if ("delta" in msg) values.set(msg.id as number, applyOps(values.get(msg.id as number), msg.delta as never));
      else if ("ok" in msg || "error" in msg) done.set(msg.id as number, msg);
    }
  };
  subscribe(s.core, ui, 1, { topic: "chats", scope: "ws" } as never);
  subscribe(s.core, ui, 2, { topic: "chat", station: S, thread: 1 } as never);
  subscribe(s.core, ui, 3, { topic: "chatRow", station: S, session: "k1" } as never);
  await s.host.time.pass(500);
  take();
  const rowIn = (v: J) => (v?.days ?? []).flatMap((d: J) => d.items ?? []).find((it: J) => it.session === "k1");
  assert.equal(values.get(2)?.moveFailed, undefined);
  assert.equal(rowIn(values.get(1))?.moveFailed, undefined);
  assert.equal(values.get(3)?.moveFailed, undefined);

  let id = 100;
  const ask = async (name: string, params: J) => {
    call(s.core, ui, ++id, name, { station: S, ...params });
    await s.host.time.passUntil(2000, () => (take(), done.has(id)));
    assert.ok(done.has(id), name);
    return done.get(id);
  };
  // Start on the second session with all three subscriptions open. Hold back the confirming read.
  const held: (() => void)[] = [];
  stationLater(s.host, (req) => {
    if (!req.url.endsWith("/admin/api/overview") || !req.headers.some(([k, v]) => k === AT && v === "st")) return;
    return new Promise((resolve) => held.push(() => resolve(jsonResponse(200, { ...overview, move: { offered: true } }))));
  });
  const start = { station: S, module: "chats", item: "alias", to: "st2" };
  frames.length = 0;
  call(s.core, ui, ++id, "move.start", start);
  await flush();
  take();
  assert.ok("ok" in done.get(id));
  for (const sub of [1, 2, 3]) {
    assert.ok(frames.indexOf(sub) >= 0 && frames.lastIndexOf(sub) < frames.indexOf(id), `subscription ${sub} before success: ${frames}`);
  }
  assert.equal(held.length, 1);
  assert.ok(atSuccess[1]?.detail);
  assert.deepEqual(atSuccess, [atSuccess[1], atSuccess[1], atSuccess[1]]);
  assert.ok(values.get(2)?.moving?.detail);
  assert.deepEqual(values.get(3)?.moving, values.get(2).moving);
  assert.deepEqual(rowIn(values.get(1))?.moving, values.get(2).moving);
  for (const [name, params] of [
    ["chat.send", { thread: 1, text: "late" }],
    ["session.stop", { key: "k1" }],
    ["session.settings", { key: "k1", model: "changed" }],
    ["session.stop", { key: "alias" }],
    ["pick.save", { of: "session:k1" }],
    ["pick.repick", { of: "session:alias" }],
    ["pick.borrow", { of: "session:k1" }],
  ] as const) assert.equal((await ask(name, params)).error?.code, "chat_moving", name);
  for (const [name, of] of [["pick.save", "new"], ["pick.repick", "session:other"], ["pick.like", "session:k1"], ["pick.forget", "session:k1"]] as const) {
    assert.notEqual((await ask(name, { of })).error?.code, "chat_moving", name);
  }
  stationLater(s.host, () => undefined);
  held[0]!();
  await s.host.time.pass(300);
  take();
  for (const view of [values.get(2), values.get(3), rowIn(values.get(1))]) assert.equal(view.moving, undefined);
  assert.equal(s.core.inner.views.local.anyMoveAsked(S), false);

  const local = s.core.inner.views.local;
  assert.equal(s.core.inner.data.of(S)?.listedThreadForSession(S, "alias"), 1);
  local.askMove(S, ["k1", "alias"], "st2", 100);
  local.askMove(S, ["other"], "st2", 0);
  local.overviewHeard(S, { failed: [{ sessions: ["k1"], at: 100 }] });
  assert.ok(local.moveAsked(S, ["alias"]));
  local.overviewHeard(S, { failed: [{ sessions: ["k1"], at: 101 }] });
  assert.equal(local.moveAsked(S, ["alias"]), null);
  assert.ok(local.moveAsked(S, ["other"]));
  local.askMove(S, ["k1", "alias"], "st2", 101);
  local.letGoMoveAsked(S, "alias");
  assert.equal(local.moveAsked(S, ["k1"]), null);
  local.letGoMoveAsked(S, "other");

  // Push overview update with move.failed -> both chat and chats/chatRow recompute automatically.
  moveOverview = {
    offered: true,
    chats: [],
    failed: [{ sessions: ["k1"], to: "st2", toName: "fallback", error: "Cedar 磁盘空间不足", at: 1000 }],
  };
  s.pushOn([AT, "st"], "overview", { ...overview, move: moveOverview });
  await s.host.time.pass(500);
  take();
  const expected1 = { to: "st2", toName: "Cedar", error: "Cedar 磁盘空间不足", at: 1000 };
  assert.deepEqual(values.get(2)?.moveFailed, expected1, "chat topic gets moveFailed");
  assert.deepEqual(rowIn(values.get(1))?.moveFailed, expected1, "chats list row gets moveFailed");
  assert.deepEqual(values.get(3)?.moveFailed, expected1, "chatRow gets moveFailed");

  // Local dismiss hides it immediately on chat, chats, and chatRow without network.
  call(s.core, ui, 10, "chat.dismissMoveFailed", { station: S, session: "k1", at: 1000 });
  await s.host.time.pass(100);
  take();
  assert.ok("ok" in (done.get(10) ?? {}), "dismiss call succeeds");
  assert.equal(values.get(2)?.moveFailed, undefined, "chat topic hides dismissed moveFailed");
  assert.equal(rowIn(values.get(1))?.moveFailed, undefined, "chats list row hides dismissed moveFailed");
  assert.equal(values.get(3)?.moveFailed, undefined, "chatRow hides dismissed moveFailed");

  // Newer failure (at > dismissedAt) reappears automatically.
  moveOverview = {
    offered: true,
    chats: [],
    failed: [{ sessions: ["k1"], to: "st2", toName: "Cedar", error: "连接超时", at: 2000 }],
  };
  s.pushOn([AT, "st"], "overview", { ...overview, move: moveOverview });
  await s.host.time.pass(500);
  take();
  const expected2 = { to: "st2", toName: "Cedar", error: "连接超时", at: 2000 };
  assert.deepEqual(values.get(2)?.moveFailed, expected2);
  assert.deepEqual(rowIn(values.get(1))?.moveFailed, expected2);

  // While moving, moving takes precedence and moveFailed is omitted.
  moveOverview = {
    offered: true,
    chats: [{ sessions: ["k1"], to: "st2", toName: "Cedar", held: false }],
    failed: [{ sessions: ["k1"], to: "st2", toName: "Cedar", error: "连接超时", at: 2000 }],
  };
  s.pushOn([AT, "st"], "overview", { ...overview, move: moveOverview });
  await s.host.time.pass(500);
  take();
  assert.ok(values.get(2)?.moving != null, "chat shows moving");
  assert.equal(values.get(2)?.moveFailed, undefined, "chat suppresses moveFailed while moving");
  assert.equal(rowIn(values.get(1))?.moveFailed, undefined, "chats suppresses moveFailed while moving");
  const progress = { done: 12, total: 40, unit: "files" };
  const moving = { sessions: ["alias", "k1"], to: "st2", held: false, stage: "put", progress };
  const push = async (chats: J[]) => {
    moveOverview = { offered: true, chats };
    s.pushOn([AT, "st"], "overview", { ...overview, move: moveOverview });
    await s.host.time.pass(500);
    take();
  };
  await push([moving]);
  const { progress: shown, ...brief } = values.get(2).moving;
  assert.deepEqual(shown, { ...progress, text: "12 / 40 个文件" });
  assert.equal(brief.detail, "正在同步工作区文件");
  assert.deepEqual(rowIn(values.get(1)).moving, brief);
  assert.deepEqual(values.get(3).moving, brief);
  for (const [name, params] of [
    ["chat.send", { thread: 1, text: "late" }],
    ["chat.archive", { session: "k1", archived: true }],
    ["chat.classify", { thread: 1, project: "p" }],
    ["proposal.resolve", { thread: 1, entryN: 1, action: "accept" }],
    ["session.settings", { key: "alias", model: "changed" }],
    ["session.stop", { key: "k1" }],
    ["decision.reply", { thread: 1, seq: 1, text: "late" }],
    ["chat.discard", { thread: 1, id: "sent" }],
    ["move.start", { module: "chats", item: "k1", to: "st2" }],
    ["copies.handoff", { station: "ws/st2", origin: "st", thread: 1 }],
  ] as const) {
    const answer = await ask(name, params);
    assert.equal(answer.error?.code, "chat_moving", name + JSON.stringify(answer));
  }
  assert.notEqual((await ask("copies.handoff", { origin: "st2", thread: 1, key: "k1" })).error?.code, "chat_moving");
  assert.notEqual((await ask("session.settings", { key: "other", model: "x" })).error?.code, "chat_moving");
  assert.notEqual((await ask("chat.read", { thread: 1, seq: 1 })).error?.code, "chat_moving");
  assert.ok("ok" in await ask("draft.put", { chat: "k1", text: "unfinished", quotes: [], files: [] }));
  assert.ok("ok" in await ask("composer.text", { key: "ws/st:k1", text: "unfinished" }));
  await push([{ ...moving, progress: { ...progress, done: 24 } }]);
  assert.equal(values.get(2).moving.progress.done, 24);
  const reads: ((value: J, code?: number) => void)[] = [];
  const tags: (string | undefined)[] = [];
  stationLater(s.host, (req) => {
    if (!req.url.endsWith("/admin/api/overview") || !req.headers.some(([k, v]) => k === AT && v === "st")) return;
    tags.push(req.headers.find(([k]) => k === "if-none-match")?.[1]);
    return new Promise((resolve) => reads.push((value, code = 200) => {
      const reply = jsonResponse(code, value);
      reply.headers.push(["etag", '"moving"']);
      resolve(reply);
    }));
  });
  const checking = () => {
    for (const row of [values.get(2), rowIn(values.get(1)), values.get(3)]) {
      assert.equal(row.moving.detail, "正在确认迁移状态");
      assert.equal(row.moving.progress, undefined);
    }
  };
  s.gate.marks = true;
  const reconnect = async () => {
    const current = s.streams.findLast((x) => !x.closed && x.headers?.some(([k, v]) => k === AT && v === "st"))!;
    Queue.offerUnsafe(current.queue, null);
    const link = s.core.inner.stations.link(S)!;
    const before = link.stream;
    assert.ok(await s.host.time.passUntil(BRIEF_MAX_MS, () => link.stream !== before && link.state.state === "online", 50));
    await s.host.time.pass(100);
    take();
    checking();
  };
  const stream = s.streams.findLast((x) => !x.closed && x.headers?.some(([k, v]) => k === AT && v === "st"))!;
  Queue.offerUnsafe(stream.queue, null);
  await s.host.time.pass(200);
  take();
  for (const row of [values.get(2), rowIn(values.get(1)), values.get(3)]) {
    assert.equal(row.moving.detail, "连不上原 station，正在确认迁移状态");
    assert.equal(row.moving.progress, undefined);
  }
  assert.equal((await ask("chat.send", { thread: 1, text: "late" })).error?.code, "chat_moving");
  await s.host.time.pass(3000, 50);
  take();
  checking();
  assert.equal(reads.length, 1);
  assert.equal((await ask("chat.send", { thread: 1, text: "late" })).error?.code, "chat_moving");
  await reconnect();
  assert.equal(reads.length, 1, "the next snapshot waits behind the previous read");
  reads[0]!({ ...overview, move: { chats: [] } });
  await s.host.time.pass(100);
  take();
  checking();
  assert.equal((await ask("chat.send", { thread: 1, text: "late" })).error?.code, "chat_moving");
  assert.equal(reads.length, 2);
  reads[1]!({ ...overview, move: moveOverview });
  await s.host.time.pass(100);
  take();
  assert.equal(values.get(2).moving.progress.done, 24);
  s.gate.resumes = true;
  s.gate.replayEnd = true;
  await reconnect();
  assert.equal(tags[2], '"moving"');
  assert.match(s.streams.findLast((x) => !x.closed && x.headers?.some(([k, v]) => k === AT && v === "st"))!.path, /since=/);
  s.pushOn([AT, "st"], "replay-end", {});
  await s.host.time.pass(100);
  take();
  checking();
  reads[2]!(null, 304);
  await s.host.time.pass(100);
  take();
  assert.equal(values.get(2).moving.progress.done, 24);
  await reconnect();
  s.pushOn([AT, "st"], "overview-patch", { set: { running: 1 } });
  await s.host.time.pass(100);
  take();
  checking();
  await push([{ ...moving, progress: { ...progress, done: 33 } }]);
  assert.equal(values.get(2).moving.progress.done, 33);
  reads[3]!({ ...overview, move: { chats: [] } });
  await s.host.time.pass(100);
  take();
  assert.equal(values.get(2).moving.progress.done, 33);
  assert.equal(rowIn(values.get(1)).moving.detail, brief.detail);
  assert.equal(values.get(3).moving.detail, brief.detail);
  await push([{ ...moving, stopping: true }]);
  for (const row of [values.get(2), rowIn(values.get(1)), values.get(3)]) {
    assert.equal(row.moving.detail, "正在停止迁移");
    assert.equal(row.moving.progress, undefined);
  }
  await push([]);
  for (const row of [values.get(2), rowIn(values.get(1)), values.get(3)]) assert.equal(row.moving, undefined);
  assert.notEqual((await ask("session.settings", { key: "alias", model: "x" })).error?.code, "chat_moving");
  s.core.close();
});

test("GET /move non-HTTP error (status === undefined) records error on stationMove instead of hanging", async () => {
  const s = await started(undefined, 0, undefined, (x) => {
    x.cloud.role = "owner";
    stationReplies(x.host, (req: HttpRequest) => {
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      if (path === "/overview") return { ...overview, move: { offered: true, chats: [] } };
      if (path.startsWith("/move")) throw new CoreError("station", "timed out");
      return undefined;
    });
  });
  const ui = s.core.connect();
  let err: unknown = null;
  subscribe(s.core, ui, 1, { topic: "stationMove", station: S, to: "", module: "" } as never);
  await s.host.time.pass(500);
  for (const [, m] of s.host.takeEmitted()) {
    const msg = m as Record<string, unknown>;
    if (msg.id === 1 && "error" in msg) err = msg.error;
  }
  assert.ok(err !== null, "expected stationMove to emit an error on non-HTTP failure");
  s.core.close();
});

test("chat.dismissMoveFailed persists across Core restart on the same AccountDb, while a newer failure still reappears", async () => {
  let moveOverview: Record<string, unknown> = {
    offered: true,
    chats: [],
    failed: [{ sessions: ["k1"], to: "st2", toName: "Cedar", error: "Cedar 磁盘空间不足", at: 1000 }],
  };
  const wire = (host: FakeHost) => {
    const inner = new HostWire(host);
    return { request: (station: StationAddr, head: RequestHead, body: Uint8Array) => inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body) } as StationWire;
  };
  const chatData = chatAnswers([{ thread: 1, session: "k1", title: "持久化关闭测试" }]);
  const s = await started(
    {
      ...chatData,
      "GET /threads/1": (chatData["GET /threads"] as J[])[0],
      "GET /threads/1/entries": { last: 0, entries: [] },
      "GET /sessions/k1": { session: (chatData["GET /sessions"] as J[])[0], threads: [(chatData["GET /threads"] as J[])[0]], turns: [], jobs: [] },
    },
    0,
    wire,
    (x) => {
      x.cloud.role = "owner";
      x.cloud.also = {
        stations: [
          { id: "st", name: "studio", online: true, last_seen: null },
          { id: "st2", name: "Cedar", online: true, last_seen: null },
        ],
      };
      stationReplies(x.host, (req: HttpRequest) => {
        const station = req.headers.find(([k]) => k === AT)?.[1] ?? "st";
        const path = req.url.replace("https://stillfail.test/admin/api", "");
        if (path === "/overview") return { ...overview, move: station === "st" ? moveOverview : { offered: true, chats: [] } };
        return undefined;
      });
    },
  );
  const ui1 = s.core.connect();
  const values1 = new Map<number, J>();
  const take1 = () => {
    for (const [, m] of s.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      if ("value" in msg) values1.set(msg.id as number, msg.value);
      else if ("delta" in msg) values1.set(msg.id as number, applyOps(values1.get(msg.id as number), msg.delta as never));
    }
  };
  subscribe(s.core, ui1, 1, { topic: "chat", station: S, thread: 1 } as never);
  await s.host.time.pass(500);
  take1();
  assert.equal(values1.get(1)?.moveFailed?.at, 1000);

  call(s.core, ui1, 10, "chat.dismissMoveFailed", { station: S, session: "k1", at: 1000 });
  await s.host.time.pass(100);
  take1();
  assert.equal(values1.get(1)?.moveFailed, undefined);
  s.core.close();

  // Restart Core on the same FakeHost / AccountDb: dismissed failure (at=1000) must stay hidden.
  const core2 = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => wire(s.host) });
  await s.host.time.pass(500);
  const ui2 = core2.connect();
  const values2 = new Map<number, J>();
  const take2 = () => {
    for (const [, m] of s.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      if ("value" in msg) values2.set(msg.id as number, msg.value);
      else if ("delta" in msg) values2.set(msg.id as number, applyOps(values2.get(msg.id as number), msg.delta as never));
    }
  };
  subscribe(core2, ui2, 1, { topic: "chat", station: S, thread: 1 } as never);
  subscribe(core2, ui2, 2, { topic: "chatRow", station: S, session: "k1" } as never);
  await s.host.time.pass(500);
  take2();
  assert.equal(values2.get(1)?.moveFailed, undefined, "dismissed moveFailed stays hidden after restart on chat");
  assert.equal(values2.get(2)?.moveFailed, undefined, "dismissed moveFailed stays hidden after restart on chatRow");

  // Newer failure (at=2000 > dismissedAt=1000) reappears after restart.
  moveOverview = {
    offered: true,
    chats: [],
    failed: [{ sessions: ["k1"], to: "st2", toName: "Cedar", error: "连接超时", at: 2000 }],
  };
  s.pushOn([AT, "st"], "overview", { ...overview, move: moveOverview });
  await s.host.time.pass(500);
  take2();
  assert.deepEqual(values2.get(1)?.moveFailed, { to: "st2", toName: "Cedar", error: "连接超时", at: 2000 });
  assert.deepEqual(values2.get(2)?.moveFailed, { to: "st2", toName: "Cedar", error: "连接超时", at: 2000 });
  core2.close();
});

test("stationMove targetsOnly returns local targets immediately without GET /move and chatRow follows moved chats", async () => {
  let moveGets = 0;
  const wire = (host: FakeHost) => {
    const inner = new HostWire(host);
    return { request: (station: StationAddr, head: RequestHead, body: Uint8Array) => inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body) } as StationWire;
  };
  const chatData = chatAnswers([{ thread: 1, session: "k1", title: "Moved Chat" }]);
  const s = await started(
    undefined,
    0,
    wire,
    (x) => {
      x.cloud.role = "owner";
      x.cloud.also = {
        stations: [
          { id: "st", name: "studio", online: true, last_seen: null },
          { id: "st2", name: "Cedar", online: true, last_seen: null },
        ],
      };
      stationReplies(x.host, (req: HttpRequest) => {
        const station = req.headers.find(([k]) => k === AT)?.[1] ?? "st";
        const path = req.url.replace("https://stillfail.test/admin/api", "");
        if (path === "/overview") return { ...overview, move: { offered: true, chats: [] }, disk: { freeBytes: 4096 } };
        if (path === "/move" || path.startsWith("/move?")) {
          moveGets++;
          return { ws: "ws", to: "", modules: [], moving: null, stopped: [], last: null };
        }
        if (path === "/chats") return station === "st" ? chatData["GET /chats"] : [];
        if (path === "/threads?archived=0") return station === "st" ? chatData["GET /threads"] : [];
        if (path === "/sessions") return station === "st" ? chatData["GET /sessions"] : [];
        return undefined;
      });
    },
  );
  const ui = s.core.connect();
  const values = new Map<number, J>();
  const take = () => {
    for (const [, m] of s.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      if ("value" in msg) values.set(msg.id as number, msg.value);
      else if ("delta" in msg) values.set(msg.id as number, applyOps(values.get(msg.id as number), msg.delta as never));
    }
  };
  subscribe(s.core, ui, 1, { topic: "stationMove", station: S, to: "", module: "", targetsOnly: true } as never);
  subscribe(s.core, ui, 2, { topic: "chatRow", station: S, session: "k1" } as never);
  await s.host.time.pass(500);
  take();
  assert.equal(moveGets, 0, "targetsOnly must not trigger GET /move");
  assert.equal(values.get(1)?.targets?.length, 1);
  assert.equal(values.get(1)?.targets?.[0]?.station, "st2");
  assert.equal(values.get(1)?.targets?.[0]?.name, "Cedar");
  assert.equal(values.get(2)?.station, S);

  // Move chat k1 from st -> st2: chatRow(st, k1) follows chatNow to st2 so callers see the moved station.
  const S2 = "ws/st2";
  const movedRows = s.core.inner.data.get({ topic: "chatRows", station: S });
  s.core.inner.data.set({ topic: "chatRows", station: S2 }, movedRows);
  s.core.inner.data.putMoved(S, "k1", { station: S2, there: 1, thread: 1, at: 1000 });
  s.core.inner.data.set({ topic: "chatRows", station: S }, []);
  await s.host.time.pass(200);
  take();
  assert.equal(values.get(2)?.station, S2, "chatRow follows moved chat to destination station");
  assert.equal(values.get(2)?.stationName, "Cedar");

  // Keep the original subscription. The next move is already listed when its delayed reply arrives.
  const accepted: (() => void)[] = [];
  stationLater(s.host, (req) => {
    if (req.method !== "POST" || !req.url.endsWith("/admin/api/move")) return;
    return new Promise((resolve) => accepted.push(() => resolve(jsonResponse(202, { started: true }))));
  });
  call(s.core, ui, 10, "move.start", { station: S2, module: "chats", item: "k1", to: "st" });
  await flush();
  assert.equal(accepted.length, 1);
  const data = s.core.inner.data;
  const local = s.core.inner.views.local;
  const move = { offered: true, chats: [{ sessions: ["k1"], to: "st", held: false, stage: "put" }] };
  data.set({ topic: "overview", station: S2 }, { ...overview, move });
  accepted[0]!();
  await flush();
  let sawReply = false;
  for (const [, m] of s.host.takeEmitted()) {
    if (m.id === 2 && "value" in m) values.set(2, m.value);
    if (m.id === 2 && "delta" in m) values.set(2, applyOps(values.get(2), m.delta as never));
    if (m.id === 10 && "ok" in m) {
      assert.ok(values.get(2)?.moving?.detail, "the row opened at the original station has the new move");
      sawReply = true;
    }
  }
  assert.ok(sawReply);
  assert.equal(local.anyMoveAsked(S2), false, "the overview owns this move");

  // A handover that already finished must not flash a new local move with the late reply.
  data.set({ topic: "overview", station: S2 }, { ...overview, move: { offered: true, chats: [] } });
  await s.host.settle();
  take();
  assert.equal(values.get(2)?.moving, undefined);
  call(s.core, ui, 11, "move.start", { station: S2, module: "chats", item: "k1", to: "st" });
  await flush();
  assert.equal(accepted.length, 2);
  data.putMoved(S, "k1", null);
  data.set({ topic: "chatRows", station: S }, movedRows);
  data.putMoved(S2, "k1", { station: S, there: 1, thread: 1, at: 2000 });
  const seq = local.moveSequence();
  accepted[1]!();
  await flush();
  assert.equal(local.moveSequence(), seq);
  assert.ok(s.host.takeEmitted().some(([, m]) => m.id === 11 && "ok" in m));
  s.core.close();
});

test("a handover while disconnected leaves no confirmation on the next move from the same station", async () => {
  const r = await rig((_station, key) => key === "POST /move" ? status(202, { started: true }) : undefined);
  const { stations, views } = r.core.inner;
  const link = stations.link(S)!;
  const held: (() => void)[] = [];
  stationLater(r.host, (req) => {
    if (req.url.endsWith("/admin/api/overview") && req.headers.some(([k, v]) => k === AT && v === "st")) {
      return new Promise((resolve) => held.push(() => resolve(jsonResponse(200, { ...overview, move: { chats: [] } }))));
    }
  });
  const start = { station: S, to: "st2", module: "chats" };
  await r.show(1, { topic: "chatRow", session: "k1" });
  assert.ok("ok" in await r.ask("move.start", { ...start, item: "previous" }));
  assert.equal(held.length, 1);
  const stream = r.streams.findLast((x) => !x.closed && x.headers?.some(([k, v]) => k === AT && v === "st"))!;
  r.gate.resumes = true;
  Queue.offerUnsafe(stream.queue, new TextEncoder().encode("id: abcdef.1\n\n"));
  await flush();
  Queue.offerUnsafe(stream.queue, null);
  await r.host.time.pass(100);
  assert.equal(views.local.checkingMoves(S), true);
  const lower = link.moveReadAfter;
  const before = link.stream;
  stations.onEvent(S, "chat-moved", JSON.stringify({ session: "previous", station: "st2", at: 1000 }));
  assert.equal(views.anyMoving(S), false);
  assert.ok(await r.host.time.passUntil(BRIEF_MAX_MS, () => link.stream !== before && link.state.state === "online"));
  assert.equal(views.local.checkingMoves(S), false);
  assert.equal(link.moveReadAfter, lower);
  assert.equal(held.length, 1, "no overview added for a settled move on resume");
  assert.ok("ok" in await r.ask("move.start", { ...start, item: "k1" }));
  assert.equal(r.view(1).moving.detail, "迁移已受理，等待开始");
  held[0]!();
  await r.host.time.pass(100);
  assert.equal(r.view(1).moving.detail, "迁移已受理，等待开始");
  held[1]!();
  await r.host.time.pass(100);
  assert.equal(r.view(1).moving, undefined);
  r.core.close();
});

test("a chat move waits for a successful overview read begun after acceptance", async () => {
  const r = await rig((_station, key) => key === "POST /move" ? status(202, { started: true }) : undefined);
  const inner = r.core.inner;
  const waits: ((status: number) => void)[] = [];
  const tags: (string | undefined)[] = [];
  stationLater(r.host, (req) => {
    if (!req.url.endsWith("/admin/api/overview") || !req.headers.some(([k, v]) => k === AT && v === "st")) return;
    tags.push(req.headers.find(([k]) => k === "if-none-match")?.[1]);
    return new Promise((resolve) => waits.push((code) => {
      const answer = jsonResponse(code, code === 200 ? { ...overview, move: { offered: true } } : { error: "no" });
      answer.headers.push(["etag", '"held"']);
      resolve(answer);
    }));
  });
  const read = () => inner.runner.fork(Effect.ignore(inner.stations.overviewNow(S)));
  read();
  await r.host.settle();
  assert.equal(waits.length, 1);
  const start = { station: S, to: "st2", module: "chats", item: "k1" };
  assert.ok("ok" in await r.ask("move.start", start));
  assert.equal(waits.length, 2);
  const blocked = async () => assert.equal((await r.ask("session.stop", { station: S, key: "k1" })).error?.code, "chat_moving");
  await blocked();
  waits[0]!(200);
  await r.host.settle();
  await blocked();
  waits[1]!(403);
  await r.host.settle();
  await blocked();
  read();
  await r.host.settle();
  waits[2]!(200);
  await r.host.settle();
  assert.equal(inner.views.local.anyMoveAsked(S), false, "a station with only offered cannot keep the chat locked");
  assert.ok("ok" in await r.ask("move.start", start));
  assert.equal(tags[3], '"held"');
  waits[3]!(304);
  await r.host.settle();
  assert.equal(inner.views.local.anyMoveAsked(S), false, "a valid 304 confirms the held overview");

  assert.ok("ok" in await r.ask("move.start", start));
  assert.equal(tags[4], '"held"');
  r.pushOn([AT, "st"], "overview", { ...overview, move: { offered: true }, running: 1 });
  await r.host.time.pass(100);
  waits[4]!(304);
  await r.host.time.pass(100);
  await blocked();
  assert.equal(waits.length, 6);
  assert.equal(tags[5], undefined, "a concurrent change requires an unconditional read");
  waits[5]!(200);
  await r.host.settle();
  assert.equal(inner.views.local.anyMoveAsked(S), false);
  r.core.close();
});

test("job.stop follows the chat that started a task, including a chat on a different station", async () => {
  const r = await rig(() => undefined);
  const { data, views } = r.core.inner;
  const runner = "ws/st2";
  const db = data.of(S)!;
  db.setJobs(S, [
    { id: "same", session: "k1" },
    { id: "away", session: "k1", chat: { id: "k1", station: runner } },
    { id: "free" },
  ], null);
  db.setJobs(runner, [
    { id: "same", session: "k1" },
    { id: "back", session: "remote:ws:st:k1" },
    { id: "split", chat: { id: "k1", station: S } },
  ], null);
  views.local.askMove(S, ["k1"], "st3", 0);
  const refused = async (station: string, id: string) => (await r.ask("job.stop", { station, id })).error?.code === "chat_moving";
  assert.equal(await refused(S, "same"), true);
  assert.equal(await refused(runner, "back"), true);
  assert.equal(await refused(runner, "split"), true);
  assert.equal(await refused(runner, "same"), false);
  for (const id of ["away", "free", "unknown"]) assert.equal(await refused(S, id), false, id);
  assert.deepEqual(data.job(runner, "split"), { id: "split" }, "reading the owner leaves the job as held");
  r.core.close();
});

test("local move acceptances end with their account or workspace ownership, including late replies", async () => {
  const r = await rig(() => undefined);
  const { data, views, workspaces, cloudSync } = r.core.inner;
  const sub = workspaces.owner("ws")!;
  const local = views.local;
  await Effect.runPromise(data.accounts([sub, "second"]));
  workspaces.setOwners(new Map([["ws", "second"], ["other", "second"]]));
  local.askMove(S, ["old"], "st2", 0);
  local.checkMoves(S);
  local.askMove("other/st", ["k1"], "st2", 0);
  assert.ok(local.anyMoveAsked(S));
  cloudSync.recomputeOwners();
  assert.equal(workspaces.owner("ws"), sub);
  assert.equal(local.anyMoveAsked(S), false, "owner changed without signing out");
  assert.equal(local.checkingMoves(S), false);
  workspaces.setOwners(new Map([["ws", sub], ["other", "second"]]));
  local.askMove("other/st", ["k1"], "st2", 0);
  local.askMove(S, ["k1"], "st2", 0);
  local.checkMoves(S);
  const held: (() => void)[] = [];
  stationLater(r.host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/admin/api/move")) {
      return new Promise((resolve) => held.push(() => resolve(jsonResponse(202, { started: true }))));
    }
  });
  call(r.core, r.ui, 99, "move.start", { station: S, to: "st2", module: "chats", item: "late" });
  await r.host.settle();
  assert.equal(held.length, 1);
  await Effect.runPromise(data.accounts(["second"]));
  assert.equal(local.anyMoveAsked(S), false);
  assert.equal(local.checkingMoves(S), false);
  assert.ok(local.anyMoveAsked("other/st"), "another account still owns its move");
  workspaces.setOwners(new Map([["ws", "second"], ["other", "second"]]));
  const seq = local.moveSequence();
  held[0]!();
  await r.host.time.pass(100);
  assert.equal(local.moveSequence(), seq, "late acceptance did not touch the new owner's chat");
  r.core.close();
});
