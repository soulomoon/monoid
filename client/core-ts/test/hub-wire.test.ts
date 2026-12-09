import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Deferred, Effect, Exit, Fiber, Queue, Scope } from "effect";
import {
  decodeHubStream, EMPTY_HUB_BODY, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO, FLAG_ZSTD, HUB_RESET,
  HUB_STREAM_CHUNK_MAX, HUB_STREAM_DECOMPRESSED_MAX, HUB_STREAM_WINDOW, type HubStreamFrame,
} from "../../../shared/hub-stream-frame.ts";
import { Admin } from "../../../station/src/api/admin.ts";
import { Events } from "../../../station/src/api/events.ts";
import { OLDEST_CORE } from "../../../station/src/api/oldest.ts";
import type { Cloud } from "../../../station/src/cloud/state.ts";
import { HubClient } from "../../../station/src/mesh/hub-client.ts";
import type { Revocation } from "../../../station/src/mesh/credential.ts";
import { HubStreamBridge } from "../../../station/src/mesh/hub-stream-bridge.ts";
import { given, testClock } from "../../../station/test/hub-fakes.ts";
import { MockHub, manualTimers, settle } from "../../../station/test/mock-hub.ts";
import { CoreError, HostError } from "../src/error.ts";
import type { Host, WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { SseParser } from "../src/sse.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HubStationWire, isClientHubIrohOnly, makeClientHubPqKey, normalizeHubUrl } from "../src/station/hub-wire.ts";
import { BULK, WAKE } from "../src/station/requests.ts";
import { readAll, replyHeader, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import { utf8 } from "../src/util.ts";
import { STORAGE_KEY } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { account as storedAccount } from "./helpers.ts";

const WS = "workspace";
const URL = "ws://127.0.0.1/v1/hub/ws";
const ST = new StationAddr(WS, "station");
const head = (path: string, method = "GET", headers: [string, string][] = []): RequestHead => ({
  method, path: "/admin/api" + path, headers: [["stillfail-build", "0.1.13001"], ...headers],
});
const current = { value: 1 };
const page = "x".repeat(24_000);

function fixture(t: import("node:test").TestContext, real = true, compressRequest = false, unzstd?: Host["unzstd"]) {
  const hub = new MockHub();
  const counts: { frame: HubStreamFrame; role: string }[] = [];
  hub.observeBinary = (frame, role) => counts.push({ frame, role });
  const timers = manualTimers();
  const time = testClock();
  const listeners = new Set<() => void>();
  const key = generateKeyPairSync("ed25519");
  let locked = false;
  let revocations: Revocation[] = [];
  const keys = { keys: [{ ...key.publicKey.export({ format: "jwk" }), kid: "grant" }] };
  const cloud = {
    state: { workspace: WS, grant_keys: keys },
    home: () => WS,
    membership: (ws: string) => ws === WS ? { workspace: WS, revocations } : null,
    rigIn: () => null,
    locked: () => locked ? {} : null,
    chain: () => null,
    grantKeys: () => keys,
    listen: (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; },
  } as unknown as Cloud;

  const issue = (user = "lin", role = "member", expired = false, ws = WS, ttl = 3600) => {
    const value = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const end = Math.floor(Date.now() / 1000);
    const addr = `${user}@example.com`;
    const grant = value({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "grant" }) + "." + value({
      iss: "stillfail-cloud", sub: user, email: addr, name: user, device: `device-${user}`, role, ws,
      iat: end - 100, exp: end + (expired ? -1 : ttl), sid: `sid-${user}`,
    });
    return grant + "." + sign(null, Buffer.from(grant), key.privateKey).toString("base64url");
  };

  const readers = {
    names: new Map(),
    read: async (op: string) => {
      if (op === "sharedOf") return JSON.stringify({ rows: [] });
      return JSON.stringify({ text: page });
    },
  } as unknown as ConstructorParameters<typeof Admin>[0];
  let unlog = 0;
  const attachments: { station: HubClient; bridge: HubStreamBridge }[] = [];
  const attach = (addr: StationAddr) => {
    const events = new Events({
      readers, clock: time.clock, said: () => [], subscribe: () => () => {}, host: async () => ({ cpu: current.value, station: addr.station }),
      jobLog: (id) => id === "job" ? "/no-log-file-stillfail-hub-test" : null,
      logNow: async () => ({ text: addr.station + " job output", outputAt: 1 }),
      sessionExists: () => true,
      held: () => ["current"],
      heldNow: async () => ({ current: [{ type: "steps", steps: [{ id: "step-1" }] }] }),
      loginScreen: (_id, send) => {
        send({ rows: ["login prompt"], cursor: { x: 0, y: 0 }, echo: false, live: true });
        return () => { unlog++; };
      },
      inVault: (viewer) => viewer.sub === "lin",
    });
    const admin = new Admin(readers, { events });
    const station = new HubClient({ url: URL, station: addr.station, workspaces: () => [WS], cursorPath: null, dial: hub.dial, after: timers.after });
    const bridge = new HubStreamBridge(station, { cloud, admin, workspaces: () => [WS] });
    attachments.push({ station, bridge });
    if (real) bridge.start();
    station.start();
    return { events, station };
  };
  const { events, station } = attach(ST);
  const runners: Runner[] = [];
  const wires: HubStationWire[] = [];
  let sendClient: ((frame: Uint8Array) => void) | undefined;
  let endClient: (() => void) | undefined;
  t.after(() => {
    for (const w of wires) w.closeAll();
    for (const r of runners) r.shutdown();
    for (const { bridge, station } of attachments) { bridge.stop(); station.stop(); }
  });
  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const makeWire = (credential: string | undefined, fetchCredential?: (_ws: string, _device: string, fresh: boolean) => Effect.Effect<string>, fallback = false, readOnly = false, lockActive?: () => boolean) => {
    const runner = new Runner();
    runners.push(runner);
    const host = {
      nowMs: Date.now, monotonicMs: () => 0, unzstd,
      websocketDuplex: () => Effect.gen(function* () {
        const inbox = yield* Queue.unbounded<WsFrame | null>();
        const socket = yield* Effect.acquireRelease(
          Effect.sync(() => hub.dial(URL, {
            open() {},
            message: (frame) => { Queue.offerUnsafe(inbox, frame); },
            close: () => { Queue.offerUnsafe(inbox, null); },
          })),
          (socket) => Effect.sync(() => socket.close()),
        );
        sendClient = (frame) => socket.send(frame);
        endClient = () => { Queue.offerUnsafe(inbox, null); };
        return {
          take: Queue.take(inbox),
          send: (frame: WsFrame) => Effect.sync(() => {
            if (compressRequest && typeof frame !== "string") {
              const wireFrame = decodeHubStream(frame);
              if (wireFrame?.kind === "DATA" && wireFrame.body.length >= 1024) {
                const body = zstdCompressSync(wireFrame.body);
                if (body.length < wireFrame.body.length) {
                  socket.send(encodeHubStream({ ...wireFrame, flags: wireFrame.flags | FLAG_ZSTD, body }));
                  return;
                }
              }
            }
            socket.send(frame);
          }),
        };
      }),
    } as unknown as Host;
    const wire = new HubStationWire(viaIroh, {
      host, runner, hubFor: () => ({ url: URL, fallback, readOnly }), pqKey: makeClientHubPqKey(new Uint8Array(32)),
      credential: () => credential, fetchCredential, lockActive,
    });
    wires.push(wire);
    return wire;
  };

  return {
    hub, counts, station, events, makeWire, issue, time, attach, timers,
    clientFrame(frame: HubStreamFrame) { assert.ok(sendClient); sendClient(encodeHubStream(frame)); },
    remoteEof() { assert.ok(endClient); endClient(); },
    locked() { locked = true; for (const fn of listeners) fn(); },
    revoked(id: string) { revocations = [{ kind: "sub", id, at: Math.floor(Date.now() / 1000) }]; for (const fn of listeners) fn(); },
    unlog: () => unlog,
  };
}

const taking = (reply: WireReply) => {
  const parser = new SseParser();
  const got: [string, string, string?][] = [];
  return (name: string) => Effect.gen(function* () {
    for (;;) {
      const at = got.findIndex((event) => event[0] === name);
      if (at >= 0) return got.splice(0, at + 1).at(-1)!;
      const bytes = yield* reply.body.take;
      if (bytes === null) return yield* Effect.fail(new Error(`SSE ended before ${name}`));
      got.push(...parser.feed(bytes));
    }
  });
};

test("streams-v1 preserves the real SSE headers, filters, retained events, and compression", (t) => {
  const f = fixture(t);
  const left = f.makeWire(f.issue());
  const right = f.makeWire(f.issue("cam", "viewer"));
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const en = head("/events?running=1&host=1&login=abc", "GET", [["stillfail-lang", "en"]]);
    const zh = head("/events?running=1&host=1&login=abc", "GET", [["stillfail-lang", "zh"]]);
    const a = yield* left.request(ST, en, EMPTY_HUB_BODY);
    const b = yield* right.request(ST, zh, EMPTY_HUB_BODY);
    const ra = taking(a);
    const rb = taking(b);
    assert.equal(replyHeader(a, "stillfail-follows"), "running");
    assert.match(replyHeader(a, "stillfail-build") ?? "", /^\d/);
    assert.equal(a.status, 200);
    assert.equal(a.via, "hub");
    const opens = f.counts.flatMap(({ frame }) => frame.kind === "OPEN" ? [frame] : []);
    assert.ok(opens.every((o) => o.meta.path.includes("noping=1") && (o.flags & FLAG_SSE_PRIO)));
    yield* ra("made");
    yield* rb("made");
    assert.match((yield* ra("login-screen"))[1], /login prompt/);
    assert.match((yield* ra("live"))[1], /step-1/);
    assert.match((yield* rb("live"))[1], /step-1/);

    // Every name passes the real Events predicate before the bridge can batch its bytes.
    for (const name of ["read", "pin", "hidden", "muted", "stars", "boardDrafts"]) {
      yield* Effect.sync(() => f.events.tell(name, { own: name }, name, { email: "lin@example.com" }));
      assert.deepEqual(JSON.parse((yield* ra(name))[1]), { own: name });
    }
    const index = f.counts.length;
    yield* Effect.sync(() => {
      f.events.machineLogins({ login: { code: "hidden" } }, { login: { state: "ready" } }, "one");
      f.events.tell("screens", { lang: "en" }, "screen-en", { lang: "en" });
      f.events.tell("screens", { lang: "zh" }, "screen-zh", { lang: "zh" });
      f.events.tell("vault", { only: "member" }, "vault", { vault: "private" });
      f.events.tell("sync-point", { page }, "sync-point", {});
    });
    assert.match((yield* ra("machine-logins"))[1], /hidden/);
    assert.doesNotMatch((yield* rb("machine-logins"))[1], /hidden/);
    assert.match((yield* ra("screens"))[1], /"en"/);
    assert.match((yield* rb("screens"))[1], /"zh"/);
    assert.match((yield* ra("vault"))[1], /member/);
    const [, data, cursor] = yield* ra("sync-point");
    assert.equal(JSON.parse(data).page, page);
    yield* rb("sync-point");
    const multicast = f.counts.slice(index).filter(({ frame }) => frame.kind === "MDATA");
    assert.equal(multicast.length, 1);
    assert.equal(multicast[0]!.frame.flags, FLAG_SSE_PRIO | FLAG_ZSTD);
    assert.ok(cursor);

    yield* Effect.sync(() => f.events.tell("after-cursor", { keep: true }, "after-cursor", {}));
    const resumed = yield* left.request(ST, head(`/events?since=${cursor}`), EMPTY_HUB_BODY);
    assert.equal(replyHeader(resumed, "stillfail-resumed"), "1");
    assert.ok(replyHeader(resumed, "stillfail-head"));
    assert.match((yield* taking(resumed)("after-cursor"))[1], /true/);
    const missed = yield* left.request(ST, head("/events?since=missing"), EMPTY_HUB_BODY);
    yield* taking(missed)("missed");
    const tooOld = yield* left.request(ST, head("/events", "GET", [["stillfail-build", `0.1.${OLDEST_CORE - 1}`]]), EMPTY_HUB_BODY);
    assert.equal(tooOld.status, 426);
    assert.equal(JSON.parse(Buffer.from(yield* readAll(tooOld.body)).toString()).update, true);
  })));
});

test("streams-v1 keeps two stations' host and job streams independent and emits no idle SSE ping", async (t) => {
  const f = fixture(t);
  const second = new StationAddr(WS, "station-two");
  f.attach(second);
  const wire = f.makeWire(f.issue());
  const query = head("/events?host=1&job=job");
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const [a, b] = yield* Effect.all([wire.request(ST, query, EMPTY_HUB_BODY), wire.request(second, query, EMPTY_HUB_BODY)], { concurrency: 2 });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    // Parse without discarding host/job events if they are produced in the opposite order.
    for (const [reply, station] of [[a, ST.station], [b, second.station]] as const) {
      const parser = new SseParser();
      const found = new Map<string, string>();
      while (!found.has("host") || !found.has("job-log")) {
        const bytes = yield* reply.body.take;
        assert.notEqual(bytes, null);
        for (const [name, data] of parser.feed(bytes!)) found.set(name, data);
      }
      assert.equal(JSON.parse(found.get("host")!).station, station);
      assert.equal(JSON.parse(found.get("job-log")!).text, station + " job output");
    }
    a.drop?.();
    b.drop?.();
    const idle = yield* wire.request(ST, head("/events"), EMPTY_HUB_BODY);
    yield* taking(idle)("made");
    yield* Effect.promise(() => settle(f.hub));
    const at = f.counts.length;
    yield* Effect.promise(() => f.time.adjust(65_000));
    yield* Effect.promise(() => settle(f.hub));
    assert.deepEqual(f.counts.slice(at), [], "idle event stream contributes zero Hub binary frames");
  })));
});

test("streams-v1 sends /batch over a credit window in both directions and refreshes HTTP 401 credentials", (t) => {
  const f = fixture(t, true, true);
  const refresh: boolean[] = [];
  const wire = f.makeWire(undefined, (_ws, _device, fresh) => {
    refresh.push(fresh);
    return Effect.succeed(f.issue("lin", "viewer", !fresh));
  });
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const body = utf8(JSON.stringify({ gets: Array.from({ length: 16 }, () => "/threads/1"), padding: "a".repeat(HUB_STREAM_WINDOW + 1) }));
    const reply = yield* wire.request(ST, head("/batch", "POST", [["accept", "application/x-ndjson"]]), body);
    assert.equal(reply.status, 200);
    const raw = Buffer.from(yield* readAll(reply.body)).toString();
    assert.ok(Buffer.byteLength(raw) > 320 * 1024);
    const lines = raw.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 16);
    assert.ok(lines.every((line) => line.status === 200 && line.body.text === page));
    assert.deepEqual(refresh, [false, true]);
    const firstWin = (side: string) => f.counts.find(({ frame, role }) => role === side && frame.kind === "WIN")?.frame;
    const stationWin = firstWin("station");
    assert.ok(stationWin?.kind === "WIN");
    assert.equal(stationWin.credit, HUB_STREAM_WINDOW / 2, "station renews based on the expanded request bytes");
    const clientWin = firstWin("client");
    assert.ok(clientWin?.kind === "WIN");
    const lineSize = Buffer.byteLength(raw.split("\n", 1)[0]!) + 1;
    assert.equal(clientWin.credit, lineSize * Math.ceil((HUB_STREAM_WINDOW / 2) / lineSize), "client renews based on the expanded response bytes");
    for (const side of ["client", "station"]) {
      assert.ok(f.counts.some(({ frame, role }) => role === side && frame.kind === "DATA" && (frame.flags & FLAG_ZSTD)));
    }
    assert.equal(wire.linkStats().dials, 1);
  })));
});

test("streams-v1 aborts live SSE on revocation and lock, and falls back on absence", (t) => {
  const f = fixture(t);
  const wire = f.makeWire(f.issue());
  const bob = f.makeWire(f.issue("cam"));
  const fallback = f.makeWire(f.issue(), undefined, true);
  return given(Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const a = yield* wire.request(ST, head("/events?login=abc"), EMPTY_HUB_BODY);
    const b = yield* bob.request(ST, head("/events"), EMPTY_HUB_BODY);
    yield* taking(a)("login-screen");
    f.revoked("lin");
    yield* Effect.promise(() => settle(f.hub));
    const revoked = yield* Effect.result(a.body.take);
    assert.equal(revoked._tag, "Failure");
    if (revoked._tag === "Failure") assert.equal((revoked.failure as CoreError).code, "auth_revoked");
    assert.equal(f.unlog(), 1);
    f.locked();
    yield* Effect.promise(() => settle(f.hub));
    const locked = yield* Effect.result(b.body.take);
    assert.equal(locked._tag, "Failure");
    if (locked._tag === "Failure") assert.equal((locked.failure as CoreError).code, "workspace_locked");
    const unavailable = yield* fallback.request(new StationAddr(WS, "gone"), head("/events"), EMPTY_HUB_BODY);
    assert.equal(unavailable.via, "iroh");
    assert.ok(isClientHubIrohOnly(head("/lock")));
    assert.ok(isClientHubIrohOnly(head("/drive/read?path=a")));
    assert.ok(isClientHubIrohOnly(head("/file", "GET", [[BULK,"1"]])));
    assert.equal(normalizeHubUrl("http://example.com"), null);
  }))), "revocation and lock reset the actual stream");
});

test("an idle Hub event stream closes at the member credential expiry", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-12-05T00:00:00Z") });
  const f = fixture(t);
  const wire = f.makeWire(f.issue("lin", "member", false, WS, 2));
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const reply = yield* wire.request(ST, head("/events?login=abc"), EMPTY_HUB_BODY);
    yield* taking(reply)("login-screen");
    const reset = () => f.counts.find(({ frame, role }) => role === "station" && frame.kind === "RST");
    t.mock.timers.tick(1999);
    assert.equal(reset(), undefined);
    t.mock.timers.tick(1);
    yield* Effect.promise(() => settle(f.hub));
    const frame = reset()?.frame;
    assert.ok(frame?.kind === "RST" && frame.code === HUB_RESET.AUTH_REVOKED && frame.flags === FLAG_SSE_PRIO);
    assert.equal(f.unlog(), 1);
  })));
});

test("the Hub client refuses zero and excess grants with a stream reset", async (t) => {
  const f = fixture(t, false);
  const ids: number[] = [];
  f.station.onBinaryFrame((bytes) => {
    const frame = decodeHubStream(bytes);
    if (frame?.kind === "OPEN") ids.push(frame.id);
  });
  const wire = f.makeWire(f.issue());
  const scope = Effect.runSync(Scope.make());
  try {
    const credits = [0, 1];
    for (const credit of credits) {
      Effect.runFork(Scope.provide(wire.request(ST, head("/ways?case=" + credit), EMPTY_HUB_BODY), scope));
    }
    await settle(f.hub);
    assert.equal(ids.length, credits.length);
    for (const [i, id] of ids.entries()) {
      f.station.sendBinary(encodeHubStream({ kind: "WIN", flags: 0, id, credit: credits[i]! }));
    }
    await settle(f.hub);
    const resets = f.counts.filter(({ frame, role }) => role === "client" && frame.kind === "RST" && frame.code === HUB_RESET.PROTOCOL_ERROR);
    assert.equal(resets.length, credits.length);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("the Node Station refuses zero and excess grants with a stream reset", (t) => {
  const f = fixture(t);
  const credential = f.issue();
  const request = head("/batch", "POST");
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const wire = f.makeWire(credential);
    const ready = yield* wire.request(ST, head("/events"), EMPTY_HUB_BODY);
    yield* taking(ready)("made");
    for (const [id, credit] of [[201, 0], [202, 1]] as const) {
      f.clientFrame({
        kind: "OPEN", id, flags: 0, workspace: WS, station: ST.station,
        meta: { method: request.method, path: request.path, headers: request.headers ?? [], credential, sse: false },
        body: EMPTY_HUB_BODY,
      });
      f.clientFrame({ kind: "WIN", id, flags: 0, credit });
    }
    yield* Effect.promise(() => settle(f.hub));
    const resets = f.counts.filter(({ frame, role }) => role === "station" && frame.kind === "RST" && frame.code === HUB_RESET.PROTOCOL_ERROR);
    assert.equal(resets.length, 2);
  })));
});

test("the Node Station checks queued compressed request data against its arrival window", { timeout: 3000 }, (t) => {
  const f = fixture(t);
  const credential = f.issue();
  const reset = Deferred.makeUnsafe<Extract<HubStreamFrame, { kind: "RST" }>>();
  const observe = f.hub.observeBinary;
  f.hub.observeBinary = (frame, role) => {
    observe?.(frame, role);
    if (role === "station" && frame.kind === "RST") Deferred.doneUnsafe(reset, Effect.succeed(frame));
  };
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const wire = f.makeWire(credential);
    const ready = yield* wire.request(ST, head("/events"), EMPTY_HUB_BODY);
    yield* taking(ready)("made");
    const id = 201;
    const request = head("/batch", "POST");
    f.clientFrame({
      kind: "OPEN", id, flags: 0, workspace: WS, station: ST.station,
      meta: { ...request, credential, sse: false },
      body: EMPTY_HUB_BODY,
    });
    const body = zstdCompressSync(Buffer.alloc(HUB_STREAM_CHUNK_MAX, 1));
    for (let at = 0; at <= HUB_STREAM_WINDOW; at += HUB_STREAM_CHUNK_MAX) {
      f.clientFrame({ kind: "DATA", id, flags: FLAG_ZSTD, body });
    }
    assert.equal((yield* Deferred.await(reset)).code, HUB_RESET.PROTOCOL_ERROR);
    assert.ok(f.counts.some(({ frame, role }) => role === "station" && frame.kind === "WIN"));
  })));
});

test("the TS client checks queued compressed response data against its arrival window", (t) => {
  const decode = Deferred.makeUnsafe<void>();
  const f = fixture(t, false, false, () => Effect.succeed({
    push: (chunk: Uint8Array) => Effect.gen(function* () {
      yield* Deferred.await(decode);
      yield* Effect.yieldNow;
      // Every test frame holds its header and one last block in the same push.
      return { bytes: zstdDecompressSync(chunk), whole: true };
    }),
  }));
  const wire = f.makeWire(f.issue());
  const opened = Deferred.makeUnsafe<number>();
  f.station.onBinaryFrame((bytes) => {
    const frame = decodeHubStream(bytes);
    if (frame?.kind === "OPEN") Deferred.doneUnsafe(opened, Effect.succeed(frame.id));
  });
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const reading = yield* Effect.forkScoped(Effect.result(Effect.gen(function* () {
      const reply = yield* wire.request(ST, head("/ways"), EMPTY_HUB_BODY);
      return yield* readAll(reply.body);
    })));
    const id = yield* Deferred.await(opened);
    const send = (frame: HubStreamFrame) => f.station.sendBinary(encodeHubStream(frame));
    send({ kind: "RES", id, flags: 0, meta: { status: 200, headers: [] }, body: EMPTY_HUB_BODY });
    const body = zstdCompressSync(Buffer.alloc(HUB_STREAM_CHUNK_MAX, 1));
    for (let at = 0; at <= HUB_STREAM_WINDOW; at += HUB_STREAM_CHUNK_MAX) {
      send({ kind: "DATA", id, flags: FLAG_ZSTD, body });
    }
    yield* Effect.promise(() => settle(f.hub));
    yield* Deferred.succeed(decode, undefined);
    const result = yield* Fiber.join(reading);
    yield* Effect.promise(() => settle(f.hub));
    assert.ok(result._tag === "Failure" && result.failure instanceof CoreError && result.failure.code === "hub_protocol");
    assert.ok(f.counts.some(({ frame, role }) => role === "client" && frame.kind === "WIN"));
    assert.ok(f.counts.some(({ frame, role }) => role === "client" && frame.kind === "RST" && frame.code === HUB_RESET.PROTOCOL_ERROR));
  })));
});

test("a complete compressed Hub reply is delivered before remote WebSocket EOF", { timeout: 3000 }, (t) => {
  const decoding = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  const f = fixture(t, false, false, () => Effect.succeed({
    push: (chunk: Uint8Array) => Effect.gen(function* () {
      yield* Deferred.succeed(decoding, undefined);
      yield* Deferred.await(resume);
      return { bytes: zstdDecompressSync(chunk), whole: true };
    }),
  }));
  const opened = Deferred.makeUnsafe<number>();
  f.station.onBinaryFrame((bytes) => {
    const frame = decodeHubStream(bytes);
    if (frame?.kind === "OPEN") Deferred.doneUnsafe(opened, Effect.succeed(frame.id));
  });
  const wire = f.makeWire(f.issue());
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const reading = yield* Effect.forkScoped(Effect.gen(function* () {
      const reply = yield* wire.request(ST, head("/ways"), EMPTY_HUB_BODY);
      return { status: reply.status, body: Buffer.from(yield* readAll(reply.body)).toString() };
    }));
    const id = yield* Deferred.await(opened);
    const body = "the full response".repeat(100);
    f.station.sendBinary(encodeHubStream({
      kind: "RES", id, flags: FLAG_FIN | FLAG_ZSTD,
      meta: { status: 200, headers: [] }, body: zstdCompressSync(Buffer.from(body)),
    }));
    yield* Deferred.await(decoding);
    f.remoteEof();
    yield* Effect.promise(() => settle(f.hub));
    yield* Deferred.succeed(resume, undefined);
    assert.deepEqual(yield* Fiber.join(reading), { status: 200, body });
  })));
});

test("streams-v1 gates cold events, lets resumed events through and rejects oversized zstd", async (t) => {
  const f = fixture(t, false);
  const open: Extract<HubStreamFrame, { kind: "OPEN" }>[] = [];
  f.station.onBinaryFrame((bytes) => {
    const frame = decodeHubStream(bytes);
    if (frame?.kind === "OPEN") open.push(frame);
  });
  const wire = f.makeWire(f.issue());
  const send = (frame: HubStreamFrame) => f.station.sendBinary(encodeHubStream(frame));
  let scope: Scope.Closeable | undefined;
  try {
    scope = Effect.runSync(Scope.make());
    const request = (path: string) => Effect.runFork(Scope.provide(wire.request(ST, head(path), EMPTY_HUB_BODY), scope!));
    for (let i = 0; i < 12; i++) request(`/events?cold=${i}`);
    request("/events?since=known");
    await settle(f.hub);
    assert.equal(open.filter((o) => !o.meta.path.includes("since=")).length, 8);
    assert.equal(open.filter((o) => o.meta.path.includes("since=")).length, 1);
    const first = open.find((o) => !o.meta.path.includes("since="))!;
    send({ kind: "RES", id: first.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: EMPTY_HUB_BODY });
    send({ kind: "DATA", id: first.id, flags: FLAG_SSE_PRIO, body: utf8("event: made\ndata: {}\n\n") });
    await settle(f.hub);
    assert.equal(open.filter((o) => !o.meta.path.includes("since=")).length, 9);
    send({ kind: "DATA", id: first.id, flags: FLAG_SSE_PRIO | FLAG_ZSTD, body: zstdCompressSync(Buffer.alloc(HUB_STREAM_DECOMPRESSED_MAX + 1)) });
    await settle(f.hub);
    assert.ok(f.counts.some(({ frame, role }) => role === "client" && frame.kind === "RST" && frame.code === HUB_RESET.PROTOCOL_ERROR && frame.flags === FLAG_SSE_PRIO));
  } finally {
    if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("streams-v1 fixed-byte wire vectors match the Pion codec", () => {
  const vectors: [HubStreamFrame, string][] = [
    [{ kind: "DATA", flags: 7, id: 0xf1e2d3c4, body: Uint8Array.of(0, 255, 10) }, "01030007f1e2d3c400ff0a"],
    [{ kind: "WIN", flags: 0, id: 69, credit: 0x00040000 }, "010500000000004500040000"],
    [{ kind: "RST", flags: 4, id: 5, code: 4, reason: "锁" }, "01060004000000050004e99481"],
    [{ kind: "MDATA", flags: 4, id: 0, targets: [1, 0xffffffff], body: Uint8Array.of(42) }, "0104000400000000000200000001ffffffff2a"],
  ];
  for (const [frame, expected] of vectors) {
    assert.equal(Buffer.from(encodeHubStream(frame)).toString("hex"), expected);
    assert.deepEqual(decodeHubStream(Uint8Array.from(Buffer.from(expected, "hex"))), frame);
  }
  for (const hex of ["0203000000000001", "0103000800000001", "0104000400000000000100000000", "0106000400000001000a"]) {
    assert.equal(decodeHubStream(Buffer.from(hex, "hex")), null);
  }
});

test("HubStationWire.net attaches inner P2P LinkNet and warmP2p deduplicates", (t) => {
  const f = fixture(t);
  let p2pNet: import("../src/mesh.ts").LinkNet | null = null;
  let warmStarts = 0;
  let measureStarts = 0;
  let demand = false;
  let standby = false;
  let locked = false;
  let hubDown = false;
  let disconnectHub = () => {};
  const mesh = {
    isStandby: () => standby,
    setOnDemand: (address: string, on: boolean) => {
      assert.equal(address, ST.toString());
      demand = on;
    },
  } as unknown as import("../src/mesh.ts").Mesh;
  const releaseWarm = Deferred.makeUnsafe<void>();
  const inner: StationWire = {
    request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }),
    net: () => p2pNet,
    measure: () => Effect.sync(() => {
      measureStarts++;
    }),
    warmP2p: () => Effect.gen(function* () {
      warmStarts++;
      yield* Deferred.await(releaseWarm);
      p2pNet = {
        path: "direct", relay: null, rttMs: 24, rxBytes: 100, txBytes: 50,
        packets: { path: "direct", sent: 120, lost: 2 },
        measured: { measuring: false, relays: [["direct", 24]], moved: null },
        today: [1024, 512], lan: ["192.168.1.9:9000"],
      };
    }),
  };
  const runner = new Runner(f.time.clock);
  let mono = 100;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => (mono += 15),
    websocketDuplex: () => Effect.gen(function* () {
      if (hubDown) return yield* Effect.fail(new HostError("connection refused"));
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      disconnectHub = () => { Queue.offerUnsafe(inbox, null); };
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => f.hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (socket) => Effect.sync(() => socket.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
  } as unknown as Host;
  const wire = new HubStationWire(inner, {
    host, runner, hubFor: () => ({ url: URL, fallback: true }), pqKey: makeClientHubPqKey(new Uint8Array(32)),
    credential: () => f.issue(), meshNow: () => mesh, lockActive: () => locked,
  });
  t.after(() => { wire.closeAll(); runner.shutdown(); });

  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    // Open the Hub link via a normal request.
    const reply = yield* wire.request(ST, head("/chats?shared=1"), EMPTY_HUB_BODY);
    assert.equal(reply.via, "hub");
    assert.equal(demand, true);
    // The workspace's Hub on its own row: up, reaching the one station, its own figures.
    const status = wire.hubStatus(ST.workspace);
    assert.equal(status?.host, "127.0.0.1");
    assert.equal(status?.online, true);
    assert.equal(status?.reconnecting, false);
    assert.equal(status?.routedStations, 1);
    assert.deepEqual(status?.routedStationIds, [ST.toString()]);
    assert.equal(status?.net?.path, "hub");
    assert.equal(status?.net?.relay, "127.0.0.1");
    // Before P2P connects, net() reports Hub alone without p2p.
    const hubOnly = wire.net(ST);
    assert.ok(hubOnly);
    assert.equal(hubOnly.path, "hub");
    assert.equal(hubOnly.p2p, undefined);
    // Concurrent warmP2p calls deduplicate while the first is in flight.
    const w1 = yield* Effect.forkScoped(wire.warmP2p(ST));
    const w2 = yield* Effect.forkScoped(wire.warmP2p(ST));
    yield* Effect.yieldNow;
    assert.equal(warmStarts, 1);
    yield* Deferred.succeed(releaseWarm, undefined);
    yield* Fiber.join(w1);
    yield* Fiber.join(w2);
    // Once P2P is up, net() carries p2p alongside Hub and inherits measured/lan without swapping Hub's own today totals.
    const both = wire.net(ST);
    assert.ok(both);
    assert.equal(both.path, "hub");
    assert.equal(both.p2p?.path, "direct");
    assert.equal(both.p2p?.rttMs, 24);
    assert.equal(both.today, null);
    assert.deepEqual(both.lan, ["192.168.1.9:9000"]);
    assert.equal(both.measured?.relays[0]?.[1], 24);
    // Once P2P is already up, warmP2p is a no-op and measure goes straight to inner.measure.
    yield* wire.warmP2p(ST);
    assert.equal(warmStarts, 1);
    yield* wire.measure(ST);
    assert.equal(warmStarts, 1);
    assert.equal(measureStarts, 1);
    // When P2P drops on an active Hub link, measure warms P2P before calling inner.measure.
    p2pNet = null;
    yield* wire.measure(ST);
    assert.equal(warmStarts, 2);
    assert.equal(measureStarts, 2);

    p2pNet = null;
    standby = true;
    const idle = wire.net(ST);
    assert.ok(idle && idle.rttMs !== null);
    assert.equal(idle.p2p?.standby, true);
    assert.equal(idle.p2p.rttMs, null);
    assert.equal(wire.standing(ST), true);

    locked = true;
    wire.syncOnDemand();
    assert.equal(demand, false);
    assert.equal(wire.hubRouted(ST), false);
    assert.equal(wire.hubStatus(ST.workspace), null, "safe mode keeps the workspace off the Hub: no Hub row");
    locked = false;
    wire.syncOnDemand();
    assert.equal(demand, true);
    f.hub.cut(ST.station);
    yield* Effect.promise(() => settle(f.hub));
    assert.equal(demand, false, "offline roster entry cancels on-demand mode");
    assert.equal(wire.hubStatus(ST.workspace)?.online, true);
    assert.equal(wire.hubStatus(ST.workspace)?.routedStations, 0, "a station the roster says is offline is not counted");

    const direct = yield* wire.request(ST, head("/events?since=8"), EMPTY_HUB_BODY);
    assert.equal(direct.via, "iroh");
    assert.ok(direct.preferred);
    const recover = yield* Effect.forkScoped(direct.preferred);
    assert.equal(recover.pollUnsafe(), undefined);
    assert.ok(f.timers.fire());
    yield* Effect.promise(() => settle(f.hub));
    assert.ok(recover.pollUnsafe(), "the roster wakes the fallback stream for cursor handover");
    assert.equal(demand, true);
    assert.equal(wire.standing(ST), true);

    disconnectHub();
    hubDown = true;
    yield* Effect.promise(() => settle(f.hub));
    assert.equal(demand, false);
    const disconnected = yield* wire.request(ST, head("/events?since=9"), EMPTY_HUB_BODY);
    assert.equal(disconnected.via, "iroh", "a failed WebSocket dial falls back like remote EOF");
    const down = wire.hubStatus(ST.workspace);
    assert.equal(down?.online, false);
    assert.equal(down?.reconnecting, true, "the fallback stream keeps a retry of the Hub going");
    assert.equal(down?.net, null);
    assert.equal(down?.routedStations, 0);
    assert.ok(disconnected.preferred);
    const ready = yield* Effect.forkScoped(disconnected.preferred);
    assert.equal(ready.pollUnsafe(), undefined);
    hubDown = false;
    yield* Effect.promise(() => f.time.adjust(1000));
    yield* Effect.promise(() => settle(f.hub));
    assert.ok(ready.pollUnsafe(), "the fallback stream resumes on the shared WebSocket retry");
    assert.equal(demand, true);
  })));
});

function answerHubStreams(station: HubClient) {
  station.onBinaryFrame((bytes) => {
    const frame = decodeHubStream(bytes);
    if (frame?.kind !== "OPEN") return;
    station.sendBinary(encodeHubStream({
      kind: "RES", id: frame.id, flags: FLAG_FIN,
      meta: { status: 200, headers: [] }, body: EMPTY_HUB_BODY,
    }));
  });
}

test("a sleeping station blocks passive reads and coalesces foreground wake intent", async (t) => {
  const f = fixture(t, false);
  answerHubStreams(f.station);
  const started = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  f.hub.clientWake = async (station, ws) => {
    assert.equal(station, ST.station);
    assert.equal(ws, WS);
    Deferred.doneUnsafe(started, Effect.void);
    await Effect.runPromise(Deferred.await(resume));
    f.station.nextEpoch();
    f.station.reconnect();
    await settle(f.hub);
    return true;
  };
  await settle(f.hub);
  assert.equal((await f.station.sleepReq()).ok, true);
  let locked = false;
  const wire = f.makeWire(f.issue(), undefined, true, false, () => locked);
  await given(Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const passive = (path: string) => Effect.result(wire.request(ST, head(path), EMPTY_HUB_BODY));
    for (const path of ["/overview", "/events", "/preview/80/page"]) {
      const result = yield* passive(path);
      assert.equal(result._tag === "Failure" && result.failure.code, "station_sleeping");
    }
    assert.equal(f.hub.frames("in", "client.wake"), 0);
    assert.equal(f.hub.frames("in", "OPEN"), 0);

    locked = true;
    const safe = yield* wire.request(ST, head("/overview", "GET", [[WAKE, "1"]]), EMPTY_HUB_BODY);
    assert.equal(safe.via, "iroh");
    assert.equal(f.hub.frames("in", "client.wake"), 0);
    assert.equal(f.hub.frames("in", "OPEN"), 0);
    locked = false;

    f.hub.clientLife(WS, ST.station, "wake_failed");
    yield* Effect.promise(() => settle(f.hub));
    const failed = yield* passive("/overview");
    assert.equal(failed._tag === "Failure" && failed.failure.code, "station_sleeping");
    const active = head("/chats?shared=1", "GET", [["Stillfail-Wake", "1"]]);
    const first = yield* Effect.forkScoped(wire.request(ST, active, EMPTY_HUB_BODY));
    const second = yield* Effect.forkScoped(wire.request(ST, active, EMPTY_HUB_BODY));
    const direct = yield* Effect.forkScoped(wire.request(ST, head("/preview/80/page", "GET", [[WAKE, "1"]]), EMPTY_HUB_BODY));
    yield* Deferred.await(started);
    assert.equal(f.hub.frames("in", "OPEN"), 0, "streams wait for the wake reply");
    assert.equal(direct.pollUnsafe(), undefined, "iroh waits for the wake reply");
    yield* Deferred.succeed(resume, undefined);
    for (const request of [first, second]) {
      const reply = yield* Fiber.join(request);
      assert.equal(reply.via, "hub");
      assert.equal(reply.status, 200);
    }
    assert.equal((yield* Fiber.join(direct)).via, "iroh");
    assert.equal(f.hub.frames("in", "client.wake"), 1);
    const opens = f.counts.flatMap(({ frame, role }) => frame.kind === "OPEN" && role === "client" ? [frame] : []);
    assert.equal(opens.length, 2);
    for (const frame of opens) {
      assert.ok("headers" in frame.meta);
      assert.ok(!frame.meta.headers.some(([key]) => key.toLowerCase() === WAKE));
    }
    f.hub.clientLife(WS, ST.station, "offline");
    yield* Effect.promise(() => settle(f.hub));
    assert.equal(wire.standing(ST), false);
    f.hub.clientLife(WS, ST.station, "online");
    yield* Effect.promise(() => settle(f.hub));
    assert.equal(wire.standing(ST), true);
  }))), "wake replies and Hub streams");
});

test("viewer receives actionable wake refusal and a Hub without the capability stays asleep", async (t) => {
  for (const cap of [false, true]) {
    const f = fixture(t);
    if (cap) f.hub.clientWake = async () => assert.fail("a viewer cannot reach the waker");
    await settle(f.hub);
    assert.equal((await f.station.sleepReq()).ok, true);
    const wire = f.makeWire(f.issue("cam", "viewer"), undefined, true, true);
    await Effect.runPromise(wire.probeConnectors(WS, () => true));
    const got = await Effect.runPromise(Effect.scoped(Effect.result(wire.request(ST, head("/preview/80/page", "GET", [[WAKE, "1"]]), EMPTY_HUB_BODY))));
    assert.equal(got._tag, "Failure");
    if (got._tag === "Failure") {
      assert.equal(got.failure.code, cap ? "forbidden" : "station_sleeping");
      if (cap) assert.match(got.failure.message, /成员|member|メンバー|멤버/);
    }
    assert.equal(f.hub.frames("in", "client.wake"), cap ? 1 : 0);
    assert.equal(f.hub.frames("in", "OPEN"), 0);
  }
});

test("a passive read refreshes the Hub roster after a sleeping station wakes elsewhere", async (t) => {
  const f = fixture(t, false);
  answerHubStreams(f.station);
  await settle(f.hub);
  assert.equal((await f.station.sleepReq()).ok, true);
  const wire = f.makeWire(f.issue(), undefined, true);
  const read = () => Effect.scoped(wire.request(ST, head("/overview"), EMPTY_HUB_BODY));
  const sleeping = await Effect.runPromise(Effect.result(read()));
  assert.equal(sleeping._tag === "Failure" && sleeping.failure.code, "station_sleeping");

  f.hub.cutClients();
  await settle(f.hub);
  f.station.nextEpoch();
  f.station.reconnect();
  await settle(f.hub);
  assert.equal(f.hub.frames("in", "client.stations"), 1);

  const reply = await given(Effect.runPromise(read()), "passive read after Hub reconnect");
  assert.equal(reply.status, 200);
  assert.equal(reply.via, "hub");
  assert.equal(f.hub.frames("in", "client.stations"), 2);
  assert.equal(f.hub.frames("in", "client.wake"), 0);
});

test("only an offline serverless station can be woken by a write", async (t) => {
  const f = fixture(t, false);
  answerHubStreams(f.station);
  let rejectWake = true;
  f.hub.clientWake = async () => {
    if (rejectWake) return "error";
    f.station.nextEpoch();
    f.station.reconnect();
    await settle(f.hub);
    return true;
  };
  await settle(f.hub);
  const wire = f.makeWire(f.issue(), undefined, true);
  await Effect.runPromise(wire.probeConnectors(WS, () => true));
  f.hub.cut(ST.station);
  f.hub.clientLife(WS, ST.station, "offline", "resident");
  await settle(f.hub);
  const request = (requestHead: RequestHead) => Effect.scoped(wire.request(ST, requestHead, EMPTY_HUB_BODY));
  const read = head("/overview");
  assert.equal((await Effect.runPromise(request(read))).via, "iroh");
  const opens = f.hub.frames("in", "OPEN");

  f.hub.clientLife(WS, ST.station, "offline", "serverless");
  await settle(f.hub);
  const asleep = await Effect.runPromise(Effect.result(request(read)));
  assert.equal(asleep._tag === "Failure" && asleep.failure.code, "station_sleeping");
  assert.equal(f.hub.frames("in", "OPEN"), opens);
  assert.equal(f.hub.frames("in", "client.wake"), 0);

  const write = head("/threads/1/messages", "POST", [[WAKE, "1"], ["idempotency-key", "wake-test"]]);
  const refused = await given(Effect.runPromise(Effect.result(request(write))), "generic Hub wake error");
  assert.equal(refused._tag === "Failure" && refused.failure.code, "station_wake_failed");
  assert.equal(f.hub.frames("in", "OPEN"), opens);
  rejectWake = false;
  const reply = await given(Effect.runPromise(request(write)), "write after an offline serverless station wakes");
  assert.equal(reply.status, 200);
  assert.equal(reply.via, "hub");
  assert.equal(f.hub.frames("in", "client.wake"), 2);
});

function fakeHubJwt(account: string, workspaces: readonly string[]): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "ML-DSA-87", typ: "monoid-hub+jwt" })}.${b64({ role: "client", sub: `cli-${account}`, account, workspaces })}.sig`;
}

test("multi-account workspaces sharing a Hub URL use isolated links, tokens, and handshakes", async (t) => {
  const hub = new MockHub();
  const hellos: { account?: string; token?: string; workspaces?: string[] }[] = [];
  const runner = new Runner();
  let accAActive = true;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => {
          if (typeof frame === "string") {
            try {
              const parsed = JSON.parse(frame);
              if (parsed.type === "hello") {
                hellos.push({ account: parsed.account, token: parsed.token, workspaces: parsed.workspaces });
              }
            } catch {}
          }
          socket.send(frame);
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(9),
  } as unknown as Host;

  const tokenCalls: string[] = [];
  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(5)),
    hubFor: (ws) => {
      if (ws === "ws-a") return accAActive ? { url: URL, account: "acc-a" } : null;
      if (ws === "ws-b") return { url: URL, account: "acc-b" };
      return null;
    },
    workspacesForUrl: (_url, account) => {
      if (account === "acc-a") return accAActive ? ["ws-a"] : [];
      if (account === "acc-b") return ["ws-b"];
      return ["ws-a", "ws-b"];
    },
    fetchHubToken: (ws) => Effect.sync(() => {
      tokenCalls.push(ws);
      const now = Math.floor(Date.now() / 1000);
      if (ws === "ws-a") return { token: fakeHubJwt("acc-a", ["ws-a"]), expiresAt: now + 3600, workspaces: ["ws-a"], hubUrl: URL };
      if (ws === "ws-b") return { token: fakeHubJwt("acc-b", ["ws-b"]), expiresAt: now + 3600, workspaces: ["ws-b"], hubUrl: URL };
      return null;
    }),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  await Effect.runPromise(wire.probeConnectors("ws-b", () => true));
  assert.equal(wire.linkStats(URL).links, 2, "each account gets its own Hub WebSocket");
  assert.deepEqual(tokenCalls, ["ws-a", "ws-b"], "each account fetches its own Hub token");
  assert.equal(hellos.length, 2);
  assert.equal(hellos[0]!.account, "acc-a");
  assert.deepEqual(hellos[0]!.workspaces, ["ws-a"]);
  assert.equal(hellos[0]!.token, fakeHubJwt("acc-a", ["ws-a"]));
  assert.equal(hellos[1]!.account, "acc-b");
  assert.deepEqual(hellos[1]!.workspaces, ["ws-b"]);
  assert.equal(hellos[1]!.token, fakeHubJwt("acc-b", ["ws-b"]));

  // Signing out or unlinking acc-a via reconcileWorkspaces tears down only acc-a's Hub link while acc-b stays connected.
  accAActive = false;
  wire.reconcileWorkspaces();
  assert.equal(wire.linkStats(URL).links, 1, "unlinked account link pruned while acc-b remains");
  assert.equal(wire.hubStatus("ws-a"), null);
  assert.equal(wire.hubStatus("ws-b")?.online, true);
});

test("adding a workspace on the same Hub refreshes a 12h cached token whose scope omits the new workspace", async (t) => {
  const hub = new MockHub();
  const hellos: { token?: string; workspaces?: string[] }[] = [];
  const runner = new Runner();
  let accountWorkspaces = ["ws-a"];
  let grantWorkspaces = ["ws-a"];
  let tokenFetches = 0;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => {
          if (typeof frame === "string") {
            try {
              const parsed = JSON.parse(frame);
              if (parsed.type === "hello") hellos.push({ token: parsed.token, workspaces: parsed.workspaces });
            } catch {}
          }
          socket.send(frame);
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(7),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(6)),
    hubFor: (ws) => accountWorkspaces.includes(ws) ? { url: URL, account: "acc-1" } : null,
    workspacesForUrl: () => [...accountWorkspaces],
    fetchHubToken: () => Effect.sync(() => {
      tokenFetches++;
      const now = Math.floor(Date.now() / 1000);
      return { token: fakeHubJwt("acc-1", grantWorkspaces), expiresAt: now + 12 * 3600 };
    }),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(tokenFetches, 1);
  assert.equal(hellos.length, 1);
  assert.deepEqual(hellos[0]!.workspaces, ["ws-a"]);
  assert.equal(hellos[0]!.token, fakeHubJwt("acc-1", ["ws-a"]));

  // Add ws-b on the same Hub: cached 12h token only covers ws-a, so HubStationWire must refresh before reconnecting.
  accountWorkspaces = ["ws-a", "ws-b"];
  grantWorkspaces = ["ws-a", "ws-b"];
  await Effect.runPromise(wire.probeConnectors("ws-b", () => true));
  assert.equal(tokenFetches, 2, "must refetch token when workspace set grows past cached grant");
  assert.equal(hellos.length, 2);
  assert.deepEqual(hellos[1]!.workspaces, ["ws-a", "ws-b"]);
  assert.equal(hellos[1]!.token, fakeHubJwt("acc-1", ["ws-a", "ws-b"]));

  // If Cloud returns a grant still missing a newly added workspace ws-c, fail closed without sending an uncovered hello.
  accountWorkspaces = ["ws-a", "ws-b", "ws-c"];
  grantWorkspaces = ["ws-a", "ws-b"];
  const denied = await Effect.runPromise(Effect.result(wire.probeConnectors("ws-c", () => true)));
  assert.equal(denied._tag, "Failure");
  if (denied._tag === "Failure") assert.equal(denied.failure.code, "hub_down");
  assert.equal(tokenFetches, 3);
  assert.equal(hellos.length, 2, "must not send a hello requesting a workspace outside the grant");

  // Revoking ws-b and ws-c shrinks the link via syncOnDemand so reconnect only claims ws-a.
  accountWorkspaces = ["ws-a"];
  wire.syncOnDemand();
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(hellos.length, 3, "shrinking workspaces reconnects with the remaining workspace set");
  assert.deepEqual(hellos[2]!.workspaces, ["ws-a"]);
});

test("transient /v1/hub/token outage keeps already-covered workspace working while failing closed on newly added workspace", async (t) => {
  const hub = new MockHub();
  const hellos: { token?: string; workspaces?: string[] }[] = [];
  const runner = new Runner();
  let accountWorkspaces = ["ws-a"];
  let tokenDown = false;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => {
          if (typeof frame === "string") {
            try {
              const parsed = JSON.parse(frame);
              if (parsed.type === "hello") hellos.push({ token: parsed.token, workspaces: parsed.workspaces });
            } catch {}
          }
          socket.send(frame);
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(8),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(8)),
    hubFor: (ws) => accountWorkspaces.includes(ws) ? { url: URL, account: "acc-1" } : null,
    workspacesForUrl: () => [...accountWorkspaces],
    fetchHubToken: () => tokenDown
      ? Effect.fail(new CoreError("offline", "token endpoint temporarily down"))
      : Effect.sync(() => ({ token: fakeHubJwt("acc-1", ["ws-a"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 })),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(hellos.length, 1);
  assert.deepEqual(hellos[0]!.workspaces, ["ws-a"]);

  accountWorkspaces = ["ws-a", "ws-b"];
  // Production stations.reconcile() calls reconcileWorkspaces() as soon as ws-b appears; ws-a stays online.
  wire.reconcileWorkspaces();
  assert.equal(wire.hubStatus("ws-a")?.online, true, "reconcileWorkspaces keeps already-covered ws-a online");
  assert.equal(wire.hubStatus("ws-b")?.online, false, "uncovered ws-b must not report Hub online");
  assert.equal(hellos.length, 1, "reconcileWorkspaces must not tear down ws-a before wider grant exists");

  tokenDown = true;
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(hellos.length, 1, "ws-a stays on its existing link without claiming uncovered ws-b");
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  assert.equal(wire.hubStatus("ws-b")?.online, false, "uncovered ws-b stays offline during token outage");
  const denied = await Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true)));
  assert.equal(denied._tag, "Failure");
  assert.equal(hellos.length, 1);
});

test("concurrent initial Hub discovery for two workspaces of the same account coalesces token fetch and sends one hello", async (t) => {
  const hub = new MockHub();
  const hellos: { token?: string; workspaces?: string[] }[] = [];
  const runner = new Runner();
  let tokenFetches = 0;
  const gate = Deferred.makeUnsafe<void>();
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => {
          if (typeof frame === "string") {
            try {
              const parsed = JSON.parse(frame);
              if (parsed.type === "hello") hellos.push({ token: parsed.token, workspaces: parsed.workspaces });
            } catch {}
          }
          socket.send(frame);
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(11),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(11)),
    hubFor: (ws) => (ws === "ws-a" || ws === "ws-b") ? { url: URL, account: "acc-1" } : null,
    workspacesForUrl: () => ["ws-a", "ws-b"],
    fetchHubToken: () => Effect.gen(function* () {
      const n = ++tokenFetches;
      yield* Deferred.await(gate);
      return {
        // Distinct JWT signature per call (simulating randomized ML-DSA-87 signing).
        token: `${fakeHubJwt("acc-1", ["ws-a", "ws-b"])}-${n}`,
        expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600,
        workspaces: ["ws-a", "ws-b"],
        hubUrl: URL,
      };
    }),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  const pA = Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  const pB = Effect.runPromise(wire.probeConnectors("ws-b", () => true));
  await new Promise((r) => setTimeout(r, 15));
  Deferred.doneUnsafe(gate, Effect.void);
  await Promise.all([pA, pB]);
  assert.equal(tokenFetches, 1, "concurrent probes for same (account, hub) coalesce to one /v1/hub/token fetch");
  assert.equal(hellos.length, 1, "coalesced first connect sends exactly one hello without tearing down");
  assert.deepEqual(hellos[0]!.workspaces, ["ws-a", "ws-b"]);
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  assert.equal(wire.hubStatus("ws-b")?.online, true);
});

test("explicit 403/404 Hub token refusal revokes cached grant and closes active link instead of falling back", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let accountWorkspaces = ["ws-a"];
  let refusal: CoreError | null = null;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(12),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(12)),
    hubFor: (ws) => accountWorkspaces.includes(ws) ? { url: URL, account: "acc-1" } : null,
    workspacesForUrl: () => [...accountWorkspaces],
    fetchHubToken: () => refusal !== null
      ? Effect.fail(refusal)
      : Effect.sync(() => ({ token: fakeHubJwt("acc-1", ["ws-a"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 })),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  const dialsBeforeRefusal = wire.linkStats(URL).dials;

  // Trigger a refresh via uncovered ws-b; Cloud explicitly refuses with 403 hub_not_enabled.
  accountWorkspaces = ["ws-a", "ws-b"];
  refusal = new CoreError("hub_not_enabled", "hub not enabled", 403);
  const res = await Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true)));
  assert.equal(res._tag, "Failure");
  assert.equal(wire.hubStatus("ws-a")?.online, false, "403 refusal must evict cached token and close active link");
  assert.equal(wire.linkStats(URL).links, 0);

  // An events fallback request started after refusal must not redial the retired link with the revoked token.
  const eventsReply = await Effect.runPromise(Effect.scoped(wire.request(new StationAddr("ws-a", "st"), head("/events"), new Uint8Array())));
  assert.equal(eventsReply.via, "iroh");
  assert.equal(wire.linkStats(URL).links, 0);
  assert.equal(wire.linkStats(URL).dials, 0, "no retired link remains active after 403 eviction");
  void dialsBeforeRefusal;
});

test("online workspace A does not block on pending token expansion for newly added workspace B", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let accountWorkspaces = ["ws-a"];
  const gateB = Deferred.makeUnsafe<void>();
  let fetches = 0;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(14),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 200, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(14)),
    hubFor: (ws) => accountWorkspaces.includes(ws) ? { url: URL, account: "acc-1" } : null,
    workspacesForUrl: () => [...accountWorkspaces],
    fetchHubToken: () => Effect.gen(function* () {
      fetches++;
      if (fetches === 1) {
        return { token: fakeHubJwt("acc-1", ["ws-a"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 };
      }
      yield* Deferred.await(gateB);
      return { token: fakeHubJwt("acc-1", ["ws-a", "ws-b"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 };
    }),
  });
  t.after(() => {
    Deferred.doneUnsafe(gateB, Effect.void);
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);

  // Add ws-b and start its hanging expansion fetch; ws-a probe must complete immediately without blocking on gateB.
  accountWorkspaces = ["ws-a", "ws-b"];
  wire.reconcileWorkspaces();
  const pendingB = Effect.runPromise(wire.probeConnectors("ws-b", () => true));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetches, 2);

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  assert.equal(wire.hubStatus("ws-b")?.online, false);

  Deferred.doneUnsafe(gateB, Effect.void);
  await pendingB;
  assert.equal(wire.hubStatus("ws-b")?.online, true);
});

test("cancelling the last waiter aborts a hung shared token fetch so retry starts a fresh fetch", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let fetches = 0;
  let aborted = 0;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(15),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(15)),
    hubFor: (ws) => ws === "ws-a" ? { url: URL, account: "acc-1" } : null,
    workspacesForUrl: () => ["ws-a"],
    fetchHubToken: () => Effect.suspend(() => {
      const n = ++fetches;
      if (n === 1) {
        return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { aborted++; })));
      }
      return Effect.succeed({ token: fakeHubJwt("acc-1", ["ws-a"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 });
    }),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  const fiber = runner.fork(wire.probeConnectors("ws-a", () => true));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetches, 1);
  await Effect.runPromise(Fiber.interrupt(fiber));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(aborted, 1, "interrupting the last waiter must abort the underlying shared fetch");

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(fetches, 2, "subsequent retry must issue a fresh token fetch");
  assert.equal(wire.hubStatus("ws-a")?.online, true);
});

test("per-session Hub key isolates in-place re-login and removing account A does not disturb account B", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let accAActive = true;
  let fetchesB = 0;
  let abortedB = 0;
  const gateB1 = Deferred.makeUnsafe<void>();
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(16),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(16)),
    hubFor: (ws) => {
      if (ws === "ws-a") return accAActive ? { url: URL, account: "acc-a", session: "sess-a1" } : null;
      if (ws === "ws-b") return { url: URL, account: "acc-b", session: "sess-b1" };
      return null;
    },
    workspacesForUrl: (_url, account) => {
      if (account === "acc-a") return accAActive ? ["ws-a"] : [];
      if (account === "acc-b") return ["ws-b"];
      return [];
    },
    fetchHubToken: (ws) => {
      if (ws === "ws-a") {
        return Effect.succeed({ token: fakeHubJwt("acc-a", ["ws-a"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 });
      }
      const n = ++fetchesB;
      if (n === 1) {
        return Deferred.await(gateB1).pipe(
          Effect.map(() => ({ token: fakeHubJwt("acc-b", ["ws-b"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 })),
          Effect.onInterrupt(() => Effect.sync(() => { abortedB++; })),
        );
      }
      return Effect.succeed({ token: `${fakeHubJwt("acc-b", ["ws-b"])}-relogin`, expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 });
    },
  });
  t.after(() => {
    Deferred.doneUnsafe(gateB1, Effect.void);
    wire.closeAll();
    runner.shutdown();
  });

  // Connect acc-a, then start acc-b's first-connect fetch; signing out acc-a (syncOnDemand + reconcileWorkspaces)
  // must NOT disturb acc-b's in-flight first connect.
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  const pendingB = Effect.runPromise(wire.probeConnectors("ws-b", () => true));
  await new Promise((r) => setTimeout(r, 15));
  accAActive = false;
  wire.syncOnDemand();
  wire.reconcileWorkspaces();
  Deferred.doneUnsafe(gateB1, Effect.void);
  await pendingB;
  assert.equal(wire.hubStatus("ws-a"), null);
  assert.equal(wire.hubStatus("ws-b")?.online, true, "removing acc-a must not break acc-b's in-flight first connect");

  // Same account in-place re-login rotates session ID: syncOnDemand cancels pre-relogin in-flight fetch even with no link.
  fetchesB = 0;
  abortedB = 0;
  let sessionB = "sess-b1";
  const seenSessions: (string | undefined)[] = [];
  const gateB2 = Deferred.makeUnsafe<void>();
  const wire2 = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(17)),
    hubFor: (ws) => ws === "ws-b" ? { url: URL, account: "acc-b", session: sessionB } : null,
    workspacesForUrl: () => ["ws-b"],
    fetchHubToken: (_ws, _pk, _acc, sess) => {
      seenSessions.push(sess);
      const n = ++fetchesB;
      if (n === 1) {
        return Deferred.await(gateB2).pipe(
          Effect.map(() => ({ token: fakeHubJwt("acc-b", ["ws-b"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 })),
          Effect.onInterrupt(() => Effect.sync(() => { abortedB++; })),
        );
      }
      return Effect.succeed({ token: `${fakeHubJwt("acc-b", ["ws-b"])}-session2`, expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 });
    },
  });
  t.after(() => {
    Deferred.doneUnsafe(gateB2, Effect.void);
    wire2.closeAll();
  });

  const beforeRelogin = Effect.runPromise(Effect.result(wire2.probeConnectors("ws-b", () => true)));
  await new Promise((r) => setTimeout(r, 15));
  sessionB = "sess-b2";
  wire2.syncOnDemand();
  const r1 = await beforeRelogin;
  assert.equal(r1._tag, "Failure", "in-place re-login must fail old session's in-flight fetch");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(abortedB, 1, "syncOnDemand must interrupt old session's in-flight fetch");
  await Effect.runPromise(wire2.probeConnectors("ws-b", () => true));
  assert.deepEqual(seenSessions, ["sess-b1", "sess-b2"], "re-login starts a fresh fetch under the new session ID");
  assert.equal(wire2.hubStatus("ws-b")?.online, true);
});

test("excluded workspace refresh still caches broader Cloud grant for newly covered workspace C", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let fetches = 0;
  let tokenDown = false;
  let accountWorkspaces = ["ws-a"];
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(19),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(19)),
    hubFor: (ws) => accountWorkspaces.includes(ws) ? { url: URL, account: "acc-1", session: "s1" } : null,
    workspacesForUrl: () => [...accountWorkspaces],
    fetchHubToken: () => {
      if (tokenDown) return Effect.fail(new CoreError("offline", "temporarily down"));
      const n = ++fetches;
      const ws = n === 1 ? ["ws-a"] : ["ws-a", "ws-c"];
      return Effect.succeed({ token: `${fakeHubJwt("acc-1", ws)}-${n}`, expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600, workspaces: ws, hubUrl: URL });
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(fetches, 1);

  // Cloud returns valid grant covering [ws-a, ws-c] when ws-b asks; ws-b fails, but [ws-a, ws-c] is cached.
  accountWorkspaces = ["ws-a", "ws-b", "ws-c"];
  const deniedB = await Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true)));
  assert.equal(deniedB._tag, "Failure");
  assert.equal(fetches, 2);

  // Even if Cloud now goes down, ws-c immediately succeeds using the newly cached [ws-a, ws-c] grant without a 3rd fetch.
  tokenDown = true;
  await Effect.runPromise(wire.probeConnectors("ws-c", () => true));
  assert.equal(fetches, 2, "ws-c must reuse the cached [ws-a, ws-c] grant without a 3rd fetch");
  assert.equal(wire.hubStatus("ws-c")?.online, true);
});

test("shared renewal replacing A with B retires A's stale link without failing valid waiter B", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let nowMs = 1_700_000_000_000;
  let fetches = 0;
  const gate = Deferred.makeUnsafe<void>();
  const host = {
    nowMs: () => nowMs,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(20),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(20)),
    hubFor: (ws) => (ws === "ws-a" || ws === "ws-b") ? { url: URL, account: "acc-1", session: "s1" } : null,
    workspacesForUrl: () => ["ws-a", "ws-b"],
    fetchHubToken: () => Effect.gen(function* () {
      const n = ++fetches;
      if (n === 1) {
        return { token: fakeHubJwt("acc-1", ["ws-a"]), expiresAt: Math.floor(nowMs / 1000) + 3600, workspaces: ["ws-a"], hubUrl: URL };
      }
      yield* Deferred.await(gate);
      return { token: fakeHubJwt("acc-1", ["ws-b"]), expiresAt: Math.floor(nowMs / 1000) + 3600, workspaces: ["ws-b"], hubUrl: URL };
    }),
  });
  t.after(() => {
    Deferred.doneUnsafe(gate, Effect.void);
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);

  // Enter renewal window: A and B share one refresh returning only [ws-b]. A fails & retires old link; B succeeds!
  nowMs += 3400 * 1000;
  const pA = Effect.runPromise(Effect.result(wire.probeConnectors("ws-a", () => true)));
  const pB = Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true)));
  await new Promise((r) => setTimeout(r, 15));
  Deferred.doneUnsafe(gate, Effect.void);
  const [rA, rB] = await Promise.all([pA, pB]);
  assert.equal(rA._tag, "Failure", "excluded ws-a must fail");
  assert.equal(rB._tag, "Success", "granted ws-b sharing the same refresh must succeed");
  assert.equal(wire.hubStatus("ws-a")?.online, false);
  assert.equal(wire.hubStatus("ws-b")?.online, true);
});

test("narrowed Cloud grant shrinks cached grant and active link before failing revoked workspace", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let nowMs = 1_700_000_000_000;
  let grantWorkspaces = ["ws-a", "ws-b"];
  const host = {
    nowMs: () => nowMs,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(18),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(18)),
    hubFor: (ws) => (ws === "ws-a" || ws === "ws-b") ? { url: URL, account: "acc-1" } : null,
    workspacesForUrl: () => ["ws-a", "ws-b"],
    fetchHubToken: () => Effect.succeed({
      token: fakeHubJwt("acc-1", grantWorkspaces),
      expiresAt: Math.floor(nowMs / 1000) + 3600,
      workspaces: [...grantWorkspaces],
      hubUrl: URL,
    }),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  assert.equal(wire.hubStatus("ws-b")?.online, true);

  // Advance clock past refresh margin; Cloud returns narrowed grant covering only ws-a (ws-b revoked).
  nowMs += 3400 * 1000;
  grantWorkspaces = ["ws-a"];
  const denied = await Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true)));
  assert.equal(denied._tag, "Failure");
  assert.equal(wire.hubStatus("ws-b")?.online, false, "revoked ws-b must no longer show Hub online after narrowed grant");

  // Reconnecting ws-a uses the narrowed grant cleanly while ws-b remains offline.
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  assert.equal(wire.hubStatus("ws-b")?.online, false);
});

test("ownership change during in-flight fetchHubToken discards stale grant instead of poisoning old account cache", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let owner = "acc-a";
  const seenAccounts: (string | undefined)[] = [];
  const gate = Deferred.makeUnsafe<void>();
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(13),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(13)),
    hubFor: (ws) => ws === "ws-shared" ? { url: URL, account: owner } : null,
    workspacesForUrl: (_url, account) => account === owner ? ["ws-shared"] : [],
    fetchHubToken: (_ws, _pk, account) => Effect.gen(function* () {
      seenAccounts.push(account);
      yield* Deferred.await(gate);
      return { token: fakeHubJwt(account ?? "unknown", ["ws-shared"]), expiresAt: Math.floor(Date.now() / 1000) + 12 * 3600 };
    }),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  const pending = Effect.runPromise(Effect.result(wire.probeConnectors("ws-shared", () => true)));
  await new Promise((r) => setTimeout(r, 15));
  owner = "acc-b";
  Deferred.doneUnsafe(gate, Effect.void);
  const res = await pending;
  assert.equal(res._tag, "Failure");
  if (res._tag === "Failure") assert.equal(res.failure.code, "auth_stale");
  assert.deepEqual(seenAccounts, ["acc-a"], "expected account is forwarded to fetchHubToken");
  assert.equal(wire.linkStats(URL).links, 0, "stale ownership result must not create or cache a link");
});

test("CloudSync.workspacesForHubUrl scopes workspaces by account and respects first-account ownership", async () => {
  const host = new FakeHost();
  const exp = Math.floor(host.nowMs() / 1000) + 3600;
  host.store(STORAGE_KEY, [
    storedAccount("acc-a", "a@example.com", "", "tok-a", "ref-a", exp),
    storedAccount("acc-b", "b@example.com", "", "tok-b", "ref-b", exp),
  ]);
  host.onFetch((req) => {
    const auth = req.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1];
    if (req.url.endsWith("/v1/me")) {
      if (auth === "Bearer tok-a") {
        return jsonResponse(200, {
          hub_url: "https://hub.example.test/",
          workspaces: [
            { id: "ws-a", name: "A" },
            { id: "ws-shared", name: "Shared" },
          ],
          invitations: [],
        });
      }
      if (auth === "Bearer tok-b") {
        return jsonResponse(200, {
          hub_url: "https://hub.example.test",
          workspaces: [
            { id: "ws-shared", name: "Shared" },
            { id: "ws-b", name: "B" },
          ],
          invitations: [],
        });
      }
    }
    return jsonResponse(200, { stations: [] });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  try {
    await host.time.pass(200, 10);
    const normalized = normalizeHubUrl("https://hub.example.test")!;
    assert.equal(core.inner.cloudSync.workspaceHub("ws-shared")?.account, "acc-a");
    assert.deepEqual(core.inner.cloudSync.workspacesForHubUrl(normalized, "acc-a"), ["ws-a", "ws-shared"]);
    assert.deepEqual(core.inner.cloudSync.workspacesForHubUrl(normalized, "acc-b"), ["ws-b"]);
  } finally {
    core.close();
  }
});

test("scoped authBoundary(ws) and global authBoundary() evict only affected account/session without cancelling sibling account B", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let accASession: string | null = "s-a1";
  const gateB1 = Deferred.makeUnsafe<void>();
  const gateB2 = Deferred.makeUnsafe<void>();
  let bFetches = 0;
  let aFetches = 0;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(23),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(23)),
    hubFor: (ws) => {
      if (ws === "ws-a") return accASession === null ? null : { url: URL, account: "acc-a", session: accASession };
      if (ws === "ws-b") return { url: URL, account: "acc-b", session: "s-b1" };
      return null;
    },
    workspacesForUrl: (_url, account) => {
      if (account === "acc-a") return accASession === null ? [] : ["ws-a"];
      if (account === "acc-b") return ["ws-b"];
      return [];
    },
    fetchHubToken: (_ws, _pk, account) => Effect.gen(function* () {
      if (account === "acc-a") {
        aFetches++;
        return { token: fakeHubJwt(`acc-a-${accASession}-${aFetches}`, ["ws-a"]), expiresAt: Math.floor(Date.now() / 1000) + 3600, workspaces: ["ws-a"], hubUrl: URL };
      }
      const n = ++bFetches;
      yield* Deferred.await(n === 1 ? gateB1 : gateB2);
      return { token: fakeHubJwt(`acc-b-${n}`, ["ws-b"]), expiresAt: Math.floor(Date.now() / 1000) + 3600, workspaces: ["ws-b"], hubUrl: URL };
    }),
  });
  t.after(() => {
    Deferred.doneUnsafe(gateB1, Effect.void);
    Deferred.doneUnsafe(gateB2, Effect.void);
    wire.closeAll();
    runner.shutdown();
  });

  // 1. Connect acc-a (s-a1), start in-flight initial connect for acc-b, then fire workspace boundary on ws-a.
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  const pendingB1 = Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true)));
  await new Promise((r) => setTimeout(r, 15));
  wire.authBoundary("ws-a");
  assert.equal(wire.hubStatus("ws-a")?.online, false, "workspace boundary on ws-a must evict acc-a link");
  Deferred.doneUnsafe(gateB1, Effect.void);
  const resB1 = await pendingB1;
  assert.equal(resB1._tag, "Success", "workspace boundary on ws-a must NOT cancel acc-b initial connect");
  assert.equal(wire.hubStatus("ws-b")?.online, true);

  // 2. Reconnect acc-a (s-a1), then perform same-sub in-place re-login (s-a1 -> s-a2) + syncOnDemand().
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(aFetches, 2, "ws-a refetched after workspace boundary eviction");
  accASession = "s-a2";
  wire.syncOnDemand();
  assert.equal(wire.hubStatus("ws-a")?.online, false, "in-place re-login must retire old session link");
  assert.equal(wire.hubStatus("ws-b")?.online, true, "acc-b stays online across acc-a session rotation");
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(aFetches, 3, "new session s-a2 must fetch a fresh Hub token instead of reusing s-a1 cache");

  // 3. Remove acc-a completely and fire global authBoundary() while acc-b has an in-flight connect -> acc-b succeeds!
  wire.authBoundary("ws-b");
  const pendingB2 = Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true)));
  await new Promise((r) => setTimeout(r, 15));
  accASession = null;
  wire.authBoundary();
  assert.equal(wire.hubStatus("ws-a"), null);
  Deferred.doneUnsafe(gateB2, Effect.void);
  const resB2 = await pendingB2;
  assert.equal(resB2._tag, "Success", "removing acc-a + global authBoundary() must NOT cancel acc-b initial connect");
  assert.equal(wire.hubStatus("ws-b")?.online, true);
});

test("re-signed JWT with identical effective claims preserves online socket, while permission change or expiry re-handshakes", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let nowMs = 1_700_000_000_000;
  let fetches = 0;
  let accountWorkspaces = ["ws-a"];
  let adminWorkspaces = ["ws-a"];
  const host = {
    nowMs: () => nowMs,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(24),
  } as unknown as Host;

  const makeJwt = (n: number, ws: readonly string[], admin: readonly string[]) => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    return `${b64({ alg: "ML-DSA-87", typ: "monoid-hub+jwt" })}.${b64({
      role: "client", sub: "cli-acc-1", account: "acc-1", workspaces: ws, admin_workspaces: admin,
    })}.sig-${n}`;
  };

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(24)),
    hubFor: (ws) => accountWorkspaces.includes(ws) ? { url: URL, account: "acc-1", session: "s1" } : null,
    workspacesForUrl: () => [...accountWorkspaces],
    fetchHubToken: () => {
      const n = ++fetches;
      const ws = ["ws-a"];
      return Effect.succeed({
        token: makeJwt(n, ws, adminWorkspaces),
        expiresAt: Math.floor(nowMs / 1000) + 12 * 3600,
        workspaces: ws,
        hubUrl: URL,
      });
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(hub.frames("in", "hello"), 1);

  // Repeated B discovery refreshes returning freshly signed identical-claim JWTs for A must NOT kill A's socket.
  accountWorkspaces = ["ws-a", "ws-b"];
  wire.reconcileWorkspaces();
  for (let i = 0; i < 2; i++) {
    assert.equal((await Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true))))._tag, "Failure");
    await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
    assert.equal(hub.frames("in", "hello"), 1, `re-signed JWT #${i + 1} with identical claims must preserve live socket`);
  }

  // Genuine admin_workspaces change on ws-a MUST force a re-handshake immediately.
  adminWorkspaces = [];
  assert.equal((await Effect.runPromise(Effect.result(wire.probeConnectors("ws-b", () => true))))._tag, "Failure");
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(hub.frames("in", "hello"), 2, "changed admin_workspaces on ws-a must re-handshake");

  // Near-expiry of the handshaked token MUST also trigger a re-handshake on refresh.
  nowMs += (12 * 3600 - 200) * 1000;
  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  assert.equal(hub.frames("in", "hello"), 3, "expiring handshaked token must re-handshake with fresh grant");
});

test("locked sibling workspace is excluded from Hub hello and client.stations on connect, reconcile, and redial", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let locked = new Set<string>(["ws-locked"]);
  const seenHellos: string[][] = [];
  const seenStationSubs: string[] = [];
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => {
          if (typeof frame === "string") {
            const parsed = JSON.parse(frame);
            if (parsed.type === "hello" && Array.isArray(parsed.workspaces)) seenHellos.push([...parsed.workspaces]);
            if (parsed.type === "client.stations" && typeof parsed.workspace === "string") seenStationSubs.push(parsed.workspace);
          }
          socket.send(frame);
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(25),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(25)),
    hubFor: (ws) => (ws === "ws-open" || ws === "ws-locked") ? { url: URL, account: "acc-1", session: "s1" } : null,
    workspacesForUrl: () => ["ws-open", "ws-locked"],
    lockActive: (ws) => locked.has(ws),
    fetchHubToken: () => Effect.succeed({
      token: fakeHubJwt("acc-1", ["ws-open", "ws-locked"]),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      workspaces: ["ws-open", "ws-locked"],
      hubUrl: URL,
    }),
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-open", () => true));
  assert.deepEqual(seenHellos, [["ws-open"]], "initial hello must exclude locked sibling workspace");
  assert.deepEqual(seenStationSubs, ["ws-open"], "client.stations must never subscribe locked sibling workspace");
  assert.equal(wire.hubStatus("ws-locked"), null);

  // Reconciling while ws-locked remains locked must keep only ws-open, and locking ws-open retires the link.
  wire.reconcileWorkspaces();
  assert.equal(wire.hubStatus("ws-open")?.online, true);
  assert.equal(seenHellos.length, 1);
  locked = new Set(["ws-open", "ws-locked"]);
  wire.reconcileWorkspaces();
  assert.equal(wire.hubStatus("ws-open"), null);
});

test("shared membership: role boundary on ws-a invalidates acc-b cached grant without disconnecting acc-b live ws-b link", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let aFetches = 0;
  let bFetches = 0;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(26),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(26)),
    hubFor: (ws) => {
      if (ws === "ws-a") return { url: URL, account: "acc-a", session: "s-a1" };
      if (ws === "ws-b") return { url: URL, account: "acc-b", session: "s-b1" };
      return null;
    },
    workspacesForUrl: (_url, account) => account === "acc-a" ? ["ws-a"] : account === "acc-b" ? ["ws-b"] : [],
    fetchHubToken: (_ws, _pk, account) => {
      if (account === "acc-a") {
        aFetches++;
        return Effect.succeed({ token: `${fakeHubJwt("acc-a", ["ws-a"])}-${aFetches}`, expiresAt: Math.floor(Date.now() / 1000) + 3600, workspaces: ["ws-a"], hubUrl: URL });
      }
      bFetches++;
      return Effect.succeed({ token: `${fakeHubJwt("acc-b", ["ws-a", "ws-b"])}-${bFetches}`, expiresAt: Math.floor(Date.now() / 1000) + 3600, workspaces: ["ws-a", "ws-b"], hubUrl: URL });
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-a", () => true));
  await Effect.runPromise(wire.probeConnectors("ws-b", () => true));
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  assert.equal(wire.hubStatus("ws-b")?.online, true);
  const hellosBefore = hub.frames("in", "hello");

  // Role change on ws-a evicts acc-a's link and invalidates acc-b's stale grant, while keeping acc-b's ws-b socket online.
  wire.authBoundary("ws-a");
  assert.equal(wire.hubStatus("ws-a")?.online, false, "acc-a link negotiating ws-a must retire");
  assert.equal(wire.hubStatus("ws-b")?.online, true, "acc-b independent ws-b link must stay online");

  // Subsequent ws-b probe refreshes acc-b's cached grant cleanly without re-handshaking the healthy ws-b socket.
  await Effect.runPromise(wire.probeConnectors("ws-b", () => true));
  assert.equal(bFetches, 2, "acc-b cached grant containing ws-a was invalidated and refreshed");
  assert.equal(hub.frames("in", "hello"), hellosBefore, "acc-b live ws-b socket did not re-handshake on unchanged ws-b claims");
});

test("alternating member and viewer workspaces on the same account keeps one shared Hub handshake", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  const hellos: { readOnly?: boolean; workspaces?: string[] }[] = [];
  let tokenFetches = 0;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => {
          if (typeof frame === "string") {
            try {
              const parsed = JSON.parse(frame);
              if (parsed.type === "hello") hellos.push({ readOnly: parsed.readOnly, workspaces: parsed.workspaces });
            } catch {}
          }
          socket.send(frame);
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(27),
  } as unknown as Host;

  const exp = Math.floor(Date.now() / 1000) + 3600;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const readOnlyGrant = {
    hubUrl: URL,
    token: `${encode({ alg: "ML-DSA-87" })}.${encode({ iss: "cloud", sub: "client", role: "client", account: "acc-mix", pk_sha256: "fixture", workspaces: ["ws-member", "ws-viewer"], admin_workspaces: [], readOnly: true, exp })}.sig`,
    workspaces: ["ws-member", "ws-viewer"],
    expiresAt: exp,
  };
  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(27)),
    hubFor: (ws) => ({ url: URL, account: "acc-mix", session: "s-mix", readOnly: ws === "ws-viewer" }),
    workspacesForUrl: () => ["ws-member", "ws-viewer"],
    fetchHubToken: () => {
      tokenFetches++;
      return Effect.succeed(readOnlyGrant);
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  for (const ws of ["ws-member", "ws-viewer", "ws-member", "ws-viewer"]) {
    await Effect.runPromise(wire.probeConnectors(ws, () => true));
  }
  assert.equal(tokenFetches, 1);
  assert.equal(hellos.length, 1, "switching between member and viewer workspaces must not tear down the shared link");
  assert.equal(hellos[0]!.readOnly, true, "handshake readOnly follows the granted JWT's account-level readOnly");
});

test("reconcileWorkspaces after shared-workspace authBoundary does not expand unconfirmed workspaces or drop live link", async (t) => {
  const hub = new MockHub();
  const runner = new Runner();
  let bRoutes = ["ws-x"];
  let fetches = 0;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => hub.dial(URL, {
          open() {},
          message: (frame) => { Queue.offerUnsafe(inbox, frame); },
          close: () => { Queue.offerUnsafe(inbox, null); },
        })),
        (s) => Effect.sync(() => s.close()),
      );
      return {
        take: Queue.take(inbox),
        send: (frame: WsFrame) => Effect.sync(() => socket.send(frame)),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(28),
  } as unknown as Host;

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(28)),
    hubFor: (ws) => ws === "ws-shared"
      ? { url: URL, account: "acc-a", session: "s-a" }
      : bRoutes.includes(ws) ? { url: URL, account: "acc-b", session: "s-b" } : null,
    workspacesForUrl: (_url, account) => account === "acc-a" ? ["ws-shared"] : bRoutes,
    fetchHubToken: (_ws, _pk, account) => {
      fetches++;
      const workspaces = account === "acc-a" ? ["ws-shared"] : ["ws-x", "ws-shared"];
      return Effect.succeed({ token: fakeHubJwt(account!, workspaces), expiresAt: Math.floor(Date.now() / 1000) + 3600, workspaces, hubUrl: URL });
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.probeConnectors("ws-x", () => true));
  assert.equal(wire.hubStatus("ws-x")?.online, true);
  // Shared-workspace boundary clears acc-b's cached grant while keeping acc-b's live ws-x socket online.
  wire.authBoundary("ws-shared");
  assert.equal(wire.hubStatus("ws-x")?.online, true);

  // Adding unconfirmed ws-y and reconciling must keep ws-x online without expanding or closing the socket.
  bRoutes = ["ws-x", "ws-y"];
  wire.reconcileWorkspaces();
  assert.equal(fetches, 1);
  assert.equal(wire.hubStatus("ws-x")?.online, true, "ws-x must remain online while ws-y awaits grant confirmation");
  assert.equal(wire.hubStatus("ws-y")?.online, false, "unconfirmed ws-y must not report Hub online");
});

test("shared-workspace authBoundary keeps unaffected account's live Hub link readable during transient Cloud 503, while 403/expiry still fail closed", async (t) => {
  const runner = new Runner();
  let nowMs = 1_700_000_000_000;
  let cloudMode: "ok" | "503" | "403" = "ok";
  let fetches = 0;
  let hellos = 0;
  let listCalls = 0;
  const host = {
    nowMs: () => nowMs,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const say = (frame: object) => { Queue.offerUnsafe(inbox, JSON.stringify(frame)); };
      say({ type: "challenge", nonce: "n-503" });
      return {
        take: Queue.take(inbox),
        send: (raw: WsFrame) => Effect.sync(() => {
          if (typeof raw !== "string") return;
          const frame = JSON.parse(raw);
          if (frame.type === "hello") {
            hellos++;
            say({ type: "welcome", caps: ["streams-v1", "connectors"] });
          } else if (frame.type === "client.stations") {
            say({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [] });
          } else if (frame.type === "connect.list") {
            listCalls++;
            say({ type: "connect.list.ok", id: frame.id, connects: [{ connectId: "c1", kind: "slack" }] });
          }
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(29),
  } as unknown as Host;

  const makeJwt = (exp: number) => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    return `${b64({ alg: "ML-DSA-87" })}.${b64({ role: "client", account: "acc-b", workspaces: ["ws-x", "ws-shared"], readOnly: false, exp })}.sig`;
  };

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(29)),
    hubFor: (ws) => ws === "ws-shared"
      ? { url: URL, account: "acc-a", session: "s-a" }
      : ws === "ws-x" ? { url: URL, account: "acc-b", session: "s-b" } : null,
    workspacesForUrl: (_url, account) => account === "acc-a" ? ["ws-shared"] : ["ws-x"],
    fetchHubToken: () => {
      fetches++;
      if (cloudMode === "503") return Effect.fail(new CoreError("offline", "temporary 503", 503));
      if (cloudMode === "403") return Effect.fail(new CoreError("forbidden", "revoked", 403));
      const exp = Math.floor(nowMs / 1000) + 3600;
      return Effect.succeed({
        token: makeJwt(exp),
        expiresAt: exp,
        workspaces: ["ws-x", "ws-shared"],
        hubUrl: URL,
      });
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  const first = await Effect.runPromise(wire.connector("ws-x", "connect.list"));
  assert.ok(Array.isArray(first.connects));
  assert.equal(fetches, 1);
  assert.equal(listCalls, 1);

  cloudMode = "503";
  wire.authBoundary("ws-shared");
  assert.equal(wire.hubStatus("ws-x")?.online, true);
  // Transient 503 must reuse acc-b's live, unexpired ws-x link rather than failing hub_down.
  const during503 = await Effect.runPromise(wire.connector("ws-x", "connect.list"));
  assert.ok(Array.isArray(during503.connects));
  assert.equal(hellos, 1);
  assert.equal(listCalls, 2);

  // Explicit 403 refusal must evict the live link and fail closed.
  cloudMode = "403";
  const during403 = await Effect.runPromise(Effect.result(wire.connector("ws-x", "connect.list")));
  assert.equal(during403._tag, "Failure");
  assert.equal(during403.failure.code, "hub_down");
  assert.equal(wire.hubStatus("ws-x")?.online, false);

  // Reconnect fresh, then expire the handshaked token and verify 503 fails closed once expired.
  cloudMode = "ok";
  await Effect.runPromise(wire.connector("ws-x", "connect.list"));
  assert.equal(hellos, 2);
  cloudMode = "503";
  wire.authBoundary("ws-shared");
  nowMs += 3601_000;
  const expired = await Effect.runPromise(Effect.result(wire.connector("ws-x", "connect.list")));
  assert.equal(expired._tag, "Failure");
  assert.equal(expired.failure.code, "hub_down");
});

test("same-account authBoundary on unnegotiated sibling workspace retires account's live Hub link and fails closed on Cloud 503", async (t) => {
  const runner = new Runner();
  let nowMs = 1_700_000_000_000;
  let cloudOnline = true;
  let adminCalls = 0;
  const host = {
    nowMs: () => nowMs,
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const say = (frame: object) => { Queue.offerUnsafe(inbox, JSON.stringify(frame)); };
      say({ type: "challenge", nonce: "n-same-acct" });
      return {
        take: Queue.take(inbox),
        send: (raw: WsFrame) => Effect.sync(() => {
          if (typeof raw !== "string") return;
          const frame = JSON.parse(raw);
          if (frame.type === "hello") {
            say({ type: "welcome", caps: ["streams-v1", "connectors"] });
          } else if (frame.type === "client.stations") {
            say({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [] });
          } else if (frame.type === "connect.delete") {
            adminCalls++;
            say({ type: "connect.delete.ok", id: frame.id });
          } else if (frame.type === "connect.list") {
            say({ type: "connect.list.ok", id: frame.id, connects: [] });
          }
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(30),
  } as unknown as Host;

  const makeJwt = (exp: number) => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    return `${b64({ alg: "ML-DSA-87" })}.${b64({
      role: "client", account: "acc-a", workspaces: ["ws-x", "ws-w"], admin_workspaces: ["ws-x"], readOnly: false, exp,
    })}.sig`;
  };

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(30)),
    // Same account owns both ws-x (admin, negotiated) and ws-w (downgraded to viewer, NOT negotiated on the link).
    hubFor: (ws) => ws === "ws-x" || ws === "ws-w" ? { url: URL, account: "acc-a", session: "s-a" } : null,
    workspacesForUrl: () => ["ws-x"],
    fetchHubToken: () => {
      if (!cloudOnline) return Effect.fail(new CoreError("offline", "temporary 503", 503));
      const exp = Math.floor(nowMs / 1000) + 3600;
      return Effect.succeed({ token: makeJwt(exp), expiresAt: exp, workspaces: ["ws-x", "ws-w"], hubUrl: URL });
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });

  await Effect.runPromise(wire.connector("ws-x", "connect.list"));
  assert.equal(wire.hubStatus("ws-x")?.online, true);

  // Account A's role on sibling ws-w drops to viewer -> account-level readOnly/admin_workspaces narrow ->
  // acc-a's live ws-x socket MUST retire immediately and fail closed during Cloud 503.
  cloudOnline = false;
  wire.authBoundary("ws-w");
  assert.equal(wire.hubStatus("ws-x")?.online, false, "same-account sibling workspace boundary must retire live socket");

  const denied = await Effect.runPromise(Effect.result(wire.connector("ws-x", "connect.delete", { connectId: "c1" })));
  assert.equal(denied._tag, "Failure");
  assert.equal(denied.failure.code, "hub_down");
  assert.equal(adminCalls, 0, "stale pre-downgrade handshake must never send admin RPC during Cloud 503");
});

test("secondary account role change on non-routed shared workspace via Cloud /v1/events invalidates B's Hub grant/link while keeping A online", async (t) => {
  const host = new FakeHost();
  const exp = Math.floor(host.nowMs() / 1000) + 3600;
  host.store(STORAGE_KEY, [
    storedAccount("acc-a", "a@example.com", "", "tok-a", "ref-a", exp),
    storedAccount("acc-b", "b@example.com", "", "tok-b", "ref-b", exp),
  ]);
  host.onFetch((req) => {
    const auth = req.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1];
    if (req.url.endsWith("/v1/me")) {
      if (auth === "Bearer tok-a") {
        return jsonResponse(200, {
          hub_url: URL,
          workspaces: [
            { id: "ws-a", name: "A", role: "owner" },
            { id: "ws-shared", name: "Shared", role: "owner" },
          ],
          invitations: [],
        });
      }
      if (auth === "Bearer tok-b") {
        return jsonResponse(200, {
          hub_url: URL,
          workspaces: [
            { id: "ws-shared", name: "Shared", role: "member" },
            { id: "ws-b", name: "B", role: "owner" },
          ],
          invitations: [],
        });
      }
    }
    if (req.url.endsWith("/v1/workspaces/ws-shared")) {
      return jsonResponse(200, { id: "ws-shared", name: "Shared", role: "owner", stations: [], members: [], rev: 1 });
    }
    return jsonResponse(200, { stations: [] });
  });

  const core = await Core.create(host, { clock: host.time.clock });
  t.after(() => core.close());
  await host.time.pass(200, 10);

  const runner = new Runner();
  let cloudOnline = true;
  let fetchesA = 0;
  let fetchesB = 0;
  let adminCallsB = 0;
  const hubHost = {
    nowMs: () => host.nowMs(),
    monotonicMs: () => 0,
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
      const say = (frame: object) => { Queue.offerUnsafe(inbox, JSON.stringify(frame)); };
      let acct = "";
      say({ type: "challenge", nonce: "n-sec" });
      return {
        take: Queue.take(inbox),
        send: (raw: WsFrame) => Effect.sync(() => {
          if (typeof raw !== "string") return;
          const frame = JSON.parse(raw);
          if (frame.type === "hello") {
            acct = frame.account ?? "";
            say({ type: "welcome", caps: ["streams-v1", "connectors"] });
          } else if (frame.type === "client.stations") {
            say({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [] });
          } else if (frame.type === "connect.list") {
            say({ type: "connect.list.ok", id: frame.id, connects: [{ connectId: "c1", kind: "slack" }] });
          } else if (frame.type === "connect.delete") {
            if (acct === "acc-b") adminCallsB++;
            say({ type: "connect.delete.ok", id: frame.id });
          }
        }),
      };
    }),
    storageGet: () => Effect.succeed(null),
    storageSet: () => Effect.void,
    randomBytes: (out: Uint8Array) => out.fill(31),
  } as unknown as Host;

  const makeJwt = (acct: string, workspaces: readonly string[]) => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    return `${b64({ alg: "ML-DSA-87" })}.${b64({
      role: "client", account: acct, workspaces, admin_workspaces: workspaces, readOnly: false, exp,
    })}.sig`;
  };

  const viaIroh: StationWire = { request: () => Effect.succeed({ status: 204, headers: [], body: { take: Effect.succeed(null) }, via: "iroh" }) };
  const wire = new HubStationWire(viaIroh, {
    host: hubHost,
    runner,
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(31)),
    hubFor: (ws) => core.inner.cloudSync.workspaceHub(ws),
    workspacesForUrl: (u, account) => core.inner.cloudSync.workspacesForHubUrl(u, account),
    fetchHubToken: (_ws, _pk, account) => {
      if (account === "acc-a") fetchesA++;
      if (account === "acc-b") fetchesB++;
      if (!cloudOnline) return Effect.fail(new CoreError("offline", "temporary 503", 503));
      const ws = account === "acc-a" ? ["ws-a", "ws-shared"] : ["ws-shared", "ws-b"];
      return Effect.succeed({ token: makeJwt(account!, ws), expiresAt: exp, workspaces: ws, hubUrl: URL });
    },
  });
  t.after(() => {
    wire.closeAll();
    runner.shutdown();
  });
  core.inner.cloudSync.onAccountHubAuthChange((account, session) => wire.accountAuthBoundary(account, session));

  await Effect.runPromise(wire.connector("ws-a", "connect.list"));
  await Effect.runPromise(wire.connector("ws-b", "connect.list"));
  assert.equal(wire.hubStatus("ws-a")?.online, true);
  assert.equal(wire.hubStatus("ws-b")?.online, true);
  assert.equal(fetchesA, 1);
  assert.equal(fetchesB, 1);

  // Cloud pushes acc-b's downgrade to viewer on ws-shared (whose UI/Hub routing owner stays acc-a).
  cloudOnline = false;
  const sockB = host.sockets.find((v) => !v.closed && v.protocols.some((p) => p.includes("tok-b")));
  assert.ok(sockB, "acc-b Cloud /v1/events socket must be open");
  sockB.send(JSON.stringify({ type: "workspaces", entry: { id: "ws-shared", name: "Shared", role: "viewer" } }));
  await host.time.pass(200, 10);

  // A stays online and readable without refetching; B's old handshake is retired and fails closed during 503!
  assert.equal(core.inner.cloudSync.workspaceHub("ws-shared")?.account, "acc-a");
  assert.equal(wire.hubStatus("ws-a")?.online, true, "acc-a link must remain online");
  assert.equal(wire.hubStatus("ws-b")?.online, false, "acc-b link must retire on secondary-account downgrade");
  const listA = await Effect.runPromise(wire.connector("ws-a", "connect.list"));
  assert.ok(Array.isArray(listA.connects));
  assert.equal(fetchesA, 1, "acc-a must keep using its cached grant");

  const delB = await Effect.runPromise(Effect.result(wire.connector("ws-b", "connect.delete", { connectId: "c1" })));
  assert.equal(delB._tag, "Failure");
  assert.equal(delB.failure.code, "hub_down");
  assert.equal(adminCallsB, 0, "acc-b must not send admin RPC on stale pre-downgrade handshake");
});

test("adding a second viewer workspace preserves an already read-only Hub link, while adding the first viewer workspace retires a writable link", async (t) => {
  for (const startRole of ["viewer", "owner"] as const) {
    let hellos = 0;
    let reads = 0;
    class ExpandHost extends FakeHost {
      websocketDuplex() {
        return Effect.gen({ self: this }, function* () {
          const inbox = yield* Queue.unbounded<WsFrame | null>();
          const say = (value: object) => Queue.offerUnsafe(inbox, JSON.stringify(value));
          say({ type: "challenge", nonce: "n-exp" });
          return {
            take: Queue.take(inbox),
            send: (raw: WsFrame) => Effect.sync(() => {
              if (typeof raw !== "string") return;
              const frame = JSON.parse(raw);
              if (frame.type === "hello") {
                hellos++;
                say({ type: "welcome", caps: ["streams-v1", "connectors"] });
              } else if (frame.type === "client.stations") {
                say({ type: "client.stations.ok", id: frame.id, workspace: frame.workspace, stations: [] });
              } else if (frame.type === "connect.list") {
                reads++;
                say({ type: "connect.list.ok", id: frame.id, connects: [] });
              }
            }),
          };
        });
      }
    }
    const host = new ExpandHost();
    const exp = Math.floor(host.nowMs() / 1000) + 3600;
    host.store(STORAGE_KEY, [storedAccount("acct", "lin@example.com", "", "access", "refresh", exp)]);
    let workspaces = [{ id: "ws-x", name: "X", role: startRole, hub_url: URL }];
    let tokenAvailable = true;
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    host.onFetch((req) => {
      const path = new globalThis.URL(req.url).pathname;
      if (path === "/v1/me") return jsonResponse(200, { workspaces, invitations: [] });
      if (path === "/v1/hub/token") {
        if (!tokenAvailable) return jsonResponse(503, { error: "unavailable" });
        const ws = workspaces.map((w) => w.id);
        const ro = workspaces.some((w) => w.role === "viewer");
        const token = `${encode({ alg: "ML-DSA-87" })}.${encode({
          role: "client", account: "acct", workspaces: ws, readOnly: ro, admin_workspaces: ro ? [] : ws, exp,
        })}.sig`;
        return jsonResponse(200, { token, expires_at: exp, workspaces: ws, hub_url: URL });
      }
      const w = workspaces.find((item) => path === `/v1/workspaces/${item.id}`);
      return jsonResponse(200, w ? { ...w, stations: [], members: [], rev: 1 } : { stations: [] });
    });

    const core = await Core.create(host, { clock: host.time.clock });
    t.after(() => core.close());
    await host.time.pass(200, 10);
    const wire = core.inner.stations.requests.wire;
    assert.ok(wire instanceof HubStationWire);
    await Effect.runPromise(wire.connector("ws-x", "connect.list"));
    assert.equal(wire.hubStatus("ws-x")?.online, true);
    const hellosBefore = hellos;
    const readsBefore = reads;

    tokenAvailable = false;
    workspaces = [...workspaces, { id: "ws-y", name: "Y", role: "viewer", hub_url: URL }];
    host.socketSend("/v1/events", JSON.stringify({ type: "workspaces" }));
    await host.time.pass(200, 10);

    const res = await Effect.runPromise(Effect.result(wire.connector("ws-x", "connect.list")));
    if (startRole === "viewer") {
      assert.equal(wire.hubStatus("ws-x")?.online, true, "second viewer workspace must preserve already read-only Hub link");
      assert.equal(res._tag, "Success");
      assert.equal(hellos, hellosBefore);
      assert.equal(reads, readsBefore + 1);
    } else {
      assert.equal(wire.hubStatus("ws-x")?.online, false, "first viewer workspace must retire writable Hub link");
      assert.equal(res._tag, "Failure");
      assert.equal(res.failure.code, "hub_down");
    }
  }
});

test("client.stations error preserves buffered and subsequent client.life events instead of wedging #lifeDuringRoster", async (t) => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  t.after(() => runner.shutdown());
  const st1 = new StationAddr("ws-err", "s1");
  const st2 = new StationAddr("ws-err", "s2");
  let inbox: Queue.Queue<WsFrame | null> | null = null;
  let stationsReqId = "";
  const tell = (frame: object) => {
    if (inbox !== null) Queue.offerUnsafe(inbox, JSON.stringify(frame));
  };
  (host as unknown as { websocketDuplex: unknown }).websocketDuplex = () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    inbox = q;
    Queue.offerUnsafe(q, JSON.stringify({ type: "challenge", nonce: "n" }));
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame !== "string") return;
        const msg = JSON.parse(frame) as Record<string, unknown>;
        if (msg.type === "hello") Queue.offerUnsafe(q, JSON.stringify({ type: "welcome", caps: ["streams-v1"] }));
        if (msg.type === "client.stations") stationsReqId = String(msg.id ?? "");
      }),
    };
  });
  const viaIroh: StationWire = { request: () => Effect.die("no iroh") };
  const wire = new HubStationWire(viaIroh, {
    host,
    runner,
    hubFor: () => ({ url: URL, fallback: false }),
    pqKey: makeClientHubPqKey(new Uint8Array(32).fill(21)),
    credential: () => undefined,
  });
  t.after(() => wire.closeAll());

  // Kick off Hub connection (starts client.stations request).
  const probe = runner.fork(Effect.ignore(wire.hubOnline(st1)));
  assert.ok(await host.time.passUntil(1_000, () => stationsReqId !== ""), "client.stations sent");

  // Buffer a live client.life event while client.stations is still in flight, then fail client.stations with an error frame.
  tell({ type: "client.life", workspace: "ws-err", station: "s1", status: "online", at: 10 });
  tell({ type: "error", id: stationsReqId, code: "rate_limited", message: "try later" });
  await host.time.pass(50);
  void probe;

  // Buffered client.life must be applied, and subsequent client.life events must not be swallowed.
  assert.equal(wire.hubAlive(st1), true, "buffered client.life must be flushed when client.stations returns error");
  tell({ type: "client.life", workspace: "ws-err", station: "s2", status: "online", at: 11 });
  await host.time.pass(50);
  assert.equal(wire.hubAlive(st2), true, "subsequent client.life events must remain active after client.stations error");
  tell({ type: "client.life", workspace: "ws-err", station: "s1", status: "offline", at: 12 });
  await host.time.pass(50);
  assert.equal(wire.hubAlive(st1), false, "offline transition must apply");
});
