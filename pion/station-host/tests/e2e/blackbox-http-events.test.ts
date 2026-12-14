// Black-box HTTP member-door parity tests (Batch 6E): events.test.ts
// (GET /events SSE baseline handshake, live workspace-scoped thread fan-out, viewer-scoped hidden
// mark isolation, cross-workspace isolation between home and joined, ?since= replay of missed events,
// and unknown-run missed event; opening frames and follow headers, session/thread/mark/removal deltas to their viewers,
// takeover and afresh-cursor resumes; and resumes across station processes after a crash, a cut or unreadable
// run/events.json, or a clean handover)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

class SseStream {
  private stream: any;
  private reader: LineReader;
  private textBuf = "";
  readonly events: SseEvent[] = [];
  /// Everything the stream said, as it said it (frames with neither id, event nor data too).
  raw = "";
  readonly headers: Record<string, string>;
  private waiters: Array<() => void> = [];
  private closed = false;
  private pump: Promise<void>;

  constructor(stream: any, reader: LineReader, headers: Record<string, string> = {}) {
    this.stream = stream;
    this.reader = reader;
    this.headers = headers;
    this.pump = this.run();
  }

  private async run() {
    try {
      for (;;) {
        const chunk = await this.reader.chunk();
        if (chunk === null) break;
        this.textBuf += chunk.toString("utf8");
        this.raw += chunk.toString("utf8");
        for (;;) {
          const sep = this.textBuf.indexOf("\n\n");
          if (sep < 0) break;
          const block = this.textBuf.slice(0, sep);
          this.textBuf = this.textBuf.slice(sep + 2);
          const ev: SseEvent = {};
          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) ev.id = line.slice(4).trim();
            else if (line.startsWith("event: ")) ev.event = line.slice(7).trim();
            else if (line.startsWith("data: ")) ev.data = ev.data === undefined ? line.slice(6) : `${ev.data}\n${line.slice(6)}`;
          }
          if (ev.id !== undefined || ev.event !== undefined || ev.data !== undefined) {
            this.events.push(ev);
            const ws = this.waiters.splice(0);
            for (const w of ws) w();
          }
        }
      }
    } catch {
      // Stream closed during teardown.
    } finally {
      this.closed = true;
      const ws = this.waiters.splice(0);
      for (const w of ws) w();
    }
  }

  async waitFor(pred: (ev: SseEvent) => boolean, label: string, timeoutMs = 15000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.events.find(pred);
      if (hit) return hit;
      if (this.closed) throw new Error(`SSE stream closed before ${label}; seen=${JSON.stringify(this.events.map((e) => ({ id: e.id, event: e.event })))}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for SSE ${label}; seen=${JSON.stringify(this.events.map((e) => ({ id: e.id, event: e.event })))}`);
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
  return new SseStream(stream, reader, head.headers ?? {});
}

test("blackbox HTTP: GET /events SSE streams live deltas, isolates viewers & workspaces, and replays via ?since=", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  const streams: SseStream[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const alice = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-alice", email: "alice@example.com" }));
    const bob = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-bob", email: "bob@example.com" }));
    const carol = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-carol", email: "carol@example.com" }));
    assert.ok(alice.helloReply.ok && bob.helloReply.ok && carol.helloReply.ok);

    const ask = async (c: typeof alice, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Open SSE streams for Alice (w1), Bob (w1), Carol (w2) and confirm initial `made` + cursor `id` baseline.
    // (Fresh streams without `?since=` intentionally omit `event: overview`; resuming streams emit it.)
    const sseAlice = await openSse(alice.conn, "/events");
    const sseBob = await openSse(bob.conn, "/events");
    const sseCarol = await openSse(carol.conn, "/events");
    streams.push(sseAlice, sseBob, sseCarol);

    for (const [label, s] of [["alice", sseAlice], ["bob", sseBob], ["carol", sseCarol]] as const) {
      const made = await s.waitFor((e) => e.event === "made", `${label} made`);
      assert.deepEqual(JSON.parse(made.data!), { rows: true, marks: true, shared: true });
      const cursor = await s.waitFor((e) => Boolean(e.id) && !e.event, `${label} initial cursor id`);
      assert.match(cursor.id!, /^[^.]+\.\d+$/, `unexpected initial cursor id for ${label}: ${cursor.id}`);
    }

    // 2. Create a session in w1 and classify it -> Alice and Bob both receive workspace-scoped `event: thread`; Carol (w2) does not.
    const c1 = await ask(alice, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W1LiveEventChat" });
    assert.equal(c1.status, 200, c1.text);
    const thread1 = c1.json.thread.id as number;
    assert.equal((await ask(alice, "PUT", `/threads/${thread1}/classification`, { project: "Alpha" })).status, 200);

    const aliceEv1 = await sseAlice.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread1}`), "alice w1 thread event");
    const bobEv1 = await sseBob.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread1}`), "bob w1 thread event");
    assert.ok(aliceEv1.id && bobEv1.id, "live events must carry event ids");

    // 3. Alice sets a personal `hidden` mark -> Alice receives `event: hidden`, Bob does NOT.
    const hideRes = await ask(alice, "PUT", `/threads/${thread1}/hidden`, { hidden: true });
    assert.equal(hideRes.status, 200, hideRes.text);
    const aliceHidden = await sseAlice.waitFor((e) => e.event === "hidden" && !!e.data && e.data.includes(`"thread":${thread1}`), "alice personal hidden mark");
    assert.ok(aliceHidden.id, "hidden event must carry an id");

    // Trigger a shared `thread` event on a second w1 chat as a barrier for Bob, and a w2 `thread` event as a barrier for Carol.
    const c2 = await ask(alice, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W1BarrierChat" });
    assert.equal(c2.status, 200, c2.text);
    const thread2 = c2.json.thread.id as number;
    assert.equal((await ask(alice, "PUT", `/threads/${thread2}/classification`, { project: "Alpha" })).status, 200);
    await sseBob.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread2}`), "bob w1 barrier event");
    assert.ok(
      !sseBob.events.some((e) => e.event === "hidden" && !!e.data && e.data.includes(`"thread":${thread1}`)),
      `Bob must not receive Alice's personal hidden mark: ${JSON.stringify(sseBob.events.filter((e) => e.event === "hidden"))}`,
    );

    const cw2 = await ask(carol, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W2BarrierChat" });
    assert.equal(cw2.status, 200, cw2.text);
    const threadW2 = cw2.json.thread.id as number;
    assert.equal((await ask(carol, "PUT", `/threads/${threadW2}/classification`, { project: "Gamma" })).status, 200);
    await sseCarol.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${threadW2}`), "carol w2 barrier event");
    assert.ok(
      !sseCarol.events.some((e) => e.event === "thread" && !!e.data && (e.data.includes(`"id":${thread1}`) || e.data.includes(`"id":${thread2}`))),
      "Carol (w2) must not receive w1 thread events",
    );

    // 4. Replay via ?since=<lastId>: create a 3rd w1 chat + classification, then open a fresh stream from aliceEv1.id -> replays thread2 & thread3 without `missed`.
    const c3 = await ask(alice, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W1ReplayChat" });
    assert.equal(c3.status, 200, c3.text);
    const thread3 = c3.json.thread.id as number;
    assert.equal((await ask(alice, "PUT", `/threads/${thread3}/classification`, { project: "Alpha" })).status, 200);

    const sseReplay = await openSse(alice.conn, `/events?since=${encodeURIComponent(aliceEv1.id!)}`);
    streams.push(sseReplay);
    await sseReplay.waitFor((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread3}`), "replay thread3");
    await sseReplay.waitFor((e) => e.event === "overview", "replay overview on ?since= reconnect");
    assert.ok(sseReplay.events.some((e) => e.event === "thread" && !!e.data && e.data.includes(`"id":${thread2}`)), "replay must include intermediate thread2");
    assert.ok(!sseReplay.events.some((e) => e.event === "missed"), "valid ?since= must not emit missed");

    // 5. Unknown run id in ?since= -> emits `event: missed`.
    const sseMissed = await openSse(alice.conn, "/events?since=deadbeef.9999");
    streams.push(sseMissed);
    await sseMissed.waitFor((e) => e.event === "missed", "unknown-run missed event");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await Promise.all(streams.map((s) => s.close()));
    await station.stop();
  }
});

test("blackbox HTTP: GET /events fans out chat-shared, viewer-scoped muted/read/pin/draft marks, delta ordering, and handover display names", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  let station = await launch(a.data, a.app, env);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  const streams: SseStream[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const lin = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-lin", email: "lin@example.com" }));
    const bob = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-bob", email: "bob@example.com" }));
    const carol = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-carol", email: "carol@example.com" }));
    assert.ok(lin.helloReply.ok && bob.helloReply.ok && carol.helloReply.ok);

    const ask = async (c: typeof lin, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const sseLin = await openSse(lin.conn, "/events");
    const sseBob = await openSse(bob.conn, "/events");
    const sseCarol = await openSse(carol.conn, "/events");
    streams.push(sseLin, sseBob, sseCarol);
    for (const s of [sseLin, sseBob, sseCarol]) {
      await s.waitFor((e) => e.event === "made", "made");
      await s.waitFor((e) => Boolean(e.id) && !e.event, "initial cursor id");
    }

    // 1. Creating a w1 chat emits `chat-shared` to w1 viewers (lin, bob), never to w2 (carol).
    const c1 = await ask(lin, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "SharedW1Chat" });
    assert.equal(c1.status, 200, c1.text);
    const key1 = (c1.json.key ?? c1.json.session?.key) as string;
    const thread1 = c1.json.thread.id as number;
    await sseLin.waitFor((e) => e.event === "chat-shared" && !!e.data && e.data.includes(key1), "lin chat-shared");
    await sseBob.waitFor((e) => e.event === "chat-shared" && !!e.data && e.data.includes(key1), "bob chat-shared");

    // 2. Viewer-scoped marks (read -> muted -> pin -> boardDrafts -> read2) arrive for lin in strict delta order.
    assert.equal((await ask(lin, "PUT", `/threads/${thread1}/read`, { n: 1 })).status, 200);
    assert.equal((await ask(lin, "PUT", `/threads/${thread1}/muted`, { muted: true })).status, 200);
    assert.equal((await ask(lin, "PUT", `/sessions/${encodeURIComponent(key1)}/pin`)).status, 200);
    const nowMs = Date.now();
    const draftRes = await ask(lin, "PUT", "/board/drafts", {
      drafts: [{ id: "d1", owner: "u-lin", rev: 1, title: "Draft One", station: a.id, stationName: "a", at: nowMs, updatedAt: nowMs, files: [] }],
    });
    assert.equal(draftRes.status, 200, draftRes.text);
    assert.equal((await ask(lin, "PUT", `/threads/${thread1}/read`, { n: 2 })).status, 200);

    const evRead1 = await sseLin.waitFor((e) => e.event === "read" && !!e.data && e.data.includes(`"thread":${thread1}`) && e.data.includes(`"n":1`), "lin read 1");
    const evMuted = await sseLin.waitFor((e) => e.event === "muted" && !!e.data && e.data.includes(`"thread":${thread1}`), "lin muted");
    const evPin = await sseLin.waitFor((e) => e.event === "pin" && !!e.data && e.data.includes(key1), "lin pin");
    const evDraft = await sseLin.waitFor((e) => e.event === "boardDrafts" && !!e.data && e.data.includes(`"workspace":"w1"`), "lin boardDrafts");
    const evRead2 = await sseLin.waitFor((e) => e.event === "read" && !!e.data && e.data.includes(`"thread":${thread1}`) && e.data.includes(`"n":2`), "lin read 2");
    const seq = (id: string) => Number(id.split(".")[1]);
    const ordered = [evRead1, evMuted, evPin, evDraft, evRead2].map((e) => seq(e.id!));
    for (let i = 1; i < ordered.length; i++) {
      assert.ok(ordered[i]! > ordered[i - 1]!, `expected strictly increasing mark delta ids, got ${JSON.stringify(ordered)}`);
    }

    // 3. Barriers confirm Bob (same workspace) never receives Lin's personal marks and Carol (w2) never receives w1 shared/marks.
    const c2 = await ask(lin, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W1Barrier2" });
    assert.equal(c2.status, 200, c2.text);
    const key2 = (c2.json.key ?? c2.json.session?.key) as string;
    await sseBob.waitFor((e) => e.event === "chat-shared" && !!e.data && e.data.includes(key2), "bob barrier chat-shared");
    for (const kind of ["read", "muted", "pin", "boardDrafts"]) {
      assert.ok(!sseBob.events.some((e) => e.event === kind), `bob must not receive lin's ${kind}`);
    }
    const cw2 = await ask(carol, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "W2Barrier2" });
    assert.equal(cw2.status, 200, cw2.text);
    const keyW2 = (cw2.json.key ?? cw2.json.session?.key) as string;
    await sseCarol.waitFor((e) => e.event === "chat-shared" && !!e.data && e.data.includes(keyW2), "carol w2 barrier chat-shared");
    assert.ok(!sseCarol.events.some((e) => e.event === "chat-shared" && !!e.data && (e.data.includes(key1) || e.data.includes(key2))), "carol must not receive w1 chat-shared");

    // 4. Clean stop hands over `run/events.json` preserving `shared` and viewer `names`; next process resumes without replaying `chat-shared`.
    const lastLinId = [...sseLin.events].reverse().find((e) => e.id)?.id!;
    assert.ok(lastLinId);
    await station.stop();
    await Promise.all(eps.splice(0).map((e) => e.close()));
    await Promise.all(streams.splice(0).map((s) => s.close()));

    const handed = readJson(join(a.data, "run", "events.json"));
    assert.ok(handed && handed.shared && Array.isArray(handed.shared.rows), `expected handed shared baseline: ${JSON.stringify(handed)}`);
    assert.ok(Array.isArray(handed.names) && handed.names.some(([em, nm]: [string, string]) => em === "lin@example.com" && nm === "Lin"), `expected handed viewer display names: ${JSON.stringify(handed.names)}`);

    station = await launch(a.data, a.app, env);
    const port2 = await given("restarted mesh listening", () => station.meshPort(), station.err);
    await given("restarted online at plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const ep2 = await bound();
    eps.push(ep2);
    const lin2 = await openAdminConn(ep2, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", ep2.id(), "owner", { sub: "u-lin", email: "lin@example.com" }));
    assert.ok(lin2.helloReply.ok);
    const sseResumed = await openSse(lin2.conn, `/events?since=${encodeURIComponent(lastLinId)}`);
    streams.push(sseResumed);
    assert.equal(sseResumed.headers["stillfail-resumed"], "1", "stream must resume across handover");
    await sseResumed.waitFor((e) => e.event === "overview", "resumed overview");
    assert.ok(!sseResumed.events.some((e) => e.event === "missed"), "valid handover resume must not emit missed");
    // Trigger a post-handover whole `sharedOf` read covering `key1` by deleting `key2`;
    // once `key2`'s removal arrives, `key1` must still NOT have been spuriously replayed.
    const del2 = await ask(lin2, "DELETE", `/sessions/${encodeURIComponent(key2)}`);
    assert.equal(del2.status, 200, del2.text);
    await sseResumed.waitFor(
      (e) => e.event === "chat-shared-removed" && !!e.data && e.data.includes(key2),
      "post-handover key2 chat-shared-removed",
    );
    assert.ok(
      !sseResumed.events.some((e) => e.event === "chat-shared" && !!e.data && e.data.includes(key1)),
      "preserved names & shared baseline must not spuriously replay chat-shared for key1 after whole sharedOf read",
    );
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await Promise.all(streams.map((s) => s.close()));
    await station.stop();
  }
});


/// One station of workspace w1 (w2 joined), its members' connections made by `member`.
async function eventsStation() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps: any[] = [];
  const streams: SseStream[] = [];
  let station = await launch(a.data, a.app, env);
  let at = "";
  const up = async () => {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    at = `127.0.0.1:${port}`;
  };
  await up();
  const member = async (ws: string, role: string, email: string) => {
    const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    eps.push(ep);
    return memberOn(ep, ws, role, email);
  };
  /// A member's connection from a device (`ep`) of theirs: a second one from the same device is the same device.
  const memberOn = async (ep: any, ws: string, role: string, email: string) => {
    const c = await openAdminConn(ep, a.id, at, signMemberJwt(ws, ep.id(), role, { sub: `u-${email.split("@")[0]}`, email }));
    assert.ok(c.helloReply.ok, JSON.stringify(c.helloReply));
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const sse = async (path: string, headers: Record<string, string> = {}) => { const s = await openSse(c.conn, path, headers); streams.push(s); return s; };
    /// Its link gone: its endpoint closed, its streams cut.
    const drop = async () => { await ep.close(); };
    return { ask, sse, drop, ep };
  };
  return {
    a, env, member, memberOn,
    get station() { return station; },
    /// Stopped (a clean handover) or killed (a crash), its members' connections and streams with it; then started again.
    restart: async (how: "stop" | "kill", between: () => void = () => {}) => {
      await (how === "stop" ? station.stop() : station.kill());
      await Promise.all(eps.splice(0).map((e) => e.close()));
      await Promise.all(streams.splice(0).map((s) => s.close()));
      between();
      station = await launch(a.data, a.app, env);
      await up();
    },
    close: async () => {
      await Promise.all(eps.map((e) => e.close()));
      await Promise.all(streams.map((s) => s.close()));
      await station.stop();
    },
  };
}

const runOf = (id: string) => id.split(".")[0]!;
const seqOf = (id: string) => Number(id.split(".")[1]);
const dataOf = (e: SseEvent) => JSON.parse(e.data!);
/// The id alone a stream read afresh is told (no event, no data).
const BARE = /(?:^|\n\n)id: ([^\n]+)\n\n/;

test("blackbox HTTP: GET /events opening frames and follow headers, session/thread/mark deltas to their viewers, takeover and afresh-cursor resumes, and removals", { skip, timeout: 90000 }, async () => {
  const s = await eventsStation();
  try {
    const lin = await s.member("w1", "owner", "lin@example.com");
    const bob = await s.member("w1", "member", "bob@example.com");

    // 1. Read afresh: `retry: 3000`, then `made`, then where the log is as an id alone; no resume headers.
    const sLin = await lin.sse("/events");
    const sBob = await bob.sse("/events");
    for (const st of [sLin, sBob]) {
      await st.waitFor((e) => Boolean(e.id) && !e.event, "initial cursor id");
      assert.ok(st.raw.startsWith(`retry: 3000\n\nevent: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\nid: `), JSON.stringify(st.raw.slice(0, 200)));
      assert.equal(st.headers["stillfail-resumed"], undefined);
      assert.equal(st.headers["stillfail-head"], undefined, "a stream read afresh is told no head");
    }
    // `running=1` follows the sessions at work (live rates said); `spare=1` with it spares what is not opened; without it, nothing.
    const sRunning = await lin.sse("/events?running=1");
    assert.equal(sRunning.headers["stillfail-follows"], "running");
    assert.equal(sRunning.headers["stillfail-live-rates"], "1");
    assert.equal(sRunning.headers["stillfail-spared"], undefined);
    const sSpared = await lin.sse("/events?running=1&spare=1&open=nope");
    assert.equal(sSpared.headers["stillfail-follows"], "running");
    assert.equal(sSpared.headers["stillfail-spared"], "1");
    const sSpareAlone = await lin.sse("/events?spare=1&open=nope");
    assert.equal(sSpareAlone.headers["stillfail-follows"], undefined, "spare=1 without running=1 follows nothing");
    assert.equal(sSpareAlone.headers["stillfail-spared"], undefined);

    // 2. A chat begun: its `session` and `chat-shared` told to both of w1's viewers under one id each, of one run.
    const c1 = await lin.ask("POST", "/sessions", { runtime: "claude", profile: "cc", title: "Deltas" });
    assert.equal(c1.status, 200, c1.text);
    const key1 = c1.json.key as string;
    const tid1 = c1.json.thread.id as number;
    const sessionOn = (st: SseEvent[], key: string) => st.find((e) => e.event === "session" && dataOf(e).key === key);
    const sharedOn = (st: SseEvent[], key: string) => st.find((e) => e.event === "chat-shared" && dataOf(e).id === key);
    for (const st of [sLin, sBob]) {
      await st.waitFor((e) => e.event === "chat-shared" && dataOf(e).id === key1, "chat-shared of the new chat");
      await st.waitFor((e) => e.event === "session" && dataOf(e).key === key1, "its session told");
    }
    assert.equal(sessionOn(sLin.events, key1)!.id, sessionOn(sBob.events, key1)!.id, "what is told to everyone has one id on all streams");
    assert.equal(sharedOn(sLin.events, key1)!.id, sharedOn(sBob.events, key1)!.id);

    // 3. What is said in its thread: `thread` with the entries as written, and `chat-changed`, to both.
    assert.equal((await lin.ask("POST", `/threads/${tid1}/messages`, { text: "hello there" })).status, 200);
    for (const st of [sLin, sBob]) {
      const th = await st.waitFor((e) => e.event === "thread" && dataOf(e).id === tid1 && dataOf(e).entries.some((x: any) => x.text === "hello there"), "thread entries");
      const said = dataOf(th).entries.find((x: any) => x.text === "hello there");
      assert.equal(said.n, 1);
      assert.equal(said.author, "lin@example.com");
      await st.waitFor((e) => e.event === "chat-changed" && dataOf(e).thread === tid1, "chat-changed");
    }
    // The agent's answer (entry 2) is told too; it is what a card dismissal names.
    for (const st of [sLin, sBob]) {
      const answer = dataOf(await st.waitFor((e) => e.event === "thread" && dataOf(e).id === tid1 && dataOf(e).entries.some((x: any) => x.n === 2), "the agent's answer"));
      const said = answer.entries.find((x: any) => x.n === 2);
      assert.equal(said.authorKind, "agent");
      assert.equal(said.author, key1);
      assert.equal(said.text, "a-reply-1");
      assert.equal(said.kind, "message");
    }

    // 4. What a viewer marks is told to their streams alone, as written: Lin's hidden, kept, dismiss and pin; Bob's read.
    const heard = [...sLin.events].reverse().find((e) => e.id)!.id!;
    assert.equal((await lin.ask("PUT", `/threads/${tid1}/hidden`, { hidden: true })).status, 200);
    assert.equal((await lin.ask("PUT", `/threads/${tid1}/keep`, {})).status, 200);
    const dismissed = await lin.ask("PUT", `/threads/${tid1}/dismissed`, { n: 2 });
    assert.equal(dismissed.status, 200, dismissed.text);
    assert.equal((await lin.ask("PUT", `/sessions/${encodeURIComponent(key1)}/pin`)).status, 200);
    assert.equal((await bob.ask("PUT", `/threads/${tid1}/read`, { n: 2 })).status, 200);
    const pin = await sLin.waitFor((e) => e.event === "pin", "lin pin");
    assert.deepEqual(dataOf(await sLin.waitFor((e) => e.event === "hidden", "lin hidden")), { thread: tid1, hidden: true });
    assert.deepEqual(dataOf(await sLin.waitFor((e) => e.event === "kept", "lin kept")), { thread: tid1, kept: true });
    assert.deepEqual(dataOf(await sLin.waitFor((e) => e.event === "dismiss", "lin dismiss")), { thread: tid1, n: 2 });
    assert.equal(dataOf(pin).session, key1);
    assert.equal(typeof dataOf(pin).at, "number");
    assert.deepEqual(dataOf(await sBob.waitFor((e) => e.event === "read", "bob read")), { thread: tid1, n: 2, viewer: "bob@example.com" });
    // Muted, and a kept chat let go (`kept: false`), as written to Lin's streams alone.
    assert.equal((await lin.ask("PUT", `/threads/${tid1}/muted`, { muted: true })).status, 200);
    const unkept = await lin.ask("DELETE", `/threads/${tid1}/keep`);
    assert.equal(unkept.status, 200, unkept.text);
    assert.deepEqual(dataOf(await sLin.waitFor((e) => e.event === "muted", "lin muted")), { thread: tid1, muted: true });
    assert.deepEqual(dataOf(await sLin.waitFor((e) => e.event === "kept" && dataOf(e).kept === false, "lin kept: false")), { thread: tid1, kept: false });
    // What is written of a chat beside what is said in it (a share to another workspace): `chat-mark`, to all who see it.
    const shared = await lin.ask("PUT", `/sessions/${encodeURIComponent(key1)}/xshare`, { to: [{ workspace: "w-ext-1", name: "Partner", stations: [{ id: "ab".repeat(32), name: "p1" }] }], write: false });
    assert.equal(shared.status, 200, shared.text);
    for (const st of [sLin, sBob]) {
      const mark = dataOf(await st.waitFor((e) => e.event === "chat-mark" && dataOf(e).session === key1, "chat-mark"));
      assert.deepEqual(mark, { thread: null, session: key1, share: { to: [{ workspace: "w-ext-1", name: "Partner" }], write: false } });
    }

    // 5. A stream that takes over (its predecessor still open) from the last id Lin's heard: told again what came after,
    // with the ids they had, and only what is Lin's (not Bob's read).
    const takeover = await lin.sse(`/events?since=${encodeURIComponent(heard)}`);
    assert.equal(takeover.headers["stillfail-resumed"], "1");
    await takeover.waitFor((e) => e.event === "replay-end", "replay-end");
    const after = (st: SseEvent[]) => st.filter((e) => e.id && e.event && e.event !== "overview" && seqOf(e.id) > seqOf(heard) && seqOf(e.id) <= seqOf(takeover.headers["stillfail-head"]!)).map((e) => `${e.id} ${e.event}`);
    // (what says a thing whole, a session or a shared row, is kept as it was last told only: told again as the last of it)
    const whole = (x: string) => x.endsWith(" session") || x.endsWith(" chat-shared");
    assert.deepEqual(after(takeover.events).filter((x) => !whole(x)), after(sLin.events).filter((x) => !whole(x)), "told again as its predecessor was told");
    for (const x of after(takeover.events).filter(whole)) assert.ok(after(sLin.events).includes(x), `${x} as its predecessor was told it`);
    assert.ok(after(takeover.events).some((x) => x.endsWith(" pin")) && after(takeover.events).some((x) => x.endsWith(" dismiss")), JSON.stringify(after(takeover.events)));
    assert.ok(!takeover.events.some((e) => e.event === "read"), "not another viewer's read");
    assert.ok(!BARE.test(takeover.raw), `a stream that comes back is told no position of its own: ${JSON.stringify(takeover.raw.slice(0, 400))}`);

    // 6. A stream read afresh is told where the log is; one coming back from there after its link went is told what came
    // after it (the second chat), not what came before (the first), up to `stillfail-head` replayed, after it as it happens.
    const linAway = await s.member("w1", "owner", "lin@example.com");
    const quiet = await linAway.sse("/events");
    await quiet.waitFor((e) => Boolean(e.id) && !e.event, "afresh cursor");
    const cursor = BARE.exec(quiet.raw)![1]!;
    assert.equal(runOf(cursor), runOf(heard));
    await linAway.drop();
    const c2 = await lin.ask("POST", "/sessions", { runtime: "claude", profile: "cc", title: "WhileAway" });
    assert.equal(c2.status, 200, c2.text);
    const key2 = c2.json.key as string;
    await sBob.waitFor((e) => e.event === "chat-shared" && dataOf(e).id === key2, "barrier: second chat told");
    await sBob.waitFor((e) => e.event === "session" && dataOf(e).key === key2, "barrier: second session told");
    const back = await lin.sse(`/events?since=${encodeURIComponent(cursor)}`);
    assert.equal(back.headers["stillfail-resumed"], "1");
    const head = back.headers["stillfail-head"]!;
    assert.match(head, /^[^.]+\.\d+$/);
    await back.waitFor((e) => e.event === "replay-end", "replay-end");
    const replayed = back.events.find((e) => e.event === "chat-shared" && dataOf(e).id === key2);
    assert.ok(replayed && seqOf(replayed.id!) <= seqOf(head), `the chat begun while away, within the head: ${head} ${replayed?.id}`);
    const session2 = await back.waitFor((e) => e.event === "session" && dataOf(e).key === key2, "the session begun while away");
    assert.ok(seqOf(session2.id!) <= seqOf(head), `replayed, within the head: ${head} ${session2.id}`);
    // Not what was told before the cursor (the first chat as it began); what of it was told after (its turn's end) may be.
    const firstTold = [sessionOn(sLin.events, key1)!.id!, sharedOn(sLin.events, key1)!.id!];
    assert.ok(firstTold.every((id) => seqOf(id) <= seqOf(cursor) && !back.events.some((e) => e.id === id)), `not what was told before the cursor: ${firstTold}`);
    assert.ok(back.events.filter((e) => e.id).every((e) => seqOf(e.id!) > seqOf(cursor)), "only what came after the cursor");
    assert.ok(!back.events.some((e) => e.event === "missed"));
    assert.ok(!BARE.test(back.raw), `resumed: no position of its own: ${JSON.stringify(back.raw.slice(0, 400))}`);
    const c3 = await lin.ask("POST", "/sessions", { runtime: "claude", profile: "cc", title: "AfterHead" });
    assert.equal(c3.status, 200, c3.text);
    const key3 = c3.json.key as string;
    const later = await back.waitFor((e) => e.event === "chat-shared" && dataOf(e).id === key3, "told as it happens");
    assert.ok(seqOf(later.id!) > seqOf(head));
    const ids = back.events.filter((e) => e.id).map((e) => e.id!);
    assert.ok(ids.every((id, i) => runOf(id) === runOf(cursor) && seqOf(id) > seqOf(cursor) && (i === 0 || seqOf(id) > seqOf(ids[i - 1]!))), JSON.stringify(ids));

    // 7. A chat removed: `session-removed`, `thread-removed` and `chat-shared-removed`, to both of w1's viewers.
    assert.equal((await lin.ask("DELETE", `/sessions/${encodeURIComponent(key1)}`)).status, 200);
    for (const st of [sLin, sBob]) {
      assert.deepEqual(dataOf(await st.waitFor((e) => e.event === "session-removed", "session-removed")), { key: key1 });
      assert.deepEqual(dataOf(await st.waitFor((e) => e.event === "thread-removed", "thread-removed")), { id: tid1 });
      assert.deepEqual(dataOf(await st.waitFor((e) => e.event === "chat-shared-removed", "chat-shared-removed")), { id: key1 });
      const all = st.events.filter((e) => e.id).map((e) => seqOf(e.id!));
      assert.deepEqual(all, [...all].sort((x, y) => x - y), "ids go up on each stream");
      assert.equal(new Set(st.events.filter((e) => e.id).map((e) => runOf(e.id!))).size, 1, "of one run of the station");
    }
    // Nothing of Lin's marks reached Bob, before or after.
    for (const kind of ["hidden", "kept", "dismiss", "pin", "muted"]) assert.ok(!sBob.events.some((e) => e.event === kind), `bob must not receive lin's ${kind}`);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: GET /events across station processes: a crash, a cut, baseline-less or unreadable run/events.json is missed; a clean handover goes on numbered, with what the next process told meanwhile", { skip, timeout: 120000 }, async () => {
  const s = await eventsStation();
  const handed = join(s.a.data, "run", "events.json");
  const lastIdOf = (st: SseStream) => [...st.events].reverse().find((e) => e.id)!.id!;
  try {
    let lin = await s.member("w1", "owner", "lin@example.com");
    let st = await lin.sse("/events");
    const c1 = await lin.ask("POST", "/sessions", { runtime: "claude", profile: "cc", title: "BeforeCrash" });
    assert.equal(c1.status, 200, c1.text);
    await st.waitFor((e) => e.event === "chat-shared" && dataOf(e).id === c1.json.key, "first chat");

    // 1. A crash hands nothing over: the next process tells a stream from before that it missed what was.
    let heard = lastIdOf(st);
    await s.restart("kill");
    assert.equal(existsSync(handed), false, "a crash hands nothing over");
    lin = await s.member("w1", "owner", "lin@example.com");
    st = await lin.sse(`/events?since=${encodeURIComponent(heard)}`);
    await st.waitFor((e) => e.event === "missed", "missed after a crash");
    assert.equal(st.headers["stillfail-resumed"], undefined);
    await st.waitFor((e) => Boolean(e.id) && !e.event, "read afresh: a cursor of the new run");
    assert.notEqual(runOf(BARE.exec(st.raw)![1]!), runOf(heard));

    // 2. A clean handover cut short (what does not read) is not taken up, and is gone.
    heard = lastIdOf(st);
    await s.restart("stop", () => {
      assert.ok(existsSync(handed), "a clean stop hands over run/events.json");
      writeFileSync(handed, readFileSync(handed, "utf8").slice(0, 100));
    });
    lin = await s.member("w1", "owner", "lin@example.com");
    st = await lin.sse(`/events?since=${encodeURIComponent(heard)}`);
    await st.waitFor((e) => e.event === "missed", "missed after a cut handover");
    assert.equal(st.headers["stillfail-resumed"], undefined);
    assert.equal(existsSync(handed), false, "what does not read is set aside");

    // 3. A handover from before the shared chat list was handed over (no `shared` baseline) cannot resume a stream.
    heard = lastIdOf(st);
    await s.restart("stop", () => {
      const was = JSON.parse(readFileSync(handed, "utf8"));
      assert.ok(was.shared, "a handover says its shared baseline");
      delete was.shared;
      writeFileSync(handed, JSON.stringify(was));
    });
    lin = await s.member("w1", "owner", "lin@example.com");
    st = await lin.sse(`/events?since=${encodeURIComponent(heard)}`);
    await st.waitFor((e) => e.event === "missed", "missed after a handover without a shared baseline");
    assert.equal(st.headers["stillfail-resumed"], undefined);

    // 4. What can be neither read nor removed (a directory there) fails no stream: answered, told it missed.
    heard = lastIdOf(st);
    await s.restart("stop", () => {
      rmSync(handed, { force: true, recursive: true });
      mkdirSync(handed);
    });
    lin = await s.member("w1", "owner", "lin@example.com");
    st = await lin.sse(`/events?since=${encodeURIComponent(heard)}`);
    await st.waitFor((e) => e.event === "missed", "missed with an unreadable handover");
    assert.equal(st.headers["stillfail-resumed"], undefined);
    assert.ok(s.station.alive(), "the station keeps running");
    rmSync(handed, { force: true, recursive: true });

    // 5. A clean handover: what the next process tells before the stream comes back (a chat begun there) is kept for it,
    // and the stream goes on in the same run, numbered on from the last id it heard.
    heard = lastIdOf(st);
    await s.restart("stop");
    lin = await s.member("w1", "owner", "lin@example.com");
    // (another member's stream, read afresh, the barrier: what the chat begun says is told before Lin's comes back)
    const bob = await s.member("w1", "member", "bob@example.com");
    const barrier = await bob.sse("/events");
    await barrier.waitFor((e) => Boolean(e.id) && !e.event, "barrier stream open");
    const c2 = await lin.ask("POST", "/sessions", { runtime: "claude", profile: "cc", title: "WhileAway" });
    assert.equal(c2.status, 200, c2.text);
    await barrier.waitFor((e) => e.event === "chat-shared" && dataOf(e).id === c2.json.key, "barrier: chat-shared told");
    await barrier.waitFor((e) => e.event === "session" && dataOf(e).key === c2.json.key, "barrier: session told");
    const back = await lin.sse(`/events?since=${encodeURIComponent(heard)}`);
    assert.equal(back.headers["stillfail-resumed"], "1");
    await back.waitFor((e) => e.event === "replay-end", "replay-end");
    assert.ok(!back.events.some((e) => e.event === "missed"));
    const told = await back.waitFor((e) => e.event === "chat-shared" && dataOf(e).id === c2.json.key, "chat begun while away");
    const session2 = await back.waitFor((e) => e.event === "session" && dataOf(e).key === c2.json.key, "its session");
    for (const e of [told, session2]) assert.ok(seqOf(e.id!) <= seqOf(back.headers["stillfail-head"]!), `replayed, within the head: ${e.id} ${back.headers["stillfail-head"]}`);
    const ids = back.events.filter((e) => e.id).map((e) => e.id!);
    assert.ok(ids.length > 0 && ids.every((id, i) => runOf(id) === runOf(heard) && seqOf(id) > seqOf(heard) && (i === 0 || seqOf(id) > seqOf(ids[i - 1]!))), `${heard}: ${JSON.stringify(ids)}`);
    assert.ok(!BARE.test(back.raw), "resumed: no position of its own");
  } finally {
    await s.close();
  }
});


/// The runtimes a core of now says it speaks (station/src/agents/runtime.ts `RUNTIME_KINDS`), read from the source.
const RUNTIME_KINDS: string[] = JSON.parse(/export const RUNTIME_KINDS[^=]*= (\[[^\]]*\])/.exec(readFileSync(join(import.meta.dirname, "../../../../station/src/agents/runtime.ts"), "utf8"))![1]!);

// This case's station is its own, sharing nothing with the cases before: it runs from the start beside them (its two
// 10 s debounces would otherwise come after theirs), its test awaiting it.
const overviews: Promise<void> = skip ? Promise.resolve() : (async () => {
  const s = await eventsStation();
  try {
    const lin = await s.member("w1", "owner", "lin@example.com");
    const linOther = await s.member("w1", "owner", "lin@example.com");
    const bob = await s.member("w1", "member", "bob@example.com");
    const ov = (e: SseEvent) => e.event === "overview" || e.event === "overview-patch";
    const preKiro = RUNTIME_KINDS.filter((k) => k !== "kiro").join(",");
    const all = RUNTIME_KINDS.join(",");
    // Lin's device: streams asking patches from cores of every age, one that asks none; Lin's other device; Bob's.
    const sPatch = await lin.sse("/events?overviewPatch=1");
    const sSibling = await lin.sse("/events?overviewPatch=1");
    const sFull = await lin.sse("/events", { "stillfail-runtimes": all, "stillfail-profile-services": "1" });
    // (a second stream as sFull reads, told every overview whole as it is: the two hold one payload under one number)
    const sFull2 = await lin.sse("/events", { "stillfail-runtimes": all, "stillfail-profile-services": "1" });
    const sPreKiro = await lin.sse("/events?overviewPatch=1", { "stillfail-runtimes": preKiro, "stillfail-profile-services": "1" });
    const sNoServices = await lin.sse("/events?overviewPatch=1", { "stillfail-runtimes": all });
    const sModern = await lin.sse("/events?overviewPatch=1", { "stillfail-runtimes": all, "stillfail-profile-services": "1" });
    const linStreams = [sPatch, sSibling, sFull, sPreKiro, sNoServices, sModern];
    const patchers = [sPatch, sSibling, sPreKiro, sNoServices, sModern];
    const sOther = await linOther.sse("/events?overviewPatch=1");
    const sBob = await bob.sse("/events?overviewPatch=1");
    const newChat = async (title: string) => {
      const c = await lin.ask("POST", "/sessions", { runtime: "claude", profile: "cc", title });
      assert.equal(c.status, 200, c.text);
      return c.json as { key: string; thread: { id: number } };
    };
    const counts = (e: SseEvent) => (e.event === "overview" ? dataOf(e).counts : dataOf(e).set?.counts);
    // What a stream was told of its overview from the first that counts a chat on: an overview of none may come before
    // (the station tells its followers as it begins to be followed), at a moment the test does not control.
    const ovs = (st: SseStream) => { const all = st.events.filter(ov); const i = all.findIndex((e) => (counts(e)?.sessions ?? 0) >= 1); return i < 0 ? [] : all.slice(i); };
    const toldBefore = (st: SseStream) => st.events.filter(ov).findIndex((e) => (counts(e)?.sessions ?? 0) >= 1) > 0;
    const nth = (st: SseStream, k: number) => st.waitFor(() => ovs(st).length >= k, `overview #${k}`, 25000).then(() => ovs(st)[k - 1]!);

    // 1. A change the overview shows (a chat begun): each device told it whole where it was never told one (patched
    // where it was, asking patches), numbered, one number for what is the same (Lin's two devices), another for what is
    // not (Bob's).
    const c1 = await newChat("Counted1");
    const everyone = [...linStreams, sOther, sBob];
    const first = await Promise.all(everyone.map((st) => nth(st, 1)));
    for (const [i, e] of first.entries()) {
      const st = everyone[i]!;
      // (whole where never told one; patched where told one before, unless a stream of its device opened afresh since)
      if (!toldBefore(st) || st === sFull) assert.equal(e.event, "overview", `stream ${i}`);
      else assert.ok(e.event === "overview" || e.event === "overview-patch", `stream ${i}`);
      assert.match(e.id ?? "", /^[^.]+\.\d+$/);
    }
    assert.equal(new Set(patchers.map((st) => ovs(st)[0]!.event)).size, 1, "a device's streams asking patches told alike");
    const wholeOf = (sts: SseStream[]) => sts.map((st) => ovs(st)[0]!).filter((e) => e.event === "overview");
    const linIds = new Set(wholeOf([...linStreams, sOther]).map((e) => e.id));
    const linPatchIds = new Set(first.slice(0, linStreams.length + 1).filter((e) => e.event === "overview-patch").map((e) => e.id));
    assert.ok(linPatchIds.size <= 1, `one patch, one number: ${JSON.stringify([...linPatchIds])}`);
    // One payload, one number: each overview told whole is numbered by what it says. Streams may first see different
    // overviews counting the chat (another change can follow it at once, a stream behind told only the newer), so the
    // number is held to the payload, never to which overview a stream saw first. (One number is said to each core as
    // it reads it, the runtimes it knows: so a number may carry more than one payload, never a payload two numbers.)
    const idsOf = new Map<string, Set<string>>();
    for (const e of wholeOf([...linStreams, sOther])) {
      const body = JSON.stringify(dataOf(e));
      idsOf.set(body, (idsOf.get(body) ?? new Set()).add(e.id!));
    }
    for (const ids of idsOf.values()) assert.equal(ids.size, 1, `one payload, one number: ${JSON.stringify([...ids])}`);
    // Proved on two streams that hold the same payload, never passed for want of one: of what each read whole counting
    // the chat (none from before it), a payload both read, every number either told it under one.
    const counted = (st: SseStream) => {
      const ids = new Map<string, Set<string>>();
      for (const e of st.events) {
        if (e.event !== "overview" || (counts(e)?.sessions ?? 0) < 1) continue;
        const body = JSON.stringify(dataOf(e));
        ids.set(body, (ids.get(body) ?? new Set()).add(e.id!));
      }
      return ids;
    };
    const both = () => { const b = counted(sFull2); return [...counted(sFull)].filter(([body]) => b.has(body)).map(([body, ids]) => [...ids, ...b.get(body)!]); };
    await sFull2.waitFor(() => both().length > 0, "an overview counting the chat both full streams read whole", 25000);
    for (const ids of both()) assert.equal(new Set(ids).size, 1, `one payload on two streams, one number: ${JSON.stringify(ids)}`);
    assert.ok(!linIds.has(first.at(-1)!.id), "another payload, another number");
    assert.ok(first.every((e) => counts(e).sessions >= 1));
    const heard = first[0]!.id!;

    // 2. What else is told, between overviews (a chat muted: no agent woken, whose turn would change the counts at a
    // moment the test does not control).
    assert.equal((await lin.ask("PUT", `/threads/${c1.thread.id}/muted`, { muted: true })).status, 200);
    const between = await sPatch.waitFor((e) => e.event === "muted", "muted told");

    // 3. Another stream of Lin's device read afresh: the next change told whole to every stream of the device (none
    // patched against what that one was never told).
    const tab = await lin.sse("/events?overviewPatch=1");
    const c3 = await newChat("Counted3");
    const third = await Promise.all([...linStreams, tab].map((st) => nth(st, st === tab ? 1 : 2)));
    for (const [i, e] of third.entries()) assert.equal(e.event, "overview", `told whole after a stream of its device was read afresh: stream ${i}`);
    assert.equal(new Set(third.map((e) => e.id)).size, 1, "one payload, one number");
    assert.equal(counts(third[0]!).sessions, counts(first[0]!).sessions + 1);
    assert.ok(seqOf(third[0]!.id!) > seqOf(heard));

    // 4. Coming back from before them (other streams of the device followed meanwhile): what was told between told again, no
    // patch ever, the overview whole as it stands under a number past all of it.
    const back = await lin.sse(`/events?overviewPatch=1&since=${encodeURIComponent(heard)}`);
    assert.equal(back.headers["stillfail-resumed"], "1");
    await back.waitFor((e) => e.event === "replay-end", "replay-end");
    const caught = await back.waitFor((e) => e.event === "overview", "caught up whole");
    assert.ok(back.events.some((e) => e.event === "muted" && e.id === between.id), "what was told between, told again");
    assert.ok(!back.events.some((e) => e.event === "overview-patch"), "a patch is never told again");
    assert.equal(back.events.filter(ov).length, 1);
    assert.equal(counts(caught).sessions, counts(first[0]!).sessions + 1, "as it stands, every change missed in it");
    const ids = back.events.filter((e) => e.id).map((e) => seqOf(e.id!));
    assert.ok(ids.every((n, i) => n > seqOf(heard) && (i === 0 || n > ids[i - 1]!)), JSON.stringify(ids));
    assert.ok(seqOf(caught.id!) > Math.max(...back.events.filter((e) => e.id && e.event !== "overview").map((e) => seqOf(e.id!))));
    assert.equal(ovs(tab).length, 1, `the device's other streams, told it already, are not told it again`);

    // 5. A background change (a chat removed) changes its counts: every stream asking patches, whatever its core says
    // of itself, is told `overview-patch` (one number for all, the stream that came back too), the one asking none the
    // overview whole.
    assert.equal((await lin.ask("DELETE", `/sessions/${encodeURIComponent(c3.key)}`)).status, 200);
    const patched = [...patchers, tab, back];
    const fourth = await Promise.all(patched.map((st) => nth(st, st === tab || st === back ? 2 : 3)));
    for (const [i, e] of fourth.entries()) assert.equal(e.event, "overview-patch", `patched again after: stream ${i}`);
    assert.equal(new Set(fourth.map((e) => e.id)).size, 1, "one patch, one number");
    // Other devices (Lin's other one, Bob's) patched too: the same patch under the same number, another under another.
    for (const st of [sOther, sBob]) {
      const e = await nth(st, 3);
      assert.equal(e.event, "overview-patch");
      assert.equal(e.id === fourth[0]!.id, JSON.stringify(dataOf(e)) === JSON.stringify(dataOf(fourth[0]!)), "one number a payload");
    }
    const patch = dataOf(fourth[0]!);
    assert.equal(patch.set.counts.sessions, counts(first[0]!).sessions, JSON.stringify(patch));
    assert.equal(patch.set.profiles, undefined, "what did not change is not in the patch");
    assert.ok(seqOf(fourth[0]!.id!) > seqOf(caught.id!));
    const full = await nth(sFull, 3);
    assert.equal(full.event, "overview");
    assert.equal(counts(full).sessions, counts(first[0]!).sessions);

    // Coming back from the patch's number with something else told after it: only that told again, no overview (it is
    // as the device was told it); coming back again from where that ended, nothing again. (Lin's other device, told
    // patches alone: a device with a stream asking none was told the whole after its patch, under a number past it.)
    const sharedId = ovs(sOther)[2]!.id!;
    assert.equal((await lin.ask("PUT", `/threads/${c1.thread.id}/muted`, { muted: false })).status, 200);
    const mutedNow = await sPatch.waitFor((e) => e.event === "muted" && dataOf(e).muted === false, "unmuted told");
    const again = await linOther.sse(`/events?overviewPatch=1&since=${encodeURIComponent(sharedId)}`);
    await again.waitFor((e) => e.event === "replay-end", "replay-end");
    assert.ok(!again.events.some(ov), `no overview: none changed since`);
    assert.deepEqual(again.events.filter((e) => e.id).map((e) => [e.id, e.event]), [[mutedNow.id, "muted"]]);
    const thrice = await linOther.sse(`/events?overviewPatch=1&since=${encodeURIComponent(mutedNow.id!)}`);
    await thrice.waitFor((e) => e.event === "replay-end", "replay-end");
    assert.ok(!thrice.events.some((e) => e.id !== undefined || ov(e)), JSON.stringify(thrice.events.map((e) => [e.id, e.event])));

    // 6. A job's log: told as it is as the stream opens, and again as it grows; a job not there, nothing.
    const row = (sql: string, ...args: any[]) => { const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 }); try { return db.prepare(sql).get(...args) as any; } finally { db.close(); } };
    const token = row("SELECT token FROM sessions WHERE key = ?", c1.key).token as string;
    const gate = join(fresh("gate"), "fifo");
    execFileSync("mkfifo", [gate]);
    const started = await fetch(`http://127.0.0.1:${s.station.door}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "job_start", arguments: { name: "grows", command: `printf 'one\\n'; read _ < '${gate}'; printf 'two\\n'` } } }),
    });
    const answer: any = await started.json();
    assert.notEqual(answer.result?.isError, true, JSON.stringify(answer));
    const job = JSON.parse(answer.result.content[0].text).id as string;
    const logPath = await given("the job's log", () => row("SELECT log FROM jobs WHERE id = ?", job)?.log ?? null, s.station.err) as string;
    await given("its first line written", () => { try { return readFileSync(logPath, "utf8") === "one\n"; } catch { return false; } }, s.station.err);
    const logs = await lin.sse(`/events?job=${encodeURIComponent(job)}&lines=50&job=nothing&lines=5`);
    const now = dataOf(await logs.waitFor((e) => e.event === "job-log", "the log as it is"));
    // (its text the job's last lines as the station reads them: GET /jobs/:id/log's, events.ts `logNow`)
    const tail = async () => (await lin.ask("GET", `/jobs/${encodeURIComponent(job)}/log?lines=50`)).json;
    const tailNow = await tail();
    assert.deepEqual({ ...now, outputAt: typeof now.outputAt }, { id: job, lines: 50, text: tailNow.text, outputAt: "number" });
    assert.match(now.text, /^one\n?$/);
    closeSync(openSync(gate, "w"));
    const grown = dataOf(await logs.waitFor((e) => e.event === "job-log" && /two/.test(dataOf(e).text), "the log as it grew"));
    assert.equal(grown.id, job);
    assert.equal(grown.lines, 50);
    assert.match(grown.text, /^one\ntwo\n?$/);
    assert.equal(grown.text, (await tail()).text);
    assert.ok(logs.events.filter((e) => e.event === "job-log").every((e) => dataOf(e).id === job), "nothing of a job not there");
    assert.ok(logs.events.filter((e) => e.event === "job-log").every((e) => e.id === undefined), "a stream's own: no id");
  } finally {
    await s.close();
  }
})();
overviews.catch(() => {});
test("blackbox HTTP: GET /events overviews numbered once a payload, whole to a device read afresh, patched for overviewPatch=1 on any core, caught up whole on a resume; job logs now and as they grow", { skip, timeout: 150000 }, () => overviews);
