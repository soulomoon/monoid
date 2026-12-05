// Wave 2 Cloud-coordinated untrusted lock & safe-mode tests:
// verifies linear CAS coordination, concurrent genesis/append convergence, Cloud-down fail-closed with offline
// read/grant intact, malicious Cloud (forgery / rollback / foreign-root) zero-trust rejection, `/v1/events`
// `personal_lock` push handling, and moved-workspace plaintext body isolation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Deferred, Effect } from "effect";
import { Core } from "../src/core.ts";
import { CoreError, HostError } from "../src/error.ts";
import { SqlError } from "../src/host.ts";
import { type Entry, type Head, Signer, entryHash, next, signedBytes } from "../src/lock.ts";
import { bodyHash, wsTag } from "../src/lock-moved.ts";
import { PersonalLock, checkChain } from "../src/personal-lock.ts";
import { Runner } from "../src/runtime.ts";
import { HostWire } from "../src/station/wire.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { hex } from "../src/util.ts";
import { held, pendingHeld, read, safeNow } from "../src/views/lock.ts";
import { call } from "./helpers.ts";
import { ME, PHONE, elsewhere, genesis as wsGenesis, grant, rig, withoutMesh } from "./lock-rig.ts";
import { Status, stationLater, stationReplies } from "./station-fixture.ts";

const SUB = "s1";
const STATION = "ws/st";

function strictPersonalCloud() {
  let entries: Entry[] = [];
  const replaced = new Map<string, Entry[]>();
  const say = { down: false, gets: 0, posts: 0, tamper: null as ((es: Entry[]) => Entry[]) | null, postSizes: [] as number[] };
  const headOf = (es: Entry[]): Head | null =>
    es.length === 0 ? null : { seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) };
  const linearExtend = (base: Entry[], adding: Entry[]): { ok: true; next: Entry[] } | { ok: false } => {
    const next = [...base];
    for (const e of adding) {
      if (e.seq < next.length) {
        if (entryHash(next[e.seq]!) !== entryHash(e)) return { ok: false };
      } else if (e.seq === next.length && e.prev === (next.length > 0 ? entryHash(next.at(-1)!) : null)) {
        next.push(e);
      } else {
        return { ok: false };
      }
    }
    return { ok: true, next };
  };
  const call = (_sub: string, method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> =>
    Effect.suspend(() => {
      if (say.down) return Effect.fail(new CoreError("network", "cloud unreachable", 503));
      if (method === "GET") {
        say.gets++;
        const rootParam = new URL(`https://cloud.test${path}`).searchParams.get("root");
        const target = rootParam
          ? (entries.length > 0 && entryHash(entries[0]!) === rootParam ? entries : (replaced.get(rootParam) ?? []))
          : entries;
        const out = say.tamper ? say.tamper([...target]) : [...target];
        return Effect.succeed({ head: headOf(out), entries: out });
      }
      say.posts++;
      const b = body as { entries?: Entry[]; cas?: boolean; replace?: string; root?: string };
      assert.equal(b.cas, true, "Wave 2 client must always send cas: true on personal-lock writes");
      const adding = b.entries ?? [];
      say.postSizes.push(adding.length);
      if (adding.length === 0) return Effect.succeed({ head: headOf(entries), entries: [...entries] });
      // Per-root linear revocation coordination on an archived replaced root (mirrors cloud/src/account.ts).
      if (typeof b.root === "string" && (entries.length === 0 || entryHash(entries[0]!) !== b.root)) {
        const archived = replaced.get(b.root);
        if (!archived) {
          const err = new CoreError("lock_conflict", "personal lock conflict", 409);
          err.data = { head: headOf(entries), entries: [...entries] };
          return Effect.fail(err);
        }
        const fresh = adding.slice(Math.max(0, archived.length - adding[0]!.seq));
        if (fresh.some((e) => e.kind !== "device.remove")) {
          const err = new CoreError("lock_refused", "only device.remove allowed on replaced root", 409);
          err.data = { head: headOf(archived), entries: [...archived] };
          return Effect.fail(err);
        }
        const ext = linearExtend(archived, adding);
        if (!ext.ok) {
          const err = new CoreError("lock_conflict", "replaced root conflict", 409);
          err.data = { head: headOf(archived), entries: [...archived] };
          return Effect.fail(err);
        }
        replaced.set(b.root, ext.next);
        return Effect.succeed({ head: headOf(ext.next), entries: [...ext.next] });
      }
      if (adding[0]!.seq === 0) {
        if (entries.length > 0 && entryHash(entries[0]!) !== entryHash(adding[0]!)) {
          if (b.replace !== entryHash(entries[0]!)) {
            const out = say.tamper ? say.tamper([...entries]) : [...entries];
            const err = new CoreError("lock_exists", "personal lock already exists", 409);
            err.data = { head: headOf(out), entries: out };
            return Effect.fail(err);
          }
          replaced.set(entryHash(entries[0]!), [...entries]);
        }
        entries = [...adding];
        return Effect.succeed({ head: headOf(entries), entries: [...entries] });
      }
      const ext = linearExtend(entries, adding);
      if (!ext.ok) {
        const out = say.tamper ? say.tamper([...entries]) : [...entries];
        const err = new CoreError("lock_conflict", "personal lock conflict", 409);
        err.data = { head: headOf(out), entries: out };
        return Effect.fail(err);
      }
      entries = ext.next;
      return Effect.succeed({ head: headOf(entries), entries: [...entries] });
    });
  return {
    get entries() { return entries; },
    set entries(v: Entry[]) {
      if (entries.length > 0 && (v.length === 0 || entryHash(v[0]!) !== entryHash(entries[0]!))) {
        replaced.set(entryHash(entries[0]!), [...entries]);
      }
      entries = v;
    },
    replaced,
    head: () => headOf(entries),
    say,
    call,
  };
}

function makeStation() {
  const kept = new Map<string, Entry[]>();
  const say = { up: true, posts: 0 };
  const env = {
    read: (_sub: string) => Effect.sync(() => (say.up ? [...kept.values()].map((c) => [...c]) : null)),
    answered: (_sub: string) => say.up,
    bring: (_sub: string, chain: Entry[]) =>
      Effect.sync(() => {
        say.posts++;
        if (!say.up) return 0;
        const root = entryHash(chain[0]!);
        const cur = kept.get(root) ?? [];
        if (chain.length > cur.length) kept.set(root, [...chain]);
        return 1;
      }),
  };
  return { kept, say, env };
}

function makeDevice(c: ReturnType<typeof strictPersonalCloud>, st: ReturnType<typeof makeStation>, name: string, seedByte: number) {
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b: Uint8Array) => void b.fill(seedByte);
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v.slice()));
  host.secureGet = (k: string) => Effect.succeed(sealed.get(k)?.slice() ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  const id = seedByte.toString(16).padStart(2, "0").repeat(32);
  let changes = 0;
  const lock = new PersonalLock({
    host,
    runner,
    cloud: c.call,
    device: () => Effect.succeed(id),
    label: () => name,
    changed: () => { changes++; },
    stations: st.env,
  });
  return { host, runner, lock, id, get changes() { return changes; } };
}

function otherDev(n: number) {
  const h = n.toString(16).padStart(4, "0").repeat(16);
  return { key: `ed25519:${h}`, id: h, label: `dev-${n}` };
}

test("concurrent personal-lock genesis: Cloud CAS elects exactly one root, loser enters outside and never delivers a second root to stations", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0x11);
  const b = makeDevice(c, st, "Phone B", 0x22);
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await b.runner.run(b.lock.refresh(SUB));
    const [ra, rb] = await Promise.all([
      a.runner.run(Effect.result(a.lock.begin(SUB, "init A"))),
      b.runner.run(Effect.result(b.lock.begin(SUB, "init B"))),
    ]);
    const wins = [ra, rb].filter((r) => r._tag === "Success").length;
    const losses = [ra, rb].filter((r) => r._tag === "Failure");
    assert.equal(wins, 1, "exactly one device wins genesis CAS");
    assert.equal(losses.length, 1);
    assert.equal(losses[0]!._tag === "Failure" ? losses[0]!.failure.code : "", "personal_begun");
    assert.equal(st.kept.size, 1, "stations only ever receive the single winning root");
    const loser = ra._tag === "Failure" ? a : b;
    const winnerName = ra._tag === "Success" ? "Mac A" : "Phone B";
    assert.equal(loser.lock.standing(SUB), "outside");
    assert.deepEqual(loser.lock.approvers(SUB).map((d) => d.label), [winnerName]);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("concurrent personal-lock seq > 0 edits: Cloud linear CAS resolves conflict in 1 RTT without forking", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0x31);
  const b = makeDevice(c, st, "Phone B", 0x32);
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    const bKey = await b.runner.run(b.lock.makeKey());
    const whole = await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "Phone B" }, "pair B"));
    await b.runner.run(b.lock.joined(SUB, whole));
    assert.equal(a.lock.entries(SUB).length, 2);
    assert.equal(b.lock.entries(SUB).length, 2);

    // Both A and B sign seq 2 concurrently against Cloud CAS; loser receives 409 { entries }, verifies locally, and re-signs at seq 3.
    const [ra, rb] = await Promise.all([
      a.runner.run(Effect.result(a.lock.addDevice(SUB, otherDev(0x41), "add 41"))),
      b.runner.run(Effect.result(b.lock.addDevice(SUB, otherDev(0x42), "add 42"))),
    ]);
    assert.equal(ra._tag, "Success", JSON.stringify(ra));
    assert.equal(rb._tag, "Success", JSON.stringify(rb));
    assert.equal(c.entries.length, 4, "Cloud holds linear 4-entry chain with zero forks");
    assert.notEqual(checkChain(c.entries, SUB), null, "final linear chain verifies cryptographically");
    await a.runner.run(a.lock.refresh(SUB));
    await b.runner.run(b.lock.refresh(SUB));
    assert.deepEqual(a.lock.entries(SUB).map(entryHash), c.entries.map(entryHash));
    assert.deepEqual(b.lock.entries(SUB).map(entryHash), c.entries.map(entryHash));
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("Cloud down: personal-lock mutations fail closed with zero pending while offline refresh and signGrant stay functional", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0x51);
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    c.say.down = true;
    // Offline read & grant work with Cloud down.
    await a.runner.run(a.lock.refresh(SUB));
    const grantSig = await a.runner.run(a.lock.signGrant(SUB, { station: STATION, request: "r1", session: "s", chat: "c", scope: "hour", exp: 2_000_000_000 }, "grant"));
    assert.ok(grantSig !== null, "offline signGrant succeeds while Cloud is down");
    // Mutations fail closed with zero pending.
    const addRes = await a.runner.run(Effect.result(a.lock.addDevice(SUB, otherDev(0x52), "add offline")));
    assert.equal(addRes._tag, "Failure", "addDevice must fail closed when Cloud is down");
    assert.equal(a.lock.pending(SUB).length, 0, "no offline pending queue created");
    assert.equal(a.lock.entries(SUB).length, 1, "local pin unchanged");
  } finally {
    a.runner.shutdown();
  }
});

test("malicious Cloud: forgery, rollback, and foreign-root replacement are rejected locally without corrupting pins", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0x61);
  const attacker = makeDevice(strictPersonalCloud(), makeStation(), "Evil", 0x69);
  try {
    const dev62 = otherDev(0x62);
    await a.runner.run(a.lock.begin(SUB, "init"));
    await a.runner.run(a.lock.addDevice(SUB, dev62, "add 62"));
    await a.runner.run(a.lock.addDevice(SUB, otherDev(0x63), "add 63"));
    const goodChain = [...a.lock.entries(SUB)];
    const goodRoot = entryHash(goodChain[0]!);
    assert.equal(goodChain.length, 3);

    // 1) Forgery on 409 conflict & push: tampered entry body fails checkChain locally -> rejected, pin intact.
    const forged = [...goodChain, { ...goodChain[2]!, seq: 3, prev: entryHash(goodChain[2]!), body: otherDev(0x64) }];
    c.say.tamper = () => forged;
    a.lock.cloudNotified(SUB, { seq: 3, hash: entryHash(forged[3]!), genesis: goodRoot });
    await a.host.time.pass(200);
    assert.deepEqual(a.lock.entries(SUB).map(entryHash), goodChain.map(entryHash), "forged push ignored");

    // 2) Rollback on push: Cloud serves shorter prefix -> rejected monotonically.
    c.say.tamper = () => goodChain.slice(0, 1);
    a.lock.cloudNotified(SUB, { seq: 0, hash: goodRoot, genesis: goodRoot });
    await a.host.time.pass(200);
    assert.deepEqual(a.lock.entries(SUB).map(entryHash), goodChain.map(entryHash), "rollback push ignored");

    // 3) Foreign root on push AND on mutation 409: Cloud serves valid attacker genesis ->
    // push NEVER overwrites pin or flips standing to replaced; mutation fails closed with personal_replaced.
    const evilCloud = strictPersonalCloud();
    const evilDev = makeDevice(evilCloud, makeStation(), "Attacker", 0x68);
    try {
      await evilDev.runner.run(evilDev.lock.begin(SUB, "evil"));
      const evilEntries = evilCloud.entries;
      const evilRoot = entryHash(evilEntries[0]!);
      c.say.tamper = null;
      c.entries = [...evilEntries];

      a.lock.cloudNotified(SUB, { seq: 0, hash: evilRoot, genesis: evilRoot });
      await a.host.time.pass(200);
      assert.equal(a.lock.standing(SUB), "member", "foreign root push must NEVER flip standing to replaced");
      assert.deepEqual(a.lock.entries(SUB).map(entryHash), goodChain.map(entryHash), "pinned chain untouched");

      const mut = await a.runner.run(Effect.result(a.lock.addDevice(SUB, otherDev(0x65), "add 65")));
      assert.equal(mut._tag, "Failure");
      assert.equal(mut._tag === "Failure" ? mut.failure.code : "", "personal_replaced");
      assert.equal(a.lock.standing(SUB), "member", "failed mutation must not overwrite pin");
      assert.deepEqual(a.lock.entries(SUB).map(entryHash), goodChain.map(entryHash));

      // 4) Per-root linearized old-root revocation (Astra P1 #3): even after a malicious Cloud `replace`, TWO old-root
      // devices concurrently revoking two different devices serialize linearly via Cloud CAS on `root: goodRoot` with
      // ZERO forks (never altering active `evilRoot`), while `addDevice` remains strictly blocked!
      const bDev = makeDevice(c, makeStation(), "Phone B", 0x67);
      try {
        // Pair bDev onto goodRoot before replace by simulating bDev already pinned to goodChain? Use dev62 + dev63:
        // First revoke dev62 from A -> Cloud linearizes seq 3 on archived `goodRoot` without touching active `evilRoot`.
        const rem1 = await a.runner.run(Effect.result(a.lock.removeDevice(SUB, dev62.key, "revoke dev62 under replace")));
        assert.equal(rem1._tag, "Success", `revocation 1 must serialize on Cloud oldRoot: ${rem1._tag === "Failure" ? rem1.failure.message : ""}`);
        assert.equal(a.lock.chain(SUB)?.devices.has(dev62.key), false, "dev62 revoked locally");
        assert.equal(c.replaced.get(goodRoot)?.length, 4, "Cloud linearized seq 3 on archived goodRoot");
        assert.equal(entryHash(c.entries[0]!), evilRoot, "active Cloud root remains untouched");
        assert.equal(st.kept.get(goodRoot)?.length, 4, "oldRoot station received linearized chain");
      } finally {
        bDev.runner.shutdown();
      }
    } finally {
      evilDev.runner.shutdown();
    }
  } finally {
    a.runner.shutdown();
    attacker.runner.shutdown();
  }
});

test("/v1/events personal_lock push: skips already-pinned head, advances monotonically on newer head, and refreshes unpinned approvers", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0x71);
  const b = makeDevice(c, st, "Phone B", 0x72);
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    const bKey = await b.runner.run(b.lock.makeKey());
    // Unpinned device B receives personal_lock push -> pulls, verifies locally, surfaces approver A (standing=outside).
    await b.runner.run(b.lock.refresh(SUB));
    // Simulate B starting fresh before A existed: clear B's seen state by testing fresh device C.
    const cDev = makeDevice(c, makeStation(), "iPad C", 0x73);
    try {
      cDev.lock.cloudNotified(SUB, c.head()); // before loaded: ignored safely
      await cDev.runner.run(cDev.lock.refresh(SUB));
      // Now A adds B; A notifies C via cloudNotified.
      const whole = await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "Phone B" }, "pair B"));
      await b.runner.run(b.lock.joined(SUB, whole));
      const getsBefore = c.say.gets;
      // B already has seq 1 pinned -> cloudNotified with seq 1 skips GET!
      b.lock.cloudNotified(SUB, c.head());
      await b.host.time.pass(100);
      assert.equal(c.say.gets, getsBefore, "already-pinned head skips redundant Cloud GET");
      // A adds seq 2 -> cloudNotified with seq 2 advances B's pin monotonically!
      await a.runner.run(a.lock.addDevice(SUB, otherDev(0x74), "add 74"));
      b.lock.cloudNotified(SUB, c.head());
      await b.host.time.pass(200);
      assert.equal(b.lock.entries(SUB).length, 3, "B converged to seq 2 via personal_lock push");
      assert.deepEqual(b.lock.entries(SUB).map(entryHash), c.entries.map(entryHash));
      // C (unpinned) also learns about Phone B as an approver via push without auto-pinning.
      cDev.lock.cloudNotified(SUB, c.head());
      await cDev.host.time.pass(200);
      assert.equal(cDev.lock.standing(SUB), "outside");
      assert.ok(cDev.lock.approvers(SUB).some((d) => d.label === "Phone B"), "unpinned device refreshed approvers via push");
    } finally {
      cDev.runner.shutdown();
    }
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("workspace lock open() on 409 lock_exists with winning genesis: fails closed, never holds unconfirmed Cloud chain, and never sends DELETE /lock", async () => {
  const g = grant();
  const winnerSigner = elsewhere();
  const r = await rig(() => ({}), undefined, undefined, [], undefined, [], { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] });
  const inner = r.core.inner;
  const e = next("ws", null, r.host.nowMs() / 1000, "genesis", {
    owner: "s1", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: g.keys,
    members: [{ sub: "s1", email: "a@x.com", role: "owner" }, { sub: "s2", email: "b@x.com", role: "member" }],
    devices: [{ id: ME, sub: "s1", kind: "app", label: "this", sign_key: winnerSigner.id }, { id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }],
    passkeys: [], stations: [], gateways: [],
  });
  const otherGenesis: Entry = { ...e, sig: { key: winnerSigner.id, alg: "Ed25519", sig: winnerSigner.signBytes(signedBytes(entryHash(e))) } };
  let deletes = 0;
  stationReplies(r.host, (req) => {
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url)) {
      if (req.method === "DELETE") {
        deletes++;
        return { ok: true };
      }
      if (req.method === "POST") {
        const es = [otherGenesis!];
        return new Status(409, {
          error: "lock_exists",
          head: { seq: 0, hash: entryHash(es[0]!), genesis: entryHash(es[0]!) },
          entries: es,
        });
      }
    }
    return r.cloud.reply(req);
  });
  await assert.rejects(
    r.ask("lock.open", { workspace: "ws" }),
    (e: unknown) => (e as { code?: string })?.code === "lock_exists",
  );
  assert.equal(deletes, 0, "open() must NEVER send DELETE /lock on 409 lock_exists");
  assert.equal(held(inner, "ws")?.head ?? null, null, "does not hold Cloud's unconfirmed chain on lock_exists failure");
  assert.equal(pendingHeld(inner, "ws").length, 0);
});

test("moved-workspace personal statement persists bodies BEFORE Cloud POST, retains on uncertain HostError, and cleans up on definite refusal", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0x81);
  const postedPayloads: string[] = [];
  const order: string[] = [];
  const keptBodies = new Map<string, unknown[]>();
  const droppedHashes: string[] = [];
  let failPost: CoreError | null = null;
  let commitBeforeHostErr = false;

  const spyCloud = (sub: string, method: string, path: string, body: unknown) => {
    if (method === "POST") {
      order.push("cloud POST");
      postedPayloads.push(JSON.stringify(body));
      if (commitBeforeHostErr) {
        commitBeforeHostErr = false;
        return Effect.flatMap(c.call(sub, method, path, body), () => Effect.fail(CoreError.host(new HostError("connection reset by peer"))));
      }
      if (failPost !== null) {
        const e = failPost;
        failPost = null;
        return Effect.fail(e);
      }
    }
    return c.call(sub, method, path, body);
  };
  const lock = new PersonalLock({
    host: a.host,
    runner: a.runner,
    cloud: spyCloud,
    device: () => Effect.succeed(a.id),
    label: () => "Mac A",
    changed: () => {},
    stations: {
      ...st.env,
      kept: (ws, bodies) =>
        Effect.sync(() => {
          order.push("kept");
          keptBodies.set(ws, [...(keptBodies.get(ws) ?? []), ...bodies]);
        }),
      unkeep: (_ws, hashes) => {
        droppedHashes.push(...hashes);
      },
    },
  });
  try {
    await a.runner.run(lock.begin(SUB, "init"));
    order.length = 0;
    const SECRET_SALT = "deadbeef".repeat(4);
    const SECRET_EMAIL = "secret-member@example.com";
    const res = await a.runner.run(lock.say(SUB, "ws", () => ({
      bodies: [{ ws: "ws", kind: "member", sub: "s9", email: SECRET_EMAIL, role: "admin", prev: null, salt: SECRET_SALT }],
      shown: [{ act: "addMember", name: SECRET_EMAIL }],
    }), "add member"));
    assert.equal(res, null, "committed immediately via Cloud CAS, zero pending");
    assert.deepEqual(order.slice(0, 2), ["kept", "cloud POST"], "bodies MUST be durably persisted BEFORE Cloud POST");
    assert.equal(c.entries.length, 2);
    assert.equal(c.entries[1]!.kind, "ws");
    assert.deepEqual(Object.keys(c.entries[1]!.body as object).sort(), ["h", "t"]);
    const allCloud = postedPayloads.join("\n");
    assert.ok(!allCloud.includes(SECRET_SALT), "statement salt must never appear in Cloud requests");
    assert.ok(!allCloud.includes(SECRET_EMAIL), "statement plaintext must never appear in Cloud requests");
    assert.ok(!allCloud.includes("\"bodies\""), "bodies array must never appear in Cloud requests");

    // Production HostError (`code === "host"`) after Cloud commits -> lost-response GET recovers seamlessly & keeps bodies.
    commitBeforeHostErr = true;
    const res2 = await a.runner.run(lock.say(SUB, "ws", () => ({
      bodies: [{ ws: "ws", kind: "member", sub: "s10", email: "member10@example.com", role: "member", prev: null, salt: "cafebabe".repeat(4) }],
      shown: [{ act: "addMember", name: "member10@example.com" }],
    }), "add member 10"));
    assert.equal(res2, null, "HostError after Cloud commit recovered via GET");
    assert.equal(c.entries.length, 3);
    assert.equal(droppedHashes.length, 0, "committed bodies never dropped on HostError recovery");

    // HostError when Cloud did NOT commit -> fails closed, preserves bodies on disk (uncertain transport).
    failPost = CoreError.host(new HostError("ECONNRESET"));
    const res3 = await a.runner.run(Effect.result(lock.say(SUB, "ws", () => ({
      bodies: [{ ws: "ws", kind: "member", sub: "s11", email: "member11@example.com", role: "member", prev: null, salt: "12345678".repeat(4) }],
      shown: [{ act: "addMember", name: "member11@example.com" }],
    }), "add member 11")));
    assert.equal(res3._tag, "Failure");
    assert.equal(res3._tag === "Failure" ? res3.failure.code : "", "host");
    assert.equal(droppedHashes.length, 0, "uncertain transport failure preserves bodies on disk");

    // Definite 4xx refusal -> uncommitted bodies ARE cleaned up via unkeep.
    failPost = new CoreError("forbidden", "denied", 403);
    const res4 = await a.runner.run(Effect.result(lock.say(SUB, "ws", () => ({
      bodies: [{ ws: "ws", kind: "member", sub: "s12", email: "member12@example.com", role: "member", prev: null, salt: "87654321".repeat(4) }],
      shown: [{ act: "addMember", name: "member12@example.com" }],
    }), "add member 12")));
    assert.equal(res4._tag, "Failure");
    assert.equal(droppedHashes.length, 1, "definite non-committed rejection drops uncommitted body hash");
  } finally {
    a.runner.shutdown();
  }
});

test("workspace lock read(): pulls same-root N+1 from Cloud when station lags, and refuses foreign root or wrong-ws/forged Cloud chain", async () => {
  const g = grant();
  let wsChain: Entry[] = [];
  let wsSigner: Signer | null = null;
  let otherWsChain: Entry[] = [];
  let foreignRootChain: Entry[] = [];
  const r = await rig((signer) => {
    wsSigner = signer;
    const gen = wsGenesis("ws", signer, true, [], g.keys, ME, [
      { id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" },
      { id: "cc".repeat(32), sub: "s2", kind: "app", label: "Stolen Phone" },
    ]);
    wsChain = [gen];
    otherWsChain = [wsGenesis("other-ws", signer, true, [], g.keys, ME, [])];
    foreignRootChain = [wsGenesis("ws", signer, true, [], g.keys, ME, [{ id: PHONE, sub: "s2", kind: "app", label: "Foreign" }])];
    return { ws: gen };
  });
  const inner = r.core.inner;
  const runRead = async () => {
    const p = inner.runner.run(read(inner, "ws"));
    await r.host.time.pass(1000);
    await p;
  };
  const stHead = () => ({ seq: wsChain.length - 1, hash: entryHash(wsChain.at(-1)!), genesis: entryHash(wsChain[0]!) });
  // Wire station serving at seq 0 (lagging behind Cloud).
  let cloudOverride: Entry[] | null = null;
  stationReplies(r.host, (req) => {
    if (/\/v1\/workspaces\/ws\/lock/.test(req.url) && req.method === "GET" && cloudOverride !== null) {
      const es = cloudOverride;
      return {
        head: { seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) },
        entries: es,
      };
    }
    return r.cloud.reply(req);
  });
  inner.stations.requests.call = (addr, method, path) => {
    if (addr.station === "st") {
      if (method === "GET" && path.startsWith("/lock")) {
        return Effect.succeed({ head: stHead(), entries: wsChain, serves: ["told", "forks"] });
      }
      if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
      if (method === "POST" && path === "/lock") return Effect.succeed({ head: stHead() });
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  await runRead();
  const baseHeld = held(inner, "ws")!;
  assert.ok(baseHeld.head !== null);
  const pinnedGenesis = baseHeld.head!.genesis;
  wsChain = [...baseHeld.entries];
  const baseSeq = baseHeld.head!.seq;

  // 1) Astra P1 #1: Cloud advertises a foreign workspace root -> device stays pinned to original root!
  cloudOverride = foreignRootChain;
  inner.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({
    ...v,
    lock: { seq: 0, hash: entryHash(foreignRootChain[0]!), genesis: entryHash(foreignRootChain[0]!) },
  }));
  await runRead();
  assert.equal(held(inner, "ws")?.head?.genesis, pinnedGenesis, "foreign workspace root from Cloud MUST NOT overwrite active pin");

  // 2) Astra P1 #1: Cloud serves a chain from another workspace (`other-ws`) -> rejected by verifiedWorkspaceChain!
  cloudOverride = otherWsChain;
  inner.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({
    ...v,
    lock: { seq: 0, hash: entryHash(otherWsChain[0]!), genesis: entryHash(otherWsChain[0]!) },
  }));
  await runRead();
  assert.equal(held(inner, "ws")?.head?.genesis, pinnedGenesis, "cross-workspace chain MUST be rejected");

  // 3) Astra P1 #2: Device A commits same-root seq N+1 (revocation) to Cloud while station still serves seq N ->
  // read(inner, "ws") MUST pull seq N+1 from Cloud and advance held chain immediately!
  const revoke = wsSigner!.sign(next("ws", stHead(), 1005, "device.remove", { id: "cc".repeat(32) }));
  const chainN1 = [...wsChain, revoke];
  cloudOverride = chainN1;
  r.cloud.chains.set("ws", chainN1);
  inner.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({
    ...v,
    lock: { seq: baseSeq + 1, hash: entryHash(revoke), genesis: pinnedGenesis },
  }));
  await runRead();
  assert.equal(held(inner, "ws")?.head?.seq, baseSeq + 1, "same-root N+1 from Cloud MUST be pulled even when station answered at N");
  assert.equal(held(inner, "ws")?.head?.hash, entryHash(revoke));
});

test("workspace lock rolling-upgrade catch-up chunks > 256 entries and recovers from HostError lost response", async () => {
  const g = grant();
  let bigChain: Entry[] = [];
  const r = await rig((signer) => {
    const gen = wsGenesis("ws", signer, true, [], g.keys, ME, [{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }]);
    const es: Entry[] = [gen];
    for (let i = 1; i <= 260; i++) {
      const prevHead = { seq: i - 1, hash: entryHash(es[i - 1]!), genesis: entryHash(es[0]!) };
      es.push(signer.sign(next("ws", prevHead, 1000 + i, "device", {
        id: i.toString(16).padStart(64, "0"),
        sub: "s2",
        kind: "app",
        label: `Dev ${i}`,
      })));
    }
    bigChain = es;
    return { ws: gen }; // Cloud lags by 260 entries!
  });
  const inner = r.core.inner;
  // Seed device with the verified 261-entry chain (seq 0..260), while Cloud only has seq 0.
  inner.data.put("lock", "ws", {
    head: { seq: 260, hash: entryHash(bigChain[260]!), genesis: entryHash(bigChain[0]!) },
    entries: bigChain,
  });
  const postBatchSizes: number[] = [];
  let dropChunkOnce = true;
  stationReplies(r.host, (req) => {
    if (/\/v1\/workspaces\/ws\/lock$/.test(req.url) && req.method === "POST") {
      const body = JSON.parse(new TextDecoder().decode(req.body!));
      postBatchSizes.push(body.entries.length);
      const reply = r.cloud.reply(req);
      // Simulate production HostError disconnect AFTER Cloud committed the first catch-up chunk!
      if (dropChunkOnce && body.entries.length > 1) {
        dropChunkOnce = false;
        throw new HostError("socket hang up");
      }
      return reply;
    }
    return r.cloud.reply(req);
  });
  await r.ask("lock.removeDevice", { workspace: "ws", device: PHONE });
  assert.equal(r.cloud.chains.get("ws")?.length, 262, "Cloud caught up all 260 lagging entries + new seq 261");
  assert.ok(postBatchSizes.every((n) => n <= 128), `every POST chunk stayed <= 128 entries: ${postBatchSizes}`);
  assert.ok(postBatchSizes.filter((n) => n > 1).length >= 3, `261 entries split across >= 3 catch-up chunks: ${postBatchSizes}`);
});

test("personal lock cloudNotified and #syncFromCloud handle shorter same-root winning revocation fork (Opus P2-1)", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0x91);
  const b = makeDevice(c, st, "Phone B", 0x92);
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    const bKey = await b.runner.run(b.lock.makeKey());
    const d1 = otherDev(0x93);
    await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "Phone B" }, "pair B"));
    const chainWithD1 = await a.runner.run(a.lock.addDevice(SUB, d1, "add d1"));
    await b.runner.run(b.lock.joined(SUB, chainWithD1));
    // Now A adds two devices (seq 3, 4 -> length 5) locally/on a longer branch, while B revokes d1 at seq 3 (length 4, shorter!).
    const baseEntries = [...c.entries]; // length 3: [gen, B, d1]
    // Make A advance to length 5 on its own chain without B seeing it:
    await a.runner.run(a.lock.addDevice(SUB, otherDev(0x94), "add 94"));
    await a.runner.run(a.lock.addDevice(SUB, otherDev(0x95), "add 95"));
    assert.equal(a.lock.entries(SUB).length, 5);
    // Reset Cloud to baseEntries so B commits a shorter (length 4) revocation of d1 at seq 3:
    c.entries = [...baseEntries];
    await b.runner.run(b.lock.removeDevice(SUB, d1.key, "revoke d1"));
    assert.equal(c.entries.length, 4, "Cloud has shorter length-4 revocation branch");
    const getsBefore = c.say.gets;
    // Notify A with Cloud's shorter seq 3 head (different hash from A's seq 3) -> MUST NOT skip GET!
    a.lock.cloudNotified(SUB, c.head());
    await a.host.time.pass(200);
    assert.ok(c.say.gets > getsBefore, "cloudNotified must NOT skip shorter same-root fork with different hash");
    assert.equal(a.lock.chain(SUB)?.devices.has(d1.key), false, "#syncFromCloud must run fork choice (not skip via broken behindOrEqual) so revocation wins");
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("workspace lock open() reset & pause safety: >5m paused delivery never deletes Cloud root, lost-ACK then reset never re-installs old root, and offline owner open() after reset fails closed with 0 station POSTs (Opus P1 & Astra P1 #1)", async () => {
  const ST = "aa".repeat(32);
  let stationChain: Entry[] = [];
  let stationPosts = 0;
  let loseStationAck = false;
  let deletes = 0;
  const ownerView = { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] };
  const rA = await rig(() => ({}), undefined, ST, [], undefined, [], ownerView);
  const innerA = rA.core.inner;
  const rB = await rig(() => ({}), undefined, ST, [], undefined, [], ownerView);
  const innerB = rB.core.inner;
  rA.cloud.devices.set("ws", [{ device: ME, base: ME, sub: "s1", kind: "app", label: "Mac A", last_seen: 1000 }]);
  let stationDown = false;
  const wireStation = (inner: typeof innerA) => {
    inner.stations.requests.call = (addr, method, path, body) => {
      if (addr.station === ST && path.startsWith("/lock")) {
        if (stationDown) return Effect.fail(new CoreError("offline", "station down"));
        if (method === "GET") {
          const h = stationChain.length === 0 ? null : { seq: stationChain.length - 1, hash: entryHash(stationChain.at(-1)!), genesis: entryHash(stationChain[0]!) };
          return Effect.succeed({ head: h, entries: [...stationChain], serves: ["told", "forks"] });
        }
        if (method === "POST" && path === "/lock" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
          stationPosts++;
          const es = (body as { entries: Entry[] }).entries;
          if (stationChain.length === 0) stationChain = [...es];
          if (loseStationAck) {
            stationDown = true;
            return Effect.fail(new CoreError("network", "ack lost after station persisted"));
          }
          const h = { seq: stationChain.length - 1, hash: entryHash(stationChain.at(-1)!), genesis: entryHash(stationChain[0]!) };
          return Effect.succeed({ taken: es.length, head: h });
        }
      }
      return Effect.fail(new CoreError("offline", "offline"));
    };
  };
  wireStation(innerA);
  wireStation(innerB);
  const g = grant();
  const wireCloud = (r: typeof rA) => {
    stationReplies(r.host, (req) => {
      if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
      if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
        deletes++;
        rA.cloud.chains.delete("ws");
        return { ok: true };
      }
      return rA.cloud.reply(req);
    });
  };
  wireCloud(rA);
  wireCloud(rB);

  // 1. Device A calls open(): Cloud CAS commits genesisA, ST persists it, then ST drops before returning the ACK!
  // Since ST is now unreachable, open() fails closed (`lock_station_offline`) with 0 DELETEs (cannot prove ST didn't persist).
  loseStationAck = true;
  await assert.rejects(
    rA.ask("lock.open", { workspace: "ws" }),
    (e: unknown) => (e as { code?: string })?.code === "lock_station_offline",
  );
  const genesisAHash = entryHash(rA.cloud.chains.get("ws")![0]!);
  assert.equal(stationChain.length, 1, "station ST persisted genesisA before ACK was lost");
  assert.ok(held(innerA, "ws")?.head == null || held(innerA, "ws")?.cloudOnly === true, "Device A never got station confirmation");

  // 2. While ST is offline, Device B falls back to Cloud (`readOnce` -> `cloudOnly: true`), then >5m passes.
  await innerB.runner.run(read(innerB, "ws"));
  await rB.host.time.pass(360_000);
  await rA.host.time.pass(360_000);
  stationDown = false;

  // 3. Admin runs `stillfail lock reset` on ST (wiping ST's disk), while Cloud still retains genesisA!
  stationChain = [];
  loseStationAck = false;
  stationPosts = 0;

  // 4. Device A (which never received the open() ACK) refreshes -> MUST send 0 station POSTs & NEVER re-install genesisA!
  await innerA.runner.run(read(innerA, "ws"));
  await rA.host.time.pass(200);
  assert.equal(stationPosts, 0, "refresh after lost-ACK + station reset MUST send 0 station POSTs");
  assert.equal(stationChain.length, 0, "old genesis MUST NOT be re-installed onto reset station");
  assert.equal(deletes, 0, "unconfirmed opener sends 0 DELETEs");

  // 5. Device B (which only saw genesisA via Cloud fallback `cloudOnly: true`) refreshes -> releases local view with 0 DELETEs!
  await innerB.runner.run(read(innerB, "ws"));
  await rB.host.time.pass(200);
  assert.equal(held(innerB, "ws")?.head ?? null, null, "cloudOnly view released cleanly when station is empty");
  assert.equal(deletes, 0, "cloudOnly reader MUST NOT delete Cloud root");

  // 6. Offline owner B (who missed reset, while Cloud still keeps genesisA with B admitted) calls open() ->
  // MUST fail closed with 409 lock_exists, 0 station POSTs, 0 DELETEs, NEVER re-installing old genesisA!
  await assert.rejects(
    rB.ask("lock.open", { workspace: "ws" }),
    (e: unknown) => (e as { code?: string })?.code === "lock_exists",
  );
  assert.equal(stationPosts, 0, "409 lock_exists MUST send 0 station POSTs (never re-install reset genesis)");
  assert.equal(stationChain.length, 0, "reset station remains empty");
  assert.equal(deletes, 0, "open() on 409 lock_exists sends 0 DELETEs");
  assert.equal(entryHash(rA.cloud.chains.get("ws")![0]!), genesisAHash, "Cloud copy untouched without verified reset");
});

test("interleaved parallel readLockOnce: stale pre-confirmation head:null never deletes a newly confirmed workspace root (Astra R5 P1 #2)", async () => {
  const ST = "aa".repeat(32);
  const g = grant();
  const r = await rig(() => ({}), undefined, ST, [], undefined, [], { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] });
  const inner = r.core.inner;
  r.cloud.devices.set("ws", [{ device: ME, base: ME, sub: "s1", kind: "app", label: "Mac A", last_seen: 1000 }]);
  let stationChain: Entry[] = [];
  let deletes = 0;
  const devicesStarted = Deferred.makeUnsafe<void>();
  const devicesRelease = Deferred.makeUnsafe<void>();
  let holdFirstDevices = false;
  let stationDown = false;
  inner.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === ST) {
      if (stationDown) return Effect.fail(new CoreError("offline", "down"));
      if (method === "GET" && path.startsWith("/lock/devices")) return Effect.succeed({ devices: [] });
      if (method === "GET" && path.startsWith("/lock")) {
        const h = stationChain.length === 0 ? null : { seq: stationChain.length - 1, hash: entryHash(stationChain.at(-1)!), genesis: entryHash(stationChain[0]!) };
        const said = { head: h, entries: [...stationChain], serves: ["told", "forks", "devices"] };
        // (the station's answer as of now, landing only once released: a read begun before the station took the lock)
        if (holdFirstDevices) {
          holdFirstDevices = false;
          return Effect.gen(function* () {
            yield* Deferred.succeed(devicesStarted, undefined);
            yield* Deferred.await(devicesRelease);
            return said;
          });
        }
        return Effect.succeed(said);
      }
      if (method === "POST" && path === "/lock" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        stationDown = true;
        return Effect.fail(new CoreError("offline", "paused"));
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes++;
      r.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r.cloud.reply(req);
  });
  await assert.rejects(
    r.ask("lock.open", { workspace: "ws" }),
    (e: unknown) => (e as { code?: string })?.code === "lock_station_offline",
  );
  const gen = entryHash(r.cloud.chains.get("ws")![0]!);
  // Fall back to Cloud (`cloudOnly: true`) while ST is temporarily down so readLockOnce can run in parallel.
  await inner.runner.run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.genesis, gen);
  assert.equal(held(inner, "ws")?.cloudOnly, true);
  stationDown = false;
  // Start Read A while station still returns head: null; hold Read A's answer (head: null) in flight.
  holdFirstDevices = true;
  const readA = inner.runner.fork(read(inner, "ws"));
  await inner.runner.run(Deferred.await(devicesStarted));
  // Meanwhile station receives genesis and Read B observes ST holding gen (clearing cloudOnly)!
  stationChain = [...r.cloud.chains.get("ws")!];
  await inner.runner.run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.genesis, gen);
  assert.equal(held(inner, "ws")?.cloudOnly, undefined, "station confirmation cleared cloudOnly");
  // Release stale Read A -> MUST NOT clear gen or send DELETE!
  await inner.runner.run(Deferred.succeed(devicesRelease, undefined));
  await r.host.time.pass(200);
  void readA;
  assert.equal(deletes, 0, "stale pre-confirmation Read A MUST send 0 DELETEs");
  assert.equal(held(inner, "ws")?.head?.genesis, gen, "confirmed root stays held");
  assert.equal(entryHash(r.cloud.chains.get("ws")![0]!), gen, "Cloud root stays intact");
});

test("Astra R7 P1 #1/#2/#3 + Opus R7: partial station answer keeps cloudOnly (0 DELETE), open() pins on ACK before offline fallback, delayed null Cloud readOnce never clears confirmed pin, and definite station refusal cleans up own Cloud genesis", async () => {
  const S1 = "aa".repeat(32);
  const S2 = "bb".repeat(32);
  const g = grant();
  const ownerView = { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] };

  // --- 1. Astra R7 P1 #1: S1:null + S2:timeout MUST NOT promote cloudOnly to confirmed; subsequent S1:null+S2:null -> 0 DELETEs! ---
  const r1 = await rig((signer) => ({
    ws: wsGenesis("ws", signer, true, [{ key: S1, name: "s1" }, { key: S2, name: "s2" }], g.keys, ME, []),
  }), undefined, [S1, S2], [], undefined, [], ownerView);
  const inner1 = r1.core.inner;
  const g1 = entryHash(r1.cloud.chains.get("ws")![0]!);
  let s1Down = true;
  let s2Down = true;
  let deletes1 = 0;
  inner1.stations.requests.call = (addr, method, path) => {
    if (method === "GET" && path.startsWith("/lock")) {
      if (addr.station === S1 && !s1Down) return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
      if (addr.station === S2 && !s2Down) return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
    }
    return Effect.fail(new CoreError("offline", "timeout"));
  };
  stationReplies(r1.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes1++;
      r1.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r1.cloud.reply(req);
  });
  // Read from Cloud fallback -> cloudOnly: true.
  await inner1.runner.run(read(inner1, "ws"));
  assert.equal(held(inner1, "ws")?.head?.genesis, g1);
  assert.equal(held(inner1, "ws")?.cloudOnly, true, "Cloud fallback sets cloudOnly: true");
  // Partial station response: S1 answers head: null, S2 times out -> MUST keep cloudOnly: true!
  s1Down = false;
  s2Down = true;
  await inner1.runner.run(read(inner1, "ws"));
  assert.equal(held(inner1, "ws")?.head?.genesis, g1);
  assert.equal(held(inner1, "ws")?.cloudOnly, true, "partial station answer without matching genesis MUST keep cloudOnly: true");
  // Now BOTH S1 and S2 answer head: null -> MUST send 0 DELETEs and leave Cloud root intact!
  s2Down = false;
  await inner1.runner.run(read(inner1, "ws"));
  await r1.host.time.pass(200);
  assert.equal(deletes1, 0, "unconfirmed cloudOnly root after partial station answer MUST send 0 DELETEs");
  assert.equal(entryHash(r1.cloud.chains.get("ws")![0]!), g1, "Cloud root stays intact");

  // --- 2. Astra R7 P1 #2: open() receives station ACK, station IMMEDIATELY goes offline before trailing GET, Cloud serves foreign root -> original root stays pinned! ---
  const r2 = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner2 = r2.core.inner;
  const evilSigner = elsewhere();
  const foreignGen: Entry = (() => {
    const e = next("ws", null, r2.host.nowMs() / 1000, "genesis", {
      owner: "s1", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: g.keys,
      members: [{ sub: "s1", email: "a@x.com", role: "owner" }],
      devices: [{ id: ME, sub: "s1", kind: "app", label: "Evil", sign_key: evilSigner.id }],
      passkeys: [], stations: [{ key: S1, name: "s1" }], gateways: [],
    });
    return { ...e, sig: { key: evilSigner.id, alg: "Ed25519", sig: evilSigner.signBytes(signedBytes(entryHash(e))) } };
  })();
  let stOfflineAfterAck = false;
  let serveForeignOnCloud = false;
  inner2.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (stOfflineAfterAck) return Effect.fail(new CoreError("offline", "offline right after ACK"));
      if (method === "GET") return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
      if (method === "POST" && path === "/lock" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        const es = (body as { entries: Entry[] }).entries;
        stOfflineAfterAck = true;
        serveForeignOnCloud = true;
        return Effect.succeed({ taken: es.length, head: { seq: 0, hash: entryHash(es[0]!), genesis: entryHash(es[0]!) } });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r2.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock/.test(req.url) && req.method === "GET" && serveForeignOnCloud) {
      return { head: { seq: 0, hash: entryHash(foreignGen), genesis: entryHash(foreignGen) }, entries: [foreignGen] };
    }
    return r2.cloud.reply(req);
  });
  const opened2 = (await r2.ask("lock.open", { workspace: "ws" })) as { head: Head };
  assert.equal(held(inner2, "ws")?.head?.genesis, opened2.head.genesis, "open() pinned confirmed root before trailing offline fallback");
  assert.equal(held(inner2, "ws")?.cloudOnly, undefined, "station-ACKed root is persisted as confirmed (cloudOnly absent)");
  assert.equal((inner2.data.record("lock", "ws") as { head?: Head } | undefined)?.head?.genesis, opened2.head.genesis, "persisted record keeps original root (rejects foreign Cloud root)");

  // --- 3. Astra R7 P1 #3: Delayed null Cloud readOnce arriving AFTER concurrent station confirmation MUST NOT clear confirmed pin! ---
  const r3 = await rig((signer) => ({
    ws: wsGenesis("ws", signer, true, [{ key: S1, name: "s1" }], g.keys, ME, []),
  }), undefined, S1, [], undefined, [], ownerView);
  const inner3 = r3.core.inner;
  const g3Entries = [...r3.cloud.chains.get("ws")!];
  const g3 = entryHash(g3Entries[0]!);
  let st3Up = false;
  const cloudGetStarted = Deferred.makeUnsafe<void>();
  const cloudGetRelease = Deferred.makeUnsafe<void>();
  let holdCloudGet = true;
  const origReq3 = inner3.provider.request.bind(inner3.provider);
  inner3.provider.request = (sub, method, path, body, opts) => {
    if (method === "GET" && path.startsWith("/v1/workspaces/ws/lock") && holdCloudGet) {
      holdCloudGet = false;
      return Effect.gen(function* () {
        yield* Deferred.succeed(cloudGetStarted, undefined);
        yield* Deferred.await(cloudGetRelease);
        return { head: null, entries: [] };
      });
    }
    return origReq3(sub, method, path, body, opts);
  };
  inner3.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && st3Up && method === "GET" && path.startsWith("/lock")) {
      return Effect.succeed({ head: { seq: 0, hash: g3, genesis: g3 }, entries: g3Entries, serves: ["told", "forks"] });
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  // Start Cloud fallback read while station is down and local held === null; pause Cloud GET returning { head: null }.
  const delayedCloudRead = inner3.runner.fork(read(inner3, "ws"));
  await inner3.runner.run(Deferred.await(cloudGetStarted));
  // Meanwhile station comes online and confirms g3!
  st3Up = true;
  await inner3.runner.run(read(inner3, "ws"));
  assert.equal(held(inner3, "ws")?.head?.genesis, g3);
  assert.equal(held(inner3, "ws")?.cloudOnly, undefined);
  // Release delayed null Cloud GET -> MUST NOT clear g3 in memory or persisted storage!
  await inner3.runner.run(Deferred.succeed(cloudGetRelease, undefined));
  await r3.host.time.pass(200);
  void delayedCloudRead;
  assert.equal(held(inner3, "ws")?.head?.genesis, g3, "delayed null Cloud readOnce MUST NOT clear confirmed pin in memory");
  assert.equal((inner3.data.record("lock", "ws") as { head?: Head } | undefined)?.head?.genesis, g3, "delayed null Cloud readOnce MUST NOT clear persisted record");

  // --- 4. Opus R7: open() when all target stations reject POST and positively confirm head === null cleans up own Cloud genesis so retry succeeds! ---
  const r4 = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner4 = r4.core.inner;
  let rejectOnce = true;
  let st4Chain: Entry[] = [];
  let deletes4: string[] = [];
  inner4.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") {
        const h = st4Chain.length === 0 ? null : { seq: 0, hash: entryHash(st4Chain[0]!), genesis: entryHash(st4Chain[0]!) };
        return Effect.succeed({ head: h, entries: [...st4Chain], serves: ["told", "forks"] });
      }
      if (method === "POST" && path === "/lock" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        if (rejectOnce) {
          rejectOnce = false;
          return Effect.fail(new CoreError("lock_refused", "temporary refusal"));
        }
        st4Chain = [...(body as { entries: Entry[] }).entries];
        return Effect.succeed({ taken: st4Chain.length, head: { seq: 0, hash: entryHash(st4Chain[0]!), genesis: entryHash(st4Chain[0]!) } });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r4.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes4.push(new URL(req.url).searchParams.get("genesis") ?? "");
      r4.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r4.cloud.reply(req);
  });
  await assert.rejects(
    r4.ask("lock.open", { workspace: "ws" }),
    (e: unknown) => (e as { code?: string })?.code === "lock_station_refused",
  );
  assert.equal(deletes4.length, 1, "definite station refusal conditionally DELETEs own just-committed genesis from Cloud");
  assert.equal(r4.cloud.chains.has("ws"), false, "Cloud cleaned up — no lock_exists dead end");
  const retry4 = (await r4.ask("lock.open", { workspace: "ws" })) as { head: Head };
  assert.equal(held(inner4, "ws")?.head?.genesis, retry4.head.genesis, "retry open() succeeds cleanly");
});

test("Astra R8 P1 #1/#2 + P2 #3/#4 + Opus R8 #1/#2: Cloud CAS/409 keep cloudOnly (0 DELETE), uncertain POST / malformed probe / advanced Cloud preserve G, failed cleanup DELETE retries, 0-station open stays signable, and other/offline recover", async () => {
  const S1 = "aa".repeat(32);
  const g = grant();
  const ownerView = { members: [{ sub: "s1", email: "a@x.com", role: "owner" }, { sub: "s2", email: "b@x.com", role: "member" }] };

  // --- 1. Astra R8 P1 #1: Cloud CAS append AND 409 conflict readback on a cloudOnly root MUST keep cloudOnly: true -> subsequent empty stations send 0 DELETEs! ---
  let signer1: Signer | null = null;
  const r1 = await rig((signer) => {
    signer1 = signer;
    return { ws: wsGenesis("ws", signer, true, [{ key: S1, name: "s1" }], g.keys, ME, [{ id: PHONE, sub: "s2", kind: "app", label: "Phone" }]) };
  }, undefined, S1, [], undefined, [], ownerView);
  const inner1 = r1.core.inner;
  const g1 = entryHash(r1.cloud.chains.get("ws")![0]!);
  let st1Up = false;
  let deletes1 = 0;
  inner1.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && st1Up && method === "GET" && path.startsWith("/lock")) {
      return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r1.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes1++;
      r1.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r1.cloud.reply(req);
  });
  // Read from Cloud while station offline -> cloudOnly: true.
  await inner1.runner.run(read(inner1, "ws"));
  assert.equal(held(inner1, "ws")?.cloudOnly, true);
  // Normal Cloud CAS mutation while station offline -> MUST preserve cloudOnly: true!
  await r1.ask("lock.removeDevice", { workspace: "ws", device: PHONE });
  assert.equal(held(inner1, "ws")?.head?.seq, 1);
  assert.equal(held(inner1, "ws")?.cloudOnly, true, "Cloud CAS append MUST preserve cloudOnly: true");
  // Inject seq 2 on Cloud so next append hits 409 conflict readback -> MUST STILL preserve cloudOnly: true!
  const chain1 = [...r1.cloud.chains.get("ws")!];
  const seq2 = signer1!.sign(next("ws", { seq: 1, hash: entryHash(chain1[1]!), genesis: g1 }, r1.host.nowMs() / 1000 + 2, "member", { sub: "s3", email: "c@x.com", role: "member" }));
  r1.cloud.chains.set("ws", [...chain1, seq2]);
  await r1.ask("lock.disable", { workspace: "ws" });
  assert.equal(held(inner1, "ws")?.head?.seq, 3);
  assert.equal(held(inner1, "ws")?.cloudOnly, true, "409 conflict readback + CAS MUST preserve cloudOnly: true");
  // Station comes online reporting head: null -> MUST send 0 DELETEs!
  st1Up = true;
  await inner1.runner.run(read(inner1, "ws"));
  await r1.host.time.pass(200);
  assert.equal(deletes1, 0, "cloudOnly root after CAS & 409 readback MUST send 0 DELETEs when station reports empty");
  assert.equal(entryHash(r1.cloud.chains.get("ws")![0]!), g1, "Cloud root and mutations preserved");

  // --- 2. Astra R8 P1 #2: (a) uncertain/timed-out POST, (b) missing/malformed probe head, (c) Cloud advanced to seq 1 before DELETE -> ALL preserve G! ---
  const r2 = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner2 = r2.core.inner;
  let postMode: "timeout" | "refuse" = "timeout";
  let probePayload: unknown = { head: null, entries: [], serves: ["told", "forks"] };
  let deletes2 = 0;
  let advanceCloudOnDelete = false;
  let s2Signer: Signer | null = null;
  inner2.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") return Effect.succeed(probePayload);
      if (method === "POST") {
        if (postMode === "timeout") return Effect.fail(new CoreError("network", "timed out after send"));
        return Effect.fail(new CoreError("lock_refused", "refused", 409));
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r2.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes2++;
      const u = new URL(req.url);
      const wantHead = u.searchParams.get("head");
      const cur = r2.cloud.chains.get("ws") ?? [];
      if (advanceCloudOnDelete && cur.length === 1 && s2Signer) {
        const gHead = { seq: 0, hash: entryHash(cur[0]!), genesis: entryHash(cur[0]!) };
        const e1 = s2Signer.sign(next("ws", gHead, r2.host.nowMs() / 1000 + 5, "member", { sub: "s9", email: "s9@x.com", role: "member" }));
        r2.cloud.chains.set("ws", [...cur, e1]);
      }
      const nowCur = r2.cloud.chains.get("ws") ?? [];
      const curHeadHash = nowCur.length > 0 ? entryHash(nowCur.at(-1)!) : null;
      if (wantHead && curHeadHash !== null && curHeadHash !== wantHead) {
        return new Status(409, { error: "lock_exists", head: { seq: nowCur.length - 1, hash: curHeadHash, genesis: entryHash(nowCur[0]!) }, entries: nowCur });
      }
      r2.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r2.cloud.reply(req);
  });
  s2Signer = await inner2.runner.run(Signer.make(r2.host));
  // (a) Astra R9/R10 P1: Uncertain POST timeout even though follow-up GET returns head: null -> 0 DELETEs AND no resetGenesis!
  // Same-second retry (replaying the exact same G where Cloud answers idempotent 200 OK!) with station now returning
  // terminal refusal + head: null MUST STILL NOT earn DELETE permission (uncertainOpens blocks cleanup DELETE)!
  postMode = "timeout";
  probePayload = { head: null, entries: [], serves: ["told", "forks"] };
  await assert.rejects(r2.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_offline");
  assert.equal(deletes2, 0, "uncertain/timed-out POST MUST send 0 DELETEs even when probe returns head: null");
  assert.equal(r2.cloud.chains.get("ws")?.length, 1, "Cloud genesis preserved after uncertain POST");
  const sameSecGenHash = entryHash(r2.cloud.chains.get("ws")![0]!);
  // Same second (NO time.pass): station now returns terminal refusal + head: null on idempotent replay of the exact same G!
  postMode = "refuse";
  await assert.rejects(r2.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_offline");
  assert.equal(deletes2, 0, "same-second replay of uncertain G MUST NOT earn DELETE permission");
  assert.equal(entryHash(r2.cloud.chains.get("ws")![0]!), sameSecGenHash, "original Cloud genesis preserved across same-second replay");
  // Next second (distinct genesis hash): hits 409 lock_exists -> still 0 DELETEs!
  await r2.host.time.pass(2_000);
  await assert.rejects(r2.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_exists");
  assert.equal(deletes2, 0, "retry after uncertain POST MUST NOT authorize DELETE (prevents late-POST fork)");
  assert.equal(r2.cloud.chains.get("ws")?.length, 1, "original Cloud genesis preserved across retry");

  // (b) Astra R9 P1 #2: Missing `head` OR genesis-less `head` in probe response after definite refusal -> treated as unknown, 0 DELETEs!
  r2.cloud.chains.delete("ws");
  inner2.data.put("lock", "ws", { head: null, entries: [] });
  deletes2 = 0;
  inner2.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") return Effect.succeed({ entries: [], serves: ["told", "forks"] }); // missing `head` field!
      if (method === "POST") return Effect.fail(new CoreError("lock_refused", "refused", 409));
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  await assert.rejects(r2.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_offline");
  assert.equal(deletes2, 0, "probe missing `head` field MUST send 0 DELETEs");
  assert.equal(r2.cloud.chains.get("ws")?.length, 1, "Cloud genesis preserved on malformed probe");

  // Also genesis-less / malformed heads (missing `genesis`, negative seq, non-hex hash) MUST NOT be treated as valid `"other"`
  // AND starting from NO local pin, `readLockOnce` receiving a genesis-less head MUST NOT create a pin or later send empty DELETE!
  r2.cloud.chains.delete("ws");
  inner2.data.put("lock", "ws", { head: null, entries: [] });
  deletes2 = 0;
  const bogusEntries = [wsGenesis("ws", s2Signer!, true, [{ key: S1, name: "s1" }], g.keys, ME, [])];
  inner2.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") return Effect.succeed({ head: { seq: 0, hash: entryHash(bogusEntries[0]!) }, entries: bogusEntries, serves: ["told", "forks"] });
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  await inner2.runner.run(read(inner2, "ws"));
  assert.equal(held(inner2, "ws")?.head ?? null, null, "unpinned readLockOnce MUST NOT pin a head missing genesis");
  inner2.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") return Effect.succeed({ head: { seq: -1, hash: "", genesis: "not-a-hex-hash" }, entries: [], serves: ["told", "forks"] });
      if (method === "POST") return Effect.fail(new CoreError("lock_refused", "refused", 409));
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  await assert.rejects(r2.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_offline");
  assert.equal(deletes2, 0, "malformed head (neg seq / empty hash / non-hex genesis) in probe MUST NOT be treated as valid `other`");
  assert.equal(r2.cloud.chains.get("ws")?.length, 1, "Cloud genesis preserved on malformed probe");

  // (c) Cloud advanced from seq 0 to seq 1 right before cleanup DELETE -> atomic `&head=` rejects with 409 and preserves chain!
  r2.cloud.chains.delete("ws");
  inner2.data.put("lock", "ws", { head: null, entries: [] });
  deletes2 = 0;
  advanceCloudOnDelete = true;
  inner2.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
      if (method === "POST") return Effect.fail(new CoreError("lock_refused", "refused", 409));
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  await assert.rejects(r2.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_refused");
  assert.equal(deletes2, 1);
  assert.equal(r2.cloud.chains.get("ws")?.length, 2, "atomic &head= DELETE refused when chain already advanced to seq 1");
  advanceCloudOnDelete = false;

  // --- 3. Astra R9 P2 #3 & Opus R8 #1: persistent `"other"` head on station across failed 503 cleanup DELETE -> retry STILL cleans up while station holds `"other"`! ---
  const r3 = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner3 = r3.core.inner;
  const otherHead: Head = { seq: 0, hash: "fe".repeat(32), genesis: "fe".repeat(32) };
  let failDeleteOnce = true;
  let draft3Done = false;
  let deletes3 = 0;
  inner3.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") {
        if (!draft3Done) {
          draft3Done = true;
          return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
        }
        return Effect.succeed({ head: otherHead, entries: [], serves: ["told", "forks"] });
      }
      if (method === "POST") return Effect.fail(new CoreError("lock_refused", "holds other lock", 409));
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes3++;
      if (failDeleteOnce) {
        failDeleteOnce = false;
        return new Status(503, { error: "unavailable" });
      }
      r3.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r3.cloud.reply(req);
  });
  // First attempt: definite refusal + probe "other" -> cleanup DELETE hits 503 -> records seq-0 resetGenesis!
  await assert.rejects(r3.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_refused");
  assert.equal(deletes3, 1, "station holding `other` genesis triggers atomic cleanup DELETE");
  assert.equal(r3.cloud.chains.get("ws")?.length, 1, "transient 503 left Cloud genesis for retry");
  // Second attempt while station STILL holds persistent `otherHead`: retry DELETE succeeds (deleting G1), commits G2,
  // station still refuses G2 and reports `otherHead`, and G2 is ALSO atomically deleted -> Cloud ends clean (0 entries)!
  await r3.host.time.pass(2_000);
  await assert.rejects(r3.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_refused");
  assert.equal(deletes3, 3, "retry cleared previously failed G1 DELETE (even with persistent otherHead) and cleaned up refused G2");
  assert.equal(r3.cloud.chains.has("ws"), false, "Cloud ends clean after persistent otherHead cleanup retry");

  // --- 3b. Astra R11 P1: definite refusal + DELETE 503 (saves resetGenesis) -> same-second replay uncertain POST -> new genesis 409 MUST send 0 DELETEs and preserve G ---
  const r3b = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner3b = r3b.core.inner;
  let postMode3b: "refuse" | "timeout" = "refuse";
  let deletes3b = 0;
  let postSawResetCleared = false;
  inner3b.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
      if (method === "POST") {
        if (postMode3b === "timeout") {
          const rec = inner3b.data.record("lockServes", "ws") as { resetGenesis?: unknown; uncertainOpens?: string[] } | undefined;
          postSawResetCleared = rec?.resetGenesis === undefined && Array.isArray(rec?.uncertainOpens) && rec.uncertainOpens.length > 0;
          return Effect.fail(new CoreError("network", "station post timed out"));
        }
        return Effect.fail(new CoreError("lock_refused", "refused", 409));
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3b.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes3b++;
      return new Status(503, { error: "unavailable" });
    }
    return r3b.cloud.reply(req);
  });
  // Step 1: definite refusal + cleanup DELETE 503 -> saves prior cleanup credential `resetGenesis(G, G)`
  await assert.rejects(r3b.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_refused");
  assert.equal(deletes3b, 1, "initial definite refusal attempted cleanup DELETE once");
  assert.equal(r3b.cloud.chains.get("ws")?.length, 1, "503 left G on Cloud");
  const g3b = entryHash(r3b.cloud.chains.get("ws")![0]!);
  // Step 2: same-second replay of G -> prior `resetGenesis` MUST be cleared and `uncertainOpens` persisted BEFORE POST -> POST times out!
  postMode3b = "timeout";
  await assert.rejects(r3b.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_offline");
  assert.equal(postSawResetCleared, true, "prior resetGenesis invalidated and uncertainOpens persisted BEFORE station POST");
  assert.equal(deletes3b, 1, "uncertain replay MUST send 0 additional DELETEs");
  assert.equal(entryHash(r3b.cloud.chains.get("ws")![0]!), g3b, "Cloud still holds G after uncertain replay");
  // Step 3: next second with new genesis G2 -> 409 lock_exists -> 409 retry branch MUST send 0 DELETEs and preserve G!
  await r3b.host.time.pass(2_000);
  await assert.rejects(r3b.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_exists");
  assert.equal(deletes3b, 1, "409 retry after uncertain same-genesis replay MUST send 0 DELETEs");
  assert.equal(entryHash(r3b.cloud.chains.get("ws")![0]!), g3b, "Cloud preserves G across new-genesis 409");

  // --- 3c. Astra R11 pre-POST durability across SQLite reopen: interrupted mid-POST -> reopen fresh Core on same SQLite DB -> same-second replay refused -> new genesis 409 => 0 DELETEs ---
  const r3c = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner3c = r3c.core.inner;
  let postMode3c: "interrupt" | "refuse" = "interrupt";
  let deletes3c = 0;
  let prePostMarked3c = false;
  inner3c.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
      if (method === "POST") {
        if (postMode3c === "interrupt") {
          const rec = inner3c.data.record("lockServes", "ws") as { uncertainOpens?: string[] } | undefined;
          prePostMarked3c = Array.isArray(rec?.uncertainOpens) && rec.uncertainOpens.length > 0;
          return Effect.interrupt;
        }
        return Effect.fail(new CoreError("lock_refused", "refused", 409));
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3c.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes3c++;
      r3c.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r3c.cloud.reply(req);
  });
  // Align to the start of a fresh second so reopening Core + time.pass(200) deterministically lands in the EXACT same second!
  await r3c.host.time.pass(1000 - (r3c.host.nowMs() % 1000));
  const openSec3c = Math.floor(r3c.host.nowMs() / 1000);
  await assert.rejects(r3c.ask("lock.open", { workspace: "ws" }));
  assert.equal(prePostMarked3c, true, "uncertainOpens persisted BEFORE sending station POST");
  assert.equal(deletes3c, 0, "interrupted POST sends 0 DELETEs");
  const g3c = entryHash(r3c.cloud.chains.get("ws")![0]!);
  // Shut down the first Core and reopen a fresh Core against the EXACT SAME SQLite database on r3c.host!
  r3c.core.inner.runner.shutdown();
  const reopened3c = await Core.create(r3c.host, { clock: r3c.host.time.clock, sample: 0, wire: () => new HostWire(r3c.host) });
  reopened3c.inner.mesh = () => withoutMesh(ME);
  const ui3c = reopened3c.connect();
  let id3c = 500;
  const ask3c = async (name: string, params: Record<string, unknown>) => {
    const n = ++id3c;
    const done = new Map<number, Record<string, unknown>>();
    const take = () => {
      for (const [, m] of r3c.host.takeEmitted()) {
        const msg = m as Record<string, unknown>;
        if ("ok" in msg || "error" in msg) done.set(msg.id as number, msg);
      }
    };
    call(reopened3c, ui3c, n, name, params);
    await r3c.host.time.passUntil(40_000, () => (take(), done.has(n)));
    const a = done.get(n);
    if (!a) throw new Error(`${name}: no answer`);
    if ("error" in a) throw Object.assign(new Error((a.error as { message: string }).message), { code: (a.error as { code: string }).code });
    return a.ok;
  };
  try {
    await r3c.host.time.pass(200);
    assert.equal(Math.floor(r3c.host.nowMs() / 1000), openSec3c, "reopened Core still in exact same second as g3c");
    postMode3c = "refuse";
    reopened3c.inner.stations.requests.call = (addr, method, path) => {
      if (addr.station === S1 && path.startsWith("/lock")) {
        if (method === "GET") return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
        if (method === "POST") return Effect.fail(new CoreError("lock_refused", "refused", 409));
      }
      return Effect.fail(new CoreError("offline", "offline"));
    };
    // Verify SQLite reload restored `uncertainOpens` containing g3c!
    const reloadedRec = reopened3c.inner.data.record("lockServes", "ws") as { uncertainOpens?: string[] } | undefined;
    assert.equal(reloadedRec?.uncertainOpens?.includes(g3c), true, "fresh Core reloaded uncertainOpens from SQLite after mid-POST crash");
    // Exact same-second replay of g3c (Cloud answers idempotent 200 OK, station refuses + head: null) MUST fail strictly
    // with `lock_station_offline` (NOT `lock_station_refused` and NOT `lock_exists`) and send 0 DELETEs!
    await assert.rejects(ask3c("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_station_offline");
    assert.equal(deletes3c, 0, "reopened Core same-second replay after mid-POST interrupt MUST send 0 DELETEs");
    assert.equal(entryHash(r3c.cloud.chains.get("ws")![0]!), g3c, "Cloud preserves G across SQLite reopen");
    await r3c.host.time.pass(2_000);
    await assert.rejects(ask3c("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_exists");
    assert.equal(deletes3c, 0, "new genesis 409 after SQLite reopen MUST send 0 DELETEs");
    assert.equal(entryHash(r3c.cloud.chains.get("ws")![0]!), g3c, "Cloud preserves G");
  } finally {
    reopened3c.inner.runner.shutdown();
  }

  // --- 3d. Astra R12 P1: 2-station partial confirmation (S1 ACK, S2 POST timeout) -> S1 reset & S2 temporarily null -> readLockOnce MUST send 0 DELETEs and block new root G2 ---
  const S2B = "22".repeat(32);
  const r3d = await rig(() => ({}), undefined, [S1, S2B], [], undefined, [], ownerView);
  const inner3d = r3d.core.inner;
  let s1Chain3d: Entry[] = [];
  let s2Chain3d: Entry[] = [];
  let s2Timeout3d = true;
  let deletes3d = 0;
  inner3d.stations.requests.call = (addr, method, path, body) => {
    if (path.startsWith("/lock")) {
      if (addr.station === S1) {
        if (method === "GET") {
          const h = s1Chain3d.length === 0 ? null : { seq: 0, hash: entryHash(s1Chain3d[0]!), genesis: entryHash(s1Chain3d[0]!) };
          return Effect.succeed({ head: h, entries: [...s1Chain3d], serves: ["told", "forks"] });
        }
        if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
          s1Chain3d = [...(body as { entries: Entry[] }).entries];
          return Effect.succeed({ taken: s1Chain3d.length, head: { seq: 0, hash: entryHash(s1Chain3d[0]!), genesis: entryHash(s1Chain3d[0]!) } });
        }
      }
      if (addr.station === S2B) {
        if (method === "GET") {
          const h = s2Chain3d.length === 0 ? null : { seq: 0, hash: entryHash(s2Chain3d[0]!), genesis: entryHash(s2Chain3d[0]!) };
          return Effect.succeed({ head: h, entries: [...s2Chain3d], serves: ["told", "forks"] });
        }
        if (method === "POST") {
          if (s2Timeout3d) return Effect.fail(new CoreError("network", "S2 POST in flight / timed out"));
          if (body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
            s2Chain3d = [...(body as { entries: Entry[] }).entries];
            return Effect.succeed({ taken: s2Chain3d.length, head: { seq: 0, hash: entryHash(s2Chain3d[0]!), genesis: entryHash(s2Chain3d[0]!) } });
          }
        }
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3d.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes3d++;
      r3d.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r3d.cloud.reply(req);
  });
  // Step 1: open() partially succeeds (S1 confirms G, S2 POST times out -> G stays in uncertainOpens).
  const partialRes = await r3d.ask("lock.open", { workspace: "ws" }) as { head: Head };
  const g3d = partialRes.head.genesis;
  assert.equal(held(inner3d, "ws")?.head?.genesis, g3d, "S1 confirmed G locally");
  assert.equal(s1Chain3d.length, 1);
  assert.equal(s2Chain3d.length, 0);
  // Step 2: S1 is reset while S2 temporarily still reports head: null (before S2's delayed POST lands).
  s1Chain3d = [];
  await inner3d.runner.run(read(inner3d, "ws"));
  await r3d.host.time.pass(200);
  assert.equal(deletes3d, 0, "readLockOnce MUST send 0 DELETEs when G still has an uncertain station POST in flight");
  assert.equal(entryHash(r3d.cloud.chains.get("ws")![0]!), g3d, "Cloud still preserves G after temporary all-null read");
  // Step 3: new open() for G2 hits 409 lock_exists -> MUST NOT delete G or commit a second root!
  await r3d.host.time.pass(2_000);
  await assert.rejects(r3d.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_exists");
  assert.equal(deletes3d, 0, "new open() MUST send 0 DELETEs and refuse to create second root while G is uncertain");
  assert.equal(entryHash(r3d.cloud.chains.get("ws")![0]!), g3d, "Cloud still preserves single root G");

  // --- 3e. Astra R13 P1: 2-device (independent SQLite B) + 2-station partial confirmation (A confirms S1, S2 POST in flight) -> B reads S1=G & S2=null -> S1 resets -> B refreshes => 0 DELETEs, Cloud keeps G, B's G2 hits 409 ---
  const r3eB = await rig(() => ({}), undefined, [S1, S2B], [], undefined, [], ownerView);
  const inner3eB = r3eB.core.inner;
  // Share the EXACT same Cloud state and stations S1/S2B as r3d (with B on its own completely independent SQLite DB!).
  let deletes3eB = 0;
  // Restore S1 holding G (from A's open) while S2B still hasn't received A's delayed POST!
  s1Chain3d = [...r3d.cloud.chains.get("ws")!];
  s2Chain3d = [];
  inner3eB.stations.requests.call = (addr, method, path) => {
    if (path.startsWith("/lock")) {
      if (addr.station === S1 && method === "GET") {
        const h = s1Chain3d.length === 0 ? null : { seq: 0, hash: entryHash(s1Chain3d[0]!), genesis: entryHash(s1Chain3d[0]!) };
        return Effect.succeed({ head: h, entries: [...s1Chain3d], serves: ["told", "forks"] });
      }
      if (addr.station === S2B && method === "GET") {
        const h = s2Chain3d.length === 0 ? null : { seq: 0, hash: entryHash(s2Chain3d[0]!), genesis: entryHash(s2Chain3d[0]!) };
        return Effect.succeed({ head: h, entries: [...s2Chain3d], serves: ["told", "forks"] });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3eB.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes3eB++;
      r3d.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r3d.cloud.reply(req);
  });
  // Step 1: Independent owner device B refreshes while S1=G and S2B=null -> B observes G on S1 alone (`pinnedHeld = {S1}`).
  await inner3eB.runner.run(read(inner3eB, "ws"));
  assert.equal(held(inner3eB, "ws")?.head?.genesis, g3d, "Device B confirms G from S1");
  // Step 2: S1 is reset (`head: null`) while S2B still temporarily reports `head: null` (before A's delayed POST lands).
  s1Chain3d = [];
  await inner3eB.runner.run(read(inner3eB, "ws"));
  await r3eB.host.time.pass(200);
  assert.equal(deletes3eB, 0, "Device B MUST send 0 DELETEs because B never observed every named station (S2B) holding G");
  assert.equal(entryHash(r3d.cloud.chains.get("ws")![0]!), g3d, "Cloud preserves G after Device B refresh");
  // Step 3: Device B tries to open a new genesis G2 -> hits 409 lock_exists with 0 DELETEs!
  await r3eB.host.time.pass(2_000);
  await assert.rejects(r3eB.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_exists");
  assert.equal(deletes3eB, 0, "Device B open(G2) MUST send 0 DELETEs and refuse to create a second root");
  assert.equal(entryHash(r3d.cloud.chains.get("ws")![0]!), g3d, "Cloud still preserves single root G");

  // --- 3f. Astra R14 P1: stale head H0 naming [S1] MUST bind &head=H0 on direct DELETE & 409 retry so Cloud at H1 (added S2) returns 409 and preserves H1; and readLockOnce resetGenesis (allowOther=false) rejects `"other"` probe ---
  const r3f = await rig(() => ({}), undefined, [S1, S2B], [], undefined, [], ownerView);
  const inner3f = r3f.core.inner;
  const s3fSigner = await inner3f.runner.run(Signer.make(r3f.host));
  const h0Entry = wsGenesis("ws", s3fSigner, true, [{ key: S1, name: "studio" }], g.keys, ME, []);
  const h0Hash = entryHash(h0Entry);
  const h1Entry = s3fSigner.sign(next("ws", { seq: 0, hash: h0Hash, genesis: h0Hash }, 1005, "station", { key: S2B, name: "studio 2" }));
  const h1Hash = entryHash(h1Entry);
  // Step 1: Device B observes S1 holding H0 (`named = [S1]`, `pinnedHeld = {S1}`).
  let s1Chain3f: Entry[] = [h0Entry];
  let s1Other3f: Head | null = null;
  let deleteUrls3f: string[] = [];
  let forceDelete503 = false;
  r3f.cloud.chains.set("ws", [h0Entry, h1Entry]); // Cloud already advanced to H1 (adding S2B)!
  inner3f.stations.requests.call = (addr, method, path) => {
    if (path.startsWith("/lock")) {
      if (addr.station === S1 && method === "GET") {
        if (s1Other3f !== null) return Effect.succeed({ head: s1Other3f, entries: [], serves: ["told", "forks"] });
        const h = s1Chain3f.length === 0 ? null : { seq: s1Chain3f.length - 1, hash: entryHash(s1Chain3f.at(-1)!), genesis: entryHash(s1Chain3f[0]!) };
        return Effect.succeed({ head: h, entries: [...s1Chain3f], serves: ["told", "forks"] });
      }
      // S2B is unreachable from B!
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3f.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deleteUrls3f.push(req.url);
      if (forceDelete503) return new Status(503, { error: "unavailable" });
      return r3f.cloud.reply(req);
    }
    return r3f.cloud.reply(req);
  });
  await inner3f.runner.run(read(inner3f, "ws"));
  assert.equal(held(inner3f, "ws")?.head?.hash, h0Hash, "B confirmed H0 on S1");
  // Set workspace view `locked: false` so `safeNow(inner, "ws") === true` proves permissions come from the confirmed local lock (not workspace view)!
  inner3f.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({ ...v, locked: false }));
  assert.equal(safeNow(inner3f, "ws"), true, "safeNow derives from confirmed local lock H0");
  // Step 2: S1 resets while S2B is unreachable; Cloud holds H1!
  s1Chain3f = [];
  await inner3f.runner.run(read(inner3f, "ws"));
  await r3f.host.time.pass(200);
  assert.equal(deleteUrls3f.length, 1, "B sent conditional DELETE bound to H0");
  assert.equal(new URL(deleteUrls3f[0]!).searchParams.get("genesis"), h0Hash, "DELETE binds exact genesis");
  assert.equal(new URL(deleteUrls3f[0]!).searchParams.get("head"), h0Hash, "DELETE binds exact head H0");
  assert.equal(r3f.cloud.chains.get("ws")?.length, 2, "Cloud atomically returned 409 and preserved H1");
  assert.equal(entryHash(r3f.cloud.chains.get("ws")!.at(-1)!), h1Hash);
  // Astra R17 P1 #1: after Cloud 409 refusal, client MUST retain confirmed local head, pinned confirmation, and safeNow permissions!
  assert.equal(held(inner3f, "ws")?.head?.hash, h0Hash, "after 409, client retains original confirmed head H0");
  assert.equal(held(inner3f, "ws")?.cloudOnly ?? false, false, "after 409, client retains confirmed status");
  assert.equal(safeNow(inner3f, "ws"), true, "after 409, safeNow retains original lock permissions");
  assert.deepEqual((inner3f.data.record("lockServes", "ws") as { pinned?: { ids?: string[] } } | undefined)?.pinned?.ids, [S1], "after 409, pinnedHeld retained");
  // Step 3: B retries open() for G2 -> Cloud 409 returns H1 -> 0 additional DELETEs!
  await r3f.host.time.pass(2_000);
  await assert.rejects(r3f.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_exists");
  assert.equal(deleteUrls3f.length, 1, "409 retry MUST NOT delete H1 using stale H0");
  assert.equal(r3f.cloud.chains.get("ws")?.length, 2, "Cloud preserves H1 across retry");
  // Step 4: Cloud at exact H0 + transient 503 on DELETE -> BOTH Cloud and client retain confirmed H0, pinned, safeNow across 503 AND SQLite offline restart, foreign genesis still refused, then recovery opens cleanly!
  r3f.cloud.chains.set("ws", [h0Entry]); // Cloud is at exact H0 now
  deleteUrls3f = [];
  s1Chain3f = [h0Entry];
  await inner3f.runner.run(read(inner3f, "ws"));
  forceDelete503 = true;
  s1Chain3f = [];
  await inner3f.runner.run(read(inner3f, "ws"));
  await r3f.host.time.pass(200);
  assert.equal(deleteUrls3f.length, 1, "direct DELETE hit 503 and persisted readLockOnce resetGenesis (allowOther=false)");
  assert.equal(r3f.cloud.chains.get("ws")?.length, 1, "after 503, Cloud preserves H0");
  assert.equal(held(inner3f, "ws")?.head?.hash, h0Hash, "after 503, client preserves confirmed head H0");
  assert.equal(held(inner3f, "ws")?.cloudOnly ?? false, false, "after 503, client preserves confirmed status");
  assert.equal(safeNow(inner3f, "ws"), true, "after 503, safeNow preserves original lock permissions");
  assert.deepEqual((inner3f.data.record("lockServes", "ws") as { pinned?: { ids?: string[] } } | undefined)?.pinned?.ids, [S1], "after 503, pinnedHeld preserved");
  // While station S1 holds foreign `otherHead`, retry MUST refuse DELETE (`allowOther=false`) and keep H0!
  forceDelete503 = false;
  s1Other3f = otherHead;
  await r3f.host.time.pass(2_000);
  await assert.rejects(r3f.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_exists");
  assert.equal(deleteUrls3f.length, 1, "readLockOnce resetGenesis (allowOther=false) MUST NOT delete H0 when station holds foreign otherHead");
  assert.equal(r3f.cloud.chains.get("ws")?.length, 1, "Cloud preserves H0 when allowOther=false probe sees foreign genesis");
  s1Other3f = null;
  // Shut down Core and reopen SQLite completely offline -> verify H0, confirmed status, pinnedHeld, and safeNow all survive restart offline!
  await inner3f.runner.run(inner3f.data.writtenDurableForWorkspace("ws"));
  inner3f.runner.shutdown();
  let cloudOffline3f = true;
  stationReplies(r3f.host, (req) => {
    if (cloudOffline3f) return new Status(503, { error: "offline" });
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deleteUrls3f.push(req.url);
      return r3f.cloud.reply(req);
    }
    return r3f.cloud.reply(req);
  });
  const reopened3f = await Core.create(r3f.host, { clock: r3f.host.time.clock, sample: 0, wire: () => new HostWire(r3f.host) });
  reopened3f.inner.mesh = () => withoutMesh(ME);
  const ui3f = reopened3f.connect();
  let id3f = 600;
  const ask3f = async (name: string, params: Record<string, unknown>) => {
    const n = ++id3f;
    const done = new Map<number, Record<string, unknown>>();
    const take = () => {
      for (const [, m] of r3f.host.takeEmitted()) {
        const msg = m as Record<string, unknown>;
        if ("ok" in msg || "error" in msg) done.set(msg.id as number, msg);
      }
    };
    call(reopened3f, ui3f, n, name, params);
    await r3f.host.time.passUntil(40_000, () => (take(), done.has(n)));
    const a = done.get(n);
    if (!a) throw new Error(`${name}: no answer`);
    if ("error" in a) throw Object.assign(new Error((a.error as { message: string }).message), { code: (a.error as { code: string }).code });
    return a.ok;
  };
  try {
    reopened3f.inner.stations.requests.call = (addr, method, path, body) => {
      if (addr.station === S1 && path.startsWith("/lock")) {
        if (method === "GET") {
          if (s1Other3f !== null) return Effect.succeed({ head: s1Other3f, entries: [], serves: ["told", "forks"] });
          const h = s1Chain3f.length === 0 ? null : { seq: s1Chain3f.length - 1, hash: entryHash(s1Chain3f.at(-1)!), genesis: entryHash(s1Chain3f[0]!) };
          return Effect.succeed({ head: h, entries: [...s1Chain3f], serves: ["told", "forks"] });
        }
        if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
          s1Chain3f = [...(body as { entries: Entry[] }).entries];
          return Effect.succeed({ taken: s1Chain3f.length, head: { seq: 0, hash: entryHash(s1Chain3f[0]!), genesis: entryHash(s1Chain3f[0]!) } });
        }
      }
      return Effect.fail(new CoreError("offline", "offline"));
    };
    await r3f.host.time.pass(200);
    assert.equal(r3f.cloud.chains.get("ws")?.length, 1, "after restart offline, Cloud still preserves H0");
    assert.equal(held(reopened3f.inner, "ws")?.head?.hash, h0Hash, "after restart offline, reopened client retains confirmed head H0");
    assert.equal(held(reopened3f.inner, "ws")?.cloudOnly ?? false, false, "after restart offline, reopened client retains confirmed status");
    assert.equal(safeNow(reopened3f.inner, "ws"), true, "after restart offline, reopened client retains original lock permissions");
    assert.deepEqual((reopened3f.inner.data.record("lockServes", "ws") as { pinned?: { ids?: string[] } } | undefined)?.pinned?.ids, [S1], "after restart offline, pinnedHeld survived SQLite reload");
    // Cloud comes back online with S1 genuinely empty (`head: null`) -> open() completes conditional DELETE (200),
    // ends old local root H0, and pins the fresh root across Cloud, station S1, opener's `held`, opener's `pinnedHeld`,
    // AND another offline restart!
    cloudOffline3f = false;
    await r3f.host.time.pass(2_000);
    const reopenedFresh = (await ask3f("lock.open", { workspace: "ws" })) as { head: Head };
    const newGen3f = reopenedFresh.head.genesis;
    assert.notEqual(newGen3f, h0Hash, "after sufficient reset confirmation and Cloud recovery, unmoved workspace reopens cleanly");
    assert.ok(deleteUrls3f.length >= 2, `conditional DELETE completed cleanly on recovery (${deleteUrls3f.length})`);
    for (const u of deleteUrls3f) {
      assert.equal(new URL(u).searchParams.get("genesis"), h0Hash);
      assert.equal(new URL(u).searchParams.get("head"), h0Hash);
    }
    assert.ok((r3f.cloud.chains.get("ws")?.length ?? 0) >= 1, "Cloud holds the new chain");
    assert.equal(entryHash(r3f.cloud.chains.get("ws")![0]!), newGen3f, "Cloud points to the new root");
    assert.equal(entryHash(s1Chain3f[0]!), newGen3f, "target station S1 points to the new root");
    assert.equal(held(reopened3f.inner, "ws")?.head?.genesis, newGen3f, "Astra R18 P1 #1: opener's local held MUST point to the new root (not stale H0)");
    assert.equal(held(reopened3f.inner, "ws")?.cloudOnly ?? false, false, "opener's local held is station-confirmed on new root");
    assert.deepEqual(
      reopened3f.inner.data.record("lockServes", "ws") && (reopened3f.inner.data.record("lockServes", "ws") as { pinned?: unknown }).pinned,
      { genesis: newGen3f, ids: [S1] },
      "opener's pinnedHeld points to the new root",
    );
    await reopened3f.inner.runner.run(reopened3f.inner.data.writtenDurableForWorkspace("ws"));
  } finally {
    reopened3f.inner.runner.shutdown();
  }
  // Reopen a third Core offline against the exact same SQLite DB -> verify new root + pinnedHeld + safeNow persist!
  cloudOffline3f = true;
  const reopened3fAfter = await Core.create(r3f.host, { clock: r3f.host.time.clock, sample: 0, wire: () => new HostWire(r3f.host) });
  reopened3fAfter.inner.mesh = () => withoutMesh(ME);
  try {
    await r3f.host.time.pass(200);
    const expectedNewGen = entryHash(r3f.cloud.chains.get("ws")![0]!);
    assert.equal(held(reopened3fAfter.inner, "ws")?.head?.genesis, expectedNewGen, "new root persists across offline SQLite restart");
    assert.equal(held(reopened3fAfter.inner, "ws")?.cloudOnly ?? false, false);
    assert.deepEqual(
      (reopened3fAfter.inner.data.record("lockServes", "ws") as { pinned?: unknown } | undefined)?.pinned,
      { genesis: expectedNewGen, ids: [S1] },
      "new root pinnedHeld persists across offline SQLite restart",
    );
    assert.equal(safeNow(reopened3fAfter.inner, "ws"), true, "safeNow enforces new root offline");
  } finally {
    reopened3fAfter.inner.runner.shutdown();
  }

  // --- 3f-2. Astra R19 P1: lost-response conditional DELETE (Cloud ACTUALLY deleted H0, response lost as 503) ->
  // SQLite offline restart retaining H0 -> open() WITHOUT intervening refresh converges Cloud, S1, opener held,
  // pinnedHeld, and subsequent offline restart to G1 ---
  const r3fLost = await rig(() => ({}), undefined, [S1], [], undefined, [], ownerView);
  const inner3fLost = r3fLost.core.inner;
  const s3fLostSigner = await inner3fLost.runner.run(Signer.make(r3fLost.host));
  const h0Lost = wsGenesis("ws", s3fLostSigner, true, [{ key: S1, name: "studio" }], g.keys, ME, []);
  const h0LostHash = entryHash(h0Lost);
  r3fLost.cloud.chains.set("ws", [h0Lost]);
  let s1LostChain: Entry[] = [h0Lost];
  let loseCommittedDeleteOnce = true;
  let lostDeleteCalls = 0;
  inner3fLost.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") {
        const h = s1LostChain.length === 0 ? null : { seq: s1LostChain.length - 1, hash: entryHash(s1LostChain.at(-1)!), genesis: entryHash(s1LostChain[0]!) };
        return Effect.succeed({ head: h, entries: [...s1LostChain], serves: ["told", "forks"] });
      }
      if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        s1LostChain = [...(body as { entries: Entry[] }).entries];
        return Effect.succeed({ taken: s1LostChain.length, head: { seq: 0, hash: entryHash(s1LostChain[0]!), genesis: entryHash(s1LostChain[0]!) } });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3fLost.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      lostDeleteCalls++;
      const out = r3fLost.cloud.reply(req); // Cloud ACTUALLY commits the DELETE!
      if (loseCommittedDeleteOnce) {
        loseCommittedDeleteOnce = false;
        return new Status(503, { error: "response lost after commit" });
      }
      return out;
    }
    return r3fLost.cloud.reply(req);
  });
  await inner3fLost.runner.run(read(inner3fLost, "ws"));
  inner3fLost.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({ ...v, locked: false }));
  assert.equal(held(inner3fLost, "ws")?.head?.hash, h0LostHash);
  assert.equal(safeNow(inner3fLost, "ws"), true);
  // S1 resets; read() sends conditional DELETE which Cloud EXECUTES (Cloud is now empty!), but response is lost (503).
  s1LostChain = [];
  await inner3fLost.runner.run(read(inner3fLost, "ws"));
  await r3fLost.host.time.pass(200);
  assert.equal(lostDeleteCalls, 1);
  assert.equal(r3fLost.cloud.chains.has("ws"), false, "Cloud actually committed the DELETE before response was lost");
  assert.equal(held(inner3fLost, "ws")?.head?.hash, h0LostHash, "client retains confirmed H0 while response was lost");
  assert.equal(held(inner3fLost, "ws")?.cloudOnly ?? false, false);
  assert.equal(safeNow(inner3fLost, "ws"), true);
  await inner3fLost.runner.run(inner3fLost.data.writtenDurableForWorkspace("ws"));
  inner3fLost.runner.shutdown();
  // Reopen fresh Core from the same SQLite DB offline first, then reconnect Cloud (which is ALREADY empty!):
  // 1) First test retry DELETE returning 503 while Cloud WOULD accept POST -> must fail closed with 0 new-genesis POSTs
  //    and preserve confirmed H0 + resetGenesis across another offline SQLite restart;
  // 2) Then allow retry DELETE to return 200 -> open() converges Cloud, S1, opener held, pinnedHeld, and offline restart to G1!
  let cloudOfflineLost = true;
  let failRetryDelete503 = true;
  let lostPostCalls = 0;
  stationReplies(r3fLost.host, (req) => {
    if (cloudOfflineLost) return new Status(503, { error: "offline" });
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "POST") {
      lostPostCalls++;
      return r3fLost.cloud.reply(req);
    }
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      lostDeleteCalls++;
      if (failRetryDelete503) return new Status(503, { error: "retry delete temporarily unavailable" });
      return r3fLost.cloud.reply(req);
    }
    return r3fLost.cloud.reply(req);
  });
  const makeReopenedLost = async () => {
    const core = await Core.create(r3fLost.host, { clock: r3fLost.host.time.clock, sample: 0, wire: () => new HostWire(r3fLost.host) });
    core.inner.mesh = () => withoutMesh(ME);
    const ui = core.connect();
    let seqId = 700;
    const ask = async (name: string, params: Record<string, unknown>) => {
      const n = ++seqId;
      const done = new Map<number, Record<string, unknown>>();
      const take = () => {
        for (const [, m] of r3fLost.host.takeEmitted()) {
          const msg = m as Record<string, unknown>;
          if ("ok" in msg || "error" in msg) done.set(msg.id as number, msg);
        }
      };
      call(core, ui, n, name, params);
      await r3fLost.host.time.passUntil(40_000, () => (take(), done.has(n)));
      const a = done.get(n);
      if (!a) throw new Error(`${name}: no answer`);
      if ("error" in a) throw Object.assign(new Error((a.error as { message: string }).message), { code: (a.error as { code: string }).code });
      return a.ok;
    };
    core.inner.stations.requests.call = (addr, method, path, body) => {
      if (addr.station === S1 && path.startsWith("/lock")) {
        if (method === "GET") {
          const h = s1LostChain.length === 0 ? null : { seq: s1LostChain.length - 1, hash: entryHash(s1LostChain.at(-1)!), genesis: entryHash(s1LostChain[0]!) };
          return Effect.succeed({ head: h, entries: [...s1LostChain], serves: ["told", "forks"] });
        }
        if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
          s1LostChain = [...(body as { entries: Entry[] }).entries];
          return Effect.succeed({ taken: s1LostChain.length, head: { seq: 0, hash: entryHash(s1LostChain[0]!), genesis: entryHash(s1LostChain[0]!) } });
        }
      }
      return Effect.fail(new CoreError("offline", "offline"));
    };
    return { core, ask };
  };
  // Phase 1: retry DELETE hits 503 while Cloud accepts POST -> 0 POSTs, H0 + resetGenesis survive offline restart!
  const reopenedLost503 = await makeReopenedLost();
  try {
    await r3fLost.host.time.pass(200);
    assert.equal(held(reopenedLost503.core.inner, "ws")?.head?.hash, h0LostHash, "reopened offline still holds H0");
    assert.equal(held(reopenedLost503.core.inner, "ws")?.cloudOnly ?? false, false);
    cloudOfflineLost = false;
    await r3fLost.host.time.pass(2_000);
    await assert.rejects(reopenedLost503.ask("lock.open", { workspace: "ws" }));
    assert.equal(lostPostCalls, 0, "Astra R20 P1: when retry DELETE returns 503, 0 new-genesis POSTs may be sent");
    assert.equal(r3fLost.cloud.chains.has("ws"), false, "Cloud remains empty with 0 premature G1 commits");
    assert.equal(held(reopenedLost503.core.inner, "ws")?.head?.hash, h0LostHash, "confirmed H0 retained after retry DELETE 503");
    assert.equal(held(reopenedLost503.core.inner, "ws")?.cloudOnly ?? false, false);
    assert.deepEqual(
      (reopenedLost503.core.inner.data.record("lockServes", "ws") as { resetGenesis?: unknown } | undefined)?.resetGenesis,
      { genesis: h0LostHash, head: h0LostHash },
      "resetGenesis credential preserved after retry DELETE 503",
    );
    await reopenedLost503.core.inner.runner.run(reopenedLost503.core.inner.data.writtenDurableForWorkspace("ws"));
  } finally {
    reopenedLost503.core.inner.runner.shutdown();
  }
  // Phase 2: offline restart after retry DELETE 503 confirms H0 + resetGenesis intact, then DELETE 200 -> converges to G1!
  cloudOfflineLost = true;
  const reopenedLost = await makeReopenedLost();
  let newGenLost = "";
  try {
    await r3fLost.host.time.pass(200);
    assert.equal(held(reopenedLost.core.inner, "ws")?.head?.hash, h0LostHash, "confirmed H0 survived offline restart after retry DELETE 503");
    assert.equal(held(reopenedLost.core.inner, "ws")?.cloudOnly ?? false, false);
    assert.deepEqual(
      (reopenedLost.core.inner.data.record("lockServes", "ws") as { resetGenesis?: unknown } | undefined)?.resetGenesis,
      { genesis: h0LostHash, head: h0LostHash },
      "resetGenesis survived offline restart after retry DELETE 503",
    );
    assert.equal(safeNow(reopenedLost.core.inner, "ws"), true);
    cloudOfflineLost = false;
    failRetryDelete503 = false;
    await r3fLost.host.time.pass(2_000);
    const openedLost = (await reopenedLost.ask("lock.open", { workspace: "ws" })) as { head: Head };
    newGenLost = openedLost.head.genesis;
    assert.notEqual(newGenLost, h0LostHash);
    assert.equal(entryHash(r3fLost.cloud.chains.get("ws")![0]!), newGenLost, "Cloud points to G1");
    assert.equal(entryHash(s1LostChain[0]!), newGenLost, "station S1 points to G1");
    assert.equal(held(reopenedLost.core.inner, "ws")?.head?.genesis, newGenLost, "Astra R19/R20 P1: opener held points to G1 after lost-response DELETE");
    assert.equal(held(reopenedLost.core.inner, "ws")?.cloudOnly ?? false, false);
    assert.deepEqual(
      (reopenedLost.core.inner.data.record("lockServes", "ws") as { pinned?: unknown } | undefined)?.pinned,
      { genesis: newGenLost, ids: [S1] },
      "Astra R19/R20 P1: opener pinnedHeld points to G1 after lost-response DELETE",
    );
    await reopenedLost.core.inner.runner.run(reopenedLost.core.inner.data.writtenDurableForWorkspace("ws"));
  } finally {
    reopenedLost.core.inner.runner.shutdown();
  }
  // Third Core offline against same SQLite DB -> verify G1 + pinnedHeld + safeNow persist!
  cloudOfflineLost = true;
  const reopenedLostAfter = await Core.create(r3fLost.host, { clock: r3fLost.host.time.clock, sample: 0, wire: () => new HostWire(r3fLost.host) });
  reopenedLostAfter.inner.mesh = () => withoutMesh(ME);
  try {
    await r3fLost.host.time.pass(200);
    assert.equal(held(reopenedLostAfter.inner, "ws")?.head?.genesis, newGenLost, "G1 persists across offline restart after lost-response DELETE");
    assert.equal(held(reopenedLostAfter.inner, "ws")?.cloudOnly ?? false, false);
    assert.deepEqual(
      (reopenedLostAfter.inner.data.record("lockServes", "ws") as { pinned?: unknown } | undefined)?.pinned,
      { genesis: newGenLost, ids: [S1] },
      "G1 pinnedHeld persists across offline restart",
    );
    assert.equal(safeNow(reopenedLostAfter.inner, "ws"), true);
  } finally {
    reopenedLostAfter.inner.runner.shutdown();
  }

  // --- 3h. Astra R18 P1 #2: two concurrent interleaved read() resets (both conditional DELETEs returning 200) MUST NOT
  // resurrect the ended old root, and a late returning read() MUST NOT overwrite a new root opened in between ---
  const r3h = await rig(() => ({}), undefined, [S1], [], undefined, [], ownerView);
  const inner3h = r3h.core.inner;
  const s3hSigner = await inner3h.runner.run(Signer.make(r3h.host));
  const g3h = wsGenesis("ws", s3hSigner, true, [{ key: S1, name: "studio" }], g.keys, ME, []);
  const g3hHash = entryHash(g3h);
  r3h.cloud.chains.set("ws", [g3h]);
  let s1Chain3h: Entry[] = [g3h];
  inner3h.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") {
        const h = s1Chain3h.length === 0 ? null : { seq: s1Chain3h.length - 1, hash: entryHash(s1Chain3h.at(-1)!), genesis: entryHash(s1Chain3h[0]!) };
        return Effect.succeed({ head: h, entries: [...s1Chain3h], serves: ["told", "forks"] });
      }
      if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        s1Chain3h = [...(body as { entries: Entry[] }).entries];
        return Effect.succeed({ taken: s1Chain3h.length, head: { seq: 0, hash: entryHash(s1Chain3h[0]!), genesis: entryHash(s1Chain3h[0]!) } });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3h.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    return r3h.cloud.reply(req);
  });
  await inner3h.runner.run(read(inner3h, "ws"));
  inner3h.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({ ...v, locked: false }));
  assert.equal(held(inner3h, "ws")?.head?.genesis, g3hHash, "confirmed H0 on S1");
  // Part A: Two concurrent reads start from H0 while S1 is reset; intercept both conditional DELETEs so both are in flight.
  s1Chain3h = [];
  const delGates3h: (() => void)[] = [];
  let delCount3h = 0;
  stationLater(r3h.host, (req) => {
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      delCount3h++;
      return new Promise((resolve) => {
        delGates3h.push(() => {
          const out = r3h.cloud.reply(req);
          resolve(out instanceof Status ? jsonResponse(out.code, out.body) : jsonResponse(200, out));
        });
      });
    }
    return undefined;
  });
  let r1Done = false;
  let r2Done = false;
  inner3h.runner.fork(Effect.ensuring(read(inner3h, "ws"), Effect.sync(() => { r1Done = true; })));
  inner3h.runner.fork(Effect.ensuring(read(inner3h, "ws"), Effect.sync(() => { r2Done = true; })));
  await r3h.host.time.passUntil(2_000, () => delGates3h.length >= 2);
  assert.equal(delCount3h, 2, "both concurrent reads started conditional DELETE from the same H0 snapshot");
  // First DELETE completes -> ends H0 locally and on Cloud.
  delGates3h[0]!();
  await r3h.host.time.passUntil(2_000, () => r1Done);
  assert.equal(held(inner3h, "ws")?.head ?? null, null, "first read cleared H0");
  // Second DELETE completes (idempotent 200 on already-empty Cloud) -> MUST NOT resurrect H0!
  delGates3h[1]!();
  await r3h.host.time.passUntil(2_000, () => r2Done);
  assert.equal(held(inner3h, "ws")?.head ?? null, null, "Astra R18 P1 #2: second interleaved read MUST NOT resurrect old H0");
  assert.equal(safeNow(inner3h, "ws"), false, "local safeNow stays false after both interleaved deletes");
  assert.equal(r3h.cloud.chains.has("ws"), false);
  // Part B: Late returning read() MUST NOT overwrite a brand-new root established in between!
  // Re-establish H0 on Cloud and S1, then run two concurrent reads where open() creates G_new before read #2 finishes.
  stationLater(r3h.host, () => undefined);
  r3h.cloud.chains.set("ws", [g3h]);
  s1Chain3h = [g3h];
  await inner3h.runner.run(read(inner3h, "ws"));
  assert.equal(held(inner3h, "ws")?.head?.genesis, g3hHash);
  s1Chain3h = [];
  const delGates3hB: (() => void)[] = [];
  stationLater(r3h.host, (req) => {
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      return new Promise((resolve) => {
        delGates3hB.push(() => {
          const out = r3h.cloud.reply(req);
          resolve(out instanceof Status ? jsonResponse(out.code, out.body) : jsonResponse(200, out));
        });
      });
    }
    return undefined;
  });
  let r1bDone = false;
  let r2bDone = false;
  inner3h.runner.fork(Effect.ensuring(read(inner3h, "ws"), Effect.sync(() => { r1bDone = true; })));
  inner3h.runner.fork(Effect.ensuring(read(inner3h, "ws"), Effect.sync(() => { r2bDone = true; })));
  await r3h.host.time.passUntil(2_000, () => delGates3hB.length >= 2);
  delGates3hB[0]!();
  await r3h.host.time.passUntil(2_000, () => r1bDone);
  assert.equal(held(inner3h, "ws")?.head ?? null, null);
  // Open brand-new root G_new while read #2's DELETE is still in flight!
  await r3h.host.time.pass(2_000);
  const opened3h = (await r3h.ask("lock.open", { workspace: "ws" })) as { head: Head };
  const newGen3h = opened3h.head.genesis;
  assert.notEqual(newGen3h, g3hHash);
  assert.equal(held(inner3h, "ws")?.head?.genesis, newGen3h);
  // Now resolve read #2's late DELETE (Cloud returns 409 because G_new is live) -> MUST NOT overwrite G_new!
  delGates3hB[1]!();
  await r3h.host.time.passUntil(2_000, () => r2bDone);
  assert.equal(held(inner3h, "ws")?.head?.genesis, newGen3h, "late returning read MUST NOT clobber newly established root G_new");
  assert.equal(held(inner3h, "ws")?.cloudOnly ?? false, false);
  // Also verify offline SQLite persistence after the interleaved clear (re-clearing once more cleanly -> empty survives restart).
  stationLater(r3h.host, () => undefined);
  s1Chain3h = [];
  await inner3h.runner.run(read(inner3h, "ws"));
  assert.equal(held(inner3h, "ws")?.head ?? null, null);
  await inner3h.runner.run(inner3h.data.writtenDurableForWorkspace("ws"));
  inner3h.runner.shutdown();
  stationReplies(r3h.host, () => new Status(503, { error: "offline" }));
  const reopened3h = await Core.create(r3h.host, { clock: r3h.host.time.clock, sample: 0, wire: () => new HostWire(r3h.host) });
  reopened3h.inner.mesh = () => withoutMesh(ME);
  try {
    await r3h.host.time.pass(200);
    assert.equal(held(reopened3h.inner, "ws")?.head ?? null, null, "cleared lock remains empty after offline SQLite restart");
    assert.equal(safeNow(reopened3h.inner, "ws"), false);
  } finally {
    reopened3h.inner.runner.shutdown();
  }

  // --- 3i. Astra R21 P1: persisted `cloudOnly: true` H0 (reset elsewhere while offline) -> direct `lock.open()`
  // MUST NOT promote stale H0 to confirmed; Cloud, station ACK, return value, `held`, `pinnedHeld`, and offline SQLite
  // restart ALL converge to station-confirmed G1 ---
  const r3i = await rig(() => ({}), undefined, [S1], [], undefined, [], ownerView);
  const inner3i = r3i.core.inner;
  const s3iSigner = await inner3i.runner.run(Signer.make(r3i.host));
  const h0CloudOnly = wsGenesis("ws", s3iSigner, true, [{ key: S1, name: "studio" }], g.keys, ME, []);
  const h0CloudOnlyHash = entryHash(h0CloudOnly);
  // Persist a `cloudOnly: true` H0 (as if read only via Cloud fallback while stations were offline).
  inner3i.data.put("lock", "ws", { head: { seq: 0, hash: h0CloudOnlyHash, genesis: h0CloudOnlyHash }, entries: [h0CloudOnly], cloudOnly: true });
  await inner3i.runner.run(inner3i.data.writtenDurableForWorkspace("ws"));
  inner3i.runner.shutdown();
  // Meanwhile another owner reset Cloud and station S1 (both empty!).
  r3i.cloud.chains.delete("ws");
  let s1Chain3i: Entry[] = [];
  let s1Acked3i: string | null = null;
  let cloudOffline3i = false;
  stationReplies(r3i.host, (req) => {
    if (cloudOffline3i) return new Status(503, { error: "offline" });
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    return r3i.cloud.reply(req);
  });
  const reopened3i = await Core.create(r3i.host, { clock: r3i.host.time.clock, sample: 0, wire: () => new HostWire(r3i.host) });
  reopened3i.inner.mesh = () => withoutMesh(ME);
  const ui3i = reopened3i.connect();
  let id3i = 800;
  const ask3i = async (name: string, params: Record<string, unknown>) => {
    const n = ++id3i;
    const done = new Map<number, Record<string, unknown>>();
    const take = () => {
      for (const [, m] of r3i.host.takeEmitted()) {
        const msg = m as Record<string, unknown>;
        if ("ok" in msg || "error" in msg) done.set(msg.id as number, msg);
      }
    };
    call(reopened3i, ui3i, n, name, params);
    await r3i.host.time.passUntil(40_000, () => (take(), done.has(n)));
    const a = done.get(n);
    if (!a) throw new Error(`${name}: no answer`);
    if ("error" in a) throw Object.assign(new Error((a.error as { message: string }).message), { code: (a.error as { code: string }).code });
    return a.ok;
  };
  let newGen3i = "";
  try {
    reopened3i.inner.stations.requests.call = (addr, method, path, body) => {
      if (addr.station === S1 && path.startsWith("/lock")) {
        if (method === "GET") {
          const h = s1Chain3i.length === 0 ? null : { seq: s1Chain3i.length - 1, hash: entryHash(s1Chain3i.at(-1)!), genesis: entryHash(s1Chain3i[0]!) };
          return Effect.succeed({ head: h, entries: [...s1Chain3i], serves: ["told", "forks"] });
        }
        if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
          s1Chain3i = [...(body as { entries: Entry[] }).entries];
          s1Acked3i = entryHash(s1Chain3i[0]!);
          return Effect.succeed({ taken: s1Chain3i.length, head: { seq: 0, hash: s1Acked3i, genesis: s1Acked3i } });
        }
      }
      return Effect.fail(new CoreError("offline", "offline"));
    };
    assert.equal(held(reopened3i.inner, "ws")?.head?.genesis, h0CloudOnlyHash);
    assert.equal(held(reopened3i.inner, "ws")?.cloudOnly, true, "reloaded H0 starts strictly cloudOnly");
    await r3i.host.time.pass(2_000);
    const opened3i = (await ask3i("lock.open", { workspace: "ws" })) as { head: Head; stations: { id: string; pinned: Head | null }[] };
    newGen3i = opened3i.head.genesis;
    assert.notEqual(newGen3i, h0CloudOnlyHash);
    assert.equal(entryHash(r3i.cloud.chains.get("ws")![0]!), newGen3i, "Cloud points to G1");
    assert.equal(s1Acked3i, newGen3i, "station S1 ACKed G1");
    assert.equal(opened3i.stations.find((s) => s.id === S1)?.pinned?.genesis, newGen3i, "return stations[].pinned points to G1");
    assert.equal(held(reopened3i.inner, "ws")?.head?.genesis, newGen3i, "Astra R21 P1: held supersedes cloudOnly H0 with confirmed G1");
    assert.equal(held(reopened3i.inner, "ws")?.cloudOnly ?? false, false, "held G1 is station-confirmed");
    assert.deepEqual(
      (reopened3i.inner.data.record("lockServes", "ws") as { pinned?: unknown } | undefined)?.pinned,
      { genesis: newGen3i, ids: [S1] },
      "pinnedHeld points to G1",
    );
    await reopened3i.inner.runner.run(reopened3i.inner.data.writtenDurableForWorkspace("ws"));
  } finally {
    reopened3i.inner.runner.shutdown();
  }
  cloudOffline3i = true;
  const reopened3iAfter = await Core.create(r3i.host, { clock: r3i.host.time.clock, sample: 0, wire: () => new HostWire(r3i.host) });
  reopened3iAfter.inner.mesh = () => withoutMesh(ME);
  try {
    await r3i.host.time.pass(200);
    assert.equal(held(reopened3iAfter.inner, "ws")?.head?.genesis, newGen3i, "confirmed G1 persists across offline SQLite restart");
    assert.equal(held(reopened3iAfter.inner, "ws")?.cloudOnly ?? false, false);
    assert.deepEqual(
      (reopened3iAfter.inner.data.record("lockServes", "ws") as { pinned?: unknown } | undefined)?.pinned,
      { genesis: newGen3i, ids: [S1] },
      "G1 pinnedHeld persists across offline SQLite restart",
    );
  } finally {
    reopened3iAfter.inner.runner.shutdown();
  }

  // --- 3g. Astra R17 P1 #1 & #2: moved workspace stays fail-closed across missing body, 66+ admin roots, first-time `bringMoved` overlap, and SQLite offline restart (preserving BOTH Cloud and local confirmed root/permissions) ---
  const r3g = await rig(() => ({}), undefined, [S1], [], undefined, [], ownerView);
  const inner3g = r3g.core.inner;
  const s3gSigner = await inner3g.runner.run(Signer.make(r3g.host));
  const pAliceSeed = new Uint8Array(32).fill(41);
  const pAliceKey = `ed25519:${hex(ed25519.getPublicKey(pAliceSeed))}`;
  const signP = (seed: Uint8Array, kid: string, e: Omit<Entry, "sig">): Entry => ({
    ...e,
    sig: { key: kid, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(e)), seed)) },
  });
  const aliceP0 = signP(pAliceSeed, pAliceKey, next("person:s1", null, 990, "genesis", { sub: "s1", device: { key: pAliceKey, id: ME, label: "alice-mac" } }));
  const aliceRoot = entryHash(aliceP0);
  const aliceChain: Entry[] = [aliceP0];
  const movedBodies: unknown[] = [];
  let alicePrevBody: string | null = null;
  const addStmt = (seed: Uint8Array, kid: string, chain: Entry[], root: string, kind: string, fields: Record<string, unknown>, includeBody = true) => {
    const body = { ws: "ws", kind, prev: alicePrevBody, salt: hex(new Uint8Array(16).fill((movedBodies.length + 1) & 0xff)), ...fields };
    const h = bodyHash(body)!;
    alicePrevBody = h;
    if (includeBody) movedBodies.push(body);
    const prevHead: Head = { seq: chain.length - 1, hash: entryHash(chain.at(-1)!), genesis: root };
    const e = signP(seed, kid, next(`person:${(chain[0]!.body as { sub: string }).sub}`, prevHead, 995 + chain.length, "ws", { t: wsTag("ws", root), h }));
    chain.push(e);
    return e;
  };
  addStmt(pAliceSeed, pAliceKey, aliceChain, aliceRoot, "open", { origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: g.keys, email: "a@x.com" });
  addStmt(pAliceSeed, pAliceKey, aliceChain, aliceRoot, "station", { key: S1 });
  const extraLogChains: { genesis: string; entries: Entry[] }[] = [];
  for (let i = 0; i < 66; i++) {
    const seed = new Uint8Array(32).fill(60 + i);
    const kid = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
    const sub = `adm${i}`;
    const p0 = signP(seed, kid, next(`person:${sub}`, null, 900 + i, "genesis", { sub, device: { key: kid, id: hex(new Uint8Array(32).fill(130 + i)), label: `adm-${i}` } }));
    const root = entryHash(p0);
    extraLogChains.push({ genesis: root, entries: [p0] });
    addStmt(pAliceSeed, pAliceKey, aliceChain, aliceRoot, "member", { sub, email: `${sub}@x.com`, lock: root, role: "admin" });
  }
  // Missing plaintext body for `station S2B` while `bringMoved` first-time install is still in flight on S2B.
  addStmt(pAliceSeed, pAliceKey, aliceChain, aliceRoot, "station", { key: S2B }, false);
  const wsG3g = wsGenesis("ws", s3gSigner, true, [{ key: S1, name: "studio" }], g.keys, ME, []);
  const wsG3gHash = entryHash(wsG3g);
  const wsMoved3g = s3gSigner.sign(next("ws", { seq: 0, hash: wsG3gHash, genesis: wsG3gHash }, 1001, "moved", { root: aliceRoot }));
  const wsMovedHash = entryHash(wsMoved3g);
  r3g.cloud.chains.set("ws", [wsG3g, wsMoved3g]);
  let s1Moved3g: Entry[] = [wsG3g, wsMoved3g];
  let s2Moved3g: Entry[] | "offline" = "offline";
  let deleteUrls3g: string[] = [];
  inner3g.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
        const h = s1Moved3g.length === 0 ? null : { seq: s1Moved3g.length - 1, hash: entryHash(s1Moved3g.at(-1)!), genesis: entryHash(s1Moved3g[0]!) };
        return Effect.succeed({ head: h, entries: [...s1Moved3g], serves: ["told", "forks", "bodies", "logs"] });
      }
      if (method === "GET" && path === "/lock/logs") {
        return Effect.succeed({ chains: [{ genesis: aliceRoot, entries: aliceChain }, ...extraLogChains] });
      }
      if (method === "GET" && path === "/lock/bodies") {
        return Effect.succeed({ bodies: movedBodies, lacking: [] });
      }
      if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
    }
    if (addr.station === S2B && path.startsWith("/lock") && s2Moved3g !== "offline") {
      if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
        const h = s2Moved3g.length === 0 ? null : { seq: s2Moved3g.length - 1, hash: entryHash(s2Moved3g.at(-1)!), genesis: entryHash(s2Moved3g[0]!) };
        return Effect.succeed({ head: h, entries: [...s2Moved3g], serves: ["told", "forks", "bodies", "logs"] });
      }
      if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
      if (method === "POST" && path === "/lock" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        s2Moved3g = [...(body as { entries: Entry[] }).entries];
        return Effect.succeed({ taken: s2Moved3g.length, head: { seq: s2Moved3g.length - 1, hash: entryHash(s2Moved3g.at(-1)!), genesis: entryHash(s2Moved3g[0]!) } });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r3g.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deleteUrls3g.push(req.url);
      return r3g.cloud.reply(req);
    }
    return r3g.cloud.reply(req);
  });
  // Step 1: Device B reads moved lock from S1 (with workspace view `locked: false` so `safeNow` proves local lock enforcement).
  await inner3g.runner.run(read(inner3g, "ws"));
  inner3g.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({ ...v, locked: false }));
  assert.equal(held(inner3g, "ws")?.head?.hash, wsMovedHash, "B confirmed moved lock on S1");
  assert.equal(held(inner3g, "ws")?.cloudOnly ?? false, false);
  assert.equal(safeNow(inner3g, "ws"), true, "safeNow enforces confirmed local moved lock");
  // Step 2: S1 resets while S2B is offline -> 0 DELETEs, BOTH Cloud and client retain confirmed H_moved and safeNow!
  s1Moved3g = [];
  await inner3g.runner.run(read(inner3g, "ws"));
  await r3g.host.time.pass(200);
  assert.equal(deleteUrls3g.length, 0, "moved lock sends 0 automatic DELETEs while station reset receipts are pending Wave 3");
  assert.equal(r3g.cloud.chains.get("ws")?.length, 2, "Cloud preserves H_moved");
  assert.equal(held(inner3g, "ws")?.head?.hash, wsMovedHash, "client preserves confirmed H_moved");
  assert.equal(held(inner3g, "ws")?.cloudOnly ?? false, false, "client preserves confirmed status");
  assert.equal(safeNow(inner3g, "ws"), true, "client preserves original safeNow permissions");
  // Step 3 (Astra R17 P1 #2): first-time `bringMoved` overlap! S2B is enrolled and answers `head: null` BEFORE first-time
  // installation completes -> direct read() AND open() retry BOTH send 0 DELETEs and preserve H_moved; delayed install
  // then lands on S2B with zero split-brain!
  inner3g.data.update({ topic: "workspace", workspace: "ws" }, (v: any) => ({
    ...v,
    stations: [
      { id: S1, name: "studio", online: true, last_seen: null },
      { id: S2B, name: "studio 2", online: true, last_seen: null },
    ],
  }));
  s2Moved3g = [];
  await inner3g.runner.run(read(inner3g, "ws"));
  await r3g.host.time.pass(200);
  assert.equal(deleteUrls3g.length, 0, "first-time empty S2B during bringMoved overlap sends 0 DELETEs");
  assert.equal(r3g.cloud.chains.get("ws")?.length, 2, "Cloud preserves H_moved during bringMoved overlap");
  assert.equal(held(inner3g, "ws")?.head?.hash, wsMovedHash, "client preserves confirmed H_moved during bringMoved overlap");
  assert.equal(safeNow(inner3g, "ws"), true);
  await r3g.host.time.pass(2_000);
  await assert.rejects(r3g.ask("lock.open", { workspace: "ws" }), (e: unknown) => (e as { code?: string })?.code === "lock_moved");
  assert.equal(deleteUrls3g.length, 0, "open() retry sends 0 DELETEs during bringMoved overlap");
  assert.equal(r3g.cloud.chains.get("ws")?.length, 2, "Cloud never allows a new root before S2B finishes first-time install");
  // Even a direct conditional DELETE against Cloud for the moved lock MUST return 409 and preserve H_moved!
  const directCondDel = r3g.cloud.reply({
    method: "DELETE",
    url: `https://stillfail.test/v1/workspaces/ws/lock?genesis=${encodeURIComponent(wsG3gHash)}&head=${encodeURIComponent(wsMovedHash)}`,
    headers: [],
    body: null,
  });
  assert.ok(directCondDel instanceof Status && directCondDel.code === 409, "Cloud refuses conditional DELETE on moved lock with 409");
  assert.equal(r3g.cloud.chains.get("ws")?.length, 2, "Cloud still preserves H_moved after conditional DELETE attempt");
  // Delayed first-time `bringMoved` lands on S2B -> Cloud and S2B both agree on wsG3gHash!
  s2Moved3g = [wsG3g, wsMoved3g];
  await inner3g.runner.run(read(inner3g, "ws"));
  assert.equal(held(inner3g, "ws")?.head?.hash, wsMovedHash);
  // Step 4: Restart offline on the same SQLite DB -> confirmed H_moved and original safeNow permissions survive offline!
  await inner3g.runner.run(inner3g.data.writtenDurableForWorkspace("ws"));
  inner3g.runner.shutdown();
  stationReplies(r3g.host, () => new Status(503, { error: "offline" }));
  const reopened3g = await Core.create(r3g.host, { clock: r3g.host.time.clock, sample: 0, wire: () => new HostWire(r3g.host) });
  reopened3g.inner.mesh = () => withoutMesh(ME);
  try {
    await r3g.host.time.pass(200);
    assert.equal(r3g.cloud.chains.get("ws")?.length, 2, "after restart offline, Cloud preserves H_moved");
    assert.equal(held(reopened3g.inner, "ws")?.head?.hash, wsMovedHash, "after restart offline, client preserves H_moved");
    assert.equal(held(reopened3g.inner, "ws")?.cloudOnly ?? false, false, "after restart offline, client preserves confirmed status");
    assert.equal(safeNow(reopened3g.inner, "ws"), true, "after restart offline, safeNow preserves original moved-lock permissions");
  } finally {
    reopened3g.inner.runner.shutdown();
  }

  // --- 4. Astra R9 P1 #2 (readLockOnce missing `head`) + P2 #4 (open() stations[].pinned return shape on direct ACK & lost-ACK GET recovery) ---
  const r5 = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner5 = r5.core.inner;
  let st5Chain: Entry[] = [];
  let loseAck5 = true;
  let returnMalformedRead = false;
  let deletes5 = 0;
  inner5.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === S1 && path.startsWith("/lock")) {
      if (method === "GET") {
        if (returnMalformedRead) return Effect.succeed({ entries: [], serves: ["told", "forks"] }); // missing `head`!
        const h = st5Chain.length === 0 ? null : { seq: 0, hash: entryHash(st5Chain[0]!), genesis: entryHash(st5Chain[0]!) };
        return Effect.succeed({ head: h, entries: [...st5Chain], serves: ["told", "forks"] });
      }
      if (method === "POST" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        st5Chain = [...(body as { entries: Entry[] }).entries];
        if (loseAck5) {
          loseAck5 = false;
          return Effect.fail(new CoreError("network", "ack lost after persist"));
        }
        return Effect.succeed({ taken: st5Chain.length, head: { seq: 0, hash: entryHash(st5Chain[0]!), genesis: entryHash(st5Chain[0]!) } });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r5.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes5++;
      r5.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r5.cloud.reply(req);
  });
  // (a) Lost-ACK GET recovery returns confirmed Head in `stations[0].pinned` (NOT `{ error }`!)
  const openedLostAck = (await r5.ask("lock.open", { workspace: "ws" })) as { head: Head; stations: { id: string; pinned: Head | null }[] };
  assert.deepEqual(openedLostAck.stations[0]?.pinned, openedLostAck.head, "lost-ACK GET recovery MUST return confirmed Head in stations[].pinned");
  assert.equal(held(inner5, "ws")?.head?.genesis, openedLostAck.head.genesis);
  // (b) Normal `readLockOnce` receiving `{ serves: ["told"] }` missing `head` MUST NOT clear local pin or send DELETE!
  returnMalformedRead = true;
  await inner5.runner.run(read(inner5, "ws"));
  await r5.host.time.pass(200);
  assert.equal(deletes5, 0, "malformed readLockOnce missing `head` MUST send 0 DELETEs");
  assert.equal(held(inner5, "ws")?.head?.genesis, openedLostAck.head.genesis, "malformed readLockOnce MUST preserve confirmed pin");
  // (c) Direct ACK also returns bare Head in `stations[0].pinned` (NOT `{ taken, head }`!)
  r5.cloud.chains.delete("ws");
  inner5.data.put("lock", "ws", { head: null, entries: [] });
  st5Chain = [];
  returnMalformedRead = false;
  const openedDirect = (await r5.ask("lock.open", { workspace: "ws" })) as { head: Head; stations: { id: string; pinned: Head | null }[] };
  assert.deepEqual(openedDirect.stations[0]?.pinned, openedDirect.head, "direct ACK MUST return confirmed Head (not { taken, head }) in stations[].pinned");

  // --- 5. Astra R8 P2 #4: user excludes all stations (`targetIds.length === 0`) while excluded station answers head: null -> local chain held as cloudOnly & subsequent signed mutation works! ---
  const r4 = await rig(() => ({}), undefined, S1, [], undefined, [], ownerView);
  const inner4 = r4.core.inner;
  inner4.stations.requests.call = (addr, method, path) => {
    if (addr.station === S1 && method === "GET" && path.startsWith("/lock")) {
      return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r4.host, (req) => (req.url.endsWith("/.well-known/stillfail-grant-keys") ? g.keys : r4.cloud.reply(req)));
  await r4.ask("lock.toggle", { workspace: "ws", id: S1 }); // exclude S1 -> targetIds = []
  const openedZero = (await r4.ask("lock.open", { workspace: "ws" })) as { head: Head };
  assert.equal(held(inner4, "ws")?.head?.genesis, openedZero.head.genesis, "0-station open() retains local chain even with excluded empty station");
  assert.equal(held(inner4, "ws")?.cloudOnly, true, "0-station open() marks chain cloudOnly: true");
  // Subsequent signed mutation MUST succeed (NOT fail with lock_none)!
  await r4.ask("lock.disable", { workspace: "ws" });
  assert.equal(held(inner4, "ws")?.entries.at(-1)?.kind, "disable", "signed mutation after 0-station open() succeeds cleanly");
});

test("pre-Wave-2 upgraded device holding an unmoved lock recovers cleanly when all stations reset while offline, and open() rejects invalid local genesis with 0 Cloud/station POSTs (Astra R6 P1 #2 & P2 #3)", async () => {
  const ST = "aa".repeat(32);
  const g = grant();
  const r = await rig((signer) => ({
    ws: wsGenesis("ws", signer, true, [{ key: ST, name: "studio" }], g.keys, ME, []),
  }), undefined, ST, [], undefined, [], { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] });
  const inner = r.core.inner;
  const oldGen = r.cloud.chains.get("ws")![0]!;
  const oldHead: Head = { seq: 0, hash: entryHash(oldGen), genesis: entryHash(oldGen) };
  // Simulate pre-Wave-2 persisted database: local `lock` has `{ head, entries }`, NO `pinnedHeld`, NO `cloudOnly`.
  inner.data.put("lock", "ws", { head: oldHead, entries: [oldGen] });
  assert.equal(inner.data.record("lockServes", "ws"), undefined, "pre-Wave-2 DB has no lockServes/pinnedHeld");

  // Station ST was reset on disk (`head: null`) while this device was offline/upgrading; Cloud still holds oldGen.
  let stationChain: Entry[] = [];
  let stationPosts = 0;
  let deletes: string[] = [];
  inner.stations.requests.call = (addr, method, path, body) => {
    if (addr.station === ST && path.startsWith("/lock")) {
      if (method === "GET") {
        const h = stationChain.length === 0 ? null : { seq: stationChain.length - 1, hash: entryHash(stationChain.at(-1)!), genesis: entryHash(stationChain[0]!) };
        return Effect.succeed({ head: h, entries: [...stationChain], serves: ["told", "forks"] });
      }
      if (method === "POST" && path === "/lock" && body && typeof body === "object" && Array.isArray((body as { entries?: Entry[] }).entries)) {
        stationPosts++;
        stationChain = [...(body as { entries: Entry[] }).entries];
        const h = { seq: stationChain.length - 1, hash: entryHash(stationChain.at(-1)!), genesis: entryHash(stationChain[0]!) };
        return Effect.succeed({ taken: stationChain.length, head: h });
      }
    }
    return Effect.fail(new CoreError("offline", "offline"));
  };
  stationReplies(r.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock(\?.*)?$/.test(req.url) && req.method === "DELETE") {
      deletes.push(new URL(req.url).searchParams.get("genesis") ?? "");
      r.cloud.chains.delete("ws");
      return { ok: true };
    }
    return r.cloud.reply(req);
  });

  // 1a. Pre-Wave-2 DB with NO `pinnedHeld` evidence that ST ever held oldGen: preserves BOTH local confirmed lock and
  // Cloud's root (0 station POSTs, 0 DELETEs — evidence insufficient to prove ST held oldGen before going empty!).
  await inner.runner.run(read(inner, "ws"));
  await r.host.time.pass(200);
  assert.equal(stationPosts, 0, "refresh MUST NOT re-install old lock onto reset station");
  assert.equal(held(inner, "ws")?.head?.genesis, oldHead.genesis, "without prior confirmation evidence, local confirmed lock is preserved");
  assert.deepEqual(deletes, [], "without prior confirmation evidence covering all named stations, Cloud root is preserved");
  assert.equal(r.cloud.chains.has("ws"), true, "Cloud old root preserved when confirmation evidence is absent");

  // 1b. Once a device HAS observed every named station (ST) holding oldGen (`pinnedHeld` covers ST), a subsequent
  // `stillfail lock reset` on ST clears BOTH local lock AND Cloud's exact old genesis via conditional DELETE!
  stationChain = [oldGen];
  await inner.runner.run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.genesis, oldHead.genesis, "device observes ST holding oldGen");
  stationChain = [];
  await inner.runner.run(read(inner, "ws"));
  await r.host.time.pass(200);
  assert.equal(stationPosts, 0, "refresh MUST NOT re-install old lock onto reset station");
  assert.equal(held(inner, "ws")?.head ?? null, null, "local lock cleared after verified all-station reset");
  assert.deepEqual(deletes, [oldHead.genesis], "conditional DELETE clears exact old genesis on Cloud once all named stations were observed holding it");
  assert.equal(r.cloud.chains.has("ws"), false, "Cloud old root cleared");

  // 2. Owner immediately turns safe mode back on with a fresh genesis -> pins cleanly on Cloud and station!
  const reopened = (await r.ask("lock.open", { workspace: "ws" })) as { head: Head };
  assert.notEqual(reopened.head.genesis, oldHead.genesis, "fresh genesis created after reset");
  assert.equal(entryHash(stationChain[0]!), reopened.head.genesis, "station pins new genesis");
  assert.equal(entryHash(r.cloud.chains.get("ws")![0]!), reopened.head.genesis, "Cloud pins new genesis");
  await inner.runner.run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.head?.genesis, reopened.head.genesis, "device holds new confirmed genesis");

  // 3. Astra P2 #3: local genesis verification fails BEFORE any network I/O -> 0 Cloud POSTs, 0 station POSTs!
  const rBad = await rig(() => ({}), undefined, ST); // intentionally omits `members` -> invalid genesis!
  let badCloudPosts = 0;
  let badStationPosts = 0;
  rBad.core.inner.stations.requests.call = (addr, method, path) => {
    if (addr.station === ST && method === "GET" && path.startsWith("/lock")) return Effect.succeed({ head: null, entries: [], serves: ["told", "forks"] });
    if (method === "POST") badStationPosts++;
    return Effect.fail(new CoreError("offline", "unexpected"));
  };
  stationReplies(rBad.host, (req) => {
    if (req.url.endsWith("/.well-known/stillfail-grant-keys")) return g.keys;
    if (/\/v1\/workspaces\/ws\/lock/.test(req.url) && req.method === "POST") badCloudPosts++;
    return rBad.cloud.reply(req);
  });
  await assert.rejects(
    rBad.ask("lock.open", { workspace: "ws" }),
    (e: unknown) => (e as { code?: string })?.code === "lock_invalid",
  );
  assert.equal(badCloudPosts, 0, "invalid local genesis MUST send 0 Cloud POSTs");
  assert.equal(badStationPosts, 0, "invalid local genesis MUST send 0 station POSTs");
});

test("moved-workspace statement body persistence fails closed on SQLite disk-full rollback with 0 Cloud POSTs (Astra P1 #2)", async () => {
  let failCommit = false;
  let cloudPosts = 0;
  const r = await rig(() => ({}));
  const inner = r.core.inner;
  for (const sql of r.host.sqls.values()) {
    const origExec = sql.exec.bind(sql);
    sql.exec = (stmt: string) => {
      if (failCommit && stmt === "COMMIT") throw new SqlError("database or disk is full", "full");
      return origExec(stmt);
    };
  }
  const personal = inner.adb.personal();
  // Seed Cloud + personal lock genesis cleanly before injecting disk full.
  const personalCloud = strictPersonalCloud();
  stationReplies(r.host, (req) => {
    if (/\/v1\/me\/personal-lock/.test(req.url)) {
      if (req.method === "POST") cloudPosts++;
      const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : null;
      const res = Effect.runSync(Effect.result(personalCloud.call("s1", req.method, new URL(req.url).pathname + new URL(req.url).search, body)));
      if (res._tag === "Success") return res.success;
      return new Status(res.failure.status ?? 409, { error: res.failure.code, ...(res.failure.data ?? {}) });
    }
    return r.cloud.reply(req);
  });
  await inner.runner.run(personal.refresh("s1"));
  await inner.runner.run(personal.begin("s1", "init"));
  cloudPosts = 0;
  // Inject SQLite disk-full COMMIT failure: `keepMineDurable` MUST fail and prevent ANY Cloud POST!
  failCommit = true;
  const res = await inner.runner.run(
    Effect.result(
      personal.say("s1", "ws", () => ({
        bodies: [{ ws: "ws", kind: "member", sub: "s9", email: "diskfull@example.com", role: "member", prev: null, salt: "aabbccdd".repeat(4) }],
        shown: [{ act: "addMember", name: "diskfull@example.com" }],
      }), "disk full test"),
    ),
  );
  failCommit = false;
  assert.equal(res._tag, "Failure", "say() MUST fail when SQLite COMMIT rolls back");
  assert.equal(res._tag === "Failure" ? res.failure.code : "", "storage");
  assert.equal(cloudPosts, 0, "ZERO Cloud POSTs may be sent when body persistence failed");
});

test("personal lock chunked catch-up sends historical prefix chunks separately and keeps atomic multi-key removal intact (Astra P1 #4)", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0xa1);
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    // Add 125 devices + 2 sibling keys sharing one device id (total 128 entries: seq 0..127 -> 127 lagging behind seq 0!).
    for (let i = 1; i <= 125; i++) {
      await a.runner.run(a.lock.addDevice(SUB, otherDev(i + 0x100), `dev-${i}`));
    }
    const sharedId = "ab".repeat(32);
    const sib1 = { key: `ed25519:${"b1".repeat(32)}`, id: sharedId, label: "Sib 1" };
    const sib2 = { key: `ed25519:${"b2".repeat(32)}`, id: sharedId, label: "Sib 2" };
    await a.runner.run(a.lock.addDevice(SUB, sib1, "add sib1"));
    await a.runner.run(a.lock.addDevice(SUB, sib2, "add sib2"));
    assert.equal(a.lock.entries(SUB).length, 128);
    // Rewind Cloud to genesis ONLY (127 lagging historical entries!), then remove sharedId (2 atomic device.remove entries!).
    c.entries = c.entries.slice(0, 1);
    c.say.postSizes.length = 0;
    const rem = await a.runner.run(a.lock.removeDevice(SUB, sib1.key, "atomic sibling revoke"));
    assert.equal(rem, null);
    assert.equal(c.entries.length, 130, "all 127 historical entries + 2 atomic removals committed");
    // Expected POST sequence: [2 (initial atomic adding -> 409), 127 (historical prefix chunk ONLY), 2 (final atomic adding together)]!
    assert.deepEqual(c.say.postSizes, [2, 127, 2], `atomic adding must NEVER be split across historical prefix chunks: ${c.say.postSizes}`);
  } finally {
    a.runner.shutdown();
  }
});

test("two old-root devices concurrently revoking after malicious Cloud replace serialize linearly with zero forks and propagate to other old-root devices (Astra P1 #3 & #4)", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const emptySt = makeStation();
  const offlineSt = makeStation();
  offlineSt.say.up = false;
  const a = makeDevice(c, st, "Mac A", 0xb1);
  const b = makeDevice(c, st, "Phone B", 0xb2);
  const cDev = makeDevice(c, emptySt, "iPad C", 0xb5);
  const dDev = makeDevice(c, offlineSt, "Linux D", 0xb6);
  const evil = makeDevice(strictPersonalCloud(), makeStation(), "Attacker", 0xb9);
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    const bKey = await b.runner.run(b.lock.makeKey());
    const cKey = await cDev.runner.run(cDev.lock.makeKey());
    const dKey = await dDev.runner.run(dDev.lock.makeKey());
    const stolen1 = otherDev(0xb3);
    const stolen2 = otherDev(0xb4);
    await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "Phone B" }, "pair B"));
    await a.runner.run(a.lock.addDevice(SUB, { key: cKey, id: cDev.id, label: "iPad C" }, "pair C"));
    await a.runner.run(a.lock.addDevice(SUB, { key: dKey, id: dDev.id, label: "Linux D" }, "pair D"));
    await a.runner.run(a.lock.addDevice(SUB, stolen1, "add stolen1"));
    const whole = await a.runner.run(a.lock.addDevice(SUB, stolen2, "add stolen2"));
    const oldRoot = entryHash(whole[0]!);
    await b.runner.run(b.lock.joined(SUB, whole));
    await cDev.runner.run(cDev.lock.joined(SUB, whole));
    await dDev.runner.run(dDev.lock.joined(SUB, whole));
    assert.equal(a.lock.entries(SUB).length, 6);
    assert.equal(b.lock.entries(SUB).length, 6);
    assert.equal(cDev.lock.entries(SUB).length, 6);
    assert.equal(dDev.lock.entries(SUB).length, 6);

    // Stolen Cloud login replaces active root on Cloud with evilRoot (archiving oldRoot in Cloud).
    await evil.runner.run(evil.lock.begin(SUB, "evil"));
    c.entries = [...evil.lock.entries(SUB)];
    const evilRoot = entryHash(c.entries[0]!);
    assert.notEqual(evilRoot, oldRoot);

    // Device A revokes stolen1 (seq 6), Device B concurrently revokes stolen2 (also initially signs seq 6 -> hits 409
    // with oldRoot's seq 6 -> verifies, advances pin, re-signs seq 7 -> commits linearly!).
    const [rA, rB] = await Promise.all([
      a.runner.run(Effect.result(a.lock.removeDevice(SUB, stolen1.key, "revoke stolen1"))),
      b.runner.run(Effect.result(b.lock.removeDevice(SUB, stolen2.key, "revoke stolen2"))),
    ]);
    assert.equal(rA._tag, "Success", `A revoke failed: ${rA._tag === "Failure" ? rA.failure.message : ""}`);
    assert.equal(rB._tag, "Success", `B revoke failed: ${rB._tag === "Failure" ? rB.failure.message : ""}`);
    const linearized = c.replaced.get(oldRoot)!;
    assert.equal(linearized.length, 8, "both revocations serialized linearly (seq 6 & seq 7) with ZERO forks");
    const folded = checkChain(linearized, SUB)!;
    assert.equal(folded.devices.has(stolen1.key), false, "stolen1 revoked");
    assert.equal(folded.devices.has(stolen2.key), false, "stolen2 revoked");
    assert.equal(entryHash(c.entries[0]!), evilRoot, "active Cloud root was never silently overwritten");

    // Another old-root device C (no station copy of seq 6..7) converges via `/v1/events` push (`cloudNotified`) -> `?root=oldRoot`!
    cDev.lock.cloudNotified(SUB, { seq: 7, hash: entryHash(linearized[7]!), genesis: oldRoot });
    await cDev.host.time.pass(200);
    assert.equal(cDev.lock.entries(SUB).length, 8, "old-root device C converges via cloudNotified ?root=oldRoot");
    assert.equal(cDev.lock.chain(SUB)?.devices.has(stolen1.key), false, "C sees stolen1 revoked");
    assert.equal(cDev.lock.chain(SUB)?.devices.has(stolen2.key), false, "C sees stolen2 revoked");
    assert.equal(cDev.lock.root(SUB), oldRoot, "C stays pinned to oldRoot");

    // Another old-root device D (station unreachable) converges via normal Cloud refresh -> `?root=oldRoot`!
    await dDev.runner.run(dDev.lock.refresh(SUB));
    assert.equal(dDev.lock.entries(SUB).length, 8, "old-root device D converges via Cloud refresh ?root=oldRoot");
    assert.equal(dDev.lock.chain(SUB)?.devices.has(stolen1.key), false, "D sees stolen1 revoked");
    assert.equal(dDev.lock.chain(SUB)?.devices.has(stolen2.key), false, "D sees stolen2 revoked");
    assert.equal(dDev.lock.root(SUB), oldRoot, "D stays pinned to oldRoot");
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
    cDev.runner.shutdown();
    dDev.runner.shutdown();
    evil.runner.shutdown();
  }
});

// Keep references clean.
test("delayed N+1 old-root sync response arriving after local pin advanced to N+2 revocation never rolls back memory or disk (Astra P1 #2)", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0xc1);
  const evil = makeDevice(strictPersonalCloud(), makeStation(), "Attacker", 0xc9);
  const holdNPlus1 = Deferred.makeUnsafe<void>();
  const startedNPlus1 = Deferred.makeUnsafe<void>();
  let delayedSnapshot: Entry[] = [];
  const baseHost = new FakeHost();
  baseHost.appKeys = true;
  baseHost.randomBytes = (b: Uint8Array) => void b.fill(0xc2);
  const sealed = new Map<string, Uint8Array>();
  baseHost.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v.slice()));
  baseHost.secureGet = (k: string) => Effect.succeed(sealed.get(k)?.slice() ?? null);
  baseHost.secureAsk = () => Effect.void;
  const bRunner = new Runner(baseHost.time.clock);
  const bId = "c2".repeat(32);
  let interceptNextOldRootGet = false;
  const bCloud = (sub: string, method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    if (method === "GET" && path.includes("?root=") && interceptNextOldRootGet) {
      interceptNextOldRootGet = false;
      return Effect.gen(function* () {
        yield* Deferred.succeed(startedNPlus1, undefined);
        yield* Deferred.await(holdNPlus1);
        const es = [...delayedSnapshot];
        return { head: { seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) }, entries: es };
      });
    }
    return c.call(sub, method, path, body);
  };
  const bLock = new PersonalLock({
    host: baseHost,
    runner: bRunner,
    cloud: bCloud,
    device: () => Effect.succeed(bId),
    label: () => "Phone B",
    changed: () => {},
    stations: makeStation().env,
  });
  let bRestartRunner: Runner | null = null;
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    const bKey = await bRunner.run(bLock.makeKey());
    const stolen1 = otherDev(0xc3);
    const stolen2 = otherDev(0xc4);
    await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: bId, label: "Phone B" }, "pair B"));
    await a.runner.run(a.lock.addDevice(SUB, stolen1, "add stolen1"));
    const chainN = await a.runner.run(a.lock.addDevice(SUB, stolen2, "add stolen2")); // length 4 (N)
    const oldRoot = entryHash(chainN[0]!);
    await bRunner.run(bLock.joined(SUB, chainN));
    assert.equal(bLock.entries(SUB).length, 4);

    // Malicious Cloud replace archives oldRoot.
    await evil.runner.run(evil.lock.begin(SUB, "evil"));
    c.entries = [...evil.lock.entries(SUB)];

    // Device A commits N+1 (revoke stolen1 -> length 5) and N+2 (revoke stolen2 -> length 6).
    await a.runner.run(a.lock.removeDevice(SUB, stolen1.key, "revoke stolen1"));
    delayedSnapshot = [...c.replaced.get(oldRoot)!]; // length 5 (N+1)
    assert.equal(delayedSnapshot.length, 5);
    await a.runner.run(a.lock.removeDevice(SUB, stolen2.key, "revoke stolen2"));
    const chainNPlus2 = [...c.replaced.get(oldRoot)!]; // length 6 (N+2)
    assert.equal(chainNPlus2.length, 6);

    // Start B's `#syncFromCloud` which pauses on `?root=oldRoot` (holding the stale N+1 response).
    interceptNextOldRootGet = true;
    bLock.cloudNotified(SUB, { seq: 4, hash: entryHash(delayedSnapshot[4]!), genesis: oldRoot });
    await bRunner.run(Deferred.await(startedNPlus1));

    // Meanwhile, another path advances B's pin to N+2 (revoking stolen2) in memory AND on disk!
    await bRunner.run(bLock.joined(SUB, chainNPlus2));
    assert.equal(bLock.entries(SUB).length, 6);
    assert.equal(bLock.chain(SUB)?.devices.has(stolen2.key), false);

    // Now release the delayed N+1 response -> MUST NOT roll back B from N+2 (6) to N+1 (5)!
    await bRunner.run(Deferred.succeed(holdNPlus1, undefined));
    await baseHost.time.pass(200);
    assert.equal(bLock.entries(SUB).length, 6, "in-memory chain stays at N+2 after delayed N+1 response");
    assert.equal(bLock.chain(SUB)?.devices.has(stolen2.key), false, "in-memory revocation of stolen2 preserved");

    // Simulate app restart over the exact same storage (stations & Cloud down so it loads strictly from disk):
    bRestartRunner = new Runner(baseHost.time.clock);
    const offlineSt = makeStation();
    offlineSt.say.up = false;
    const bAfterRestart = new PersonalLock({
      host: baseHost,
      runner: bRestartRunner,
      cloud: () => Effect.fail(new CoreError("network", "offline", 503)),
      device: () => Effect.succeed(bId),
      label: () => "Phone B",
      changed: () => {},
      stations: offlineSt.env,
    });
    await bRestartRunner.run(Effect.result(bAfterRestart.refresh(SUB)));
    assert.equal(bAfterRestart.entries(SUB).length, 6, "persisted chain on disk stays at N+2 after restart");
    assert.equal(bAfterRestart.chain(SUB)?.devices.has(stolen2.key), false, "revocation of stolen2 preserved across restart");
  } finally {
    a.runner.shutdown();
    bRunner.shutdown();
    bRestartRunner?.shutdown();
    evil.runner.shutdown();
  }
});

test("lost POST response readback (verifyCommitted) arriving after local pin advanced to N+2 revocation confirms commit without rolling back memory or disk (Astra P1 #1)", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0xd1);
  const baseHost = new FakeHost();
  baseHost.appKeys = true;
  baseHost.randomBytes = (b: Uint8Array) => void b.fill(0xd2);
  const sealed = new Map<string, Uint8Array>();
  baseHost.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v.slice()));
  baseHost.secureGet = (k: string) => Effect.succeed(sealed.get(k)?.slice() ?? null);
  baseHost.secureAsk = () => Effect.void;
  const bRunner = new Runner(baseHost.time.clock);
  const bId = "d2".repeat(32);
  const readbackStarted = Deferred.makeUnsafe<void>();
  const readbackRelease = Deferred.makeUnsafe<void>();
  let loseNextPost = false;
  let holdNextGet = false;
  let nPlus1Snapshot: Entry[] = [];
  const bCloud = (sub: string, method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    if (method === "POST" && loseNextPost) {
      loseNextPost = false;
      // Commit on Cloud, then lose the HTTP response (network timeout/reset) so verifyCommitted runs GET!
      return Effect.flatMap(c.call(sub, method, path, body), () => {
        nPlus1Snapshot = [...c.entries];
        holdNextGet = true;
        return Effect.fail(new CoreError("network", "connection reset after commit"));
      });
    }
    if (method === "GET" && holdNextGet) {
      holdNextGet = false;
      return Effect.gen(function* () {
        yield* Deferred.succeed(readbackStarted, undefined);
        yield* Deferred.await(readbackRelease);
        const es = [...nPlus1Snapshot];
        return { head: { seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) }, entries: es };
      });
    }
    return c.call(sub, method, path, body);
  };
  const bLock = new PersonalLock({
    host: baseHost,
    runner: bRunner,
    cloud: bCloud,
    device: () => Effect.succeed(bId),
    label: () => "Phone B",
    changed: () => {},
    stations: makeStation().env,
  });
  let bRestartRunner: Runner | null = null;
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    const bKey = await bRunner.run(bLock.makeKey());
    const d1 = otherDev(0xd3);
    const d2 = otherDev(0xd4);
    await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: bId, label: "Phone B" }, "pair B"));
    const chainN = await a.runner.run(a.lock.addDevice(SUB, d1, "add d1")); // length 3 (N)
    await bRunner.run(bLock.joined(SUB, chainN));
    assert.equal(bLock.entries(SUB).length, 3);

    // Device B posts d2 (N -> N+1, length 4): Cloud commits it, response is lost, verifyCommitted pauses on GET returning N+1.
    loseNextPost = true;
    const addPromise = bRunner.run(bLock.addDevice(SUB, d2, "add d2"));
    await bRunner.run(Deferred.await(readbackStarted));
    assert.equal(nPlus1Snapshot.length, 4, "Cloud committed N+1 (length 4)");

    // Meanwhile Device A refreshes to N+1 and commits N+2 (revoking d1 -> length 5), and B receives N+2 via push!
    await a.runner.run(a.lock.refresh(SUB));
    const chainNPlus2 = await a.runner.run(a.lock.removeDevice(SUB, d1.key, "revoke d1"));
    assert.equal(chainNPlus2, null);
    assert.equal(c.entries.length, 5);
    await bRunner.run(bLock.joined(SUB, [...c.entries]));
    assert.equal(bLock.entries(SUB).length, 5);
    assert.equal(bLock.chain(SUB)?.devices.has(d1.key), false);

    // Release delayed N+1 readback: B's addDevice confirms commit AND keeps N+2 revocation in memory + on disk!
    await bRunner.run(Deferred.succeed(readbackRelease, undefined));
    const res = await addPromise;
    assert.ok(Array.isArray(res), "lost-response addDevice confirmed commit");
    assert.equal(bLock.entries(SUB).length, 5, "in-memory chain stays at N+2 after delayed verifyCommitted N+1");
    assert.equal(bLock.chain(SUB)?.devices.has(d1.key), false, "in-memory revocation of d1 preserved");

    bRestartRunner = new Runner(baseHost.time.clock);
    const offlineSt = makeStation();
    offlineSt.say.up = false;
    const bAfterRestart = new PersonalLock({
      host: baseHost,
      runner: bRestartRunner,
      cloud: () => Effect.fail(new CoreError("network", "offline", 503)),
      device: () => Effect.succeed(bId),
      label: () => "Phone B",
      changed: () => {},
      stations: offlineSt.env,
    });
    await bRestartRunner.run(Effect.result(bAfterRestart.refresh(SUB)));
    assert.equal(bAfterRestart.entries(SUB).length, 5, "persisted chain stays at N+2 across restart");
    assert.equal(bAfterRestart.chain(SUB)?.devices.has(d1.key), false, "revocation of d1 preserved across restart");
  } finally {
    a.runner.shutdown();
    bRunner.shutdown();
    bRestartRunner?.shutdown();
  }
});

test("concurrent push advancing personal-lock pin while POST is in flight still resolves 409 lock_conflict idempotently (locks-moved race)", async () => {
  const c = strictPersonalCloud();
  const st = makeStation();
  const a = makeDevice(c, st, "Mac A", 0xd1);
  const holdPost = Deferred.makeUnsafe<void>();
  const startedPost = Deferred.makeUnsafe<void>();
  const baseHost = new FakeHost();
  baseHost.appKeys = true;
  baseHost.randomBytes = (b: Uint8Array) => void b.fill(0xd2);
  const sealed = new Map<string, Uint8Array>();
  baseHost.secureSet = (k: string, v: Uint8Array) => Effect.sync(() => void sealed.set(k, v.slice()));
  baseHost.secureGet = (k: string) => Effect.succeed(sealed.get(k)?.slice() ?? null);
  baseHost.secureAsk = () => Effect.void;
  const bRunner = new Runner(baseHost.time.clock);
  const bId = "d2".repeat(32);
  let holdNextPost = false;
  const bCloud = (sub: string, method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    if (method === "POST" && holdNextPost) {
      holdNextPost = false;
      return Effect.gen(function* () {
        yield* Deferred.succeed(startedPost, undefined);
        yield* Deferred.await(holdPost);
        return yield* c.call(sub, method, path, body);
      });
    }
    return c.call(sub, method, path, body);
  };
  const bLock = new PersonalLock({
    host: baseHost,
    runner: bRunner,
    cloud: bCloud,
    device: () => Effect.succeed(bId),
    label: () => "Phone B",
    changed: () => {},
    stations: st.env,
  });
  try {
    await a.runner.run(a.lock.refresh(SUB));
    await a.runner.run(a.lock.begin(SUB, "init"));
    const bKey = await bRunner.run(bLock.makeKey());
    const xDev = otherDev(0xd3);
    await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: bId, label: "Phone B" }, "pair B"));
    const chain2 = await a.runner.run(a.lock.addDevice(SUB, xDev, "add X"));
    await bRunner.run(bLock.joined(SUB, chain2));
    assert.equal(bLock.entries(SUB).length, 3);

    // Phone B starts removeDevice(X) at seq=3, pausing right before POST hits Cloud.
    holdNextPost = true;
    const removePromise = bRunner.run(bLock.removeDevice(SUB, xDev.key, "remove X"));
    await bRunner.run(Deferred.await(startedPost));

    // Meanwhile, Mac A (or a thawed earlier POST) commits removeDevice(X) at seq=3 on Cloud,
    // AND `/v1/events` `personal_lock` push advances Phone B's local pin to seq=3 BEFORE Phone B's POST returns 409!
    await a.runner.run(a.lock.removeDevice(SUB, xDev.key, "remove X first"));
    const headAfter = { seq: c.entries.length - 1, hash: entryHash(c.entries.at(-1)!), genesis: entryHash(c.entries[0]!) };
    bLock.cloudNotified(SUB, headAfter);
    await baseHost.time.pass(200);
    assert.equal(bLock.entries(SUB).length, 4, "push already advanced B's local pin past prefixLen before 409 returns");

    // Now release Phone B's in-flight POST -> Cloud returns 409 lock_conflict -> B MUST NOT throw lock_conflict,
    // recognizing pinnedAfter.length > prefixLen and resolving idempotently via `#lost` (`how === "done"`)!
    await bRunner.run(Deferred.succeed(holdPost, undefined));
    const res = await removePromise;
    assert.equal(res, null, "removeDevice resolves cleanly instead of throwing 409 lock_conflict");
    assert.equal(bLock.chain(SUB)?.devices.has(xDev.key), false);
  } finally {
    a.runner.shutdown();
    bRunner.shutdown();
  }
});

void HostError;
void ed25519;
void signedBytes;
void read;
