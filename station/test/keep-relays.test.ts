// The station kept on still.fail's relays (mesh/relays.ts) on an endpoint the front kept across a handover: the
// workspaces' own relays put in before it is kept on them, and iroh's public relays, which the process before may have
// turned on, taken off by the first check that finds still.fail's answering. The relays' pings are this test's fetch.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Clock, Effect, Fiber, Stream } from "effect";
import { Net } from "../src/jobs/load.ts";
import { RELAY_PING_MS, RELAY_RANK_MS, fileRecoverStore, keepRelays, type RecoverState, type RecoverStore } from "../src/mesh/relays.ts";
import { addRelay, removeRelay, setWay, waysOf } from "../src/mesh/ways.ts";
import { RelayTokens, relayTokensOf } from "../src/mesh/relay-token.ts";
import { applyState } from "../src/cloud/presence.ts";
import { wall } from "../src/ops/fibers.ts";
import { ControlPlane } from "../src/services.ts";
import type { Endpoint } from "../src/mesh/native.ts";
import { settle, testClock } from "./hub-fakes.ts";

const OURS = "https://relay.still.example/";
const THEIRS = "https://relay.workspace.example";
const REAL_FETCH = globalThis.fetch;

/// keepRelays run on an endpoint that says what it is asked; `answering` whether still.fail's relays answer a ping.
/// `bound`: what the endpoint was bound with; `off`: the ways the workspace turned off as the cloud kept them.
function keeping(t: TestContext, answering: { now: boolean }, o: { bound?: string[]; off?: string[]; data?: string; onInsert?: (url: string, token: string | undefined, cloud: { data: string }) => void } = {}) {
  const asked: string[] = [];
  const endpoint = {
    home: () => null,
    insertRelay: async (url: string, token?: string) => {
      asked.push(`insert ${url}${token === undefined ? "" : ` with ${token}`}`);
      o.onInsert?.(url, token, cloud);
    },
    removeRelay: async (url: string) => void asked.push(`remove ${url}`),
    publicRelays: async (on: boolean) => void asked.push(`public ${on}`),
    keep: (urls: string[]) => void asked.push(`keep ${urls.join(" ")}`),
  } as unknown as Endpoint;
  const cloud = {
    data: o.data ?? mkdtempSync(join(tmpdir(), "keep-relays-")),
    state: null,
    relays: () => [OURS],
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [THEIRS], off: o.off ?? [] }),
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (!answering.now || !String(url).startsWith(OURS)) throw new Error("unreachable");
    return new Response("pong");
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const fiber = Effect.runFork(keepRelays(endpoint, undefined, o.bound).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));
  return { asked, clock, cloud };
}

test("the relay token kept from before goes with each relay put in, and on those the endpoint was bound with", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "keep-relays-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "mesh"), { recursive: true });
  // (expires in 2100: the test clock starts at 0)
  writeFileSync(join(data, "mesh", "relay-token.json"), JSON.stringify({ token: "kept", expires_at: 4_102_444_800 }));
  const { asked } = keeping(t, { now: true }, { data });
  await settle(10);
  assert.deepEqual(asked.slice(0, 3), [`insert ${THEIRS} with kept`, `insert ${OURS} with kept`, `keep ${OURS} ${THEIRS}`]);
});

test("a relay token the cloud gives goes to every relay the endpoint is on, and is kept for the next start", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "keep-relays-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const { asked, cloud } = keeping(t, { now: true }, { data });
  await settle(10);
  assert.deepEqual(asked.slice(0, 2), [`insert ${THEIRS}`, `keep ${OURS} ${THEIRS}`]);
  asked.length = 0;
  // (every token heard, the same again too: what hands it on to the rescue, mesh.ts)
  const heard: string[] = [];
  t.after(relayTokensOf(cloud).hear((given) => heard.push(given.token)));
  applyState(cloud as never, JSON.stringify({ type: "relay_token", token: "fresh", expires_at: 4_102_444_800 }));
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("insert")).sort(), [`insert ${OURS} with fresh`, `insert ${THEIRS} with fresh`]);
  // The same token again (each time the socket opens): nothing more.
  asked.length = 0;
  applyState(cloud as never, JSON.stringify({ type: "relay_token", token: "fresh", expires_at: 4_102_444_800 }));
  // Not a token: nothing.
  applyState(cloud as never, JSON.stringify({ type: "relay_token", token: 7, expires_at: 4_102_444_800 }));
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("insert")), []);
  assert.deepEqual(heard, ["fresh", "fresh"]);
  const path = join(data, "mesh", "relay-token.json");
  await relayTokensOf(cloud).written();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { token: "fresh", expires_at: 4_102_444_800 });
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  const next = new RelayTokens(path);
  await next.load();
  assert.equal(next.current(0)?.token, "fresh");
  assert.equal(next.current(4_102_444_800_000), null, "an expired one is none");
});

test("a relay token come while the relays are first put in is given them all once its listener is on", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "keep-relays-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  let told = false;
  const { asked } = keeping(t, { now: true }, {
    data,
    // (the presence socket's first frame lands as the first relay is put in, before keepRelays listens)
    onInsert: (_url, _token, cloud) => {
      if (told) return;
      told = true;
      applyState(cloud as never, JSON.stringify({ type: "relay_token", token: "early", expires_at: 4_102_444_800 }));
    },
  });
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.endsWith("with early")).sort(), [`insert ${OURS} with early`, `insert ${THEIRS} with early`]);
});

test("a relay refusing the token leaves the others given it", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "keep-relays-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const { asked, cloud } = keeping(t, { now: true }, {
    data,
    onInsert: (url, token) => {
      if (token === "fresh" && url === OURS) throw new Error("refused");
    },
  });
  await settle(10);
  applyState(cloud as never, JSON.stringify({ type: "relay_token", token: "fresh", expires_at: 4_102_444_800 }));
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.endsWith("with fresh")).sort(), [`insert ${OURS} with fresh`, `insert ${THEIRS} with fresh`]);
  // (and the next token goes on as it comes)
  applyState(cloud as never, JSON.stringify({ type: "relay_token", token: "next", expires_at: 4_102_444_800 }));
  await settle(10);
  assert.equal(asked.filter((a) => a.endsWith("with next")).length, 2);
});

test("a workspace's own relays are put in before the endpoint is kept on them", async (t) => {
  const { asked } = keeping(t, { now: true });
  await settle(10);
  assert.deepEqual(asked.slice(0, 2), [`insert ${THEIRS}`, `keep ${OURS} ${THEIRS}`]);
});

test("iroh's public relays, on from the process before, go at the first check that finds still.fail's answering, once", async (t) => {
  const { asked, clock } = keeping(t, { now: true });
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("public")), ["public false"]);
  await clock.adjust(30_000);
  await settle(10);
  await clock.adjust(30_000);
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("public")), ["public false"], "not asked again while they stay off");
});

test("none of still.fail's relays answering: iroh's public relays come in once, and go once one answers again", async (t) => {
  const answering = { now: false };
  const { asked, clock } = keeping(t, answering);
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("public")), ["public true"]);
  await clock.adjust(30_000);
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("public")), ["public true"]);
  answering.now = true;
  await clock.adjust(30_000);
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("public")), ["public true", "public false"]);
});

test("a workspace turning still.fail's relays off takes the station off them and keeps it on its own; on again, back on them", async (t) => {
  const { asked, cloud } = keeping(t, { now: true });
  await settle(10);
  const ways = waysOf(cloud as never);
  const from = () => asked.length;
  let at = from();
  setWay(ways, "w", "ours", false);
  await settle(10);
  assert.deepEqual(asked.slice(at), [`remove ${OURS}`, `keep ${THEIRS}`]);
  at = from();
  setWay(ways, "w", "ours", true);
  await settle(10);
  assert.deepEqual(asked.slice(at), [`insert ${OURS}`, `keep ${OURS} ${THEIRS}`]);
  at = from();
  removeRelay(ways, "w", THEIRS);
  await settle(10);
  assert.deepEqual(asked.slice(at), [`remove ${THEIRS}`, `keep ${OURS}`], "its own relay removed: taken off it");
});

test("an endpoint bound with a relay its workspace turned off is taken off it at once", async (t) => {
  const { asked } = keeping(t, { now: true }, { bound: [OURS, THEIRS], off: ["ours"] });
  await settle(10);
  assert.deepEqual(asked.slice(0, 2), [`remove ${OURS}`, `keep ${THEIRS}`]);
});

test("every workspace turned still.fail's relays off: none of its own answering brings in no public relay either", async (t) => {
  const answering = { now: false };
  const { asked, clock } = keeping(t, answering, { off: ["ours"] });
  await settle(10);
  await clock.adjust(30_000);
  await settle(10);
  assert.deepEqual(asked.filter((a) => a.startsWith("public")), ["public false"], "iroh's public relays (n0's) kept off, as still.fail's are");
});

// ── the endpoint's own watch (relays.ts `PROBE`): probed end to end through a relay that answers ──

type Probed = { ok: boolean; stage?: "probe_offline" | "endpoint_failed" } | Error;

/// keepRelays watching an endpoint whose probes find `now.probe` (or, by relay, `now.through`) and whose relays say
/// `now.status`; `answering` whether the relays answer their ping (`now.pinged`: only those named). `relays` still.fail's
/// (the first homed on). Every 30 s check is `tick()`; `t` the test's time since the start, `recovered` the times it was
/// told unhealthy, `probes` the times it was probed, `through` the relays each was probed through. `o.reach`: when it last
/// took a connection through a relay (`lastRelayReachAt`); `o.store` where its cooldown is kept; `o.start` the clock's
/// time it starts at (a process after another: `ready` once it has started).
function watching(
  t: TestContext,
  now: { probe: Probed; status: { url: string; connected: boolean; access: string; conflict?: boolean }[]; up: boolean; through?: Record<string, Probed>; pinged?: string[] },
  relays: string[] = [OURS],
  o: { reach?: { at: number | null }; store?: RecoverStore; start?: number } = {},
) {
  const recovered: number[] = [];
  const probes: number[] = [];
  const through: string[] = [];
  let at = o.start ?? 0;
  const bare = (u: string) => u.replace(/\/+$/, "");
  const endpoint = {
    home: () => relays[0],
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async () => {},
    keep: () => {},
    relayStatus: () => now.status,
    probeRelay: async (url: string) => {
      assert.ok(relays.some((r) => bare(r) === bare(url)), "probed through a relay kept");
      probes.push(at);
      through.push(bare(url));
      const found = now.through?.[bare(url)] ?? now.probe;
      if (found instanceof Error) throw found;
      return found;
    },
  } as unknown as Endpoint;
  const cloud = { data: mkdtempSync(join(tmpdir(), "keep-relays-")), state: null, relays: () => relays, memberships: () => [{ workspace: "w" }], waysSaid: () => ({ relays: [], off: [] }) };
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (!now.up) throw new Error("unreachable");
    if (now.pinged !== undefined && !now.pinged.some((r) => String(url).startsWith(bare(r)))) throw new Error("unreachable");
    return new Response("pong");
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const watch = { onUnhealthy: () => void recovered.push(at), ...(o.reach ? { lastRelayReachAt: () => o.reach!.at } : {}), ...(o.store ? { recoverStore: o.store } : {}) };
  let fiber: Fiber.Fiber<unknown, unknown> | null = null;
  const start = () => void (fiber = Effect.runFork(keepRelays(endpoint, undefined, undefined, watch).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock))));
  const stop = async () => {
    if (fiber !== null) await Effect.runPromise(Fiber.interrupt(fiber));
    fiber = null;
  };
  t.after(stop);
  const ready = o.start === undefined ? (start(), Promise.resolve()) : clock.adjust(o.start).then(start);
  const tick = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      at += 30_000;
      await clock.adjust(30_000);
      await settle(10);
    }
  };
  return { recovered, probes, through, tick, at: () => at, ready, stop };
}

/// A `RecoverStore` in memory: `saved` each state it was given.
function memoryStore(kept: RecoverState | null = null) {
  const saved: (RecoverState | null)[] = [];
  const store: RecoverStore & { kept: RecoverState | null; saved: typeof saved } = {
    kept,
    saved,
    load: async () => store.kept,
    save: async (state) => {
      saved.push(state);
      store.kept = state;
    },
  };
  return store;
}

type Status = { url: string; connected: boolean; access: string; conflict?: boolean }[];
const CONNECTED: Status = [{ url: OURS, connected: true, access: OURS }];
const LOST: Status = [{ url: OURS, connected: false, access: OURS }];
const MIN = 60_000;

test("an endpoint failing its probes is not recovered in its first two minutes, then once, then after 10, 20, 40 and 60 minutes; well after its cooldown, 10 again", async (t) => {
  const now = { probe: { ok: false, stage: "endpoint_failed" } as Probed, status: LOST, up: true };
  const w = watching(t, now);
  await settle(10);
  await w.tick(3);
  assert.deepEqual(w.probes, [0, 30_000, 60_000, 90_000], "probed at every check while its relays say it is on none");
  assert.deepEqual(w.recovered, [], "three failures, but within the first two minutes");
  await w.tick(1);
  assert.deepEqual(w.recovered, [2 * MIN]);
  // (failing on: the next only once each cooldown is over, each twice the last, to an hour)
  await w.tick((2 * MIN + 10 * MIN + 20 * MIN + 40 * MIN + 60 * MIN + 60 * MIN - 2 * MIN) / 30_000);
  assert.deepEqual(w.recovered, [2 * MIN, 12 * MIN, 32 * MIN, 72 * MIN, 132 * MIN, 192 * MIN]);
  // Well again: once its cooldown (an hour) is over, the next recovery is 10 minutes' cooldown again.
  now.probe = { ok: true };
  now.status = CONNECTED;
  await w.tick(4 * 120); // (four hours: probed every 4 checks while well)
  now.probe = { ok: false, stage: "endpoint_failed" };
  now.status = LOST;
  const from = w.at();
  await w.tick(3);
  assert.deepEqual(w.recovered.slice(6), [from + 90_000], "three failures after its cooldown: recovered at once");
  await w.tick(10 * MIN / 30_000);
  assert.deepEqual(w.recovered.slice(6), [from + 90_000, from + 90_000 + 10 * MIN], "its cooldown back to 10 minutes");
});

test("a probe that cannot get on the relay (the network's, not the endpoint's) never recovers it", async (t) => {
  const now = { probe: { ok: false, stage: "probe_offline" } as Probed, status: LOST, up: true };
  const w = watching(t, now);
  await settle(10);
  await w.tick(60);
  assert.equal(w.probes.length, 61, "probed at every check while its relays say it is on none");
  assert.deepEqual(w.recovered, []);
});

test("no relay answering its ping: not probed, and its failures so far forgotten", async (t) => {
  const now = { probe: { ok: true } as Probed, status: CONNECTED, up: true };
  const w = watching(t, now);
  await settle(10);
  await w.tick(5); // (past its first two minutes)
  now.probe = { ok: false, stage: "endpoint_failed" };
  now.status = LOST;
  await w.tick(2);
  now.up = false;
  const probed = w.probes.length;
  await w.tick(10);
  assert.equal(w.probes.length, probed, "not probed while no relay answers");
  now.up = true;
  await w.tick(2);
  assert.deepEqual(w.recovered, [], "two failures after the relays answer again: the two before forgotten");
  await w.tick(1);
  assert.deepEqual(w.recovered, [w.at()], "the third");
});

test("a front or an addon from before, with no probe, is never recovered and not probed again", async (t) => {
  const now = { probe: new Error("no operation probeRelay") as Probed, status: LOST, up: true };
  const w = watching(t, now);
  await settle(10);
  await w.tick(20);
  assert.deepEqual(w.probes, [0], "asked once");
  assert.deepEqual(w.recovered, []);
});

test("a well endpoint is probed every fourth check; one its relays say is on none or held off for another of its key, every check", async (t) => {
  const now = { probe: { ok: true } as Probed, status: CONNECTED, up: true };
  const w = watching(t, now);
  await settle(10);
  await w.tick(8);
  assert.deepEqual(w.probes, [90_000, 210_000], "the 4th and 8th checks");
  now.status = [{ url: OURS, connected: true, access: OURS, conflict: true }];
  await w.tick(2);
  assert.deepEqual(w.probes.slice(2), [270_000, 300_000], "held off for another endpoint of its key: every check");
  now.status = LOST;
  await w.tick(2);
  assert.deepEqual(w.probes.slice(4), [330_000, 360_000], "on no relay: every check");
  assert.deepEqual(w.recovered, []);
});

// ── more than one relay: a failure counts once a second relay corroborates it ──

const A = "https://relay.still.example";
const B = "https://b.still.example";
const C = "https://c.still.example";
const D = "https://d.still.example";
const E = "https://e.still.example";
const FAILED: Probed = { ok: false, stage: "endpoint_failed" };
const OFFLINE: Probed = { ok: false, stage: "probe_offline" };

test("a probe failing through one relay but answered through another never recovers it, and clears the failures so far", async (t) => {
  const now = { probe: { ok: true } as Probed, status: CONNECTED, up: true, through: {} as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C]);
  await settle(10);
  await w.tick(5); // (past its first two minutes)
  now.status = LOST;
  now.through = { [A]: FAILED, [B]: FAILED, [C]: FAILED };
  await w.tick(2);
  assert.deepEqual(w.recovered, [], "two failures, each through two relays");
  now.through = { [A]: FAILED, [B]: { ok: true } };
  const from = w.through.length;
  await w.tick(20);
  assert.deepEqual(w.through.slice(from, from + 4), [A, B, A, B], "the one homed on, then the next that answers");
  assert.deepEqual(w.recovered, [], "reached through another relay: never the endpoint's");
  now.through = { [A]: FAILED, [B]: FAILED, [C]: FAILED };
  await w.tick(2);
  assert.deepEqual(w.recovered, [], "the two failures before were cleared");
  await w.tick(1);
  assert.deepEqual(w.recovered, [w.at()]);
});

test("the first relay letting no probe on (over its quota), the next two failing: recovered as through one", async (t) => {
  const now = { probe: FAILED, status: LOST, up: true, through: { [A]: OFFLINE } as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C]);
  await settle(10);
  await w.tick(3);
  assert.deepEqual(w.through.slice(0, 3), [A, B, C], "past the one it could not get on, to two that answer");
  assert.deepEqual(w.recovered, [], "three failures, but within the first two minutes");
  await w.tick(1);
  assert.deepEqual(w.recovered, [2 * MIN]);
});

test("the first relay letting no probe on, the next reaching the endpoint: its failures cleared", async (t) => {
  const now = { probe: { ok: true } as Probed, status: CONNECTED, up: true, through: {} as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C]);
  await settle(10);
  await w.tick(5);
  now.status = LOST;
  now.through = { [A]: OFFLINE, [B]: FAILED, [C]: FAILED };
  await w.tick(2);
  assert.deepEqual(w.recovered, []);
  now.through = { [A]: OFFLINE, [B]: { ok: true } };
  await w.tick(1);
  now.through = { [A]: OFFLINE, [B]: FAILED, [C]: FAILED };
  await w.tick(2);
  assert.deepEqual(w.recovered, [], "the two failures before were cleared");
  await w.tick(1);
  assert.deepEqual(w.recovered, [w.at()]);
});

test("three relays failing in one check count once, on the same timeline", async (t) => {
  const now = { probe: FAILED, status: LOST, up: true };
  const w = watching(t, now, [OURS, B, C, D]);
  await settle(10);
  await w.tick(3);
  assert.deepEqual(w.probes, [0, 0, 0, 30_000, 30_000, 30_000, 60_000, 60_000, 60_000, 90_000, 90_000, 90_000], "three probes a check");
  assert.deepEqual(w.through.slice(0, 4), [A, B, C, D], "three relays agreeing: no fourth that check, the next starts at it");
  assert.deepEqual(w.recovered, []);
  await w.tick(1);
  assert.deepEqual(w.recovered, [2 * MIN]);
});

test("two relays failing in one check while a third reaches the endpoint: cleared in that check, never counted", async (t) => {
  const now = { probe: { ok: true } as Probed, status: LOST, up: true, through: { [A]: FAILED, [B]: FAILED } as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C]);
  await settle(10);
  assert.deepEqual(w.through, [A, B, C], "the third asked in the same check");
  assert.deepEqual(w.probes, [0, 0, 0]);
  await w.tick(60);
  assert.deepEqual(w.recovered, []);
});

test("only two relays, both failing: counted, as no other was left to ask", async (t) => {
  const now = { probe: FAILED, status: LOST, up: true };
  const w = watching(t, now, [OURS, B]);
  await settle(10);
  await w.tick(3);
  assert.deepEqual(w.probes, [0, 0, 30_000, 30_000, 60_000, 60_000, 90_000, 90_000]);
  assert.deepEqual(w.recovered, []);
  await w.tick(1);
  assert.deepEqual(w.recovered, [2 * MIN]);
});

test("two relays staying bad while a third reaches the endpoint: asked next, failures cleared, never recovered", async (t) => {
  const now = { probe: { ok: true } as Probed, status: LOST, up: true, through: { [A]: FAILED, [B]: FAILED } as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C, D]);
  await settle(10);
  await w.tick(60);
  assert.deepEqual(w.through.slice(0, 6), [A, B, C, A, B, C], "the two bad, then the third, which clears them");
  assert.ok(!w.through.includes(D));
  assert.deepEqual(w.recovered, []);
});

test("a relay the endpoint is connected to is asked before those it is not", async (t) => {
  const status: Status = [{ url: A, connected: false, access: A }, { url: B, connected: false, access: B }, { url: C, connected: true, access: C }];
  const now = { probe: { ok: true } as Probed, status, up: true, through: { [A]: FAILED, [B]: FAILED } as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C]);
  await settle(10);
  await w.tick(60);
  assert.ok(w.through.length > 0);
  assert.ok(w.through.every((r) => r === C), "only the connected one, which answers");
  assert.deepEqual(w.recovered, []);
});

test("two relays failing across checks, the others letting no probe on: still counted and recovered", async (t) => {
  const now = { probe: OFFLINE, status: LOST, up: true, through: { [A]: FAILED, [D]: FAILED } as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C, D, E]);
  await settle(10);
  await w.tick(3);
  assert.deepEqual(w.recovered, [], "within the first two minutes");
  await w.tick(1);
  assert.deepEqual(w.recovered, [2 * MIN]);
});

test("one relay failing while the next three let no probe on, more left unasked: not counted, the next check asks the one left", async (t) => {
  const now = { probe: OFFLINE, status: LOST, up: true, through: { [A]: FAILED } as Record<string, Probed> };
  const w = watching(t, now, [OURS, B, C, D, E]);
  await settle(10);
  await w.tick(60);
  assert.deepEqual(w.through.slice(0, 4), [A, B, C, D], "four probes a check at most");
  assert.deepEqual(w.through.slice(4, 8), [B, C, D, E], "the one that failed last, the one unasked now asked");
  assert.equal(w.probes.length, 61 * 4);
  assert.deepEqual(w.recovered, []);
});

test("one relay failing while no other answers its ping: counted, as with one relay", async (t) => {
  const now = { probe: FAILED, status: LOST, up: true, pinged: [OURS] };
  const w = watching(t, now, [OURS, B, C]);
  await settle(10);
  await w.tick(3);
  assert.deepEqual(w.probes, [0, 30_000, 60_000, 90_000]);
  assert.deepEqual(w.recovered, []);
  await w.tick(1);
  assert.deepEqual(w.recovered, [2 * MIN]);
});

// ── reached through a relay lately (`recentReachMs`) ──

test("a connection taken through a relay lately: not probed, never recovered; a minute without one, probed and recovered again", async (t) => {
  const reach = { at: null as number | null };
  const now = { probe: FAILED, status: LOST, up: true };
  const w = watching(t, now, [OURS], { reach });
  await settle(10);
  await w.tick(4); // (past its first two minutes)
  // A device reaches it through a relay at every check, though every probe would fail (a slow relay).
  const from = w.probes.length;
  for (let i = 0; i < 20; i++) {
    reach.at = w.at();
    await w.tick(1);
  }
  assert.equal(w.probes.length, from + 0, "not probed while it is reached through a relay");
  // (recovered once already at two minutes, from the four failures before)
  assert.deepEqual(w.recovered, [2 * MIN]);
  // No more connections: the last, 30 s before the last check, a minute before the next.
  await w.tick(1);
  assert.equal(w.probes.length, from + 1, "reached a minute ago: probed");
  await w.tick(20);
  assert.equal(w.recovered.length, 2, "an endpoint really stuck is still recovered");
});

test("a connection taken through a relay clears the probes' failures so far", async (t) => {
  const reach = { at: null as number | null };
  const now = { probe: { ok: true } as Probed, status: CONNECTED, up: true };
  const w = watching(t, now, [OURS], { reach });
  await settle(10);
  await w.tick(5); // (past its first two minutes)
  now.probe = FAILED;
  now.status = LOST;
  await w.tick(2);
  reach.at = w.at();
  await w.tick(1); // (skipped: the two failures forgotten)
  const probed = w.probes.length;
  await w.tick(2);
  assert.equal(w.probes.length, probed + 2);
  assert.deepEqual(w.recovered, [], "two failures after the connection: the two before forgotten");
  await w.tick(1);
  assert.deepEqual(w.recovered, [w.at()], "the third");
});

test("a LAN or direct connection is not a relay's: the watch goes on (FB-38)", async (t) => {
  // (`lastRelayReachAt` is moved only by a connection whose path is a relay's: mesh.ts, rig/main.ts; none here)
  const reach = { at: null as number | null };
  const now = { probe: FAILED, status: LOST, up: true };
  const w = watching(t, now, [OURS], { reach });
  await settle(10);
  await w.tick(4);
  assert.deepEqual(w.recovered, [2 * MIN]);
});

// ── the cooldown kept across processes (`recoverStore`) ──

test("the cooldown outlives the process: the next one keeps it past its first two minutes, then doubles it, and a well probe after it clears it", async (t) => {
  const store = memoryStore();
  const now = { probe: FAILED, status: LOST, up: true };
  const first = watching(t, now, [OURS], { store });
  await settle(10);
  await first.tick(4);
  assert.deepEqual(first.recovered, [2 * MIN]);
  assert.deepEqual(store.saved, [{ lastRecoverAt: 2 * MIN, cooldown: 10 * MIN }], "kept before it is told");
  await first.stop();
  // The front restarted: the next process, half a minute later, failing on.
  const next = watching(t, now, [OURS], { store, start: 2 * MIN + 30_000 });
  await next.ready;
  await settle(10);
  await next.tick(9); // (7 minutes: past its own first two, within the 10 minutes' cooldown)
  assert.deepEqual(next.recovered, [], "within the cooldown kept from the process before");
  await next.tick((12 * MIN - next.at()) / 30_000);
  assert.deepEqual(next.recovered, [12 * MIN], "once it is over");
  assert.deepEqual(store.kept, { lastRecoverAt: 12 * MIN, cooldown: 20 * MIN }, "doubled, and kept");
  // Well again, past the cooldown: nothing kept.
  now.probe = { ok: true };
  await next.tick(20 * MIN / 30_000);
  assert.deepEqual(store.kept, null);
  assert.equal(store.saved.at(-1), null);
});

test("a connection through a relay past the cooldown clears what is kept", async (t) => {
  const store = memoryStore({ lastRecoverAt: 0, cooldown: 20 * MIN });
  const reach = { at: null as number | null };
  const now = { probe: FAILED, status: LOST, up: true };
  const w = watching(t, now, [OURS], { store, reach, start: 5 * MIN });
  await w.ready;
  await settle(10);
  reach.at = w.at();
  await w.tick(1);
  assert.deepEqual(store.kept, { lastRecoverAt: 0, cooldown: 20 * MIN }, "within its cooldown: kept");
  // (reached at every check until its cooldown is over, at 20 minutes)
  while (w.at() < 20 * MIN) {
    reach.at = w.at();
    await w.tick(1);
  }
  assert.equal(store.kept, null, "past its cooldown: cleared");
  assert.deepEqual(store.saved, [null]);
  assert.deepEqual(w.recovered, []);
});

test("a kept cooldown long over, or from the future, is not kept; one out of bounds is held to them", async (t) => {
  const now = { probe: FAILED, status: LOST, up: true };
  // (long over: more than twice the longest cooldown ago)
  const old = watching(t, now, [OURS], { store: memoryStore({ lastRecoverAt: 0, cooldown: 60 * MIN }), start: 121 * MIN });
  await old.ready;
  await settle(10);
  await old.tick(4);
  assert.deepEqual(old.recovered, [121 * MIN + 2 * MIN]);
  await old.stop();
  // (from the future: a clock that went back)
  const ahead = watching(t, now, [OURS], { store: memoryStore({ lastRecoverAt: 10 * MIN, cooldown: 10 * MIN }) });
  await settle(10);
  await ahead.tick(4);
  assert.deepEqual(ahead.recovered, [2 * MIN]);
  await ahead.stop();
  // (a cooldown of a day: held to the longest, an hour)
  const long = watching(t, now, [OURS], { store: memoryStore({ lastRecoverAt: 0, cooldown: 24 * 60 * MIN }), start: MIN });
  await long.ready;
  await settle(10);
  await long.tick((61 * MIN - MIN) / 30_000);
  assert.deepEqual(long.recovered, [60 * MIN]);
});

test("the cooldown's file: written whole, read back, removed; one unreadable is none", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-recover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "run", "relay-probe-recover.json");
  const store = fileRecoverStore(path);
  assert.equal(await store.load(), null, "none yet");
  await store.save({ lastRecoverAt: 123, cooldown: 600_000 });
  assert.deepEqual(await store.load(), { lastRecoverAt: 123, cooldown: 600_000 });
  await store.save(null);
  assert.equal(existsSync(path), false);
  await store.save(null);
  assert.equal(await store.load(), null, "removed twice: still none");
  writeFileSync(path, "{not json");
  assert.equal(await store.load(), null, "broken: none");
  writeFileSync(path, JSON.stringify({ lastRecoverAt: "soon", cooldown: 1 }));
  assert.equal(await store.load(), null, "not numbers: none");
});

// ── concurrent RTT ranking (`RELAY_RANK_MS`): pick the nearest live relay for ping & probe ──

const SLOW_HOME = "https://120.24.233.158/";
const FAST_LOCAL = "https://34.146.162.106/";
const FASTER_NEW = "https://34.146.162.107/";

function ranking(
  t: TestContext,
  opts: {
    relays?: string[];
    latency: Record<string, number>;
    orderDelay?: Record<string, number>;
    down?: Set<string>;
    failFirstN?: { count: number };
    status?: Status;
  },
) {
  const bare = (u: string) => u.replace(/\/+$/, "");
  const relays = opts.relays ?? [SLOW_HOME, FAST_LOCAL];
  const down = opts.down ?? new Set<string>();
  const pingedUrls: string[] = [];
  const probedUrls: string[] = [];
  const publicCalls: boolean[] = [];
  let wallNow = 10_000;
  const savedWallNow = wall.now;
  wall.now = () => wallNow;
  t.after(() => void (wall.now = savedWallNow));

  const endpoint = {
    home: () => relays[0]!,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async (on: boolean) => void publicCalls.push(on),
    keep: () => {},
    relayStatus: () => opts.status ?? relays.map((u) => ({ url: u, connected: false, access: u })),
    probeRelay: async (url: string) => {
      probedUrls.push(bare(url));
      return { ok: true };
    },
  } as unknown as Endpoint;

  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-rank-")),
    state: null,
    relays: () => relays,
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [], off: [] }),
  };

  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const key = bare(String(url).replace(/\/ping$/, ""));
    pingedUrls.push(key);
    if (opts.failFirstN !== undefined && opts.failFirstN.count > 0) {
      opts.failFirstN.count--;
      throw new Error("timeout");
    }
    if (down.has(key)) throw new Error("unreachable");
    const turns = opts.orderDelay?.[key] ?? 0;
    for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
    wallNow += opts.latency[key] ?? 10;
    return new Response("pong");
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));

  const net = new Net();
  net.attach(() => endpoint.home());
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const watch = { onUnhealthy: () => {} };
  const fiber = Effect.runFork(
    keepRelays(endpoint, net, undefined, watch).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)),
  );
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  const tick = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      await clock.adjust(30_000);
      await settle(15);
    }
  };
  return { net, cloud, pingedUrls, probedUrls, publicCalls, down, tick, latency: opts.latency, orderDelay: opts.orderDelay ?? {} };
}

test("concurrent RTT ranking picks the fastest relay over slow lexicographical home, reuses it on steady ticks, and probes it first", async (t) => {
  const slow = SLOW_HOME.replace(/\/+$/, "");
  const fast = FAST_LOCAL.replace(/\/+$/, "");
  const r = ranking(t, {
    latency: { [slow]: 250, [fast]: 15 },
    orderDelay: { [fast]: 0, [slow]: 2 },
  });
  await settle(15);
  assert.equal(r.net.seen()?.ping?.relay, fast, "selects fast local relay despite endpoint.home() being slow");
  assert.equal(r.net.seen()?.ping?.ms, 15);
  assert.deepEqual(r.probedUrls, [fast], "probeRelay probes fastest relay first");

  // Steady-state 30 s tick: only pings preferred fastLocal, never pings slowHome.
  const before = r.pingedUrls.length;
  await r.tick(1);
  const steadyPings = r.pingedUrls.slice(before);
  assert.ok(steadyPings.length > 0 && steadyPings.every((u) => u === fast), `expected only fast pings, got ${steadyPings.join(",")}`);
  assert.equal(r.net.seen()?.ping?.relay, fast);
  assert.deepEqual(r.probedUrls, [fast, fast]);
});

test("preferred relay failure falls back and clears preferred; recovery after RELAY_RANK_MS or new relay triggers re-rank", async (t) => {
  const slow = SLOW_HOME.replace(/\/+$/, "");
  const fast = FAST_LOCAL.replace(/\/+$/, "");
  const faster = FASTER_NEW.replace(/\/+$/, "");
  const r = ranking(t, {
    latency: { [slow]: 250, [fast]: 15, [faster]: 5 },
    orderDelay: { [faster]: 0, [fast]: 1, [slow]: 3 },
  });
  await settle(15);
  assert.equal(r.net.seen()?.ping?.relay, fast);

  // Fast relay goes down: steady tick falls back to slow and clears preferred.
  r.down.add(fast);
  await r.tick(1);
  assert.equal(r.net.seen()?.ping?.relay, slow, "falls back to slow relay when fast is down");

  // Next tick re-ranks while fast is still down -> slow becomes preferred.
  await r.tick(1);
  assert.equal(r.net.seen()?.ping?.relay, slow);

  // Fast relay recovers, but before RELAY_RANK_MS steady ticks stay on slow.
  r.down.delete(fast);
  const beforeSteady = r.pingedUrls.length;
  await r.tick(1);
  assert.ok(r.pingedUrls.slice(beforeSteady).every((u) => u === slow), "stays on preferred until RELAY_RANK_MS");
  assert.equal(r.net.seen()?.ping?.relay, slow);

  // After RELAY_RANK_MS: re-ranks and switches back to fast.
  await r.tick(RELAY_RANK_MS / 30_000 - 1);
  assert.equal(r.net.seen()?.ping?.relay, fast, "re-ranks after RELAY_RANK_MS and switches back to faster relay");

  // Adding a new even faster relay triggers immediate re-rank on the next tick.
  const ways = waysOf(r.cloud as never);
  addRelay(ways, "w", FASTER_NEW, null);
  await settle(15);
  await r.tick(1);
  assert.equal(r.net.seen()?.ping?.relay, faster, "new relay in list triggers re-rank");
});

test("concurrent 5s rank failure falls back to sequential 10s check and preserves public relay semantics", async (t) => {
  const slow = SLOW_HOME.replace(/\/+$/, "");
  const fast = FAST_LOCAL.replace(/\/+$/, "");
  // First 2 fetches (the concurrent rank pass, 1 per relay) fail/timeout; sequential fallback succeeds on slow (home).
  const r = ranking(t, {
    latency: { [slow]: 120, [fast]: 20 },
    orderDelay: { [fast]: 0, [slow]: 1 },
    failFirstN: { count: 2 },
  });
  await settle(15);
  assert.deepEqual(r.publicCalls, [false], "fallback sequential check finds relay up, public relays stay off");
  assert.equal(r.net.seen()?.ping?.relay, slow, "fallback sequential check measures home relay");

  // All relays completely down: both concurrent rank and sequential fallback fail -> public relays turned on.
  r.down.add(slow);
  r.down.add(fast);
  await r.tick(1);
  assert.deepEqual(r.publicCalls, [false, true], "all relays unreachable turns on public relays");

  // Relays recover -> concurrent rank picks fast and turns public relays off again.
  r.down.delete(slow);
  r.down.delete(fast);
  await r.tick(1);
  assert.deepEqual(r.publicCalls, [false, true, false]);
  assert.equal(r.net.seen()?.ping?.relay, fast);
});

test("keepRelays syncs relay_entries on startup and updates when active relays change", async (t) => {
  const ENTRY = "https://relay-cn.still.example";
  const seenEntries: { entry: string; relay: string }[][] = [];
  const endpoint = {
    home: () => OURS,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async () => {},
    keep: () => {},
    setRelayEntries: async (entries: { entry: string; relay: string }[]) => {
      seenEntries.push(entries);
    },
  } as unknown as Endpoint;
  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-entries-")),
    state: null,
    relays: () => [OURS],
    relayEntries: (active: readonly string[]) => {
      const bare = (u: string) => u.replace(/\/+$/, "");
      const hasOurs = active.some((u) => bare(u) === bare(OURS));
      return hasOurs ? [{ entry: ENTRY, relay: bare(OURS) }] : [];
    },
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [THEIRS], off: [] }),
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = (async () => new Response("pong")) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const fiber = Effect.runFork(keepRelays(endpoint).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  await settle(10);
  assert.deepEqual(seenEntries, [[{ entry: ENTRY, relay: OURS.replace(/\/+$/, "") }]]);

  // Turning off still.fail's relays removes OURS from active relays -> entries cleared.
  const ways = waysOf(cloud as never);
  setWay(ways, "w", "ours", false);
  await settle(10);
  assert.deepEqual(seenEntries, [[{ entry: ENTRY, relay: OURS.replace(/\/+$/, "") }], []]);

  // Turning still.fail's relays back on -> entries restored.
  setWay(ways, "w", "ours", true);
  await settle(10);
  assert.deepEqual(seenEntries, [[{ entry: ENTRY, relay: OURS.replace(/\/+$/, "") }], [], [{ entry: ENTRY, relay: OURS.replace(/\/+$/, "") }]]);
});

test("a connected relay is probed even when its HTTP ping fails, clearing another degraded relay without recovery", async (t) => {
  const status: Status = [
    { url: A, connected: false, access: A },
    { url: B, connected: true, access: "https://entry-b.still.example/" },
  ];
  const now = {
    probe: { ok: true } as Probed,
    status,
    up: true,
    pinged: [OURS],
    through: { [A]: FAILED, [B]: { ok: true } } as Record<string, Probed>,
  };
  const w = watching(t, now, [OURS, B]);
  await settle(10);
  await w.tick(8);
  assert.ok(w.through.length > 0 && w.through.includes(B), "connected relay B was probed despite failing HTTP /ping");
  assert.deepEqual(w.recovered, [], "healthy connected relay clears failures and never restarts front");
});

test("relay_entries let pingOnce corroborate a relay whose raw URL hangs, aborting the hanging request", async (t) => {
  const ENTRY_B = "https://entry-b.still.example";
  const recovered: number[] = [];
  const through: string[] = [];
  let rawAborted = false;
  const bare = (u: string) => u.replace(/\/+$/, "");
  const endpoint = {
    home: () => OURS,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async () => {},
    keep: () => {},
    setRelayEntries: async () => {},
    relayStatus: () => LOST,
    probeRelay: async (url: string) => {
      const b = bare(url);
      through.push(b);
      return b === B ? { ok: true } : FAILED;
    },
  } as unknown as Endpoint;
  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-entry-probe-")),
    state: null,
    relays: () => [OURS, B],
    relayEntries: () => [{ entry: ENTRY_B, relay: B }],
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [], off: [] }),
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    const s = String(url);
    if (s.startsWith(`${B}/ping`)) {
      return new Promise<Response>((_, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          rawAborted = true;
          reject(new Error("aborted"));
          return;
        }
        sig?.addEventListener("abort", () => {
          rawAborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    }
    if (s.startsWith(`${A}/ping`) || s.startsWith(`${ENTRY_B}/ping`)) return Promise.resolve(new Response("pong"));
    return Promise.reject(new Error("unreachable"));
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const watch = { onUnhealthy: () => void recovered.push(1) };
  const fiber = Effect.runFork(keepRelays(endpoint, undefined, undefined, watch).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  await settle(10);
  for (let i = 0; i < 6; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  assert.equal(rawAborted, true, "hanging raw-IP ping was aborted as soon as forwarding entry answered");
  assert.ok(through.includes(A) && through.includes(B), `expected both A and B probed, got ${JSON.stringify(through)}`);
  assert.deepEqual(recovered, [], "corroborating through B via relay_entries prevents false recovery");
});

test("sequential fallback keeps earlier connected relay in probe pool even when its HTTP ping fails", async (t) => {
  const status: Status = [
    { url: B, connected: true, access: "https://entry-b.still.example/" },
    { url: A, connected: false, access: A },
  ];
  const now = {
    probe: { ok: true } as Probed,
    status,
    up: true,
    pinged: [OURS],
    through: { [A]: FAILED, [B]: { ok: true } } as Record<string, Probed>,
  };
  // B comes BEFORE OURS: sequential fallback tries B first (HTTP ping fails), finds OURS with rest=[],
  // yet probeTick must retain connected B in its pool so B clears A's failure and prevents false recovery.
  const w = watching(t, now, [B, OURS]);
  await settle(10);
  await w.tick(8);
  assert.ok(w.through.length > 0 && w.through.includes(B), `expected connected relay B to be probed, got ${JSON.stringify(w.through)}`);
  assert.deepEqual(w.recovered, [], "connected relay B skipped during sequential HTTP fallback still prevents false recovery");
});

test("concurrent RTT ranking uses relay_entries over real HTTP fetch without aborting the winning response body", async (t) => {
  let hangSocketClosed = false;
  let entryHits = 0;
  let hangArrivedResolve!: () => void;
  const hangArrived = new Promise<void>((resolve) => {
    hangArrivedResolve = resolve;
  });
  let hangClosedResolve!: () => void;
  const hangClosed = new Promise<void>((resolve) => {
    hangClosedResolve = resolve;
  });
  let rankedDoneResolve!: () => void;
  const rankedDone = new Promise<void>((resolve) => {
    rankedDoneResolve = resolve;
  });
  const pendingRes: ServerResponse[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/hang/ping") {
      pendingRes.push(res);
      res.on("close", () => {
        if (!res.writableEnded) {
          hangSocketClosed = true;
          hangClosedResolve();
        }
      });
      hangArrivedResolve();
      return;
    }
    if (req.url === "/entry/ping") {
      entryHits++;
      void hangArrived.then(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("pong");
      });
      return;
    }
    res.writeHead(503);
    res.end("down");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    hangArrivedResolve();
    for (const r of pendingRes) r.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;
  const downRelay = `${base}/down`;
  const rawRelay = `${base}/hang`;
  const entryRelay = `${base}/entry`;

  // Use real undici fetch saved at module load (earlier multi-watch tests may leave a stub on globalThis.fetch).
  const prevFetch = globalThis.fetch;
  globalThis.fetch = REAL_FETCH;
  t.after(() => void (globalThis.fetch = prevFetch));

  const publicCalls: boolean[] = [];
  const net = new Net();
  const endpoint = {
    home: () => downRelay,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async (on: boolean) => {
      publicCalls.push(on);
      rankedDoneResolve();
    },
    keep: () => {},
    setRelayEntries: async () => {},
  } as unknown as Endpoint;
  net.attach(() => endpoint.home());
  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-entry-rank-")),
    state: null,
    relays: () => [downRelay, rawRelay],
    relayEntries: () => [{ entry: entryRelay, relay: rawRelay }],
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [], off: [] }),
  };
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const fiber = Effect.runFork(keepRelays(endpoint, net).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  await Promise.all([rankedDone, hangClosed]);
  assert.equal(hangSocketClosed, true, "server observed losing hanging request aborted before response ended");
  assert.deepEqual(publicCalls, [false], "relay reachable through its forwarding entry keeps public relays off");
  assert.equal(net.seen()?.ping?.relay, rawRelay, "RTT ranking reports canonical relay URL after reading real response body");
  assert.equal(typeof net.seen()?.ping?.ms, "number", "RTT measurement completed after reading real response body");
  assert.equal(entryHits, 2, "entry served both initial probe and follow-up RTT ping");
});

test("connected relays skip 30s HTTP /ping polling when net is absent while keeping publicRelays(false) and probeTick", async (t) => {
  let fetches = 0;
  const publicCalls: boolean[] = [];
  const probed: string[] = [];
  const endpoint = {
    home: () => OURS,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async (on: boolean) => void publicCalls.push(on),
    keep: () => {},
    relayStatus: () => [{ url: OURS, connected: true, access: OURS }],
    probeRelay: async (url: string) => {
      probed.push(url);
      return { ok: true };
    },
  } as unknown as Endpoint;
  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-conn-skip-")),
    state: null,
    relays: () => [OURS, B],
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [], off: [] }),
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetches++;
    return new Response("pong");
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const fiber = Effect.runFork(
    keepRelays(endpoint, undefined, undefined, { onUnhealthy: () => {} }).pipe(
      Effect.provideService(ControlPlane, plane),
      Effect.provideService(Clock.Clock, clock.clock),
    ),
  );
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  await settle(10);
  for (let i = 0; i < 8; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  assert.equal(fetches, 0, "zero HTTP /ping requests while relayStatus reports connected relays and net is undefined");
  assert.deepEqual(publicCalls, [false], "public relays still turned off once");
  assert.equal(probed.length, 2, "probeTick still runs every fourth healthy check");
});

test("connected fast preferred relay skips intermediate 30s pings and RELAY_RANK_MS full scans, refreshes only winning URL every RELAY_PING_MS, and re-ranks on disconnect", async (t) => {
  const ENTRY_FAST = "https://fast-entry.still.example";
  const slow = SLOW_HOME.replace(/\/+$/, "");
  const fast = FAST_LOCAL.replace(/\/+$/, "");
  const pingedUrls: string[] = [];
  let wallNow = 10_000;
  const savedWallNow = wall.now;
  wall.now = () => wallNow;
  t.after(() => void (wall.now = savedWallNow));

  const status: Status = [
    { url: SLOW_HOME, connected: true, access: SLOW_HOME },
    { url: FAST_LOCAL, connected: true, access: ENTRY_FAST },
  ];
  const endpoint = {
    home: () => SLOW_HOME,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async () => {},
    keep: () => {},
    setRelayEntries: async () => {},
    relayStatus: () => status,
  } as unknown as Endpoint;
  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-conn-rank-")),
    state: null,
    relays: () => [SLOW_HOME, FAST_LOCAL],
    relayEntries: () => [{ entry: ENTRY_FAST, relay: FAST_LOCAL }],
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [], off: [] }),
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const key = String(url).replace(/\/ping$/, "").replace(/\/+$/, "");
    pingedUrls.push(key);
    if (key === fast) throw new Error("raw IP blocked");
    if (key === ENTRY_FAST) {
      wallNow += 15;
      return new Response("pong");
    }
    wallNow += 250;
    return new Response("pong");
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));

  const net = new Net();
  net.attach(() => endpoint.home());
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const fiber = Effect.runFork(keepRelays(endpoint, net).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  // Startup tick ranks all relays once and selects FAST_LOCAL via ENTRY_FAST (15ms <= 80ms).
  await settle(15);
  assert.equal(net.seen()?.ping?.relay, fast);
  assert.equal(net.seen()?.ping?.ms, 15);

  // Intermediate 30s ticks before RELAY_PING_MS: zero HTTP /ping fetches.
  const afterStart = pingedUrls.length;
  const steadyTicks = RELAY_PING_MS / 30_000 - 1;
  for (let i = 0; i < steadyTicks; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  assert.equal(pingedUrls.length, afterStart, "no HTTP /ping fetches between RELAY_PING_MS refreshes");

  // At RELAY_PING_MS: refreshes ONLY the sticky winning URL (ENTRY_FAST), never raw fast IP or slow relay.
  await clock.adjust(30_000);
  await settle(15);
  const refreshPings = pingedUrls.slice(afterStart);
  assert.deepEqual(refreshPings, [ENTRY_FAST, ENTRY_FAST], "sticky winning URL probed alone for RTT refresh");

  // Advance past RELAY_RANK_MS while fast stays connected and fast (15ms <= 80ms): still zero pings to slow relay.
  const beforeLong = pingedUrls.length;
  for (let i = 0; i < RELAY_RANK_MS / 30_000; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  const longPings = pingedUrls.slice(beforeLong);
  assert.ok(longPings.length > 0 && longPings.every((u) => u === ENTRY_FAST), `connected fast preferred relay must never scan slow relays, got ${longPings.join(",")}`);

  // Preferred fast relay disconnects in relayStatus -> immediately re-ranks on next tick and touches slow relay.
  status[1]!.connected = false;
  const beforeDrop = pingedUrls.length;
  await clock.adjust(30_000);
  await settle(15);
  assert.ok(pingedUrls.slice(beforeDrop).includes(slow), "disconnecting preferred relay triggers immediate re-rank");
});

test("connected relays keep publicRelays off when HTTP /ping fails, and a slow connected preferred relay re-ranks after RELAY_RANK_MS", async (t) => {
  const slow = SLOW_HOME.replace(/\/+$/, "");
  const fast = FAST_LOCAL.replace(/\/+$/, "");
  const publicCalls: boolean[] = [];
  let wallNow = 10_000;
  const savedWallNow = wall.now;
  wall.now = () => wallNow;
  t.after(() => void (wall.now = savedWallNow));

  const down = new Set<string>([fast]);
  const status: Status = [
    { url: SLOW_HOME, connected: true, access: SLOW_HOME },
    { url: FAST_LOCAL, connected: true, access: FAST_LOCAL },
  ];
  const endpoint = {
    home: () => SLOW_HOME,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async (on: boolean) => void publicCalls.push(on),
    keep: () => {},
    relayStatus: () => status,
  } as unknown as Endpoint;
  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-conn-slow-")),
    state: null,
    relays: () => [SLOW_HOME, FAST_LOCAL],
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [], off: [] }),
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const key = String(url).replace(/\/ping$/, "").replace(/\/+$/, "");
    if (down.has(key)) throw new Error("unreachable");
    wallNow += key === fast ? 15 : 250;
    return new Response("pong");
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));

  const net = new Net();
  net.attach(() => endpoint.home());
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const fiber = Effect.runFork(keepRelays(endpoint, net).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  // Startup: fast is down -> selects slow (250ms > 80ms).
  await settle(15);
  assert.equal(net.seen()?.ping?.relay, slow);
  assert.deepEqual(publicCalls, [false]);

  // Even if all HTTP /ping fails on a refresh tick, connected relays keep publicRelays(false).
  down.add(slow);
  for (let i = 0; i < RELAY_PING_MS / 30_000; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  assert.deepEqual(publicCalls, [false], "live relayStatus prevents false publicRelays(true) when HTTP /ping fails");

  // Both HTTP /ping recover; because preferred was slow (250ms > 80ms), reaching RELAY_RANK_MS re-ranks and switches to fast!
  down.clear();
  for (let i = 0; i < RELAY_RANK_MS / 30_000; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  assert.equal(net.seen()?.ping?.relay, fast, "slow connected preferred relay re-ranks after RELAY_RANK_MS");
});

test("preferred relay absent from relayStatus (dynamically inserted) and /ping-blocked connected relays do not re-rank every 30s", async (t) => {
  const slow = SLOW_HOME.replace(/\/+$/, "");
  const fast = FAST_LOCAL.replace(/\/+$/, "");
  const pingedUrls: string[] = [];
  let wallNow = 10_000;
  const savedWallNow = wall.now;
  wall.now = () => wallNow;
  t.after(() => void (wall.now = savedWallNow));

  let blockAll = false;
  // FAST_LOCAL is dynamically inserted (absent from home_relay_status), while SLOW_HOME is connected.
  const status: Status = [{ url: SLOW_HOME, connected: true, access: SLOW_HOME }];
  const endpoint = {
    home: () => SLOW_HOME,
    insertRelay: async () => {},
    removeRelay: async () => {},
    publicRelays: async () => {},
    keep: () => {},
    relayStatus: () => status,
  } as unknown as Endpoint;
  const cloud = {
    data: mkdtempSync(join(tmpdir(), "keep-relays-absent-pref-")),
    state: null,
    relays: () => [SLOW_HOME, FAST_LOCAL],
    memberships: () => [{ workspace: "w" }],
    waysSaid: () => ({ relays: [], off: [] }),
  };
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const key = String(url).replace(/\/ping$/, "").replace(/\/+$/, "");
    pingedUrls.push(key);
    if (blockAll) throw new Error("blocked");
    wallNow += key === fast ? 15 : 250;
    return new Response("pong");
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = fetched));

  const net = new Net();
  net.attach(() => endpoint.home());
  const clock = testClock();
  const plane = { state: cloud, changes: Stream.never } as never;
  const fiber = Effect.runFork(keepRelays(endpoint, net).pipe(Effect.provideService(ControlPlane, plane), Effect.provideService(Clock.Clock, clock.clock)));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));

  // Startup ranks and picks FAST_LOCAL (15ms), which is absent from relayStatus().
  await settle(15);
  assert.equal(net.seen()?.ping?.relay, fast);
  const afterStart = pingedUrls.length;

  // Next 5 ticks (< RELAY_PING_MS): zero fetches (must NOT treat missing status row as disconnected).
  for (let i = 0; i < 5; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  assert.equal(pingedUrls.length, afterStart, "preferred relay absent from relayStatus must not trigger 30s re-rank");

  // Block all HTTP /ping and advance to a refresh tick -> preferred clears, connected fallback sets backoff.
  blockAll = true;
  for (let i = 0; i < RELAY_PING_MS / 30_000; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  const afterBlocked = pingedUrls.length;
  // Next 5 ticks while /ping stays blocked and SLOW_HOME is still connected: zero fetches (backed off to RELAY_PING_MS).
  for (let i = 0; i < 5; i++) {
    await clock.adjust(30_000);
    await settle(10);
  }
  assert.equal(pingedUrls.length, afterBlocked, "connected relays with blocked HTTP /ping must back off to RELAY_PING_MS");
});
