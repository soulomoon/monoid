// A request that may go only on the local network (mesh/bus.ts `LAN_ONLY`, a backup's: replica/copies.ts) goes only
// where its connection's chosen path is direct to an address of the local network (mesh/lan.ts): through a relay, or
// direct across the internet, nothing of it is written and the asker is told `NotLan`; others go as ever.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { CHECK_BYTES, LAN_ONLY, REUSE_ONLY, NoLink, NotLan, withBytes } from "../src/mesh/bus.ts";
import { isLanAddress, onLan } from "../src/mesh/lan.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, PeerGone, mayHaveRun, peerCall, servePeer } from "../src/mesh/peer.ts";
import type { Connection, Endpoint } from "../src/mesh/native.ts";
import { given } from "./hub-fakes.ts";
import { memoryMesh } from "./memory-mesh.ts";

type Path = { selected: boolean; relay?: string | null; ip?: string | null };

const cloudOf = (station: string, peers: string[]): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "ws", workspace_name: "ws", name: "", station, peers: peers.map((id) => ({ id })), revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });

/// `endpoint`, its connections going by `paths` as they are now.
function goingBy(endpoint: Endpoint, paths: () => Path[]): Endpoint {
  return new Proxy(endpoint, {
    get(target, key) {
      if (key === "connect") {
        return async (...args: Parameters<Endpoint["connect"]>) => {
          const conn = await target.connect(...args);
          return new Proxy(conn, {
            get(c, k) {
              if (k === "paths") return () => paths();
              const v = (c as any)[k];
              return typeof v === "function" ? v.bind(c) : v;
            },
          }) as Connection;
        };
      }
      const v = (target as any)[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

test("local network addresses: private, link-local, loopback and unique-local; not public, nor shared address space", () => {
  for (const a of ["10.1.2.3:4", "172.16.0.1:1", "172.31.255.255:9", "192.168.1.20:5555", "169.254.3.4:1", "127.0.0.1:2", "[fe80::1%en0]:7", "[fd12:3456::1]:8", "[::1]:9", "[::ffff:192.168.0.2]:1", "10.0.0.1"]) {
    assert.equal(isLanAddress(a), true, a);
  }
  for (const a of ["8.8.8.8:53", "172.32.0.1:1", "100.64.0.1:1", "180.155.2.10:4000", "[2001:db8::1]:5", "[::ffff:8.8.8.8]:1", "", "not an address"]) {
    assert.equal(isLanAddress(a), false, a);
  }
  assert.equal(onLan([{ selected: true, ip: "192.168.1.2:1" }]), true);
  assert.equal(onLan([{ selected: true, relay: "https://relay.example/", ip: null }, { selected: false, ip: "192.168.1.2:1" }]), false, "a relay chosen");
  assert.equal(onLan([{ selected: true, ip: "35.1.2.3:1" }]), false, "direct across the internet");
  assert.equal(onLan([]), false, "no path said");
  // (a mesh scope's own way names neither relay nor address: its underlay may go through our relays)
  assert.equal(onLan([{ selected: true, relay: null, ip: null }]), false, "a scope's way alone is not local");
  assert.equal(onLan([{ selected: true, relay: null, ip: null }, { selected: false, relay: null, ip: "127.0.0.1:4000" }]), true, "beside a direct local way it is");
  assert.equal(onLan([{ selected: true }, { selected: false, relay: "https://relay.example/" }, { selected: false, ip: "35.1.2.3:1" }]), false, "beside a relay and a public address it is not");
});

test("a request that may go only on the local network is not sent through a relay, nor direct across the internet; others are", async () => {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [source, target] = await Promise.all([bind(), bind()]);
  const heard: string[] = [];
  const remote: any = { handle: async (_ws: string, _peer: string, request: any) => { heard.push(String(request.method)); return { ok: true }; } };
  void (async () => {
    for (;;) {
      const conn = await target.accept();
      if (!conn) return;
      void servePeer(conn, cloudOf(target.id(), [source.id()]), remote).catch(() => {});
    }
  })();
  let paths: Path[] = [{ selected: true, relay: "https://relay.example/", ip: null }];
  const call = peerCall(goingBy(source, () => paths), cloudOf(source.id(), [target.id()]), (id) => ({ id }), undefined, 60_000, { checkMs: 60_000, lanWaitMs: 0 });
  try {
    const relayed = await given(call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }).then(() => null, (e: Error) => e), "refused");
    assert.ok(relayed instanceof NotLan, `told NotLan: ${relayed}`);
    assert.deepEqual(await given(call(target.id(), "ws", { method: "replica.hello" }), "a hello goes"), { ok: true });
    paths = [{ selected: true, ip: "35.1.2.3:7000" }];
    const across = await given(call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }).then(() => null, (e: Error) => e), "refused");
    assert.ok(across instanceof NotLan, "direct across the internet is not the local network");
    assert.deepEqual(heard, ["replica.hello"], "nothing of the refused requests reached the other station");
    // (a mesh scope's own way chosen: refused alone, sent where the connection also has a way direct on the LAN)
    paths = [{ selected: true, relay: null, ip: null }];
    const scoped = await given(call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }).then(() => null, (e: Error) => e), "refused");
    assert.ok(scoped instanceof NotLan, "a scope's way alone is not the local network");
    paths = [{ selected: true, relay: null, ip: null }, { selected: false, relay: null, ip: "127.0.0.1:4000" }];
    assert.deepEqual(await given(call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }), "sent beside a local way"), { ok: true });
    heard.pop();
    paths = [{ selected: true, ip: "192.168.1.20:7000" }];
    assert.deepEqual(await given(call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }), "sent on the local network"), { ok: true });
    assert.deepEqual(heard, ["replica.hello", "replica.put"], "on the local network it goes, on the same connection");
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
});

test("a final LAN copy neither dials after a recent hello nor waits for another dial", async t => {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN], relayUrls: [], discovery: false });
  const [source, target] = await Promise.all([bind(), bind()]);
  const path = goingBy(source, () => [{ selected: true, ip: "192.168.1.20:7000" }]);
  const call = peerCall(path, cloudOf(source.id(), [target.id()]), id => ({ id }));
  const heard: string[] = [];
  const remote: any = { handle: async (_ws: string, _peer: string, request: any) => { heard.push(request.method); return {}; } };
  const serve = async () => {
    const conn = (await target.accept())!;
    void servePeer(conn, cloudOf(target.id(), [source.id()]), remote).catch(() => {});
    return conn;
  };
  const dial = t.mock.method(source, "connect");
  const final = () => call(target.id(), "ws", { method: "replica.held", [LAN_ONLY]: true, [REUSE_ONLY]: true });
  try {
    const hello = call(target.id(), "ws", { method: "replica.hello" });
    const conn = await serve();
    await hello;
    conn.close(0, "gone");
    await assert.rejects(given(final(), "no open connection"), NoLink);
    assert.equal(dial.mock.callCount(), 1);
    assert.deepEqual(heard, ["replica.hello"]);

    const normal = call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true, [CHECK_BYTES]: () => {} });
    await assert.rejects(given(final(), "no wait for the dial"), NoLink);
    await serve();
    await normal;
    await final();
    assert.deepEqual(heard, ["replica.hello", "replica.put", "replica.held"]);
    assert.equal(dial.mock.callCount(), 2);
  } finally {
    call.close?.();
    await Promise.all([source.close(), target.close()]);
  }
});

for (const alpn of [PEER_ALPN, PEER_BYTES_ALPN]) test(`a queued LAN request can expire before its first byte (${alpn})`, async () => {
  const mesh = memoryMesh({ streams: 1 });
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [alpn], relayUrls: [], discovery: false });
  const [source, target] = await Promise.all([bind(), bind()]);
  const path = goingBy(source, () => [{ selected: true, ip: "192.168.1.20:7000" }]);
  const call = peerCall(path, cloudOf(source.id(), [target.id()]), id => ({ id }));
  const ask = (request: object) => call(target.id(), "ws", { method: "replica.held", [LAN_ONLY]: true, ...request });
  try {
    const first = ask({});
    const conn = (await target.accept())!;
    const busy = (await conn.acceptBi())!;
    assert.ok(await busy.read());
    const stopped = new Error("stopped");
    let checks = 0;
    const request = { [REUSE_ONLY]: true, [CHECK_BYTES]: () => { checks++; throw stopped; } };
    const queued = ask(alpn === PEER_ALPN ? request : withBytes(request, (async function* () { yield Buffer.from("body"); })()))
      .catch(e => e);
    assert.equal(checks, 0);
    await busy.write(Buffer.from('{"result":1}\n'));
    await busy.finish();
    assert.equal(await first, 1);
    assert.equal(await given(queued, "local rejection"), stopped);
    assert.equal(checks, 1);
    assert.equal(mayHaveRun(stopped), false);
    const cancelled = (await conn.acceptBi())!;
    await assert.rejects(cancelled.read(), /stream reset/);
    await cancelled.reset(0);
    // The same connection and its only stream slot still work.
    const next = ask({});
    const free = (await given(conn.acceptBi(), "stream slot released"))!;
    assert.ok(await free.read());
    await free.write(Buffer.from('{"result":2}\n'));
    await free.finish();
    assert.equal(await next, 2);
  } finally {
    call.close?.();
    await Promise.all([source.close(), target.close()]);
  }
});

test("a new connection on a relay a moment before its path turns direct on the local network is waited for, not refused", async () => {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [source, target] = await Promise.all([bind(), bind()]);
  const remote: any = { handle: async () => ({ ok: true }) };
  void (async () => {
    for (;;) {
      const conn = await target.accept();
      if (!conn) return;
      void servePeer(conn, cloudOf(target.id(), [source.id()]), remote).catch(() => {});
    }
  })();
  // (the path asked: on a relay the first two times, then direct on the local network)
  let asked = 0;
  const paths = (): Path[] => (++asked <= 2 ? [{ selected: true, relay: "https://relay.example/", ip: null }] : [{ selected: true, ip: "10.0.0.5:7000" }]);
  const call = peerCall(goingBy(source, paths), cloudOf(source.id(), [target.id()]), (id) => ({ id }), undefined, 60_000, { checkMs: 60_000, lanWaitMs: 60_000 });
  try {
    // (not `given`: the wait between asks is a timer of the machine's own, which `given` takes for nothing to come)
    assert.deepEqual(await call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }), { ok: true });
    assert.ok(asked >= 3, "its path asked again until it turned direct");
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
});

test("a connection whose paths cannot be asked, or that names none chosen, fails as that, not as off the local network", async () => {
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [source, target] = await Promise.all([bind(), bind()]);
  const remote: any = { handle: async () => ({ ok: true }) };
  void (async () => {
    for (;;) {
      const conn = await target.accept();
      if (!conn) return;
      void servePeer(conn, cloudOf(target.id(), [source.id()]), remote).catch(() => {});
    }
  })();
  const call = peerCall(goingBy(source, () => { throw new Error("the front did not answer"); }), cloudOf(source.id(), [target.id()]), (id) => ({ id }), undefined, 60_000, { checkMs: 60_000, lanWaitMs: 0 });
  // (no path chosen at all: a connection gone or dead, as the shell says a gone one's paths)
  const pathless = peerCall(goingBy(source, () => []), cloudOf(source.id(), [target.id()]), (id) => ({ id }), undefined, 60_000, { checkMs: 60_000, lanWaitMs: 0 });
  try {
    const got = await given(call(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }).then(() => null, (e: Error) => e), "failed");
    assert.ok(got instanceof Error && !(got instanceof NotLan), `not NotLan: ${got}`);
    const none = await given(pathless(target.id(), "ws", { method: "replica.put", [LAN_ONLY]: true }).then(() => null, (e: Error) => e), "failed");
    assert.ok(none instanceof PeerGone, `no path chosen fails as gone, not NotLan: ${none}`);
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
});
