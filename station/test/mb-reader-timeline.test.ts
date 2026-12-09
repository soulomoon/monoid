// A session's history read by the reader (stillfail-pion;
// read/pool.ts HISTORY) as the worker reads it, on the same transcripts: `timeline` (pages before, after, between, in
// brief, in both languages, with every kind of number) and `transcriptState`; of a long Claude Code transcript with a
// line still being written, a history across a runtime change into Codex's code mode, one put away in segments, one put
// away before there were segments, one not written yet, none recorded. Each reads on from the other's marks on disk,
// as a transcript grows and as one is written anew, and what each writes there is what the other writes.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { pionBinary } from "../src/read/mb-reader.ts";
import { seekTable } from "./reference/packed.ts";
import { Readers } from "../src/read/pool.ts";
import { MARK_EVERY } from "./reference/tail.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";

const binary = pionBinary();
const at = "2026-10-24T00:00:00Z";
const said = (text: string, id: string) => `${JSON.stringify({ type: "assistant", timestamp: at, message: { id, content: [{ type: "text", text }] } })}\n`;
const thought = (text: string, id: string) => `${JSON.stringify({ type: "assistant", timestamp: at, message: { id, content: [{ type: "thinking", thinking: text }] } })}\n`;
const call = (id: string, name: string, input: object) => `${JSON.stringify({ type: "assistant", timestamp: at, message: { id, content: [{ type: "tool_use", id, name, input }] } })}\n`;
const answer = (id: string, content: string, isError = false) => `${JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } })}\n`;
const person = (text: string) => `${JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content: text } })}\n`;
const item = (payload: object) => `${JSON.stringify({ type: "response_item", timestamp: at, payload })}\n`;

/// A long Claude Code transcript: calls and their answers (long, a post's, a failure), thoughts, words, a person, lines
/// that are no record; marks fall inside it.
function claudeLines(n: number, tag: string): string[] {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = i % 9;
    if (k === 0) lines.push(call(`${tag}c${i}`, "Bash", { command: `echo ${"x".repeat(i % 700)}`, description: `Step ${i}` }));
    else if (k === 1) lines.push(answer(`${tag}c${i - 1}`, `out ${i} ${"y".repeat((i * 31) % 1500)}`, i % 4 === 1));
    else if (k === 2) lines.push(call(`${tag}p${i}`, "mcp__stillfail__chat_post", { to: "CHAT/1", text: `post ${i} ${"z".repeat(800)}` }));
    else if (k === 3) lines.push(answer(`${tag}p${i - 1}`, JSON.stringify({ ok: true, ts: `${i}.1`, extra: "w".repeat(900) })));
    else if (k === 4) lines.push(thought(`Thinking about it\n\n**Plan** ${i}\n${"t".repeat((i * 7) % 900)}`, `${tag}t${i}`));
    else if (k === 5) lines.push(person(`please ${i} 中文 ${"é".repeat(i % 50)}`));
    else if (k === 6) lines.push("not json at all\n", "\n", "{\"type\":\"progress\"}\r\n");
    else lines.push(said(`${i} ${"s".repeat((i * 37) % 3000)}`, `${tag}m${i}`));
  }
  return lines;
}

/// What a code-mode script gave: words, a command's exit code, or code mode's items (a script failed, or one that printed
/// a call's result whole: a command that exited 1 or 0, an MCP tool's error, a settled batch, words that only look like
/// one, a script failing after its call went well).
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

/// Codex's code mode: scripts that are only calls, scripts that do more (their calls answered by the script's output,
/// in the words of the language asked), plain calls and their output.
function codexLines(n: number): string[] {
  const lines = [`${JSON.stringify({ type: "session_meta", timestamp: at, payload: { id: "x-new" } })}\n`];
  for (let i = 0; i < n; i++) {
    lines.push(item({ type: "message", role: "assistant", content: [{ type: "output_text", text: `codex ${i}` }] }));
    lines.push(item({ type: "custom_tool_call", name: "exec", call_id: `s${i}`, input: i % 7 === 6 ? `text(await tools.exec_command({"cmd":"ls ${i}"})); text(await tools.exec_command({"cmd":"pwd"}))` : i % 5 === 4 ? `const a = await tools.exec_command({"cmd":"ls ${i}"}); console.log(a)` : `const a = await tools.exec_command({"cmd":"ls ${i}"}); const b = await tools.exec_command({"cmd":"pwd"}); console.log(a, b)` }));
    if (i % 3 !== 2) lines.push(item({ type: "custom_tool_call_output", call_id: `s${i}`, output: scriptOutput(i) }));
    lines.push(item({ type: "function_call", name: "shell", call_id: `f${i}`, arguments: JSON.stringify({ command: ["ls", `${i}`] }) }));
    lines.push(item({ type: "function_call_output", call_id: `f${i}`, output: `a b ${i}` }));
  }
  return lines;
}

/// A transcript put away in segments as the station puts one away (read/packed.ts), each ending at a line's end.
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

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

test("the reader reads a session's history as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-timeline-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "own", home: "homes/own" }] }));
  const session = (key: string, runtime: string, current: string | null, workspace: string) => {
    store.insertSession({ key, connect: "ember", runtime, profile: "own", workspace, token: key, createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
    if (current !== null) store.setRuntimeSessionId(key, current);
  };
  const claude = (slug: string, id: string) => join(data, "transcripts", "claude", slug, `${id}.jsonl`);
  // long: marks every MARK_EVERY entries, its last line still being written
  session("long", "claude", "c1", "/w/long");
  store.ranIn("long", "c1", "own");
  const long = claude("-w-long", "c1");
  // (and a stretch of outputs so long that a mark falls by MARK_BYTES before MARK_EVERY entries)
  const big = Array.from({ length: 60 }, (_, i) => [call(`b${i}`, "Bash", { command: "cat big" }), answer(`b${i}`, "B".repeat(30_000 + i))]).flat();
  const longLines = [...claudeLines(MARK_EVERY + 40, "l"), ...big, ...claudeLines(MARK_EVERY * 4, "m")];
  put(long, longLines.join("") + said("half", "h").slice(0, 30));
  // chain: a Claude Code runtime session, then Codex's
  session("chain", "claude", "c-old", "/w/chain");
  store.ranIn("chain", "c-old", "own");
  put(claude("-w-chain", "c-old"), claudeLines(40, "o").join(""));
  store.db.prepare("UPDATE sessions SET runtime = 'codex' WHERE key = 'chain'").run();
  store.setRuntimeSessionId("chain", "x-new");
  store.ranIn("chain", "x-new", "own");
  const rollout = join(data, "homes", "own", "sessions", "2026", "11", "09", "rollout-2026-11-09T00-00-00-x-new.jsonl");
  put(rollout, codexLines(120).join(""));
  // packed: put away in three segments; old: put away whole before there were segments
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
  // not written yet; none recorded
  session("unwritten", "claude", "c4", "/w/u");
  store.ranIn("unwritten", "c4", "own");
  session("fresh", "claude", null, "/w/f");
  // back: gone back to the runtime session it ran in first, which is read last
  session("back", "claude", "c5", "/w/back");
  store.ranIn("back", "c5", "own");
  put(claude("-w-back", "c5"), claudeLines(20, "f").join(""));
  store.setRuntimeSessionId("back", "c6");
  store.ranIn("back", "c6", "own");
  put(claude("-w-back", "c6"), claudeLines(25, "s").join(""));
  store.setRuntimeSessionId("back", "c5");
  const keys = ["long", "chain", "packed", "old", "unwritten", "fresh", "back", "missing"];

  const open: Readers[] = [];
  const readers = (mb: boolean) => {
    const r = readersOf(data, mb ? binary : null);
    open.push(r);
    return r;
  };
  const read = (r: Readers, op: string, args: unknown, lang: "zh" | "en" = "zh") => r.read(op, args, lang).then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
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
    // each read first with nothing on disk, then the other going on from what it wrote there, in a reader of its own
    rmSync(marks, { recursive: true, force: true });
    const [w, p] = [readers(false), readers(true)];
    try {
      const worker = await all(w);
      const workerKept = kept();
      const fromWorker = await all(p);
      assert.deepEqual(fromWorker, worker, `${label}: the program from the worker's marks`);
      rmSync(marks, { recursive: true, force: true });
      const [p2, w2] = [readers(true), readers(false)];
      try {
        const program = await all(p2);
        assert.deepEqual(program, worker, `${label}: the program from nothing`);
        assert.deepEqual(kept(), workerKept, `${label}: what each keeps on disk`);
        assert.deepEqual(await all(w2), worker, `${label}: the worker from the program's marks`);
      } finally {
        p2.close(); w2.close();
      }
      return { w, p, worker };
    } catch (error) {
      w.close(); p.close();
      throw error;
    }
  };
  try {
    const first = await both("as written");
    const sign = JSON.stringify(first.worker);
    for (const s of ["\"brief\":true", "\"inScript\":true", "codex 119", "post 2 ", "unknown session missing", "\"partial\":\"", "\"states\":null"])
      assert.ok(sign.includes(s), s);
    // Grown, the same readers going on from what they keep in memory: the line half written ends, more come.
    appendFileSync(long, said("half", "h").slice(30) + claudeLines(MARK_EVERY + 5, "g").join(""));
    appendFileSync(rollout, codexLines(7).join(""));
    assert.deepEqual(await all(first.p), await all(first.w), "grown");
    // Written anew, shorter, with more entries than a mark's worth: read again from its start, marked anew.
    writeFileSync(long, Array.from({ length: MARK_EVERY * 2 + 9 }, (_, i) => said(`n${i}`, `n${i}`)).join(""));
    assert.deepEqual(await all(first.p), await all(first.w), "written anew");
    first.w.close(); first.p.close();
    const again = await both("written anew");
    again.w.close(); again.p.close();
    // What a transcript has is what it was counted to have: a reader that starts again goes on from what is on disk,
    // not from a start read again (a line changed where it was, its length kept, is not read again).
    rmSync(marks, { recursive: true, force: true });
    const counted = readers(false);
    try {
      await all(counted);
      const text = readFileSync(long, "utf8");
      const first = text.slice(0, text.indexOf("\n"));
      writeFileSync(long, `${"x".repeat(Buffer.byteLength(first))}${text.slice(first.length)}`);
      const later = readers(true);
      try {
        assert.deepEqual(await all(later), await all(counted), "gone on from the marks on disk");
      } finally {
        later.close();
      }
    } finally {
      counted.close();
    }
  } finally {
    // (every reader, whatever failed: one left open keeps the test from ending)
    for (const r of open) r.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("timeline enriches external chat_post and slack_api calls with entries.agent_identity across model switches", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-timeline-id-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "own", home: "homes/own" }] }));
  const key = "s-feishu";
  store.insertSession({ key, connect: "feishu-1", runtime: "claude", model: "claude-opus-5-5", effort: "high", profile: "own", workspace: "/w/f", token: key, createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  store.setRuntimeSessionId(key, "c-f1");
  store.ranIn(key, "c-f1", "own");
  const feishuThread = store.openThread("feishu:feishu-1", "oc_demo1", "om_root1", "Demo", "lin@example.com");
  store.joinThread(feishuThread.id, key, "feishu-1");
  const slackThread = store.openThread("slack:T1", "C0OPS", "1727000000.000100", "Ops", "lin@example.com");
  store.joinThread(slackThread.id, key, "slack-1");
  const ownThread = store.openThread("chat", "CHAT", "1796288035.970000", "Demo", "lin@example.com");
  store.joinThread(ownThread.id, key, "chat");

  const opusId = { model: "claude-opus-5-5", effort: "high", runtime: "claude" };
  const geminiId = { model: "gemini-4-neon", effort: null, runtime: "agy" };
  const t1 = Date.parse("2026-12-03T08:34:44Z");
  const t2 = Date.parse("2026-12-03T08:39:40Z");
  const t3 = Date.parse("2026-12-03T08:42:00Z");
  const t4 = Date.parse("2026-12-03T08:43:00Z");
  const t5 = Date.parse("2026-12-03T08:44:00Z");

  const insertAgentMsg = (threadId: number, ts: string, text: string, ms: number, ident: object) => {
    store.db.prepare(
      "INSERT INTO entries (thread, n, kind, ts, author_kind, author, agent_identity, text, at) VALUES (?, (SELECT COALESCE(MAX(n), 0) + 1 FROM entries WHERE thread = ?), 'message', ?, 'agent', ?, ?, ?, ?)",
    ).run(threadId, threadId, ts, key, JSON.stringify(ident), text, ms);
  };
  // Pre-switch & mid-switch (still old Claude process) posts + post-switch Gemini post + repeated text + Slack channel post.
  insertAgentMsg(feishuThread.id, "om_1", "收到", t1 + 200, opusId);
  insertAgentMsg(feishuThread.id, "om_2", "旧进程收尾", t2 + 300, opusId);
  insertAgentMsg(feishuThread.id, "om_3", "收到", t3 + 200, geminiId);
  insertAgentMsg(slackThread.id, "1727000000.000200", "频道播报", t4 + 100, geminiId);
  insertAgentMsg(ownThread.id, "1796288035.970001", "站内回复", t5 + 100, geminiId);

  const claudeLine = (tsIso: string, id: string, name: string, input: object) =>
    `${JSON.stringify({ type: "assistant", timestamp: tsIso, message: { id, content: [{ type: "tool_use", id, name, input }] } })}\n`;
  const resultLine = (tsIso: string, id: string, content: string, isError = false) =>
    `${JSON.stringify({ type: "user", timestamp: tsIso, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } })}\n`;

  const claudePath = join(data, "transcripts", "claude", "-w-f", "c-f1.jsonl");
  put(claudePath, [
    // Refused call with identical text must not steal the succeeding call's identity.
    claudeLine("2026-12-03T08:34:40Z", "p_fail", "mcp__stillfail__chat_post", { to: "oc_demo1/om_root1", text: "收到" }),
    resultLine("2026-12-03T08:34:41Z", "p_fail", "refused", true),
    claudeLine("2026-12-03T08:34:44Z", "p1", "mcp__stillfail__chat_post", { to: "oc_demo1/om_root1", text: "收到" }),
    resultLine("2026-12-03T08:34:45Z", "p1", "posted"),
    claudeLine("2026-12-03T08:39:40Z", "p2", "mcp__stillfail__chat_post", { to: "oc_demo1/om_root1", text: "旧进程收尾" }),
    resultLine("2026-12-03T08:39:41Z", "p2", "posted"),
    claudeLine("2026-12-03T08:42:00Z", "p3", "mcp__stillfail__chat_post", { to: "oc_demo1/om_root1", text: "收到" }),
    resultLine("2026-12-03T08:42:01Z", "p3", "posted"),
    claudeLine("2026-12-03T08:43:00Z", "p4", "mcp__stillfail__slack_api", { method: "chat.postMessage", params: { channel: "C0OPS", text: "频道播报" } }),
    resultLine("2026-12-03T08:43:01Z", "p4", JSON.stringify({ ok: true, ts: "1727000000.000200" })),
    claudeLine("2026-12-03T08:44:00Z", "p5", "mcp__stillfail__chat_post", { to: "CHAT/1796288035.970000", text: "站内回复" }),
    resultLine("2026-12-03T08:44:01Z", "p5", "posted"),
  ].join(""));
  // Switch session metadata to new model/runtime (simulating FB-115 after switch).
  store.db.prepare("UPDATE sessions SET runtime = 'claude', model = 'gemini-4-neon', effort = NULL WHERE key = ?").run(key);

  const w = readersOf(data, null);
  const p = readersOf(data, binary);
  try {
    for (const params of [{ before: "50", limit: "50" }, { from: "0", to: "50" }, { after: "0", limit: "50" }, { before: "50", limit: "50", brief: "1" }]) {
      const worker = JSON.parse(await w.read("timeline", { key, ...params }, "zh"));
      const prog = JSON.parse(await p.read("timeline", { key, ...params }, "zh"));
      assert.deepEqual(prog, worker, `timeline parity ${JSON.stringify(params)}`);
    }
    const page = JSON.parse(await p.read("timeline", { key, before: "50", limit: "50" }, "zh"));
    const byCall = new Map<string, any>(page.entries.filter((e: any) => e.kind === "tool_call").map((e: any) => [e.callId, e]));
    assert.equal(byCall.get("p_fail")?.agentIdentity, undefined, "failed call gets no identity and does not steal p1");
    assert.deepEqual(byCall.get("p1")?.agentIdentity, opusId, "pre-switch Feishu post keeps Opus 5.5");
    assert.deepEqual(byCall.get("p2")?.agentIdentity, opusId, "mid-switch old-process Feishu post keeps Opus 5.5");
    assert.deepEqual(byCall.get("p3")?.agentIdentity, geminiId, "post-switch repeated text matches Gemini 4 Neon in order");
    assert.deepEqual(byCall.get("p4")?.agentIdentity, geminiId, "channel-only slack_api post gets Gemini 4 Neon");
    assert.equal(byCall.get("p5")?.agentIdentity, undefined, "own CHAT thread post is not enriched");
  } finally {
    w.close();
    p.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("timeline unwraps agy 1.5.26+ MCP Tool chat_post in brief=1 and enriches agent_identity", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-timeline-agy1526-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "own", home: "homes/own" }] }));
  const key = "s-agy-feishu";
  store.insertSession({ key, connect: "feishu-1", runtime: "agy", model: "gemini-4-neon", effort: "high", profile: "own", workspace: "/w/agy", token: key, createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  store.setRuntimeSessionId(key, "agy-1");
  store.ranIn(key, "agy-1", "own");
  const feishuThread = store.openThread("feishu:feishu-1", "oc_demo2", "om_root2", "Demo", "lin@example.com");
  store.joinThread(feishuThread.id, key, "feishu-1");

  const neonId = { model: "gemini-4-neon", effort: "high", runtime: "agy" };
  const t1 = Date.parse("2026-12-08T05:10:00Z");
  const longReply = `Feishu reply body ${"x".repeat(900)}`;
  store.db.prepare(
    "INSERT INTO entries (thread, n, kind, ts, author_kind, author, agent_identity, text, at) VALUES (?, 1, 'message', 'om_reply1', 'agent', ?, ?, ?, ?)",
  ).run(feishuThread.id, key, JSON.stringify(neonId), longReply, t1 + 200);

  const agyPath = join(data, "transcripts", "agy", "agy-1.jsonl");
  put(agyPath, [
    `${JSON.stringify({
      type: "tool",
      time: t1,
      id: "call_1",
      name: "MCP Tool chat_post",
      status: "completed",
      args: { ServerName: "stillfail", ToolName: "chat_post", Arguments: { to: "oc_demo2/om_root2", text: longReply } },
      result: "Posted to oc_demo2/om_root2.",
    })}\n`,
    `${JSON.stringify({
      type: "tool",
      time: t1 + 1000,
      id: "call_2",
      name: "MCP Tool list_issues",
      status: "completed",
      args: { ServerName: "linear", ToolName: "list_issues", Arguments: { team: "ENG" } },
      result: "[]",
    })}\n`,
  ].join(""));

  const w = readersOf(data, null);
  const p = readersOf(data, binary);
  try {
    for (const params of [{ before: "50", limit: "50" }, { before: "50", limit: "50", brief: "1" }]) {
      const worker = JSON.parse(await w.read("timeline", { key, ...params }, "zh"));
      const prog = JSON.parse(await p.read("timeline", { key, ...params }, "zh"));
      assert.deepEqual(prog, worker, `agy 1.5.26 timeline parity ${JSON.stringify(params)}`);
    }
    const briefPage = JSON.parse(await p.read("timeline", { key, before: "50", limit: "50", brief: "1" }, "zh"));
    const calls = briefPage.entries.filter((e: any) => e.kind === "tool_call");
    assert.equal(calls[0]?.tool, "mcp__stillfail__chat_post");
    assert.equal(calls[0]?.brief, undefined, "long chat_post is kept whole after unwrapping");
    assert.deepEqual(JSON.parse(calls[0]?.text), { to: "oc_demo2/om_root2", text: longReply });
    assert.deepEqual(calls[0]?.agentIdentity, neonId, "unwrapped Feishu post gets agentIdentity");
    assert.equal(calls[1]?.tool, "mcp__linear__list_issues");
    assert.deepEqual(JSON.parse(calls[1]?.text), { team: "ENG" });
  } finally {
    w.close();
    p.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
