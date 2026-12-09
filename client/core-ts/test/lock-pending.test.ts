// An entry of a workspace's lock that no station took and none refused by the call's wait is pending: the call
// answers at once saying so, the chain held is without it, the cloud's taking it counts for nothing, and it is brought
// to the stations as one is next read (views/lock.ts `deliver`): taken; signed again after the head where that moved
// and still says what was meant; failed, said so, where it does not. 2026-11-12: with the workspace's one station
// asleep and the cloud up, 移除设备 answered as done though no station would act on it; with both silent, never.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { CLOUD_WRITE_MS } from "../src/core/execute.ts";
import { CoreError } from "../src/error.ts";
import { type Entry, type Head, Signer, entryHash, next } from "../src/lock.ts";
import { PENDING_MOST } from "../src/lock-pending.ts";
import { jsonResponse } from "../src/testing.ts";
import { ASKED_MS, fold, held, pendingHeld, pendingRowOf, read } from "../src/views/lock.ts";
import { call } from "./helpers.ts";
import { ME, PHONE, genesis, grant, rig } from "./lock-rig.ts";
import { stationLater } from "./station-fixture.ts";

/// The lock's one station.
const A = "aa".repeat(32);
/// Its second, where `setUp` is asked for two.
const B = "bb".repeat(32);
/// Web pages of the owner's, on the lock.
const WEBS = Array.from({ length: PENDING_MOST + 1 }, (_, i) => (0xe0 + i).toString(16).repeat(32));
const SLACK_MS = 200;

/// A station of the lock as station/src/mesh/serve.ts answers it: `silent`, asked, it never answers; `lateUntil`, till
/// then what it is asked is held, and answered then; `refuse`, what is brought not on its head is refused (409);
/// `rules`, what is brought is refused in these words (409), as the lock's rules refuse it there; `readsSilent`, what it
/// is asked to read never answered, what it is brought taken; `onTake`, told each entry it takes; `offFirst`, a
/// `disable` brought is one it took first another way (the cloud's push): it keeps no lock and refuses it brought again.
function station(first: Entry, now: () => number) {
  const chain: Entry[] = [first];
  const say = { silent: false, lateUntil: 0, rules: null as string | null, readsSilent: false, onTake: null as ((e: Entry) => void) | null, offFirst: false, off: false };
  const head = (): Head => ({ seq: chain.length - 1, hash: entryHash(chain.at(-1)!), genesis: entryHash(chain[0]!) });
  const answer = (method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    if (say.silent) return Effect.never;
    if (now() < say.lateUntil) return Effect.andThen(Effect.sleep(say.lateUntil - now()), Effect.suspend(() => answer(method, path, body)));
    const serves = { takes: ["person"], serves: ["person", "devices", "told"] };
    if (say.readsSilent && method === "GET") return Effect.never;
    if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after=")) && say.off) return Effect.succeed({ head: null, ...serves });
    if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
      const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
      return Effect.succeed({ head: head(), entries: chain.filter((e) => e.seq > after), ...serves });
    }
    if (method === "POST" && path === "/lock") {
      if (say.rules !== null) return Effect.fail(new CoreError("lock_refused", say.rules, 409));
      const es = (body as { entries: Entry[] }).entries;
      const last = es.at(-1)!;
      if (say.off || (say.offFirst && last.kind === "disable")) {
        say.off = true;
        return Effect.fail(new CoreError("lock_refused", "this lock was turned off by its owner here; it is not taken again", 409));
      }
      if (last.seq < chain.length) return entryHash(chain[last.seq]!) === entryHash(last) ? Effect.succeed({ taken: 0, head: head() }) : Effect.fail(new CoreError("lock_refused", "another entry is at its place", 409));
      for (const e of es) {
        if (e.seq !== chain.length || e.prev !== entryHash(chain.at(-1)!)) continue;
        chain.push(e);
        say.onTake?.(e);
      }
      // (a lock turned off is let go of: the station keeps none after it, and says only that it took it)
      if (chain.at(-1) === last && last.kind === "disable") return Effect.succeed({ taken: 1, head: null });
      return chain.at(-1) === last ? Effect.succeed({ taken: 1, head: head() }) : Effect.fail(new CoreError("lock_refused", "not on its head", 409));
    }
    if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
    if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
    if (method === "POST" && path === "/lock/person") return Effect.succeed({ taken: 1 });
    return Effect.fail(new CoreError("http_404", "no route", 404));
  };
  return { chain, say, answer };
}

/// A locked workspace `ws` (s1 the owner, this device its app; s2 a member with a phone; web pages of s1's), its one
/// station A serving it (`two`: and B, `st2`), the lock read and held; the cloud answering, or (`cloud: "never"`) never.
async function setUp(cloud: "answers" | "never" = "answers", two = false) {
  const g = grant();
  const more = [{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }, ...WEBS.map((id, i) => ({ id, sub: "s1", kind: "web", label: `web ${i}`, exp: 2_000_000_000 }))];
  const r = await rig((signer) => ({ ws: genesis("ws", signer, true, [{ key: A, name: "mini" }, ...(two ? [{ key: B, name: "mini 2" }] : [])], g.keys, ME, more) }), undefined, two ? [A, B] : A);
  const inner = r.core.inner;
  const st = station(r.cloud.chains.get("ws")![0]!, () => r.host.nowMs());
  const st2 = station(r.cloud.chains.get("ws")![0]!, () => r.host.nowMs());
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id === A && path.startsWith("/lock")) return st.answer(method, path, body);
    if (two && ws === "ws" && id === B && path.startsWith("/lock")) return st2.answer(method, path, body);
    return (original as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>) => {
    let finished = false;
    let failed: unknown;
    let out: X | undefined;
    inner.runner.fork(Effect.match(e, { onSuccess: (x) => { out = x; finished = true; }, onFailure: (f) => { failed = f; finished = true; } }));
    for (let i = 0; i < 3000 && !finished; i++) await r.host.time.pass(10);
    assert.ok(finished, "no answer");
    if (failed !== undefined) throw failed;
    return out as X;
  };
  // (its own lock's key made first, as answer-timing.test.ts's: nothing of this device's to say in the lock then)
  await run(inner.adb.personal().makeKey());
  await run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.seq, 0);
  if (cloud === "never") stationLater(r.host, () => new Promise(() => {}));
  /// A call as the app makes it: its answer and how long it took.
  const timed = async (name: string, params: Record<string, unknown>) => {
    const ui = r.core.connect();
    const id = 9000 + Math.floor(Math.random() * 1000);
    call(r.core, ui, id, name, { account: "s1", workspace: "ws", ...params });
    const t0 = r.host.nowMs();
    let answer: Record<string, any> | undefined;
    for (let i = 0; i < 3000 && answer === undefined; i++) {
      await r.host.time.pass(10);
      for (const [, m] of r.host.takeEmitted()) {
        const msg = m as Record<string, any>;
        if (msg.id === id && ("ok" in msg || "error" in msg)) answer = msg;
      }
    }
    assert.ok(answer !== undefined, `${name}: no answer`);
    return { ms: r.host.nowMs() - t0, ok: answer.ok, error: answer.error };
  };
  /// The station told this device again (its link opened, its `lock` event): the lock read of it.
  const told = () => run(read(inner, "ws"));
  const removed = (id: string) => held(inner, "ws")!.entries.some((e) => e.kind === "device.remove" && (e.body as { id: string }).id === id);
  return { r, inner, st, st2, run, timed, told, removed };
}
type Setup = Awaited<ReturnType<typeof setUp>>;

/// The cloud from now on answering the workspace's view with `left` its stations, and taking a station's removal (as
/// it does once a person takes one out).
function stationsLeft(s: Setup, left: { id: string; name: string }[]) {
  stationLater(s.r.host, (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "DELETE" && /^\/v1\/workspaces\/ws\/stations\/[^/]+$/.test(path)) return Promise.resolve(jsonResponse(200, { ok: true }));
    if (req.method === "GET" && path === "/v1/workspaces/ws") return Promise.resolve(jsonResponse(200, { id: "ws", name: "W", role: "owner", lock: s.r.cloud.head("ws"), lock_requests: 0, stations: left.map((x) => ({ ...x, online: true, last_seen: null })) }));
    return undefined;
  });
}

/// An entry committed at Cloud and station meanwhile, after the head.
async function theirs(s: Awaited<ReturnType<typeof setUp>>, kind: string, body: unknown): Promise<Entry> {
  const signer = (await Effect.runPromise(Signer.load(s.r.host)))!;
  const h = s.st.chain.at(-1)!;
  const e = signer.sign(next("ws", { seq: h.seq, hash: entryHash(h), genesis: entryHash(s.st.chain[0]!) }, 2000, kind, body));
  s.st.chain.push(e);
  s.r.cloud.chains.set("ws", [...s.r.cloud.chains.get("ws")!, e]);
  return e;
}

/// Seeds a legacy pre-Wave-2 waiting `lockPending` row on disk so `deliver()` drain behavior is verified.
async function seedLegacyPending(s: Setup, kind: string, body: unknown, act: string | null = "removeDevice", name = "Pixel 8") {
  const signer = (await Effect.runPromise(Signer.load(s.r.host)))!;
  const cur = held(s.inner, "ws")!;
  const prev = pendingHeld(s.inner, "ws").at(-1)?.entry ?? cur.entries.at(-1)!;
  const entry = signer.sign(next("ws", { seq: prev.seq, hash: entryHash(prev), genesis: entryHash(cur.entries[0]!) }, s.r.host.nowMs() / 1000, kind, body));
  const row = { id: entryHash(entry), entry, act, name, at: s.r.host.nowMs(), state: "waiting" as const };
  s.inner.data.put("lockPending", "ws", { items: [...pendingHeld(s.inner, "ws"), row] });
  return row;
}

test("no station answering and cloud online: commits via cloud CAS within ASKED_MS, held immediately, zero pending, station converges on reconnect", async () => {
  const s = await setUp();
  s.st.say.silent = true;
  const a = await s.timed("lock.removeDevice", { device: PHONE });
  assert.ok(a.ms <= ASKED_MS + SLACK_MS, `answered after ${a.ms} ms`);
  assert.equal(a.error, undefined);
  assert.equal(a.ok.pending, undefined, "no offline pending created");
  assert.equal(held(s.inner, "ws")!.head!.seq, 1, "held immediately upon cloud CAS commit");
  assert.equal(s.r.cloud.posted.filter((p) => p.kind === "device.remove").length, 1, "committed to cloud CAS");
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.ok(s.removed(PHONE));
  // Station back and read: converged via carry.
  s.st.say.silent = false;
  await s.told();
  await s.r.host.time.pass(500);
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(s.st.chain.at(-1)!.kind, "device.remove");
});

test("a station answering late (10 s) while cloud is online: committed via cloud CAS immediately, station receives fast-path update when it answers", async () => {
  const s = await setUp();
  s.st.say.lateUntil = s.r.host.nowMs() + 10_000;
  const a = await s.timed("lock.removeDevice", { device: PHONE });
  assert.ok(a.ms <= ASKED_MS + SLACK_MS, `answered after ${a.ms} ms`);
  assert.equal(a.ok.pending, undefined);
  assert.ok(s.removed(PHONE));
  await s.r.host.time.pass(8_000);
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(s.st.chain.at(-1)!.kind, "device.remove");
});

test("the cloud down and the station up: lock mutations fail closed at CLOUD_WRITE_MS with zero pending", async () => {
  const s = await setUp("never");
  const a = await s.timed("lock.removeDevice", { device: PHONE });
  assert.equal(a.error?.code, "cloud_silent", JSON.stringify(a));
  assert.ok(a.ms <= CLOUD_WRITE_MS + SLACK_MS, `failed closed after ${a.ms} ms`);
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(s.st.chain.length, 1, "station did not receive uncoordinated entry");
  assert.ok(!s.removed(PHONE));
});

test("legacy pre-CAS pending drain: head moved with unrelated entry -> re-signed and committed via cloud CAS", async () => {
  const s = await setUp();
  await seedLegacyPending(s, "device.remove", { id: PHONE });
  await theirs(s, "member", { sub: "s2", email: "b@x.com", role: "admin" });
  await s.told();
  await s.r.host.time.pass(500);
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(s.st.chain.length, 3);
  assert.equal(s.st.chain[2]!.kind, "device.remove");
  assert.equal(s.st.chain[2]!.prev, entryHash(s.st.chain[1]!));
  assert.ok(s.removed(PHONE));
});

test("legacy pre-CAS pending drain: head moved with the same said -> done, dropped, nothing signed again", async () => {
  const s = await setUp();
  await seedLegacyPending(s, "device.remove", { id: PHONE });
  await theirs(s, "device.remove", { id: PHONE });
  await s.told();
  await s.r.host.time.pass(500);
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(s.st.chain.length, 2);
});

test("legacy pre-CAS pending drain: head moved about the same device otherwise -> failed, said so, nothing signed again", async () => {
  const s = await setUp();
  await seedLegacyPending(s, "device.remove", { id: PHONE });
  await theirs(s, "device", { id: PHONE, sub: "s2", kind: "app", label: "Pixel 8 Pro" });
  await s.told();
  await s.r.host.time.pass(500);
  assert.deepEqual(pendingHeld(s.inner, "ws").map((x) => x.state), ["failed"]);
  assert.match(pendingRowOf(s.inner, "ws", pendingHeld(s.inner, "ws")[0]!).text, /^移除设备 .+：没有生效。「.+」在这之后又被改过，请查看现在的状态，仍然需要的话再操作一次$/);
  assert.equal(s.st.chain.length, 2);
  assert.ok(!s.removed(PHONE));
});

test("legacy pre-CAS pending drain: refused by cloud rules -> failed, said so, refusal words kept apart", async () => {
  const s = await setUp();
  await seedLegacyPending(s, "device.remove", { id: PHONE });
  stationLater(s.r.host, (req) =>
    req.method === "POST" && new URL(req.url).pathname === "/v1/workspaces/ws/lock"
      ? Promise.resolve(jsonResponse(409, { error: "lock_refused", message: "this device may not take that one out" }))
      : undefined,
  );
  await s.told();
  await s.r.host.time.pass(500);
  const row = pendingRowOf(s.inner, "ws", pendingHeld(s.inner, "ws")[0]!);
  assert.deepEqual([row.state, row.why], ["failed", "lock_refused"]);
  assert.match(row.text, /^移除设备 .+：没有生效。请查看现在的状态，仍然需要的话再操作一次$/);
});

test("legacy pre-CAS pending drain: lock turned off meanwhile -> failed, said no longer needed", async () => {
  const s = await setUp();
  await seedLegacyPending(s, "device.remove", { id: PHONE });
  await theirs(s, "disable", {});
  await s.told();
  await s.r.host.time.pass(500);
  const row = pendingRowOf(s.inner, "ws", pendingHeld(s.inner, "ws")[0]!);
  assert.equal(row.state, "failed");
  assert.match(row.text, /^移除设备 .+：没有生效。安全模式已经关闭，这项改动不再需要$/);
});

test("legacy pre-CAS pending dedup: repeating an existing legacy waiting row returns that row without signing twice", async () => {
  const s = await setUp();
  s.st.say.silent = true;
  const row = await seedLegacyPending(s, "device.remove", { id: PHONE });
  const b = await s.timed("lock.removeDevice", { device: PHONE });
  assert.equal(b.ok.pending.id, row.id);
  assert.equal(pendingHeld(s.inner, "ws").length, 1);
});

test("multiple removals while station is silent commit linearly via cloud CAS without hitting any pending cap, and station converges on reconnect", async () => {
  const s = await setUp();
  s.st.say.silent = true;
  for (let i = 0; i < PENDING_MOST + 1; i++) {
    const res = await s.timed("lock.removeDevice", { device: WEBS[i] });
    assert.equal(res.error, undefined, JSON.stringify(res.error));
    assert.equal(res.ok?.pending, undefined);
  }
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(held(s.inner, "ws")!.entries.length, PENDING_MOST + 2);
  s.st.say.silent = false;
  await s.told();
  await s.r.host.time.pass(2_000);
  assert.equal(s.st.chain.length, PENDING_MOST + 2);
});

test("the roster's writes with the cloud never answering: each ends at CLOUD_WRITE_MS saying nothing was saved, zero pending", async () => {
  const said = "still.fail 服务器没有回应，这项改动没有保存。请检查网络后再试一次";
  for (const [name, params] of [
    ["workspace.setRole", { member: "s2", role: "admin" }],
    ["workspace.removeMember", { member: "s2" }],
    ["workspace.removeStation", { station: A }],
    ["workspace.addMembers", { role: "admin", emails: ["d@x.com"] }],
    ["workspace.enroll", { name: "mini" }],
  ] as const) {
    for (const silent of [false, true]) {
      const s = await setUp("never");
      s.st.say.silent = silent;
      const a = await s.timed(name, params);
      const what = `${name}, the station ${silent ? "silent" : "up"}`;
      assert.equal(a.error?.code, "cloud_silent", `${what}: ${JSON.stringify(a)}`);
      assert.equal(a.error?.message, said, what);
      assert.ok(a.ms <= (silent ? ASKED_MS : 0) + CLOUD_WRITE_MS + SLACK_MS, `${what}: answered after ${a.ms} ms`);
      assert.equal(pendingHeld(s.inner, "ws").length, 0, what);
    }
  }
});

test("the lock turned off with its station up: taken (the station lets the lock go and shows no head), not pending", async () => {
  const s = await setUp();
  const a = await s.timed("lock.disable", {});
  assert.equal(a.error, undefined);
  assert.equal(a.ok.pending, undefined, JSON.stringify(a.ok));
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(held(s.inner, "ws")!.entries.at(-1)!.kind, "disable");
});

test("the lock turned off, its station having let it go by the cloud's push before it was brought: taken, not refused", async () => {
  const s = await setUp();
  // (its lock read before: the station known to keep it, whose refusal would otherwise count, `#refusedBy`)
  await s.told();
  s.st.say.offFirst = true;
  const a = await s.timed("lock.disable", {});
  assert.equal(a.error, undefined, JSON.stringify(a.error));
  // (committed at the cloud, the station keeping none: what is held here may be let go of with it)
  assert.equal(s.r.cloud.chains.get("ws")!.at(-1)!.kind, "disable");
  assert.equal(s.st.say.off, true, "the station let the lock go and refused it brought again");
});

test("the lock turned off, refused by its station that keeps the lock still: refused in its words, not taken", async () => {
  const s = await setUp();
  await s.told();
  // (it refuses what is brought, keeping its lock: a refusal of the rules', its head none the less)
  s.st.say.rules = "not on its head";
  const a = await s.timed("lock.disable", {});
  assert.equal(a.error?.code, "lock_refused", JSON.stringify(a));
});

test("the lock's one station gone for good, taken out of the workspace: device removal, station removal, and disable all commit linearly via cloud CAS", async () => {
  const s = await setUp();
  s.st.say.silent = true;
  const a = await s.timed("lock.removeDevice", { device: PHONE });
  assert.equal(a.error, undefined, JSON.stringify(a.error));
  assert.equal(a.ok?.pending, undefined);
  stationsLeft(s, []);
  const b = await s.timed("workspace.removeStation", { station: A });
  assert.equal(b.error, undefined, JSON.stringify(b.error));
  await s.r.host.time.pass(1_000);
  const kinds = held(s.inner, "ws")!.entries.map((e) => e.kind);
  assert.ok(kinds.includes("station.remove"), kinds.join());
  assert.ok(s.removed(PHONE), `removal committed: ${kinds.join()}`);
  assert.deepEqual(pendingHeld(s.inner, "ws"), []);
  assert.ok(s.r.cloud.chains.get("ws")!.some((e) => e.kind === "device.remove" && (e.body as { id: string }).id === PHONE), "the cloud keeps it");
  const lock = await s.r.watch({ topic: "lock", workspace: "ws" });
  const l = await lock();
  assert.deepEqual(l.pending, []);
  assert.ok(!JSON.stringify(l.members ?? []).includes("Pixel 8"), "the phone not listed");
  const c = await s.timed("lock.disable", {});
  assert.equal(c.error, undefined, JSON.stringify(c.error));
  assert.equal(c.ok?.pending, undefined, JSON.stringify(c.ok));
  assert.equal(held(s.inner, "ws")!.entries.at(-1)!.kind, "disable");
});

test("one of the lock's two stations taken out while the other is silent: commits immediately via cloud CAS with zero pending", async () => {
  const s = await setUp("answers", true);
  s.st2.say.silent = true;
  stationsLeft(s, [{ id: B, name: "studio 2" }]);
  const length = s.r.cloud.chains.get("ws")!.length;
  const b = await s.timed("workspace.removeStation", { station: A });
  assert.equal(b.error, undefined, JSON.stringify(b.error));
  assert.equal(b.ok?.pending, undefined, JSON.stringify(b.ok));
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(s.r.cloud.chains.get("ws")!.length, length + 1, "committed to cloud CAS");
});

test("the roster's calls and people added while station is silent: commit via cloud CAS with zero pending", async () => {
  const members = [{ sub: "s1", email: "a@x.com", role: "owner" }, { sub: "s2", email: "b@x.com", role: "member" }];
  for (const [name, params] of [
    ["workspace.setRole", { member: "s2", role: "admin" }],
    ["workspace.removeMember", { member: "s2" }],
    ["workspace.addMembers", { role: "admin", emails: ["d@x.com"] }],
  ] as const) {
    const s = await setUp();
    s.st.say.silent = true;
    stationLater(s.r.host, (req) => {
      const path = new URL(req.url).pathname;
      if ((req.method === "PATCH" || req.method === "DELETE") && path === "/v1/workspaces/ws/members/s2") return Promise.resolve(jsonResponse(200, { ok: true }));
      if (req.method === "POST" && path === "/v1/workspaces/ws/members") return Promise.resolve(jsonResponse(200, { joined: [], added: ["d@x.com"], already: [], view: { members } }));
      return undefined;
    });
    const a = await s.timed(name, params);
    assert.equal(a.error, undefined, `${name}: ${JSON.stringify(a.error)}`);
    assert.equal(a.ok?.pending, undefined, `${name}: ${JSON.stringify(a.ok)}`);
    assert.equal(pendingHeld(s.inner, "ws").length, 0, name);
  }
});

/// The cloud taking the roster's writes about s2 at once.
function rosterAnswered(s: Setup) {
  stationLater(s.r.host, (req) => {
    const path = new URL(req.url).pathname;
    if ((req.method === "PATCH" || req.method === "DELETE") && path === "/v1/workspaces/ws/members/s2") return Promise.resolve(jsonResponse(200, { ok: true }));
    return undefined;
  });
}
const kinds = (s: Setup) => s.st.chain.slice(1).map((e) => e.kind);
const isMember = (s: Setup) => fold(held(s.inner, "ws")!.entries).members.has("s2");

test("no station up, a member given a role and then taken out: both commit linearly via cloud CAS, station converges in order on reconnect", async () => {
  const s = await setUp();
  rosterAnswered(s);
  s.st.say.silent = true;
  assert.equal((await s.timed("workspace.setRole", { member: "s2", role: "admin" })).error, undefined);
  assert.equal((await s.timed("workspace.removeMember", { member: "s2" })).error, undefined);
  assert.equal(pendingHeld(s.inner, "ws").length, 0);
  assert.equal(isMember(s), false);
  s.st.say.silent = false;
  await s.told();
  await s.r.host.time.pass(1_000);
  assert.deepEqual(kinds(s), ["member", "member.remove"]);
  assert.deepEqual(pendingHeld(s.inner, "ws"), []);
  assert.equal(isMember(s), false);
});

test("legacy pre-CAS pending drain: two queued entries where another device changes the member after the first -> second fails with changed-meanwhile", async () => {
  const s = await setUp();
  const signer = (await Effect.runPromise(Signer.load(s.r.host)))!;
  await seedLegacyPending(s, "member", { sub: "s2", email: "b@x.com", role: "admin" }, "setRole", "b@x.com");
  await seedLegacyPending(s, "member.remove", { sub: "s2" }, "removeMember", "b@x.com");
  let injected = false;
  const origPost = s.r.cloud.reply.bind(s.r.cloud);
  stationLater(s.r.host, (req) => {
    if (req.method === "POST" && new URL(req.url).pathname === "/v1/workspaces/ws/lock" && !injected) {
      const parsed = JSON.parse(new TextDecoder().decode(req.body!)) as { entries?: Entry[] };
      if (parsed.entries?.[0]?.kind === "member") {
        injected = true;
        const res = origPost(req);
        const cur = s.r.cloud.chains.get("ws")!;
        const h = cur.at(-1)!;
        const other = signer.sign(next("ws", { seq: h.seq, hash: entryHash(h), genesis: entryHash(cur[0]!) }, 2000, "member", { sub: "s2", email: "b@x.com", role: "member" }));
        s.r.cloud.chains.set("ws", [...cur, other]);
        s.st.chain.push(cur.at(-1)!, other);
        return Promise.resolve(jsonResponse(200, res));
      }
    }
    return undefined;
  });
  await s.told();
  await s.r.host.time.pass(1_000);
  const items = pendingHeld(s.inner, "ws");
  assert.deepEqual(items.map((x) => [x.entry.kind, x.state]), [["member.remove", "failed"]]);
  assert.match(pendingRowOf(s.inner, "ws", items[0]!).text, /^移除成员 .+：没有生效。「.+」在这之后又被改过，请查看现在的状态，仍然需要的话再操作一次$/);
});
