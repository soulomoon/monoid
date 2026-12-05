// Black-box MCP HTTP test: `phone_send` accepts only public `{"path": "..."}`,
// resolves `owner` from the verified session's active SQLite grant in `(session, ws)`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const bin = process.argv[2];
assert.ok(bin, "pass the host binary path");

const root = await mkdtemp(join(tmpdir(), "station-host-mcp-phone-send-"));
await mkdir(join(root, "run"));
await mkdir(join(root, "mesh"));
await writeFile(join(root, "mesh/cloud.json"), JSON.stringify({
  origin: "https://cloud.example", workspace: "ws-mcp", station: "station",
}));
await writeFile(join(root, "config.json"), JSON.stringify({
  profiles: [{ id: "local", runtime: "claude", home: join(root, "account") }],
}));

const changes = watch(join(root, "run"), { signal: AbortSignal.timeout(5000) });
let next = changes.next();
const child = spawn(bin, ["run", "--data", root, "--app", root], {
  env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1" }, stdio: "inherit",
});
const ended = once(child, "exit");

let db;
try {
  let port;
  try {
    for (;;) {
      await next;
      try {
        port = JSON.parse(await readFile(join(root, "run/mcp.json"), "utf8")).port;
        break;
      } catch (e) { if (e.code !== "ENOENT") throw e; }
      next = changes.next();
    }
  } finally { await changes.return(); }
  assert.ok(port > 0, "mcp.json port written");

  const opened = await fetch(`http://127.0.0.1:${port}/admin-api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "phone_send test", profile: "local", runtime: "claude" }),
  });
  assert.equal(opened.status, 200);
  const { key: session } = await opened.json();

  db = new DatabaseSync(join(root, "stillfail.db"), { timeout: 5000 });
  const row = db.prepare("SELECT token, workspace FROM sessions WHERE key=?").get(session);
  assert.ok(row?.token && row?.workspace);
  await writeFile(join(row.workspace, "payload.bin"), "hello-from-mcp");

  const mcpCall = async (args) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${row.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "phone_send", arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    return await res.json();
  };

  // 1. Missing `path` fails immediately
  const rEmpty = await mcpCall({});
  assert.equal(rEmpty.result.isError, true);
  assert.match(rEmpty.result.content[0].text, /path is required/);

  // 2. Public `{"path": "payload.bin"}` without grant fails closed with grant error (never asks for `owner`)
  const rNoGrant = await mcpCall({ path: "payload.bin" });
  assert.equal(rNoGrant.result.isError, true);
  assert.match(rNoGrant.result.content[0].text, /no phone grant/i);

  // 3. Seed active phone grant for `(session, ws-mcp)` owned by `lin@example.com`, call with ONLY `{"path": "payload.bin"}`
  const nowMs = Date.now();
  const grantBody = JSON.stringify({
    id: "adb_mcp_1",
    session,
    chat: session,
    owner: "lin@example.com",
    reason: "test",
    at: nowMs,
    status: "granted",
    grantScope: "hour",
    exp: Math.floor(nowMs / 1000) + 3600,
    lastUsedAt: nowMs,
  });
  db.prepare("INSERT INTO adb_requests (id, session, owner, status, body) VALUES (?, ?, ?, 'granted', ?)")
    .run("adb_mcp_1", session, "lin@example.com", grantBody);

  const rGranted = await mcpCall({ path: "payload.bin" });
  assert.equal(rGranted.result.isError, true);
  // Proves MCP resolved authoritative owner `lin@example.com` from SQLite grant using ONLY `{"path": "payload.bin"}`
  assert.match(rGranted.result.content[0].text, /lin@example\.com's phone is not online in workspace/);
  console.log("PASS: mcp_phone_send public {path} resolves owner from (session, ws) grant");
} finally {
  db?.close();
  child.kill("SIGTERM");
  await ended;
  await rm(root, { recursive: true, force: true });
}
