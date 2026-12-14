// The workspace lock's own calls a person waits on (views/lock.ts `run`: the page's `state`, a device taken out or
// renewed, the lock turned off; a device approved face to face, views/pair.ts `approve`) wait on its stations for ASKED_MS at most, all told (2026-11-12: with the one station
// asleep, each took 45 s, three waits of TAKEN_MS; with the cloud's reads unanswered too, none answered). Its station
// served the lock and then went silent (its machine asleep: asked, it neither answers nor closes), the cloud (a)
// answering everything, (b) leaving its reads unanswered: each answers within ASKED_MS, what it signed pending (no
// station took it: not held, not sent to the cloud, whose taking it would count for nothing). Stations that answer are still what takes the entry, the
// cloud not waited on: with the cloud down entirely a device is taken out at once, and the lock turned off after the
// person took 10 s over its prompt (the wait begins at the stations, not with the call). Each case in a workspace of
// its own, locked, this device signing for its owner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { type Entry, type Head, entryHash } from "../src/lock.ts";
import { CLOUD_WRITE_MS } from "../src/lock-pending.ts";
import { ASKED_MS, held, lockView, pendingHeld, read } from "../src/views/lock.ts";
import { serveTrusted, tryOne } from "../src/views/pair.ts";
import { call } from "./helpers.ts";
import { ME, PHONE, genesis, grant, pipe, rig } from "./lock-rig.ts";
import { stationLater } from "./station-fixture.ts";

/// The lock's one station.
const A = "aa".repeat(32);
/// A web page of the owner's, on the lock.
const WEB = "ef".repeat(32);
/// How long a call is given before it is said to have no answer.
const LIMIT_MS = 120_000;
/// Past ASKED_MS, what a call may take on this clock: it is stepped 10 ms at a time and an answer is seen at the end of
/// a step; what follows the wait (the entry's POST to the cloud, its answer, the call's answer to the UI) is answered
/// within the step the wait ends in here (each answered at 3000 ms), and may take a few more on a fixture that answers
/// a step later.
const SLACK_MS = 50;

type Rig = Awaited<ReturnType<typeof rig>>;

/// A station of the lock as station/src/mesh/serve.ts answers it (as lock-stations.test.ts's); `silent`: asked, it
/// never answers.
function station(first: Entry) {
  const chain: Entry[] = [first];
  const say = { silent: false };
  const head = (): Head => ({ seq: chain.length - 1, hash: entryHash(chain.at(-1)!), genesis: entryHash(chain[0]!) });
  const answer = (method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    if (say.silent) return Effect.never;
    const serves = { takes: ["person"], serves: ["person", "devices", "told"] };
    if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
      const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
      return Effect.succeed({ head: head(), entries: chain.filter((e) => e.seq > after), ...serves });
    }
    if (method === "POST" && path === "/lock") {
      for (const e of (body as { entries: Entry[] }).entries) if (e.seq === chain.length) chain.push(e);
      return Effect.succeed({ taken: 1, head: head() });
    }
    if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
    if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
    if (method === "POST" && path === "/lock/person") return Effect.succeed({ taken: 1 });
    return Effect.fail(new CoreError("http_404", "no route", 404));
  };
  return { chain, say, answer };
}

/// A locked workspace `ws` (s1 the owner, this device its app; s2 a member; `more` devices), its one station A serving
/// it, the lock read and held.
async function setUp(more: Record<string, unknown>[]) {
  const g = grant();
  const r = await rig((signer) => ({ ws: genesis("ws", signer, true, [{ key: A, name: "a" }], g.keys, ME, more) }), undefined, A);
  const inner = r.core.inner;
  const st = station(r.cloud.chains.get("ws")![0]!);
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id === A && path.startsWith("/lock")) return st.answer(method, path, body);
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
  return { r, inner, st, g };
}

/// The cloud from now on: "all" answered as the rig's does, "reads" its GETs never answered, "down" nothing answered.
function cloudAs(r: Rig, mode: "all" | "reads" | "down") {
  stationLater(r.host, (req) => (mode === "down" || (mode === "reads" && req.method === "GET") ? new Promise(() => {}) : undefined));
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
async function timedCall(r: Rig, name: string, params: Record<string, unknown>) {
  const ui = r.core.connect();
  const id = 9000;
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

/// The call answered, well, within `bound`.
function answeredWithin(what: string, ms: number | null, answer: Record<string, unknown> | undefined, bound: number) {
  assert.ok(ms !== null, `${what}: no answer after ${LIMIT_MS} ms`);
  assert.ok(answer !== undefined && "ok" in answer, `${what}: answered after ${ms} ms with ${JSON.stringify(answer?.error)}`);
  assert.ok(ms <= bound, `${what}: answered after ${ms} ms, more than ${bound}`);
}

/// What the call signed, committed via Cloud linear CAS even while the station is silent: on Cloud's chain and held
/// immediately, with zero pending entries.
function committedOn(what: string, r: Rig, inner: Rig["core"]["inner"], before: number, is: (e: Entry) => boolean) {
  assert.equal(r.cloud.chains.get("ws")!.length, before + 1, `${what}: committed to cloud CAS`);
  const h = held(inner, "ws")!;
  assert.equal(h.entries.length, before + 1, `${what}: held immediately after cloud CAS commit`);
  assert.equal(pendingHeld(inner, "ws").length, 0, `${what}: zero pending`);
  const e = h.entries.at(-1)!;
  assert.ok(is(e), `${what}: ${e.kind} ${JSON.stringify(e.body)}`);
}

const CONDITIONS = [
  { name: "(a) the cloud answering all", mode: "all" as const },
  { name: "(b) the cloud's reads unanswered", mode: "reads" as const },
];

const CALLS: { call: string; params: Record<string, unknown>; entry: ((e: Entry) => boolean) | null }[] = [
  { call: "lock.state", params: { workspace: "ws" }, entry: null },
  { call: "lock.removeDevice", params: { workspace: "ws", device: PHONE }, entry: (e) => e.kind === "device.remove" && (e.body as { id?: string }).id === PHONE },
  { call: "lock.renew", params: { workspace: "ws", device: WEB }, entry: (e) => e.kind === "device" && (e.body as { id?: string }).id === WEB },
  { call: "lock.disable", params: { workspace: "ws" }, entry: (e) => e.kind === "disable" },
];

for (const cond of CONDITIONS) {
  for (const c of CALLS) {
    test(`${c.call} answers within ASKED_MS, the lock's station silent, ${cond.name}`, async (t) => {
      const { r, inner, st } = await setUp([
        // (s2's phone, not on a lock of s2's own: taken out of the workspace's, `run`'s removeDevice past `onOwnLock`)
        { id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" },
        { id: WEB, sub: "s1", kind: "web", label: "web", exp: 2_000_000_000 },
      ]);
      cloudAs(r, cond.mode);
      st.say.silent = true;
      const before = r.cloud.chains.get("ws")!.length;
      const { ms, answer } = await timedCall(r, c.call, c.params);
      t.diagnostic(`${c.call}, ${cond.name}: ${ms} ms`);
      answeredWithin(`${c.call}, ${cond.name}`, ms, answer, ASKED_MS + SLACK_MS);
      if (c.entry !== null) committedOn(`${c.call}, ${cond.name}`, r, inner, before, c.entry);
      if (c.call === "lock.disable") assert.equal((lockView(inner, "ws") as { locked: boolean }).locked, false, "disabled immediately upon cloud CAS commit");
    });
  }

  test(`a device approved face to face answers within ASKED_MS, the lock's station silent, ${cond.name}`, async (t) => {
    // As lock-pair.test.ts's `met`: s2's phone, not on the lock, met over a stream of its own; the code shown read off
    // the prompt while the station still answers, then the station silent and the code typed.
    const { r, inner, st, g } = await setUp([]);
    const prompts = await r.watch({ topic: "lockPrompts" });
    const [trusted, phone] = await pipe();
    inner.runner.fork(serveTrusted(inner, PHONE, ME, trusted));
    const sign_key = "ed25519:" + "11".repeat(32);
    const hello = { t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", PHONE, "s2") }], kind: "app", label: "Pixel 8", sign_key };
    let first: unknown;
    inner.runner.fork(Effect.map(Effect.andThen(phone.send(hello), phone.next()), (m) => { first = m; }));
    await until(r, () => first !== undefined);
    assert.deepEqual(first, { t: "code", workspaces: ["ws"], v: 2 });
    const shown = (await prompts()).pairing;
    assert.equal(shown.length, 1);
    cloudAs(r, cond.mode);
    st.say.silent = true;
    const before = r.cloud.chains.get("ws")!.length;
    let out: { ok: unknown } | { err: unknown } | undefined;
    inner.runner.fork(Effect.map(Effect.result(tryOne(inner, { id: ME, d: phone, workspaces: ["ws"] } as never, PHONE, shown[0].code)), (x) => {
      out = x._tag === "Success" ? { ok: x.success } : { err: x.failure };
    }));
    const ms = await until(r, () => out !== undefined);
    const what = `approved face to face, ${cond.name}`;
    t.diagnostic(`${what}: ${ms} ms`);
    answeredWithin(what, ms, out === undefined ? undefined : "ok" in out ? { ok: out.ok } : { error: String((out.err as Error)?.message ?? out.err) }, ASKED_MS + SLACK_MS);
    assert.deepEqual((out as { ok: { approved: { workspaces: string[] } } }).ok.approved.workspaces, ["ws"], what);
    committedOn(what, r, inner, before, (e) => e.kind === "device" && (e.body as { id?: string; sign_key?: string }).id === PHONE && (e.body as { sign_key?: string }).sign_key === sign_key);
  });
}

test("the cloud losing its HTTP response after committing: GET /lock verifies commit and succeeds with zero pending", async (t) => {
  const { r, inner, st } = await setUp([{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }]);
  cloudAs(r, "all");
  st.say.silent = true;
  r.cloud.lose.posts = 1;
  const before = r.cloud.chains.get("ws")!.length;
  const { ms, answer } = await timedCall(r, "lock.removeDevice", { workspace: "ws", device: PHONE });
  t.diagnostic(`removeDevice, the cloud's answer lost: ${ms} ms`);
  assert.equal(r.cloud.lose.posts, 0, "lost response recovered via GET /lock verification");
  answeredWithin("removeDevice, the cloud's answer lost", ms, answer, ASKED_MS + SLACK_MS);
  committedOn("removeDevice, the cloud's answer lost", r, inner, before, (e) => e.kind === "device.remove" && (e.body as { id?: string }).id === PHONE);
});

test("cloud down entirely: lock mutations fail closed with zero pending and never deliver uncoordinated entries to stations", async (t) => {
  const { r, inner, st } = await setUp([{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }]);
  cloudAs(r, "down");
  const { ms, answer } = await timedCall(r, "lock.removeDevice", { workspace: "ws", device: PHONE });
  t.diagnostic(`removeDevice, the cloud down: ${ms} ms`);
  assert.ok(ms !== null && ms <= CLOUD_WRITE_MS + 5_000, `failed closed within bounded time (${ms} ms)`);
  assert.ok(answer !== undefined && "error" in answer, `must fail closed when cloud is down: ${JSON.stringify(answer)}`);
  assert.equal(st.chain.length, 1, "station did not receive uncoordinated entry");
  assert.equal(held(inner, "ws")?.head?.seq, 0, "local chain unchanged");
  assert.equal(pendingHeld(inner, "ws").length, 0, "no offline pending created");
});

test("lock.disable after a 10 s biometric prompt with cloud down fails closed without modifying station or queuing pending", async (t) => {
  const { r, inner, st } = await setUp([]);
  const ask = r.host.secureAsk!;
  r.host.secureAsk = (reason) => Effect.andThen(Effect.sleep(10_000), ask.call(r.host, reason));
  const asked = r.host.secureAsked.length;
  cloudAs(r, "down");
  const { ms, answer } = await timedCall(r, "lock.disable", { workspace: "ws" });
  t.diagnostic(`disable after a prompt of 10 s, the cloud down: ${ms} ms`);
  assert.equal(r.host.secureAsked.length, asked + 1, "the person was asked");
  assert.ok(ms !== null && ms >= 10_000, `waited for biometric prompt (${ms} ms)`);
  assert.ok(answer !== undefined && "error" in answer, `must fail closed when cloud is down: ${JSON.stringify(answer)}`);
  assert.equal(st.chain.length, 1, "station did not receive uncoordinated disable");
  assert.equal((lockView(inner, "ws") as { locked: boolean }).locked, true, "lock remains active");
  assert.equal(pendingHeld(inner, "ws").length, 0, "no offline pending created");
});

test("lock.renew on an unmoved chain refuses an app device as invalid_params without signing an entry", async () => {
  const { r, st } = await setUp([{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }]);
  const before = st.chain.length;
  const { answer } = await timedCall(r, "lock.renew", { workspace: "ws", device: PHONE });
  assert.equal((answer?.error as { code?: string } | undefined)?.code, "invalid_params");
  assert.match((answer?.error as { message?: string } | undefined)?.message ?? "", /only a web page's device runs out/);
  assert.equal(st.chain.length, before, "nothing signed or sent");
});

test("lock.disable does not race DELETE /lock against POST /lock, and retries with the full chain when cloud is behind", async () => {
  const { r, inner, st } = await setUp([{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }]);
  // First add a normal entry at the station alone so the cloud is 1 entry behind (e.g. another device's #toCloud still in flight).
  const prevAnswer = st.answer;
  let cleared = false;
  const origCall = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id === A && path.startsWith("/lock")) {
      if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after=")) && cleared) {
        return Effect.succeed({ head: null, entries: [], takes: ["person"], serves: ["person", "devices", "told"] });
      }
      return Effect.tap(prevAnswer(method, path, body), () => Effect.sync(() => {
        if (method === "POST" && path === "/lock" && st.chain.at(-1)?.kind === "disable") cleared = true;
      }));
    }
    return (origCall as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;

  // Intercept cloud /lock requests: count DELETEs, and enforce sequential seq check (409 lock_does_not_follow on gap with `{ entries }`).
  let deletes = 0;
  const posts: { seqs: number[]; cas: boolean; status: number }[] = [];
  const origFetch = r.host.fetch.bind(r.host);
  r.host.fetch = (req) => {
    if (/\/v1\/workspaces\/ws\/lock$/.test(req.url)) {
      if (req.method === "DELETE") {
        deletes++;
        return Effect.succeed({ status: 200, headers: [["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify({ ok: true })) });
      }
      if (req.method === "POST") {
        const parsed = JSON.parse(new TextDecoder().decode(req.body!)) as { entries: Entry[]; cas?: boolean };
        const kept = r.cloud.chains.get("ws") ?? [];
        const seqs = parsed.entries.map((e) => e.seq);
        const firstNew = parsed.entries.find((e) => e.seq >= kept.length);
        if (firstNew && firstNew.seq !== kept.length) {
          posts.push({ seqs, cas: Object.hasOwn(parsed, "cas"), status: 409 });
          return Effect.succeed({ status: 409, headers: [["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify({ error: "lock_does_not_follow", entries: kept })) });
        }
        for (const e of parsed.entries) if (e.seq === (r.cloud.chains.get("ws") ?? []).length) r.cloud.chains.set("ws", [...(r.cloud.chains.get("ws") ?? []), e]);
        posts.push({ seqs, cas: Object.hasOwn(parsed, "cas"), status: 200 });
        return Effect.succeed({ status: 200, headers: [["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify({ ok: true })) });
      }
    }
    return origFetch(req);
  };

  // Put seq 1 (device.remove) on the station and then drop seq 1 from cloud to simulate rolling-upgrade stale cloud.
  const rm = await timedCall(r, "lock.removeDevice", { workspace: "ws", device: PHONE });
  assert.equal(rm.answer?.error, undefined);
  await r.host.time.pass(200);
  r.cloud.chains.set("ws", r.cloud.chains.get("ws")!.slice(0, 1));
  posts.length = 0;

  const { answer } = await timedCall(r, "lock.disable", { workspace: "ws" });
  assert.equal(answer?.error, undefined);
  await r.host.time.pass(500);
  assert.equal(deletes, 0, "disabling the lock must not fire DELETE /lock when the station clears its active lock");
  assert.equal(posts.length, 2, `expected 409 then rolling-upgrade CAS catch-up retry, got ${JSON.stringify(posts)}`);
  assert.deepEqual(posts[0], { seqs: [2], cas: false, status: 409 });
  assert.deepEqual(posts[1], { seqs: [1, 2], cas: false, status: 200 });
  assert.equal(r.cloud.chains.get("ws")!.at(-1)?.kind, "disable", "cloud received the disable entry");
});
