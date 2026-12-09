// Exercise the real MCP writer and admin card-choice route against the same turn.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "station-host-cards-"));
  await mkdir(join(root, "run"));
  await mkdir(join(root, "mesh"));
  await writeFile(join(root, "mesh/cloud.json"), JSON.stringify({
    origin: "https://cloud.example", workspace: "workspace", station: "station",
  }));
  await writeFile(join(root, "config.json"), JSON.stringify({
    profiles: [{ id: "local", runtime: "claude", home: join(root, "account") }],
  }));
  const changes = watch(join(root, "run"), { signal: AbortSignal.timeout(5000) });
  let next = changes.next();
  const child = spawn(process.argv[2], ["run", "--data", root, "--app", root], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_JOB_CGROUP: "0" }, stdio: "inherit",
  });
  const ended = once(child, "exit");
  let db;
  t.after(async () => {
    db?.close();
    child.kill("SIGTERM");
    try { assert.deepEqual(await ended, [0, null]); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  let port;
  try {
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
  const chat = await request("/admin-api/sessions", "POST", { title: "Fixture", profile: "local", runtime: "claude" });
  db = new DatabaseSync(join(root, "stillfail.db"), { timeout: 5000 });
  const thread = chat.thread.id;
  const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(chat.key);
  const { address } = db.prepare("SELECT channel||'/'||thread_ts AS address FROM threads WHERE id=?").get(thread);
  db.prepare("INSERT INTO turns(id,session_key,thread,kind,started_at) VALUES('test',?,?,'message',?)")
    .run(chat.key, thread, Date.now());
  async function call(name, args) {
    return (await request("/mcp", "POST", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    }, token)).result;
  }
  async function post(args) {
    const result = await call("chat_post", { to: address, ...args });
    assert.ok(!result.isError, JSON.stringify(result.content));
  }
  const turn = () => db.prepare("SELECT declared,need,wait_for,wait_seconds,wait_watch,about_thread,about_n,about_ts FROM turns WHERE id='test'").get();
  return { db, thread, request, post, call, turn };
}

test("a close option finalizes the ended turn which posted the card", async t => {
  const { db, thread, request, post, turn } = await fixture(t);
  await post({ text: "Deploy?", kind: "need_human", need: "decision",
    card: { type: "options", options: [{ label: "Close", action: "close" }] } });
  const entry = db.prepare("SELECT n,ts FROM entries WHERE thread=? AND text=?").get(thread, "Deploy?");
  db.prepare("UPDATE turns SET ended_at=? WHERE id='test'").run(Date.now());
  await request(`/admin-api/threads/${thread}/closed-card`, "PUT", { n: entry.n, option: "Close" });
  const row = turn();
  assert.equal(row.declared, "final");
  assert.deepEqual([row.about_thread, row.about_n, row.about_ts], [thread, entry.n, entry.ts]);
});

test("a progress post preserves the active turn's declaration and message reference", async t => {
  const { db, thread, post, call, turn } = await fixture(t);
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
