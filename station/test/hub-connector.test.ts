import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  decodeHubConnectorStream, EMPTY_HUB_BODY, encodeHubStream, FLAG_FIN, HUB_CONNECTOR_STREAM_START, HUB_STREAM_CHUNK_MAX,
  HUB_STREAM_WINDOW, STREAMS_V1, type HubConnectorStreamFrame,
} from "../../shared/hub-stream-frame.ts";
import { FeishuFile } from "../src/feishu/web.ts";
import { FeishuThreads } from "../src/feishu/threads.ts";
import { HubConnectSurface, slackWriteThread, hubConfigFromStation, hubConnectIdFor, stationConfigFromHub } from "../src/connects/hub.ts";
import { WorkspaceConnects, fingerprint } from "../src/connects/workspace.ts";
import { hubConfig } from "../src/sessions/config.ts";
import type { ChatSurface } from "../src/sessions/chat.ts";
import type { Described } from "../src/connects/remote.ts";
import { HubClient, type HubSocketEvents } from "../src/mesh/hub-client.ts";
import type { Inbox } from "../src/mesh/bus.ts";
import { given } from "./hub-fakes.ts";
import { attachHubInbound } from "../src/mesh/hub-transport.ts";
import { HUB_CONNECTORS, HUB_PEER, type FromHub, type ToHub, decodeToHub } from "../src/mesh/hub-protocol.ts";

const workspace = "ws-fictional";
const connectId = "support";
const here = "a".repeat(64);

const described: Described = {
    kind: "slack", workspace, mode: "multi-session", requireMention: true, bind: { runtime: "claude" },
    botUserId: "U1", botName: "Fixture", identity: null, platform: "slack", team: "T1", cards: true,
    loginCards: true, mention: ["<@", ">"], link: null, has: ["begin", "api"], beginPost: true,
  };

function fixture(caps: string[]) {
  const sent: ToHub[] = [];
  const rows: unknown[] = [];
  const ack = Promise.withResolvers<number>();
  const routes = new Map<string, { station: string; revision: number }>();
  let inbound: HubSocketEvents;
  let binary: (frame: HubConnectorStreamFrame) => void = () => {};
  let onAck: (seq: number) => void = ack.resolve;
  const say = (frame: FromHub) => queueMicrotask(() => inbound.message(JSON.stringify(frame)));
  const sendBinary = (frame: HubConnectorStreamFrame) => queueMicrotask(() => inbound.message(encodeHubStream(frame)));
  const client = new HubClient({
    url: "ws://127.0.0.1/v1/hub/ws", station: here, cursorPath: null, workspaces: () => [workspace],
    dial: (_url, events) => {
      inbound = events;
      queueMicrotask(() => { events.open(); say({ type: "challenge", nonce: "connector-test" }); });
      return {
        send: (data) => {
          if (typeof data !== "string") {
            const frame = decodeHubConnectorStream(data);
            assert.ok(frame);
            return binary(frame);
          }
          const frame = decodeToHub(data);
          assert.ok(frame);
          sent.push(frame);
          if (frame.type === "hello") say({ type: "welcome", protocol: 1, hubId: "fixture", station: here, epoch: frame.epoch, caps });
          if (frame.type === "connect.call") {
            assert.equal(frame.connectId, connectId);
            assert.equal(frame.workspace, workspace);
            const result = frame.method === "begin" ? { thread: { channel: "C1", threadTs: "100.2" }, ts: "100.2" } : { answer: { ok: true }, files: [] };
            say({ type: "connect.call.ok", id: frame.id, result });
          }
          if (frame.type === "inbox.ack") onAck(frame.seq);
          if (frame.type === "connect.list") say({ type: "connect.list.ok", id: frame.id, connects: rows });
          if (frame.type === "connect.route") {
            const key = `${frame.channel}/${frame.threadTs}`;
            const route = routes.get(key);
            if ("read" in frame) {
              say({ type: "connect.route.ok", id: frame.id, found: route !== undefined, station: route?.station ?? null, revision: route?.revision ?? 0 });
            } else if (frame.expectedRev === (route?.revision ?? 0)) {
              routes.set(key, { station: frame.station, revision: 42 });
              say({ type: "connect.route.ok", id: frame.id, revision: 42 });
            } else {
              say({ type: "error", id: frame.id, code: "conflict", error: "revision changed" });
            }
          }
        },
        close: () => {},
      };
    },
  });
  const opened = new Promise<void>((resolve) => { client.onConnected(resolve); });
  client.start();
  return { client, opened, sent, say, sendBinary, rows, ack, routes, takeAck(f: (seq: number) => void) { onAck = f; }, takeBinary(f: (frame: HubConnectorStreamFrame) => void) { binary = f; } };
}

test("Hub connector commands require this workspace's negotiated capability", async (t) => {
  const f = fixture([STREAMS_V1]);
  t.after(() => f.client.stop());
  await f.opened;
  await assert.rejects(f.client.connector({ type: "connect.list", workspace }), /not serving connectors/);
  assert.equal(f.sent.some((frame) => frame.type === "connect.list"), false);
});

test("Hub Surface sends positional arguments and claims a new thread with CAS", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const surface = new HubConnectSurface(`${connectId}@hub.${workspace}`, { id: connectId, origin: "hub" }, described, () => f.client, null);
  assert.deepEqual(await surface.begin!("C1", "Hello", "Title"), { thread: { channel: "C1", threadTs: "100.2" }, ts: "100.2" });
  const call = f.sent.find((frame) => frame.type === "connect.call");
  assert.deepEqual(call?.params, ["C1", "Hello", "Title", [], null]);
  const route = f.sent.find((frame) => frame.type === "connect.route");
  assert.ok(route && "expectedRev" in route);
  assert.equal(route.expectedRev, 0);
  assert.equal(route.station, here);
  assert.equal(route.threadTs, "100.2");
  await surface.moveRoute("C1", "100.2", "b".repeat(64));
  await surface.moveRoute("C1", "100.2", "b".repeat(64));
  assert.equal(f.sent.filter((frame) => frame.type === "connect.route" && "expectedRev" in frame).length, 2);
  assert.deepEqual(await surface.api!("auth.test", {}), { ok: true });
  // (a read routes nothing)
  assert.equal(f.sent.filter((frame) => frame.type === "connect.route" && "expectedRev" in frame).length, 2);
});

test("A slack_api write through the Hub claims its thread, so replies there reach this station", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const surface = new HubConnectSurface(`${connectId}@hub.${workspace}`, { id: connectId, origin: "hub" }, described, () => f.client, null);
  assert.deepEqual(await surface.api!("chat.postMessage", { channel: "C2", thread_ts: "300.1", text: "x" }), { ok: true });
  assert.deepEqual(f.routes.get("C2/300.1"), { station: here, revision: 42 });
  // (a thread another station holds stays its own, and the write is answered all the same)
  f.routes.set("C3/400.1", { station: "b".repeat(64), revision: 7 });
  assert.deepEqual(await surface.api!("chat.postMessage", { channel: "C3", thread_ts: "400.1", text: "x" }), { ok: true });
  assert.deepEqual(f.routes.get("C3/400.1"), { station: "b".repeat(64), revision: 7 });
  assert.deepEqual(slackWriteThread("chat.postMessage", { channel: "C1", text: "x" }, { ok: true, channel: "C1", ts: "200.1" }), { channel: "C1", threadTs: "200.1" });
  assert.deepEqual(slackWriteThread("chat.postMessage", { channel: "U1", text: "x" }, { ok: true, channel: "D9", ts: "200.2" }), { channel: "D9", threadTs: "200.2" });
  assert.deepEqual(slackWriteThread("chat.postMessage", { channel: "C1", thread_ts: "100.2", text: "x" }, { ok: true, channel: "C1", ts: "200.3" }), { channel: "C1", threadTs: "100.2" });
  assert.deepEqual(slackWriteThread("reactions.add", { channel: "C1", timestamp: "100.2", name: "eyes" }, { ok: true }), null);
  assert.equal(slackWriteThread("conversations.replies", { channel: "C1", ts: "100.2" }, { ok: true }), null);
  assert.equal(slackWriteThread("chat.postMessage", { channel: "C1" }, { ok: false, error: "channel_not_found" }), null);
});

test("Hub connector streams use high IDs and independent bounded credit in both directions", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  let received = 0;
  let outstanding = 0;
  let sent = 0;
  let credit = HUB_STREAM_WINDOW;
  const count = HUB_STREAM_WINDOW + HUB_STREAM_CHUNK_MAX;
  const beyond = (id: number) => {
    while (credit > 0 && sent < count) {
      const size = Math.min(credit, count - sent, HUB_STREAM_CHUNK_MAX);
      credit -= size;
      sent += size;
      f.sendBinary({ kind: "DATA", flags: sent === count ? FLAG_FIN : 0, id, body: Buffer.alloc(size, 37) });
    }
  };
  f.takeBinary((frame) => {
    switch (frame.kind) {
      case "OPEN":
        assert.equal(frame.id, HUB_CONNECTOR_STREAM_START);
        assert.equal(frame.station, "$connect:support");
        assert.equal(frame.workspace, workspace);
        assert.deepEqual(frame.meta, { method: "upload", params: [{ name: "fixture.txt" }] });
        return;
      case "DATA":
        received += frame.body.length;
        outstanding += frame.body.length;
        assert.ok(outstanding <= HUB_STREAM_WINDOW);
        if (frame.flags & FLAG_FIN) {
          f.sendBinary({ kind: "RES", id: frame.id, flags: 0, meta: { fileId: "F1" }, body: EMPTY_HUB_BODY });
          beyond(frame.id);
        } else if (outstanding === HUB_STREAM_WINDOW) {
          f.sendBinary({ kind: "WIN", id: frame.id, flags: 0, credit: outstanding });
          outstanding = 0;
        }
        return;
      case "WIN": credit += frame.credit; beyond(frame.id); return;
      default: assert.fail(`Unexpected frame ${frame.kind}`);
    }
  });
  const body = (async function* () { yield Buffer.alloc(count, 3); })();
  const result = await f.client.connectorStreams.open(workspace, connectId, "upload", [{ name: "fixture.txt" }], body);
  assert.equal(received, count);
  assert.deepEqual(result.meta, { fileId: "F1" });
  assert.deepEqual(result.bytes, Buffer.alloc(count, 37));
});

test("the actual connector inbox envelope is acknowledged after handling", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const seen = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  const request = { type: "connect.event", connect: "support@hub", described, event: { type: "ownNotice" } };
  attachHubInbound(f.client, async (from, ws, body) => {
    assert.equal(from, "hub");
    assert.equal(ws, workspace);
    assert.deepEqual(body, { ...request, method: "connect.event" });
    seen.resolve();
    await committed.promise;
    return { ok: true };
  });
  f.say({ type: "inbox.msg", seq: 1, msgId: "connect:support:fixture", workspace, from: "hub", request });
  await seen.promise;
  assert.equal(f.sent.some((frame) => frame.type === "inbox.ack"), false);
  committed.resolve();
  assert.equal(await f.ack.promise, 1);
});

test("an exhausted Hub connector delivery advances the mailbox on the same connection", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const data = await mkdtemp(join(tmpdir(), "hub-connector-retry-"));
  const handlers = new Map<string, Inbox>();
  const sleeps = Array.from({ length: 2 }, () => ({
    started: Promise.withResolvers<number>(), advance: Promise.withResolvers<void>(),
  }));
  let attempts = 0;
  let bounds = 0;
  const raw = { connects: [] };
  const connects = new WorkspaceConnects({
    data, hub: () => ({ quietIn: () => { attempts++; return true; } }) as any,
    store: {} as any, config: { raw: () => raw, updateSoon: async (write) => write(raw) },
    bus: { ask: async () => ({}), on: (method, inbox) => { handlers.set(method, inbox); } },
    here: () => here, home: () => workspace, names: () => null, stations: () => [],
    sleep: (ms) => {
      const delay = sleeps[bounds++]!;
      delay.started.resolve(ms);
      return delay.advance.promise;
    },
  });
  t.after(async () => {
    await connects.filesWritten();
    await rm(data, { recursive: true, force: true });
  });
  const later = Promise.withResolvers<void>();
  attachHubInbound(f.client, async (peer, ws, body) => {
    if (body.method === "describe") { later.resolve(); return {}; }
    return handlers.get(body.method)!(peer, body, ws);
  });
  f.say({ type: "inbox.msg", seq: 1, msgId: "malformed", workspace, from: "hub", request: { type: "connect.event" } });
  assert.equal(await given(f.ack.promise, "invalid event is acknowledged without retry"), 1);
  assert.equal(attempts, 0);
  assert.equal(bounds, 0);

  f.say({ type: "inbox.msg", seq: 2, msgId: "retiring", workspace, from: "hub", request: {
    type: "connect.event", connect: "support@hub", described, event: {
      type: "message", message: { channel: "C1", threadTs: "100.2", ts: "100.2", user: "U1", text: "fixture", addressed: true },
    },
  } });
  assert.equal(await given(sleeps[0]!.started.promise, "first backoff"), 100);
  f.say({ type: "inbox.msg", seq: 3, msgId: "after", workspace, from: here, request: { method: "describe" } });
  await given(later.promise, "the next frame is handled while the connector waits");
  await f.client.connector({ type: "connect.list", workspace });
  sleeps[0]!.advance.resolve();
  assert.equal(await given(sleeps[1]!.started.promise, "second backoff"), 250);
  const advanced = Promise.withResolvers<number>();
  f.takeAck(advanced.resolve);
  sleeps[1]!.advance.resolve();
  assert.equal(await given(advanced.promise, "the mailbox advances past the failed delivery"), 3);
  assert.equal(attempts, 3);
  assert.equal(bounds, 2);
  assert.equal(f.sent.filter((frame) => frame.type === "hello").length, 1);
  assert.equal(f.client.connected(), true);
});

test("connector opt-in can finish or abort after the admin loses the transfer token", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const data = await mkdtemp(join(tmpdir(), "hub-connector-fixture-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const slack = { appToken: "xapp-fixture", botToken: "xoxb-fixture" };
  const raw = { connects: [{ id: connectId, slack, bind: { runtime: "claude" }, enabled: true } as Record<string, any>] };
  const socket: boolean[] = [];
  const local = {
    platform: () => "slack", workspace: () => "T1", botName: () => "Fixture", botUserId: () => "U1",
  } as unknown as ChatSurface;
  const wc = new WorkspaceConnects({
    data, hub: () => ({ chatOf: () => local, config: () => hubConfig(raw, data) }) as any,
    store: { connectLocalThreads: () => [{ channel: "C1", threadTs: "100.2" }], connectThreads: () => [] } as any,
    config: { raw: () => raw, updateSoon: async (write) => write(raw) },
    bus: { ask: async () => ({}), on: () => {} },
    here: () => here, home: () => workspace, names: () => null, stations: () => [],
    connectorHub: () => f.client,
    reconcileConnect: async () => { socket.push(raw.connects[0]?.enabled === true); },
  });
  t.after(() => wc.remote.written());
  assert.equal(await wc.heldBy(workspace, "slack", slack, true), null);
  const fp = fingerprint("slack", slack);
  const hubRecord = { connectId, fingerprint: fp, state: "disabled", leaseHeld: false };
  f.rows.push(hubRecord);
  const prepared = await wc.hubMigration(workspace, connectId, "prepare", {});
  assert.deepEqual(prepared.config.credentials, slack);
  assert.deepEqual(prepared.threads, [{ channel: "C1", threadTs: "100.2", station: here }]);
  assert.equal(raw.connects[0]?.enabled, false);
  assert.equal((await wc.hubMigration(workspace, connectId, "prepare", {})).token, prepared.token);
  await wc.hubMigration(workspace, connectId, "abort", { token: prepared.token });
  await wc.hubMigration(workspace, connectId, "abort", { token: prepared.token });
  assert.equal(raw.connects[0]?.enabled, true);

  const second = await wc.hubMigration(workspace, connectId, "prepare", {});
  hubRecord.state = "running";
  hubRecord.leaseHeld = true;
  assert.match(await wc.heldBy(workspace, "slack", slack, true) ?? "", /Hub/);
  await assert.rejects(wc.hubMigration(workspace, connectId, "abort", { token: second.token }), /Stop the Hub/);
  await wc.hubMigration(workspace, connectId, "finish", { token: second.token });
  await wc.hubMigration(workspace, connectId, "finish", { token: second.token });
  assert.equal(raw.connects.length, 0);
  assert.ok(wc.remote.surface(connectId) instanceof HubConnectSurface);

  hubRecord.state = "disabled";
  await assert.rejects(wc.hubMigration(workspace, connectId, "import", { config: second.config }), /runner/);
  hubRecord.leaseHeld = false;
  await wc.hubMigration(workspace, connectId, "import", { config: second.config });
  assert.equal(raw.connects[0]?.id, connectId);
  assert.equal(raw.connects[0]?.enabled, true);
  assert.equal(wc.remote.surface(connectId), undefined);
  assert.deepEqual(socket, [false, false, true, true, false, false, true]);

  await wc.hubMigration(workspace, connectId, "prepare", {});
  await assert.rejects(wc.hubMigration(workspace, connectId, "finish", { resume: true }), /Activate the same connector/);
  hubRecord.leaseHeld = true;
  await assert.rejects(wc.hubMigration(workspace, connectId, "abort", { resume: true }), /Stop the Hub/);
  assert.equal(raw.connects[0]?.enabled, false);
  assert.ok(raw.connects[0]?.hubTransfer);
  hubRecord.leaseHeld = false;
  await wc.hubMigration(workspace, connectId, "abort", { resume: true });
  assert.equal(raw.connects[0]?.enabled, true);
  assert.equal(raw.connects[0]?.hubTransfer, undefined);
  await assert.rejects(wc.hubMigration(workspace, connectId, "abort", { resume: true }), /Prepare this connector move/);

  await wc.hubMigration(workspace, connectId, "prepare", {});
  hubRecord.state = "running";
  hubRecord.fingerprint = "b".repeat(64);
  await assert.rejects(wc.hubMigration(workspace, connectId, "finish", { resume: true }), /Activate the same connector/);
  hubRecord.fingerprint = fp;
  await assert.rejects(wc.hubMigration(workspace, connectId, "abort", { resume: true }), /Stop the Hub/);
  await wc.hubMigration(workspace, connectId, "finish", { resume: true });
  assert.equal(raw.connects.length, 0);
});

test("Feishu resource API returns the raw file and preserves metadata", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const feishu = new HubConnectSurface(`${connectId}@hub.${workspace}`, { id: connectId, origin: "hub" },
    { ...described, kind: "feishu", platform: "feishu" }, () => f.client, null);
  const body = Buffer.from([0, 1, 254, 255]);
  f.takeBinary((frame) => {
    assert.equal(frame.kind, "OPEN");
    assert.equal(frame.flags, FLAG_FIN);
    assert.deepEqual(frame.meta, { method: "api", params: ["GET /open-apis/im/v1/messages/om_fixture/resources/file_fixture", { type: "file" }] });
    f.sendBinary({ kind: "RES", flags: FLAG_FIN, id: frame.id, meta: { feishuFile: { contentType: "application/octet-stream", disposition: 'attachment; filename="fixture.bin"' } }, body });
  });
  const returned = await feishu.api!("GET /open-apis/im/v1/messages/om_fixture/resources/file_fixture", { type: "file" });
  assert.ok(returned instanceof FeishuFile);
  assert.deepEqual(Buffer.from(returned.bytes), body);
  assert.equal(returned.disposition, 'attachment; filename="fixture.bin"');
});

test("hubConnectIdFor deterministically normalizes non-token Station connect IDs", () => {
  assert.equal(hubConnectIdFor("GPT-Monoid"), "GPT-Monoid");
  assert.equal(hubConnectIdFor("support_1"), "support_1");
  assert.equal(hubConnectIdFor(""), "");
  assert.equal(hubConnectIdFor("gpt-monoid@origin-1"), "gpt-monoid-39ec82616e5939b0");
  assert.equal(hubConnectIdFor("gpt-monoid@origin-2"), "gpt-monoid-c40ce496c0f1f59a");
  assert.equal(hubConnectIdFor("GPT Monoid.v2:prod"), "GPT-Monoid-v2-prod-25fa28232653f635");
  assert.equal(hubConnectIdFor("客服机器人"), "c-4ed7f3254aa81fd2");
  const longId = "a".repeat(140);
  assert.equal(hubConnectIdFor(longId), `${"a".repeat(48)}-49489dfcffd5d0fb`);
});

test("legacy moved, disabled, and messy Station connects normalize cleanly for Hub and round-trip", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const data = await mkdtemp(join(tmpdir(), "hub-connector-legacy-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const localId = "gpt-monoid@origin-1";
  const expectedHubId = "gpt-monoid-39ec82616e5939b0";
  const slack = { appToken: "xapp-legacy", botToken: "xoxb-legacy", botName: "Bot", team: { id: "T9", name: "Example" } };
  const raw = {
    connects: [{
      id: localId,
      enabled: false,
      mode: "socket",
      stations: [`${workspace}/${here}`, "", "bad/station with space"],
      slack,
    } as Record<string, any>],
  };
  const wc = new WorkspaceConnects({
    data,
    // Disconnected / disabled connect: chatOf returns undefined.
    hub: () => ({ chatOf: () => undefined, config: () => hubConfig(raw, data) }) as any,
    store: {
      connectLocalThreads: () => [{ channel: "C1", threadTs: "1.1" }, { channel: "", threadTs: "bad" }],
      connectThreads: () => [
        { channel: "C2", threadTs: "2.2", station: `${workspace}/peer_station` },
        { channel: "C3", threadTs: "3.3", station: "invalid station!" },
      ],
    } as any,
    config: { raw: () => raw, updateSoon: async (write) => write(raw) },
    bus: { ask: async () => ({}), on: () => {} },
    here: () => here, home: () => workspace, names: () => null, stations: () => [],
    connectorHub: () => f.client,
    reconcileConnect: async () => {},
  });
  t.after(() => wc.remote.written());
  // Seed a stale peer entry in remote-connects.json for the same workspace before prepare.
  wc.remote.learn(localId, "origin-1", { ...described, workspace });
  const fp = fingerprint("slack", slack);
  const prepared = await wc.hubMigration(workspace, localId, "prepare", {});
  assert.equal(prepared.id, expectedHubId);
  assert.equal(prepared.localId, localId);
  assert.equal(prepared.config.mode, "multi-session");
  assert.equal(prepared.config.requireMention, true);
  assert.deepEqual(prepared.config.bind, { runtime: "claude" });
  assert.deepEqual(prepared.config.allowlist, [here]);
  assert.deepEqual(prepared.config.settings, { botName: "Bot", team: { id: "T9", name: "Example" } });
  assert.deepEqual(prepared.threads, [
    { channel: "C1", threadTs: "1.1", station: here },
    { channel: "C2", threadTs: "2.2", station: "peer_station" },
  ]);

  // Finish removes local entry and preserves alias for round-trip import.
  f.rows.push({ connectId: expectedHubId, fingerprint: fp, state: "running", leaseHeld: true });
  await wc.hubMigration(workspace, localId, "finish", { token: prepared.token });
  assert.equal(raw.connects.length, 0);
  assert.equal(wc.remote.hubAlias(workspace, expectedHubId), localId);

  // Import back restores original localId and preserves Slack team without null bind fields.
  (f.rows[0] as any).state = "disabled";
  (f.rows[0] as any).leaseHeld = false;
  const imported = await wc.hubMigration(workspace, expectedHubId, "import", { config: prepared.config });
  assert.equal(imported.id, localId);
  assert.equal(raw.connects[0]?.id, localId);
  assert.equal(raw.connects[0]?.hubImported, expectedHubId);
  assert.deepEqual(raw.connects[0]?.slack.team, { id: "T9", name: "Example" });
  assert.deepEqual(raw.connects[0]?.bind, { runtime: "claude" });

  // Single-session route collapse & empty stations fallback.
  const singleConfig = hubConfigFromStation({
    id: "single", kind: "feishu", mode: "single-session", requireMention: false, autoStation: false,
    stations: [], feishu: {
      appId: "cli_1", appSecret: "sec_1", domain: "lark", threads: true,
      botName: "Ops Bot", botImage: "https://example.com/ops.png", tenant: { key: "tenant_1", name: "Example Org" },
    },
  }, here);
  assert.equal(singleConfig.kind, "lark");
  assert.equal(singleConfig.mode, "single-session");
  assert.equal(singleConfig.requireMention, false);
  assert.deepEqual(singleConfig.allowlist, [here]);
  assert.deepEqual(singleConfig.settings, {
    domain: "lark", threads: true, directThreads: false,
    botName: "Ops Bot", botImage: "https://example.com/ops.png", team: { id: "tenant_1", name: "Example Org" },
  });
  const roundTripped = stationConfigFromHub(singleConfig, "single", workspace);
  assert.equal(roundTripped.feishu.domain, "lark");
  assert.equal(roundTripped.feishu.botName, "Ops Bot");
  assert.equal(roundTripped.feishu.botImage, "https://example.com/ops.png");
  assert.deepEqual(roundTripped.feishu.tenant, { key: "tenant_1", name: "Example Org" });
  assert.deepEqual(roundTripped.stations, [here]);

  // Feishu export falls back to live described identity when config.json omits botName/botImage/tenant.
  const fromLive = hubConfigFromStation({
    id: "live-feishu", kind: "feishu", feishu: { appId: "cli_2", appSecret: "sec_2" },
  }, here, {
    ...described,
    kind: "feishu",
    botName: "Live Bot",
    team: "tenant_live",
    identity: {
      team: "Live Org", teamId: "tenant_live", url: "", botUserId: "ou_1",
      botName: "Live Bot", botImage: "https://example.com/live.png", botId: "",
    },
  });
  assert.deepEqual(fromLive.settings, {
    domain: "feishu", threads: false, directThreads: false,
    botName: "Live Bot", botImage: "https://example.com/live.png", team: { id: "tenant_live", name: "Live Org" },
  });

  // Missing required credential is refused cleanly.
  raw.connects.push({ id: "broken", kind: "slack", slack: { botToken: "xoxb-only" }, bind: { runtime: "claude" } });
  await assert.rejects(wc.hubMigration(workspace, "broken", "prepare", {}), /missing its credentials/);

  // Feishu threads snapshot truncates fractional timestamps to integers for Hub decode.int.
  const ft = new FeishuThreads(join(data, "feishu-threads.json"));
  await ft.importSnapshot("f1", { chats: { oc_1: "om_1" }, topics: {}, seen: { oc_1: 1796490000123.75 } });
  assert.deepEqual(ft.snapshot("f1"), { chats: { oc_1: "om_1" }, topics: {}, seen: { oc_1: 1796490000123 } });
});

test("hubMigration broadcasts connect.moved Hub alias to peer stations and reverts on abort/import", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const srcData = await mkdtemp(join(tmpdir(), "hub-move-src-"));
  const peerData = await mkdtemp(join(tmpdir(), "hub-move-peer-"));
  t.after(() => Promise.all([rm(srcData, { recursive: true, force: true }), rm(peerData, { recursive: true, force: true })]));

  const localId = "gemini-monoid@origin-1";
  const expectedHubId = hubConnectIdFor(localId);
  const peerId = "peer-gt1";
  const slack = { appToken: "xapp-1", botToken: "xoxb-1", botName: "Gemini", team: { id: "T1", name: "Acme" } };
  const raw: { connects: Record<string, any>[] } = {
    connects: [{ id: localId, enabled: true, mode: "multi-session", slack, bind: { runtime: "claude" } }],
  };

  let peerMovedHandler: ((peer: string, req: any, ws?: string) => Promise<any>) | undefined;
  const peerReceived: { connect: string; event: any }[] = [];
  const peerWc = new WorkspaceConnects({
    data: peerData,
    hub: () => ({
      quietIn: () => false,
      movedTo: () => null,
      receive: async (connect: string, event: any) => { peerReceived.push({ connect, event }); },
      config: () => hubConfig({ connects: [] }, peerData),
    }) as any,
    store: { connectLocalThreads: () => [], connectThreads: () => [] } as any,
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {} },
    bus: {
      ask: async () => ({}),
      on: (method: string, handler: any) => { if (method === "connect.moved") peerMovedHandler = handler; },
    },
    here: () => peerId, home: () => workspace, names: () => null,
    stations: (ws: string) => (ws === workspace ? [{ id: here }, { id: peerId }] : []),
    connectorHub: () => f.client,
    reconcileConnect: async () => {},
  });
  t.after(() => peerWc.remote.written());
  peerWc.remote.learn(localId, here, { ...described, workspace, team: "T1", botUserId: "U_BOT" });
  await peerWc.remote.written();

  const sentMoves: { station: string; request: any }[] = [];
  const srcWc = new WorkspaceConnects({
    data: srcData,
    hub: () => ({ chatOf: () => undefined, config: () => hubConfig(raw, srcData) }) as any,
    store: {
      connectLocalThreads: () => [],
      connectThreads: () => [{ channel: "C1", threadTs: "10.1", station: `${workspace}/${peerId}` }],
    } as any,
    config: { raw: () => raw, updateSoon: async (write) => write(raw) },
    bus: {
      ask: async (station: string, request: any) => {
        sentMoves.push({ station, request });
        if (station === peerId && request.method === "connect.moved") return peerMovedHandler!(here, request, request.workspace);
        return {};
      },
      on: () => {},
    },
    here: () => here, home: () => workspace, names: () => null,
    stations: (ws: string) => (ws === workspace ? [{ id: here }, { id: peerId }] : []),
    connectorHub: () => f.client,
    reconcileConnect: async () => {},
  });
  t.after(() => srcWc.remote.written());

  // Prepare pushes connect.moved(station="hub", hubConnectId) to peer station.
  const prepared = await srcWc.hubMigration(workspace, localId, "prepare", {});
  assert.equal(prepared.id, expectedHubId);
  await peerWc.remote.written();
  assert.equal(sentMoves.length, 1);
  assert.equal(sentMoves[0]!.station, peerId);
  assert.equal(sentMoves[0]!.request.station, HUB_PEER);
  assert.equal(sentMoves[0]!.request.hubConnectId, expectedHubId);
  assert.equal(peerWc.remote.hubAlias(workspace, expectedHubId), localId);

  // Abort reverts peer station back to source station and clears hubAlias.
  await srcWc.hubMigration(workspace, localId, "abort", { token: prepared.token });
  await peerWc.remote.written();
  assert.equal(peerWc.remote.hubAlias(workspace, expectedHubId), null);

  // Cross-workspace or missing hubConnectId connect.moved(station="hub") is refused.
  await assert.rejects(peerMovedHandler!(here, { method: "connect.moved", connect: { id: "gemini-monoid", origin: "origin-1" }, station: HUB_PEER }, workspace), /no such connect/);
  await assert.rejects(peerMovedHandler!("outsider", { method: "connect.moved", connect: { id: "gemini-monoid", origin: "origin-1" }, station: HUB_PEER, hubConnectId: expectedHubId }, workspace), /no such connect/);
});

test("deliverFromHub self-heals legacy peer remote connects without spawning duplicate @hub sessions", async (t) => {
  const f = fixture([STREAMS_V1, HUB_CONNECTORS]);
  t.after(() => f.client.stop());
  await f.opened;
  const peerData = await mkdtemp(join(tmpdir(), "hub-adopt-peer-"));
  t.after(() => rm(peerData, { recursive: true, force: true }));

  let eventHandler: ((peer: string, req: any, ws?: string) => Promise<any>) | undefined;
  const received: { connect: string; channel: string }[] = [];
  const knownThreads = new Set<string>(["direct-bot@origin-2\u0000C2\u000020.2"]);
  const peerWc = new WorkspaceConnects({
    data: peerData,
    hub: () => ({
      quietIn: () => false,
      movedTo: () => null,
      receive: async (connect: string, event: any) => { received.push({ connect, channel: event.message.channel }); },
      config: () => hubConfig({ connects: [] }, peerData),
    }) as any,
    store: {
      connectLocalThreads: () => [],
      connectThreads: () => [],
      hasConnectThread: (connect: string, _ws: string, _home: boolean, ch: string, ts: string) => knownThreads.has(`${connect}\u0000${ch}\u0000${ts}`),
    } as any,
    config: { raw: () => ({ connects: [] }), updateSoon: async () => {} },
    bus: {
      ask: async () => ({}),
      on: (method: string, handler: any) => { if (method === "connect.event") eventHandler = handler; },
    },
    here: () => "peer-gt1", home: () => workspace, names: () => null, stations: () => [],
    connectorHub: () => f.client,
    reconcileConnect: async () => {},
  });
  t.after(() => peerWc.remote.written());

  // Tier 1: moved connect (gemini-monoid@origin-1 -> deterministic hash) on an offline peer.
  const movedLocal = "gemini-monoid@origin-1";
  const movedHubId = hubConnectIdFor(movedLocal);
  peerWc.remote.learn(movedLocal, "src-station", { ...described, workspace, team: "T1", botUserId: "U_BOT1" });
  // Cross-workspace decoy with identical bot must never be adopted.
  peerWc.remote.learn("other-ws@origin-x", "src-station", { ...described, workspace: "ws-other", team: "T1", botUserId: "U_BOT1" });
  // Tier 2: unmoved connect on origin-2 known on peer as direct-bot@origin-2, migrated directly to Hub as direct-bot.
  const directLocal = "direct-bot@origin-2";
  peerWc.remote.learn(directLocal, "origin-2", { ...described, workspace, team: "T2", botUserId: "U_BOT2" });
  await peerWc.remote.written();

  const msg = (channel: string, ts: string) => ({ type: "message", message: { channel, threadTs: ts, ts, user: "U1", text: "hi", addressed: true } });

  // Tier 1 adoption reuses movedLocal and persists Hub alias.
  await eventHandler!(HUB_PEER, {
    connect: `${movedHubId}@hub`,
    described: { ...described, workspace, team: "T1", botUserId: "U_BOT1" },
    event: msg("C1", "10.1"),
  }, workspace);
  assert.equal(received[0]?.connect, movedLocal);
  assert.equal(peerWc.remote.hubAlias(workspace, movedHubId), movedLocal);

  // Tier 2 adoption reuses directLocal via bot identity / thread match.
  await eventHandler!(HUB_PEER, {
    connect: "direct-bot@hub",
    described: { ...described, workspace, team: "T2", botUserId: "U_BOT2" },
    event: msg("C2", "20.2"),
  }, workspace);
  assert.equal(received[1]?.connect, directLocal);
  assert.equal(peerWc.remote.hubAlias(workspace, "direct-bot"), directLocal);

  // Contradicting Slack bot identity must NOT adopt a different connector even if local stem matches.
  peerWc.remote.learn("collide@origin-3", "origin-3", { ...described, workspace, team: "T3", botUserId: "U_OLD" });
  await peerWc.remote.written();
  await eventHandler!(HUB_PEER, {
    connect: "collide@hub",
    described: { ...described, workspace, team: "T3", botUserId: "U_DIFFERENT" },
    event: msg("C3", "30.3"),
  }, workspace);
  assert.equal(received[2]?.connect, `collide@hub.${workspace}`);

  // Brand-new Hub connector with no legacy remote match keeps standard <id>@hub.<ws>.
  await eventHandler!(HUB_PEER, {
    connect: "fresh-hub@hub",
    described: { ...described, workspace, team: "T9", botUserId: "U_NEW" },
    event: msg("C4", "40.4"),
  }, workspace);
  assert.equal(received[3]?.connect, `fresh-hub@hub.${workspace}`);

  // Original home station whose connect moved away (bare key "origin-home") then migrated to Hub
  // from the new station (hashed as hubConnectIdFor("origin-home@peer-gt1")).
  const originHomeHubId = hubConnectIdFor("origin-home@peer-gt1");
  peerWc.remote.learn("origin-home", "src-station", { ...described, workspace, team: "T5", botUserId: "U_HOME" });
  await peerWc.remote.written();
  await eventHandler!(HUB_PEER, {
    connect: `${originHomeHubId}@hub`,
    described: { ...described, workspace, team: "T5", botUserId: "U_HOME" },
    event: msg("C5", "50.5"),
  }, workspace);
  assert.equal(received[4]?.connect, "origin-home");
  assert.equal(peerWc.remote.hubAlias(workspace, originHomeHubId), "origin-home");

  // Mixed-version rolling upgrade: an older station saved { station: "hub" } without connectId;
  // after upgrading, self-healing still recovers and fills connectId.
  const mixedLocal = "mixed-ver@origin-6";
  const mixedHubId = hubConnectIdFor(mixedLocal);
  peerWc.remote.learn(mixedLocal, HUB_PEER, { ...described, workspace, team: "T6", botUserId: "U_MIX" });
  await peerWc.remote.written();
  assert.equal(peerWc.remote.hubAlias(workspace, mixedHubId), null);
  await eventHandler!(HUB_PEER, {
    connect: `${mixedHubId}@hub`,
    described: { ...described, workspace, team: "T6", botUserId: "U_MIX" },
    event: msg("C6", "60.6"),
  }, workspace);
  assert.equal(received[5]?.connect, mixedLocal);
  assert.equal(peerWc.remote.hubAlias(workspace, mixedHubId), mixedLocal);
});
