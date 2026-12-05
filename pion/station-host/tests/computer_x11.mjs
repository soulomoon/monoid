// Drive a real, isolated X11 screen through the deployed Linux screen helper and MCP.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const [binary, screenHelper] = process.argv.slice(2);
assert.ok(binary && screenHelper, "pass the compiled station and native Linux screen helper");
const root = await mkdtemp(join(tmpdir(), "pion-computer-x11-"));
let x11, x11Exit, station, stationExit;
try {
  x11 = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "640x480x24", "-noreset", "-nolisten", "tcp"], {
    stdio: ["ignore", "ignore", "inherit", "pipe"],
  });
  x11Exit = once(x11, "exit");
  const lines = createInterface({ input: x11.stdio[3] });
  const { value: displayId } = await lines[Symbol.asyncIterator]().next();
  lines.close();
  assert.match(displayId, /^\d+$/);
  const display = ":" + displayId;
  const env = { ...process.env, DISPLAY: display, XDG_SESSION_TYPE: "x11", STILLFAIL_SCREEN_LINUX: screenHelper, STILLFAIL_LOCAL_ADMIN: "1" };
  delete env.WAYLAND_DISPLAY;
  const status = JSON.parse(execFileSync(screenHelper, ["status"], { env, encoding: "utf8" }));
  assert.equal(status.backend, "x11", JSON.stringify(status));
  assert.equal(status.capture, true);

  await mkdir(join(root, "mesh"));
  const run = join(root, "run");
  await mkdir(run);
  await writeFile(join(root, "BUILD"), "1\n");
  await writeFile(join(root, "mesh/cloud.json"), JSON.stringify({ workspace: "test", station: "station" }));
  await writeFile(join(root, "config.json"), JSON.stringify({
    profiles: [{ id: "local", runtime: "claude", home: join(root, "account") }],
  }));

  const changes = watch(run, { signal: AbortSignal.timeout(8000) });
  let next = changes.next();
  station = spawn(binary, ["run", "--data", root, "--app", root], { env, stdio: ["ignore", "ignore", "inherit"] });
  stationExit = once(station, "exit");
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
  const created = await fetch(origin + "/admin-api/sessions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "computer X11 fixture", profile: "local", runtime: "claude" }),
  });
  const createdBody = await created.text();
  assert.equal(created.status, 200, createdBody);
  const db = new DatabaseSync(join(root, "stillfail.db"), { readOnly: true });
  let token;
  try {
    ({ token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(JSON.parse(createdBody).key));
  } finally {
    db.close();
  }
  const call = async args => {
    const response = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computer", arguments: { screen: "desktop", ...args } } }),
      signal: AbortSignal.timeout(20000),
    });
    assert.equal(response.status, 200);
    const rpc = await response.json();
    assert.ok(rpc.result, JSON.stringify(rpc));
    return rpc.result;
  };
  const screenshot = await call({});
  assert.equal(screenshot.isError ?? false, false, JSON.stringify(screenshot.content[0]));
  assert.match(screenshot.content[0].text, /640×480/);
  assert.equal(screenshot.content[1].mimeType, "image/jpeg");
  assert.deepEqual(Buffer.from(screenshot.content[1].data, "base64").subarray(0, 2), Buffer.from([255, 216]));
  const moved = await call({ action: "move", x: 240, y: 160, wait: 5 });
  assert.equal(moved.isError ?? false, false, JSON.stringify(moved.content[0]));
  assert.match(moved.content[0].text, /Moved the pointer/);
  assert.equal(moved.content[1].type, "image");
  const got = execFileSync("xdotool", ["getmouselocation"], { env, encoding: "utf8" });
  assert.match(got, /x:240 y:160/);
  const dragged = await call({ action: "drag", from: [240, 160], to: [320, 300], screenshot: false });
  assert.equal(dragged.isError ?? false, false, JSON.stringify(dragged.content[0]));
  assert.equal(dragged.content.length, 1);
  assert.match(execFileSync("xdotool", ["getmouselocation"], { env, encoding: "utf8" }), /x:320 y:299/);
  const bounds = await call({ action: "click", x: 900, y: 700, screenshot: false });
  assert.equal(bounds.isError, true);
  assert.match(bounds.content[0].text, /outside the screenshot/);
  const key = await call({ action: "key", key: "a", mods: ["ctrl", "shift"], screenshot: false });
  assert.equal(key.isError ?? false, false, JSON.stringify(key.content[0]));
  assert.match(key.content[0].text, /Pressed ctrl\+shift\+a/);
} finally {
  if (station) {
    station.kill("SIGTERM");
    assert.deepEqual(await stationExit, [0, null]);
  }
  if (x11) {
    x11.kill("SIGTERM");
    await x11Exit;
  }
  await rm(root, { recursive: true, force: true });
}
