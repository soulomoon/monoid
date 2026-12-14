// A chat shared with the viewer's other workspaces (views/xshare.ts): what its "…" shows, and
// `chat.xshare` — the chat's station told first, then each workspace newly given it through one of its own stations
// that answers; shown at once and under way (`doing`) until its station has it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { Core } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import type { HttpRequest } from "../src/host.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HostWire, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import { jsonResponse, type FakeHost } from "../src/testing.ts";
import { work, workSince } from "../src/work.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, chatsOf, started, stationReplies, status, threadView } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ORIGIN = "https://stillfail.test";
const json = (b: Uint8Array | null | undefined) => (b ? JSON.parse(new TextDecoder().decode(b)) : null);

/// What the other workspaces' stations were asked: by station, method and path, with the body.
type Asked = { station: string; method: string; path: string; body: J };

/// `ws/st` as the fixture has it; every other station answers only `PUT /xshare/hosts` (`down`: not reached), and
/// nothing else (its links stay down).
class Wire implements StationWire {
  readonly asked: Asked[] = [];
  readonly down = new Set<string>();
  /// Stations answered as `ws/st` is (by the fixture), besides it.
  readonly served = new Set<string>(["ws/st"]);
  readonly #host: HostWire;
  constructor(host: FakeHost) {
    this.#host = new HostWire(host);
  }
  request(station: StationAddr, head: RequestHead, body: Uint8Array) {
    const at = station.toString();
    if (this.served.has(at)) return this.#host.request(station, head, body);
    const path = head.path.replace("/admin/api", "");
    if (!(head.method === "PUT" && path === "/xshare/hosts")) return Effect.fail(CoreError.host("连不上"));
    this.asked.push({ station: at, method: head.method, path, body: json(body) });
    if (this.down.has(at)) return Effect.fail(CoreError.host("连不上"));
    const bytes = new TextEncoder().encode(JSON.stringify({ ok: true }));
    let given = false;
    const reply: WireReply = { status: 200, headers: [], body: { take: Effect.sync(() => (given ? null : ((given = true), bytes))) }, via: null };
    return Effect.succeed(reply);
  }
}

/// The viewer is in three workspaces: the chat's (`ws`, W, as `role`), 甲 (`wa`, one station, an emoji its mark) and 丙
/// (`wc`, two, one of still.fail's icons its mark).
async function setUp(role = "admin", thread: J = threadView(7, 3), chats?: J[], roleC = "member", prepare?: (h: FakeHost) => void) {
  let wire: Wire | null = null;
  const s = await started({ ...base(), "GET /threads": [thread], ...(chats ? chatsOf(chats) : {}) }, 0, (host) => (wire = new Wire(host)), ({ host, cloud }) => {
    prepare?.(host);
    cloud.role = role;
    const fetch = host.fetch.bind(host);
    host.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [{ id: "ws", name: "W", role }, { id: "wa", name: "甲", role: "member", emoji: "🍎" }, { id: "wc", name: "丙", role: roleC, icon: "glyph:leaf" }],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/wa") return Effect.succeed(jsonResponse(200, { id: "wa", role: "member", stations: [{ id: "a1", name: "A1", last_seen: null }] }));
      if (path === "/v1/workspaces/wc") return Effect.succeed(jsonResponse(200, { id: "wc", role: "member", stations: [{ id: "c1", name: "C1", online: true, last_seen: null }, { id: "c2", name: "C2", online: true, last_seen: null }] }));
      return fetch(req);
    };
  });
  await s.host.time.pass(500);
  return { ...s, wire: wire! };
}

/// The chat's station: `PUT /sessions/k1/xshare` answered as it would (the shares asked, `at` 5), its bodies kept;
/// `PUT /xshare/hosts` (`trusted`) answered too, what it was told kept.
function shareAnswers(host: FakeHost, answer?: (body: J) => unknown, trusted: J[] = []) {
  const bodies: J[] = [];
  stationReplies(host, (req) => {
    if (req.method === "PUT" && req.url === `${ORIGIN}/admin/api/xshare/hosts`) {
      trusted.push(json(req.body));
      return { ok: true };
    }
    if (!(req.method === "PUT" && req.url === `${ORIGIN}/admin/api/sessions/k1/xshare`)) return undefined;
    const body = json(req.body);
    bodies.push(body);
    if (answer) return answer(body);
    // (one more, `add`: as a station keeps it, here shared with none before)
    const to = (body.add ? [body.add] : body.to).map((w: J) => ({ workspace: w.workspace, name: w.name }));
    return { xshare: to.length === 0 ? null : { to, write: body.write === true, by: "a@x.com", at: 5 } };
  });
  return bodies;
}

function answerOf(host: FakeHost, values: Map<number, unknown>, id: number): J {
  const said = host.takeEmitted();
  const found = said.map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m));
  host.emitted.push(...said);
  apply(host, values);
  return found;
}

test("a_chat_shared_shows_at_once_and_tells_each_new_workspace_through_a_station_that_answers", async () => {
  const { host, core, wire } = await setUp();
  const bodies = shareAnswers(host);
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "chat", station: "ws/st", thread: 7 });
  subscribe(core, ui, 2, { topic: "doing" });
  await host.settle();
  apply(host, values);
  // Not shared: the viewer's other workspaces to tick; an admin of the chat's may. Kept by its thread's first session
  // (a Slack thread's; one of its own has `home`).
  assert.deepEqual(v(values, 1).xshare, {
    session: "k1", text: "未分享", to: [], write: false, may: true,
    places: [{ workspace: "wa", name: "甲", emoji: "🍎", on: false }, { workspace: "wc", name: "丙", icon: "glyph:leaf", on: false }],
  });

  // Shared with both, read only: shown so at once, under way until its station has it.
  const release = host.hold("/sessions/k1/xshare");
  call(core, ui, 3, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wa", "wc", "wa"], write: false });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).xshare.text, "甲、丙 · 只读");
  assert.deepEqual(v(values, 1).xshare.places.map((p: J) => p.on), [true, true]);
  assert.deepEqual(v(values, 2).doing.map((d: J) => [d.call, d.params.station, d.params.session, d.stage]), [["chat.xshare", "ws/st", "k1", "running"]]);
  // c1 is not reached: c2, the other of 丙's, is told instead.
  wire.down.add("wc/c1");
  release();
  await host.settle();
  const answered = answerOf(host, values, 3);
  assert.ok(answered && "ok" in answered, JSON.stringify(answered));
  // The chat's station got every workspace with its stations, as the viewer's account has them, and the conversation
  // shared (its key may give no other: the station refuses then).
  assert.deepEqual(bodies, [{
    thread: 7,
    to: [
      { workspace: "wa", name: "甲", stations: [{ id: "a1", name: "A1" }] },
      { workspace: "wc", name: "丙", stations: [{ id: "c1", name: "C1" }, { id: "c2", name: "C2" }] },
    ],
    write: false,
  }]);
  const told = { workspace: "ws", name: "W", station: "st", stationName: "studio" };
  assert.deepEqual(wire.asked, [
    { station: "wa/a1", method: "PUT", path: "/xshare/hosts", body: told },
    { station: "wc/c1", method: "PUT", path: "/xshare/hosts", body: told },
    { station: "wc/c2", method: "PUT", path: "/xshare/hosts", body: told },
  ]);
  // Done: as its station has it now (into its thread as held), nothing under way.
  assert.equal(v(values, 1).xshare.text, "甲、丙 · 只读");
  assert.deepEqual(v(values, 2).doing, []);

  // Down to 甲, its agents sending too: 甲 was told already, nobody is told again.
  call(core, ui, 4, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wa"], write: true });
  await host.settle();
  assert.ok("ok" in answerOf(host, values, 4));
  assert.deepEqual(bodies[1], { thread: 7, to: [{ workspace: "wa", name: "甲", stations: [{ id: "a1", name: "A1" }] }], write: true });
  assert.equal(wire.asked.length, 3);
  assert.equal(v(values, 1).xshare.text, "甲 · 可发消息");

  // None: no longer shared.
  call(core, ui, 5, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: [] });
  await host.settle();
  assert.ok("ok" in answerOf(host, values, 5));
  assert.deepEqual(bodies[2], { thread: 7, to: [], write: false });
  assert.equal(v(values, 1).xshare.text, "未分享");
  core.close();
});

test("a_share_that_fails_is_shown_as_it_was_and_says_why", async () => {
  const { host, core, wire } = await setUp();
  // A station from before sharing has no such route.
  shareAnswers(host, () => status(404, { error: "no route PUT /sessions/k1/xshare" }));
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "chat", station: "ws/st", thread: 7 });
  subscribe(core, ui, 2, { topic: "doing" });
  await host.settle();
  call(core, ui, 3, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wa"], write: false });
  await host.settle();
  const answered = answerOf(host, values, 3);
  assert.equal(answered.error.message, "此 station 需要更新");
  assert.equal(v(values, 1).xshare.text, "未分享");
  assert.deepEqual(v(values, 2).doing.map((d: J) => [d.call, d.stage, d.error]), [["chat.xshare", "failed", "此 station 需要更新"]]);
  assert.deepEqual(wire.asked, [], "nobody is told of a share its station does not have");
  core.close();
});

test("a_workspace_with_no_station_answering_is_said_by_name", async () => {
  const { host, core, wire } = await setUp();
  shareAnswers(host);
  wire.down.add("wc/c1");
  wire.down.add("wc/c2");
  const ui = core.connect();
  const values = new Map<number, unknown>();
  call(core, ui, 1, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
  await host.settle();
  assert.equal(answerOf(host, values, 1).error.message, "丙 没有在线的 station");
  core.close();
});

test("a_share_whose_new_workspace_was_not_reached_tells_it_when_asked_again", async () => {
  const { host, core, wire } = await setUp();
  const bodies = shareAnswers(host);
  wire.down.add("wc/c1");
  wire.down.add("wc/c2");
  const ui = core.connect();
  const values = new Map<number, unknown>();
  call(core, ui, 1, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
  await host.settle();
  assert.equal(answerOf(host, values, 1).error.message, "丙 没有在线的 station");
  // Its station shares it with 丙 now, but 丙 was not told to trust it: asked again the same, 丙 is told then.
  wire.down.clear();
  call(core, ui, 2, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
  await host.settle();
  assert.ok("ok" in answerOf(host, values, 2));
  assert.equal(bodies.length, 2);
  const told = { workspace: "ws", name: "W", station: "st", stationName: "studio" };
  assert.deepEqual(wire.asked.slice(2), [{ station: "wc/c1", method: "PUT", path: "/xshare/hosts", body: told }]);
  // Told: not again.
  call(core, ui, 3, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: true });
  await host.settle();
  assert.ok("ok" in answerOf(host, values, 3));
  assert.equal(wire.asked.length, 3);
  core.close();
});

test("a_station_with_no_such_chat_says_so_rather_than_asking_for_an_update", async () => {
  const { host, core, wire } = await setUp();
  shareAnswers(host, () => status(404, { error: "no chat goes by k1 on this station: share the chat from its own page" }));
  const ui = core.connect();
  const values = new Map<number, unknown>();
  call(core, ui, 1, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wa"], write: false });
  await host.settle();
  const answered = answerOf(host, values, 1);
  assert.notEqual(answered.error.message, "此 station 需要更新");
  assert.match(answered.error.message, /no chat goes by k1/);
  assert.deepEqual(wire.asked, []);
  core.close();
});

test("a_member_sees_how_it_is_shared_and_its_starter_may_change_it", async () => {
  {
    // Shared by its station with 甲 and with a workspace the viewer is not in: those are named as the station has them.
    const shared = { ...threadView(7, 3), xshare: { to: [{ workspace: "wa", name: "甲" }, { workspace: "wz", name: "Z" }], write: true, by: "b@x.com", at: 5 } };
    const { host, core } = await setUp("member", shared);
    const bodies = shareAnswers(host);
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "chat", station: "ws/st", thread: 7 });
    await host.settle();
    apply(host, values);
    const x = v(values, 1).xshare;
    assert.equal(x.text, "甲、Z · 可发消息");
    assert.equal(x.may, false);
    assert.deepEqual(x.places, [{ workspace: "wa", name: "甲", emoji: "🍎", on: true }, { workspace: "wc", name: "丙", icon: "glyph:leaf", on: false }]);
    // Each named with its mark where it is one of the viewer's; one they are not in has none to show.
    assert.deepEqual(x.to, [{ workspace: "wa", name: "甲", emoji: "🍎" }, { workspace: "wz", name: "Z" }]);
    // What the viewer cannot tick stays shared whatever is ticked.
    call(core, ui, 2, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: true });
    await host.settle();
    assert.deepEqual(bodies[0].to.map((w: J) => w.workspace), ["wc", "wz"]);
    core.close();
  }
  const mine = { ...threadView(7, 3), home: "k0", creator: { id: "a@x.com", name: "a", via: "cloud" }, createdBy: "a@x.com" };
  const { host, core } = await setUp("member", mine);
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "chat", station: "ws/st", thread: 7 });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).xshare.may, true);
  assert.equal(v(values, 1).xshare.session, "k0", "a chat of its own is kept by its home session");
  core.close();
});

test("a_chat_of_another_workspace_referred_to_is_found_by_the_menu_and_shared_with_the_one_it_is_sent_in", async () => {
  // Written in W (`ws/st`), referring to a chat of 丙 (`wc`), whose stations answer as the fixture does.
  const { host, core, wire } = await setUp("admin", threadView(7, 3), [row()]);
  wire.served.add("wc/c1").add("wc/c2");
  const trusted: J[] = [];
  const bodies = shareAnswers(host, undefined, trusted);
  const ui = core.connect();
  const values = new Map<number, unknown>();
  // Nothing typed: the `@` menu in W lists only W's own.
  subscribe(core, ui, 6, { topic: "chatSearch", scope: "ws", query: "", elsewhere: true, limit: 8 });
  // Typed: 丙's chats whose title has it too, after W's own, saying whose.
  subscribe(core, ui, 1, { topic: "chatSearch", scope: "ws", query: "部署", elsewhere: true, limit: 8 });
  await host.settle();
  await host.time.pass(500);
  await host.settle();
  await host.time.pass(2000);
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 6).items.map((i: J) => [i.station, i.outside ?? null]), [["ws/st", null]]);
  const items = v(values, 1).items;
  assert.deepEqual(items.map((i: J) => [i.station, i.outside ?? null, i.outsideIcon ?? null]), [["ws/st", null, null], ["wc/c1", "丙", "glyph:leaf"], ["wc/c2", "丙", "glyph:leaf"]]);
  const item = items[1];
  // Picked: its mark kept for W's messages too.
  call(core, ui, 2, "chat.ref", { station: item.station, id: item.id, title: item.title, base: ORIGIN, into: "ws" });
  await host.settle();
  const mark = answerOf(host, values, 2).ok.mark;
  call(core, ui, 3, "chat.outsideRefs", { station: "ws/st", text: `看看 ${mark} 怎么说` });
  await host.settle();
  const found = answerOf(host, values, 3).ok.chats;
  assert.deepEqual(found.map((c: J) => [c.station, c.id, c.workspace, c.workspaceName, c.workspaceIcon, c.may]), [["wc/c1", item.id, "wc", "丙", "glyph:leaf", false]]);
  // Its own workspace's chats are never asked about.
  call(core, ui, 4, "chat.outsideRefs", { station: "wc/c1", text: mark });
  await host.settle();
  assert.deepEqual(answerOf(host, values, 4).ok.chats, []);
  // Shared with W (as it was otherwise), W told through the station the message goes to.
  call(core, ui, 5, "chat.xshareAdd", { station: "wc/c1", id: item.id, workspace: "ws", prefer: "ws/st" });
  await host.settle();
  const added = answerOf(host, values, 5);
  assert.ok("ok" in added, JSON.stringify(added));
  assert.equal(bodies.length, 1);
  // (one workspace more: the rest and whether to write as its station keeps them, never as the row said)
  assert.deepEqual([bodies[0].add?.workspace, bodies[0].to, bodies[0].write], ["ws", undefined, undefined]);
  assert.deepEqual(trusted.map((t) => [t.workspace, t.name, t.station]), [["wc", "丙", "c1"]]);
  core.close();
});

test("the_search_finds_the_viewers_other_workspaces_chats_after_its_own_title_hits_saying_whose", async () => {
  // Searched in W (`ws`) with ⌘K: 丙's (`wc`) chats whose title has the words too, of what this device keeps of them,
  // unless it says not to (`elsewhere: false`).
  const { host, core, wire } = await setUp("admin", threadView(7, 3), [row()]);
  wire.served.add("wc/c1").add("wc/c2");
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "search", scope: "ws", query: "部署" });
  subscribe(core, ui, 2, { topic: "search", scope: "ws", query: "部署", elsewhere: false });
  subscribe(core, ui, 3, { topic: "search", scope: "ws", query: "", elsewhere: true });
  subscribe(core, ui, 5, { topic: "search", scope: "ws", query: "部署", elsewhere: true });
  subscribe(core, ui, 6, { topic: "search", scope: "ws", query: "部署", kind: "message" });
  await host.settle();
  await host.time.pass(500);
  await host.settle();
  await host.time.pass(2000);
  await host.settle();
  apply(host, values);
  const found = v(values, 1).items;
  assert.deepEqual(found.map((i: J) => [i.station, i.outside ?? null, i.outsideWorkspace ?? null, i.outsideIcon ?? null]), [["ws/st", null, null, null], ["wc/c1", "丙", "wc", "glyph:leaf"], ["wc/c2", "丙", "wc", "glyph:leaf"]]);
  assert.deepEqual(v(values, 5).items, found, "`elsewhere: true` as without it");
  assert.ok(v(values, 6).items.every((i: J) => i.outside === undefined), "messages alone: no chats of another workspace");
  // With `elsewhere: false`, and with nothing typed, the workspace's own alone.
  assert.ok(v(values, 2).items.every((i: J) => i.outside === undefined && i.station.startsWith("ws/")), JSON.stringify(v(values, 2).items));
  assert.ok(v(values, 3).items.every((i: J) => i.outside === undefined), JSON.stringify(v(values, 3).items));
  // The `@` menu's say whose to switch to as well.
  subscribe(core, ui, 4, { topic: "chatSearch", scope: "ws", query: "部署", elsewhere: true, limit: 8 });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 4).items.filter((i: J) => i.outside !== undefined).map((i: J) => i.outsideWorkspace), ["wc", "wc"]);
  core.close();
});

test("the_search_offers_the_one_of_101_found_in_another_workspace_shared_with_this_one_first", async () => {
  // (101 chats whose titles have the words, the oldest shared with W: offered first though 100 newer have them too, as
  // the Pion core does, parity-b6d2-budgets.test.mjs)
  const chats = Array.from({ length: 101 }, (_, i) => row({ id: `k${i + 1}`, session: `k${i + 1}`, thread: 100 + i, title: `部署 ${i + 1}`, lastActiveAt: 1000 - i, ...(i === 100 ? { xshare: { to: ["ws"], write: false } } : {}) }));
  const { host, core, wire } = await setUp("admin", threadView(7, 3), chats);
  wire.served.add("wc/c1");
  const ui = core.connect();
  const values = new Map<number, unknown>();
  const before = { ...work };
  subscribe(core, ui, 1, { topic: "search", scope: "ws", query: "部署", kind: "chat", limit: 200 });
  await host.settle();
  await host.time.pass(2500);
  await host.settle();
  apply(host, values);
  const offered = v(values, 1).items.filter((i: J) => i.outsideWorkspace === "wc").map((i: J) => i.id);
  assert.deepEqual([offered.length, offered[0]], [3, "k101"], JSON.stringify(offered));
  // Only final chosen outside rows are copied, never all 101 matching rows.
  assert.ok(workSince(before).outsideCopied <= 6, `outsideCopied=${workSince(before).outsideCopied}`);
  core.close();
});

test("the_search_skips_ranking_and_copying_3000_outside_rows_when_only_station_or_metadata_matches", async () => {
  // Astra R11 repro: external station named C1 with 3,000 cached chats whose titles do not contain "C".
  const chats = Array.from({ length: 3000 }, (_, i) => row({
    id: `c${i + 1}`,
    session: `c${i + 1}`,
    thread: 1000 + i,
    title: `对话 ${i + 1}`,
    project: "C1",
    tags: ["C1"],
    last: { text: "C1 摘要", at: 5000 - i },
    lastActiveAt: 5000 - i,
  }));
  const { host, core, wire } = await setUp("admin", threadView(7, 3), chats);
  wire.served.add("wc/c1");
  // Wait for wc/c1's 3,000 chats to sync and settle in cache before measuring search keystrokes.
  await host.settle();
  await host.time.pass(2500);
  await host.settle();
  const ui = core.connect();
  const values = new Map<number, unknown>();
  for (const [subId, query] of [[1, "C"], [2, "C1"]] as const) {
    const before = { ...work };
    subscribe(core, ui, subId, { topic: "search", scope: "ws", query, kind: "chat" });
    await host.settle();
    apply(host, values);
    const delta = workSince(before);
    const outside = v(values, subId).items.filter((i: J) => i.outside !== undefined);
    assert.deepEqual(outside, [], `query=${query} must yield 0 outside items`);
    assert.equal(delta.outsideRanked, 0, `query=${query} must rank 0 outside rows`);
    assert.equal(delta.outsideCopied, 0, `query=${query} must copy 0 outside rows`);
  }
  core.close();
});

test("the_search_keeps_cross_workspace_order_opened_recency_and_early_stop_bounded", async () => {
  // wa (甲) precedes wc (丙) in /v1/me; both stations carry chats matching "发布".
  const sharedAndRest = [
    row({ id: "u1", session: "u1", thread: 201, title: "发布 普通一", lastActiveAt: 100 }),
    row({ id: "u2", session: "u2", thread: 202, title: "发布 普通二", lastActiveAt: 300 }),
    row({ id: "u3", session: "u3", thread: 203, title: "发布 普通三", lastActiveAt: 200 }),
    row({ id: "s1", session: "s1", thread: 204, title: "发布 共享一", lastActiveAt: 50, xshare: { to: ["ws"], write: false } }),
  ];
  {
    const { host, core, wire } = await setUp("admin", threadView(7, 3), sharedAndRest);
    wire.served.add("wa/a1").add("wc/c1");
    const ui = core.connect();
    // Mark u1 (oldest lastActiveAt) as most recently opened in wa so opened recency beats lastActiveAt.
    call(core, ui, 9, "client.focus", { visible: true, focused: true, chat: { station: "wa/a1", session: "u1" } });
    await host.settle();
    await host.time.pass(2500);
    await host.settle();
    const values = new Map<number, unknown>();
    const before = { ...work };
    subscribe(core, ui, 1, { topic: "search", scope: "ws", query: "发布", kind: "chat" });
    await host.settle();
    apply(host, values);
    const delta = workSince(before);
    const outside = v(values, 1).items.filter((i: J) => i.outside !== undefined);
    assert.deepEqual(
      outside.map((i: J) => [i.outsideWorkspace, i.id]),
      [["wa", "s1"], ["wc", "s1"], ["wa", "u1"]],
      JSON.stringify(outside),
    );
    assert.equal(delta.outsideCopied, 3, "only the 3 final outside items are copied");
    core.close();
  }
  // When wa alone fills all 3 shared slots, wc is skipped early without ranking its rows.
  const threeShared = [
    row({ id: "s1", session: "s1", thread: 301, title: "发布 共享1", lastActiveAt: 100, xshare: { to: ["ws"], write: false } }),
    row({ id: "s2", session: "s2", thread: 302, title: "发布 共享2", lastActiveAt: 300, xshare: { to: ["ws"], write: false } }),
    row({ id: "s3", session: "s3", thread: 303, title: "发布 共享3", lastActiveAt: 200, xshare: { to: ["ws"], write: false } }),
    row({ id: "s4", session: "s4", thread: 304, title: "发布 共享4", lastActiveAt: 50, xshare: { to: ["ws"], write: false } }),
  ];
  {
    const { host, core, wire } = await setUp("admin", threadView(7, 3), threeShared);
    wire.served.add("wa/a1").add("wc/c1");
    const ui = core.connect();
    call(core, ui, 9, "client.focus", { visible: true, focused: true, chat: { station: "wa/a1", session: "s4" } });
    await host.settle();
    await host.time.pass(2500);
    await host.settle();
    const values = new Map<number, unknown>();
    const before = { ...work };
    subscribe(core, ui, 1, { topic: "search", scope: "ws", query: "发布", kind: "chat" });
    await host.settle();
    apply(host, values);
    const delta = workSince(before);
    const outside = v(values, 1).items.filter((i: J) => i.outside !== undefined);
    assert.deepEqual(
      outside.map((i: J) => [i.outsideWorkspace, i.id]),
      [["wa", "s4"], ["wa", "s2"], ["wa", "s3"]],
      JSON.stringify(outside),
    );
    assert.ok(delta.outsideRanked <= 4, `stops after wa's 4 shared rows without ranking wc (got ${delta.outsideRanked})`);
    assert.equal(delta.outsideCopied, 3, "copies only the 3 chosen items");
    core.close();
  }
});

test("a_chat_already_shared_with_the_workspace_written_in_asks_nothing", async () => {
  const { host, core, wire } = await setUp("admin", threadView(7, 3), [row({ xshare: { to: ["ws"], write: false } })]);
  wire.served.add("wc/c1").add("wc/c2");
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "chatSearch", scope: "ws", query: "部", elsewhere: true, limit: 8 });
  await host.settle();
  await host.time.pass(2000);
  await host.settle();
  apply(host, values);
  const item = v(values, 1).items.find((i: J) => i.station === "wc/c1");
  assert.deepEqual(item.xshare, { to: ["ws"], write: false });
  call(core, ui, 2, "chat.ref", { station: item.station, id: item.id, title: item.title, base: ORIGIN, into: "ws" });
  await host.settle();
  const mark = answerOf(host, values, 2).ok.mark;
  call(core, ui, 3, "chat.outsideRefs", { station: "ws/st", text: mark });
  await host.settle();
  assert.deepEqual(answerOf(host, values, 3).ok.chats, []);
  // One whose row is not read: not shared, lest whom it is shared with be lost.
  call(core, ui, 4, "chat.xshareAdd", { station: "wc/c1", id: "nope", workspace: "ws" });
  await host.settle();
  assert.equal(answerOf(host, values, 4).error.code, "not_ready");
  core.close();
});


/// A chat's row as its station's sessions, threads and marks make it (station-fixture.ts `chatsOf`).
const row = (more: J = {}) => ({ id: "k1", session: "k1", thread: 7, title: "部署", agents: [], last: null, unread: false, mine: true, lastActiveAt: 1, connect: null, origin: null, ...more });

test("what_a_message_refers_to_is_shared_by_the_core_those_the_viewer_may_and_none_else", async () => {
  // An admin of 丙: may share its chats with W; a member (the test above) may not, and nothing is shared.
  for (const [roleC, shared] of [["admin", 1], ["member", 0]] as const) {
    const { host, core, wire } = await setUp("admin", threadView(7, 3), [row()], roleC);
    wire.served.add("wc/c1").add("wc/c2");
    const trusted: J[] = [];
    const bodies = shareAnswers(host, undefined, trusted);
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "chatSearch", scope: "ws", query: "部署", elsewhere: true, limit: 8 });
    await host.settle();
    await host.time.pass(2000);
    await host.settle();
    apply(host, values);
    const item = v(values, 1).items.find((i: J) => i.station === "wc/c1");
    call(core, ui, 2, "chat.ref", { station: item.station, id: item.id, title: item.title, base: ORIGIN, into: "ws" });
    await host.settle();
    const mark = answerOf(host, values, 2).ok.mark;
    if (roleC === "admin") {
      const local = core.inner.views.local;
      core.inner.data.putChat(item.station, row({ id: "different-id", session: "k1", thread: 9 }));
      local.askMove(item.station, ["k1"], "c2", 0);
      for (const [id, name, params] of [
        [11, "chat.xshareAdd", { station: item.station, id: "different-id", workspace: "ws" }],
        [12, "chat.outsideShare", { station: "ws/st", text: mark }],
      ] as const) {
        call(core, ui, id, name, params);
        await host.settle();
        assert.equal(answerOf(host, values, id).error?.code, "chat_moving", name);
      }
      assert.equal(bodies.length, 0);
      local.letGoMoveAsked(item.station, "k1");
      local.askMove("ws/st", ["k1"], "st2", 0);
    }
    call(core, ui, 3, "chat.outsideShare", { station: "ws/st", text: `看看 ${mark} 怎么说` });
    await host.settle();
    const done = answerOf(host, values, 3);
    assert.deepEqual(done.ok, { shared }, JSON.stringify(done));
    assert.equal(bodies.length, shared);
    if (shared) assert.deepEqual(bodies[0].add?.workspace, "ws");
    // Words with no mark: nothing to share.
    call(core, ui, 4, "chat.outsideShare", { station: "ws/st", text: "没有引用" });
    await host.settle();
    assert.deepEqual(answerOf(host, values, 4).ok, { shared: 0 });
    core.close();
  }
});

test("a_referred_chat_shared_already_but_its_workspace_not_told_yet_is_shared_again_from_the_editor", async () => {
  // 丙's chat says W is shared with already, but W was not told to trust 丙's station yet (kept from before).
  const { host, core, wire } = await setUp("admin", threadView(7, 3), [row({ xshare: { to: ["ws"], write: false } })], "admin");
  wire.served.add("wc/c1").add("wc/c2");
  const trusted: J[] = [];
  const bodies = shareAnswers(host, undefined, trusted);
  core.inner.data.put("xshareOwed", "wc", { owed: { "wc/c1\tk1": ["ws"] } });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "chatSearch", scope: "ws", query: "部署", elsewhere: true, limit: 8 });
  await host.settle();
  await host.time.pass(2000);
  await host.settle();
  apply(host, values);
  const item = v(values, 1).items.find((i: J) => i.station === "wc/c1");
  call(core, ui, 2, "chat.ref", { station: item.station, id: item.id, title: item.title, base: ORIGIN, into: "ws" });
  await host.settle();
  const mark = answerOf(host, values, 2).ok.mark;
  call(core, ui, 3, "chat.outsideRefs", { station: "ws/st", text: mark });
  await host.settle();
  assert.deepEqual(answerOf(host, values, 3).ok.chats.map((c: J) => c.station), ["wc/c1"], "still to share: W not told yet");
  call(core, ui, 4, "chat.outsideShare", { station: "ws/st", text: mark });
  await host.settle();
  assert.deepEqual(answerOf(host, values, 4).ok, { shared: 1 });
  assert.deepEqual(bodies.map((b) => b.add?.workspace), ["ws"]);
  assert.deepEqual(trusted.map((t) => [t.workspace, t.station]), [["wc", "c1"]], "W told to trust 丙's station");
  assert.equal(core.inner.data.record("xshareOwed", "wc"), undefined, "owed nothing once told");
  // Told: nothing left to share.
  call(core, ui, 5, "chat.outsideRefs", { station: "ws/st", text: mark });
  await host.settle();
  assert.deepEqual(answerOf(host, values, 5).ok.chats, []);
  core.close();
});

test("a_share_whose_new_workspace_was_not_told_is_finished_after_a_restart", async () => {
  const thread: J = threadView(7, 3);
  const s = await setUp("admin", thread);
  shareAnswers(s.host);
  s.wire.down.add("wc/c1");
  s.wire.down.add("wc/c2");
  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  call(s.core, ui, 1, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
  await s.host.settle();
  assert.equal(answerOf(s.host, values, 1).error.code, "unreached");
  // (its station keeps it shared with 丙 now, and says so of its thread as it is read again)
  thread.xshare = { to: [{ workspace: "wc", name: "丙" }], write: false };
  // Kept before its station was asked: there after the app starts again.
  s.core.close();
  const again = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => s.wire });
  await s.host.time.pass(500);
  s.wire.down.clear();
  const ui2 = again.connect();
  call(again, ui2, 2, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
  await s.host.settle();
  assert.ok("ok" in answerOf(s.host, values, 2));
  assert.deepEqual(s.wire.asked.slice(2).map((a) => a.station), ["wc/c1"], "丙 told after the restart");
  again.close();
});

test("incremental add preserves another recipient still awaiting registration", async () => {
  const { host, core, wire } = await setUp("admin", threadView(7, 3), [row()], "admin");
  try {
    wire.served.add("wc/c1").add("wc/c2");
    const targets = [{ workspace: "wa", name: "甲" }, { workspace: "ws", name: "W" }];
    shareAnswers(host, () => ({ xshare: { to: targets, write: false } }));
    const key = "wc/c1\tk1";
    core.inner.data.put("xshareOwed", "wc", { owed: { [key]: ["wa"] } });
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "chatSearch", scope: "ws", query: "部署", elsewhere: true, limit: 8 });
    await host.settle();
    await host.time.pass(2000);
    await host.settle();
    apply(host, values);
    const item = v(values, 1).items.find((i: J) => i.station === "wc/c1");
    call(core, ui, 2, "chat.xshareAdd", { station: "wc/c1", id: item.id, workspace: "ws", prefer: "ws/st" });
    await host.settle();
    assert.ok("ok" in answerOf(host, values, 2));
    assert.deepEqual(core.inner.data.record("xshareOwed", "wc"), { owed: { [key]: ["wa"] } });
  } finally {
    core.close();
  }
});

test("a_share_whose_owed_workspaces_cannot_be_written_down_asks_its_station_nothing", async () => {
  const { host, core, wire } = await setUp();
  const bodies = shareAnswers(host);
  const { SqlError } = await import("../src/host.ts");
  // (every commit refused: the disk full)
  const restore: (() => void)[] = [];
  for (const sql of host.sqls.values()) {
    const exec = sql.exec.bind(sql);
    sql.exec = (query: string) => {
      if (query === "COMMIT") throw new SqlError("database or disk is full", "full");
      return exec(query);
    };
    restore.push(() => (sql.exec = exec));
  }
  const ui = core.connect();
  const values = new Map<number, unknown>();
  call(core, ui, 1, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
  await host.settle();
  for (const r of restore) r();
  assert.equal(answerOf(host, values, 1).error?.code, "storage");
  assert.deepEqual(bodies, [], "its station not asked");
  assert.deepEqual(wire.asked, []);
  core.close();
});

test("a_share_whose_owed_workspaces_cannot_begin_to_be_written_asks_its_station_nothing", async () => {
  const { host, core, wire } = await setUp();
  const bodies = shareAnswers(host);
  const { SqlError } = await import("../src/host.ts");
  // (no write can begin: the disk full)
  const restore: (() => void)[] = [];
  for (const sql of host.sqls.values()) {
    const exec = sql.exec.bind(sql);
    sql.exec = (query: string) => {
      if (query === "BEGIN IMMEDIATE") throw new SqlError("database or disk is full", "full");
      return exec(query);
    };
    restore.push(() => (sql.exec = exec));
  }
  const ui = core.connect();
  const values = new Map<number, unknown>();
  call(core, ui, 1, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
  await host.settle();
  for (const r of restore) r();
  const reply = answerOf(host, values, 1);
  assert.deepEqual({ sourcePuts: bodies.length, targetPuts: wire.asked.length, storageError: reply?.error?.code }, { sourcePuts: 0, targetPuts: 0, storageError: "storage" });
  core.close();
});

test("overlapping_shares_leave_owed_what_the_later_asked", async () => {
  const { host, core, wire } = await setUp();
  try {
    const bodies = shareAnswers(host);
    wire.down.add("wc/c1").add("wc/c2");
    const values = new Map<number, unknown>();
    const ui = core.connect();
    const params = { station: "ws/st", session: "k1", thread: 7, write: false };
    const first = host.hold("/sessions/k1/xshare");
    call(core, ui, 501, "chat.xshare", { ...params, to: ["wa"] });
    await host.settle();
    const second = host.hold("/sessions/k1/xshare");
    call(core, ui, 502, "chat.xshare", { ...params, to: ["wa", "wc"] });
    await host.settle();
    assert.equal(bodies.length, 2);
    const key = "ws/st\tk1";
    assert.deepEqual(core.inner.data.record("xshareOwed", "ws"), { owed: { [key]: ["wa", "wc"] } });
    first();
    await host.settle();
    assert.ok("ok" in answerOf(host, values, 501));
    second();
    await host.settle();
    assert.equal(answerOf(host, values, 502).error?.code, "unreached");
    wire.down.clear();
    call(core, ui, 503, "chat.xshare", { ...params, to: ["wa", "wc"] });
    await host.settle();
    assert.ok("ok" in answerOf(host, values, 503));
    assert.equal(wire.asked.filter((req) => req.station.startsWith("wc/")).length, 3, "2 failures then 1 successful registration");
  } finally {
    core.close();
  }
});

test("a_later_sharing_stays_shown_after_an_earlier_answer_comes_last", async () => {
  const { host, core } = await setUp();
  try {
    const accepted = shareAnswers(host);
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "chat", station: "ws/st", thread: 7 });
    await host.settle();
    const params = { station: "ws/st", session: "k1", thread: 7, write: false };
    const older = host.hold("/sessions/k1/xshare");
    call(core, ui, 501, "chat.xshare", { ...params, to: ["wa"] });
    await host.settle();
    call(core, ui, 502, "chat.xshare", { ...params, to: ["wa", "wc"] });
    await host.settle();
    assert.ok("ok" in answerOf(host, values, 502));
    const shown = () => v(values, 1).xshare.to.map((w: J) => w.workspace);
    assert.deepEqual(shown(), ["wa", "wc"]);
    older();
    await host.settle();
    assert.ok("ok" in answerOf(host, values, 501));
    assert.deepEqual(accepted.at(-1)?.to.map((w: J) => w.workspace), ["wa", "wc"]);
    assert.deepEqual(shown(), ["wa", "wc"], "the most recently accepted sharing stays visible");
  } finally {
    core.close();
  }
});

test("a_share_of_an_account_kept_in_memory_alone_asks_its_station_nothing", async () => {
  const { NodeSql } = await import("../src/hosts/node-sql.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { SqlError } = await import("../src/host.ts");
  const { host, core, wire } = await setUp(undefined, undefined, undefined, undefined, (h) => {
    h.memoryDb = () => new NodeSql(new DatabaseSync(":memory:"));
    const open = h.openDb.bind(h);
    const busy = () => {
      throw new SqlError("database is locked", "busy");
    };
    h.openDb = (name) => (name.startsWith("account-") ? Effect.succeed({ exec: busy, all: busy, run: busy, close() {} }) : open(name));
  });
  try {
    const owner = core.inner.workspaces.owner("ws")!;
    assert.equal(core.inner.data.notes.get(owner)?.kind, "busy");
    const db = core.inner.data.db(owner);
    assert.ok(db);
    assert.equal(core.inner.data.isPersistentDb(db), false);
    const sources = shareAnswers(host);
    const ui = core.connect();
    call(core, ui, 701, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wa"], write: false });
    await host.settle();
    const r = answerOf(host, new Map(), 701);
    assert.deepEqual([sources.length, wire.asked.length, r?.error?.code], [0, 0, "storage"]);
  } finally {
    core.close();
  }
});

test("a_successful_share_remains_visible_when_the_later_change_is_refused", async () => {
  const { host, core } = await setUp();
  try {
    const accepted = shareAnswers(host);
    const { SqlError } = await import("../src/host.ts");
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "chat", station: "ws/st", thread: 7 });
    await host.settle();
    const params = { station: "ws/st", session: "k1", thread: 7, write: false };
    const deliverFirst = host.hold("/sessions/k1/xshare");
    call(core, ui, 501, "chat.xshare", { ...params, to: ["wa"] });
    await host.settle();
    const restore: (() => void)[] = [];
    for (const sql of host.sqls.values()) {
      const exec = sql.exec.bind(sql);
      sql.exec = (query: string) => {
        if (query === "BEGIN IMMEDIATE") throw new SqlError("database or disk is full", "full");
        return exec(query);
      };
      restore.push(() => {
        sql.exec = exec;
      });
    }
    call(core, ui, 502, "chat.xshare", { ...params, to: ["wa", "wc"] });
    await host.settle();
    for (const reset of restore) reset();
    assert.equal(answerOf(host, values, 502).error.code, "storage");
    deliverFirst();
    await host.settle();
    assert.ok("ok" in answerOf(host, values, 501));
    assert.deepEqual(accepted.map((body) => body.to.map((w: J) => w.workspace)), [["wa"]]);
    assert.deepEqual(v(values, 1).xshare.to.map((w: J) => w.workspace), ["wa"]);
  } finally {
    core.close();
  }
});

test("a_row_offers_in_its_menu_what_its_page_does_sharing_it_and_a_picture_of_it", async () => {
  // The viewer (a@x.com) as a member, its starter, an admin, a read-only member: a row's mayShare and mayPublish as its
  // page's xshare.may and publish.may (its whole row's, `chatRow`, as its menu reads it; the list's rows say none).
  const cases = [["member", "b@x.com", false, true], ["member", "a@x.com", true, true], ["admin", "b@x.com", true, true], ["viewer", "b@x.com", false, false]] as const;
  for (const [role, starter, share, publish] of cases) {
    const thread = { ...threadView(7, 3), creator: { id: starter, name: "s", via: "cloud" }, createdBy: starter };
    const { host, core } = await setUp(role, thread, [row({ creator: { id: starter, name: "s", via: "cloud" } })]);
    const ui = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "chatRow", station: "ws/st", session: "k1" });
    subscribe(core, ui, 2, { topic: "chat", station: "ws/st", thread: 7 });
    await host.settle();
    await host.time.pass(500);
    await host.settle();
    apply(host, values);
    const item = v(values, 1);
    assert.equal(item.thread, 7);
    const page = v(values, 2);
    assert.equal(item.mayShare === true, share, `${role} ${starter}: mayShare`);
    assert.equal(item.mayShare === true, page.xshare.may, `${role} ${starter}: as its page's`);
    assert.equal(item.mayPublish === true, publish, `${role} ${starter}: mayPublish`);
    assert.equal(item.mayPublish === true, page.publish.may, `${role} ${starter}: as its page's`);
    core.close();
  }
});

test("otherWorkspaces_off_still_reads_and_temporarily_holds_target_workspace_for_xshare", async () => {
  const { host, core, wire } = await setUp("admin", threadView(7, 3), undefined, "member");
  try {
    const bodies = shareAnswers(host);
    const ui = core.connect();
    const values = new Map<number, unknown>();
    // Disable otherWorkspaces and focus `ws` only so `wc` is NOT linked by normal focus/otherWorkspaces policy.
    call(core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
    call(core, ui, 2, "client.focus", { workspace: "ws", active: true });
    await host.settle();
    assert.equal(core.inner.stations.linksWorkspace("wc"), false, "otherWorkspaces=off must not link unfocused wc");
    const askedBefore = wire.asked.length;
    let heldDuringRequest = false;
    const origRequest = wire.request.bind(wire);
    wire.request = (station, head, body) => {
      if (station.workspace === "wc" && head.path.endsWith("/xshare/hosts")) {
        heldDuringRequest = core.inner.stations.linksWorkspace("wc");
      }
      return origRequest(station, head, body);
    };
    call(core, ui, 3, "chat.xshare", { station: "ws/st", session: "k1", thread: 7, to: ["wc"], write: false });
    await host.settle();
    const reply = answerOf(host, values, 3);
    assert.ok("ok" in reply, `expected ok, got ${JSON.stringify(reply)}`);
    assert.equal(bodies.length, 1);
    assert.equal(wire.asked.length, askedBefore + 1);
    assert.equal(wire.asked[askedBefore]!.station, "wc/c1");
    assert.equal(heldDuringRequest, true, "target workspace must be temporarily held linked during /xshare/hosts");
    assert.equal(core.inner.stations.linksWorkspace("wc"), false, "hold must be released once xshare finishes");
  } finally {
    core.close();
  }
});
