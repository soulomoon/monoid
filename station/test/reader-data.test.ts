// `stillfail-pion --data <dir>` against the TypeScript reference reader (test/reference-worker.ts): every op's answer,
// the up-jobs signals, wire framing, the price table kept across an error, the transcript cache; checkpoints under
// contention; and the pool and OwnReader on the real program (zero setTimeout sleeps).

import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { Worker } from "node:worker_threads";
import { type Answer, MbProcess, pionBinary, resetReaderSelectionStateForTest } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { OwnReader } from "../src/sessions/live.ts";
import { Store } from "../src/store/store.ts";
import { installOutflowChatIndex, outflowChatIndexStep } from "./reference/backfill/outflow-index.ts";
import { installRecentChatIndex, stepRecentChatIndex } from "./reference/chat-list/chat-list-index.ts";
import { REFERENCE } from "./reference.ts";

/// The station's reader, or none given here (skipped; CI fails).
function resolvePion(t: { skip: (msg: string) => void }): string | null {
  const pion = pionBinary();
  if (!pion) {
    if (process.env.CI) assert.fail("stillfail-pion is required in CI (native.ts run pion-reader)");
    t.skip("stillfail-pion not given here (native.ts run pion-reader)");
    return null;
  }
  return realpathSync(pion);
}

type Asked = { headRaw: string; head: Record<string, unknown>; body: string | null };

/// The TypeScript reference reader on its own copy of the data, asked as the program is: its answer as the program's
/// frame head and body (`text`, else `body`), the head's `status`/`error`/`prepare*` where it says them.
class ReferenceClient {
  readonly #worker: Worker;
  readonly #waiting = new Map<unknown, (answer: Answer) => void>();
  readonly #ready: Promise<unknown>;

  constructor(dataDir: string) {
    this.#worker = REFERENCE(dataDir);
    let readyNow!: (ready: unknown) => void;
    this.#ready = new Promise((resolve) => { readyNow = resolve; });
    this.#worker.on("message", (said: Answer | { ready: unknown }) => {
      if ("ready" in said) return readyNow(said);
      const waiter = this.#waiting.get(said.id);
      this.#waiting.delete(said.id);
      waiter?.(said);
    });
  }

  ready(): Promise<unknown> {
    return this.#ready;
  }

  async ask(obj: Record<string, unknown>): Promise<Asked> {
    const answer = await new Promise<Answer>((resolve) => {
      this.#waiting.set(obj.id, resolve);
      this.#worker.postMessage(obj);
    });
    const head: Record<string, unknown> = { id: answer.id };
    if (answer.status !== undefined) head.status = answer.status;
    if (answer.error !== undefined) head.error = answer.error;
    if (answer.prepareUpJobs !== undefined) head.prepareUpJobs = answer.prepareUpJobs;
    if (answer.prepareWorkspaceUpJobs !== undefined) head.prepareWorkspaceUpJobs = answer.prepareWorkspaceUpJobs;
    const body = answer.text !== undefined ? answer.text : answer.body !== undefined ? answer.body.toString("utf8") : null;
    return { headRaw: JSON.stringify(head), head, body };
  }

  async close(): Promise<void> {
    await this.#worker.terminate();
  }
}

/** Raw stdio framed client for direct wire-level parity (header bytes, U+2028/U+2029, lone surrogate). */
class RawDataClient {
  #proc: ChildProcessWithoutNullStreams;
  #buf: Buffer = Buffer.alloc(0);
  #waiters: Array<() => void> = [];
  #closed = false;
  #stderr = "";

  constructor(binary: string, dataDir: string) {
    this.#proc = spawn(binary, ["--data", dataDir, "--sep", sep], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOME: dataDir },
    });
    this.#proc.stdout.on("data", (chunk: Buffer) => {
      this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
      this.#wake();
    });
    this.#proc.stderr.on("data", (chunk: Buffer) => {
      this.#stderr += chunk.toString("utf8");
    });
    this.#proc.on("exit", () => {
      this.#closed = true;
      this.#wake();
    });
  }

  #wake(): void {
    const ws = this.#waiters.splice(0);
    for (const w of ws) w();
  }

  async #waitData(): Promise<void> {
    if (this.#closed) {
      throw new Error(`reader exited unexpectedly (stderr=${this.#stderr})`);
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
  }

  async readLineRaw(): Promise<Buffer> {
    while (true) {
      const nl = this.#buf.indexOf(0x0a);
      if (nl >= 0) {
        const line = this.#buf.subarray(0, nl);
        this.#buf = this.#buf.subarray(nl + 1);
        return line;
      }
      await this.#waitData();
    }
  }

  async readExact(n: number): Promise<Buffer> {
    while (this.#buf.length < n) {
      await this.#waitData();
    }
    const out = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(n);
    return out;
  }

  async ready(): Promise<unknown> {
    const line = await this.readLineRaw();
    return JSON.parse(line.toString("utf8"));
  }

  async askRaw(rawLine: string): Promise<{
    headRaw: string;
    head: Record<string, unknown>;
    body: string | null;
  }> {
    this.#proc.stdin.write(rawLine + "\n");
    const headBuf = await this.readLineRaw();
    const headRaw = headBuf.toString("utf8");
    const head = JSON.parse(headRaw) as Record<string, unknown>;
    if (typeof head.bytes === "number") {
      const bodyBuf = await this.readExact(head.bytes);
      return { headRaw, head, body: bodyBuf.toString("utf8") };
    }
    return { headRaw, head, body: null };
  }

  async ask(obj: Record<string, unknown>): Promise<{
    headRaw: string;
    head: Record<string, unknown>;
    body: string | null;
  }> {
    return this.askRaw(JSON.stringify(obj));
  }

  async close(): Promise<number> {
    this.#proc.stdin.end();
    if (this.#closed) return this.#proc.exitCode ?? 0;
    return await new Promise<number>((resolve) => {
      this.#proc.once("exit", (code) => resolve(code ?? 0));
    });
  }
}

type FixtureViewer = {
  email: string;
  home: boolean;
  workspace: string | null;
  slack: string[];
  workspaces: string[];
  roles: Record<string, string>;
};

/** Build a rich deterministic station fixture exercising all 56 ops, policyChecks, usage_15m, and locatable transcripts. */
function buildStationFixture(root: string): {
  dataDir: string;
  transcriptRel: string;
  transcriptPath: string;
  threadId: number;
  sessionKey: string;
  jobId: string;
  viewer: FixtureViewer;
} {
  const dataDir = join(root, "source");
  mkdirSync(join(dataDir, "archive"), { recursive: true });
  mkdirSync(join(dataDir, "memory", "skills", "custom-skill"), { recursive: true });
  mkdirSync(join(dataDir, "jobs"), { recursive: true });

  writeFileSync(join(dataDir, "memory", "MEMORY.md"), "- keep tests deterministic\n", "utf8");
  writeFileSync(
    join(dataDir, "memory", "skills", "custom-skill", "SKILL.md"),
    "---\nname: custom-skill\ndescription: Custom test skill\n---\n# Custom\n",
    "utf8",
  );
  // (a copy kept beside it by another station's edit made at the same time: GET /memory says it, `conflicts`)
  writeFileSync(
    join(dataDir, "memory", "skills", "custom-skill", "SKILL.conflict-laptop-studio.md"),
    "---\nname: custom-skill\ndescription: Custom test skill\n---\n# Custom\n- theirs\n",
    "utf8",
  );
  // (one naming no station: left out of `conflicts`, none could settle it)
  writeFileSync(join(dataDir, "memory", "skills", "custom-skill", "SKILL.conflict-.md"), "nameless\n", "utf8");
  writeFileSync(
    join(dataDir, "config.json"),
    JSON.stringify({
      stationName: "test-station",
      agentHome: "memory",
      profiles: [{ id: "own", home: "homes/own" }],
      workspaces: [{ id: "ws1", name: "Workspace One" }],
      connects: [{ id: "c1", kind: "slack", team: "T1", workspace: "ws1" }],
    }),
    "utf8",
  );

  const jobId = "job-1";
  const jobLogPath = join(dataDir, "jobs", "job-1.log");
  writeFileSync(jobLogPath, "line 1\nline 2\nline 3\n", "utf8");

  // Locatable Claude transcript matching mb-reader-timeline.test.ts:85 (`transcripts/claude/<slug>/<rtId>.jsonl`)
  const transcriptRel = join("transcripts", "claude", "-w-alpha", "rt-alpha.jsonl");
  const transcriptPath = join(dataDir, transcriptRel);
  mkdirSync(dirname(transcriptPath), { recursive: true });
  const at = "2026-11-25T00:00:00.000Z";
  const claudeTranscriptBody =
    [
      JSON.stringify({ type: "user", cwd: "/w/alpha", timestamp: at, message: { role: "user", content: "hello agent" } }),
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        message: {
          id: "m1",
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [{ type: "text", text: "hello person" }],
        },
      }),
    ].join("\n") + "\n";
  writeFileSync(transcriptPath, claudeTranscriptBody, "utf8");
  // Also seed $HOME/.claude/projects/-w-alpha/rt-alpha.jsonl so `machineSession` returns 200
  const machineTranscriptPath = join(dataDir, ".claude", "projects", "-w-alpha", "rt-alpha.jsonl");
  mkdirSync(dirname(machineTranscriptPath), { recursive: true });
  writeFileSync(machineTranscriptPath, claudeTranscriptBody, "utf8");

  const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
  const db = store.db;
  const sessionKey = "s-alpha";
  const now = 1795580000000;

  const threadId = store.openThread("chat", "CHAT", "1795580000.000001", "Alpha Chat", "alice@example.com").id;
  db.prepare(
    `UPDATE threads SET created_at = ?, home = ?, project = 'monoid', project_locked = 1, tags = '["backend","ops"]' WHERE id = ?`,
  ).run(now - 60000, sessionKey, threadId);

  store.insertSession({
    key: sessionKey,
    connect: "chat",
    scope: "thread",
    title: "Alpha Chat",
    createdBy: "alice@example.com",
    runtime: "claude",
    profile: "own",
    model: "claude-opus-4-6",
    workspace: "/w/alpha",
    token: "tok-alpha",
    createdAt: now - 60000,
    lastActiveAt: now - 1000,
    ws: null,
  } as Parameters<Store["insertSession"]>[0]);
  store.setRuntimeSessionId(sessionKey, "rt-alpha");
  store.ranIn(sessionKey, "rt-alpha", "own");
  store.joinThread(threadId, sessionKey, "chat");
  db.prepare(`UPDATE thread_sessions SET joined_at = ? WHERE thread = ? AND session = ?`).run(
    now - 60000,
    threadId,
    sessionKey,
  );

  db.prepare(
    `INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at)
     VALUES (?, 1, 'message', '1795580001.000001', 'person', 'alice@example.com', 'hi alpha', ?)`,
  ).run(threadId, now - 50000);
  db.prepare(
    `INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at)
     VALUES (?, 2, 'message', '1795580002.000001', 'agent', ?, 'working on it', ?)`,
  ).run(threadId, sessionKey, now - 40000);

  db.prepare(
    `INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, declared)
     VALUES ('t1', ?, 'message', ?, ?, 'ok', 'finished alpha', 'all_done')`,
  ).run(sessionKey, now - 45000, now - 35000);

  db.prepare(
    `INSERT INTO jobs (id, session_key, name, command, cwd, token, state, exit_code, started_at, ended_at, log, watch)
     VALUES (?, ?, 'build', 'echo ok', ?, 'jtok-1', 'exited', 0, ?, ?, ?, 0)`,
  ).run(jobId, sessionKey, dataDir, now - 30000, now - 25000, jobLogPath);

  db.prepare(
    `INSERT INTO mesh_announcements (scope, node, revision, body, signature)
     VALUES ('ws1', 'node-a', 1, '{"a":1}', 'sig-a')`,
  ).run();

  // Seed usage (1M input + 1M output on claude-opus-4-6) via store.recordUsage so `usage` computes non-zero cost
  store.recordUsage(
    `/t/${sessionKey}`,
    { session: sessionKey, offset: 1, model: "claude-opus-4-6" },
    "claude",
    [
      [
        {
          id: "call1",
          at: now - 60000,
          model: "claude-opus-4-6",
          subagent: false,
          fast: false,
          input: 1000000,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWriteLong: 0,
          output: 1000000,
          calls: 1,
          context: null,
          window: null,
        },
        { turn: null, thread: threadId, person: "alice@example.com", profile: "own" },
      ],
    ] as never,
  );

  // Seed decision_checks for raw-wire policyChecks: numeric key order ["10","2","1"] and created_at =
  // 9007199254740993 (> 2^53). (A lone-surrogate key "\ud800" vs "\ufffd" is added and read below.)
  db.exec(`CREATE INDEX IF NOT EXISTS decision_checks_lately ON decision_checks (created_at, id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS decision_checks_session ON decision_checks (session, id)`);
  const insDec = db.prepare(
    `INSERT INTO decision_checks (session, created_at, result) VALUES (?, ?, ?)`,
  );
  // Note: policyChecks reverses ORDER BY created_at, id -> latest first, so insert in reverse order
  // so picks order becomes ["10", "2", "1"].
  insDec.run("dc-1", 300, '{"result":{"selected":"1"},"accepted":true}');
  insDec.run("dc-2", 400, '{"result":{"selected":"2"},"accepted":false}');
  insDec.run("dc-10", 9007199254740993n, '{"result":{"selected":"10"},"accepted":true}');

  // Mark cc_index ready for sessionKey so `session` returns 200 (not 503 pending)
  db.prepare(
    `INSERT OR REPLACE INTO cc_sessions (session, scan_after, scan_end, complete) VALUES (?, NULL, NULL, 1)`,
  ).run(sessionKey);

  // Build global recent_chat & outflow indexes so `recentChatList` and `outflowChats` return 200
  installRecentChatIndex(db);
  while (!stepRecentChatIndex(db).done) {}
  installOutflowChatIndex(db);
  while (!outflowChatIndexStep(db, "").done) {}

  store.close();

  return {
    dataDir,
    transcriptRel,
    transcriptPath,
    threadId,
    sessionKey,
    jobId,
    viewer: {
      email: "alice@example.com",
      home: true,
      workspace: null,
      slack: [],
      workspaces: ["ws1"],
      roles: { ws1: "owner" },
    },
  };
}

test("all 56 ops (with args.viewer) against the reference + raw policyChecks + numeric/separator frame ids + catalog + TranscriptCache", async (t) => {
  const pionBin = resolvePion(t);
  if (!pionBin) return;

  const root = mkdtempSync(join(tmpdir(), "w7f-54ops-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fx = buildStationFixture(root);
  const refDir = join(root, "ref-copy");
  const pionDir = join(root, "pion-copy");
  cpSync(fx.dataDir, refDir, { recursive: true, preserveTimestamps: true });
  cpSync(fx.dataDir, pionDir, { recursive: true, preserveTimestamps: true });

  const ref = new ReferenceClient(refDir);
  const pion = new RawDataClient(pionBin, pionDir);
  t.after(async () => {
    await Promise.all([ref.close(), pion.close()]);
  });

  const refReady = (await ref.ready()) as { ready: Record<string, unknown> };
  const pionReady = (await pion.ready()) as { ready: Record<string, unknown> };
  assert.deepEqual(Object.keys(pionReady), ["ready"], "ready handshake");
  // The Pion reader also reports its slow-request threshold; the TS reference does not log slow requests.
  assert.deepEqual(Object.keys(pionReady.ready).sort(), [...Object.keys(refReady.ready), "slowUs"].sort(), "ready handshake fields");
  assert.equal(pionReady.ready.slowUs, 200_000, "ready handshake slowUs");
  for (const v of Object.values(pionReady.ready)) assert.equal(typeof v, "number", `ready handshake: ${JSON.stringify(pionReady)}`);

  const now = 1795580000000;
  const POLICY_CHECKS =
    '{"checked":3,"failed":0,"options":{"10":{"count":1,"chats":[{"session":"dc-10","at":9007199254740993,"recommended":true}]},' +
    '"2":{"count":1,"chats":[{"session":"dc-2","at":400,"recommended":false}]},"1":{"count":1,"chats":[{"session":"dc-1","at":300,"recommended":true}]}}}';
  const baseAsk = {
    lang: "en",
    now,
    names: [],
    processes: [],
    clientKeys: [],
  };

  // All 56 normal ops (checkpoint + 55 moved ops), passing `viewer: fx.viewer` INSIDE `args`.
  const okCases: Array<{ label: string; op: string; args: Record<string, unknown>; nonEmptyList?: boolean }> = [
    { label: "checkpoint (passive)", op: "checkpoint", args: {} },
    { label: "checkpoint (hard)", op: "checkpoint", args: { hard: true } },
    { label: "job", op: "job", args: { id: fx.jobId } },
    { label: "jobLog", op: "jobLog", args: { id: fx.jobId, lines: "10" } },
    { label: "historyPendingCard", op: "historyPendingCard", args: { thread: fx.threadId } },
    { label: "statePendingCard", op: "statePendingCard", args: { threads: [fx.threadId] } },
    { label: "deliveryCardState", op: "deliveryCardState", args: { thread: fx.threadId, n: 2 } },
    { label: "reviewPendingCard", op: "reviewPendingCard", args: { thread: fx.threadId } },
    {
      label: "stateQuestion",
      op: "stateQuestion",
      args: { key: fx.sessionKey, ts: "1795580002.000001", threads: [fx.threadId] },
    },
    { label: "pendingDeliveries", op: "pendingDeliveries", args: { key: fx.sessionKey } },
    { label: "latestMessages", op: "latestMessages", args: { thread: fx.threadId, limit: 10 } },
    { label: "chatHistoryMessages", op: "chatHistoryMessages", args: { thread: fx.threadId, limit: 10 } },
    { label: "openedChatSaid", op: "openedChatSaid", args: { thread: fx.threadId, author: fx.sessionKey, agentOnly: false } },
    { label: "widgetState", op: "widgetState", args: { key: fx.sessionKey, path: "" } },
    { label: "transcriptFile", op: "transcriptFile", args: { key: fx.sessionKey } },
    { label: "memory", op: "memory", args: {} },
    { label: "machineSessions", op: "machineSessions", args: {} },
    {
      label: "machineSession",
      op: "machineSession",
      args: { lang: "en", runtime: "claude", id: "rt-alpha" },
    },
    { label: "sessionsAtWork", op: "sessionsAtWork", args: { processes: [fx.sessionKey] } },
    { label: "policyChecks", op: "policyChecks", args: { since: 0, viewer: fx.viewer } },
    { label: "recentConnectPeople", op: "recentConnectPeople", args: { connect: "c1", limit: 10 } },
    { label: "usageTurns", op: "usageTurns", args: { session: fx.sessionKey, from: 0, until: now } },
    {
      label: "usageCalls",
      op: "usageCalls",
      args: { session: fx.sessionKey, from: "0", to: String(now), beforeAt: String(now), beforeSeq: "0", limit: 10, viewer: fx.viewer },
    },
    { label: "outflowMessages", op: "outflowMessages", args: { thread: fx.threadId } },
    { label: "archiveLook", op: "archiveLook", args: { now, after: 86400000, slackAfter: 86400000 } },
    { label: "recentChatList", op: "recentChatList", args: { ws: null, home: null, limit: 10 } },
    { label: "searchChatList", op: "searchChatList", args: { ws: null, home: null, query: "alpha", limit: 10 } },
    { label: "threadList", op: "threadList", args: {} },
    { label: "sharedOf", op: "sharedOf", args: { sessions: [fx.sessionKey], threads: [fx.threadId] } },
    {
      label: "sharedChats",
      op: "sharedChats",
      args: { viewer: fx.viewer, sessions: [fx.sessionKey], threads: [fx.threadId] },
      nonEmptyList: true,
    },
    { label: "chatMarks", op: "chatMarks", args: { viewer: fx.viewer } },
    { label: "entries", op: "entries", args: { thread: String(fx.threadId), params: {}, viewer: fx.viewer } },
    { label: "letters", op: "letters", args: { thread: String(fx.threadId), params: {}, viewer: fx.viewer } },
    { label: "summary", op: "summary", args: { key: fx.sessionKey, viewer: fx.viewer } },
    {
      label: "sessions",
      op: "sessions",
      args: { connect: null, archived: false, viewer: fx.viewer, lang: "en" },
      nonEmptyList: true,
    },
    { label: "session", op: "session", args: { key: fx.sessionKey, viewer: fx.viewer } },
    {
      label: "threads",
      op: "threads",
      args: { viewer: fx.viewer, session: null, lang: "en" },
      nonEmptyList: true,
    },
    { label: "thread", op: "thread", args: { id: String(fx.threadId), viewer: fx.viewer } },
    { label: "turnNotices", op: "turnNotices", args: { key: fx.sessionKey, since: 0, ended: null, lang: "en", now } },
    {
      label: "saidNotices",
      op: "saidNotices",
      args: { thread: fx.threadId, entries: [{ n: 1, kind: "message", authorKind: "person", author: "alice@example.com", text: "hello", at: 1795579950000 }], since: 0, lang: "en", now },
    },
    { label: "chats", op: "chats", args: { viewer: fx.viewer, archived: false }, nonEmptyList: true },
    { label: "chatRows", op: "chatRows", args: { viewer: fx.viewer, sessions: [fx.sessionKey], threads: [fx.threadId], archived: false } },
    { label: "outflowChats", op: "outflowChats", args: { viewer: fx.viewer } },
    { label: "openJobs", op: "openJobs", args: { viewer: fx.viewer } },
    { label: "resourceChats", op: "resourceChats", args: { kind: "device", id: "dev-1", viewer: fx.viewer } },
    { label: "usage", op: "usage", args: { from: now - 86400000, to: now, tz: 0, viewer: fx.viewer } },
    { label: "outflowUsage", op: "outflowUsage", args: { from: now - 86400000, to: now, tz: 0, viewer: fx.viewer } },
    { label: "timeline", op: "timeline", args: { key: fx.sessionKey, viewer: fx.viewer } },
    { label: "transcriptState", op: "transcriptState", args: { key: fx.sessionKey } },
    { label: "tailRead", op: "tailRead", args: { runtime: "claude", state: { path: fx.transcriptPath } } },
    { label: "sessionPlace", op: "sessionPlace", args: { key: fx.sessionKey, viewer: fx.viewer } },
    { label: "internalCardEditPage", op: "internalCardEditPage", args: { thread: fx.threadId, target: "1", before: null } },
    { label: "internalCardMessagePage", op: "internalCardMessagePage", args: { thread: fx.threadId, target: "1", before: null } },
    {
      label: "internalMeshControl",
      op: "internalMeshControl",
      args: { kind: "announcements", scope: "ws1", nodes: ["node-a"] },
    },
    { label: "internalJobsEnds", op: "internalJobsEnds", args: { ids: [fx.jobId, "missing-job"] } },
    { label: "internalJobsEnds (none)", op: "internalJobsEnds", args: { ids: [] } },
    { label: "internalProfileHours", op: "internalProfileHours", args: { quotaFromHour: 0, spendFromHour: 0, speedFromQuarter: 0 } },
    { label: "internalProfileHours (quota)", op: "internalProfileHours", args: { quotaFromHour: 0 } },
    // `changed` across all 4 valid sub-lists with args.viewer
    {
      label: "changed(chats)",
      op: "changed",
      args: { op: "chats", args: { viewer: fx.viewer, archived: false }, id: "id", held: {} },
      nonEmptyList: true,
    },
    {
      label: "changed(sharedChats)",
      op: "changed",
      args: { op: "sharedChats", args: { viewer: fx.viewer, sessions: null, threads: null }, id: "id", held: {} },
      nonEmptyList: true,
    },
    {
      label: "changed(sessions)",
      op: "changed",
      args: { op: "sessions", args: { connect: null, archived: false, viewer: fx.viewer, lang: "en" }, id: "key", held: {} },
      nonEmptyList: true,
    },
    {
      label: "changed(threads)",
      op: "changed",
      args: { op: "threads", args: { viewer: fx.viewer, session: null, lang: "en" }, id: "id", held: {} },
      nonEmptyList: true,
    },
  ];

  // Verify all 56 real ops are covered in okCases
  assert.equal(new Set(okCases.map((c) => c.op)).size, 56, "expected all 56 real ops in okCases");

  let nextId = 1;
  for (const c of okCases) {
    const id = nextId++;
    const payload = { ...baseAsk, id, op: c.op, args: { viewer: fx.viewer, ...c.args } };
    let mr: { headRaw: string; head: Record<string, unknown>; body: string | null };
    let pr: { headRaw: string; head: Record<string, unknown>; body: string | null };
    if (c.op === "tailRead") {
      [mr, pr] = await Promise.all([
        ref.ask({
          ...payload,
          args: { runtime: "claude", state: { path: join(refDir, fx.transcriptRel) } },
        }),
        pion.ask({
          ...payload,
          args: { runtime: "claude", state: { path: join(pionDir, fx.transcriptRel) } },
        }),
      ]);
    } else if (c.op === "machineSessions" || c.op === "machineSession") {
      [mr, pr] = await Promise.all([
        ref.ask({
          ...payload,
          args: {
            ...payload.args,
            roots: { claude: join(refDir, ".claude", "projects"), codex: join(refDir, "codex-home") },
          },
        }),
        pion.ask({
          ...payload,
          args: {
            ...payload.args,
            roots: { claude: join(pionDir, ".claude", "projects"), codex: join(pionDir, "codex-home") },
          },
        }),
      ]);
    } else if (c.op === "sessionPlace") {
      [mr, pr] = await Promise.all([
        ref.ask({
          ...payload,
          args: { ...payload.args, path: join(refDir, "memory", "MEMORY.md") },
        }),
        pion.ask({
          ...payload,
          args: { ...payload.args, path: join(pionDir, "memory", "MEMORY.md") },
        }),
      ]);
    } else {
      [mr, pr] = await Promise.all([ref.ask(payload), pion.ask(payload)]);
    }
    assert.equal(pr.head.id, id, `${c.label}: id mismatch`);
    assert.equal(pr.head.status, undefined, `${c.label}: Pion unexpected status ${pr.headRaw}`);
    assert.notEqual(pr.body, null, `${c.label}: expected framed body`);

    // What the reference cannot answer, held to fixed values instead: a machine's own sessions under roots given (the
    // reference reads only the machine's), and the mesh's control lines (not a read of the reference's).
    if (c.op === "machineSessions" || c.op === "machineSession") {
      const one = { runtime: "claude", id: "rt-alpha", cwd: "/w/alpha", title: null, first: "hello agent", model: "claude-opus-4-6", size: 328, session: "s-alpha" };
      const got = JSON.parse(pr.body!);
      const listed = c.op === "machineSessions" ? got.sessions : [got.session];
      for (const x of listed) {
        assert.equal(typeof x.updatedAt, "number", `${c.label}: updatedAt, the transcript's mtime`);
        delete x.updatedAt;
      }
      if (c.op === "machineSessions") assert.deepEqual(got, { sessions: [one] }, c.label);
      else {
        assert.deepEqual(got, {
          session: one,
          total: 2,
          said: [{ person: true, text: "hello agent", at: 1795564800000 }, { person: false, text: "hello person", at: 1795564800000 }],
        }, c.label);
      }
      continue;
    }
    if (c.op === "internalMeshControl") {
      assert.equal(pr.body, '[{"body":"{\\"a\\":1}","signature":"sig-a"}]', c.label);
      continue;
    }
    if (c.op !== "policyChecks") {
      assert.equal(mr.head.status, undefined, `${c.label}: reference unexpected status ${mr.headRaw}`);
      assert.notEqual(mr.body, null, `${c.label}: expected reference body`);
    }

    // Raw wire bytes for policyChecks (numeric key order ["10","2","1"] and at=9007199254740993, which the
    // reference's JavaScript numbers cannot carry)
    if (c.op === "policyChecks") {
      assert.equal(pr.body, POLICY_CHECKS, "policyChecks raw wire body");
      const i10 = pr.body!.indexOf('"10":');
      const i2 = pr.body!.indexOf('"2":');
      const i1 = pr.body!.indexOf('"1":');
      assert.ok(i10 >= 0 && i2 > i10 && i1 > i2, `policyChecks numeric key order wrong: ${pr.body}`);
      assert.ok(pr.body!.includes("9007199254740993"), `policyChecks lost >2^53 precision: ${pr.body}`);
      // Also verify Pion preserves distinct lone-surrogate "\ud800" vs "\ufffd" keys losslessly on wire
      const pionDb = new DatabaseSync(join(pionDir, "stillfail.db"));
      pionDb
        .prepare(`INSERT INTO decision_checks (session, created_at, result) VALUES (?, ?, ?)`)
        .run("dc-fffd", 100, '{"result":{"selected":"\\ufffd"},"accepted":true}');
      pionDb
        .prepare(`INSERT INTO decision_checks (session, created_at, result) VALUES (?, ?, ?)`)
        .run("dc-lone", 200, '{"result":{"selected":"\\ud800"},"accepted":false}');
      pionDb.close();
      const prSurr = await pion.ask({ ...payload, id: nextId++ });
      assert.equal(prSurr.head.status, undefined, `policyChecks lone-surrogate failed: ${prSurr.headRaw}`);
      assert.ok(
        prSurr.body!.toLowerCase().includes("\\ud800") &&
          (prSurr.body!.includes("\ufffd") || prSurr.body!.toLowerCase().includes("\\ufffd")),
        `policyChecks must preserve distinct lone surrogate and U+FFFD keys: ${prSurr.body}`,
      );
      continue;
    }

    const norm = (s: string) => JSON.parse(s.replaceAll(refDir, "<DIR>").replaceAll(pionDir, "<DIR>"));
    const pVal = norm(pr.body!);
    const mVal = norm(mr.body!);
    // What the reference does not say yet, held to fixed values and then left out of the comparison: a chat row's
    // `projectLocked` (the fixture's chat is in a locked project), and when a notice was made (`at`: the read's `now`,
    // where the reference takes its own clock).
    const rowsOf = (v: any): any[] => (Array.isArray(v) ? v : Array.isArray(v?.rows) ? v.rows : []);
    if (["sharedOf", "sharedChats", "chats", "chatRows"].includes(c.op) || (c.op === "changed" && ["chats", "sharedChats"].includes((c.args as any).op))) {
      const rows = rowsOf(pVal);
      assert.ok(rows.length > 0, `${c.label}: rows`);
      for (const row of rows) {
        assert.equal(row.projectLocked, true, `${c.label}: projectLocked`);
        delete row.projectLocked;
      }
    }
    if (c.op === "turnNotices" || c.op === "saidNotices") {
      const notices: any[] = c.op === "turnNotices" ? pVal.notices : pVal;
      const refNotices: any[] = c.op === "turnNotices" ? mVal.notices : mVal;
      if (c.op === "turnNotices") assert.ok(notices.length > 0, `${c.label}: some notice`);
      for (const n of notices) assert.equal(n.at, now, `${c.label}: at is the read's now`);
      for (const n of refNotices) n.at = now;
    }
    assert.deepEqual(pVal, mVal, `${c.label}: body mismatch`);
    if (c.op === "internalJobsEnds") {
      assert.equal(pr.body, mr.body, `${c.label}: bytes differ`);
      assert.deepEqual(Object.keys(pVal as object), (c.args.ids as string[]).filter((id) => id === fx.jobId), `${c.label}: ${pr.body}`);
    }

    if (c.nonEmptyList) {
      if (c.op === "changed") {
        const orderArr = (pVal as { order?: unknown[] }).order;
        const rowsArr = (pVal as { rows?: unknown[] }).rows;
        assert.ok(
          Array.isArray(orderArr) && orderArr.length > 0 && Array.isArray(rowsArr) && rowsArr.length > 0,
          `${c.label}: expected non-empty changed order/rows, got ${JSON.stringify(pVal)}`,
        );
      } else {
        const listArr = Array.isArray(pVal)
          ? pVal
          : (pVal as { chats?: unknown[]; sessions?: unknown[]; threads?: unknown[]; rows?: unknown[] }).chats ??
            (pVal as { sessions?: unknown[] }).sessions ??
            (pVal as { threads?: unknown[] }).threads ??
            (pVal as { rows?: unknown[] }).rows;
        assert.ok(Array.isArray(listArr) && listArr.length > 0, `${c.label}: expected non-empty list, got ${pr.body}`);
      }
    }
  }

  // Explicit error statuses and words (400 / 404 / 500 / 400 + invalid changed): the reference's where it reads the
  // ask (`byReference`), else fixed (what the wire refuses before any read, and a `changed` of a list it does not page).
  const errCases: Array<{ label: string; ask: Record<string, unknown>; expectedStatus: number; expectedError: string; byReference: boolean }> = [
    {
      label: "Refused 400 (entries bad paging)",
      ask: { id: 201, op: "entries", args: { thread: String(fx.threadId), params: { after: "nope" }, viewer: fx.viewer } },
      expectedStatus: 400,
      expectedError: "after must be an integer",
      byReference: true,
    },
    {
      label: "Refused 404 (session missing)",
      ask: { id: 202, op: "session", args: { key: "no-such-session", viewer: fx.viewer } },
      expectedStatus: 404,
      expectedError: "unknown session no-such-session",
      byReference: true,
    },
    {
      label: "500 unknown op",
      ask: { id: 203, op: "noSuchOp", args: {} },
      expectedStatus: 500,
      expectedError: "no read noSuchOp",
      byReference: true,
    },
    {
      label: "400 missing op",
      ask: { id: 204, args: {} },
      expectedStatus: 400,
      expectedError: "no op",
      byReference: false,
    },
    {
      label: "changed(invalid op) 500",
      ask: { id: 205, op: "changed", args: { op: "threadList", args: {}, held: {} } },
      expectedStatus: 500,
      expectedError: "no read threadList",
      byReference: false,
    },
    {
      label: "changed(non-string op) 500",
      ask: { id: 206, op: "changed", args: { op: 123, args: {}, held: {} } },
      expectedStatus: 500,
      expectedError: "ops[a.op] is not a function",
      byReference: true,
    },
  ];
  for (const ec of errCases) {
    const [mr, pr] = await Promise.all([ref.ask({ ...baseAsk, ...ec.ask }), pion.ask({ ...baseAsk, ...ec.ask })]);
    assert.equal(pr.head.status, ec.expectedStatus, `${ec.label}: Pion status mismatch`);
    assert.equal(pr.head.error, ec.expectedError, `${ec.label}: Pion error words`);
    assert.equal(pr.body, null, `${ec.label}: unexpected body on error`);
    if (ec.byReference) {
      assert.equal(mr.head.status, ec.expectedStatus, `${ec.label}: reference status mismatch`);
      assert.equal(pr.head.error, mr.head.error, `${ec.label}: error message mismatch`);
    }
  }

  // Raw frame headers for numeric IDs (0.00001, 100000000000000000000, 1e-7) and a U+2028/U+2029 string id: each
  // id said back as JSON says it, `bytes` last, the body the reference's.
  const threadListBody = (await ref.ask({ ...baseAsk, id: 298, op: "threadList", args: {} })).body!;
  for (const rawId of ["0.00001", "100000000000000000000", "1e-7", '"id-\\u2028-\\u2029-end"']) {
    const rawAsk = `{"id":${rawId},"op":"threadList","args":{}}`;
    const pRes = await pion.askRaw(rawAsk);
    assert.equal(pRes.headRaw, `{"id":${rawId},"bytes":${Buffer.byteLength(pRes.body!)}}`, `raw header for id=${rawId}: the id as asked`);
    assert.deepEqual(JSON.parse(pRes.body!), JSON.parse(threadListBody), `raw body for id=${rawId}`);
    assert.equal(Object.keys(pRes.head).at(-1), "bytes", `bytes must be last for id=${rawId}`);
    assert.ok(!pRes.headRaw.includes("\u2028") && !pRes.headRaw.includes("\u2029"));
  }

  // Lone surrogate escape in incoming ask line MUST be rejected with 400.
  const loneAsk = '{"id":299,"op":"threadList","x":"\\ud800"}';
  const pLone = await pion.askRaw(loneAsk);
  assert.equal(pLone.head.status, 400);
  assert.equal(pLone.head.id, null);
  assert.equal(pLone.body, null);

  // Positive `catalog` persistence across an error:
  // 1) Read default usage cost (without custom catalog).
  const usageArgs = { from: now - 86400000, to: now, tz: 0, viewer: fx.viewer };
  const [mDefaultUsage, pDefaultUsage] = await Promise.all([
    ref.ask({ ...baseAsk, id: 300, op: "usage", args: usageArgs }),
    pion.ask({ ...baseAsk, id: 300, op: "usage", args: usageArgs }),
  ]);
  const defaultCost = (JSON.parse(pDefaultUsage.body!) as { rows?: Array<{ cost?: number }> }).rows?.[0]?.cost;
  assert.equal(
    defaultCost,
    (JSON.parse(mDefaultUsage.body!) as { rows?: Array<{ cost?: number }> }).rows?.[0]?.cost,
    "default usage cost mismatch",
  );
  assert.equal(typeof defaultCost, "number");

  // 2) Send a custom price table on an ERRORING op (404 session).
  const customCatalog = { "claude-opus-4-6": { cost: { input: 123, output: 456, cacheRead: 10 } } };
  const [mErrCat, pErrCat] = await Promise.all([
    ref.ask({
      ...baseAsk,
      id: 301,
      op: "session",
      args: { key: "missing-for-catalog", viewer: fx.viewer },
      catalog: customCatalog,
    }),
    pion.ask({
      ...baseAsk,
      id: 301,
      op: "session",
      args: { key: "missing-for-catalog", viewer: fx.viewer },
      catalog: customCatalog,
    }),
  ]);
  assert.equal(mErrCat.head.status, 404);
  assert.equal(pErrCat.head.status, 404);

  // 3) Follow-up `usage` WITHOUT catalog field: cost MUST reflect customCatalog (123 + 456 = 579 != defaultCost).
  const [mCustomUsage, pCustomUsage] = await Promise.all([
    ref.ask({ ...baseAsk, id: 302, op: "usage", args: usageArgs }),
    pion.ask({ ...baseAsk, id: 302, op: "usage", args: usageArgs }),
  ]);
  const pCustomCost = (JSON.parse(pCustomUsage.body!) as { rows?: Array<{ cost?: number }> }).rows?.[0]?.cost;
  const mCustomCost = (JSON.parse(mCustomUsage.body!) as { rows?: Array<{ cost?: number }> }).rows?.[0]?.cost;
  assert.equal(pCustomCost, mCustomCost, "custom catalog usage cost mismatch");
  assert.equal(pCustomCost, 579, `expected custom catalog cost 579 (1M*123 + 1M*456)/1e6, got ${pCustomCost}`);
  assert.notEqual(pCustomCost, defaultCost, "custom catalog must differ from default price table");

  // Positive `TranscriptCache` reuse via `timeline` (NOT tailRead) across initial, append, truncate, and .zst compression
  const tlArgs = { key: fx.sessionKey, from: "0", to: "100", viewer: fx.viewer };
  const [mInitTl, pInitTl] = await Promise.all([
    ref.ask({ ...baseAsk, id: 400, op: "timeline", args: tlArgs }),
    pion.ask({ ...baseAsk, id: 400, op: "timeline", args: tlArgs }),
  ]);
  const pInitEntries = (JSON.parse(pInitTl.body!) as { entries: Array<{ text?: string }> }).entries;
  assert.deepEqual(JSON.parse(pInitTl.body!), JSON.parse(mInitTl.body!), "initial timeline parity");
  assert.ok(pInitEntries.some((e) => e.text === "hello person"), "initial timeline must contain 'hello person'");

  const at2 = "2026-11-25T00:01:00.000Z";
  const extraLine =
    JSON.stringify({
      type: "assistant",
      timestamp: at2,
      message: { id: "m2", content: [{ type: "text", text: "appended turn" }] },
    }) + "\n";
  appendFileSync(join(refDir, fx.transcriptRel), extraLine);
  appendFileSync(join(pionDir, fx.transcriptRel), extraLine);
  const [mAppTl, pAppTl] = await Promise.all([
    ref.ask({ ...baseAsk, id: 401, op: "timeline", args: tlArgs }),
    pion.ask({ ...baseAsk, id: 401, op: "timeline", args: tlArgs }),
  ]);
  assert.deepEqual(JSON.parse(pAppTl.body!), JSON.parse(mAppTl.body!), "timeline parity after append");
  assert.ok(
    (JSON.parse(pAppTl.body!) as { entries: Array<{ text?: string }> }).entries.some((e) => e.text === "appended turn"),
    "timeline after append must include 'appended turn'",
  );

  // Truncate/rewrite shorter
  const shortLine =
    JSON.stringify({ type: "user", timestamp: at2, message: { role: "user", content: "rewritten shorter" } }) + "\n";
  writeFileSync(join(refDir, fx.transcriptRel), shortLine);
  writeFileSync(join(pionDir, fx.transcriptRel), shortLine);
  const [mTruncTl, pTruncTl] = await Promise.all([
    ref.ask({ ...baseAsk, id: 402, op: "timeline", args: tlArgs }),
    pion.ask({ ...baseAsk, id: 402, op: "timeline", args: tlArgs }),
  ]);
  assert.deepEqual(JSON.parse(pTruncTl.body!), JSON.parse(mTruncTl.body!), "timeline parity after truncate");
  assert.ok(
    (JSON.parse(pTruncTl.body!) as { entries: Array<{ text?: string }> }).entries.some((e) => e.text === "rewritten shorter"),
    "timeline after truncate must include 'rewritten shorter'",
  );

  // Replace .jsonl with .jsonl.zst compressed transcript and verify via `timeline`
  const zstLine =
    JSON.stringify({ type: "user", timestamp: at2, message: { role: "user", content: "compressed zst turn" } }) + "\n";
  const zstBytes = zstdCompressSync(Buffer.from(zstLine, "utf8"));
  for (const dir of [refDir, pionDir]) {
    unlinkSync(join(dir, fx.transcriptRel));
    writeFileSync(join(dir, fx.transcriptRel) + ".zst", zstBytes);
  }
  const [mZstTl, pZstTl] = await Promise.all([
    ref.ask({ ...baseAsk, id: 403, op: "timeline", args: tlArgs }),
    pion.ask({ ...baseAsk, id: 403, op: "timeline", args: tlArgs }),
  ]);
  assert.deepEqual(JSON.parse(pZstTl.body!), JSON.parse(mZstTl.body!), "timeline parity after zst rewrite");
  assert.ok(
    (JSON.parse(pZstTl.body!) as { entries: Array<{ text?: string }> }).entries.some((e) => e.text === "compressed zst turn"),
    "timeline after zst rewrite must include 'compressed zst turn'",
  );
});

test("positive prepareWorkspaceUpJobs and prepareUpJobs emission, reset on next read, and non-leak on error", async (t) => {
  const pionBin = resolvePion(t);
  if (!pionBin) return;

  const root = mkdtempSync(join(tmpdir(), "w7f-signals-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fx = buildStationFixture(root);
  const refDir = join(root, "ref");
  const pionDir = join(root, "pion");
  cpSync(fx.dataDir, refDir, { recursive: true, preserveTimestamps: true });
  cpSync(fx.dataDir, pionDir, { recursive: true, preserveTimestamps: true });

  for (const dir of [refDir, pionDir]) {
    const db = new DatabaseSync(join(dir, "stillfail.db"));
    // 1) Set workspace_up_meta ready=0 -> openJobs MUST emit prepareWorkspaceUpJobs: true
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_up_meta(
        id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, phase INTEGER NOT NULL,
        last_port, last_rowid INTEGER, running_end INTEGER, guard_end INTEGER, guard_last INTEGER,
        port_batches INTEGER NOT NULL, ready INTEGER NOT NULL
      ) WITHOUT ROWID;
      DELETE FROM workspace_up_meta;
      INSERT INTO workspace_up_meta VALUES (1, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 0);
    `);
    // 2) Add 51 jobs for fx.sessionKey with session_up_job_meta unready -> session(jobs="now") MUST emit prepareUpJobs: fx.sessionKey
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_up_job_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, fresh INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS session_up_job_scopes (session TEXT PRIMARY KEY, ready INTEGER NOT NULL DEFAULT 0);
      DELETE FROM session_up_job_meta;
      INSERT INTO session_up_job_meta (id, version, fresh) VALUES (1, 1, 0);
      DELETE FROM session_up_job_scopes;
    `);
    const insJob = db.prepare(
      `INSERT INTO jobs (id, session_key, name, command, cwd, token, state, exit_code, started_at, ended_at, log, watch)
       VALUES (?, ?, ?, 'echo ok', ?, ?, 'exited', 0, ?, ?, ?, 0)`,
    );
    const logPath = join(dir, "jobs", "job-1.log");
    for (let i = 0; i < 51; i++) {
      insJob.run(`bulk-job-${i}`, fx.sessionKey, `j${i}`, dir, `btok-${i}`, 1795580000000 + i, 1795580000500 + i, logPath);
    }
    db.close();
  }

  const ref = new ReferenceClient(refDir);
  const pion = new RawDataClient(pionBin, pionDir);
  t.after(async () => {
    await Promise.all([ref.close(), pion.close()]);
  });
  await Promise.all([ref.ready(), pion.ready()]);

  const base = { lang: "en", now: 1795580000000, names: [], processes: [], clientKeys: [] };

  // A. openJobs -> prepareWorkspaceUpJobs === true, as the reference
  const [mOpen, pOpen] = await Promise.all([
    ref.ask({ ...base, id: 1, op: "openJobs", args: { viewer: fx.viewer } }),
    pion.ask({ ...base, id: 1, op: "openJobs", args: { viewer: fx.viewer } }),
  ]);
  assert.equal(mOpen.head.prepareWorkspaceUpJobs, true, "the reference's openJobs emits prepareWorkspaceUpJobs=true");
  assert.equal(pOpen.head.prepareWorkspaceUpJobs, true, "Pion openJobs must emit prepareWorkspaceUpJobs=true");

  // Follow-up ok & error reads MUST NOT retain prepareWorkspaceUpJobs
  const [mAfterOpenOk, pAfterOpenOk] = await Promise.all([
    ref.ask({ ...base, id: 2, op: "threadList", args: {} }),
    pion.ask({ ...base, id: 2, op: "threadList", args: {} }),
  ]);
  assert.equal(mAfterOpenOk.head.prepareWorkspaceUpJobs, undefined);
  assert.equal(pAfterOpenOk.head.prepareWorkspaceUpJobs, undefined);

  const [mAfterOpenErr, pAfterOpenErr] = await Promise.all([
    ref.ask({ ...base, id: 3, op: "session", args: { key: "missing-s", viewer: fx.viewer } }),
    pion.ask({ ...base, id: 3, op: "session", args: { key: "missing-s", viewer: fx.viewer } }),
  ]);
  assert.equal(mAfterOpenErr.head.status, 404);
  assert.equal(pAfterOpenErr.head.status, 404);
  assert.equal(pAfterOpenErr.head.prepareWorkspaceUpJobs, undefined);

  // B. session(jobs="now") with 51 jobs -> prepareUpJobs === fx.sessionKey, as the reference
  const [mSess, pSess] = await Promise.all([
    ref.ask({ ...base, id: 4, op: "session", args: { key: fx.sessionKey, jobs: "now", viewer: fx.viewer } }),
    pion.ask({ ...base, id: 4, op: "session", args: { key: fx.sessionKey, jobs: "now", viewer: fx.viewer } }),
  ]);
  assert.equal(mSess.head.status, undefined, `reference session failed: ${mSess.headRaw}`);
  assert.equal(pSess.head.status, undefined, `Pion session failed: ${pSess.headRaw}`);
  assert.equal(mSess.head.prepareUpJobs, fx.sessionKey, "the reference's session emits prepareUpJobs");
  assert.equal(pSess.head.prepareUpJobs, fx.sessionKey, "Pion session must emit prepareUpJobs");

  // Follow-up ok & error reads MUST NOT retain prepareUpJobs
  const [mAfterSessOk, pAfterSessOk] = await Promise.all([
    ref.ask({ ...base, id: 5, op: "threadList", args: {} }),
    pion.ask({ ...base, id: 5, op: "threadList", args: {} }),
  ]);
  assert.equal(mAfterSessOk.head.prepareUpJobs, undefined);
  assert.equal(pAfterSessOk.head.prepareUpJobs, undefined);

  const [mAfterSessErr, pAfterSessErr] = await Promise.all([
    ref.ask({ ...base, id: 6, op: "session", args: { key: "missing-s2", viewer: fx.viewer } }),
    pion.ask({ ...base, id: 6, op: "session", args: { key: "missing-s2", viewer: fx.viewer } }),
  ]);
  assert.equal(mAfterSessErr.head.status, 404);
  assert.equal(pAfterSessErr.head.status, 404);
  assert.equal(pAfterSessErr.head.prepareUpJobs, undefined);
});

test("wire checkpoint(hard) busy=1 contention, post-unlock PASSIVE completion, and external commit visibility", async (t) => {
  const pionBin = resolvePion(t);
  if (!pionBin) return;

  const root = mkdtempSync(join(tmpdir(), "w7f-contention-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fx = buildStationFixture(root);
  const pionDir = join(root, "pion");
  cpSync(fx.dataDir, pionDir, { recursive: true, preserveTimestamps: true });
  const dbPath = join(pionDir, "stillfail.db");

  const pion = new RawDataClient(pionBin, pionDir);
  t.after(() => pion.close());
  await pion.ready();

  // Fill WAL pages from an external writer
  const writer = new DatabaseSync(dbPath);
  t.after(() => writer.close());
  writer.exec("CREATE TABLE IF NOT EXISTS filler (v TEXT)");
  const ins = writer.prepare("INSERT INTO filler (v) VALUES (?)");
  for (let i = 0; i < 400; i++) ins.run("w".repeat(4000));

  // Hold a read snapshot on a third connection so hard checkpoint cannot truncate -> busy === 1
  const holder = new DatabaseSync(dbPath, { readOnly: true });
  holder.exec("BEGIN");
  holder.prepare("SELECT COUNT(*) FROM filler").get();

  // Write more rows while holder holds snapshot, then run hard checkpoint
  for (let i = 0; i < 20; i++) ins.run("z".repeat(4000));

  const hardWhileHeld = await pion.ask({ id: 1, op: "checkpoint", args: { hard: true } });
  assert.equal(hardWhileHeld.head.status, undefined);
  const hardRow = JSON.parse(hardWhileHeld.body!) as { busy: number; log: number; checkpointed: number };
  assert.equal(hardRow.busy, 1, `expected hard checkpoint busy=1 while snapshot held, got ${hardWhileHeld.body}`);
  assert.ok(hardRow.checkpointed < hardRow.log, `expected partial checkpoint while held: ${hardWhileHeld.body}`);

  // Release holder and run passive checkpoint -> completes all frames
  // (PRAGMA busy_timeout === 0 restoration on ok/err paths & same-snapshot isolation are verified in native reader_data::run_selftest)
  holder.exec("COMMIT");
  holder.close();

  const passiveAfter = await pion.ask({ id: 2, op: "checkpoint", args: {} });
  assert.equal(passiveAfter.head.status, undefined);
  const passiveRow = JSON.parse(passiveAfter.body!) as { busy: number; log: number; checkpointed: number };
  assert.equal(passiveRow.busy, 0);
  assert.equal(passiveRow.checkpointed, passiveRow.log);

  // Verify subsequent read snapshot sees an external writer's committed row
  const beforeCount = (JSON.parse((await pion.ask({ id: 3, op: "threadList", args: {} })).body!) as unknown[]).length;
  writer
    .prepare(
      `INSERT INTO threads (surface, channel, thread_ts, title, created_by, created_at)
       VALUES ('chat', 'CHAT', '1795580099.000001', 'Concurrent', 'alice@example.com', 1795580099000)`,
    )
    .run();
  const afterCount = (JSON.parse((await pion.ask({ id: 4, op: "threadList", args: {} })).body!) as unknown[]).length;
  assert.equal(afterCount, beforeCount + 1, "subsequent read snapshot must see committed concurrent write");
});

test("Readers pool and OwnReader on the real program: LiveProgram.binary, an explicit override's own process, and OwnReader starting anew once idle", async (t) => {
  const pionBin = resolvePion(t);
  if (!pionBin) return;

  const root = mkdtempSync(join(tmpdir(), "w7f-pool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fx = buildStationFixture(root);
  resetReaderSelectionStateForTest();
  t.after(() => resetReaderSelectionStateForTest());

  // 1. The pool starts the station's reader -> LiveProgram.binary is it
  const readers = new Readers(fx.dataDir, 1);
  const r1 = JSON.parse(await readers.read("threadList", {}, "en"));
  assert.ok(Array.isArray(r1) && r1.length > 0);
  const live1 = MbProcess.live().filter((p) => p.args.includes(fx.dataDir));
  assert.ok(live1.length >= 1, "expected at least one live data reader");
  assert.equal(realpathSync(live1[0]!.binary), pionBin, "the data reader runs the station's program");
  const prevPids = new Set(live1.map((p) => p.pid));
  readers.close();

  // 2. An explicit mbReader starts a process of its own, reading the same
  const wrapped = join(root, "explicit-pion.sh");
  writeFileSync(wrapped, `#!/bin/sh\nexec '${pionBin.replace(/'/g, "'\\''")}' "$@"\n`, "utf8");
  chmodSync(wrapped, 0o755);
  const explicit = Object.assign(new Readers(fx.dataDir, 1), { mbReader: wrapped });
  t.after(() => explicit.close());
  const r2 = JSON.parse(await explicit.read("threadList", {}, "en"));
  assert.deepEqual(r2, r1);
  const live2 = MbProcess.live().filter((p) => p.args.includes(fx.dataDir) && p.binary === wrapped && !prevPids.has(p.pid));
  assert.ok(live2.length >= 1, "the explicit mbReader spawns a fresh process of its binary");
  explicit.close();

  // 3. OwnReader (standalone tailRead) lets its process go once nothing is asked, and starts anew for the next
  //    (verified via a thin exec-logging wrapper around the real binary)
  const spawnLog = join(root, "own-reader-spawns.log");
  const q = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
  const wrapPion = join(root, "wrap-pion.sh");
  writeFileSync(wrapPion, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${q(spawnLog)}\nexec ${q(pionBin)} "$@"\n`, "utf8");
  chmodSync(wrapPion, 0o755);
  const prevPionEnv = process.env.STILLFAIL_PION_READER;
  process.env.STILLFAIL_PION_READER = wrapPion;
  resetReaderSelectionStateForTest();
  try {
    const own = new OwnReader();
    t.after(() => own.close());
    const first = await own.tailRead("claude", { path: fx.transcriptPath });
    assert.ok(Array.isArray(first.entries) && first.entries.length >= 2);
    const again = await own.tailRead("claude", { path: fx.transcriptPath });
    assert.deepEqual(again, first);
    await own.close();
    const lines = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 2, `expected exactly 2 OwnReader spawns, got: ${JSON.stringify(lines)}`);
    for (const line of lines) assert.ok(line.startsWith("--data "), `an OwnReader spawn is a data reader: ${line}`);
  } finally {
    if (prevPionEnv === undefined) delete process.env.STILLFAIL_PION_READER;
    else process.env.STILLFAIL_PION_READER = prevPionEnv;
    resetReaderSelectionStateForTest();
  }
});
