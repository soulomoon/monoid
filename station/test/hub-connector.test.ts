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
import { HubConnectSurface } from "../src/connects/hub.ts";
import { WorkspaceConnects, fingerprint } from "../src/connects/workspace.ts";
import { hubConfig } from "../src/sessions/config.ts";
import type { ChatSurface } from "../src/sessions/chat.ts";
import type { Described } from "../src/connects/remote.ts";
import { HubClient, type HubSocketEvents } from "../src/mesh/hub-client.ts";
import type { Inbox } from "../src/mesh/bus.ts";
import { given } from "./hub-fakes.ts";
import { attachHubInbound } from "../src/mesh/hub-transport.ts";
import { HUB_CONNECTORS, type FromHub, type ToHub, decodeToHub } from "../src/mesh/hub-protocol.ts";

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
