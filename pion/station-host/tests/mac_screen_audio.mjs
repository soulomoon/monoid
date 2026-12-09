import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./e2e/member-door.ts";
import { FrameReader, verifyMemberBrowser } from "./member_screen.mjs";

async function memberPermissions(connection) {
  const stream = await connection.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  assert.equal((await reader.line()).status, 200);
  let text = "";
  for (;;) {
    const chunk = await reader.chunk();
    assert.ok(chunk, "member event stream closed before publishing permissions");
    text += chunk.toString("utf8");
    for (;;) {
      const end = text.indexOf("\n\n");
      if (end < 0) break;
      const event = text.slice(0, end);
      text = text.slice(end + 2);
      const data = /(?:^|\n)event: overview\ndata: (.*)/.exec(event)?.[1];
      if (data && JSON.parse(data).permissions) return JSON.parse(data).permissions;
    }
  }
}

async function startMacScreenHelper(data, app) {
  const directory = join(data, "helper");
  await mkdir(directory);
  const socket = join(directory, "helper.sock");
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), token, { mode: 0o600 });
  const ready = new AbortController();
  const notices = watch(directory, { signal: AbortSignal.any([ready.signal, AbortSignal.timeout(10000)]) });
  let change = notices.next();
  const helper = spawn(join(app, "Contents/MacOS/stillfail-helper"), [], {
    env: { ...process.env, STILLFAIL_HELPER_SOCKET: socket, STILLFAIL_HELPER_TOKEN: token },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(helper, "exit");
  async function close() {
    if (helper.exitCode === null && helper.signalCode === null) helper.kill("SIGTERM");
    await exited;
  }
  try {
    for (;;) {
      try { await access(socket); return { close }; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      await Promise.race([change, exited.then(([code]) => { throw new Error(`Helper exited before listening (${code})`); })]);
      change = notices.next();
    }
  } catch (error) {
    await close();
    throw error;
  } finally {
    ready.abort();
    await change.catch(() => {});
    await notices.return();
  }
}

function signal(kind, payload) {
  const header = Buffer.alloc(5);
  header[0] = kind;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function testTone() {
  const sampleRate = 48000;
  const wav = Buffer.alloc(44 + 5 * sampleRate * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let offset = 44; offset < wav.length; offset += 2) {
    const sample = (offset - 44) / 2;
    wav.writeInt16LE(Math.round(8192 * Math.sin(sample * 2 * Math.PI * 440 / sampleRate)), offset);
  }
  return wav;
}

async function verifyMacScreenAudio(member, data) {
  const file = join(data, "tone.wav");
  await writeFile(file, testTone());
  for (const opus of [false, true]) {
    const stream = await member.openBi();
    const reader = new FrameReader(stream);
    let player;
    let exited;
    try {
      await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api/screens/desktop/view",
        screen: { codecs: ["jpeg"], audio: true, opus, maxWidth: 400, maxHeight: 400 } }) + "\n"));
      const head = await reader.head();
      assert.equal(head.status, 200, JSON.stringify(head));
      const picture = await reader.until(2);
      await stream.write(signal(17, picture.subarray(1, 9)));
      player = spawn("/usr/bin/afplay", ["-v", "0.05", file]);
      exited = once(player, "exit");
      const config = JSON.parse(await reader.until(5));
      assert.equal(config.sampleRate, 48000);
      assert.equal(config.channels, 2);
      assert.ok(opus ? ["opus", "pcm_s16le"].includes(config.codec) : config.codec === "pcm_s16le", JSON.stringify(config));
      const audio = await reader.until(6, data => config.codec === "opus" || data.subarray(8).some(byte => byte !== 0));
      assert.ok(audio.readBigUInt64BE(0) > 0n);
      if (config.codec === "pcm_s16le") assert.equal(audio.length, 3848);
      else assert.ok(audio.length > 8 && audio.length <= 1283);
      console.log(`macOS Helper system audio ${config.codec} arrived over the member screen stream`);
    } finally {
      if (player && player.exitCode === null && player.signalCode === null) player.kill("SIGTERM");
      if (exited) await exited;
      await stream.finish();
    }
  }
}

async function waitOnline(path, changed) {
  for (;;) {
    const current = await readFile(path, "utf8").then(JSON.parse, () => null);
    if (current?.online) return;
    await changed.next();
  }
}

const [binary, meshPath, app] = process.argv.slice(2);
assert.ok(binary && meshPath && app, "pass station binary, mesh addon and the native Helper app");
const addon = createRequire(import.meta.url)(meshPath);
const { WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const data = await mkdtemp(join(tmpdir(), "pion-mac-audio-"));
const server = createServer();
const browser = process.env.STILLFAIL_TEST_MAC_CHROMIUM === "1";
const browserEvents = new EventEmitter();
if (browser) server.on("request", (req, res) => {
  if (req.url === "/browser-fixture") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<button style="position:fixed;inset:0" onclick="fetch('/browser-fixture-clicked')">Click</button>`);
  } else if (req.url === "/browser-fixture-clicked") {
    res.writeHead(204).end();
    browserEvents.emit("clicked");
  } else res.writeHead(404).end();
});
const cloud = new WebSocketServer({ server });
const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
const peer = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
const id = execFileSync(binary, ["id", "--data", data], { encoding: "utf8" }).trim();
const state = { type: "state", workspace: "team", workspace_name: "Team", name: "station",
  peers: [{ id: peer.id(), name: "test-peer" }], revocations: [], grant_keys: grantKeys, relay_url: "", relay_urls: [] };
cloud.on("connection", ws => {
  ws.send(JSON.stringify(state));
  ws.on("message", message => { if (String(message) === "ping") ws.send("pong"); });
});
let station;
let exited;
let helper;
const watchdog = setTimeout(() => {
  station?.kill("SIGTERM");
  for (const client of cloud.clients) client.terminate();
}, 40000);
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const run = join(data, "run");
  await mkdir(run);
  await mkdir(join(data, "mesh"), { recursive: true });
  await writeFile(join(data, "mesh/cloud.json"), JSON.stringify({ ...state, station: id, origin: "http://127.0.0.1:" + server.address().port }));
  await writeFile(join(data, "config.json"), JSON.stringify({ language: "en" }));
  helper = await startMacScreenHelper(data, app);
  const changes = watch(run, { signal: AbortSignal.timeout(10000) });
  station = spawn(binary, ["run", "--data", data, "--app", data, "--port", "0"], {
    env: { ...process.env, ...(browser ? { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } : {}),
      STILLFAIL_HELPER: app, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" },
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
  try { await waitOnline(join(run, "presence.json"), changes); }
  finally { await changes.return(); }
  const { conn, helloReply } = await openAdminConn(peer, id, address, signMemberJwt("team", peer.id()));
  try {
    assert.ok(helloReply.ok, JSON.stringify(helloReply));
    const { conn: readonly } = await openAdminConn(peer, id, address, signMemberJwt("team", peer.id(), "viewer"));
    try {
      const [writable, viewOnly] = await Promise.all([memberPermissions(conn), memberPermissions(readonly)]);
      assert.equal(writable.request, true);
      assert.equal(viewOnly.request, false);
      assert.deepEqual(writable.grants.slice(0, 2).map(item => item.grant), ["capture", "control"]);
      assert.equal(writable.grants[0].state, "granted");
      assert.deepEqual(viewOnly.grants, writable.grants);
      const request = (client, grant) => adminCall(client, "POST", "/permissions/request",
        { "content-type": "application/json" }, Buffer.from(JSON.stringify({ grant })));
      assert.equal((await request(readonly, "capture")).status, 403);
      assert.equal((await request(conn, "unknown fixture grant")).status, 400);
      const granted = await request(conn, "capture");
      assert.equal(granted.status, 200, granted.body);
      const permission = JSON.parse(granted.body);
      assert.equal(permission.window, "granted");
      assert.equal(typeof permission.screen, "boolean");
      console.log("macOS permissions request reports already-granted capture and refuses a read-only member");
      await verifyMacScreenAudio(conn, data);
      if (browser) {
        const url = `http://127.0.0.1:${server.address().port}/browser-fixture`;
        const clicked = once(browserEvents, "clicked", { signal: AbortSignal.timeout(12000) });
        await Promise.all([clicked, verifyMemberBrowser({ member: conn, readonly, url, clicked })]);
      }
    } finally { readonly.close(0, "done"); }
  } finally { conn.close(0, "done"); }
} finally {
  clearTimeout(watchdog);
  if (station && station.exitCode === null && station.signalCode === null) station.kill("SIGTERM");
  if (exited) assert.deepEqual(await exited, [0, null]);
  if (helper) await helper.close();
  await peer.close();
  for (const client of cloud.clients) client.terminate();
  cloud.close();
  server.close();
  await rm(data, { recursive: true, force: true });
}
