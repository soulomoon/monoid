// Wave 6A offline device explicit PAKE-anchored new-root recovery (`lock.adoptNewRoot` & `LockView.replacedGenesis`):
// verifies fail-closed automatic reads, O(stations) replacement detection (including refusal heads, permanently dead
// old stations, and Pion stations omitting `"told"`), pure zero-disclosure two-Core PAKE workspace-root confirmation
// (zero writes on approver, zero personal-lock/vault escalation, unadmitted devices entering standard `lock.pair`),
// exact moved-workspace body verification (`bodyRefused(...).why === null` + `lackingOf === []`), Pion same-genesis
// log+body sync without short-circuit, own-personal-lock persistence parity, and fail-closed security rejections.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { ed25519 } from "@noble/curves/ed25519.js";
import { t } from "../src/i18n.ts";
import { STORAGE_KEY } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { CoreError, HostError } from "../src/error.ts";
import { hooks } from "../src/core/execute.ts";
import { type Entry, type Head, Signer, entryHash, next, signedBytes } from "../src/lock.ts";
import { bodyHash, wsTag } from "../src/lock-moved.ts";
import { HostWire } from "../src/station/wire.ts";
import { hex } from "../src/util.ts";
import { held, inForceOf, movedHere, movedRootHeads, read, refusedAgain, safeNow } from "../src/views/lock.ts";
import { dialer, serveTrusted } from "../src/views/pair.ts";
import { account, nowS } from "./helpers.ts";
import { ME, PHONE, genesis as wsGenesis, grant, pipe, rig } from "./lock-rig.ts";

const S1 = "11".repeat(32);
const S2 = "22".repeat(32);
const S3 = "33".repeat(32);
const DEV_A = "ee".repeat(32);
const ROGUE = "dd".repeat(32);

function makeSigner(byte: number) {
  const seed = new Uint8Array(32).fill(byte);
  return {
    id: `ed25519:${hex(ed25519.getPublicKey(seed))}`,
    signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)),
  };
}

function signEntry(signer: { id: string; signBytes(b: Uint8Array): string }, base: Omit<Entry, "sig">): Entry {
  return { ...base, sig: { key: signer.id, alg: "Ed25519", sig: signer.signBytes(signedBytes(entryHash(base))) } };
}

function headOf(chain: readonly Entry[]): Head {
  return { seq: chain.length - 1, hash: entryHash(chain[chain.length - 1]!), genesis: entryHash(chain[0]!) };
}

type FakeStationMode =
  | { kind: "admit"; chain: Entry[]; pion?: boolean; logs?: { genesis: string; entries: Entry[] }[]; bodies?: unknown[] }
  | { kind: "refuse"; head: Head | null; left?: { approvers: string[]; apps: boolean; first: boolean; v: number }; coded?: CoreError["coded"] }
  | { kind: "empty"; pion?: boolean }
  | { kind: "offline" };

function meshWithSign(device: string) {
  return Effect.succeed({
    deviceId: () => device,
    sign: () => ({ publicKey: new Uint8Array(32), signature: new Uint8Array(64) }),
    link: () => Effect.fail(new CoreError("unsupported", "this fixture has no mesh")),
  } as never);
}

interface SharedCluster {
  g: ReturnType<typeof grant>;
  stationsB: Map<string, FakeStationMode>;
  stationsA: Map<string, FakeStationMode>;
  probeCountsB: Map<string, number>;
  rA: Awaited<ReturnType<typeof rig>>;
  rB: Awaited<ReturnType<typeof rig>>;
  oldChain: Entry[];
  oldGenesis: string;
  newChain: Entry[];
  newGenesis: string;
  newSigner: Signer;
  newMovedLogs?: { genesis: string; entries: Entry[] }[];
  newMovedBodies?: unknown[];
  newRootSigner: { id: string; signBytes(b: Uint8Array): string };
  newPersonalRoot: string;
  asksA: string[];
  setAskCancelA: (cancel: boolean) => void;
  setCloudOverrideB: (fn: ((method: string, path: string) => unknown) | null) => void;
  runReadA: () => Promise<void>;
  runReadB: () => Promise<void>;
  lockTopicB: () => Promise<any>;
  promptsA: () => Promise<any>;
  helloCaptured: Map<string, Record<string, unknown>>;
  laterCaptured: Map<string, Record<string, unknown>>;
  setPeerOverride: (fn: ((id: string, there: Awaited<ReturnType<typeof pipe>>[1]) => void) | null) => void;
  cleanup: () => void;
}

function installStationInterceptor(
  r: Awaited<ReturnType<typeof rig>>,
  stations: Map<string, FakeStationMode>,
  probeCounts?: Map<string, number>,
  onPost?: (id: string, body: Record<string, unknown>) => void,
) {
  const inner = r.core.inner;
  const originalCall = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id !== undefined && stations.has(id) && path.startsWith("/lock")) {
      return Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        const waits = hooks.lockWaiting?.(inner, ws, id);
        if (waits) return Effect.fail(waits);
        probeCounts?.set(id, (probeCounts.get(id) ?? 0) + 1);
        const mode = stations.get(id)!;
        if (mode.kind === "offline") return Effect.fail(new CoreError("network", "station unreachable"));
        if (mode.kind === "refuse") {
          const told = { ...(mode.left ? { left: mode.left } : {}), ...(mode.coded ? { coded: mode.coded } : {}) };
          const err = hooks.lockRefused?.(inner, ws, id, mode.head, Object.keys(told).length > 0 ? told : undefined)
            ?? new CoreError("lock_unconfirmed", "refused");
          return Effect.fail(err);
        }
        const serves = (mode.kind === "admit" || mode.kind === "empty") && mode.pion
          ? ["person", "device-keys", "devices", "forks", "bodies", "heads", "builds"]
          : ["person", "devices", "told", "bodies", "logs", "builds"];
        if (method === "POST" && path === "/lock") {
          const payload = (body ?? {}) as Record<string, unknown>;
          onPost?.(id, payload);
          const incoming = Array.isArray(payload.entries) ? (payload.entries as Entry[]) : [];
          if (mode.kind === "admit" && incoming.length > 0) {
            const cur = mode.chain;
            const last = incoming[incoming.length - 1]!;
            if (last.seq >= cur.length && incoming[0]!.seq <= cur.length) {
              mode.chain = [...cur.slice(0, incoming[0]!.seq), ...incoming];
            }
          }
          return Effect.succeed({ head: mode.kind === "admit" ? headOf(mode.chain) : null });
        }
        if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
          if (mode.kind === "empty") return Effect.succeed({ head: null, entries: [], serves });
          const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
          return Effect.succeed({ head: headOf(mode.chain), entries: mode.chain.filter((e) => e.seq > after), serves });
        }
        if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
        if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies: mode.kind === "admit" ? (mode.bodies ?? []) : [], lacking: [] });
        if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: mode.kind === "admit" ? (mode.logs ?? []) : [] });
        if (method === "GET" && path === "/lock/heads") {
          const logs = mode.kind === "admit" ? (mode.logs ?? []) : [];
          const bodies = mode.kind === "admit" ? (mode.bodies ?? []) : [];
          return Effect.succeed({
            logs: logs.map((l) => [l.genesis, entryHash(l.entries[l.entries.length - 1]!)]),
            bodies: bodies.map((b) => bodyHash(b)).filter((h): h is string => h !== null),
            lacking: [],
          });
        }
        if (method === "POST" && path === "/lock/given") {
          const want = (body ?? {}) as { logs?: string[]; bodies?: string[] };
          const wantLogs = new Set(Array.isArray(want.logs) ? want.logs : []);
          const wantBodies = new Set(Array.isArray(want.bodies) ? want.bodies : []);
          const logs = mode.kind === "admit" ? (mode.logs ?? []).filter((l) => wantLogs.has(l.genesis)) : [];
          const bodies = mode.kind === "admit" ? (mode.bodies ?? []).filter((b) => { const h = bodyHash(b); return h !== null && wantBodies.has(h); }) : [];
          return Effect.succeed({ chains: logs, bodies });
        }
        if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
        return Effect.fail(new CoreError("http_404", "no route", 404));
      });
    }
    return (originalCall as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
}

function buildMovedPayload(
  ws: string,
  signer: { id: string; signBytes(b: Uint8Array): string },
  rootSigner: { id: string; signBytes(b: Uint8Array): string },
  gKeys: unknown,
  stationIds: string[],
  devices: { key: string; id: string; label: string; sign_key?: string }[],
  saltOffset: number,
  extraMembers: { sub: string; email: string; lock: string; role: string }[] = [],
  preMoveExtraDevices: Record<string, unknown>[] = [],
) {
  const firstDev = devices[0]!;
  const p0 = signEntry(rootSigner, next("person:s1", null, 1000, "genesis", {
    sub: "s1",
    device: { key: firstDev.key, id: firstDev.id, label: firstDev.label, ...(firstDev.sign_key ? { sign_key: firstDev.sign_key } : {}) },
  }));
  const pRoot = entryHash(p0);
  const pChain: Entry[] = [p0];
  for (let i = 1; i < devices.length; i++) {
    const dev = devices[i]!;
    pChain.push(signEntry(rootSigner, next("person:s1", headOf(pChain), 1000 + i, "device", {
      key: dev.key,
      id: dev.id,
      label: dev.label,
      ...(dev.sign_key ? { sign_key: dev.sign_key } : {}),
    })));
  }
  const openBody = {
    ws,
    kind: "open",
    origins: ["https://stillfail.test"],
    rp_id: "stillfail.test",
    cloud_keys: gKeys,
    email: "a@x.com",
    prev: null as string | null,
    salt: (saltOffset + 1).toString(16).padStart(2, "0").repeat(16),
  };
  const stBodies = stationIds.map((key, i) => ({
    ws,
    kind: "station",
    key,
    prev: null as string | null,
    salt: (saltOffset + i + 2).toString(16).padStart(2, "0").repeat(16),
  }));
  const memBodies = extraMembers.map((m, i) => ({
    ws,
    kind: "member",
    sub: m.sub,
    email: m.email,
    lock: m.lock,
    role: m.role,
    prev: null as string | null,
    salt: (saltOffset + stationIds.length + i + 2).toString(16).padStart(2, "0").repeat(16),
  }));
  const allBodies: Record<string, unknown>[] = [openBody, ...stBodies, ...memBodies];
  for (let i = 1; i < allBodies.length; i++) {
    allBodies[i]!.prev = bodyHash(allBodies[i - 1]!);
  }
  for (const b of allBodies) {
    pChain.push(signEntry(rootSigner, next("person:s1", headOf(pChain), 1010, "ws", { t: wsTag(ws, pRoot), h: bodyHash(b)! })));
  }
  const g0 = wsGenesis(
    ws,
    signer,
    true,
    stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
    gKeys,
    firstDev.id,
    preMoveExtraDevices,
  );
  const m1 = signEntry(signer, next(ws, headOf([g0]), 1015, "moved", { root: pRoot }));
  return {
    chain: [g0, m1] as Entry[],
    pRoot,
    pChain,
    logs: [{ genesis: pRoot, entries: pChain }],
    bodies: allBodies,
  };
}

/// Sets up a real two-Core PAKE cluster:
/// - Device B (`ME`) starts station-confirmed on `oldGenesis` (`oldChain`).
/// - Device A (`DEV_A`) starts station-confirmed on `newGenesis` (`newChain`).
/// - `dialer.open` intercepts Device B dialing `DEV_A` and connects it to Device A's real `serveTrusted` via `pipe()`,
///   recording the exact raw `hello` frame sent on the wire before PAKE confirmation.
async function setupTwoCoreCluster(opts: {
  stationIds?: string[];
  listedIds?: string[];
  moved?: boolean;
  newIncludesB?: boolean;
  extraMembers?: { sub: string; email: string; lock: string; role: string }[];
  preMoveExtraDevices?: Record<string, unknown>[];
  alsoA?: Record<string, unknown>;
  approverAccount?: { sub: string; email: string; deviceId: string; signer: { id: string; signBytes(b: Uint8Array): string }; p0: Entry; pRoot: string };
} = {}): Promise<SharedCluster> {
  const stationIds = opts.stationIds ?? [S1, S2];
  const listedIds = opts.listedIds ?? stationIds;
  const g = grant();
  const asksA: string[] = [];
  let cancelAskA = false;
  let newSigner!: Signer;
  let oldChain: Entry[] = [];
  let newChain: Entry[] = [];
  let oldMovedLogs: { genesis: string; entries: Entry[] }[] | undefined;
  let oldMovedBodies: unknown[] | undefined;
  let newMovedLogs: { genesis: string; entries: Entry[] }[] | undefined;
  let newMovedBodies: unknown[] | undefined;
  const oldRootSigner = makeSigner(0x41);
  const newRootSigner = makeSigner(0x52);
  let newPersonalRoot = "";
  let newPersonalChain: Entry[] = [];

  // Device A: trusted device on `newGenesis` (mesh ID = DEV_A).
  const rA = await rig(
    (signerA) => {
      newSigner = signerA;
      if (opts.moved) {
        const built = buildMovedPayload(
          "ws",
          signerA,
          newRootSigner,
          g.keys,
          stationIds,
          [
            { key: newRootSigner.id, id: DEV_A, label: "Trusted Mac", sign_key: signerA.id },
            ...(opts.newIncludesB ? [{ key: makeSigner(0x63).id, id: ME, label: "Offline Laptop" }] : []),
          ],
          0x20,
          opts.extraMembers ?? [],
          opts.preMoveExtraDevices ?? [],
        );
        newChain = built.chain;
        newMovedLogs = built.logs;
        newMovedBodies = built.bodies;
        newPersonalRoot = built.pRoot;
        newPersonalChain = built.pChain;
        return { ws: built.chain[0]! };
      }
      const gNew = wsGenesis(
        "ws",
        signerA,
        true,
        stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
        g.keys,
        DEV_A,
        opts.newIncludesB ? [{ id: ME, sub: "s1", kind: "app", label: "Offline Laptop" }] : [],
      );
      newChain = [gNew];
      return { ws: gNew };
    },
    (host) => {
      if (opts.approverAccount) {
        host.store(STORAGE_KEY, [account(opts.approverAccount.sub, opts.approverAccount.email, "Approver", "tok", "r0", nowS(host) + 3600)]);
      }
      host.secureAsk = (reason: string) =>
        Effect.suspend(() => {
          asksA.push(reason);
          if (cancelAskA) return Effect.fail(new HostError("user_cancelled"));
          return Effect.void;
        });
    },
    listedIds,
    [],
    undefined,
    [],
    opts.alsoA ?? {},
  );
  const approverDevId = opts.approverAccount?.deviceId ?? DEV_A;
  rA.core.inner.mesh = () => meshWithSign(approverDevId);
  rA.cloud.chains.set("ws", [...newChain]);

  // If moved, pin Device A onto its active personal chain so `inForceOf` and `adoptRootAsked` see Device A as an active personal signer.
  if (opts.moved) {
    const realPersonalA = rA.core.inner.adb.personal();
    const ap = opts.approverAccount;
    const apChain = ap ? [ap.p0] : [];
    const apDeviceMap = ap ? { devices: new Map([[ap.signer.id, { id: ap.deviceId }]]) } : null;
    const s1DeviceMap = { devices: new Map([[newRootSigner.id, { id: DEV_A }]]) };
    const overA: Record<string, unknown> = {
      root: (sub: string) => (ap && sub === ap.sub ? ap.pRoot : sub === "s1" ? newPersonalRoot : realPersonalA.root(sub)),
      standing: (sub: string) => (ap && sub === ap.sub ? "member" : sub === "s1" ? "member" : realPersonalA.standing(sub)),
      keyId: (sub: string) => (ap && sub === ap.sub ? ap.signer.id : sub === "s1" ? newRootSigner.id : realPersonalA.keyId(sub)),
      chain: (sub: string) => (ap && sub === ap.sub ? apDeviceMap : sub === "s1" ? s1DeviceMap : realPersonalA.chain(sub)),
      entries: (sub: string) => (ap && sub === ap.sub ? apChain : sub === "s1" ? newPersonalChain : realPersonalA.entries(sub)),
      pinnedOf: (sub: string) => (ap && sub === ap.sub ? apChain : sub === "s1" ? newPersonalChain : realPersonalA.pinnedOf(sub)),
    };
    const proxyA = new Proxy(realPersonalA, {
      get: (t, p) => (p in overA ? overA[p as string] : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]),
    });
    rA.core.inner.adb.personal = () => proxyA as never;
  }

  const logsForA = opts.moved && opts.approverAccount
    ? [...(newMovedLogs ?? []), { genesis: opts.approverAccount.pRoot, entries: [opts.approverAccount.p0] }]
    : newMovedLogs;
  const stationsA = new Map<string, FakeStationMode>(
    listedIds.map((id) => [
      id,
      stationIds.includes(id)
        ? { kind: "admit", chain: [...newChain], ...(opts.moved ? { logs: logsForA, bodies: newMovedBodies } : {}) }
        : { kind: "empty" },
    ]),
  );
  installStationInterceptor(rA, stationsA);

  const runReadA = async () => {
    let done = false;
    let failed: unknown;
    rA.core.inner.runner.fork(Effect.match(read(rA.core.inner, "ws"), { onSuccess: () => { done = true; }, onFailure: (e) => { failed = e; done = true; } }));
    await rA.host.time.passUntil(10_000, () => done);
    assert.ok(done, "Device A read timed out");
    if (failed !== undefined) throw failed;
    await rA.host.time.pass(50);
  };
  await runReadA();
  assert.equal(held(rA.core.inner, "ws")?.head?.genesis, entryHash(newChain[0]!));
  assert.notEqual(held(rA.core.inner, "ws")?.cloudOnly, true);
  if (opts.moved) assert.equal(movedHere(rA.core.inner, "ws"), true);
  const promptsA = await rA.watch({ topic: "lockPrompts" });

  // Device B: offline device initially pinned to `oldGenesis` (mesh ID = ME).
  const rB = await rig(
    (signerB) => {
      if (opts.moved) {
        const built = buildMovedPayload(
          "ws",
          signerB,
          oldRootSigner,
          g.keys,
          stationIds,
          [{ key: oldRootSigner.id, id: ME, label: "Offline Laptop", sign_key: signerB.id }],
          0x01,
        );
        oldChain = built.chain;
        oldMovedLogs = built.logs;
        oldMovedBodies = built.bodies;
        return { ws: built.chain[0]! };
      }
      const gOld = wsGenesis(
        "ws",
        signerB,
        true,
        stationIds.map((key, i) => ({ key, name: `st-${i + 1}` })),
        g.keys,
        ME,
        [{ id: PHONE, sub: "s2", kind: "app", label: "Pixel 8" }],
      );
      oldChain = [gOld];
      return { ws: gOld };
    },
    undefined,
    listedIds,
  );
  rB.core.inner.mesh = () => meshWithSign(ME);
  rB.cloud.chains.set("ws", [...oldChain]);

  const stationsB = new Map<string, FakeStationMode>(
    listedIds.map((id) => [
      id,
      stationIds.includes(id)
        ? { kind: "admit", chain: [...oldChain], ...(opts.moved ? { logs: oldMovedLogs, bodies: oldMovedBodies } : {}) }
        : { kind: "empty" },
    ]),
  );
  const probeCountsB = new Map<string, number>();
  installStationInterceptor(rB, stationsB, probeCountsB);

  // Device B fetches credentials signed by `g.keys` (the active `cloud_keys` on `newGenesis`).
  rB.core.inner.cloudSync.credential = (ws: string) =>
    Effect.succeed({ credential: g.credential(ws, ME, "s1"), issued_at: 1000, expires_at: 4102444800, relay_url: "https://relay.example" });

  // Forward Device B's Cloud lock GETs to Device A's live shared Cloud (unless overridden by a security test).
  let cloudOverrideB: ((method: string, path: string) => unknown) | null = null;
  let useSharedCloudForB = false;
  const origReqB = rB.core.inner.provider.request.bind(rB.core.inner.provider);
  rB.core.inner.provider.request = ((sub: string, method: string, path: string, body: unknown, ctx?: unknown) => {
    if (cloudOverrideB !== null && path.includes("/v1/workspaces/ws/lock")) {
      const out = cloudOverrideB(method, path);
      if (out instanceof CoreError) return Effect.fail(out);
      if (out !== undefined) return Effect.succeed(out);
    }
    if (useSharedCloudForB && method === "GET" && path.includes("/v1/workspaces/ws/lock")) {
      const cur = rA.cloud.chains.get("ws") ?? [];
      return Effect.succeed({ head: rA.cloud.head("ws"), entries: [...cur] });
    }
    return origReqB(sub, method, path, body, ctx as never);
  }) as typeof rB.core.inner.provider.request;

  const runReadB = async () => {
    let done = false;
    let failed: unknown;
    rB.core.inner.runner.fork(Effect.match(read(rB.core.inner, "ws"), { onSuccess: () => { done = true; }, onFailure: (e) => { failed = e; done = true; } }));
    await rB.host.time.passUntil(10_000, () => done);
    assert.ok(done, "Device B read timed out");
    if (failed !== undefined) throw failed;
    await rB.host.time.pass(50);
  };

  // Pin `oldChain` as station-confirmed on Device B.
  await runReadB();
  assert.equal(held(rB.core.inner, "ws")?.head?.genesis, entryHash(oldChain[0]!));
  assert.notEqual(held(rB.core.inner, "ws")?.cloudOnly, true);
  assert.equal(safeNow(rB.core.inner, "ws"), true);
  if (opts.moved) assert.equal(movedHere(rB.core.inner, "ws"), true);

  // Now switch Device B's view of Cloud to the shared Cloud (where stations were reset & re-opened on `newGenesis`).
  useSharedCloudForB = true;
  const lockTopicB = await rB.watch({ topic: "lock", workspace: "ws" });

  // Wire `dialer.open` between Device B and Device A, capturing the raw `hello` and `confirm.later` frames.
  const helloCaptured = new Map<string, Record<string, unknown>>();
  const laterCaptured = new Map<string, Record<string, unknown>>();
  let peerOverride: ((id: string, there: Awaited<ReturnType<typeof pipe>>[1]) => void) | null = null;
  const origOpen = dialer.open;
  dialer.open = (_inner, id) =>
    Effect.flatMap(Effect.promise(() => pipe()), ([here, there]) =>
      Effect.sync(() => {
        if (peerOverride !== null) {
          peerOverride(id, there);
          return here;
        }
        if (id === DEV_A) {
          let firstMsg = true;
          const wrappedThere = {
            ...there,
            next: () =>
              Effect.tap(there.next(), (msg) =>
                Effect.sync(() => {
                  if (msg !== null && typeof msg === "object") {
                    const m = msg as Record<string, unknown>;
                    if (firstMsg) {
                      firstMsg = false;
                      helloCaptured.set(id, m);
                    } else if (m.t === "confirm" && m.later !== undefined && typeof m.later === "object" && m.later !== null) {
                      laterCaptured.set(id, m.later as Record<string, unknown>);
                    }
                  }
                }),
              ),
          };
          rA.core.inner.runner.fork(serveTrusted(rA.core.inner, ME, DEV_A, wrappedThere));
        } else {
          rB.core.inner.runner.fork(Effect.ignore(Effect.andThen(there.next(), there.send({ t: "no", error: "not_here", adoptRoot: true }))));
        }
        return here;
      }),
    );

  // Pump both virtual clocks together whenever awaiting cross-Core PAKE messages.
  return {
    g,
    stationsB,
    stationsA,
    probeCountsB,
    rA,
    rB,
    oldChain,
    oldGenesis: entryHash(oldChain[0]!),
    newChain,
    newGenesis: entryHash(newChain[0]!),
    newSigner,
    newMovedLogs,
    newMovedBodies,
    newRootSigner,
    newPersonalRoot,
    asksA,
    setAskCancelA: (c) => { cancelAskA = c; },
    setCloudOverrideB: (fn) => { cloudOverrideB = fn; },
    runReadA,
    runReadB,
    lockTopicB,
    promptsA,
    helloCaptured,
    laterCaptured,
    setPeerOverride: (fn) => { peerOverride = fn; },
    cleanup: () => { dialer.open = origOpen; },
  };
}

/// Pumps both Device A and Device B virtual clocks until `pred()` holds.
async function pumpBoth(c: SharedCluster, pred: () => boolean, ms = 10_000): Promise<void> {
  for (let elapsed = 0; elapsed < ms && !pred(); elapsed += 25) {
    await c.rA.host.time.pass(25);
    await c.rB.host.time.pass(25);
  }
}

/// Runs an RPC on Device B while pumping both Device A and Device B clocks so PAKE frames flow end-to-end.
async function askB(c: SharedCluster, method: string, params: Record<string, unknown>): Promise<{ ok?: any; error?: { code: string; message: string } }> {
  let result: { ok?: any; error?: { code: string; message: string } } = {};
  let done = false;
  const p = c.rB.ask(method, params).then(
    (ok) => { result = { ok }; done = true; },
    (e: any) => { result = { error: { code: String(e?.code ?? "unknown"), message: String(e?.message ?? e) } }; done = true; },
  );
  await pumpBoth(c, () => done, 15_000);
  assert.ok(done, `RPC ${method} on Device B timed out`);
  await p;
  return result;
}

test("unmoved offline device (unadmitted): real two-Core PAKE E2E adopts new root with zero-disclosure hello, wrong-code rejection, and atomic pin swap", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    // Stations S1 & S2 were reset and re-opened on `newGenesis` without Device B: they refuse Device B with `newHead`.
    const newHead = headOf(c.newChain);
    c.stationsB.set(S1, { kind: "refuse", head: newHead });
    c.stationsB.set(S2, { kind: "refuse", head: newHead });

    // 1. Automatic reads remain strictly fail-closed on `oldGenesis`, while surfacing `replacedGenesis`.
    await c.runReadB();
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "auto read MUST NOT auto-switch pin");
    assert.equal(safeNow(c.rB.core.inner, "ws"), true, "safeNow stays true while old pin stands");
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis, "replacedGenesis surfaced");

    // 2. Calling `lock.adoptNewRoot` starts PAKE WITHOUT touching local pin!
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    assert.equal(started.ok?.started, true);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "adoptNewRoot alone MUST NOT swap pin");
    // (its try says which root it verifies: a page shows the code's steps as that verification only for this root)
    assert.equal((await c.lockTopicB()).me?.pair?.adoptRoot, c.newGenesis, "the try names the root it verifies");

    // Wait for Device B to dial Device A and Device A to show its 6-digit PAKE code.
    let pairingA: any[] = [];
    await pumpBoth(c, () => c.helloCaptured.has(DEV_A));
    for (let i = 0; i < 40; i++) {
      pairingA = (await c.promptsA()).pairing;
      if (pairingA.length === 1) break;
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.equal(pairingA.length, 1, "Device A must show 6-digit PAKE code");
    const code = pairingA[0].code as string;
    assert.match(code, /^[0-9]{6}$/);

    // 3. Zero-disclosure wire check: `hello` sent BEFORE PAKE confirmation carries ONLY `{ ws, genesis }` and leaks
    //    zero `sub`, credentials, keys, labels, box certs, or logs; approver shows `ownRequest: false`, `willSign: false`.
    const rawHello = c.helloCaptured.get(DEV_A)!;
    assert.deepEqual(rawHello.workspaces, [], "zero credentials in hello");
    assert.deepEqual(rawHello.adoptRoot, { ws: "ws", genesis: c.newGenesis });
    assert.equal(rawHello.label, "", "zero device label before PAKE");
    assert.equal(rawHello.sign_key, null, "zero sign_key before PAKE");
    assert.equal(rawHello.boxCerts, undefined, "zero boxCerts before PAKE");
    assert.equal(rawHello.log, undefined, "zero personal log before PAKE");
    assert.equal(pairingA[0].ownRequest, false, "pure root confirmation never claims ownRequest");
    assert.equal(pairingA[0].willSign, false, "pure root confirmation never claims willSign");
    assert.equal(pairingA[0].handoverVaults, undefined, "pure root confirmation never previews vault handover");

    // 4. Device B's `lock` topic exposes `me.pair` in state `"code"`.
    const viewDuring = await c.lockTopicB();
    assert.equal(viewDuring.me?.pair?.state, "code");

    // 5. Typing a WRONG 6-digit code fails cleanly and leaves `oldGenesis` pin untouched!
    const badCode = code === "000000" ? "111111" : "000000";
    const wrong = await askB(c, "lock.pairCode", { workspace: "ws", code: badCode });
    assert.equal(wrong.error?.code, "pair_wrong");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "wrong code MUST NOT swap pin");

    // 6. Typing the REAL 6-digit code authenticates PAKE, Device A performs ZERO lock/Cloud writes (pure root
    //    confirmation), and Device B atomically swaps pin to `newGenesis` (seq 0) without admitting itself!
    const postedBefore = c.rA.cloud.posted.length;
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    const later = c.laterCaptured.get(DEV_A)!;
    assert.ok(later !== undefined, "m.later sent after PAKE confirmation");
    assert.deepEqual(Object.keys(later).sort(), ["label", "sub"], "pure root confirmation sends ONLY { label, sub } in m.later");
    assert.equal(later.sub, "s1");
    assert.equal(c.rA.cloud.posted.length, postedBefore, "pure root confirmation performs ZERO Cloud writes");

    // Shared Cloud chain stays untouched (`seq: 0`); Device A did NOT admit Device B!
    const sharedChain = c.rA.cloud.chains.get("ws")!;
    assert.equal(sharedChain.length, 1, "Device A must NOT mutate workspace lock during adoptNewRoot");

    // Device B atomically swapped its pin to `newGenesis` at `seq: 0`, cleared `replacedGenesis`, and preserved `safeNow`.
    const adopted = held(c.rB.core.inner, "ws");
    assert.equal(adopted?.head?.genesis, c.newGenesis);
    assert.equal(adopted?.head?.seq, 0);
    assert.equal(adopted?.head?.hash, entryHash(sharedChain[0]!));
    assert.notEqual(adopted?.cloudOnly, true);
    assert.equal(safeNow(c.rB.core.inner, "ws"), true);

    // Since Device B is not yet admitted on `newGenesis`, `runReadB()` settles cleanly into standard `waiting` (ready for `lock.pair`).
    await c.runReadB();
    const afterView = await c.lockTopicB();
    assert.equal(afterView.replacedGenesis, undefined);
    assert.equal(afterView.me?.waiting, true, "unadmitted device enters standard waiting/lock.pair flow after root swap");
    assert.equal(afterView.signs, false);

    // 7. Complete standard step-2 `lock.pair` + `lock.pairCode` against Device A (Opus P2 #1 full two-step E2E):
    //    Device A now admits Device B onto `newGenesis` via Cloud CAS (`seq: 1`), stations admit Device B, and Device B
    //    settles as confirmed & signing!
    const pairStarted = await askB(c, "lock.pair", { workspace: "ws" });
    assert.equal(pairStarted.error, undefined, pairStarted.error?.message);
    let step2Code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { step2Code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(step2Code, /^[0-9]{6}$/);
    const pairOk = await askB(c, "lock.pairCode", { workspace: "ws", code: step2Code });
    assert.equal(pairOk.error, undefined, pairOk.error?.message);
    const admittedChain = c.rA.cloud.chains.get("ws")!;
    assert.equal(admittedChain.length, 2, "standard lock.pair signs Device B onto newGenesis");
    assert.equal(admittedChain[1]!.kind, "device");
    assert.equal((admittedChain[1]!.body as any).id, ME);
    c.stationsB.set(S1, { kind: "admit", chain: [...admittedChain] });
    c.stationsB.set(S2, { kind: "admit", chain: [...admittedChain] });
    await c.runReadB();
    const finalView = await c.lockTopicB();
    assert.equal(finalView.me?.confirmed, true, "two-step recovery ends confirmed on newGenesis");
    assert.equal(finalView.signs, true, "two-step recovery ends signing on newGenesis");
  } finally {
    c.cleanup();
  }
});

test("moved workspace lock (already-admitted): real two-Core PAKE E2E prompts askPerson on Device A, retries after cancel, commits & persists exact lockLogs/lockBodies", async () => {
  const c = await setupTwoCoreCluster({
    moved: true,
    newIncludesB: true,
    extraMembers: [{ sub: "s2", email: "b@example.com", lock: "ab".repeat(32), role: "admin" }],
  });
  try {
    // Device B already had stale `lockLogs`/`lockBodies` from moved `oldGenesis`.
    assert.ok(c.rB.core.inner.data.record("lockLogs", "ws") !== undefined);
    assert.ok(c.rB.core.inner.data.record("lockBodies", "ws") !== undefined);

    // Stations switched to moved `newGenesis` (Device B is already in `newPersonalChain`, so stations admit with `newChain`).
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });

    await c.runReadB();
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "moved auto read stays fail-closed");
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis);

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    // 1. User cancels biometric confirmation on Device A -> retryable rejection, zero pin change!
    c.setAskCancelA(true);
    const cancelled = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(cancelled.error?.code, "pair_wrong", "cancelled biometric on Device A returns retryable error");
    assert.equal(cancelled.error?.message, t("core-misc.lock.pairRetryCancelled"));
    assert.deepEqual((await c.promptsA()).pendingApprovals, [], "a root confirmation cannot be resumed from Settings");
    assert.equal(c.asksA.length, 1, "Device A prompted askPerson once");
    assert.match(c.asksA[0]!, /批准|Approve/, "Device A prompt says approving another device, not self-switching");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "cancel MUST NOT swap pin");

    // 2. User confirms biometric on Device A -> commits with zero Cloud writes & persists BOTH lockLogs AND exact lockBodies!
    c.setAskCancelA(false);
    const postedBefore = c.rA.cloud.posted.length;
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(c.rA.cloud.posted.length, postedBefore, "already-admitted device needs zero redundant Cloud writes");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(movedHere(c.rB.core.inner, "ws"), true);
    assert.equal(safeNow(c.rB.core.inner, "ws"), true);

    // IMMEDIATELY BEFORE any subsequent read, BOTH exact `lockLogs` AND exact `lockBodies` MUST be persisted and reflected in `inForceOf`!
    const keptRec = c.rB.core.inner.data.record("lockLogs", "ws") as { logs?: { genesis: string }[] } | undefined;
    assert.deepEqual(keptRec?.logs?.map((l) => l.genesis), [c.newMovedLogs![0]!.genesis], "stale old moved log wiped and new moved log persisted");
    const keptBodies = c.rB.core.inner.data.record("lockBodies", "ws") as { bodies?: unknown[] } | undefined;
    const expectedBodyHashes = c.newMovedBodies!.map((b) => bodyHash(b)!).sort();
    const persistedBodyHashes = (keptBodies?.bodies ?? []).map((b) => bodyHash(b)!).sort();
    assert.deepEqual(persistedBodyHashes, expectedBodyHashes, "every verified moved statement body MUST be persisted");
    const effImmediate = inForceOf(c.rB.core.inner, "ws");
    assert.equal(effImmediate.said, "on");
    assert.equal(effImmediate.f.members.get("s2")?.role, "admin", "post-move member body must be active immediately");

    await c.runReadB();
    const afterView = await c.lockTopicB();
    assert.equal(afterView.replacedGenesis, undefined);
  } finally {
    c.cleanup();
  }
});

test("permanently dead old station (Opus P2-5): S1 on newGenesis + S2 permanently offline still surfaces replacedGenesis and recovers via PAKE E2E", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "offline" });
    c.stationsA.set(S2, { kind: "offline" });

    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis, "dead old station must not block detection");

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
  } finally {
    c.cleanup();
  }
});

test("Pion station omitting 'told' (Astra P2-1): records foreign head and clears replacedGenesis on revert to head: null or oldGenesis", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1], listedIds: [S1], moved: false });
  try {
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis, "Pion foreign head surfaces replacedGenesis");

    // Pion station reverts to empty (`head: null`): stale foreign head MUST be cleared!
    c.stationsB.set(S1, { kind: "empty", pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined, "head: null clears stale Pion foreign head");

    // Pion station reports foreign head again, then reverts to `oldGenesis`: MUST clear!
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis);

    c.stationsB.set(S1, { kind: "admit", chain: [...c.oldChain], pion: true });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined, "oldGenesis clears stale Pion foreign head");
  } finally {
    c.cleanup();
  }
});

test("security: any station holding oldGenesis blocks both adoptNewRoot and commitAdoptedRoot (including mid-PAKE revert)", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    // Case A: S1 on newGenesis, S2 still on oldGenesis -> replacedGenesis undefined, adoptNewRoot rejects lock_old_root_alive.
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.oldChain] });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined);
    const blocked = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(blocked.error?.code, "lock_old_root_alive");
    assert.match(blocked.error?.message ?? "", /studio 2/, "error names the station still holding old root");
    assert.match(blocked.error?.message ?? "", /stillfail lock reset/, "error tells user how to recover");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis);

    // Case A2: S2 refuses with a valid old head AND a coded refusal (needsPersonLock / atOdds) -> still blocks with lock_old_root_alive.
    for (const key of ["station.refused.lock.needsPersonLock", "station.refused.lock.atOdds"] as const) {
      c.stationsB.set(S2, { kind: "refuse", head: headOf(c.oldChain), coded: { key } });
      const codedBlocked = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
      assert.equal(codedBlocked.error?.code, "lock_old_root_alive", `coded ${key} on old-root station must still block adoption`);
    }

    // Case B: S1 & S2 start on newGenesis, PAKE code shown, THEN S2 reverts to oldGenesis before pairCode commits!
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    // S2 comes back holding `oldGenesis` before Device B confirms the code!
    c.stationsB.set(S2, { kind: "admit", chain: [...c.oldChain] });
    const midRevert = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(midRevert.error?.code, "lock_old_root_alive");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "mid-PAKE old root blocks commit");
    assert.equal((await c.lockTopicB()).me?.pair?.state, "failed", "pair state cleanly marked failed (not stuck checking)");
  } finally {
    c.cleanup();
  }
});

test("security (Astra P1-2): revocation rollback where station refusal head is ahead of Cloud rejects at commitAdoptedRoot with zero pin change", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    // Station S1 now refuses with a newer `seq: 2` head (e.g. a revocation entry), while malicious Cloud only returns
    // truncated `[seq: 0, seq: 1]` without `seq: 2`!
    const revokedHead: Head = { seq: 2, hash: "99".repeat(32), genesis: c.newGenesis };
    c.stationsB.set(S1, { kind: "refuse", head: revokedHead });

    const rolledBack = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(rolledBack.error?.code, "lock_refused", "station head ahead of Cloud MUST reject rollback");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "rollback rejection leaves old pin untouched");
    assert.equal((await c.lockTopicB()).me?.pair?.state, "failed");
  } finally {
    c.cleanup();
  }
});

test("security: malformed/forged/disabled Cloud entries, split genesis, rogue peer wsRoots, extra S3, and invalid params all fail closed", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1, S2], listedIds: [S1, S2, S3], moved: false, newIncludesB: false });
  try {
    // 1. Invalid `expectedGenesis` rejected before touching network.
    const badParam = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: "not-a-hex-hash" });
    assert.equal(badParam.error?.code, "invalid_params");

    // 2. Extra unprotected station S3 holding `oldGenesis` blocks with `lock_old_root_alive`.
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S3, { kind: "admit", chain: [...c.oldChain] });
    const s3Old = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(s3Old.error?.code, "lock_old_root_alive");

    // S3 empty (`head: null`) does NOT block.
    c.stationsB.set(S3, { kind: "empty" });

    // 3. Split genesis across stations (S1 on newGenesis, S2 on third genesis) -> `lock_refused`.
    const thirdSigner = makeSigner(0x77);
    const thirdGenesisEntry = wsGenesis("ws", thirdSigner, false, [{ key: S2, name: "st-2" }], c.g.keys, ROGUE, []);
    c.stationsB.set(S2, { kind: "refuse", head: headOf([thirdGenesisEntry]) });
    refusedAgain(c.rB.core.inner, "ws");
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, undefined);
    const split = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(split.error?.code, "lock_refused");

    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });

    // 4. Malicious Cloud returning malformed/null entries (Astra P2-2): fails closed with `lock_refused`, zero crash!
    c.setCloudOverrideB(() => ({ head: headOf(c.newChain), entries: [null] }));
    const malformed = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(malformed.error?.code, "lock_refused");

    // 5. Malicious Cloud returning tampered/forged signature: `lock_refused`.
    const forged = [{ ...c.newChain[0]!, sig: { ...c.newChain[0]!.sig, sig: "00".repeat(64) } }];
    c.setCloudOverrideB(() => ({ head: headOf(c.newChain), entries: forged }));
    const badSig = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(badSig.error?.code, "lock_refused");

    // 6. Malicious Cloud returning disabled `newGenesis`: `lock_refused`.
    const disabledChain: Entry[] = [
      ...c.newChain,
      signEntry(c.newSigner, next("ws", headOf(c.newChain), 2001, "disable", { reason: "turned off" })),
    ];
    c.setCloudOverrideB(() => ({ head: headOf(disabledChain), entries: disabledChain }));
    const disabled = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(disabled.error?.code, "lock_refused");
    c.setCloudOverrideB(null);

    // 7. Rogue peer returning mismatched `wsRoots` hash (or wrong genesis) after PAKE -> `commitAdoptedRoot` rejects!
    const { pairSession, pakeKeys, pakeStart } = await import("../src/pair.ts");
    const fixedCode = "654321";
    c.setPeerOverride((id, there) => {
      c.rB.core.inner.runner.fork(Effect.gen(function* () {
        const hello = yield* there.next();
        if (!hello) return;
        yield* there.send({ t: "code", workspaces: ["ws"], adoptRoot: true });
        const p1 = yield* there.next();
        if (!p1 || (p1 as any).t !== "pake") return;
        const session = pairSession(ME, id, ["ws"]);
        const st = pakeStart(fixedCode, session, (b) => { for (let i = 0; i < b.length; i++) b[i] = i + 1; });
        const keys = pakeKeys(st, Uint8Array.from(String((p1 as any).y).match(/../g)!.map((x) => parseInt(x, 16))), "trusted")!;
        yield* there.send({ t: "pake", y: hex(st.share), mac: hex(keys.mine) });
        const conf = yield* there.next();
        if (!conf || (conf as any).t !== "confirm") return;
        // Return a mismatched hash in `wsRoots`!
        yield* there.send({
          t: "approved",
          workspaces: ["ws"],
          failed: [],
          wsRoots: { ws: { seq: 0, hash: "00".repeat(32), genesis: c.newGenesis } },
        });
      }));
    });
    const rogueStart = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(rogueStart.error, undefined, rogueStart.error?.message);
    await pumpBoth(c, () => false, 200);
    const rogueCommit = await askB(c, "lock.pairCode", { workspace: "ws", code: fixedCode });
    assert.equal(rogueCommit.error?.code, "lock_refused", "mismatched wsRoots MUST fail closed");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "old pin untouched after rogue peer");
  } finally {
    c.cleanup();
  }
});

test("Pion-only moved workspace (Astra R3 P1 #1 & P2 #1): missing body fails closed, exact lockBodies persist immediately, and single Pion read saves BOTH new log + new body", async () => {
  const c = await setupTwoCoreCluster({
    stationIds: [S1],
    listedIds: [S1],
    moved: true,
    newIncludesB: true,
    extraMembers: [{ sub: "s2", email: "b@example.com", lock: "ab".repeat(32), role: "admin" }],
  });
  try {
    // 1. Withholding a committed statement body (`lackingOf > 0`) MUST fail closed at `commitAdoptedRoot`!
    const missingBodies = c.newMovedBodies!.slice(0, -1);
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: missingBodies });
    await c.runReadB();
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis);
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis);

    const sMissing = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(sMissing.error, undefined, sMissing.error?.message);
    let code1 = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code1 = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code1, /^[0-9]{6}$/);
    const rMissing = await askB(c, "lock.pairCode", { workspace: "ws", code: code1 });
    assert.equal(rMissing.error?.code, "lock_refused", "missing committed statement body MUST fail closed");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "missing body leaves old pin untouched");

    // 2. With all bodies present, Pion-only moved recovery persists BOTH `lockLogs` AND exact `lockBodies` immediately!
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: c.newMovedBodies });
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code2 = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code2 = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code2, /^[0-9]{6}$/);

    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code: code2 });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    const effBeforeRead = inForceOf(c.rB.core.inner, "ws");
    assert.equal(effBeforeRead.said, "on", "Pion-only moved recovery must immediately compute inForce 'on'");
    assert.equal(effBeforeRead.f.members.get("s2")?.role, "admin", "post-move member permission active immediately");
    const keptRec = c.rB.core.inner.data.record("lockLogs", "ws") as { logs?: { genesis: string }[] } | undefined;
    assert.deepEqual(keptRec?.logs?.map((l) => l.genesis), [c.newMovedLogs![0]!.genesis]);
    const keptBodies = c.rB.core.inner.data.record("lockBodies", "ws") as { bodies?: unknown[] } | undefined;
    assert.deepEqual(
      (keptBodies?.bodies ?? []).map((b) => bodyHash(b)!).sort(),
      c.newMovedBodies!.map((b) => bodyHash(b)!).sort(),
      "exact moved bodyHashes must be persisted before any subsequent read",
    );

    // 3. Astra R3 P2 #1 (`keepLogs || keepBodies` short-circuit fix): append a brand-new log entry + brand-new body
    //    on the Pion station and run ONE `runReadB()` — BOTH log AND body MUST persist in that single read!
    const prevBody = c.newMovedBodies![c.newMovedBodies!.length - 1]!;
    const addedBody = {
      ws: "ws",
      kind: "member",
      sub: "s3",
      email: "c@example.com",
      lock: "cd".repeat(32),
      role: "member",
      prev: bodyHash(prevBody)!,
      salt: "ef".repeat(16),
    };
    const baseEntries = c.newMovedLogs![0]!.entries;
    const appendedEntry = signEntry(c.newRootSigner, next("person:s1", headOf(baseEntries), 1020, "ws", {
      t: wsTag("ws", c.newPersonalRoot),
      h: bodyHash(addedBody)!,
    }));
    c.stationsB.set(S1, {
      kind: "admit",
      chain: [...c.newChain],
      pion: true,
      logs: [{ genesis: c.newPersonalRoot, entries: [...baseEntries, appendedEntry] }],
      bodies: [...c.newMovedBodies!, addedBody],
    });
    await c.runReadB();
    const afterBodies = c.rB.core.inner.data.record("lockBodies", "ws") as { bodies?: unknown[] } | undefined;
    assert.ok(
      (afterBodies?.bodies ?? []).some((b) => bodyHash(b) === bodyHash(addedBody)),
      "single Pion same-genesis read MUST persist new body even when keepLogs also returned true",
    );
    const effAfterOneRead = inForceOf(c.rB.core.inner, "ws");
    assert.equal(effAfterOneRead.said, "on");
    assert.equal(effAfterOneRead.f.members.get("s3")?.role, "member", "new member body active after one Pion read");
  } finally {
    c.cleanup();
  }
});

test("security (Astra R2 P1 #2 & R3 P1 #2): truncated moved log OR stale persisted ownRoot rejects with zero pin change", async () => {
  const c = await setupTwoCoreCluster({ moved: true, newIncludesB: true });
  try {
    // Case A: Stations serve a TRUNCATED personal log (missing the newer head committed by Device A's `movedRoots`!).
    const fullLog = c.newMovedLogs![0]!;
    const truncatedLogs = [{ genesis: fullLog.genesis, entries: fullLog.entries.slice(0, 2) }];
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: truncatedLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], logs: truncatedLogs, bodies: c.newMovedBodies });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    const rolledBack = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(rolledBack.error?.code, "lock_refused", "rolled-back moved personal log MUST reject");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "old pin untouched on moved rollback");

    // Case B (Astra R3 P1 #2): Stations serve the FULL log, BUT Device B's own pinned `ownRoot` is stale (seq 0..1)
    // and `personal.refresh` cannot advance it! `commitAdoptedRoot` MUST verify against persisted `ownPinned` (NOT the
    // station log it won't persist for `ownRoot`) and fail closed with `lock_refused`!
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });
    const staleOwnEntries = fullLog.entries.slice(0, 2);
    const realPersonalB = c.rB.core.inner.adb.personal();
    const staleProxyB = new Proxy(realPersonalB, {
      get: (t, p) => {
        if (p === "root") return (sub: string) => (sub === "s1" ? fullLog.genesis : (t as any).root(sub));
        if (p === "pinnedOf") return (sub: string) => (sub === "s1" ? staleOwnEntries : (t as any).pinnedOf(sub));
        if (p === "refresh") return () => Effect.fail(new CoreError("network", "personal refresh unavailable"));
        return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
      },
    });
    c.rB.core.inner.adb.personal = () => staleProxyB as never;

    const sStale = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(sStale.error, undefined, sStale.error?.message);
    let code2 = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code2 = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code2, /^[0-9]{6}$/);

    const rStale = await askB(c, "lock.pairCode", { workspace: "ws", code: code2 });
    assert.equal(rStale.error?.code, "lock_refused", "stale persisted ownRoot MUST NOT accept unpersisted station log");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "old pin untouched when ownRoot is stale");
  } finally {
    c.cleanup();
  }
});

test("security (Astra R3 P0, P1 #5, P2 #2): peer NEVER triggers personal.joined even on valid swap, mid-commit pairCancel aborts, and last live station disappearing rejects lock_station_offline", async () => {
  const c = await setupTwoCoreCluster({ moved: false, newIncludesB: false });
  try {
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });

    // Spy on `personal.joined` to prove `adoptRoot` NEVER mutates the personal lock even when a workspace approver
    // injects `person:s1` and a valid self-signed personal chain alongside a VALID `wsRoots`!
    const realPersonalB = c.rB.core.inner.adb.personal();
    let joinedCalls = 0;
    const proxyB = new Proxy(realPersonalB, {
      get: (t, p) => {
        if (p === "joined") {
          return (...args: unknown[]) => {
            joinedCalls++;
            return (t as any).joined(...args);
          };
        }
        return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
      },
    });
    c.rB.core.inner.adb.personal = () => proxyB as never;

    // 1. Mid-commit `lock.pairCancel` while awaiting Cloud GET in `commitAdoptedRoot` aborts with zero pin change!
    const sCancel = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(sCancel.error, undefined, sCancel.error?.message);
    let codeCancel = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { codeCancel = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(codeCancel, /^[0-9]{6}$/);

    let cancelTriggered = false;
    c.setCloudOverrideB(() => {
      if (!cancelTriggered) {
        cancelTriggered = true;
        c.rB.core.inner.runner.fork(Effect.ignore(Effect.tryPromise(() => c.rB.ask("lock.pairCancel", { workspace: "ws" }))));
      }
      const cur = c.rA.cloud.chains.get("ws") ?? [];
      return { head: c.rA.cloud.head("ws"), entries: [...cur] };
    });
    const rCancel = await askB(c, "lock.pairCode", { workspace: "ws", code: codeCancel });
    assert.equal(cancelTriggered, true);
    assert.equal(rCancel.error?.code, "pair_ended", "cancelled pairing aborts commit cleanly");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "cancelled commit MUST NOT swap pin");
    c.setCloudOverrideB(null);

    // 2. Astra R3 P2 #2: S2 (in `pinnedHeld`) is offline, S3 (extra station NOT in `pinnedHeld`) is the sole live
    //    station on `newGenesis`, and while `commitAdoptedRoot` awaits Cloud, the workspace view drops S3 ->
    //    final live `agreedStations` is empty, MUST reject `lock_station_offline` with zero pin change!
    c.stationsB.set(S1, { kind: "offline" });
    c.stationsB.set(S2, { kind: "offline" });
    const wsTopic = { topic: "workspace", workspace: "ws" } as const;
    const origViewRec = c.rB.core.inner.data.shared(wsTopic) as Record<string, unknown>;
    const origStationsList = (origViewRec.stations as Record<string, unknown>[]) ?? [];
    c.rB.core.inner.data.set(wsTopic, {
      ...origViewRec,
      stations: [...origStationsList, { id: S3, name: "studio 3", online: true }],
    });
    c.stationsB.set(S3, { kind: "refuse", head: headOf(c.newChain) });

    const sOffline = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(sOffline.error, undefined, sOffline.error?.message);
    let codeOffline = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { codeOffline = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(codeOffline, /^[0-9]{6}$/);

    let droppedStation = false;
    c.setCloudOverrideB(() => {
      if (!droppedStation) {
        droppedStation = true;
        // Workspace view drops S3 mid-commit, leaving only offline S1/S2 in `currentTargets`!
        c.rB.core.inner.data.set(wsTopic, origViewRec);
      }
      const cur = c.rA.cloud.chains.get("ws") ?? [];
      return { head: c.rA.cloud.head("ws"), entries: [...cur] };
    });
    const rOffline = await askB(c, "lock.pairCode", { workspace: "ws", code: codeOffline });
    assert.equal(droppedStation, true);
    assert.equal(rOffline.error?.code, "lock_station_offline", "zero live agreedStations at commit MUST reject lock_station_offline");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "old pin untouched when live stations vanish");
    c.setCloudOverrideB(null);
    c.stationsB.delete(S3);
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain) });
    c.stationsB.set(S2, { kind: "refuse", head: headOf(c.newChain) });

    // 3. Astra R3 P0: Rogue workspace approver returns `workspaces: ["ws", "person:s1"]` + a valid self-signed personal
    //    chain ALONGSIDE a VALID `wsRoots: { ws: headOf(c.newChain) }` -> workspace root swaps, `personal.joined` is
    //    NEVER called (`joinedCalls === 0`)!
    const { pairSession, pakeKeys, pakeStart } = await import("../src/pair.ts");
    const foreignSigner = makeSigner(0x88);
    const p0 = signEntry(foreignSigner, next("person:s1", null, 1000, "genesis", {
      sub: "s1",
      device: { key: foreignSigner.id, id: DEV_A, label: "A" },
    }));
    const p1 = signEntry(foreignSigner, next("person:s1", headOf([p0]), 1001, "device", {
      key: makeSigner(0x89).id,
      id: ME,
      label: "B",
    }));
    const fixedCode = "135790";
    c.setPeerOverride((id, there) => {
      c.rB.core.inner.runner.fork(Effect.gen(function* () {
        const hello = yield* there.next();
        if (!hello) return;
        yield* there.send({ t: "code", workspaces: ["ws"], adoptRoot: true });
        const pk = yield* there.next();
        if (!pk || (pk as any).t !== "pake") return;
        const session = pairSession(ME, id, ["ws"]);
        const st = pakeStart(fixedCode, session, (b) => { for (let i = 0; i < b.length; i++) b[i] = i + 2; });
        const keys = pakeKeys(st, Uint8Array.from(String((pk as any).y).match(/../g)!.map((x) => parseInt(x, 16))), "trusted")!;
        yield* there.send({ t: "pake", y: hex(st.share), mac: hex(keys.mine) });
        const conf = yield* there.next();
        if (!conf || (conf as any).t !== "confirm") return;
        yield* there.send({
          t: "approved",
          workspaces: ["ws", "person:s1"],
          failed: [],
          chains: { s1: [p0, p1] },
          wsRoots: { ws: headOf(c.newChain) },
        });
      }));
    });
    const sEsc = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(sEsc.error, undefined, sEsc.error?.message);
    await pumpBoth(c, () => false, 200);
    const rEsc = await askB(c, "lock.pairCode", { workspace: "ws", code: fixedCode });
    assert.equal(rEsc.error, undefined, rEsc.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis, "valid workspace root swap completes");
    assert.equal(joinedCalls, 0, "adoptRoot MUST NEVER call personal.joined even when peer injects person:s1 + valid chain");
  } finally {
    c.cleanup();
  }
});

test("security (Astra R4 P1 #1): admitting station serving a newer valid ownRoot entry than BOTH approver and local pin forces personal refresh and rejects revoked/unreached state", async () => {
  const c = await setupTwoCoreCluster({ moved: true, newIncludesB: true });
  try {
    const baseEntries = c.newMovedLogs![0]!.entries;
    const bDevKey = (baseEntries[1]!.body as any).key as string;
    // Append a valid post-approval `device.remove` for Device B on `ownRoot` (known ONLY to station S1, newer than
    // BOTH Device A's `movedRoots[ownRoot]` AND Device B's local `ownPinned`!).
    const revokeB = signEntry(c.newRootSigner, next("person:s1", headOf(baseEntries), 1030, "device.remove", { key: bDevKey }));
    const stationNewerEntries = [...baseEntries, revokeB];

    c.stationsB.set(S1, {
      kind: "admit",
      chain: [...c.newChain],
      logs: [{ genesis: c.newPersonalRoot, entries: stationNewerEntries }],
      bodies: c.newMovedBodies,
    });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });

    // Device B starts with `ownRoot` pinned at the SAME `baseEntries` head as Device A!
    let ownPinnedNow: Entry[] = [...baseEntries];
    let refreshMode: "fail" | "catchup" = "fail";
    let refreshCalls = 0;
    const realPersonalB = c.rB.core.inner.adb.personal();
    const ownProxyB = new Proxy(realPersonalB, {
      get: (t, p) => {
        if (p === "root") return (sub: string) => (sub === "s1" ? c.newPersonalRoot : (t as any).root(sub));
        if (p === "pinnedOf") return (sub: string) => (sub === "s1" ? ownPinnedNow : (t as any).pinnedOf(sub));
        if (p === "refresh") {
          return () => {
            refreshCalls++;
            if (refreshMode === "catchup") {
              ownPinnedNow = [...stationNewerEntries];
              return Effect.succeed(undefined);
            }
            return Effect.fail(new CoreError("network", "personal refresh unavailable"));
          };
        }
        return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
      },
    });
    c.rB.core.inner.adb.personal = () => ownProxyB as never;

    // Case A: `personal.refresh` cannot catch up to station's newer `ownRoot` head -> MUST reject `lock_refused`!
    const sA = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(sA.error, undefined, sA.error?.message);
    let codeA = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { codeA = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(codeA, /^[0-9]{6}$/);
    const rA = await askB(c, "lock.pairCode", { workspace: "ws", code: codeA });
    assert.equal(refreshCalls, 1, "station newer ownRoot head MUST trigger personal.refresh");
    assert.equal(rA.error?.code, "lock_refused", "unreachable station-newer ownRoot MUST fail closed");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis);

    // Case B: `personal.refresh` catches up `ownPinned` to the station's newer `device.remove(ME)` -> MUST reject!
    refreshMode = "catchup";
    const sB = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(sB.error, undefined, sB.error?.message);
    let codeB = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { codeB = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(codeB, /^[0-9]{6}$/);
    const rB = await askB(c, "lock.pairCode", { workspace: "ws", code: codeB });
    assert.equal(refreshCalls, 2);
    assert.equal(rB.error?.code, "lock_refused", "post-approval revocation on station ownRoot MUST reject");
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis);
  } finally {
    c.cleanup();
  }
});

test("moved workspace (unadmitted, admitting === 0): wipes stale logs/bodies, reloads as baseline waiting, and activates cleanly once honest logs arrive even if a member left", async () => {
  const c = await setupTwoCoreCluster({
    stationIds: [S1],
    listedIds: [S1],
    moved: true,
    newIncludesB: false,
    extraMembers: [{ sub: "s2", email: "b@example.com", lock: "ab".repeat(32), role: "admin" }],
  });
  try {
    // All stations refuse Device B on moved `newGenesis` (`admitting.length === 0`).
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain), left: { approvers: [DEV_A], apps: true, first: false, v: 2 } });
    await c.runReadB();
    assert.equal((await c.lockTopicB()).replacedGenesis, c.newGenesis);

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);

    // Pin swapped to `newGenesis`, stale old moved logs/bodies wiped, and `inForceOf` is baseline `"waiting"`.
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(c.rB.core.inner.data.record("lockLogs", "ws"), undefined);
    assert.equal(c.rB.core.inner.data.record("lockBodies", "ws"), undefined);
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "waiting");

    // Core reload on the same `FakeHost` SQLite store preserves `newGenesis` and baseline `"waiting"` state.
    c.rB.core.inner.runner.shutdown();
    const reopened = await Core.create(c.rB.host, { clock: c.rB.host.time.clock, sample: 0, wire: () => new HostWire(c.rB.host) });
    reopened.inner.mesh = () => meshWithSign(ME);
    await c.rB.host.time.pass(200);
    assert.equal(held(reopened.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(inForceOf(reopened.inner, "ws").said, "waiting");

    // Once `s2` is removed (`member.remove`) and Device B is admitted onto `newPersonalRoot` (step 2), an honest Pion
    // station serves the updated logs + bodies -> `s2` is gone and Device B is live in `inForceOf.f.devices`!
    const prevBody = c.newMovedBodies![c.newMovedBodies!.length - 1]!;
    const removeS2Body = {
      ws: "ws",
      kind: "member.remove",
      sub: "s2",
      cancels: [bodyHash(prevBody)!],
      prev: bodyHash(prevBody)!,
      salt: "de".repeat(16),
    };
    const baseEntries = c.newMovedLogs![0]!.entries;
    const removeS2Entry = signEntry(c.newRootSigner, next("person:s1", headOf(baseEntries), 1030, "ws", {
      t: wsTag("ws", c.newPersonalRoot),
      h: bodyHash(removeS2Body)!,
    }));
    const admitBEntry = signEntry(c.newRootSigner, next("person:s1", headOf([...baseEntries, removeS2Entry]), 1035, "device", {
      key: makeSigner(0x66).id,
      id: ME,
      label: "Recovered Laptop",
    }));
    const updatedLogs = [{ genesis: c.newPersonalRoot, entries: [...baseEntries, removeS2Entry, admitBEntry] }];
    const updatedBodies = [...c.newMovedBodies!, removeS2Body];
    const stationsR = new Map<string, FakeStationMode>();
    installStationInterceptor({ core: reopened } as any, stationsR);
    stationsR.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: updatedLogs, bodies: updatedBodies });
    let done = false;
    let failed: unknown;
    reopened.inner.runner.fork(Effect.match(read(reopened.inner, "ws"), { onSuccess: () => { done = true; }, onFailure: (e) => { failed = e; done = true; } }));
    await c.rB.host.time.passUntil(10_000, () => done);
    assert.ok(done, "reloaded Core read timed out");
    if (failed !== undefined) throw failed;
    const effAfter = inForceOf(reopened.inner, "ws");
    assert.equal(effAfter.said, "on");
    assert.equal(effAfter.f.members.has("s2"), false, "removed member s2 is absent after step-2 recovery");
    assert.equal(effAfter.f.devices.get(ME)?.sub, "s1", "recovered device B is admitted on newGenesis");
    reopened.inner.runner.shutdown();
  } finally {
    c.cleanup();
  }
});

test("reliability (Astra R4 P1 #3): departed member's stale cached log on approver is excluded from movedRoots and never blocks recovery", async () => {
  const c = await setupTwoCoreCluster({ moved: true, newIncludesB: true });
  try {
    // Inject a stale cached personal log of a departed member `s9` (no longer in `force.f.persons` and zero `ws`
    // statements for `"ws"`) into Device A's `lockLogs`, while stations only serve active needed logs!
    const departedSigner = makeSigner(0x99);
    const dep0 = signEntry(departedSigner, next("person:s9", null, 1000, "genesis", {
      sub: "s9",
      device: { key: departedSigner.id, id: "99".repeat(32), label: "Departed Phone" },
    }));
    const depGenesis = entryHash(dep0);
    const existingLogsA = ((c.rA.core.inner.data.record("lockLogs", "ws") as any)?.logs ?? []) as { genesis: string; entries: Entry[] }[];
    c.rA.core.inner.data.put("lockLogs", "ws", { logs: [...existingLogsA, { genesis: depGenesis, entries: [dep0] }] });

    // `movedRootHeads` MUST exclude departed `s9`'s unreferenced stale log!
    const headsA = movedRootHeads(c.rA.core.inner, "ws");
    assert.equal(headsA[depGenesis], undefined, "departed member stale log MUST be omitted from movedRootHeads");
    assert.ok(headsA[c.newPersonalRoot] !== undefined, "active root log MUST be included in movedRootHeads");

    // Stations serve ONLY `c.newMovedLogs` (without departed `s9`), matching Node `state.ts` & Pion `cloud.needs`.
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], logs: c.newMovedLogs, bodies: c.newMovedBodies });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);

    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "on");
  } finally {
    c.cleanup();
  }
});

test("security (Astra R7 P1 #1): unadmitted moved adoptRoot denies cross-member regular member and accepts cross-member admin", async () => {
  for (const role of ["member", "admin"] as const) {
    const approverSigner = makeSigner(role === "member" ? 0x71 : 0x72);
    const approverDev = role === "member" ? "aa".repeat(32) : "bb".repeat(32);
    const pApprover0 = signEntry(approverSigner, next("person:s2", null, 1000, "genesis", {
      sub: "s2",
      device: { key: approverSigner.id, id: approverDev, label: `S2 ${role}` },
    }));
    const pApproverRoot = entryHash(pApprover0);
    const c = await setupTwoCoreCluster({
      stationIds: [S1],
      listedIds: [S1],
      moved: true,
      newIncludesB: false,
      extraMembers: [{ sub: "s2", email: "b@example.com", lock: pApproverRoot, role }],
      approverAccount: { sub: "s2", email: "b@example.com", deviceId: approverDev, signer: approverSigner, p0: pApprover0, pRoot: pApproverRoot },
    });
    try {
      assert.equal(c.rA.core.inner.workspaces.owner("ws"), "s2");
      assert.equal(inForceOf(c.rA.core.inner, "ws").said, "on");

      // All stations refuse Device B (`admitting.length === 0`), naming `approverDev` in `left.approvers`.
      c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain), left: { approvers: [approverDev], apps: true, first: false, v: 2 } });
      c.setPeerOverride((id, there) => {
        if (id === approverDev) c.rA.core.inner.runner.fork(serveTrusted(c.rA.core.inner, ME, approverDev, there));
        else c.rB.core.inner.runner.fork(Effect.ignore(Effect.andThen(there.next(), there.send({ t: "no", error: "not_here", adoptRoot: true }))));
      });

      const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
      assert.equal(started.error, undefined, started.error?.message);
      let code = "";
      for (let i = 0; i < 40; i++) {
        const pairing = (await c.promptsA()).pairing;
        if (pairing.length === 1) { code = pairing[0].code; break; }
        await c.rA.host.time.pass(25);
        await c.rB.host.time.pass(25);
      }
      assert.match(code, /^[0-9]{6}$/);

      const res = await askB(c, "lock.pairCode", { workspace: "ws", code });
      if (role === "member") {
        assert.notEqual(res.error, undefined, "non-admin other member MUST be denied even on unadmitted moved adoptRoot");
        assert.equal(c.asksA.length, 0, "denied regular member must fail before prompting biometrics");
        assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.oldGenesis, "old pin untouched when regular member denied");
      } else {
        assert.equal(res.error, undefined, res.error?.message);
        assert.equal(c.asksA.length, 1, "workspace admin prompts biometrics once to confirm root");
        assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis, "workspace admin succeeds on unadmitted moved adoptRoot");
      }
    } finally {
      c.cleanup();
    }
  }
});

test("security (Astra R7 P1 #2): delayed old-genesis Pion read finishing after commitAdoptedRoot never writes stale old logs/bodies over newGenesis", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1], listedIds: [S1], moved: true, newIncludesB: true });
  try {
    // Capture Device B's REAL non-empty old moved log/body BEFORE switching stations, and make `POST /lock/given`
    // for the in-flight old-root Pion read pause on a manual gate and then deliver that EXACT captured non-empty
    // old payload AFTER `commitAdoptedRoot` completes (Astra R8 P2)!
    const oldLogRec = c.rB.core.inner.data.record("lockLogs", "ws") as { logs: { genesis: string; entries: Entry[] }[] };
    const oldBodiesRec = c.rB.core.inner.data.record("lockBodies", "ws") as { bodies: unknown[] };
    assert.ok(oldLogRec.logs.length > 0 && oldBodiesRec.bodies.length > 0, "captured old moved logs & bodies must be non-empty");
    const oldLogGenesis = oldLogRec.logs[0]!.genesis;
    assert.notEqual(oldLogGenesis, c.newPersonalRoot);
    const capturedOldGiven = {
      chains: structuredClone(oldLogRec.logs),
      bodies: structuredClone(oldBodiesRec.bodies),
    };
    // Clear `lockLogs` briefly so the old Pion read actually fetches `/lock/given`, while still pinned on `oldGenesis`.
    c.rB.core.inner.data.put("lockLogs", "ws", undefined);
    c.rB.core.inner.data.put("lockBodies", "ws", undefined);
    c.stationsB.set(S1, { kind: "admit", chain: [...c.oldChain], pion: true, logs: oldLogRec.logs, bodies: oldBodiesRec.bodies });

    let releaseDelayedGiven!: () => void;
    let delayedEntered = false;
    let delayedDeliveredCount = 0;
    const delayedGate = new Promise<void>((resolve) => { releaseDelayedGiven = resolve; });
    const origCallB = c.rB.core.inner.stations.requests.call.bind(c.rB.core.inner.stations.requests);
    let interceptOnce = true;
    c.rB.core.inner.stations.requests.call = ((addr: any, method: string, path: string, body: unknown, ...rest: unknown[]) => {
      if (interceptOnce && method === "POST" && path === "/lock/given") {
        interceptOnce = false;
        delayedEntered = true;
        return Effect.andThen(
          Effect.promise(() => delayedGate),
          Effect.sync(() => {
            delayedDeliveredCount++;
            return capturedOldGiven;
          }),
        );
      }
      return (origCallB as any)(addr, method, path, body, ...rest);
    }) as typeof c.rB.core.inner.stations.requests.call;

    // 1. Start the old-genesis Pion read and pause it right inside `/lock/given`.
    let oldReadDone = false;
    c.rB.core.inner.runner.fork(Effect.ensuring(Effect.ignore(read(c.rB.core.inner, "ws")), Effect.sync(() => { oldReadDone = true; })));
    await pumpBoth(c, () => delayedEntered);
    assert.equal(delayedEntered, true, "old-genesis Pion read paused inside /lock/given");

    // 2. While the old Pion read is paused, switch S1 to `newGenesis` and complete `lock.adoptNewRoot` + `lock.pairCode`!
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: c.newMovedBodies });
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);

    // 3. Now release the captured non-empty stale old-genesis Pion `/lock/given` response!
    releaseDelayedGiven();
    await pumpBoth(c, () => oldReadDone);
    assert.equal(oldReadDone, true);
    assert.equal(delayedDeliveredCount, 1, "delayed non-empty old-genesis /lock/given response MUST actually be delivered");

    // `newGenesis`'s `lockLogs` & `lockBodies` MUST remain clean — ZERO stale `oldLogGenesis` written back!
    const keptLogs = (c.rB.core.inner.data.record("lockLogs", "ws") as { logs?: { genesis: string }[] } | undefined)?.logs ?? [];
    assert.deepEqual(keptLogs.map((l) => l.genesis), [c.newPersonalRoot], "delayed old Pion read MUST NOT write stale old logs onto newGenesis");
    const keptBodies = (c.rB.core.inner.data.record("lockBodies", "ws") as { bodies?: unknown[] } | undefined)?.bodies ?? [];
    assert.deepEqual(
      keptBodies.map((b) => bodyHash(b)!).sort(),
      c.newMovedBodies!.map((b) => bodyHash(b)!).sort(),
      "delayed old Pion read MUST NOT write stale old bodies onto newGenesis",
    );
  } finally {
    c.cleanup();
  }
});

test("security (Astra R7 P1 #3): Pion-only moved workspace receiving signed off after prior left refusal clears left and sets safeNow false", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1], listedIds: [S1], moved: true, newIncludesB: true });
  try {
    // Move Device B onto `newGenesis` via normal adopt first so S1 is Pion-only on `newGenesis`.
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: c.newMovedBodies });
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);

    // 1. Pion station refuses Device B with `left` -> leaves a stale `p.left` entry.
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain), left: { approvers: [DEV_A], apps: true, first: false, v: 2 } });
    await c.runReadB();
    assert.equal(safeNow(c.rB.core.inner, "ws"), true);

    // 2. Owner turns safe mode OFF on `newPersonalRoot`; Pion station now admits and serves the signed `off` statement!
    const prevBody = c.newMovedBodies![c.newMovedBodies!.length - 1]!;
    const offBody = { ws: "ws", kind: "off", prev: bodyHash(prevBody)!, salt: "fe".repeat(16) };
    const baseEntries = c.newMovedLogs![0]!.entries;
    const offEntry = signEntry(c.newRootSigner, next("person:s1", headOf(baseEntries), 1050, "ws", {
      t: wsTag("ws", c.newPersonalRoot),
      h: bodyHash(offBody)!,
    }));
    c.stationsB.set(S1, {
      kind: "admit",
      chain: [...c.newChain],
      pion: true,
      logs: [{ genesis: c.newPersonalRoot, entries: [...baseEntries, offEntry] }],
      bodies: [...c.newMovedBodies!, offBody],
    });
    refusedAgain(c.rB.core.inner, "ws");
    await c.runReadB();

    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "off", "Pion-only read applied signed off statement");
    assert.equal(safeNow(c.rB.core.inner, "ws"), false, "newlyOff on Pion-only read MUST clear stale left and report safeNow false");
  } finally {
    c.cleanup();
  }
});

test("security (Astra R8 P1 #1): Pion GET /lock followed by /lock/heads or /lock/given refusal preserves left and keeps safeNow true", async () => {
  for (const failPath of ["/lock/heads", "/lock/given"] as const) {
    const c = await setupTwoCoreCluster({ stationIds: [S1], listedIds: [S1], moved: true, newIncludesB: true });
    try {
      // Adopt `newGenesis` via Pion S1 and deliver signed `off` so Device B caches `inForceOf.said === "off"`.
      const prevBody = c.newMovedBodies![c.newMovedBodies!.length - 1]!;
      const offBody = { ws: "ws", kind: "off", prev: bodyHash(prevBody)!, salt: "fc".repeat(16) };
      const baseEntries = c.newMovedLogs![0]!.entries;
      const offEntry = signEntry(c.newRootSigner, next("person:s1", headOf(baseEntries), 1050, "ws", {
        t: wsTag("ws", c.newPersonalRoot),
        h: bodyHash(offBody)!,
      }));
      const offLogs = [{ genesis: c.newPersonalRoot, entries: [...baseEntries, offEntry] }];
      const offBodies = [...c.newMovedBodies!, offBody];
      c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: c.newMovedBodies });
      const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
      assert.equal(started.error, undefined, started.error?.message);
      let code = "";
      for (let i = 0; i < 40; i++) {
        const pairing = (await c.promptsA()).pairing;
        if (pairing.length === 1) { code = pairing[0].code; break; }
        await c.rA.host.time.pass(25);
        await c.rB.host.time.pass(25);
      }
      assert.match(code, /^[0-9]{6}$/);
      assert.equal((await askB(c, "lock.pairCode", { workspace: "ws", code })).error, undefined);

      c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: offLogs, bodies: offBodies });
      await c.runReadB();
      assert.equal(inForceOf(c.rB.core.inner, "ws").said, "off");
      assert.equal(safeNow(c.rB.core.inner, "ws"), false);

      // Station re-enables safe mode between `GET /lock` and `failPath`, returning a real refusal with `left` on `failPath`.
      const extraBody = { ws: "ws", kind: "station", key: S2, prev: bodyHash(offBody)!, salt: "fb".repeat(16) };
      const extraEntry = signEntry(c.newRootSigner, next("person:s1", headOf(offLogs[0]!.entries), 1060, "ws", {
        t: wsTag("ws", c.newPersonalRoot),
        h: bodyHash(extraBody)!,
      }));
      c.stationsB.set(S1, {
        kind: "admit",
        chain: [...c.newChain],
        pion: true,
        logs: [{ genesis: c.newPersonalRoot, entries: [...offLogs[0]!.entries, extraEntry] }],
        bodies: [...offBodies, extraBody],
      });
      const origCallB = c.rB.core.inner.stations.requests.call.bind(c.rB.core.inner.stations.requests);
      let refusedOnFollowup = false;
      c.rB.core.inner.stations.requests.call = ((addr: any, method: string, path: string, body: unknown, ...rest: unknown[]) => {
        if (path === failPath) {
          refusedOnFollowup = true;
          const err = hooks.lockRefused?.(c.rB.core.inner, "ws", S1, headOf(c.newChain), { left: { approvers: [DEV_A], apps: true, first: false, v: 2 } })
            ?? new CoreError("lock_unconfirmed", "refused");
          return Effect.fail(err);
        }
        return (origCallB as any)(addr, method, path, body, ...rest);
      }) as typeof c.rB.core.inner.stations.requests.call;

      await c.runReadB();
      assert.equal(refusedOnFollowup, true, `${failPath} MUST have been attempted and refused`);
      assert.equal(safeNow(c.rB.core.inner, "ws"), true, `${failPath} refusal MUST NOT be wiped by completed GET /lock`);
    } finally {
      c.cleanup();
    }
  }
});

test("security (Astra R8 P1 #2): late same-genesis Pion response arriving past OTHERS_MS still applies revocation", async () => {
  const s2Signer = makeSigner(0x77);
  const s2Dev = "77".repeat(32);
  const p2 = signEntry(s2Signer, next("person:s2", null, 1000, "genesis", {
    sub: "s2",
    device: { key: s2Signer.id, id: s2Dev, label: "S2 Phone" },
  }));
  const p2Root = entryHash(p2);
  const c = await setupTwoCoreCluster({
    stationIds: [S1, S2],
    listedIds: [S1, S2],
    moved: true,
    newIncludesB: true,
    extraMembers: [{ sub: "s2", email: "b@example.com", lock: p2Root, role: "member" }],
  });
  try {
    const initialLogs = [...c.newMovedLogs!, { genesis: p2Root, entries: [p2] }];
    c.rA.core.inner.data.put("lockLogs", "ws", { logs: initialLogs });
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: initialLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], pion: true, logs: initialLogs, bodies: c.newMovedBodies });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);
    assert.equal((await askB(c, "lock.pairCode", { workspace: "ws", code })).error, undefined);
    assert.equal(inForceOf(c.rB.core.inner, "ws").f.members.has("s2"), true);

    // S2 (Pion) now holds a newer revocation removing `s2`, while S1 (Node) answers immediately with the older log.
    const prevBody = c.newMovedBodies![c.newMovedBodies!.length - 1]!;
    const removeS2Body = { ws: "ws", kind: "member.remove", sub: "s2", cancels: [bodyHash(prevBody)!], prev: bodyHash(prevBody)!, salt: "ea".repeat(16) };
    const baseEntries = c.newMovedLogs![0]!.entries;
    const removeS2Entry = signEntry(c.newRootSigner, next("person:s1", headOf(baseEntries), 1070, "ws", {
      t: wsTag("ws", c.newPersonalRoot),
      h: bodyHash(removeS2Body)!,
    }));
    const revokedLogs = [{ genesis: c.newPersonalRoot, entries: [...baseEntries, removeS2Entry] }, { genesis: p2Root, entries: [p2] }];
    const revokedBodies = [...c.newMovedBodies!, removeS2Body];
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], pion: true, logs: revokedLogs, bodies: revokedBodies });

    let releaseLatePion!: () => void;
    let lateEntered = false;
    const lateGate = new Promise<void>((resolve) => { releaseLatePion = resolve; });
    const origCallB = c.rB.core.inner.stations.requests.call.bind(c.rB.core.inner.stations.requests);
    c.rB.core.inner.stations.requests.call = ((addr: any, method: string, path: string, body: unknown, ...rest: unknown[]) => {
      if (addr.station === S2 && method === "POST" && path === "/lock/given") {
        lateEntered = true;
        return Effect.andThen(Effect.promise(() => lateGate), (origCallB as any)(addr, method, path, body, ...rest));
      }
      return (origCallB as any)(addr, method, path, body, ...rest);
    }) as typeof c.rB.core.inner.stations.requests.call;

    // Run `read(ws)`: S1 answers immediately and `answersOf` finishes after `OTHERS_MS` (2s) BEFORE S2 resolves!
    await c.runReadB();
    assert.equal(lateEntered, true, "slow Pion S2 /lock/given still in flight past OTHERS_MS");
    assert.equal(inForceOf(c.rB.core.inner, "ws").f.members.has("s2"), true, "before S2 finishes, s2 is still present");

    // Release S2's late same-genesis `/lock/given` AFTER `read()` already returned: `applyPionMoved` MUST apply it!
    releaseLatePion();
    await pumpBoth(c, () => !inForceOf(c.rB.core.inner, "ws").f.members.has("s2"), 5_000);
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "on");
    assert.equal(inForceOf(c.rB.core.inner, "ws").f.members.has("s2"), false, "late same-genesis Pion revocation past OTHERS_MS MUST take effect");
  } finally {
    c.cleanup();
  }
});

test("reliability (Astra R8 P1 #3): post-move promoted admin remains discoverable via chainHints when all stations admit", async () => {
  const approverSigner = makeSigner(0x78);
  const approverDev = "cc".repeat(32);
  const pApprover0 = signEntry(approverSigner, next("person:s2", null, 1000, "genesis", {
    sub: "s2",
    device: { key: approverSigner.id, id: approverDev, label: "Promoted Admin Mac" },
  }));
  const pApproverRoot = entryHash(pApprover0);
  // In frozen pre-move `g0`, `s2` is a regular `"member"` (per `wsGenesis`) with signing app `approverDev`;
  // post-move `extraMembers` promotes `s2` to `"admin"` in the personal log!
  const c = await setupTwoCoreCluster({
    stationIds: [S1],
    listedIds: [S1],
    moved: true,
    newIncludesB: true,
    extraMembers: [{ sub: "s2", email: "b@example.com", lock: pApproverRoot, role: "admin" }],
    preMoveExtraDevices: [{ id: approverDev, sub: "s2", kind: "app", label: "Promoted Admin Mac", sign_key: approverSigner.id }],
    approverAccount: { sub: "s2", email: "b@example.com", deviceId: approverDev, signer: approverSigner, p0: pApprover0, pRoot: pApproverRoot },
  });
  try {
    // All stations ADMIT Device B (zero `leftHints`), and Device B has zero other personal devices (zero `personalHints`).
    const allLogs = [...c.newMovedLogs!, { genesis: pApproverRoot, entries: [pApprover0] }];
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], logs: allLogs, bodies: c.newMovedBodies });
    c.setPeerOverride((id, there) => {
      if (id === approverDev) c.rA.core.inner.runner.fork(serveTrusted(c.rA.core.inner, ME, approverDev, there));
      else c.rB.core.inner.runner.fork(Effect.ignore(Effect.andThen(there.next(), there.send({ t: "no", error: "not_here", adoptRoot: true }))));
    });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    assert.ok(started.ok.approvers.includes(approverDev), "post-move promoted admin MUST remain in approver discovery hints");

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "on");
  } finally {
    c.cleanup();
  }
});

test("security (Astra R9 P1 #1): delayed Pion newlyOff clears earlier left refusals while preserving newer post-read reopen refusals", async () => {
  const c = await setupTwoCoreCluster({ stationIds: [S1, S2], listedIds: [S1, S2], moved: true, newIncludesB: true });
  try {
    // Move Device B onto `newGenesis` with two Pion stations S1 & S2.
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: c.newMovedBodies });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], pion: true, logs: c.newMovedLogs, bodies: c.newMovedBodies });
    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);
    assert.equal((await askB(c, "lock.pairCode", { workspace: "ws", code })).error, undefined);

    // Prepare signed `off` statement on `newPersonalRoot`.
    const prevBody = c.newMovedBodies![c.newMovedBodies!.length - 1]!;
    const offBody = { ws: "ws", kind: "off", prev: bodyHash(prevBody)!, salt: "f1".repeat(16) };
    const baseEntries = c.newMovedLogs![0]!.entries;
    const offEntry = signEntry(c.newRootSigner, next("person:s1", headOf(baseEntries), 1080, "ws", {
      t: wsTag("ws", c.newPersonalRoot),
      h: bodyHash(offBody)!,
    }));
    const offLogs = [{ genesis: c.newPersonalRoot, entries: [...baseEntries, offEntry] }];
    const offBodies = [...c.newMovedBodies!, offBody];

    // 1. Record an EARLIER `left` refusal on S1 BEFORE the read starts.
    c.stationsB.set(S1, { kind: "refuse", head: headOf(c.newChain), left: { approvers: [DEV_A], apps: true, first: false, v: 2 } });
    await c.runReadB();
    assert.equal(safeNow(c.rB.core.inner, "ws"), true);

    // 2. Start a read where S1 returns the signed `off` response, paused inside `/lock/given`, while S2 is initially
    //    admitting (no refusal yet) — then while S1's `off` is in flight, the workspace reopens and S2 refuses Device B!
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: offLogs, bodies: offBodies });
    c.stationsB.set(S2, { kind: "offline" });
    refusedAgain(c.rB.core.inner, "ws");

    let releaseOffGiven!: () => void;
    let offEntered = false;
    const offGate = new Promise<void>((resolve) => { releaseOffGiven = resolve; });
    const origCallB = c.rB.core.inner.stations.requests.call.bind(c.rB.core.inner.stations.requests);
    let pauseOnce = true;
    c.rB.core.inner.stations.requests.call = ((addr: any, method: string, path: string, body: unknown, ...rest: unknown[]) => {
      if (pauseOnce && addr.station === S1 && method === "POST" && path === "/lock/given") {
        pauseOnce = false;
        offEntered = true;
        return Effect.andThen(Effect.promise(() => offGate), Effect.succeed({ chains: offLogs, bodies: offBodies }));
      }
      return (origCallB as any)(addr, method, path, body, ...rest);
    }) as typeof c.rB.core.inner.stations.requests.call;

    let readDone = false;
    c.rB.core.inner.runner.fork(Effect.ensuring(Effect.ignore(read(c.rB.core.inner, "ws")), Effect.sync(() => { readDone = true; })));
    await pumpBoth(c, () => offEntered);
    assert.equal(offEntered, true, "S1 off /lock/given paused in flight");

    // While S1's `off` response is in flight, S2 enforces the reopen and records a NEWER `left` refusal!
    hooks.lockRefused?.(c.rB.core.inner, "ws", S2, headOf(c.newChain), { left: { approvers: [DEV_A], apps: true, first: false, v: 2 } });

    // Now release S1's delayed `off` response: S1's earlier refusal is cleared, but S2's NEWER refusal MUST survive!
    releaseOffGiven();
    await pumpBoth(c, () => readDone);
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "off", "S1 off statement applied");
    assert.equal(safeNow(c.rB.core.inner, "ws"), true, "newer post-read refusal on S2 MUST NOT be wiped by delayed off from S1");

    // Confirm S1's EARLIER refusal WAS actually cleared (so once S2 alone admits while S1 is offline, safeNow becomes false).
    c.stationsB.set(S1, { kind: "offline" });
    c.stationsB.set(S2, { kind: "admit", chain: [...c.newChain], pion: true, logs: offLogs, bodies: offBodies });
    await c.runReadB();
    assert.equal(safeNow(c.rB.core.inner, "ws"), false, "earlier refusal on S1 was cleared by newlyOff once S2 admits");
  } finally {
    c.cleanup();
  }
});

test("reliability (Astra R9 P1 #2): admin with a brand-new post-move device (absent from frozen cloud chain) is discovered via admitting station logs", async () => {
  const newPhoneSigner = makeSigner(0x79);
  const newAdminPhone = "99".repeat(32);
  const pAdmin0 = signEntry(newPhoneSigner, next("person:s2", null, 1000, "genesis", {
    sub: "s2",
    device: { key: newPhoneSigner.id, id: newAdminPhone, label: "New Admin Phone" },
  }));
  const pAdminRoot = entryHash(pAdmin0);
  // Notice `preMoveExtraDevices` is EMPTY: `newAdminPhone` NEVER appeared in the frozen pre-move workspace chain!
  // It exists ONLY in `s2`'s post-move personal log (admitted via `extraMembers` with role `"admin"`).
  const c = await setupTwoCoreCluster({
    stationIds: [S1],
    listedIds: [S1],
    moved: true,
    newIncludesB: true,
    extraMembers: [{ sub: "s2", email: "b@example.com", lock: pAdminRoot, role: "admin" }],
    approverAccount: { sub: "s2", email: "b@example.com", deviceId: newAdminPhone, signer: newPhoneSigner, p0: pAdmin0, pRoot: pAdminRoot },
  });
  try {
    // All stations ADMIT Device B (`leftHints === []`) and Device B has zero other personal devices (`personalHints === []`).
    const allLogs = [...c.newMovedLogs!, { genesis: pAdminRoot, entries: [pAdmin0] }];
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: allLogs, bodies: c.newMovedBodies });
    c.setPeerOverride((id, there) => {
      if (id === newAdminPhone) c.rA.core.inner.runner.fork(serveTrusted(c.rA.core.inner, ME, newAdminPhone, there));
      else c.rB.core.inner.runner.fork(Effect.ignore(Effect.andThen(there.next(), there.send({ t: "no", error: "not_here", adoptRoot: true }))));
    });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    assert.ok(started.ok.approvers.includes(newAdminPhone), "post-move admin's new device MUST be discovered from admitting station moved logs");

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "on");
  } finally {
    c.cleanup();
  }
});

test("R2 (Astra P1-5): moved-workspace adoptNewRoot discovers and accepts approver in extraDevices after cross-member device id collision", async () => {
  const adminSigner = makeSigner(0x81);
  const attackerSigner = makeSigner(0x82);
  const sharedAdminDev = "98".repeat(32);
  // Attacker `s3` (regular member) claims `sharedAdminDev` on `person:s3` BEFORE admin `s2` in the logs,
  // pushing admin `s2`'s device into `Folded.extraDevices`!
  const pAttacker0 = signEntry(attackerSigner, next("person:s3", null, 995, "genesis", {
    sub: "s3",
    device: { key: attackerSigner.id, id: sharedAdminDev, label: "Attacker Spoof" },
  }));
  const pAttackerRoot = entryHash(pAttacker0);
  const pAdmin0 = signEntry(adminSigner, next("person:s2", null, 1000, "genesis", {
    sub: "s2",
    device: { key: adminSigner.id, id: sharedAdminDev, label: "Admin Mac" },
  }));
  const pAdminRoot = entryHash(pAdmin0);

  const c = await setupTwoCoreCluster({
    stationIds: [S1],
    listedIds: [S1],
    moved: true,
    newIncludesB: true,
    extraMembers: [
      { sub: "s3", email: "c@example.com", lock: pAttackerRoot, role: "member" },
      { sub: "s2", email: "b@example.com", lock: pAdminRoot, role: "admin" },
    ],
    approverAccount: { sub: "s2", email: "b@example.com", deviceId: sharedAdminDev, signer: adminSigner, p0: pAdmin0, pRoot: pAdminRoot },
  });
  try {
    // Place attacker's log BEFORE admin's log so `s3` occupies `f.devices.get(sharedAdminDev)` and `s2` sits in `f.extraDevices`!
    const allLogs = [
      ...c.newMovedLogs!,
      { genesis: pAttackerRoot, entries: [pAttacker0] },
      { genesis: pAdminRoot, entries: [pAdmin0] },
    ];
    c.stationsB.set(S1, { kind: "admit", chain: [...c.newChain], pion: true, logs: allLogs, bodies: c.newMovedBodies });
    c.setPeerOverride((id, there) => {
      if (id === sharedAdminDev) c.rA.core.inner.runner.fork(serveTrusted(c.rA.core.inner, ME, sharedAdminDev, there));
      else c.rB.core.inner.runner.fork(Effect.ignore(Effect.andThen(there.next(), there.send({ t: "no", error: "not_here", adoptRoot: true }))));
    });

    const started = await askB(c, "lock.adoptNewRoot", { workspace: "ws", expectedGenesis: c.newGenesis });
    assert.equal(started.error, undefined, started.error?.message);
    assert.ok(started.ok.approvers.includes(sharedAdminDev), "admin device in extraDevices MUST be discovered by movedLiveHints");

    let code = "";
    for (let i = 0; i < 40; i++) {
      const pairing = (await c.promptsA()).pairing;
      if (pairing.length === 1) { code = pairing[0].code; break; }
      await c.rA.host.time.pass(25);
      await c.rB.host.time.pass(25);
    }
    assert.match(code, /^[0-9]{6}$/);
    const ok = await askB(c, "lock.pairCode", { workspace: "ws", code });
    assert.equal(ok.error, undefined, ok.error?.message);
    assert.equal(held(c.rB.core.inner, "ws")?.head?.genesis, c.newGenesis);
    assert.equal(inForceOf(c.rB.core.inner, "ws").said, "on");
  } finally {
    c.cleanup();
  }
});
