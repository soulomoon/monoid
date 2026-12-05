// A person's own lock kept by their stations beside the one a device pinned, of another genesis (src/personal-lock.ts
// `elsewhere`): the device is told of it and nothing else changes (its standing, its grants, whom it asks to approve);
// it joins it only by the code a device on it shows (`joined`'s `by`), which leaves the one pinned in the same step.
// A chain anyone signed (a genesis of their own naming a device) never becomes one this device takes a lock from.
import assert from "node:assert/strict";
import { test } from "node:test";
import { countRules, since, snapshot } from "./rules-counted.ts";
// (still.fail's words over the base's, loaded with this file: scripts/base.ts; they call no rules)
import "../src/i18n.ts";

await countRules();
const { Effect } = await import("effect");
const { CoreError } = await import("../src/error.ts");
const { entryHash } = await import("../src/lock.ts");
const { PersonalLock, grantHolds } = await import("../src/personal-lock.ts");
const { Runner } = await import("../src/runtime.ts");
const { FakeHost } = await import("../src/testing.ts");
const { hex, utf8 } = await import("../src/util.ts");
const { Adb } = await import("../src/adb.ts");
const { Store } = await import("../src/store.ts");
const { personalStub } = await import("./adb-personal-stub.ts");
type Entry = import("../src/lock.ts").Entry;
type CoreErrorT = import("../src/error.ts").CoreError;

const SUB = "s1";
const STATION = "ws/st";
const NOW = 1_800_000_000;

/// A cloud that keeps one chain, as cloud/src/personal-lock.ts does.
function cloud() {
  const kept = { entries: [] as Entry[] };
  return {
    kept,
    call: (_sub: string, method: string, _path: string, body: unknown) =>
      Effect.sync(() => {
        if (method === "GET") return { entries: kept.entries };
        const adding = (body as { entries: Entry[] }).entries;
        kept.entries = adding[0]!.seq === 0 ? adding : [...kept.entries.slice(0, adding[0]!.seq), ...adding];
        return { entries: kept.entries };
      }) as import("effect").Effect.Effect<unknown, CoreErrorT>,
  };
}

/// The person's stations, by name: what each keeps (`kept`, any chains, as a station that took them), all answering.
/// Each read gives every chain anew (as JSON over the wire does), and each station's word is what it said at the last
/// read (`words`, views/lock.ts `personalStations`: every one of them one that may keep the lock). `late`: the answer
/// of an older read landing now, after newer words, given by the read and put in no station's word (views/lock.ts
/// `said` drops it), once.
function stations() {
  const kept = new Map<string, Entry[][]>();
  let said = new Map<string, Entry[][]>();
  const say = { read: 0, late: null as Entry[][] | null, off: new Set<string>() };
  return {
    kept,
    say,
    env: {
      read: (_sub: string, _at?: string) =>
        Effect.sync(() => {
          say.read++;
          if (say.late !== null) {
            const late = say.late;
            say.late = null;
            return late;
          }
          // (one taken off the lists, `off`, is asked no more: its last word stays, as views/lock.ts keeps every address heard)
          const now = new Map([...kept].filter(([name]) => !say.off.has(name)).map(([name, cs]) => [name, cs.map((c) => JSON.parse(JSON.stringify(c)) as Entry[])] as const));
          said = new Map([...said].filter(([name]) => say.off.has(name)).concat([...now]));
          return [...now.values()].flat();
        }),
      answered: () => true,
      words: () => ({ required: [...kept.keys()].filter((n) => !say.off.has(n)), said: said as ReadonlyMap<string, readonly Entry[][]>, listed: [...kept.keys()].filter((n) => !say.off.has(n)) }),
      bring: (_sub: string, _chain: Entry[]) => Effect.succeed(1),
    },
  };
}

/// A device: its host keeps what is sealed apart; `at`, its person's stations (none: the cloud alone).
function device(name: string, at?: ReturnType<typeof stations>, asked?: () => import("../src/views/lock.ts").Asked) {
  const id = name.charCodeAt(0).toString(16).repeat(32);
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b: Uint8Array) => void b.fill(name.charCodeAt(0));
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  const told = { n: 0 };
  const c = cloud();
  const lock = new PersonalLock({ host, runner, cloud: c.call, device: () => Effect.succeed(id), label: () => name, changed: () => void told.n++, ...(at ? { stations: at.env } : {}), ...(asked ? { asked } : {}) });
  return { host, runner, lock, id, told, cloud: c };
}

const body = (over: Record<string, unknown> = {}) => ({ station: STATION, request: "p1", session: "sess", chat: "chat", scope: "hour" as const, exp: 2_000_000_000, ...over });
const grantOf = (signed: unknown) => ({ id: "p1", session: "sess", chat: "chat", scope: "hour", status: "granted", exp: 2_000_000_000, at: 1, signed });
const leftOf = async (d: ReturnType<typeof device>) => {
  const kept = await d.runner.run(Effect.orElseSucceed(d.host.storageGet(`personal-lock-left-${hex(utf8(SUB))}`), () => null));
  return kept === null ? [] : (JSON.parse(new TextDecoder().decode(kept)) as string[]);
};

/// The case: the stations go by lock A (begun by device x, kept by "st1" and "st2"), while device d began lock B (kept
/// by "st2" too) and is on it with device e. What d pinned, and A's chain.
async function twoLocks() {
  const st = stations();
  const d = device("d", st);
  await d.runner.run(d.lock.refresh(SUB));
  await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
  const e = device("e");
  const eKey = await e.runner.run(e.lock.makeKey());
  const b = await d.runner.run(d.lock.addDevice(SUB, { key: eKey, id: e.id, label: "e" }, "why"));
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  st.kept.set("st1", [a]);
  st.kept.set("st2", [a, b]);
  return { st, d, e, x, a, b, rootA: entryHash(a[0]!), rootB: entryHash(b[0]!) };
}

/// Device x of lock A lets d in (the code shown on x typed on d): the chain it brings back, d on it.
async function letIn(w: Awaited<ReturnType<typeof twoLocks>>) {
  const dKey = w.d.lock.keyId(SUB)!;
  const a2 = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: dKey, id: w.d.id, label: "d" }, "why"));
  // (x brings it to the stations, as it does)
  w.st.kept.set("st1", [a2]);
  w.st.kept.set("st2", [a2, w.b]);
  return a2;
}

// A device pinned on its person's lock, started again where both its stations refuse it and tell of a lock begun anew
// elsewhere (their refusals' `person`, views/lock.ts `heardRefused`; the locks' side run, locks-moved: A of alice's old
// log): the refusals come as its links open, before what it keeps is read, and no read of the stations answers it
// after (they refuse it). What they told is taken once it is read (`heardFrom`): `replaced`, never `member` for good.
test("pinned, started again, both stations refusing it and telling of a lock begun anew before its own is read: replaced", async () => {
  const w = await twoLocks();
  const { d, x } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "member");
    // (both stations, as their refusals say: A alone, the chain d is on said by neither)
    const said = new Map<string, Entry[][]>([["st1", [w.a]], ["st2", [w.a]]]);
    const env = {
      read: () => Effect.succeed(null),
      answered: () => true,
      words: () => ({ required: ["st1", "st2"], said: said as ReadonlyMap<string, readonly Entry[][]>, listed: ["st1", "st2"] }),
      bring: () => Effect.succeed(1),
    };
    // (started again on what d's host keeps)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: env as never });
    let told = false;
    d.runner.fork(Effect.ensuring(Effect.ignore(again.heardFrom(SUB, [w.a])), Effect.sync(() => void (told = true))));
    await d.runner.run(again.refresh(SUB));
    await d.host.time.passUntil(1_000, () => told);
    assert.equal(again.root(SUB), w.rootB);
    assert.equal(again.standing(SUB), "replaced");
  } finally {
    d.runner.shutdown();
    x.runner.shutdown();
  }
});

test("a lock of another genesis the stations keep beside the one pinned is told of: the standing, grants and whom it asks to approve stay as they were", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    const approvers = d.lock.approvers(SUB).map((x) => x.id);
    assert.deepEqual(approvers, [w.e.id]);
    const told = d.told.n;
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "member");
    assert.equal(d.lock.root(SUB), w.rootB);
    assert.deepEqual(d.lock.elsewhere(SUB)?.map((c) => entryHash(c[0]!)), [w.rootA]);
    assert.deepEqual(d.lock.elsewhereDevices(SUB).map((x) => x.id), [w.x.id]);
    assert.ok(d.told.n > told, "told, so the vaults' page says so");
    // (who approves: still the devices of the lock pinned, never those of the one told of)
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), approvers);
    const signed = await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
    assert.equal(grantHolds(grantOf(signed), STATION, SUB, d.lock.chain(SUB)!.devices, NOW), 2_000_000_000);
    // A read of the same chains again tells nothing anew.
    const again = d.told.n;
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.told.n, again);
  } finally {
    d.runner.shutdown();
  }
});

test("the same chains read again: the lock told of is not checked nor folded again, no rules called", async () => {
  const w = await twoLocks();
  const { d } = w;
  // (no station's word kept: the read's chains, fresh arrays each read as over the wire, are what is told of; and
  // `#seenBeside`, which checks each station's word on every read, is not what this counts)
  (w.st.env as { words?: unknown }).words = undefined;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    const s = snapshot();
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(since(s).calls, {});
    assert.notEqual(d.lock.elsewhere(SUB), null);
  } finally {
    d.runner.shutdown();
  }
});

test("joining the lock told of, by the code its device shows: pinned, and the lock pinned before left in the same step", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    const a2 = await letIn(w);
    await d.runner.run(d.lock.joined(SUB, a2, new Set([w.x.id])));
    assert.equal(d.lock.root(SUB), w.rootA);
    assert.equal(d.lock.standing(SUB), "member");
    assert.deepEqual(await leftOf(d), [w.rootB]);
    // (read again, B still kept there: no lock told of now, and A stays pinned)
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhere(SUB), null);
    assert.equal(d.lock.root(SUB), w.rootA);
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), [w.x.id]);
  } finally {
    d.runner.shutdown();
  }
});

test("its answer lost on the way back, the lock joined is found among those told of (the cloud keeping none of it), and the one before left", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    await letIn(w);
    assert.equal(d.cloud.kept.entries.length > 0 && entryHash(d.cloud.kept.entries[0]!) === w.rootB, true, "the cloud keeps B alone");
    // (not one this try asked to join: none taken in place of the one this device is on)
    assert.equal(await d.runner.run(d.lock.recoverJoined(SUB, new Set([w.rootA]))), null);
    assert.equal(d.lock.root(SUB), w.rootB);
    const found = await d.runner.run(d.lock.recoverJoined(SUB, new Set([w.rootA]), undefined, new Set([w.x.id])));
    assert.equal(found === null ? null : entryHash(found[0]!), w.rootA);
    assert.equal(d.lock.root(SUB), w.rootA);
    assert.deepEqual(await leftOf(d), [w.rootB]);
  } finally {
    d.runner.shutdown();
  }
});

test("a self-signed genesis naming this device: not pinned by an unasked approval, nor by a join whose code a device not on it showed", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    // (anyone may begin a lock for the person and put this device's key on it, naming a device they please)
    const f = device("f");
    await f.runner.run(f.lock.signGrant(SUB, body(), "why"));
    const forged = await f.runner.run(f.lock.addDevice(SUB, { key: d.lock.keyId(SUB)!, id: d.id, label: "d" }, "why"));
    w.st.kept.set("st3", [forged]);
    await d.runner.run(d.lock.refresh(SUB));
    // Told of, as any other: whom it would dial, never whom a lock is taken from.
    assert.equal(d.lock.elsewhere(SUB)?.length, 2);
    const approvers = d.lock.approvers(SUB).map((x) => x.id);
    // A workspace's approver bringing it unasked: the lock pinned stays, nothing left.
    await d.runner.run(d.lock.joined(SUB, forged));
    assert.equal(d.lock.root(SUB), w.rootB);
    // A join the person began, the code typed shown on x, which is not on it: refused.
    const r = await d.runner.run(Effect.result(d.lock.joined(SUB, forged, new Set([w.x.id]))));
    assert.equal(r._tag === "Failure" ? r.failure.code : "taken", "personal_outside");
    assert.equal(d.lock.root(SUB), w.rootB);
    assert.equal(d.lock.standing(SUB), "member");
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), approvers);
    assert.deepEqual(await leftOf(d), []);
    assert.ok(r._tag === "Failure" && r.failure instanceof CoreError);
  } finally {
    d.runner.shutdown();
  }
});

test("one station saying many geneses of its own does not push out the lock another station keeps", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    // (40 roots, none that holds, each said twice: as many as fit and more)
    const g = w.a[0]!;
    const junk = Array.from({ length: 40 }, (_, i) => [{ ...g, body: { ...(g.body as object), salt: `x${i}` } } as Entry]);
    w.st.kept.set("st0", [...junk, ...junk]);
    w.st.kept.set("st2", [w.b]);
    // (st1 alone keeps A, answering after the one that says the 40)
    const st1 = w.st.kept.get("st1")!;
    w.st.kept.delete("st1");
    w.st.kept.set("st1", st1);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhere(SUB)?.map((c) => entryHash(c[0]!)), [w.rootA]);
  } finally {
    d.runner.shutdown();
  }
});

test("a station behind on the lock told of (from before a device was taken off it): folded by fork choice, the device taken off is not dialled", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    const y = device("y");
    const yKey = await y.runner.run(y.lock.makeKey());
    const withY = await w.x.runner.run(w.x.lock.addDevice(SUB, { key: yKey, id: y.id, label: "y" }, "why"));
    await w.x.runner.run(w.x.lock.removeDevice(SUB, yKey, "why"));
    const without = w.x.lock.pinnedOf(SUB) as Entry[];
    assert.ok(without.length > withY.length);
    w.st.kept.set("st1", [withY]);
    w.st.kept.set("st2", [without, w.b]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhere(SUB)?.map((c) => c.length), [without.length]);
    assert.deepEqual(d.lock.elsewhereDevices(SUB).map((x) => x.id), [w.x.id]);
  } finally {
    d.runner.shutdown();
  }
});

test("asking to be approved on a device on its person's own lock, a lock told of: it asks into that one alone (`personalJoin`); none told any more, it says so and asks nobody", async () => {
  const w = await twoLocks();
  const { d } = w;
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const mesh = { deviceId: () => "phone", link: () => Effect.fail(new CoreError("mesh", "none")) } as never;
  const begun: [string[], string[] | undefined][] = [];
  const adb = new Adb({
    ...personalStub(), host, runner, store, mesh: () => Effect.succeed(mesh), credentials: () => (() => Effect.succeed({} as never)), relays: () => [], lends: () => true,
    personal: d.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "s@x" }],
    pair: { begin: (subs: string[], elsewhere?: readonly { id: string }[]) => Effect.sync(() => (begun.push([subs, elsewhere?.map((x) => x.id)]), null)), code: () => Effect.succeed(null), cancel: () => {}, state: () => null },
  });
  try {
    await runner.run(adb.run({ kind: "personalJoin", sub: SUB }));
    assert.deepEqual(begun, [[[SUB], [w.x.id]]]);
    assert.equal(d.lock.root(SUB), w.rootB, "nothing changed by asking");
    // (none told of any more: it says so and what to do, never asking its own lock's devices to let it in again)
    w.st.kept.set("st1", [w.b]);
    w.st.kept.set("st2", [w.b]);
    const none = await runner.run(Effect.result(adb.run({ kind: "personalJoin", sub: SUB, elsewhere: true })));
    assert.equal(none._tag === "Failure" ? none.failure.code : "begun", "personal_elsewhere_unknown");
    assert.equal(begun.length, 1);
  } finally {
    runner.shutdown();
    d.runner.shutdown();
  }
});

/// An Adb on device `d`'s lock: what `personalJoin` begins, by whom it dials.
function adbOn(d: ReturnType<typeof device>) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const mesh = { deviceId: () => "phone", link: () => Effect.fail(new CoreError("mesh", "none")) } as never;
  const begun: [string[], string[] | undefined][] = [];
  const adb = new Adb({
    ...personalStub(), host, runner, store, mesh: () => Effect.succeed(mesh), credentials: () => (() => Effect.succeed({} as never)), relays: () => [], lends: () => true,
    personal: d.lock, subOf: () => SUB, subs: () => [{ sub: SUB, email: "s@x" }],
    pair: { begin: (subs: string[], elsewhere?: readonly { id: string }[]) => Effect.sync(() => (begun.push([subs, elsewhere?.map((x) => x.id)]), null)), code: () => Effect.succeed(null), cancel: () => {}, state: () => null },
  });
  return { adb, runner, begun };
}

test("the call's own read past its wait (a slow station): the join goes by the latest read, dialling those it told of, never the lock this device is on", async () => {
  const st = stations();
  // (a call's wait that its read never makes: the station is slow)
  const late = (): import("../src/views/lock.ts").Asked => ({ first: (work) => Effect.succeed({ later: work }), wait: () => Effect.succeed(undefined), begin: () => Effect.void });
  const d = device("d", st, late);
  const w = await twoLocks();
  try {
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
    st.kept.set("st1", [w.a]);
    st.kept.set("st2", [w.a, d.lock.pinnedOf(SUB) as Entry[]]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    const reads = st.say.read;
    const a = adbOn(d);
    await a.runner.run(a.adb.run({ kind: "personalJoin", sub: SUB }));
    assert.equal(st.say.read, reads, "its own read made nothing by the wait");
    assert.deepEqual(a.begun, [[[SUB], [w.x.id]]]);
    a.runner.shutdown();
  } finally {
    d.runner.shutdown();
    w.d.runner.shutdown();
  }
});

test("这不是我的: the devices told of are never told again on this device, kept as it starts again; nothing else changes", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    const a = adbOn(d);
    await a.runner.run(a.adb.run({ kind: "personalNotMine", sub: SUB, roots: d.lock.elsewhereRoots(SUB) }));
    a.runner.shutdown();
    assert.equal(d.lock.elsewhere(SUB), null);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhere(SUB), null, "read again: still none told");
    assert.equal(d.lock.root(SUB), w.rootB);
    assert.equal(d.lock.standing(SUB), "member");
    // (kept on the device: a lock made anew on the same host reads it)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: w.st.env });
    await d.runner.run(again.refresh(SUB));
    assert.equal(again.elsewhere(SUB), null);
  } finally {
    d.runner.shutdown();
  }
});

/// A lock of the person's that someone began with a genesis of their own (device `i` of many, each its own keys).
async function forged(i: number): Promise<Entry[]> {
  const f = device(String.fromCharCode(0x80 + i));
  try {
    await f.runner.run(f.lock.signGrant(SUB, body(), "why"));
    return f.lock.pinnedOf(SUB) as Entry[];
  } finally {
    f.runner.shutdown();
  }
}

/// Device d on its own lock B alone, which station "st0" keeps; what its stations keep besides is the test's.
async function onB() {
  const st = stations();
  const d = device("d", st);
  await d.runner.run(d.lock.refresh(SUB));
  await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
  const b = d.lock.pinnedOf(SUB) as Entry[];
  st.kept.set("st0", [b]);
  return { st, d, b };
}

const rejectedTofuOf = async (d: ReturnType<typeof device>) =>
  await d.runner.run(Effect.orElseSucceed(d.host.storageGet(`personal-tofu-rejected-${hex(utf8(SUB))}`), () => null));

test("这不是我的 on 32 self-signed geneses, then 32 more: none dismissed comes back, and no genesis turned down at a vault's setup is let go", async () => {
  const { st, d } = await onB();
  try {
    const all = await Promise.all(Array.from({ length: 64 }, (_, i) => forged(i)));
    // (one turned down at a first vault's setup, kept apart)
    const tofu = entryHash(all[63]![0]!);
    await d.runner.run(d.lock.rejectTofu(SUB, tofu));
    const tofuKept = await rejectedTofuOf(d);
    st.kept.set("st9", all.slice(0, 32));
    await d.runner.run(d.lock.refresh(SUB));
    const first = d.lock.elsewhereRoots(SUB);
    assert.equal(first.length, 32);
    await d.runner.run(d.lock.rejectElsewhere(SUB, first));
    st.kept.set("st9", all.slice(0, 63));
    await d.runner.run(d.lock.refresh(SUB));
    const second = d.lock.elsewhereRoots(SUB);
    assert.equal(second.length, 31, "the 31 new ones (the 64th turned down at setup)");
    assert.ok(second.every((r) => !first.includes(r)));
    await d.runner.run(d.lock.rejectElsewhere(SUB, second));
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhere(SUB), null, "none of the 63 told again");
    assert.deepEqual(await rejectedTofuOf(d), tofuKept, "the one turned down at setup kept as it was");
  } finally {
    d.runner.shutdown();
  }
});

test("这不是我的 turns down only what the card showed: a lock told of since, not on it, is told still; refused off the lock", async () => {
  const { st, d } = await onB();
  try {
    const fake = await forged(1);
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    st.kept.set("st9", [fake]);
    await d.runner.run(d.lock.refresh(SUB));
    const shown = d.lock.elsewhereRoots(SUB);
    assert.deepEqual(shown, [entryHash(fake[0]!)]);
    // (the real one told of after the card was drawn)
    st.kept.set("st1", [a]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, shown));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    // (a root never told is not taken either)
    await d.runner.run(d.lock.rejectElsewhere(SUB, ["ab".repeat(32)]));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    // Off its person's own lock (none pinned): refused.
    const n = device("n", st);
    await n.runner.run(n.lock.refresh(SUB));
    const r = await n.runner.run(Effect.result(n.lock.rejectElsewhere(SUB, [entryHash(a[0]!)])));
    assert.equal(r._tag, "Failure");
    n.runner.shutdown();
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("a station saying a new genesis after one was said not to be theirs: told again, and 开启 offered beside it (`dismissedElsewhere`)", async () => {
  const { st, d } = await onB();
  try {
    st.kept.set("st9", [await forged(1)]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.dismissedElsewhere(SUB), false, "nothing said yet: the notice alone");
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    st.kept.set("st9", [await forged(2)]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhereRoots(SUB).length, 1, "the new one told");
    assert.equal(d.lock.dismissedElsewhere(SUB), true, "and a first vault offered beside it");
  } finally {
    d.runner.shutdown();
  }
});

test("the stations keeping only a lock this device said is not theirs: `replaced` as they say, but none of its devices asked to approve", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    const mine = d.lock.approvers(SUB).map((x) => x.id);
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    // (every station now keeps A alone)
    w.st.kept.set("st2", [w.a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "replaced", "what the stations say is kept as evidence");
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), mine, "whom it dials: the lock pinned's devices, never the dismissed one's");
  } finally {
    d.runner.shutdown();
  }
});

test("撤销 of 这不是我的: exactly the roots that press added are told again, one dismissed before stays dismissed, and 发送批准请求 dials them", async () => {
  const { st, d } = await onB();
  try {
    const before = await forged(1);
    st.kept.set("st9", [before]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    // (a second press, of what is told after: the one to undo)
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    st.kept.set("st1", [a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    assert.equal(d.lock.elsewhere(SUB), null);
    const batch = d.lock.elsewhereUndoable(SUB);
    assert.notEqual(batch, null);
    await d.runner.run(d.lock.undoElsewhere(SUB, batch!));
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)], "A told again; the one dismissed before not");
    assert.equal(d.lock.elsewhereUndoable(SUB), null, "nothing more to undo");
    const j = adbOn(d);
    await j.runner.run(j.adb.run({ kind: "personalJoin", sub: SUB, elsewhere: true }));
    assert.deepEqual(j.begun, [[[SUB], [x.id]]], "its request dials A's devices again");
    j.runner.shutdown();
    // (through the call too, and kept on the device: a lock made anew reads the list without A)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: st.env });
    await d.runner.run(again.refresh(SUB));
    assert.deepEqual(again.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("the card's request with this device no longer on its own lock as the press reads it: it ends, saying to look again, and nothing is dialled", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    assert.notEqual(d.lock.elsewhere(SUB), null);
    // (every station keeping A alone by the press: the read on it finds this device `replaced`)
    w.st.kept.set("st2", [w.a]);
    const j = adbOn(d);
    const r = await j.runner.run(Effect.result(j.adb.run({ kind: "personalJoin", sub: SUB, elsewhere: true })));
    assert.equal(d.lock.standing(SUB), "replaced");
    assert.equal(r._tag === "Failure" ? r.failure.code : "begun", "personal_elsewhere_changed");
    assert.deepEqual(j.begun, [], "no hello at all, ordinary or not");
    j.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

const notMineOf = async (d: ReturnType<typeof device>) => {
  const kept = await d.runner.run(Effect.orElseSucceed(d.host.storageGet(`personal-elsewhere-not-mine-${hex(utf8(SUB))}`), () => null));
  return kept === null ? null : (JSON.parse(new TextDecoder().decode(kept)) as { roots: string[]; last: { n: number; added: string[]; evicted: string[] } | null });
};

test("dismissed by mistake, then every station keeping that lock alone (`replaced`): 撤销 still offered and works", async () => {
  const w = await twoLocks();
  const { d } = w;
  try {
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    w.st.kept.set("st2", [w.a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.standing(SUB), "replaced");
    const batch = d.lock.elsewhereUndoable(SUB);
    assert.notEqual(batch, null, "the way back offered on that page too");
    await d.runner.run(d.lock.undoElsewhere(SUB, batch!));
    assert.equal(d.lock.dismissedElsewhere(SUB), false);
    // (A no longer dismissed: the devices that may let this one in are A's again)
    assert.deepEqual(d.lock.approvers(SUB).map((x) => x.id), [w.x.id]);
  } finally {
    d.runner.shutdown();
  }
});

test("an old 撤销 card after a newer press undoes nothing: refused, both presses stay; each press is kept with the list in one record, across a restart", async () => {
  const { st, d } = await onB();
  try {
    const f1 = await forged(1), f2 = await forged(2);
    st.kept.set("st9", [f1]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const first = d.lock.elsewhereUndoable(SUB)!;
    st.kept.set("st9", [f1, f2]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const second = d.lock.elsewhereUndoable(SUB)!;
    assert.notEqual(first, second);
    const kept = await notMineOf(d);
    assert.deepEqual([kept?.roots, kept?.last?.n, kept?.last?.added], [[entryHash(f1[0]!), entryHash(f2[0]!)], second, [entryHash(f2[0]!)]], "the list and the press, one record");
    // (the first press's card, still shown somewhere: refused)
    const r = await d.runner.run(Effect.result(d.lock.undoElsewhere(SUB, first)));
    assert.equal(r._tag === "Failure" ? r.failure.code : "undone", "personal_elsewhere_changed");
    assert.equal(d.lock.elsewhere(SUB), null, "neither told again");
    // (after a restart the newer press is what 撤销 undoes)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: st.env });
    await d.runner.run(again.refresh(SUB));
    assert.equal(again.elsewhereUndoable(SUB), second);
    await d.runner.run(again.undoElsewhere(SUB, second));
    await d.runner.run(again.refresh(SUB));
    assert.deepEqual(again.elsewhereRoots(SUB), [entryHash(f2[0]!)], "the second press's root told again, the first's not");
  } finally {
    d.runner.shutdown();
  }
});

test("a press at the list's cap, undone at once: what it let go is put back, the list as it was", async () => {
  const st = stations();
  const d = device("d", st);
  try {
    // (1024 dismissed before, kept on the device)
    const full = Array.from({ length: 1024 }, (_, i) => i.toString(16).padStart(64, "0"));
    await d.runner.run(d.host.storageSet(`personal-elsewhere-not-mine-${hex(utf8(SUB))}`, utf8(JSON.stringify({ roots: full, last: null }))));
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.signGrant(SUB, body(), "why"));
    st.kept.set("st0", [d.lock.pinnedOf(SUB) as Entry[]]);
    st.kept.set("st9", [await forged(1)]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    assert.deepEqual((await notMineOf(d))?.last?.evicted, [full[0]]);
    await d.runner.run(d.lock.undoElsewhere(SUB, d.lock.elsewhereUndoable(SUB)!));
    assert.deepEqual(new Set((await notMineOf(d))?.roots), new Set(full), "as before the press");
  } finally {
    d.runner.shutdown();
  }
});

test("press, undo, press again: the old card's 撤销 never matches the new press (numbers are never given twice), and B stays dismissed", async () => {
  const { st, d } = await onB();
  try {
    const fa = await forged(1), fb = await forged(2);
    st.kept.set("st9", [fa]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const first = d.lock.elsewhereUndoable(SUB)!;
    await d.runner.run(d.lock.undoElsewhere(SUB, first));
    st.kept.set("st9", [fb]);
    await d.runner.run(d.lock.refresh(SUB));
    await d.runner.run(d.lock.rejectElsewhere(SUB, d.lock.elsewhereRoots(SUB)));
    const second = d.lock.elsewhereUndoable(SUB)!;
    assert.notEqual(second, first);
    // (the first card's undo, late or stale)
    const r = await d.runner.run(Effect.result(d.lock.undoElsewhere(SUB, first)));
    assert.equal(r._tag === "Failure" ? r.failure.code : "undone", "personal_elsewhere_changed");
    assert.equal(d.lock.elsewhere(SUB), null, "B stays dismissed");
    // (nor across a restart: the number kept with the list)
    const again = new PersonalLock({ host: d.host, runner: d.runner, cloud: d.cloud.call, device: () => Effect.succeed(d.id), label: () => "d", changed: () => {}, stations: st.env });
    await d.runner.run(again.refresh(SUB));
    await d.runner.run(again.undoElsewhere(SUB, second));
    st.kept.set("st9", [fa]);
    await d.runner.run(again.refresh(SUB));
    await d.runner.run(again.rejectElsewhere(SUB, again.elsewhereRoots(SUB)));
    assert.ok(again.elsewhereUndoable(SUB)! > second, "a third press numbered past both");
  } finally {
    d.runner.shutdown();
  }
});

test("an older full read landing after a newer word: what the card tells of goes by each station's latest word, never the late answer", async () => {
  const { st, d } = await onB();
  try {
    const fake = await forged(1);
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    // (a full read begun when st9 still kept the forged one, its answer late)
    const late = [...st.kept.values()].flat().concat([fake]);
    st.kept.set("st1", [a]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)]);
    st.say.late = late.map((c) => JSON.parse(JSON.stringify(c)) as Entry[]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [entryHash(a[0]!)], "the forged one in the late answer is not told");
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("a station telling A in one workspace and C in another: both told, that station counted once for each", async () => {
  const { st, d } = await onB();
  try {
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    const c = await forged(3);
    // (its word: all its addresses' together, views/lock.ts `personalStations` `words`)
    st.kept.set("st1", [a, c]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.deepEqual(new Set(d.lock.elsewhereRoots(SUB)), new Set([entryHash(a[0]!), entryHash(c[0]!)]));
    assert.ok(d.lock.elsewhereDevices(SUB).some((dev) => dev.id === x.id), "A's devices among whom it dials");
    x.runner.shutdown();
  } finally {
    d.runner.shutdown();
  }
});

test("a station taken off the lists: its last word kept, but the lock only it told of is no longer on the card", async () => {
  const { st, d } = await onB();
  try {
    st.kept.set("st9", [await forged(1)]);
    await d.runner.run(d.lock.refresh(SUB));
    assert.equal(d.lock.elsewhereRoots(SUB).length, 1);
    st.say.off.add("st9");
    await d.runner.run(d.lock.refresh(SUB));
    assert.ok(st.env.words().said.has("st9"), "its word still kept");
    assert.deepEqual(d.lock.elsewhereRoots(SUB), [], "nothing told of it");
  } finally {
    d.runner.shutdown();
  }
});

/// Device n, nothing pinned, its stations keeping lock A (device x alone) and lock B (devices y and z), B kept before
/// A as on the station of issue #9639 (read order picks A by itself).
async function newDeviceBeside() {
  const st = stations();
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  const y = device("y");
  await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
  const z = device("z");
  const zKey = await z.runner.run(z.lock.makeKey());
  const b = await y.runner.run(y.lock.addDevice(SUB, { key: zKey, id: z.id, label: "z" }, "why"));
  st.kept.set("st1", [b, a]);
  const n = device("n", st);
  await n.runner.run(n.lock.makeKey());
  return { st, n, x, y, z, a, b, done: () => [x, y, z, n].forEach((d) => d.runner.shutdown()) };
}

test("nothing pinned, the stations keeping two geneses: none picked by read order; the devices of both asked, said to be unverified", async () => {
  const w = await newDeviceBeside();
  try {
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.standing(SUB), "outside");
    assert.equal(w.n.lock.root(SUB), null);
    assert.deepEqual(new Set(w.n.lock.approvers(SUB).map((d) => d.id)), new Set([w.x.id, w.y.id, w.z.id]));
    assert.equal(w.n.lock.approversUnverified(SUB), true);
    // (one genesis alone: its devices, as before, nothing said unverified)
    w.st.kept.set("st1", [w.b]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.deepEqual(new Set(w.n.lock.approvers(SUB).map((d) => d.id)), new Set([w.y.id, w.z.id]));
    assert.equal(w.n.lock.approversUnverified(SUB), false);
  } finally {
    w.done();
  }
});

test("nothing pinned, several geneses: the one whose device's code was typed is pinned, only with that device on it; a self-signed one is not", async () => {
  const w = await newDeviceBeside();
  try {
    const f = device("f");
    await f.runner.run(f.lock.signGrant(SUB, body(), "why"));
    const nKey = w.n.lock.keyId(SUB)!;
    const forged = await f.runner.run(f.lock.addDevice(SUB, { key: nKey, id: w.n.id, label: "n" }, "why"));
    w.st.kept.set("st9", [forged]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), null, "no read pins any of them");
    // (the code shown on y typed: y brings B with n on it; a forged chain y is not on is refused)
    const bad = await w.n.runner.run(Effect.result(w.n.lock.joined(SUB, forged, new Set([w.y.id]))));
    assert.equal(bad._tag === "Failure" ? bad.failure.code : "taken", "personal_outside");
    const b2 = await w.y.runner.run(w.y.lock.addDevice(SUB, { key: nKey, id: w.n.id, label: "n" }, "why"));
    await w.n.runner.run(w.n.lock.joined(SUB, b2, new Set([w.y.id])));
    assert.equal(w.n.lock.root(SUB), entryHash(w.b[0]!));
    assert.equal(w.n.lock.standing(SUB), "member");
    f.runner.shutdown();
  } finally {
    w.done();
  }
});

// The phone (y, on B) approved n, its answer lost on the way back (views/pair.ts `signedAnyway`): B with n on it is
// found among every genesis this read heard, though neither pinned, nor the chain read order goes by, nor the cloud's.
test("nothing pinned, several geneses, the approval's answer lost: the lock of the device whose code was typed is found in what this read heard", async () => {
  const w = await newDeviceBeside();
  try {
    const nKey = w.n.lock.keyId(SUB)!;
    const b2 = await w.y.runner.run(w.y.lock.addDevice(SUB, { key: nKey, id: w.n.id, label: "n" }, "why"));
    // (A read after B: what read order alone would go by)
    w.st.kept.set("st1", [b2, w.a]);
    await w.n.runner.run(w.n.lock.refresh(SUB));
    assert.equal(w.n.lock.root(SUB), null);
    assert.equal(w.n.cloud.kept.entries.length, 0, "the cloud keeps none of it");
    const rootB = entryHash(w.b[0]!);
    // (a root no device whose code was typed said, or a device not on it: nothing)
    assert.equal(await w.n.runner.run(w.n.lock.recoverJoined(SUB, new Set([entryHash(w.a[0]!)]), undefined, new Set([w.y.id]))), null);
    assert.equal(await w.n.runner.run(w.n.lock.recoverJoined(SUB, new Set([rootB]), undefined, new Set([w.x.id]))), null);
    const found = await w.n.runner.run(w.n.lock.recoverJoined(SUB, new Set([rootB]), undefined, new Set([w.y.id])));
    assert.equal(found === null ? null : entryHash(found[0]!), rootB);
    assert.equal(w.n.lock.root(SUB), rootB);
    assert.equal(w.n.lock.standing(SUB), "member");
  } finally {
    w.done();
  }
});

// The same refusal, the stations saying only chains that do not hold by their signatures (or one alone that does):
// what holds is what this device goes by, at once; where nothing they say holds, the cloud's copy, if it holds.
for (const said of ["broken", "one"] as const) {
  test(`a genesis refused by the cloud's copy, the stations saying ${said === "broken" ? "only a chain that does not hold: the cloud's copy, verified, gives whom to ask" : "one lock that holds: its devices asked at once"}`, async () => {
    const st = stations();
    const x = device("x");
    await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
    const a = x.lock.pinnedOf(SUB) as Entry[];
    const y = device("y");
    await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
    const b = y.lock.pinnedOf(SUB) as Entry[];
    const broken = [{ ...b[0]!, sig: { ...b[0]!.sig!, sig: "00".repeat(64) } }] as Entry[];
    const host = new FakeHost();
    host.appKeys = true;
    host.randomBytes = (u: Uint8Array) => void u.fill(0x6e);
    const sealed = new Map<string, Uint8Array>();
    host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
    host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
    host.secureAsk = () => Effect.void;
    const runner = new Runner(host.time.clock);
    const cloudCall = (_s: string, method: string, _p: string, sent: unknown) =>
      Effect.suspend(() => {
        if (method === "GET") return Effect.succeed({ entries: a });
        if ((sent as { cas?: boolean })?.cas === true) {
          st.kept.set("st1", said === "broken" ? [broken] : [b]);
          return Effect.andThen(st.env.read(SUB), Effect.fail(new CoreError("lock_exists", "a lock exists", 409)));
        }
        return Effect.succeed({});
      }) as import("effect").Effect.Effect<unknown, CoreErrorT>;
    const n = new PersonalLock({ host, runner, cloud: cloudCall, device: () => Effect.succeed("6e".repeat(32)), label: () => "n", changed: () => {}, stations: st.env });
    try {
      await runner.run(n.refresh(SUB));
      const r = await runner.run(Effect.result(n.open(SUB, "why")));
      assert.equal(r._tag, "Failure");
      assert.deepEqual(n.approvers(SUB).map((d) => d.id), [said === "broken" ? x.id : y.id]);
      assert.equal(n.approversUnverified(SUB), false);
      assert.equal(n.standing(SUB), "outside", "outside the lock that holds: the page offers to ask, or 我的其它设备都不在了");
    } finally {
      runner.shutdown();
      x.runner.shutdown();
      y.runner.shutdown();
    }
  });
}

// The same refusal with nothing anywhere that holds (a station's and the cloud's chain both broken), or the cloud then
// saying none: the refusal says so with the step, and this device stands `outside` with nobody to ask, so the page
// offers to ask, then 我的其它设备都不在了 (`restart`), which replaces the cloud's genesis: never 开启 into the same
// refusal again.
for (const cloudSays of ["broken", "none"] as const) {
  test(`a genesis refused with nothing that holds (the cloud saying ${cloudSays === "broken" ? "a broken chain" : "none"}): outside with nobody to ask, and 我的其它设备都不在了 begins theirs anew`, async () => {
    const st = stations();
    const y = device("y");
    await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
    const b = y.lock.pinnedOf(SUB) as Entry[];
    const broken = [{ ...b[0]!, sig: { ...b[0]!.sig!, sig: "00".repeat(64) } }] as Entry[];
    const host = new FakeHost();
    host.appKeys = true;
    host.randomBytes = (u: Uint8Array) => void u.fill(0x6e);
    const sealed = new Map<string, Uint8Array>();
    host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
    host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
    host.secureAsk = () => Effect.void;
    const runner = new Runner(host.time.clock);
    let gets = 0;
    const cloudCall = (_s: string, method: string, _p: string, sent: unknown) =>
      Effect.suspend(() => {
        if (method === "GET") return Effect.succeed({ entries: cloudSays === "none" && gets++ === 0 ? [] : broken });
        const said = sent as { cas?: boolean; replace?: string; entries: Entry[] };
        if (said.cas === true && said.replace !== entryHash(broken[0]!)) {
          st.kept.set("st1", [broken]);
          return Effect.andThen(st.env.read(SUB), Effect.fail(new CoreError("lock_exists", "a lock exists", 409)));
        }
        return Effect.succeed({ entries: said.entries });
      }) as import("effect").Effect.Effect<unknown, CoreErrorT>;
    const n = new PersonalLock({ host, runner, cloud: cloudCall, device: () => Effect.succeed("6e".repeat(32)), label: () => "n", changed: () => {}, stations: st.env });
    try {
      await runner.run(n.refresh(SUB));
      assert.equal(n.standing(SUB), "none");
      const r = await runner.run(Effect.result(n.open(SUB, "why")));
      assert.equal(r._tag === "Failure" ? r.failure.code : "opened", "personal_unheld");
      assert.equal(n.standing(SUB), "outside", "outside: the page offers to ask, then to begin anew");
      assert.deepEqual(n.approvers(SUB), []);
      await runner.run(n.restart(SUB, "why"));
      assert.equal(n.standing(SUB), "member");
      assert.notEqual(n.root(SUB), null);
    } finally {
      runner.shutdown();
      y.runner.shutdown();
    }
  });
}

test("a genesis refused by the cloud's copy while the stations keep chains: the cloud's chain is not what this device goes by", async () => {
  const st = stations();
  const x = device("x");
  await x.runner.run(x.lock.signGrant(SUB, body(), "why"));
  const a = x.lock.pinnedOf(SUB) as Entry[];
  const y = device("y");
  await y.runner.run(y.lock.signGrant(SUB, body(), "why"));
  const b = y.lock.pinnedOf(SUB) as Entry[];
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (u: Uint8Array) => void u.fill(0x6e);
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  // (the cloud keeping A: it refuses the genesis; meanwhile the stations came to say A and B)
  const cloudCall = (_s: string, method: string, _p: string, sent: unknown) =>
    Effect.suspend(() => {
      if (method === "GET") return Effect.succeed({ entries: a });
      if ((sent as { cas?: boolean })?.cas === true) {
        st.kept.set("st1", [b, a]);
        return Effect.andThen(st.env.read(SUB), Effect.fail(new CoreError("lock_exists", "a lock exists", 409)));
      }
      return Effect.succeed({});
    }) as import("effect").Effect.Effect<unknown, CoreErrorT>;
  const n = new PersonalLock({ host, runner, cloud: cloudCall, device: () => Effect.succeed("6e".repeat(32)), label: () => "n", changed: () => {}, stations: st.env });
  try {
    await runner.run(n.refresh(SUB));
    assert.equal(n.heardNone(SUB), true);
    const r = await runner.run(Effect.result(n.open(SUB, "why")));
    assert.equal(r._tag, "Failure");
    // (the stations' word, verified, put in place at once: both geneses asked, said unverified, with no read more)
    assert.deepEqual(new Set(n.approvers(SUB).map((d) => d.id)), new Set([x.id, y.id]));
    assert.equal(n.approversUnverified(SUB), true);
    assert.equal(n.root(SUB), null);
  } finally {
    runner.shutdown();
    x.runner.shutdown();
    y.runner.shutdown();
  }
});
