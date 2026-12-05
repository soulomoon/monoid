// The streams a connection's other end opens, as the front hands them (src/mesh/front.ts `Incoming`): each on a
// socket of its own, so they come in any order; taken in the order they were opened. 2026-11-13: a device's requests,
// opened right after its credential stream, came first and were refused as its credential (`malformed credential`).
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Front, Incoming, LocalStreamHandoffError, withFront } from "../src/mesh/front.ts";
import type { Mesh } from "../src/mesh/native.ts";

function stream(id: number, index?: number) {
  const destroyed = { yes: false };
  const socket = { destroy: () => void (destroyed.yes = true) } as unknown as Socket;
  return { came: { socket, carry: Buffer.alloc(0), id, ...(index === undefined ? {} : { index }) }, destroyed };
}

async function taken(incoming: Incoming, n: number): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push((await incoming.take())!.id);
  return ids;
}

test("streams that come out of order are taken in the order they were opened", async () => {
  const incoming = new Incoming();
  // Opened 0 (the credential), 1, 2, 3; their sockets came 2, 1, 3, 0.
  incoming.give(stream(12, 2).came);
  incoming.give(stream(11, 1).came);
  incoming.give(stream(13, 3).came);
  incoming.give(stream(10, 0).came);
  assert.deepEqual(await taken(incoming, 4), [10, 11, 12, 13]);
});

test("one asked for before it came is given once those before it came", async () => {
  const incoming = new Incoming();
  const first = incoming.take();
  incoming.give(stream(21, 1).came);
  let settled = false;
  void first.then(() => (settled = true));
  await Promise.resolve();
  assert.equal(settled, false, "the request is not taken ahead of the credential");
  incoming.give(stream(20, 0).came);
  assert.equal((await first)!.id, 20);
  assert.equal((await incoming.take())!.id, 21);
});

test("a front from before the index: streams go as they came", async () => {
  const incoming = new Incoming();
  incoming.give(stream(31).came);
  incoming.give(stream(30).came);
  assert.deepEqual(await taken(incoming, 2), [31, 30]);
});

test("the connection gone: those waiting for one before them are let go", async () => {
  const incoming = new Incoming();
  const waiting = stream(41, 1);
  incoming.give(waiting.came);
  incoming.end();
  assert.equal(waiting.destroyed.yes, true);
  assert.equal(await incoming.take(), null);
});

test("after stream 0 arrives, a missing intermediate index does not head-of-line block later streams", async () => {
  const incoming = new Incoming();
  // Streams 3 and 2 arrive before 0 (with index 1 never arriving).
  incoming.give(stream(13, 3).came);
  incoming.give(stream(12, 2).came);
  // Duplicate early index 2 is destroyed immediately.
  const dupEarly = stream(22, 2);
  incoming.give(dupEarly.came);
  assert.equal(dupEarly.destroyed.yes, true);
  // Stream 0 arrives: drains 0, 2, 3 without waiting for missing 1.
  incoming.give(stream(10, 0).came);
  // Duplicate stream 0 after firstDone is destroyed immediately.
  const dupZero = stream(20, 0);
  incoming.give(dupZero.came);
  assert.equal(dupZero.destroyed.yes, true);
  // Missing index 4 does not block index 5 or 6.
  incoming.give(stream(15, 5).came);
  incoming.give(stream(16, 6).came);
  assert.deepEqual(await taken(incoming, 5), [10, 12, 13, 15, 16]);
});

function handHeader(conn: number, id: number, kind: number, index?: number): Buffer {
  const buf = Buffer.alloc(index === undefined ? 17 : 25);
  buf.writeBigUInt64BE(BigInt(conn), 0);
  buf.writeBigUInt64BE(BigInt(id), 8);
  buf[16] = kind;
  if (index !== undefined) buf.writeBigUInt64BE(BigInt(index), 17);
  return buf;
}

test("FrontStream fails read and closes socket when EOF arrived while paused, and Front.#took destroys truncated headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-early-eof-"));
  const sock = join(dir, "front.sock");
  let streamsPath = "";
  const controlSockets: Socket[] = [];
  let resolveAccept!: (reply: (ok: unknown) => void) => void;
  const acceptAsked = new Promise<(ok: unknown) => void>((r) => { resolveAccept = r; });
  const server = createServer((s) => {
    controlSockets.push(s);
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk;
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const asked = JSON.parse(pending.slice(0, at));
        if (asked.op === "bind") {
          streamsPath = asked.streams;
          s.write(JSON.stringify({ id: asked.id, ok: { id: "station", sockets: [] } }) + "\n");
        } else if (asked.op === "relayStatus") {
          s.write(JSON.stringify({ id: asked.id, ok: [] }) + "\n");
        } else if (asked.op === "accept") {
          resolveAccept((ok) => s.write(JSON.stringify({ id: asked.id, ok }) + "\n"));
        } else if (asked.op === "conn.closed") {
          // Leave open until endpoint closes.
        } else {
          s.write(JSON.stringify({ id: asked.id, ok: null }) + "\n");
        }
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const mesh = withFront({} as Mesh, sock);
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [] });
    const accepted = endpoint.accept();
    const replyAccept = await acceptAsked;
    replyAccept({ conn: 7, remote: "peer", alpn: "74657374", via: null, paths: [], stats: { rxBytes: 0, txBytes: 0 } });
    const conn = (await accepted)!;

    // 1. Truncated header (< 17 bytes) followed by EOF must be destroyed instead of leaking half-open.
    const truncated = connect(streamsPath);
    const truncatedClosed = new Promise<void>((resolve) => truncated.once("close", resolve));
    await new Promise<void>((resolve) => truncated.once("connect", resolve));
    truncated.end(Buffer.alloc(5));
    await truncatedClosed;

    // 2. Full header (no PIPE_END) + immediate EOF before acceptBi() constructs FrontStream:
    //    socket.readableEnded is already true when FrontStream attaches listeners; read() must reject and peer socket must close.
    const eofPeer = connect(streamsPath);
    const eofClosed = new Promise<void>((resolve) => eofPeer.once("close", resolve));
    await new Promise<void>((resolve) => eofPeer.once("connect", resolve));
    eofPeer.end(handHeader(7, 100, 2, 0));
    // Wait one tick so Front.#took parses header, pauses socket, and sees EOF before acceptBi() runs.
    await new Promise((r) => setImmediate(r));
    const broken = (await conn.acceptBi())!;
    await assert.rejects(broken.read(), /the stream's way to the front ended/);
    await eofClosed;

    // 3. Full header + valid PIPE_END + immediate EOF: must still yield clean null EOF and allow writing a reply.
    const endFrame = Buffer.alloc(4);
    endFrame.writeUInt32BE(0xffff_fffe, 0);
    const okPeer = connect(streamsPath);
    const okReplyChunks: Buffer[] = [];
    okPeer.on("data", (d) => okReplyChunks.push(d));
    const okClosed = new Promise<void>((resolve) => okPeer.once("close", resolve));
    await new Promise<void>((resolve) => okPeer.once("connect", resolve));
    okPeer.end(Buffer.concat([handHeader(7, 101, 2, 1), endFrame]));
    await new Promise((r) => setImmediate(r));
    const okStream = (await conn.acceptBi())!;
    assert.equal(await okStream.read(), null);
    await okStream.write(Buffer.from("pong"));
    await okStream.finish();
    await okClosed;
    assert.ok(Buffer.concat(okReplyChunks).includes(Buffer.from("pong")));

    await endpoint.close();
  } finally {
    for (const s of controlSockets) s.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("FrontConnection forgets the connection and destroys queued sockets when conn.closed rejects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-closed-reject-"));
  const sock = join(dir, "front.sock");
  let streamsPath = "";
  const controlSockets: Socket[] = [];
  let resolveAccept!: (reply: (ok: unknown) => void) => void;
  const acceptAsked = new Promise<(ok: unknown) => void>((r) => { resolveAccept = r; });
  let resolveClosed!: (reject: () => void) => void;
  const closedAsked = new Promise<() => void>((r) => { resolveClosed = r; });
  const server = createServer((s) => {
    controlSockets.push(s);
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk;
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const asked = JSON.parse(pending.slice(0, at));
        if (asked.op === "bind") {
          streamsPath = asked.streams;
          s.write(JSON.stringify({ id: asked.id, ok: { id: "station", sockets: [] } }) + "\n");
        } else if (asked.op === "relayStatus") {
          s.write(JSON.stringify({ id: asked.id, ok: [] }) + "\n");
        } else if (asked.op === "accept") {
          resolveAccept((ok) => s.write(JSON.stringify({ id: asked.id, ok }) + "\n"));
        } else if (asked.op === "conn.closed") {
          resolveClosed(() => s.write(JSON.stringify({ id: asked.id, error: "no such connection" }) + "\n"));
        } else {
          s.write(JSON.stringify({ id: asked.id, ok: null }) + "\n");
        }
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const mesh = withFront({} as Mesh, sock);
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [] });
    const accepted = endpoint.accept();
    const replyAccept = await acceptAsked;
    replyAccept({ conn: 9, remote: "peer", alpn: "74657374", via: null, paths: [], stats: { rxBytes: 0, txBytes: 0 } });
    const conn = (await accepted)!;
    const rejectClosed = await closedAsked;

    // Queue an incoming stream (index 1, waiting on stream 0) on conn 9.
    const queued = connect(streamsPath);
    const queuedClosed = new Promise<void>((resolve) => queued.once("close", resolve));
    await new Promise<void>((resolve) => queued.once("connect", resolve));
    queued.write(handHeader(9, 200, 2, 1));
    await new Promise((r) => setImmediate(r));

    // Rejecting conn.closed must call front.forget(9), destroying the queued socket and ending acceptBi().
    rejectClosed();
    assert.equal(await conn.closed(), "no such connection");
    await queuedClosed;
    assert.equal(await conn.acceptBi(), null);

    await endpoint.close();
  } finally {
    for (const s of controlSockets) s.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the front ending with EPIPE on its control socket settles gone without an unhandled readline error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-epipe-"));
  const sock = join(dir, "front.sock");
  let accepted: Socket | undefined;
  const server = createServer((s) => { accepted = s; });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const front = await Front.open(sock);
    const pending = front.ask("endpoint.addresses");
    accepted!.destroy();
    await front.gone;
    await assert.rejects(pending, /the front is gone/);
    front.close();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the streams' sockets a killed process left are taken away as the next opens; one still running keeps its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-left-"));
  const sock = join(dir, "front.sock");
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  // (a pid no process has: beyond what the systems give)
  const gone = 4_000_000_000;
  await writeFile(join(dir, `mesh-${gone}-1.sock`), "");
  await writeFile(join(dir, `mesh-${gone}-2.sock`), "");
  await writeFile(join(dir, `mesh-${process.ppid}-1.sock`), "");
  await writeFile(join(dir, "mesh-not-ours.sock"), "");
  try {
    const front = await Front.open(sock);
    const left = (await readdir(dir)).sort();
    assert.deepEqual(left, ["front.sock", `mesh-${process.ppid}-1.sock`, "mesh-not-ours.sock", front.streamsPath.slice(dir.length + 1)].sort());
    front.close();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("whether the endpoint is linked to the front is said as its link goes and comes again (ops/health.ts)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-link-"));
  const sock = join(dir, "front.sock");
  const links: Socket[] = [];
  // A front that answers a bind, and anything else with nothing.
  const server = createServer((s) => {
    links.push(s);
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk;
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const asked = JSON.parse(pending.slice(0, at));
        s.write(JSON.stringify({ id: asked.id, ok: asked.op === "bind" ? { id: "station", sockets: [] } : asked.op === "relayStatus" ? [] : null }) + "\n");
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const mesh = withFront({} as Mesh, sock);
    assert.equal(mesh.frontLink!(), "ok", "none bound: none linking");
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [] });
    assert.equal(mesh.frontLink!(), "ok");
    // The front gone: linking to it again until it is back.
    links[0]!.destroy();
    while (mesh.frontLink!() === "ok") await new Promise((r) => setImmediate(r));
    assert.equal(mesh.frontLink!(), "reconnecting");
    while (links.length < 2 || mesh.frontLink!() !== "ok") await new Promise((r) => setImmediate(r));
    // Closed: no longer counted.
    links[1]!.destroy();
    await endpoint.close();
    assert.equal(mesh.frontLink!(), "ok");
  } finally {
    for (const s of links) s.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Another station on this station's key at a relay (2026-11-16): the relay holds this endpoint inactive and says so in its
// status (`conflict`), which the mesh says (`relayConflict`, health.json). Whether the endpoint is the front's or the
// addon's own; and the front's linked again says what the front it is linked to now says, not the one gone.
test("a relay holding an endpoint inactive for another of its key is said by the mesh, the front's and the addon's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-relays-"));
  const sock = join(dir, "front.sock");
  const links: Socket[] = [];
  // Each link's front says its relays: the first's held inactive, the next's not (it came back, the other gone).
  const relaysOf = (link: number) => [{ url: "https://r.example/", connected: true, access: "https://r.example/", conflict: link === 0 }];
  const server = createServer((s) => {
    const link = links.push(s) - 1;
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk;
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const asked = JSON.parse(pending.slice(0, at));
        s.write(JSON.stringify({ id: asked.id, ok: asked.op === "bind" ? { id: "station", sockets: [] } : asked.op === "relayStatus" ? relaysOf(link) : null }) + "\n");
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const mesh = withFront({} as Mesh, sock);
    assert.equal(mesh.relayConflict?.(), false, "none bound: none held inactive");
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [] });
    // As bound: its relays as the front said them then.
    assert.equal(mesh.relayConflict!(), true);
    // The front gone and another linked: what that one says, at once.
    links[0]!.destroy();
    while (mesh.frontLink!() === "ok") await new Promise((r) => setImmediate(r));
    while (links.length < 2 || mesh.frontLink!() !== "ok") await new Promise((r) => setImmediate(r));
    assert.equal(mesh.relayConflict!(), false, "what the front gone said of its relays is not this one's");
    await endpoint.close();
  } finally {
    for (const s of links) s.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }

  // The addon's endpoint (no front): kept while bound, its status read as asked.
  const said = { conflict: false };
  let closed = 0;
  const addon = {
    bind: async () => ({
      relayStatus: () => [{ url: "https://r.example/", connected: true, access: "https://r.example/", conflict: said.conflict }],
      close: async () => void closed++,
    }),
  } as unknown as Mesh;
  const native = await import("../src/mesh/native.ts");
  const own = (native as Record<string, unknown>).withRelays as ((m: Mesh) => Mesh) | undefined;
  assert.equal(typeof own, "function", "the addon's mesh keeps what it binds (withRelays)");
  const mesh = own!(addon);
  const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [] });
  assert.equal(mesh.relayConflict!(), false);
  said.conflict = true;
  assert.equal(mesh.relayConflict!(), true);
  await endpoint.close();
  assert.equal(closed, 1);
  assert.equal(mesh.relayConflict!(), false, "closed: no longer counted");
});

// A relay put in or taken out as the station runs (relays.ts keepRelays: a workspace turning still.fail's off) stays so
// across the front's link made again: bound again as the endpoint is now, not as it was first bound.
test("the front's endpoint linked again is bound with the relays it is on now", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-rebind-"));
  const sock = join(dir, "front.sock");
  const links: Socket[] = [];
  const bound: string[][] = [];
  const tokens: (string | undefined)[] = [];
  const told: { link: number; op: string; args?: unknown }[] = [];
  const server = createServer((s) => {
    const link = links.push(s);
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk;
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const asked = JSON.parse(pending.slice(0, at));
        told.push({ link, op: asked.op, args: asked.args });
        if (asked.op === "bind") bound.push(asked.options.relayUrls);
        if (asked.op === "bind") tokens.push(asked.options.relayToken);
        s.write(JSON.stringify({ id: asked.id, ok: asked.op === "bind" ? { id: "station", sockets: [] } : asked.op === "relayStatus" ? [] : null }) + "\n");
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const mesh = withFront({} as Mesh, sock);
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: ["https://ours.example", "https://own.example"] });
    await endpoint.removeRelay("https://ours.example/");
    await endpoint.insertRelay("https://more.example");
    await endpoint.insertRelay("https://own.example/", "relay-token");
    await endpoint.disabledRelays!("peer-a", ["https://ours.example"], true);
    await endpoint.disabledRelays!("peer-b", ["https://ours.example"], false);
    await endpoint.disabledRelays!("peer-b", [], false);
    const activeScope = { scope: "01".repeat(32), peers: [], relayUrls: ["https://own.example"] };
    const removedScope = { ...activeScope, scope: "02".repeat(32) };
    await endpoint.meshConfigure!(activeScope);
    await endpoint.meshConfigure!(removedScope);
    await endpoint.meshRemove!(removedScope.scope);
    await endpoint.route!(Buffer.from("test"), ["/tmp/test.sock"], ["GET /test"]);
    links[0]!.destroy();
    while (mesh.frontLink!() === "ok") await new Promise((r) => setImmediate(r));
    while (links.length < 2 || mesh.frontLink!() !== "ok") await new Promise((r) => setImmediate(r));
    assert.deepEqual(bound, [["https://ours.example", "https://own.example"], ["https://own.example", "https://more.example"]]);
    // The relay token goes on to the front with its relay, and a front linked to anew is bound with it.
    assert.deepEqual(told.filter((x) => x.link === 1 && x.op === "insertRelay").map((x) => x.args), [{ url: "https://more.example" }, { url: "https://own.example/", token: "relay-token" }]);
    assert.deepEqual(tokens, [undefined, "relay-token"]);
    assert.deepEqual(told.filter((x) => x.link === 2 && x.op === "disabledRelays").map((x) => x.args), [{ peer: "peer-a", relays: ["https://ours.example"], public: true }]);
    assert.deepEqual(told.filter((x) => x.link === 2 && x.op === "meshConfigure").map((x) => x.args), [activeScope]);
    const replay = told.findIndex((x) => x.link === 2 && x.op === "disabledRelays");
    const routed = told.findIndex((x) => x.link === 2 && x.op === "route");
    assert.ok(replay >= 0 && routed > replay, "restrictions replay before incoming requests are routed");
    await endpoint.close();
  } finally {
    for (const s of links) s.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// What the station sets on its endpoint as it runs (mesh.ts applyNetwork's congestion controller, relays.ts keepRelays'
// kept relays and their entries, whether still.fail's own relays are used) stays so across the front's link made
// again: before, a front started again was bound as the endpoint first was and told none of these, so the station ran
// on what it had turned off until it next changed them.
test("the front's endpoint linked again is given the congestion, kept relays, entries and public relays set as it ran", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-settings-"));
  const sock = join(dir, "front.sock");
  const links: Socket[] = [];
  const bound: unknown[] = [];
  const told: { link: number; op: string; args?: unknown }[] = [];
  const server = createServer((s) => {
    const link = links.push(s);
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk;
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const asked = JSON.parse(pending.slice(0, at));
        told.push({ link, op: asked.op, args: asked.args });
        if (asked.op === "bind") bound.push(asked.options.congestion);
        s.write(JSON.stringify({ id: asked.id, ok: asked.op === "bind" ? { id: "station", sockets: [] } : asked.op === "relayStatus" ? [] : null }) + "\n");
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const mesh = withFront({} as Mesh, sock);
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [], congestion: "cubic" });
    endpoint.setCongestion!("bbr");
    endpoint.keep(["https://a.example"]);
    endpoint.keep(["https://b.example"]);
    const entries = [{ entry: "https://edge.example", relay: "https://b.example" }];
    await (endpoint as unknown as { setRelayEntries(e: typeof entries): Promise<void> }).setRelayEntries(entries);
    await endpoint.publicRelays(true);
    await endpoint.publicRelays(false);
    await endpoint.route!(Buffer.from("test"), ["/tmp/test.sock"], ["GET /test"]);
    while (told.filter((x) => x.link === 1 && (x.op === "keep" || x.op === "setCongestion")).length < 3) await new Promise((r) => setImmediate(r));
    links[0]!.destroy();
    while (mesh.frontLink!() === "ok") await new Promise((r) => setImmediate(r));
    while (links.length < 2 || mesh.frontLink!() !== "ok") await new Promise((r) => setImmediate(r));
    assert.deepEqual(bound, ["cubic", "bbr"], "bound again with the congestion controller set as it ran");
    const again = told.filter((x) => x.link === 2);
    assert.deepEqual(again.filter((x) => x.op === "keep").map((x) => x.args), [{ urls: ["https://b.example"] }]);
    assert.deepEqual(again.filter((x) => x.op === "setRelayEntries").map((x) => x.args), [{ entries }]);
    assert.deepEqual(again.filter((x) => x.op === "publicRelays").map((x) => x.args), [{ on: false }]);
    const routed = again.findIndex((x) => x.op === "route");
    assert.ok(again.findIndex((x) => x.op === "publicRelays") < routed, "given again before requests are routed");
    await endpoint.close();
  } finally {
    for (const s of links) s.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a front linked to anew that has no such operation is linked to all the same, and one never given them is told none", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-settings-old-"));
  const sock = join(dir, "front.sock");
  const links: Socket[] = [];
  const told: { link: number; op: string }[] = [];
  // The second front is from before setRelayEntries and publicRelays.
  const server = createServer((s) => {
    const link = links.push(s);
    let pending = "";
    s.on("data", (chunk) => {
      pending += chunk;
      for (let at; (at = pending.indexOf("\n")) >= 0; pending = pending.slice(at + 1)) {
        const asked = JSON.parse(pending.slice(0, at));
        told.push({ link, op: asked.op });
        if (link >= 2 && (asked.op === "setRelayEntries" || asked.op === "publicRelays")) s.write(JSON.stringify({ id: asked.id, error: `no operation ${asked.op}` }) + "\n");
        else s.write(JSON.stringify({ id: asked.id, ok: asked.op === "bind" ? { id: "station", sockets: [] } : asked.op === "relayStatus" ? [] : null }) + "\n");
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    // Never given: nothing told again.
    const mesh = withFront({} as Mesh, sock);
    const endpoint = await mesh.bind({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [] });
    links[0]!.destroy();
    while (mesh.frontLink!() === "ok") await new Promise((r) => setImmediate(r));
    while (links.length < 2 || mesh.frontLink!() !== "ok") await new Promise((r) => setImmediate(r));
    assert.deepEqual(told.filter((x) => x.link === 2).map((x) => x.op), ["bind", "relayStatus"], "a front never given them is told none");
    // Given, then the front from before: refused, linked all the same.
    await (endpoint as unknown as { setRelayEntries(e: unknown[]): Promise<void> }).setRelayEntries([]).catch(() => {});
    await endpoint.publicRelays(true).catch(() => {});
    const before = links.length;
    links[1]!.destroy();
    while (mesh.frontLink!() === "ok") await new Promise((r) => setImmediate(r));
    while (links.length <= before || mesh.frontLink!() !== "ok") await new Promise((r) => setImmediate(r));
    assert.equal(links.length, before + 1, "linked on the first try, the refusals let be");
    await endpoint.close();
  } finally {
    for (const s of links) s.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("streamNotHanded rejects pending and subsequent socketOf with LocalStreamHandoffError", async () => {
  const dir = await mkdtemp(join(tmpdir(), "front-not-handed-"));
  const sock = join(dir, "front.sock");
  let accepted: Socket | undefined;
  const server = createServer((s) => { accepted = s; });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const front = await Front.open(sock);
    // Case 1: socketOf is already awaiting stream 41 when streamNotHanded arrives.
    const waiting = front.socketOf(41, 10);
    accepted!.write(JSON.stringify({ event: "streamNotHanded", stream: 41, conn: 10, error: "Connection refused (os error 61)" }) + "\n");
    await assert.rejects(
      waiting,
      (e: unknown) => e instanceof LocalStreamHandoffError && /Connection refused/.test(e.message),
    );
    // Case 2: streamNotHanded arrives before socketOf(42, 10) is called.
    accepted!.write(JSON.stringify({ event: "streamNotHanded", stream: 42, conn: 10, error: "backlog full" }) + "\n");
    // Wait a tick for readline to process the control line.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Give the socket a micro-roundtrip via an ask to ensure line 42 was read deterministically.
    let answered = false;
    accepted!.once("data", (buf) => {
      const req = JSON.parse(buf.toString("utf8").trim());
      accepted!.write(JSON.stringify({ id: req.id, ok: true }) + "\n");
      answered = true;
    });
    await front.ask("ping");
    assert.equal(answered, true);
    await assert.rejects(
      front.socketOf(42, 10),
      (e: unknown) => e instanceof LocalStreamHandoffError && /backlog full/.test(e.message),
    );
    front.close();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
