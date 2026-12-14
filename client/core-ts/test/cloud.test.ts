// The Rust core's cloud.rs, status.rs, workspace.rs, ops.rs and trace.rs tests, ported.
import { Effect } from "effect";
import { run } from "./run.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Accounts, STORAGE_KEY } from "../src/accounts.ts";
import { Cloud } from "../src/cloud.ts";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { request } from "../src/ops.ts";
import { laterSleep, Runner } from "../src/runtime.ts";
import { RELAY, Status, stationWhat, value } from "../src/status.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { TRACES, queryKeys, route } from "../src/route.ts";
import { EXPORT_MS, Kind, RETRY_MAX_MS, Tracer } from "../src/trace.ts";
import { ofAddress, Workspaces } from "../src/workspace.ts";
import * as brand from "../src/brand.ts";
import { cloudError, readCredential, type Credential } from "../src/cloud.ts";
import { parseJson } from "../src/util.ts";

holdLanguage();

async function cloud(host: FakeHost) {
  host.store(STORAGE_KEY, [{ sub: "s", email: "s@x.com", name: "", picture: "", access: "tok", refresh: "ref", access_expires: host.nowMs() / 1000 + 3600 }]);
  const runner = new Runner(host.time.clock);
  return new Cloud(host, await run(Accounts.load(host)), new Tracer(host, runner, 1), new Status(host, runner));
}
const header = (r: { headers: [string, string][] }, name: string) => r.headers.find(([k]) => k === name)?.[1];

test("request_adds_the_token_and_json", async () => {
  const host = new FakeHost();
  host.onFetch(() => jsonResponse(200, { ok: true }));
  const c = await cloud(host);
  assert.deepEqual(await run(c.me("s")), { ok: true });
  await run(c.request("s", "PATCH", "/v1/workspaces/w", { name: "新" }));
  const [a, b] = host.requests;
  assert.deepEqual([a.method, a.url], ["GET", "https://stillfail.test/v1/me"]);
  assert.equal(header(a, "authorization"), "Bearer tok");
  assert.equal(header(a, "content-type"), undefined);
  assert.equal(a.body, null);
  assert.equal(header(b, "content-type"), "application/json");
  assert.deepEqual(parseJson(b.body!), { name: "新" });
});

test("errors_map_to_codes_and_messages", async () => {
  const host = new FakeHost();
  host.onFetch((req) => {
    const last = req.url.split("/").pop();
    if (last === "known") return jsonResponse(404, { error: "workspace_not_found" });
    if (last === "unknown") return jsonResponse(409, { error: "something_new" });
    return { status: 502, headers: [], body: new TextEncoder().encode("<html>bad gateway") };
  });
  const c = await cloud(host);
  const err = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return (e as CoreError).toJSON();
    }
    throw new Error("ok");
  };
  assert.deepEqual(await err(run(c.request("s", "GET", "/v1/known", null))), { code: "workspace_not_found", message: "找不到此 workspace，或你已不在其中", status: 404 });
  assert.deepEqual(await err(run(c.request("s", "GET", "/v1/unknown", null))), { code: "something_new", message: "something_new", status: 409 });
  assert.deepEqual(await err(run(c.request("s", "GET", "/v1/html", null))), { code: "http_502", message: "http_502", status: 502 });
  assert.equal((await err(run(c.me("nobody")))).code, "signed_out");
  assert.equal(host.requests.length, 3);
});

test("a_credential_is_asked_for_the_device", async () => {
  const host = new FakeHost();
  host.onFetch(() => jsonResponse(200, { credential: "c", issued_at: 1.0, expires_at: 10.0, relay_url: "https://relay" }));
  const c = await cloud(host);
  const credential = await run(c.credential("s", "ws 1", "dev-key"));
  assert.deepEqual([credential.credential, credential.expires_at], ["c", 10]);
  const r = host.requests[0];
  assert.deepEqual([r.method, r.url], ["POST", "https://stillfail.test/v1/workspaces/ws%201/credential"]);
  assert.deepEqual(parseJson(r.body!), { device: "dev-key" });
});

test("a_credential_brings_its_relay_token_where_the_cloud_gives_one", async () => {
  const host = new FakeHost();
  host.onFetch(() => jsonResponse(200, { credential: "c", issued_at: 1.0, expires_at: 10.0, relay_url: "https://relay", relay_token: "rt", relay_token_expires_at: 20 }));
  const c = await cloud(host);
  const credential = await run(c.credential("s", "ws", "dev-key"));
  assert.deepEqual([credential.relay_token, credential.relay_token_expires_at], ["rt", 20]);
  // (a cloud from before gives none; one malformed is left out, the credential kept)
  assert.equal((readCredential({ credential: "c", issued_at: 1, expires_at: 10, relay_url: "r" }) as Credential).relay_token, undefined);
  assert.equal((readCredential({ credential: "c", issued_at: 1, expires_at: 10, relay_url: "r", relay_token: 5, relay_token_expires_at: 20 }) as Credential).relay_token, undefined);
});

test("what_the_core_says_names_the_channels_product", () => {
  for (const [on, name] of [[false, "still.fail"], [true, "youdid.wtf"]] as const) {
    brand.setTestChannel(on);
    assert.equal(cloudError("invalid_email", 400).message, `请填写对方登录 ${name} 所用的邮箱`);
  }
  brand.setTestChannel(false);
});

test("says_nothing_until_a_wait_is_slow_then_what_and_how_fast", () => {
  const host = new FakeHost();
  const status = new Status(host, new Runner(host.time.clock));
  status.setNames((a) => (a === "ws/s1" ? "studio" : null));
  const wait = status.begin({ station: "ws/s1" }, stationWhat("GET", "/threads/3/entries?limit=50"), false);
  assert.equal((status.value() as { state: unknown }).state, null);
  status.skew += 3_000;
  const v = () => status.value() as { state: unknown; text: string; items: { detail: string; text: string }[] };
  assert.equal(v().text, "studio 读取对话 · 3 秒");
  assert.equal(v().items[0].detail, "已等待 3 秒，尚未收到数据");
  wait.received(300 * 1024);
  assert.equal(v().items[0].detail, "已接收 300 KB，用时 3 秒");
  assert.equal(v().text, "studio 读取对话 · 3 秒 · 300 KB/s");
  wait.end();
  assert.equal(v().state, null);
});

/// 2026-11-03: the splash said 「无法打开本机数据…· 共 4 项 · 172 KB/s」 under 正在读取你的 workspace. What is read is its
/// bar's; its lines are only what lasts and is why it is slow.
test("a_loading_pages_lines_are_only_what_lasts", () => {
  const host = new FakeHost();
  const status = new Status(host, new Runner(host.time.clock));
  status.setNames((a) => (a === "ws/s1" ? "studio" : null));
  const lines = () => (status.value() as { lines: string[] }).lines;
  status.begin({ station: "ws/s1" }, stationWhat("GET", "/threads"), false).received(1536 * 1024);
  status.begin(RELAY, "连接", true);
  status.skew += 3_000;
  assert.deepEqual(lines(), []);
  status.setDb(new Map([["a", { kind: "failed", detail: "disk I/O error" }]]));
  assert.deepEqual(lines(), ["本机数据无法打开，只能从网络读取"]);
});

test("a_connection_goes_first_and_a_socket_down_is_trouble", () => {
  const host = new FakeHost();
  const status = new Status(host, new Runner(host.time.clock));
  status.begin({ station: "ws/s1" }, "读取对话", false);
  status.begin(RELAY, "连接", true);
  status.skew += 2_500;
  const v = () => status.value() as { state: unknown; text: string; items: { text: string }[] };
  assert.equal(v().state, "slow");
  assert.equal(v().text, "正在连接 relay · 2 秒 · 共 2 项");
  assert.equal(v().items[1].text, "读取对话");
  const now = status.now();
  status.socketDown("a", "网络错误", now + 4_000);
  assert.equal(v().state, "slow", "not yet: it may be back at once");
  status.skew += 2_000;
  assert.equal(v().state, "trouble");
  assert.equal(v().text, "无法连接 still.fail cloud，2 秒后重试 · 共 3 项");
  status.socketDown("a", "网络错误", now + 8_000);
  assert.equal(v().items[0].text, "无法连接 still.fail cloud，6 秒后重试（第 2 次）");
  status.socketUp("a");
  assert.equal(v().state, "slow");
});

test("a_workspaces_status_is_its_own_waits_its_accounts_socket_and_the_relay", () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const [w1, w2, device] = [new Status(host, runner), new Status(host, runner), new Status(host, runner)];
  w1.begin({ station: "w1/s" }, "读取对话", false);
  device.begin({ cloud: true }, "读取 workspace", false);
  device.begin(RELAY, "连接", true);
  const now = device.now();
  device.socketDown("a1", "网络错误", now + 9_000);
  device.socketDown("a2", "网络错误", now + 4_000);
  for (const s of [w1, w2, device]) s.skip(2_500);
  const texts = (v: unknown) => (v as { items: { text: string }[] }).items.map((i) => i.text);
  assert.deepEqual(texts(value([[w2, "all"], [device, { for: ["a2"] }]])), ["无法连接 still.fail cloud，2 秒后重试", "正在连接 relay"]);
  assert.deepEqual(texts(value([[w1, "all"], [device, { for: ["a1"] }]])), ["无法连接 still.fail cloud，7 秒后重试", "正在连接 relay", "读取对话"]);
  assert.deepEqual(texts(value([[w2, "all"], [device, { for: [] }]])), ["正在连接 relay"]);
  assert.deepEqual(texts(value([[w1, "all"], [w2, "all"], [device, "all"]])), ["无法连接 still.fail cloud，2 秒后重试", "正在连接 relay", "读取对话", "still.fail cloud 读取 workspace"]);
});

/// one station in two workspaces, named the same in each. Said together (the `status` topic of
/// no workspace), each wait says its workspace; apart, they were one line.
test("said_together_each_workspaces_stations_are_said_with_its_name", () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const [w1, w2] = [new Status(host, runner), new Status(host, runner)];
  for (const s of [w1, w2]) s.setNames((a) => (a.endsWith("/s") ? "studio" : null));
  w1.begin({ station: "w1/s" }, "读取对话", false);
  w2.begin({ station: "w2/s" }, "读取对话", false);
  for (const s of [w1, w2]) s.skip(2_500);
  const texts = (v: unknown) => (v as { items: { text: string }[] }).items.map((i) => i.text);
  assert.deepEqual(texts(value([[w1, "all", "Team A"], [w2, "all", "Team B"]])), ["studio · Team A 读取对话", "studio · Team B 读取对话"]);
  assert.deepEqual(texts(value([[w1, "all"], [w2, "all"]])), ["studio 读取对话 ×2"]);
});

test("waits_that_say_the_same_are_one_line_with_how_many", () => {
  const host = new FakeHost();
  const status = new Status(host, new Runner(host.time.clock));
  status.setNames((a) => (a === "ws/s1" ? "studio" : null));
  for (let i = 0; i < 12; i++) status.begin({ station: "ws/s1" }, stationWhat("GET", `/preview/${i}`), false);
  status.skew += 2_000;
  status.begin({ station: "ws/s1" }, stationWhat("GET", "/overview"), false);
  status.skew += 2_000;
  const v = status.value() as { text: string; items: { text: string; detail: string }[] };
  assert.deepEqual(v.items.map((i) => i.text), ["studio 读取网页服务 ×12", "studio 读取 station 概况"]);
  assert.equal(v.items[0].detail, "已等待 4 秒，尚未收到数据");
  assert.equal(v.text, "studio 读取网页服务 ×12 · 4 秒 · 共 13 项");
});

test("a_station_is_in_the_workspace_its_address_names", () => {
  assert.equal(ofAddress("ws/st"), "ws");
  const host = new FakeHost();
  const workspaces = new Workspaces(host, new Runner(host.time.clock));
  assert.equal(workspaces.ofStation("ws/a"), workspaces.ofStation("ws/b"));
  assert.notEqual(workspaces.ofStation("ws/a"), workspaces.ofStation("other/a"));
  workspaces.setOwners(new Map([["ws", "s1"]]));
  assert.equal(workspaces.owner("ws"), "s1");
  assert.equal(workspaces.owner("other"), null);
  workspaces.setOwners(new Map());
  assert.equal(workspaces.owner("ws"), null);
});

const req = (name: string, params: unknown) => request(name, params)!;

test("operations_make_their_requests", () => {
  let r = req("job.stop", { station: "w/s", id: "job 1" });
  assert.deepEqual([r.target, r.method, r.path, r.body], [{ station: "w/s" }, "POST", "/jobs/job%201/stop", null]);
  r = req("session.settings", { station: "ws/st", key: "k", model: "m", profile: null });
  assert.deepEqual(r.body, { model: "m", profile: null });
  r = req("workspace.setRole", { account: "a", workspace: "w1", member: "x@y.z", role: "admin" });
  assert.deepEqual([r.target, r.method, r.path], [{ cloud: "a" }, "PATCH", "/v1/workspaces/w1/members/x%40y.z"]);
  assert.equal(req("invitation.accept", { account: "a", token: "t" }).path, "/v1/invitations/accept");
  r = req("software.channel", { station: "w/s", channel: "beta" });
  assert.deepEqual([r.target, r.method, r.path, r.body], [{ station: "w/s" }, "POST", "/updates/channel", { channel: "beta" }]);
  r = req("software.auto", { station: "w/s", on: true });
  assert.deepEqual([r.method, r.path, r.body], ["POST", "/updates/auto", { on: true }]);
});

test("pinning_a_chat_goes_by_its_session", () => {
  const r = req("chat.pin", { station: "ws/st", session: "chat:c-1", pinned: true });
  assert.deepEqual([r.method, r.path], ["PUT", "/sessions/chat%3Ac-1/pin"]);
  assert.equal(req("chat.pin", { station: "ws/st", session: "k", pinned: false }).method, "DELETE");
});

test("a_decision_is_dismissed_on_its_chats_thread", () => {
  const r = req("decision.dismiss", { station: "ws/st", thread: 7, seq: 4 });
  assert.deepEqual([r.target, r.method, r.path, r.body], [{ station: "ws/st" }, "PUT", "/threads/7/dismissed", { n: 4 }]);
  assert.throws(() => request("decision.dismiss", { station: "ws/st", thread: 7 }));
});

test("archiving_a_chat_falls_back_to_its_session", () => {
  const r = req("chat.archive", { station: "ws/st", thread: 7, session: "k", archived: true });
  assert.deepEqual([r.method, r.path], ["POST", "/threads/7/archive"]);
  const f = r.fallback!;
  assert.deepEqual([f.method, f.path, f.effect], ["POST", "/sessions/k/archive", { kind: "session", key: "k" }]);
  const r2 = req("chat.archive", { station: "ws/st", session: "k", archived: false });
  assert.deepEqual([r2.method, r2.path, r2.fallback], ["DELETE", "/sessions/k/archive", null]);
});

test("renaming_a_chat_names_its_thread_or_its_session", () => {
  let r = req("chat.rename", { station: "ws/st", thread: 7, session: "k", title: "值班" });
  assert.deepEqual([r.method, r.path, r.body], ["PUT", "/threads/7/title", { title: "值班" }]);
  r = req("chat.rename", { station: "ws/st", session: "k", title: "" });
  assert.deepEqual([r.method, r.path, r.body], ["POST", "/sessions/k/title", { title: "" }]);
});

test("regenerating_a_chat_title_asks_its_thread", () => {
  const r = req("chat.regenerateTitle", { station: "ws/st", thread: 7 });
  assert.deepEqual([r.method, r.path, r.body], ["POST", "/threads/7/regenerate-title", null]);
});

test("unknown_names_and_missing_params", () => {
  assert.equal(request("nothing.here", {}), null);
  assert.equal(request("station.request", {}), null);
  assert.throws(() => request("job.stop", { station: "ws/st" }));
});

test("routes_hide_ids_and_queries", () => {
  assert.equal(route("/admin/api/threads/42/messages?before=9&limit=50"), "/admin/api/threads/:id/messages");
  assert.equal(route("/admin/api/sessions/slack:T1:C1:1790000000.0001/live?from=3"), "/admin/api/sessions/:id/live");
  assert.equal(route("/admin/api/sessions/abc/files?name=报告.pdf"), "/admin/api/sessions/:id/files");
  assert.equal(route("/admin/api/profiles/cc/check"), "/admin/api/profiles/:id/check");
  assert.equal(route("/v1/workspaces/01J8ZK4Q3M5N6P7R8S9T0V1W2X/stations/9f3a"), "/v1/workspaces/:id/stations/:id");
  assert.equal(route("/v1/invitations/preview"), "/v1/invitations/preview");
  assert.equal(route("/admin/api/events"), "/admin/api/events");
});

test("query_keys_name_the_read_without_its_values", () => {
  assert.equal(queryKeys("/admin/api/threads/42/entries?after=9&limit=50"), "after,limit");
  assert.equal(queryKeys("/admin/api/threads/42/entries?from=7&to=7"), "from,to");
  assert.equal(queryKeys("/admin/api/sessions/abc/files?name=报告.pdf&name=b#x"), "name");
  assert.equal(queryKeys("/admin/api/threads/42/entries?limit=50&"), "limit");
  assert.equal(queryKeys("/admin/api/events"), "");
  assert.equal(queryKeys("/admin/api/events#a?b=1"), "");
  // (a preview's query is the service's behind it: none of it named)
  assert.equal(queryKeys("/admin/api/preview/5180/accounts/budget.pdf?access=demo"), "");
  assert.equal(queryKeys("/preview/5180/x?sk_live_secret"), "");
});

function exported(bodies: unknown[]) {
  return bodies.flatMap((b) => (b as { resourceSpans: { scopeSpans: { spans: Record<string, unknown>[] }[] }[] }).resourceSpans[0].scopeSpans[0].spans);
}

test("spans_nest_and_go_out_in_one_batch", async () => {
  const host = new FakeHost();
  const tracer = new Tracer(host, new Runner(host.time.clock), 1);
  const bodies: unknown[] = [];
  tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const root = tracer.root("chat.open", Kind.Internal);
  root.set("stillfail.station", "st");
  const context = root.context;
  // A child under the root's context, handed on after an await.
  await Promise.resolve();
  const child = tracer.span("GET /admin/api/threads", Kind.Client, context);
  child.set("http.response.status_code", 200);
  child.end();
  assert.equal(tracer.current(), null);
  tracer.span("GET /admin/api/overview", Kind.Client).end();
  root.end();
  assert.equal(bodies.length, 0);
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.equal(bodies.length, 1);
  const spans = exported(bodies);
  assert.deepEqual(spans.map((s) => s.name), ["GET /admin/api/threads", "GET /admin/api/overview", "chat.open"]);
  const [c, other, r] = spans;
  assert.equal(c.traceId, r.traceId);
  assert.equal(c.parentSpanId, r.spanId);
  assert.notEqual(other.traceId, r.traceId);
  assert.equal(r.parentSpanId, undefined);
  assert.deepEqual((c.attributes as unknown[])[0], { key: "http.response.status_code", value: { intValue: "200" } });
  assert.deepEqual((r.attributes as unknown[])[0], { key: "stillfail.station", value: { stringValue: "st" } });
  const [start, end] = [BigInt(r.startTimeUnixNano as string), BigInt(r.endTimeUnixNano as string)];
  assert.ok(end >= start && start > 1_700_000_000_000_000_000n);
  assert.equal(context.traceparent(), `00-${r.traceId}-${r.spanId}-01`);
});

/// The settings' 发送使用统计和错误报告 off: this device sends no trace of its own, waiting ones dropped, and its requests
/// say they are not recorded; on again, they go out again.
test("traces_follow_the_reports_switch", async () => {
  const host = new FakeHost();
  const tracer = new Tracer(host, new Runner(host.time.clock), 1);
  const bodies: unknown[] = [];
  tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  tracer.root("waiting", Kind.Internal).end();
  tracer.setOn(false);
  const root = tracer.root("chat.open", Kind.Internal);
  tracer.span("GET /admin/api/threads", Kind.Client, root.context).end();
  root.end();
  tracer.always("client.wake", Kind.Internal).end();
  assert.match(root.context.traceparent(), /-00$/);
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.equal(bodies.length, 0);
  tracer.setOn(true);
  tracer.root("mesh.connect", Kind.Internal).end();
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.deepEqual(exported(bodies).map((s) => s.name), ["mesh.connect"]);
});

/// A batch already on its way as the switch goes off, and failing: never sent again, nor what failed before it.
test("a_batch_that_failed_as_the_switch_went_off_is_never_sent_again", async () => {
  const host = new FakeHost();
  const tracer = new Tracer(host, new Runner(host.time.clock), 1);
  let tried = 0;
  // (each try takes a second and fails: the network down)
  tracer.setExport(() => Effect.andThen(Effect.sync(() => void tried++), Effect.andThen(laterSleep(1_000), Effect.fail("offline"))));
  tracer.root("station.reconnect", Kind.Internal).end();
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.equal(tried, 1, "on its way");
  tracer.setOn(false);
  await host.time.pass(RETRY_MAX_MS * 3, 1_000);
  assert.equal(tried, 1, "failed, it is let go, not tried again");
  // Failed while on, then off before its retry: not sent either.
  const again = new Tracer(host, new Runner(host.time.clock), 1);
  let sent = 0;
  again.setExport(() => Effect.andThen(Effect.sync(() => void sent++), Effect.fail("offline")));
  again.root("station.reconnect", Kind.Internal).end();
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.equal(sent, 1);
  again.setOn(false);
  await host.time.pass(RETRY_MAX_MS * 3, 1_000);
  assert.equal(sent, 1);
  // On again: what was dropped stays dropped.
  const bodies: unknown[] = [];
  again.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  again.setOn(true);
  again.root("mesh.connect", Kind.Internal).end();
  await host.time.pass(RETRY_MAX_MS + EXPORT_MS, 100);
  assert.deepEqual(exported(bodies).map((s) => s.name), ["mesh.connect"]);
});

/// A core just started, its app not yet having said what its settings say (`client.reports`): its spans are kept here,
/// its requests ask nothing to be recorded (`-00`); told on, what was kept goes; told off, it is dropped.
test("before_it_is_told_a_device_keeps_its_traces_and_its_requests_say_unrecorded", async () => {
  for (const told of [true, false]) {
    const host = new FakeHost();
    const tracer = new Tracer(host, new Runner(host.time.clock), 1, TRACES, null);
    const bodies: unknown[] = [];
    tracer.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
    const root = tracer.root("station.connect", Kind.Internal);
    const child = tracer.span("GET /admin/api/threads", Kind.Client, root.context);
    assert.match(child.context.traceparent(), /-00$/, "its requests say they are not recorded");
    child.end();
    root.end();
    const wake = tracer.always("client.wake", Kind.Internal);
    assert.match(wake.context.traceparent(), /-00$/);
    wake.end();
    await host.time.pass(EXPORT_MS * 4, 100);
    assert.equal(bodies.length, 0, "kept, not sent, before it is told");
    tracer.setOn(told);
    await host.time.pass(EXPORT_MS + 20, 100);
    if (told) {
      assert.deepEqual(exported(bodies).map((s) => s.name), ["GET /admin/api/threads", "station.connect", "client.wake"]);
      assert.match(tracer.root("chat.open", Kind.Internal).context.traceparent(), /-01$/, "told on: recorded where they go too");
    }
    else {
      assert.equal(bodies.length, 0, "told off: dropped");
      tracer.setOn(true);
      await host.time.pass(EXPORT_MS + 20, 100);
      assert.equal(bodies.length, 0, "dropped for good");
    }
  }
});

/// 2026-11-07: a phone's failed reconnects, sent as its network was down, never reached the traces.
test("a_batch_that_did_not_go_out_goes_with_the_next", async () => {
  const host = new FakeHost();
  const tracer = new Tracer(host, new Runner(host.time.clock), 1);
  const bodies: unknown[] = [];
  let down = 2;
  tracer.setExport((b) => (down-- > 0 ? Effect.fail("offline") : Effect.sync(() => void bodies.push(parseJson(b)))));
  tracer.root("station.reconnect", Kind.Internal).end();
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.equal(bodies.length, 0);
  tracer.root("mesh.connect", Kind.Internal).end();
  // Tried again later and later while none goes out: not at EXPORT_MS, at twice it.
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.equal(bodies.length, 0);
  await host.time.pass(EXPORT_MS, 100);
  assert.equal(bodies.length, 0);
  await host.time.pass(4 * EXPORT_MS + 20, 100);
  assert.equal(bodies.length, 1);
  assert.deepEqual(exported(bodies).map((s) => s.name), ["station.reconnect", "mesh.connect"]);
  // Going out again: the next waits EXPORT_MS, and nothing is sent twice.
  tracer.root("chat.open", Kind.Internal).end();
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.deepEqual(exported(bodies).map((s) => s.name), ["station.reconnect", "mesh.connect", "chat.open"]);
});

test("nothing_is_recorded_when_off_and_a_dropped_span_is_cancelled", async () => {
  const host = new FakeHost();
  const off = new Tracer(host, new Runner(host.time.clock), 0);
  const bodies: unknown[] = [];
  off.setExport((b) => Effect.sync(() => void bodies.push(parseJson(b))));
  const root = off.root("chat.send", Kind.Internal);
  assert.ok(root.context.traceparent().endsWith("-00"));
  off.enter(root.context, () => off.span("POST /admin/api/threads/1/messages", Kind.Client).end());
  root.end();
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.equal(bodies.length, 0);
  assert.deepEqual(host.time.sleeps, []);
  const on = new Tracer(host, new Runner(host.time.clock), 1, TRACES);
  const onBodies: unknown[] = [];
  on.setExport((b) => Effect.sync(() => void onBodies.push(parseJson(b))));
  on.root("chat.open", Kind.Internal).cancel();
  await host.time.pass(EXPORT_MS + 20, 100);
  assert.deepEqual((exported(onBodies)[0].attributes as unknown[])[0], { key: "stillfail.cancelled", value: { boolValue: true } });
});

test("L4ES workspace operations go to the connect, binding and serverless station routes", () => {
  const at = { account: "owner", workspace: "workspace" };
  const connect = request("workspace.connectL4es", at);
  assert.deepEqual([connect?.method, connect?.path, connect?.target, connect?.body], ["POST", "/v1/workspaces/workspace/l4es/connect", { cloud: "owner" }, {}]);
  const finish = request("workspace.finishL4es", { ...at, code: "the-code", state: "the-state" });
  assert.deepEqual([finish?.method, finish?.path, finish?.target, finish?.body], ["POST", "/v1/workspaces/workspace/l4es/finish", { cloud: "owner" }, { code: "the-code", state: "the-state" }]);
  const del = request("workspace.deleteL4es", at);
  assert.deepEqual([del?.method, del?.path, del?.body], ["DELETE", "/v1/workspaces/workspace/l4es", null]);
  const add = request("workspace.addServerless", { ...at, size: "large" });
  assert.deepEqual([add?.method, add?.path, add?.body], ["POST", "/v1/workspaces/workspace/serverless-stations", { size: "large" }]);
  const gone = request("workspace.deleteServerless", { ...at, id: "0a1b2c3d4e" });
  assert.deepEqual([gone?.method, gone?.path, gone?.body], ["DELETE", "/v1/workspaces/workspace/serverless-stations/0a1b2c3d4e", null]);
  assert.equal(request("workspace.deleteServerless", { ...at, id: "0a1b2c3d4e", force: true })?.path, "/v1/workspaces/workspace/serverless-stations/0a1b2c3d4e?force=1");
  assert.deepEqual(request("workspace.finishL4es", { ...at, code: "c", state: "s", iss: "https://l4es.example" })?.body, { code: "c", state: "s", iss: "https://l4es.example" });
});
