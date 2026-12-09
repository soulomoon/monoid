// Black-box E2E parity tests for Android TV Remote v2 TLS :6467/:6466 pairing/control,
// certificate pinning, ADB wireless/legacy pairing + rebind merge, manual TCP host probe,
// and single-port 4-byte HTTP + raw ADB demux over real mesh peer device tunnels against
// `stillfail-station-pion` (corresponds to station/test/android-tv.test.ts).
import assert from "node:assert/strict";
import { randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import tls from "node:tls";
import {
  certSha256Hex,
  computePairingSecretHash,
  generateClientCert,
} from "../../../../station/src/devices/android-tv/cert.ts";
import {
  decodePairingMessage,
  decodeRemoteMessage,
  encodeRemoteConfigure,
  frameMessage,
  FrameReader,
  pbBytes,
  pbMessage,
  pbString,
  pbVarint,
} from "../../../../station/src/devices/android-tv/proto.ts";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const PEER_HTTP_ALPN = Buffer.from("stillfail/http/1");

function buildValidPng(width: number, height: number): Buffer {
  const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const crc = Buffer.alloc(4);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([magic, ihdrLen, ihdrType, ihdrData, crc, iend]);
}

function parseHttpReply(raw: Buffer): { status: number; headers: Record<string, string>; body: Buffer } {
  const sep = raw.indexOf("\r\n\r\n");
  assert.ok(sep > 0, `expected HTTP response headers, got: ${raw.toString("utf8", 0, 200)}`);
  const lines = raw.subarray(0, sep).toString("latin1").split("\r\n");
  const status = Number(lines[0]!.split(" ")[1]);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const col = line.indexOf(":");
    if (col > 0) headers[line.slice(0, col).trim().toLowerCase()] = line.slice(col + 1).trim();
  }
  return { status, headers, body: raw.subarray(sep + 4) };
}

async function peerHttpRequest(
  peerConn: Connection,
  workspace: string,
  deviceId: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer; json: any }> {
  const stream = await peerConn.openBi();
  await writeLine(stream, { workspace, device: deviceId, session: "s-atv", tcp: true });
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head?.status, 200, `peer device tunnel refused: ${JSON.stringify(head)}`);
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  const req =
    `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n` +
    (payload.length > 0 ? `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\n` : "Content-Length: 0\r\n") +
    "Connection: close\r\n\r\n";
  await stream.write(Buffer.from(req, "ascii"));
  if (payload.length > 0) await stream.write(payload);
  await stream.finish();
  const parsed = parseHttpReply(await reader.rest());
  let json: any = null;
  try {
    json = JSON.parse(parsed.body.toString("utf8"));
  } catch {}
  return { ...parsed, json };
}

function writeFakeAdbScript(dir: string, stateDir: string, pngB64: string): string {
  const adbPath = join(dir, "adb");
  const script = `#!${process.execPath}
const { createServer } = require("node:net");
const { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const args = process.argv.slice(2);
const stateDir = ${JSON.stringify(stateDir)};
mkdirSync(stateDir, { recursive: true });
appendFileSync(join(stateDir, "adb.log"), args.join(" ") + "\\n");
const pngBytes = Buffer.from(${JSON.stringify(pngB64)}, "base64");

if (args[0] === "server" && args[1] === "nodaemon") {
  const spec = process.env.ADB_SERVER_SOCKET || "";
  if (!spec.startsWith("localfilesystem:")) process.exit(2);
  const sockPath = spec.slice("localfilesystem:".length);
  try { unlinkSync(sockPath); } catch {}
  const srv = createServer((sock) => {
    let buf = Buffer.alloc(0);
    let mode = "host";
    const handle = () => {
      for (;;) {
        if (buf.length < 4) return;
        const len = parseInt(buf.subarray(0, 4).toString("ascii"), 16);
        if (!Number.isFinite(len) || buf.length < 4 + len) return;
        const cmd = buf.subarray(4, 4 + len).toString("utf8");
        buf = buf.subarray(4 + len);
        if (mode === "host") {
          if (cmd === "host:version") {
            sock.write("OKAY00040029");
            sock.end();
            return;
          } else if (cmd.startsWith("host:transport:")) {
            mode = "service";
            sock.write("OKAY");
          } else {
            const msg = "unexpected host cmd: " + cmd;
            sock.write("FAIL" + msg.length.toString(16).padStart(4, "0") + msg);
            sock.end();
            return;
          }
        } else {
          if (cmd === "shell:echo ok") {
            sock.write("OKAYok\\n");
            sock.end();
            return;
          } else {
            const msg = "unknown service";
            sock.write("FAIL" + msg.length.toString(16).padStart(4, "0") + msg);
            sock.end();
            return;
          }
        }
      }
    };
    sock.on("data", (c) => { buf = Buffer.concat([buf, c]); handle(); });
  });
  srv.listen(sockPath);
  process.on("SIGTERM", () => { srv.close(); process.exit(0); });
  process.on("SIGINT", () => { srv.close(); process.exit(0); });
} else if (args[0] === "pair") {
  let stdin = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (stdin += d));
  process.stdin.on("end", () => {
    const pin = stdin.trim();
    if (pin !== "123456") {
      process.stdout.write("Failed: Wrong password\\n");
      process.exit(1);
    }
    process.stdout.write("Successfully paired to " + args[1] + "\\n");
    process.exit(0);
  });
} else if (args[0] === "connect") {
  process.stdout.write("connected to " + args[1] + "\\n");
  process.exit(0);
} else if (args[0] === "-s" && args[2] === "get-state") {
  const serial = args[1];
  const flagFile = join(stateDir, "unauth_" + serial.replace(/[^a-zA-Z0-9]/g, "_"));
  if (serial.endsWith(":5555") && !existsSync(flagFile)) {
    writeFileSync(flagFile, "1");
    process.stderr.write("error: device unauthorized.\\n");
    process.exit(1);
  }
  process.stdout.write("device\\n");
  process.exit(0);
} else if (args[0] === "-s" && args[2] === "exec-out" && args[3] === "screencap") {
  if (existsSync(join(stateDir, "bad-png"))) {
    process.stdout.write(Buffer.from("not a png"));
  } else {
    process.stdout.write(pngBytes);
  }
  process.exit(0);
} else if (args[0] === "-s" && args[2] === "shell") {
  const cmd = args.slice(3).join(" ");
  if (cmd === "getprop ro.product.model") process.stdout.write("Xiaomi Mi Box S\\n");
  else if (cmd === "getprop ro.product.manufacturer") process.stdout.write("Xiaomi\\n");
  else if (cmd === "getprop ro.build.version.release") process.stdout.write("12\\n");
  else if (cmd === "dumpsys power") process.stdout.write("mWakefulness=Awake\\n");
  else if (cmd === "dumpsys window displays") process.stdout.write("mCurrentFocus=Window{1 u0 com.google.android.youtube.tv/Main}\\n");
  else if (cmd.startsWith("cmd media_session volume")) process.stdout.write("volume is 8 in range [0..15]\\n");
  else if (cmd === "pm list packages -3") process.stdout.write("package:com.netflix.ninja\\npackage:com.google.android.youtube.tv\\n");
  else process.stdout.write("ok\\n");
  process.exit(0);
} else {
  process.exit(0);
}
`;
  writeFileSync(adbPath, script, "utf8");
  chmodSync(adbPath, 0o755);
  return adbPath;
}

test("blackbox HTTP: Android TV Remote v2 TLS :6467/:6466 pairing/control, cert pinning, ADB rebind & 4-byte HTTP+ADB demux", { skip, timeout: 60000 }, async () => {
  const serverCert = await generateClientCert({ commonName: "Shield TV" });
  const serverX509 = new X509Certificate(serverCert.certPem);
  const altCert = await generateClientCert({ commonName: "Rogue TV" });
  const pinSuffix = Buffer.from([0x3f, 0x9c]);
  let expectedPin = "";

  // 1. Mock Remote v2 Pairing TLS server (:6467)
  const pairServer = tls.createServer(
    { key: serverCert.keyPem, cert: serverCert.certPem, requestCert: true, rejectUnauthorized: false },
    (sock) => {
      const reader = new FrameReader();
      sock.on("data", (chunk: Buffer) => {
        for (const frame of reader.push(chunk)) {
          const msg = decodePairingMessage(frame);
          if (msg.kind === "pairing_request") {
            const ack = Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbMessage(11, [pbString(1, "NVIDIA Shield TV")])]);
            sock.write(frameMessage(ack));
          } else if (msg.kind === "pairing_option") {
            const opt = Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbMessage(20, [pbVarint(3, 2)])]);
            sock.write(frameMessage(opt));
          } else if (msg.kind === "pairing_configuration") {
            const peer = sock.getPeerCertificate(false);
            const hash = computePairingSecretHash({ clientCert: peer.raw, serverCert: serverX509, pinSuffix });
            expectedPin = Buffer.from([hash[0]!, pinSuffix[0]!, pinSuffix[1]!]).toString("hex").toUpperCase();
            const ack = Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbMessage(31, [])]);
            sock.write(frameMessage(ack));
          } else if (msg.kind === "pairing_secret") {
            const peer = sock.getPeerCertificate(false);
            const hash = computePairingSecretHash({ clientCert: peer.raw, serverCert: serverX509, pinSuffix });
            const ok = msg.secret !== undefined && msg.secret.equals(hash);
            const ack = Buffer.concat([pbVarint(1, 2), pbVarint(2, ok ? 200 : 402), pbMessage(41, [pbBytes(1, hash)])]);
            sock.write(frameMessage(ack));
          }
        }
      });
    },
  );
  await new Promise<void>((r) => pairServer.listen(0, "127.0.0.1", r));
  const pairPort = (pairServer.address() as AddressInfo).port;

  // 2. Mock Remote v2 Control TLS server (:6466)
  const receivedActions: string[] = [];
  let activeRemoteServer = tls.createServer(
    { key: serverCert.keyPem, cert: serverCert.certPem, requestCert: true, rejectUnauthorized: false },
    (sock) => {
      const reader = new FrameReader();
      sock.write(frameMessage(encodeRemoteConfigure({ model: "NVIDIA Shield TV", vendor: "NVIDIA" })));
      sock.on("data", (chunk: Buffer) => {
        for (const frame of reader.push(chunk)) {
          const msg = decodeRemoteMessage(frame);
          if (msg.kind === "remote_configure") {
            sock.write(frameMessage(pbMessage(8, [pbVarint(1, 77)])));
            sock.write(frameMessage(pbMessage(2, [pbVarint(1, 622)])));
          } else if (msg.kind === "remote_ping_response") {
            receivedActions.push(`pong:${msg.val1}`);
          } else if (msg.kind === "remote_set_active") {
            sock.write(frameMessage(pbMessage(40, [pbVarint(1, 1)])));
            sock.write(frameMessage(pbMessage(50, [pbString(3, "Shield"), pbVarint(6, 15), pbVarint(7, 9), pbVarint(8, 0)])));
          } else if (msg.kind === "remote_key_inject") {
            receivedActions.push(`key:${msg.keyCode}:${msg.direction}`);
          } else if (msg.kind === "remote_app_link_launch_request") {
            receivedActions.push(`launch:${msg.appLink}`);
          } else if (msg.kind === "remote_ime_batch_edit") {
            receivedActions.push(`ime:${msg.text ?? ""}`);
          }
        }
      });
    },
  );
  await new Promise<void>((r) => activeRemoteServer.listen(0, "127.0.0.1", r));
  const remotePort = (activeRemoteServer.address() as AddressInfo).port;

  // 3. Ephemeral TCP server for manual host probe test
  const probeSrv = createTcpServer((s) => s.end());
  await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", r));
  const probePort = (probeSrv.address() as AddressInfo).port;

  const pngBytes = buildValidPng(1280, 720);
  const adbBinDir = fresh("adb-bin");
  const adbStateDir = fresh("adb-state");
  writeFakeAdbScript(adbBinDir, adbStateDir, pngBytes.toString("base64"));

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const ownerEp = await bound();
  const peerEp = await bound();
  const peers = [
    { id: a.id, name: "a", ips: [] as string[] },
    { id: peerEp.id(), name: "peer-b", ips: [] as string[] },
  ];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] as unknown[] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: `${adbBinDir}:${binOf("a-reply")}`,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const station = await launch(a.data, a.app, env);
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

    // A. Manual TCP host scan probes ephemeral port
    const scanned = await ask("POST", "/devices/scan", { kind: "android_tv", host: `127.0.0.1:${probePort}`, timeoutMs: 1000 });
    assert.equal(scanned.status, 200, scanned.text);
    assert.equal(scanned.json.candidates.length, 1, scanned.text);
    assert.equal(scanned.json.candidates[0].adbPort, probePort);
    assert.equal(scanned.json.env.adbAvailable, true);

    // B. Remote v2 TLS :6467 pairing: wrong PIN keeps session alive -> valid PIN succeeds
    const s1 = await ask("POST", "/devices/pair/start", {
      kind: "android_tv",
      identifier: "127.0.0.1",
      protocols: ["atv_remote"],
      pairPort,
      remotePort,
    });
    assert.equal(s1.status, 200, s1.text);
    assert.equal(s1.json.done, false);
    assert.ok(String(s1.json.pairId).startsWith("atv_"), s1.text);
    assert.match(expectedPin, /^[0-9A-F]{6}$/);

    const wrongFirstByte = ((parseInt(expectedPin.slice(0, 2), 16) ^ 0xff) & 0xff).toString(16).toUpperCase().padStart(2, "0");
    const badPin = await ask("POST", "/devices/pair/finish", { pairId: s1.json.pairId, pin: `${wrongFirstByte}${expectedPin.slice(2)}` });
    assert.equal(badPin.status, 422, badPin.text);
    assert.equal(badPin.json.code, "invalid_pin");

    const okPin = await ask("POST", "/devices/pair/finish", { pairId: s1.json.pairId, pin: expectedPin });
    assert.equal(okPin.status, 200, okPin.text);
    assert.equal(okPin.json.done, true);
    assert.equal(okPin.json.model, "NVIDIA Shield TV");
    assert.deepEqual(okPin.json.pairedProtocols, ["atv_remote"]);

    // C. Duplicate name preserves pairId; renamed retry succeeds and writes 0600 encrypted credentials
    const existing = await ask("POST", "/devices", { name: "Shield TV", kind: "tcp", target: "10.0.0.2:80" });
    assert.equal(existing.status, 200, existing.text);
    const dupAdd = await ask("POST", "/devices", { name: "Shield TV", kind: "android_tv", target: "127.0.0.1", pairId: s1.json.pairId });
    assert.equal(dupAdd.status, 422, dupAdd.text);
    const added = await ask("POST", "/devices", { name: "Living Room Shield", kind: "android_tv", target: "127.0.0.1", pairId: s1.json.pairId });
    assert.equal(added.status, 200, added.text);
    const tvId = added.json.device.id as string;
    assert.equal(added.json.device.model, "NVIDIA Shield TV");
    assert.deepEqual(added.json.device.protocols, ["atv_remote"]);
    assert.equal(added.json.device.paired, true);

    const encFile = join(a.data, "devices", "credentials", `${tvId}.enc`);
    assert.ok(existsSync(encFile), "encrypted credential file must exist");
    if (process.platform !== "win32") assert.equal(statSync(encFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(encFile, "utf8").includes(certSha256Hex(serverX509)), false, "ciphertext must not leak plaintext");

    // D. Remote v2 TLS :6466 control over mesh peer tunnel: status (ping->pong), remote, launch, keyboard
    const st = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/action", { action: "status" });
    assert.equal(st.status, 200, st.body.toString("utf8"));
    assert.equal(st.json.ok, true, st.body.toString("utf8"));
    assert.equal(st.json.result.online, true);
    assert.equal(st.json.result.power, "on");
    assert.equal(st.json.result.volume, 9);
    assert.equal(st.json.result.volumeMax, 15);
    assert.ok(receivedActions.includes("pong:77"), `expected pong:77 in ${JSON.stringify(receivedActions)}`);

    const kRes = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/action", { action: "remote", args: { key: "select", press: "double" } });
    assert.equal(kRes.status, 200, kRes.body.toString("utf8"));
    const lRes = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/action", { action: "launch", args: { app: "https://www.youtube.com/tv" } });
    assert.equal(lRes.status, 200, lRes.body.toString("utf8"));
    const kbRes = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/action", { action: "keyboard", args: { text: "hello tv" } });
    assert.equal(kbRes.status, 200, kbRes.body.toString("utf8"));

    await given(
      "remote actions received",
      () =>
        receivedActions.includes("ime:hello tv") &&
        receivedActions.includes("launch:https://www.youtube.com/tv") &&
        receivedActions.filter((x) => x === "key:23:3").length >= 2,
      station.err,
    );

    // E. Cert pinning: swapping the TV's TLS cert on the same remotePort fails with 401 auth_failed
    await new Promise<void>((r) => activeRemoteServer.close(() => r()));
    activeRemoteServer = tls.createServer({ key: altCert.keyPem, cert: altCert.certPem, requestCert: true, rejectUnauthorized: false }, (s) => s.resume());
    await new Promise<void>((r) => activeRemoteServer.listen(remotePort, "127.0.0.1", r));
    const badCertRes = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/action", { action: "status" });
    assert.equal(badCertRes.status, 401, `expected 401 auth_failed on cert swap, got ${badCertRes.status} ${badCertRes.body.toString("utf8")}`);
    assert.equal(badCertRes.json?.error?.code, "auth_failed");

    // F. Rebind guards: mismatched target and empty/skipped creds rejected; legacy ADB unauthorized->retry merges protocols
    const badTargetStart = await ask("POST", "/devices/pair/start", { kind: "android_tv", identifier: "192.168.1.99", protocols: ["adb"], adbMode: "tls_wireless", pairPort: 37123, adbPort: 41234 });
    assert.equal(badTargetStart.status, 200, badTargetStart.text);
    const badTargetFin = await ask("POST", "/devices/pair/finish", { pairId: badTargetStart.json.pairId, pin: "123456" });
    assert.equal(badTargetFin.status, 200, badTargetFin.text);
    assert.equal((await ask("POST", `/devices/${tvId}/pair`, { pairId: badTargetStart.json.pairId })).status, 422);

    const skipStart = await ask("POST", "/devices/pair/start", { kind: "android_tv", identifier: "127.0.0.1", protocols: ["adb"], adbMode: "legacy_tcp", adbPort: 5555 });
    assert.equal(skipStart.status, 200, skipStart.text);
    await ask("POST", "/devices/pair/finish", { pairId: skipStart.json.pairId, skip: true });
    assert.equal((await ask("POST", `/devices/${tvId}/pair`, { pairId: skipStart.json.pairId })).status, 422);

    // Wireless ADB rejects bad 6-digit PIN
    const wireStart = await ask("POST", "/devices/pair/start", { kind: "android_tv", identifier: "127.0.0.1", protocols: ["adb"], adbMode: "tls_wireless", pairPort: 37123, adbPort: 41234 });
    assert.equal(wireStart.status, 200, wireStart.text);
    const badWirePin = await ask("POST", "/devices/pair/finish", { pairId: wireStart.json.pairId, pin: "12ab56" });
    assert.equal(badWirePin.status, 422, badWirePin.text);
    assert.equal(badWirePin.json.code, "invalid_pin");
    await ask("POST", "/devices/pair/cancel", { pairId: wireStart.json.pairId });

    // Legacy :5555 ADB unauthorized first -> authorized on retry -> rebind merges ["atv_remote", "adb"]
    const legStart = await ask("POST", "/devices/pair/start", { kind: "android_tv", identifier: "127.0.0.1", protocols: ["adb"], adbMode: "legacy_tcp", adbPort: 5555 });
    assert.equal(legStart.status, 200, legStart.text);
    const unauth = await ask("POST", "/devices/pair/finish", { pairId: legStart.json.pairId });
    assert.equal(unauth.status, 401, unauth.text);
    assert.equal(unauth.json.code, "adb_unauthorized");
    const legOk = await ask("POST", "/devices/pair/finish", { pairId: legStart.json.pairId });
    assert.equal(legOk.status, 200, legOk.text);
    assert.equal(legOk.json.done, true);

    const rebound = await ask("POST", `/devices/${tvId}/pair`, { pairId: legStart.json.pairId });
    assert.equal(rebound.status, 200, rebound.text);
    assert.deepEqual(rebound.json.device.protocols, ["atv_remote", "adb"]);

    // G. Single-port 4-byte HTTP + raw ADB demux over the exact same mesh peer device tunnel,
    // plus ADB status, LEANBACK_LAUNCHER, URL quoting, control-char refusal, and non-PNG rejection.
    const appsRes = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/action", { action: "apps" });
    assert.equal(appsRes.status, 200, appsRes.body.toString("utf8"));
    assert.deepEqual(appsRes.json.result.apps.map((x: any) => x.id), ["com.netflix.ninja", "com.google.android.youtube.tv"]);

    const adbOnly = await ask("POST", "/devices", { name: "Mi Box ADB", kind: "android_tv", target: "127.0.0.1:5555", protocols: ["adb"], paired: true });
    assert.equal(adbOnly.status, 200, adbOnly.text);
    const adbTvId = adbOnly.json.device.id as string;

    const adbStatus = await peerHttpRequest(peerConn, "w1", adbTvId, "POST", "/action", { action: "status" });
    assert.equal(adbStatus.status, 200, adbStatus.body.toString("utf8"));
    assert.equal(adbStatus.json.result.model, "Xiaomi Mi Box S");
    assert.equal(adbStatus.json.result.power, "on");
    assert.equal(adbStatus.json.result.foregroundApp, "com.google.android.youtube.tv");
    assert.equal(adbStatus.json.result.volume, 8);

    const launchPkg = await peerHttpRequest(peerConn, "w1", adbTvId, "POST", "/action", { action: "launch", args: { app: "com.netflix.ninja" } });
    assert.equal(launchPkg.status, 200, launchPkg.body.toString("utf8"));
    assert.equal(launchPkg.json.result.via, "leanback_launcher");
    const trickyUrl = "https://youtu.be/x?v=1&t=30;id";
    assert.equal((await peerHttpRequest(peerConn, "w1", adbTvId, "POST", "/action", { action: "launch", args: { app: trickyUrl } })).status, 200);
    assert.equal((await peerHttpRequest(peerConn, "w1", adbTvId, "POST", "/action", { action: "play_url", args: { url: trickyUrl } })).status, 200);
    const adbLogText = readFileSync(join(adbStateDir, "adb.log"), "utf8");
    assert.ok(adbLogText.includes("android.intent.category.LEANBACK_LAUNCHER"), "package launch must try LEANBACK_LAUNCHER");
    assert.ok(adbLogText.includes(`'${trickyUrl}'`), "URL launch/play_url must single-quote shell metachars");
    const badUrl = await peerHttpRequest(peerConn, "w1", adbTvId, "POST", "/action", { action: "play_url", args: { url: "https://example.com/\nid" } });
    assert.equal(badUrl.status, 400, badUrl.body.toString("utf8"));
    assert.equal(badUrl.json?.error?.code, "invalid_params");

    const shotRes = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/screenshot");
    assert.equal(shotRes.status, 200, shotRes.body.toString("utf8"));
    assert.equal(shotRes.headers["content-type"], "image/png");
    assert.equal(shotRes.headers["x-image-width"], "1280");
    assert.equal(shotRes.headers["x-image-height"], "720");
    assert.ok(shotRes.body.equals(pngBytes), "screenshot PNG bytes must match exact screencap output");

    const badPngMarker = join(adbStateDir, "bad-png");
    writeFileSync(badPngMarker, "1");
    try {
      const badShot = await peerHttpRequest(peerConn, "w1", tvId, "POST", "/screenshot");
      assert.equal(badShot.status, 502, badShot.body.toString("utf8"));
      assert.equal(badShot.json?.error?.code, "invalid_screenshot");
    } finally {
      rmSync(badPngMarker, { force: true });
    }

    // Raw ADB `000chost:version` over the same mesh device tunnel (byte-level split-chunk demux is covered by unit tests).
    const adbStream = await peerConn.openBi();
    await writeLine(adbStream, { workspace: "w1", device: tvId, session: "s-atv", tcp: true });
    const adbReader = new LineReader(adbStream);
    assert.equal((await adbReader.line())?.status, 200);
    await adbStream.write(Buffer.from("000chost:version", "ascii"));
    await adbStream.finish();
    assert.equal((await adbReader.rest()).toString("ascii"), "OKAY00040029");

    // Raw ADB unauthorized global service `host:devices` refused by smartsocket guard
    const badAdbStream = await peerConn.openBi();
    await writeLine(badAdbStream, { workspace: "w1", device: tvId, session: "s-atv", tcp: true });
    const badAdbReader = new LineReader(badAdbStream);
    assert.equal((await badAdbReader.line())?.status, 200);
    await badAdbStream.write(Buffer.from("000chost:devices", "ascii"));
    await badAdbStream.finish();
    const badAdbReply = (await badAdbReader.rest()).toString("utf8");
    assert.match(badAdbReply, /^FAIL[0-9A-Fa-f]{4}.*outside this device grant/);
  } finally {
    await Promise.all([ownerEp.close(), peerEp.close()]);
    await station.stop();
    await new Promise<void>((r) => pairServer.close(() => r()));
    await new Promise<void>((r) => activeRemoteServer.close(() => r()));
    await new Promise<void>((r) => probeSrv.close(() => r()));
  }
});
