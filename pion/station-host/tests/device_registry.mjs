// Run against a compiled station host and the native mesh addon.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isolatedScreen, startFixtureFront, verifyMemberScreen, verifyMemberBrowser, verifyAgentBrowser, verifyAgentFarview } from "./member_screen.mjs";
import { verifyAndroidRemote } from "./android_remote_fixture.mjs";
import { browserScreenPage } from "./browser_screen_fixture.mjs";
import { signInSlack, signInSlackPage, sitePasskeyFixture, siteSigninPage, verifyExternalSignin, verifySiteSignin } from "./site_signin_fixture.mjs";
import { openProfileBrowser, profileBrowserPage, profileState, verifyMachineLoginBrowser } from "./profile_browser_fixture.mjs";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./e2e/member-door.ts";

const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const [binary, meshPath, screenHelper, farview] = process.argv.slice(2);
const addon = require(meshPath);

async function jsonWhen(path, accept) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const found = await readFile(path, "utf8").then(JSON.parse, () => null);
    if (found !== null && accept(found)) return found;
    await delay(40);
  }
  throw new Error("station did not publish " + path);
}

async function head(stream) {
  let bytes = Buffer.alloc(0);
  while (bytes.indexOf(10) < 0) {
    const part = await stream.read();
    assert.ok(part, "the stream closed before its reply");
    bytes = Buffer.concat([bytes, part]);
    assert.ok(bytes.length <= 256 * 1024, "the reply exceeds the test's limit");
  }
  const split = bytes.indexOf(10);
  return JSON.parse(bytes.subarray(0, split).toString("utf8"));
}

function stop(child, exit) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  return exit;
}

const data = await mkdtemp(join(tmpdir(), "pion-device-registry-"));
const clicks = new EventTarget();
const profileEvents = new EventEmitter();
const siteEvents = new EventEmitter();
const siteSignin = process.env.STILLFAIL_TEST_SITE_SIGNIN === "1";
const profileBrowser = process.env.STILLFAIL_TEST_PROFILE_BROWSER === "1";
const browserPages = createServer((req, res) => {
  if (siteSignin && (siteSigninPage(siteEvents, req, res) || signInSlackPage(siteEvents, req, res))) return;
  if (profileBrowser && profileBrowserPage(profileEvents, req, res)) return;
  if (!browserScreenPage(clicks, req, res)) res.writeHead(404).end();
});
const server = createServer();
const cloud = new WebSocketServer({ server });
let peer;
let station;
let pty;
let stationExit;
let ptyExit;
let tv;
let display;
let front;
let sitePasskey;
try {
  peer = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const id = execFileSync(binary, ["id", "--data", data], { encoding: "utf8" }).trim();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  browserPages.listen(0, "127.0.0.1");
  await once(browserPages, "listening");
  const pageOrigin = "http://127.0.0.1:" + browserPages.address().port;
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const hello = {
    workspace: "team", workspace_name: "Team", name: "station",
    peers: [{ id: peer.id(), name: "test-peer" }], revocations: [],
    grant_keys: grantKeys, relay_url: "", relay_urls: [],
    ...(profileBrowser || screenHelper ? { joined: [{ workspace: "team-other", workspace_name: "Other", peers: [{ id: peer.id(), name: "test-peer" }], revocations: [] }] } : {}),
  };
  cloud.on("connection", ws => {
    ws.send(JSON.stringify({ type: "state", ...hello, ...(hello.joined ? { workspaces: hello.joined } : {}) }));
    ws.on("message", message => { if (String(message) === "ping") ws.send("pong"); });
  });
  await mkdir(join(data, "mesh"), { recursive: true });
  await writeFile(join(data, "mesh/cloud.json"), JSON.stringify({ ...hello, origin, station: id }));
  await writeFile(join(data, "BUILD"), "42\n");
  const profileHome = join(data, "account");
  await mkdir(profileHome);
  await writeFile(join(profileHome, "existing"), "existing profile data");
  if (siteSignin && process.env.STILLFAIL_TEST_SITE_PASSKEY) {
    sitePasskey = await sitePasskeyFixture(data, siteEvents, process.env.STILLFAIL_TEST_SITE_PASSKEY);
  }
  await writeFile(join(data, "config.json"), JSON.stringify({
    language: "en",
    ...(siteSignin ? { connects: [signInSlack] } : {}),
    ...(sitePasskey ? { browser: { binary: sitePasskey.wrapper } } : {}),
    profiles: [{ id: "local", runtime: "claude", access: { kind: "subscription" }, home: profileHome }],
  }));

  const modules = join(data, "modules");
  const pyatv = join(modules, "pyatv");
  const assets = join(data, "station");
  await mkdir(pyatv, { recursive: true });
  await mkdir(assets);
  await copyFile(new URL("../../../station/assets/devices/airplay-worker.py", import.meta.url), join(assets, "airplay-worker.py"));
  await writeFile(join(pyatv, "const.py"), `__version__ = "0.16.9"
from enum import Enum
class Protocol(Enum):
    AirPlay = 1
    Companion = 2
    RAOP = 3
`);
  await writeFile(join(pyatv, "exceptions.py"), "");
  await writeFile(join(pyatv, "__init__.py"), `
from types import SimpleNamespace
async def scan(loop, **kwargs):
    assert kwargs.get("hosts") == ["receiver.test"] or str(kwargs.get("identifier")).upper() == "AA:BB:CC:DD:EE:FF"
    def set_credentials(protocol, value):
        assert protocol.name == "AirPlay"
        assert value == "test-only-airplay-credentials"
    return [SimpleNamespace(identifier="AA:BB:CC:DD:EE:FF", name="Apple TV fixture", address="192.0.2.20", set_credentials=set_credentials)]

async def pair(config, protocol, loop):
    class Pair:
        device_provides_pin = True
        has_paired = False
        service = SimpleNamespace(credentials="test-only-airplay-credentials")
        async def begin(self): pass
        def pin(self, code): self.code = code
        async def finish(self): self.has_paired = self.code == "0123"
        async def close(self): pass
    return Pair()

async def connect(config, loop):
    async def stream_file(path):
        with open(path, "rb") as audio:
            assert audio.read() == b"test fixture audio"
    return SimpleNamespace(close=lambda: None, stream=SimpleNamespace(stream_file=stream_file))
`);

  const bin = join(data, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "uv"), `#!/bin/sh
set -eu
case "$1" in
  --version) printf 'uv fixture\n' ;;
  venv)
    mkdir -p "$2/bin"
    printf '#!/bin/sh\nexec python3 "$@"\n' > "$2/bin/python"
    chmod 700 "$2/bin/python"
    ;;
  pip)
    test "$2" = install
    test "$3" = --python
    test -x "$4"
    test "$5" = 'pyatv>=0.16,<0.17'
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  await writeFile(join(bin, "claude"), `#!/bin/sh
set -eu
test "$1" = auth && test "$2" = login
if test -n "$STILLFAIL_TEST_LOGIN_PAGE"; then
  "$BROWSER" "https://example.test/previous?redirect_uri=http%3A%2F%2Flocalhost%3A7331%2Fcallback"
  "$BROWSER" "$STILLFAIL_TEST_LOGIN_PAGE?redirect_uri=http%3A%2F%2F127.0.0.1%3A7332%2Fcallback"
fi
printf '%s\n' 'Go to https://example.test/oauth/authorize?state=local-fixture and paste code'
IFS= read -r code
test "$code" = 'fake-code#local-fixture'
printf 'code received\n' > "$CLAUDE_CONFIG_DIR/accepted"
`, { mode: 0o700 });
  await writeFile(join(bin, "machine-login-fixture"), `#!/bin/sh
set -eu
"$BROWSER" "$STILLFAIL_TEST_LOGIN_PAGE"
printf 'Open the login page in your browser\n'
IFS= read -r ready
`, { mode: 0o700 });
  const adbBin = join(bin, "adb");
  await writeFile(adbBin, `#!/usr/bin/env python3
import base64
import os
import socket
import sys
from pathlib import Path

args = sys.argv[1:]
endpoint = os.environ["ADB_SERVER_SOCKET"]
assert endpoint.startswith("localfilesystem:"), endpoint
socket_path = endpoint.split(":", 1)[1]
directory = Path(socket_path).parent
assert directory.stat().st_mode & 0o777 == 0o700
keys = Path(os.environ["ADB_VENDOR_KEYS"])
assert keys.name == "adb-keys" and keys.stat().st_mode & 0o777 == 0o700
if args == ["server", "nodaemon"]:
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(socket_path)
        server.listen()
        while True:
            conn, _ = server.accept()
            with conn, conn.makefile("rb") as packet:
                prefix = packet.read(4)
                if not prefix: continue
                command = packet.read(int(prefix, 16)).decode()
                devices = {"192.0.2.21:5555", "192.0.2.22:5555"}
                if command == "host:version":
                    conn.sendall(b"OKAY00040029")
                elif any(command == "host-serial:" + device + ":get-state" for device in devices):
                    conn.sendall(b"OKAY0006device")
                elif command.removeprefix("host:transport:") in devices:
                    conn.sendall(b"OKAY")
                    prefix = packet.read(4)
                    if not prefix: continue
                    if packet.read(int(prefix,16)) == b"shell:echo fixture":
                        conn.sendall(b"OKAYfixture")
                    else:
                        conn.sendall(b"OKAYunexpected-service")
                else:
                    conn.sendall(b"OKAYunexpected-host-request")
assert Path(socket_path).is_socket()
serial = "192.0.2.21:5555"
if args == ["connect", serial]:
    print("connected to " + serial)
elif args == ["pair", "192.0.2.21:37000"]:
    assert sys.stdin.read() == "123456\\n"
    (keys / "paired").touch()
    print("Successfully paired to 192.0.2.21:37000")
elif args[:2] != ["-s", serial]:
    sys.exit("unexpected ADB target or command " + repr(args))
elif args[2:] == ["get-state"]:
    print("device")
elif args[2:] == ["shell", "getprop", "ro.product.model"]:
    print("Android TV fixture")
elif args[2:] == ["shell", "dumpsys", "power"]:
    print("mWakefulness=Awake")
elif args[2:] == ["shell", "input", "keyevent", "23"]:
    (keys / "pressed").touch()
elif args[2:] == ["exec-out", "screencap", "-p"]:
    sys.stdout.buffer.write(base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR94AAAAASUVORK5CYII="))
else:
    sys.exit("unexpected ADB command " + repr(args))
`, { mode: 0o700 });
  if (screenHelper) display = await isolatedScreen(screenHelper);
  front = await startFixtureFront(process.env.STILLFAIL_TEST_SCREEN_FRONT, data);
  station = spawn(binary, ["run", "--data", data, "--app", data], {
    env: { ...(display?.env ?? process.env), ...(front ? { STILLFAIL_MESH_FRONT: front.socket } : {}), PATH: bin + ":" + process.env.PATH, PYTHONPATH: modules, STILLFAIL_ADB: adbBin, STILLFAIL_SLACK_API: pageOrigin + "/slack-api", STILLFAIL_FARVIEW_BIN: farview ?? "", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_TEST_LOGIN_PAGE: profileBrowser ? pageOrigin.replace("127.0.0.1", "localhost") + "/profile-browser" : "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  stationExit = once(station, "exit");
  const port = await new Promise((resolve, reject) => {
    const listener = createInterface({ input: station.stderr });
    listener.on("line", line => {
      process.stderr.write(line + "\n");
      const parsed = /mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/.exec(line);
      if (parsed) resolve(Number(parsed[1]));
    });
    listener.on("close", () => reject(new Error("station stopped before mesh was ready")));
  });
  await jsonWhen(join(data, "run/presence.json"), info => info.online === true);

  pty = spawn("python3", ["-u", "-c", "import os, pty, tty\nm, s = pty.openpty()\ntty.setraw(s)\nprint(os.ttyname(s), flush=True)\nwhile True:\n data = os.read(m, 8192)\n if not data: break\n os.write(m, b'PTY:' + data)"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  ptyExit = once(pty, "exit");
  const lines = createInterface({ input: pty.stdout });
  const { value: serialPath } = await lines[Symbol.asyncIterator]().next();
  lines.close();
  assert.ok(serialPath?.startsWith("/dev/"), serialPath);
  const serial = { id: "1111111111111111", owner: "user-lin", kind: "serial", name: "Serial fixture", target: serialPath, baud: 9600, ws: "team" };
  const other = { id: "2222222222222222", kind: "tcp", name: "Other workspace", target: "127.0.0.1:9", ws: "other" };
  const existingAirplay = { id: "3333333333333333", kind: "airplay", name: "Apple TV", target: "aa:bb:cc:dd:ee:ff", ws: "team" };
  const existingAndroid = { id: "4444444444444444", kind: "android_tv", name: "Android TV", target: "192.0.2.21:5555", protocols: ["adb"], ws: "team" };
  const credentials = join(data, "devices/credentials");
  await mkdir(credentials, { recursive: true });
  const serialCredential = join(credentials, serial.id + ".enc");
  await writeFile(serialCredential, "fixture credentials", { mode: 0o600 });
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    const put = db.prepare("INSERT INTO devices(id,ws,body) VALUES (?,?,?)");
    for (const row of [serial, other, existingAirplay, existingAndroid]) put.run(row.id, row.ws, JSON.stringify(row));
  } finally {
    db.close();
  }

  const addr = { id, ips: ["127.0.0.1:" + port] };
  const member = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id()));
  try {
    assert.ok(member.helloReply.ok, JSON.stringify(member.helloReply));
    const account = (path, body) => adminCall(member.conn, "POST", path, {}, Buffer.from(JSON.stringify(body)));
    const awaitLogin = async (project, desired = "needs_code") => {
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const response = await adminCall(member.conn, "GET", "/overview");
        assert.equal(response.status, 200, response.body);
        const job = project(JSON.parse(response.body));
        if (job?.state === desired || job?.state === "failed") return job;
        await delay(20);
      }
      throw new Error("login process did not publish its state");
    };
    const relog = await account("/profiles/local/login", {});
    assert.equal(relog.status, 200, relog.body);
    const profileJob = overview => overview.profiles.find(profile => profile.id === "local")?.login;
    assert.equal((await awaitLogin(profileJob)).state, "needs_code");
    let firstProfileBrowser;
    if (profileBrowser) {
      const other = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team-other", peer.id(), "member"));
      const readonly = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id(), "viewer"));
      try {
        assert.ok(other.helloReply.ok && readonly.helloReply.ok);
        const foreignOverview = await adminCall(other.conn, "GET", "/overview");
        assert.equal(foreignOverview.status, 200, foreignOverview.body);
        assert.equal(profileJob(JSON.parse(foreignOverview.body)) ?? null, null);
        assert.equal((await adminCall(other.conn, "POST", "/profiles/local/login-browser")).status, 409);
        firstProfileBrowser = await openProfileBrowser({ member: member.conn, foreign: other.conn, readonly: readonly.conn,
          path: "/profiles/local/login-browser", events: profileEvents });
      } finally {
        other.conn.close(0, "done");
        readonly.conn.close(0, "done");
      }
    }
    const mismatch = await account("/profiles/local/login-code", { code: "fake-code#another-flow" });
    assert.equal(mismatch.status, 400, mismatch.body);
    assert.match(JSON.parse(mismatch.body).error, /state/);
    assert.equal(await readFile(join(profileHome, "existing"), "utf8"), "existing profile data");
    const accepted = await account("/profiles/local/login-code", { code: "fake-code#local-fixture" });
    assert.equal(accepted.status, 200, accepted.body);
    assert.equal(JSON.parse(accepted.body).job.state, "verifying");
    assert.equal((await awaitLogin(profileJob, "done")).state, "done");
    assert.equal(await readFile(join(profileHome, "accepted"), "utf8"), "code received\n");
    if (firstProfileBrowser) {
      const stateFile = join(profileHome, ".stillfail-login-state.json");
      const initial = await profileState(stateFile, firstProfileBrowser.credential);
      assert.equal(initial.passkeys[0].signCount, 1);
      assert.equal((await account("/profiles/local/login", {})).status, 200);
      assert.equal((await awaitLogin(profileJob)).state, "needs_code");
      const reused = await openProfileBrowser({ member: member.conn, path: "/profiles/local/login-browser", events: profileEvents });
      assert.equal(reused.credential, firstProfileBrowser.credential);
      assert.notEqual(reused.screen, firstProfileBrowser.screen);
      assert.equal((await account("/profiles/local/login-code", { code: "fake-code#local-fixture" })).status, 200);
      assert.equal((await awaitLogin(profileJob, "done")).state, "done");
      await profileState(stateFile, reused.credential, initial.passkeys[0].signCount + 1);
    }

    const newLogin = await account("/logins", { runtime: "claude" });
    assert.equal(newLogin.status, 200, newLogin.body);
    const { id: loginId } = JSON.parse(newLogin.body);
    const pendingJob = overview => overview.logins.find(login => login.id === loginId)?.job;
    assert.equal((await awaitLogin(pendingJob)).state, "needs_code");
    if (profileBrowser) {
      const foreign = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team-other", peer.id(), "member"));
      try {
        const path = "/logins/" + loginId + "/browser";
        assert.equal((await adminCall(foreign.conn, "POST", path)).status, 404);
        const overview = await adminCall(foreign.conn, "GET", "/overview");
        assert.equal(overview.status, 200, overview.body);
        assert.equal(pendingJob(JSON.parse(overview.body)), undefined);
        const fresh = await openProfileBrowser({ member: member.conn, path, events: profileEvents });
        assert.notEqual(fresh.credential, firstProfileBrowser.credential);
      } finally { foreign.conn.close(0, "done"); }
    }
    const newCode = await account("/logins/" + loginId + "/code", { code: "https://example.test/callback?code=fake-code&state=local-fixture#finished" });
    assert.equal(newCode.status, 200, newCode.body);
    assert.equal(JSON.parse(newCode.body).job.state, "verifying");
    const notFound = await account("/logins/does-not-exist/code", {});
    assert.equal(notFound.status, 404, notFound.body);
    const scan = (body) => adminCall(member.conn, "POST", "/devices/scan", {}, Buffer.from(JSON.stringify(body)));
    assert.equal((await scan({ kind: "serial" })).status, 422);

    const installed = await adminCall(member.conn, "POST", "/devices/airplay/install");
    assert.equal(installed.status, 200, installed.body);
    assert.deepEqual(JSON.parse(installed.body), {
      ok: true, pyatvVersion: "0.16.9", python: join(data, "tools/airplay-venv/bin/python"),
    });

    const airplay = await scan({ host: "receiver.test", timeoutMs: 500 });
    assert.equal(airplay.status, 200, airplay.body);
    assert.deepEqual(JSON.parse(airplay.body), {
      env: { ready: true, pyatvVersion: "0.16.9", python: join(data, "tools/airplay-venv/bin/python") },
      candidates: [{ identifier: "AA:BB:CC:DD:EE:FF", name: "Apple TV fixture", address: "192.0.2.20", model: "", os: "", protocols: [], alreadyAdded: true }],
    });

    const pair = (path, body) => adminCall(member.conn, "POST", "/devices/" + path, {}, Buffer.from(JSON.stringify(body)));
    const started = await pair("pair/start", {
      identifier: "AA:BB:CC:DD:EE:FF", address: "receiver.test", model: "Fixture TV", protocols: ["airplay", "raop", "airplay", "unknown"],
    });
    assert.equal(started.status, 200, started.body);
    const first = JSON.parse(started.body);
    const pairId = first.pairId;
    assert.match(pairId, /^[a-f0-9]{24}$/);
    assert.deepEqual(first, {
      pairId, done: false, step: 1, total: 2, protocol: "airplay", deviceProvidesPin: true, pairedProtocols: [],
    });
    const invalidPin = await pair("pair/finish", { pairId, pin: "0000" });
    assert.equal(invalidPin.status, 422, invalidPin.body);
    assert.equal(JSON.parse(invalidPin.body).code, "invalid_pin");
    const next = await pair("pair/finish", { pairId, pin: "0123" });
    assert.equal(next.status, 200, next.body);
    assert.deepEqual(JSON.parse(next.body), {
      pairId, done: false, step: 2, total: 2, protocol: "raop", deviceProvidesPin: true, pairedProtocols: ["airplay"],
    });
    const done = await pair("pair/finish", { pairId, skip: true });
    assert.equal(done.status, 200, done.body);
    assert.deepEqual(JSON.parse(done.body), {
      pairId, done: true, protocols: ["airplay", "raop"], pairedProtocols: ["airplay"],
    });
    const rebind = await pair(existingAirplay.id + "/pair", { pairId });
    assert.equal(rebind.status, 200, rebind.body);
    Object.assign(existingAirplay, { model: "Fixture TV", protocols: ["airplay"], paired: true });
    assert.deepEqual(JSON.parse(rebind.body).device, {
      ...existingAirplay, station: id, stationName: id,
    });
    const spent = await pair("pair/finish", { pairId, pin: "0123" });
    assert.equal(spent.status, 422, spent.body);
    assert.equal(JSON.parse(spent.body).code, "invalid_pair_id");

    const envelope = JSON.parse(await readFile(join(credentials, existingAirplay.id + ".enc"), "utf8"));
    const seed = await readFile(join(data, "mesh/secret.key"));
    const key = hkdfSync("sha256", seed, Buffer.from(envelope.salt, "base64"), "stillfail-device-credentials/v1", 32);
    const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
    cipher.setAAD(Buffer.from("team\0" + existingAirplay.id));
    cipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const decrypted = Buffer.concat([cipher.update(Buffer.from(envelope.ciphertext, "base64")), cipher.final()]);
    assert.deepEqual(JSON.parse(decrypted), { airplay: "test-only-airplay-credentials" });
    const pending = await pair("pair/start", { identifier: "AA:BB:CC:DD:EE:FF", protocols: ["airplay"] });
    assert.equal(pending.status, 200, pending.body);
    const cancelId = JSON.parse(pending.body).pairId;
    assert.equal((await pair("pair/cancel", { pairId: cancelId })).status, 200);
    assert.equal((await pair("pair/finish", { pairId: cancelId, pin: "0123" })).status, 422);

    const noPin = await pair("pair/start", { identifier: "192.0.2.99" });
    const noPinId = JSON.parse(noPin.body).pairId;
    assert.equal(noPin.status, 200, noPin.body);
    const attach = (body) => adminCall(member.conn, "POST", "/devices", {}, Buffer.from(JSON.stringify(body)));
    const malformed = await attach({ name: "", kind: "airplay", target: "192.0.2.99", pairId: noPinId });
    assert.equal(malformed.status, 422, malformed.body);
    const attached = await attach({ name: "Second TV", kind: "airplay", target: "192.0.2.99", pairId: noPinId });
    assert.equal(attached.status, 200, attached.body);
    const newDevice = JSON.parse(attached.body).device;
    assert.equal(newDevice.paired, false);
    assert.equal(newDevice.owner, "user-lin");
    assert.match(newDevice.id, /^[a-f0-9]{16}$/);
    assert.equal((await attach({ name: "Second TV", kind: "airplay", target: "192.0.2.99", pairId: noPinId })).status, 422);
    const deleteAdded = await adminCall(member.conn, "DELETE", "/devices/" + newDevice.id);
    assert.equal(deleteAdded.status, 200, deleteAdded.body);

    const wireless = await pair("pair/start", {
      kind: "android_tv", identifier: "192.0.2.21:5555", protocols: ["adb", "adb"], adbMode: "tls_wireless",
    });
    assert.equal(wireless.status, 200, wireless.body);
    const androidPair = JSON.parse(wireless.body).pairId;
    assert.match(androidPair, /^atv_[a-f0-9]{24}$/);
    assert.deepEqual(JSON.parse(wireless.body), {
      pairId: androidPair, done: false, step: 1, total: 1, protocol: "adb", adbMode: "tls_wireless",
      adbPort: 5555, deviceProvidesPin: true, pairedProtocols: [],
    });
    const badAndroidPin = await pair("pair/finish", { pairId: androidPair, pin: "123", pairPort: 37000 });
    assert.equal(badAndroidPin.status, 422, badAndroidPin.body);
    assert.equal(JSON.parse(badAndroidPin.body).code, "invalid_pin");
    const noPort = await pair("pair/finish", { pairId: androidPair, pin: "123456" });
    assert.equal(noPort.status, 422, noPort.body);
    assert.match(JSON.parse(noPort.body).error, /pairPort/);
    const pairedAndroid = await pair("pair/finish", { pairId: androidPair, pin: "123456", pairPort: 37000 });
    assert.equal(pairedAndroid.status, 200, pairedAndroid.body);
    assert.deepEqual(JSON.parse(pairedAndroid.body), {
      pairId: androidPair, done: true, protocols: ["adb"], pairedProtocols: ["adb"], model: "Android TV fixture",
    });
    await access(join(data, "devices/adb-keys/paired"));

    const attachedAndroid = await attach({ name: "Wireless TV", kind: "android_tv", target: "192.0.2.21", pairId: androidPair });
    assert.equal(attachedAndroid.status, 200, attachedAndroid.body);
    const newAndroid = JSON.parse(attachedAndroid.body).device;
    assert.equal(newAndroid.paired, true);
    assert.deepEqual(newAndroid.protocols, ["adb"]);
    const adbEnvelope = JSON.parse(await readFile(join(credentials, newAndroid.id + ".enc"), "utf8"));
    const adbKey = hkdfSync("sha256", seed, Buffer.from(adbEnvelope.salt, "base64"), "stillfail-device-credentials/v1", 32);
    const adbCipher = createDecipheriv("aes-256-gcm", adbKey, Buffer.from(adbEnvelope.iv, "base64"));
    adbCipher.setAAD(Buffer.from("team\0" + newAndroid.id));
    adbCipher.setAuthTag(Buffer.from(adbEnvelope.tag, "base64"));
    assert.deepEqual(JSON.parse(Buffer.concat([adbCipher.update(Buffer.from(adbEnvelope.ciphertext, "base64")), adbCipher.final()])), {
      adb: { host: "192.0.2.21", port: 5555, mode: "tls_wireless", serial: "192.0.2.21:5555" },
    });
    assert.equal((await pair("pair/finish", { pairId: androidPair })).status, 422);

    const legacy = await pair("pair/start", {
      kind: "android_tv", identifier: "192.0.2.21:5555", protocols: ["adb"], adbMode: "legacy_tcp",
    });
    assert.equal(legacy.status, 200, legacy.body);
    const legacyPair = JSON.parse(legacy.body);
    assert.equal(legacyPair.deviceProvidesPin, false);
    assert.equal((await pair("pair/finish", { pairId: legacyPair.pairId })).status, 200);
    const rebindAndroid = await pair(newAndroid.id + "/pair", { pairId: legacyPair.pairId });
    assert.equal(rebindAndroid.status, 200, rebindAndroid.body);
    assert.deepEqual(JSON.parse(rebindAndroid.body).device.protocols, ["adb"]);
    assert.equal((await adminCall(member.conn, "DELETE", "/devices/" + newAndroid.id)).status, 200);

    const cancelledAndroid = await pair("pair/start", { kind: "android_tv", identifier: "192.0.2.21", protocols: ["adb"], pairPort: 37000 });
    assert.equal(cancelledAndroid.status, 200, cancelledAndroid.body);
    const cancelledId = JSON.parse(cancelledAndroid.body).pairId;
    assert.equal((await pair("pair/cancel", { pairId: cancelledId })).status, 200);
    assert.equal((await pair("pair/finish", { pairId: cancelledId, pin: "123456" })).status, 422);

    tv = createTcpServer(socket => socket.end());
    tv.listen(0, "127.0.0.1");
    await once(tv, "listening");
    const tvPort = tv.address().port;
    const android = await scan({ kind: "android_tv", host: "127.0.0.1:" + tvPort, timeoutMs: 1000 });
    assert.equal(android.status, 200, android.body);
    const androidJson = JSON.parse(android.body);
    assert.equal(androidJson.env.ready, true);
    assert.equal(typeof androidJson.env.adbAvailable, "boolean");
    const found = androidJson.candidates.find(candidate => candidate.identifier === "127.0.0.1:" + tvPort);
    assert.equal(found?.alreadyAdded, false, android.body);
    assert.deepEqual(found?.protocols.find(protocol => protocol.protocol === "adb"), {
      protocol: "adb", pairing: "optional", port: tvPort, adbMode: "tls_wireless",
    });
  } finally {
    member.conn.close(0, "done");
  }

  const { port: mcpPort } = await jsonWhen(join(data, "run/mcp.json"), info => info.port > 0);
  const mcpBase = "http://127.0.0.1:" + mcpPort;
  if (siteSignin) {
    const owner = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id()));
    const other = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id(), "member", { sub: "user-chen", email: "chen@example.com" }));
    try {
      await verifySiteSignin({ member: owner.conn, other: other.conn, origin: mcpBase, page: pageOrigin, passkeyOrigin: sitePasskey?.origin, data, events: siteEvents, farview });
      await verifyExternalSignin({ member: owner.conn, other: other.conn, origin: mcpBase, page: pageOrigin, data, events: siteEvents });
    } finally {
      owner.conn.close(0, "done");
      other.conn.close(0, "done");
    }
  }
  const openSession = await fetch(mcpBase + "/admin-api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "AirPlay control fixture", profile: "local", runtime: "claude" }),
  });
  const sessionBody = await openSession.text();
  assert.equal(openSession.status, 200, sessionBody);
  const { key: session } = JSON.parse(sessionBody);
  const tokenDb = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  let token;
  try {
    ({ token } = tokenDb.prepare("SELECT token FROM sessions WHERE key=?").get(session));
  } finally {
    tokenDb.close();
  }
  if (profileBrowser) {
    const member = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id()));
    const foreign = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team-other", peer.id(), "member"));
    const readonly = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id(), "viewer"));
    try {
      await verifyMachineLoginBrowser({ member: member.conn, foreign: foreign.conn, readonly: readonly.conn, origin: mcpBase, token, command: join(bin, "machine-login-fixture"), events: profileEvents });
    } finally {
      member.conn.close(0, "done");
      foreign.conn.close(0, "done");
      readonly.conn.close(0, "done");
    }
  }
  if (display) {
    const rw = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id()));
    const other = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team-other", peer.id(), "member"));
    const ro = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id(), "viewer", {
      sub: "user-chen", email: "chen@example.com",
    }));
    try {
      if (process.env.STILLFAIL_TEST_X11_LIFECYCLE === "1") {
        const { verifyX11Lifecycle } = await import("./x11_lifecycle_fixture.mjs");
        await verifyX11Lifecycle(rw.conn, display, station.pid);
      } else {
        await verifyMemberScreen({ member: rw.conn, readonly: ro.conn, origin: mcpBase, token, env: display.env });
        const observed = once(clicks, "browser", { signal: AbortSignal.timeout(12000) });
        const mic = process.env.STILLFAIL_TEST_BROWSER_MIC === "1" ? () => once(clicks, "mic", { signal: AbortSignal.timeout(8000) }) : undefined;
        const passkey = process.env.STILLFAIL_TEST_BROWSER_PASSKEY === "1" ? () => once(clicks, "passkey", { signal: AbortSignal.timeout(8000) }) : undefined;
        await Promise.all([observed, verifyMemberBrowser({ member: rw.conn, readonly: ro.conn, url: pageOrigin + "/browser-screen-fixture" + (process.env.STILLFAIL_TEST_BROWSER_POPUP === "1" ? "?popup=1" : ""), clicked: observed, paste: () => once(clicks, "pasted", { signal: AbortSignal.timeout(8000) }), mic, passkey, fill: () => once(clicks, "fill", { signal: AbortSignal.timeout(8000) }) })]);
        const response = await fetch(mcpBase + "/admin-api/sessions", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Other workspace browser fixture", profile: "local", runtime: "claude" }),
        });
        const created = await response.text();
        assert.equal(response.status, 200, created);
        const foreign = JSON.parse(created).key;
        const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
        let foreignToken;
        try {
          db.prepare("UPDATE sessions SET ws=? WHERE key=?").run("team-other", foreign);
          ({ token: foreignToken } = db.prepare("SELECT token FROM sessions WHERE key=?").get(foreign));
        } finally { db.close(); }
        await verifyAgentBrowser({ member: rw.conn, foreignMember: other.conn, origin: mcpBase, page: pageOrigin + "/browser-screen-fixture", token, foreignToken, padEvent: name => once(clicks, name, { signal: AbortSignal.timeout(8000) }) });
        if (farview) {
          const click = () => once(clicks, "farview", { signal: AbortSignal.timeout(8000) });
          await verifyAgentFarview({ member: rw.conn, readonly: ro.conn, origin: mcpBase, page: pageOrigin + "/farview-screen-fixture", token, click, paste: () => once(clicks, "farview-pasted", { signal: AbortSignal.timeout(8000) }) });
        }
      }
    } finally {
      rw.conn.close(0, "done");
      other.conn.close(0, "done");
      ro.conn.close(0, "done");
    }
  }
  const control = async args => {
    const response = await fetch(mcpBase + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "device_control", arguments: args } }),
    });
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    assert.equal(result.isError ?? false, false, JSON.stringify(result));
    return result.content[0].text;
  };
  const deviceStatus = JSON.parse(await control({ device: "Apple TV", action: "status", args: {} }));
  assert.equal(deviceStatus.online, true);
  assert.equal(deviceStatus.identifier, "AA:BB:CC:DD:EE:FF");
  assert.equal(await control({ device: existingAirplay.id, action: "stream_audio" }), "stream_audio requires audio_path (a local audio file path on this station)");
  const audio = join(data, "sample.wav");
  await writeFile(audio, "test fixture audio");
  assert.deepEqual(JSON.parse(await control({ device: existingAirplay.id, action: "stream_audio", audio_path: audio })), { ok: true });

  const remoteInput = JSON.parse(await control({ device: existingAndroid.id, action: "remote", args: { key: "select" } }));
  assert.equal(remoteInput.keyCode, 23);
  await access(join(data, "devices/adb-keys/pressed"));
  const savedImage = JSON.parse(await control({ device: existingAndroid.id, action: "screenshot" }));
  assert.equal(savedImage.width, 1);
  assert.equal(savedImage.height, 1);
  assert.equal((await readFile(savedImage.path))[0], 0x89);

  if (process.env.STILLFAIL_TEST_ANDROID_REMOTE === "1") {
    const remoteMember = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id()));
    try { await verifyAndroidRemote({ member: remoteMember.conn, origin: mcpBase, token, data }); }
    finally { remoteMember.conn.close(0, "done"); }
  }

  const rpc = await peer.connect(addr, Buffer.from("stillfail/station/2"), []);
  try {
    const list = await rpc.openBi();
    await list.write(Buffer.from(JSON.stringify({ workspace: "team", request: { method: "devices.list", workspace: "other" } }) + "\n"));
    await list.finish();
    assert.deepEqual((await head(list)).result, { devices: [serial, existingAirplay, existingAndroid] });
  } finally {
    rpc.close(0, "done");
  }

  const device = await peer.connect(addr, Buffer.from("stillfail/http/1"), []);
  try {
    const rawAdb = await device.openBi();
    const adbHead = JSON.stringify({ workspace: "team", device: existingAndroid.id, session: "test", tcp: true });
    await rawAdb.write(Buffer.from(adbHead + "\n00"));
    assert.equal((await head(rawAdb)).status, 200);
    await rawAdb.write(Buffer.from("0chost:version"));
    await rawAdb.finish();
    const adbChunks = [];
    for (;;) {
      const chunk = await rawAdb.read();
      if (!chunk) break;
      adbChunks.push(chunk);
    }
    assert.equal(Buffer.concat(adbChunks).toString(), "OKAY00040029");

    const adbFrame = command => Buffer.from(command.length.toString(16).padStart(4, "0") + command);
    const adbRequest = async (command, service) => {
      const stream = await device.openBi();
      await stream.write(Buffer.from(adbHead + "\n"));
      assert.equal((await head(stream)).status, 200);
      await stream.write(adbFrame(command));
      const body = [];
      if (service) {
        const bound = await stream.read();
        assert.equal(String(bound), "OKAY");
        await stream.write(adbFrame(service));
      }
      await stream.finish();
      for (;;) {
        const chunk = await stream.read();
        if (!chunk) break;
        body.push(chunk);
      }
      return Buffer.concat(body).toString();
    };
    assert.equal(await adbRequest("host-serial:192.0.2.21:5555:get-state"), "OKAY0006device");
    assert.equal(await adbRequest("host:transport:192.0.2.21:5555", "shell:echo fixture"), "OKAYfixture");
    for (const command of ["host:devices", "host:transport-any", "host:transport:192.0.2.22:5555", "host-serial:192.0.2.22:5555:get-state"]) {
      assert.match(await adbRequest(command), /^FAIL[0-9A-F]{4}ADB request is outside this device grant$/);
    }
    assert.match(await adbRequest("host:transport:192.0.2.21:5555", "host:transport:192.0.2.22:5555"), /^FAIL/);
    const deviceHttp = async (method, path, body, headers = {}, selected = existingAirplay) => {
      const stream = await device.openBi();
      await stream.write(Buffer.from(JSON.stringify({ workspace: "team", device: selected.id, session: "test", tcp: true }) + "\n"));
      assert.equal((await head(stream)).status, 200);
      const lines = [method + " " + path + " HTTP/1.1", "Host: 127.0.0.1:7340", "Connection: close"];
      if (body !== undefined) lines.push("Content-Length: " + body.length);
      for (const [k, v] of Object.entries(headers)) lines.push(k + ": " + v);
      await stream.write(Buffer.from(lines.join("\r\n") + "\r\n\r\n"));
      if (body !== undefined) await stream.write(body);
      await stream.finish();
      const chunks = [];
      for (;;) {
        const chunk = await stream.read();
        if (!chunk) break;
        chunks.push(chunk);
      }
      const response = Buffer.concat(chunks);
      const at = response.indexOf("\r\n\r\n");
      assert.ok(at > 0, String(response));
      const responseHead = response.subarray(0, at).toString("utf8");
      const status = Number(responseHead.slice(9, 12));
      const data = response.subarray(at + 4);
      return /content-type: image\/png/i.test(responseHead)
        ? { status, body: data, headers: responseHead }
        : { status, body: JSON.parse(data) };
    };
    const status = await deviceHttp("GET", "/status");
    assert.equal(status.status, 200, JSON.stringify(status));
    assert.equal(status.body.result.identifier, "AA:BB:CC:DD:EE:FF");
    const rejected = await deviceHttp("POST", "/action", Buffer.from('{"action":"stream_audio"}'));
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error.code, "invalid_params");
    const streamed = await deviceHttp("POST", "/stream-audio", Buffer.from("test fixture audio"), { "x-filename": "sample.wav" });
    assert.deepEqual(streamed, { status: 200, body: { ok: true, result: { ok: true } } });
    assert.equal((await deviceHttp("GET", "/action")).status, 404);
    const androidStatus = await deviceHttp("GET", "/status", undefined, {}, existingAndroid);
    assert.equal(androidStatus.status, 200, JSON.stringify(androidStatus));
    assert.equal(androidStatus.body.result.model, "Android TV fixture");
    const screenshot = await deviceHttp("POST", "/screenshot", undefined, {}, existingAndroid);
    assert.equal(screenshot.status, 200, JSON.stringify(screenshot));
    assert.match(screenshot.headers, /x-image-width: 1\r?\n/i);
    assert.deepEqual(screenshot.body, await readFile(savedImage.path));
    const wrongShot = await deviceHttp("POST", "/action", Buffer.from('{"action":"screenshot"}'), {}, existingAndroid);
    assert.equal(wrongShot.status, 400, JSON.stringify(wrongShot));
    assert.equal(wrongShot.body.error.code, "invalid_params");
    const probe = await device.openBi();
    await probe.write(Buffer.from(JSON.stringify({ workspace: "team", device: serial.id, session: "test", tcp: true, probe: true }) + "\n"));
    await probe.finish();
    assert.equal((await head(probe)).status, 200);
    const stream = await device.openBi();
    await stream.write(Buffer.from(JSON.stringify({ workspace: "team", device: serial.id, session: "test", tcp: true }) + "\n"));
    assert.equal((await head(stream)).status, 200);
    await stream.write(Buffer.from("serial-round-trip"));
    assert.equal((await stream.read())?.toString(), "PTY:serial-round-trip");
    const sttyFlag = process.platform === "darwin" ? "-f" : "-F";
    assert.match(execFileSync("stty", [sttyFlag, serialPath, "-a"], { encoding: "utf8" }), /\b9600\b/);
    const remove = path => "/devices/" + path;
    const unauthorized = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id(), "member", {
      sub: "user-chen", email: "chen@example.com",
    }));
    try {
      assert.equal((await adminCall(unauthorized.conn, "DELETE", remove(serial.id))).status, 403);
    } finally {
      unauthorized.conn.close(0, "done");
    }
    const owner = await openAdminConn(peer, id, addr.ips[0], signMemberJwt("team", peer.id(), "member"));
    try {
      assert.equal((await adminCall(owner.conn, "DELETE", remove(other.id))).status, 404);
      const response = await adminCall(owner.conn, "DELETE", remove(serial.id));
      assert.equal(response.status, 200, response.body);
      assert.deepEqual(JSON.parse(response.body), { ok: true });
      await assert.rejects(access(serialCredential), { code: "ENOENT" });
      const listed = await adminCall(owner.conn, "GET", "/devices");
      assert.equal(listed.status, 200, listed.body);
      assert.deepEqual(JSON.parse(listed.body).devices.map(device => device.id), [existingAirplay.id, existingAndroid.id]);
      const removed = await device.openBi();
      await removed.write(Buffer.from(JSON.stringify({ workspace: "team", device: serial.id, session: "test", tcp: true, probe: true }) + "\n"));
      await removed.finish();
      assert.equal((await head(removed)).status, 404);
      const end = await stream.read().catch(error => error);
      assert.ok(end === null || end === undefined || end instanceof Error, "deletion must cut the active stream");
    } finally {
      owner.conn.close(0, "done");
    }
  } finally {
    device.close(0, "done");
  }
} finally {
  if (station) assert.deepEqual(await stop(station, stationExit), [0, null]);
  if (front) await front.close();
  if (pty) await stop(pty, ptyExit);
  if (display) await display.close();
  tv?.close();
  if (peer) await peer.close();
  for (const ws of cloud.clients) ws.terminate();
  cloud.close();
  server.close();
  browserPages.close();
  sitePasskey?.server.close();
  await rm(data, { recursive: true, force: true });
}
