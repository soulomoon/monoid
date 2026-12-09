// Real-binary Pion parity suite covering:
// - station/test/mb-acp.test.ts (TS runtime-cases.ts golden drift + full 454-step/6-session own_heard + 4 real-file replays via stillfail-pion --sessions)
// - station/test/mb-cursor.test.ts (TS runtime-cases.ts golden drift + full 58-step/1-session own_heard + 2 real-file replays via stillfail-pion --sessions)
// - station/test/mb-dsh.test.ts (TS runtime-cases.ts golden drift + full 76-step/1-session own_heard + 3 real-file replays via stillfail-pion --sessions)
// - station/test/mb-reader-timeline.test.ts (bidirectional transcript-marks/<sha1>.json interchange and kept() equality with Node TS reader)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { Readers } from "../../../../station/src/read/pool.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { readersOf } from "../../../../station/test/reference.ts";
import { AcpReference, CursorReference, DshReference } from "../../../../station/test/reference/live.ts";
import { seekTable } from "../../../../station/test/reference/packed.ts";
import { MARK_EVERY } from "../../../../station/test/reference/tail.ts";
import { ACP, ACP_REPLAYS, CURSOR, CURSOR_REPLAYS, DSH, DSH_REPLAYS, NOW, expand, folded, replayed, said_file, written } from "../../../../station/test/runtime-cases.ts";

type Json = any;
type OwnKind = "acp" | "cursor" | "dsh";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

function hostTarget(): string {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64";
  if (process.platform === "win32" && process.arch === "x64") return "win32-x64";
  if (process.platform === "win32" && process.arch === "arm64") return "win32-arm64";
  return `${process.platform}-${process.arch}`;
}

function resolvePionReader(): string {
  const envBin = process.env.STILLFAIL_PION_READER;
  if (envBin && existsSync(envBin)) return envBin;
  const target = hostTarget();
  const ext = process.platform === "win32" ? ".exe" : "";
  const localBuild = join(REPO, "pion/station/_build", `stillfail-pion-${target}${ext}`);
  if (existsSync(localBuild)) return localBuild;
  const res = spawnSync(process.execPath, [join(REPO, "scripts/native.ts"), "path", "pion-reader", target], { cwd: REPO, encoding: "utf8" });
  if (res.status === 0) {
    const cand = join(res.stdout.trim(), `stillfail-pion${ext}`);
    if (existsSync(cand)) return cand;
  }
  throw new Error(`stillfail-pion binary not found for ${target}`);
}

function joined(events: Json[]): Json[] {
  const out: Json[] = [];
  for (const e of events) {
    const { turn: _, ...event } = e;
    if (event.type === "kept" && typeof event.line?.startedAt === "number") event.line = { ...event.line, startedAt: 0 };
    const last = out.at(-1);
    if (
      event.type === "live" &&
      event.event?.kind === "delta" &&
      last?.type === "live" &&
      last.event?.kind === "delta" &&
      last.event.id === event.event.id &&
      last.event.field === event.event.field &&
      last.event.tokens === undefined &&
      event.event.tokens === undefined
    ) {
      out[out.length - 1] = { type: "live", event: { ...last.event, text: last.event.text + event.event.text } };
    } else out.push(event);
  }
  return out;
}

const mark = (kind: OwnKind, n: number) => JSON.stringify(kind === "acp" ? { jsonrpc: "2.0", id: `mark-${n}`, result: {} } : { id: `mark-${n}` });

class SessionsProc {
  readonly child: ReturnType<typeof spawn>;
  private listeners: Array<(msg: Json) => void> = [];
  private errChunks: Buffer[] = [];
  private buf = Buffer.alloc(0);
  private pendingHead: Json | null = null;
  private exitP: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;

  constructor(bin: string, data: string) {
    this.child = spawn(bin, ["--data", data, "--sep", sep, "--sessions", "1"], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr!.on("data", (c: Buffer) => this.errChunks.push(c));
    this.child.stdout!.on("data", (c: Buffer) => {
      this.buf = Buffer.concat([this.buf, c]);
      this.pump();
    });
    this.exitP = new Promise((res) => {
      this.child.on("close", (code, signal) => res({ code, signal, stderr: Buffer.concat(this.errChunks).toString("utf8") }));
    });
  }

  private pump(): void {
    while (true) {
      if (this.pendingHead !== null) {
        const need = this.pendingHead.bytes as number;
        if (this.buf.length < need) return;
        const body = Buffer.from(this.buf.subarray(0, need));
        this.buf = this.buf.subarray(need);
        const msg = { ...this.pendingHead, body };
        this.pendingHead = null;
        for (const fn of [...this.listeners]) fn(msg);
        continue;
      }
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = this.buf.subarray(0, nl).toString("utf8");
      this.buf = this.buf.subarray(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (typeof msg.bytes === "number") {
        this.pendingHead = msg;
        continue;
      }
      for (const fn of [...this.listeners]) fn(msg);
    }
  }

  onMessage(fn: (msg: Json) => void): () => void {
    this.listeners.push(fn);
    return () => {
      const idx = this.listeners.indexOf(fn);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  waitFor(label: string, pred: (msg: Json) => boolean, ms = 15_000): Promise<Json> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timeout waiting for ${label}; stderr=${Buffer.concat(this.errChunks).toString("utf8")}`));
      }, ms);
      const off = this.onMessage((msg) => {
        if (pred(msg)) {
          clearTimeout(timer);
          off();
          resolve(msg);
        }
      });
    });
  }

  post(msg: Json): void {
    this.child.stdin!.write(`${JSON.stringify(msg)}\n`);
  }

  async close(): Promise<void> {
    this.child.stdin!.end();
    const res = await this.exitP;
    assert.equal(res.code, 0, `stillfail-pion --sessions exited ${res.code}: ${res.stderr}`);
  }
}

async function runOwnGoldenThroughSessions(kind: OwnKind, cases: Json[], replays: Json[][]) {
  assert.equal(readFileSync(said_file(kind), "utf8"), written(kind), `${kind}: as_typescript_said_test.pion drifted from runtime-cases.ts`);
  const bin = resolvePionReader();
  const data = mkdtempSync(join(tmpdir(), `mb-${kind}-golden-`));
  const proc = new SessionsProc(bin, data);
  try {
    const readyP = proc.waitFor("ready", (m) => m.ready === true);
    await readyP;

    const sessions: Json[][] = [];
    for (const step of cases) {
      if (step?.$new !== undefined) sessions.push([step]);
      else if (step?.$cut === undefined) sessions.at(-1)!.push(step);
    }

    let nextId = 1;
    for (const [n, steps] of sessions.entries()) {
      const flavor = steps[0].$new;
      const parts: string[] = [];
      const ops: Json[] = [];
      let part: string[] = [];
      const reference = kind === "dsh" ? new DshReference() : kind === "cursor" ? new CursorReference() : new AcpReference(flavor.flavor, flavor.kept, () => NOW);
      const want: { events: Json[]; lines: string[] } = { events: [], lines: [] };
      const closePart = () => {
        const m = mark(kind, parts.length);
        part.push(m);
        want.lines.push(m);
        parts.push(part.map((l) => `${l}\n`).join(""));
        part = [];
      };
      for (const raw of steps.slice(1)) {
        const step = expand(raw);
        if (step !== null && typeof step === "object" && Object.keys(step).some((k) => k.startsWith("$"))) {
          closePart();
          ops.push(step);
          if (step.$prompt !== undefined) want.events.push(...(reference instanceof AcpReference ? reference.prompted(step.$prompt.owner, step.$prompt.text) : reference.prompted()));
          else if (step.$resend !== undefined) want.events.push(...(reference as AcpReference).resent(step.$resend.owner));
          else if (step.$inject !== undefined) want.events.push(...(reference as AcpReference).injected(step.$inject.id, step.$inject.takeOver, step.$inject.text));
          else if (step.$session !== undefined) (reference as AcpReference).session = step.$session;
          else if (step.$opened !== undefined) (reference as AcpReference).opened(step.$opened?.resumed === true);
          else if (step.$aborting !== undefined) reference.turn.aborting = true;
          continue;
        }
        const line = JSON.stringify(step);
        part.push(line);
        const said = reference.line(step);
        want.events.push(...said.events);
        if (said.node) want.lines.push(line);
      }
      closePart();

      // Local Unix socket acting as the runner daemon for `sessions_agents::Agents::own_heard`.
      // Emitting each part only on `op === "in"` (triggered by `{ write: agentId, line: "go" }`)
      // guarantees strict FIFO ordering after `acpPrompt`/`acpSession`/`begin`/`aborting` on stdin.
      const sockPath = join(data, `r-${n}.sock`);
      let runnerConn: Socket | null = null;
      let attachedResolve!: () => void;
      const attachedP = new Promise<void>((r) => (attachedResolve = r));
      let nextPart = 0;
      let offset = 0;
      const srv = createServer((conn) => {
        runnerConn = conn;
        createInterface({ input: conn }).on("line", (line) => {
          const cmd = JSON.parse(line);
          if (cmd.op === "attach") attachedResolve();
          else if (cmd.op === "write" && nextPart < parts.length) {
            const buf = Buffer.from(parts[nextPart++]!, "utf8");
            conn.write(`${JSON.stringify({ op: "out", stream: "out", at: offset, data: buf.toString("base64") })}\n`);
            offset += buf.length;
          } else if (cmd.op === "done") conn.end();
        });
      });
      await new Promise<void>((r) => srv.listen(sockPath, () => r()));

      const agentId = nextId++;
      const got: { events: Json[]; lines: string[] } = { events: [], lines: [] };
      const marks = new Map<string, () => void>();
      const off = proc.onMessage((msg) => {
        if (msg.lines !== agentId) return;
        if (Array.isArray(msg.at)) {
          const body: Buffer = msg.body ?? Buffer.alloc(0);
          let pos = 0;
          for (const [, , length] of msg.at as [number, number, number][]) {
            const text = body.subarray(pos, pos + length).toString("utf8");
            pos += length;
            got.lines.push(text);
            marks.get(text)?.();
          }
        }
        for (const ev of msg.events ?? []) got.events.push(ev);
      });

      try {
        proc.post({
          attach: agentId,
          socket: sockPath,
          kind,
          ...(kind === "acp" ? { flavor: flavor.flavor, kept: flavor.kept } : {}),
          turn: { ...reference.turn },
        });
        await attachedP;

        for (let i = 0; i < parts.length; i++) {
          if (i > 0) {
            const op = ops[i - 1];
            if (op.$prompt !== undefined) {
              if (kind === "acp") proc.post({ acpPrompt: agentId, owner: op.$prompt.owner, text: op.$prompt.text });
              else proc.post({ begin: agentId });
            } else if (op.$resend !== undefined) proc.post({ acpPrompt: agentId, owner: op.$resend.owner, resend: true });
            else if (op.$inject !== undefined) proc.post({ acpInject: agentId, id: op.$inject.id, takeOver: op.$inject.takeOver, text: op.$inject.text });
            else if (op.$session !== undefined) proc.post({ acpSession: agentId, id: op.$session });
            else if (op.$opened !== undefined) proc.post({ acpOpened: agentId, ...(op.$opened?.resumed === true ? { resumed: true } : {}) });
            else if (op.$aborting !== undefined) proc.post({ aborting: agentId });
          }
          const come = new Promise<void>((r) => marks.set(mark(kind, i), r));
          proc.post({ write: agentId, line: "go" });
          await come;
        }
        const at = `${kind} session ${n} (${JSON.stringify(flavor)})`;
        assert.deepEqual(folded(joined(got.events)), folded(joined(want.events)), `${at}: events`);
        assert.deepEqual(got.lines, want.lines, `${at}: lines`);

        const endedP = proc.waitFor(`${kind} closed ${agentId}`, (m) => m.closed === agentId || m.left === agentId);
        proc.post({ detach: agentId });
        await endedP;
      } finally {
        off();
        runnerConn?.destroy();
        await new Promise<void>((r) => srv.close(() => r()));
      }
    }

    // Real-file crash replays with 4096-byte sparse zero hole + truncated prefix + truncated tail.
    for (const [n, raw] of replays.entries()) {
      const [runtime, ...lines] = kind === "acp" ? raw : [null, ...raw];
      const text = lines.map((l: Json) => `${JSON.stringify(expand(l))}\n`).join("");
      const punched = Buffer.concat([Buffer.alloc(4096), Buffer.from('of a line given back"}\n'), Buffer.from(text), Buffer.from('{"not":"ended"')]);
      const file = join(data, `out-${n}`);
      writeFileSync(file, punched);
      const at = statSync(file).size - Buffer.byteLength('{"not":"ended"');
      const replayId = nextId++;
      const extra = kind === "acp" ? { flavor: runtime[0], kept: runtime[1], resume: runtime[2] } : {};
      const replyP = proc.waitFor(`${kind} ownReplayed ${replayId}`, (m) => m.ownReplayed === replayId);
      proc.post({ ownReplay: replayId, kind, path: file, at, ...extra });
      const said = await replyP;
      const { ownReplayed: _, ...result } = said;
      for (const call of result.live?.calls ?? []) if (typeof call[1]?.startedAt === "number") call[1].startedAt = NOW;
      const [, want] = replayed(kind, raw);
      assert.deepEqual(folded(result), JSON.parse(want), `${kind} replay ${n}`);
    }

    await proc.close();
  } finally {
    if (proc.child.exitCode === null) proc.child.kill("SIGKILL");
    rmSync(data, { recursive: true, force: true });
  }
}

test("mb-acp: TS runtime-cases.ts golden drift + full 454-step/6-session own_heard + 4 real-file replays through stillfail-pion --sessions", async () => {
  await runOwnGoldenThroughSessions("acp", ACP, ACP_REPLAYS);
});

test("mb-cursor: TS runtime-cases.ts golden drift + full 58-step/1-session own_heard + 2 real-file replays through stillfail-pion --sessions", async () => {
  await runOwnGoldenThroughSessions("cursor", CURSOR, CURSOR_REPLAYS);
});

test("mb-dsh: TS runtime-cases.ts golden drift + full 76-step/1-session own_heard + 3 real-file replays through stillfail-pion --sessions", async () => {
  await runOwnGoldenThroughSessions("dsh", DSH, DSH_REPLAYS);
});

// ── mb-reader-timeline.test.ts:173-191 bidirectional transcript-marks/<sha1>.json interchange ──

const TL_AT = "2026-10-24T00:00:00Z";
const tlSaid = (text: string, id: string) => `${JSON.stringify({ type: "assistant", timestamp: TL_AT, message: { id, content: [{ type: "text", text }] } })}\n`;
const tlThought = (text: string, id: string) => `${JSON.stringify({ type: "assistant", timestamp: TL_AT, message: { id, content: [{ type: "thinking", thinking: text }] } })}\n`;
const tlCall = (id: string, name: string, input: object) => `${JSON.stringify({ type: "assistant", timestamp: TL_AT, message: { id, content: [{ type: "tool_use", id, name, input }] } })}\n`;
const tlAnswer = (id: string, content: string, isError = false) => `${JSON.stringify({ type: "user", timestamp: TL_AT, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } })}\n`;
const tlPerson = (text: string) => `${JSON.stringify({ type: "user", timestamp: TL_AT, message: { role: "user", content: text } })}\n`;
const tlItem = (payload: object) => `${JSON.stringify({ type: "response_item", timestamp: TL_AT, payload })}\n`;

function claudeLines(n: number, tag: string): string[] {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = i % 9;
    if (k === 0) lines.push(tlCall(`${tag}c${i}`, "Bash", { command: `echo ${"x".repeat(i % 700)}`, description: `Step ${i}` }));
    else if (k === 1) lines.push(tlAnswer(`${tag}c${i - 1}`, `out ${i} ${"y".repeat((i * 31) % 1500)}`, i % 4 === 1));
    else if (k === 2) lines.push(tlCall(`${tag}p${i}`, "mcp__stillfail__chat_post", { to: "CHAT/1", text: `post ${i} ${"z".repeat(800)}` }));
    else if (k === 3) lines.push(tlAnswer(`${tag}p${i - 1}`, JSON.stringify({ ok: true, ts: `${i}.1`, extra: "w".repeat(900) })));
    else if (k === 4) lines.push(tlThought(`Thinking about it\n\n**Plan** ${i}\n${"t".repeat((i * 7) % 900)}`, `${tag}t${i}`));
    else if (k === 5) lines.push(tlPerson(`please ${i} 中文 ${"é".repeat(i % 50)}`));
    else if (k === 6) lines.push("not json at all\n", "\n", '{"type":"progress"}\r\n');
    else lines.push(tlSaid(`${i} ${"s".repeat((i * 37) % 3000)}`, `${tag}m${i}`));
  }
  return lines;
}

function scriptOutput(i: number): string | object[] {
  const items = (head: string, printed: string) => [{ type: "input_text", text: head }, { type: "input_text", text: printed }];
  const done = "Script completed\nWall time 0.1 seconds\nOutput:\n";
  switch (i % 10) {
    case 0: return "x\nProcess exited with code 2";
    case 1: return items("Script failed\nWall time 0.1 seconds\nOutput:\n", `Script error:\nboom ${i}`);
    case 2: return items(done, `{"status":"fulfilled","value":{"chunk_id":"c${i}","exit_code":1,"output":""}}`);
    case 3: return items(done, `{"chunk_id":"c${i}","exit_code":0,"output":"ok"}`);
    case 4: return items(done, `{"status":"fulfilled","value":{"content":[{"type":"text","text":"unknown task"}],"isError":true}}`);
    case 5: return items(done, `a.ts:1: {"chunk_id":"c","exit_code":1} "isError":true`);
    case 6: return items(done, `[{"status":"fulfilled","value":{"chunk_id":"a${i}","exit_code":0}},{"status":"rejected","reason":{}}]`);
    case 7: return "tool call error: tool call failed";
    case 8: return [{ type: "input_text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" }, { type: "input_text", text: `{"chunk_id":"a${i}","exit_code":0,"output":""}` }, { type: "input_text", text: "Script error:\nTypeError" }];
    default: return "done";
  }
}

function codexLines(n: number): string[] {
  const lines = [`${JSON.stringify({ type: "session_meta", timestamp: TL_AT, payload: { id: "x-new" } })}\n`];
  for (let i = 0; i < n; i++) {
    lines.push(tlItem({ type: "message", role: "assistant", content: [{ type: "output_text", text: `codex ${i}` }] }));
    lines.push(tlItem({ type: "custom_tool_call", name: "exec", call_id: `s${i}`, input: i % 7 === 6 ? `text(await tools.exec_command({"cmd":"ls ${i}"})); text(await tools.exec_command({"cmd":"pwd"}))` : i % 5 === 4 ? `const a = await tools.exec_command({"cmd":"ls ${i}"}); console.log(a)` : `const a = await tools.exec_command({"cmd":"ls ${i}"}); const b = await tools.exec_command({"cmd":"pwd"}); console.log(a, b)` }));
    if (i % 3 !== 2) lines.push(tlItem({ type: "custom_tool_call_output", call_id: `s${i}`, output: scriptOutput(i) }));
    lines.push(tlItem({ type: "function_call", name: "shell", call_id: `f${i}`, arguments: JSON.stringify({ command: ["ls", `${i}`] }) }));
    lines.push(tlItem({ type: "function_call_output", call_id: `f${i}`, output: `a b ${i}` }));
  }
  return lines;
}

function packInSegments(path: string, lines: string[], segments: number) {
  const per = Math.ceil(lines.length / segments);
  const frames: { packed: number; size: number }[] = [];
  const bodies: Buffer[] = [];
  for (let i = 0; i < lines.length; i += per) {
    const raw = Buffer.from(lines.slice(i, i + per).join(""));
    const packed = zstdCompressSync(raw);
    bodies.push(packed);
    frames.push({ packed: packed.length, size: raw.length });
  }
  writeFileSync(`${path}.zst`, Buffer.concat([...bodies, seekTable(frames)]));
}

test("mb-reader-timeline: bidirectional transcript-marks/<sha1>.json interchange and kept() equality with Node TS reader", async () => {
  const binary = resolvePionReader();
  const data = mkdtempSync(join(tmpdir(), "mb-tl-interchange-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "own", home: "homes/own" }] }));
  const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const session = (key: string, runtime: string, current: string | null, workspace: string) => {
    store.insertSession({ key, connect: "ember", runtime, profile: "own", workspace, token: key, createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
    if (current !== null) store.setRuntimeSessionId(key, current);
  };
  const claude = (slug: string, id: string) => join(data, "transcripts", "claude", slug, `${id}.jsonl`);

  session("long", "claude", "c1", "/w/long");
  store.ranIn("long", "c1", "own");
  const long = claude("-w-long", "c1");
  const big = Array.from({ length: 60 }, (_, i) => [tlCall(`b${i}`, "Bash", { command: "cat big" }), tlAnswer(`b${i}`, "B".repeat(30_000 + i))]).flat();
  put(long, [...claudeLines(MARK_EVERY + 40, "l"), ...big, ...claudeLines(MARK_EVERY * 4, "m")].join("") + tlSaid("half", "h").slice(0, 30));

  session("chain", "claude", "c-old", "/w/chain");
  store.ranIn("chain", "c-old", "own");
  put(claude("-w-chain", "c-old"), claudeLines(40, "o").join(""));
  store.db.prepare("UPDATE sessions SET runtime = 'codex' WHERE key = 'chain'").run();
  store.setRuntimeSessionId("chain", "x-new");
  store.ranIn("chain", "x-new", "own");
  const rollout = join(data, "homes", "own", "sessions", "2026", "11", "09", "rollout-2026-11-09T00-00-00-x-new.jsonl");
  put(rollout, codexLines(120).join(""));

  session("packed", "claude", "c2", "/w/packed");
  store.ranIn("packed", "c2", "own");
  const packed = claude("-w-packed", "c2");
  mkdirSync(dirname(packed), { recursive: true });
  packInSegments(packed, claudeLines(MARK_EVERY * 2 + 90, "k"), 3);

  session("old", "claude", "c3", "/w/old");
  store.ranIn("old", "c3", "own");
  const old = claude("-w-old", "c3");
  mkdirSync(dirname(old), { recursive: true });
  writeFileSync(`${old}.zst`, zstdCompressSync(Buffer.from(claudeLines(MARK_EVERY + 30, "d").join(""))));

  session("unwritten", "claude", "c4", "/w/u");
  store.ranIn("unwritten", "c4", "own");
  session("fresh", "claude", null, "/w/f");
  session("back", "claude", "c5", "/w/back");
  store.ranIn("back", "c5", "own");
  put(claude("-w-back", "c5"), claudeLines(20, "f").join(""));
  store.setRuntimeSessionId("back", "c6");
  store.ranIn("back", "c6", "own");
  put(claude("-w-back", "c6"), claudeLines(25, "s").join(""));
  store.setRuntimeSessionId("back", "c5");

  const keys = ["long", "chain", "packed", "old", "unwritten", "fresh", "back", "missing"];
  const open: Readers[] = [];
  const readers = (mb: boolean) => { const r = readersOf(data, mb ? binary : null); open.push(r); return r; };
  const read = (r: Readers, op: string, args: unknown, lang: "zh" | "en" = "zh") =>
    r.read(op, args, lang).then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const all = async (r: Readers) => {
    const out: unknown[] = [];
    for (const key of keys) {
      out.push(await read(r, "transcriptState", { key }));
      for (const lang of ["zh", "en", undefined] as const) {
        const pages: Record<string, unknown>[] = [
          {}, { before: "50", limit: "10" }, { before: "900", limit: "300", brief: "1" }, { limit: "0" }, { limit: "5000" }, { before: "1200", limit: "5000" }, { after: "0", limit: "5000" }, { before: "+12", limit: "007" },
          { before: "99999999999999999999999" }, { before: "abc", limit: "-3" }, { after: "0", limit: "5" }, { after: "260", brief: "1" },
          { after: "1000000" }, { from: "0", to: "9" }, { from: "250", to: "270", brief: "1" }, { from: "5", to: "2000" }, { from: "20" },
          { from: "40", to: "3" }, { from: "18446744073709551615", to: "18446744073709551615" }, { before: 5 }, { limit: 5 },
        ];
        for (const p of pages) out.push(await read(r, "timeline", { key, lang, ...p }, lang ?? "zh"));
      }
    }
    return out;
  };
  const marks = join(data, "transcript-marks");
  const kept = () => Object.fromEntries(readdirSync(marks).sort().map((f) => [f, JSON.parse(readFileSync(join(marks, f), "utf8"))]));
  const both = async (label: string) => {
    rmSync(marks, { recursive: true, force: true });
    const [w, p] = [readers(false), readers(true)];
    try {
      const worker = await all(w);
      const workerKept = kept();
      assert.ok(Object.keys(workerKept).length >= 1, `${label}: expected persisted transcript-marks`);
      assert.deepEqual(await all(p), worker, `${label}: Pion reader from TS worker marks`);
      rmSync(marks, { recursive: true, force: true });
      const [p2, w2] = [readers(true), readers(false)];
      try {
        assert.deepEqual(await all(p2), worker, `${label}: Pion reader from cold disk`);
        assert.deepEqual(kept(), workerKept, `${label}: kept() transcript-marks/<sha1>.json parsed JSON parity`);
        assert.deepEqual(await all(w2), worker, `${label}: TS worker from Pion marks`);
      } finally {
        p2.close(); w2.close();
      }
      return { w, p, worker };
    } catch (err) {
      w.close(); p.close();
      throw err;
    }
  };

  try {
    const first = await both("as written");
    const sign = JSON.stringify(first.worker);
    for (const s of ['"brief":true', '"inScript":true', "codex 119", "post 2 ", "unknown session missing", '"partial":"', '"states":null']) {
      assert.ok(sign.includes(s), `missing expected timeline sign: ${s}`);
    }
    appendFileSync(long, tlSaid("half", "h").slice(30) + claudeLines(MARK_EVERY + 5, "g").join(""));
    appendFileSync(rollout, codexLines(7).join(""));
    assert.deepEqual(await all(first.p), await all(first.w), "grown");
    writeFileSync(long, Array.from({ length: MARK_EVERY * 2 + 9 }, (_, i) => tlSaid(`n${i}`, `n${i}`)).join(""));
    assert.deepEqual(await all(first.p), await all(first.w), "written anew");
    first.w.close(); first.p.close();
    const again = await both("written anew");
    again.w.close(); again.p.close();
  } finally {
    for (const r of open) r.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
