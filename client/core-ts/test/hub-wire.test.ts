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
import { CoreError } from "../src/error.ts";
import type { Host, WsFrame } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { SseParser } from "../src/sse.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HubStationWire, isClientHubIrohOnly, makeClientHubPqKey, normalizeHubUrl } from "../src/station/hub-wire.ts";
import { BULK } from "../src/station/requests.ts";
import { readAll, replyHeader, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import { utf8 } from "../src/util.ts";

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
  const makeWire = (credential: string | undefined, fetchCredential?: (_ws: string, _device: string, fresh: boolean) => Effect.Effect<string>, fallback = false) => {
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
      host, runner, hubFor: () => ({ url: URL, fallback }), pqKey: makeClientHubPqKey(new Uint8Array(32)),
      credential: () => credential, fetchCredential,
    });
    wires.push(wire);
    return wire;
  };

  return {
    hub, counts, station, events, makeWire, issue, time, attach,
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
  const runner = new Runner();
  let mono = 100;
  const host = {
    nowMs: Date.now,
    monotonicMs: () => (mono += 15),
    websocketDuplex: () => Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<WsFrame | null>();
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
    host, runner, hubFor: () => ({ url: URL, fallback: false }), pqKey: makeClientHubPqKey(new Uint8Array(32)),
    credential: () => f.issue(),
  });
  t.after(() => { wire.closeAll(); runner.shutdown(); });

  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    // Open the Hub link via a normal request.
    const reply = yield* wire.request(ST, head("/chats?shared=1"), EMPTY_HUB_BODY);
    assert.equal(reply.via, "hub");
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
  })));
});
