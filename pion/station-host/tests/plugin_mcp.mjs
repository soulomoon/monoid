// A workspace plugin's agent tools through the host's real `/mcp`, with no network: the `tool_linear_demo` module
// installed in an open workspace is listed to a chat and called directly and through `station_tool` (its schema asked
// too); a host-isolated (`mcp_only`) chat, and a connect's chat whose row is not written yet, see and call none of it;
// and once the station is out of the workspace nothing is listed and a call is refused as its outward tools are.
// `node pion/station-host/tests/plugin_mcp.mjs <host binary>` from the repository's root.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const binary = process.argv[2];
assert.ok(binary, "pass the host binary path");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const root = mkdtempSync(join(tmpdir(), "station-host-plugin-mcp-"));
const WS = "w1";
const cloud = (o) =>
  writeFileSync(join(root, "mesh/cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "a".repeat(64), workspace: WS, workspace_name: "T", name: "here", relay_urls: [], peers: [], revocations: [], ...o }));
for (const d of ["run", "mesh"]) mkdirSync(join(root, d));
cloud({});
writeFileSync(join(root, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: join(root, "account") }] }));

// (installed as an open workspace keeps it: unsigned, every grant the manifest asks)
const wasm = readFileSync("pion/station-host/host_plugins/testdata/tool_linear_demo.wasm");
const manifest = readFileSync("pion/plugin_sdk/examples/tool_linear_demo/manifest.json", "utf8");
const m = JSON.parse(manifest);
const caps = JSON.stringify([
  { key: "tool", params: ["linear_get_issue"] },
  { key: "tool", params: ["linear_comment"] },
  { key: "net.http", params: ["https://api.linear.app/v1/*"] },
  { key: "secret.inject", params: ["api_token", "Tracker API key", "api.linear.app"] },
]);
const dir = join(root, "workspaces", WS, "plugins");
mkdirSync(join(dir, "blobs"), { recursive: true });
writeFileSync(join(dir, "blobs", sha(wasm) + ".wasm"), wasm);
const entry = {
  id: m.id, version: m.version, enabled: true, manifest_json: manifest, manifest_sha256: sha(manifest), wasm_sha256: sha(wasm), wasm_size: wasm.length,
  tier: "Tier2Networked", granted_caps: caps, installed_by: "sub_lin", installed_epoch: 1, approval_sig: null,
};
writeFileSync(join(dir, "registry.json"), JSON.stringify({ schema: 1, workspace: WS, epoch: 1, entries: [entry], head_sig: null }));

const child = spawn(binary, ["run", "--data", root, "--app", root], { env: { ...process.env, HOME: root, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_JOB_CGROUP: "0" }, stdio: ["ignore", "ignore", "pipe"] });
let err = "";
child.stderr.on("data", (d) => (err += d));
const ended = once(child, "exit");
let db;
try {
  for (let i = 0; i < 400 && !existsSync(join(root, "run/mcp.json")); i++) await new Promise((r) => setTimeout(r, 50));
  const port = JSON.parse(readFileSync(join(root, "run/mcp.json"), "utf8")).port;
  const made = await fetch(`http://127.0.0.1:${port}/admin-api/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "t", profile: "local", runtime: "claude" }) });
  const { key } = await made.json();
  db = new DatabaseSync(join(root, "stillfail.db"), { timeout: 5000 });
  const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(key);
  const rpc = async (tok, method, params) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return r.json();
  };
  const text = (j) => (j.result?.content ?? []).map((c) => c.text).join("") || JSON.stringify(j.error ?? j.result);
  const p = "p_" + sha(m.id).slice(0, 8) + "_";
  const ours = (j) => j.result.tools.map((t) => t.name).filter((n) => n.startsWith("p_"));

  assert.deepEqual(ours(await rpc(token, "tools/list", {})).sort(), [p + "linear_comment", p + "linear_get_issue"]);
  // (the module itself answers: its own argument check)
  const direct = await rpc(token, "tools/call", { name: p + "linear_get_issue", arguments: { id: "nope" } });
  assert.ok(direct.result.isError && text(direct).includes("bad_args"), text(direct));
  const indirect = await rpc(token, "tools/call", { name: "station_tool", arguments: { name: p + "linear_get_issue", arguments: { id: "nope" } } });
  assert.ok(indirect.result.isError && text(indirect).includes("bad_args"), text(indirect));
  const schema = await rpc(token, "tools/call", { name: "station_tool", arguments: { name: p + "linear_comment" } });
  assert.ok(!schema.result.isError && text(schema).includes("inputSchema") && text(schema).includes("body"), text(schema));
  const unknown = await rpc(token, "tools/call", { name: p + "nope", arguments: {} });
  assert.ok(text(unknown).includes("unknown tool"), text(unknown));

  // A host-isolated chat, and a connect's chat with no row yet: none of it; with its row, all of it.
  const copy = (k, t) => {
    db.exec("DROP TABLE IF EXISTS temp.copy");
    db.exec("CREATE TEMP TABLE copy AS SELECT * FROM sessions WHERE key='" + key + "'");
    db.exec("UPDATE copy SET key='" + k + "', token='" + t + "'");
    db.exec("INSERT INTO sessions SELECT * FROM copy");
  };
  copy("channel:t1", "tok-isolated");
  copy("channel:c:conn1:t1", "tok-connect");
  db.exec("CREATE TABLE IF NOT EXISTS cloud_channel_sessions (chat_key TEXT PRIMARY KEY, thread_key TEXT NOT NULL DEFAULT '', outbound_mode TEXT NOT NULL, context_rev INTEGER NOT NULL DEFAULT 0, system_instructions TEXT NOT NULL DEFAULT '', session_mcp_json TEXT NOT NULL DEFAULT '{}', meta_json TEXT NOT NULL DEFAULT '{}', transport TEXT NOT NULL DEFAULT 'station', connect_id TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)");
  db.exec("INSERT INTO cloud_channel_sessions (chat_key, outbound_mode, updated_at) VALUES ('channel:t1', 'mcp_only', 0)");
  assert.deepEqual(ours(await rpc("tok-isolated", "tools/list", {})), []);
  const isolated = await rpc("tok-isolated", "tools/call", { name: p + "linear_get_issue", arguments: { id: "nope" } });
  assert.ok(!text(isolated).includes("bad_args"), "the module never ran: " + text(isolated));
  assert.deepEqual(ours(await rpc("tok-connect", "tools/list", {})), []);
  for (const [name, args] of [[p + "linear_get_issue", { id: "nope" }], ["station_tool", { name: p + "linear_get_issue", arguments: { id: "nope" } }], ["station_tool", { name: p + "linear_comment" }]]) {
    const r = text(await rpc("tok-connect", "tools/call", { name, arguments: args }));
    assert.ok(!r.includes("bad_args") && !r.includes("inputSchema"), "a connect's chat with no row: " + r);
  }
  db.exec("INSERT INTO cloud_channel_sessions (chat_key, outbound_mode, updated_at) VALUES ('channel:c:conn1:t1', 'channel_outbound', 0)");
  assert.equal(ours(await rpc("tok-connect", "tools/list", {})).length, 2);
  assert.ok(text(await rpc("tok-connect", "tools/call", { name: p + "linear_get_issue", arguments: { id: "nope" } })).includes("bad_args"));

  // Out of the workspace: nothing listed, a call refused before anything runs.
  cloud({ removed_at: Math.floor(Date.now() / 1000) });
  const out = await rpc(token, "tools/call", { name: p + "linear_get_issue", arguments: { id: "nope" } });
  assert.ok(out.result.isError && text(out).startsWith("Refused: this station is not in a still.fail workspace"), text(out));
  assert.deepEqual(ours(await rpc(token, "tools/list", {})), []);
  console.log("plugin_mcp: ok");
} catch (e) {
  console.error(err.slice(-4000));
  throw e;
} finally {
  db?.close();
  child.kill("SIGTERM");
  await ended;
  rmSync(root, { recursive: true, force: true });
}
