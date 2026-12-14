// Black-box HTTP member-door parity tests (Batch 10): devices CRUD, scan & pairing routes
// (corresponds to station/test/devices.test.ts: GET /devices, POST /devices, DELETE /devices/:id,
// POST /devices/scan, POST /devices/pair/{start,finish,cancel}, POST /devices/:id/pair,
// RBAC, validation & cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const PEER_HTTP_ALPN = Buffer.from("stillfail/http/1");

test("blackbox HTTP: /devices CRUD, scan & pair routes enforce RBAC, validation, 404 & workspace isolation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /devices returns structured device list for owner, viewer, and joined workspace.
    const d1 = await ask(homeOwner, "GET", "/devices");
    assert.equal(d1.status, 200, d1.text);
    assert.ok(Array.isArray(d1.json?.devices), d1.text);
    assert.equal(d1.json.devices.length, 0);
    const dV = await ask(homeViewer, "GET", "/devices");
    assert.equal(dV.status, 200, dV.text);
    assert.ok(Array.isArray(dV.json?.devices), dV.text);
    const d2 = await ask(joinedOwner, "GET", "/devices");
    assert.equal(d2.status, 200, d2.text);
    assert.ok(Array.isArray(d2.json?.devices), d2.text);

    // 2. Viewer refused 403 on all device mutations.
    assert.equal((await ask(homeViewer, "POST", "/devices", {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/devices/no-such")).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/scan", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/pair/start", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/pair/finish", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/pair/cancel", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/no-such/pair", {})).status, 403);

    // 3. Owner validation errors -> 400/422 and unknown device -> 404.
    const badJson = await ask(homeOwner, "POST", "/devices", "{bad");
    assert.ok(badJson.status === 400 || badJson.status === 422, badJson.text);
    const emptyDev = await ask(homeOwner, "POST", "/devices", {});
    assert.ok(emptyDev.status === 400 || emptyDev.status === 422, emptyDev.text);
    assert.equal((await ask(homeOwner, "DELETE", "/devices/no-such")).status, 404);
    for (const pStep of ["start", "finish"]) {
      const rp = await ask(homeOwner, "POST", `/devices/pair/${pStep}`, {});
      assert.ok(rp.status === 400 || rp.status === 422 || rp.status === 404, `pair/${pStep}: ${rp.status} ${rp.text}`);
    }
    const rCancel = await ask(homeOwner, "POST", "/devices/pair/cancel", {});
    assert.equal(rCancel.status, 200, rCancel.text);
    const pairOne = await ask(homeOwner, "POST", "/devices/no-such/pair", {});
    assert.ok(pairOne.status === 404 || pairOne.status === 400 || pairOne.status === 422, pairOne.text);

    // 3b. AirPlay pyatv_missing handling when pyatv is unavailable in PATH/PYTHONPATH.
    const scanMissing = await ask(homeOwner, "POST", "/devices/scan", { kind: "airplay", timeoutMs: 500 });
    assert.equal(scanMissing.status, 200, scanMissing.text);
    assert.equal(scanMissing.json?.env?.ready, false, scanMissing.text);
    assert.deepEqual(scanMissing.json?.candidates, []);
    const pairMissing = await ask(homeOwner, "POST", "/devices/pair/start", {
      kind: "airplay",
      identifier: "AA:BB:CC:DD:EE:FF",
      protocols: ["airplay"],
    });
    assert.equal(pairMissing.status, 503, pairMissing.text);
    assert.equal(pairMissing.json?.code, "pyatv_missing", pairMissing.text);

    // 4. Non-empty device CRUD, validation, duplicate-name rejection, cross-workspace isolation & MCP device_list/device_use.
    const camSrv = createServer((sock) => sock.on("data", (c) => sock.write(c.toString().toUpperCase())));
    await new Promise<void>((r) => camSrv.listen(0, "127.0.0.1", r));
    const camPort = (camSrv.address() as AddressInfo).port;
    try {
      const addCam = await ask(homeOwner, "POST", "/devices", { name: "cam", kind: "tcp", target: `127.0.0.1:${camPort}` });
      assert.equal(addCam.status, 200, addCam.text);
      const camId = addCam.json?.id ?? addCam.json?.device?.id;
      assert.match(String(camId), /^[0-9a-f]{16}$/, addCam.text);

      // Case-insensitive duplicate name & invalid kinds/targets rejected.
      const dup = await ask(homeOwner, "POST", "/devices", { name: "CAM", kind: "tcp", target: "10.0.0.1:80" });
      assert.ok(dup.status >= 400 && dup.status < 500, dup.text);
      assert.match(dup.text, /named CAM is attached here already/);
      assert.deepEqual(dup.json?.errorCode, { key: "station.refused.device.nameTaken", args: { name: "CAM" } }, dup.text);
      for (const bad of [
        { name: "bad1", kind: "tcp", target: "nohost", key: "station.refused.device.tcpTarget" },
        { name: "bad2", kind: "usb", target: "a", key: "station.refused.device.badDetails" },
        { name: "bad3", kind: "serial", target: "ttyUSB0", key: "station.refused.device.serialTarget" },
        { name: "bad4", kind: "serial", target: "/dev/ttyUSB0", baud: 7, key: "station.refused.device.badDetails" },
      ] as { name: string; kind: string; target: string; baud?: number; key?: string }[]) {
        const { key, ...spec } = bad;
        const rb = await ask(homeOwner, "POST", "/devices", spec);
        assert.ok(rb.status === 400 || rb.status === 422, `${bad.name}: ${rb.status} ${rb.text}`);
        assert.equal(rb.json?.errorCode?.key, key, `${bad.name}: ${rb.text}`);
      }

      const addBoard = await ask(homeOwner, "POST", "/devices", { name: "board", kind: "serial", target: "/dev/ttyUSB0", baud: 9600 });
      assert.equal(addBoard.status, 200, addBoard.text);
      const addPixel = await ask(homeOwner, "POST", "/devices", { name: "pixel", kind: "adb", target: "R5CT1234" });
      assert.equal(addPixel.status, 200, addPixel.text);

      // Non-empty cross-workspace isolation: w1 owner & viewer see 3 devices; w2 sees 0 and cannot delete w1's device.
      const listW1 = await ask(homeOwner, "GET", "/devices");
      assert.deepEqual(listW1.json.devices.map((d: any) => d.name).sort(), ["board", "cam", "pixel"]);
      const listW1V = await ask(homeViewer, "GET", "/devices");
      assert.deepEqual(listW1V.json.devices.map((d: any) => d.name).sort(), ["board", "cam", "pixel"]);
      const listW2 = await ask(joinedOwner, "GET", "/devices");
      assert.deepEqual(listW2.json.devices, [], listW2.text);
      assert.equal((await ask(joinedOwner, "DELETE", `/devices/${camId}`)).status, 404);

      // Live MCP device_list & device_use on w1 session.
      const made = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Devices Chat" });
      assert.equal(made.status, 200, made.text);
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const tok = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
      db.close();
      const mcpPort = await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, station.err) as number;
      const mcpCall = (id: number, method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve, reject) => {
          const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
          const req = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
            let out = "";
            res.on("data", (d) => (out += d));
            res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } });
          });
          req.on("error", reject);
          req.end(payload);
        });
      const listed = await mcpCall(1, "tools/call", { name: "device_list", arguments: {} });
      const listJson = JSON.parse(listed.result?.content?.[0]?.text ?? "{}");
      assert.deepEqual((listJson.devices ?? []).map((d: any) => d.name).sort(), ["board", "cam", "pixel"], JSON.stringify(listed));
      assert.ok(Array.isArray(listJson.phones), JSON.stringify(listed));

      // Owner deletes cam -> 200 and removed from both GET /devices and MCP device_list.
      const delCam = await ask(homeOwner, "DELETE", `/devices/${camId}`);
      assert.equal(delCam.status, 200, delCam.text);
      const listAfter = await ask(homeOwner, "GET", "/devices");
      assert.deepEqual(listAfter.json.devices.map((d: any) => d.name).sort(), ["board", "pixel"]);
      const listedAfter = await mcpCall(2, "tools/call", { name: "device_list", arguments: {} });
      const listAfterJson = JSON.parse(listedAfter.result?.content?.[0]?.text ?? "{}");
      assert.deepEqual((listAfterJson.devices ?? []).map((d: any) => d.name).sort(), ["board", "pixel"], JSON.stringify(listedAfter));

      // Fail-closed ancestor validation: if <data>/devices is a regular file (ENOTDIR), DELETE /devices/:id must return 500.
      const boardId = addBoard.json?.id ?? addBoard.json?.device?.id;
      writeFileSync(join(a.data, "devices"), "not-a-directory");
      const delBadAncestor = await ask(homeOwner, "DELETE", `/devices/${boardId}`);
      assert.equal(delBadAncestor.status, 500, `regular file at <data>/devices must fail closed 500: ${delBadAncestor.text}`);
    } finally {
      camSrv.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

function parsePeerHttp(raw: Buffer): { status: number; body: Buffer; json: any } {
  const sep = raw.indexOf("\r\n\r\n");
  assert.ok(sep > 0, `expected HTTP reply, got: ${raw.toString("utf8", 0, 200)}`);
  const status = Number(raw.subarray(0, sep).toString("latin1").split("\r\n")[0]!.split(" ")[1]);
  const body = raw.subarray(sep + 4);
  let json: any = null;
  try { json = JSON.parse(body.toString("utf8")); } catch {}
  return { status, body, json };
}

async function peerDeviceHttp(
  peerConn: Connection,
  workspace: string,
  deviceId: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  payload?: Buffer,
): Promise<{ status: number; body: Buffer; json: any }> {
  const stream = await peerConn.openBi();
  await writeLine(stream, { workspace, device: deviceId, session: "s-dev", tcp: true });
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head?.status, 200, `peer device tunnel refused: ${JSON.stringify(head)}`);
  const body = payload ?? Buffer.alloc(0);
  const hdrLines = Object.entries({ Host: "127.0.0.1", "Content-Length": String(body.length), Connection: "close", ...headers })
    .map(([k, v]) => `${k}: ${v}`)
    .join("\r\n");
  await stream.write(Buffer.from(`${method} ${path} HTTP/1.1\r\n${hdrLines}\r\n\r\n`, "ascii"));
  if (body.length > 0) await stream.write(body);
  await stream.finish();
  return parsePeerHttp(await reader.rest());
}

function writeMockPyatv(dir: string, audioLogFile: string, controlLogFile: string): void {
  const pkg = join(dir, "pyatv");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "const.py"), `
from enum import Enum
__version__ = "0.16.99-mock"
class Protocol(Enum):
    AirPlay = 1
    Companion = 2
    RAOP = 3
class PairingRequirement(Enum):
    Mandatory = 1
    Optional = 2
    NotNeeded = 3
    Unsupported = 4
    Disabled = 5
class InputAction(Enum):
    SingleTap = 0
    DoubleTap = 1
    Hold = 2
class FeatureState(Enum):
    Available = 1
    Unavailable = 2
`);
  writeFileSync(join(pkg, "exceptions.py"), `
class AuthenticationError(Exception):
    pass
class NotSupportedError(Exception):
    pass
`);
  writeFileSync(join(pkg, "__init__.py"), `
import json
from types import SimpleNamespace
from . import const, exceptions

AUDIO_LOG = ${JSON.stringify(audioLogFile)}
CONTROL_LOG = ${JSON.stringify(controlLogFile)}

class _FakeService:
    def __init__(self, protocol, pairing):
        self.protocol = protocol
        self.pairing = pairing
        self.credentials = None

class _FakeConfig:
    def __init__(self, ident="AA:BB:CC:DD:EE:FF", addr="192.168.1.50"):
        self.identifier = ident
        self.all_identifiers = [ident]
        self.name = "Living Room TV"
        self.address = addr
        self.services = [
            _FakeService(const.Protocol.AirPlay, const.PairingRequirement.Mandatory),
            _FakeService(const.Protocol.Companion, const.PairingRequirement.Mandatory),
            _FakeService(const.Protocol.RAOP, const.PairingRequirement.NotNeeded),
        ]
        self.device_info = SimpleNamespace(model_str="Apple TV 4K", model="AppleTV4K", operating_system="tvOS", version="18.0")
        self.creds = {}
    def set_credentials(self, proto, cred):
        self.creds[proto] = cred

class _FakePairing:
    def __init__(self, proto):
        self.device_provides_pin = True
        self._pin = None
        self.has_paired = False
        self.service = SimpleNamespace(credentials=f"mock-cred-{proto.name.lower()}")
    async def begin(self):
        pass
    def pin(self, pin):
        self._pin = pin
    async def finish(self):
        if self._pin != "4321":
            raise exceptions.AuthenticationError("wrong PIN")
        self.has_paired = True
    async def close(self):
        pass

class _FakeATV:
    def __init__(self, creds):
        self._creds = creds
        with open(CONTROL_LOG, "a") as out:
            out.write(json.dumps({"hasCreds": len(creds) > 0, "credKeys": sorted([k.name.lower() for k in creds.keys()])}) + "\\n")
        self.power = SimpleNamespace(power_state=SimpleNamespace(name="On"), turn_on=self._noop, turn_off=self._noop)
        self.metadata = SimpleNamespace(app=SimpleNamespace(name="TV", identifier="com.apple.TVWatchList"), playing=self._playing)
        self.features = SimpleNamespace(all_features=lambda: {"Play": SimpleNamespace(state=const.FeatureState.Available)})
        self.remote_control = SimpleNamespace(play_pause=self._noop, volume_up=self._noop, set_position=self._noop)
        self.apps = SimpleNamespace(app_list=self._apps, launch_app=self._noop)
        self.audio = SimpleNamespace(volume=40.0, set_volume=self._noop)
        self.keyboard = SimpleNamespace(text_set=self._noop, text_append=self._noop, text_clear=self._noop)
        self.stream = SimpleNamespace(play_url=self._noop, stream_file=self._stream_file)
    async def _noop(self, *args, **kwargs):
        return None
    async def _playing(self):
        return SimpleNamespace(title="Demo", artist="Artist", album="Album", media_type=SimpleNamespace(name="Video"), device_state=SimpleNamespace(name="Playing"), position=12, total_time=120)
    async def _apps(self):
        return [SimpleNamespace(name="YouTube", identifier="com.google.ios.youtube")]
    async def _stream_file(self, path):
        with open(path, "rb") as f:
            data = f.read()
        with open(AUDIO_LOG, "w") as out:
            json.dump({"path": path, "bytes": len(data), "head": data[:16].decode("latin1"), "hasCreds": len(self._creds) > 0, "credKeys": sorted([k.name.lower() for k in self._creds.keys()])}, out)
    def close(self):
        pass

async def scan(loop, **kwargs):
    ident = kwargs.get("identifier")
    if ident == "11:22:33:44:55:66":
        return [_FakeConfig("11:22:33:44:55:66", "192.168.1.99")]
    return [_FakeConfig()]

async def pair(config, proto, loop):
    return _FakePairing(proto)

async def connect(config, loop):
    return _FakeATV(config.creds)
`);
}

test("blackbox HTTP: multi-station AirPlay pairing/rebind/credentials, mesh control/audio upload & multi-device routing", { skip: skip || process.platform === "win32", timeout: 60000 }, async () => {
  const pyatvDir = fresh("mock-pyatv");
  const audioLogFile = join(pyatvDir, "audio-log.json");
  const controlLogFile = join(pyatvDir, "control-log.jsonl");
  writeFileSync(controlLogFile, "");
  writeMockPyatv(pyatvDir, audioLogFile, controlLogFile);

  const camSrv = createServer((sock) => sock.on("data", (c) => sock.write(c.toString().toUpperCase())));
  await new Promise<void>((r) => camSrv.listen(0, "127.0.0.1", r));
  const camPort = (camSrv.address() as AddressInfo).port;

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  mkdirSync(join(a.app, "station"), { recursive: true });
  copyFileSync(join(REPO_ROOT, "station/assets/devices/airplay-worker.py"), join(a.app, "station/airplay-worker.py"));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const ownerEp = await bound();
  const peerEp = await bound();
  const peers = [
    { id: a.id, name: "LivingRoomHost", ips: [] as string[] },
    { id: peerEp.id(), name: "Here", ips: [] as string[] },
  ];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "LivingRoomHost",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Other", name: "LivingRoomHost", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: `${binOf("a-reply")}:/usr/local/bin:/usr/bin:/bin`,
    PYTHONPATH: pyatvDir,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const station = await launch(a.data, a.app, env);
  const w2Eps: Awaited<ReturnType<typeof bound>>[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(ownerEp, a.id, at, signMemberJwt("w1", ownerEp.id(), "owner", { sub: "u-lin", email: "lin@example.com" }));
    assert.ok(owner.helloReply.ok);
    const peerConn = await peerEp.connect({ id: a.id, relays: [], ips: [at] }, PEER_HTTP_ALPN);

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Empty MCP device_list directs agents to request Android phones via device_use
    const chat = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Empty Devices" });
    assert.equal(chat.status, 200, chat.text);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const tok = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(chat.json.key) as { token: string }).token;
    db.close();
    const mcpPort = await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, station.err) as number;
    const emptyList = await new Promise<any>((resolve, reject) => {
      const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "device_list", arguments: {} } });
      const req = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
        let out = "";
        res.on("data", (d) => (out += d));
        res.on("end", () => resolve(JSON.parse(out)));
      });
      req.on("error", reject);
      req.end(payload);
    });
    const emptyText = emptyList.result?.content?.[0]?.text ?? "";
    assert.match(emptyText, /device_use/);
    assert.match(emptyText, /owner-email/);
    assert.match(emptyText, /does not appear here beforehand/);

    // 2. AirPlay scan via real airplay-worker.py + mock pyatv
    const scanned = await ask("POST", "/devices/scan", { kind: "airplay", timeoutMs: 1000 });
    assert.equal(scanned.status, 200, scanned.text);
    assert.equal(scanned.json.env.ready, true);
    assert.equal(scanned.json.candidates[0].identifier, "AA:BB:CC:DD:EE:FF");

    // 3. Multi-protocol AirPlay pairing: wrong PIN fails -> right PIN advances -> skip completes
    const s1 = await ask("POST", "/devices/pair/start", {
      kind: "airplay",
      identifier: "AA:BB:CC:DD:EE:FF",
      address: "192.168.1.50",
      model: "Apple TV 4K",
      protocols: ["airplay", "companion"],
    });
    assert.equal(s1.status, 200, s1.text);
    assert.equal(s1.json.step, 1);
    assert.equal(s1.json.total, 2);
    assert.equal(s1.json.protocol, "airplay");
    assert.equal((await ask("POST", "/devices/pair/finish", { pairId: s1.json.pairId, pin: "9999" })).status, 422);
    const s2 = await ask("POST", "/devices/pair/finish", { pairId: s1.json.pairId, pin: "4321" });
    assert.equal(s2.status, 200, s2.text);
    assert.equal(s2.json.done, false);
    assert.equal(s2.json.step, 2);
    assert.equal(s2.json.protocol, "companion");
    const s3 = await ask("POST", "/devices/pair/finish", { pairId: s1.json.pairId, skip: true });
    assert.equal(s3.status, 200, s3.text);
    assert.equal(s3.json.done, true);
    assert.deepEqual(s3.json.pairedProtocols, ["airplay"]);

    // 3b. No-pairing shortcut (`protocols: []`) completes immediately; explicit cancel invalidates pairId.
    const directPair = await ask("POST", "/devices/pair/start", { kind: "airplay", identifier: "192.168.1.60", protocols: [] });
    assert.equal(directPair.status, 200, directPair.text);
    assert.equal(directPair.json.done, true);
    assert.deepEqual(directPair.json.pairedProtocols, []);
    const cancelStart = await ask("POST", "/devices/pair/start", { kind: "airplay", identifier: "AA:BB:CC:DD:EE:FF", protocols: ["airplay"] });
    assert.equal(cancelStart.status, 200, cancelStart.text);
    assert.equal((await ask("POST", "/devices/pair/cancel", { pairId: cancelStart.json.pairId })).status, 200);
    const finAfterCancel = await ask("POST", "/devices/pair/finish", { pairId: cancelStart.json.pairId, pin: "4321" });
    assert.equal(finAfterCancel.status, 422, finAfterCancel.text);
    assert.equal(finAfterCancel.json?.code, "invalid_pair_id");

    // 4. Duplicate name preserves pairId; renamed retry succeeds and stores 0600 encrypted credentials
    const tcpDev = await ask("POST", "/devices", { name: "Living Room", kind: "tcp", target: `127.0.0.1:${camPort}` });
    assert.equal(tcpDev.status, 200, tcpDev.text);
    const tcpId = tcpDev.json.device.id as string;
    const dup = await ask("POST", "/devices", { name: "Living Room", kind: "airplay", target: "AA:BB:CC:DD:EE:FF", pairId: s1.json.pairId });
    assert.equal(dup.status, 422, dup.text);
    const added = await ask("POST", "/devices", { name: "Living Room TV", kind: "airplay", target: "AA:BB:CC:DD:EE:FF", pairId: s1.json.pairId });
    assert.equal(added.status, 200, added.text);
    const apId = added.json.device.id as string;
    const encFile = join(a.data, "devices", "credentials", `${apId}.enc`);
    assert.ok(existsSync(encFile));
    assert.equal(statSync(encFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(encFile, "utf8").includes("mock-cred-airplay"), false, "ciphertext must hide plaintext");

    // 5. Rebind guards: wrong target -> 422, empty/skipped -> 422, matching target -> 200 replacing creds
    const wrongStart = await ask("POST", "/devices/pair/start", { kind: "airplay", identifier: "11:22:33:44:55:66", address: "192.168.1.99", protocols: ["companion"] });
    assert.equal(wrongStart.status, 200, wrongStart.text);
    await ask("POST", "/devices/pair/finish", { pairId: wrongStart.json.pairId, pin: "4321" });
    const wrongRebind = await ask("POST", `/devices/${apId}/pair`, { pairId: wrongStart.json.pairId });
    assert.equal(wrongRebind.status, 422, wrongRebind.text);
    assert.match(wrongRebind.text, /does not match/);
    // The exact body (`coded()`, not `device_admin_error`): the words, then the code with both addresses.
    assert.equal(wrongRebind.text, JSON.stringify({
      error: "pairing session target (11:22:33:44:55:66) does not match device target (AA:BB:CC:DD:EE:FF)",
      errorCode: { key: "station.refused.device.pairMismatch", args: { pairing: "11:22:33:44:55:66", device: "AA:BB:CC:DD:EE:FF" } },
    }));

    const skipStart = await ask("POST", "/devices/pair/start", { kind: "airplay", identifier: "AA:BB:CC:DD:EE:FF", protocols: ["companion"] });
    await ask("POST", "/devices/pair/finish", { pairId: skipStart.json.pairId, skip: true });
    const emptyRebind = await ask("POST", `/devices/${apId}/pair`, { pairId: skipStart.json.pairId });
    assert.equal(emptyRebind.status, 422, emptyRebind.text);
    assert.match(emptyRebind.text, /no credentials/);
    assert.equal(emptyRebind.text, JSON.stringify({
      error: "re-pairing produced no credentials; existing device credentials were kept",
      errorCode: { key: "station.refused.device.pairNoCredentials" },
    }));

    // Verify failed rebinds preserved original `airplay` credential before succeeding rebind replaces it.
    const preRebindPayload = Buffer.from("ID3-pre-rebind-check-12345");
    const preStream = await peerDeviceHttp(peerConn, "w1", apId, "POST", "/stream-audio", { "Content-Type": "application/octet-stream", "X-Filename": "pre.mp3" }, preRebindPayload);
    assert.equal(preStream.status, 200, preStream.body.toString("utf8"));
    const preLogged = JSON.parse(readFileSync(audioLogFile, "utf8"));
    assert.deepEqual(preLogged.credKeys, ["airplay"], "failed rebinds must preserve original airplay credential");
    assert.equal(existsSync(preLogged.path), false);

    const okStart = await ask("POST", "/devices/pair/start", { kind: "airplay", identifier: "AA:BB:CC:DD:EE:FF", protocols: ["companion"] });
    await ask("POST", "/devices/pair/finish", { pairId: okStart.json.pairId, pin: "4321" });
    const okRebind = await ask("POST", `/devices/${apId}/pair`, { pairId: okStart.json.pairId });
    assert.equal(okRebind.status, 200, okRebind.text);
    assert.deepEqual(okRebind.json.device.protocols, ["companion"]);

    // 6. Cross-station mesh peer tunnel: all 10 AirPlay actions with credential injection, stream_audio 400 guard, /stream-audio upload + cleanup
    writeFileSync(controlLogFile, "");
    const standardActions: [string, Record<string, unknown> | undefined][] = [
      ["status", undefined],
      ["power", { state: "on" }],
      ["remote", { key: "play_pause", press: "single", repeat: 1 }],
      ["apps", undefined],
      ["launch", { app: "YouTube" }],
      ["playing", undefined],
      ["seek", { position: 42 }],
      ["volume", { level: 35 }],
      ["keyboard", { text: "hello", action: "set" }],
      ["play_url", { url: "https://example.com/video.m3u8" }],
    ];
    for (const [action, args] of standardActions) {
      const res = await peerDeviceHttp(peerConn, "w1", apId, "POST", "/action", { "Content-Type": "application/json" }, Buffer.from(JSON.stringify(args ? { action, args } : { action })));
      assert.equal(res.status, 200, `${action}: ${res.body.toString("utf8")}`);
      assert.equal(res.json.ok, true, action);
    }
    const controlLogs = readFileSync(controlLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(controlLogs.length, standardActions.length, "every action must connect through host worker");
    for (const entry of controlLogs) {
      assert.equal(entry.hasCreds, true, "every action must inject stored credentials on host");
      assert.deepEqual(entry.credKeys, ["companion"], "rebound companion credential must be injected");
    }

    const blockedAudio = await peerDeviceHttp(peerConn, "w1", apId, "POST", "/action", { "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ action: "stream_audio", args: { path: "/etc/passwd" } })));
    assert.equal(blockedAudio.status, 400, blockedAudio.body.toString("utf8"));
    assert.match(blockedAudio.body.toString("utf8"), /stream-audio/);

    const audioPayload = Buffer.from("ID3-fake-mp3-audio-payload-1234567890");
    const streamRes = await peerDeviceHttp(peerConn, "w1", apId, "POST", "/stream-audio", { "Content-Type": "application/octet-stream", "X-Filename": "chime.mp3" }, audioPayload);
    assert.equal(streamRes.status, 200, streamRes.body.toString("utf8"));
    const logged = JSON.parse(readFileSync(audioLogFile, "utf8"));
    assert.equal(logged.bytes, audioPayload.length);
    assert.equal(logged.head, "ID3-fake-mp3-aud");
    assert.equal(logged.hasCreds, true, "host must inject decrypted credentials");
    assert.deepEqual(logged.credKeys, ["companion"]);
    assert.equal(existsSync(logged.path), false, "host temp audio file must be unlinked after streaming");

    // 7. Multi-device routing on the same peer connection: TCP device tunnel + 404 for unknown/cross-workspace devices
    const tcpStream = await peerConn.openBi();
    await writeLine(tcpStream, { workspace: "w1", device: tcpId, session: "s-dev", tcp: true });
    const tcpReader = new LineReader(tcpStream);
    assert.equal((await tcpReader.line())?.status, 200);
    await tcpStream.write(Buffer.from("hello", "ascii"));
    await tcpStream.finish();
    assert.equal((await tcpReader.rest()).toString("ascii"), "HELLO");

    const wrongWs = await peerConn.openBi();
    await writeLine(wrongWs, { workspace: "w2", device: apId, session: "s-dev", tcp: true });
    assert.equal((await new LineReader(wrongWs).line())?.status, 404);

    // 8. A station holds 200 devices at most: the 201st attach of the joined workspace w2 (its own count, none yet) is 422 with the limit.
    const w2Ep = await bound();
    w2Eps.push(w2Ep);
    const w2Owner = await openAdminConn(w2Ep, a.id, at, signMemberJwt("w2", w2Ep.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w2Owner.helloReply.ok);
    const attach = async (i: number) => {
      const bytes = Buffer.from(JSON.stringify({ name: `Bulk ${i}`, kind: "tcp", target: `127.0.0.1:${40000 + i}` }));
      const r = await adminRaw(w2Owner.conn, "POST", "/devices", { "content-type": "application/json", "stillfail-lang": "en", "content-length": String(bytes.length) }, bytes);
      return { status: r.status, text: r.body.toString("utf8") };
    };
    for (let i = 0; i < 200; i += 1) {
      const made = await attach(i);
      assert.equal(made.status, 200, `device ${i}: ${made.text}`);
    }
    const over = await attach(200);
    assert.equal(over.status, 422, over.text);
    assert.equal(over.text, JSON.stringify({ error: "a station holds 200 devices at most", errorCode: { key: "station.refused.device.limit", args: { limit: 200 } } }));
  } finally {
    await Promise.all([ownerEp.close(), peerEp.close(), ...w2Eps.map((e) => e.close())]);
    await station.stop();
    camSrv.close();
  }
});
