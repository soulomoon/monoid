// The programs that answer a device's served reads (mesh/served.ts), as this process keeps them: each numbers the
// messages it claims from 0, so a claim is settled by the program that made it alone, and one that ends settles all it
// had; one that ends is taken off the routes at once and put back as the next one listens, started again at once where
// it had run a while and a second later where it ends as it starts. The programs are the test's, and so is the time.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FRONT_ROUTES,
  SERVED_ROUTES,
  SERVED_CONFIRM_MS,
  SERVED_KILL_MS,
  SERVED_PROBE_EVERY_MS,
  SERVED_STEADY_MS,
  Served,
  type ProbeSocket,
  type ServingProcess,
  probeUnixServe,
} from "../src/mesh/served.ts";

/// A program as the test plays it: what it is told, and what it says.
class Program extends EventEmitter implements ServingProcess {
  told: any[] = [];
  readonly path: string;
  ignoreTerminate = false;
  killed = false;
  constructor(args: string[]) {
    super();
    this.path = args[args.indexOf("--serve") + 1]!;
  }
  postMessage(m: unknown) { this.told.push(m); }
  async terminate() {
    if (this.ignoreTerminate) {
      return await new Promise<number>((resolve) => this.once("exit", (code) => resolve(code)));
    }
    this.emit("exit", 0);
    return 0;
  }
  kill() {
    this.killed = true;
    this.emit("exit", 137);
  }
  say(m: unknown) { this.emit("message", m); }
  /// It listens, as the program says once it does.
  listen(ack = true) { this.say(ack ? { listening: this.path, ack: true } : { listening: this.path }); }
}

function served(probe?: (path: string, ack: boolean, timeoutMs: number) => Promise<boolean>) {
  const programs: Program[] = [];
  let now = 1_000_000;
  const due: { at: number; f: () => void; cancelled: boolean }[] = [];
  const routes: string[][] = [];
  const acks: boolean[] = [];
  const settled: { by: string; answer: unknown }[] = [];
  const s = new Served("stillfail-pion", mkdtempSync(join(tmpdir(), "served-")), async () => ({ status: 200, headers: {}, body: Buffer.alloc(0) }), () => {}, undefined, {
    spawn: (_binary, args) => {
      const p = new Program(args);
      programs.push(p);
      return p;
    },
    now: () => now,
    after: (ms, f) => {
      const entry = { at: now + ms, f, cancelled: false };
      due.push(entry);
      return () => { entry.cancelled = true; };
    },
    probe,
  });
  s.onRoutes = (paths, ack) => {
    routes.push(paths);
    acks.push(ack);
  };
  let claims = 0;
  s.says = {
    claim: async (_viewer, path) => {
      const by = `${path}#${claims++}`;
      return { ts: by, settle: (answer) => void settled.push({ by, answer }) };
    },
    said: () => {},
  };
  const pass = (ms: number) => {
    now += ms;
    for (const d of due.splice(0).sort((a, b) => a.at - b.at)) {
      if (d.cancelled) continue;
      if (d.at <= now) d.f();
      else due.push(d);
    }
  };
  return { s, programs, routes, acks, settled, pass };
}

/// Turns of the loop for what was set going to come back.
const turns = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

test("the front leaves chat writes with Admin except for reader claims and read progress", () => {
  const viaAdmin = [
    "PUT /admin/api/threads/*/hidden", "PUT /admin/api/threads/*/muted", "PUT /admin/api/threads/*/keep", "DELETE /admin/api/threads/*/keep",
    "PUT /admin/api/sessions/*/pin", "DELETE /admin/api/sessions/*/pin", "POST /admin/api/sessions/*/title",
    "PUT /admin/api/threads/*/title", "PUT /admin/api/threads/*/dismissed",
  ];
  assert.deepEqual([...FRONT_ROUTES, ...viaAdmin].sort(), [...SERVED_ROUTES].sort());
  assert.deepEqual(FRONT_ROUTES.filter((r) => !r.startsWith("GET ")), [
    "POST /admin/api/changed/chats", "POST /admin/api/changed/shared", "POST /admin/api/changed/sessions", "POST /admin/api/changed/threads",
    "PUT /admin/api/threads/*/read", "POST /admin/api/threads/*/messages",
  ]);
});

test("two programs each claim their message 0: each is settled by its own, and those of one that ends with nothing", async () => {
  const { s, programs, settled } = served();
  const started = s.start();
  for (const p of programs) p.listen();
  await started;
  s.viewer(7, { email: "ada@x.com" });
  const [a, b] = programs as [Program, Program];
  a.say({ claim: 0, conn: 7, path: "/a", key: "k-a" });
  b.say({ claim: 0, conn: 7, path: "/b", key: "k-b" });
  await turns();
  assert.deepEqual(a.told.filter((m) => m.claimed !== undefined), [{ claimed: 0, ts: "/a#0" }]);
  assert.deepEqual(b.told.filter((m) => m.claimed !== undefined), [{ claimed: 0, ts: "/b#1" }]);
  // the first program wrote its message: its claim settled, the other's still waits
  a.say({ said: null, of: 0, answer: { status: 200, headers: {}, text: "ok" } });
  assert.deepEqual(settled.map((x) => x.by), ["/a#0"]);
  // the second ends before it says: its claim is let go, not left waiting
  b.emit("exit", 1);
  assert.deepEqual(settled.map((x) => [x.by, x.answer]), [["/a#0", settled[0]!.answer], ["/b#1", null]]);
  // and what it says no more does not settle the first's again
  b.say({ said: null, of: 0 });
  assert.equal(settled.length, 2);
  await s.close();
});

test("a failed notification cannot lose a committed claim or repeat it, including an older program's", async () => {
  const { s, programs, settled } = served();
  const started = s.start();
  for (const p of programs) p.listen();
  await started;
  s.viewer(7, { email: "lin@example.com" });
  const p = programs[0]!;
  const notified: unknown[] = [];
  s.says!.said = (_thread, _n, _text, _row, targets) => {
    notified.push(targets);
    throw new Error("database is locked");
  };
  for (const n of [0, 1]) {
    p.say({ claim: n, conn: 7, path: "/chat", ...(n ? { enqueue: true, candidate: "<@A> -STOP" } : {}) });
    await turns();
    assert.deepEqual(p.told.find((m) => m.claimed === n), { claimed: n, ts: "/chat#" + n, ...(n ? { command: true } : {}) });
    const message = { thread: 8, n, text: "<@A> -STOP", row: {}, ...(n ? { targets: [] } : {}) };
    const reply = { said: message, of: n, answer: { status: 200, headers: {}, text: "saved" } };
    p.say(reply);
    p.say(reply);
    assert.deepEqual(settled[n], { by: "/chat#" + n, answer: { status: 200, headers: {}, body: Buffer.from("saved") } });
  }
  await s.close();
  assert.deepEqual(notified, [undefined, []]);
  assert.equal(settled.length, 2);
});

test("a claim answered after its program ended is let go at once", async () => {
  const { s, programs, settled } = served();
  const started = s.start();
  for (const p of programs) p.listen();
  await started;
  s.viewer(7, { email: "ada@x.com" });
  const a = programs[0]!;
  a.say({ claim: 0, conn: 7, path: "/a", key: "k" });
  a.emit("exit", 1);
  await turns();
  assert.deepEqual(settled.map((x) => [x.by, x.answer]), [["/a#0", null]]);
  await s.close();
});

test("a program that ends after running a while is off the routes at once, started again on a fresh socket path, and on them once it listens", async () => {
  const { s, programs, routes, pass } = served();
  const started = s.start();
  for (const p of programs) p.listen();
  const paths = await started;
  assert.deepEqual(routes, [], "routed by the station as it starts (mesh.ts), not told");
  pass(SERVED_STEADY_MS);
  programs[0]!.emit("exit", 1);
  assert.deepEqual(routes, [[paths[1]]]);
  assert.equal(programs.length, 3, "started again with no wait");
  assert.notEqual(programs[2]!.path, paths[0], "fresh generation socket path avoids races with the exited worker");
  programs[2]!.listen();
  assert.deepEqual(routes, [[paths[1]], [programs[2]!.path, paths[1]]]);
  await s.close();
});

test("a program that ends as it starts backs off exponentially, and its routes come back as it listens", async () => {
  const { s, programs, routes, pass } = served();
  const started = s.start();
  for (const p of programs) p.listen();
  const paths = await started;
  pass(SERVED_STEADY_MS - 1);
  programs[1]!.emit("exit", 1);
  assert.deepEqual(routes, [[paths[0]]]);
  assert.equal(programs.length, 2);
  pass(999);
  assert.equal(programs.length, 2);
  pass(1);
  assert.equal(programs.length, 3);
  // both gone a moment: no route left, every request this process's (slot 0 ran >= SERVED_STEADY_MS so it restarts immediately as programs[3])
  programs[0]!.emit("exit", 1);
  assert.deepEqual(routes.at(-1), []);
  assert.equal(programs.length, 4);
  programs[2]!.listen();
  assert.deepEqual(routes.at(-1), [programs[2]!.path]);
  // a second rapid exit in slot 1 doubles backoff to 2000 ms
  programs[2]!.emit("exit", 1);
  pass(1999);
  assert.equal(programs.length, 4);
  pass(1);
  assert.equal(programs.length, 5);
  await s.close();
});

test("one program listening and the other ended as it started: the start gives the one, and the other joins it as it listens", async () => {
  const { s, programs, routes, pass } = served();
  const started = s.start();
  programs[0]!.listen();
  programs[1]!.emit("exit", 1);
  assert.deepEqual(await started, [programs[0]!.path]);
  assert.deepEqual(routes, []);
  pass(1_000);
  programs[2]!.listen();
  assert.deepEqual(routes, [[programs[0]!.path, programs[2]!.path]]);
  await s.close();
});

test("a program that neither listens nor ends in time is ended, and started again; the start gives the one listening", async () => {
  const { s, programs, routes, pass } = served();
  const started = s.start();
  programs[0]!.listen();
  let ended = false;
  programs[1]!.on("exit", () => (ended = true));
  pass(15_000);
  assert.deepEqual(await started, [programs[0]!.path]);
  assert.equal(ended, true, "the one that hung is ended");
  assert.deepEqual(routes, [[programs[0]!.path]]);
  assert.equal(programs.length, 3);
  programs[2]!.listen();
  assert.deepEqual(routes.at(-1), [programs[0]!.path, programs[2]!.path]);
  await s.close();
});

test("none listening in time fails the start: this process answers every request till one listens", async () => {
  const { s, programs, routes, pass } = served();
  const started = s.start();
  programs[0]!.emit("exit", 1);
  programs[1]!.emit("exit", 1);
  await assert.rejects(started, /no serving program listens/);
  pass(1_000);
  programs[2]!.listen();
  assert.deepEqual(routes.at(-1), [programs[2]!.path]);
  await s.close();
});

test("relayed stream pieces coalesce interleaved identical texts across distinct streams while preserving per-stream order", async () => {
  const streams = new Map<number, { send: (text: string) => void; end: () => void }>();
  const programs: Program[] = [];
  const s = new Served(
    "stillfail-reader",
    mkdtempSync(join(tmpdir(), "served-")),
    async () => ({ status: 200, headers: {}, body: Buffer.alloc(0) }),
    () => {},
    async (_viewer, head) => {
      const id = Number(head.headers["x-test-id"]);
      const body: AsyncIterableIterator<Buffer> & { relay?: (send: (text: string) => void, ended: () => void) => void } = {
        [Symbol.asyncIterator]: () => body,
        next: async () => ({ done: true, value: undefined }),
        return: async () => ({ done: true, value: undefined }),
        relay: (send, end) => void streams.set(id, { send, end }),
      };
      return { status: 200, headers: { "content-type": "text/event-stream" }, body };
    },
    {
      spawn: (_binary, args) => {
        const p = new Program(args);
        programs.push(p);
        return p;
      },
      now: () => 1_000_000,
      after: () => () => {},
    },
  );
  const started = s.start();
  for (const p of programs) p.listen();
  await started;
  s.viewer(7, { email: "ada@x.com" });
  const a = programs[0]!;
  for (const id of [10, 11, 12, 13]) {
    a.say({ fallback: id, conn: 7, stream: true, head: { method: "GET", path: "/events", headers: { "x-test-id": String(id) } } });
  }
  await turns();
  a.told.length = 0;

  // Same microtask: interleaved identical pieces across 4 distinct streams + a second piece and end on stream 10.
  streams.get(10)!.send("A");
  streams.get(11)!.send("B");
  streams.get(12)!.send("A");
  streams.get(13)!.send("B");
  streams.get(10)!.send("C");
  streams.get(10)!.end();
  await turns();

  assert.deepEqual(a.told, [
    { pieces: "A", to: [10, 12] },
    { pieces: "B", to: [11, 13] },
    { chunk: 10, text: "C" },
    { done: 10 },
  ]);
  await s.close();
});

test("watchdog quarantines on first probe miss, restores on recovery without restart, and kills+replaces after second miss (with SIGKILL escalation)", async () => {
  const results = new Map<string, boolean>();
  const { s, programs, routes, acks, pass } = served(async (path) => results.get(path) ?? true);
  const started = s.start();
  programs[0]!.listen(true);
  programs[1]!.listen(true);
  const paths = await started;
  assert.equal(s.routesAck(), true);

  // First heartbeat passes for both (marks healthyProbes > 0)
  pass(SERVED_PROBE_EVERY_MS);
  await turns();
  assert.deepEqual(routes, []);

  // Worker 0 misses one probe (transient slow read): quarantined off routes, NOT killed yet
  results.set(paths[0]!, false);
  pass(SERVED_PROBE_EVERY_MS);
  await turns();
  assert.deepEqual(routes, [[paths[1]]]);
  assert.deepEqual(acks, [true]);
  assert.equal(programs.length, 2);

  // Worker 0 recovers on confirmation probe: restored to routes with zero restart
  results.set(paths[0]!, true);
  pass(SERVED_CONFIRM_MS);
  await turns();
  assert.deepEqual(routes.at(-1), paths);
  assert.equal(programs.length, 2);

  // Now worker 0 permanently wedges AND ignores SIGTERM
  programs[0]!.ignoreTerminate = true;
  results.set(paths[0]!, false);
  pass(SERVED_PROBE_EVERY_MS);
  await turns();
  assert.deepEqual(routes.at(-1), [paths[1]], "strike 1 takes wedged worker off routes");
  assert.equal(programs.length, 2);

  // Strike 2 confirms wedge -> terminate() called, ignores SIGTERM -> SIGKILL after SERVED_KILL_MS -> replaced on new path
  pass(SERVED_CONFIRM_MS);
  await turns();
  assert.equal(programs[0]!.killed, false, "not SIGKILLed before grace period");
  pass(SERVED_KILL_MS);
  await turns();
  assert.equal(programs[0]!.killed, true, "escalated to SIGKILL after grace period");
  assert.equal(programs.length, 3, "replacement spawned immediately after steady worker wedged");
  assert.notEqual(programs[2]!.path, paths[0]);
  programs[2]!.listen(true);
  assert.deepEqual(routes.at(-1), [programs[2]!.path, paths[1]]);
  await s.close();
});

test("routesAck is true only when every live worker announces ack: true", async () => {
  const { s, programs, acks } = served();
  const started = s.start();
  programs[0]!.listen(true);
  programs[1]!.listen(false);
  await started;
  assert.equal(s.routesAck(), false);
  programs[1]!.emit("exit", 1);
  assert.equal(acks.at(-1), true, "only the ack-capable worker remains live");
  await s.close();
});

class FakeProbeSocket extends EventEmitter implements ProbeSocket {
  written: Buffer[] = [];
  ended: Buffer[] = [];
  resumed = false;
  destroyed = false;
  write(chunk: Buffer): boolean {
    this.written.push(chunk);
    return true;
  }
  end(chunk?: Buffer): this {
    if (chunk) this.ended.push(chunk);
    return this;
  }
  resume(): this {
    this.resumed = true;
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

test("probeUnixServe speaks kind-5 ack and legacy PIPE_END frames and fails deterministically on timeout or error", async () => {
  const timers: { ms: number; f: () => void; cancelled: boolean }[] = [];
  const after = (ms: number, f: () => void) => {
    const entry = { ms, f, cancelled: false };
    timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };

  // 1. Ack-capable worker: writes 25-byte kind=5 probe, succeeds when split 4-byte PIPE_ACK arrives.
  const ackSock = new FakeProbeSocket();
  const ackP = probeUnixServe("/fake/ack.sock", true, 5_000, after, () => ackSock);
  ackSock.emit("connect");
  assert.equal(ackSock.written.length, 1);
  assert.equal(ackSock.written[0]!.length, 25);
  assert.equal(ackSock.written[0]![16], 5);
  ackSock.emit("data", Buffer.from([0xff, 0xff]));
  ackSock.emit("data", Buffer.from([0xff, 0xfc]));
  assert.equal(await ackP, true);
  assert.equal(ackSock.destroyed, true);
  assert.equal(timers.at(-1)!.cancelled, true);

  // 2. Ack-capable worker returning wrong tag fails immediately.
  const badAckSock = new FakeProbeSocket();
  const badAckP = probeUnixServe("/fake/bad-ack.sock", true, 5_000, after, () => badAckSock);
  badAckSock.emit("connect");
  badAckSock.emit("data", Buffer.from([0xff, 0xff, 0xff, 0xfd]));
  assert.equal(await badAckP, false);
  assert.equal(badAckSock.destroyed, true);

  // 3. Ack-capable worker closing without PIPE_ACK fails.
  const closedAckSock = new FakeProbeSocket();
  const closedAckP = probeUnixServe("/fake/closed-ack.sock", true, 5_000, after, () => closedAckSock);
  closedAckSock.emit("connect");
  closedAckSock.emit("close", false);
  assert.equal(await closedAckP, false);

  // 4. Legacy worker: sends 29-byte kind=0 + PIPE_END via end(), succeeds on clean end.
  const legacySock = new FakeProbeSocket();
  const legacyP = probeUnixServe("/fake/legacy.sock", false, 5_000, after, () => legacySock);
  legacySock.emit("connect");
  assert.equal(legacySock.resumed, true);
  assert.equal(legacySock.ended.length, 1);
  assert.equal(legacySock.ended[0]!.length, 29);
  assert.equal(legacySock.ended[0]!.readUInt32BE(25), 0xffff_fffe);
  legacySock.emit("end");
  assert.equal(await legacyP, true);
  assert.equal(legacySock.destroyed, true);
  assert.equal(timers.at(-1)!.cancelled, true);

  // 5. Wedged worker (connects into backlog, never replies): deterministic fake deadline expires -> false.
  for (const ack of [true, false]) {
    const wedgedSock = new FakeProbeSocket();
    const wedgedP = probeUnixServe("/fake/wedged.sock", ack, 5_000, after, () => wedgedSock);
    wedgedSock.emit("connect");
    const t = timers.at(-1)!;
    assert.equal(t.ms, 5_000);
    assert.equal(t.cancelled, false);
    t.f();
    assert.equal(await wedgedP, false);
    assert.equal(wedgedSock.destroyed, true);
  }

  // 6. Missing socket (connect error) fails immediately and cancels timer.
  const errSock = new FakeProbeSocket();
  const errP = probeUnixServe("/fake/missing.sock", true, 5_000, after, () => errSock);
  errSock.emit("error", new Error("ENOENT"));
  assert.equal(await errP, false);
  assert.equal(errSock.destroyed, true);
  assert.equal(timers.at(-1)!.cancelled, true);
});

test("a read a program took long on is logged as the readers' slow reads are, its mode `serve`", async () => {
  const { log } = await import("../src/ops/log.ts");
  const warned: { at: string; message: string; fields?: Record<string, unknown> }[] = [];
  const warn = log.warn;
  log.warn = (at, message, fields) => { warned.push({ at, message, fields }); };
  try {
    const { s, programs } = served();
    const started = s.start();
    for (const p of programs) p.listen();
    await started;
    const slow = { op: "threads", ms: 250, cpuMs: 40, waitedMs: 2500, sql: "abc 900st×1 250ms SELECT 1" };
    programs[0]!.say({ slow });
    assert.deepEqual(warned.filter((w) => w.message === "a read went slowly"), [{ at: "readers", message: "a read went slowly", fields: { mode: "serve", ...slow } }]);
  } finally {
    log.warn = warn;
  }
});
