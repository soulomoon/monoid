// Exercise the MCP permissions tool on a host process and the real Unix socket transport.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [binary] = process.argv.slice(2);
assert.ok(binary, "pass the host binary");
const root = await mkdtemp("/tmp/station-perms-");
const run = join(root, "run");
const helper = join(root, "helper");
const bundle = join(helper, "still.fail Helper.app");
const onMac = process.platform === "darwin";
const helperCalls = [];
const sockets = new Set();
let asking = [];
let capture = false;
let host;
let hostExit;
let helperServer;

try {
  await mkdir(run);
  await mkdir(join(root, "mesh"));
  await writeFile(join(root, "mesh", "cloud.json"), JSON.stringify({ workspace: "test", station: "fixture" }));
  await writeFile(join(root, "BUILD"), "1\n");
  await writeFile(join(root, "config.json"), JSON.stringify({
    language: "en",
    profiles: [{ id: "local", runtime: "claude", home: join(root, "account") }],
  }));

  if (onMac) {
    await mkdir(join(bundle, "Contents"), { recursive: true });
    await writeFile(join(bundle, "Contents", "Info.plist"), "test fixture");
    await writeFile(join(helper, "token"), "test-only-helper-token\n", { mode: 0o600 });
    helperServer = createServer(socket => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.setEncoding("utf8");
      let received = "";
      socket.on("data", chunk => {
        received += chunk;
        const eol = received.indexOf("\n");
        if (eol < 0) return;
        const request = JSON.parse(received.slice(0, eol));
        assert.equal(request.token, "test-only-helper-token");
        helperCalls.push(request);
        let result;
        switch (request.op) {
          case "hello":
            result = { ok: true };
            break;
          case "status":
            result = { capture, control: true, asking: asking.length > 0, asked: asking, files: { documents: "denied" } };
            break;
          case "ui": {
            let data;
            if (request.args[0] === "list-apps") {
              data = { apps: [{ name: "Fixture", presentation: "foreground" }, { name: "Background", presentation: "background" }] };
            } else if (request.args[0] === "snapshot") {
              data = {
                app: "Fixture", snapshot_id: "snap42", window: { id: 7, title: "Test Window" },
                tree: { role: "window", children: [{ role: "button", ref_id: "@snap42:e12", name: "Save", states: ["enabled"] }] },
              };
            } else {
              assert.deepEqual(request.args, ["double-click", "@snap42:e12"]);
              data = {};
            }
            result = { ok: true, status: 0, out: JSON.stringify({ ok: true, data }) };
            break;
          }
          case "permissions.show":
            asking = request.grants;
            result = { ok: true };
            break;
          default:
            throw new Error("unexpected Helper operation " + request.op);
        }
        socket.end(JSON.stringify(result) + "\n");
      });
    });
    helperServer.listen(join(helper, "helper.sock"));
    await once(helperServer, "listening");
  }

  const changes = watch(run, { signal: AbortSignal.timeout(8000) });
  let next = changes.next();
  host = spawn(binary, ["run", "--data", root, "--app", root], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", ...(onMac ? { STILLFAIL_HELPER: bundle } : {}) },
    stdio: ["ignore", "ignore", "inherit"],
  });
  hostExit = once(host, "exit");
  let port;
  try {
    for (;;) {
      await next;
      try {
        ({ port } = JSON.parse(await readFile(join(run, "mcp.json"), "utf8")));
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      next = changes.next();
    }
  } finally {
    await changes.return();
  }
  const origin = "http://127.0.0.1:" + port;
  const opened = await fetch(origin + "/admin-api/sessions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "permissions fixture", profile: "local", runtime: "claude" }),
  });
  const openedBody = await opened.text();
  assert.equal(opened.status, 200, openedBody);
  const db = new DatabaseSync(join(root, "stillfail.db"), { readOnly: true });
  let token;
  try {
    ({ token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(JSON.parse(openedBody).key));
  } finally {
    db.close();
  }
  const call = async (args, name = "permissions") => {
    const result = await fetch(origin + "/mcp", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(result.status, 200);
    return (await result.json()).result;
  };

  if (!onMac) {
    const result = await call({});
    assert.equal(result.content[0].text, "This station is not a Mac with still.fail Helper: there is nothing to grant here.");
  } else {
    const shown = await call({});
    assert.match(shown.content[0].text, /- capture \(Screen Recording\): not granted/);
    assert.match(shown.content[0].text, /- documents \(Documents folder\): refused before/);
    const requested = await call({ request: "capture" });
    assert.match(requested.content[0].text, /window asking for Screen Recording is up/);
    const first = helperCalls.filter(request => request.op === "permissions.show");
    assert.equal(first.length, 1);
    assert.deepEqual(first[0].grants, ["capture"]);
    assert.equal(first[0].words.capture, "Screen Recording");
    assert.match((await call({ request: "capture" })).content[0].text, /window asking for Screen Recording is up/);
    asking = [];
    assert.match((await call({ request: "capture" })).content[0].text, /less than 3 minutes ago/);
    assert.equal(helperCalls.filter(request => request.op === "permissions.show").length, 1);
    capture = true;
    assert.match((await call({ request: "capture" })).content[0].text, /Screen Recording is granted already/);
    const tree = args => call({ screen: "desktop", ...args }, "computer");
    assert.match((await tree({ action: "tree" })).content[0].text, /Apps running .*Fixture$/);
    const snapshot = await tree({ action: "tree", app: "Fixture", window: "7", skeleton: true });
    assert.match(snapshot.content[0].text, /e12 button "Save" \[enabled\]/);
    assert.deepEqual(helperCalls.at(-1).args, ["snapshot", "--compact", "--app", "Fixture", "--window-id", "7", "--skeleton"]);
    assert.equal((await tree({ action: "click", ref: "e12", double: true, tree: false })).content[0].text, "Double-clicked e12.");
    assert.deepEqual(helperCalls.at(-1).args, ["double-click", "@snap42:e12"]);

  }
} finally {
  if (host) {
    host.kill("SIGTERM");
    assert.deepEqual(await hostExit, [0, null]);
  }
  for (const socket of sockets) socket.destroy();
  if (helperServer) await new Promise(resolve => helperServer.close(resolve));
  await rm(root, { recursive: true, force: true });
}
