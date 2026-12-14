// Exercise the real MCP writer and admin card-choice route against the same turn.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";

// Share the host, but give each test its own session and turn.
let root, child, ended, host;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "station-host-cards-"));
  host = await start(root);
});

after(async () => {
  try {
    host?.db.close();
    if (ended) {
      if (child.pid > 0 && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      assert.deepEqual(await ended, [0, null]);
    }
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
});

async function start(root) {
  await mkdir(join(root, "run"));
  await mkdir(join(root, "mesh"));
  await writeFile(join(root, "mesh/cloud.json"), JSON.stringify({ workspace: "workspace", station: "station" }));
  await writeFile(join(root, "config.json"), JSON.stringify({
    profiles: [{ id: "local", runtime: "claude", home: join(root, "account") }],
  }));
  const changes = watch(join(root, "run"), { signal: AbortSignal.timeout(5000) });
  let next = changes.next();
  let port;
  try {
    child = spawn(process.argv[2], ["run", "--data", root, "--app", root], {
      env: {
        ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_JOB_CGROUP: "0", STILLFAIL_TEST_HOST: "1",
        STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      },
      stdio: "inherit",
    });
    await once(child, "spawn");
    ended = once(child, "exit");
    for (;;) {
      await next;
      try {
        port = JSON.parse(await readFile(join(root, "run/mcp.json"))).port;
        break;
      } catch (e) { if (e.code !== "ENOENT") throw e; }
      next = changes.next();
    }
  } finally { await changes.return(); }
  async function request(path, method, body, token) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, signal: AbortSignal.timeout(5000), body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  const db = new DatabaseSync(join(root, "stillfail.db"), { timeout: 5000 });
  return { request, db };
}

async function fixture() {
  const { request, db } = host;
  const chat = await request("/admin-api/sessions", "POST", { title: "Fixture", profile: "local", runtime: "claude" });
  const thread = chat.thread.id;
  const turnId = `test-${thread}`;
  const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(chat.key);
  const { address } = db.prepare("SELECT channel||'/'||thread_ts AS address FROM threads WHERE id=?").get(thread);
  db.prepare("INSERT INTO turns(id,session_key,thread,kind,started_at) VALUES(?,?,?,'message',?)")
    .run(turnId, chat.key, thread, Date.now());
  async function call(name, args) {
    return (await request("/mcp", "POST", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    }, token)).result;
  }
  async function post(args) {
    const result = await call("chat_post", { to: address, ...args });
    assert.ok(!result.isError, JSON.stringify(result.content));
  }
  const turn = () => db.prepare("SELECT declared,need,wait_for,wait_seconds,wait_watch,about_thread,about_n,about_ts FROM turns WHERE id=?").get(turnId);
  return { db, thread, turnId, request, post, call, turn };
}

test("a close option finalizes the ended turn which posted the card", async () => {
  const { db, thread, turnId, request, post, turn } = await fixture();
  await post({ text: "Deploy?", kind: "need_human", need: "decision",
    card: { type: "options", options: [{ label: "Close", action: "close" }] } });
  const entry = db.prepare("SELECT n,ts FROM entries WHERE thread=? AND text=?").get(thread, "Deploy?");
  db.prepare("UPDATE turns SET ended_at=? WHERE id=?").run(Date.now(), turnId);
  await request(`/admin-api/threads/${thread}/closed-card`, "PUT", { n: entry.n, option: "Close" });
  const row = turn();
  assert.equal(row.declared, "final");
  assert.deepEqual([row.about_thread, row.about_n, row.about_ts], [thread, entry.n, entry.ts]);
});

test("a progress post preserves the active turn's declaration and message reference", async () => {
  const { db, thread, post, call, turn } = await fixture();
  await post({ text: "Starting" });
  const entry = db.prepare("SELECT n,ts FROM entries WHERE thread=? AND text='Starting'").get(thread);
  await post({ text: "Processing", kind: "waiting", for: "reply", seconds: 40, about: entry.ts });
  const before = turn();
  await post({ text: "Progress" });
  assert.deepEqual(turn(), before);
  assert.deepEqual([before.declared, before.wait_seconds, before.about_n], ["waiting", 40, entry.n]);
  const invalid = await call("chat_state", { kind: "waiting", for: "job", seconds: 40, watch: true });
  assert.equal(invalid.isError, true);
  assert.deepEqual(turn(), before);
});
