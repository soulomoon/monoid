// The station transport through a hub (src/mesh/hub-transport.ts, hub-client.ts) against the mock hub
// (test/mock-hub.ts): requests asked and told through it reach the same PeerBus handlers a stream's do, bytes and the
// roster stay on iroh, a station asleep is told through its mailbox and given each message once, and a station with
// no hub configured has none.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BYTES, NoLink, PeerBus, Refused, type PeerCall } from "../src/mesh/bus.ts";
import { HubClient, generateHubPqKey, type HubPqKey } from "../src/mesh/hub-client.ts";
import { FANOUT_METHODS, HUB_PEER, TELL_METHODS, hubSettingsOf, hubUrl } from "../src/mesh/hub-protocol.ts";
import { attachHubInbound, irohOnly, wrapPeerCallWithHub } from "../src/mesh/hub-transport.ts";
import { MockHub, manualTimers, settle } from "./mock-hub.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

/// A station `id` on `hub`: its client, its PeerBus (what answers requests to it), and its transport over the hub with
/// a fake iroh beneath (what went by iroh, recorded).
function station(hub: MockHub, id: string, o: { cursorPath?: string | null; pqKey?: HubPqKey; now?: () => number; fallback?: boolean; members?: string[]; irohDown?: boolean } = {}) {
  const timers = manualTimers();
  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws", station: id, workspaces: () => [WS],
    cursorPath: o.cursorPath ?? null, ...(o.pqKey ? { pqKey: o.pqKey } : {}), ...(o.now ? { now: o.now } : {}),
    dial: hub.dial, after: timers.after,
  });
  const bus = new PeerBus({ sleep: async () => {} });
  const byIroh: { station: string; request: any }[] = [];
  const iroh: PeerCall = async (to, _ws, request) => {
    byIroh.push({ station: to, request });
    if (o.irohDown) throw new NoLink("peer unavailable: its dial was given up");
    return { iroh: true };
  };
  const members = new Set(o.members ?? [A, B, C]);
  const call = wrapPeerCallWithHub(client, iroh, { home: () => WS, inWorkspace: (s, ws) => ws === WS && members.has(s), fallback: o.fallback ?? true });
  bus.attach(call);
  attachHubInbound(client, (peer, ws, request) => bus.handle(ws, peer, request));
  return { client, bus, byIroh, call, timers };
}

test("a request to a station of the workspace is asked through the hub and answered by its PeerBus handler", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  const b = station(hub, B);
  const heard: { peer: string; request: any; ws: string | undefined }[] = [];
  b.bus.on("session.read", async (peer, request, ws) => {
    heard.push({ peer, request, ws });
    return { entries: [1, 2, 3] };
  });
  b.bus.on("task.start", async () => {
    throw new Refused("not your task");
  });
  a.client.start();
  b.client.start();
  await settle(hub);
  assert.equal(hub.open(), 2);

  assert.deepEqual(await a.bus.ask(B, { method: "session.read", workspace: WS, session: "s1" }), { entries: [1, 2, 3] });
  assert.deepEqual(heard, [{ peer: A, request: { method: "session.read", workspace: WS, session: "s1" }, ws: WS }]);
  assert.equal(hub.frames("in", "ask"), 1);
  assert.equal(hub.frames("out", "ask.in"), 1);
  // A refusal comes back a refusal, as a stream's does.
  await assert.rejects(a.bus.ask(B, { method: "task.start", workspace: WS }), (e) => e instanceof Refused && /not your task/.test(e.message));
  assert.equal(a.byIroh.length, 0, "nothing went by iroh");
  assert.equal(a.call.viaHub.asked, 2);
});

test("bytes, a file asked whole, the roster, a station of no shared workspace and streams' methods stay on iroh", async () => {
  const hub = new MockHub();
  const a = station(hub, A, { members: [A, B] });
  const b = station(hub, B);
  b.bus.on("file.", async () => ({ hub: true }));
  a.client.start();
  b.client.start();
  await settle(hub);
  const bytes = (async function* () {})();
  const withBytes = Object.assign({ method: "replica.put", workspace: WS }, { [BYTES]: bytes });
  assert.equal(irohOnly(B, withBytes), true);
  assert.equal(irohOnly(B, { method: "replica.hello", workspace: WS }), true);
  assert.equal(irohOnly(B, { method: "replica.drop", workspace: WS }), true);
  await a.call(B, WS, withBytes);
  await a.call(B, WS, { method: "replica.hello", workspace: WS, formerly: [], acceptCopies: true });
  await a.call(B, WS, { method: "replica.drop", workspace: WS, origin: A, gen: "1-11111111", batches: [], files: [] });
  await a.call(B, WS, { method: "session.file", whole: true });
  await a.call("", null, { method: "peers", workspace: WS });
  await a.call(B, WS, { method: "file.get", path: "x" });
  await a.call(C, WS, { method: "session.read" });
  assert.deepEqual(a.byIroh.map((r) => `${r.station.slice(0, 1)}:${r.request.method}`), ["b:replica.put", "b:replica.hello", "b:replica.drop", "b:session.file", ":peers", "b:file.get", "c:session.read"]);
  assert.equal(hub.frames("in", "ask"), 0);
});

test("with the hub not connected a request goes by iroh, or fails as NoLink where the station says not to fall back", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  assert.deepEqual(await a.call(B, WS, { method: "session.read" }), { iroh: true });
  const strict = station(hub, C, { fallback: false });
  await assert.rejects(strict.call(B, WS, { method: "session.read" }), NoLink);
  // A station that is not on the hub (one from before it): iroh may still reach it.
  a.client.start();
  await settle(hub);
  assert.deepEqual(await a.call(B, WS, { method: "session.read" }), { iroh: true });
  assert.equal(hub.frames("out", "ask.err"), 1);
});

test("a message told to a station asleep is kept in its mailbox, wakes it, and is taken once as it connects again", async () => {
  const hub = new MockHub();
  const dir = mkdtempSync(join(tmpdir(), "hub-transport-"));
  const bKey = generateHubPqKey();
  const a = station(hub, A);
  let b = station(hub, B, { cursorPath: join(dir, "hub-cursor.json"), pqKey: bKey, now: () => 0 });
  a.client.start();
  b.client.start();
  await settle(hub);
  // B asks to sleep, nothing in its mailbox: let.
  assert.deepEqual(await b.client.sleepReq(), { ok: true, sleepSeq: 0 });
  b.client.stop();
  await b.client.written();
  await settle(hub);
  assert.equal(hub.stateOf(B), "asleep");

  assert.ok(TELL_METHODS.has("session.message"));
  const told = await a.bus.ask(B, { method: "session.message", workspace: WS, text: "hi" });
  assert.deepEqual(told, { queued: true, seq: 1, waking: true });
  assert.deepEqual(hub.woken, [B]);
  // An ask (not a tell) to it fails as a station not there now, as over iroh.
  await assert.rejects(a.bus.ask(B, { method: "session.read", workspace: WS }), NoLink);

  // Woken: the station started again, a later epoch, reading its mailbox from where it was.
  b = station(hub, B, { cursorPath: join(dir, "hub-cursor.json"), pqKey: bKey, now: () => 0 });
  const got: any[] = [];
  b.bus.on("session.message", async (peer, request) => {
    got.push({ peer, text: request.text });
    return { ok: true };
  });
  assert.equal(b.client.epoch, 2);
  b.client.start();
  await settle(hub);
  assert.deepEqual(got, [{ peer: A, text: "hi" }]);
  assert.deepEqual(hub.inboxOf(B), [{ seq: 1, msgId: hub.inboxOf(B)[0]!.msgId, acked: true }]);
  assert.equal(b.client.lastInboxSeq, 1);

  // The connection lost and opened again: nothing given twice.
  b.client.reconnect();
  await settle(hub);
  assert.equal(got.length, 1);
});

test("a mailbox message given again is handled once: by the cursor, and by its msgId past the hub's dedupe", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  const b = station(hub, B);
  const got: string[] = [];
  b.bus.on("task.changed", async (_peer, request) => {
    got.push(request.id);
    return {};
  });
  a.client.start();
  b.client.start();
  await settle(hub);
  // The acknowledgement lost on the way: the hub gives it again on the next connection.
  hub.drop = (f) => f.type === "inbox.ack";
  await a.client.tell(WS, B, { method: "task.changed", workspace: WS, id: "t1" }, "m-1");
  // The same message told again by its sender (a retry): one in the mailbox.
  await a.client.tell(WS, B, { method: "task.changed", workspace: WS, id: "t1" }, "m-1");
  await settle(hub);
  assert.deepEqual(got, ["t1"]);
  assert.equal(hub.inboxOf(B).length, 1);
  hub.drop = null;
  b.client.reconnect();
  await settle(hub);
  assert.deepEqual(got, ["t1"], "given again, dropped as taken");
  assert.equal(hub.inboxOf(B)[0]!.acked, true);
  // A hub that kept it twice (its dedupe window passed: a new seq, the same msgId): taken once, both acknowledged.
  hub.dedupe = false;
  await a.client.tell(WS, B, { method: "task.changed", workspace: WS, id: "t1" }, "m-1");
  await a.client.tell(WS, B, { method: "task.changed", workspace: WS, id: "t2" }, "m-2");
  await settle(hub);
  assert.deepEqual(got, ["t1", "t2"]);
  assert.deepEqual(hub.inboxOf(B).map((m) => [m.seq, m.msgId, m.acked]), [[1, "m-1", true], [2, "m-1", true], [3, "m-2", true]]);
});

test("asked of every station at once: one fanout through the hub, those asleep said so", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  const b = station(hub, B);
  const c = station(hub, C);
  for (const [s, name] of [[b, "b"], [c, "c"]] as const) s.bus.on("search.query", async () => ({ groups: [{ kind: "chat", hits: [{ title: name }] }] }));
  for (const s of [a, b, c]) s.client.start();
  await settle(hub);
  await c.client.sleepReq();
  await settle(hub);
  assert.ok(FANOUT_METHODS.has("search.query"));
  const answers = await a.client.fanoutAsk(WS, { method: "search.query", query: "x" });
  assert.deepEqual(answers, { [B]: { ok: { groups: [{ kind: "chat", hits: [{ title: "b" }] }] } }, [C]: { error: "the station is asleep", code: "sleeping" } });
  assert.equal(hub.frames("in", "fanout.ask"), 1);
});

test("requests to the hub as a peer are the mirror's; none goes out", async () => {
  const hub = new MockHub();
  const timers = manualTimers();
  const client = new HubClient({ url: "ws://127.0.0.1", station: A, workspaces: () => [WS], cursorPath: null, dial: hub.dial, after: timers.after });
  const mirror: PeerCall = async (station, ws, request) => ({ station, ws, method: request.method });
  const iroh: PeerCall = async () => assert.fail("not by iroh");
  const call = wrapPeerCallWithHub(client, iroh, { home: () => WS, inWorkspace: () => true, fallback: true, mirror });
  assert.deepEqual(await call(HUB_PEER, WS, { method: "ways.get" }), { station: HUB_PEER, ws: WS, method: "ways.get" });
  assert.equal(hub.counts.dials, 0);
});

test("no hub configured: none, and the station is on the mesh alone as before", () => {
  assert.equal(hubSettingsOf({}, {}), null);
  assert.equal(hubSettingsOf(null, {}), null);
  assert.equal(hubSettingsOf({ hub: { url: "" } }, {}), null);
  // Not a hub this station may use: plain ws to another machine, credentials in the address.
  assert.equal(hubSettingsOf({ hub: { url: "ws://hub.example.com" } }, {}), null);
  assert.equal(hubUrl("wss://u:p@hub.example.com"), null);
  assert.deepEqual(hubSettingsOf({ hub: { url: "https://hub.example.com", mode: "serverless", token: "t" } }, {}), { url: "wss://hub.example.com/v1/hub/ws", mode: "serverless", token: "t", fallback: true });
  assert.deepEqual(hubSettingsOf({}, { STILLFAIL_HUB_URL: "ws://127.0.0.1:9/x" }), { url: "ws://127.0.0.1:9/x", mode: "resident", fallback: true });
});

test("a message told to a station on neither the hub nor iroh goes to its mailbox, kept until it connects", async () => {
  const hub = new MockHub();
  const a = station(hub, A, { irohDown: true });
  a.client.start();
  await settle(hub);
  // B never connected to the hub (a new serverless station), and iroh does not reach it either.
  const told = await a.bus.ask(B, { method: "session.message", workspace: WS, text: "kept" });
  assert.deepEqual(told, { queued: true, seq: 1, waking: false });
  assert.deepEqual(a.byIroh.map((r) => r.request.method), ["session.message"], "iroh tried first, as for one from before the hub");
  assert.equal(hub.inboxOf(B).length, 1);
  // One asked (not told) fails as not there, as over iroh.
  await assert.rejects(a.bus.ask(B, { method: "session.read", workspace: WS }), NoLink);
  assert.equal(hub.inboxOf(B).length, 1);
  // B connects: it takes it.
  const b = station(hub, B);
  const got: string[] = [];
  b.bus.on("session.message", async (_peer, request) => {
    got.push(request.text);
    return {};
  });
  b.client.start();
  await settle(hub);
  assert.deepEqual(got, ["kept"]);
});

test("ML-DSA-87 station identity prevents impersonation on the hub", async () => {
  const hub = new MockHub();
  const aKey = generateHubPqKey();
  const evilKey = generateHubPqKey();
  const a = station(hub, A, { pqKey: aKey });
  a.client.start();
  await settle(hub);
  assert.equal(a.client.connected(), true);
  // Attacker using another ML-DSA-87 key claiming station A is refused without kicking real A.
  const evil = station(hub, A, { pqKey: evilKey });
  evil.client.nextEpoch();
  evil.client.start();
  await settle(hub);
  assert.equal(evil.client.connected(), false);
  assert.equal(a.client.connected(), true);
});

test("inbox handler finishing after disconnect still records msgId so reconnect never re-executes it", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  const b = station(hub, B);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  b.bus.on("task.changed", async () => {
    calls++;
    await gate;
    return {};
  });
  a.client.start();
  b.client.start();
  await settle(hub);
  await a.client.tell(WS, B, { method: "task.changed", workspace: WS, id: "t1" }, "m-inflight");
  await settle(hub);
  assert.equal(calls, 1);
  // Disconnect while handler is still in flight.
  hub.cut(B);
  await settle(hub);
  // Handler finishes after disconnect -> must remember msgId.
  release();
  await settle(hub);
  // Reconnect: hub replays unacked seq 1, client dedupes via #seen without invoking handler again.
  b.timers.fire();
  await settle(hub);
  assert.equal(calls, 1);
  assert.equal(hub.inboxOf(B)[0]!.acked, true);
});

test("deleted hub-cursor.json recovers with unix-second epoch floor instead of getting kicked as replaced", async () => {
  const hub = new MockHub();
  const dir = mkdtempSync(join(tmpdir(), "hub-cursor-wiped-"));
  const cursorPath = join(dir, "hub-cursor.json");
  const bKey = generateHubPqKey();
  const b1 = station(hub, B, { cursorPath, pqKey: bKey, now: () => 1_700_000_100_000 });
  b1.client.start();
  await settle(hub);
  assert.equal(b1.client.connected(), true);
  b1.client.stop();
  await b1.client.written();
  await settle(hub);
  // Cursor deleted on disk, station restarts 5 seconds later with its persisted ML-DSA-87 key.
  const b2 = station(hub, B, { cursorPath: join(dir, "missing-cursor.json"), pqKey: bKey, now: () => 1_700_000_105_000 });
  assert.ok(b2.client.epoch > b1.client.epoch);
  b2.client.start();
  await settle(hub);
  assert.equal(b2.client.connected(), true);
});

test("only explicitly listed requests, or work marked wake, can wake a peer", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  const b = station(hub, B);
  const said = new Map<string, boolean>();
  const inner: unknown[] = [];
  hub.drop = (frame) => {
    if (frame.type === "ask") said.set(frame.request.method, frame.wake === true);
    if (frame.type === "ask") inner.push(frame.request.wake);
    return false;
  };
  a.client.start();
  b.client.start();
  await settle(hub);
  for (const method of ["describe", "usage", "share.slotRenew", "session.future", "task.start", "vault.run", "mcp.list"]) {
    b.bus.on(method, async () => true);
    assert.equal(await a.bus.ask(B, { method, workspace: WS }), true);
  }
  assert.deepEqual([...said], [
    ["describe", false], ["usage", false], ["share.slotRenew", false], ["session.future", false],
    ["task.start", true], ["vault.run", true], ["mcp.list", true],
  ]);
  await a.bus.ask(B, { method: "peers", workspace: WS });
  assert.equal(said.has("peers"), false);
  // (station_task's prepare with a dir asks `describe` first, marked as work asked of that station)
  said.clear();
  assert.equal(await a.bus.ask(B, { method: "describe", workspace: WS, wake: true }), true);
  assert.deepEqual([...said], [["describe", true]]);
  // (`wake` is the frame's own: the request the station asked gets carries none)
  assert.deepEqual(inner.filter((w) => w !== undefined), []);
  // (nor one reached directly: `peers` goes by iroh)
  await a.call(B, WS, { method: "peers", workspace: WS, wake: true });
  assert.deepEqual(a.byIroh.map(({ request }) => request), [{ method: "peers", workspace: WS }, { method: "peers", workspace: WS }]);
  a.client.stop();
  b.client.stop();
});

test("oversized hub reply falls back to direct iroh when fallback is enabled and rejects with NoLink when disabled", async () => {
  const hub = new MockHub();
  const a = station(hub, A);
  const b = station(hub, B);
  const big = "x".repeat(300_000);
  b.bus.on("sync.manifest", async () => ({ entries: [[big, "a".repeat(40), "100644"]], next: null }));
  a.client.start();
  b.client.start();
  await settle(hub);
  // 1) fallback: true -> hub reply exceeds 256 KiB, peer reports size error, caller transparently retries over iroh.
  const ans = await a.bus.ask(B, { method: "sync.manifest", workspace: WS });
  assert.deepEqual(ans, { iroh: true });
  assert.equal(a.byIroh.length, 1);
  // 2) fallback: false -> no iroh fallback, rejects as NoLink.
  const c = station(hub, C, { fallback: false });
  c.client.start();
  await settle(hub);
  await assert.rejects(
    () => c.bus.ask(B, { method: "sync.manifest", workspace: WS }),
    (e: unknown) => e instanceof NoLink && e.message.includes("is past the hub's"),
  );
  assert.equal(c.byIroh.length, 0);
  a.client.stop();
  b.client.stop();
  c.client.stop();
});
