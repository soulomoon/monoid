// Real-binary Pion subprocess contract test for `station/test/conversation-review-fixes.test.ts:296-328`:
// spawns `stillfail-pion --builder session-backfill --db <dbPath>`, sends `{"kind":"conversation-backfill"}\n`,
// verifies the JSON-line `{ done: true }` reply, clean EOF exit 0, and settled SQLite `sessions.conv` rows.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
  const res = spawnSync(process.execPath, [join(REPO, "scripts/native.ts"), "path", "pion-reader", target], {
    cwd: REPO,
    encoding: "utf8",
  });
  if (res.status === 0) {
    const cand = join(res.stdout.trim(), `stillfail-pion${ext}`);
    if (existsSync(cand)) return cand;
  }
  throw new Error(`stillfail-pion binary not found for ${target} (set STILLFAIL_PION_READER or run scripts/native.ts ensure pion-reader:${target})`);
}

function initConvSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE sessions (
      key TEXT PRIMARY KEY,
      connect TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'thread',
      runtime TEXT NOT NULL,
      profile TEXT NOT NULL,
      workspace TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      archived_at INTEGER,
      archived_auto INTEGER NOT NULL DEFAULT 0,
      archived_by TEXT,
      hidden_at INTEGER,
      ws TEXT,
      conv TEXT
    );
    CREATE INDEX sessions_conv_todo ON sessions(key) WHERE scope = 'thread' AND conv IS NULL;
    CREATE INDEX sessions_conv_grouped ON sessions(conv, key) WHERE conv IS NOT NULL AND conv != key;
    CREATE TABLE threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      surface TEXT NOT NULL,
      channel TEXT NOT NULL,
      thread_ts TEXT NOT NULL,
      title TEXT,
      created_by TEXT,
      home TEXT,
      hidden_at INTEGER,
      hidden_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX threads_place ON threads(surface, channel, thread_ts);
    CREATE INDEX threads_at ON threads(channel, thread_ts);
    CREATE TABLE thread_sessions (
      thread INTEGER NOT NULL,
      session TEXT NOT NULL,
      connect TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      left_at INTEGER,
      PRIMARY KEY (thread, session)
    );
    CREATE INDEX thread_sessions_session ON thread_sessions(session);
    CREATE TABLE turns (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      thread INTEGER,
      started_at INTEGER NOT NULL
    );
    CREATE TABLE chat_shares (
      thread INTEGER NOT NULL,
      session TEXT NOT NULL,
      shared_at INTEGER NOT NULL,
      PRIMARY KEY (thread, session)
    );
  `);
}

test("subprocess(conversation-review-fixes): --builder session-backfill settles legacy thread pairs and lone sessions via JSON-line protocol", async () => {
  const binary = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "pion-conv-backfill-"));
  const dbPath = join(dir, "stillfail.db");
  const db = new DatabaseSync(dbPath);
  initConvSchema(db);
  const child = spawn(binary, ["--builder", "session-backfill", "--db", dbPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  try {
    const insSess = db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES(?,?,?,?,?,?,?,?,?)");
    insSess.run("chat:app1", "ember", "all", "claude", "cc", "/w/a", "ta", 100, 100);
    insSess.run("cl:C1:1.1", "cl", "thread", "claude", "cc", "/w/1", "t1", 100, 100);
    insSess.run("cl:C2:2.2", "cl", "thread", "claude", "cc", "/w/2", "t2", 100, 100);
    insSess.run("gpt:C2:2.2", "gpt", "thread", "codex", "cx", "/w/3", "t3", 200, 200);
    const insThread = db.prepare("INSERT INTO threads(surface,channel,thread_ts,created_at) VALUES('slack:T1',?,?,100)");
    const t1 = Number(insThread.run("C1", "1.1").lastInsertRowid);
    const t2 = Number(insThread.run("C2", "2.2").lastInsertRowid);
    const insJoin = db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,?,?)");
    insJoin.run(t1, "cl:C1:1.1", "cl", 100);
    insJoin.run(t2, "cl:C2:2.2", "cl", 100);
    insJoin.run(t2, "gpt:C2:2.2", "gpt", 200);

    const line = await new Promise<string>((resolveLine, rejectLine) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          child.stdout.off("data", onData);
          resolveLine(buf.slice(0, nl));
        }
      };
      child.stdout.on("data", onData);
      child.once("error", rejectLine);
      child.once("exit", (code) => rejectLine(new Error(`builder exited early (${code}): ${stderr}`)));
      child.stdin.write(`${JSON.stringify({ kind: "conversation-backfill" })}\n`);
    });

    const res = JSON.parse(line) as { done?: boolean; error?: string };
    assert.equal(res.error, undefined, `unexpected error: ${line}`);
    assert.equal(res.done, true, `expected done=true: ${line}`);

    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.once("exit", (code) => resolveExit(code));
      child.stdin.end();
    });
    assert.equal(exitCode, 0, `expected clean EOF exit 0, got ${exitCode} (stderr=${stderr})`);

    const todoAfter = db.prepare("SELECT key FROM sessions INDEXED BY sessions_conv_todo WHERE scope = 'thread' AND conv IS NULL").all();
    assert.equal(todoAfter.length, 0);
    assert.equal((db.prepare("SELECT conv FROM sessions WHERE key = 'chat:app1'").get() as { conv: string | null }).conv, null);
    assert.equal((db.prepare("SELECT conv FROM sessions WHERE key = 'cl:C1:1.1'").get() as { conv: string }).conv, "cl:C1:1.1");
    assert.equal((db.prepare("SELECT conv FROM sessions WHERE key = 'gpt:C2:2.2'").get() as { conv: string }).conv, "cl:C2:2.2");
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
