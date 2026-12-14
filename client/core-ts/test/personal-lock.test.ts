// A person's own lock (src/personal-lock.ts): only a device on it writes it, each use of its key
// asks the person, and a phone lends only on a grant signed by a device on the lock it pinned: not on a station's word,
// a signature for something else, a key off the lock, one past its time, or one taken back here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect, Fiber } from "effect";
import { Adb } from "../src/adb.ts";
import { CoreError, HostError } from "../src/error.ts";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { type Entry, entryHash, signedBytes } from "../src/lock.ts";
import type { Mesh } from "../src/mesh.ts";
import { EarlyReads, PersonalLock, checkChain, grantHolds } from "../src/personal-lock.ts";
import { CLOUD_WRITE_MS } from "../src/lock-pending.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";
import { forgetVerifiedHere, keepVerified, verifies } from "../src/vault/verified.ts";
import { personalStub } from "./adb-personal-stub.ts";
import { personalStations } from "../src/views/lock.ts";
import { base, started } from "./station-fixture.ts";
import { t } from "../src/i18n.ts";

const SUB = "s1";
const STATION = "ws/st";

/// A cloud linear CAS coordinator, as cloud/src/personal-lock.ts does.
function cloud() {
  const kept = { entries: [] as Entry[] };
  // (`limited`: how many writes it answers "too many requests" first; `down`: none answered; `asked`: how many asks)
  const say = { limited: 0, down: false, asked: 0 };
  const headOf = (es: Entry[]) => (es.length === 0 ? null : { seq: es.length - 1, hash: entryHash(es.at(-1)!), genesis: entryHash(es[0]!) });
  return {
    kept,
    say,
    call: (_sub: string, method: string, _path: string, body: unknown) =>
      Effect.suspend(() => {
        say.asked++;
        if (say.down) return Effect.fail(new CoreError("network", "the cloud is down"));
        if (method === "POST" && say.limited-- > 0) return Effect.fail(new CoreError("rate_limited", "too many", 429));
        if (method === "GET") return Effect.succeed({ head: headOf(kept.entries), entries: [...kept.entries] });
        const b = body as { entries: Entry[]; replace?: string };
        const adding = b.entries;
        if (adding.length === 0) return Effect.succeed({ head: headOf(kept.entries), entries: [...kept.entries] });
        if (adding[0]!.seq === 0) {
          if (kept.entries.length > 0 && entryHash(kept.entries[0]!) !== entryHash(adding[0]!)) {
            if (b.replace !== undefined && b.replace !== entryHash(kept.entries[0]!)) {
              const err = new CoreError("lock_exists", "personal lock exists", 409);
              err.data = { head: headOf(kept.entries), entries: [...kept.entries] };
              return Effect.fail(err);
            }
          }
          kept.entries = [...adding];
          return Effect.succeed({ head: headOf(kept.entries), entries: [...kept.entries] });
        }
        const next = [...kept.entries];
        for (const e of adding) {
          if (e.seq < next.length) {
            if (entryHash(next[e.seq]!) !== entryHash(e)) {
              const err = new CoreError("lock_conflict", "personal lock conflict", 409);
              err.data = { head: headOf(kept.entries), entries: [...kept.entries] };
              return Effect.fail(err);
            }
          } else if (e.seq === next.length && e.prev === (next.length > 0 ? entryHash(next.at(-1)!) : null)) {
            next.push(e);
          } else {
            const err = new CoreError("lock_conflict", "personal lock conflict", 409);
            err.data = { head: headOf(kept.entries), entries: [...kept.entries] };
            return Effect.fail(err);
          }
        }
        kept.entries = next;
        return Effect.succeed({ head: headOf(kept.entries), entries: [...kept.entries] });
      }) as Effect.Effect<unknown, CoreError>,
  };
}

/// The person's stations, as station/src/mesh/person-chains.ts keeps their lock: each chain by its first entry, the
/// longer taken where it goes on from the one kept, one at odds refused. `up`: whether any of them is reached.
/// `taking`: what lands on the device once a station took what it was brought and before its answer does (a read made
/// meanwhile, answered first), once.
function stations() {
  const kept = new Map<string, Entry[]>();
  const say = { up: true, read: 0, brought: 0, at: [] as (string | undefined)[], taking: null as (() => Effect.Effect<void, CoreError>) | null, said: null as Entry[][] | null };
  const root = (c: Entry[]) => JSON.stringify(c[0]);
  return {
    kept,
    say,
    env: {
      // (what it answers is its word, views/lock.ts `personalStations` `words`)
      read: (_sub: string, at?: string) => Effect.sync(() => (say.read++, say.at.push(at), say.up ? (say.said = [...kept.values()]) : null)),
      words: (_sub: string) => ({ required: ["st"], said: new Map(say.said === null ? [] : [["st", say.said]]) }),
      // (each of them answered the last read: all reached or none, `up`)
      answered: (_sub: string) => say.up,
      bring: (_sub: string, chain: Entry[]) =>
        Effect.suspend(() => {
          say.brought++;
          if (!say.up) return Effect.succeed(null);
          const had = kept.get(root(chain)) ?? [];
          const [short, long] = had.length <= chain.length ? [had, chain] : [chain, had];
          if (!short.every((e, i) => JSON.stringify(e) === JSON.stringify(long[i]))) return Effect.fail(new CoreError("lock_refused", "at odds with the one kept", 409));
          kept.set(root(chain), long);
          const taking = say.taking;
          say.taking = null;
          return taking === null ? Effect.succeed(1) : Effect.map(taking(), () => 1);
        }),
    },
  };
}

/// A device: its host keeps what is sealed with `user: true` apart, each read of it counted, as asking the person.
/// `at`: its person's stations, where it reads and brings the lock (none: the cloud alone, as a core from before).
function device(c: ReturnType<typeof cloud>, name: string, at?: ReturnType<typeof stations>, more: Partial<ConstructorParameters<typeof PersonalLock>[0]> = {}) {
  const id = name.charCodeAt(0).toString(16).repeat(32);
  const host = new FakeHost();
  host.appKeys = true;
  // (each device's keys its own: FakeHost's are the same for all)
  host.randomBytes = (b: Uint8Array) => void b.fill(name.charCodeAt(0));
  const sealed = new Map<string, Uint8Array>();
  const asks = { n: 0, refuse: false };
  // (asking by itself, as much as a read of what is sealed: each is a prompt on the person's screen)
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string, opts: { user: boolean; reason?: string }) => {
    if (opts.user) asks.n++;
    return asks.refuse ? Effect.fail(new HostError("user_cancelled")) : Effect.succeed(sealed.get(key) ?? null);
  };
  host.secureAsk = () => Effect.sync(() => void asks.n++);
  const runner = new Runner(host.time.clock);
  // (how often it tells its lock changed: each time, the stations that refused it are asked again)
  const told = { n: 0 };
  // (the key it signs workspaces' locks with: none until a test gives it one)
  const signs = { key: null as string | null };
  const lock = new PersonalLock({ host, runner, cloud: c.call, device: () => Effect.succeed(id), label: () => name, changed: () => void told.n++, signKey: () => signs.key, ...(at ? { stations: at.env } : {}), ...more });
  return { host, runner, lock, asks, id, told, signs };
}

const body = (over: Record<string, unknown> = {}) => ({ station: STATION, request: "p1", session: "sess", chat: "chat", scope: "hour" as const, exp: 2_000_000_000, ...over });
const grantOf = (signed: unknown) => ({ id: "p1", session: "sess", chat: "chat", scope: "hour", status: "granted", exp: 2_000_000_000, at: 1, signed });
const NOW = 1_800_000_000;

test("Hub bootstrap ignores an empty Cloud hint and an explicit read still asks the stations", async () => {
  const c = cloud();
  const requests: (string | undefined)[] = [];
  const client = device(c, "a", undefined, {
    stations: {
      backgroundRead: () => Effect.succeed([]),
      usesHub: () => true,
      freshAnswered: () => true,
      reachedAnswered: () => true,
      read: (_sub, at) => Effect.sync(() => {
        requests.push(at);
        return [];
      }),
      bring: () => Effect.succeed(null),
    },
  });
  try {
    assert.equal(await client.runner.run(client.lock.refresh(SUB, undefined, undefined, true)), null);
    assert.equal(c.say.asked, 1);
    assert.deepEqual(requests, []);
    assert.equal(client.lock.heardNone(SUB), false);
    assert.equal(client.lock.standing(SUB), "none");
    const asked = await client.runner.run(client.lock.refresh(SUB));
    assert.deepEqual(requests, [undefined]);
    assert.equal(asked?.keptNone, true);
  } finally {
    client.runner.shutdown();
  }
});

test("a positive Cloud hint is noted unverified on an unpinned Hub device, no station dialed, until a decision reads them all", async () => {
  const c = cloud();
  const owner = device(c, "a");
  const requests: (string | undefined)[] = [];
  const none: string[] = [];
  const joining = device(c, "b", undefined, {
    stations: {
      backgroundRead: () => Effect.succeed([]),
      usesHub: () => true,
      noneSaid: (sub) => void none.push(sub),
      read: (_sub, at) => Effect.sync(() => {
        requests.push(at);
        return [c.kept.entries];
      }),
      bring: () => Effect.succeed(null),
    },
  });
  try {
    await owner.runner.run(owner.lock.signGrant(SUB, body(), "why"));
    const asked = c.say.asked;
    // Each stream opening and going on again: the cloud asked once a run, no station dialed for its word.
    for (let i = 0; i < 5; i++) await joining.runner.run(joining.lock.refresh(SUB, STATION, undefined, true));
    assert.deepEqual(requests, [], "a positive Cloud hint dials no station in the background");
    assert.equal(c.say.asked, asked + 1, "the cloud asked once a run");
    assert.equal(joining.lock.standing(SUB), "none");
    assert.equal(joining.lock.lockKnown(SUB), "unverified", "neither none nor a lock: the third state");
    assert.deepEqual(none, [], "the cloud saying a lock is kept never lets this device pre-register");
    // A push of the cloud's for the same: noted, nothing dialed.
    joining.lock.cloudNotified(SUB, { seq: 0, hash: entryHash(c.kept.entries[0]!), genesis: entryHash(c.kept.entries[0]!) });
    await joining.host.time.pass(10);
    assert.deepEqual(requests, []);
    // A decision (a card pressed, `lockRead`): every station read, once for two asked at once.
    await joining.runner.run(Effect.all([joining.lock.verifyHint(SUB), joining.lock.verifyHint(SUB)], { concurrency: "unbounded" }));
    assert.deepEqual(requests, [undefined], "one read of all the stations");
    assert.equal(joining.lock.standing(SUB), "outside");
    assert.equal(joining.lock.lockKnown(SUB), "known");
    assert.deepEqual(joining.lock.approvers(SUB).map((d) => d.id), [owner.id]);
    await joining.runner.run(joining.lock.verifyHint(SUB));
    assert.deepEqual(requests, [undefined], "verified: nothing read again");
  } finally {
    owner.runner.shutdown();
    joining.runner.shutdown();
  }
});

test("an empty Cloud hint on an unpinned Hub device lets it pre-register, no station read", async () => {
  const c = cloud();
  const requests: (string | undefined)[] = [];
  const none: string[] = [];
  const client = device(c, "b", undefined, {
    stations: {
      backgroundRead: () => Effect.succeed([]),
      usesHub: () => true,
      noneSaid: (sub) => void none.push(sub),
      read: (_sub, at) => Effect.sync(() => (requests.push(at), [])),
      bring: () => Effect.succeed(null),
    },
  });
  try {
    await client.runner.run(client.lock.refresh(SUB, STATION, undefined, true));
    await client.runner.run(client.lock.refresh(SUB, STATION, undefined, true));
    assert.deepEqual(requests, []);
    assert.deepEqual(none, [SUB], "pre-registration asked once a run, on the cloud's word that none is kept");
    assert.equal(client.lock.lockKnown(SUB), "none");
  } finally {
    client.runner.shutdown();
  }
});

test("a pinned Hub device dials no station as its streams open and go on: the cloud's copy read over HTTPS once a run, advancing the pin", async () => {
  const c = cloud();
  const a = device(c, "a");
  const requests: (string | undefined)[] = [];
  let plans = 0;
  const b = device(c, "b", undefined, {
    stations: {
      backgroundRead: () => Effect.sync(() => (plans++, [])),
      usesHub: () => true,
      read: (_sub, at) => Effect.sync(() => (requests.push(at), [c.kept.entries])),
      bring: () => Effect.succeed(null),
    },
  });
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const bKey = await b.runner.run(b.lock.makeKey());
    const whole = await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "b" }, "why"));
    await b.runner.run(b.lock.joined(SUB, whole));
    assert.equal(b.lock.standing(SUB), "member");
    assert.equal(b.lock.hasLocalLockWork(SUB), false, "a lock pinned is not lock work to send out");
    // Another device of the person's appends meanwhile (Cloud CAS first).
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"22".repeat(32)}`, id: "22".repeat(32), label: "22" }, "why"));
    const read = requests.length;
    const asked = c.say.asked;
    for (let i = 0; i < 10; i++) await b.runner.run(b.lock.refresh(SUB, STATION, undefined, true));
    assert.equal(plans, 10);
    assert.equal(requests.length, read, "0 /lock/person reads for 10 stream opens and resumes");
    assert.equal(c.say.asked, asked + 1, "the cloud read once a run");
    assert.equal(b.lock.pinnedOf(SUB).length, c.kept.entries.length, "the pin moved on by the cloud's verified copy");
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("the first signature begins the lock; it asks the person and signs what holds on a device on it", async () => {
  const c = cloud();
  const a = device(c, "a");
  try {
    assert.equal(a.lock.standing(SUB), "none");
    const signed = await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.equal(a.lock.standing(SUB), "member");
    assert.equal(a.asks.n, 1, "the person is asked once, though the key is made and used");
    assert.equal(c.kept.entries.length, 1);
    const { devices } = a.lock.chain(SUB)!;
    assert.equal(grantHolds(grantOf(signed), STATION, SUB, devices, NOW), 2_000_000_000);
    // Each use asks again.
    const before = a.asks.n;
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.equal(a.asks.n, before + 1);
    // Refused at the prompt: nothing is signed.
    a.asks.refuse = true;
    await assert.rejects(a.runner.run(a.lock.signGrant(SUB, body(), "why")));
  } finally {
    a.runner.shutdown();
  }
});

test("the system's prompt turned down, not shown (the app not in front) or with no screen lock: the person's own lock says so in the host's word, and forgetting it goes on where there is no screen lock", async () => {
  const words: [string, string][] = [
    ["user_cancelled", t("core-misc.call.cancelled")],
    ["not_in_front", t("core-misc.secure.notInFront")],
    ["no_device_lock", t("core-misc.secure.noDeviceLock")],
    ["key_invalidated", t("core-misc.secure.keyInvalidated")],
  ];
  const failed = async <A>(a: ReturnType<typeof device>, e: Effect.Effect<A, CoreError>) => {
    const r = await a.runner.run(Effect.result(e));
    assert.equal(r._tag, "Failure");
    return r._tag === "Failure" ? { code: r.failure.code, message: r.failure.message } : null;
  };
  for (const [said, word] of words) {
    const c = cloud();
    // (its key read: #unseal)
    const a = device(c, "a");
    // (its key made, the person asked first: #madeKey's secureAsk; then kept: its secureSet)
    const b = device(c, "b");
    const k = device(c, "k");
    try {
      await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
      a.host.secureGet = () => Effect.fail(new HostError(said));
      assert.deepEqual(await failed(a, a.lock.signGrant(SUB, body(), "why")), { code: said, message: word });
      b.host.secureAsk = () => Effect.fail(new HostError(said));
      assert.deepEqual(await failed(b, b.lock.begin(SUB, "why")), { code: said, message: word });
      k.host.secureSet = () => Effect.fail(new HostError(said));
      assert.deepEqual(await failed(k, k.lock.makeKey()), { code: said, message: word });
      // (forgetting the lock pinned: no screen lock asks nobody and goes on; anything else said as it is)
      a.host.secureAsk = () => Effect.fail(new HostError(said));
      if (said === "no_device_lock") assert.equal(await a.runner.run(a.lock.forget(SUB, "why")), null);
      else assert.deepEqual(await failed(a, a.lock.forget(SUB, "why")), { code: said, message: word });
    } finally {
      a.runner.shutdown();
      b.runner.shutdown();
      k.runner.shutdown();
    }
  }
});

test("an entry the person signs waits out the cloud's too many requests, and is taken once it answers", async () => {
  const c = cloud();
  const a = device(c, "a");
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    // The account's budget used up: the next two writes answered 429, then taken.
    c.say.limited = 2;
    const out: unknown[] = [];
    a.runner.fork(Effect.map(Effect.result(a.lock.addDevice(SUB, { key: "ed25519:" + "22".repeat(32), id: "22".repeat(32), label: "22" }, "why")), (r) => out.push(r)));
    for (let i = 0; i < 40 && out.length === 0; i++) await a.host.time.pass(1000, 100);
    assert.equal((out[0] as { _tag: string })?._tag, "Success", JSON.stringify(out));
    assert.equal(c.say.limited, -1, "tried again until the cloud took it");
    assert.equal(c.kept.entries.at(-1)?.kind, "device");
  } finally {
    a.runner.shutdown();
  }
});

test("a person's devices coordinate mutations via cloud CAS, while offline reads and grants still work on stations", async () => {
  const c = cloud();
  const st = stations();
  const a = device(c, "a", st);
  const b = device(c, "b", st);
  try {
    // Genesis requires Cloud linear CAS first (with cloud down, no genesis is created on any station); once begun via
    // cloud, offline reads and grants keep working while mutations fail closed when cloud is down.
    c.say.down = true;
    assert.ok(await failed(a, a.lock.signGrant(SUB, body(), "why")));
    assert.equal(st.kept.size, 0, "no station receives a genesis while cloud is down");
    c.say.down = false;
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.equal(a.lock.standing(SUB), "member");
    assert.deepEqual([...st.kept.values()].map((ch) => ch.length), [1]);
    c.say.down = true;
    // A grant is signed on what its own station keeps: offline grants keep working with Cloud down!
    st.say.at = [];
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.deepEqual(st.say.at, [STATION]);
    // Mutations while Cloud is down fail closed (zero pending, stations untouched).
    const bKey = await b.runner.run(b.lock.makeKey());
    assert.ok(await failed(a, a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "b" }, "why")));
    assert.equal(a.lock.pending(SUB).length, 0);
    assert.deepEqual([...st.kept.values()].map((ch) => ch.length), [1]);
    // Cloud back online: a lets b in via Cloud CAS and fast-path forwards to stations.
    c.say.down = false;
    const whole = await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "b" }, "why"));
    assert.deepEqual([...st.kept.values()].map((ch) => ch.length), [2]);
    await b.runner.run(b.lock.refresh(SUB));
    assert.deepEqual(b.lock.approvers(SUB).map((d) => d.label), ["a"]);
    await b.runner.run(b.lock.joined(SUB, whole));
    assert.equal(b.lock.standing(SUB), "member");
    // b lets another in; a reads that of the stations.
    const other = (n: string) => ({ key: `ed25519:${n.repeat(32)}`, id: n.repeat(32), label: n });
    await b.runner.run(b.lock.addDevice(SUB, other("22"), "why"));
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.entries(SUB).length, 3);
    // a, behind (it did not read since), signs at odds with Cloud CAS: 409 conflict carries b's chain, a verifies it,
    // pins it, and re-signs after b's with its seed in hand.
    await b.runner.run(b.lock.addDevice(SUB, other("33"), "why"));
    const out = await a.runner.run(Effect.result(a.lock.addDevice(SUB, other("44"), "why")));
    assert.equal(out._tag, "Success", JSON.stringify(out));
    assert.deepEqual(a.lock.entries(SUB).slice(3).map((e) => (e.body as { key: string }).key), [other("33").key, other("44").key], "after b's");
    // None of the stations reached: the cloud is what it is read of and brought to, as before.
    st.say.up = false;
    const asked = c.say.asked;
    await a.runner.run(a.lock.refresh(SUB));
    assert.ok(c.say.asked > asked);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("a station behind on its person's lock, read alone, is brought it: the lock is not taken for one begun anew elsewhere", async () => {
  const c = cloud();
  const st = stations();
  const a = device(c, "a", st);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const other = (n: string) => ({ key: `ed25519:${n.repeat(32)}`, id: n.repeat(32), label: n });
    await a.runner.run(a.lock.addDevice(SUB, other("22"), "why"));
    assert.equal(a.lock.entries(SUB).length, 2);
    assert.equal(a.lock.standing(SUB), "member");
    // The one station reached now is one that was away as the device was let in: it keeps the lock as far as its first
    // entry. Its link opens, and it alone is read.
    for (const [k, ch] of [...st.kept]) st.kept.set(k, ch.slice(0, 1));
    const brought = st.say.brought;
    await a.runner.run(a.lock.refresh(SUB, STATION));
    assert.equal(a.lock.standing(SUB), "member");
    assert.equal(a.lock.entries(SUB).length, 2);
    // (and it is brought what it lacks, as one that kept none is)
    assert.ok(st.say.brought > brought, "the station behind was brought the lock");
    assert.deepEqual([...st.kept.values()].map((ch) => ch.length), [2]);
    // The cloud behind the same way (it is told each entry and not waited on), and no station reached: read of it, the
    // lock is the one pinned still, and the cloud is brought what it lacks.
    c.kept.entries = c.kept.entries.slice(0, 1);
    st.say.up = false;
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member");
    assert.equal(a.lock.entries(SUB).length, 2);
    assert.equal(c.kept.entries.length, 2);
  } finally {
    a.runner.shutdown();
  }
});

test("a new device refused by every station finds who may let it in of what their refusals told, not the cloud", async () => {
  const c = cloud();
  const st = stations();
  const a = device(c, "a", st);
  const n = device(c, "n", st);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    c.say.down = true;
    // Read once (nothing pinned here, the stations refusing it: none said), then told by a refusal.
    st.say.up = false;
    await n.runner.run(Effect.result(n.lock.refresh(SUB)));
    await n.runner.run(n.lock.heardFrom(SUB, [...st.kept.values()]));
    assert.deepEqual(n.lock.approvers(SUB).map((d) => d.label), ["a"]);
    assert.equal(n.lock.standing(SUB), "outside");
    // Each refusal tells the same again: not told as a change, or the stations would be asked again at once, endlessly.
    const told = n.told.n;
    await n.runner.run(n.lock.heardFrom(SUB, [...st.kept.values()]));
    await n.runner.run(n.lock.heardFrom(SUB, [...st.kept.values()]));
    assert.equal(n.told.n, told);
    // What grew is.
    c.say.down = false;
    st.say.up = true;
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"22".repeat(32)}`, id: "22".repeat(32), label: "22" }, "why"));
    c.say.down = true;
    await n.runner.run(n.lock.heardFrom(SUB, [...st.kept.values()]));
    assert.equal(n.told.n, told + 1);
  } finally {
    a.runner.shutdown();
    n.runner.shutdown();
  }
});

test("a grant holds only for what was signed, by a key on the lock, in its time, for this person", async () => {
  const c = cloud();
  const a = device(c, "a");
  const b = device(cloud(), "b");
  try {
    const signed = await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const stranger = await b.runner.run(b.lock.signGrant(SUB, body(), "why"));
    const { devices } = a.lock.chain(SUB)!;
    const holds = (g: unknown, station = STATION, sub = SUB, now = NOW) => grantHolds(g, station, sub, devices, now);
    assert.equal(holds(grantOf(signed)), 2_000_000_000);
    assert.equal(holds(grantOf(undefined)), null, "a station's word alone");
    assert.equal(holds(grantOf(stranger)), null, "a key off the lock (a stolen login's new device)");
    assert.equal(holds({ ...grantOf(signed), id: "p2" }), null, "another request");
    assert.equal(holds({ ...grantOf(signed), session: "other" }), null, "another chat's agent");
    assert.equal(holds({ ...grantOf(signed), chat: "other" }), null, "another chat");
    assert.equal(holds({ ...grantOf(signed), scope: "chat" }), null, "longer than allowed");
    assert.equal(holds(grantOf(signed), "ws/other"), null, "another station");
    assert.equal(holds(grantOf(signed), STATION, "s2"), null, "another person's");
    assert.equal(holds(grantOf(signed), STATION, SUB, 2_000_000_001), null, "past its time");
    const s = signed as { body: { exp: number } };
    assert.equal(holds(grantOf({ ...s, body: { ...s.body, exp: 2_100_000_000 } })), null, "its end moved");
    const t = signed as { sig: { key: string; sig: string } };
    const flipped = (t.sig.sig[0] === "0" ? "1" : "0") + t.sig.sig.slice(1);
    assert.equal(holds(grantOf({ ...t, sig: { ...t.sig, sig: flipped } })), null, "its signature changed, the right one checked before");
    assert.equal(holds(grantOf(signed)), 2_000_000_000, "and the right one still holds");
    // An hour unused or eight hours (2026-11-10): signed as such, held as such, and no other.
    const idle = await a.runner.run(a.lock.signGrant(SUB, body({ scope: "idle" }), "why"));
    assert.equal(holds({ ...grantOf(idle), scope: "idle" }), 2_000_000_000);
    assert.equal(holds({ ...grantOf(idle), scope: "eight" }), null, "another length");
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("a lock's entries and grants checked on this device are not checked again as the app starts", async () => {
  // Each start checked every entry and grant again in Hermes, on the core's one thread, before what the first page waits
  // for (0.1.7684, 2026-11-08).
  const kept = new Map<string, unknown>();
  forgetVerifiedHere();
  keepVerified({ get: (k) => kept.get(k), put: (k, ok) => void kept.set(k, ok) });
  const c = cloud();
  const a = device(c, "a");
  try {
    const before = verifies.count;
    const signed = await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.ok(checkChain([...c.kept.entries], SUB) !== null);
    const { devices } = a.lock.chain(SUB)!;
    assert.equal(grantHolds(grantOf(signed), STATION, SUB, devices, NOW), 2_000_000_000);
    const checked = verifies.count - before;
    assert.ok(checked > 0);
    // the app started anew: what this run found is gone, what is kept answers
    forgetVerifiedHere();
    assert.ok(checkChain([...c.kept.entries], SUB) !== null);
    assert.equal(grantHolds(grantOf(signed), STATION, SUB, devices, NOW), 2_000_000_000);
    assert.equal(verifies.count - before, checked, "checked once");
  } finally {
    keepVerified(null);
    a.runner.shutdown();
  }
});

test("a chain holds only as signed by a device on it; a device off it signs no more", async () => {
  const c = cloud();
  const a = device(c, "a");
  const b = device(c, "b");
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const bKey = await b.runner.run(b.lock.makeKey());
    await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: "bb".repeat(32), label: "b" }, "why"));
    assert.equal(a.lock.chain(SUB)!.devices.size, 2);
    assert.notEqual(checkChain(c.kept.entries, SUB), null);
    assert.equal(checkChain(c.kept.entries, "s2"), null, "another person's");
    const tampered = c.kept.entries.map((e, i) => (i === 1 ? { ...e, body: { key: "ed25519:" + "22".repeat(32), id: "cc".repeat(32), label: "x" } } : e));
    assert.equal(checkChain(tampered, SUB), null, "an entry changed");
    assert.equal(checkChain(c.kept.entries.slice(1), SUB), null, "no genesis");

    await b.runner.run(b.lock.refresh(SUB));
    assert.equal(b.lock.standing(SUB), "outside", "only the cloud's word that it is on it: not pinned");
    await b.runner.run(b.lock.joined(SUB, c.kept.entries));
    assert.equal(b.lock.standing(SUB), "member");

    const aKey = await a.runner.run(a.lock.makeKey());
    await b.runner.run(b.lock.removeDevice(SUB, aKey, "why"));
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "outside", "taken off");
    await assert.rejects(a.runner.run(a.lock.signGrant(SUB, body(), "why")), /./);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("a chain with web devices and a workspace's commitments is taken as it is; one of today as before", () => {
  // (rules/src/lock/person.mbt: `web {id, label, exp}`, `web.remove {id}`, `ws {t, h}`, signed by a device on the log;
  // nothing signs them yet, every part takes them from the rules' build on)
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = `ed25519:${(publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex")}`;
  const chain: Entry[] = [];
  const add = (kind: string, body: unknown) => {
    const last = chain[chain.length - 1];
    const e = { v: 1, ws: `person:${SUB}`, seq: chain.length, prev: last ? entryHash(last) : null, at: 1000, kind, body } as Omit<Entry, "sig">;
    chain.push({ ...e, sig: { key, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(e as Entry))), privateKey).toString("hex") } } as Entry);
  };
  add("genesis", { sub: SUB, device: { key, id: "aa".repeat(32), label: "first" } });
  const today = checkChain([...chain], SUB);
  assert.deepEqual([...today!.devices.keys()], [key]);
  add("web", { id: "bb".repeat(32), label: "a browser", exp: 1000 + 31 * 86400 });
  add("ws", { t: "cc".repeat(32), h: "dd".repeat(32) });
  add("web.remove", { id: "bb".repeat(32) });
  const now = checkChain([...chain], SUB);
  assert.notEqual(now, null, "taken");
  assert.deepEqual([...now!.devices.keys()], [key], "its devices as they were");
  assert.equal(now!.hash, entryHash(chain[3]!));
  add("ws.member", { ws: "w1", sub: "dan", lock: "ee".repeat(32), role: "member" });
  assert.equal(checkChain([...chain], SUB), null, "round three's statements in the clear: refused");
});

test("a lock the cloud says began anew is not followed, nor taken for one begun in place of the one pinned", async () => {
  const c = cloud();
  const a = device(c, "a");
  const forged = device(cloud(), "x");
  try {
    const signed = await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const theirs = await forged.runner.run(forged.lock.signGrant(SUB, body(), "why"));
    // The cloud hands out a chain of the attacker's own.
    const other = cloud();
    const forger = device(other, "x");
    await forger.runner.run(forger.lock.signGrant(SUB, body(), "why"));
    c.kept.entries = other.kept.entries;
    await a.runner.run(a.lock.refresh(SUB));
    // (the cloud's word alone: anyone can sign a genesis, and the cloud can serve any; only the stations' tells of one)
    assert.equal(a.lock.standing(SUB), "member");
    const { devices } = a.lock.chain(SUB)!;
    assert.equal(grantHolds(grantOf(signed), STATION, SUB, devices, NOW), 2_000_000_000, "what was pinned still holds");
    assert.equal(grantHolds(grantOf(theirs), STATION, SUB, devices, NOW), null, "the new one's signatures do not");
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.deepEqual(a.lock.entries(SUB).length, 1, "still the lock pinned");
    forger.runner.shutdown();
  } finally {
    a.runner.shutdown();
    forged.runner.shutdown();
  }
});

/// A phone's Adb over a station that says what it is told.
function phone(env: Partial<ConstructorParameters<typeof Adb>[0]>) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const link = { ask: () => Effect.succeed({ status: 200, body: { take: Effect.succeed(null) } }) };
  const mesh = { deviceId: () => "phone", link: () => Effect.succeed(link) } as unknown as Mesh;
  const adb = new Adb({ ...personalStub(), host, runner, store, mesh: () => Effect.succeed(mesh), credentials: () => (() => Effect.succeed({} as never)), relays: () => [], lends: () => true, ...env });
  return { host, runner, adb };
}

test("the phone lends on a signed grant alone, and no more once it is taken back", async () => {
  const c = cloud();
  const a = device(c, "a");
  const signed = await a.runner.run(a.lock.signGrant(SUB, body({ exp: 4_000_000_000 }), "why"));
  const p = phone({ personal: a.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "a@x" }] });
  const grant = (id: string, s: unknown) => ({ ...grantOf(s), id, exp: 4_000_000_000 });
  const STATION_ID = STATION;
  try {
    p.adb.heard(STATION_ID, grant("forged", undefined));
    assert.deepEqual(p.adb.wanted(), [], "a station's word alone lends nothing");
    assert.equal(p.adb.grants().find((g) => g.id === "forged")?.held, false, "and it says so");
    p.adb.heard(STATION_ID, grant("p1", signed));
    assert.deepEqual(p.adb.wanted(), [STATION_ID]);
    assert.equal(p.adb.grants().find((g) => g.id === "p1")?.signed, undefined, "the signature is not the page's");
    await p.runner.run(Effect.ignore(p.adb.run({ kind: "revoke", station: STATION_ID, request: "p1" })));
    p.adb.heard(STATION_ID, grant("p1", signed));
    assert.deepEqual(p.adb.wanted(), [], "a station saying it again lends nothing");
  } finally {
    p.runner.shutdown();
    a.runner.shutdown();
  }
});

test("a fresh core converts personal waiting actions, bounds failures and allows dismissal", async () => {
  const c = cloud();
  const a = device(c, "a");
  try {
    await a.runner.run(a.lock.signGrant(SUB, body({ exp: 4_000_000_000 }), "why"));
    const entry = a.lock.entries(SUB)[0]!;
    const items = Array.from({ length: 10 }, (_, i) => ({ id: String(i), entry, act: "approve", name: "a", at: 1, state: i === 9 ? "waiting" : "failed" }));
    await a.runner.run(a.host.storageSet("personal-lock-pending-7331", new TextEncoder().encode(JSON.stringify([...items, { ...items[9], id: "internal", act: null }]))));
    const again = new PersonalLock({ host: a.host, runner: a.runner, cloud: c.call, device: () => Effect.succeed(a.id), label: () => "a", changed: () => {} });
    await a.runner.run(again.refresh(SUB));
    assert.deepEqual(again.pending(SUB).map((r) => r.id), items.slice(2).map((r) => r.id));
    assert.equal(again.pending(SUB).at(-1)?.state, "failed");
    again.dismissPending(SUB, "9");
    assert.deepEqual(again.pending(SUB).map((r) => r.id), items.slice(2, 9).map((r) => r.id));
  } finally {
    a.runner.shutdown();
  }
});

test("a phone started anew reads the lock it pinned, and lends for its grants before any station is reached", async () => {
  const c = cloud();
  const a = device(c, "a");
  const signed = await a.runner.run(a.lock.signGrant(SUB, body({ exp: 4_000_000_000 }), "why"));
  // The same device's storage, the process gone and back, the cloud out of reach.
  const again = new PersonalLock({ host: a.host, runner: a.runner, cloud: () => Effect.fail(new CoreError("offline", "offline")), device: () => Effect.succeed("61".repeat(32)), label: () => "a", changed: () => {} });
  const p = phone({ personal: again, subOf: () => SUB, subs: () => [{ sub: SUB, email: "a@x" }] });
  try {
    p.adb.heard(STATION, { ...grantOf(signed), exp: 4_000_000_000 });
    assert.deepEqual(p.adb.wanted(), [], "not read yet");
    p.adb.accountsKnown();
    await p.host.settle();
    await a.host.settle();
    assert.deepEqual(p.adb.wanted(), [STATION]);
  } finally {
    p.runner.shutdown();
    a.runner.shutdown();
  }
});

test("what a start began to read of the lock is what the device keeps, not what it kept before a write meanwhile", async () => {
  const c = cloud();
  const a = device(c, "a");
  await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
  // The same device's storage, the process gone and back, the cloud out of reach; its reads begun before the lock is made.
  const restart = async (meanwhile: (lock: PersonalLock) => Promise<unknown>) => {
    const early = new EarlyReads(a.host, a.runner, [SUB]);
    const again = new PersonalLock({ host: a.host, runner: a.runner, early, cloud: () => Effect.fail(new CoreError("offline", "offline")), device: () => Effect.succeed("61".repeat(32)), label: () => "a", changed: () => {} });
    await a.host.settle();
    await meanwhile(again);
    await a.runner.run(Effect.ignore(again.refresh(SUB)));
    return again;
  };
  try {
    assert.notEqual((await restart(async () => {})).chain(SUB)?.hash ?? null, null, "the chain kept, read at the start");
    // (this device's key's id read once for every person signed in, not once more for each after the first)
    const early = new EarlyReads(a.host, a.runner, [SUB, "s2"]);
    await a.host.settle();
    const get = a.host.storageGet.bind(a.host);
    const asked: string[] = [];
    a.host.storageGet = (k) => (asked.push(k), get(k));
    const both = new PersonalLock({ host: a.host, runner: a.runner, early, cloud: () => Effect.fail(new CoreError("offline", "offline")), device: () => Effect.succeed("61".repeat(32)), label: () => "a", changed: () => {} });
    await a.runner.run(Effect.all([Effect.ignore(both.refresh(SUB)), Effect.ignore(both.refresh("s2"))], { concurrency: "unbounded" }));
    assert.deepEqual(asked, [], "every read begun at the start");
    assert.equal(both.standing(SUB), "member", "this device's key known, on the chain kept");
    a.host.storageGet = get;
    const forgot = await restart((lock) => a.runner.run(lock.forget(SUB, "why")));
    assert.equal(forgot.chain(SUB)?.hash ?? null, null, "let go of before it was taken: not the one read before");
  } finally {
    a.runner.shutdown();
  }
});

test("a lock begun anew, the key there already, asks the person once", async () => {
  const c = cloud();
  const a = device(c, "a");
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const before = a.asks.n;
    await a.runner.run(a.lock.restart(SUB, "why"));
    assert.equal(a.asks.n, before + 1);
    assert.equal(c.kept.entries.length, 1);
    assert.equal(a.lock.standing(SUB), "member");
  } finally {
    a.runner.shutdown();
  }
});

test("grants from before signatures are signed at one go, the person asked once, and lend once a station has them", async () => {
  const c = cloud();
  const a = device(c, "a");
  await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
  const said: Record<string, unknown>[] = [];
  const answer = (o: unknown) => {
    let sent = false;
    const bytes = new TextEncoder().encode(JSON.stringify(o));
    return { status: 200, body: { take: Effect.sync(() => { if (sent) return null; sent = true; return bytes; }) } };
  };
  const old = (id: string, chat: string) => ({ id, session: `s-${id}`, chat, scope: "hour", status: "granted", exp: 4_000_000_000, at: 1 });
  const link = {
    ask: (_h: unknown, { adb: ask }: { adb: Record<string, unknown> }) => Effect.sync(() => {
      said.push(ask);
      if (ask.op === "grants") return answer({ grants: [old("g1", "c1"), old("g2", "c2")], signs: true });
      return answer({ request: { ...old(ask.request as string, ask.request === "g1" ? "c1" : "c2"), signed: ask.signed } });
    }),
  };
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const mesh = { deviceId: () => "phone", link: () => Effect.succeed(link) } as unknown as Mesh;
  const adb = new Adb({ ...personalStub(), personal: a.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "a@x" }], host, runner, store, mesh: () => Effect.succeed(mesh), credentials: () => (() => Effect.succeed({} as never)), relays: () => [], lends: () => true });
  try {
    await runner.run(adb.readGrants(STATION));
    assert.deepEqual(adb.wanted(), [], "unsigned: lends nothing yet");
    assert.equal((adb.value() as { toConfirm: number }).toConfirm, 2);
    const before = a.asks.n;
    await runner.run(adb.run({ kind: "personalConfirm" }));
    assert.equal(a.asks.n, before + 1, "asked once for both");
    assert.equal(said.filter((x) => x.op === "sign").length, 2);
    assert.deepEqual(adb.wanted(), [STATION]);
    assert.equal((adb.value() as { toConfirm: number }).toConfirm, 0);
  } finally {
    runner.shutdown();
    a.runner.shutdown();
  }
});

test("each device's entry on its person's lock says the key it signs workspaces' locks with; a device with another says it again, once, the next time its key is in hand", async () => {
  // (a device let in where no workspace bound the person's lock, or before one did, signed nowhere: no workspace's lock
  // held its key, and the person's did not say it; the locks' end to end, round 12, 2026-11-10)
  const c = cloud();
  const a = device(c, "a");
  const b = device(c, "b");
  const A1 = "ed25519:" + "a1".repeat(32), A2 = "ed25519:" + "a2".repeat(32), B1 = "ed25519:" + "b1".repeat(32);
  const C = { key: "ed25519:" + "cc".repeat(32), id: "cc".repeat(32), label: "c" };
  const C1 = "ed25519:" + "c1".repeat(32), C2 = "ed25519:" + "c2".repeat(32);
  // deno-lint-ignore no-explicit-any
  const bodyOf = (e: Entry | undefined) => e?.body as any;
  try {
    a.signs.key = A1;
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.equal(bodyOf(c.kept.entries[0]).device.sign_key, A1, "the genesis says it");
    const bKey = await b.runner.run(b.lock.makeKey());
    await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "b", sign_key: B1 }, "why"));
    assert.equal(bodyOf(c.kept.entries[1]).sign_key, B1, "and the entry that puts one on");
    assert.deepEqual([...a.lock.signKeys(SUB)], [[a.id, { sign_key: A1, label: "a" }], [b.id, { sign_key: B1, label: "b" }]], "by the device's id");
    // Said again with another: the last one counts. Taken off: none.
    await a.runner.run(a.lock.addDevice(SUB, { ...C, sign_key: C1 }, "why"));
    await a.runner.run(a.lock.addDevice(SUB, { ...C, sign_key: C2 }, "why"));
    assert.equal(a.lock.signKeys(SUB).get(C.id)?.sign_key, C2);
    await a.runner.run(a.lock.removeDevice(SUB, C.key, "why"));
    assert.equal(a.lock.signKeys(SUB).has(C.id), false, "off the lock");
    // One not of the form is none, though the device is on the lock.
    await a.runner.run(a.lock.addDevice(SUB, { ...C, sign_key: "ed25519:" + "CC".repeat(32) }, "why"));
    assert.ok(a.lock.chain(SUB)!.devices.has(C.key));
    assert.equal(a.lock.signKeys(SUB).has(C.id), false, "not of the form");
    // This device signs with another key now: said again on the next act its key is in hand for, the person asked no
    // more than for that act, and not again after.
    a.signs.key = A2;
    const length = c.kept.entries.length;
    const asked = a.asks.n;
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.equal(a.asks.n, asked + 1);
    assert.equal(c.kept.entries.length, length + 1);
    assert.deepEqual([c.kept.entries[length]!.kind, bodyOf(c.kept.entries[length])], ["device", { key: bodyOf(c.kept.entries[0]).device.key, id: a.id, label: "a", sign_key: A2 }]);
    assert.equal(a.lock.signKeys(SUB).get(a.id)?.sign_key, A2);
    assert.notEqual(checkChain(c.kept.entries, SUB), null, "as the rules take it");
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    await a.runner.run(a.lock.signGrants(SUB, [body()], "why"));
    assert.equal(c.kept.entries.length, length + 1, "not again");
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("a device that began its person's lock anew while the stations refused it does not take the chain it left, which they keep still, for one begun elsewhere", async () => {
  // (every device lost, the person began again on a new one; let in later, it read the old chain at the stations and
  // warned of a theft, and the lock was never bound; the locks' end to end, round 12, 2026-11-10)
  const c = cloud();
  const st = stations();
  const a = device(c, "a", st);
  const k = device(c, "k", st);
  const z = device(c, "z", st);
  const rootOf = (chain: Entry[]) => JSON.stringify(chain[0]);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const old = a.lock.entries(SUB);
    // The new device, refused by every station, sees the old lock (outside it) and begins anew: to the cloud alone.
    st.say.up = false;
    await k.runner.run(k.lock.refresh(SUB));
    assert.equal(k.lock.standing(SUB), "outside");
    await k.runner.run(k.lock.restart(SUB, "why"));
    const mine = k.lock.entries(SUB);
    assert.equal(rootOf(c.kept.entries), rootOf(mine));
    assert.deepEqual([...st.kept.values()], [old], "the stations keep only the old one");
    // Let in: the stations answer with the old chain alone. Its own lock still, and the stations brought the new one.
    st.say.up = true;
    await k.runner.run(k.lock.refresh(SUB));
    assert.equal(k.lock.standing(SUB), "member");
    assert.deepEqual(st.kept.get(rootOf(mine)), mine, "brought to the stations");
    await k.runner.run(k.lock.heardFrom(SUB, [old]));
    assert.equal(k.lock.standing(SUB), "member", "nor told by a refusal");
    // The core started again over the same storage, a station that keeps only the old chain: the same.
    st.kept.delete(rootOf(mine));
    const again = new PersonalLock({ host: k.host, runner: k.runner, cloud: c.call, device: () => Effect.succeed(k.id), label: () => "k", changed: () => {}, stations: st.env });
    await k.runner.run(again.refresh(SUB));
    assert.equal(again.standing(SUB), "member");
    assert.deepEqual(st.kept.get(rootOf(mine)), mine);
    // A lock another device began anew later is not one this device left: begun elsewhere.
    await z.runner.run(z.lock.restart(SUB, "why"));
    st.kept.delete(rootOf(mine));
    await k.runner.run(again.refresh(SUB));
    assert.equal(again.standing(SUB), "replaced");
  } finally {
    a.runner.shutdown();
    k.runner.shutdown();
    z.runner.shutdown();
  }
});

test("a device that began anew the lock it had pinned, while the stations could not be asked, brings them the new one", async () => {
  const c = cloud();
  const st = stations();
  const a = device(c, "a", st);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const old = a.lock.entries(SUB);
    st.say.up = false;
    // (a minute on: begun again in the same second, the same device's genesis would be the same)
    await a.host.time.pass(60_000);
    await a.runner.run(a.lock.restart(SUB, "why"));
    const mine = a.lock.entries(SUB);
    assert.notDeepEqual(mine, old);
    st.say.up = true;
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member");
    assert.deepEqual(st.kept.get(JSON.stringify(mine[0])), mine);
  } finally {
    a.runner.shutdown();
  }
});

const kinds = (chain: Entry[]) => JSON.stringify(chain.map((e) => [e.seq, e.kind]));

test("an entry a station took, read of it again before its answer came, is on the lock once: the new device takes the lock it is brought", async () => {
  const c = cloud();
  const st = stations();
  const a = device(c, "a", st);
  const n = device(c, "n", st);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    // The station takes the new device's entry; a read of it (told the lock changed on its event stream) is answered
    // and taken before its answer to the entry is (2026-11-12: a real station's run, the new device told it was not
    // let in).
    st.say.taking = () => a.lock.refresh(SUB);
    const nKey = await n.runner.run(n.lock.makeKey());
    const whole = await a.runner.run(a.lock.addDevice(SUB, { key: nKey, id: n.id, label: "n" }, "why"));
    assert.equal(st.say.taking, null, "the read landed while the entry was being brought");
    assert.notEqual(checkChain(whole, SUB), null, `the lock brought to the new device holds: ${kinds(whole)}`);
    assert.equal(kinds(whole), kinds([...st.kept.values()][0]!), "the entry is on it once, as the station keeps it");
    assert.deepEqual(a.lock.entries(SUB), whole);
    assert.equal(a.lock.standing(SUB), "member");
    await n.runner.run(n.lock.joined(SUB, whole));
    assert.equal(n.lock.standing(SUB), "member");
  } finally {
    a.runner.shutdown();
    n.runner.shutdown();
  }
});

// Under Cloud linear CAS, two devices racing at the same seq can never fork: whichever commits to Cloud first wins
// seq 3, and the second receives 409 conflict with Cloud's verified chain, pins it, and re-signs cleanly at seq 4.
test("two devices racing at the same seq: cloud linear CAS prevents forks, second device verifies 409 chain and re-signs linearly", async () => {
  const c = cloud();
  const st = stations();
  const st2 = stations();
  const a = device(c, "a", st);
  const b = device(c, "b", st2);
  const other = (n: string) => ({ key: `ed25519:${n.repeat(32)}`, id: n.repeat(32), label: n });
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    await a.runner.run(a.lock.addDevice(SUB, other("22"), "why"));
    const bKey = await b.runner.run(b.lock.makeKey());
    const whole = await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "b" }, "why"));
    for (const [k, ch] of st.kept) st2.kept.set(k, ch);
    await b.runner.run(b.lock.joined(SUB, whole));
    // b commits removal of 22 at seq 3 via Cloud CAS; a (still pinned at seq 2) attempts to add 44 at seq 3.
    await b.runner.run(b.lock.removeDevice(SUB, other("22").key, "why"));
    const out = await a.runner.run(Effect.result(Effect.asVoid(a.lock.addDevice(SUB, other("44"), "why"))));
    assert.equal(out._tag, "Success", JSON.stringify(out));
    const pinned = a.lock.entries(SUB);
    assert.notEqual(checkChain(pinned, SUB), null, `the lock pinned holds: ${kinds(pinned)}`);
    assert.equal(pinned.length, 5, "linearized without fork: genesis, add 22, add b, remove 22, add 44");
    assert.equal(pinned[3]!.kind, "device.remove");
    assert.equal(pinned[4]!.kind, "device");
    assert.equal((pinned[4]!.body as { key: string }).key, other("44").key);
    assert.deepEqual(c.kept.entries.map(entryHash), pinned.map(entryHash), "cloud and device agree on exact linear chain");
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
  }
});

test("a start reads the lock it pinned from the device in one wait, not one wait for each thing it kept", async () => {
  const c = cloud();
  const a = device(c, "a");
  await a.runner.run(a.lock.signGrant(SUB, body({ exp: 4_000_000_000 }), "why"));
  // (each read of the device's storage answered 200 ms after it is asked, as a disk busy at a start answers)
  const get = a.host.storageGet.bind(a.host);
  a.host.storageGet = (k) => Effect.flatMap(Effect.sleep("200 millis"), () => get(k));
  const again = new PersonalLock({ host: a.host, runner: a.runner, cloud: () => Effect.fail(new CoreError("offline", "offline")), device: () => Effect.succeed("61".repeat(32)), label: () => "a", changed: () => {} });
  try {
    a.runner.fork(Effect.ignore(again.refresh(SUB)));
    await a.host.time.pass(150);
    assert.equal(again.loaded(SUB), false);
    await a.host.time.pass(100);
    assert.equal(again.loaded(SUB), true, "read in one wait of 200 ms");
    assert.notEqual(again.chain(SUB), null, "the chain pinned is what it read");
    assert.equal(again.standing(SUB), "member", "the key it is on the chain with is what it read");
  } finally {
    a.runner.shutdown();
  }
});

test("adbShare personal approvers lists deduplicated normalized trusted devices only when standing is outside", async () => {
  const c = cloud();
  const a = device(c, "still.fail 桌面版 · 林的 MacBook Pro");
  const b = device(c, "b-outside");
  const freshCloud = cloud();
  const fresh = device(freshCloud, "f-none");
  let pairState: unknown = null;
  const pOut = phone({
    personal: b.lock,
    subOf: () => SUB,
    subs: () => [{ sub: SUB, email: "a@x" }],
    pair: { begin: () => Effect.void, code: () => Effect.void, cancel: () => {}, state: () => pairState },
  });
  const pMember = phone({ personal: a.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "a@x" }] });
  const pNone = phone({ personal: fresh.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "a@x" }] });
  try {
    await a.runner.run(a.lock.open(SUB, "why"));
    const idMonoid = "05".repeat(32);
    const idYoudid = "06".repeat(32);
    const idMonoidZone = "07".repeat(32);
    const idAndroid = "11".repeat(32);
    const idIos = "22".repeat(32);
    const idUnnamed = "33".repeat(32);
    const idEmpty = "44".repeat(32);
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"0a".repeat(32)}`, id: idMonoid, label: "monoid 桌面版 · 林的 MacBook Pro" }, "why"));
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"0b".repeat(32)}`, id: idYoudid, label: "youdid.wtf 桌面版 · 测试机" }, "why"));
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"0c".repeat(32)}`, id: idMonoidZone, label: "monoid.zone iOS · 林的 iPhone" }, "why"));
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"1a".repeat(32)}`, id: idAndroid, label: "still.fail Android · Pixel 9" }, "why"));
    // Duplicate id under another key: must be deduplicated, keeping the first entry in order.
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"1b".repeat(32)}`, id: idAndroid, label: "still.fail Android · Pixel 9 Dup" }, "why"));
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"2a".repeat(32)}`, id: idIos, label: "iOS iPhone 16" }, "why"));
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"3a".repeat(32)}`, id: idUnnamed, label: "still.fail 桌面版" }, "why"));
    await a.runner.run(a.lock.addDevice(SUB, { key: `ed25519:${"4a".repeat(32)}`, id: idEmpty, label: "" }, "why"));

    await b.runner.run(b.lock.refresh(SUB));
    assert.equal(b.lock.standing(SUB), "outside");

    const beforePair = (pOut.adb.value() as { personal: { standing: string; approvers: unknown[] }[] }).personal[0]!;
    assert.equal(beforePair.standing, "outside");
    assert.deepEqual(beforePair.approvers, [
      { id: a.id, showing: false, kind: "computer", nameText: "林的 MacBook Pro · still.fail 桌面版" },
      { id: idMonoid, showing: false, kind: "computer", nameText: "林的 MacBook Pro · monoid 桌面版" },
      { id: idYoudid, showing: false, kind: "computer", nameText: "测试机 · youdid.wtf 桌面版" },
      { id: idMonoidZone, showing: false, kind: "phone", nameText: "林的 iPhone · monoid.zone iOS" },
      { id: idAndroid, showing: false, kind: "phone", nameText: "Pixel 9 · still.fail Android" },
      { id: idIos, showing: false, kind: "phone", nameText: "iOS iPhone 16" },
      { id: idUnnamed, showing: false, kind: "computer", nameText: `${t("web-pages.security.unnamed")} · still.fail 桌面版` },
      { id: idEmpty, showing: false, kind: "computer", nameText: t("web-pages.security.appDevice") },
    ]);

    pairState = { state: "code", devices: 1, approvers: [{ id: idAndroid, showing: true }, { id: a.id, showing: false }] };
    const duringPair = (pOut.adb.value() as { personal: { approvers: { id: string; showing: boolean }[] }[] }).personal[0]!;
    assert.equal(duringPair.approvers.find((x) => x.id === idAndroid)?.showing, true);
    assert.equal(duringPair.approvers.find((x) => x.id === a.id)?.showing, false);

    assert.equal(a.lock.standing(SUB), "member");
    assert.deepEqual((pMember.adb.value() as { personal: { approvers: unknown[] }[] }).personal[0]!.approvers, []);

    await fresh.runner.run(fresh.lock.refresh(SUB));
    assert.equal(fresh.lock.standing(SUB), "none");
    assert.deepEqual((pNone.adb.value() as { personal: { approvers: unknown[] }[] }).personal[0]!.approvers, []);
  } finally {
    a.runner.shutdown();
    b.runner.shutdown();
    fresh.runner.shutdown();
    pOut.runner.shutdown();
    pMember.runner.shutdown();
    pNone.runner.shutdown();
  }
});

test("seedForWith batches personal-signer and extraKeys into a single prompt when beginning a personal lock", async () => {
  const c = cloud();
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b: Uint8Array) => void b.fill(0x42);
  const sealed = new Map<string, Uint8Array>();
  const boxSecret = new Uint8Array(32).fill(0x77);
  sealed.set("vault-box", boxSecret);
  const prompts: string[] = [];
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string, opts: { user: boolean; reason?: string }) => {
    if (opts.user) prompts.push(`get:${key}`);
    return Effect.succeed(sealed.get(key) ?? null);
  };
  host.secureGetMany = (keys: readonly string[], opts: { user: boolean; reason?: string }) => {
    if (opts.user) prompts.push(`getMany:${keys.join(",")}`);
    return Effect.succeed(keys.map((k) => sealed.get(k) ?? null));
  };
  host.secureAsk = (reason: string) => Effect.sync(() => void prompts.push(`ask:${reason}`));
  const runner = new Runner(host.time.clock);
  const lock = new PersonalLock({
    host,
    runner,
    cloud: c.call,
    device: () => Effect.succeed("55".repeat(32)),
    label: () => "i",
    changed: () => {},
    begins: () => true,
  });
  try {
    // Device already made its personal-signer key (e.g. during an earlier pairing), so mayBeginQuietly() is false.
    await runner.run(lock.makeKey());
    assert.equal(lock.standing(SUB), "none");
    assert.deepEqual(prompts, []);

    const got = await runner.run(lock.seedForWith(SUB, "approve", ["vault-box"]));
    assert.equal(lock.standing(SUB), "member");
    assert.equal(got.seed.length, 32);
    assert.deepEqual(got.extra, [boxSecret]);
    assert.deepEqual(prompts, ["getMany:personal-signer,vault-box"], "must unseal personal-signer and vault-box in one single prompt");
  } finally {
    runner.shutdown();
  }
});

/// Two stations of the person's, each keeping their lock as `stations()` does, read together (views/lock.ts
/// `personalStations`): what those up keep, null where neither is; `answered` only where both are.
function both(x: ReturnType<typeof stations>, y: ReturnType<typeof stations>) {
  const up = () => [x, y].filter((s) => s.say.up);
  return {
    env: {
      read: (_sub: string, _at?: string) => Effect.sync(() => (up().length === 0 ? null : up().flatMap((s) => (s.say.said = [...s.kept.values()])))),
      bring: (sub: string, chain: Entry[]) =>
        Effect.map(Effect.all(up().map((s) => Effect.orElseSucceed(s.env.bring(sub, chain), () => null))), (took) => (took.some((n) => n === 1) ? took.filter((n) => n === 1).length : null)),
      answered: (_sub: string) => x.say.up && y.say.up,
      words: (_sub: string) => ({ required: ["x", "y"], said: new Map([["x", x.say.said], ["y", y.say.said]].filter(([, w]) => w !== null) as [string, Entry[][]][]) }),
    },
  } as unknown as ReturnType<typeof stations>;
}

const failed = async <A>(d: ReturnType<typeof device>, e: Effect.Effect<A, CoreError>) => {
  const r = await d.runner.run(Effect.result(e));
  return r._tag === "Failure" ? { code: r.failure.code, message: r.failure.message } : null;
};
const UNKNOWN = () => ({ code: "personal_unknown", message: t("core-misc.personal.unknown") });

// 2026-11-30 + FB-126: a person's desktop had begun their lock (A); their new phone reads `{chains: []}` of one
// station while the station keeping A is offline. Foreground genesis corroborates with Cloud Account DO: when Cloud
// holds A, the phone verifies A locally and enters `outside` immediately (zero second genesis); when Cloud is also
// unreachable, it fails closed with `personal_unknown` and prompts nobody.
test("a station keeping none while another that keeps the lock is offline is not no lock: Cloud corroboration discovers A (or fails closed when Cloud is down)", async () => {
  const c = cloud();
  const stX = stations();
  const stY = stations();
  const a = device(c, "a", stX);
  const p = device(c, "p", both(stX, stY));
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const lockA = a.lock.entries(SUB);
    // Station keeping A is offline AND Cloud is down: fail closed, nobody asked, no second genesis.
    stX.say.up = false;
    c.say.down = true;
    assert.deepEqual(await failed(p, p.lock.open(SUB, "why")), UNKNOWN());
    assert.equal(p.lock.standing(SUB), "none");
    assert.equal(stY.kept.size, 0, "no genesis signed");
    assert.deepEqual(c.kept.entries, lockA);
    assert.equal(p.asks.n, 0, "nobody asked");
    // Cloud is reachable while stX is still offline: foreground corroboration discovers A and enters `outside`.
    c.say.down = false;
    assert.equal(await p.runner.run(p.lock.open(SUB, "why")), null);
    assert.equal(p.lock.standing(SUB), "outside");
    assert.deepEqual(p.lock.approvers(SUB).map((d) => d.label), ["a"]);
    assert.equal(stY.kept.size, 0, "no second genesis");
    assert.deepEqual([...stX.kept.values()], [lockA], "still the one lock");
    // P1-1: subsequent normal refresh (`adb.personalJoin` path) while stX stays offline and stY answers `[]`
    // must preserve `#cloudSeen` so `standing` stays `outside` and `approvers` remain dialable.
    await p.runner.run(p.lock.refresh(SUB));
    assert.equal(p.lock.standing(SUB), "outside", "normal refresh after Cloud discovery keeps outside standing");
    assert.deepEqual(p.lock.approvers(SUB).map((d) => d.label), ["a"], "approvers preserved for personalJoin");
  } finally {
    a.runner.shutdown();
    p.runner.shutdown();
  }
});

test("one of two stations offline, the other answering `{chains: []}`: fails closed when Cloud is down, succeeds via Cloud CAS when Cloud confirms empty (FB-126)", async () => {
  const c = cloud();
  const stX = stations();
  const stY = stations();
  const p = device(c, "p", both(stX, stY));
  try {
    stX.say.up = false;
    c.say.down = true;
    assert.deepEqual(await failed(p, p.lock.open(SUB, "why")), UNKNOWN());
    assert.equal(p.lock.standing(SUB), "none");
    assert.deepEqual([stX.kept.size, stY.kept.size, c.kept.entries.length], [0, 0, 0], "nothing begun while Cloud is down");
    assert.equal(p.asks.n, 0, "nobody asked");
    // Cloud reachable and explicitly confirms `entries: []`: unblocked via Cloud CAS even while stX stays offline.
    c.say.down = false;
    await p.runner.run(p.lock.open(SUB, "why"));
    assert.equal(p.lock.standing(SUB), "member");
    assert.equal(stY.kept.size, 1, "committed genesis delivered to online station");
    assert.equal(c.kept.entries.length, 1, "committed linearly to Cloud CAS");
  } finally {
    p.runner.shutdown();
  }
});

test("FB-126 adversarial: malformed/invalid Cloud corroboration fails closed, and late heardFrom during Cloud GET is never cleared by empty Cloud reply", async () => {
  // 1. Malformed Cloud payload (`{}` missing `entries` array) -> fail closed with unanswered station diagnostics.
  {
    const stX = stations();
    const stY = stations();
    const raw = both(stX, stY);
    const wrapped = {
      ...raw,
      env: {
        ...raw.env,
        unanswered: () => ["BigWS (st1, st2, st3 +2)", "Ws2 (b1)", "Ws3 (c1)", "Ws4 (d1)"],
      },
    } as unknown as ReturnType<typeof stations>;
    const badCloud = {
      kept: { entries: [] as Entry[] },
      say: { down: false },
      call: () => Effect.succeed({}),
    } as unknown as ReturnType<typeof cloud>;
    const p = device(badCloud, "p", wrapped);
    try {
      stX.say.up = false;
      const err = await failed(p, p.lock.open(SUB, "why"));
      assert.equal(err?.code, "personal_unknown");
      assert.equal(
        err?.message,
        t("core-misc.personal.unknownStations", { stations: "BigWS (st1, st2, st3 +2), Ws2 (b1), Ws3 (c1) +1" }),
      );
      assert.equal(p.asks.n, 0, "nobody asked on malformed Cloud corroboration");
    } finally {
      p.runner.shutdown();
    }
  }
  // 2. Late `heardFrom` arriving while Cloud GET is in flight: empty Cloud `{ entries: [] }` never clears `#seen`.
  {
    const stX = stations();
    const stY = stations();
    const other = await beganBy("other");
    const gate = Deferred.makeUnsafe<{ entries: Entry[] }>();
    const gatedCloud = {
      kept: { entries: [] as Entry[] },
      say: { down: false },
      call: (_sub: string, method: string) => (method === "GET" ? Deferred.await(gate) : Effect.succeed({ entries: [] })),
    } as unknown as ReturnType<typeof cloud>;
    const p = device(gatedCloud, "p", both(stX, stY));
    try {
      stX.say.up = false;
      const opening = p.runner.fork(Effect.result(p.lock.open(SUB, "why")));
      await p.host.time.pass(10, 1);
      await p.runner.run(p.lock.heardFrom(SUB, [other]));
      assert.equal(p.lock.standing(SUB), "outside");
      Deferred.doneUnsafe(gate, Effect.succeed({ entries: [] }));
      const res = await p.runner.run(Fiber.join(opening));
      assert.equal(res._tag, "Success");
      assert.equal(p.lock.standing(SUB), "outside", "late heardFrom standing preserved");
      assert.equal(p.asks.n, 0, "no second genesis signed");
    } finally {
      p.runner.shutdown();
    }
  }
  // 3. P1-2: persisted self-signed genesis committed to Cloud while stations failed delivery -> retry with one
  //    recovered station answering `[]` and another still offline must redeliver the exact saved genesis and pin.
  {
    const c = cloud();
    const stX = stations();
    const stY = stations();
    const raw = both(stX, stY);
    let rejectBring = true;
    const wrapped = {
      ...raw,
      env: {
        ...raw.env,
        bring: (sub: string, chain: Entry[]) =>
          rejectBring ? Effect.fail(new CoreError("lock_refused", "station busy", 409)) : raw.env.bring(sub, chain),
      },
    } as unknown as ReturnType<typeof stations>;
    const p = device(c, "p", wrapped);
    p.signs.key = "ed25519:" + "33".repeat(32);
    try {
      const firstErr = await failed(p, p.lock.open(SUB, "why"));
      assert.equal(firstErr?.code, "lock_refused");
      assert.equal(p.lock.standing(SUB), "none", "unpinned after station refusal");
      assert.equal(c.kept.entries.length, 1, "genesis committed to Cloud");
      const savedRoot = entryHash(c.kept.entries[0]!);
      // Now stY recovers (answering `[]` and accepting POST) while stX goes offline.
      stX.say.up = false;
      rejectBring = false;
      await p.runner.run(p.lock.open(SUB, "why"));
      assert.equal(p.lock.standing(SUB), "member", "retry redelivered saved genesis despite offline stX");
      assert.equal(entryHash(p.lock.entries(SUB)[0]!), savedRoot, "exact same genesis root pinned");
      assert.equal(stY.kept.size, 1, "delivered to recovered station");
    } finally {
      p.runner.shutdown();
    }
  }
  // 4. P1-3: late normal HTTP 200 station reply updating `stations.words` while Cloud GET is in flight ->
  //    even when Cloud returns `entries: []`, the late station chain blocks genesis and moves standing to `outside`.
  {
    const stX = stations();
    const stY = stations();
    const other = await beganBy("other");
    const gate = Deferred.makeUnsafe<{ entries: Entry[] }>();
    let posts = 0;
    const gatedCloud = {
      kept: { entries: [] as Entry[] },
      say: { down: false },
      call: (_sub: string, method: string) => {
        if (method === "POST") {
          posts++;
          return Effect.succeed({ entries: [] });
        }
        return Deferred.await(gate);
      },
    } as unknown as ReturnType<typeof cloud>;
    const p = device(gatedCloud, "p", both(stX, stY));
    try {
      stX.say.up = false;
      const opening = p.runner.fork(Effect.result(p.lock.open(SUB, "why")));
      await p.host.time.pass(10, 1);
      // Simulate a late HTTP 200 response from stX updating `stations.words` without calling `heardFrom`.
      stX.say.said = [other];
      Deferred.doneUnsafe(gate, Effect.succeed({ entries: [] }));
      const res = await p.runner.run(Fiber.join(opening));
      assert.equal(res._tag, "Success");
      assert.equal(p.lock.standing(SUB), "outside", "late HTTP 200 chain moves standing to outside");
      assert.deepEqual(p.lock.approvers(SUB).map((d) => d.label), ["other"]);
      assert.equal(p.asks.n, 0, "no biometric prompt on late competing chain");
      assert.equal(posts, 0, "no Cloud CAS POST sent");
    } finally {
      p.runner.shutdown();
    }
  }
  // 5. P2-1 + Opus P2-2: background refresh sends 0 Cloud GETs with an offline station, and foreground Cloud
  //    corroboration never pollutes `#lastRead` so background `beginQuietly(false)` still refuses even when
  //    `stations.answered` was previously true in this run.
  {
    const stX = stations();
    const stY = stations();
    const raw = both(stX, stY);
    let freshAns = false;
    let gets = 0;
    let posts = 0;
    const countingCloud = {
      kept: { entries: [] as Entry[] },
      say: { down: false },
      call: (_sub: string, method: string) => {
        if (method === "GET") {
          gets++;
          return Effect.succeed({ entries: [] });
        }
        posts++;
        return Effect.succeed({ entries: [] });
      },
    } as unknown as ReturnType<typeof cloud>;
    const wrapped = {
      ...raw,
      env: {
        ...raw.env,
        answered: () => true,
        freshAnswered: () => freshAns,
      },
    } as unknown as ReturnType<typeof stations>;
    const p = device(countingCloud, "p", wrapped);
    try {
      stX.say.up = false;
      await p.runner.run(p.lock.refresh(SUB));
      assert.equal(gets, 0, "background refresh with offline station sends 0 Cloud GETs");
      const fg = await p.runner.run(p.lock.refresh(SUB, undefined, undefined, false, true));
      assert.equal(gets, 1, "foreground corroborate refresh queries Cloud GET once");
      assert.equal(fg?.fresh, true, "foreground caller gets Cloud-corroborated fresh=true");
      assert.equal(await p.runner.run(p.lock.beginQuietly(SUB, false)), false, "background beginQuietly(false) still refuses");
      assert.equal(posts, 0, "background beginQuietly(false) sends 0 Cloud POSTs");
      void freshAns;
    } finally {
      p.runner.shutdown();
    }
  }
  // 6. P2-2: all linked stations unanswered (`chains === null`) AND Cloud 503 -> foreground open reports
  //    `personal_unknown` with `core-misc.personal.unknownStations` naming the unanswered stations.
  {
    const stX = stations();
    const stY = stations();
    const raw = both(stX, stY);
    const wrapped = {
      ...raw,
      env: {
        ...raw.env,
        unanswered: () => ["Acme (s1, s2)"],
      },
    } as unknown as ReturnType<typeof stations>;
    const downCloud = {
      kept: { entries: [] as Entry[] },
      say: { down: true },
      call: () => Effect.fail(new CoreError("http", "cloud 503", 503)),
    } as unknown as ReturnType<typeof cloud>;
    const p = device(downCloud, "p", wrapped);
    try {
      stX.say.up = false;
      stY.say.up = false;
      const err = await failed(p, p.lock.open(SUB, "why"));
      assert.equal(err?.code, "personal_unknown");
      assert.equal(err?.message, t("core-misc.personal.unknownStations", { stations: "Acme (s1, s2)" }));
      assert.equal(p.asks.n, 0, "nobody asked when all stations and Cloud fail");
    } finally {
      p.runner.shutdown();
    }
  }
  // 7. R2 P1-1: ALL stations miss round 1 (`chains === null`), then a slow station delivers a competing chain via
  //    normal HTTP 200 (`stations.words`) while Cloud GET is in flight -> Cloud `entries: []` must NOT start genesis.
  {
    const stX = stations();
    const stY = stations();
    const other = await beganBy("other");
    const gate = Deferred.makeUnsafe<{ entries: Entry[] }>();
    let posts = 0;
    const gatedCloud = {
      kept: { entries: [] as Entry[] },
      say: { down: false },
      call: (_sub: string, method: string) => {
        if (method === "POST") {
          posts++;
          return Effect.succeed({ entries: [] });
        }
        return Deferred.await(gate);
      },
    } as unknown as ReturnType<typeof cloud>;
    const p = device(gatedCloud, "p", both(stX, stY));
    try {
      stX.say.up = false;
      stY.say.up = false;
      const opening = p.runner.fork(Effect.result(p.lock.open(SUB, "why")));
      await p.host.time.pass(10, 1);
      // Both stations missed round 1 (`chains === null`); stX now delivers a late HTTP 200 chain during Cloud GET.
      stX.say.said = [other];
      Deferred.doneUnsafe(gate, Effect.succeed({ entries: [] }));
      const res = await p.runner.run(Fiber.join(opening));
      assert.equal(res._tag, "Success");
      assert.equal(p.lock.standing(SUB), "outside", "late HTTP 200 after chains===null moves standing to outside");
      assert.deepEqual(p.lock.approvers(SUB).map((d) => d.label), ["other"]);
      assert.equal(p.asks.n, 0, "no biometric prompt after chains===null late chain");
      assert.equal(posts, 0, "no Cloud CAS POST sent");
    } finally {
      p.runner.shutdown();
    }
  }
  // 8a. R2 P1-2 + R3 P1: `open` commits single-entry genesis WITH valid `base_sig` to Cloud while stations refuse
  //     delivery -> later 1 station recovers answering `[]` while 2nd stays offline -> `beginBatch` (vault setup with
  //     selected peer device) reuses the exact saved genesis root, extends it with the peer device, sends ZERO second
  //     genesis to Cloud, and a real pre-registered receiver verifies the candidate on the exact same root.
  {
    const c = cloud();
    const stX = stations();
    const stY = stations();
    const raw = both(stX, stY);
    let rejectBring = true;
    const wrapped = {
      ...raw,
      env: {
        ...raw.env,
        bring: (sub: string, chain: Entry[]) =>
          rejectBring ? Effect.fail(new CoreError("lock_refused", "station busy", 409)) : raw.env.bring(sub, chain),
        bringBatch: (sub: string, chain: Entry[]) =>
          rejectBring
            ? Effect.succeed({ took: [], refused: new CoreError("lock_refused", "station busy", 409), asked: 1 })
            : Effect.map(raw.env.bring(sub, chain), (n) => ({ took: n && n > 0 ? ["ws/y"] : [], refused: null, asked: 1 })),
      },
    } as unknown as ReturnType<typeof stations>;
    const basePair = generateKeyPairSync("ed25519");
    const baseHex = (basePair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    const p = device(c, "p", wrapped, {
      device: () => Effect.succeed(baseHex),
      signBase: (bytes) => Effect.succeed(nodeSign(null, bytes, basePair.privateKey).toString("hex")),
    });
    p.signs.key = "ed25519:" + "33".repeat(32);
    const peer = device(c, "q", stY);
    try {
      await peer.runner.run(peer.lock.refresh(SUB));
      const preReg = (await peer.runner.run(peer.lock.ensurePreReg(SUB)))!;
      const firstErr = await failed(p, p.lock.open(SUB, "why"));
      assert.equal(firstErr?.code, "lock_refused");
      assert.equal(p.lock.standing(SUB), "none");
      assert.equal(c.kept.entries.length, 1);
      const savedRoot = entryHash(c.kept.entries[0]!);
      // Advance clock > 1s so a freshly signed genesis would have a different timestamp & root.
      await p.host.time.pass(5_000, 100);
      stX.say.up = false;
      rejectBring = false;
      const peerSignKey = "ed25519:" + "22".repeat(32);
      const batch = await p.runner.run(p.lock.beginBatch(SUB, {
        ws: "ws",
        devices: [{ id: peer.id, key: preReg.key, label: "PeerPhone", sign_key: peerSignKey }],
        certs: {},
        selected: [],
        reason: "turn on vault",
      }));
      assert.equal(batch.root, savedRoot, "beginBatch reused exact saved genesis root (no second genesis)");
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(entryHash(p.lock.entries(SUB)[0]!), savedRoot, "pinned chain keeps exact original root");
      assert.equal(entryHash(c.kept.entries[0]!), savedRoot, "Cloud chain keeps exact original root");
      assert.equal(p.lock.entries(SUB).length, 2, "selected peer device appended onto saved genesis");
      assert.equal(stY.kept.size, 1, "recovered station took extended batch");
      // Real receiver verification: pre-registered peer refreshes from stY and sees a valid TOFU candidate for savedRoot!
      await peer.runner.run(peer.lock.refresh(SUB));
      const cand = peer.lock.tofuCandidate(SUB);
      assert.ok(cand !== null, "pre-registered receiver verifies base_sig on reused genesis and gets candidate");
      assert.equal(cand.genesis, savedRoot, "receiver candidate matches exact original saved root");
    } finally {
      p.runner.shutdown();
      peer.runner.shutdown();
    }
  }
  // 8b. R3 P1: `open` commits single-entry genesis WITHOUT `base_sig` (e.g. `signBase` unavailable) while stations
  //     refuse delivery -> `beginBatch` WITH selected peer devices MUST fail closed (`tofu_already_pinned`) with
  //     ZERO Cloud POSTs (preserving original root, no unverifiable peer invite), while `devices: []` still pins it.
  {
    const c = cloud();
    const stX = stations();
    const stY = stations();
    const raw = both(stX, stY);
    let rejectBring = true;
    const wrapped = {
      ...raw,
      env: {
        ...raw.env,
        bring: (sub: string, chain: Entry[]) =>
          rejectBring ? Effect.fail(new CoreError("lock_refused", "station busy", 409)) : raw.env.bring(sub, chain),
        bringBatch: (sub: string, chain: Entry[]) =>
          rejectBring
            ? Effect.succeed({ took: [], refused: new CoreError("lock_refused", "station busy", 409), asked: 1 })
            : Effect.map(raw.env.bring(sub, chain), (n) => ({ took: n && n > 0 ? ["ws/y"] : [], refused: null, asked: 1 })),
      },
    } as unknown as ReturnType<typeof stations>;
    const p = device(c, "p", wrapped);
    p.signs.key = "ed25519:" + "33".repeat(32);
    try {
      const firstErr = await failed(p, p.lock.open(SUB, "why"));
      assert.equal(firstErr?.code, "lock_refused");
      assert.equal(c.kept.entries.length, 1);
      const savedRoot = entryHash(c.kept.entries[0]!);
      await p.host.time.pass(5_000, 100);
      stX.say.up = false;
      rejectBring = false;
      const errWithPeer = await failed(p, p.lock.beginBatch(SUB, {
        ws: "ws",
        devices: [{ id: "bb".repeat(32), key: "ed25519:" + "11".repeat(32), label: "PeerPhone", sign_key: "ed25519:" + "22".repeat(32) }],
        certs: {},
        selected: [],
        reason: "turn on vault",
      }));
      assert.equal(errWithPeer?.code, "tofu_already_pinned", "genesis lacking base_sig refuses peer TOFU batch");
      assert.equal(c.kept.entries.length, 1, "no second genesis or unverifiable peer entry posted to Cloud");
      assert.equal(entryHash(c.kept.entries[0]!), savedRoot, "original committed root preserved untouched");
      assert.equal(stY.kept.size, 0, "station received nothing unverifiable");
      // Completing with no peer devices (or `open()`) still redelivers & pins the original root for normal pairing.
      const solo = await p.runner.run(p.lock.beginBatch(SUB, {
        ws: "ws",
        devices: [],
        certs: {},
        selected: [],
        reason: "turn on vault",
      }));
      assert.equal(solo.root, savedRoot, "solo setup reuses & pins original root");
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(entryHash(p.lock.entries(SUB)[0]!), savedRoot);
    } finally {
      p.runner.shutdown();
    }
  }
});

test("a station keeping only a chain that does not hold is not no lock: turning it on begins none, and says what to do", async () => {
  const c = cloud();
  const st = stations();
  const other = device(cloud(), "o");
  const p = device(c, "p", st);
  try {
    // (a lock of another person's: it does not hold as this person's)
    await other.runner.run(other.lock.signGrant("s2", body(), "why"));
    const theirs = other.lock.entries("s2");
    st.kept.set(JSON.stringify(theirs[0]), theirs);
    assert.deepEqual(await failed(p, p.lock.open(SUB, "why")), UNKNOWN());
    assert.equal(p.lock.standing(SUB), "none");
    assert.deepEqual(c.kept.entries, [], "no genesis signed");
    assert.equal(p.asks.n, 0, "nobody asked");
    // Where the stations all answer keeping none, it begins.
    st.kept.clear();
    await p.runner.run(p.lock.open(SUB, "why"));
    assert.equal(p.lock.standing(SUB), "member");
  } finally {
    other.runner.shutdown();
    p.runner.shutdown();
  }
});

test("on the person's own act (beginQuietly's acted), a station that does not answer holds nobody out; one answering with a chain that does not hold still does", async () => {
  // (2026-11-14: one of two stations asleep, the other keeping none: begun as the person asks, nobody asked)
  {
    const stX = stations();
    const stY = stations();
    const p = device(cloud(), "p", both(stX, stY));
    try {
      stX.say.up = false;
      await p.runner.run(p.lock.refresh(SUB));
      assert.equal(p.lock.heardNone(SUB), false, "not every station answered");
      assert.equal(await p.runner.run(p.lock.beginQuietly(SUB, true)), true);
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(p.asks.n, 0, "nobody asked");
    } finally {
      p.runner.shutdown();
    }
  }
  // One answering with only a chain that does not hold (another person's): nothing begun.
  {
    const st = stations();
    const other = device(cloud(), "o");
    const p = device(cloud(), "p", st);
    try {
      await other.runner.run(other.lock.signGrant("s2", body(), "why"));
      const theirs = other.lock.entries("s2");
      st.kept.set(JSON.stringify(theirs[0]), theirs);
      await p.runner.run(p.lock.refresh(SUB));
      assert.equal(await p.runner.run(p.lock.beginQuietly(SUB, true)), false);
      assert.equal(p.lock.standing(SUB), "none");
      assert.deepEqual(p.lock.entries(SUB), []);
      assert.equal(st.kept.size, 1, "nothing brought");
    } finally {
      other.runner.shutdown();
      p.runner.shutdown();
    }
  }
});

/// Stations whose reads are answered as the test says, in the order they were asked: `answer(i, chains)` answers the
/// i-th read; `scoped`, what a read of one station alone (`at`) answers, at once.
function heldReads(scoped: Entry[][] | null = null) {
  const asked: Deferred.Deferred<Entry[][] | null>[] = [];
  /// What was brought, each chain; `hold`, where set, what the next bring waits on (once).
  const brought: Entry[][] = [];
  const bringing = { hold: null as Deferred.Deferred<void, CoreError> | null };
  const env = {
    read: (_sub: string, at?: string) =>
      at !== undefined
        ? Effect.succeed(scoped)
        : Effect.suspend(() => {
            const d = Deferred.makeUnsafe<Entry[][] | null>();
            asked.push(d);
            return Deferred.await(d);
          }),
    bring: (_sub: string, chain: Entry[]) =>
      Effect.suspend(() => {
        brought.push(chain);
        const hold = bringing.hold;
        bringing.hold = null;
        return hold === null ? Effect.succeed(1) : Effect.as(Deferred.await(hold), 1);
      }),
    answered: (_sub: string) => true,
  };
  return { asked, brought, bringing, answer: (i: number, chains: Entry[][] | null) => Deferred.doneUnsafe(asked[i]!, Effect.succeed(chains)), at: { env } as unknown as ReturnType<typeof stations> };
}

/// A lock of another person's (s2): one that does not hold as SUB's.
async function anotherPersons(): Promise<Entry[]> {
  const o = device(cloud(), "o");
  try {
    await o.runner.run(o.lock.signGrant("s2", body(), "why"));
    return o.lock.entries("s2");
  } finally {
    o.runner.shutdown();
  }
}

test("two reads of all the stations landing out of order: what the older heard is not taken over the newer's", async () => {
  const theirs = await anotherPersons();
  const st = heldReads();
  const p = device(cloud(), "p", st.at);
  try {
    // The older read will hear none; the newer, a chain that does not hold, lands first.
    const older = p.runner.fork(p.lock.refresh(SUB));
    await p.host.time.pass(10);
    const newer = p.runner.fork(p.lock.refresh(SUB));
    await p.host.time.pass(10);
    assert.equal(st.asked.length, 2, "both asked");
    st.answer(1, [theirs]);
    await p.host.time.pass(10);
    st.answer(0, []);
    await p.runner.run(Effect.all([Fiber.join(older), Fiber.join(newer)]));
    assert.equal(p.lock.heardNone(SUB), false);
    assert.equal(p.lock.heardNone(SUB, true), false);
  } finally {
    p.runner.shutdown();
  }
});

test("a read of all the stations begun and not answered yet: the one before it, which heard none, begins no lock", async () => {
  const st = heldReads();
  const p = device(cloud(), "p", st.at);
  try {
    const first = p.runner.fork(p.lock.refresh(SUB));
    await p.host.time.pass(10);
    st.answer(0, []);
    await p.runner.run(Fiber.join(first));
    assert.equal(p.lock.heardNone(SUB), true);
    // A newer read begun (a station's event), its answer not in yet: what the older heard is no longer the latest.
    p.runner.fork(p.lock.refresh(SUB));
    await p.host.time.pass(10);
    assert.equal(st.asked.length, 2);
    assert.equal(p.lock.heardNone(SUB), false);
    assert.equal(await p.runner.run(p.lock.beginQuietly(SUB, true)), false);
    assert.equal(p.lock.standing(SUB), "none", "nothing signed");
  } finally {
    p.runner.shutdown();
  }
});

test("a read of one station alone never says the person has no lock, whether it answers none or the cloud does in its place", async () => {
  for (const scoped of [null, [] as Entry[][]]) {
    const c = cloud();
    const p = device(c, "p", heldReads(scoped).at);
    try {
      assert.equal(await p.runner.run(p.lock.refresh(SUB, STATION)), null);
      assert.deepEqual([p.lock.heardNone(SUB), p.lock.heardNone(SUB, true)], [false, false], JSON.stringify(scoped));
    } finally {
      p.runner.shutdown();
    }
  }
});

test("a read begun in the background while turning it on reads all the stations: the act goes by its own read, and begins", async () => {
  const st = heldReads();
  const p = device(cloud(), "p", st.at);
  try {
    const out: { done?: unknown } = {};
    p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void (out.done = r._tag)));
    await p.host.time.pass(10);
    // (a station's event meanwhile: another read of them all, its answer not in yet)
    p.runner.fork(p.lock.refresh(SUB));
    await p.host.time.pass(10);
    assert.equal(st.asked.length, 2);
    st.answer(0, []);
    await p.host.time.pass(10);
    assert.equal(out.done, "Success");
    assert.equal(p.lock.standing(SUB), "member");
    st.answer(1, [p.lock.entries(SUB)]);
  } finally {
    p.runner.shutdown();
  }
});

/// A lock of SUB's that another device began (`name`), as anyone can sign one: its chain.
async function beganBy(name: string): Promise<Entry[]> {
  const o = device(cloud(), name);
  try {
    await o.runner.run(o.lock.signGrant(SUB, body(), "why"));
    return o.lock.entries(SUB);
  } finally {
    o.runner.shutdown();
  }
}

/// The genesis entries brought (each a chain of it alone), by their hashes: how many locks were begun.
const geneses = (chains: readonly Entry[][]) => new Set(chains.filter((c) => c.length === 1 && c[0]!.seq === 0).map((c) => entryHash(c[0]!))).size;

test("a chain of another genesis read of one station, told in a refusal or said by the cloud alone leaves a pinned device on its lock; only all its stations keeping it in place of the pinned one make it `replaced`", async () => {
  const c = cloud();
  const stX = stations();
  const stY = stations();
  const two = both(stX, stY);
  // (a read of one station, `at`: what station Y alone serves)
  const alone = { serves: null as Entry[][] | null };
  const at = { env: { ...two.env, read: (sub: string, only?: string) => (only !== undefined && alone.serves !== null ? Effect.succeed(alone.serves) : two.env.read(sub, only)) } } as unknown as ReturnType<typeof stations>;
  const a = device(c, "a", at);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const lockA = a.lock.entries(SUB);
    assert.equal(a.lock.standing(SUB), "member");
    const forged = await beganBy("m");
    // Station Y, hostile, serves a read of it alone the forged lock only.
    alone.serves = [forged];
    await a.runner.run(a.lock.refresh(SUB, STATION));
    assert.equal(a.lock.standing(SUB), "member", "a read of one station");
    // A refusal tells of it.
    await a.runner.run(a.lock.heardFrom(SUB, [forged]));
    assert.equal(a.lock.standing(SUB), "member", "a refusal told");
    // The cloud alone, the stations not answering.
    stX.say.up = false;
    stY.say.up = false;
    c.kept.entries = forged;
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member", "the cloud alone");
    stX.say.up = true;
    stY.say.up = true;
    // Still signing: grants are not refused, and they hold by the lock pinned.
    const signed = await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.equal(grantHolds(grantOf(signed), STATION, SUB, a.lock.chain(SUB)!.devices, NOW), 2_000_000_000);
    alone.serves = null;
    // Of all the stations, one keeping the pinned lock and one the forged: not replaced, read after read.
    stY.kept.clear();
    stY.kept.set(JSON.stringify(forged[0]), forged);
    for (let i = 0; i < 2; i++) {
      await a.runner.run(a.lock.refresh(SUB));
      assert.equal(a.lock.standing(SUB), "member", `beside the pinned one, read ${i}`);
    }
    // X, which keeps the pinned lock, offline, and Y keeping only the forged one: not all of them answered.
    stX.say.up = false;
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member", "a station that may keep the pinned one did not answer");
    // Every station keeping only the other lock (`stillfail lock reset` and a lock begun again elsewhere): replaced.
    stX.say.up = true;
    stX.kept.clear();
    stX.kept.set(JSON.stringify(forged[0]), forged);
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "replaced");
    assert.deepEqual(a.lock.entries(SUB), lockA, "the pinned lock is not followed");
    assert.equal((await failed(a, a.lock.signGrant(SUB, body(), "why")))?.code, "personal_replaced");
    // A station keeping the pinned one again: not replaced (what a read of them all says, not what one said before).
    stY.kept.clear();
    stY.kept.set(JSON.stringify(lockA[0]), lockA);
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member");
  } finally {
    a.runner.shutdown();
  }
});

test("two begins at once, each past its checks before either signed: one lock is begun, and both answer with it", async () => {
  const st = heldReads();
  const p = device(cloud(), "p", st.at);
  try {
    const out: string[] = [];
    const open = () => p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void out.push(r._tag)));
    // The first one's genesis held at the station as it is brought.
    st.bringing.hold = Deferred.makeUnsafe<void, CoreError>();
    const hold = st.bringing.hold;
    open();
    await p.host.time.pass(10);
    st.answer(0, []);
    await p.host.time.pass(10);
    assert.equal(st.brought.length, 1, "the first genesis brought");
    // The second read heard none too, as the first genesis is not pinned yet.
    open();
    await p.host.time.pass(10);
    st.answer(1, []);
    // (seconds on: a genesis signed now is another one, not the same entry signed again)
    await p.host.time.pass(2_000);
    Deferred.doneUnsafe(hold, Effect.void);
    await p.host.time.pass(10);
    assert.equal(geneses(st.brought), 1, "one lock begun");
    assert.deepEqual(out, ["Success", "Success"]);
    assert.equal(p.lock.standing(SUB), "member");
    assert.deepEqual(p.lock.entries(SUB).length, 1);
  } finally {
    p.runner.shutdown();
  }
});

test("a lock begun with nobody asked and one the person asks for at once: the key one of them takes up is never forgotten by the other", async () => {
  const st = heldReads();
  const p = device(cloud(), "p", st.at);
  try {
    const first = p.runner.fork(p.lock.refresh(SUB));
    await p.host.time.pass(10);
    st.answer(0, []);
    const read = await p.runner.run(Fiber.join(first));
    // Begun with nobody asked: its genesis held, then not taken.
    const quiet: { r?: string } = {};
    st.bringing.hold = Deferred.makeUnsafe<void, CoreError>();
    const hold = st.bringing.hold;
    p.runner.fork(Effect.map(Effect.result(p.lock.beginQuietly(SUB, true, read)), (r) => void (quiet.r = r._tag)));
    await p.host.time.pass(10);
    const key = p.lock.keyId();
    assert.notEqual(key, null);
    // The person turns it on meanwhile, with the same key.
    const asked: { r?: string } = {};
    p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void (asked.r = r._tag)));
    await p.host.time.pass(10);
    st.answer(1, []);
    await p.host.time.pass(10);
    // The quiet one's genesis is not taken (the station did not answer).
    Deferred.doneUnsafe(hold, Effect.fail(new CoreError("network", "not reached")));
    await p.host.time.pass(10);
    assert.equal(quiet.r, "Failure");
    // (that genesis may have reached the station: the ask waiting meanwhile begins none on a read from before it)
    assert.equal(asked.r, "Failure");
    assert.equal(p.lock.keyId(), key, "the key the person's ask took up is kept");
    // Asked again: read of them all anew, none kept, begun with that key.
    const again: { r?: string } = {};
    p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void (again.r = r._tag)));
    await p.host.time.pass(10);
    st.answer(2, []);
    await p.host.time.pass(10);
    assert.equal(again.r, "Success");
    assert.equal(p.lock.standing(SUB), "member");
    assert.equal(p.lock.chain(SUB)!.devices.has(key!), true);
  } finally {
    p.runner.shutdown();
  }
});

test("a genesis on its way to the cloud (no station known) holds the person's lock: another begin meanwhile signs none", async () => {
  const c = cloud();
  // (the cloud's take of the first genesis held)
  const posted: Entry[][] = [];
  const held = { d: null as Deferred.Deferred<void> | null };
  const call = (sub: string, method: string, path: string, b: unknown) => {
    if (method !== "POST") return c.call(sub, method, path, b);
    posted.push((b as { entries: Entry[] }).entries);
    const d = held.d;
    held.d = null;
    return d === null ? c.call(sub, method, path, b) : Effect.andThen(Deferred.await(d), c.call(sub, method, path, b));
  };
  const p = device({ ...c, call } as ReturnType<typeof cloud>, "p");
  try {
    const out: string[] = [];
    held.d = Deferred.makeUnsafe<void>();
    const hold = held.d;
    p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void out.push(r._tag)));
    await p.host.time.pass(10);
    assert.equal(posted.length, 1, "the first genesis on its way");
    // (seconds on: a genesis signed now is another one, not the same entry signed again)
    await p.host.time.pass(2_000);
    p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void out.push(r._tag)));
    await p.host.time.pass(10);
    Deferred.doneUnsafe(hold, Effect.void);
    await p.host.time.pass(10);
    assert.equal(geneses(posted), 1, "one lock begun");
    assert.deepEqual(out, ["Success", "Success"]);
    assert.deepEqual(c.kept.entries, p.lock.entries(SUB));
    assert.equal(p.lock.standing(SUB), "member");
  } finally {
    p.runner.shutdown();
  }
});

test("reads that land out of order: what the older heard is not put over the newer's", async () => {
  // Nothing pinned: the newer read keeps none, the older a lock of theirs, landing after.
  {
    const forged = await beganBy("m");
    const st = heldReads();
    const p = device(cloud(), "p", st.at);
    try {
      p.runner.fork(p.lock.refresh(SUB));
      await p.host.time.pass(10);
      p.runner.fork(p.lock.refresh(SUB));
      await p.host.time.pass(10);
      st.answer(1, []);
      await p.host.time.pass(10);
      st.answer(0, [forged]);
      await p.host.time.pass(10);
      assert.equal(p.lock.standing(SUB), "none", "the newer read's word");
    } finally {
      p.runner.shutdown();
    }
  }
});

test("a read that waits on the device while a newer one lands and pins: the older pins nothing over it", async () => {
  // Two locks that put this device on, each vouched for: the older read waits on the device's id, the newer pins its own.
  {
    const st = heldReads();
    const waiting = { d: Deferred.makeUnsafe<void>(), first: true };
    const p = device(cloud(), "p", st.at, {
      device: () => (waiting.first ? ((waiting.first = false), Effect.as(Deferred.await(waiting.d), "p".charCodeAt(0).toString(16).repeat(32))) : Effect.succeed("p".charCodeAt(0).toString(16).repeat(32))),
      vouchers: () => vouchers,
    });
    const pKey = await p.runner.run(p.lock.makeKey());
    const by = async (name: string) => {
      const v = device(cloud(), name);
      try {
        await v.runner.run(v.lock.signGrant(SUB, body(), "why"));
        await v.runner.run(v.lock.addDevice(SUB, { key: pKey, id: p.id, label: "p" }, "why"));
        return { chain: v.lock.entries(SUB), key: v.lock.keyId(SUB)! };
      } finally {
        v.runner.shutdown();
      }
    };
    const older = await by("v");
    const newer = await by("w");
    const vouchers = new Set([older.key, newer.key]);
    try {
      p.runner.fork(p.lock.refresh(SUB));
      await p.host.time.pass(10);
      st.answer(0, [older.chain]);
      await p.host.time.pass(10);
      p.runner.fork(p.lock.refresh(SUB));
      await p.host.time.pass(10);
      st.answer(1, [newer.chain]);
      await p.host.time.pass(10);
      assert.equal(p.lock.root(SUB), entryHash(newer.chain[0]!), "the newer read pinned its lock");
      Deferred.doneUnsafe(waiting.d, Effect.void);
      await p.host.time.pass(10);
      assert.equal(p.lock.root(SUB), entryHash(newer.chain[0]!), "the older one, its wait over, pins nothing over it");
      assert.equal(p.lock.standing(SUB), "member");
    } finally {
      p.runner.shutdown();
    }
  }
});

test("a vault's setup resumed with a genesis no station took yet: published only where every station that may keep a lock of theirs answered keeping none but its own", async () => {
  const c = cloud();
  c.say.down = true;
  const kept = { x: [] as Entry[][], y: [] as Entry[][] };
  const up = { x: true, y: true };
  const brought: Entry[][] = [];
  const at = {
    env: {
      read: () => Effect.sync(() => (!up.x && !up.y ? null : [...(up.x ? kept.x : []), ...(up.y ? kept.y : [])])),
      answered: () => up.x && up.y,
      // (taken by none: the cloud, down, is the only way left, and the setup fails, its WAL kept)
      bring: (_sub: string, chain: Entry[]) => Effect.sync(() => (brought.push(chain), 0)),
    },
  } as unknown as ReturnType<typeof stations>;
  const p = device(c, "p", at);
  p.signs.key = `ed25519:${"ab".repeat(32)}`;
  const opts = { ws: "ws", devices: [], certs: {}, reason: "why" };
  try {
    assert.ok(await failed(p, p.lock.beginBatch(SUB, opts)));
    assert.equal(p.lock.tofuWal(SUB)?.stage, "publishing");
    assert.equal(brought.length, 0, "cloud down blocks genesis before any station sees it");
    // The desktop's lock at X, which goes offline; Y answers keeping none.
    kept.x = [await beganBy("a")];
    up.x = false;
    assert.deepEqual(await failed(p, p.lock.beginBatch(SUB, opts)), UNKNOWN());
    assert.equal(brought.length, 0, "its genesis not published again");
    assert.equal(p.lock.tofuWal(SUB)?.stage, "publishing", "kept, to resume");
    // X back: the lock it keeps is found, and the setup gives way to it.
    up.x = true;
    assert.equal((await failed(p, p.lock.beginBatch(SUB, opts)))?.code, "tofu_already_pinned");
    assert.equal(brought.length, 0);
    assert.equal(p.lock.tofuWal(SUB), null);
  } finally {
    p.runner.shutdown();
  }
});

test("a genesis the stations do not take and the cloud never answers gives up the person's lock by CLOUD_WRITE_MS: reads and asks go on", async () => {
  const c = cloud();
  const st = stations();
  // (the stations take nothing, the cloud's take never answered)
  const at = { env: { ...st.env, bring: () => Effect.succeed(0) } } as unknown as ReturnType<typeof stations>;
  const call = (sub: string, method: string, path: string, b: unknown) => (method === "POST" ? Effect.never : c.call(sub, method, path, b));
  const p = device({ ...c, call } as ReturnType<typeof cloud>, "p", at);
  try {
    const read = await p.runner.run(p.lock.refresh(SUB));
    const quiet: { r?: string } = {};
    p.runner.fork(Effect.map(Effect.result(p.lock.beginQuietly(SUB, true, read)), (r) => void (quiet.r = r._tag)));
    await p.host.time.pass(CLOUD_WRITE_MS + 1_000);
    assert.equal(quiet.r, "Failure", "begun nowhere: it says so");
    assert.equal(p.lock.standing(SUB), "none");
    // Reads are taken again: a lock the stations keep now is heard.
    st.kept.set("x", await beganBy("a"));
    await p.runner.run(p.lock.refresh(SUB));
    assert.equal(p.lock.standing(SUB), "outside");
  } finally {
    p.runner.shutdown();
  }
});

test("with none pinned, a read of one station keeping nothing, begun after a read of them all, does not undo the lock that read found", async () => {
  const lock = await beganBy("a");
  const st = heldReads([]);
  const p = device(cloud(), "p", st.at);
  try {
    p.runner.fork(p.lock.refresh(SUB));
    await p.host.time.pass(10);
    // (a station's link opens: read of it alone, keeping nothing)
    await p.runner.run(p.lock.refresh(SUB, STATION));
    st.answer(0, [lock]);
    await p.host.time.pass(10);
    assert.equal(p.lock.standing(SUB), "outside", "the lock the read of them all found");
  } finally {
    p.runner.shutdown();
  }
});

test("a vault's setup resumed whose genesis is pinned already: given way to as before, never held back by a station asleep", async () => {
  const kept = { x: [] as Entry[][], y: [] as Entry[][] };
  const up = { x: true, y: true };
  const at = {
    env: {
      read: () => Effect.sync(() => (!up.x && !up.y ? null : [...(up.x ? kept.x : []), ...(up.y ? kept.y : [])])),
      answered: () => up.x && up.y,
      bring: (_sub: string, chain: Entry[]) => Effect.sync(() => {
        if (up.x) kept.x = [chain];
        if (up.y) kept.y = [chain];
        return 1;
      }),
    },
  } as unknown as ReturnType<typeof stations>;
  const p = device(cloud(), "p", at);
  p.signs.key = `ed25519:${"ab".repeat(32)}`;
  const opts = { ws: "ws", devices: [], certs: {}, reason: "why" };
  try {
    await p.runner.run(p.lock.beginBatch(SUB, opts));
    assert.equal(p.lock.standing(SUB), "member");
    // (its stage written back as before it was taken: the app stopped between pinning and the stage's write)
    await p.runner.run(p.lock.setTofuWalStage(SUB, "publishing"));
    up.y = false;
    assert.equal((await failed(p, p.lock.beginBatch(SUB, opts)))?.code, "tofu_already_pinned");
    assert.equal(p.lock.tofuWal(SUB), null, "the WAL let go of, nothing left to publish");
  } finally {
    p.runner.shutdown();
  }
});

test("a genesis not known taken (the cloud silent past its wait): another begin waiting meanwhile signs none, and one after a read of them all may", async () => {
  const c = cloud();
  const st = stations();
  const brought: Entry[][] = [];
  const at = { env: { ...st.env, bring: (_sub: string, chain: Entry[]) => Effect.sync(() => (brought.push(chain), 0)) } } as unknown as ReturnType<typeof stations>;
  let cloudPosts = 0;
  const call = (sub: string, method: string, path: string, b: unknown) => (method === "POST" ? Effect.suspend(() => (cloudPosts++, Effect.never)) : c.call(sub, method, path, b));
  const p = device({ ...c, call } as ReturnType<typeof cloud>, "p", at);
  try {
    const out: string[] = [];
    p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void out.push(r._tag === "Failure" ? r.failure.code : "ok")));
    await p.host.time.pass(10);
    p.runner.fork(Effect.map(Effect.result(p.lock.open(SUB, "why")), (r) => void out.push(r._tag === "Failure" ? r.failure.code : "ok")));
    await p.host.time.pass(CLOUD_WRITE_MS + 1_000);
    assert.equal(cloudPosts, 1, "one genesis signed and sent to cloud");
    assert.equal(geneses(brought), 0, "no genesis leaks to stations while cloud is silent");
    assert.equal(out.length, 2, JSON.stringify(out));
    assert.ok(out.includes("personal_unknown"), `the one waiting is told to try again: ${JSON.stringify(out)}`);
    assert.equal(p.lock.standing(SUB), "none");
  } finally {
    p.runner.shutdown();
  }
});

test("a lock of theirs heard while the person is asked to begin one: none begun, and it is not taken for one left behind", async () => {
  const st = stations();
  const p = device(cloud(), "p", st);
  try {
    const f = await beganBy("f");
    // (while the system's prompt is up, a station tells of F)
    p.host.secureAsk = (() => Effect.asVoid(Effect.ignore(p.lock.heardFrom(SUB, [f])))) as never;
    assert.equal((await failed(p, p.lock.open(SUB, "why")))?.code, "personal_begun");
    assert.equal(st.kept.size, 0, "no genesis brought");
    assert.equal(p.lock.standing(SUB), "outside", "F, which it may ask to join");
  } finally {
    p.runner.shutdown();
  }
});

test("each station by its own latest word: one that said the pinned lock keeps the device on it while asleep; once every one says another lock, it was begun anew, read of one of them alone or refused", async () => {
  // (two stations, each read alone or with the other, each answer its word)
  const st = { x: stations(), y: stations() };
  const up = { x: true, y: true };
  const ask = (k: "x" | "y") => (up[k] ? (st[k].say.said = [...st[k].kept.values()]) : null);
  const at = {
    env: {
      read: (_sub: string, only?: string) => Effect.sync(() => {
        const keys = only === undefined ? (["x", "y"] as const) : ([only as "x" | "y"] as const);
        const answers = keys.map(ask).filter((a): a is Entry[][] => a !== null);
        return answers.length === 0 ? null : answers.flat();
      }),
      bring: (sub: string, chain: Entry[]) => Effect.map(Effect.all((["x", "y"] as const).filter((k) => up[k]).map((k) => Effect.orElseSucceed(st[k].env.bring(sub, chain), () => null))), (took) => (took.some((n) => n === 1) ? 1 : null)),
      answered: () => up.x && up.y,
      words: () => ({ required: ["x", "y"], said: new Map((["x", "y"] as const).flatMap((k) => (st[k].say.said === null ? [] : [[k, st[k].say.said] as [string, Entry[][]]]))) }),
    },
  } as unknown as ReturnType<typeof stations>;
  const a = device(cloud(), "a", at);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    // `stillfail lock reset` and a lock begun again elsewhere: both keep G alone; Y asleep, its word still the old lock.
    const g = await beganBy("g");
    for (const k of ["x", "y"] as const) {
      st[k].kept.clear();
      st[k].kept.set(JSON.stringify(g[0]), g);
    }
    up.y = false;
    await a.runner.run(a.lock.refresh(SUB, "x"));
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member", "Y said the pinned lock last");
    // Y awake, read of it alone: every station's word now another lock.
    up.y = true;
    await a.runner.run(a.lock.refresh(SUB, "y"));
    assert.equal(a.lock.standing(SUB), "replaced");
  } finally {
    a.runner.shutdown();
  }
});

test("the cloud's view listing no station of the person's: one station telling only another genesis leaves a pinned device `member`", async () => {
  const st = stations();
  // (the cloud withholding the station list, or a device that has not had it yet)
  st.env.words = (_sub: string) => ({ required: [] as string[], said: new Map(st.say.said === null ? [] : [["st", st.say.said]]) });
  const a = device(cloud(), "a", st);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    assert.equal(a.lock.standing(SUB), "member");
    const g = await beganBy("g");
    st.kept.clear();
    st.kept.set(JSON.stringify(g[0]), g);
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member", "a read of it");
    await a.runner.run(a.lock.heardFrom(SUB, [g]));
    assert.equal(a.lock.standing(SUB), "member", "its refusal");
  } finally {
    a.runner.shutdown();
  }
});

test("one station that answers keeping nothing and another serving a foreign lock do not make a pinned device `replaced`", async () => {
  const stX = stations();
  const stY = stations();
  const a = device(cloud(), "a", both(stX, stY));
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    // X reset and empty; Y (hostile) serves a forged lock alone.
    stX.kept.clear();
    stY.kept.clear();
    const forged = await beganBy("m");
    stY.kept.set(JSON.stringify(forged[0]), forged);
    await a.runner.run(a.lock.refresh(SUB));
    assert.equal(a.lock.standing(SUB), "member");
  } finally {
    a.runner.shutdown();
  }
});

test("a station that said the pinned lock keeps the device on it though it is not listed among those seen lately", async () => {
  const st = stations();
  const words = { said: new Map<string, Entry[][]>() };
  const at = { env: { ...st.env, words: () => ({ required: ["y"], said: words.said }) } } as unknown as ReturnType<typeof stations>;
  const a = device(cloud(), "a", at);
  try {
    await a.runner.run(a.lock.signGrant(SUB, body(), "why"));
    const lockA = a.lock.entries(SUB);
    const g = await beganBy("g");
    // (X, listed long ago but reached, keeps the pinned lock; Y, seen lately, serves G)
    words.said.set("x", [lockA]);
    words.said.set("y", [g]);
    await a.runner.run(a.lock.heardFrom(SUB, [g]));
    assert.equal(a.lock.standing(SUB), "member");
  } finally {
    a.runner.shutdown();
  }
});

test("a lock of theirs seen, none pinned: a begin on a read begins none over it, whoever calls; the person's restart still may", async () => {
  const st = stations();
  const p = device(cloud(), "p", st);
  try {
    const f = await beganBy("f");
    st.kept.set(JSON.stringify(f[0]), f);
    const read = await p.runner.run(p.lock.refresh(SUB));
    assert.equal(p.lock.standing(SUB), "outside");
    assert.equal((await failed(p, p.lock.begin(SUB, "why", read)))?.code, "personal_outside");
    assert.equal(st.kept.size, 1, "no genesis brought");
    await p.runner.run(p.lock.restart(SUB, "why"));
    assert.equal(p.lock.standing(SUB), "member");
  } finally {
    p.runner.shutdown();
  }
});

test("a vault's setup whose genesis no station took and the cloud did not answer: a begin decided on a read from before begins none", async () => {
  const c = cloud();
  c.say.down = true;
  const st = stations();
  const at = { env: { ...st.env, bring: () => Effect.succeed(0) } } as unknown as ReturnType<typeof stations>;
  const p = device(c, "p", at);
  p.signs.key = `ed25519:${"ab".repeat(32)}`;
  try {
    const read = await p.runner.run(p.lock.refresh(SUB));
    assert.ok(await failed(p, p.lock.beginBatch(SUB, { ws: "ws", devices: [], certs: {}, reason: "why" })));
    assert.equal(p.lock.tofuWal(SUB)?.stage, "publishing");
    assert.equal((await failed(p, p.lock.begin(SUB, "why", read)))?.code, "personal_unknown");
  } finally {
    p.runner.shutdown();
  }
});

test("a lock seen that its station no longer keeps: a grant signed reads them all, and begins where none keeps one", async () => {
  const st = stations();
  const p = device(cloud(), "p", st);
  try {
    const f = await beganBy("f");
    st.kept.set(JSON.stringify(f[0]), f);
    await p.runner.run(p.lock.refresh(SUB));
    assert.equal(p.lock.standing(SUB), "outside");
    st.kept.clear();
    await p.runner.run(p.lock.signGrant(SUB, body(), "why"));
    assert.equal(p.lock.standing(SUB), "member");
  } finally {
    p.runner.shutdown();
  }
});

test("a genesis one station refused while it may be on its way to another: a begin decided on a read from before begins none", async () => {
  const st = stations();
  const at = { env: { ...st.env, bring: () => Effect.fail(new CoreError("lock_refused", "at odds with the one kept", 409)) } } as unknown as ReturnType<typeof stations>;
  const p = device(cloud(), "p", at);
  try {
    const read = await p.runner.run(p.lock.refresh(SUB));
    assert.equal((await failed(p, p.lock.open(SUB, "why")))?.code, "lock_refused");
    assert.equal((await failed(p, p.lock.begin(SUB, "why", read)))?.code, "personal_unknown");
  } finally {
    p.runner.shutdown();
  }
});

test("the person's restart, a device outside, goes on whichever lock a station told last while they were asked, and leaves both", async () => {
  const st = stations();
  const p = device(cloud(), "p", st);
  try {
    const l1 = await beganBy("f");
    const l2 = await beganBy("g");
    st.kept.set(JSON.stringify(l1[0]), l1);
    await p.runner.run(p.lock.refresh(SUB));
    assert.equal(p.lock.standing(SUB), "outside");
    // (while the system's prompt is up, another station's refusal tells L2)
    p.host.secureAsk = (() => Effect.asVoid(Effect.ignore(p.lock.heardFrom(SUB, [l2])))) as never;
    await p.runner.run(p.lock.restart(SUB, "why"));
    assert.equal(p.lock.standing(SUB), "member");
    // Neither is taken for one begun elsewhere after, the station's word keeping only L2 too.
    await p.runner.run(p.lock.heardFrom(SUB, [l1, l2]));
    assert.equal(p.lock.standing(SUB), "member");
    st.kept.clear();
    st.kept.set(JSON.stringify(l2[0]), l2);
    await p.runner.run(p.lock.refresh(SUB));
    assert.equal(p.lock.standing(SUB), "member");
  } finally {
    p.runner.shutdown();
  }
});

test("strict CAS cloud: explicit restart sends replace (retrying once via GET when unseen), normal begin maps lock_exists to personal_begun", async () => {
  const existing = await beganBy("old");
  const existingRoot = entryHash(existing[0]!);
  let stored: Entry[] = [...existing];
  const posts: { cas?: boolean; replace?: string; seq: number }[] = [];
  const c = {
    ...cloud(),
    call: (_sub: string, method: string, _path: string, b: unknown) => {
      if (method === "GET") {
        const head = stored.length > 0 ? { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) } : null;
        return Effect.succeed({ head, entries: stored });
      }
      const req = b as { entries: Entry[]; cas?: boolean; replace?: string };
      posts.push({ cas: req.cas, replace: req.replace, seq: req.entries[0]!.seq });
      if (req.entries[0]!.seq === 0 && stored.length > 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
        if (req.replace === entryHash(stored[0]!)) {
          stored = [...req.entries];
          return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
        }
        return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
      }
      stored = [...req.entries];
      return Effect.succeed({ head: { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) }, entries: stored });
    },
  };

  // Normal begin without having read the existing lock gets 409 lock_exists -> mapped to personal_begun (no replace!).
  const a = device(c, "a");
  try {
    assert.equal((await failed(a, a.lock.begin(SUB, "why")))?.code, "personal_begun");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.cas, true);
    assert.equal(posts[0]!.replace, undefined);
    assert.equal(entryHash(stored[0]!), existingRoot, "existing cloud lock untouched");
  } finally {
    a.runner.shutdown();
  }

  // Explicit restart on a fresh device that has NOT seen or pinned the old root:
  // first POST hits 409 lock_exists -> fetches GET /v1/me/personal-lock -> retries once with replace: existingRoot.
  posts.length = 0;
  const z = device(c, "z");
  try {
    await z.runner.run(z.lock.restart(SUB, "why"));
    assert.equal(z.lock.standing(SUB), "member");
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0], { cas: true, replace: undefined, seq: 0 });
    assert.deepEqual(posts[1], { cas: true, replace: existingRoot, seq: 0 });
    assert.notEqual(entryHash(stored[0]!), existingRoot, "cloud lock replaced by explicit restart");
    // (the root it replaced, never seen here, is one it left: a station telling it after never takes this device for
    // one of a lock begun anew elsewhere, `#leave`)
    const left = await z.runner.run(z.host.storageGet(`personal-lock-left-${Buffer.from(SUB).toString("hex")}`));
    assert.deepEqual(JSON.parse(new TextDecoder().decode(left!)), [existingRoot]);
  } finally {
    z.runner.shutdown();
  }
});

test("explicit restart leaves both the root a station told while the person was asked and the one it replaced at the cloud", async () => {
  const atCloud = await beganBy("old");
  const told = await beganBy("tld");
  let stored: Entry[] = [...atCloud];
  const c = {
    ...cloud(),
    call: (_sub: string, method: string, _path: string, b: unknown) => {
      if (method === "GET") return Effect.succeed({ head: { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) }, entries: stored });
      const req = b as { entries: Entry[]; replace?: string };
      if (req.entries[0]!.seq === 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!) && req.replace !== entryHash(stored[0]!)) {
        return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
      }
      stored = [...req.entries];
      return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
    },
  };
  const at = stations();
  const z = device(c, "z", at);
  // (as the key is made, the person asked: a station tells the lock begun by another device meanwhile)
  const set = z.host.secureSet!;
  let toldOnce = false;
  z.host.secureSet = (key: string, value: Uint8Array, opts: { user: boolean }) => {
    if (toldOnce) return set(key, value, opts);
    toldOnce = true;
    at.kept.set(JSON.stringify(told[0]), told);
    return Effect.andThen(Effect.ignore(z.lock.refresh(SUB)), set(key, value, opts));
  };
  try {
    await z.runner.run(z.lock.restart(SUB, "why"));
    assert.equal(z.lock.standing(SUB), "member");
    const left = await z.runner.run(z.host.storageGet(`personal-lock-left-${Buffer.from(SUB).toString("hex")}`));
    assert.deepEqual(new Set(JSON.parse(new TextDecoder().decode(left!))), new Set([entryHash(told[0]!), entryHash(atCloud[0]!)]));
  } finally {
    z.runner.shutdown();
  }
});

test("cloud-first genesis CAS blocks both begin() and beginBatch() on lock_exists, surfaces Cloud's verified chain so B enters outside and can join A or restart", async () => {
  const existing = await beganBy("a");
  const existingRoot = entryHash(existing[0]!);
  let stored: Entry[] = [...existing];
  const st = stations();
  const c = {
    ...cloud(),
    call: (_sub: string, method: string, _path: string, b: unknown) => {
      if (method === "GET") return Effect.succeed({ head: { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) }, entries: stored });
      const req = b as { entries: Entry[]; replace?: string };
      if (req.entries[0]!.seq === 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
        if (req.replace === entryHash(stored[0]!)) {
          stored = [...req.entries];
          return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
        }
        return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
      }
      return Effect.succeed({ head: { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) }, entries: stored });
    },
  };
  // 1. begin() hits Cloud 409 lock_exists while B's station is online and empty -> no competing root leaks to station,
  //    AND B immediately transitions to `outside` showing A's device (ready to join or restart, never stuck in `none`).
  const b = device(c, "b", st);
  b.signs.key = `ed25519:${"ab".repeat(32)}`;
  try {
    assert.equal((await failed(b, b.lock.begin(SUB, "why")))?.code, "personal_begun");
    assert.equal(st.kept.size, 0, "online station MUST NOT receive competing genesis from begin()");
    assert.equal(b.lock.standing(SUB), "outside", "409 lock_exists surfaces Cloud's verified chain so B enters outside");
    assert.deepEqual(b.lock.approvers(SUB).map((d) => d.label), ["a"], "B sees A as approver and can join A");
    // Empty station + stale Cloud lock: user now has an explicit way out via restart() using the surfaced root!
    await b.runner.run(b.lock.restart(SUB, "why"));
    assert.equal(b.lock.standing(SUB), "member");
    assert.notEqual(entryHash(stored[0]!), existingRoot);
  } finally {
    b.runner.shutdown();
  }

  // 2. beginBatch() hitting Cloud 409 lock_exists also leaks nothing to stations, clears WAL, and enters `outside`.
  stored = [...existing];
  st.kept.clear();
  const b2 = device(c, "b", st);
  b2.signs.key = `ed25519:${"ab".repeat(32)}`;
  try {
    assert.equal((await failed(b2, b2.lock.beginBatch(SUB, { ws: "ws", devices: [], certs: {}, reason: "why" })))?.code, "personal_begun");
    assert.equal(b2.lock.tofuWal(SUB), null, "beginBatch() clears WAL on cloud lock_exists");
    assert.equal(st.kept.size, 0, "online station MUST NOT receive competing genesis from beginBatch()");
    assert.equal(b2.lock.standing(SUB), "outside", "beginBatch 409 lock_exists surfaces Cloud lock so device can join");
    assert.deepEqual(b2.lock.approvers(SUB).map((d) => d.label), ["a"]);
  } finally {
    b2.runner.shutdown();
  }
});

test("explicit restart with a known target root refuses instead of silently overwriting a newer root, surfaces the newer root, and succeeds on explicit confirmation", async () => {
  const rootA = await beganBy("a");
  const rootB = await beganBy("b");
  const hashA = entryHash(rootA[0]!);
  const hashB = entryHash(rootB[0]!);
  let stored: Entry[] = [...rootB];
  const posts: { replace?: string }[] = [];
  const c = {
    ...cloud(),
    call: (_sub: string, method: string, _path: string, b: unknown) => {
      if (method === "GET") {
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      }
      const req = b as { entries: Entry[]; replace?: string };
      posts.push({ replace: req.replace });
      if (req.replace === entryHash(stored[0]!)) {
        stored = [...req.entries];
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      }
      return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
    },
  };
  const st = stations();
  st.kept.set(JSON.stringify(rootA[0]), rootA);
  const d = device(c, "d", st);
  try {
    // Device saw rootA (standing = "outside", replaceTarget = hashA), while Cloud has rootB (split-brain or concurrent recovery).
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "outside");
    st.kept.clear();
    assert.equal((await failed(d, d.lock.restart(SUB, "why")))?.code, "personal_begun");
    assert.deepEqual(posts, [{ replace: hashA }], "must attempt replace ONLY for the known rootA");
    assert.equal(entryHash(stored[0]!), hashB, "cloud stays on rootB (not silently overwritten)");
    assert.equal(st.kept.size, 0, "no station received the rejected restart genesis");
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.label), ["b"], "Cloud's rootB is now surfaced to the person");

    // After inspecting rootB, the person explicitly confirms restart again -> sends replace: hashB and unsticks the account!
    await d.runner.run(d.lock.restart(SUB, "why"));
    assert.deepEqual(posts, [{ replace: hashA }, { replace: hashB }]);
    assert.equal(d.lock.standing(SUB), "member");
    assert.notEqual(entryHash(stored[0]!), hashB);
  } finally {
    d.runner.shutdown();
  }
});

test("after Cloud CAS commits genesis, station refusal (lock_refused / person_full) preserves recovery state so retry completes the exact same root", async () => {
  // 1. open(): Cloud commits genesis, station refuses with lock_refused, then station recovers -> retry completes exact same root.
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") return Effect.succeed({ entries: stored });
        const req = b as { entries: Entry[] };
        if (stored.length > 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
          return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
        }
        stored = [...req.entries];
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    let refuse = true;
    const at = {
      env: {
        ...st.env,
        bring: (sub: string, chain: Entry[]) => (refuse ? Effect.fail(new CoreError("lock_refused", "busy", 409)) : st.env.bring(sub, chain)),
      },
    } as unknown as ReturnType<typeof stations>;
    const p = device(c, "p", at);
    try {
      assert.equal((await failed(p, p.lock.open(SUB, "why")))?.code, "lock_refused");
      assert.equal(stored.length, 1, "Cloud committed the genesis");
      const cloudRoot = entryHash(stored[0]!);
      assert.equal(st.kept.size, 0, "station rejected the first delivery");

      // Station recovers and clock advances: retrying open() delivers the EXACT same root (no lock_exists orphan!).
      refuse = false;
      await p.host.time.pass(5_000);
      await p.runner.run(p.lock.open(SUB, "why"));
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(p.lock.root(SUB), cloudRoot, "completed exact same Cloud-committed root");
      assert.equal(st.kept.size, 1, "station now holds the exact same root");
      assert.equal(entryHash([...st.kept.values()][0]![0]!), cloudRoot);
    } finally {
      p.runner.shutdown();
    }
  }

  // 2. beginBatch(): Cloud commits WAL chain, station returns person_full -> WAL stays publishing -> retry completes exact same root.
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") return Effect.succeed({ entries: stored });
        const req = b as { entries: Entry[] };
        if (stored.length > 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
          return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
        }
        stored = [...req.entries];
        return Effect.succeed({ head: { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    let full = true;
    const at = {
      env: {
        ...st.env,
        bringBatch: (_sub: string, chain: Entry[]) => Effect.sync(() => {
          if (full) return { took: [] as string[], asked: 1, refused: new CoreError("person_full", "too many logs", 409) };
          st.kept.set(entryHash(chain[0]!), chain);
          return { took: ["ws/st"], asked: 1, refused: null };
        }),
      },
    } as unknown as ReturnType<typeof stations>;
    const p = device(c, "p", at);
    p.signs.key = `ed25519:${"ab".repeat(32)}`;
    const opts = { ws: "ws", devices: [], certs: {}, reason: "why" };
    try {
      assert.equal((await failed(p, p.lock.beginBatch(SUB, opts)))?.code, "person_full");
      assert.equal(stored.length, 1, "Cloud committed WAL root");
      const cloudRoot = entryHash(stored[0]!);
      assert.equal(p.lock.tofuWal(SUB)?.stage, "publishing", "WAL MUST be retained after Cloud commit on station refusal");

      full = false;
      const done = await p.runner.run(p.lock.beginBatch(SUB, opts));
      assert.equal(done.root, cloudRoot, "WAL retry completes exact same Cloud-committed root");
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(st.kept.size, 1);
    } finally {
      p.runner.shutdown();
    }
  }

  // 3. beginQuietly(): Cloud commits genesis, station returns person_full -> key MUST NOT be wiped or overwritten
  //    (verified with fresh random bytes per call); after station recovers, retry completes the EXACT same root!
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") return Effect.succeed({ entries: stored });
        const req = b as { entries: Entry[] };
        if (stored.length > 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
          return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
        }
        stored = [...req.entries];
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    let full = true;
    const at = {
      env: {
        ...st.env,
        bring: (sub: string, chain: Entry[]) => (full ? Effect.fail(new CoreError("person_full", "too many logs", 409)) : st.env.bring(sub, chain)),
      },
    } as unknown as ReturnType<typeof stations>;
    const p = device(c, "q", at);
    let keyGen = 10;
    p.host.randomBytes = (b: Uint8Array) => void b.fill(++keyGen);
    try {
      const read1 = await p.runner.run(p.lock.refresh(SUB));
      assert.equal((await failed(p, p.lock.beginQuietly(SUB, false, read1)))?.code, "person_full");
      assert.equal(stored.length, 1, "Cloud committed beginQuietly genesis");
      const cloudRoot = entryHash(stored[0]!);
      const committedKey = p.lock.keyId();
      assert.ok(committedKey !== null, "signing key MUST NOT be wiped after Cloud committed genesis");
      assert.equal(st.kept.size, 0);

      // Station recovers: full refresh & retry beginQuietly delivers the EXACT same root without generating a new key.
      full = false;
      await p.host.time.pass(2_000);
      const read2 = await p.runner.run(p.lock.refresh(SUB));
      assert.equal(p.lock.mayBeginQuietly(SUB), true, "mayBeginQuietly stays true for Cloud-committed retry");
      assert.equal(await p.runner.run(p.lock.beginQuietly(SUB, false, read2)), true);
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(p.lock.root(SUB), cloudRoot, "beginQuietly retry completes exact same Cloud-committed root");
      assert.equal(p.lock.keyId(), committedKey, "signing key stayed intact and was never overwritten");
      assert.equal(st.kept.size, 1);
    } finally {
      p.runner.shutdown();
    }
  }
});

test("competing device B keeps Cloud-surfaced approver A across full refresh() (adb.personalJoin) and snapshot target prevents silent overwrite during biometric prompt", async () => {
  // 1. Device A creates lock A on Cloud; Device B's station is empty. B hits 409 -> outside / [A] -> full refresh()
  //    (as adb.personalJoin runs before dialing) MUST keep outside / [A] so pairing dials A!
  const existingA = await beganBy("a");
  const hashA = entryHash(existingA[0]!);
  const existingC = await beganBy("c");
  const hashC = entryHash(existingC[0]!);
  let stored: Entry[] = [...existingA];
  const posts: { replace?: string }[] = [];
  const c = {
    ...cloud(),
    call: (_sub: string, method: string, _path: string, b: unknown) => {
      if (method === "GET") {
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      }
      const req = b as { entries: Entry[]; replace?: string };
      posts.push({ replace: req.replace });
      if (req.entries[0]!.seq === 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
        if (req.replace === entryHash(stored[0]!)) {
          stored = [...req.entries];
          return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
        }
        return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
      }
      stored = [...req.entries];
      return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
    },
  };
  const stB = stations();
  const b = device(c, "b", stB);
  try {
    assert.equal((await failed(b, b.lock.begin(SUB, "why")))?.code, "personal_begun");
    assert.equal(b.lock.standing(SUB), "outside");
    assert.deepEqual(b.lock.approvers(SUB).map((d) => d.label), ["a"]);
    // Exercise the actual `adb.personalJoin` entrypoint (which runs full `refresh()` on all accounts before calling
    // `pair.begin`), and verify that `pair.begin` receives `[SUB]` and `b.lock.approvers(SUB)` STILL lists A to dial!
    const dialled: { subs: string[]; approvers: string[] }[] = [];
    const pB = phone({
      personal: b.lock,
      subOf: () => SUB,
      subs: () => [{ sub: SUB, email: "alice@example.com" }],
      pair: {
        begin: (subs) => Effect.sync(() => {
          dialled.push({ subs: [...subs], approvers: b.lock.approvers(SUB).map((d) => d.id) });
          return null;
        }),
        code: () => Effect.succeed(null),
        cancel: () => {},
        state: () => null,
      },
    });
    try {
      await pB.runner.run(pB.adb.run({ kind: "personalJoin", sub: SUB }));
    } finally {
      pB.runner.shutdown();
    }
    assert.equal(b.lock.standing(SUB), "outside", "adb.personalJoin refresh() with empty station preserves Cloud lock");
    assert.deepEqual(b.lock.approvers(SUB).map((d) => d.label), ["a"], "approvers list keeps A for pairing dial");
    assert.equal(dialled.length, 1);
    assert.deepEqual(dialled[0]!.subs, [SUB]);
    assert.deepEqual(dialled[0]!.approvers, ["a".charCodeAt(0).toString(16).repeat(32)], "pair.begin dials A's device ID");

    // 2. User sees A and starts restart(); during biometric prompt, another device C moves Cloud to C AND C arrives in
    //    `#seen`. First POST MUST carry the snapshotted replace=hashA (NOT hashC), trigger 409, and leave Cloud on C!
    posts.length = 0;
    stored = [...existingC];
    const origGet = b.host.secureGet!;
    b.host.secureGet = (k: string, opts?: unknown) =>
      Effect.andThen(Effect.ignore(b.lock.heardFrom(SUB, [existingC])), origGet(k, opts as never));
    assert.equal((await failed(b, b.lock.restart(SUB, "why")))?.code, "personal_begun");
    assert.deepEqual(posts, [{ replace: hashA }], "must send snapshotted replace=hashA, NOT mutable hashC");
    assert.equal(entryHash(stored[0]!), hashC, "Cloud stays on C without silent overwrite");
    assert.deepEqual(b.lock.approvers(SUB).map((d) => d.label), ["c"], "C is now surfaced for explicit confirmation");
  } finally {
    b.runner.shutdown();
  }
});

test("persist-before-publish genesis survives lost Cloud response, app restart after person_full, and completes #addApproved on beginQuietly retry without prompting", async () => {
  const peerKey = `ed25519:${"aa".repeat(32)}`;
  const peerDevice = { key: peerKey, id: "bb".repeat(32), label: "peer-laptop" };

  // 1. Lost Cloud HTTP 200 response on beginQuietly(): Cloud commits genesis, then network drops before response
  //    reaches client. KEY_ID MUST NOT be wiped or overwritten (fresh randomBytes per call), and retry completes the
  //    exact same root AND runs #addApproved for peerDevice with 0 biometric prompts!
  {
    let stored: Entry[] = [];
    let dropResponse = true;
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") {
          return Effect.succeed({ head: stored[0] ? { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) } : null, entries: stored });
        }
        const req = b as { entries: Entry[] };
        if (req.entries[0]!.seq === 0) {
          if (stored.length > 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
            return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
          }
          if (stored.length === 0) stored = [...req.entries];
          if (dropResponse) {
            dropResponse = false;
            return Effect.fail(new CoreError("network", "response lost after Cloud commit"));
          }
          return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
        }
        stored = [...stored.slice(0, req.entries[0]!.seq), ...req.entries];
        return Effect.succeed({ head: { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    let approvedCalls = 0;
    const p = device(c, "q", st, {
      approved: (_sub, chain) => (approvedCalls++, chain.ever.keys.has(peerKey) ? [] : [peerDevice]),
    });
    let keyGen = 30;
    p.host.randomBytes = (b: Uint8Array) => void b.fill(++keyGen);
    try {
      const read1 = await p.runner.run(p.lock.refresh(SUB));
      assert.equal((await failed(p, p.lock.beginQuietly(SUB, false, read1)))?.code, "network");
      assert.equal(stored.length, 1, "Cloud committed genesis before response dropped");
      const cloudRoot = entryHash(stored[0]!);
      const committedKey = p.lock.keyId();
      assert.ok(committedKey !== null, "KEY_ID preserved despite lost Cloud response");
      assert.equal(st.kept.size, 0);

      await p.host.time.pass(2_000);
      const read2 = await p.runner.run(p.lock.refresh(SUB));
      assert.equal(p.lock.mayBeginQuietly(SUB), true, "mayBeginQuietly allows retry of persisted genesis");
      assert.equal(await p.runner.run(p.lock.beginQuietly(SUB, false, read2)), true);
      assert.equal(p.asks.n, 0, "retry completed quietly with zero biometric prompts");
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(p.lock.root(SUB), cloudRoot, "reused exact Cloud-committed genesis");
      assert.equal(p.lock.keyId(), committedKey, "signing key never overwritten");
      assert.ok(approvedCalls >= 1, "#addApproved ran on beginQuietly retry");
      assert.equal(p.lock.chain(SUB)!.devices.size, 2, "both self and approved workspace peer are on personal lock");
      assert.equal(p.lock.chain(SUB)!.devices.has(peerKey), true);
      assert.equal(st.kept.size, 1);
    } finally {
      p.runner.shutdown();
    }
  }

  // 2. App restart after Cloud commits genesis and station refuses person_full: fresh PersonalLock instance with the
  //    SAME persistent host storage and sealed keys MUST deliver the exact same root on the first open() (NOT outside),
  //    pin it, and populate station! Also verify fallback when genesis storage key is absent: #surfaceCloudLock MUST NOT
  //    mark our own active Cloud root as outside.
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") {
          return Effect.succeed({ head: stored[0] ? { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) } : null, entries: stored });
        }
        const req = b as { entries: Entry[] };
        if (stored.length > 0 && req.entries[0]!.seq === 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
          return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
        }
        stored = [...req.entries];
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    let full = true;
    const at = {
      env: {
        ...st.env,
        bring: (sub: string, chain: Entry[]) => (full ? Effect.fail(new CoreError("person_full", "too many logs", 409)) : st.env.bring(sub, chain)),
      },
    } as unknown as ReturnType<typeof stations>;
    const p1 = device(c, "r", at);
    let keyGen = 60;
    p1.host.randomBytes = (b: Uint8Array) => void b.fill(++keyGen);
    let cloudRoot = "";
    let committedKey = "";
    try {
      assert.equal((await failed(p1, p1.lock.open(SUB, "why")))?.code, "person_full");
      assert.equal(stored.length, 1);
      cloudRoot = entryHash(stored[0]!);
      committedKey = p1.lock.keyId()!;
      assert.ok(committedKey !== null);
      assert.equal(st.kept.size, 0);
    } finally {
      p1.runner.shutdown();
    }

    // Restart with the SAME host (persistent storage + sealed keys) and recovered station after clock advances:
    full = false;
    await p1.host.time.pass(2_000);
    const runner2 = new Runner(p1.host.time.clock);
    const lock2 = new PersonalLock({
      host: p1.host,
      runner: runner2,
      cloud: c.call,
      device: () => Effect.succeed(p1.id),
      label: () => "r",
      changed: () => {},
      signKey: () => null,
      stations: at.env,
    });
    try {
      await runner2.run(lock2.open(SUB, "why"));
      assert.equal(lock2.standing(SUB), "member", "restarted app pins its own Cloud-committed root on first open()");
      assert.equal(lock2.root(SUB), cloudRoot, "restarted app delivers exact same Cloud root");
      assert.equal(lock2.keyId(), committedKey);
      assert.equal(st.kept.size, 1, "station now holds the committed root");
    } finally {
      runner2.shutdown();
    }

    // Fallback check: even if persisted genesis record was absent while KEY_ID stays and Cloud holds our own root,
    // advancing the clock so a freshly signed genesis has a different hash hits 409; #surfaceCloudLock MUST recognize
    // our own active root instead of marking us `outside`, so the next open() delivers the exact Cloud root and pins!
    st.kept.clear();
    await p1.host.time.pass(2_000);
    const runner3 = new Runner(p1.host.time.clock);
    // Clear pinned chain & genesis record from host storage, keeping KEY_ID and sealed KEY.
    for (const k of [...p1.host.storage.keys()]) {
      if (k.startsWith("personal-lock-")) p1.host.storage.delete(k);
    }
    const lock3 = new PersonalLock({
      host: p1.host,
      runner: runner3,
      cloud: c.call,
      device: () => Effect.succeed(p1.id),
      label: () => "r",
      changed: () => {},
      signKey: () => null,
      stations: at.env,
    });
    try {
      const err = await runner3.run(Effect.flip(lock3.open(SUB, "why")));
      assert.equal(err.code, "personal_begun");
      assert.equal(lock3.standing(SUB), "none", "MUST NOT mark own active Cloud root as outside");
      await runner3.run(lock3.open(SUB, "why"));
      assert.equal(lock3.standing(SUB), "member", "subsequent open() delivers own Cloud root to station and pins");
      assert.equal(lock3.root(SUB), cloudRoot);
      assert.equal(st.kept.size, 1);
    } finally {
      runner3.shutdown();
    }
  }

  // 3. beginQuietly() retry after transient station person_full also runs #addApproved with 0 biometric prompts.
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") {
          return Effect.succeed({ head: stored[0] ? { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) } : null, entries: stored });
        }
        const req = b as { entries: Entry[] };
        if (req.entries[0]!.seq === 0) {
          if (stored.length > 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
            return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
          }
          if (stored.length === 0) stored = [...req.entries];
          return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
        }
        stored = [...stored.slice(0, req.entries[0]!.seq), ...req.entries];
        return Effect.succeed({ head: { seq: stored.length - 1, hash: entryHash(stored[stored.length - 1]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    let full = true;
    const at = {
      env: {
        ...st.env,
        bring: (sub: string, chain: Entry[]) => (full ? Effect.fail(new CoreError("person_full", "too many logs", 409)) : st.env.bring(sub, chain)),
      },
    } as unknown as ReturnType<typeof stations>;
    const p = device(c, "s", at, {
      approved: (_sub, chain) => (chain.ever.keys.has(peerKey) ? [] : [peerDevice]),
    });
    let keyGen = 90;
    p.host.randomBytes = (b: Uint8Array) => void b.fill(++keyGen);
    try {
      const read1 = await p.runner.run(p.lock.refresh(SUB));
      assert.equal((await failed(p, p.lock.beginQuietly(SUB, false, read1)))?.code, "person_full");
      full = false;
      await p.host.time.pass(2_000);
      const read2 = await p.runner.run(p.lock.refresh(SUB));
      assert.equal(await p.runner.run(p.lock.beginQuietly(SUB, false, read2)), true);
      assert.equal(p.asks.n, 0, "no biometric prompt on retry");
      assert.equal(p.lock.chain(SUB)!.devices.size, 2, "retry adds approved workspace peer just like first-try path");
      assert.equal(p.lock.chain(SUB)!.devices.has(peerKey), true);
    } finally {
      p.runner.shutdown();
    }
  }
});

test("persist-before-publish durability: genesis write failure blocks Cloud POST, pin write failure preserves pending genesis, and restart() survives app reboot while old root A is still pinned", async () => {
  // 1. Storage write failure on `personal-lock-genesis-*` MUST abort before issuing any Cloud POST!
  {
    let cloudPosts = 0;
    const c = {
      ...cloud(),
      call: (sub: string, method: string, path: string, b: unknown) => {
        if (method === "POST") cloudPosts++;
        return cloud().call(sub, method, path, b);
      },
    };
    const st = stations();
    const p = device(c, "t", st);
    const origSet = p.host.storageSet.bind(p.host);
    p.host.storageSet = (k: string, v: Uint8Array) =>
      k.startsWith("personal-lock-genesis-") ? Effect.fail(new HostError("EIO: genesis")) : origSet(k, v);
    try {
      const err = await failed(p, p.lock.open(SUB, "why"));
      assert.ok(err !== null, "open() fails when pending genesis cannot be persisted");
      assert.equal(cloudPosts, 0, "MUST NOT POST to Cloud when persist-before-publish fails");
      assert.equal(st.kept.size, 0);
    } finally {
      p.runner.shutdown();
    }
  }

  // 2. Storage write failure on `keptAs` (`personal-lock-<hex>`) MUST NOT delete `personal-lock-genesis-*` on disk,
  //    MUST roll back in-memory pin, AND after disk recovers (with station already holding the exact root) BOTH the
  //    same process AND a rebooted client MUST durably write `keptAs`, clear `genesisAs`, become `member`, and sign a
  //    grant with the original key (never stuck `outside`)!
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") return Effect.succeed({ entries: stored });
        const req = b as { entries: Entry[] };
        stored = [...req.entries];
        return Effect.succeed({ entries: stored });
      },
    };
    const st = stations();
    const p = device(c, "u", st);
    const origSet = p.host.storageSet.bind(p.host);
    let failPin = true;
    p.host.storageSet = (k: string, v: Uint8Array) =>
      failPin && /^personal-lock-[0-9a-f]+$/.test(k) ? Effect.fail(new HostError("EIO: pin")) : origSet(k, v);
    try {
      const err = await failed(p, p.lock.open(SUB, "why"));
      assert.ok(err !== null, "open() fails when keptAs write fails");
      const cloudRoot = entryHash(stored[0]!);
      const committedKey = p.lock.keyId()!;
      assert.equal(p.lock.standing(SUB), "none", "failed #pin rolls back in-memory pin");
      assert.equal(st.kept.size, 1, "station already holds the committed root");
      const hasPendingGen = [...p.host.storage.keys()].some((k) => k.startsWith("personal-lock-genesis-"));
      assert.equal(hasPendingGen, true, "pending genesis MUST remain on disk when keptAs write fails");
      const hasKept = [...p.host.storage.keys()].some((k) => /^personal-lock-[0-9a-f]+$/.test(k));
      assert.equal(hasKept, false);

      // Snapshot disk right after crash/EIO (station holds root, disk has genesisAs + KEY_ID, no keptAs) for reboot check.
      const crashSnapshot = new Map([...p.host.storage.entries()].map(([k, v]) => [k, v.slice()]));

      // (a) Same-process retry after disk recovers:
      failPin = false;
      await p.runner.run(p.lock.open(SUB, "why"));
      assert.equal(p.lock.standing(SUB), "member", "same-process retry pins station-confirmed root");
      assert.equal(p.lock.root(SUB), cloudRoot);
      assert.equal([...p.host.storage.keys()].some((k) => /^personal-lock-[0-9a-f]+$/.test(k)), true, "keptAs durably written");
      assert.equal([...p.host.storage.keys()].some((k) => k.startsWith("personal-lock-genesis-")), false, "genesisAs cleared");
      const grant1 = await p.runner.run(p.lock.signGrant(SUB, body(), "why"));
      assert.equal(grant1.sig.key, committedKey, "same-process retry signs grant with original key");

      // (b) Rebooted client starting from the exact crash snapshot (station still holds root):
      p.host.storage.clear();
      for (const [k, v] of crashSnapshot.entries()) p.host.storage.set(k, v.slice());
      const runner2 = new Runner(p.host.time.clock);
      const lock2 = new PersonalLock({
        host: p.host,
        runner: runner2,
        cloud: c.call,
        device: () => Effect.succeed(p.id),
        label: () => "u",
        changed: () => {},
        signKey: () => null,
        stations: st.env,
      });
      try {
        await runner2.run(lock2.open(SUB, "why"));
        assert.equal(lock2.standing(SUB), "member", "rebooted client recovers own station-held root as member (NOT outside)");
        assert.equal(lock2.root(SUB), cloudRoot);
        assert.equal([...p.host.storage.keys()].some((k) => /^personal-lock-[0-9a-f]+$/.test(k)), true, "rebooted keptAs written");
        assert.equal([...p.host.storage.keys()].some((k) => k.startsWith("personal-lock-genesis-")), false, "rebooted genesisAs cleared");
        const grant2 = await runner2.run(lock2.signGrant(SUB, body(), "why"));
        assert.equal(grant2.sig.key, committedKey, "rebooted client signs grant with original key");
      } finally {
        runner2.shutdown();
      }
    } finally {
      failPin = false;
      p.runner.shutdown();
    }
  }

  // 3. Pinned root A -> user runs restart() -> Cloud accepts B, station returns person_full -> app restarts (disk has
  //    keptAs=A AND genesisAs={replace:A, entry:B}) -> after station recovers, restart() reuses B verbatim, delivers B
  //    to station, pins B, and deletes genesisAs!
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") {
          return Effect.succeed({ head: stored[0] ? { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) } : null, entries: stored });
        }
        const req = b as { entries: Entry[]; replace?: string };
        if (stored.length > 0 && req.entries[0]!.seq === 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
          if (req.replace === entryHash(stored[0]!)) {
            stored = [...req.entries];
            return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
          }
          return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
        }
        stored = [...req.entries];
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    let full = false;
    const at = {
      env: {
        ...st.env,
        bring: (sub: string, chain: Entry[]) => (full ? Effect.fail(new CoreError("person_full", "too many logs", 409)) : st.env.bring(sub, chain)),
      },
    } as unknown as ReturnType<typeof stations>;
    const p1 = device(c, "v", at);
    let rootA = "";
    let rootB = "";
    try {
      await p1.runner.run(p1.lock.open(SUB, "why"));
      rootA = p1.lock.root(SUB)!;
      assert.equal(p1.lock.standing(SUB), "member");
      // Advance clock so restart() produces a distinct genesis B; station refuses person_full after Cloud commits B.
      await p1.host.time.pass(2_000);
      full = true;
      assert.equal((await failed(p1, p1.lock.restart(SUB, "why")))?.code, "person_full");
      rootB = entryHash(stored[0]!);
      assert.notEqual(rootB, rootA, "Cloud moved to new root B");
      assert.equal(p1.lock.root(SUB), rootA, "local pin still on A");
    } finally {
      p1.runner.shutdown();
    }

    // Reboot app with same host storage (keptAs=A, genesisAs={replace:A, entry:B}) and recovered station:
    full = false;
    await p1.host.time.pass(2_000);
    const runner2 = new Runner(p1.host.time.clock);
    const lock2 = new PersonalLock({
      host: p1.host,
      runner: runner2,
      cloud: c.call,
      device: () => Effect.succeed(p1.id),
      label: () => "v",
      changed: () => {},
      signKey: () => null,
      stations: at.env,
    });
    try {
      await runner2.run(lock2.refresh(SUB));
      assert.equal(lock2.root(SUB), rootA, "loaded old pinned root A");
      await runner2.run(lock2.restart(SUB, "why"));
      assert.equal(lock2.standing(SUB), "member");
      assert.equal(lock2.root(SUB), rootB, "rebooted restart() completed exact Cloud-committed root B");
      assert.equal([...st.kept.values()].some((ch) => entryHash(ch[0]!) === rootB), true, "station received B");
      const hasPendingGen = [...p1.host.storage.keys()].some((k) => k.startsWith("personal-lock-genesis-"));
      assert.equal(hasPendingGen, false, "pending genesis cleared after B was durably pinned");
    } finally {
      runner2.shutdown();
    }
  }

  // 4. Disk write failure on an already-pinned chain extension (e.g. device removal) MUST NEVER roll back `#pinned`
  //    to an older member list (revoked device stays `outside` and cannot sign grants).
  {
    const c = cloud();
    const st = stations();
    const a = device(c, "a", st);
    const b = device(c, "b", st);
    try {
      await a.runner.run(a.lock.open(SUB, "why"));
      const bKey = await b.runner.run(b.lock.makeKey());
      const whole = await a.runner.run(a.lock.addDevice(SUB, { key: bKey, id: b.id, label: "b" }, "why"));
      await b.runner.run(b.lock.joined(SUB, whole));
      assert.equal(b.lock.standing(SUB), "member");
      // A removes B:
      await a.runner.run(a.lock.removeDevice(SUB, bKey, "why"));
      // B's disk fails when persisting the removal chain:
      const origSet = b.host.storageSet.bind(b.host);
      b.host.storageSet = (k: string, v: Uint8Array) =>
        /^personal-lock-[0-9a-f]+$/.test(k) ? Effect.fail(new HostError("EIO: pin")) : origSet(k, v);
      assert.ok((await failed(b, b.lock.refresh(SUB))) !== null);
      assert.equal(b.lock.standing(SUB), "outside", "disk write failure MUST NOT roll back observed revocation");
      assert.equal((await failed(b, b.lock.signGrant(SUB, body(), "why")))?.code, "personal_outside");
    } finally {
      a.runner.shutdown();
      b.runner.shutdown();
    }
  }

  // 5. Production `personalStations(inner)` adapter with 0 stations configured: Cloud commits genesis, HTTP response
  //    drops -> next open() recovers our own persisted genesis as `member` (NOT `personal_unknown` or `outside`),
  //    clears `genesisAs`, and signs grants with original key!
  {
    const s = await started({ ...base(), "GET /v1/me/personal-lock": { entries: [] } }, 0, undefined, (x) => {
      x.cloud.also = { stations: [] };
    });
    let stored: Entry[] = [];
    let dropResponse = true;
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") return Effect.succeed({ entries: stored });
        const req = b as { entries: Entry[] };
        if (stored.length > 0 && req.entries[0]!.seq === 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
          return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
        }
        if (stored.length === 0) stored = [...req.entries];
        if (dropResponse) {
          dropResponse = false;
          return Effect.fail(new CoreError("network", "response lost after Cloud commit"));
        }
        return Effect.succeed({ entries: stored });
      },
    };
    const sub = s.core.inner.workspaces.owner("ws") ?? SUB;
    const prodStations = personalStations(s.core.inner);
    const p = device(c, "w", { env: prodStations } as unknown as ReturnType<typeof stations>);
    try {
      assert.equal((await failed(p, p.lock.open(sub, "why")))?.code, "network");
      assert.equal(stored.length, 1);
      const cloudRoot = entryHash(stored[0]!);
      const committedKey = p.lock.keyId()!;
      await p.host.time.pass(2_000);
      await p.runner.run(p.lock.open(sub, "why"));
      assert.equal(p.lock.standing(sub), "member", "0-station production adapter recovers own persisted genesis as member");
      assert.equal(p.lock.root(sub), cloudRoot);
      assert.equal([...p.host.storage.keys()].some((k) => k.startsWith("personal-lock-genesis-")), false);
      const grant = await p.runner.run(p.lock.signGrant(sub, body(), "why"));
      assert.equal(grant.sig.key, committedKey);
    } finally {
      p.runner.shutdown();
      s.core.close();
    }
  }

  // 6. Explicit restart() A -> B where Cloud & station accept B but `keptAs` write fails: in-memory pin rolls back
  //    to A (matching disk), keeping pending genesis A->B; after disk recovers + clock advances, same-process restart()
  //    completes B verbatim without creating a third root C on Cloud or station!
  {
    let stored: Entry[] = [];
    const c = {
      ...cloud(),
      call: (_sub: string, method: string, _path: string, b: unknown) => {
        if (method === "GET") {
          return Effect.succeed({ head: stored[0] ? { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) } : null, entries: stored });
        }
        const req = b as { entries: Entry[]; replace?: string };
        if (stored.length > 0 && req.entries[0]!.seq === 0 && entryHash(stored[0]!) !== entryHash(req.entries[0]!)) {
          if (req.replace === entryHash(stored[0]!)) {
            stored = [...req.entries];
            return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
          }
          return Effect.fail(new CoreError("lock_exists", "personal lock already exists", 409));
        }
        stored = [...req.entries];
        return Effect.succeed({ head: { seq: 0, hash: entryHash(stored[0]!), genesis: entryHash(stored[0]!) }, entries: stored });
      },
    };
    const st = stations();
    const p = device(c, "x", st);
    const origSet = p.host.storageSet.bind(p.host);
    let failPin = false;
    p.host.storageSet = (k: string, v: Uint8Array) =>
      failPin && /^personal-lock-[0-9a-f]+$/.test(k) ? Effect.fail(new HostError("EIO: pin")) : origSet(k, v);
    try {
      await p.runner.run(p.lock.open(SUB, "why"));
      const rootA = p.lock.root(SUB)!;
      assert.equal(st.kept.size, 1);

      await p.host.time.pass(2_000);
      failPin = true;
      assert.ok((await failed(p, p.lock.restart(SUB, "why"))) !== null, "restart() fails when keptAs write fails");
      const rootB = entryHash(stored[0]!);
      assert.notEqual(rootB, rootA, "Cloud committed B");
      assert.equal(st.kept.size, 2, "station holds A and B");
      assert.equal(p.lock.root(SUB), rootA, "failed restart #pin rolled back in-memory root to A matching disk");

      // Disk recovers and clock advances: retrying restart() MUST reuse B verbatim (NO third genesis C!).
      failPin = false;
      await p.host.time.pass(2_000);
      await p.runner.run(p.lock.restart(SUB, "why"));
      assert.equal(p.lock.standing(SUB), "member");
      assert.equal(p.lock.root(SUB), rootB, "local pin is B");
      assert.equal(entryHash(stored[0]!), rootB, "Cloud stayed on B (no third genesis C)");
      assert.equal(st.kept.size, 2, "station still has ONLY A and B (no third genesis C)");
      assert.equal([...p.host.storage.keys()].some((k) => k.startsWith("personal-lock-genesis-")), false);
    } finally {
      failPin = false;
      p.runner.shutdown();
    }
  }
});

test("chain.retire Phase 1 client reader (Refs #11352): standing outside, approvers empty, ADB stops lending, unpinned ignores retired, seenBeside transitions to replaced", async () => {
  const mkRetireChain = (sub: string, label: string, at: number, retireAt: number, successor?: string) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hexKey = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    const key = `ed25519:${hexKey}`;
    const signE = (e: Omit<Entry, "sig">): Entry => ({
      ...e,
      sig: { key, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(e as Entry))), privateKey).toString("hex") },
    } as Entry);
    const g0 = signE({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub, device: { key, id: hexKey, label, sign_key: key } } });
    const r1 = signE({ v: 1, ws: `person:${sub}`, seq: 1, prev: entryHash(g0), at: retireAt, kind: "chain.retire", body: { by: "device", ...(successor ? { successor } : {}) } });
    return { privateKey, key, hexKey, g0, r1, root: entryHash(g0) };
  };

  // 1. checkChain exposes retired/retiredBy/successor
  const ext = mkRetireChain(SUB, "ext", 1000, 1050, "bb".repeat(32));
  const folded = checkChain([ext.g0, ext.r1], SUB);
  assert.notEqual(folded, null);
  assert.equal(folded!.retired, true);
  assert.equal(folded!.retiredBy, "device");
  assert.equal(folded!.successor, "bb".repeat(32));

  // 2. Unpinned device ignores retired chain from stations & cloud (standing stays "none", approvers empty, heardNone true)
  {
    const c = cloud();
    c.kept.entries = [ext.g0, ext.r1];
    const st = stations();
    st.kept.set(JSON.stringify(ext.g0), [ext.g0, ext.r1]);
    const fresh = device(c, "fresh", st);
    try {
      const r = await fresh.runner.run(fresh.lock.refresh(SUB));
      assert.equal(fresh.lock.standing(SUB), "none", "unpinned device ignores retired chain");
      assert.deepEqual(fresh.lock.approvers(SUB), []);
      assert.equal(r?.heardNone, true, "retired chain does not block heardNone");
    } finally {
      fresh.runner.shutdown();
    }
  }

  // 2b. Astra P1-4 & P2-2: mixed stale prefix [g] + retired [g, r] across two stations in EITHER return order
  //     must NEVER select [g], and 32 retired tombstones before an active chain must NEVER crowd out the active chain!
  for (const order of ["stale-first", "retired-first"] as const) {
    const c = cloud();
    const list: Entry[][] = order === "stale-first" ? [[ext.g0], [ext.g0, ext.r1]] : [[ext.g0, ext.r1], [ext.g0]];
    const mixed = device(c, "m", undefined, {
      stations: {
        read: () => Effect.succeed(list),
        bring: () => Effect.succeed(null),
        answered: () => true,
      },
    });
    try {
      await mixed.runner.run(mixed.lock.refresh(SUB));
      assert.equal(mixed.lock.standing(SUB), "none", `${order}: stale prefix of retired root must not be selected`);
      assert.deepEqual(mixed.lock.approvers(SUB), []);
    } finally {
      mixed.runner.shutdown();
    }
  }
  // Astra R2 P1-5: a same-root fork where [g, retire(device)] loses to [g, add(D2)] (weight 1 > 0) must NOT hide
  // the root as retired in either arrival order — standing stays "outside", heardNone is false, and both devices show!
  {
    const d2Key = `ed25519:${"22".repeat(32)}`;
    const addD2U: Omit<Entry, "sig"> = {
      v: 1, ws: `person:${SUB}`, seq: 1, prev: ext.root, at: 1051, kind: "device",
      body: { key: d2Key, id: "22".repeat(32), label: "d2", sign_key: d2Key },
    };
    const addD2: Entry = {
      ...addD2U,
      sig: { key: ext.key, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(addD2U as Entry))), ext.privateKey).toString("hex") },
    } as Entry;
    for (const order of ["retire-first", "add-first"] as const) {
      const c = cloud();
      const list: Entry[][] = order === "retire-first" ? [[ext.g0, ext.r1], [ext.g0, addD2]] : [[ext.g0, addD2], [ext.g0, ext.r1]];
      const forked = device(c, "f", undefined, {
        stations: {
          read: () => Effect.succeed(list),
          bring: () => Effect.succeed(null),
          answered: () => true,
        },
      });
      try {
        const res = await forked.runner.run(forked.lock.refresh(SUB));
        assert.equal(res?.heardNone, false, `${order}: winning active branch beats losing device retire`);
        assert.equal(forked.lock.standing(SUB), "outside", `${order}: winning active branch keeps standing outside`);
        assert.equal(forked.lock.approvers(SUB).length, 2, `${order}: both devices on winning branch are approvers`);
      } finally {
        forked.runner.shutdown();
      }
    }
  }
  // Opus R3 P1: genesis recovery retire at depth 3 globally beats stolen D2's higher-level removal at depth 2 in BOTH orders!
  {
    const { PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest } = await import("../../../shared/lock.ts");
    const mkEd = () => {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
      return {
        hex, key: `ed25519:${hex}`,
        sign: (e: Omit<Entry, "sig">): Entry => ({ ...e, sig: { key: `ed25519:${hex}`, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(e as Entry))), privateKey).toString("hex") } } as Entry),
        signTagged: (tag: string, digest: string) => nodeSign(null, Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]), privateKey).toString("hex"),
      };
    };
    const d1 = mkEd(), d2 = mkEd(), d3 = mkEd(), rec = mkEd();
    const gRec = d1.sign({
      v: 1, ws: `person:${SUB}`, seq: 0, prev: null, at: 3000, kind: "genesis",
      body: { sub: SUB, device: { key: d1.key, id: d1.hex, label: "d1", sign_key: d1.key }, recovery_pub: { pub: rec.key, sig: rec.signTagged(PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(SUB, d1.key, rec.key)) } },
    });
    const add2 = d1.sign({ v: 1, ws: `person:${SUB}`, seq: 1, prev: entryHash(gRec), at: 3001, kind: "device", body: { key: d2.key, id: d2.hex, label: "d2", sign_key: d2.key } });
    const add3 = d1.sign({ v: 1, ws: `person:${SUB}`, seq: 2, prev: entryHash(add2), at: 3002, kind: "device", body: { key: d3.key, id: d3.hex, label: "d3", sign_key: d3.key } });
    const stolenRm1 = d2.sign({ v: 1, ws: `person:${SUB}`, seq: 2, prev: entryHash(add2), at: 3003, kind: "device.remove", body: { key: d1.key } });
    const recRet = rec.sign({ v: 1, ws: `person:${SUB}`, seq: 3, prev: entryHash(add3), at: 3004, kind: "chain.retire", body: { by: "recovery" } });
    for (const order of ["stolen-first", "retire-first"] as const) {
      const c = cloud();
      const list: Entry[][] = order === "stolen-first" ? [[gRec, add2, stolenRm1], [gRec, add2, add3, recRet]] : [[gRec, add2, add3, recRet], [gRec, add2, stolenRm1]];
      const cli = device(c, "r", undefined, { stations: { read: () => Effect.succeed(list), bring: () => Effect.succeed(null), answered: () => true } });
      try {
        const res = await cli.runner.run(cli.lock.refresh(SUB));
        assert.equal(res?.heardNone, true, `${order}: higher-level stolen fork overridden by genesis recovery retire`);
        assert.equal(cli.lock.standing(SUB), "none", `${order}: retired root ignored by unpinned client`);
      } finally {
        cli.runner.shutdown();
      }
    }
  }
  {
    const c = cloud();
    const many: Entry[][] = [];
    for (let i = 0; i < 32; i++) {
      const dead = mkRetireChain(SUB, `dead-${i}`, 1000 + i, 1050 + i);
      many.push([dead.g0, dead.r1]);
    }
    const live = mkRetireChain(SUB, "live-active", 2000, 2050);
    many.push([live.g0]);
    const capped = device(c, "c", undefined, {
      stations: {
        read: () => Effect.succeed(many),
        bring: () => Effect.succeed(null),
        answered: () => true,
      },
    });
    try {
      await capped.runner.run(capped.lock.refresh(SUB));
      assert.equal(capped.lock.standing(SUB), "outside", "active candidate past 32 retired tombstones is preserved");
      assert.equal(capped.lock.approvers(SUB).length, 1);
    } finally {
      capped.runner.shutdown();
    }
  }

  // 3. Pinned device learns its chain was retired -> standing becomes "outside", approvers empty, ADB stops lending,
  //    and once stations hold active successor B (while pinned A is retired on all stations), standing becomes "replaced"!
  {
    const c = cloud();
    const st = stations();
    const a = device(c, "a", st);
    const b = device(cloud(), "b");
    const p = phone({ personal: a.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "a@x" }] });
    try {
      const signed = await a.runner.run(a.lock.signGrant(SUB, body({ request: "g-ret", exp: 4_000_000_000 }), "why"));
      p.adb.heard(STATION, { ...grantOf(signed), id: "g-ret", exp: 4_000_000_000 });
      assert.deepEqual(p.adb.wanted(), [STATION], "phone lends while pinned chain is active");

      // Sign a valid chain.retire using device a's sealed personal-signer seed (simulating Phase 2 writer)
      const aEntries = a.lock.entries(SUB);
      const aSeed = (await a.runner.run(a.host.secureGet!("personal-signer", { user: false })))!;
      const aPubHex = (aEntries[0]!.body as { device: { key: string } }).device.key.slice("ed25519:".length);
      const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
      const { createPrivateKey } = await import("node:crypto");
      const aPriv = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, Buffer.from(aSeed)]), format: "der", type: "pkcs8" });
      const retU: Omit<Entry, "sig"> = {
        v: 1, ws: `person:${SUB}`, seq: aEntries.length, prev: entryHash(aEntries[aEntries.length - 1]!),
        at: 2000, kind: "chain.retire", body: { by: "device" },
      };
      const retE: Entry = {
        ...retU,
        sig: { key: `ed25519:${aPubHex}`, alg: "Ed25519", sig: nodeSign(null, Buffer.from(signedBytes(entryHash(retU as Entry))), aPriv).toString("hex") },
      } as Entry;
      const retiredA = [...aEntries, retE];
      st.kept.set(JSON.stringify(aEntries[0]!), retiredA);
      c.kept.entries = retiredA;

      await a.runner.run(a.lock.refresh(SUB));
      assert.equal(a.lock.chain(SUB)?.retired, true, "pinned device learns retirement");
      assert.equal(a.lock.standing(SUB), "outside", "retired pinned chain has standing outside");
      assert.deepEqual(a.lock.approvers(SUB), [], "retired pinned chain has 0 approvers");
      // ADB stops lending immediately once rechecked
      p.adb.heard(STATION, { ...grantOf(signed), id: "g-ret", exp: 4_000_000_000 });
      assert.deepEqual(p.adb.wanted(), [], "ADB stops lending on retired pinned chain");

      // Now an active successor chain B exists on all stations alongside retired A -> #seenBeside sets standing="replaced"!
      await b.runner.run(b.lock.open(SUB, "why"));
      const activeB = b.lock.entries(SUB);
      st.kept.set(JSON.stringify(activeB[0]!), activeB);
      await a.runner.run(a.lock.refresh(SUB));
      assert.equal(a.lock.standing(SUB), "replaced", "retired A + active B on all stations transitions to replaced");
    } finally {
      p.runner.shutdown();
      a.runner.shutdown();
      b.runner.shutdown();
    }
  }
});
