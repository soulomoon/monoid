// Black-box E2E parity tests for Android screen discovery (booting emulator -> ready),
// live scrcpy server stream forwarding over ADB tunnel, touch/rotate/volume control,
// codec 415 refusal, preview concurrency cap (at most 2), and forward/jar cleanup
// against `stillfail-station-pion` (corresponds to station/test/android-screen.test.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon, type Connection, type Stream } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");

function buildScrcpySample(flags: number, pts: bigint, payload: Buffer): Buffer {
  const hdr = Buffer.alloc(12);
  hdr.writeBigUInt64BE(pts, 0);
  hdr[0] = hdr[0]! | flags;
  hdr.writeUInt32BE(payload.length, 8);
  return Buffer.concat([hdr, payload]);
}

function buildScrcpyInitialBytes(): Buffer {
  const hello = Buffer.alloc(69);
  hello.write("h264", 65, "ascii");
  const session = Buffer.alloc(12);
  session[0] = 0x80;
  session.writeUInt32BE(1080, 4);
  session.writeUInt32BE(1920, 8);
  const spsPps = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80]);
  const idr = Buffer.from([0, 0, 1, 0x65, 0x88, 0x84]);
  return Buffer.concat([
    hello,
    session,
    buildScrcpySample(0x40, 0n, spsPps),
    buildScrcpySample(0x20, 41n, idr),
  ]);
}

function encodeScreenFrame(kind: number, payload: Buffer | string): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const hdr = Buffer.alloc(5);
  hdr[0] = kind;
  hdr.writeUInt32BE(body.length, 1);
  return Buffer.concat([hdr, body]);
}

class ScreenFrameReader {
  private reader: LineReader;
  private buf = Buffer.alloc(0);
  constructor(reader: LineReader) {
    this.reader = reader;
  }
  async nextFrame(): Promise<{ kind: number; payload: Buffer }> {
    for (;;) {
      if (this.buf.length >= 5) {
        const kind = this.buf[0]!;
        const len = this.buf.readUInt32BE(1);
        if (this.buf.length >= 5 + len) {
          const payload = this.buf.subarray(5, 5 + len);
          this.buf = this.buf.subarray(5 + len);
          return { kind, payload };
        }
      }
      const chunk = await this.reader.chunk();
      if (chunk === null) throw new Error("unexpected EOF reading screen frame");
      this.buf = Buffer.concat([this.buf, chunk]);
    }
  }
}

async function openScreenStream(
  conn: Connection,
  screenId: string,
  screenOpts: Record<string, unknown>,
): Promise<{ stream: Stream; reader: LineReader; head: any }> {
  const stream = await conn.openBi();
  await writeLine(stream, {
    method: "POST",
    path: `/admin/api/screens/${encodeURIComponent(screenId)}/view`,
    headers: { "stillfail-lang": "en" },
    screen: screenOpts,
  });
  const reader = new LineReader(stream);
  const head = await reader.line();
  return { stream, reader, head };
}

function writeFakeScrcpyAdb(dir: string, bootedFile: string, logFile: string, volFile: string, scrcpyPort: number): string {
  const adbPath = join(dir, "adb");
  const script = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const bootedFile = ${JSON.stringify(bootedFile)};
const logFile = ${JSON.stringify(logFile)};
const volFile = ${JSON.stringify(volFile)};
const scrcpyPort = ${scrcpyPort};
const line = args.join(" ");
appendFileSync(logFile, line + "\\n");

if (args[0] === "track-devices") {
  process.stdout.write("0015emulator-5554\\tdevice\\n");
  const keep = setInterval(() => {}, 60000);
  process.on("SIGTERM", () => { clearInterval(keep); process.exit(0); });
  process.on("SIGINT", () => { clearInterval(keep); process.exit(0); });
} else if (line.includes("sys.boot_completed")) {
  if (!existsSync(bootedFile)) {
    process.stdout.write("0\\nEMU\\nsdk\\n16\\nnull\\nPhysical size: 1080x2400\\n");
  } else {
    process.stdout.write("1\\nEMU\\nsdk\\n16\\nnull\\nPhysical size: 1080x2400\\n");
  }
  process.exit(0);
} else if (line.includes("emu avd name")) {
  process.stdout.write("pixel\\nOK\\n");
  process.exit(0);
} else if (line.includes("dumpsys display")) {
  process.stdout.write("mBaseDisplayInfo=DisplayInfo{real 1080 x 2400, roundedCorners null}\\n");
  process.exit(0);
} else if (args[2] === "push") {
  process.stdout.write("1 file pushed\\n");
  process.exit(0);
} else if (args[2] === "forward" && args[3] === "tcp:0") {
  process.stdout.write(String(scrcpyPort) + "\\n");
  process.exit(0);
} else if (args[2] === "forward" && args[3] === "--remove") {
  process.exit(0);
} else if (line.includes("com.genymobile.scrcpy.Server")) {
  const keep = setInterval(() => {}, 60000);
  process.on("SIGTERM", () => { clearInterval(keep); process.exit(0); });
  process.on("SIGINT", () => { clearInterval(keep); process.exit(0); });
} else if (line.includes("cmd media_session volume")) {
  let level = existsSync(volFile) ? Number(readFileSync(volFile, "utf8").trim()) : 5;
  const m = /--set (\\d+)/.exec(line);
  if (m) {
    level = Number(m[1]);
    writeFileSync(volFile, String(level));
  }
  process.stdout.write("[V] volume is " + level + " in range [0..15]\\n");
  process.exit(0);
} else {
  process.exit(0);
}
`;
  writeFileSync(adbPath, script, "utf8");
  chmodSync(adbPath, 0o755);
  return adbPath;
}

test("blackbox HTTP: Android screen emulator boot discovery, live scrcpy stream, input/rotate/volume & preview cap", { skip, timeout: 60000 }, async () => {
  const initialVideo = buildScrcpyInitialBytes();
  const controlChunks: Buffer[] = [];
  const openSockets: Socket[] = [];
  let connIdx = 0;

  // Mock scrcpy TCP server: even connections are video sockets, odd connections are control sockets
  // (relies on the video-then-control connection order in host_connects/src/android_screen_stream.pion:133).
  const scrcpySrv = createTcpServer((sock) => {
    openSockets.push(sock);
    const idx = connIdx++;
    if (idx % 2 === 0) {
      sock.write(initialVideo);
    } else {
      sock.on("data", (chunk: Buffer) => controlChunks.push(Buffer.from(chunk)));
    }
  });
  await new Promise<void>((r) => scrcpySrv.listen(0, "127.0.0.1", r));
  const scrcpyPort = (scrcpySrv.address() as AddressInfo).port;

  const adbBinDir = fresh("android-screen-adb");
  const bootedFile = join(adbBinDir, "booted");
  const logFile = join(adbBinDir, "adb.log");
  const volFile = join(adbBinDir, "vol.txt");
  writeFileSync(logFile, "");
  writeFakeScrcpyAdb(adbBinDir, bootedFile, logFile, volFile, scrcpyPort);

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  mkdirSync(join(a.app, "station"), { recursive: true });
  copyFileSync(join(REPO_ROOT, "station/assets/screens/scrcpy-server"), join(a.app, "station/scrcpy-server"));

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] as unknown[] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ownerEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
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

    const listScreens = async () => {
      const r = await adminRaw(owner.conn, "GET", "/screens", { "stillfail-lang": "en" });
      assert.equal(r.status, 200, r.body.toString("utf8"));
      return JSON.parse(r.body.toString("utf8")).screens as any[];
    };

    // 1. Emulator not booted yet: track-devices starts on first GET /screens, but emulator is hidden until boot_completed=1
    const before = await listScreens();
    assert.equal(before.some((s) => s.id === "android:emulator-5554"), false);
    await given("adb track-devices started", () => readFileSync(logFile, "utf8").includes("track-devices"), station.err);
    writeFileSync(bootedFile, "1");
    let emu: any = null;
    await given("emulator listed after boot", async () => {
      const screens = await listScreens();
      emu = screens.find((s) => s.id === "android:emulator-5554") ?? null;
      return emu !== null;
    }, station.err);
    assert.equal(emu.title, "pixel · Android 16");
    assert.equal(emu.width, 1080);
    assert.equal(emu.height, 2400);

    // 2. Unsupported codec (jpeg only) refused 415 BEFORE adb push runs
    const badCodec = await openScreenStream(owner.conn, "android:emulator-5554", { codecs: ["jpeg"], maxWidth: 640, maxHeight: 640 });
    assert.equal(badCodec.head.status, 415, JSON.stringify(badCodec.head));
    assert.equal(readFileSync(logFile, "utf8").includes("push "), false, "415 must refuse before adb push");

    // 3. Live scrcpy H.264 stream forwarding + touch input + rotate + media volume + cleanup
    const live = await openScreenStream(owner.conn, "android:emulator-5554", {
      codecs: ["h264"],
      maxWidth: 700,
      maxHeight: 1000,
      fps: 30,
      control: true,
    });
    assert.equal(live.head.status, 200, JSON.stringify(live.head));
    const frames = new ScreenFrameReader(live.reader);
    let gotConfig: any = null;
    let gotKeyframe: Buffer | null = null;
    while (!gotConfig || !gotKeyframe) {
      const f = await frames.nextFrame();
      if (f.kind === 1) gotConfig = JSON.parse(f.payload.toString("utf8"));
      if (f.kind === 2) gotKeyframe = f.payload;
    }
    assert.equal(gotConfig.codec, "h264");
    assert.equal(gotConfig.width, 1080);
    assert.equal(gotConfig.height, 1920);
    assert.ok(typeof gotConfig.description === "string" && gotConfig.description.length > 0);
    assert.equal(gotKeyframe[0], 1, "first video frame must be keyframe");
    assert.equal(gotKeyframe.readUInt32BE(9), 3, "AVCC NAL length");

    // Verify touch pointer down/up reaches mock scrcpy control socket as 32-byte scrcpy packets
    await live.stream.write(encodeScreenFrame(16, JSON.stringify({ t: "pointer", kind: "down", x: 0.5, y: 0.25, buttons: 1 })));
    await live.stream.write(encodeScreenFrame(16, JSON.stringify({ t: "pointer", kind: "up", x: 0.5, y: 0.25, buttons: 0 })));
    await given("scrcpy control received touch packets", () => Buffer.concat(controlChunks).length >= 64, station.err);
    const ctrlBuf = Buffer.concat(controlChunks);
    assert.equal(ctrlBuf[0], 2, "scrcpy inject touch type");
    assert.equal(ctrlBuf[1], 0, "ACTION_DOWN");
    assert.equal(ctrlBuf[32], 2, "second touch packet");
    assert.equal(ctrlBuf[33], 1, "ACTION_UP");

    // Verify rotate reaches adb shell wm user-rotation
    await live.stream.write(encodeScreenFrame(16, JSON.stringify({ t: "device", name: "rotate" })));
    await given("adb rotate executed", () => readFileSync(logFile, "utf8").includes("wm user-rotation"), station.err);

    // Verify initial volume push, explicit media volume get, set(12), and clamped set(40 -> 15)
    const waitVolume = async (): Promise<{ level: number; max: number }> => {
      for (;;) {
        const f = await frames.nextFrame();
        if (f.kind === 3) {
          const doc = JSON.parse(f.payload.toString("utf8"));
          if (doc.volume) return doc.volume;
        }
      }
    };
    assert.deepEqual(await waitVolume(), { level: 5, max: 15 });
    await live.stream.write(encodeScreenFrame(16, JSON.stringify({ t: "volume" })));
    assert.deepEqual(await waitVolume(), { level: 5, max: 15 });
    await live.stream.write(encodeScreenFrame(16, JSON.stringify({ t: "volume", level: 12 })));
    assert.deepEqual(await waitVolume(), { level: 12, max: 15 });
    await live.stream.write(encodeScreenFrame(16, JSON.stringify({ t: "volume", level: 40 })));
    assert.deepEqual(await waitVolume(), { level: 15, max: 15 });

    // Close live view and verify adb forward --remove and jar cleanup
    await live.stream.finish();
    await given("adb forward --remove and rm jar cleanup", () => {
      const log = readFileSync(logFile, "utf8");
      return log.includes("forward --remove") && log.includes("shell rm -f /data/local/tmp/stillfail-scrcpy-");
    }, station.err);

    // 4. Preview concurrency cap: at most 2 concurrent peeks; 3rd refused with 503 before adb push/forward
    const p1 = await openScreenStream(owner.conn, "android:emulator-5554", { codecs: ["h264"], maxWidth: 640, maxHeight: 640, peek: true });
    assert.equal(p1.head.status, 200, JSON.stringify(p1.head));
    const p2 = await openScreenStream(owner.conn, "android:emulator-5554", { codecs: ["h264"], maxWidth: 640, maxHeight: 640, peek: true });
    assert.equal(p2.head.status, 200, JSON.stringify(p2.head));
    const countMatches = (text: string, needle: string) => text.split(needle).length - 1;
    const logBeforeP3 = readFileSync(logFile, "utf8");
    const pushesBeforeP3 = countMatches(logBeforeP3, " push ");
    const forwardsBeforeP3 = countMatches(logBeforeP3, " forward tcp:0 ");
    const p3 = await openScreenStream(owner.conn, "android:emulator-5554", { codecs: ["h264"], maxWidth: 640, maxHeight: 640, peek: true });
    assert.equal(p3.head.status, 503, JSON.stringify(p3.head));
    const logAfterPeek = readFileSync(logFile, "utf8");
    assert.equal(countMatches(logAfterPeek, " push "), pushesBeforeP3, "503 preview cap must refuse before adb push");
    assert.equal(countMatches(logAfterPeek, " forward tcp:0 "), forwardsBeforeP3, "503 preview cap must refuse before adb forward");
    assert.ok(logAfterPeek.includes("power_on=false") && logAfterPeek.includes("max_fps=2") && logAfterPeek.includes("video_bit_rate=300000"));
    await p1.stream.finish();
    await p2.stream.finish();
  } finally {
    for (const s of openSockets) s.destroy();
    await ownerEp.close();
    await station.stop();
    await new Promise<void>((r) => scrcpySrv.close(() => r()));
  }
});
