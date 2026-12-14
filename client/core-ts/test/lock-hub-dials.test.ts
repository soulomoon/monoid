// What a device dials its stations for, of the locks, where its workspace is given a Hub (the Hub carrying its stations'
// requests and streams, `/lock*` going over the mesh alone): the Hub and the cloud only hint; a station is read of a lock
// only for work of this device's not sent out, a hint at odds with what is held, or a decision the person is at (a page
// of the lock or the vaults shown, a press, a pairing, a phone grant). A stream opening, going on again or the Hub
// coming back is never one (views/lock.ts `backgroundRead`, `hubCarried`, `personToldRead`, `offSettled`; adb.ts
// `readGrants`; personal-lock.ts `#checkCloudHint`, `lockKnown`; views/vault.ts `preRegBox`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect, Queue } from "effect";
import { decodeHubStream, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO, HUB_RESET } from "../../../shared/hub-stream-frame.ts";
import { Core } from "../src/core.ts";
import { type Entry, Signer, entryHash, next as nextEntry } from "../src/lock.ts";
import { checkChain } from "../src/personal-lock.ts";
import type { HttpRequest, WsFrame } from "../src/host.ts";
import { device as prefsDevice } from "../src/prefs.ts";
import { StationAddr } from "../src/station/addr.ts";
import { CoreError } from "../src/error.ts";
import { HubStationWire, makeClientHubPqKey, isClientHubIrohOnly, mayDialP2p } from "../src/station/hub-wire.ts";
import { HostWire, type RequestHead } from "../src/station/wire.ts";
import { hashOf } from "../src/lock-keep.ts";
import { PREREG_RENEW_SECS } from "../src/views/vault.ts";
import { held, offSettled, personToldRead } from "../src/views/lock.ts";
import { hex } from "../src/util.ts";
import { base, Raw, started, stationHost, stationReplies, status } from "./station-fixture.ts";
import { apply, subscribe, v } from "./helpers.ts";

const SUB = "s1";

/// The station `ws/st` of the lock routes, counting what is asked of it: the person's chains it keeps, the workspace's
/// lock (none: `head: null`), whether it serves pre-registration (`old`: 404 to a PUT, as one from before).
function lockStation() {
  const person = new Map<string, Entry[]>();
  const ws = { head: null as unknown, entries: [] as Entry[] };
  const said = { old: false };
  // (`locks`: every request of a lock route, `/lock*`, whatever it is)
  const n = { person: 0, lock: 0, put: 0, devices: 0, personPost: 0, locks: 0 };
  const reply = (req: HttpRequest): unknown => {
    const api = req.url.replace("https://stillfail.test", "").split("?")[0]!.replace("/admin/api", "");
    const key = `${req.method} ${api}`;
    if (api.startsWith("/lock")) n.locks++;
    switch (key) {
      case "GET /lock":
        n.lock++;
        return { head: ws.head, entries: ws.entries, requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        n.person++;
        return { chains: [...person.entries()].map(([genesis, entries]) => ({ genesis, entries })), serves: ["logs", "builds", "carried", "bind", "rootout", "device-keys"], builds: {} };
      case "POST /lock/person": {
        n.personPost++;
        const chain = (JSON.parse(new TextDecoder().decode(req.body!)) as { chain?: Entry[] }).chain ?? [];
        if (chain.length === 0 || checkChain(chain, SUB) === null) return status(409, { error: "invalid person chain" });
        person.set(entryHash(chain[0]!), chain);
        return { genesis: entryHash(chain[0]!), length: chain.length };
      }
      case "PUT /lock/device-keys":
        n.put++;
        return said.old ? status(404, { error: "no route PUT /lock/device-keys" }) : { ok: true };
      case "GET /lock/devices":
        n.devices++;
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/boxes":
        return { boxes: [], memberChains: {}, memberRoles: { [SUB]: "owner" } };
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [] };
      case "GET /vault/items":
        return { items: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /grants":
        return { grants: [] };
    }
    return undefined;
  };
  return { person, ws, said, n, reply };
}

/// How the wire reaches `ws/st`: whether the workspace is given a Hub, and the way its station is reached now (`hub`,
/// `direct`, or not known yet: null).
type Way = { configured: boolean; path: string | null };

/// A core on `ws/st` (`app`: an app that keeps keys) whose host is `from`'s, as a device restarted with what it kept.
/// `stations`: the workspace's stations, all online (`st` alone where none given). Where the station is reached by the
/// Hub, its streams say they came so (`via: "hub"`, asking `noping=1` of it), and the Hub is heard while `alive` says so
/// (`wire.hubAlive`); `p2p` has each request that only the mesh carries (`isClientHubIrohOnly`: a P2P link dialed for it).
/// `notDialed`: with no P2P link up, such a request fails `p2p_not_dialed` as hub-wire.ts says it: `unmarked` one that
/// may not dial (`mayDialP2p`), `all` every one (a caller left unmarked), each counted in `refused`.
async function hubCore(station: ReturnType<typeof lockStation>, way: Way, opts: { holdResume?: boolean; holdFirstEvents?: boolean; app?: boolean; from?: ReturnType<typeof stationHost>["host"]; cloud?: Entry[]; mesh?: boolean; stations?: string[]; alive?: { value: boolean }; p2p?: string[]; notDialed?: "unmarked" | "all"; refused?: string[] } = {}) {
  const s = stationHost(base());
  if (opts.stations !== undefined) s.cloud.also = { stations: opts.stations.map((id) => ({ id, name: id, online: true, last_seen: null })) };
  if (opts.app) s.host.appKeys = true;
  if (opts.from !== undefined) {
    s.host.advance(opts.from.nowMs() - s.host.nowMs());
    for (const [key, bytes] of opts.from.storage) s.host.store(key, bytes.slice());
    for (const [key, row] of opts.from.secure) s.host.secure.set(key, { ...row, value: row.value.slice() });
  }
  const cloudPerson = { entries: [...(opts.cloud ?? [])] as Entry[] };
  const cloudAsked = { get: 0 };
  stationReplies(s.host, (req) => {
    const path = req.url.replace("https://stillfail.test", "").split("?")[0]!;
    if (path === "/v1/me/personal-lock") {
      if (req.method === "GET") {
        cloudAsked.get++;
        return { head: cloudPerson.entries.length === 0 ? null : { seq: cloudPerson.entries.length - 1, hash: entryHash(cloudPerson.entries.at(-1)!), genesis: entryHash(cloudPerson.entries[0]!) }, entries: cloudPerson.entries };
      }
      const sent = (JSON.parse(new TextDecoder().decode(req.body!)) as { entries: Entry[] }).entries;
      cloudPerson.entries = sent[0]?.seq === 0 ? sent : [...cloudPerson.entries, ...sent];
      return { entries: cloudPerson.entries };
    }
    return station.reply(req);
  });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => {
      prefsDevice(inner.data, { app: "desktop", machine: "phone" });
      if (opts.mesh) {
        // (this device's mesh key, as an app's: what a pre-registration is signed with and sent over)
        const seed = new Uint8Array(32).fill(77);
        const stub = { deviceId: () => hex(ed25519.getPublicKey(seed)), sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }), dropLink: () => {} };
        inner.mesh = () => Effect.succeed(stub as never);
      }
      const wire = new HostWire(s.host);
      const request = wire.request.bind(wire);
      let firstCold = true;
      return Object.assign(wire, {
        hubConfigured: () => way.configured,
        hubRouted: () => way.path === "hub",
        hubOnline: () => Effect.succeed(way.path === "hub"),
        hubAlive: () => way.path === "hub" && (opts.alive?.value ?? true),
        way: () => (way.path === null ? null : { path: way.path, relay: null }),
        request: (at: StationAddr, head: RequestHead, body: Uint8Array, wrote?: (sent: number) => void, guard?: () => boolean) => {
          if (way.path === "hub" && isClientHubIrohOnly(head) && opts.notDialed !== undefined && (opts.notDialed === "all" || !mayDialP2p(head))) {
            opts.refused?.push(`${at.station} ${head.method} ${head.path.replace("/admin/api", "")}`);
            return Effect.fail(new CoreError("p2p_not_dialed", "no P2P link up"));
          }
          if (way.path !== "hub" || isClientHubIrohOnly(head)) opts.p2p?.push(`${at.station} ${head.method} ${head.path.replace("/admin/api", "")}`);
          if (opts.holdResume && firstCold && head.path.includes("/events?") && head.path.includes("since=")) {
            firstCold = false;
            return Effect.map(request(at, head, body, wrote, guard), (r) => ({ ...r, via: "hub", body: { take: Effect.never } }));
          }
          if (opts.holdFirstEvents && firstCold && head.path.split("?")[0]?.endsWith("/events")) {
            firstCold = false;
            return Effect.map(request(at, head, body, wrote, guard), (r) => ({ ...r, via: "hub", body: { take: Effect.never } }));
          }
          return Effect.map(request(at, head, body, wrote, guard), (r) => (way.path === "hub" ? { ...r, via: "hub" } : r));
        },
      });
    },
  });
  await s.host.time.pass(500);
  return { ...s, core, cloudPerson, cloudAsked };
}

/// A device's lock begun where none is (`PersonalLock.open`), pinned here and brought to the station.
async function begun(station: ReturnType<typeof lockStation>) {
  const warm = await hubCore(station, { configured: false, path: "direct" }, { app: true });
  const personal = warm.core.inner.adb.personal();
  await warm.core.inner.runner.run(personal.open(SUB, "why"));
  assert.equal(personal.standing(SUB), "member");
  const chain = [...personal.pinnedOf(SUB)];
  const cloud = [...warm.cloudPerson.entries];
  warm.core.close();
  return { host: warm.host, chain, cloud };
}

/// The link's stream ended `times` times (the Hub's socket dropped, the app came back): each opened or went on again.
async function streamsAgain(c: Awaited<ReturnType<typeof hubCore>>, times: number) {
  for (let i = 0; i < times; i++) {
    c.end();
    await c.host.time.pass(5_000);
  }
}

test("a pinned device on a Hub-carried station reads no /lock/person as streams open, go on and the Hub comes back", async () => {
  const station = lockStation();
  const { host, chain, cloud } = await begun(station);
  const before = { ...station.n };
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud });
  try {
    const cloudAtStart = c.cloudAsked.get;
    await streamsAgain(c, 6);
    assert.equal(c.cloudAsked.get, cloudAtStart, "the cloud not asked again for streams again (once a run, HTTPS)");
    assert.equal(c.core.inner.adb.personal().pinnedOf(SUB).length, chain.length, "the pin kept");
    assert.equal(station.n.person - before.person, 0, "0 GET /lock/person for a start and 6 streams again");
    assert.equal(station.n.lock - before.lock, 0, "no workspace lock read either (none held, the cloud saying none)");
    assert.equal(c.core.inner.meshNow(), null, "no mesh endpoint brought up: nothing dialed");
  } finally {
    c.core.close();
  }
});

test("a short Hub blip (its way not known a moment) still counts the station carried: no read of all stations", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const before = { ...station.n };
  const way: Way = { configured: true, path: "hub" };
  const c = await hubCore(station, way, { app: true, from: host, cloud });
  try {
    for (let i = 0; i < 3; i++) {
      way.path = null;
      c.end();
      await c.host.time.pass(2_000);
      way.path = "hub";
      await c.host.time.pass(3_000);
    }
    assert.equal(station.n.person - before.person, 0, "0 GET /lock/person over 3 Hub blips");
    assert.equal(c.core.inner.meshNow(), null);
  } finally {
    c.core.close();
  }
});

test("ten idle minutes with the Hub reconnecting and streams resuming dial nothing of the locks", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const before = { ...station.n };
  const way: Way = { configured: true, path: "hub" };
  const c = await hubCore(station, way, { app: true, from: host, cloud });
  try {
    for (let minute = 0; minute < 10; minute++) {
      if (minute % 3 === 1) {
        way.path = null;
        c.end();
        await c.host.time.pass(1_000);
        way.path = "hub";
      } else if (minute % 3 === 2) {
        c.end();
      }
      await c.host.time.pass(60_000);
    }
    assert.deepEqual(
      { person: station.n.person - before.person, lock: station.n.lock - before.lock, devices: station.n.devices - before.devices, put: station.n.put - before.put, personPost: station.n.personPost - before.personPost },
      { person: 0, lock: 0, devices: 0, put: 0, personPost: 0 },
      "no lock route asked of the station in 10 idle minutes",
    );
    assert.equal(c.core.inner.meshNow(), null, "the mesh never brought up");
  } finally {
    c.core.close();
  }
});

test("a `person` event: the pinned (genesis, length, head) reads nothing; another head reads that station once; an older station's replay nothing", async () => {
  const station = lockStation();
  const { host, chain, cloud } = await begun(station);
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud });
  try {
    const inner = c.core.inner;
    const g = entryHash(chain[0]!);
    const same = { genesis: g, length: chain.length, head: hashOf(chain.at(-1)!) };
    assert.equal(personToldRead(inner, SUB, "ws/st", same, false), null, "the head pinned: nothing");
    assert.equal(personToldRead(inner, SUB, "ws/st", same, true), null);
    const other = { genesis: g, length: chain.length, head: "ff".repeat(32) };
    const key = personToldRead(inner, SUB, "ws/st", other, false);
    assert.ok(key !== null && key !== "", "another branch of the same length: read");
    assert.equal(personToldRead(inner, SUB, "ws/st", other, true), null, "told again as the stream came back: read once already");
    assert.equal(personToldRead(inner, SUB, "ws/st", other, false), null, "a station staying behind is not read again for the same");
    assert.equal(personToldRead(inner, SUB, "ws/st", { genesis: g, length: chain.length }, true), null, "an older station's replay: nothing");
    assert.equal(personToldRead(inner, SUB, "ws/st", { genesis: g, length: chain.length }, false), "", "an older station's live event: read");
    // Over the stream: the head pinned told, nothing read; another head told, that station read once.
    const before = station.n.person;
    c.push("person", same);
    await c.host.time.pass(2_000);
    assert.equal(station.n.person - before, 0, "the pinned head told: 0 reads");
    c.push("person", { genesis: g, length: chain.length + 1, head: "ee".repeat(32) });
    await c.host.time.pass(2_000);
    assert.equal(station.n.person - before, 1, "another head told: 1 read, of that station");
    c.push("person", { genesis: g, length: chain.length + 1, head: "ee".repeat(32) });
    await c.host.time.pass(2_000);
    assert.equal(station.n.person - before, 1, "told the same again: nothing more");
  } finally {
    c.core.close();
  }
});

test("a workspace lock held that was turned off reads no GET /lock as streams open; another head or the cloud saying another reads it", async () => {
  const station = lockStation();
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true });
  try {
    const inner = c.core.inner;
    // A lock begun and turned off, held here as read of the station (its genesis and `disable` signed by a device).
    const signer = await inner.runner.run(Signer.make(inner.host));
    const g = signer.sign(nextEntry("ws", null, 1000, "genesis", {
      owner: SUB, origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: {},
      members: [{ sub: SUB, email: "a@x.com", role: "owner" }],
      devices: [{ id: "ab".repeat(32), sub: SUB, kind: "app", label: "this", sign_key: signer.id }],
      passkeys: [], stations: [], gateways: [],
    }));
    const off = signer.sign(nextEntry("ws", { seq: 0, hash: entryHash(g), genesis: entryHash(g) }, 1001, "disable", {}));
    const head = { seq: 1, hash: entryHash(off), genesis: entryHash(g) };
    station.ws.entries = [g, off];
    station.ws.head = head;
    inner.data.put("lock", "ws", { head, entries: [g, off], requests: [] });
    c.cloud.also = { lock: head };
    await c.host.time.pass(1_000);
    assert.equal(offSettled(inner, "ws"), true, "a lock turned off, the cloud saying its head: settled");
    const before = station.n.lock;
    await streamsAgain(c, 5);
    await c.host.time.pass(30_000);
    assert.equal(station.n.lock - before, 0, "0 GET /lock for 5 streams again");
    c.push("lock", { workspace: "ws", head: station.ws.head });
    await c.host.time.pass(2_000);
    assert.equal(station.n.lock - before, 0, "the head held told again: nothing");
    c.push("lock", { workspace: "ws", head: { seq: 2, hash: "dd".repeat(32), genesis: entryHash(g) } });
    await c.host.time.pass(2_000);
    assert.ok(station.n.lock - before >= 1, "another head told: read");
  } finally {
    c.core.close();
  }
});

test("an app with no lock pre-registers once in 14 days, reads no /lock/person first; none where the cloud says a lock is kept; an older station's 404 kept over a restart", async () => {
  const station = lockStation();
  station.said.old = true;
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, mesh: true });
  try {
    await c.host.time.pass(5_000);
    assert.equal(station.n.person, 0, "no /lock/person read first");
    assert.equal(station.n.put, 1, "pre-registration sent once, on the cloud's word that none is kept");
    const kept = JSON.parse(new TextDecoder().decode(c.host.storage.get(`vault-prereg-sent-${hex(new TextEncoder().encode(SUB))}`)!)) as Record<string, { old?: boolean }>;
    assert.equal(kept["ws/st"]?.old, true, "the station's 404 kept");
  } finally {
    c.core.close();
  }
  // Restarted: the older station is not asked again within 14 days.
  const again = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: c.host, mesh: true });
  try {
    await again.host.time.pass(5_000);
    await streamsAgain(again, 3);
    assert.equal(station.n.put, 1, "0 PUT /lock/device-keys after a restart");
    assert.equal(station.n.person, 0);
  } finally {
    again.core.close();
  }
  // Kept 14 days ago, restarted: asked once more.
  const sentKey = `vault-prereg-sent-${hex(new TextEncoder().encode(SUB))}`;
  const was = JSON.parse(new TextDecoder().decode(c.host.storage.get(sentKey)!)) as Record<string, { fp: string; at: number; old?: true }>;
  c.host.store(sentKey, { "ws/st": { ...was["ws/st"]!, at: was["ws/st"]!.at - PREREG_RENEW_SECS } });
  const later = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: c.host, mesh: true });
  try {
    await later.host.time.pass(5_000);
    assert.equal(station.n.put, 2, "past 14 days the older station asked once more");
  } finally {
    later.core.close();
  }
});

test("an app with no lock where the cloud says one is kept: nothing dialed, the third state shown, never 开启", async () => {
  const station = lockStation();
  const { cloud } = await begun(station);
  const before = { ...station.n };
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, cloud });
  try {
    await streamsAgain(c, 3);
    const personal = c.core.inner.adb.personal();
    assert.equal(personal.standing(SUB), "none");
    assert.equal(personal.lockKnown(SUB), "unverified");
    assert.equal(station.n.person - before.person, 0, "0 /lock/person for the cloud's word");
    assert.equal(station.n.put - before.put, 0, "never pre-registered where the cloud says a lock is kept");
    // A decision reads them all: the stations say the lock is kept elsewhere.
    await c.core.inner.runner.run(personal.verifyHint(SUB));
    assert.equal(station.n.person - before.person, 1, "one read of all the stations");
    assert.equal(personal.lockKnown(SUB), "known");
    assert.equal(personal.standing(SUB), "outside");
  } finally {
    c.core.close();
  }
});

test("an open lock topic leaves checking when a background read finds no personal lock", async () => {
  const station = lockStation();
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true });
  try {
    const frames = new Map();
    subscribe(c.core, c.core.connect(), 31, { topic: "lock", workspace: "ws" });
    await c.host.time.pass(500);
    apply(c.host, frames);
    assert.equal(v(frames, 31).own.checking, true);
    assert.equal(station.n.person, 0);
    await c.core.inner.runner.run(c.core.inner.adb.personal().refresh(SUB));
    await c.host.time.pass(500);
    apply(c.host, frames);
    assert.deepEqual(v(frames, 31).own, { standing: "none", devices: [] });
  } finally {
    c.core.close();
  }
});

for (const outcome of ["outside", "none", "offline"] as const) {
  test(`Security verifies one hint and pushes the result to the held lock topic: ${outcome}`, async () => {
    const station = lockStation();
    const { cloud } = await begun(station);
    if (outcome === "none") station.person.clear();
    const before = station.n.person;
    const refused: string[] = [];
    const c = await hubCore(station, { configured: true, path: "hub" },
      { app: true, cloud, refused, ...(outcome === "offline" ? { notDialed: "all" as const } : {}) });
    try {
      const personal = c.core.inner.adb.personal();
      const ui = c.core.connect();
      const frames = new Map();
      subscribe(c.core, ui, 31, { topic: "lock", workspace: "ws" });
      await c.host.time.pass(500);
      apply(c.host, frames);
      assert.equal(personal.lockKnown(SUB), "unverified");
      assert.equal(v(frames, 31).own.checking, true);
      assert.equal(station.n.person, before);
      subscribe(c.core, ui, 32, { topic: "lockLive", workspace: "ws" });
      subscribe(c.core, ui, 33, { topic: "lockLive", workspace: "ws" });
      await c.host.time.pass(30_000);
      apply(c.host, frames);
      const frame = v(frames, 31);
      assert.equal(frame.own.checking, undefined);
      assert.equal(frame.own.standing, outcome === "outside" ? "outside" : "none");
      assert.equal(frame.me.ownStep, outcome === "outside" ? true : undefined);
      assert.equal(personal.lockKnown(SUB), outcome === "outside" ? "known" : outcome === "none" ? "none" : "unverified");
      assert.equal(station.n.person - before, outcome === "offline" ? 0 : 1);
      if (outcome === "offline") {
        assert.ok(refused.some((path) => path.includes("/lock/person")));
        assert.equal(personal.heardNone(SUB, true), false);
      }
    } finally {
      c.core.close();
    }
  });
}

// ── what every frame of the app holds, behind a Hub ──

const STATIONS = ["st", "s2", "s3"];

/// A workspace lock begun and turned off (its genesis and `disable` signed here), held as read of the station and said
/// by the cloud's view: `offSettled`.
async function heldOff(c: Awaited<ReturnType<typeof hubCore>>, station: ReturnType<typeof lockStation>) {
  const inner = c.core.inner;
  const signer = await inner.runner.run(Signer.make(inner.host));
  const g = signer.sign(nextEntry("ws", null, 1000, "genesis", {
    owner: SUB, origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: {},
    members: [{ sub: SUB, email: "alice@example.com", role: "owner" }],
    devices: [{ id: "ab".repeat(32), sub: SUB, kind: "app", label: "this", sign_key: signer.id }],
    passkeys: [], stations: [], gateways: [],
  }));
  const off = signer.sign(nextEntry("ws", { seq: 0, hash: entryHash(g), genesis: entryHash(g) }, 1001, "disable", {}));
  const head = { seq: 1, hash: entryHash(off), genesis: entryHash(g) };
  station.ws.entries = [g, off];
  station.ws.head = head;
  inner.data.put("lock", "ws", { head, entries: [g, off], requests: [] });
  c.cloud.also = { ...c.cloud.also, lock: head };
}

/// How each station's stream went on as it was opened again (`stations.snapshot`: read afresh; an `also` part's
/// `resumed`: gone on from where it was after being away), from now on.
function streamsSeen(c: Awaited<ReturnType<typeof hubCore>>) {
  const sync = c.core.inner.stations;
  const seen = { afresh: [] as string[], away: [] as string[] };
  const snapshot = sync.snapshot.bind(sync);
  sync.snapshot = (address, parent) => {
    seen.afresh.push(address);
    snapshot(address, parent);
  };
  sync.also.push({ read: () => Effect.void, event: () => {}, resume: true, resumed: (address) => Effect.sync(() => void seen.away.push(address)) });
  return seen;
}

/// The paths of the streams open now, by the station each is of (as the wire is shared, in the order opened).
const openStreams = (c: Awaited<ReturnType<typeof hubCore>>) => c.streams.filter((s) => !s.closed).map((s) => s.path);

for (const settled of [false, true]) {
  test(`behind a Hub (${settled ? "a lock turned off, the person's own pinned" : "no lock"}): the shell's \`lock\`, 65 quiet seconds, the stations' page and the settings' read no lock and dial nothing; each host=1 is handed over`, async () => {
    const station = lockStation();
    const pinned = settled ? await begun(station) : null;
    const before = { ...station.n };
    const p2p: string[] = [];
    const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: pinned?.host, cloud: pinned?.cloud, stations: STATIONS, p2p });
    try {
      if (settled) {
        await heldOff(c, station);
        await c.host.time.pass(1_000);
        assert.equal(offSettled(c.core.inner, "ws"), true, "a lock turned off, nothing saying it moved on");
        assert.equal(c.core.inner.adb.personal().standing(SUB), "member", "the person's own lock pinned");
      }
      const ui = c.core.connect();
      // The app's frame: its chats and the lock its bars, its rails and the settings' list read in every frame.
      subscribe(c.core, ui, 1, { topic: "chats", workspace: "ws" });
      subscribe(c.core, ui, 2, { topic: "lock", workspace: "ws" });
      await c.host.time.pass(2_000);
      assert.equal(openStreams(c).length, STATIONS.length, "a stream for each station, by the Hub");
      assert.ok(openStreams(c).every((path) => !path.includes("host=1")));
      const seen = streamsSeen(c);
      // 65 seconds: nothing told on any of the streams (the Hub's pings keep them, `noping=1`), the Hub heard.
      await c.host.time.pass(65_000, 5_000);
      // 工作站列表: every station's meters (`host=1`), its rigs, its devices, the Hub's row.
      subscribe(c.core, ui, 3, { topic: "stations", scope: "ws" });
      for (const [i, id] of STATIONS.entries()) subscribe(c.core, ui, 10 + i, { topic: "stationNet", station: `ws/${id}` });
      subscribe(c.core, ui, 4, { topic: "rigs", workspace: "ws" });
      subscribe(c.core, ui, 5, { topic: "devices", workspace: "ws" });
      subscribe(c.core, ui, 6, { topic: "hub", scope: "ws" });
      await c.host.time.pass(3_000);
      assert.equal(openStreams(c).filter((path) => path.includes("host=1")).length, STATIONS.length, "each station's stream asks host=1 now");
      // 设置: its list reads the lock and the vaults.
      subscribe(c.core, ui, 7, { topic: "lock", workspace: "ws" });
      subscribe(c.core, ui, 8, { topic: "vaults", workspace: "ws" });
      await c.host.time.pass(3_000);
      assert.deepEqual(seen, { afresh: [], away: [] }, "every host=1 handed over quietly: no station read afresh, none gone on as after being away");
      assert.deepEqual(
        { person: station.n.person - before.person, lock: station.n.lock - before.lock, devices: station.n.devices - before.devices, locks: station.n.locks - before.locks },
        { person: 0, lock: 0, devices: 0, locks: 0 },
        "no GET /lock, /lock/person, /lock/devices nor /lock/heads of any station",
      );
      assert.deepEqual(p2p, [], "nothing asked that only a P2P link carries");
      assert.equal(c.core.inner.meshNow(), null, "no mesh endpoint brought up: nothing dialed");
    } finally {
      c.core.close();
    }
  });
}

test("behind a Hub, `lockLive` shown reads the lock, the person's own and the devices of the stations; let go of, it decides nothing more", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud });
  try {
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "lock", workspace: "ws" });
    await c.host.time.pass(2_000);
    const quiet = { ...station.n };
    assert.equal(station.n.locks - quiet.locks, 0);
    // 设置 › 安全 (or the vault, or waiting to be let in) shown.
    subscribe(c.core, ui, 2, { topic: "lockLive", workspace: "ws" });
    await c.host.time.pass(2_000);
    assert.ok(station.n.lock - quiet.lock >= 1, "the lock read of the station");
    assert.ok(station.n.person - quiet.person >= 1, "the person's own lock read of it");
    assert.ok(station.n.devices - quiet.devices >= 1, "the devices that came to it read");
    // Shown, a stream opened again reads the person's own lock of it (a decision shown: `backgroundRead`'s `shown`).
    const shown = station.n.person;
    await streamsAgain(c, 1);
    assert.ok(station.n.person - shown >= 1, "a stream opened again while it shows reads it");
    // Let go of: at once no decision shown, the streams opened again reading nothing.
    c.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await c.host.time.pass(1_000);
    const after = { ...station.n };
    await streamsAgain(c, 4);
    assert.equal(station.n.locks - after.locks, 0, "0 lock routes for 4 streams again once let go of");
    assert.equal(c.core.inner.meshNow(), null);
  } finally {
    c.core.close();
  }
});

test("behind a Hub with no P2P link up, the reads a decision waits on say they may dial: `lockLive` reads all it read before", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const refused: string[] = [];
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud, notDialed: "unmarked", refused });
  try {
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "lock", workspace: "ws" });
    await c.host.time.pass(2_000);
    const quiet = { ...station.n };
    subscribe(c.core, ui, 2, { topic: "lockLive", workspace: "ws" });
    await c.host.time.pass(2_000);
    assert.ok(station.n.lock - quiet.lock >= 1, "the lock read of the station");
    assert.ok(station.n.person - quiet.person >= 1, "the person's own lock read of it");
    assert.ok(station.n.devices - quiet.devices >= 1, "the devices that came to it read");
    assert.deepEqual(refused, [], "no read a decision waits on left unmarked");
  } finally {
    c.core.close();
  }
});

test("a lock read answered `p2p_not_dialed` is no answer: the lock held stays, never taken as none", async () => {
  const station = lockStation();
  const refused: string[] = [];
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, notDialed: "all", refused });
  try {
    const inner = c.core.inner;
    await heldOff(c, station);
    await c.host.time.pass(1_000);
    const was = held(inner, "ws");
    assert.ok(was?.head);
    // The station now says it keeps none: were the refusal taken as its word, the lock held would go.
    station.ws.head = null;
    station.ws.entries = [];
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "lock", workspace: "ws" });
    subscribe(c.core, ui, 2, { topic: "lockLive", workspace: "ws" });
    c.push("lock", { workspace: "ws", head: { ...was.head, seq: was.head.seq + 1, hash: "dd".repeat(32) } });
    await c.host.time.pass(5_000);
    assert.ok(refused.some((r) => r.startsWith("st GET /lock")), "the lock asked, and refused undialed");
    assert.equal(station.n.lock, 0, "nothing reached the station");
    assert.deepEqual(held(inner, "ws")?.head, was.head, "the head held stands");
  } finally {
    c.core.close();
  }
});

test("behind a Hub under suspicion (a probe unanswered a whole wake), a stream asked host=1 is not handed over: the station read afresh", async () => {
  const station = lockStation();
  const alive = { value: true };
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, alive });
  try {
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "chats", workspace: "ws" });
    await c.host.time.pass(2_000);
    const seen = streamsSeen(c);
    await c.host.time.pass(65_000, 5_000);
    alive.value = false;
    subscribe(c.core, ui, 2, { topic: "stationNet", station: "ws/st" });
    await c.host.time.pass(3_000);
    assert.ok(openStreams(c).some((path) => path.includes("host=1")));
    assert.deepEqual(seen.afresh, ["ws/st"], "what the stream may have missed read: the station read afresh");
    // The Hub heard again: the next one handed over.
    alive.value = true;
    c.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await c.host.time.pass(130_000, 5_000);
    assert.ok(openStreams(c).every((path) => !path.includes("host=1")), "host=1 let go of");
    assert.deepEqual(seen.afresh, ["ws/st"], "handed over, the Hub heard: nothing read afresh");
  } finally {
    c.core.close();
  }
});

test("r5 P1-1: a cold stream which returns 200 but never delivers made recovers while the Hub is healthy", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" }, { holdFirstEvents: true });
  try {
    assert.equal(c.streams.length, 1, "a single cold events response has opened");
    await c.host.time.pass(420_000, 5_000);
    assert.ok(c.streams[0]?.closed && c.streams.length > 1,
      JSON.stringify({ opens: c.streams.length, firstClosed: c.streams[0]?.closed }));
  } finally {
    c.core.close();
  }
});

test("r6 P1-2: a resumed Hub stream owing a replay must make progress", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" }, { holdResume: true });
  try {
    c.gate.resumes = true;
    c.gate.head = "abcdef.2";
    c.push("made", { rows: true, marks: true, shared: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"), JSON.stringify(c.streams.map((s) => s.path)));
    await c.host.time.pass(420_000, 5_000);
    assert.ok(c.streams[1]?.closed && c.streams.length > 2, JSON.stringify({ opens: c.streams.length, secondClosed: c.streams[1]?.closed }));
  } finally {
    c.core.close();
  }
});

for (const returnsHead of [false, true]) test(`r6 P1-1: repeated Hub attempts recover on the available mesh (200 head: ${returnsHead})`, async () => {
  const s = stationHost(base());
  let hubOpens = 0;
  let pongs = 0;
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (msg: object) => Queue.offerUnsafe(q, JSON.stringify(msg));
    tell({ type: "challenge", nonce: "n" });
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") { pongs++; tell({ type: "pong", id: m.id }); }
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind !== "OPEN") return;
        if (f.meta.path.split("?")[0]?.endsWith("/events")) {
          hubOpens++;
          if (!returnsHead) return;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: f.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: new Uint8Array() }));
        } else {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    await s.host.time.pass(420_000, 5_000);
    assert.ok(hubOpens >= 1 && pongs > 0, JSON.stringify({ hubOpens, pongs }));
    assert.ok(s.streams.length > 0, JSON.stringify({ hubOpens, pongs, meshEvents: s.streams.length }));
  } finally {
    core.close();
  }
});

test("r7 P2-4: a different station changing presence cannot evict a recovered P2P stream", async () => {
  const s = stationHost(base());
  let sendLife = () => {};
  let hubOpens = 0;
  let pongs = 0;
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (msg: object) => Queue.offerUnsafe(q, JSON.stringify(msg));
    sendLife = () => tell({ type: "client.life", workspace: "ws", station: "other", status: "online", at: 100 });
    tell({ type: "challenge", nonce: "n" });
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") { pongs++; tell({ type: "pong", id: m.id }); }
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind !== "OPEN") return;
        if (f.meta.path.split("?")[0]?.endsWith("/events")) {
          hubOpens++;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: f.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: new Uint8Array() }));
        } else {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    assert.ok(await s.host.time.passUntil(90_000, () => s.streams.length > 0), "the fallback opens");
    await s.host.time.pass(500);
    const before = hubOpens;
    const fallback = s.streams.at(-1)!;
    assert.equal(fallback.closed, false);
    sendLife();
    await s.host.time.pass(5_000);
    assert.ok(!fallback.closed && before === hubOpens, JSON.stringify({ before, hubOpens, closed: fallback.closed }));
  } finally {
    core.close();
  }
});

test("r7 P1-2: a current station cold stream with made but no initial log cursor recovers", async () => {
  const s = stationHost(base());
  let hubOpens = 0;
  let pongs = 0;
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (msg: object) => Queue.offerUnsafe(q, JSON.stringify(msg));
    tell({ type: "challenge", nonce: "n" });
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") { pongs++; tell({ type: "pong", id: m.id }); }
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind !== "OPEN") return;
        if (f.meta.path.split("?")[0]?.endsWith("/events")) {
          hubOpens++;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: f.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [["stillfail-build", "13895"]] }, body: new TextEncoder().encode("retry: 3000\n\nevent: made\ndata: {\"rows\":true,\"marks\":true,\"shared\":true}\n\n") }));
        } else {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    await s.host.time.pass(420_000, 5_000);
    assert.ok(hubOpens > 0 && pongs > 0, "a healthy negotiated Hub");
    assert.ok(s.streams.length > 0 || hubOpens > 1, JSON.stringify({ hubOpens, pongs, mesh: s.streams.length }));
  } finally {
    core.close();
  }
});

test("review R7 returning target on the same Hub takes its fallback back", async () => {
  const s = stationHost(base());
  let sendLife = (_status: string) => {};
  let hubOpens = 0;
  let pongs = 0;
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (msg: object) => Queue.offerUnsafe(q, JSON.stringify(msg));
    sendLife = (status) => tell({ type: "client.life", workspace: "ws", station: "st", status, at: status === "online" ? 102 : 101 });
    tell({ type: "challenge", nonce: "n" });
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") { pongs++; tell({ type: "pong", id: m.id }); }
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind !== "OPEN") return;
        if (f.meta.path.split("?")[0]?.endsWith("/events")) {
          hubOpens++;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: f.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: new Uint8Array() }));
        } else {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    assert.ok(await s.host.time.passUntil(90_000, () => s.streams.length > 0), "the fallback opens");
    await s.host.time.pass(500);
    const before = hubOpens;
    const fallback = s.streams.at(-1)!;
    assert.equal(fallback.closed, false);
    sendLife("offline");
    await s.host.time.pass(500);
    sendLife("online");
    await s.host.time.pass(5_000);
    assert.ok(fallback.closed && before < hubOpens, JSON.stringify({ before, hubOpens, closed: fallback.closed }));
  } finally {
    core.close();
  }
});


for (const filtered of [false, true]) test(`review R7 resumed healthy station has no more events for this viewer (filtered: ${filtered})`, async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" });
  try {
    c.gate.resumes = true;
    c.gate.head = filtered ? "abcdef.3" : "abcdef.2";
    c.push("made", { rows: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"));
    c.push("chat-changed", {}, "abcdef.2");
    await c.host.time.pass(90_000, 5_000);
    assert.ok(!c.streams[1]?.closed && c.streams.length === 2, JSON.stringify({opens:c.streams.length, closed:c.streams[1]?.closed}));
  } finally { c.core.close(); }
});

test("review R7 missed on a rejected resume does not complete a cold open", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" });
  try {
    c.gate.build = "13895";
    c.push("made", { rows: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"));
    c.push("missed", {});
    await c.host.time.pass(420_000, 5_000);
    assert.ok(c.streams[1]?.closed && c.streams.length > 2, JSON.stringify({opens:c.streams.length, closed:c.streams[1]?.closed}));
  } finally { c.core.close(); }
});

test("review R7 prematurely ended Hub streams recover over the available mesh", async () => {
  const s = stationHost(base());
  let end: (() => void) | undefined;
  let hubOpens = 0;
  let pongs = 0;
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (msg: object) => Queue.offerUnsafe(q, JSON.stringify(msg));
    tell({ type: "challenge", nonce: "n" });
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") { pongs++; tell({ type: "pong", id: m.id }); }
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind !== "OPEN") return;
        if (f.meta.path.split("?")[0]?.endsWith("/events")) {
          hubOpens++;
          end = () => { Queue.offerUnsafe(q, encodeHubStream({kind: "DATA", id: f.id, flags: FLAG_SSE_PRIO | FLAG_FIN, body: new Uint8Array()})); };
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: f.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [["stillfail-build", "13895"]] }, body: new TextEncoder().encode("retry: 3000\n\nevent: made\ndata: {\"rows\":true,\"marks\":true,\"shared\":true}\n\n") }));
        } else {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    for (let i = 0; i < 84; i++) {
      await s.host.time.pass(5_000);
      const done = end;
      end = undefined;
      done?.();
    }
    assert.ok(hubOpens > 0 && pongs > 0, "a healthy negotiated Hub");
    assert.ok(s.streams.length > 0, JSON.stringify({ hubOpens, pongs, mesh: s.streams.length }));
  } finally {
    core.close();
  }
});

test("review R8 interrupted visible replay recovers the remaining station reads", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" });
  try {
    c.gate.resumes = true;
    c.gate.build = "13895";
    c.gate.head = "abcdef.3";
    c.gate.replayEnd = true;
    c.push("made", { rows: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"));
    c.push("read", { thread: 7, n: 2 }, "abcdef.2");
    // The server also emitted .3 for this viewer. The body stalls after .2.
    await c.host.time.pass(420_000, 5_000);
    assert.ok(c.streams[1]?.closed && c.streams.length > 2, JSON.stringify({ opens: c.streams.length, closed: c.streams[1]?.closed }));
  } finally { c.core.close(); }
});

test("review R8 initial login screen without its cold cursor still takes the available mesh", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" });
  try {
    c.gate.build = "13895";
    c.push("made", { rows: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"));
    c.push("missed", {});
    c.push("login-screen", { id: "l", rows: {}, full: true });
    await c.host.time.pass(420_000, 5_000);
    assert.ok(c.streams[1]?.closed && c.streams.length > 2, JSON.stringify({ opens: c.streams.length, closed: c.streams[1]?.closed }));
  } finally { c.core.close(); }
});

test("review R8 up-to-date resumed Hub must receive the station preamble before giving up the watchdog", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" }, { holdResume: true });
  try {
    c.gate.resumes = true;
    c.gate.build = "13895";
    c.gate.head = "abcdef.1";
    c.push("made", { rows: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"));
    await c.host.time.pass(420_000, 5_000);
    assert.ok(c.streams[1]?.closed && c.streams.length > 2, JSON.stringify({ opens: c.streams.length, closed: c.streams[1]?.closed }));
  } finally { c.core.close(); }
});

test("review R9 healthy versioned pre-checkpoint Node station remains connected after reader filtering", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" });
  try {
    c.gate.resumes = true;
    c.gate.build = "0.1.13895";
    c.gate.head = "abcdef.3";
    c.push("made", { rows: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"));
    c.push("read", { thread: 7, n: 2 }, "abcdef.2");
    // The last log entry is another reader's. Earlier release builds send no final cursor.
    await c.host.time.pass(120_000, 5_000);
    assert.ok(!c.streams[1]?.closed && c.streams.length === 2, JSON.stringify({ opens: c.streams.length, closed: c.streams[1]?.closed }));
  } finally { c.core.close(); }
});

test("review R10 old Node sends only made when every replay entry belongs to another reader", async () => {
  const c = await hubCore(lockStation(), { configured: true, path: "hub" });
  try {
    c.gate.resumes = true;
    c.gate.build = "0.1.13895";
    c.gate.head = "abcdef.3";
    c.push("made", { rows: true }, "abcdef.1");
    await c.host.time.pass(100);
    c.end();
    await c.host.time.pass(5_000);
    assert.ok(c.streams[1]?.path.includes("since=abcdef.1"));

    // The last log entry is another reader's. Earlier release builds send no final cursor.
    await c.host.time.pass(120_000, 5_000);
    assert.ok(!c.streams[1]?.closed && c.streams.length === 2, JSON.stringify({ opens: c.streams.length, closed: c.streams[1]?.closed }));
  } finally { c.core.close(); }
});
test("review R10 a mesh fallback keeps Hub reconnect active across a socket restart", async () => {
  const s = stationHost(base());
  let disconnect = () => {};
  let dials = 0;
  let hubOpens = 0;
  let pongs = 0;
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (msg: object) => Queue.offerUnsafe(q, JSON.stringify(msg));
    dials++;
    disconnect = () => { Queue.offerUnsafe(q, null); };
    tell({ type: "challenge", nonce: "n" });
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") { pongs++; tell({ type: "pong", id: m.id }); }
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind !== "OPEN") return;
        if (f.meta.path.split("?")[0]?.endsWith("/events")) {
          hubOpens++;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: f.id, flags: FLAG_SSE_PRIO, meta: { status: 200, headers: [] }, body: new Uint8Array() }));
        } else {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    assert.ok(await s.host.time.passUntil(90_000, () => s.streams.length > 0), "the fallback opens");
    await s.host.time.pass(500);
    const before = hubOpens;
    const fallback = s.streams.at(-1)!;
    assert.equal(fallback.closed, false);
    disconnect();
    await s.host.time.pass(15_000, 1_000);
    assert.ok(fallback.closed && before < hubOpens, JSON.stringify({ before, hubOpens, dials, closed: fallback.closed }));
  } finally {
    core.close();
  }
});

for (const returnsHead of [false, true, "partial", "offline", "eof", "marks-no-head", "marks-head"] as const) test(returnsHead === "marks-head" || returnsHead === "marks-no-head" ? `review R14 viewer marks reach the available mesh (${returnsHead})` : returnsHead === "eof" ? "review R14 a thumbnail recovers on mesh when its Hub websocket closes after its first byte" : returnsHead === "offline" ? "review R14 a thumbnail uses the available mesh on a mid-body station disconnect" : returnsHead === "partial" ? "review R13 a thumbnail stalled after one byte can use the available mesh" : `review R12 a chat thumbnail can use the available mesh when Hub stops before its first byte (200 head: ${returnsHead})`, async () => {
  const marks = returnsHead === "marks-head" || returnsHead === "marks-no-head";
  const filePath = marks ? "/chats?marks=1&own=1&thread=7" : "/sessions/k/files?name=thumb.png&thumb=1";
  const bytes = new Uint8Array([9, 8, 7]);
  const s = stationHost({ ...base(), [`GET ${filePath}`]: true });
  const fallbackCodes: (string | undefined)[] = [];
  let meshImages = 0;
  stationReplies(s.host, (req) => {
    if (!req.url.endsWith(filePath)) return undefined;
    meshImages++;
    fallbackCodes.push(req.headers.find(([key]) => key === "stillfail-hub-fallback")?.[1]);
    if (marks) return { reads: { "7": 42 } };
    return new Raw({ status: 200, headers: [["content-type", "image/png"]], body: bytes });
  });
  let hubOpens = 0;
  let pongs = 0;
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (msg: object) => Queue.offerUnsafe(q, JSON.stringify(msg));
    tell({ type: "challenge", nonce: "n" });
    return {
      take: Queue.take(q),
      send: (frame: WsFrame) => Effect.sync(() => {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") { pongs++; tell({ type: "pong", id: m.id }); }
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind !== "OPEN") return;
        if (f.meta.path.endsWith(filePath)) {
          hubOpens++;
          if (!returnsHead || returnsHead === "marks-no-head") return;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: f.id, flags: 0, meta: { status: 200, headers: marks ? [["content-type", "application/json"]] : [["content-type", "image/png"], ["content-length", "3"]] }, body: !marks && typeof returnsHead === "string" ? bytes.slice(0, 1) : new Uint8Array() }));
          if (returnsHead === "eof") Queue.offerUnsafe(q, null);
          if (returnsHead === "offline") Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: 0, code: HUB_RESET.STATION_OFFLINE, reason: "" }));
        } else {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    const results: string[] = [];
    for (let i = 0; i < 2; i++) {
      if (marks) {
        const pending = core.inner.runner.run(Effect.result(core.inner.stations.requests.call(StationAddr.parse("ws/st"), "GET", filePath, null, { quiet: true })));
        await s.host.time.pass(65_000, 500);
        const res = await pending;
        results.push(res._tag === "Success" ? JSON.stringify(res.success) : res.failure.code);
        continue;
      }
      const pending = core.inner.runner.run(Effect.result(core.inner.stations.requests.file(StationAddr.parse("ws/st"), "k", "thumb.png", true, () => {}, null)));
      await s.host.time.pass(65_000, 500);
      const res = await pending;
      results.push(res._tag === "Success" ? Array.from(res.success[1]).join(",") : res.failure.code);
    }
    assert.ok(hubOpens >= 2 && (returnsHead === "eof" || pongs > 0), JSON.stringify({hubOpens, pongs}));
    assert.deepEqual(results, marks ? Array(2).fill(JSON.stringify({ reads: { "7": 42 } })) : ["9,8,7", "9,8,7"], JSON.stringify({results, meshImages, hubOpens, pongs}));
    if (returnsHead === "offline" || returnsHead === "eof") {
      const expected = returnsHead === "offline" ? "station_offline" : "hub_down";
      assert.deepEqual(fallbackCodes, [expected, expected], "reason on the P2P dial");
    }
  } finally {
    core.close();
  }
});

test("review R12 a whole image body timing out takes the one bulk retry", async () => {
  const path = "/sessions/k/files?name=shot.png";
  let reads = 0;
  const { host, core } = await started(base(), 0, (host) => {
    const mesh = new HostWire(host);
    return {
      request(station, head, body, wrote, guard) {
        if (head.path.endsWith(path) && ++reads === 1) {
          return Effect.succeed({ status: 200, headers: [], via: null, body: { take: Effect.never } });
        }
        return mesh.request(station, head, body, wrote, guard);
      },
    };
  });
  try {
    stationReplies(host, (req) => req.url.endsWith(path)
      ? new Raw({ status: 200, headers: [], body: new Uint8Array([9, 8, 7]) })
      : undefined);
    const result = core.inner.runner.run(core.inner.stations.requests.file(StationAddr.parse("ws/st"), "k", "shot.png", false, () => {}, null));
    await host.time.pass(21_000, 500);
    assert.deepEqual(Array.from((await result)[1]), [9, 8, 7]);
    assert.equal(reads, 2);
  } finally {
    core.close();
  }
});

for (const ackMs of [0, 25_000]) test(`review R20 a complete Hub thumbnail is delivered with WIN acknowledged after ${ackMs}ms`, async () => {
  const path = "/sessions/k/files?name=thumbnail.png&thumb=1";
  const s = stationHost(base());
  const chunk = new Uint8Array(32_768).fill(3);
  const total = 4 * chunk.length + 1;
  let meshReads = 0;
  let grants = 0;
  let receivedFin = false;
  stationReplies(s.host, (req) => {
    if (!req.url.endsWith(path)) return undefined;
    meshReads++;
    return new Raw({ status: 503, headers: [], body: new Uint8Array() });
  });
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (m: object) => Queue.offerUnsafe(q, JSON.stringify(m));
    tell({ type: "challenge", nonce: "n" });
    let imageId = -1;
    return {
      take: Effect.tap(Queue.take(q), (raw) => Effect.sync(() => {
        if (!(raw instanceof Uint8Array)) return;
        const frame = decodeHubStream(raw);
        if (frame?.kind === "DATA" && frame.id === imageId && (frame.flags & FLAG_FIN) !== 0) receivedFin = true;
      })),
      send: (frame: WsFrame) => Effect.gen(function* () {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") tell({ type: "pong", id: m.id });
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind === "OPEN" && f.meta.path.endsWith(path)) {
          imageId = f.id;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: imageId, flags: 0, meta: { status: 200, headers: [["content-type", "image/png"], ["content-length", String(total)]] }, body: new Uint8Array() }));
          for (let i = 0; i < 4; i++) Queue.offerUnsafe(q, encodeHubStream({ kind: "DATA", id: imageId, flags: 0, body: chunk }));
        } else if (f?.kind === "WIN" && f.id === imageId) {
          grants++;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "DATA", id: imageId, flags: 0, body: new Uint8Array([7]) }));
          Queue.offerUnsafe(q, encodeHubStream({ kind: "DATA", id: imageId, flags: FLAG_FIN, body: new Uint8Array() }));
          yield* Effect.sleep(ackMs);
        } else if (f?.kind === "OPEN") {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    const result = core.inner.runner.run(Effect.result(core.inner.stations.requests.file(StationAddr.parse("ws/st"), "k", "thumbnail.png", true, () => {}, null)));
    await s.host.time.pass(45_000, 500);
    const reply = await result;
    assert.equal(grants, 1);
    assert.equal(receivedFin, true, "the client read the final frame from the socket");
    assert.deepEqual({ received: reply._tag === "Success" ? reply.success[1].length : reply.failure.code, meshReads }, { received: total, meshReads: 0 });
  } finally {
    core.close();
  }
});

for (const ackMs of [0, 61_000]) test(`review R21 a thumbnail spanning three receive windows completes with first WIN acknowledged after ${ackMs}ms`, async () => {
  const path = "/sessions/k/files?name=thumbnail.png&thumb=1";
  const s = stationHost(base());
  const chunk = new Uint8Array(32_768).fill(3);
  const total = 24 * chunk.length;
  let meshReads = 0;
  let grants = 0;
  let credit = 262_144;
  let sent = 0;
  let feed = () => {};
  let receivedFin = false;
  stationReplies(s.host, (req) => {
    if (!req.url.endsWith(path)) return undefined;
    meshReads++;
    return new Raw({ status: 503, headers: [], body: new Uint8Array() });
  });
  Object.assign(s.host, { websocketDuplex: () => Effect.gen(function* () {
    const q = yield* Queue.unbounded<WsFrame | null>();
    const tell = (m: object) => Queue.offerUnsafe(q, JSON.stringify(m));
    tell({ type: "challenge", nonce: "n" });
    let imageId = -1;
    return {
      take: Effect.tap(Queue.take(q), (raw) => Effect.sync(() => {
        if (!(raw instanceof Uint8Array)) return;
        const frame = decodeHubStream(raw);
        if (frame?.kind === "DATA" && frame.id === imageId && (frame.flags & FLAG_FIN) !== 0) receivedFin = true;
      })),
      send: (frame: WsFrame) => Effect.gen(function* () {
        if (typeof frame === "string") {
          const m = JSON.parse(frame);
          if (m.type === "hello") tell({ type: "welcome", caps: ["streams-v1"] });
          if (m.type === "client.stations") tell({ type: "client.stations.ok", id: m.id, workspace: "ws", stations: [{ station: "st", status: "online" }] });
          if (m.type === "ping") tell({ type: "pong", id: m.id });
          return;
        }
        const f = decodeHubStream(frame);
        if (f?.kind === "OPEN" && f.meta.path.endsWith(path)) {
          imageId = f.id;
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RES", id: imageId, flags: 0, meta: { status: 200, headers: [["content-type", "image/png"], ["content-length", String(total)]] }, body: new Uint8Array() }));
          feed = () => {
            if (sent === total || credit < chunk.length) return;
            credit -= chunk.length;
            sent += chunk.length;
            Queue.offerUnsafe(q, encodeHubStream({ kind: "DATA", id: imageId, flags: sent === total ? FLAG_FIN : 0, body: chunk }));
          };
          for (let i = 0; i < 4; i++) feed();
        } else if (f?.kind === "WIN" && f.id === imageId) {
          grants++;
          credit += f.credit;
          if (grants === 1) yield* Effect.sleep(ackMs);
        } else if (f?.kind === "OPEN") {
          Queue.offerUnsafe(q, encodeHubStream({ kind: "RST", id: f.id, flags: f.flags & FLAG_SSE_PRIO, code: HUB_RESET.UNSUPPORTED, reason: "" }));
        }
      }),
    };
  }) });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => new HubStationWire(new HostWire(s.host), {
      host: s.host, runner: inner.runner, hubFor: () => ({ url: "ws://127.0.0.1/v1/hub/ws", fallback: true }),
      pqKey: makeClientHubPqKey(new Uint8Array(32)), credential: () => "credential",
    }),
  });
  try {
    const result = core.inner.runner.run(Effect.result(core.inner.stations.requests.file(StationAddr.parse("ws/st"), "k", "thumbnail.png", true, () => {}, null)));
    for (let i = 0; i < 26; i++) {
      await s.host.time.pass(6_000, 500);
      feed();
    }
    const reply = await result;
    assert.ok(grants > 1);
    assert.equal(receivedFin, true, "the client read the final frame from the socket");
    assert.deepEqual({ received: reply._tag === "Success" ? reply.success[1].length : reply.failure.code, meshReads }, { received: total, meshReads: 0 });
  } finally {
    core.close();
  }
});
