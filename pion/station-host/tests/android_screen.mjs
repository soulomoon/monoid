// Use a disposable emulator on an isolated adb server.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./e2e/member-door.ts";
import { followScreens, FrameReader, h264AnnexB } from "./member_screen.mjs";

const [binary, meshPath, adb, serial] = process.argv.slice(2);
assert.ok(binary && meshPath && adb && serial, "pass station binary, mesh addon, adb binary and emulator serial");
assert.match(serial, /^emulator-\d+$/);
assert.match(process.env.ADB_SERVER_SOCKET ?? "", /^tcp:127\.0\.0\.1:\d+$/, "use an isolated adb server");
assert.match(execFileSync(adb, ["-s", serial, "emu", "avd", "name"], { encoding: "utf8" }), /^stillfail-parity4-/);
// A locked launcher can reject landscape. Start a rotatable activity and put
// the disposable display in a known orientation before opening the view.
for (const command of [
  ["input", "keyevent", "KEYCODE_WAKEUP"],
  ["wm", "dismiss-keyguard"],
  ["am", "start", "-W", "-a", "android.settings.SETTINGS"],
  ["wm", "fixed-to-user-rotation", "enabled"],
  ["wm", "user-rotation", "lock", "0"],
]) {
  execFileSync(adb, ["-s", serial, "shell", ...command], { timeout: 20000 });
}
const addon = createRequire(import.meta.url)(meshPath);
const { WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const data = await mkdtemp(join(tmpdir(), "pion-android-screen-"));
const server = createServer();
const cloud = new WebSocketServer({ server });
const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
const peers = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
const id = execFileSync(binary, ["id", "--data", data], { encoding: "utf8" }).trim();
const state = { type: "state", workspace: "team", workspace_name: "Team", name: "station",
  peers: [{ id: peers.id(), name: "test-peer" }], revocations: [], grant_keys: grantKeys, relay_url: "", relay_urls: [] };
cloud.on("connection", ws => {
  ws.send(JSON.stringify(state));
  ws.on("message", message => { if (String(message) === "ping") ws.send("pong"); });
});

function input(doc) {
  const payload = Buffer.from(JSON.stringify(doc));
  const header = Buffer.alloc(5);
  header[0] = 16;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

async function readPublished(path) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = await readFile(join(data, "run", path), "utf8").then(JSON.parse, () => null);
    if (value?.online || value?.port) return value;
    await delay(40);
  }
  throw new Error("station did not publish " + path);
}

let station;
let exited;
const watchdog = setTimeout(() => {
  station?.kill("SIGTERM");
  for (const socket of cloud.clients) socket.terminate();
}, 90000);
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await mkdir(join(data, "mesh"), { recursive: true });
  await mkdir(join(data, "station"));
  await copyFile(new URL("../../../station/assets/screens/scrcpy-server", import.meta.url), join(data, "station", "scrcpy-server"));
  await writeFile(join(data, "mesh/cloud.json"), JSON.stringify({ ...state, station: id, origin: "http://127.0.0.1:" + server.address().port }));
  await writeFile(join(data, "BUILD"), "42\n");
  await writeFile(join(data, "config.json"), JSON.stringify({
    language: "en", profiles: [{ id: "local", runtime: "claude", home: join(data, "account") }],
  }));
  station = spawn(binary, ["run", "--data", data, "--app", data, "--port", "0"], {
    env: { ...process.env, STILLFAIL_ADB: adb, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  exited = once(station, "exit");
  const address = await new Promise((resolve, reject) => {
    const lines = createInterface({ input: station.stderr });
    lines.on("line", line => {
      process.stderr.write(line + "\n");
      const bound = /mesh listening.*sockets=.*?(127\.0\.0\.1:\d+)/.exec(line);
      if (bound) resolve(bound[1]);
    });
    lines.on("close", () => reject(new Error("station stopped before mesh was ready")));
  });
  const [, { port }] = await Promise.all([readPublished("presence.json"), readPublished("mcp.json")]);
  const origin = "http://127.0.0.1:" + port;
  const { conn: member } = await openAdminConn(peers, id, address, signMemberJwt("team", peers.id()));
  const { conn: readonly } = await openAdminConn(peers, id, address, signMemberJwt("team", peers.id(), "viewer", {
    sub: "user-chen", email: "chen@example.com",
  }));
  const screen = "android:" + serial;
  const path = "/screens/" + encodeURIComponent(screen);
  try {
    const nextScreens = await followScreens(member);
    const initial = await adminCall(member, "GET", "/screens");
    assert.equal(initial.status, 200, initial.body);
    const screens = await nextScreens(rows => rows.some(row => row.id === screen));
    const shown = screens.find(row => row.id === screen);
    assert.equal(shown.kind, "simulator");
    assert.equal(shown.closable, true);
    assert.ok(shown.width > 100 && shown.height > 100 && shown.since > 0);
    assert.equal((await adminCall(readonly, "POST", path + "/close")).status, 403);
    assert.equal((await adminCall(member, "GET", path + "/logs")).status, 405);

    const request = await fetch(origin + "/admin-api/sessions", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Android screen fixture", runtime: "claude", profile: "local" }) });
    assert.equal(request.status, 200);
    const { key } = await request.json();
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(key);
    db.close();
    const res = await fetch(origin + "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "screen", arguments: { action: "list", id: screen } } }) });
    assert.equal(res.status, 200);
    const { result } = await res.json();
    assert.equal(result.isError ?? false, false, result.content[0].text);
    assert.equal(JSON.parse(result.content[0].text.split("\n\n")[0])[0].id, screen);

    const open = async (conn, codecs, expected) => {
      const stream = await conn.openBi();
      const reader = new FrameReader(stream);
      await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api" + path + "/view",
        headers: {}, screen: { codecs, control: true, maxWidth: 480, maxHeight: 720, self: "android-test" } }) + "\n"));
      const head = await reader.head();
      assert.equal(head.status, expected, JSON.stringify(head) + " " + reader.buffer.toString());
      return { stream, reader };
    };
    const unsupported = await open(readonly, ["jpeg"], 415);
    await unsupported.stream.finish();
    const driving = await open(member, ["h264"], 200);
    const info = JSON.parse(await driving.reader.until(3));
    assert.equal(info.control, true);
    const config = JSON.parse(await driving.reader.until(1));
    const picture = await driving.reader.until(2);
    assert.equal(config.codec, "h264");
    const annexB = h264AnnexB(Buffer.from(config.description, "base64"), picture.subarray(9));
    const decode = spawnSync("ffmpeg", ["-v", "error", "-f", "h264", "-i", "pipe:0",
      "-frames:v", "1", "-f", "null", "-"], { input: annexB });
    assert.equal(decode.status, 0, String(decode.error ?? decode.stderr));
    const volume = JSON.parse(await driving.reader.until(3, raw => JSON.parse(raw).volume)).volume;
    await driving.stream.write(input({ t: "volume", level: volume.level === 1 ? 2 : 1 }));
    const changed = JSON.parse(await driving.reader.until(3, raw => JSON.parse(raw).volume)).volume;
    assert.equal(changed.level, volume.level === 1 ? 2 : 1);

    const watching = await open(readonly, ["h264"], 200);
    assert.equal(JSON.parse(await watching.reader.until(3)).control, false);
    await watching.stream.write(input({ t: "volume", level: changed.max }));
    await watching.stream.finish();
    await driving.stream.write(input({ t: "volume" }));
    const afterReadonly = JSON.parse(await driving.reader.until(3, raw => JSON.parse(raw).volume)).volume;
    assert.equal(afterReadonly.level, changed.level);
    await driving.stream.write(input({ t: "device", name: "rotate" }));
    const rotated = JSON.parse(await driving.reader.until(1, raw => {
      const next = JSON.parse(raw);
      return (next.width > next.height) !== (config.width > config.height);
    }));
    assert.ok(rotated.width > 100 && rotated.height > 100);
    const closed = await adminCall(member, "POST", path + "/close");
    assert.equal(closed.status, 200, closed.body);
    await nextScreens(rows => rows.every(row => row.id !== screen));
    await driving.stream.finish();
  } finally {
    readonly.close(0, "done");
    member.close(0, "done");
  }
  console.log("Android emulator discovery, agent list, member H.264, volume, and close passed");
} finally {
  clearTimeout(watchdog);
  if (station?.exitCode === null) {
    station.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
  }
  for (const socket of cloud.clients) socket.terminate();
  cloud.close();
  server.close();
  await peers.close();
  await rm(data, { force: true, recursive: true });
}
