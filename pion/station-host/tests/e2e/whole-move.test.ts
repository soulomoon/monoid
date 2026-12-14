// A whole station moved (station_move `all`) between two Pion station hosts over real loopback iroh, beyond what the
// restored retirement suite holds: a station with a chat of a Feishu thread is refused before anything goes, its
// connect still hearing that thread (this host hands no connect's messages on between stations); a Feishu connect goes
// bound to its login as the station it goes to names it, its socket here let go; a workspace's service account goes
// with the rest, its sign-in file across, the move page planning it; an archived Feishu chat refuses it before any login
// goes; one asked again after a refused connect binds it to the login it moved before; one taken up again leaves a
// sign-in renewed there as it is; a connect moved there and back keeps one record of its last hand-over; a connect bound to
// a copy of a login of the station it goes to is bound to that login there, as that station names it now, and stays here
// once it no longer hosts it; a station taking a connect keeps
// one worker of its Comma connect, there as it started or added since. Under scripts/native.ts run (mesh runner
// archive-rs reader launcher), as fault-replica-retire-move.test.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { FakeFeishu } from "../../../../station/test/feishu-fake.ts";
import { WebSocketServer } from "../../../../station/node_modules/ws/wrapper.mjs";
import { setupRetireHarness, skip, closers, pair, readJson, rows, given, movePage, http } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const ended = (door: number, to: string) => async () => {
  const p = await movePage(door, to);
  return p?.moving === null && p?.last?.station === to && p.last;
};

// Placeholder colliding connect in a separate workspace: `connect.take` refuses on local id `f1@<a>`, while
// `w1`'s connect-directory fence/exchange keys claims by `(workspace, origin, id)` and never competes with it.
const collidingConnect = (connect: object, originId: string) => ({ ...connect, id: "f1@" + originId, workspace: "w-collision", enabled: false });

test("a whole move with a chat of a Feishu thread is refused before anything goes, the thread still heard here", { skip, timeout: 120_000 }, async () => {
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  const profile = { id: "p", name: "P", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "fixture-only" }, models: ["claude-opus-5-5"] };
  const connect = { id: "f1", kind: "feishu", enabled: true, name: "test", bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_test", appSecret: "fixture", domain: "feishu" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [profile], connects: [connect], maxNudges: 0 }, { language: "en", profiles: [], maxNudges: 0 }], [{ STILLFAIL_FEISHU_API: feishu.base }, { STILLFAIL_FEISHU_API: feishu.base }]);
  const log = () => `${source.err().slice(-600)}\n${dest.err().slice(-600)}`;
  await given("Feishu connected", () => feishu.sockets.some((s) => s.readyState === 1), log);
  feishu.message({ id: "om_first", chat: "oc_fixture", at: true, text: "hi" });
  const chat = await given("the Feishu chat here", () => rows<{ key: string }>(a.data, "SELECT key FROM sessions WHERE connect = 'f1'")[0], log);
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", ended(source.door, b.id), log, 90_000);
  assert.match(String(last.failed?.error), /Feishu/, JSON.stringify(last));
  assert.deepEqual(last.done, [], "nothing went");
  // nothing changed here nor there
  assert.equal(rows(a.data, "SELECT session FROM handed_over").length, 0);
  assert.deepEqual(readJson(`${a.data}/config.json`).connects.map((c: any) => c.id), ["f1"]);
  assert.deepEqual(readJson(`${a.data}/config.json`).profiles.map((p: any) => [p.id, p.share?.borrowed ?? null]), [["p", null]]);
  assert.deepEqual(readJson(`${b.data}/config.json`).connects ?? [], []);
  // the connect here again, the thread's next message in its chat here
  await given("its socket here again", () => feishu.sockets.filter((s) => s.readyState === 1).length > 0, log, 30_000);
  feishu.message({ id: "om_second", chat: "oc_fixture", parent: "om_first", root: "om_first", text: "marker_after" });
  await given("the thread's message in the chat here", () => rows(a.data, "SELECT e.ts FROM entries e JOIN thread_sessions m ON m.thread = e.thread WHERE m.session = ? AND e.text = 'marker_after'", chat.key)[0], log, 30_000);
  await Promise.all([source.stop(), dest.stop()]);
});

test("a whole move takes a Feishu connect bound to its login as the station it goes to names it, its socket here let go", { skip, timeout: 120_000 }, async () => {
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  const login = (name: string) => ({ id: "p", name, runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: `${name}-fixture` }, models: ["claude-opus-5-5"] });
  const connect = { id: "f1", kind: "feishu", enabled: true, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_test", appSecret: "fixture", domain: "feishu" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [login("source")], connects: [connect], maxNudges: 0 }, { language: "en", profiles: [login("target")], maxNudges: 0 }], [{ STILLFAIL_FEISHU_API: feishu.base }, { STILLFAIL_FEISHU_API: feishu.base }]);
  const log = () => `${source.err().slice(-600)}\n${dest.err().slice(-600)}`;
  await given("Feishu connected here", () => feishu.sockets.some((s) => s.readyState === 1), log);
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", ended(source.door, b.id), log, 90_000);
  assert.equal(last.failed, null, JSON.stringify(last));
  // the source's login there under an id of its own, the connect bound to it
  const theirs = readJson(`${b.data}/config.json`);
  const sourceLogin = theirs.profiles.find((p: any) => p.access?.key === "source-fixture");
  assert.ok(sourceLogin && sourceLogin.id !== "p" && sourceLogin.share?.borrowed !== true, JSON.stringify(theirs.profiles));
  assert.deepEqual(theirs.connects.map((c: any) => [c.id, c.bind?.profile]), [[`f1@${a.id}`, sourceLogin.id]]);
  // nothing of it listed here any more
  assert.deepEqual(readJson(`${a.data}/config.json`).connects ?? [], []);
  const listed = await http(source.door, "/admin-api/connects");
  assert.deepEqual((listed.json?.connects ?? []).map((c: any) => c.id), [], listed.text);
  // a chat a mention begins there runs on the source's login
  await given("its socket there", () => feishu.sockets.filter((s) => s.readyState === 1).length > 0, log, 30_000);
  feishu.message({ id: "om_fresh", chat: "oc_room", at: true, text: "marker_new_thread" });
  const fresh = await given("the new chat there", () => rows<{ profile: string }>(b.data, "SELECT s.profile FROM sessions s JOIN thread_sessions m ON m.session = s.key JOIN entries e ON e.thread = m.thread WHERE e.ts = 'om_fresh' AND e.text = '@Codex 机器人 marker_new_thread'")[0], log, 30_000);
  assert.equal(fresh.profile, sourceLogin.id);
  await Promise.all([source.stop(), dest.stop()]);
});

test("a whole move plans and carries a workspace's service account, its sign-in file across, there its own", { skip, timeout: 90_000 }, async () => {
  const profile = { id: "colab-1", name: "Colab fixture", home: "homes/colab-1", access: { kind: "service", service: "colab" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [profile] }, { language: "en", profiles: [] }]);
  const file = (data: string) => `${data}/homes/colab-1/colab-auth.json`;
  mkdirSync(`${a.data}/homes/colab-1`, { recursive: true });
  writeFileSync(file(a.data), '{"fixture":"sample"}', { mode: 0o600 });
  // one plan: the move page and the retire preview both list it
  const preview = await http(source.door, "/admin-api/retire/preview");
  assert.deepEqual(preview.json?.accounts?.map((x: any) => x.id), ["colab-1"], preview.text);
  const plan = (await movePage(source.door, b.id)).modules.find((m: any) => m.id === "accounts").items.map((x: any) => x.id);
  assert.equal(plan.length, 1, JSON.stringify(plan));
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", ended(source.door, b.id), () => source.err().slice(-600), 60_000);
  assert.equal(last.failed, null, JSON.stringify(last));
  const holds = (data: string) => (readJson(`${data}/config.json`).profiles ?? []).find((p: any) => p.access?.service === "colab" && p.share?.borrowed !== true);
  const there = holds(b.data);
  assert.ok(there, "there its own");
  assert.equal(holds(a.data), undefined, "gone from here");
  assert.equal(readFileSync(file(b.data).replace("colab-1", there.id), "utf8"), '{"fixture":"sample"}');
  assert.equal(existsSync(file(a.data)), false);
  await Promise.all([source.stop(), dest.stop()]);
});

test("a whole move with an archived chat of a Feishu thread is refused before any login goes", { skip, timeout: 120_000 }, async () => {
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  const profile = { id: "p", name: "P", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "fixture-only" }, models: ["claude-opus-5-5"] };
  const connect = { id: "f1", kind: "feishu", enabled: true, name: "test", bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_test", appSecret: "fixture", domain: "feishu" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [profile], connects: [connect], maxNudges: 0 }, { language: "en", profiles: [], maxNudges: 0 }], [{ STILLFAIL_FEISHU_API: feishu.base }, { STILLFAIL_FEISHU_API: feishu.base }]);
  const log = () => `${source.err().slice(-600)}\n${dest.err().slice(-600)}`;
  await given("Feishu connected", () => feishu.sockets.some((s) => s.readyState === 1), log);
  feishu.message({ id: "om_first", chat: "oc_fixture", at: true, text: "hi" });
  const chat = await given("the Feishu chat here", () => rows<{ key: string }>(a.data, "SELECT key FROM sessions WHERE connect = 'f1'")[0], log);
  const archived = await http(source.door, "/admin-api/sessions/" + encodeURIComponent(chat.key) + "/archive", {body:{}});
  assert.equal(archived.status, 200, archived.text);
  assert.ok(rows(a.data, "SELECT key FROM sessions WHERE archived_at IS NOT NULL AND key=?", chat.key)[0]);
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", ended(source.door, b.id), log, 90_000);
  assert.deepEqual(last.done, [], "archived platform route must be refused before account transfer");
  assert.match(String(last.failed?.item), /^chats /);
  await Promise.all([source.stop(), dest.stop()]);
});

test("a whole move asked again after a refused connect binds it to the login moved before, as the station it went to names it", { skip, timeout: 120_000 }, async () => {
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  const login = (name: string) => ({ id: "p", name, runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: `${name}-fixture` }, models: ["claude-opus-5-5"] });
  const connect = { id: "f1", kind: "feishu", enabled: true, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_test", appSecret: "fixture", domain: "feishu" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [login("source")], connects: [connect], maxNudges: 0 }, { language: "en", profiles: [login("target")], maxNudges: 0 }], [{ STILLFAIL_FEISHU_API: feishu.base }, { STILLFAIL_FEISHU_API: feishu.base }]);
  const log = () => `${source.err().slice(-600)}\n${dest.err().slice(-600)}`;
  await given("Feishu connected here", () => feishu.sockets.some((s) => s.readyState === 1), log);
  const targetPath = b.data + "/config.json";
  const initial = readJson(targetPath);
  writeFileSync(targetPath, JSON.stringify({ ...initial, connects: [collidingConnect(connect, a.id)] }));
  const first = await http(source.door, "/admin-api/move", {body:{to:b.id,all:true}});
  assert.equal(first.status, 202);
  const partial = await given("first refusal",ended(source.door,b.id),log);
  assert.match(String(partial.failed?.error),/already/);
  assert.ok(partial.done.some((x:string)=>x.startsWith("accounts ")));
  const afterFirst = readJson(targetPath);
  writeFileSync(targetPath, JSON.stringify({...afterFirst,connects:[]}));
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", async () => { const next = await ended(source.door,b.id)(); return next && next.at !== partial.at && next; }, log, 90_000);
  assert.equal(last.failed, null, JSON.stringify(last));
  // the source's login there under an id of its own, the connect bound to it
  const theirs = readJson(`${b.data}/config.json`);
  const sourceLogin = theirs.profiles.find((p: any) => p.access?.key === "source-fixture");
  assert.ok(sourceLogin && sourceLogin.id !== "p" && sourceLogin.share?.borrowed !== true, JSON.stringify(theirs.profiles));
  assert.equal(theirs.connects[0].bind.profile, sourceLogin.id);

  // nothing of it listed here any more
  assert.deepEqual(readJson(`${a.data}/config.json`).connects ?? [], []);
  const listed = await http(source.door, "/admin-api/connects");
  assert.deepEqual((listed.json?.connects ?? []).map((c: any) => c.id), [], listed.text);
  // a chat a mention begins there runs on the source's login
  await given("its socket there", () => feishu.sockets.filter((s) => s.readyState === 1).length > 0, log, 30_000);
  feishu.message({ id: "om_fresh", chat: "oc_room", at: true, text: "marker_new_thread" });
  const fresh = await given("the new chat there", () => rows<{ profile: string }>(b.data, "SELECT s.profile FROM sessions s JOIN thread_sessions m ON m.session = s.key JOIN entries e ON e.thread = m.thread WHERE e.ts = 'om_fresh' AND e.text = '@Codex 机器人 marker_new_thread'")[0], log, 30_000);
  assert.equal(fresh.profile, sourceLogin.id);
  await Promise.all([source.stop(), dest.stop()]);
});

const r5Login = (name: string) => ({
  id: "p", name, runtime: "claude", home: "homes/p",
  access: { kind: "anthropic-api", key: name + "-fixture" }, models: ["claude-opus-5-5"],
});
const r5Connect = {
  id: "f1", kind: "feishu", enabled: false, bind: { runtime: "claude", profile: "p" },
  feishu: { appId: "cli_test", appSecret: "fixture", domain: "feishu" },
};

async function r5Stations() {
  return pair(["source", "target"], [
    { language: "en", profiles: [r5Login("source")], connects: [r5Connect] },
    { language: "en", profiles: [r5Login("target")] },
  ]);
}

async function wholeMove(door: number, to: string, previous?: number) {
  const res = await http(door, "/admin-api/move", { body: { to, all: true } });
  assert.equal(res.status, 202, res.text);
  return given("new completed turn", async () => {
    const page = await movePage(door, to);
    const last = page?.last;
    return page?.moving === null && last?.station === to && last.at !== previous && last;
  }, () => "", 30_000);
}

test("a whole move whose login's id there could not be kept here finishes once it can, the connect bound to it", { skip }, async () => {
  const { a, b, stations: [source] } = await r5Stations();
  const path = join(a.data, "move", "accounts-mapped.json");
  // (only this station's keeping of its logins' ids there fails: a directory where its file goes)
  mkdirSync(path, { recursive: true });
  const first = await wholeMove(source.door, b.id);
  assert.match(first.failed?.error ?? "", /its id there not kept/);
  const there = readJson(join(b.data, "config.json")).profiles.find((p: any) => p.name === "source");
  assert.equal(there.id, "p-2");
  rmdirSync(path);
  const second = await wholeMove(source.door, b.id, first.at);
  const third = second.failed ? await wholeMove(source.door, b.id, second.at) : second;
  assert.equal(third.failed, null);
  assert.equal(readJson(join(b.data, "config.json")).connects[0].bind.profile, there.id);
});

test("a station that lost the login a connect is bound to there since does not take the connect", { skip }, async () => {
  const { a, b, stations: [source] } = await r5Stations();
  const path = join(b.data, "config.json");
  const initial = readJson(path);
  writeFileSync(path, JSON.stringify({ ...initial, connects: [collidingConnect(r5Connect, a.id)] }));
  const first = await wholeMove(source.door, b.id);
  assert.match(first.failed?.error ?? "", /already/);
  const partial = readJson(path);
  assert.ok(partial.profiles.some((p: any) => p.id === "p-2"));
  // (the station it goes to let the login and its own connect of that id go between the turns)
  writeFileSync(path, JSON.stringify({ ...partial, profiles: partial.profiles.filter((p: any) => p.id !== "p-2"), connects: [] }));
  const second = await wholeMove(source.door, b.id, first.at);
  const target = readJson(path);
  assert.equal(target.connects?.length ?? 0, 0, "nothing taken there");
  assert.ok(second.failed, "lost binding must refuse the remaining handover");
  assert.ok(readJson(join(a.data,"config.json")).connects.some((c:any)=>c.id==="f1"));
});

test("a whole move taken up again never writes over a sign-in renewed where it went", { skip, timeout: 45_000 }, async () => {
  const profile = { id:"colab-1", name:"Colab fixture", home:"homes/colab-1", access:{kind:"service",service:"colab"} };
  const {a,b,stations:[source,dest]} = await pair(["source","dest"], [{language:"en",profiles:[profile]},{language:"en",profiles:[]}]);
  const file = (data:string) => join(data,"homes","colab-1","colab-auth.json");
  const mapping = join(a.data,"move","accounts-mapped.json");
  const initial = JSON.stringify({fixture:"initial"});
  const renewed = JSON.stringify({fixture:"renewed"});
  const again = async (previous?:number) => {
    const r = await http(source.door,"/admin-api/move",{body:{to:b.id,all:true}});
    assert.equal(r.status,202,r.text);
    return given("move settled",async()=>{
      const page=await movePage(source.door,b.id);
      return page.moving === null && page.last?.station === b.id && page.last.at !== previous && page.last;
    },source.err);
  };
  try {
    mkdirSync(join(a.data,"homes","colab-1"),{recursive:true});
    writeFileSync(file(a.data),initial);
    mkdirSync(mapping,{recursive:true});
    const first=await again();
    assert.match(first.failed?.error || "",/its id there not kept/);
    assert.equal(readFileSync(file(b.data),"utf8"),initial);
    // (its sign-in renewed where it went, as a service renews it)
    writeFileSync(file(b.data),renewed);
    rmdirSync(mapping);
    const retry=await again(first.at);
    const after=readFileSync(file(b.data),"utf8");
    assert.match(String(retry.failed?.error), /changed since it took it/, JSON.stringify(retry));
    assert.equal(after,renewed);
  } finally { await Promise.all([source.stop(),dest.stop()]); }
});

test("a connect moved there and back keeps one record of the hand-over it came by last", {skip,timeout:45_000},async()=>{
  const connect={id:"f1",kind:"feishu",enabled:false,feishu:{appId:"cli_fixture",appSecret:"fixture"}};
  const {a,b,stations:[source,dest]}=await pair(["a","b"],[{profiles:[],connects:[connect]},{profiles:[]}]);
  try{
    for(const [door,to] of [[source.door,b.id],[dest.door,a.id]] as const){
      const r=await http(door,"/admin-api/move",{body:{to,all:true}});
      assert.equal(r.status,202,r.text);
      const last=await given("move completed",async()=>{const p=await movePage(door,to);return p.moving===null && p.last?.station===to && p.last;},source.err);
      assert.equal(last.failed,null,JSON.stringify(last));
    }
    const raw=readFileSync(a.data+"/config.json","utf8");
    assert.equal(JSON.parse(raw).connects.length,1);
    const receipts=[...raw.matchAll(/"movedIn"\s*:\s*"([^"]+)"/g)].map(m=>m[1]);
    assert.equal(receipts.length,1);
  }finally{await Promise.all([source.stop(),dest.stop()]);}
});

test("a connect bound to a copy of a login the station it goes to hosts is bound to that login there", { skip, timeout: 120_000 }, async () => {
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  const theirs = { id: "p", name: "target", runtime: "claude", access: { kind: "anthropic-api", key: "fixture" }, home: "homes/p" };
  const f = { id: "f1", kind: "feishu", enabled: true, feishu: { appId: "cli_fixture", appSecret: "fixture", domain: "feishu" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [], connects: [f] }, { language: "en", profiles: [theirs] }], [{ STILLFAIL_FEISHU_API: feishu.base }, { STILLFAIL_FEISHU_API: feishu.base }]);
  const log = () => `${source.err().slice(-600)}\n${dest.err().slice(-600)}`;
  const shared = await http(dest.door, "/admin-api/profiles/p/share", { body: { shared: true } });
  assert.equal(shared.status, 200, shared.text);
  const sourceFile = join(a.data, "config.json");
  const copy = await given("the source borrows it", () => readJson(sourceFile)?.profiles?.find((p: any) => p.share?.host === b.id && p.share?.borrowed === true), log);
  const target = readJson(join(b.data, "config.json")).profiles.find((p: any) => p.id === "p");
  assert.equal(copy.share.id, target.share.id);
  await given("Feishu connected here", () => feishu.sockets.some((s) => s.readyState === 1), log);
  const bind = await http(source.door, "/admin-api/connects/f1", { method: "PUT", body: { bind: { runtime: "claude", profile: copy.id } } });
  assert.equal(bind.status, 200, bind.text);
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", ended(source.door, b.id), log, 90_000);
  assert.equal(last.failed, null, JSON.stringify(last));
  const there = readJson(join(b.data, "config.json"));
  assert.deepEqual(readJson(sourceFile).connects ?? [], []);
  assert.equal(there.connects[0].bind.profile, target.id);
  // its host stays there, never a copy of it
  assert.notEqual(there.profiles.find((p: any) => p.id === target.id).share?.borrowed, true);
  await Promise.all([source.stop(), dest.stop()]);
});

// A move whose connect was refused there, its login moved (`p-2` there, a copy of it here): the station it goes to then
// names that login otherwise, or hosts it no more.
const retriedAfter = async (change: (login: any) => void) => {
  const login = (name: string) => ({ id: "p", name, runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: name + "-fixture" } });
  const connect = { id: "f1", kind: "feishu", enabled: false, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_fixture", appSecret: "fixture" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "target"], [{ language: "en", profiles: [login("source")], connects: [connect] }, { language: "en", profiles: [login("target")] }]);
  const targetFile = join(b.data, "config.json");
  const run = async (previous?: number) => {
    assert.equal((await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } })).status, 202);
    return given("the whole move ended", async () => { const p = await ended(source.door, b.id)(); return p && p.at !== previous && p; }, source.err, 90_000);
  };
  writeFileSync(targetFile, JSON.stringify({ ...readJson(targetFile), connects: [collidingConnect(connect, a.id)] }));
  const first = await run();
  assert.match(first.failed?.error ?? "", /already/);
  const target = readJson(targetFile);
  const hosted = target.profiles.find((p: any) => p.name === "source");
  const copy = readJson(join(a.data, "config.json")).profiles.find((p: any) => p.id === "p");
  assert.equal(hosted.id, "p-2");
  assert.ok(copy.share.borrowed === true && copy.share.host === b.id && copy.share.id === hosted.share.id, JSON.stringify(copy));
  change(hosted);
  writeFileSync(targetFile, JSON.stringify({ ...target, connects: [] }));
  const second = await run(first.at);
  return { a, b, second, share: copy.share.id, stop: () => Promise.all([source.stop(), dest.stop()]) };
};

test("a move asked again binds a connect to its login as the station it goes to names it now", { skip, timeout: 120_000 }, async () => {
  const { a, b, second, share, stop } = await retriedAfter((login) => { login.id = "p-restored"; });
  assert.equal(second.failed, null, JSON.stringify(second));
  const there = readJson(join(b.data, "config.json"));
  assert.equal(there.profiles.find((p: any) => p.share?.id === share)?.id, "p-restored");
  assert.equal(there.connects[0].bind.profile, "p-restored");
  assert.deepEqual(readJson(join(a.data, "config.json")).connects ?? [], []);
  await stop();
});

// That station still shares the login, but marked its machine's own login it is no account `move.accounts` takes a
// connect's login to be: nothing of the share changes, so the copy here stays as it is, and the move asked again is told
// that station has none of it. (Its share taken back instead, its word reaching this station before or after the move
// asks is up to the two stations' share passes, and a move asked once the copy here is gone binds by what it kept: the
// problem of a connect bound by an id there, the Pion station's to take up.)
test("a move asked again keeps a connect here once the station it goes to no longer hosts its login", { skip, timeout: 120_000 }, async () => {
  const { a, b, second, stop } = await retriedAfter((login) => { login.machine = true; });
  assert.match(String(second.failed?.error), /not known/, JSON.stringify(second));
  assert.deepEqual(readJson(join(a.data, "config.json")).connects.map((c: any) => c.id), ["f1"]);
  assert.deepEqual(readJson(join(b.data, "config.json")).connects ?? [], []);
  // what the move before kept of its id there let go
  assert.ok(!JSON.stringify(readJson(join(a.data, "move/accounts-mapped.json")) ?? {}).includes("p-2"));
  await stop();
});

// A station that takes a Feishu connect runs its connects again; its Comma connect keeps the one worker it has (the Comma
// supervisor's alone), whether it was there as the station started or added since.
for (const hot of [false, true]) test("a station taking a connect keeps one worker of its Comma connect " + (hot ? "added since it started" : "there as it started"), { skip, timeout: 60_000 }, async () => {
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  closers.push(() => { for (const c of server.clients) c.terminate(); server.close(); });
  const hello = new Set<string>();
  let connections = 0;
  let helloCount = 0;
  server.on("connection", (socket: any, req: any) => {
    connections++;
    socket.on("message", (bytes: any) => {
      const msg = JSON.parse(String(bytes));
      if (msg.method === "task.hello") {
        helloCount++;
        hello.add(String(req.headers["x-salix-connector-instance-id"]));
      }
      if (msg.type === "request") socket.send(JSON.stringify({ id: msg.id, type: "response", result: {} }));
    });
    socket.send(JSON.stringify({ type: "connected", connector_run_id: "run_1", device_id: "dev_1", product: "cft" }));
  });
  await once(server, "listening");
  const cm = { id: "cm", kind: "comma", enabled: true, comma: { server: "http://127.0.0.1:" + (server.address() as any).port, token: "fixture" } };
  const f = { id: "f", kind: "feishu", enabled: true, feishu: { appId: "cli_test", appSecret: "fixture", domain: "feishu" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ profiles: [], connects: [f] }, { profiles: [], connects: hot ? [] : [cm] }], [{ STILLFAIL_FEISHU_API: feishu.base }, { STILLFAIL_FEISHU_API: feishu.base }]);
  const log = () => `${source.err().slice(-600)}\n${dest.err().slice(-600)}`;
  await given("source Feishu connected", () => feishu.sockets.some((s) => s.readyState === 1), log);
  if (hot) {
    const file = join(b.data, "config.json");
    writeFileSync(file, JSON.stringify({ ...readJson(file), connects: [cm] }));
    const edit = await http(dest.door, "/admin-api/connects/cm", { method: "PUT", body: { name: "Fixture" } });
    assert.equal(edit.status, 200, edit.text);
  }
  await given("one Comma worker ready", () => hello.size === 1, log);
  assert.equal(server.clients.size, 1);
  assert.equal(connections, 1);
  const feishuSocketsBefore = feishu.sockets.length;
  const moved = await http(source.door, "/admin-api/move", { body: { all: true, to: b.id } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", ended(source.door, b.id), log, 30_000);
  assert.equal(last.failed, null, JSON.stringify(last));
  await given("the Feishu connect there", async () => (await http(dest.door, "/admin-api/connects")).json?.connects?.some((c: any) => c.id === "f@" + a.id), log);
  // Deterministic barrier: wait for dest's connect reconcile to actually bring up the moved Feishu connect.
  await given("dest Feishu connect online after reconcile", () => feishu.sockets.length > feishuSocketsBefore && feishu.sockets.slice(feishuSocketsBefore).some((s) => s.readyState === 1), log, 30_000);
  assert.equal(connections, 1, "exactly one Comma connection across reconcile");
  assert.equal(helloCount, 1, "exactly one Comma task.hello across reconcile");
  assert.equal(server.clients.size, 1, "one Comma socket");
  assert.equal(hello.size, 1, "the Comma worker it had");
  await Promise.all([source.stop(), dest.stop()]);
});
