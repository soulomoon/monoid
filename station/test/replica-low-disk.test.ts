import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { Effect, Exit, Scope, type Clock } from "effect";
import { TestClock } from "effect/testing";
import { PeerBus, Refused, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { oneBytes } from "../src/mesh/files.ts";
import { type DiskTier, nextDiskLowPaused } from "../src/ops/disk.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Copies, HANDOVER_QUIET_MS, RETRY_MOST_MS } from "../src/replica/copies.ts";
import { DISK_LOW_REFUSAL, keepers } from "../src/replica/peers.ts";
import { Store } from "../src/store/store.ts";
import { HOME, chat, dataDir } from "./replica-fakes.ts";
import { InlineRunner } from "./reference/replica-work.ts";

const sid = (hex: string) => hex.repeat(64);

type Json = any;
const scopes: Scope.Closeable[] = [];
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closing.splice(0).reverse()) await c().catch(() => {});
  for (const s of scopes.splice(0)) await Effect.runPromise(Scope.close(s, Exit.void));
});

function testClock(): Clock.Clock & { move: (ms: number) => Promise<void> } {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return Object.assign(clock, { move: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)) });
}

function across(v: Json): Json {
  const bytes = bytesOf(v);
  const copy = JSON.parse(JSON.stringify(v));
  return bytes === null ? copy : withBytes(copy, bytes);
}

type Node = { id: string; data: string; store: Store; copies: Copies; bus: PeerBus };

class LowDiskMesh {
  readonly nodes = new Map<string, Node>();
  readonly clock = testClock();
  readonly roster: string[] = [];
  readonly log: { from: string; to: string; what: string }[] = [];

  add(id: string, opts?: { diskTier?: () => Promise<DiskTier>; silentHello?: boolean }): Node {
    const data = dataDir(id.slice(0, 4));
    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    const bus = new PeerBus({ sleep: async () => {} });
    const fibers = new Fibers("copies", this.clock);
    const node = { id, data, store, bus } as Node;
    bus.attach(async (to, ws, request) => {
      const what = request?.method === "replica.put" ? `put:${request.kind}` : String(request?.method);
      this.log.push({ from: id, to, what });
      const there = this.nodes.get(to);
      if (there === undefined) throw new Error("station unreachable");
      return across(await there.bus.handle(ws ?? "", id, across(request)));
    });
    const runner = new InlineRunner({
      db: join(data, "stillfail.db"),
      replica: join(data, "replica"),
      dataDir: data,
      origin: id,
      now: () => this.clock.currentTimeMillisUnsafe(),
    });
    node.copies = new Copies({
      data,
      here: () => id,
      places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: id.slice(0, 4) }] }),
      roster: (ws) => (ws === HOME ? this.roster.map((s) => ({ id: s, name: s.slice(0, 4) })) : []),
      ask: (s, r) => {
        if (opts?.silentHello && r?.method === "replica.hello") {
          return Promise.resolve({ formerly: [], acceptCopies: true });
        }
        return bus.ask(s, r);
      },
      runner,
      fibers,
      changed: () => {},
      restart: async () => null,
      ...(opts?.diskTier !== undefined ? { diskTier: opts.diskTier } : {}),
    });
    bus.on("replica.", node.copies.answers());
    store.subscribe((c) => node.copies.told(c));
    this.nodes.set(id, node);
    this.roster.push(id);
    closing.push(async () => {
      await node.copies.close();
      await fibers.close();
      store.close();
    });
    return node;
  }

  async settle(stepMs = 1_500): Promise<void> {
    await this.clock.move(stepMs);
    for (let i = 0; i < 6; i++) {
      for (const n of this.nodes.values()) await n.copies.settle();
      await this.clock.move(50);
    }
    for (const n of this.nodes.values()) await n.copies.settle();
  }
}

test("nextDiskLowPaused hysteresis pauses on low, holds on soft, and clears only on ok", () => {
  assert.equal(nextDiskLowPaused(false, "ok"), false);
  assert.equal(nextDiskLowPaused(false, "soft"), false);
  assert.equal(nextDiskLowPaused(false, "low"), true);
  assert.equal(nextDiskLowPaused(true, "low"), true);
  assert.equal(nextDiskLowPaused(true, "soft"), true);
  assert.equal(nextDiskLowPaused(true, "ok"), false);
});

test("low disk pauses new incoming replica.put with hysteresis, keeps existing copies, fails over peers, and resumes on ok", async () => {
  const mesh = new LowDiskMesh();
  const origin = mesh.add(sid("a"));
  const peerIds = [sid("b"), sid("c"), sid("d")];
  for (const pid of peerIds) mesh.add(pid);

  for (const n of mesh.nodes.values()) await n.copies.start();

  // Origin creates initial chat -> replicated to its 2 primary rendezvous keepers.
  chat(origin.store, origin.data, "chat:first", null, 2);
  await mesh.settle();

  const primary = keepers(HOME, origin.id, mesh.roster);
  assert.equal(primary.length, 2);
  const lowPeer = mesh.nodes.get(primary[0]!)!;
  const healthyPeer = mesh.nodes.get(primary[1]!)!;
  const backupPeerId = peerIds.find((id) => !primary.includes(id))!;
  const backupPeer = mesh.nodes.get(backupPeerId)!;

  const heldBefore = await lowPeer.copies.kept.held(HOME, origin.id);
  assert.equal(heldBefore.gens.length, 1);
  assert.ok(heldBefore.gens[0]!.head !== null);
  const toBefore = heldBefore.gens[0]!.head!.to;
  assert.ok(toBefore > 0);

  // 1. Entering "soft" from healthy does NOT pause.
  lowPeer.copies.setDiskTier("soft");
  assert.equal(lowPeer.copies.diskLowPaused(), false);

  // 2. Entering "low" pauses incoming replica.put, announces acceptCopies: false via replica.hello,
  //    and NEVER hands over or deletes already-kept copies.
  mesh.log.length = 0;
  lowPeer.copies.setDiskTier("low");
  assert.equal(lowPeer.copies.diskLowPaused(), true);
  await mesh.settle();

  assert.ok(
    mesh.log.some((e) => e.from === lowPeer.id && e.to === origin.id && e.what === "replica.hello"),
    "low-disk transition re-announces replica.hello to workspace peers",
  );

  // Direct replica.put to lowPeer is explicitly refused with DISK_LOW_REFUSAL.
  await assert.rejects(
    origin.bus.ask(
      lowPeer.id,
      withBytes(
        { method: "replica.put", workspace: HOME, origin: origin.id, kind: "file", name: "a".repeat(64) },
        oneBytes(Buffer.from("payload")),
      ),
    ),
    (e: unknown) => e instanceof Refused && e.message === DISK_LOW_REFUSAL,
  );

  // New chat on origin routes to healthyPeer + backupPeer instead of lowPeer.
  mesh.log.length = 0;
  chat(origin.store, origin.data, "chat:while-low", null, 2);
  await mesh.settle();

  assert.equal(
    mesh.log.some((e) => e.from === origin.id && e.to === lowPeer.id && e.what.startsWith("put:")),
    false,
    "origin stops sending replica.put to low-disk keeper",
  );
  const healthyHeld = await healthyPeer.copies.kept.held(HOME, origin.id);
  const backupHeld = await backupPeer.copies.kept.held(HOME, origin.id);
  assert.ok(healthyHeld.gens[0]!.head!.to > toBefore, "healthy primary keeper receives new chat");
  assert.ok(backupHeld.gens[0]!.head!.to > toBefore, "next rendezvous keeper receives new chat");

  // Advance clock well past HANDOVER_QUIET_MS + RETRY_MOST_MS: already-kept copy on lowPeer MUST remain intact.
  await mesh.clock.move(HANDOVER_QUIET_MS + RETRY_MOST_MS + 10_000);
  await mesh.settle(500);
  const heldWhileLow = await lowPeer.copies.kept.held(HOME, origin.id);
  assert.equal(heldWhileLow.gens.length, 1, "already-kept copy must NOT be handed over or deleted on low disk");
  assert.equal(heldWhileLow.gens[0]!.head!.to, toBefore);

  // 3. Moving "low" -> "soft" stays paused (hysteresis prevents flapping).
  lowPeer.copies.setDiskTier("soft");
  assert.equal(lowPeer.copies.diskLowPaused(), true);

  // 4. Recovering to "ok" clears pause, re-announces replica.hello, and origin resumes syncing to lowPeer.
  mesh.log.length = 0;
  lowPeer.copies.setDiskTier("ok");
  assert.equal(lowPeer.copies.diskLowPaused(), false);
  await mesh.settle();

  const heldAfterRecovery = await lowPeer.copies.kept.held(HOME, origin.id);
  assert.ok(heldAfterRecovery.gens[0]!.head!.to > toBefore, "low-disk keeper resumes receiving copies after ok");
});

test("startup diskTier probe pauses immediately before any periodic relieving tick", async () => {
  const mesh = new LowDiskMesh();
  const origin = mesh.add(sid("a"));
  const lowBoot = mesh.add(sid("b"), { diskTier: async () => "low" });
  await origin.copies.start();
  await lowBoot.copies.start();

  assert.equal(lowBoot.copies.diskLowPaused(), true);
  const hello = await origin.bus.ask(lowBoot.id, { method: "replica.hello", workspace: HOME, formerly: [], acceptCopies: true });
  assert.equal(hello.acceptCopies, false);
  await assert.rejects(
    origin.bus.ask(
      lowBoot.id,
      withBytes(
        { method: "replica.put", workspace: HOME, origin: origin.id, kind: "file", name: "b".repeat(64) },
        oneBytes(Buffer.from("payload")),
      ),
    ),
    (e: unknown) => e instanceof Refused && e.message === DISK_LOW_REFUSAL,
  );
});

test("sender receiving direct low-disk Refused immediately switches keeper without retrying the full peer", async () => {
  const mesh = new LowDiskMesh();
  const origin = mesh.add(sid("a"));
  const peerIds = [sid("b"), sid("c"), sid("d")];
  const primary = keepers(HOME, origin.id, [origin.id, ...peerIds]);
  // Primary keeper does NOT broadcast hello on pause (simulates race where put arrives before hello).
  for (const pid of peerIds) {
    mesh.add(pid, { silentHello: pid === primary[0] });
  }
  for (const n of mesh.nodes.values()) await n.copies.start();

  const lowPeer = mesh.nodes.get(primary[0]!)!;
  const backupPeerId = peerIds.find((id) => !primary.includes(id))!;
  const backupPeer = mesh.nodes.get(backupPeerId)!;

  lowPeer.copies.setDiskTier("low");
  assert.equal(lowPeer.copies.diskLowPaused(), true);

  mesh.log.length = 0;
  chat(origin.store, origin.data, "chat:refusal-1", null, 2);
  await mesh.settle();

  const backupHeld = await backupPeer.copies.kept.held(HOME, origin.id);
  assert.equal(backupHeld.gens.length, 1, "sender immediately fails over to next rendezvous keeper on refusal");
  assert.ok(backupHeld.gens[0]!.head!.to > 0);

  // Subsequent changes must not keep hammering lowPeer.
  mesh.log.length = 0;
  chat(origin.store, origin.data, "chat:refusal-2", null, 2);
  await mesh.settle();
  assert.equal(
    mesh.log.some((e) => e.from === origin.id && e.to === lowPeer.id && e.what.startsWith("put:")),
    false,
    "low-disk peer stays marked non-accepting and is not retried",
  );
});

test("stale replica.hello reply with acceptCopies=true arriving after heard(acceptCopies=false) does not overwrite refusal", async () => {
  const mesh = new LowDiskMesh();
  const deferredHellos: Array<{ resolve: (v: Json) => void }> = [];
  const data = dataDir("race");
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const bus = new PeerBus({ sleep: async () => {} });
  const fibers = new Fibers("copies", mesh.clock);
  const originId = sid("a");
  const peerId = sid("b");
  const peer = mesh.add(peerId);
  mesh.roster.push(originId);

  const runner = new InlineRunner({
    db: join(data, "stillfail.db"),
    replica: join(data, "replica"),
    dataDir: data,
    origin: originId,
    now: () => mesh.clock.currentTimeMillisUnsafe(),
  });
  const originCopies = new Copies({
    data,
    here: () => originId,
    places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: "orig" }] }),
    roster: (ws) => (ws === HOME ? [originId, peerId].map((s) => ({ id: s, name: s.slice(0, 4) })) : []),
    ask: (to, r) => {
      if (to === peerId && r?.method === "replica.hello") {
        return new Promise((resolve) => {
          deferredHellos.push({ resolve });
        });
      }
      return peer.bus.handle(HOME, originId, across(r)).then(across);
    },
    runner,
    fibers,
    changed: () => {},
    restart: async () => null,
  });
  closing.push(async () => {
    await originCopies.close();
    await fibers.close();
    store.close();
  });

  await peer.copies.start();
  await originCopies.start();
  assert.ok(deferredHellos.length >= 1, "initial replica.hello to peer is in flight");

  // While the initial replica.hello is still in flight, peer announces acceptCopies: false via heard().
  originCopies.heard(peerId, HOME, [], false);
  // Now the stale initial hello reply arrives with acceptCopies: true.
  for (const h of deferredHellos.splice(0)) h.resolve({ formerly: [], acceptCopies: true });
  await Promise.resolve();
  await Promise.resolve();

  const peerEntry = originCopies.backupView(HOME).peers.find((p) => p.station === peerId);
  assert.equal(peerEntry?.acceptOthers, false, "stale hello(true) must not overwrite heard(acceptCopies=false)");
});

test("reverse out-of-order replica.hello: older hello(false) arriving after newer hello(true) does not roll back recovery", async () => {
  const mesh = new LowDiskMesh();
  const deferredHellos: Array<{ resolve: (v: Json) => void }> = [];
  const data = dataDir("race-rev");
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const fibers = new Fibers("copies", mesh.clock);
  const originId = sid("a");
  const peerId = sid("b");
  const peer = mesh.add(peerId);
  mesh.roster.push(originId);

  const runner = new InlineRunner({
    db: join(data, "stillfail.db"),
    replica: join(data, "replica"),
    dataDir: data,
    origin: originId,
    now: () => mesh.clock.currentTimeMillisUnsafe(),
  });
  const originCopies = new Copies({
    data,
    here: () => originId,
    places: () => ({ home: HOME, workspaces: [{ workspace: HOME, name: "orig" }] }),
    roster: (ws) => (ws === HOME ? [originId, peerId].map((s) => ({ id: s, name: s.slice(0, 4) })) : []),
    ask: (to, r) => {
      if (to === peerId && r?.method === "replica.hello") {
        return new Promise((resolve) => {
          deferredHellos.push({ resolve });
        });
      }
      return peer.bus.handle(HOME, originId, across(r)).then(across);
    },
    runner,
    fibers,
    changed: () => {},
    restart: async () => null,
  });
  closing.push(async () => {
    await originCopies.close();
    await fibers.close();
    store.close();
  });

  await peer.copies.start();
  await originCopies.start();
  // Trigger a second outgoing replica.hello so hello #1 and hello #2 are both in flight.
  originCopies.setDiskTier("low");
  assert.ok(deferredHellos.length >= 2, `expected >=2 in-flight hellos, got ${deferredHellos.length}`);
  const first = deferredHellos[0]!;
  const second = deferredHellos[1]!;

  // Deliver newer hello #2 (acceptCopies: true) first, then older hello #1 (acceptCopies: false).
  second.resolve({ formerly: [], acceptCopies: true });
  await Promise.resolve();
  await Promise.resolve();
  first.resolve({ formerly: [], acceptCopies: false });
  await Promise.resolve();
  await Promise.resolve();

  const peerEntry = originCopies.backupView(HOME).peers.find((p) => p.station === peerId);
  assert.equal(peerEntry?.acceptOthers, true, "older hello(false) must not roll back newer hello(true)");
});
