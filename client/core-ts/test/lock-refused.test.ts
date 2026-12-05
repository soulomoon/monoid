// An entry a station of the lock refuses on the lock it keeps (views/lock.ts `Lock.append`, `#refusedBy`, `#lost`): its
// 409 (station/src/mesh/serve.ts: another entry at the place, or the lock's rules), with no station taking it, is never
// sent to the cloud (sent, it took it where its chain was a place behind the station's, and the two forked; its POST
// unanswered, the call never answered). The station's lock is read again in the call's turn: another device's entry at
// its place, the entry is signed again after it and taken (lock-signs-again.test.ts says the rest of that); the read
// moving nothing (the lock's rules), it is the call's failure, `lock_refused` in the station's words. A station keeping
// another lock, or refusing this device, takes nothing: the entry is pending, the cloud not sent it (the cloud's taking
// it counts for nothing, views/lock.ts `Lock.append`). A station that takes it wins over another's
// refusal, whichever comes first: a refusal does not end the wait, and with another station silent it is the call's
// answer once the call's wait is over. Each case in a workspace of its own, locked, this device signing for its owner,
// on the test clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { type Entry, type Head, Signer, entryHash, next } from "../src/lock.ts";
import { CLOUD_WRITE_MS } from "../src/lock-pending.ts";
import { held, pendingHeld, read } from "../src/views/lock.ts";
import { call } from "./helpers.ts";
import { ME, PHONE, elsewhere, genesis, grant, rig } from "./lock-rig.ts";
import { jsonResponse } from "../src/testing.ts";
import { stationLater } from "./station-fixture.ts";

const A = "aa".repeat(32);
const B = "bb".repeat(32);
/// What a station says as it refuses an entry that disagrees with its chain (station/src/cloud/state.ts `takeLock`).
const FORK = "the entry disagrees with this station's lock (a fork)";
/// How long a call is given before it is said to have no answer.
const LIMIT_MS = 30_000;

type Rig = Awaited<ReturnType<typeof rig>>;

/// A station of the lock as station/src/mesh/serve.ts answers it, its refusals as the core has them (requests.ts
/// `httpError`: the code, the words, the status). `pending`: another device's entry, at the place this one signs, that
/// reaches it as this device's does (it read the chain before); `other`: the chain of another lock it keeps since;
/// `refuse`: what it answers every POST /lock; `delay`: how long it takes over a POST; `silent`: it answers no POST.
function station(first: Entry) {
  const chain: Entry[] = [first];
  const say = { pending: null as Entry | null, other: null as Entry[] | null, refuse: null as CoreError | null, delay: 0, silent: false };
  const headOf = (c: Entry[]): Head => ({ seq: c.length - 1, hash: entryHash(c.at(-1)!), genesis: entryHash(c[0]!) });
  const fork = () => Effect.fail(new CoreError("http_409", FORK, 409));
  const answer = (method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    const kept = say.other ?? chain;
    const serves = { takes: ["person"], serves: ["person", "devices", "told"] };
    if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
      const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
      return Effect.succeed({ head: headOf(kept), entries: kept.filter((e) => e.seq > after), ...serves });
    }
    if (method === "POST" && path === "/lock") {
      if (say.silent) return Effect.never;
      const take = Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        if (say.refuse !== null) return Effect.fail(say.refuse);
        if (say.pending !== null) {
          chain.push(say.pending);
          say.pending = null;
        }
        if (say.other !== null) return fork();
        let taken = 0;
        for (const e of (body as { entries: Entry[] }).entries) {
          if (e.seq < chain.length) {
            if (entryHash(chain[e.seq]!) !== entryHash(e)) return fork();
          } else if (e.seq === chain.length) {
            chain.push(e);
            taken++;
          }
        }
        return Effect.succeed({ taken, head: headOf(chain) });
      });
      return say.delay > 0 ? Effect.andThen(Effect.sleep(say.delay), take) : take;
    }
    if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
    if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
    if (method === "POST" && path === "/lock/person") return Effect.succeed({ taken: 1 });
    return Effect.fail(new CoreError("http_404", "no route", 404));
  };
  return { chain, say, head: () => headOf(chain), answer };
}

/// A locked workspace `ws` (s1 the owner, this device its app; s2 a member with a phone), its stations `ids` serving it,
/// the lock read and held. `cloud.posted`: the entries the cloud was sent since; `cloud.hang`: its POST /lock left
/// unanswered.
async function setUp(ids: string[]) {
  const g = grant();
  let me: Signer | null = null;
  const r = await rig((signer) => ((me = signer), { ws: genesis("ws", signer, true, ids.map((key, i) => ({ key, name: `s${i}` })), g.keys, ME, [{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }]) }), undefined, ids);
  const inner = r.core.inner;
  const stations = new Map(ids.map((id) => [id, station(r.cloud.chains.get("ws")![0]!)]));
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    const st = ws === "ws" ? stations.get(id!) : undefined;
    if (st !== undefined && path.startsWith("/lock")) return st.answer(method, path, body);
    return (original as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>) => {
    let done = false;
    let failed: unknown;
    let out: X | undefined;
    inner.runner.fork(Effect.match(e, { onSuccess: (x) => { out = x; done = true; }, onFailure: (f) => { failed = f; done = true; } }));
    await r.host.time.passUntil(5000, () => done);
    assert.ok(done, "no answer");
    if (failed !== undefined) throw failed;
    return out as X;
  };
  // (its key of its person's lock made before, as lock-stations.test.ts's setUp does)
  await run(inner.adb.personal().makeKey());
  await run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.seq, 0);
  const cloud = { posted: 0, hang: false, refuse: null as { status: number; code: string; message: string } | null, before: null as (() => void) | null };
  stationLater(r.host, (req) => {
    if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/workspaces/ws/lock") return undefined;
    cloud.posted++;
    if (cloud.before !== null) {
      const fn = cloud.before;
      cloud.before = null;
      fn();
    }
    if (cloud.hang) return new Promise(() => {});
    if (cloud.refuse !== null) {
      const ref = cloud.refuse;
      return Promise.resolve(jsonResponse(ref.status, { error: ref.code, message: ref.message }));
    }
    return undefined;
  });
  // Another device's entry at the place this one signs next.
  const another = () => me!.sign(next("ws", stations.get(ids[0]!)!.head(), 1001, "member", { sub: "s3", email: "c@x.com", role: "member" }));
  return { r, inner, stations, cloud, another };
}

/// Steps the clock 10 ms at a time until `done()` says, or LIMIT_MS: the time it took, or null.
async function until(r: Rig, done: () => boolean): Promise<number | null> {
  const t0 = r.host.nowMs();
  while (r.host.nowMs() - t0 < LIMIT_MS) {
    await r.host.time.pass(10);
    if (done()) return r.host.nowMs() - t0;
  }
  return null;
}

/// A call made as the app makes it, on its own connection: how long it took (null: none by LIMIT_MS), its answer.
let callId = 9000;
async function timedCall(r: Rig, name: string, params: Record<string, unknown>) {
  const ui = r.core.connect();
  const id = ++callId;
  let answer: Record<string, unknown> | undefined;
  call(r.core, ui, id, name, params);
  const ms = await until(r, () => {
    for (const [, m] of r.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      if (msg.id === id && ("ok" in msg || "error" in msg)) answer = msg;
    }
    return answer !== undefined;
  });
  return { ms, answer };
}

const removePhone = (r: Rig) => timedCall(r, "lock.removeDevice", { workspace: "ws", device: PHONE });
const said = (what: string, ms: number | null, answer: Record<string, unknown> | undefined) => `${what}: after ${ms} ms, ${JSON.stringify(answer ?? null)}`;
/// What a station says as its lock's rules refuse an entry (a 409 that no other entry at its place explains).
const RULES = "the lock's rules refuse it";
/// The call refused in the station's words.
function refused(what: string, ms: number | null, answer: Record<string, unknown> | undefined, words = FORK) {
  assert.ok(answer !== undefined && "error" in answer, said(what, ms, answer));
  const e = answer.error as { code: string; message: string };
  assert.deepEqual([e.code, e.message], ["lock_refused", words], said(what, ms, answer));
}
const removedLast = (c: Entry[]) => c.at(-1)!.kind === "device.remove" && (c.at(-1)!.body as { id: string }).id === PHONE;

test("an entry cloud CAS refuses (another device's at its place): 1-RTT 409 chain verified, signed again after that entry, committed to cloud and brought to station", async (t) => {
  const { r, inner, stations, cloud, another } = await setUp([A]);
  const st = stations.get(A)!;
  cloud.before = () => {
    const e = another();
    r.cloud.chains.set("ws", [...r.cloud.chains.get("ws")!, e]);
    st.chain.push(e);
  };
  const { ms, answer } = await removePhone(r);
  t.diagnostic(`answered after ${ms} ms`);
  assert.ok(answer !== undefined && "ok" in answer, said("removeDevice", ms, answer));
  assert.equal(st.chain.length, 3);
  assert.ok(removedLast(st.chain) && st.chain.at(-1)!.seq === 2, "signed after the other device's entry, brought to station");
  assert.deepEqual(held(inner, "ws")!.entries.map(entryHash), st.chain.map(entryHash), "held as cloud and station keep it");
  assert.equal(cloud.posted, 2, "first attempt hit 409 conflict, second committed linearly");
  assert.ok(removedLast(r.cloud.chains.get("ws")!) && r.cloud.chains.get("ws")!.length === 3);
});

test("refused by cloud rules (unmoved): fails immediately with lock_refused, zero pending", async (t) => {
  const { r, stations, cloud } = await setUp([A]);
  cloud.refuse = { status: 409, code: "lock_refused", message: RULES };
  const { ms, answer } = await removePhone(r);
  t.diagnostic(`refused after ${ms} ms`);
  assert.notEqual(ms, null, `no answer in ${LIMIT_MS} ms`);
  refused("removeDevice, cloud rules refusal", ms, answer, "lock_refused");
  assert.ok(ms! <= 50, `answered after ${ms} ms`);
  assert.equal(cloud.posted, 1);
  assert.equal(pendingHeld(r.core.inner, "ws").length, 0);
  assert.equal(stations.get(A)!.chain.length, 1, "station never received refused entry");
});

test("cloud unavailable (503) or hanging past CLOUD_WRITE_MS: fails closed with zero pending", async (t) => {
  // 503 unavailable
  const w1 = await setUp([A]);
  w1.cloud.refuse = { status: 503, code: "unavailable", message: "cloud down" };
  const r1 = await removePhone(w1.r);
  assert.ok(r1.answer !== undefined && "error" in r1.answer, said("503", r1.ms, r1.answer));
  assert.equal(pendingHeld(w1.r.core.inner, "ws").length, 0, "no offline pending");
  assert.equal(held(w1.r.core.inner, "ws")!.entries.length, 1, "chain unchanged");

  // Hanging past CLOUD_WRITE_MS
  const w2 = await setUp([A]);
  w2.cloud.hang = true;
  const r2 = await removePhone(w2.r);
  t.diagnostic(`cloud hang failed after ${r2.ms} ms`);
  assert.ok(r2.answer !== undefined && "error" in r2.answer, said("hang", r2.ms, r2.answer));
  assert.ok(r2.ms! >= CLOUD_WRITE_MS - 3_500 && r2.ms! <= CLOUD_WRITE_MS + 1_000, `timed out near CLOUD_WRITE_MS (${r2.ms} ms)`);
  assert.equal(pendingHeld(w2.r.core.inner, "ws").length, 0, "no offline pending");
  assert.equal(held(w2.r.core.inner, "ws")!.entries.length, 1, "chain unchanged");
});

test("a station refusing for another reason (another lock kept since; lock_unconfirmed): cloud CAS still commits immediately with zero pending", async (t) => {
  for (const why of ["another lock", "lock_unconfirmed"]) {
    const { r, stations, cloud } = await setUp([A]);
    const st = stations.get(A)!;
    if (why === "another lock") st.say.other = [genesis("ws", elsewhere(), false)];
    else st.say.refuse = new CoreError("lock_unconfirmed", "this device is not on the lock its person bound in this workspace", 403);
    const { ms, answer } = await removePhone(r);
    t.diagnostic(`${why}: answered after ${ms} ms`);
    assert.ok(answer !== undefined && "ok" in answer, said(why, ms, answer));
    assert.equal((answer as { ok: { pending?: unknown } }).ok.pending, undefined, `${why}: committed via cloud CAS, not pending`);
    assert.equal(cloud.posted, 1, why);
    assert.equal(held(r.core.inner, "ws")!.entries.length, 2, `${why}: held immediately upon cloud CAS commit`);
    assert.equal(pendingHeld(r.core.inner, "ws").length, 0, `${why}: zero pending`);
  }
});

test("cloud CAS commits while one station is silent/slow and another is reachable: reachable station receives fast-path update", async (t) => {
  const { r, stations, cloud } = await setUp([A, B]);
  stations.get(B)!.say.silent = true;
  stations.get(A)!.say.delay = 100;
  const { ms, answer } = await removePhone(r);
  t.diagnostic(`answered after ${ms} ms`);
  assert.ok(answer !== undefined && "ok" in answer, said("fast-path A while B silent", ms, answer));
  assert.ok(removedLast(stations.get(A)!.chain), "A took fast-path update");
  assert.ok(ms! >= 100 && ms! <= 250, `answered after ${ms} ms`);
  assert.equal(cloud.posted, 1, "committed to cloud CAS first");
  assert.ok(removedLast(r.cloud.chains.get("ws")!));
});
