// The workspace lock read of its stations and brought to them, not the cloud (the root AGENTS.md,
// The cloud is the account system): the cloud asked only where no station answers, and what is signed sent to it too
// for the stations and devices from before, never waited on; a station that tells its lock moved is read again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import type { Inner } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import { StationAddr } from "../src/station/addr.ts";
import { type Entry, type Head, Signer, entryHash, next } from "../src/lock.ts";
import { ASKED_MS, Lock, OTHERS_MS, answersOf, fold, held, pendingHeld, personalStations, read, readSeen } from "../src/views/lock.ts";
import { ME, genesis, grant, rig } from "./lock-rig.ts";
import { REREAD_WAIT_MS, hooks } from "../src/core/execute.ts";
import { jsonResponse } from "../src/testing.ts";
import { Status, stationLater, stationReplies } from "./station-fixture.ts";

const A = "aa".repeat(32);
/// A second station of the workspace's, gone silent (its machine asleep): asked, it never answers.
const S = "bb".repeat(32);

/// A station of the lock as station/src/mesh/serve.ts answers it: its chain (`chain`), the devices that came to it
/// (`came`); `old`: one from before, which serves none of it.
function station(first: Entry) {
  const chain: Entry[] = [first];
  const came: Record<string, unknown>[] = [];
  const say = { old: false, refuse: false, silent: false, asked: [] as string[] };
  const head = (): Head => ({ seq: chain.length - 1, hash: entryHash(chain.at(-1)!), genesis: entryHash(chain[0]!) });
  const answer = (method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    say.asked.push(`${method} ${path}`);
    // (its machine asleep, its network gone: asked, it never answers)
    if (say.silent) return Effect.never;
    if (say.refuse) return Effect.fail(new CoreError("lock_unconfirmed", "this device is not on the lock its person bound in this workspace"));
    if (say.old) return path.startsWith("/lock?") || path === "/lock" ? Effect.succeed({ head: head(), entries: [], takes: ["person"] }) : Effect.fail(new CoreError("http_404", "no route", 404));
    const serves = { takes: ["person"], serves: ["person", "devices", "told"] };
    if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
      const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
      return Effect.succeed({ head: head(), entries: chain.filter((e) => e.seq > after), ...serves });
    }
    if (method === "POST" && path === "/lock") {
      for (const e of (body as { entries: Entry[] }).entries) if (e.seq === chain.length) chain.push(e);
      return Effect.succeed({ taken: 1, head: head() });
    }
    if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: came });
    if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
    if (method === "POST" && path === "/lock/person") return Effect.succeed({ taken: 1 });
    return Effect.fail(new CoreError("http_404", "no route", 404));
  };
  return { chain, came, say, head, answer };
}

/// A station keeping no lock, as station/src/mesh/serve.ts answers then: one of the workspace's that its lock does not
/// name (added and not protected yet: it goes by the cloud's word and lets the members in), or one reset.
function unprotected(method: string, path: string): Effect.Effect<unknown, CoreError> {
  if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) return Effect.succeed({ head: null, entries: [], takes: ["person"], serves: ["person", "devices", "told"] });
  if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
  if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
  return Effect.fail(new CoreError("http_404", "no route", 404));
}

/// `silent`: the workspace has the silent station too. `seen`: the control plane saw it lately (a station of the
/// person's that their lock waits for, views/lock.ts `personalStations` `answered`). `keyMade`: as below. `unnamed`:
/// the workspace has S too, awake, which its lock does not name and which keeps none (`unprotected`; what S was asked
/// is in `atS`). `reset`: A, or S where the lock names it, reset on its own machine since: it keeps no lock.
async function setUp(silent = false, { seen = false, keyMade = true, unnamed = false } = {}) {
  const g = grant();
  let me: Signer | null = null;
  const named = silent ? [{ key: A, name: "a" }, { key: S, name: "s" }] : [{ key: A, name: "a" }];
  const r = await rig((signer) => ((me = signer), { ws: genesis("ws", signer, true, named, g.keys, ME, []) }), undefined, silent || unnamed ? [A, S] : A, seen ? [S] : []);
  const inner = r.core.inner;
  const st = station(r.cloud.chains.get("ws")![0]!);
  // What the cloud is asked of the lock, and whether it answers.
  const cloud = { asked: [] as string[], down: false };
  stationReplies(r.host, (req) => {
    if (!/\/v1\/workspaces\/ws\/(lock|devices)/.test(req.url)) return r.cloud.reply(req);
    cloud.asked.push(`${req.method} ${req.url.replace(/^.*\/v1\/workspaces\/ws/, "")}`);
    return cloud.down ? new Status(503, { error: "down" }) : r.cloud.reply(req);
  });
  // The silent one, until it wakes (answering as the other does; asked the while it slept, it never answers).
  const asleep = { now: true, asked: 0 };
  // What A alone was asked (the silent one, awake, answers as the same station and is noted in `st.say.asked` too).
  const atA: string[] = [];
  const atS: string[] = [];
  const reset = { A: false, S: false };
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id === A && path.startsWith("/lock")) return (atA.push(`${method} ${path}`), reset.A ? unprotected(method, path) : st.answer(method, path, body));
    if (ws === "ws" && id === S && unnamed) return (atS.push(`${method} ${path}`), unprotected(method, path));
    if (ws === "ws" && id === S) return (asleep.asked++, asleep.now ? Effect.never : reset.S ? unprotected(method, path) : st.answer(method, path, body));
    return (original as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>) => {
    let done = false;
    let out: X | undefined;
    let failed: unknown;
    inner.runner.fork(Effect.match(e, { onSuccess: (x) => { out = x; done = true; }, onFailure: (f) => { failed = f; done = true; } }));
    await r.host.time.passUntil(5000, () => done);
    assert.ok(done, "no answer");
    if (failed !== undefined) throw failed;
    return out as X;
  };
  // (its key of its person's lock made before: alone in the workspace's lock and its station answering, this device
  // would begin its person's lock by itself and bind it, views/lock.ts `ownLockFor`: entries these tests do not count.
  // `keyMade: false` for the test of that beginning: a key made before is one it could begin with only by asking, so
  // it would never begin quietly, personal-lock.ts `mayBeginQuietly`)
  if (keyMade) await run(inner.adb.personal().makeKey());
  return { r, inner, st, atA, atS, reset, cloud, run, asleep, signer: () => me! };
}

test("the lock is read of its stations, the devices that came with it; the cloud is not asked", async () => {
  const { inner, st, cloud, run, signer } = await setUp();
  st.chain.push(signer().sign(next("ws", st.head(), 1001, "member", { sub: "s3", email: "c@x.com", role: "member" })));
  st.came.push({ sub: "s1", email: "a@x.com", device: "dd".repeat(32), base: ME, kind: "app", label: "Mac", first_seen: 900, last_seen: 1000 });
  cloud.asked.length = 0;
  await run(read(inner, "ws"));
  const h = held(inner, "ws")!;
  assert.equal(h.head?.seq, 1);
  assert.ok(fold(h.entries).members.has("s3"));
  assert.deepEqual(h.seen?.map((d) => d.label), ["Mac"]);
  assert.equal(cloud.asked.length, 0, cloud.asked.join());
  // A station from before serves none of it: the cloud is read, as before.
  st.say.old = true;
  await run(read(inner, "ws"));
  assert.ok(cloud.asked.some((a) => a.startsWith("GET /lock")));
});

test("an entry commits via Cloud CAS first (fail-closed when Cloud is down), then fast-path forwards to stations", async () => {
  const { inner, st, cloud, run } = await setUp();
  await run(read(inner, "ws"));
  cloud.down = true;
  await assert.rejects(run(new Lock(inner, "ws", "s1", null).append("member", { sub: "s3", email: "c@x.com", role: "member" })));
  assert.equal(st.chain.length, 1, "station untouched when Cloud is down");
  assert.equal(pendingHeld(inner, "ws").length, 0, "no offline pending entry created");
  // Once Cloud is up, Cloud CAS commits first and fast-path forwards to the station immediately.
  cloud.down = false;
  const done = await run(new Lock(inner, "ws", "s1", null).append("member", { sub: "s3", email: "c@x.com", role: "member" }));
  assert.equal((done as { head: Head }).head.seq, 1);
  assert.equal(st.chain.length, 2);
  assert.ok(cloud.asked.includes("POST /lock"));
});

test("a station that tells its lock moved is read again", async () => {
  const { inner, st, run, signer, r } = await setUp();
  await run(read(inner, "ws"));
  st.chain.push(signer().sign(next("ws", st.head(), 1001, "member", { sub: "s3", email: "c@x.com", role: "member" })));
  inner.stations.onEvent(`ws/${A}`, "lock", JSON.stringify({ workspace: "ws", head: st.head() }));
  await r.host.time.passUntil(500, () => held(inner, "ws")?.head?.seq === 1);
  assert.equal(held(inner, "ws")?.head?.seq, 1);
});

test("a read that lands late does not take back what the lock came to hold meanwhile", async () => {
  // S on a slow line, asked alone as its link opened: each answer comes 3 s after it was asked, what S kept then.
  // Meanwhile A tells an entry more and is read. S's answer, behind by now, was held as read: the entry gone from this
  // device again, until the lock next moved.
  const { inner, st, run, signer, r, asleep } = await setUp(true);
  await run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.seq, 0);
  asleep.now = false;
  const call = inner.stations.requests.call;
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const said = (call as (...a: unknown[]) => Effect.Effect<unknown, CoreError>)(addr, method, path, body, ...rest);
    return addr.toString() === `ws/${S}` && path.startsWith("/lock") ? Effect.andThen(Effect.sleep(3_000), said) : said;
  }) as typeof inner.stations.requests.call;
  const opened = (id: string) => Effect.all(inner.stations.also.filter((p) => p.resume).map((p) => Effect.ignore(p.read(`ws/${id}`))), { discard: true });
  let landed = false;
  inner.runner.fork(Effect.andThen(opened(S), Effect.sync(() => { landed = true; })));
  await r.host.time.pass(100);
  st.chain.push(signer().sign(next("ws", st.head(), 1001, "member", { sub: "s3", email: "c@x.com", role: "member" })));
  await run(opened(A));
  assert.equal(held(inner, "ws")?.head?.seq, 1);
  assert.equal(landed, false, "S's read still on its way");
  for (let i = 0; i < 200 && !landed; i++) await r.host.time.pass(100);
  assert.ok(landed, "S's read landed");
  assert.equal(held(inner, "ws")?.head?.seq, 1, "what S kept as it was asked is behind what is held, and does not replace it");
  assert.ok(fold(held(inner, "ws")!.entries).members.has("s3"));
});

test("a station the lock does not name, keeping none, read alone does not make this device forget the lock", async () => {
  // #5540: S, in the workspace and not protected yet, answers that it keeps no lock. Read alone (it told `lock`, its
  // link opened again), its answer was every answer of the read, and the device let go of the lock A still keeps.
  const { inner, st, run, signer, r, atS } = await setUp(false, { unnamed: true });
  st.chain.push(signer().sign(next("ws", st.head(), 1001, "member", { sub: "s3", email: "c@x.com", role: "member" })));
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  const h = held(inner, "ws")!;
  assert.equal(h.head?.seq, 1);
  // (S was asked too, and its answer, with A's beside it, left the lock as A keeps it)
  assert.ok(atS.some((a) => a.startsWith("GET /lock?")), atS.join());
  // S tells its lock moved: it alone is read.
  atS.length = 0;
  inner.stations.onEvent(`ws/${S}`, "lock", JSON.stringify({ workspace: "ws", head: null }));
  await r.host.time.passUntil(500, () => atS.some((a) => a.startsWith("GET /lock?")));
  assert.ok(atS.some((a) => a.startsWith("GET /lock?")), atS.join());
  await r.host.time.pass(100);
  assert.equal(held(inner, "ws")?.head?.hash, h.head!.hash);
  assert.deepEqual(held(inner, "ws")?.entries, h.entries);
  // S's link opens again (resumed): each part read again after an absence reads it alone, as station/sync.ts does.
  atS.length = 0;
  await run(Effect.all(inner.stations.also.filter((p) => p.resume).map((p) => Effect.ignore(p.read(`ws/${S}`))), { discard: true }));
  assert.ok(atS.some((a) => a.startsWith("GET /lock?")), atS.join());
  await r.host.time.pass(100);
  assert.equal(held(inner, "ws")?.head?.hash, h.head!.hash);
  assert.deepEqual(held(inner, "ws")?.entries, h.entries);
});

test("the devices that came are read where shown, not with a station's read of the lock: those that came to the others are kept", async () => {
  const { inner, st, run, r, atS } = await setUp(false, { unnamed: true });
  st.came.push({ sub: "s1", email: "a@x.com", device: "dd".repeat(32), base: ME, kind: "app", label: "Mac", first_seen: 900, last_seen: 1000 });
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  // (read as they are shown or decide, views/lock.ts `readSeen`: here as this device, with no lock of its person's,
  // would begin one, `ownLockFor`)
  await run(readSeen(inner, "ws"));
  assert.deepEqual(held(inner, "ws")?.seen?.map((d) => d.label), ["Mac"]);
  // S, to which none came, tells its lock moved and is read alone: the Mac that came to A is listed still, and the
  // devices are not read again.
  atS.length = 0;
  inner.stations.onEvent(`ws/${S}`, "lock", JSON.stringify({ workspace: "ws", head: null }));
  await r.host.time.passUntil(500, () => atS.some((a) => a.startsWith("GET /lock?")));
  assert.ok(atS.some((a) => a.startsWith("GET /lock?")), atS.join());
  await r.host.time.pass(100);
  assert.ok(!atS.includes("GET /lock/devices"), atS.join());
  assert.deepEqual(held(inner, "ws")?.seen?.map((d) => d.label), ["Mac"]);
});

test("every station the lock names keeping none, this device lets the lock go", async () => {
  const { inner, run, r, reset } = await setUp(false, { unnamed: true });
  await run(read(inner, "ws"));
  assert.notEqual(held(inner, "ws")?.head, null);
  // A, the one station the lock names, reset on its own machine, tells it: read alone, its word is the lock's end.
  reset.A = true;
  inner.stations.onEvent(`ws/${A}`, "lock", JSON.stringify({ workspace: "ws", head: null }));
  await r.host.time.passUntil(500, () => held(inner, "ws")?.head == null);
  assert.equal(held(inner, "ws")?.head, null);
  assert.deepEqual(held(inner, "ws")?.entries, []);
});

test("one of the lock's two stations keeping none is not the lock's end: the other is asked, and it is once both keep none", async () => {
  const { inner, run, r, reset, asleep } = await setUp(true);
  // (S awake, and answered once: a station that did not answer the read before is not waited for in the next)
  asleep.now = false;
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  const h = held(inner, "ws")!;
  assert.notEqual(h.head, null);
  // A reset on its own machine tells it. Read alone it keeps none, and it is one the lock names: S, the other, is
  // asked too, and keeps the lock.
  reset.A = true;
  let asked = asleep.asked;
  inner.stations.onEvent(`ws/${A}`, "lock", JSON.stringify({ workspace: "ws", head: null }));
  await r.host.time.passUntil(500, () => asleep.asked !== asked);
  assert.ok(asleep.asked > asked, "S was asked as A said it keeps none");
  await r.host.time.pass(100);
  assert.equal(held(inner, "ws")?.head?.hash, h.head!.hash);
  assert.deepEqual(held(inner, "ws")?.entries, h.entries);
  // S reset too, telling it alone: A is asked with it, and with both keeping none the lock is let go.
  reset.S = true;
  inner.stations.onEvent(`ws/${S}`, "lock", JSON.stringify({ workspace: "ws", head: null }));
  await r.host.time.passUntil(500, () => held(inner, "ws")?.head == null);
  assert.equal(held(inner, "ws")?.head, null);
  assert.deepEqual(held(inner, "ws")?.entries, []);
});

test("a device holding no lock where the cloud's view says there is one reads it of a station as its link opens again", async () => {
  // #5540's devices, as they are once updated: the lock let go for an unnamed station's answer, the cloud's view of it
  // unchanged since, so nothing else reads it again.
  const { inner, st, run, r, atA } = await setUp(false, { unnamed: true });
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  const h = held(inner, "ws")!;
  assert.notEqual(h.head, null);
  inner.data.put("lock", "ws", { head: null, entries: [] });
  assert.equal(held(inner, "ws")?.head, null);
  // S's link opens again: it keeps none, but with none held every station is read (views/lock.ts readLockOf: which
  // lock to take is chosen among all their answers), so A is asked too and the lock it keeps is held again at once.
  atA.length = 0;
  await run(Effect.all(inner.stations.also.filter((p) => p.resume).map((p) => Effect.ignore(p.read(`ws/${S}`))), { discard: true }));
  assert.ok(atA.some((a) => a.startsWith("GET /lock")), atA.join());
  await r.host.time.pass(100);
  assert.equal(held(inner, "ws")?.head?.hash, st.head().hash);
  assert.deepEqual(held(inner, "ws")?.entries, h.entries);
});

test("the cloud keeping no lock, asked as no station answered, does not make this device forget the one it holds", async () => {
  const { inner, st, run, r, cloud } = await setUp();
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  const h = held(inner, "ws")!;
  assert.notEqual(h.head, null);
  // No station serves the lock now (as one from before), so the cloud is asked; and the cloud has lost it.
  st.say.old = true;
  r.cloud.chains.set("ws", []);
  cloud.asked.length = 0;
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  assert.ok(cloud.asked.some((a) => a.startsWith("GET /lock")), cloud.asked.join());
  assert.equal(held(inner, "ws")?.head?.hash, h.head!.hash);
  assert.deepEqual(held(inner, "ws")?.entries, h.entries);
});

test("the page to turn safe mode on, asked where none is held and the cloud's view says there is a lock, reads the lock instead", async () => {
  const { inner, st, run, r } = await setUp();
  await run(read(inner, "ws"));
  await r.host.time.pass(100);
  const h = held(inner, "ws")!;
  assert.notEqual(h.head, null);
  // (#5540's device: the lock let go, the stations keeping it still)
  inner.data.put("lock", "ws", { head: null, entries: [] });
  await r.watch({ topic: "lockDraft", workspace: "ws" });
  await r.host.time.passUntil(500, () => held(inner, "ws")?.head != null);
  assert.equal(held(inner, "ws")?.head?.hash, st.head().hash);
  assert.deepEqual(held(inner, "ws")?.entries, h.entries);
});

test("a station refusing this device tells its lock's last entries: one taken out hears so, with no cloud", async () => {
  const { inner, st, cloud, run, signer, r } = await setUp();
  await run(read(inner, "ws"));
  cloud.down = true;
  // This device taken out (the lock's devices without it), told only by the refusal.
  st.chain.push(signer().sign(next("ws", st.head(), 1001, "device.remove", { id: ME })));
  hooks.lockRefused!(inner, "ws", A, st.head(), { entries: st.chain.slice(1) });
  await r.host.time.passUntil(500, () => held(inner, "ws")?.head?.seq === 1);
  assert.equal(held(inner, "ws")?.head?.seq, 1);
  assert.equal(fold(held(inner, "ws")!.entries).devices.has(ME), false);
  // Read again while refused (the workspace said the lock moved): the stations asked, the cloud not.
  st.say.refuse = true;
  cloud.asked.length = 0;
  await run(read(inner, "ws"));
  assert.equal(cloud.asked.length, 0, cloud.asked.join());
  st.say.refuse = false;
  // Entries that do not go on from the lock held are not taken.
  const other = signer().sign(next("ws", { seq: 1, hash: "ff".repeat(32), genesis: st.head().genesis }, 1002, "member", { sub: "s9", email: "x@x.com", role: "member" }));
  hooks.lockRefused!(inner, "ws", A, st.head(), { entries: [other] });
  await r.host.time.pass(100);
  assert.equal(held(inner, "ws")?.head?.seq, 1);
});

test("a station gone silent is not waited on: the locks are read of the one that answered and brought there", async () => {
  const { inner, st, cloud, run, signer, r, asleep } = await setUp(true);
  st.chain.push(signer().sign(next("ws", st.head(), 1001, "member", { sub: "s3", email: "c@x.com", role: "member" })));
  cloud.asked.length = 0;
  // Read of the one that answers, the other waited for OTHERS_MS more, not until its link gives up.
  const t0 = r.host.nowMs();
  await run(read(inner, "ws"));
  assert.ok(r.host.nowMs() - t0 <= OTHERS_MS + 100, `read in ${r.host.nowMs() - t0} ms`);
  assert.equal(held(inner, "ws")?.head?.seq, 1);
  assert.equal(cloud.asked.length, 0, cloud.asked.join());
  // An entry: the lock read first, the silent one not waited for again (it was, once), then done once the one took it.
  const t1 = r.host.nowMs();
  await run(new Lock(inner, "ws", "s1", null).append("member", { sub: "s4", email: "d@x.com", role: "member" }));
  assert.ok(r.host.nowMs() - t1 <= 100, `taken in ${r.host.nowMs() - t1} ms`);
  assert.equal(st.chain.length, 3);
  // The person's own lock: read of the one that answered, brought, done once it took it.
  const own = personalStations(inner);
  const t2 = r.host.nowMs();
  assert.deepEqual(await run(own.read("s1")), []);
  assert.ok(r.host.nowMs() - t2 <= 100, `own lock read in ${r.host.nowMs() - t2} ms`);
  const t3 = r.host.nowMs();
  assert.equal(await run(own.bring("s1", [])), 1);
  assert.ok(r.host.nowMs() - t3 <= 100, `own lock taken in ${r.host.nowMs() - t3} ms`);
  // Refused by the one that answers (this device not let in yet): that is its answer, the silent one not waited on
  // until TAKEN_MS (a new device joining with one station asleep waited twice that before it could ask to be let in).
  st.say.refuse = true;
  const t4 = r.host.nowMs();
  await run(own.read("s1"));
  await run(read(inner, "ws"));
  assert.ok(r.host.nowMs() - t4 <= 2 * OTHERS_MS + 200, `refused in ${r.host.nowMs() - t4} ms`);
  st.say.refuse = false;
  // Awake again: once it answered something, it is waited for as before, and what it alone has is read of it.
  asleep.now = false;
  await run(read(inner, "ws"));
  await r.host.time.pass(10);
  asleep.now = true;
  const t5 = r.host.nowMs();
  await run(read(inner, "ws"));
  assert.ok(r.host.nowMs() - t5 >= OTHERS_MS, `waited for again: ${r.host.nowMs() - t5} ms`);
});

test("a station gone silent stays so when its link fails with no status from it; an answer or a refusal of its own lets it be waited on again", async () => {
  const { inner, run, r } = await setUp();
  const at = ["ws/a", "ws/b"];
  // (each answer waits OTHERS_MS for the rest: the one not waited on is told by the call coming back at once)
  const ask = (b: Effect.Effect<string, CoreError>) => {
    const t0 = r.host.nowMs();
    return run(answersOf(inner, [Effect.succeed("a"), b], () => OTHERS_MS, at)).then(() => r.host.nowMs() - t0);
  };
  // b asked and silent: waited for OTHERS_MS once, not again.
  const link = Deferred.makeUnsafe<string, CoreError>();
  assert.ok((await ask(Deferred.await(link))) >= OTHERS_MS);
  // Its link gives up long after, with nothing from b itself: still silent, the next read not waiting on it.
  Deferred.doneUnsafe(link, Effect.fail(new CoreError("link_lost", "no route")));
  await r.host.time.pass(10);
  assert.ok((await ask(Effect.never)) < 100, "a failed link is no answer");
  // A refusal of its own (an HTTP status): it answered, and is waited on again.
  await ask(Effect.fail(new CoreError("forbidden", "refused", 403)));
  assert.ok((await ask(Effect.never)) >= OTHERS_MS, "a refusal is an answer");
  // Silent again, then what it said: waited on again too.
  await ask(Effect.succeed("b"));
  assert.ok((await ask(Effect.never)) >= OTHERS_MS, "what it said is an answer");
});

test("the one to begin its person's lock, held back for a station asleep, begins it once that one answers", async () => {
  const { inner, atA, run, r, asleep } = await setUp(true, { seen: true, keyMade: false });
  const personal = inner.adb.personal();
  const asked = r.host.secureAsked.length;
  // (both workspaces' locks read, as ownLockFor waits for: the other one is read of the cloud, with no stations)
  await run(read(inner, "w2"));
  await run(read(inner, "ws"));
  // Alone in the workspace's lock and signing there, this device is the one to begin; the silent station, seen lately,
  // has not answered a read of the person's lock, so it begins nothing. (Its read of A asked, and its wait for the
  // silent one over, so that nothing is still to come of it.)
  await r.host.time.passUntil(5000, () => atA.includes("GET /lock/person"));
  assert.ok(atA.includes("GET /lock/person"), "the person's lock read of A");
  await r.host.time.pass(2 * OTHERS_MS + 200);
  assert.equal(personal.standing("s1"), "none");
  assert.ok(!atA.includes("POST /lock/person"), atA.join());
  // Awake again, reached, and its person's lock read of it alone (as the core reads it of a station reached): the last
  // of their stations answered, and the one held back for it begins now, nothing else moving.
  asleep.now = false;
  await run(personal.refresh("s1", `ws/${S}`));
  await r.host.time.passUntil(10000, () => personal.standing("s1") === "member");
  assert.equal(personal.standing("s1"), "member");
  assert.equal(personal.entries("s1")[0]?.kind, "genesis");
  assert.ok(atA.includes("POST /lock/person"), atA.join());
  // Begun quietly: its key made then, its seed in hand, the person not asked.
  assert.equal(r.host.secureAsked.length, asked, JSON.stringify(r.host.secureAsked));
});

test("a locked workspace's roster changes answer within the stations' wait and the reread's while nothing read answers, pending in the lock, the cloud's roster asked after", async () => {
  // (2026-11-11: 添加 turned for minutes in a locked workspace whose stations were not reached; #5549 bounded only the
  // reread after. test/writes-answer.test.ts holds every cloud write to this in a workspace with no lock; here the six
  // of them the lock has a part in, in one this device signs for, its station having served the lock and gone silent)
  const { inner, st, run, r, cloud } = await setUp();
  await run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.seq, 0);
  const members = [{ sub: "s1", email: "a@x.com", role: "owner" }, { sub: "s2", email: "b@x.com", role: "member" }];
  const json = (b: unknown) => Promise.resolve(jsonResponse(200, b));
  const said: string[] = [];
  // Every read of the cloud left unanswered, its writes answered at once (the lock's entries kept, lock-rig.ts).
  stationLater(r.host, (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "GET") return new Promise(() => {});
    if (req.method === "POST" && path === "/v1/workspaces/ws/lock") said.push("lock");
    if (req.method === "POST" && path === "/v1/workspaces/ws/members") return json({ joined: [], added: ["d@x.com"], already: [], view: { members } });
    if ((req.method === "PATCH" || req.method === "DELETE") && path === "/v1/workspaces/ws/members/s2") {
      said.push(`cloud ${req.method}`);
      return json({ ok: true });
    }
    if (req.method === "DELETE" && path === "/v1/workspaces/ws/added/d%40x.com") return json({ members });
    if (req.method === "DELETE" && path === `/v1/workspaces/ws/stations/${A}`) return json({ ok: true });
    if (req.method === "POST" && path === "/v1/workspaces/ws/enrollments") {
      return json({ token: "tok", install: "curl x | sh -s -- tok", installWindows: "& (irm x) tok", installDocker: "docker run x tok", command: "stillfail station enroll https://x tok" });
    }
    if (req.method === "POST" && path === "/v1/workspaces/ws/provision-keys") return json({ id: "pk_1", workspace: "ws", name: "fleet", prefix: "sfpk_abcdefgh", key: "sfpk_key" });
    return undefined;
  });
  // The station, which served the lock until now, answers nothing more: neither a read nor what it is brought.
  st.say.silent = true;
  const chain = () => r.cloud.chains.get("ws")!;
  const timed = async (name: string, params: Record<string, unknown>): Promise<any> => {
    const t0 = r.host.nowMs();
    const answer = await r.ask(name, { account: "s1", workspace: "ws", ...params });
    // (ask steps the clock 10 ms at a time, and passes 100 ms after the answer)
    assert.ok(r.host.nowMs() - t0 <= ASKED_MS + REREAD_WAIT_MS + 200, `${name} answered after ${r.host.nowMs() - t0} ms`);
    return answer;
  };
  // Each entry commits via Cloud CAS immediately (even with station silent), held locally, zero pending.
  const commits = async (name: string, params: Record<string, unknown>, kind: string, body: unknown) => {
    const length = chain().length;
    const prevHash = held(inner, "ws")!.head!.hash;
    await timed(name, params);
    assert.equal(chain().length, length + 1, `${name}: committed to Cloud CAS`);
    const e = held(inner, "ws")!.entries.at(-1)!;
    assert.deepEqual([e.kind, e.body, e.prev], [kind, body, prevHash], name);
    assert.equal(pendingHeld(inner, "ws").length, 0, `${name}: zero pending`);
  };

  await commits("workspace.setRole", { member: "s2", role: "admin" }, "member", { sub: "s2", email: "b@x.com", role: "admin" });
  assert.deepEqual(said, ["lock", "cloud PATCH"], "the lock commits on Cloud CAS before the cloud roster is asked");
  await commits("workspace.addMembers", { role: "admin", emails: ["d@x.com"] }, "member", { sub: "pending:d@x.com", email: "", role: "admin" });
  await commits("workspace.removeAdded", { email: "d@x.com" }, "member.remove", { sub: "pending:d@x.com" });
  // The command pins the lock as its station last said it (it took none of the entries since): an entry of the chain.
  const enrolled = await timed("workspace.enroll", { name: "mini" });
  assert.ok(enrolled.command.endsWith(` --lock ${st.head().hash}`), enrolled.command);
  assert.equal(enrolled.installDocker, `docker run x tok ${st.head().hash}`);
  // A console's provisioning key carries the same head, for the console to give each station it enrolls: this device's
  // word, never the cloud's (cloud/src/directory/stations.ts names no lock).
  const provision = await timed("workspace.createProvisionKey", { name: "fleet" });
  assert.deepEqual(provision, { id: "pk_1", workspace: "ws", name: "fleet", prefix: "sfpk_abcdefgh", key: "sfpk_key", lock: st.head().hash });
  assert.equal(st.chain.length, 1);
  await commits("workspace.removeMember", { member: "s2" }, "member.remove", { sub: "s2" });
  const length = chain().length;
  await timed("workspace.removeStation", { station: A });
  assert.ok(chain().slice(length).some((e) => e.kind === "station.remove"), "the cloud keeps it");
  assert.ok(held(inner, "ws")!.entries.some((e) => e.kind === "station.remove" && (e.body as { key: string }).key === A), "held");
});

test("a read of the person's own lock hears each station that refuses this device by what it told itself, never by what another told last", async () => {
  const { inner, st, run } = await setUp(true);
  const own = personalStations(inner);
  // (what each told as it refused: A one chain, S, asleep since, another, told last)
  const ofA = [{ v: 1, ws: "person:s1", seq: 0, prev: null, at: 1000, kind: "genesis", body: { told: "a" } }] as unknown as Entry[];
  const ofS = [{ v: 1, ws: "person:s1", seq: 0, prev: null, at: 1000, kind: "genesis", body: { told: "s" } }] as unknown as Entry[];
  hooks.lockRefused!(inner, "ws", A, st.head(), { person: [{ entries: ofA }] });
  hooks.lockRefused!(inner, "ws", S, st.head(), { person: [{ entries: ofS }] });
  // A refuses the read; S does not answer it: what the read hears of the refusal is A's.
  st.say.refuse = true;
  assert.deepEqual(await run(own.read("s1")), [ofA]);
  st.say.refuse = false;
});

// Both stations refusing this device, each telling the chains it keeps: each station's own word says what it told
// (`words`), the one source of what a lock told of elsewhere is kept by (personal-lock.ts `#othersIn`), so a lock is
// counted once by each station that keeps it and one station's many geneses do not push out another's.
test("two stations refusing this device: each one's word says the chains it told", async () => {
  const { inner, st, run, asleep } = await setUp(true);
  const own = personalStations(inner);
  const ofA = [{ v: 1, ws: "person:s1", seq: 0, prev: null, at: 1000, kind: "genesis", body: { told: "a" } }] as unknown as Entry[];
  const ofS = [{ v: 1, ws: "person:s1", seq: 0, prev: null, at: 1000, kind: "genesis", body: { told: "s" } }] as unknown as Entry[];
  hooks.lockRefused!(inner, "ws", A, st.head(), { person: [{ entries: ofA }] });
  hooks.lockRefused!(inner, "ws", S, st.head(), { person: [{ entries: ofS }] });
  asleep.now = false;
  st.say.refuse = true;
  await run(own.read("s1"));
  st.say.refuse = false;
  const said = own.words?.("s1").said;
  assert.deepEqual([said?.get(A), said?.get(S)], [[ofA], [ofS]]);
});

// What each station said is told beside the stations on the lists now (`listed`): a word of one taken off since says
// nothing of a lock elsewhere (personal-lock.ts `#othersIn`).
test("each station's word comes with the stations on the lists now", async () => {
  const { inner, run, asleep } = await setUp(true);
  const own = personalStations(inner);
  asleep.now = false;
  await run(own.read("s1"));
  assert.deepEqual([...(own.words?.("s1").listed ?? [])].sort(), [A, S].sort());
});

/// `inner`'s requests of A for `path` held until `release` (each answered then as A answers it then), counted.
function holding(inner: Inner, path: (p: string) => boolean) {
  const gate = { on: true, release: Deferred.makeUnsafe<void>(), started: 0 };
  const call = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: StationAddr, method: string, p: string, ...rest: unknown[]) => {
    const go = () => (call as (...x: unknown[]) => Effect.Effect<unknown, CoreError>)(addr, method, p, ...rest);
    if (!gate.on || addr.station !== A || method !== "GET" || !path(p)) return go();
    gate.started++;
    return Effect.andThen(Deferred.await(gate.release), Effect.suspend(go));
  }) as typeof inner.stations.requests.call;
  return gate;
}

// The devices that came, read as one account in one standing: an answer landing after the workspace's account or role
// changed (an admin's list of everyone's devices, read before they were made a member) is let go (views/lock.ts
// `readSeen`).
test("the devices that came, read before the workspace's standing changed, are not kept once it did", async () => {
  const { inner, st, run, r } = await setUp();
  await run(read(inner, "ws"));
  const before = held(inner, "ws")?.seen ?? null;
  st.came.push({ sub: "s2", email: "b@x.com", device: "ee".repeat(32), base: "ee".repeat(32), kind: "app", label: "Someone else's", first_seen: 900, last_seen: 1000 });
  const gate = holding(inner, (p) => p === "/lock/devices");
  let landed = false;
  inner.runner.fork(Effect.ensuring(readSeen(inner, "ws"), Effect.sync(() => void (landed = true))));
  await r.host.time.passUntil(1000, () => gate.started > 0);
  // (made a member meanwhile: its standing moved on)
  inner.store.authGen.bumpWorkspace("ws");
  gate.on = false;
  Deferred.doneUnsafe(gate.release, Effect.void);
  await r.host.time.passUntil(5000, () => landed);
  assert.ok(landed);
  assert.deepEqual(held(inner, "ws")?.seen ?? null, before, "what the admin's read brought not kept");
  // Read again in the standing now: kept.
  await run(readSeen(inner, "ws"));
  assert.ok(held(inner, "ws")?.seen?.some((d) => d.label === "Someone else's"));
});

// Where no lock of the workspace is held, the devices that came are told to who asked (the vault's first setup) and no
// lock record is made for them: one made would say the lock was read (`held`).
test("the devices that came, read where no lock is held, make no lock record", async () => {
  const { inner, st, run } = await setUp();
  st.came.push({ sub: "s1", email: "a@x.com", device: "dd".repeat(32), base: ME, kind: "app", label: "Mac", first_seen: 900, last_seen: 1000 });
  inner.data.put("lock", "ws", {});
  assert.equal(held(inner, "ws"), null);
  const seen = await run(readSeen(inner, "ws"));
  assert.deepEqual(seen?.map((d) => d.label), ["Mac"]);
  assert.equal(held(inner, "ws"), null, "no lock record made");
});

// A read of the lock begun before the devices that came were read, landing after: what they brought stays (`hold`
// keeps the devices held as it writes, `SEEN_KEPT`).
test("a read of the lock landing after the devices that came were read keeps what they brought", async () => {
  const { inner, st, run, r } = await setUp();
  await run(read(inner, "ws"));
  const gate = holding(inner, (p) => p === "/lock" || p.startsWith("/lock?"));
  let landed = false;
  inner.runner.fork(Effect.ensuring(Effect.ignore(read(inner, "ws")), Effect.sync(() => void (landed = true))));
  await r.host.time.passUntil(1000, () => gate.started > 0);
  st.came.push({ sub: "s1", email: "a@x.com", device: "dd".repeat(32), base: ME, kind: "app", label: "Mac", first_seen: 900, last_seen: 1000 });
  gate.on = false;
  await run(readSeen(inner, "ws"));
  assert.deepEqual(held(inner, "ws")?.seen?.map((d) => d.label), ["Mac"]);
  Deferred.doneUnsafe(gate.release, Effect.void);
  await r.host.time.passUntil(5000, () => landed);
  assert.ok(landed);
  assert.deepEqual(held(inner, "ws")?.seen?.map((d) => d.label), ["Mac"], "the read of before took nothing back");
});

/// The workspace lock's part of what a station's stream asks as it opens (views/lock.ts `install`): the one read again
/// as its stream comes back (`resume`) that says what it asks then (`resumed`).
const lockPart = (inner: Inner) => inner.stations.also.find((p) => p.resume === true && p.resumed !== undefined)!;

// A stream that goes on from where the device was is told again what changed of the lock meanwhile (station
// lock-events.ts keeps the latest `lock` and `person` event for a device coming back): the lock is read again only where
// this run's read of that station did not stand. A phone read every station's /lock and /lock/heads at each return.
test("a station's stream going on reads its lock again only where this run's read of it did not stand", async () => {
  const { inner, atA, run } = await setUp();
  const part = lockPart(inner);
  // Never read this run: read as it goes on.
  await run(part.resumed!(`ws/${A}`));
  assert.ok(atA.some((p) => p.startsWith("GET /lock?")), atA.join());
  // Read, with the head held here: nothing asked as it goes on again.
  atA.length = 0;
  await run(part.resumed!(`ws/${A}`));
  assert.deepEqual(atA.filter((p) => p.startsWith("GET /lock")), [], atA.join());
  // A `lock` event told again as it came back is read as any.
  part.event(`ws/${A}`, "lock", { workspace: "ws" }, undefined, true);
  await run(Effect.sleep(1000));
  assert.ok(atA.some((p) => p.startsWith("GET /lock?")), `told again, read: ${atA.join()}`);
});

// GET /lock/person as a station's stream comes back: the read as its link opened (`join`) takes an answer to a read sent
// since its stream opened, and a `person` event told again (a change from before it opened) is heard by such a read
// once it was answered: no second ask of each station at each return of a phone (147 in 65 minutes, 2026-12-04).
test("a station's stream come back: its person's lock asked once, not again for the read as it opened or a person event told again", async () => {
  const { inner, atA, run } = await setUp();
  const part = lockPart(inner);
  const sub = inner.workspaces.owner("ws")!;
  const at = `ws/${A}`;
  const persons = () => atA.filter((p) => p === "GET /lock/person").length;
  const env = personalStations(inner);
  // Its stream opens again (read afresh): what reads as it opens asks once.
  inner.stations.openEvents(at, true);
  await run(Effect.sleep(1000));
  const before = persons();
  await run(env.read(sub, at));
  assert.equal(persons(), before + 1);
  // The read as it opened (`join`) takes that answer.
  await run(env.read(sub, at, true));
  assert.equal(persons(), before + 1, "joined the answer of the read sent since it opened");
  // A `person` event told again: heard by that read, nothing asked.
  part.event(at, "person", { genesis: "g", length: 1 }, undefined, true);
  await run(Effect.sleep(1000));
  assert.equal(persons(), before + 1, "a person event told again asks nothing");
  // One as it happens is read anew.
  part.event(at, "person", { genesis: "g", length: 2 }, undefined, false);
  await run(Effect.sleep(1000));
  assert.equal(persons(), before + 2, "a person event as it happens is read");
});

// A stream handed over from one still heard (`goesOn` `away: false`) is a stream of its own: what it tells again was
// told before it opened, so a read sent before it does not hear it; nor does one still out, which may fail. (A `person`
// event of a station recent enough to say its head: one of an older station told again is not read, `personToldRead`.)
test("a person event told again on a stream handed over is read: neither a read from before it opened nor one still out that fails hears it", async () => {
  const { inner, atA, run, r } = await setUp();
  const part = lockPart(inner);
  const sub = inner.workspaces.owner("ws")!;
  const at = `ws/${A}`;
  const env = personalStations(inner);
  await run(env.read(sub, at));
  // Handed over to a stream opened now (the one before still heard), at the very millisecond the read landed: streams
  // are numbered, not timed.
  const was = inner.stations.streamOf(at);
  inner.stations.openEvents(at, true, true);
  await run(Effect.sleep(1000));
  assert.ok(inner.stations.streamOf(at) > was);
  // A read sent before it opened: a person event it tells again is read.
  const persons = () => atA.filter((p) => p === "GET /lock/person").length;
  let before = persons();
  part.event(at, "person", { genesis: "g", length: 1, head: "h1" }, undefined, true);
  await run(Effect.sleep(1000));
  assert.equal(persons(), before + 1, "a read from before the stream opened does not hear what it tells again");
  // A read out since it opened that then fails: the event told meanwhile is read all the same.
  const calls = inner.stations.requests.call;
  let fail: Deferred.Deferred<void> | null = Deferred.makeUnsafe<void>();
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, ...rest: unknown[]) => {
    if (path === "/lock/person" && fail !== null) {
      const d = fail;
      fail = null;
      atA.push(`${method} ${path}`);
      return Effect.andThen(Deferred.await(d), Effect.fail(new CoreError("station_offline", "link gone")));
    }
    return (calls as (...a: unknown[]) => unknown)(addr, method, path, ...rest);
  }) as typeof calls;
  const failing = fail!;
  inner.stations.openEvents(at, true, true);
  await run(Effect.sleep(1000));
  before = persons();
  inner.runner.fork(Effect.ignore(env.read(sub, at)));
  await r.host.time.pass(10, 5);
  assert.equal(persons(), before + 1, "out");
  part.event(at, "person", { genesis: "g", length: 2, head: "h2" }, undefined, true);
  await r.host.time.pass(10, 5);
  Deferred.doneUnsafe(failing, Effect.void);
  await run(Effect.sleep(OTHERS_MS + 1000));
  assert.equal(persons(), before + 2, "the read out failed: the event's own read went");
});

// A read of a station whose GET /lock answered but whose moved state could not be given whole (GET /lock/heads or POST
// /lock/given failed) does not stand: as its stream goes on, it is read again, though its head is the one held.
test("a station's lock read whose heads or given failed, or whose given gave less than it said it keeps, is read again as its stream goes on", async () => {
  for (const failing of ["/lock/heads", "/lock/given"] as const) {
    const { inner, atA, run } = await setUp();
    const part = lockPart(inner);
    const at = `ws/${A}`;
    const calls = inner.stations.requests.call;
    const broken = { on: true };
    /// Whether it says it keeps a log this device holds none of (its POST /lock/given answering with none of it).
    const claims = { on: true };
    inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, ...rest: unknown[]) => {
      if (path === "/lock/heads") return (atA.push(`${method} ${path}`), broken.on && failing === path ? Effect.fail(new CoreError("station_offline", "link gone")) : Effect.succeed({ bodies: [], lacking: ["ab".repeat(32)], logs: claims.on ? [["ff".repeat(32), "ee".repeat(32)]] : [] }));
      if (path === "/lock/given") return (atA.push(`${method} ${path}`), broken.on && failing === path ? Effect.fail(new CoreError("station_offline", "link gone")) : Effect.succeed({ bodies: [], chains: [] }));
      const asked = (calls as (...a: unknown[]) => Effect.Effect<unknown, CoreError>)(addr, method, path, ...rest);
      return path.startsWith("/lock?") || path === "/lock" ? Effect.map(asked, (x) => ({ ...(x as object), serves: ["person", "devices", "told", "heads", "bodies", "logs"] })) : asked;
    }) as typeof calls;
    await run(part.read(at));
    assert.ok(atA.some((p) => p.endsWith(failing)), atA.join());
    // Its head is the one held, but what the moved state is made of did not come whole: read again.
    atA.length = 0;
    broken.on = false;
    await run(part.resumed!(at));
    assert.ok(atA.some((p) => p.startsWith("GET /lock?")), `${failing}: read again, ${atA.join()}`);
    // Answered 200, but with none of the log it says it keeps: read again still.
    atA.length = 0;
    await run(part.resumed!(at));
    assert.ok(atA.some((p) => p.startsWith("GET /lock?")) && atA.includes("POST /lock/given"), `${failing}: given short, read again, ${atA.join()}`);
    // Nothing it keeps lacked here (a moved workspace given whole: test/lock-handover-crowd-reads.test.ts): it stands.
    claims.on = false;
    await run(part.resumed!(at));
    atA.length = 0;
    await run(part.resumed!(at));
    assert.deepEqual(atA.filter((p) => p.startsWith("GET /lock")), [], `${failing}: stands, ${atA.join()}`);
  }
});

// Two reads of a station's lock at once: only the latest begun stands as it ends, so one begun before it that ends
// after does not make a read that failed stand (its stream going on reads it again).
test("a station's lock read begun before another and ending after it does not make that one stand", async () => {
  const { inner, atA, run } = await setUp();
  const part = lockPart(inner);
  const at = `ws/${A}`;
  const calls = inner.stations.requests.call;
  /// The first read's heads held until let go, then whole; the second's failing.
  const first = Deferred.makeUnsafe<void>();
  let heads = 0;
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, ...rest: unknown[]) => {
    if (path === "/lock/heads") {
      atA.push(`${method} ${path}`);
      const n = ++heads;
      return n === 1 ? Effect.andThen(Deferred.await(first), Effect.succeed({ bodies: [], lacking: [], logs: [] })) : n === 2 ? Effect.fail(new CoreError("station_offline", "link gone")) : Effect.succeed({ bodies: [], lacking: [], logs: [] });
    }
    const asked = (calls as (...a: unknown[]) => Effect.Effect<unknown, CoreError>)(addr, method, path, ...rest);
    return path.startsWith("/lock?") || path === "/lock" ? Effect.map(asked, (x) => ({ ...(x as object), serves: ["person", "devices", "told", "heads", "bodies", "logs"] })) : asked;
  }) as typeof calls;
  // The first read, its heads held.
  inner.runner.fork(part.read(at));
  await run(Effect.sleep(100));
  assert.equal(heads, 1);
  // The second, begun after it: its heads fail (it does not stand).
  inner.runner.fork(part.read(at));
  await run(Effect.sleep(100));
  assert.equal(heads, 2);
  // The first ends now, whole.
  Deferred.doneUnsafe(first, Effect.void);
  await run(Effect.sleep(1000));
  atA.length = 0;
  await run(part.resumed!(at));
  assert.ok(atA.some((p) => p.startsWith("GET /lock?")), `read again: ${atA.join()}`);
  // That read whole: it stands.
  atA.length = 0;
  await run(part.resumed!(at));
  assert.deepEqual(atA.filter((p) => p.startsWith("GET /lock")), [], atA.join());
});

// A `lock` event lets the station's read go as it is told, not as the read it queues runs: that read dropped with the
// link (`scheduler.drop`, the workspace switched from), the stream's place already past the event, its stream going on
// reads it again (a moved workspace's change in a member's log alone leaves the head the same).
test("a lock event whose queued read is dropped leaves the station's read not standing as its stream goes on", async () => {
  const { inner, atA, run } = await setUp();
  const part = lockPart(inner);
  const at = `ws/${A}`;
  await run(part.read(at));
  // It stands: nothing read as its stream goes on.
  atA.length = 0;
  await run(part.resumed!(at));
  assert.deepEqual(atA.filter((p) => p.startsWith("GET /lock")), [], atA.join());
  // Told; its read queued, dropped before it runs.
  const lane = { held: true };
  const enqueue = inner.scheduler.enqueue.bind(inner.scheduler);
  inner.scheduler.enqueue = ((l: string, key: string, ...rest: unknown[]) => (lane.held && l === at && key.startsWith("lock/") ? Deferred.makeUnsafe<void, CoreError>() : (enqueue as (...a: unknown[]) => Deferred.Deferred<void, CoreError>)(l, key, ...rest))) as typeof inner.scheduler.enqueue;
  part.event(at, "lock", { workspace: "ws" }, undefined, false);
  lane.held = false;
  await run(Effect.sleep(1000));
  assert.deepEqual(atA.filter((p) => p.startsWith("GET /lock")), [], "the queued read never ran");
  await run(part.resumed!(at));
  assert.ok(atA.some((p) => p.startsWith("GET /lock?")), `read again: ${atA.join()}`);
});
