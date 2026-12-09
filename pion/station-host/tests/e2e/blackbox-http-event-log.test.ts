// Black-box HTTP member-door parity tests (Batch 10): SSE event log & ?since= cursor replay
// (corresponds to station/test/event-log.test.ts: single-reader SSE pump, concurrent w1/w2
// subscription before mutation, deterministic w2 fence proving zero cross-workspace leak,
// and ?since= query cursor replay of the post-cursor w1 event) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

class SingleReaderSse {
  private stream: any;
  private reader: LineReader;
  private textBuf = "";
  readonly events: SseEvent[] = [];
  private waiters: Array<() => void> = [];
  private closed = false;
  private pump: Promise<void>;

  constructor(stream: any, reader: LineReader) {
    this.stream = stream;
    this.reader = reader;
    this.pump = this.run();
  }

  private async run() {
    try {
      for (;;) {
        const chunk = await this.reader.chunk();
        if (chunk === null) break;
        this.textBuf += chunk.toString("utf8");
        for (;;) {
          const sep = this.textBuf.indexOf("\n\n");
          if (sep < 0) break;
          const block = this.textBuf.slice(0, sep);
          this.textBuf = this.textBuf.slice(sep + 2);
          const ev: SseEvent = {};
          for (const rawLine of block.split("\n")) {
            const line = rawLine.replace(/\r$/, "");
            if (line.startsWith("id:")) ev.id = line.slice(3).trim();
            else if (line.startsWith("event:")) ev.event = line.slice(6).trim();
            else if (line.startsWith("data:")) ev.data = ev.data ? `${ev.data}\n${line.slice(5).trim()}` : line.slice(5).trim();
          }
          if (ev.id || ev.event || ev.data) {
            this.events.push(ev);
            for (const w of this.waiters.splice(0)) w();
          }
        }
      }
    } catch {
      // Stream closed or reset during teardown.
    } finally {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w();
    }
  }

  async waitFor(pred: (ev: SseEvent) => boolean, label: string, timeoutMs = 15000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.events.find(pred);
      if (hit) return hit;
      if (this.closed) throw new Error(`SSE closed before ${label}; seen=${JSON.stringify(this.events)}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`SSE timeout waiting for ${label}; seen=${JSON.stringify(this.events)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 200));
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async close() {
    try { await this.stream.finish(); } catch {}
    await this.pump.catch(() => {});
  }
}

async function openSse(conn: any, path: string, headers: Record<string, string> = {}) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api" + path, headers: { "stillfail-lang": "en", ...headers } });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, `expected 200 for ${path}, got ${JSON.stringify(head)}`);
  const sse = new SingleReaderSse(stream, reader);
  (sse as any).headers = head.headers ?? {};
  return sse;
}

test("blackbox HTTP: GET /events SSE stream & ?since= cursor replay deliver workspace-scoped events", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  const streams: SingleReaderSse[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const joinedOwner = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && joinedOwner.helloReply.ok);

    const askJson = async (c: typeof homeOwner, method: string, path: string, body: unknown) => {
      const bytes = Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        "content-length": String(bytes.length),
      }, bytes);
      assert.equal(r.status, 200, `${method} ${path}: ${r.body.toString("utf8")}`);
      return JSON.parse(r.body.toString("utf8"));
    };

    // 1. Subscribe BOTH w1 and w2 BEFORE any mutation, each with a single persistent reader.
    const sseW1 = await openSse(homeOwner.conn, "/events");
    const sseW2 = await openSse(joinedOwner.conn, "/events");
    streams.push(sseW1, sseW2);
    const w1CursorEv = await sseW1.waitFor((e) => typeof e.id === "string" && e.id.includes("."), "w1 initial cursor");
    await sseW2.waitFor((e) => typeof e.id === "string" && e.id.includes("."), "w2 initial cursor");
    const lastId = w1CursorEv.id!;

    // 2. Mutate w1 (create session + update thread title) -> w1 stream receives the specific w1 `event: chat-changed` carrying `{"thread":<tid>}`.
    const w1Sess = (await askJson(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "EventLogW1Only" })) as { key: string; thread: { id: number } };
    const w1Tid = w1Sess.thread.id;
    await askJson(homeOwner, "PUT", `/threads/${w1Tid}/title`, { title: "EventLogW1Renamed" });
    const w1Delta = await sseW1.waitFor(
      (e) => e.event === "chat-changed" && e.data === JSON.stringify({ thread: w1Tid }),
      "w1 chat-changed delta",
    );
    assert.ok(w1Delta.id && w1Delta.id !== lastId, `expected new cursor id on w1 delta: ${JSON.stringify(w1Delta)}`);

    // 3. Mutate w2 as a deterministic observation fence: wait for w2's own chat-changed delta, then assert ZERO w1 events leaked into w2.
    const w2Sess = (await askJson(joinedOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "EventLogW2Fence" })) as { key: string; thread: { id: number } };
    const w2Tid = w2Sess.thread.id;
    await askJson(joinedOwner, "PUT", `/threads/${w2Tid}/title`, { title: "EventLogW2Renamed" });
    await sseW2.waitFor(
      (e) => e.event === "chat-changed" && e.data === JSON.stringify({ thread: w2Tid }),
      "w2 fence chat-changed delta",
    );
    const leaked = sseW2.events.filter((e) => e.data && (e.data === JSON.stringify({ thread: w1Tid }) || e.data.includes(`"id":${w1Tid}`) || e.data.includes(w1Sess.key) || e.data.includes("EventLogW1")));
    assert.equal(leaked.length, 0, `w2 SSE leaked w1 event(s): ${JSON.stringify(leaked)}`);

    // 4. Reconnect w1 with ?since=lastId (query cursor): verify stillfail-resumed=1, stillfail-head, and exact delta replay.
    const sseReplay = await openSse(homeOwner.conn, `/events?since=${encodeURIComponent(lastId)}`);
    streams.push(sseReplay);
    assert.equal((sseReplay as any).headers?.["stillfail-resumed"], "1", `expected stillfail-resumed=1: ${JSON.stringify((sseReplay as any).headers)}`);
    assert.ok(typeof (sseReplay as any).headers?.["stillfail-head"] === "string", `expected stillfail-head: ${JSON.stringify((sseReplay as any).headers)}`);
    const replayedDelta = await sseReplay.waitFor(
      (e) => e.event === "chat-changed" && e.data === JSON.stringify({ thread: w1Tid }),
      "w1 ?since= replayed chat-changed delta",
    );
    assert.equal(replayedDelta.id, w1Delta.id, `replayed event id should match original delta: ${JSON.stringify(replayedDelta)}`);

    // 5. Unknown/evicted cursor (another run id) cannot be resumed: stillfail-resumed is absent and station emits a fresh initial snapshot.
    const sseReset = await openSse(homeOwner.conn, "/events?since=0a0a0a0a.2");
    streams.push(sseReset);
    assert.equal((sseReset as any).headers?.["stillfail-resumed"], undefined, `foreign cursor must not resume: ${JSON.stringify((sseReset as any).headers)}`);
    const resetEv = await sseReset.waitFor(
      (e) => typeof e.id === "string" && e.id.includes("."),
      "w1 evicted/foreign cursor fresh cursor id",
    );
    assert.ok(resetEv.id && !resetEv.id.startsWith("0a0a0a0a."), `expected current run id on reset, got ${JSON.stringify(resetEv)}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await Promise.all(streams.map((s) => s.close()));
  }

  // 6. Handover events.json persistence & replay across restart:
  // Clean stop writes <data>/run/events.json with { log: { run, seq, events } }; re-launching continues the same run and replays from pre-stop cursor!
  const eventsPath = join(a.data, "run", "events.json");
  const keptOnDisk = readJson(eventsPath);
  assert.ok(keptOnDisk && typeof keptOnDisk.log?.run === "string" && Array.isArray(keptOnDisk.log?.events), `expected run/events.json with log on clean stop: ${JSON.stringify(keptOnDisk)}`);
  const handedRun = keptOnDisk.log.run as string;
  const station2 = await launch(a.data, a.app, env);
  const ep2 = await bound();
  const streams2: SingleReaderSse[] = [];
  try {
    const port2 = await given("mesh listening (restart)", () => station2.meshPort(), station2.err);
    await given("online (restart)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station2.err);
    const at2 = `127.0.0.1:${port2}`;
    const homeOwner2 = await openAdminConn(ep2, a.id, at2, signMemberJwt("w1", ep2.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    assert.ok(homeOwner2.helloReply.ok);
    const sseAfterRestart = await openSse(homeOwner2.conn, `/events?since=${encodeURIComponent(`${handedRun}.0`)}`);
    streams2.push(sseAfterRestart);
    assert.equal((sseAfterRestart as any).headers?.["stillfail-resumed"], "1", `expected resumed after handover: ${JSON.stringify((sseAfterRestart as any).headers)}`);
    const postRestartEv = await sseAfterRestart.waitFor(
      (e) => typeof e.id === "string" && e.id.startsWith(`${handedRun}.`),
      "post-restart events.json run continuity",
    );
    assert.ok(postRestartEv.id!.startsWith(`${handedRun}.`), `expected same run id ${handedRun}, got ${postRestartEv.id}`);
  } finally {
    await ep2.close();
    await station2.stop();
    await Promise.all(streams2.map((s) => s.close()));
  }
});
