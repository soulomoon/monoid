import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { adminCall, LineReader, writeLine } from "./e2e/member-door.ts";

const WebSocket = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");

async function followScreens(conn) {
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

class FrameReader {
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

function h264AnnexB(config, video) {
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
    await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api/screens/desktop/view",
      screen: { codecs: ["jpeg"], control: true, self: "test-viewer", app: "desktop", ...options } }) + "\n"));
    const head = await reader.head();
    assert.equal(head.status, status, JSON.stringify(head));
    if (status === 200) assert.equal(head.headers["content-type"], "application/x-stillfail-screen");
    return { stream, reader };
  };
  const unsupported = await open(readonly, { codecs: ["h265"] }, 415);
  await unsupported.stream.finish();
  const encoded = await open(readonly, { codecs: ["h264"], peek: true, maxWidth: 320, maxHeight: 240 });
  try {
    const config = JSON.parse(await encoded.reader.until(1));
    assert.equal(config.codec, "h264");
    assert.equal(config.width, 320);
    assert.equal(config.height, 240);
    const image = await encoded.reader.until(2);
    assert.equal(image[0], 1);
    const annexB = h264AnnexB(Buffer.from(config.description, "base64"), image.subarray(9));
    const ffmpeg = process.env.STILLFAIL_TEST_FFMPEG;
    if (ffmpeg) {
      const pixels = execFileSync(ffmpeg, ["-loglevel", "error", "-f", "h264", "-i", "pipe:0", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: annexB });
      assert.equal(pixels.length, 320 * 240 * 3);
    }
    await encoded.stream.write(keyframe);
    const repeat = await encoded.reader.until(2, data => data[0] === 1);
    assert.ok(repeat.readBigUInt64BE(1) > image.readBigUInt64BE(1));
  } finally { await encoded.stream.finish(); }
  const view = await open(member);
  const guest = await open(readonly);
  try {
    const config = JSON.parse(await view.reader.until(1));
    assert.deepEqual(config, { codec: "jpeg", width: 640, height: 480 });
    const image = await view.reader.until(2);
    assert.equal(image[0], 1);
    assert.deepEqual([...image.subarray(9, 11)], [255, 216]);
    await guest.reader.until(3, bytes => JSON.parse(bytes).control === false);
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
    const position = () => execFileSync("xdotool", ["getmouselocation"], { env, encoding: "utf8" });
    assert.doesNotMatch(position(), /x:76 y:62/);
    await view.stream.write(Buffer.concat([pointer(0.75, 0.5), keyframe]));
    await view.reader.until(2);
    for (let trial = 0; trial < 20 && !/x:479 y:240/.test(position()); trial++) {
      await view.stream.write(keyframe);
      await view.reader.until(2);
    }
    assert.match(position(), /x:479 y:240/);
    const watched = await tool("screen", { id: "desktop", action: "take_control" });
    assert.match(watched.content[0].text, /^1 people's views/);
    await view.reader.until(3, bytes => JSON.parse(bytes).control === false);
    const response = await adminCall(member, "POST", "/screens/desktop/views/" + driver.id + "/end");
    assert.equal(response.status, 200, response.body);
    assert.match(JSON.parse(await view.reader.until(3, bytes => JSON.parse(bytes).ended)).ended, / ended this connection$/);
    await nextScreens(screens => screens.some(row => row.id === id && !row.views.some(view => view.id === driver.id)));
  } finally {
    await view.stream.finish().catch(() => {});
    await guest.stream.finish().catch(() => {});
  }
}

export async function verifyMemberBrowser({ member, readonly, url, clicked }) {
  const open = await adminCall(member, "POST", "/screens/browser", {}, Buffer.from(JSON.stringify({ url })));
  assert.equal(open.status, 200, open.body);
  const { screen } = JSON.parse(open.body);
  assert.match(screen, /^browser:u_[0-9a-f]{12}$/);
  const segment = encodeURIComponent(screen);
  const ask = async (conn, control) => {
    const stream = await conn.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({
      method: "POST", path: "/admin/api/screens/" + segment + "/view",
      screen: { codecs: ["jpeg"], control, maxWidth: 640, maxHeight: 480 },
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
    assert.ok(config.width > 0 && config.width <= 640 && config.height > 0 && config.height <= 480, JSON.stringify(config));
    assert.deepEqual([...(await visible.reader.until(2)).subarray(9, 11)], [255, 216]);

    await visible.stream.write(pointer(0.5, 0.5, "down", 1));
    await visible.stream.write(pointer(0.5, 0.5, "up", 0));
    await clicked;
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

export async function verifyAgentBrowser({ member, foreignMember, origin, page, token, foreignToken }) {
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
      const picture = await active.reader.until(2);
      assert.deepEqual([...picture.subarray(9, 11)], [255, 216]);
      const evaluate = () => cdp(primary, "Runtime.evaluate", { expression: "6 * 7", returnByValue: true }, sessionId);
      assert.match((await evaluate()).error.message, /took the tab back/);
      assert.match((await tool(token, "screen", { id: target, action: "take_control" })).content[0].text, /^1 people's views/);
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

export async function verifyAgentFarview({ member, readonly, origin, page, token, click }) {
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

  const view = async (conn, peek = false) => {
    const stream = await conn.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api" + path + "/view",
      screen: { codecs: ["jpeg"], control: !peek, taken: !peek, peek, maxWidth: 640, maxHeight: 480 } }) + "\n"));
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

      await Promise.all([click(), (async () => {
        await human.stream.write(pointer(0.5, 0.5, "down", 1));
        await human.stream.write(pointer(0.5, 0.5, "up", 0));
      })()]);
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
