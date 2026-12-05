// A pinned device is `replaced` (personal-lock.ts `#seenBeside`) only where every station that may keep its lock said
// it keeps one of another genesis: never on the word of only some of them, whether the others are of a workspace this
// device does not ask now (`otherWorkspaces` off) or the cloud lists them as not seen lately, or not at all (it is the
// adversary): a station this device heard keeping the pinned lock holds `replaced` back until it says otherwise.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { type Entry as StationEntry } from "../../../shared/lock.ts";
import { key, signed } from "../../../station/test/lock-world-sim.ts";
import { Core } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import { type Entry, entryHash } from "../src/lock.ts";
import { HostWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { call } from "./helpers.ts";
import { personStations } from "../src/views/lock.ts";
import { ME, withoutMesh } from "./lock-rig.ts";
import { base, started } from "./station-fixture.ts";

const SUB = "s1";
const T = Date.UTC(2026, 9, 6, 9, 0, 0) / 1000;
const MINE = 7001;
const seedOf = (n: number) => {
  const s = new Uint8Array(32);
  new DataView(s.buffer).setUint32(28, n);
  return s;
};
/// A lock of SUB's own begun by the device of key `n` (id `id`): its genesis alone.
const lockOf = (n: number, id: string): Entry[] => {
  const k = key(n);
  return [signed({ v: 1, ws: `person:${SUB}`, seq: 0, prev: null, at: T, kind: "genesis", body: { sub: SUB, device: { key: k.id, id, label: "app" } } } as Omit<StationEntry, "sig">, k) as unknown as Entry];
};
/// B: the lock this device is on and pinned; C: one begun elsewhere (as after `stillfail lock reset`).
const B = lockOf(MINE, ME);
/// Where the device keeps the stations heard keeping its lock (personal-lock.ts `keepersAs`).
const KEEPERS = `personal-lock-keepers-${Buffer.from(SUB).toString("hex")}`;
const C = lockOf(6111, key(6112).hex);

/// This device, its lock B pinned and its key in hand, kept on the host as a start finds them.
function pinned(host: FakeHost): void {
  host.appKeys = true;
  host.storage.set(`personal-lock-${Buffer.from(SUB).toString("hex")}`, new TextEncoder().encode(JSON.stringify(B)));
  host.storage.set("personal-signer-id", new TextEncoder().encode(key(MINE).id));
  host.secure.set("personal-signer", { value: seedOf(MINE), user: true });
}

/// The person's stations as each answers a read of their own lock (`keeps`: the chains it keeps; null: it does not
/// answer, asleep), on the core's requests.
function stationsOf(core: Core, keeps: Record<string, Entry[][] | null>): void {
  const inner = core.inner;
  inner.mesh = () => withoutMesh(ME);
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const id = addr.toString().split("/")[1]!;
    if (path === "/lock/person" && id in keeps) {
      const chains = keeps[id];
      if (chains === null) return Effect.fail(new CoreError("station_offline", "not reached"));
      if (method === "GET") return Effect.succeed({ chains: chains!.map((c) => ({ genesis: null, entries: c })) });
      return Effect.succeed({ genesis: null, length: (body as { chain?: Entry[] }).chain?.length ?? 0 });
    }
    return (original as (...x: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
}

const refresh = async (s: { core: Core; host: FakeHost }) => {
  let done = false;
  s.core.inner.runner.fork(Effect.ensuring(Effect.ignore(s.core.inner.adb.personal().refresh(SUB)), Effect.sync(() => void (done = true))));
  await s.host.time.passUntil(20_000, () => done);
  assert.ok(done, "the read ended");
};

test("a station of a workspace this device does not ask now, seen lately, holds `replaced` back: it may keep the pinned lock", async () => {
  // ws's station (st) keeps only C; w2's (st2), seen lately, keeps B, and w2 is not in view with otherWorkspaces off.
  const s = await started(base(), 0, undefined, (x) => {
    const at = Math.floor(x.host.nowMs() / 1000);
    x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: at }] };
    x.cloud.more = [{ id: "w2", name: "Beta", stations: [{ id: "st2", name: "lab", online: true, last_seen: at }] }];
    pinned(x.host);
  });
  const ui = s.core.connect();
  try {
    stationsOf(s.core, { st: [C], st2: [B] });
    call(s.core, ui, 1, "prefs.set", { otherWorkspaces: "off" });
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(500, 10);
    const personal = s.core.inner.adb.personal();
    assert.equal(s.core.inner.workspaces.owner("ws"), SUB);
    await refresh(s);
    assert.equal(personal.standing(SUB), "member", "only the station asked said C: w2's was never asked");
    // w2 in view again: its station says it keeps B.
    call(s.core, ui, 3, "prefs.set", { otherWorkspaces: null });
    await s.host.time.pass(500, 10);
    assert.deepEqual(personStations(s.core.inner, SUB).map(String).sort(), ["w2/st2", "ws/st"], "both asked now");
    await refresh(s);
    assert.equal(personal.standing(SUB), "member", "w2's station keeps B");
    // Both keep only C (reset, and a lock begun again elsewhere): replaced.
    stationsOf(s.core, { st: [C], st2: [C] });
    await refresh(s);
    assert.equal(personal.standing(SUB), "replaced", "every station that may keep it keeps C");
  } finally {
    s.core.close();
  }
});

test("a station heard keeping the pinned lock holds `replaced` back after a restart, the cloud listing it as not seen lately or not at all, until 31 days pass unheard", async () => {
  const at0 = { sec: 0 };
  const s = await started(base(), 0, undefined, (x) => {
    at0.sec = Math.floor(x.host.nowMs() / 1000);
    x.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: at0.sec }, { id: "st2", name: "lab", online: true, last_seen: at0.sec }] };
    pinned(x.host);
  });
  try {
    // This run: st2 says it keeps B (st, C).
    stationsOf(s.core, { st: [C], st2: [B] });
    await s.host.time.pass(500, 10);
    await refresh(s);
    assert.equal(s.core.inner.adb.personal().standing(SUB), "member");
    await s.host.time.pass(100, 10);
    const noted = JSON.parse(new TextDecoder().decode(s.host.storage.get(KEEPERS)!)) as { root: string; at: Record<string, number> };
    assert.deepEqual([noted.root, Object.keys(noted.at)], [entryHash(B[0]!), ["st2"]], "st2 noted as keeping B, kept beside the lock");
  } finally {
    s.core.close();
  }
  for (const listed of ["stale", "none", "expired"] as const) {
    // Started again: st2 asleep, and the cloud lists it as seen long ago (or not at all); st keeps C.
    const host = s.host;
    const at = Math.floor(host.nowMs() / 1000);
    // (expired: st2 last heard keeping B 32 days ago, by this device's clock)
    if (listed === "expired") host.storage.set(KEEPERS, new TextEncoder().encode(JSON.stringify({ root: entryHash(B[0]!), at: { st2: at - 32 * 86400 } })));
    const lab = listed === "stale" ? [{ id: "st2", name: "lab", online: false, last_seen: at - 40 * 86400 }] : [];
    s.cloud.also = { name: "Acme", stations: [{ id: "st", name: "studio", online: true, last_seen: at }, ...lab] };
    const core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
    try {
      await host.time.pass(500, 10);
      stationsOf(core, { st: [C], st2: null });
      await refresh({ core, host });
      if (listed === "expired") assert.equal(core.inner.adb.personal().standing(SUB), "replaced", "st2 unheard for longer than 31 days: every station that may keep it said C");
      else assert.equal(core.inner.adb.personal().standing(SUB), "member", `st2 heard keeping B, ${listed}: not every station that may keep it said C`);
    } finally {
      core.close();
    }
  }
});

test("stations the cloud lists, past as many as are kept, never take the place of one that keeps the pinned lock: `replaced` held back, after a restart too", async () => {
  // 64 stations the cloud lists (f0…f63), each serving B, noted first; then st2 says B too, and is not noted.
  const many = Array.from({ length: 64 }, (_, i) => `f${i}`);
  const listed = (at: number, ids: string[]) => ids.map((id) => ({ id, name: id, online: true, last_seen: at }));
  const s = await started(base(), 0, undefined, (x) => {
    x.cloud.also = { name: "Acme", stations: listed(Math.floor(x.host.nowMs() / 1000), ["st", "st2", ...many]) };
    pinned(x.host);
  });
  try {
    // (st2 asleep at first)
    stationsOf(s.core, { st: [C], st2: null, ...Object.fromEntries(many.map((id) => [id, [B]])) });
    await s.host.time.pass(500, 10);
    await refresh(s);
    stationsOf(s.core, { st: [C], st2: [B], ...Object.fromEntries(many.map((id) => [id, [B]])) });
    await refresh(s);
    assert.equal(s.core.inner.adb.personal().standing(SUB), "member");
    await s.host.time.pass(100, 10);
    const noted = JSON.parse(new TextDecoder().decode(s.host.storage.get(KEEPERS)!)) as { at: Record<string, number>; over?: number };
    assert.equal(Object.keys(noted.at).length, 64, "as many as are kept");
    assert.ok(!("st2" in noted.at) && typeof noted.over === "number", "st2 not noted, and that one was not noted is kept");
  } finally {
    s.core.close();
  }
  // Started again: the cloud withholds st2, and the 64 and st say C.
  const host = s.host;
  s.cloud.also = { name: "Acme", stations: listed(Math.floor(host.nowMs() / 1000), ["st", ...many]) };
  const core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  try {
    await host.time.pass(500, 10);
    stationsOf(core, { st: [C], st2: null, ...Object.fromEntries(many.map((id) => [id, [C]])) });
    await refresh({ core, host });
    assert.equal(core.inner.adb.personal().standing(SUB), "member", "one that keeps it may not be noted: nothing decides it");
  } finally {
    core.close();
  }
});
