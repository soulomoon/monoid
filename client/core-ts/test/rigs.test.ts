// A workspace's rigs (src/rigs.ts, a station that only runs tasks): what the stations say of them merged into the `rigs` topic; a rig added
// by a command that names its person's own lock; and what that person signs here (a chat's grant, one taken back,
// 免批准) taken by the rig itself (pion/station-main/packages/station_rig/src/grants.pion via stillfail-pion-harness), which checks it against the lock it pinned.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Effect, Result } from "effect";
import { CoreError, HostError } from "../src/error.ts";
import { current, setCurrent, t } from "../src/i18n.ts";
import type { Entry } from "../src/lock.ts";
import { shortCode } from "../src/lock.ts";
import { PersonalLock } from "../src/personal-lock.ts";
import { Rigs, parseRig } from "../src/rigs.ts";
import { wellFormed } from "../src/rig-form.ts";
import { Devices, parseDevice } from "../src/devices.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { httpError } from "../src/station/requests.ts";
import { FakeHost } from "../src/testing.ts";
import { sha256 } from "../src/util.ts";
import { startHarness } from "./harness.ts";

const harness = startHarness("harness-rigs");
after(() => harness.close());

async function createRigGrants(opts: {
  path: string;
  self: { id: string; workspace: string; owner: string; person: string };
  nowMs: number;
}) {
  const { handle } = await harness.call<{ handle: number }>("create", opts);
  return {
    setNow: (nowMs: number) => harness.call("setNow", { handle, nowMs }),
    grant: (station: string, signed: unknown, chain?: unknown) =>
      harness.call<{ until: number }>("grant", { handle, station, signed, chain }),
    refusal: (ws: string, station: string, session: string) =>
      harness.call<string | null>("refusal", { handle, ws, station, session }),
    deviceRefusal: (ws: string, station: string, session: string, device: string) =>
      harness.call<string | null>("deviceRefusal", { handle, ws, station, session, device }),
    settings: (signed: unknown, chain?: unknown) =>
      harness.call("settings", { handle, signed, chain }),
    open: () => harness.call<boolean>("open", { handle }),
    revoke: (signed: unknown, chain?: unknown) =>
      harness.call("revoke", { handle, signed, chain }),
    full: (signed: unknown, chain?: unknown) =>
      harness.call<{ body: any }>("full", { handle, signed, chain }),
    added: (signed: unknown, pin?: unknown, chain?: unknown) =>
      harness.call<string | null>("added", { handle, signed, pin: pin ?? null, chain: chain ?? null }),
    device: (signed: unknown, chain?: unknown) =>
      harness.call("device", { handle, signed, chain }),
    devices: () => harness.call<any[]>("devices", { handle }),
    view: () => harness.call<any>("view", { handle }),
    takeEnded: () => harness.call<string[]>("takeEnded", { handle }),
    close: () => harness.call("close", { handle }),
  };
}

const WS = "ws1";
const SUB = "pat";
const RIG = "aa".repeat(32);
const ST1 = "11".repeat(32);
const ST2 = "22".repeat(32);

/// A device of `pat`'s with their own lock on it, the workspace as the cloud lists it, and two stations that answer.
/// `own`: the stations of pat's own lock, where they have any (none: the cloud's, as a core from before).
function world(own?: ConstructorParameters<typeof PersonalLock>[0]["stations"], cloudState?: { down: boolean }) {
  const host = new FakeHost();
  host.appKeys = true;
  const sealed = new Map<string, Uint8Array>();
  const asks = { n: 0 };
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string, opts: { user: boolean }) => {
    if (opts.user) asks.n++;
    return Effect.succeed(sealed.get(key) ?? null);
  };
  host.secureAsk = () => Effect.sync(() => void asks.n++);
  const runner = new Runner(host.time.clock);
  const kept = { entries: [] as Entry[] };
  const personal = new PersonalLock({
    host, runner, device: () => Effect.succeed("dd".repeat(32)), label: () => "phone", changed: () => {},
    cloud: (_sub, method, _path, body) => Effect.suspend(() => {
      if (cloudState?.down) return Effect.fail(new CoreError("network", "cloud down", 503));
      if (method === "POST") kept.entries = (body as { entries: Entry[] }).entries;
      return Effect.succeed({ entries: kept.entries });
    }),
    ...(own !== undefined ? { stations: own } : {}),
  });
  const view: any = {
    stations: [{ id: ST1, name: "willow" }, { id: ST2, name: "nas" }],
    rigs: [{ id: RIG, name: "build-box", owner: SUB, owner_email: "pat@example.com", owner_name: "Pat" }, { id: "bb".repeat(32), name: "theirs", owner: "lee", owner_email: "lee@example.com", owner_name: "Lee" }],
  };
  const asked: { station: string; method: string; path: string; body: any }[] = [];
  const cloudAsked: { method: string; path: string; body: any }[] = [];
  /// How each station answers: its `GET /rigs`, and whether it is reached at all.
  const stations = new Map<string, { up: boolean; rigs: any[]; answer?: () => Effect.Effect<unknown, CoreError> }>([[ST1, { up: true, rigs: [] }], [ST2, { up: true, rigs: [] }]]);
  const invalidated: string[] = [];
  const lock = { locked: false, as: null as "lock" | "person" | null, pin: null as string | null };
  const rigs = new Rigs({
    host,
    store: { invalidate: (topic: any) => void invalidated.push(`${topic.topic} ${topic.workspace}`) } as any,
    personal: () => personal,
    subOf: (ws) => (ws === WS ? SUB : null),
    view: () => view,
    call: (station, method, path, body) =>
      Effect.suspend(() => {
        asked.push({ station: station.station, method, path, body });
        const s = stations.get(station.station)!;
        if (s.answer !== undefined) return s.answer();
        if (!s.up) return Effect.fail(new CoreError("network", "not reached"));
        return Effect.succeed(method === "GET" && path === "/rigs" ? { workspace: WS, rigs: s.rigs } : { ok: true, delivered: true });
      }),
    cloud: (_sub, method, path, body) => Effect.sync(() => (cloudAsked.push({ method, path, body }), { token: "tok", install: "curl -fsSL https://x/install.sh | sh -s -- tok", installWindows: "& (irm https://x/install.ps1) tok", installDocker: "docker run x tok", command: "stillfail station enroll https://x tok", rig: true })),
    first: (asks) => Effect.all(asks.map((a) => Effect.result(a)), { concurrency: "unbounded" }),
    lock: {
      locked: () => lock.locked,
      enrolled: (_sub, _ws, made: any) => Effect.succeed(lock.locked ? { ...made, install: `${made.install} LOCKHASH`, installWindows: `${made.installWindows} LOCKHASH`, installDocker: `${made.installDocker} LOCKHASH`, command: `${made.command} --lock LOCKHASH` } : made),
      signsAs: () => lock.as,
      signAdd: () => Effect.succeed({ key: "ed25519:lockkey", sig: "00" }),
      pinHash: () => lock.pin,
    },
    sha256,
  });
  return { host, runner, personal, rigs, view, asked, cloudAsked, stations, invalidated, lock, asks, run: <A>(e: Effect.Effect<A, CoreError>) => runner.run(e) };
}

const call = (name: string, params: unknown) => parseRig(name, params)!;

test("a rig is added by a command that names its person's own lock, begun with the first", async () => {
  const w = world();
  const prevLang = current();
  try {
    // No lock of their own yet is no step of its own (as a phone's first grant): it is begun as the first is added.
    assert.equal(w.personal.root(SUB), null);
    assert.equal(w.rigs.value(WS).ownDeviceCount, undefined);
    w.rigs.touched(WS);
    assert.ok(w.invalidated.includes(`rigs ${WS}`));
    const made: any = await w.run(w.rigs.run(call("rig.add", { workspace: WS, name: "build-box" })));
    const root = w.personal.root(SUB)!;
    assert.equal(w.personal.standing(SUB), "member");
    assert.equal(w.rigs.value(WS).ownDeviceCount, 1);
    assert.deepEqual(w.cloudAsked, [{ method: "POST", path: `/v1/workspaces/${WS}/rigs/enrollments`, body: { name: "build-box", lang: prevLang } }]);
    assert.equal(made.install, `curl -fsSL https://x/install.sh | sh -s -- tok rig:${root}`);
    assert.equal(made.installWindows, `& (irm https://x/install.ps1) tok rig:${root}`);
    assert.equal(made.installDocker, `docker run x tok rig:${root}`);
    assert.equal(made.command, `stillfail station enroll https://x tok --rig ${root}`);
    // Security mode: the workspace lock's hash first, as a station's command has it; also forwards active UI language.
    w.lock.locked = true;
    setCurrent("en");
    const locked: any = await w.run(w.rigs.run(call("rig.add", { workspace: WS, name: "gpu" })));
    assert.deepEqual(w.cloudAsked[1], { method: "POST", path: `/v1/workspaces/${WS}/rigs/enrollments`, body: { name: "gpu", lang: "en" } });
    assert.equal(locked.install, `curl -fsSL https://x/install.sh | sh -s -- tok LOCKHASH rig:${root}`);
    assert.equal(locked.installDocker, `docker run x tok LOCKHASH rig:${root}`);
    assert.equal(locked.command, `stillfail station enroll https://x tok --lock LOCKHASH --rig ${root}`);
    // A web page keeps no key of their own lock.
    w.host.appKeys = false;
    const web = await w.runner.run(Effect.result(w.rigs.run(call("rig.add", { workspace: WS, name: "x" }))));
    assert.ok(Result.isFailure(web) && web.failure.code === "rig_app_only");
  } finally {
    setCurrent(prevLang);
    w.runner.shutdown();
  }
});

test("the topic: the cloud's list, with how the stations last said each rig is and the requests of their chats", async () => {
  const w = world();
  try {
    let v = w.rigs.value(WS);
    assert.equal(v.ownDeviceCount, undefined);
    assert.deepEqual([v.locked, v.app, v.personal], [false, true, "none"]);
    assert.deepEqual(v.rigs.map((r: any) => [r.name, r.mine, r.vouched, r.reached, r.known, r.open, r.code, r.grants, r.requests]), [
      ["build-box", true, true, null, false, false, shortCode(RIG), [], []],
      ["theirs", false, true, null, false, false, shortCode("bb".repeat(32)), [], []],
    ]);
    // One station heard the rig a while ago, the other since: the later says how it is; each says its own chats' asks.
    const grant = { request: "r1", station: ST2, session: "s", chat: "CHAT/1", title: "Fix CI", by: "lee@example.com", timeout: { kind: "idle", seconds: 3600 }, exp: 2000, until: 1500 };
    w.stations.get(ST1)!.rigs = [{ id: RIG, at: 100, reached: true, open: true, settings: 3, grants: [], requests: [{ id: "q1", session: "s1", chat: "CHAT/2", title: "A build", by: "kim@example.com", reason: "make", timeout: { kind: "fixed", seconds: 600 }, at: 50, status: "pending" }] }];
    w.stations.get(ST2)!.rigs = [{ id: RIG, at: 200, reached: true, open: false, settings: 4, grants: [grant], requests: [] }];
    await w.run(w.rigs.read(`${WS}/${ST1}`));
    w.rigs.heard(`${WS}/${ST2}`, "rigs", { workspace: WS, rigs: w.stations.get(ST2)!.rigs });
    w.rigs.heard(`${WS}/${ST2}`, "screens", { workspace: WS, rigs: [] });
    w.rigs.heard(`${WS}/${ST2}`, "rigs", { workspace: "another", rigs: [] });
    // (their devices are the `devices` topic's too)
    assert.deepEqual(w.invalidated, [`rigs ${WS}`, `devices ${WS}`, `rigs ${WS}`, `devices ${WS}`]);
    v = w.rigs.value(WS);
    const mine = v.rigs[0];
    assert.deepEqual([mine.reached, mine.known, mine.open], [true, true, false]);
    assert.deepEqual(mine.grants, [{ request: "r1", station: ST2, stationName: "nas", session: "s", chat: "CHAT/1", title: "Fix CI", by: "lee@example.com", timeoutKind: "idle", timeoutSeconds: 3600, exp: 2000, until: 1500 }]);
    assert.deepEqual(mine.requests, [{ id: "q1", station: `${WS}/${ST1}`, session: "s1", chat: "CHAT/2", title: "A build", by: "kim@example.com", reason: "make", timeoutKind: "fixed", timeoutSeconds: 600, at: 50, status: "pending" }]);
    // A station taken out of the workspace says nothing more.
    w.view.stations = [{ id: ST1, name: "willow" }];
    assert.deepEqual([w.rigs.value(WS).rigs[0].open, w.rigs.value(WS).rigs[0].grants], [true, []]);
    // Security mode: a rig counts once a station says its person signed for it.
    w.lock.locked = true;
    assert.equal(w.rigs.value(WS).rigs[0].vouched, false);
    w.rigs.heard(`${WS}/${ST1}`, "rigs", { workspace: WS, rigs: [{ id: RIG, at: 300, reached: true, vouched: true, open: false, grants: [], requests: [] }] });
    assert.equal(w.rigs.value(WS).rigs[0].vouched, true);
  } finally {
    w.runner.shutdown();
  }
});

test("what the rig's person signs here, the rig takes: a grant, 免批准, a grant taken back; another's rig they do not sign for", async () => {
  const w = world();
  const dir = mkdtempSync(join(tmpdir(), "core-rigs-"));
  let rig: Awaited<ReturnType<typeof createRigGrants>> | undefined;
  try {
    await w.run(w.personal.open(SUB, "turn it on"));
    // The rig, as it joined with the command: its person's lock pinned.
    const now = Math.floor(w.host.nowMs() / 1000);
    rig = await createRigGrants({
      path: join(dir, "grants.json"),
      self: { id: RIG, workspace: WS, owner: SUB, person: w.personal.root(SUB)! },
      nowMs: now * 1000,
    });
    const ask = { rig: RIG, name: "build-box", session: "sess", chat: "CHAT/1", title: "Fix CI", by: "lee@example.com" };
    const before = w.asks.n;
    await w.run(w.rigs.run(call("rig.decide", { station: `${WS}/${ST1}`, request: "r1", allow: true, timeoutKind: "fixed", timeoutSeconds: 7200, ask })));
    assert.equal(w.asks.n, before + 1, "the person is asked: their key is used");
    const sent = w.asked.at(-1)!;
    assert.deepEqual([sent.station, sent.method, sent.path, sent.body.allow], [ST1, "POST", "/rigs/requests/r1/decide", true]);
    assert.deepEqual(sent.body.signed.body, { v: 1, sub: SUB, ws: WS, rig: RIG, station: ST1, session: "sess", chat: "CHAT/1", request: "r1", title: "Fix CI", by: "lee@example.com", timeout: { kind: "fixed", seconds: 7200 }, at: now, exp: now + 7200 });
    // Over the wire as JSON, then to the rig by the chat's station.
    const wire = JSON.parse(JSON.stringify(sent.body));
    assert.deepEqual(await rig.grant(ST1, wire.signed, wire.chain), { until: now + 7200 });
    assert.equal(await rig.refusal(WS, ST1, "sess"), null);

    // Delegated child chat on ST2: card lives on ST1, signed body binds ST2 so ST2 brings it to the rig.
    const askChild = { rig: RIG, name: "build-box", station: ST2, session: "child-sess", chat: "CHAT/2", title: "Child CI", by: "lee@example.com" };
    await w.run(w.rigs.run(call("rig.decide", { station: `${WS}/${ST1}`, request: "r1-child", allow: true, timeoutKind: "fixed", timeoutSeconds: 3600, ask: askChild })));
    const sentChild = w.asked.at(-1)!;
    assert.deepEqual([sentChild.station, sentChild.path, sentChild.body.signed.body.station, sentChild.body.signed.body.session], [ST1, "/rigs/requests/r1-child/decide", ST2, "child-sess"]);
    const wireChild = JSON.parse(JSON.stringify(sentChild.body));
    assert.deepEqual(await rig.grant(ST2, wireChild.signed, wireChild.chain), { until: now + 3600 });
    assert.equal(await rig.refusal(WS, ST2, "child-sess"), null);

    // Refused: nothing signed, the person not asked.
    const quiet = w.asks.n;
    await w.run(w.rigs.run(call("rig.decide", { station: `${WS}/${ST1}`, request: "r2", allow: false, ask })));
    assert.deepEqual([w.asked.at(-1)!.path, w.asked.at(-1)!.body, w.asks.n], ["/rigs/requests/r2/decide", { allow: false }, quiet]);
    assert.throws(() => parseRig("rig.decide", { station: `${WS}/${ST1}`, request: "r3", allow: true, timeoutKind: "idle", timeoutSeconds: 45, ask }), /timeout must be idle or fixed/);

    // 免批准: to every station at once (one that is away does not hold it up), numbered after the settings known.
    w.stations.get(ST1)!.up = false;
    await w.run(w.rigs.run(call("rig.setOpen", { workspace: WS, rig: RIG, open: true })));
    const settings = w.asked.filter((a) => a.path === `/rigs/${RIG}/settings`);
    assert.deepEqual(settings.map((a) => a.station).sort(), [ST1, ST2]);
    await rig.settings(JSON.parse(JSON.stringify(settings[0]!.body.signed)), settings[0]!.body.chain);
    assert.equal(await rig.open(), true);
    await w.run(w.rigs.run(call("rig.setOpen", { workspace: WS, rig: RIG, open: false })));
    await rig.settings(JSON.parse(JSON.stringify(w.asked.filter((a) => a.path === `/rigs/${RIG}/settings`).at(-1)!.body.signed)));
    assert.equal(await rig.open(), false, "the later settings are the newer ones");
    // Reached by none: said, nothing lost for good (the person asks again).
    w.stations.get(ST2)!.up = false;
    const away = await w.runner.run(Effect.result(w.rigs.run(call("rig.setOpen", { workspace: WS, rig: RIG, open: true }))));
    assert.ok(Result.isFailure(away) && away.failure.code === "rig_no_station");
    w.stations.get(ST1)!.up = true;
    w.stations.get(ST2)!.up = true;

    // Taken back: through the chat's own station, on what is signed; the rig ends it.
    await w.run(w.rigs.run(call("rig.revoke", { workspace: WS, rig: RIG, request: "r1", station: ST1 })));
    const revoke = w.asked.at(-1)!;
    assert.deepEqual([revoke.station, revoke.path, revoke.body.rig], [ST1, "/rigs/requests/r1/revoke", RIG]);
    await rig.revoke(JSON.parse(JSON.stringify(revoke.body.signed)), revoke.body.chain);
    assert.deepEqual(await rig.takeEnded(), ["r1 revoked"]);
    assert.match((await rig.refusal(WS, ST1, "sess"))!, /no grant/);

    // Another person's rig: nothing is signed for it here.
    for (const c of [call("rig.setOpen", { workspace: WS, rig: "bb".repeat(32), open: true }), call("rig.revoke", { workspace: WS, rig: "bb".repeat(32), request: "x", station: ST1 }), call("rig.decide", { station: `${WS}/${ST1}`, request: "r9", allow: true, ask: { ...ask, rig: "bb".repeat(32) } })]) {
      const r = await w.runner.run(Effect.result(w.rigs.run(c)));
      assert.ok(Result.isFailure(r) && r.failure.code === "rig_not_owner");
    }
  } finally {
    await rig?.close();
    w.runner.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a station's mode: made one that only runs tasks by asking it first, then the cloud; whole again by its person's signature, then the cloud", async () => {
  const w = world();
  const dir = mkdtempSync(join(tmpdir(), "core-rigs-"));
  let rig: Awaited<ReturnType<typeof createRigGrants>> | undefined;
  try {
    // Only tasks: the station itself is told first (by this device, with the lock to pin: begun here, there being
    // none yet), then the cloud lists it so.
    await w.run(w.rigs.run(call("rig.setMode", { workspace: WS, station: ST2, mode: "tasks" })));
    const root = w.personal.root(SUB)!;
    assert.deepEqual(w.asked, [{ station: ST2, method: "POST", path: "/mode", body: { mode: "tasks", person: root } }]);
    assert.deepEqual(w.cloudAsked, [{ method: "PATCH", path: `/v1/workspaces/${WS}/stations/${ST2}`, body: { mode: "tasks" } }]);
    // The station not reached: the cloud is not asked, so nothing lists it as what it is not.
    w.stations.get(ST2)!.up = false;
    const away = await w.runner.run(Effect.result(w.rigs.run(call("rig.setMode", { workspace: WS, station: ST2, mode: "tasks" }))));
    assert.ok(Result.isFailure(away));
    assert.equal(w.cloudAsked.length, 1);
    w.stations.get(ST2)!.up = true;

    // Whole again: its person's alone to sign, carried by a station to the rig, which takes it; then the cloud.
    const theirs = await w.runner.run(Effect.result(w.rigs.run(call("rig.setMode", { workspace: WS, station: "bb".repeat(32), mode: "full" }))));
    assert.ok(Result.isFailure(theirs) && theirs.failure.code === "rig_not_owner");
    w.asked.length = 0;
    const before = w.asks.n;
    await w.run(w.rigs.run(call("rig.setMode", { workspace: WS, station: RIG, mode: "full" })));
    assert.equal(w.asks.n, before + 1, "the person is asked: their key is used");
    const sent = w.asked.find((a) => a.path === `/rigs/${RIG}/full`)!;
    assert.equal(sent.method, "POST");
    assert.deepEqual(w.cloudAsked.at(-1), { method: "PATCH", path: `/v1/workspaces/${WS}/stations/${RIG}`, body: { mode: "full" } });
    const now = Math.floor(w.host.nowMs() / 1000);
    rig = await createRigGrants({
      path: join(dir, "grants.json"),
      self: { id: RIG, workspace: WS, owner: SUB, person: root },
      nowMs: now * 1000,
    });
    const wire = JSON.parse(JSON.stringify(sent.body));
    assert.deepEqual((await rig.full(wire.signed, wire.chain)).body, { v: 1, sub: SUB, ws: WS, rig: RIG, at: now });
    assert.throws(() => parseRig("rig.setMode", { workspace: WS, station: RIG, mode: "half" }));
  } finally {
    await rig?.close();
    w.runner.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security mode: the rig's code compared, then signed for with the key the workspace's lock knows this person by", async () => {
  const w = world();
  try {
    await w.run(w.personal.open(SUB, "turn it on"));
    w.lock.locked = true;
    const vouch = (code: string) => w.runner.run(Effect.result(w.rigs.run(call("rig.vouch", { workspace: WS, rig: RIG, code }))));
    const wrong = await vouch("AAA-AAA");
    assert.ok(Result.isFailure(wrong) && wrong.failure.code === "rig_wrong_code");
    // A device that signs nothing in this workspace's lock.
    const unsigned = await vouch(shortCode(RIG));
    assert.ok(Result.isFailure(unsigned) && unsigned.failure.code === "lock_no_signer");
    // One of their own devices in the lock: its lock key, the person not asked.
    w.lock.as = "lock";
    const before = w.asks.n;
    assert.ok(Result.isSuccess(await vouch(shortCode(RIG).toLowerCase())));
    const adds = w.asked.filter((a) => a.path === `/rigs/${RIG}/add`);
    assert.deepEqual(adds.map((a) => a.station).sort(), [ST1, ST2]);
    assert.deepEqual([adds[0]!.body.signed.sig.key, adds[0]!.body.signed.body.sub, adds[0]!.body.signed.body.ws, adds[0]!.body.signed.body.rig, w.asks.n], ["ed25519:lockkey", SUB, WS, RIG, before]);
    // Bound to their own lock there: a key on it, the person asked.
    w.lock.as = "person";
    assert.ok(Result.isSuccess(await vouch(shortCode(RIG))));
    assert.equal(w.asks.n, before + 1);
    assert.notEqual(w.asked.at(-1)!.body.signed.sig.key, "ed25519:lockkey");
  } finally {
    w.runner.shutdown();
  }
});

test("security mode: the add names the workspace lock's entry, which the rig takes from what its person's own lock signed (FB-45)", async () => {
  const w = world();
  const dir = mkdtempSync(join(tmpdir(), "core-rig-pin-"));
  let rig: Awaited<ReturnType<typeof createRigGrants>> | undefined;
  try {
    await w.run(w.personal.open(SUB, "turn it on"));
    const root = w.personal.root(SUB)!;
    w.lock.locked = true;
    w.lock.pin = "ab".repeat(32);
    rig = await createRigGrants({ path: join(dir, "grants.json"), self: { id: RIG, workspace: WS, owner: SUB, person: root }, nowMs: w.host.nowMs() });
    const vouch = () => w.runner.run(Effect.result(w.rigs.run(call("rig.vouch", { workspace: WS, rig: RIG, code: shortCode(RIG) }))));
    const sent = () => JSON.parse(JSON.stringify(w.asked.filter((a) => a.path === `/rigs/${RIG}/add`).at(-1)!.body));
    // Bound to their own lock: the add a key on it signed, naming the entry, their lock with it; the rig names it.
    w.lock.as = "person";
    assert.ok(Result.isSuccess(await vouch()));
    const person = sent();
    assert.equal(person.signed.body.lock, w.lock.pin);
    assert.ok(Array.isArray(person.chain) && person.chain.length > 0, "their own lock with it");
    assert.equal(person.pin, undefined);
    assert.equal(await rig.added(person.signed, person.pin, person.chain), w.lock.pin);
    // Signing in the workspace's lock (its lock key, which the rig does not judge): their own lock's `pin` beside it,
    // the person asked for that once; the add alone names nothing to the rig.
    w.lock.as = "lock";
    const before = w.asks.n;
    assert.ok(Result.isSuccess(await vouch()));
    const viaLock = sent();
    assert.equal(viaLock.signed.sig.key, "ed25519:lockkey");
    assert.equal(viaLock.signed.body.lock, w.lock.pin);
    assert.deepEqual(viaLock.pin.body, viaLock.signed.body, "the same statement, signed on their own lock");
    assert.notEqual(viaLock.pin.sig.key, "ed25519:lockkey");
    assert.equal(w.asks.n, before + 1);
    assert.equal(await rig.added(viaLock.pin, null, viaLock.chain), w.lock.pin, "their own lock's statement names it");
    // Not on its person's own lock (a lock begun on another device of theirs): refused before anything is sent, saying
    // where on this device it joins it, so the rig is not marked checked without what it pins by; on it again, sent.
    const adds = () => w.asked.filter((a) => a.path === `/rigs/${RIG}/add`).length;
    const sentBefore = adds();
    (w.personal as any).standing = () => "outside";
    const outside = await vouch();
    assert.ok(Result.isFailure(outside) && outside.failure.code === "personal_outside" && outside.failure.message === t("core-misc.personal.outsideSafe"), JSON.stringify(outside));
    assert.equal(adds(), sentBefore, "nothing sent while it is not on its own lock");
    delete (w.personal as any).standing;
    assert.ok(Result.isSuccess(await vouch()));
    assert.equal(adds(), sentBefore + 2, "sent to both stations once on it again");
    assert.ok(sent().pin !== undefined && Array.isArray(sent().chain), JSON.stringify(sent()));
    // None held on here: no entry named, nothing more asked.
    w.lock.pin = null;
    const none = w.asks.n;
    assert.ok(Result.isSuccess(await vouch()));
    assert.deepEqual([sent().signed.body.lock, sent().pin, w.asks.n], [undefined, undefined, none]);
  } finally {
    await rig?.close();
    w.runner.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("devices: a whole station's added there; a rig's signed by its person and taken by the rig; granted alone, 免批准 on one; one list", async () => {
  const w = world();
  const dir = mkdtempSync(join(tmpdir(), "core-devices-"));
  let rig: Awaited<ReturnType<typeof createRigGrants>> | undefined;
  try {
    await w.run(w.personal.open(SUB, "turn it on"));
    const now = Math.floor(w.host.nowMs() / 1000);
    rig = await createRigGrants({
      path: join(dir, "grants.json"),
      self: { id: RIG, workspace: WS, owner: SUB, person: w.personal.root(SUB)! },
      nowMs: now * 1000,
    });
    const devices = new Devices({
      host: w.host, store: { invalidate: (topic: any) => void w.invalidated.push(`${topic.topic} ${topic.workspace}`) } as any,
      rigs: () => w.rigs, personal: () => w.personal, subOf: () => SUB, emailOf: () => "pat@example.com", view: () => w.view,
      call: (station, method, path, body) => Effect.sync(() => (w.asked.push({ station: station.station, method, path, body }), method === "GET" ? { workspace: WS, devices: [], phones: [] } : { ok: true, delivered: true })),
    });
    const dcall = (name: string, params: unknown) => parseDevice(name, params)!;
    // On a whole station: asked of that station, which keeps it (no signature).
    await w.run(devices.run(dcall("device.add", { workspace: WS, station: ST1, name: "cam", kind: "tcp", target: "10.0.0.5:554" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices", body: { name: "cam", kind: "tcp", target: "10.0.0.5:554" } });
    assert.throws(() => parseDevice("device.add", { workspace: WS, station: ST1, name: "x", kind: "usb", target: "a" }), /kind/);
    const bad = await w.runner.run(Effect.result(devices.run(dcall("device.add", { workspace: WS, station: ST1, name: "x", kind: "tcp", target: "nohost" }))));
    assert.ok(Result.isFailure(bad));
    // On the rig: signed by its person, carried by a station; the rig takes it.
    await w.run(devices.run(dcall("device.add", { workspace: WS, station: RIG, name: "board", kind: "serial", target: "/dev/ttyUSB0", baud: 9600 })));
    const added = w.asked.at(-1)!;
    assert.equal(added.path, `/rigs/${RIG}/devices`);
    await rig.device(JSON.parse(JSON.stringify(added.body.signed)), JSON.parse(JSON.stringify(added.body.chain)));
    const board = (await rig.devices())[0]!;
    assert.deepEqual([board.name, board.kind, board.target, board.baud], ["board", "serial", "/dev/ttyUSB0", 9600]);
    // Another's rig: not theirs to attach to.
    const theirs = await w.runner.run(Effect.result(devices.run(dcall("device.add", { workspace: WS, station: "bb".repeat(32), name: "x", kind: "tcp", target: "a:1" }))));
    assert.ok(Result.isFailure(theirs) && theirs.failure.code === "rig_not_owner");
    // The stations say what is attached: one list, whose each is.
    devices.heard(`${WS}/${ST1}`, "devices", { workspace: WS, devices: [{ id: "0123456789abcdef", name: "cam", kind: "tcp", target: "10.0.0.5:554", owner: SUB, owner_email: "pat@example.com", owner_name: "Pat" }], phones: [] });
    w.rigs.heard(`${WS}/${ST2}`, "rigs", { workspace: WS, rigs: [{ id: RIG, at: 10, reached: true, open: false, settings: 0, devices: [{ ...board, open: false, settings: 0 }], grants: [], requests: [{ id: "q1", session: "s1", chat: "CHAT/9", title: "Flash it", by: "lee@example.com", reason: "flash", timeout: { kind: "idle", seconds: 3600 }, at: 5, status: "pending", device: board.id, deviceName: "board" }] }] });
    const v = devices.value(WS);
    assert.deepEqual(v.devices.map((d: any) => [d.name, d.via, d.stationName, d.mine, d.open]), [["cam", "station", "willow", true, true], ["board", "rig", "build-box", true, false]]);
    assert.deepEqual(v.devices[1].requests.map((q: any) => [q.id, q.station]), [["q1", `${WS}/${ST2}`]]);
    // (the rig's own row does not list a request for one of its devices)
    assert.deepEqual(w.rigs.value(WS).rigs[0].requests, []);
    // A chat's grant of the device alone: what is signed names it, and the rig lets that chat reach it, not run tasks.
    const ask = { rig: RIG, name: "build-box", session: "s1", chat: "CHAT/9", title: "Flash it", by: "lee@example.com", device: board.id, deviceName: "board" };
    await w.run(w.rigs.run(call("rig.decide", { station: `${WS}/${ST2}`, request: "q1", allow: true, timeoutKind: "fixed", timeoutSeconds: 600, ask })));
    const decided = JSON.parse(JSON.stringify(w.asked.at(-1)!.body));
    assert.equal(decided.signed.body.device, board.id);
    await rig.grant(ST2, decided.signed, decided.chain);
    assert.equal(await rig.deviceRefusal(WS, ST2, "s1", board.id), null);
    assert.notEqual(await rig.refusal(WS, ST2, "s1"), null);
    // 免批准 on the device alone.
    await w.run(devices.run(dcall("device.setOpen", { workspace: WS, station: RIG, device: board.id, open: true })));
    await rig.settings(JSON.parse(JSON.stringify(w.asked.at(-1)!.body.signed)));
    assert.equal((await rig.view())!.devices[0]!.open, true);
    assert.equal(await rig.open(), false);
    // Taken off: signed as removed; a whole station's, asked of it.
    await w.run(devices.run(dcall("device.remove", { workspace: WS, station: RIG, device: board.id })));
    await rig.device(JSON.parse(JSON.stringify(w.asked.at(-1)!.body.signed)));
    assert.deepEqual(await rig.devices(), []);
    await w.run(devices.run(dcall("device.remove", { workspace: WS, station: ST1, device: "0123456789abcdef" })));
    assert.deepEqual([w.asked.at(-1)!.method, w.asked.at(-1)!.path], ["DELETE", "/devices/0123456789abcdef"]);

    // AirPlay device calls: scan, install, multi-step pair, add with pairId, rebindPair, and view metadata passthrough.
    await w.run(devices.run(dcall("device.scan", { workspace: WS, station: ST1, kind: "airplay", timeoutMs: 3000, host: "192.168.1.50" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/scan", body: { kind: "airplay", timeoutMs: 3000, host: "192.168.1.50" } });
    await w.run(devices.run(dcall("device.installAirplay", { workspace: WS, station: ST1 })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/airplay/install", body: {} });
    await w.run(devices.run(dcall("device.pairStart", { workspace: WS, station: ST1, identifier: "AA:BB:CC:DD:EE:FF", address: "192.168.1.50", name: "Living Room", model: "Apple TV 4K", protocols: ["airplay", "companion"] })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/pair/start", body: { identifier: "AA:BB:CC:DD:EE:FF", address: "192.168.1.50", name: "Living Room", model: "Apple TV 4K", protocols: ["airplay", "companion"] } });
    await w.run(devices.run(dcall("device.pairFinish", { workspace: WS, station: ST1, pairId: "pair-1", pin: "1234" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/pair/finish", body: { pairId: "pair-1", pin: "1234" } });
    await w.run(devices.run(dcall("device.pairCancel", { workspace: WS, station: ST1, pairId: "pair-1" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/pair/cancel", body: { pairId: "pair-1" } });
    await w.run(devices.run(dcall("device.add", { workspace: WS, station: ST1, name: "Living Room TV", kind: "airplay", target: "AA:BB:CC:DD:EE:FF", model: "Apple TV 4K", protocols: ["airplay", "companion"], paired: true, pairId: "pair-1" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices", body: { name: "Living Room TV", kind: "airplay", target: "AA:BB:CC:DD:EE:FF", model: "Apple TV 4K", protocols: ["airplay", "companion"], paired: true, pairId: "pair-1" } });
    await w.run(devices.run(dcall("device.rebindPair", { workspace: WS, station: ST1, device: "0123456789abcdef", pairId: "pair-2" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/0123456789abcdef/pair", body: { pairId: "pair-2" } });
    devices.heard(`${WS}/${ST1}`, "devices", {
      workspace: WS,
      devices: [{ id: "fedcba9876543210", name: "Living Room TV", kind: "airplay", target: "AA:BB:CC:DD:EE:FF", model: "Apple TV 4K", protocols: ["airplay", "companion"], paired: true, owner: SUB, owner_email: "pat@example.com", owner_name: "Pat" }],
      phones: [],
    });
    const ap = devices.value(WS).devices.find((x: any) => x.id === "fedcba9876543210");
    assert.deepEqual([ap?.kind, ap?.model, ap?.protocols, ap?.paired], ["airplay", "Apple TV 4K", ["airplay", "companion"], true]);

    // Android TV device calls: scan, pairStart/pairFinish with ADB port/mode options, add with pairId, rebindPair, and view metadata passthrough.
    await w.run(devices.run(dcall("device.scan", { workspace: WS, station: ST1, kind: "android_tv", timeoutMs: 2500, host: "192.168.1.52" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/scan", body: { kind: "android_tv", timeoutMs: 2500, host: "192.168.1.52" } });
    await w.run(devices.run(dcall("device.pairStart", { workspace: WS, station: ST1, kind: "android_tv", identifier: "192.168.1.52", address: "192.168.1.52", name: "Shield TV", model: "NVIDIA Shield TV", protocols: ["atv_remote", "adb"], adbPort: 41234, pairPort: 37123, adbMode: "tls_wireless" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/pair/start", body: { kind: "android_tv", identifier: "192.168.1.52", address: "192.168.1.52", name: "Shield TV", model: "NVIDIA Shield TV", protocols: ["atv_remote", "adb"], adbPort: 41234, pairPort: 37123, adbMode: "tls_wireless" } });
    await w.run(devices.run(dcall("device.pairFinish", { workspace: WS, station: ST1, pairId: "atv_pair-1", pin: "123456", pairPort: 37123, adbPort: 41234 })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices/pair/finish", body: { pairId: "atv_pair-1", pin: "123456", pairPort: 37123, adbPort: 41234 } });
    await w.run(devices.run(dcall("device.add", { workspace: WS, station: ST1, name: "Shield TV", kind: "android_tv", target: "192.168.1.52", model: "NVIDIA Shield TV", protocols: ["atv_remote", "adb"], paired: true, pairId: "atv_pair-1" })));
    assert.deepEqual(w.asked.at(-1), { station: ST1, method: "POST", path: "/devices", body: { name: "Shield TV", kind: "android_tv", target: "192.168.1.52", model: "NVIDIA Shield TV", protocols: ["atv_remote", "adb"], paired: true, pairId: "atv_pair-1" } });
    devices.heard(`${WS}/${ST1}`, "devices", {
      workspace: WS,
      devices: [{ id: "1234567890abcdef", name: "Shield TV", kind: "android_tv", target: "192.168.1.52", model: "NVIDIA Shield TV", protocols: ["atv_remote", "adb"], paired: true, owner: SUB, owner_email: "pat@example.com", owner_name: "Pat" }],
      phones: [],
    });
    const atv = devices.value(WS).devices.find((x: any) => x.id === "1234567890abcdef");
    assert.deepEqual([atv?.kind, atv?.model, atv?.protocols, atv?.paired], ["android_tv", "NVIDIA Shield TV", ["atv_remote", "adb"], true]);
  } finally {
    await rig?.close();
    w.runner.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rigs.join signs a well-formed JoinBody and forwards it through a station of the source workspace; rigs.person returns the personal lock root", async () => {
  const w = world();
  try {
    const root = await w.run(w.rigs.person(SUB, WS));
    assert.equal(root, w.personal.root(SUB));
    const lockHash = "cc".repeat(32);
    await w.run(w.rigs.join(WS, RIG, "ws2", "enroll-tok-9", lockHash));
    const sent = w.asked.find((a) => a.path === `/rigs/${RIG}/join`);
    assert.ok(sent !== undefined);
    assert.equal(sent!.method, "POST");
    assert.equal(wellFormed("join", sent!.body.signed), true);
    assert.equal(sent!.body.signed.body.ws, "ws2");
    assert.equal(sent!.body.signed.body.rig, RIG);
    assert.equal(sent!.body.signed.body.token, "enroll-tok-9");
    assert.equal(sent!.body.signed.body.lock, lockHash);
    // Rejects another user's rig.
    const notMine = await w.runner.run(Effect.result(w.rigs.join(WS, "bb".repeat(32), "ws2", "tok", null)));
    assert.ok(Result.isFailure(notMine) && notMine.failure.code === "rig_not_owner");
    // Rejects malformed join body (empty token or bad lock).
    assert.equal(wellFormed("join", { ...sent!.body.signed, body: { ...sent!.body.signed.body, token: "" } }), false);
    assert.equal(wellFormed("join", { ...sent!.body.signed, body: { ...sent!.body.signed.body, lock: "not-hex" } }), false);
  } finally {
    w.runner.shutdown();
  }
});

test("a rig added where none of pat's lock is known: fails closed with unanswered station names when Cloud is down, succeeds via Cloud CAS when Cloud confirms empty (FB-126)", async () => {
  // (two stations of theirs, one offline, the other keeping none)
  const up = { other: false };
  const cloudState = { down: true };
  const w = world({
    read: () => Effect.succeed([]),
    answered: () => up.other,
    unanswered: () => (up.other ? [] : ["OtherWS (offline-box)"]),
    bring: () => Effect.succeed(1),
  } as never, cloudState);
  try {
    const r = await w.runner.run(Effect.result(w.rigs.run(call("rig.add", { workspace: WS, name: "build-box" }))));
    assert.ok(
      Result.isFailure(r)
        && r.failure.code === "personal_unknown"
        && r.failure.message === t("core-misc.personal.unknownStations", { stations: "OtherWS (offline-box)" }),
      JSON.stringify(r),
    );
    assert.equal(w.personal.root(SUB), null, "no lock begun while Cloud is down");
    assert.equal(w.asks.n, 0, "nobody asked");
    // Cloud reachable and confirms `entries: []` even while the other station remains offline (FB-126): succeeds.
    cloudState.down = false;
    await w.run(w.rigs.run(call("rig.add", { workspace: WS, name: "build-box" })));
    assert.equal(w.personal.standing(SUB), "member");
  } finally {
    w.runner.shutdown();
  }
});

test("a coded 504 rig.noAnswer is kept instead of rig_no_station, while 200 and 4xx still win and uncoded 504 falls back", async () => {
  const w = world();
  try {
    const coded504 = () => Effect.fail(httpError(504, { error: "the rig did not answer", errorCode: { key: "station.refused.rig.noAnswer" } }));
    // 1. Coded 504 on ST1 + offline ST2 => preserves coded 504 (rig.noAnswer) instead of rig_no_station.
    w.stations.get(ST1)!.answer = coded504;
    w.stations.get(ST2)!.up = false;
    const r1 = await w.runner.run(Effect.result(w.rigs.run(call("rig.log", { workspace: WS, rig: RIG }))));
    assert.ok(Result.isFailure(r1) && r1.failure.status === 504 && r1.failure.coded?.key === "station.refused.rig.noAnswer", JSON.stringify(r1));
    // 2. Coded 504 on ST1 + 200 on ST2 => 200 wins.
    w.stations.get(ST2)!.up = true;
    const r2 = await w.runner.run(Effect.result(w.rigs.run(call("rig.log", { workspace: WS, rig: RIG }))));
    assert.ok(Result.isSuccess(r2), JSON.stringify(r2));
    // 3. Coded 504 on ST1 + 403 on ST2 => 4xx wins over coded 504.
    w.stations.get(ST2)!.answer = () => Effect.fail(httpError(403, { error: "not yours" }));
    const r3 = await w.runner.run(Effect.result(w.rigs.run(call("rig.log", { workspace: WS, rig: RIG }))));
    assert.ok(Result.isFailure(r3) && r3.failure.status === 403, JSON.stringify(r3));
    // 4. Uncoded 504 on ST1 + offline ST2 => falls back to rig_no_station.
    w.stations.get(ST1)!.answer = () => Effect.fail(httpError(504, { error: "gateway timeout" }));
    w.stations.get(ST2)!.answer = undefined;
    w.stations.get(ST2)!.up = false;
    const r4 = await w.runner.run(Effect.result(w.rigs.run(call("rig.log", { workspace: WS, rig: RIG }))));
    assert.ok(Result.isFailure(r4) && r4.failure.code === "rig_no_station", JSON.stringify(r4));
    // 5. Status-less coded handshake refusal on ST1 + coded 504 on ST2 => coded 504 wins (parity with Pion).
    const handshakeCoded = () => {
      const e = new CoreError("lock_unconfirmed", "lock at odds");
      e.coded = { key: "station.refused.lock.atOdds" };
      return Effect.fail(e);
    };
    w.stations.get(ST1)!.answer = handshakeCoded;
    w.stations.get(ST2)!.answer = coded504;
    const r5 = await w.runner.run(Effect.result(w.rigs.run(call("rig.log", { workspace: WS, rig: RIG }))));
    assert.ok(Result.isFailure(r5) && r5.failure.status === 504 && r5.failure.coded?.key === "station.refused.rig.noAnswer", JSON.stringify(r5));
    // 6. Status-less coded handshake refusal on ST1 + offline ST2 => falls back to rig_no_station.
    w.stations.get(ST2)!.answer = undefined;
    w.stations.get(ST2)!.up = false;
    const r6 = await w.runner.run(Effect.result(w.rigs.run(call("rig.log", { workspace: WS, rig: RIG }))));
    assert.ok(Result.isFailure(r6) && r6.failure.code === "rig_no_station", JSON.stringify(r6));
  } finally {
    w.runner.shutdown();
  }
});
