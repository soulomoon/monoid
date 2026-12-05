// An endpoint on a device taking connections (iroh.ts, `accept`): bound to take an ALPN, another endpoint connects to
// it on that one, and it has the connection with the ALPN agreed and who opened it; a stream both ways goes over it,
// and closing the endpoint answers the accept waiting with null. Over Node's addon (hosts/node-iroh.ts) and over the
// bridge (hosts/bridge.ts, its shell here in JavaScript as node-shell.ts), relays off, on this machine; the browser's
// binding, which takes none, has no `accept`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Fiber } from "effect";
import { Bridge, bridgeIroh } from "../src/hosts/bridge.ts";
import { loadAddon, nodeIroh } from "../src/hosts/node-iroh.ts";
import { type Addon, addonIroh } from "../src/hosts/node-addon.ts";
import type { Iroh, IrohStream } from "../src/iroh.ts";
import { type BoundConnection, type BoundEndpoint, type BoundStream, wrapIroh } from "../src/iroh-bindings.ts";
import { NodeShell } from "./node-shell.ts";
import { run } from "./run.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const utf8 = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const skip = loadAddon() === null ? "the mesh addon is not built here" : false;

async function readAll(stream: IrohStream): Promise<string> {
  let all = "";
  for (;;) {
    const chunk = await run(stream.read());
    if (chunk === null) return all;
    all += text(chunk);
  }
}

/// Where an endpoint of the addon listens, on this machine.
function loopback(endpoint: J): string[] {
  const socket = (endpoint.sockets() as string[]).find((s) => !s.startsWith("["));
  assert.ok(socket, "it listens on IPv4");
  return [`127.0.0.1:${socket.slice(socket.lastIndexOf(":") + 1)}`];
}

/// `iroh` binds both ends; `bound(i)`: the addon's endpoint the `i`th bind made.
async function acceptsOver(iroh: Iroh, bound: (i: number) => J, relayControls: boolean | ("setDisabledRelays" | "insertRelay" | "removeRelay")[] = false) {
  const a = await run(iroh.bind({ secretKey: randomBytes(32), relayUrls: [], lookup: false, relayOnly: false }));
  const b = await run(iroh.bind({ secretKey: randomBytes(32), relayUrls: [], lookup: false, relayOnly: false, alpns: [utf8("test/1")] }));
  assert.equal(typeof b.accept, "function");
  for (const method of ["setDisabledRelays", "insertRelay", "removeRelay"] as const) {
    const offered = Array.isArray(relayControls) ? relayControls.includes(method) : relayControls;
    assert.equal(typeof b[method], offered ? "function" : "undefined", method);
  }
  a.addAddr({ id: b.id(), ips: loopback(bound(1)) });
  const coming = run(b.accept!());
  const out = await run(a.connect({ id: b.id() }, utf8("test/1"), []));
  assert.equal(out.remoteId(), b.id());
  const taken = await coming;
  assert.ok(taken !== null);
  assert.equal(text(taken.alpn), "test/1");
  assert.equal(taken.connection.remoteId(), a.id());

  const ask = await run(out.openBi());
  await run(ask.write(utf8("hello\n")));
  await run(ask.finish());
  const asked = await run(taken.connection.acceptBi());
  assert.ok(asked !== null);
  const line = await readAll(asked);
  assert.equal(line, "hello\n");
  await run(asked.write(utf8(`echo ${line}`)));
  await run(asked.finish());
  assert.equal(await readAll(ask), "echo hello\n");

  out.close(0, "done");
  const waiting = run(b.accept!());
  await run(b.close());
  assert.equal(await waiting, null);
  await run(a.close());
}

test("the Node host's endpoint takes a connection on its ALPN", { skip }, async () => {
  const addon = loadAddon() as J;
  const seen: J[] = [];
  const watched = {
    bind: async (o: J) => {
      const e = await addon.bind(o);
      seen.push(e);
      return e;
    },
  };
  // (the addon's: relays put in and taken out, a token given with them; no `setDisabledRelays` of the shell's shape)
  await acceptsOver(nodeIroh(watched)!, (i) => seen[i], ["insertRelay", "removeRelay"]);
});

test("the bridge's endpoint takes a connection on its ALPN", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "accept-"));
  const native = new NodeShell(dir);
  const bridge = new Bridge(native);
  native.bridge = bridge;
  await acceptsOver(bridgeIroh(bridge), (i) => native.bound[i], true);
  for (const op of ["iroh.bind", "iroh.accept", "iroh.connect"]) assert.ok(native.calls.includes(op), op);
  native.host.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a binding without accept gives an endpoint without it", async () => {
  const none = async () => ({ id: () => "00" }) as unknown as BoundEndpoint;
  const endpoint = await run(wrapIroh(none, (b) => b).bind({ secretKey: new Uint8Array(32), relayUrls: [], lookup: false, relayOnly: false }));
  assert.equal(endpoint.accept, undefined);
  assert.equal("accept" in endpoint, false);
  for (const method of ["setDisabledRelays", "insertRelay", "removeRelay"] as const) assert.equal(method in endpoint, false);
});

test("browser relay controls preserve arguments, completion and failures through the Effect wrapper", async () => {
  const calls: unknown[] = [];
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const bound = {
    id: () => "00",
    setDisabledRelays: async (id: string, relays: string[]) => { calls.push([id, relays]); await ready; },
    insertRelay: async (url: string) => { calls.push(url); },
    removeRelay: async () => { throw Error("relay removal failed"); },
  } as unknown as BoundEndpoint;
  const endpoint = await run(wrapIroh(async () => bound, b => b, { relayControls: true }).bind({ secretKey: new Uint8Array(32), relayUrls: [], lookup: false, relayOnly: true }));
  let completed = false;
  const pending = run(endpoint.setDisabledRelays!("01".repeat(32), ["https://relay.invalid/"])).then(() => { completed = true; });
  assert.equal(completed, false);
  release();await pending;
  await run(endpoint.insertRelay!("https://relay.invalid/"));
  await assert.rejects(run(endpoint.removeRelay!("https://relay.invalid/")), /relay removal failed/);
  assert.deepEqual(calls, [["01".repeat(32), ["https://relay.invalid/"]], "https://relay.invalid/"]);
});

test("the station addon's endpoint takes a relay token as relays are put in, so the mesh can give it one", async () => {
  const calls: unknown[] = [];
  const bound = {
    id: () => "00",
    insertRelay: async (url: string, token?: string) => { calls.push([url, token]); },
    removeRelay: async () => {},
  } as unknown as BoundEndpoint;
  const options: unknown[] = [];
  const addon = { bind: async (o: unknown) => { options.push(o); return bound; } } as unknown as Addon;
  const endpoint = await run(addonIroh(addon).bind({ secretKey: new Uint8Array(32), relayUrls: [], lookup: false, relayOnly: true, relayToken: "t-bound" }));
  assert.equal(typeof endpoint.insertRelay, "function", "insertRelay offered (Mesh.relayToken gives the token through it)");
  await run(endpoint.insertRelay!("https://relay.invalid/", "t-1"));
  assert.deepEqual(calls, [["https://relay.invalid/", "t-1"]]);
  assert.equal((options[0] as { relayToken?: string }).relayToken, "t-bound");
});

test("interrupting wrapIroh stream open or accept resets the late stream", async () => {
  const resets: { tag: string; code: number }[] = [];
  const mkStream = (tag: string): BoundStream => ({
    read: async () => null,
    write: async () => {},
    finish: async () => {},
    stopped: async () => null,
    reset: (code) => void resets.push({ tag, code }),
  });
  let resolveBi!: (s: BoundStream) => void;
  let resolveUni!: (s: BoundStream) => void;
  let resolveAcc!: (s: BoundStream | null) => void;
  const conn: BoundConnection = {
    remoteId: () => "peer",
    openBi: () => new Promise<BoundStream>((r) => { resolveBi = r; }),
    openUni: () => new Promise<BoundStream>((r) => { resolveUni = r; }),
    acceptBi: () => new Promise<BoundStream | null>((r) => { resolveAcc = r; }),
    close: () => {},
    closeReason: () => null,
    closedInfo: () => new Promise(() => {}),
    paths: () => [],
    stats: () => ({ rxBytes: 0, txBytes: 0 }),
  };
  const bound = {
    id: () => "00",
    connect: async () => conn,
    relayStatus: () => [],
    addAddr: () => {},
    networkChange: async () => {},
    close: async () => {},
  } as unknown as BoundEndpoint;
  const endpoint = await run(wrapIroh(async () => bound, (b) => b).bind({ secretKey: new Uint8Array(32), relayUrls: [], lookup: false, relayOnly: true }));
  const wrapped = await run(endpoint.connect({ id: "peer" }, utf8("test/1"), []));

  const fBi = Effect.runFork(wrapped.openBi());
  const fUni = Effect.runFork(wrapped.openUni());
  const fAcc = Effect.runFork(wrapped.acceptBi());
  await run(Fiber.interrupt(fBi));
  await run(Fiber.interrupt(fUni));
  await run(Fiber.interrupt(fAcc));

  resolveBi(mkStream("bi"));
  resolveUni(mkStream("uni"));
  resolveAcc(mkStream("acc"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(resets, [
    { tag: "bi", code: 0 },
    { tag: "uni", code: 0 },
    { tag: "acc", code: 0 },
  ]);
});
