// A Comma connect's automatic run on the real host (model_tiers.pion, station/src/sessions/model-tiers.ts): Cue's
// `cmft.dispatch` of a new chat is answered at once on `medium`, the sessions actor holds its first turn while a wait
// pool thread asks the decision model (a loopback OpenAI-compatible endpoint, verified by the station's own refresh)
// and `Request::TierDecided` puts it on its tier (`cmft_converge`, `_auto_tier` kept) before the turn starts; later
// frames of the chat ask nothing. One whose decision does not come by TIER_DECISION_MS runs on `medium`, its turn let
// go by the actor's own timed wake, and the answer that comes after changes nothing.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

type Json = any;

function wsText(text: string): Buffer {
  const p = Buffer.from(text, "utf8");
  if (p.length < 126) return Buffer.concat([Buffer.from([0x81, p.length]), p]);
  const h = Buffer.alloc(p.length < 65536 ? 4 : 10);
  h[0] = 0x81;
  if (p.length < 65536) { h[1] = 126; h.writeUInt16BE(p.length, 2); } else { h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([h, p]);
}

function wsFrames(buf: Buffer): { frames: { op: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { op: number; payload: Buffer }[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const op = buf[off]! & 0x0f, masked = (buf[off + 1]! & 0x80) !== 0;
    let len = buf[off + 1]! & 0x7f, hl = 2;
    if (len === 126) { if (off + 4 > buf.length) break; len = buf.readUInt16BE(off + 2); hl = 4; }
    else if (len === 127) { if (off + 10 > buf.length) break; len = Number(buf.readBigUInt64BE(off + 2)); hl = 10; }
    const ml = masked ? 4 : 0;
    if (off + hl + ml + len > buf.length) break;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = masked ? buf[off + hl + 4 + i]! ^ buf[off + hl + (i % 4)]! : buf[off + hl + i]!;
    frames.push({ op, payload });
    off += hl + ml + len;
  }
  return { frames, rest: buf.subarray(off) };
}

async function waitFor<T>(label: string, fn: () => T | Promise<T>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// Comma's `/v1/connect` socket.
class FakeComma {
  server: Server;
  base = "";
  socket: Socket | null = null;
  frames: Json[] = [];
  replies = new Map<string, { at: number; frame: Json }>();
  seq = 0;
  constructor() {
    this.server = createServer((_req, res) => void res.writeHead(404).end());
    this.server.on("upgrade", (req, socket, head) => {
      const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.socket = socket;
      socket.on("error", () => {});
      let buf = Buffer.from(head);
      socket.on("data", (chunk) => {
        const d = wsFrames(Buffer.concat([buf, chunk]));
        buf = d.rest;
        for (const fr of d.frames) {
          if (fr.op !== 1) continue;
          const f = JSON.parse(fr.payload.toString());
          this.frames.push(f);
          if (f.type === "request") socket.write(wsText(JSON.stringify({ id: f.id, type: "response", result: {} })));
          if (f.type === "response" || f.type === "error") this.replies.set(String(f.id), { at: Date.now(), frame: f });
        }
      });
      socket.write(wsText(JSON.stringify({ type: "connected", connector_run_id: "run_1", device_id: "dev_1", product: "cft" })));
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  /// Cue's dispatch, with how long its answer took.
  async request(method: string, params: Json): Promise<{ ms: number; frame: Json }> {
    const id = `cue-${++this.seq}`;
    const sent = Date.now();
    this.socket!.write(wsText(JSON.stringify({ id, type: "request", method, params })));
    const r = await waitFor(`reply ${method}`, () => this.replies.get(id));
    return { ms: r.at - sent, frame: r.frame };
  }
}

// A Jev decision endpoint (`/systemone`, decisions_engine.pion): the tier's question answered by what each thread's
// message says, some after a delay.
class FakeDecider {
  server: Server;
  base = "";
  tierAsks: { text: string; at: number; answeredAt?: number }[] = [];
  answer: (text: string) => { tier: string; delayMs: number };
  constructor(answer: (text: string) => { tier: string; delayMs: number }) {
    this.answer = answer;
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url !== "/systemone") return void res.writeHead(404).end("{}");
        const all = Buffer.concat(chunks).toString("utf8");
        const ask: { text: string; at: number; answeredAt?: number } = { text: all, at: Date.now() };
        this.tierAsks.push(ask);
        const { tier, delayMs } = this.answer(all);
        const p = (t: string) => (t === tier ? 0.9 : 0.05);
        const reply = () => (ask.answeredAt = Date.now(), res.end(JSON.stringify({ answers: { tier: { type: "choice", probabilities: { high: p("high"), low: p("low"), medium: p("medium") } } } })));
        if (delayMs > 0) setTimeout(reply, delayMs);
        else reply();
      });
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
}

// An agent that writes the model each turn ran on and ends it.
const AGENT = (turns: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
if (!process.argv.includes("-p")) process.exit(0);
let cfg = "";
let model = "";
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--mcp-config") cfg = process.argv[i + 1];
  if (process.argv[i] === "--model") model = process.argv[i + 1];
}
async function rpc(srv, auth, method, params) {
  const r = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return await r.json();
}
async function turn(srv, auth, prompt) {
  fs.appendFileSync(${JSON.stringify(turns)}, JSON.stringify({ model, prompt, at: Date.now() }) + "\\n");
  await rpc(srv, auth, "tools/call", { name: "chat_state", arguments: { kind: "all_done", done: "ok" } });
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "rs_" + process.pid }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\\n");
}
async function main() {
  const c = cfg.trim().startsWith("{") ? JSON.parse(cfg) : JSON.parse(fs.readFileSync(cfg, "utf8"));
  const srv = c.mcpServers.stillfail;
  const auth = String(srv.headers.Authorization || srv.headers.authorization).replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
  if (!process.argv.includes("--input-format")) {
    await turn(srv, auth, process.argv.slice(2).join(" "));
    process.exit(0);
  }
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    if (msg && msg.type === "control_request") continue;
    await turn(srv, auth, line);
  }
  process.exit(0);
}
setTimeout(() => main().catch((e) => { console.error(e); process.exit(1); }), 30);
`;

const TIERS = {
  low: { runtime: "claude", model: "claude-haiku-4-5" },
  medium: { runtime: "claude", model: "claude-sonnet-4-5" },
  high: { runtime: "claude", model: "claude-opus-4-5", effort: "high" },
};

test("a Comma connect's automatic run: answered at once, its first turn held for its tier, a late tier dropped at the deadline", { timeout: 120_000 }, async () => {
  const bin = resolve(process.env.STILLFAIL_MB_STATION_BIN || process.env.STILLFAIL_HOST_BIN || "/tmp/stillfail-station-host");
  assert.ok(existsSync(bin), `no host at ${bin}`);
  const dir = mkdtempSync(join(tmpdir(), "pion-cmft-tiers-"));
  const data = join(dir, "data");
  const fakeBin = join(dir, "bin");
  const turns = join(dir, "turns.jsonl");
  for (const d of [join(data, "mesh"), join(data, "agent"), fakeBin, join(dir, "claude-home"), join(dir, "dec-home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(fakeBin, "claude"), AGENT(turns));
  chmodSync(join(fakeBin, "claude"), 0o755);
  const comma = new FakeComma();
  await comma.start();
  // (the chat "slow" is answered after the deadline; every other by what it asks)
  const decider = new FakeDecider((text) => text.includes("SLOW") ? { tier: "high", delayMs: 6000 } : { tier: text.includes("design") ? "high" : "low", delayMs: 0 });
  await decider.start();
  // (a profile whose Jev the station verified, as its check keeps it: decisions_engine.pion `decision_fingerprint`)
  const dec = { id: "p-dec", name: "Decider", runtime: "codex", runtimes: ["codex"], home: join(dir, "dec-home"), env: { JEV_API_KEY: "jk-test", TYPESAFE_BASE_URL: decider.base }, models: ["decider-mini"] };
  const fingerprint = createHash("sha256").update(JSON.stringify([dec.id, "subscription", dec.home, dec.models, [], null, [decider.base, "jk-test", "jev"]])).digest("hex");
  const check = { state: "ok", decision: { state: "ready", detail: "", reason: "found", model: "decider-mini", provider: "jev", models: ["decider-mini"], fingerprint } };
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ workspace: "ws_1", workspace_name: "Alpha", station: "st_1", name: "box-1", peers: [] }));
  writeFileSync(join(data, "config.json"), JSON.stringify({
    language: "en",
    profiles: [
      { id: "cc", runtime: "claude", home: join(dir, "claude-home"), models: Object.values(TIERS).map((t) => t.model), enabled: true },
      dec,
    ],
    connects: [{ id: "cm", kind: "comma", enabled: true, bind: { ...TIERS.medium, auto: { decisionModel: "decider-mini", tiers: TIERS } }, comma: { server: comma.base, token: "salix_conn_t" } }],
  }));
  let err = "";
  const host: ChildProcess = spawn(bin, ["run", "--data", data], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, STILLFAIL_NO_BROWSER: "1", STILLFAIL_LOCAL_ADMIN: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  host.stderr!.on("data", (d) => { err += String(d); });
  const db = () => new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  const row = (key: string) => { const d = db(); try { return d.prepare("SELECT s.runtime, s.model, s.effort, c.meta_json FROM sessions s JOIN cloud_channel_sessions c ON c.chat_key=s.key WHERE s.key=?").get(key) as Json; } finally { d.close(); } };
  const ran = () => (existsSync(turns) ? readFileSync(turns, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const frame = (thread: string, id: string, text: string) => ({
    id, thread_key: `cmft:router:${thread}`, title: thread, sender: "Ada", text, context_rev: 1,
    metadata: { project_id: "p1", agent_id: "a1", cft_session_id: `s-${thread}`, role: "router", conversation_id: `cv-${thread}`, source_message_id: `sm-${id}` },
  });
  try {
    const mcpPort = await waitFor("mcp.json", () => {
      const p = join(data, "run", "mcp.json");
      return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")).port as number) : null;
    });
    await waitFor("metadata", () => comma.frames.find((f) => f.type === "metadata"));
    // The station's own check verified the decision model (kept as a refresh keeps it).
    const w = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
    try {
      w.exec("PRAGMA busy_timeout = 5000");
      w.prepare("INSERT OR REPLACE INTO profile_status(profile,check_json,checked_at) VALUES('p-dec',?,?)").run(JSON.stringify(check), Date.now());
    } finally { w.close(); }
    const ov = await (await fetch(`http://127.0.0.1:${mcpPort}/admin-api/overview`)).json();
    const cm = (ov.connects ?? []).find((c: Json) => c.id === "cm");
    assert.deepEqual(cm?.autoModels, [{ id: "decider-mini", name: "decider-mini" }], JSON.stringify(cm));

    // 1. A demanding first message: answered at once on medium, its turn held until its tier (high) is put.
    const hard = await comma.request("cmft.dispatch", frame("t1", "m1", "design the whole storage engine"));
    assert.deepEqual(hard.frame.result, { ok: true, chat_key: "channel:c:cm:cmft:router:t1" }, err);
    assert.ok(hard.ms < 3_500, `answered within Cue's budget: ${hard.ms} ms`);
    const first = await waitFor("t1's first turn", () => ran().find((t) => t.prompt.includes("storage engine")), 30_000);
    assert.equal(first.model, "claude-opus-4-5", "its first turn already on its tier");
    const t1 = row("channel:c:cm:cmft:router:t1");
    assert.deepEqual([t1.model, t1.effort, JSON.parse(t1.meta_json)._auto_tier], ["claude-opus-4-5", "high", "high"], JSON.stringify(t1));
    assert.equal(decider.tierAsks.length, 1, "asked once");
    // A later frame (once its first turn ended: cmft-dispatch.test.ts) asks nothing and stays where it went.
    await waitFor("t1's first turn ended", () => comma.frames.find((f) => f.type === "notification" && f.method === "cmft.draft" && f.params?.status === "idle" && f.params?.chat_key === "channel:c:cm:cmft:router:t1"), 15_000);
    const again = await comma.request("cmft.dispatch", frame("t1", "m2", "and a small typo"));
    assert.deepEqual(again.frame.result, { ok: true, chat_key: "channel:c:cm:cmft:router:t1" });
    await waitFor("t1's second turn", () => ran().find((t) => t.prompt.includes("small typo")), 30_000);
    assert.equal(ran().find((t) => t.prompt.includes("small typo")).model, "claude-opus-4-5");
    assert.equal(decider.tierAsks.length, 1, "never asked again");

    // 2. A decision that comes after TIER_DECISION_MS: the turn goes on medium at the deadline, by the actor's own
    // timed wake, and the late answer changes nothing.
    const slow = await comma.request("cmft.dispatch", frame("t2", "m3", "SLOW: what is this"));
    assert.ok(slow.ms < 3_500, `answered within Cue's budget: ${slow.ms} ms`);
    const asked = await waitFor("t2 asked", () => decider.tierAsks.find((a) => a.text.includes("SLOW")));
    const late = await waitFor("t2's first turn", () => ran().find((t) => t.prompt.includes("SLOW")), 30_000);
    assert.equal(late.model, "claude-sonnet-4-5", "on medium");
    assert.ok(late.at - asked.at >= 3_500, `held till its deadline: ${late.at - asked.at} ms`);
    await waitFor("t2's late answer", () => asked.answeredAt, 10_000);
    assert.ok(late.at < asked.answeredAt!, "let go at its deadline, before the answer came");
    await new Promise((r) => setTimeout(r, 500));
    const t2 = row("channel:c:cm:cmft:router:t2");
    assert.equal(t2.model, "claude-sonnet-4-5", "the late tier dropped");
    assert.notEqual(JSON.parse(t2.meta_json)._auto_tier, "high");
    assert.match(err, /automatic run's tier dropped session=channel:c:cm:cmft:router:t2/);

    // 3. A frame naming its model while the first still waits for its tier wins at once; the late tier is dropped.
    const held = await comma.request("cmft.dispatch", frame("t4", "m5", "SLOW: plan the migration"));
    assert.ok(held.ms < 3_500);
    const t4ask = await waitFor("t4 asked", () => decider.tierAsks.find((a) => a.text.includes("plan the migration")));
    const named4 = await comma.request("cmft.dispatch", { ...frame("t4", "m6", "use haiku for it"), model: "claude-haiku-4-5" });
    assert.deepEqual(named4.frame.result, { ok: true, chat_key: "channel:c:cm:cmft:router:t4" });
    const t4 = await waitFor("t4's first turn", () => ran().find((t) => t.prompt.includes("plan the migration") || t.prompt.includes("use haiku")), 30_000);
    assert.equal(t4.model, "claude-haiku-4-5", "on the model it named");
    assert.ok(t4.at < t4ask.at + 4_000, `let go by the frame, before its deadline would: ${t4.at - t4ask.at} ms`);
    await waitFor("t4's late answer", () => t4ask.answeredAt, 10_000);
    await new Promise((r) => setTimeout(r, 500));
    const r4 = row("channel:c:cm:cmft:router:t4");
    assert.equal(r4.model, "claude-haiku-4-5", "the late tier dropped");
    assert.notEqual(JSON.parse(r4.meta_json)._auto_tier, "high");
    const db4 = db();
    try { assert.equal((db4.prepare("SELECT COUNT(*) n FROM cloud_channel_inbound WHERE chat_key=?").get("channel:c:cm:cmft:router:t4") as Json).n, 2, "both kept"); } finally { db4.close(); }

    // 4. Cue naming a model wins: nothing asked.
    const named = await comma.request("cmft.dispatch", { ...frame("t3", "m4", "design something else"), model: "claude-haiku-4-5" });
    assert.deepEqual(named.frame.result, { ok: true, chat_key: "channel:c:cm:cmft:router:t3" });
    const t3 = await waitFor("t3's turn", () => ran().find((t) => t.prompt.includes("something else")), 30_000);
    assert.equal(t3.model, "claude-haiku-4-5");
    assert.equal(decider.tierAsks.filter((a) => a.text.includes("something else")).length, 0, "a model Cue names is not second-guessed");
  } finally {
    host.kill("SIGTERM");
    await new Promise((r) => host.once("exit", r));
    comma.socket?.destroy();
    for (const s of [comma.server, decider.server]) { s.closeAllConnections(); s.close(); }
    const runners = join(data, "run", "runners");
    for (const f of existsSync(runners) ? readdirSync(runners).filter((n) => n.endsWith(".json")) : []) {
      try {
        const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
        if (typeof info.pgid === "number") try { process.kill(-info.pgid, "SIGKILL"); } catch {}
        if (typeof info.runner === "number") try { process.kill(info.runner, "SIGKILL"); } catch {}
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
