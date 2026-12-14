// What is left up long on a workspace's stations (the `longJobs` view, jobs.ts `longJobs`) as whose it is: in a
// workspace of one, all of it the viewer's; where others are members, what the viewer's chats run (a chat's second
// agent's too, by `chat_agent`) and the viewer's own views lighting the bell, the rest (another's chats, a job of no
// chat, a shared station's simulators) folded apart, lighting nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage } from "../src/i18n.ts";
import { computed, observe } from "../src/reactive.ts";
import { LONG } from "../src/jobs.ts";
import { link, rows, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const ME = { sub: "s1", email: "me@x.com", name: "我", role: "member" };
const ANA = { sub: "s2", email: "ana@x.com", name: "Ana Lee", role: "member" };
const agent = (key: string): J => ({ key, connect: null, profile: "p1", runtime: "claude", model: "claude-opus-5-5", effort: null, process: "cold", pending: 0, lastTurn: null });
const chat = (id: string, mine: boolean, agents: string[], at: number): J => ({ id, session: id, thread: 0, title: id === "own" ? "修登录" : "Ana 的发布", agents: agents.map(agent), last: null, unread: false, mine, lastActiveAt: at, connect: null, origin: null });

async function longJobsOf(members: J[]): Promise<J> {
  const t = setup();
  const now = t.host.nowMs();
  const up = (id: string, session: string, patch: J = {}): J => ({ id, session, name: id, state: "running", port: null, startedAt: now - 2 * LONG, ...patch });
  t.set(workspace(), { id: "ws", role: "member", members, stations: [{ id: "a", name: "alpha", last_seen: null, version: null }] });
  t.set(link("ws/a"), { state: "online" });
  t.set(rows("ws/a"), [chat("own", true, ["own", "helper"], now - 1_000), chat("theirs", false, ["theirs"], now - 2_000)]);
  t.set({ topic: "jobs", station: "ws/a" }, [
    up("svc", "own", { port: 3000 }),
    // (the second agent of the viewer's chat: found by `chat_agent`)
    up("help", "helper"),
    up("ana-svc", "theirs", { port: 3001 }),
    up("loose", "gone"),
  ]);
  const u = ui();
  t.subscribe(1, { topic: "longJobs", scope: "ws" });
  await t.read(u, 1);
  // (a station's screens are no record of the device's: its link's, set once the view asks them)
  const view = (id: string, patch: J = {}): J => ({ id, name: "Ana Lee", device: "MacBook", at: now - 2 * LONG, may: true, ...patch });
  t.set({ topic: "screens", station: "ws/a" }, {
    screens: [
      { id: "simulator:A", title: "iPhone A", since: now - 3 * LONG, closable: true, views: [view("v1", { name: "我", mine: true })] },
      { id: "simulator:B", title: "iPhone B", since: now - 3 * LONG, closable: true, views: [view("v2")] },
    ],
  });
  await t.read(u, 1);
  return u.value;
}

const ids = (groups: J[] | undefined) => (groups ?? []).map((g: J) => [g.key, g.jobs.map((j: J) => j.id)]);

test("where_others_are_members_the_viewers_own_light_the_bell_and_the_rest_fold_apart", async () => {
  const v = await longJobsOf([ME, ANA]);
  assert.deepEqual(ids(v.groups), [["services", ["svc"]], ["jobs", ["help"]], ["simulators", ["screen:simulator:A"]], ["views", ["view:simulator:A/v1"]]]);
  assert.deepEqual(ids(v.otherGroups), [["services", ["ana-svc"]], ["jobs", ["loose"]], ["simulators", ["screen:simulator:B"]], ["views", ["view:simulator:B/v2"]]]);
  assert.deepEqual([v.otherCount, v.otherText], [4, "其他运行中 · 4"]);
  assert.equal(v.lit, true);
  assert.deepEqual(v.ids.sort(), ["ws/a/help", "ws/a/screen:simulator:A", "ws/a/svc", "ws/a/view:simulator:A/v1"]);
  // (a second agent's task is in the chat it is among the agents of)
  assert.equal(v.groups[1].jobs[0].whereText, "修登录");
  assert.equal(v.otherGroups[0].jobs[0].whereText, "Ana 的发布");
});

test("in_a_workspace_of_one_all_of_it_is_the_viewers_and_nothing_is_folded", async () => {
  const v = await longJobsOf([ME]);
  assert.deepEqual(ids(v.groups), [["services", ["svc", "ana-svc"]], ["jobs", ["help", "loose"]], ["simulators", ["screen:simulator:A", "screen:simulator:B"]], ["views", ["view:simulator:A/v1", "view:simulator:B/v2"]]]);
  assert.ok(!("otherGroups" in v) && !("otherCount" in v) && !("otherText" in v), JSON.stringify(Object.keys(v)));
});

// The 后台任务 page's (`every`): each running job and watch whatever its age, the watches their own group, those queued
// their own first; the bell's
// not these (no `lit`, no `ids`). What 待处理 lists (no `every`) stays those up an hour, no watch among them.
test("every_lists_each_running_job_and_watch_whatever_its_age_and_lights_nothing", async () => {
  const t = setup();
  const now = t.host.nowMs();
  const job = (id: string, patch: J = {}): J => ({ id, session: "own", name: id, state: "running", port: null, startedAt: now - 60_000, ...patch });
  t.set(workspace(), { id: "ws", role: "member", members: [ME], stations: [{ id: "a", name: "alpha", last_seen: null, version: null }] });
  t.set(link("ws/a"), { state: "online" });
  t.set(rows("ws/a"), [chat("own", true, ["own"], now - 1_000)]);
  t.set({ topic: "jobs", station: "ws/a" }, [
    job("fresh"),
    job("cron", { watch: true }),
    job("old", { startedAt: now - 2 * LONG }),
    job("web", { port: 3000 }),
    job("waiting", { queued: true }),
  ]);
  const every = ui();
  t.subscribe(1, { topic: "longJobs", scope: "ws", every: true });
  await t.read(every, 1);
  // (one waiting for room is there too, apart and first: a job that has not begun, seen and why)
  assert.deepEqual(ids(every.value.groups), [["queued", ["waiting"]], ["services", ["web"]], ["watches", ["cron"]], ["jobs", ["old", "fresh"]]]);
  assert.deepEqual(every.value.groups.map((g: J) => g.head), ["排队中 · 1", "网页服务 · 1", "定时监控 · 1", "后台任务 · 2"]);
  assert.equal(every.value.lit, false);
  assert.deepEqual(every.value.ids, []);
  const bell = ui();
  t.subscribe(2, { topic: "longJobs", scope: "ws" });
  await t.read(bell, 2);
  assert.deepEqual(ids(bell.value.groups), [["jobs", ["old"]]]);
});

test("long jobs resolve the visible keys once, then track only changed chats and missing agents", async () => {
  const t = setup();
  const now = t.host.nowMs();
  const a = "ws/a", b = "ws/b";
  const station = (id: string) => ({ id, name: id, last_seen: null, version: null });
  const roster = (keys: string[]) => t.set(workspace(), { id: "ws", role: "member", members: [ME, ANA], stations: keys.map(station) });
  t.set(workspace(), { id: "ws", role: "member", members: [ME, ANA], stations: [station("a"), station("b"), { ...station("b"), name: "duplicate" }] });
  t.set(link(a), { state: "online" });
  t.set(link(b), { state: "online" });
  const own = chat("own", true, ["own", "helper"], now);
  const peer = { ...chat("own", false, ["own"], now), title: "peer" };
  t.set(rows(a), [own, { ...chat("alias", false, ["alias"], now), session: "own" }]);
  t.set({ topic: "archivedRows", station: a }, [{ ...peer, title: "archived" }]);
  t.set(rows(b), [peer]);
  const up = (id: string, session: string, patch: J = {}): J => ({ id, session, name: id, state: "running", port: null, startedAt: now - 2 * LONG, ...patch });
  const list = [
    up("direct", "own"), up("again", "own"), up("agent", "helper"), up("absent", "missing"),
    up("remote", "remote:ws:b:own"), up("explicit", "remote:ws:b:own", { chat: { id: "own", title: "explicit" } }),
    up("almost", "short", { startedAt: now - LONG + 500 }), up("watch", "watching", { watch: true }),
    up("queued", "waiting", { queued: true }),
  ];
  const jobs = { topic: "jobs", station: a } as const;
  t.set(jobs, list);
  t.set({ topic: "jobs", station: b }, []);
  const sql = (t.data.of(a) as J).sql;
  const all = sql.all.bind(sql);
  const reads: [string, J][] = [];
  sql.all = (q: string, params: J) => {
    if (q.includes("AS req_id") || q.includes("FROM chat_agent AS a") || q.includes("JOIN chat_agent AS a") || q.includes("id IS NOT ?")) {
      reads.push([q.includes("chat_agent") ? "agent" : "named", q.includes("json_each") ? JSON.parse(params[0]) : params]);
    }
    return all(q, params);
  };
  const u = ui();
  const read = async () => {
    await t.read(u, 1);
    const jobsOf = (groups: J[] = []) => groups.flatMap((g) => g.jobs);
    const ownJobs = jobsOf(u.value.groups), other = jobsOf(u.value.otherGroups);
    const items = [...ownJobs, ...other];
    const queries = reads.splice(0);
    return { queries, mine: ownJobs.map((j) => j.id), find: (id: string) => items.find((j) => j.id === id) };
  };
  t.subscribe(1, { topic: "longJobs", scope: "ws" });
  const first = await read();
  assert.deepEqual(first.mine, ["direct", "again", "agent", "explicit"]);
  const direct = { id: "own", title: "修登录", archived: false };
  assert.deepEqual(first.find("direct").chat, direct);
  assert.deepEqual(first.find("agent").chat, direct);
  assert.deepEqual(first.find("remote").chat, { id: "own", title: "peer", archived: false, station: b });
  assert.equal(first.find("explicit").chat.title, "explicit");
  assert.doesNotMatch(first.find("remote").whereText, /duplicate/);
  assert.deepEqual(first.queries.slice(0, 3), [
    ["named", [[a, "own"], [a, "helper"], [a, "missing"], [a, "remote:ws:b:own"]]],
    ["agent", [[a, "helper"], [a, "missing"], [a, "remote:ws:b:own"]]],
    ["named", [[b, "own"]]],
  ]);
  // On first opening the links, the rig also tells both stations' chats.
  assert.equal(first.queries.length, 6);
  const linked = () => computed(() => t.data.chatLinkedMany([[a, "own"]])).get();
  // A one-off computed detaches on return and releases the key's revision. Keep a live link
  // across the write and explicitly read again, even when the link did not change.
  const stop = observe(() => { t.data.chatLinkedMany([[a, "own"]]); }, (run) => run());
  const linkBefore = linked();
  assert.deepEqual(reads.splice(0), [["named", [[a, "own"]]]]);
  assert.ok(!("mine" in [...linkBefore.values()][0]!));
  t.set(jobs, list.map((j) => ({ ...j, name: j.id + "!" })));
  assert.deepEqual((await read()).queries, []);
  t.data.putChat(a, { ...own, mine: false });
  const changed = await read();
  assert.deepEqual(changed.mine, []);
  assert.deepEqual(changed.queries, [["named", [[a, "own"]]], ["agent", [[a, "helper"]]]]);
  assert.deepEqual(linked(), linkBefore);
  assert.deepEqual(reads, [], "a link does not depend on mine");
  stop();
  t.data.putChat(a, { ...chat("late", true, ["late", "missing"], now), title: "late" });
  const late = await read();
  assert.deepEqual(late.queries, [["agent", [[a, "missing"]]]]);
  assert.deepEqual(late.mine, ["absent"]);
  assert.equal(late.find("absent").chat.id, "late");
  assert.equal(late.find("almost"), undefined);
  await t.host.time.pass(300);
  const boundary = await read();
  assert.ok(boundary.find("almost"));
  assert.deepEqual(boundary.queries, [["named", [[a, "short"]]], ["agent", [[a, "short"]]]]);
  roster(["a"]);
  const removed = await read();
  assert.ok(!removed.find("remote").chat);
  assert.deepEqual(removed.queries, []);
});

test("a terminal looks up its title only at LONG, never through a secondary agent", async () => {
  const t = setup();
  const now = t.host.nowMs();
  const station = "ws/a";
  t.set(workspace(), { id: "ws", role: "member", members: [ME], stations: [{ id: "a", name: "alpha", last_seen: null, version: null }] });
  t.set(link(station), { state: "online" });
  t.set(rows(station), [chat("own", true, ["own", "helper"], now)]);
  const u = ui();
  t.subscribe(1, { topic: "longJobs", scope: "ws" });
  const sql = (t.data.of(station) as J).sql;
  const all = sql.all.bind(sql);
  const reads: J[] = [];
  sql.all = (q: string, params: J) => {
    if (q.includes("AS req_id") || q.includes("chat_agent AS a") || q.includes("id IS NOT ?")) reads.push(params);
    return all(q, params);
  };
  const at = now - LONG + 300;
  t.set({ topic: "terminals", station }, { open: true, known: true, outdated: false, terminals: [
    { id: "one", at, chat: "own" }, { id: "two", at, chat: "helper" }, { id: "gone", at: now - 2 * LONG, ended: true, chat: "gone" },
  ] });
  await t.read(u, 1);
  assert.deepEqual(reads, []);
  await t.host.time.pass(300);
  await t.read(u, 1);
  assert.deepEqual(reads, [[JSON.stringify([[station, "own"], [station, "helper"]])]]);
  const terminals = u.value.groups.flatMap((g: J) => g.jobs);
  assert.equal(terminals.length, 2);
  assert.equal(terminals.find((j: J) => j.id === "terminal:one").chat.title, "修登录");
  assert.ok(!terminals.find((j: J) => j.id === "terminal:two").chat);
});

test("the clock starts following a short job's chat only when the job becomes visible", async () => {
  const t = setup();
  const station = "ws/a";
  const now = t.host.nowMs();
  t.set(workspace(), { id: "ws", members: [ME, ANA], role: "member", stations: [{ id: "a", name: "alpha", last_seen: null, version: null }] });
  t.set(link(station), { state: "online" });
  const own = chat("own", true, ["own"], now);
  t.set(rows(station), [own]);
  t.set({ topic: "jobs", station }, [{ id: "j", session: "own", state: "running", name: "task", startedAt: now - LONG + 400 }]);
  const sql = (t.data.of(station) as J).sql;
  const all = sql.all.bind(sql);
  let calls = 0;
  sql.all = (q: string, params: J) => {
    if (q.includes("AS req_id") || q.includes("chat_agent AS a")) calls++;
    return all(q, params);
  };
  const u = ui();
  t.subscribe(1, { topic: "longJobs", scope: "ws" });
  await t.read(u, 1);
  t.data.putChat(station, { ...own, title: "later" });
  await t.read(u, 1);
  assert.equal(calls, 0);
  await t.host.time.pass(300);
  await t.read(u, 1);
  assert.equal(calls, 1);
  assert.equal(u.value.groups[0].jobs[0].chat.title, "later");
  t.data.putChat(station, { ...own, title: "changed" });
  await t.read(u, 1);
  assert.equal(calls, 2);
  assert.equal(u.value.groups[0].jobs[0].chat.title, "changed");
});
