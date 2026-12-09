import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { on, once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyLinuxDesktopMicrophone } from "./linux_mic_fixture.mjs";
import { signBrowserFixturePasskey } from "./browser_screen_fixture.mjs";
import { adminCall, LineReader, writeLine } from "./e2e/member-door.ts";

const WebSocket = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");

export async function startFixtureFront(reader, data) {
  if (!reader) return null;
  const run = join(data, "run");
  const socket = join(run, "front.sock");
  await mkdir(run, { recursive: true });
  const child = spawn(reader, ["--builder", "mesh", "--socket", socket, "--shell-dir", join(run, "front")],
    { stdio: ["pipe", "pipe", "inherit"] });
  const stopped = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await stopped;
  };
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10000) });
    assert.equal(JSON.parse(line).listening, socket);
    return { socket, close };
  } catch (error) {
    await close();
    throw error;
  } finally { lines.close(); }
}

export async function followScreens(conn) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events?noping=1", headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, JSON.stringify(head));
  const decoder = new TextDecoder();
  let buffer = "";
  return async predicate => {
    const controller = new AbortController();
    const deadline = once(controller.signal, "abort", { signal: AbortSignal.timeout(10000) });
    try {
      for (;;) {
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const event = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const lines = event.split("\n");
          if (!lines.includes("event: screens")) continue;
          const frame = JSON.parse(lines.find(line => line.startsWith("data: ")).slice(6));
          if (predicate(frame.screens)) return frame.screens;
        }
        const chunk = await Promise.race([reader.chunk(), deadline]);
        assert.ok(chunk, "the member event stream closed unexpectedly");
        buffer += decoder.decode(chunk, { stream: true });
      }
    } finally {
      controller.abort();
    }
  };
}

export async function isolatedScreen(screenHelper) {
  if (process.env.STILLFAIL_TEST_WAYLAND) {
    assert.ok(process.env.WAYLAND_DISPLAY && process.env.XDG_RUNTIME_DIR, "use a dedicated Wayland compositor");
    return { env: { ...process.env, STILLFAIL_SCREEN_LINUX: screenHelper }, async close() {} };
  }
  const display = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "640x480x24", "-noreset", "-nolisten", "tcp"], {
    stdio: ["ignore", "ignore", "inherit", "pipe"],
  });
  const exited = once(display, "exit");
  const lines = createInterface({ input: display.stdio[3] });
  const { value: id } = await lines[Symbol.asyncIterator]().next();
  lines.close();
  assert.match(id, /^\d+$/);
  const env = { ...process.env, DISPLAY: ":" + id, XDG_SESSION_TYPE: "x11", STILLFAIL_SCREEN_LINUX: screenHelper };
  delete env.WAYLAND_DISPLAY;
  return {
    env,
    async close() {
      if (display.exitCode === null) display.kill("SIGTERM");
      await exited;
    },
  };
}

export class FrameReader {
  buffer = Buffer.alloc(0);

  constructor(stream) { this.stream = stream; }

  async append() {
    const chunk = await this.stream.read();
    assert.ok(chunk, "the member screen stream closed unexpectedly");
    this.buffer = Buffer.concat([this.buffer, chunk]);
    assert.ok(this.buffer.length < 16777216, "the member screen response is too large");
  }

  async head() {
    while (this.buffer.indexOf(10) === -1) await this.append();
    const newline = this.buffer.indexOf(10);
    const head = JSON.parse(this.buffer.subarray(0, newline));
    this.buffer = this.buffer.subarray(newline + 1);
    return head;
  }

  async frame() {
    while (this.buffer.length < 5) await this.append();
    const length = this.buffer.readUInt32BE(1);
    while (this.buffer.length < length + 5) await this.append();
    const kind = this.buffer[0];
    const data = this.buffer.subarray(5, length + 5);
    this.buffer = this.buffer.subarray(length + 5);
    return { kind, data };
  }

  async until(kind, predicate = () => true) {
    for (let count = 0; count < 180; count++) {
      const frame = await this.frame();
      if (frame.kind === kind && predicate(frame.data)) return frame.data;
    }
    throw new Error("the expected screen frame did not arrive");
  }
}

function pointer(x, y, kind = "move", buttons = 0) {
  const payload = Buffer.from(JSON.stringify({ t: "pointer", kind, x, y, buttons }));
  const head = Buffer.alloc(5);
  head[0] = 16;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

const keyframe = Buffer.from([18, 0, 0, 0, 0]);

function screenJson(kind, value) {
  const payload = Buffer.from(JSON.stringify(value));
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function look(region, maxWidth, maxHeight) { return screenJson(20, { region, maxWidth, maxHeight }); }

async function observeWayland(wev, env) {
  const child = spawn("stdbuf", ["-oL", wev], { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const events = on(lines, "line", { signal: AbortSignal.timeout(12000), close: ["close"] });
  const seen = [];
  async function until(pattern) {
    try {
      for (;;) {
        const { value, done } = await events.next();
        if (done) throw new Error("Wayland event observer stopped");
        const [line] = value;
        if (seen.length === 24) seen.shift();
        seen.push(line);
        if (pattern.test(line)) return line;
      }
    } catch (error) {
      throw new Error(`Wayland observer did not receive ${pattern}\n${seen.join("\n")}`, { cause: error });
    }
  }
  async function close() {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await events.return();
    lines.close();
    await exited;
  }
  try {
    await until(/xdg_toplevel.*configure.*width: [1-9]/);
    await until(/xdg_surface.*configure/);
    return { until, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function h264AnnexB(config, video) {
  assert.equal(config[0], 1, "AVCDecoderConfigurationRecord");
  assert.equal(config[4] & 3, 3, "four-byte NALU lengths");
  const start = Buffer.from([0, 0, 0, 1]);
  const pieces = [];
  let at = 6;
  const parameters = count => {
    for (let i = 0; i < count; i++) {
      const size = config.readUInt16BE(at);
      at += 2;
      assert.ok(size && at + size <= config.length);
      pieces.push(start, config.subarray(at, at + size));
      at += size;
    }
  };
  parameters(config[5] & 0x1f);
  parameters(config[at++]);
  assert.deepEqual(pieces.filter((_, index) => index % 2 === 1).map(bytes => bytes[0] & 31), [7, 8]);
  let key = false;
  for (let offset = 0; offset < video.length;) {
    const size = video.readUInt32BE(offset);
    offset += 4;
    assert.ok(size && offset + size <= video.length);
    key ||= (video[offset] & 31) === 5;
    pieces.push(start, video.subarray(offset, offset + size));
    offset += size;
  }
  assert.ok(key, "first picture is an IDR access unit");
  return Buffer.concat(pieces);
}

export async function verifyMemberScreen({ member, readonly, origin, token, env }) {
  const wev = env.STILLFAIL_TEST_WAYLAND;
  const nextScreens = await followScreens(member);
  await nextScreens(screens => screens.some(row => row.id === "desktop" && row.views.length === 0));
  const tool = async (name, args) => {
    const response = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const open = async (conn, options = {}, status = 200) => {
    const stream = await conn.openBi();
    const reader = new FrameReader(stream);
    if (options.datagrams) assert.equal(await stream.receiveMediaDatagrams(options.datagrams), true);
    await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api/screens/desktop/view",
      screen: { codecs: ["jpeg"], control: true, self: "test-viewer", app: "desktop", ...options } }) + "\n"));
    const head = await reader.head();
    assert.equal(head.status, status, JSON.stringify(head));
    if (status === 200) assert.equal(head.headers["content-type"], "application/x-stillfail-screen");
    return { stream, reader, head };
  };
  const unsupported = await open(readonly, { codecs: ["h265"] }, 415);
  await unsupported.stream.finish();
  const encoded = await open(readonly, { codecs: ["h264"], peek: true, maxWidth: 320, maxHeight: 240, binaryCursor: true });
  try {
    const config = JSON.parse(await encoded.reader.until(1));
    assert.equal(config.codec, "h264");
    assert.equal(config.width, 320);
    assert.equal(config.height, 240);
    const image = await encoded.reader.until(2);
    assert.equal(image[0], 1);
    const annexB = h264AnnexB(Buffer.from(config.description, "base64"), image.subarray(9));
    if (!wev) {
      const cursor = await encoded.reader.until(7);
      assert.equal(cursor.subarray(4).toString(), "default");
      assert.ok(cursor.readUInt16BE(0) > 0 && cursor.readUInt16BE(2) > 0);
    }
    const ffmpeg = process.env.STILLFAIL_TEST_FFMPEG;
    if (ffmpeg) {
      const pixels = execFileSync(ffmpeg, ["-loglevel", "error", "-f", "h264", "-i", "pipe:0", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: annexB });
      assert.equal(pixels.length, 320 * 240 * 3);
    }
    await encoded.stream.write(keyframe);
    const repeat = await encoded.reader.until(2, data => data[0] === 1);
    assert.ok(repeat.readBigUInt64BE(1) > image.readBigUInt64BE(1));
    const region = { x: 0.2, y: 0.25, w: 0.4, h: 0.5 };
    await encoded.stream.write(look(region, 128, 120));
    const cropped = JSON.parse(await encoded.reader.until(1, data => Boolean(JSON.parse(data).region)));
    assert.deepEqual(cropped.region, region);
    assert.equal(cropped.width, 128);
    assert.equal(cropped.height, 120);
    await encoded.stream.write(look(null, 16, 16));
    const full = JSON.parse(await encoded.reader.until(1, data => JSON.parse(data).region === undefined));
    assert.equal(full.width, 320);
    assert.equal(full.height, 240);
  } finally { await encoded.stream.finish(); }
  const view = await open(member);
  const guest = await open(readonly);
  try {
    const config = JSON.parse(await view.reader.until(1));
    assert.deepEqual(config, { codec: "jpeg", width: 640, height: 480 });
    const image = await view.reader.until(2);
    assert.equal(image[0], 1);
    assert.deepEqual([...image.subarray(9, 11)], [255, 216]);
    let micReady = false;
    const pads = JSON.parse(await view.reader.until(3, raw => {
      const state = JSON.parse(raw);
      if (state.mic?.available) micReady = true;
      return state.gamepad;
    }));
    assert.equal(pads.gamepad.mouse, false);
    await guest.reader.until(3, bytes => JSON.parse(bytes).control === false);
    if (process.env.STILLFAIL_TEST_LINUX_MIC === "1") await verifyLinuxDesktopMicrophone(view, guest, micReady);
    const list = await adminCall(member, "GET", "/screens");
    assert.equal(list.status, 200, list.body);
    const [{ id, views }] = JSON.parse(list.body).screens;
    assert.equal(id, "desktop");
    assert.equal(views.length, 2);
    const driver = views.find(row => row.control);
    assert.ok(driver, list.body);
    await nextScreens(screens => screens.some(row => row.id === id && row.views.length === 2 && row.views.some(view => view.id === driver.id && view.control)));
    assert.equal((await adminCall(readonly, "POST", "/screens/desktop/views/end")).status, 403);
    const refused = await tool("computer", { screen: "desktop", action: "move", x: 140, y: 155 });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /driving desktop/);
    const listed = await tool("screen", { id: "desktop" });
    assert.match(listed.content[0].text, new RegExp(driver.id));
    await guest.stream.write(Buffer.concat([pointer(0.12, 0.13), keyframe]));
    await guest.reader.until(2);
    if (wev) {
      const observer = await observeWayland(wev, env);
      try {
        await view.stream.write(Buffer.concat([pointer(0.75, 0.5), pointer(0.75, 0.5, "down", 1), pointer(0.75, 0.5, "up"), keyframe]));
        await observer.until(/wl_pointer.*button.*272.*pressed/);
        await observer.until(/wl_pointer.*button.*272.*released/);
        console.log("Wayland compositor delivered the member's pointer press and release");
      } finally { await observer.close(); }
    } else {
      const position = () => execFileSync("xdotool", ["getmouselocation"], { env, encoding: "utf8" });
      assert.doesNotMatch(position(), /x:76 y:62/);
      await view.stream.write(Buffer.concat([pointer(0.75, 0.5), keyframe]));
      await view.reader.until(2);
      for (let trial = 0; trial < 20 && !/x:479 y:240/.test(position()); trial++) {
        await view.stream.write(keyframe);
        await view.reader.until(2);
      }
      assert.match(position(), /x:479 y:240/);
      const pad = { t: "gamepad", index: 0, connected: true, buttons: 0, lx: -1, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 };
      await guest.stream.write(Buffer.concat([screenJson(16, { t: "gamepadMode", mouse: true }), screenJson(16, pad), keyframe]));
      await guest.reader.until(2);
      assert.match(position(), /x:479 y:240/, "a watcher cannot emulate a mouse");
      await view.stream.write(screenJson(16, { t: "gamepadMode", mouse: true }));
      await view.reader.until(3, body => JSON.parse(body).gamepad?.mouse === true);
      await view.stream.write(Buffer.concat([screenJson(16, pad), keyframe]));
      await view.reader.until(2);
      for (let trial = 0; trial < 20 && !/x:455 y:240/.test(position()); trial++) {
        await view.stream.write(keyframe);
        await view.reader.until(2);
      }
      assert.match(position(), /x:455 y:240/, "the driver's opted-in controller moves the system pointer relatively");
    }
    const watched = await tool("screen", { id: "desktop", action: "take_control" });
    assert.match(watched.content[0].text, /^1 people's views/);
    await view.reader.until(3, bytes => JSON.parse(bytes).control === false);
    if (wev) {
      const observer = await observeWayland(wev, env);
      try {
        const clicked = await tool("computer", { screen: "desktop", action: "click", x: 320, y: 240 });
        assert.equal(clicked.isError ?? false, false, clicked.content[0].text);
        await observer.until(/wl_pointer.*button.*272.*pressed/);
        await observer.until(/wl_pointer.*button.*272.*released/);
        console.log("Wayland compositor delivered the computer tool's click after control was released");
      } finally { await observer.close(); }
    }
    const response = await adminCall(member, "POST", "/screens/desktop/views/" + driver.id + "/end");
    assert.equal(response.status, 200, response.body);
    assert.match(JSON.parse(await view.reader.until(3, bytes => JSON.parse(bytes).ended)).ended, / ended this connection$/);
    await nextScreens(screens => screens.some(row => row.id === id && !row.views.some(view => view.id === driver.id)));
  } finally {
    await view.stream.finish().catch(() => {});
    await guest.stream.finish().catch(() => {});
  }
  const datagramToken = 0xf1234567;
  const media = await open(readonly, { codecs: ["h264"], maxWidth: 320, maxHeight: 240, datagrams: datagramToken });
  try {
    assert.equal(media.head.headers["x-screen-dgram"], String(datagramToken));
    const config = JSON.parse(await media.reader.until(1));
    const video = await media.reader.until(2);
    assert.equal(config.codec, "h264");
    assert.ok(h264AnnexB(Buffer.from(config.description, "base64"), video.subarray(9)).length > 0);
    console.log("The member negotiated QUIC datagrams and received an H.264 keyframe");
  } finally { await media.stream.finish(); }
}

async function verifyBrowserH264(open, engine) {
  const view = await open();
  try {
    if (view.head) {
      assert.equal(view.head.status, 200, JSON.stringify(view.head));
      assert.equal(view.head.headers["content-type"], "application/x-stillfail-screen");
    }
    const config = JSON.parse(await view.reader.until(1));
    assert.equal(config.codec, "h264");
    assert.ok(config.width > 0 && config.width <= 640 && config.height > 0 && config.height <= 480);
    const image = await view.reader.until(2);
    const annexB = h264AnnexB(Buffer.from(config.description, "base64"), image.subarray(9));
    if (process.env.STILLFAIL_TEST_FFMPEG) {
      const pixels = execFileSync(process.env.STILLFAIL_TEST_FFMPEG,
        ["-loglevel", "error", "-f", "h264", "-i", "pipe:0", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: annexB });
      assert.equal(pixels.length, config.width * config.height * 3);
    }
    await view.stream.write(keyframe);
    const renewed = await view.reader.until(2, frame => frame[0] === 1);
    assert.ok(renewed.readBigUInt64BE(1) > image.readBigUInt64BE(1));
    h264AnnexB(Buffer.from(config.description, "base64"), renewed.subarray(9));
    console.log(`${engine} H.264 re-encoded a static page when asked for a keyframe`);
  } finally { await view.stream.finish().catch(() => {}); }
}

export async function verifyMemberBrowser({ member, readonly, url, clicked, paste, mic, fill, passkey }) {
  const open = await adminCall(member, "POST", "/screens/browser", {}, Buffer.from(JSON.stringify({ url })));
  assert.equal(open.status, 200, open.body);
  const { screen } = JSON.parse(open.body);
  assert.match(screen, /^browser:u_[0-9a-f]{12}$/);
  const segment = encodeURIComponent(screen);
  const shouldPopup = new URL(url).searchParams.has("popup");
  const ask = async (conn, control, codecs = ["jpeg"], bitrate) => {
    const stream = await conn.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({
      method: "POST", path: "/admin/api/screens/" + segment + "/view",
      screen: { codecs, control, bitrate, maxWidth: 480, maxHeight: 320, fit: { width: 320, height: 240, scale: 3 } },
    }) + "\n"));
    const head = await reader.head();
    return { stream, reader, head };
  };
  const visible = await ask(member, true);
  try {
    if (visible.head.status !== 200) {
      const chunks = [visible.reader.buffer];
      for (;;) {
        const part = await visible.stream.read();
        if (!part) break;
        chunks.push(part);
      }
      assert.fail(JSON.stringify(visible.head) + " " + Buffer.concat(chunks));
    }
    assert.equal(visible.head.headers["content-type"], "application/x-stillfail-screen");
    const info = JSON.parse(await visible.reader.until(3));
    assert.equal(info.userTab, true);
    assert.equal(info.address, url);
    assert.equal(info.control, true);
    const config = JSON.parse(await visible.reader.until(1));
    assert.deepEqual(config, { codec: "jpeg", width: 640, height: 480 }, "Chrome caps the fitted device scale at 2");
    const first = await visible.reader.until(2);
    assert.deepEqual([...first.subarray(9, 11)], [255, 216]);
    const ack = Buffer.alloc(17);
    ack[0] = 17;
    ack.writeUInt32BE(12, 1);
    first.copy(ack, 5, 1, 9);
    await visible.stream.write(ack);
    const { latency } = JSON.parse(await visible.reader.until(3, raw => JSON.parse(raw).latency));
    assert.ok(latency.frame >= latency.before && latency.before >= 0);
    if (process.env.STILLFAIL_TEST_SCREEN_LOSS === "1") {
      const { loss } = JSON.parse(await visible.reader.until(3, raw => typeof JSON.parse(raw).loss === "number"));
      assert.ok(loss >= 0 && loss <= 100);
      console.log("The screen reported loss measured on its actual QUIC path");
    }

    const signed = passkey?.();
    await visible.stream.write(pointer(0.5, 0.5, "down", 1));
    await visible.stream.write(pointer(0.5, 0.5, "up", 0));
    await clicked;
    if (paste) {
      let copy, login, askPasskey;
      for (let i = 0; i < 180 && (!copy || (fill && !login) || (passkey && !askPasskey)); i++) {
        const frame = await visible.reader.frame();
        if (frame.kind === 4) copy = frame.data;
        if (frame.kind === 3) {
          const fields = JSON.parse(frame.data);
          if (fields.login?.field === "username") login = fields.login;
          if (fields.passkey) askPasskey = fields.passkey;
        }
      }
      assert.deepEqual(copy, Buffer.from("\x01fixture copy"));
      if (fill) {
        assert.deepEqual(login, { host: new URL(url).hostname, field: "username" });
      }
      if (passkey) {
        assert.equal(askPasskey?.rpId, new URL(url).hostname);
        assert.equal(askPasskey.userVerification, "required");
        assert.equal(JSON.parse(askPasskey.clientData).origin, new URL(url).origin);
        const response = signBrowserFixturePasskey(askPasskey);
        const guest = await ask(readonly, true);
        try {
          assert.equal(JSON.parse(await guest.reader.until(3)).control, false);
          await guest.stream.write(screenJson(16, { t: "passkey", id: askPasskey.id, error: "NotAllowedError" }));
        } finally { await guest.stream.finish(); }
        await visible.stream.write(screenJson(16, response));
        assert.equal((await signed)[0].data, "passkey-signed");
        console.log("Chromium passed a device-signed WebAuthn assertion to its relying party");
      }
      const received = paste();
      const text = Buffer.from("\x01\x01fixture paste");
      const header = Buffer.alloc(5);
      header[0] = 19;
      header.writeUInt32BE(text.length, 1);
      await visible.stream.write(Buffer.concat([header, text]));
      await received;
      console.log("The Chromium driver received a page copy and pasted text over the member stream");
    }
    if (mic) {
      const heard = mic();
      const { mic: { epoch, available } } = JSON.parse(await Promise.race([
        visible.reader.until(3, data => JSON.parse(data).mic?.active === true), heard.then(([event]) => assert.fail(event.data)),
      ]));
      assert.ok(available && epoch > 0);
      const packet = (value, generation) => {
        const wire = Buffer.alloc(5 + 5 + 1920);
        wire[0] = 23;
        wire.writeUInt32BE(wire.length - 5, 1);
        wire.writeUInt32BE(generation, 6);
        for (let offset = 10; offset < wire.length; offset += 2) wire.writeInt16LE(value, offset);
        return wire;
      };
      await visible.stream.write(packet(-16000, epoch));
      await visible.stream.write(Buffer.from([22, 0, 0, 0, 1, 1]));
      for (let i = 0; i < 3; i++) await visible.stream.write(packet(-16000, epoch - 1));
      for (let i = 0; i < 3; i++) await visible.stream.write(packet(16000, epoch));
      const [event] = await heard;
      assert.equal(event.data, "mic-played", "the page received the current recording's audio alone");
      await visible.reader.until(3, data => JSON.parse(data).mic?.active === false);
      console.log("Chromium recorded PCM from the member's current microphone epoch");
    }
    if (fill) {
      const expect = fill();
      await visible.stream.write(screenJson(16, { t: "fill", host: "wrong.example.test", username: "wrong fixture" }));
      const guest = await ask(readonly, true);
      try {
        assert.equal(JSON.parse(await guest.reader.until(3)).control, false);
        await guest.stream.write(screenJson(16, { t: "fill", host: new URL(url).hostname, username: "wrong fixture" }));
      } finally { await guest.stream.finish(); }
      await visible.stream.write(screenJson(16, { t: "fill", host: new URL(url).hostname, username: "lin@example.test", password: "fixture password" }));
      assert.equal((await expect)[0].data, "filled", "only the driver's fill for the observed origin reached the page");
      console.log("Chromium reported the focused login field and filled the driver's scoped credentials");
    }
    if (shouldPopup) {
      for (const kind of ["down", "up"]) {
        await visible.stream.write(screenJson(16, { t: "key", kind, code: "F2", key: "F2" }));
      }
      const { childScreen } = JSON.parse(await visible.reader.until(3, raw => JSON.parse(raw).childScreen));
      assert.match(childScreen, /^browser:u_p_\d+_[0-9a-f]{6}$/);
      const target = await member.openBi();
      try {
        const reader = new FrameReader(target);
        await target.write(Buffer.from(JSON.stringify({
          method: "POST", path: "/admin/api/screens/" + encodeURIComponent(childScreen) + "/view",
          screen: { codecs: ["jpeg"], control: false, maxWidth: 480, maxHeight: 320 },
        }) + "\n"));
        const head = await reader.head();
        assert.equal(head.status, 200);
        const child = JSON.parse(await reader.until(3));
        assert.equal(child.userTab, true);
        assert.equal(child.address, new URL("/browser-popup-fixture", url).href);
        const image = await reader.until(2);
        assert.deepEqual([...image.subarray(9, 11)], [255, 216]);
      } finally { await target.finish(); }
      assert.equal((await adminCall(member, "POST", "/screens/" + encodeURIComponent(childScreen) + "/close")).status, 200);
      console.log("Chromium opened the driver's popup as an ephemeral user screen");
    }
    if (process.env.STILLFAIL_TEST_BROWSER_H264 === "1") {
      for (const bitrate of [15_000_000, 20_000_000, 25_000_000]) {
        await verifyBrowserH264(() => ask(readonly, false, ["h264"], bitrate), `Chromium at ${bitrate / 1_000_000} Mbps`);
      }
    }
    assert.equal((await adminCall(member, "POST", "/screens/" + segment + "/views/end")).status, 200);
    assert.match(JSON.parse(await visible.reader.until(3, raw => JSON.parse(raw).ended)).ended, / ended this connection$/);
  } finally {
    await visible.stream.finish().catch(() => {});
  }
  assert.equal((await adminCall(member, "POST", "/screens/" + segment + "/sleep")).status, 200);
  const sleeping = await ask(readonly, true);
  try { assert.equal(sleeping.head.status, 403); }
  finally { await sleeping.stream.finish().catch(() => {}); }
  assert.equal((await adminCall(member, "POST", "/screens/" + segment + "/close")).status, 200);
}

export async function verifyAgentBrowser({ member, foreignMember, origin, page, token, foreignToken, padEvent }) {
  const tool = async (bearer, name, args) => {
    const reply = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + bearer },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(reply.status, 200);
    return (await reply.json()).result;
  };
  async function connect(bearer) {
    const browser = await tool(bearer, "browser", { engine: "chrome" });
    const url = /DevTools for this chat: (ws:\/\/[^\n]+)/.exec(browser.content[0].text)?.[1];
    assert.ok(url, browser.content[0].text);
    const socket = new WebSocket(url, { handshakeTimeout: 12000 });
    await once(socket, "open");
    return socket;
  }
  let serial = 0;
  async function cdp(socket, method, params, sessionId) {
    const id = ++serial;
    const stream = new EventTarget();
    let output;
    const listener = bytes => {
      const doc = JSON.parse(bytes);
      if (doc.id !== id) return;
      output = doc;
      stream.dispatchEvent(new Event("reply"));
    };
    socket.on("message", listener);
    try {
      const reply = once(stream, "reply", { signal: AbortSignal.timeout(10000) });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
      await reply;
      return output;
    } finally {
      socket.off("message", listener);
    }
  }
  async function view(target) {
    const stream = await member.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api/screens/" + encodeURIComponent(target) + "/view",
      screen: { codecs: ["jpeg"], control: true, taken: true, maxWidth: 640, maxHeight: 480 } }) + "\n"));
    return { stream, reader, head: await reader.head() };
  }
  const primary = await connect(token);
  const foreign = await connect(foreignToken);
  const nextOwn = await followScreens(member);
  const nextForeign = await followScreens(foreignMember);
  try {
    const address = new URL(page);
    address.searchParams.set("fixture_private", "browser-screen-secret");
    const { result: { targetId } } = await cdp(primary, "Target.createTarget", { url: address.href });
    const attached = await cdp(primary, "Target.attachToTarget", { targetId, flatten: true });
    const sessionId = attached.result.sessionId;
    const navigation = await cdp(primary, "Page.navigate", { url: address.href }, sessionId);
    assert.equal(navigation.result.errorText, undefined);
    const { result: { targetId: otherId } } = await cdp(foreign, "Target.createTarget", { url: "about:blank" });
    const target = "browser:" + targetId;
    const other = "browser:" + otherId;
    const own = await nextOwn(screens => screens.some(screen => screen.id === target));
    assert.ok(own.every(screen => screen.id !== other));
    assert.equal(own.find(screen => screen.id === target).address, undefined);
    assert.doesNotMatch(JSON.stringify(own), /browser-screen-secret/);
    const theirs = await nextForeign(screens => screens.some(screen => screen.id === other));
    assert.ok(theirs.every(screen => screen.id !== target));
    const listing = await adminCall(member, "GET", "/screens");
    assert.equal(listing.status, 200, listing.body);
    const shared = JSON.parse(listing.body).screens.find(s => s.id === target && !s.userTab);
    assert.ok(shared);
    assert.equal(shared.address, undefined);
    assert.doesNotMatch(listing.body, /browser-screen-secret/);
    assert.ok(JSON.parse(listing.body).screens.every(s => s.id !== other));
    assert.equal((await adminCall(member, "POST", "/screens/" + encodeURIComponent(other) + "/views/end")).status, 404);
    const hidden = await view(other);
    try { assert.equal(hidden.head.status, 404); }
    finally { await hidden.stream.finish().catch(() => {}); }
    const described = await tool(token, "screen", { id: target });
    assert.equal(described.isError ?? false, false, JSON.stringify(described));
    assert.match(described.content[0].text, new RegExp(target));
    assert.equal((await tool(foreignToken, "screen", { id: target })).isError, true);
    const active = await view(target);
    try {
      assert.equal(active.head.status, 200, JSON.stringify(active.head));
      const info = JSON.parse(await active.reader.until(3));
      assert.equal(info.userTab, undefined);
      assert.equal(info.address, address.href);
      assert.ok(info.openedBy);
      assert.equal(info.control, true);
      assert.match((await tool(token, "browser", { action: "status" })).content[0].text, /, 1 view\(s\) by people/);
      assert.match((await tool(foreignToken, "browser", { action: "status" })).content[0].text, /, 0 view\(s\) by people/);
      const picture = await active.reader.until(2);
      assert.deepEqual([...picture.subarray(9, 11)], [255, 216]);
      const evaluate = () => cdp(primary, "Runtime.evaluate", { expression: "6 * 7", returnByValue: true }, sessionId);
      assert.match((await evaluate()).error.message, /took the tab back/);
      let disconnected;
      if (padEvent) {
        const connected = padEvent("pad-connected");
        await active.stream.write(screenJson(16, { t: "gamepad", index: 0, connected: true, buttons: 1, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 }));
        await connected;
        disconnected = padEvent("pad-disconnected");
      }
      assert.match((await tool(token, "screen", { id: target, action: "take_control" })).content[0].text, /^1 people's views/);
      if (disconnected) await disconnected;
      assert.equal((await evaluate()).result.result.value, 42);
      assert.equal((await adminCall(member, "POST", "/screens/" + encodeURIComponent(target) + "/views/end")).status, 200);
      await active.reader.until(3, body => Boolean(JSON.parse(body).ended));
    } finally {
      await active.stream.finish().catch(() => {});
    }
  } finally {
    primary.terminate();
    foreign.terminate();
  }
}

export async function verifyAgentFarview({ member, readonly, origin, page, token, click, paste }) {
  const call = async args => {
    const reply = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser", arguments: args } }),
    });
    const { result } = await reply.json();
    assert.equal(reply.status, 200);
    assert.equal(result.isError ?? false, false, JSON.stringify(result));
    return result.content[0].text;
  };
  const opened = await call({ engine: "farview", action: "open", url: page });
  const id = /Opened (fv_[a-f0-9]{24}_\d+) /.exec(opened)?.[1];
  assert.ok(id, opened);
  const [, agent, port] = /`(.+agent\.exe) 127\.0\.0\.1 (\d+) <step>\.\.\.`/.exec(opened) ?? [];
  assert.ok(agent && port, opened);
  const { stdout } = await promisify(execFile)(agent, ["127.0.0.1", port, "go:" + page, "look"], { timeout: 12000 });
  assert.match(stdout, /Click/);
  const screen = "browser:" + id;
  const path = "/screens/" + encodeURIComponent(screen);
  const list = await adminCall(member, "GET", "/screens");
  assert.equal(list.status, 200, list.body);
  assert.ok(JSON.parse(list.body).screens.some(row => row.id === screen && row.farview === true), list.body);

  const view = async (conn, peek = false, codecs = ["jpeg"]) => {
    const stream = await conn.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api" + path + "/view",
      screen: { codecs, control: !peek, taken: !peek, peek, maxWidth: 640, maxHeight: 480, fit: { width: 320, height: 240, scale: 2 } } }) + "\n"));
    const head = await reader.head();
    if (head.status !== 200) {
      const chunks = [reader.buffer];
      for (;;) {
        const part = await stream.read();
        if (!part) break;
        chunks.push(part);
      }
      await stream.finish().catch(() => {});
      assert.fail(JSON.stringify(head) + " " + Buffer.concat(chunks));
    }
    return { stream, reader };
  };
  try {
    assert.match(await call({ action: "status" }), /, 0 view\(s\) by people\./);
    const preview = await view(readonly, true);
    try {
      const state = JSON.parse(await preview.reader.until(3));
      assert.equal(state.control, false);
      assert.match(await call({ action: "status" }), /, 0 view\(s\) by people\./);
    } finally {
      await preview.stream.finish().catch(() => {});
    }
    const human = await view(member);
    try {
      const state = JSON.parse(await human.reader.until(3));
      assert.equal(state.farview, true);
      assert.equal(state.control, true);
      assert.match(await call({ action: "status" }), /, 1 view\(s\) by people\./);
      const format = JSON.parse(await human.reader.until(1));
      assert.deepEqual(format, { codec: "jpeg", width: 640, height: 480 });
      assert.deepEqual([...(await human.reader.until(2)).subarray(9, 11)], [255, 216]);

      const guest = await view(readonly);
      try {
        const passive = JSON.parse(await guest.reader.until(3));
        assert.equal(passive.control, false);
        assert.match(await call({ action: "status" }), /, 2 view\(s\) by people\./);
        assert.deepEqual([...(await guest.reader.until(2)).subarray(9, 11)], [255, 216]);
      } finally {
        await guest.stream.finish().catch(() => {});
      }

      if (process.env.STILLFAIL_TEST_BROWSER_H264 === "1") {
        await verifyBrowserH264(() => view(readonly, false, ["h264"]), "Farview");
      }

      await Promise.all([click(), (async () => {
        await human.stream.write(pointer(0.5, 0.5, "down", 1));
        await human.stream.write(pointer(0.5, 0.5, "up", 0));
      })()]);
      const pasted = paste();
      const payload = Buffer.from("\x01\x01fixture paste");
      const header = Buffer.alloc(5);
      header[0] = 19;
      header.writeUInt32BE(payload.length, 1);
      await human.stream.write(Buffer.concat([header, payload]));
      await pasted;
      for (const kind of ["down", "up"]) {
        await human.stream.write(screenJson(16, { t: "key", kind, key: "c", code: "KeyC", mods: 2 }));
      }
      assert.deepEqual(await human.reader.until(4), Buffer.from("\x01fixture"));
      console.log("The Farview driver pasted text and copied it over the member stream");
      assert.equal((await adminCall(member, "POST", path + "/views/end")).status, 200);
      await human.reader.until(3, body => Boolean(JSON.parse(body).ended));
      assert.match(await call({ action: "status" }), /, 0 view\(s\) by people\./);
    } finally {
      await human.stream.finish().catch(() => {});
    }
  } finally {
    await call({ action: "stop" });
  }
}
