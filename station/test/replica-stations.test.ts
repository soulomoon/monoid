// A workspace's stations keeping each other's copies (replica/copies.ts, peers.ts, places.ts), over a mesh of the test's
// (a request's JSON and the bytes after it, as the station transport carries them; a station away fails it) and on the
// test's clock: a lost station's chats come back complete in a new one, from the stations that keep them; one away a
// month catches up; the stations that keep a copy change without fewer than two holding it; a
// workspace's copies stay with its stations; a station rolled back loses nothing they hold.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { Effect, Exit, Scope, type Clock } from "effect";
import { TestClock } from "effect/testing";
import { type Fs, direct } from "../src/drive/fs.ts";
import { CHECK_BYTES, LAN_ONLY, REUSE_ONLY, NoLink, NotLan, PeerBus, Refused, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { oneBytes } from "../src/mesh/files.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, peerCall } from "../src/mesh/peer.ts";
import { Cloud } from "../src/cloud/state.ts";
import { memoryMesh } from "./memory-mesh.ts";
import type { Traces } from "../src/mesh/traces.ts";
import { type Line, hearLines } from "../src/ops/log.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Copies, GATHER_MS, HANDOVER_QUIET_MS, NOT_LAN_FIRST_MS, NOT_LAN_MS, PEER_LEVEL_MIN_MS, RETRY_MOST_MS, RETRY_MS, keptDir, levelNewest } from "../src/replica/copies.ts";
import { type Head, asHead, isHex64 } from "../src/replica/format.ts";
import { keepers } from "../src/replica/peers.ts";
import type { NormalizedBackupConfig } from "../src/replica/backup-config.ts";
import { handOver, FolderPlace, type Known, type Place, level, nothingHeld } from "../src/replica/places.ts";
import { readCopy, takeBack } from "./reference/replica-restore.ts";
import type { Told } from "../src/replica/export.ts";
import { InlineRunner } from "./reference/replica-work.ts";
import { Store } from "../src/store/store.ts";
import { HOME, OTHER, attach, chat, dataDir, rowsOf, station } from "./replica-fakes.ts";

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

/// What crosses the mesh: its JSON as a copy, the bytes after it as they are.
function across(v: Json): Json {
  const bytes = bytesOf(v);
  const copy = JSON.parse(JSON.stringify(v));
  return bytes === null ? copy : withBytes(copy, bytes);
}

type Node = { id: string; data: string; store: Store; copies: Copies; up: boolean; workspaces: string[]; bus: PeerBus };

/// A workspace's stations on the test's mesh, each in the workspaces it says; its roster is `roster` as it is now.
class Mesh {
  readonly nodes = new Map<string, Node>();
  readonly rosters = new Map<string, string[]>();
  readonly clock = testClock();
  asks = 0;
  /// The requests each station was asked, by method (and kind, for `replica.put`).
  readonly asked = new Map<string, Map<string, number>>();
  /// Stations from before copies: they refuse every `replica.*` as an old station's default handler does.
  readonly old = new Set<string>();
  /// Stations no link to which opens (mesh/peer.ts `NoLink`: its dial failed).
  readonly gone = new Set<string>();
  /// Stations reached only through a relay or across the internet: a request that may go only on the local network
  /// (mesh/bus.ts `LAN_ONLY`) is not sent to them (`NotLan`), as mesh/peer.ts keeps it off such a path.
  readonly offLan = new Set<string>();
  /// How many requests were kept off such a path.
  offLanRefused = 0;
  /// Stations that answer, but whose `replica.put` gets no answer in time, as over a saturated uplink.
  readonly slow = new Set<string>();
  /// Every request, in the order asked: to which station, and what.
  readonly log: { to: string; what: string }[] = [];
  /// Stations asked through the station transport itself (mesh/peer.ts `peerCall`), as the test sets it up.
  readonly through = new Map<string, (ws: string | null, request: Json) => Promise<Json>>();

  add(id: string, workspaces: string[], made?: { data: string; store: Store }, busOpts?: { sleep?: (ms: number) => Promise<void>; traces?: () => Traces | null; backup?: () => NormalizedBackupConfig }): Node {
    const data = made?.data ?? dataDir(id.slice(0, 4));
    const store = made?.store ?? Store.open(join(data, "stillfail.db"), join(data, "archive"));
    const bus = new PeerBus({ sleep: busOpts?.sleep ?? (async () => {}) });
    const fibers = new Fibers("copies", this.clock);
    const node = { id, data, store, up: true, workspaces, bus } as Node;
    bus.attach(async (to, ws, request) => {
      if ((this.offLan.has(to) || this.offLan.has(id)) && request?.[LAN_ONLY] === true) {
        this.offLanRefused++;
        throw new NotLan("that station is not reached directly on this station's local network");
      }
      this.asks++;
      let m = this.asked.get(to);
      if (m === undefined) this.asked.set(to, (m = new Map()));
      // (a head, whole or as a patch of the one held, counts as a head put)
      const kind = typeof request?.kind === "string" && request.kind.startsWith("head") ? "head" : request?.kind;
      const what = request?.method === "replica.put" ? `put:${kind}` : String(request?.method);
      m.set(what, (m.get(what) ?? 0) + 1);
      this.log.push({ to, what });
      if (this.gone.has(to)) throw new NoLink("peer unavailable or does not support station RPC: timed out");
      const through = this.through.get(to);
      if (through !== undefined) return await through(ws, request);
      if (this.slow.has(to) && request?.method === "replica.put") throw new Error("peer request timed out; execution may have happened — query the same task key");
      const there = this.nodes.get(to);
      if (there === undefined || !there.up || !node.up) throw new Error("station unreachable");
      if (ws !== null && (!there.workspaces.includes(ws) || !(this.rosters.get(ws) ?? []).includes(id))) throw new Error("peer is not another station in this workspace");
      if (this.old.has(to)) throw new Refused("session and task key are required (at most 256 / 128 bytes)");
      return across(await there.bus.handle(ws ?? "", id, across(request)));
    });
    const runner = new InlineRunner({ db: join(data, "stillfail.db"), replica: join(data, "replica"), dataDir: data, origin: id, now: () => this.clock.currentTimeMillisUnsafe() });
    node.copies = new Copies({
      data,
      here: () => id,
      places: () => ({ home: node.workspaces[0] ?? null, workspaces: node.workspaces.map((w) => ({ workspace: w, name: `${id.slice(0, 4)} in ${w}` })) }),
      roster: (ws) => (this.rosters.get(ws) ?? []).map((s) => ({ id: s, name: s.slice(0, 4) })),
      ask: (s, r) => bus.ask(s, r),
      runner,
      fibers,
      changed: () => {},
      restart: async () => null,
      ...(busOpts?.traces ? { traces: busOpts.traces } : {}),
      ...(busOpts?.backup ? { backup: busOpts.backup } : {}),
    });
    (node as Json).runner = runner;
    bus.on("replica.", node.copies.answers());
    store.subscribe((c) => node.copies.told(c));
    this.nodes.set(id, node);
    closing.push(async () => {
      await node.copies.close();
      await runner.close();
      await fibers.close();
      try { store.close(); } catch {}
    });
    return node;
  }

  /// Every station's export and places brought to rest.
  async settle(): Promise<void> {
    for (let i = 0; i < 3; i++) for (const n of this.nodes.values()) if (n.up) await n.copies.settle();
  }
}

const id = (c: string) => c.repeat(64);

/// The stations that hold `origin`'s copy in `ws` (a head there), of `among`.
function holders(mesh: Mesh, ws: string, origin: string): string[] {
  return [...mesh.nodes.values()].filter((n) => existsSync(join(keptDir(n.data), ws, origin)) && readdirSync(join(keptDir(n.data), ws, origin)).some((g) => existsSync(join(keptDir(n.data), ws, origin, g, "head.json")))).map((n) => n.id);
}

/// `node` started again after its restore was brought: what it brought put in before its store opens.
function startAgain(node: Node): DatabaseSync {
  node.store.close();
  const ready = takeBack(node.data, join(node.data, "stillfail.db"), 0);
  assert.ok(ready !== null, "a restore was waiting");
  return new DatabaseSync(join(node.data, "stillfail.db"));
}

/// Every row that must survive of `ws`'s chats on `before` equals what `after` holds now, paths moved.
function same(before: DatabaseSync, beforeData: string, after: DatabaseSync, afterData: string, ws: string | null) {
  const want = rowsOf(before, ws, beforeData, afterData);
  const got = rowsOf(after, ws);
  for (const table of Object.keys(want)) assert.deepEqual([...got[table]!.entries()].sort(), [...want[table]!.entries()].sort(), `${table} as it was`);
  assert.ok(want.entries!.size > 30, "it had messages");
}

test("a lost station's chats come back complete in a new station, from the stations that keep them", async () => {
  const mesh = new Mesh();
  const [A, B, C, D] = [id("a"), id("b"), id("c"), id("d")];
  mesh.rosters.set(HOME, [A, B, C]);
  const made = station();
  const a = mesh.add(A, [HOME], made);
  mesh.add(B, [HOME]);
  mesh.add(C, [HOME]);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  // deleted after it was copied: deleted in the copies too
  made.store.deleteSession(made.deleted);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), keepers(HOME, A, [A, B, C]).sort());
  assert.deepEqual(holders(mesh, HOME, A).sort(), [B, C]);
  // a new station while A is there: A's backup is not offered (A answers; its chats are its own)
  mesh.rosters.set(HOME, [A, B, C, D]);
  const d = mesh.add(D, [HOME]);
  await d.copies.start();
  await mesh.settle();
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.equal(((await d.copies.restorable(HOME)) as Json[]).some((o) => o.station === A), false, "a station that is there is not offered");
  // A is lost
  a.up = false;
  const before = new DatabaseSync(made.db);
  const offered = (await d.copies.restorable(HOME)) as Json[];
  const of = offered.find((o) => o.station === A);
  assert.ok(of, "the lost station's copy is offered");
  assert.equal(of.chats, 2);
  // (D came: it is one of the two that keep A's copy now, the one it took the place of gave it up)
  assert.deepEqual(of.from.map((f: Json) => f.station).sort(), keepers(HOME, A, [A, B, C, D]).sort());
  await d.copies.restore(HOME, A, of.gen, { station: of.from.find((f: Json) => f.station !== D).station });
  const after = startAgain(d);
  same(before, made.data, after, d.data, null);
  // its file, as it was, where its message says
  const path = (JSON.parse((after.prepare("SELECT attachments FROM entries WHERE ts = 'a.pic'").get() as { attachments: string }).attachments) as { path: string }[])[0]!.path;
  assert.ok(path.startsWith(d.data));
  assert.equal(readFileSync(path, "utf8"), "a picture");
  // the deleted chat stays deleted; the archived one is there, archived
  assert.equal(after.prepare("SELECT COUNT(*) AS n FROM sessions WHERE key = 'chat:gone'").get()!.n, 0);
  assert.equal(JSON.stringify(after.prepare("SELECT text FROM entries").all()).includes("chat:gone"), false);
  assert.notEqual((after.prepare("SELECT archived_at FROM sessions WHERE key = 'chat:b'").get() as Json).archived_at, null);
  // the other workspace's chat was not in this one's copy
  assert.equal(after.prepare("SELECT COUNT(*) AS n FROM sessions WHERE key = 'chat:o'").get()!.n, 0);
  after.close();
  before.close();
});

test("a station away for a month catches up when it is back, told by nobody but its coming back", async () => {
  const mesh = new Mesh();
  const [A, B, C] = [id("a"), id("b"), id("c")];
  mesh.rosters.set(HOME, [A, B, C]);
  const made = station();
  const a = mesh.add(A, [HOME], made);
  const b = mesh.add(B, [HOME]);
  mesh.add(C, [HOME]);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  b.up = false;
  const thread = made.store.sessionThreads("chat:a")[0]!.thread.id;
  const day = 86_400_000;
  for (let i = 0; i < 30; i++) {
    made.store.insertMessage({ thread, ts: `day.${i}`, authorKind: "person", author: "p@x", text: `day ${i}` });
    await a.copies.settle();
    await mesh.clock.move(day);
  }
  const head = ((await a.copies.overview(HOME)) as Json);
  const was = mesh.asks;
  // a month of tries backing off: a few a day at most, none at all once it is back
  await mesh.clock.move(day);
  assert.ok(mesh.asks - was <= 24 * 6 + 10, `${mesh.asks - was} asks a day while it was away`);
  b.up = true;
  await b.copies.start();
  await mesh.settle();
  const keptB = new FolderPlace(keptDir(b.data));
  const held = await keptB.held(HOME, A);
  assert.equal(held.gens.at(-1)!.head!.to, head.to, "it holds as much as A has");
  const { folded } = readCopy(join(keptDir(b.data), HOME, A, held.gens.at(-1)!.gen));
  assert.ok(folded.table("entries").some((r) => r.text === "day 29"));
});

test("the stations that keep a copy change as stations come, and never fewer than two hold it meanwhile", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d", "e", "f", "1", "2", "3", "4", "5"].map(id);
  // a fourth station that takes one of the first three's place as A's keeper
  const first = [others[0]!, others[1]!, others[2]!];
  const newcomer = others.slice(3).find((s) => keepers(HOME, A, [A, ...first, s]).includes(s))!;
  assert.ok(newcomer);
  mesh.rosters.set(HOME, [A, ...first]);
  mesh.add(A, [HOME], station());
  for (const s of first) mesh.add(s, [HOME]);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  const was = holders(mesh, HOME, A);
  assert.equal(was.length, 2);
  // the newcomer joins but is not reached yet: the one it displaces keeps its copy
  mesh.rosters.set(HOME, [A, ...first, newcomer]);
  const n = mesh.add(newcomer, [HOME]);
  n.up = false;
  for (const x of mesh.nodes.values()) if (x.up) await x.copies.placesChanged();
  await mesh.settle();
  assert.ok(holders(mesh, HOME, A).length >= 2, "two hold it while the newcomer is away");
  assert.deepEqual(holders(mesh, HOME, A).sort(), was.sort());
  // it is reached: it is given the copy, then the one it displaced lets its own go
  n.up = true;
  await n.copies.start();
  await mesh.settle();
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), keepers(HOME, A, [A, ...first, newcomer]).sort());
});

test("a workspace's copies are kept only by its own stations, and a station that leaves one keeps nothing of it", async () => {
  const mesh = new Mesh();
  const [S, P, Q] = [id("a"), id("b"), id("c")];
  mesh.rosters.set(HOME, [S, P]);
  mesh.rosters.set(OTHER, [S, Q]);
  const made = station();
  const s = mesh.add(S, [HOME, OTHER], made);
  const p = mesh.add(P, [HOME]);
  const q = mesh.add(Q, [OTHER]);
  // P keeps a chat of its own in the home workspace: S keeps P's copy
  chat(p.store, p.data, "chat:p", null, 3);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  const inP = await new FolderPlace(keptDir(p.data)).origins(OTHER);
  assert.equal(inP.length, 0, "P keeps nothing of the other workspace");
  const keptP = (await new FolderPlace(keptDir(p.data)).origins(HOME)).find((o) => o.origin === S)!;
  const { folded: atP } = readCopy(join(keptDir(p.data), HOME, S, keptP.heads.at(-1)!.gen));
  assert.equal(atP.table("sessions").some((r) => r.key === "chat:o"), false);
  const keptQ = (await new FolderPlace(keptDir(q.data)).origins(OTHER)).find((o) => o.origin === S)!;
  const { folded: atQ } = readCopy(join(keptDir(q.data), OTHER, S, keptQ.heads.at(-1)!.gen));
  assert.deepEqual(atQ.table("sessions").map((r) => r.key), ["chat:o"]);
  assert.equal(JSON.stringify(atQ.table("entries")).includes("chat:a says"), false);
  assert.equal((await new FolderPlace(keptDir(q.data)).origins(HOME)).length, 0);
  // S leaves the home workspace: nothing of it stays on S
  assert.ok(existsSync(join(keptDir(s.data), HOME, P)));
  s.workspaces = [OTHER];
  await s.copies.placesChanged();
  assert.equal(existsSync(join(keptDir(s.data), HOME)), false);
  assert.equal(existsSync(join(s.data, "replica", "own", HOME)), false);
  // and P asked by a station not of the workspace refuses
  await assert.rejects(q.bus.ask(P, { method: "replica.list", workspace: HOME }));
});

async function closePair(stay = false) {
  const mesh = new Mesh();
  const [A, B] = [id("a"), id("b")];
  mesh.rosters.set(HOME, [A, B]);
  const a = mesh.add(A, [HOME]);
  const b = mesh.add(B, [HOME]);
  if (stay) chat(a.store, a.data, "chat:stay", null, 1);
  const thread = chat(a.store, a.data, "chat:gone", null, 1);
  const file = attach(a.data, "chat:gone", "only.txt", "exclusive");
  a.store.insertMessage({ thread, ts: "file", authorKind: "person", author: "a@example.com", text: "gone", attachments: [file] });
  await b.copies.start();
  await a.copies.start();
  await mesh.settle();
  const peer = new FolderPlace(keptDir(b.data));
  const before = await peer.held(HOME, A);
  const gen = before.gens[0]!.gen;
  const dir = join(peer.dir(HOME, A), gen);
  assert.equal(before.files.length, 1);
  mesh.log.length = 0;
  return { mesh, a, b, peer, gen, dir, runner: (a as Json).runner as InlineRunner };
}

for (const stay of [false, true]) test(`close sends the deletion to the online keeper before exit (survivor: ${stay})`, async () => {
  const { a, b, mesh, gen, dir, peer } = await closePair(stay);
  a.store.deleteSession("chat:gone");
  await a.copies.close();
  const held = await peer.held(HOME, a.id);
  assert.deepEqual(held.gens.map(g => g.gen), [gen]);
  assert.equal(held.gens[0]!.head!.chats, Number(stay));
  assert.deepEqual(held.files, []);
  assert.deepEqual(readCopy(dir).folded.table("entries").map(r => r.text), stay ? ["chat:stay says 0"] : []);
  assert.equal(mesh.log.filter(r => r.to === b.id && r.what === "put:head").length, 1);
  assert.ok(!mesh.log.some(r => r.what === "replica.hello"));
});

test("close sends a deletion after a transient keeper error", async () => {
  const { a, b, mesh, dir } = await closePair();
  mesh.slow.add(b.id);
  chat(a.store, a.data, "chat:next", null, 1);
  await a.copies.settle();
  const keeper = (await a.copies.overview(HOME) as Json).keepers[0];
  assert.equal(keeper.reason, "error");
  assert.match(keeper.error, /timed out/);
  mesh.slow.delete(b.id);
  mesh.log.length = 0;
  a.store.deleteSession("chat:gone");
  await a.copies.close();
  assert.deepEqual(readCopy(dir).folded.table("entries").map(r => r.text), ["chat:next says 0"]);
  assert.equal(mesh.log.filter(r => r.what === "put:head").length, 1);
  assert.ok(!mesh.log.some(r => r.what === "replica.hello"));
});

test("close does not retry a keeper failure during shutdown", async () => {
  const { a, mesh, dir } = await closePair();
  const entered = deferred(), release = deferred();
  const ask = a.bus.ask.bind(a.bus);
  let attempts = 0;
  a.bus.ask = async (to, request) => {
    if (request.kind?.startsWith("head")) {
      attempts++;
      entered.resolve();
      await release.promise;
      throw new Error("timed out");
    }
    return ask(to, request);
  };
  a.store.deleteSession("chat:gone");
  await a.copies.settleExport();
  await entered.promise;
  const closed = a.copies.close();
  release.resolve();
  await closed;
  assert.equal(attempts, 1);
  assert.ok(!mesh.log.some(r => r.what === "replica.hello"));
  assert.equal(readCopy(dir).folded.table("entries").length, 2);
});

for (const shared of [false, true]) test(`close sends a thread deletion across workspaces (shared: ${shared})`, async () => {
  const mesh = new Mesh();
  const [A, B, C] = [id("a"), id("b"), id("c")];
  mesh.rosters.set(HOME, [A, B]);
  mesh.rosters.set(OTHER, [A, C]);
  const a = mesh.add(A, [HOME, OTHER]);
  const b = mesh.add(B, [HOME]);
  const c = mesh.add(C, [OTHER]);
  const thread = chat(a.store, a.data, "chat:origin", null, 1);
  chat(a.store, a.data, "chat:other", OTHER, 1);
  a.store.joinThread(thread, "chat:other", "other");
  for (const n of [b, c, a]) await n.copies.start();
  await mesh.settle();
  const dir = join(keptDir(c.data), OTHER, A);
  const path = join(dir, readdirSync(dir)[0]!);
  const home = join(keptDir(b.data), HOME, A);
  const first = join(home, readdirSync(home)[0]!);
  const hasThread = (root: string) => readCopy(root).folded.table("entries").some(r => r.thread === thread);
  assert.ok(hasThread(first) && hasThread(path));
  const before = JSON.parse(readFileSync(join(path, "head.json"), "utf8"));
  mesh.log.length = 0;
  if (shared) a.store.deleteSession("chat:origin");
  else a.copies.told({ type: "threadRemoved", id: thread });
  await a.copies.close();
  const own = join(a.data, "replica", "own", OTHER, before.gen);
  const latest = JSON.parse(readFileSync(join(own, "head.json"), "utf8"));
  assert.ok(latest.to > before.to);
  assert.equal(hasThread(own), shared);
  assert.equal(JSON.parse(readFileSync(join(path, "head.json"), "utf8")).to, latest.to);
  assert.equal(hasThread(path), shared);
  if (!shared) assert.equal(hasThread(first), false);
  assert.equal(mesh.log.filter(r => r.to === B && r.what === "put:head").length, 1);
  assert.equal(mesh.log.filter(r => r.to === C && r.what === "put:head").length, 1);
});

for (const state of ["unchanged", "confirmed", "refused", "old", "off LAN", "removed", "partial", "export failed"]) {
  test(`close skips a keeper when ${state}`, async () => {
    const { a, b, mesh, runner } = await closePair();
    if (state === "partial" || state === "export failed") {
      const pass = runner.pass.bind(runner);
      runner.pass = async told => {
        if (state === "export failed") throw new Error("export failed");
        const result = await pass(told);
        result.heads[HOME] = { ...result.heads[HOME]!, partial: true };
        return result;
      };
    }
    if (state === "refused") a.copies.heard(b.id, HOME, [], false);
    if (state === "old") {
      mesh.old.add(b.id);
      await a.copies.answering(HOME, b.id);
    }
    if (state === "off LAN") {
      mesh.offLan.add(b.id);
      a.copies.heard(b.id, HOME, []);
      await a.copies.levelsSettled();
      assert.ok(mesh.offLanRefused > 0);
    }
    if (state === "removed") mesh.rosters.set(HOME, [a.id]);
    if (state !== "unchanged") a.store.deleteSession("chat:gone");
    if (state === "confirmed") await a.copies.settle();
    mesh.log.length = 0;
    const refused = mesh.offLanRefused;
    await a.copies.close();
    assert.deepEqual(mesh.log, []);
    assert.equal(mesh.offLanRefused, refused);
  });
}

for (const pending of [false, true]) test(`close leaves a keeper ahead in the same generation (pending: ${pending})`, async t => {
  const { a, b, mesh, dir, runner } = await closePair();
  const path = join(dir, "head.json");
  const ahead = { ...JSON.parse(readFileSync(path, "utf8")), to: 100000 };
  writeFileSync(path, JSON.stringify(ahead));
  const reset = t.mock.method(runner, "newGenerations");
  const release = deferred();
  if (pending) {
    const ask = a.bus.ask.bind(a.bus);
    a.bus.ask = async (to, request) => {
      const answer = await ask(to, request);
      await release.promise;
      return answer;
    };
    a.copies.heard(b.id, HOME, []);
  }
  a.store.deleteSession("chat:gone");
  const closed = a.copies.close();
  release.resolve();
  await closed;
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual(mesh.log.map(r => r.what), ["replica.held"]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), ahead);
});

for (const newer of [false, true]) test(`close waits for a keeper's pending head (newer deletion: ${newer})`, async () => {
  const { a, mesh, dir } = await closePair(true);
  const entered = deferred(), release = deferred();
  const ask = a.bus.ask.bind(a.bus);
  a.bus.ask = async (to, request) => {
    const answer = await ask(to, request);
    if (request.kind?.startsWith("head")) {
      entered.resolve();
      await release.promise;
    }
    return answer;
  };
  a.store.deleteSession("chat:gone");
  await a.copies.settleExport();
  await entered.promise;
  if (newer) a.store.deleteSession("chat:stay");
  const closed = a.copies.close();
  release.resolve();
  await closed;
  assert.equal(mesh.log.filter(r => r.what === "put:head").length, newer ? 2 : 1);
  assert.equal(readCopy(dir).folded.table("entries").length, newer ? 0 : 1);
});

test("close stops the pending head at the original deadline", async () => {
  const { a, mesh, dir } = await closePair();
  const entered = deferred<Json>();
  const release = deferred();
  const ask = a.bus.ask.bind(a.bus);
  a.bus.ask = async (to, request) => {
    if (!request.kind?.startsWith("head")) return ask(to, request);
    entered.resolve(request);
    await release.promise;
    throw new Error("no response");
  };
  a.store.deleteSession("chat:gone");
  const closed = a.copies.close();
  const request = await entered.promise;
  assert.equal(request[REUSE_ONLY], true);
  assert.equal(request[LAN_ONLY], true);
  await mesh.clock.move(9_999);
  request[CHECK_BYTES]();
  await mesh.clock.move(1);
  await closed;
  release.resolve();
  assert.throws(() => request[CHECK_BYTES](), /stopping/);
  await assert.rejects(bytesOf(request)![Symbol.asyncIterator]().next(), /stopping/);
  assert.equal(readCopy(dir).folded.table("entries").length, 2);
  assert.deepEqual(mesh.log.map(r => r.what), ["replica.held"]);
});

for (const reuse of [false, true]) test(`close exports a deletion before the gather timer and keeps it out of a later handover (reuse: ${reuse})`, async () => {
  const mesh = new Mesh();
  const [A, B] = [id("a"), id("b")];
  const work = [HOME, OTHER];
  for (const ws of work) mesh.rosters.set(ws, [A, B]);
  const a = mesh.add(A, work);
  const b = mesh.add(B, work);
  chat(a.store, a.data, "chat:other", OTHER, 1);
  chat(a.store, a.data, "chat:stay", null, 1);
  const key = "chat:gone";
  const thread = chat(a.store, a.data, key, null, 1);
  const file = attach(a.data, key, "only.txt", "exclusive");
  a.store.insertMessage({ thread, ts: "file", authorKind: "person", author: "p@x", text: "gone", attachments: [file] });
  await b.copies.start();
  await a.copies.start();
  await mesh.settle();
  const peer = new FolderPlace(keptDir(b.data));
  const before = await peer.held(HOME, A);
  const gen = before.gens[0]!.gen;
  const hash = before.files[0]!;
  const rows = (place: FolderPlace, ws: string, g: string) => readCopy(join(place.dir(ws, A), g)).folded.table("entries").map((r) => r.text);
  assert.ok(rows(peer, HOME, gen).includes("gone"));
  assert.equal(readFileSync(join(peer.dir(HOME, A), "files", hash), "utf8"), "exclusive");

  b.up = false;
  // As before a chat handoff, learn the peer is offline before shutdown starts.
  assert.equal(await a.copies.answering(HOME, B), false);
  const asks = mesh.asks;
  a.store.deleteSession(key);
  if (reuse) {
    const fresh = chat(a.store, a.data, key, null, 0);
    a.store.insertMessage({ thread: fresh, ts: "new", authorKind: "person", author: "p@x", text: "new instance" });
  }
  await a.copies.close();
  assert.equal(mesh.asks, asks);
  a.store.close();
  b.up = true;
  const next = mesh.add(A, work, { data: a.data, store: Store.open(join(a.data, "stillfail.db"), join(a.data, "archive")) });
  await next.copies.start();
  await mesh.settle();
  const dest = new FolderPlace(dataDir("handover"));
  const put = dest.put.bind(dest);
  dest.put = async (...args) => {
    if (args[3] === "head") throw new Error("interrupted");
    return put(...args);
  };
  await assert.rejects(handOver(peer, dest, HOME, A), /interrupted/);
  dest.put = put;
  assert.ok(await handOver(peer, dest, HOME, A));
  assert.ok(await handOver(peer, dest, OTHER, A));
  for (const place of [peer, dest]) {
    const held = await place.held(HOME, A);
    assert.deepEqual(held.gens.map((g) => g.gen), [gen]);
    assert.deepEqual(rows(place, HOME, gen), reuse ? ["chat:stay says 0", "new instance"] : ["chat:stay says 0"]);
    assert.deepEqual(held.files, []);
    assert.ok(!existsSync(join(place.dir(HOME, A), "files", hash)));
    assert.deepEqual(rows(place, OTHER, (await place.held(OTHER, A)).gens[0]!.gen), ["chat:other says 0"]);
  }
});

test("close takes a second deletion during a pass and finishes its remaining pages", async () => {
  const mesh = new Mesh();
  const a = mesh.add(id("a"), [HOME]);
  const runner = (a as Json).runner as InlineRunner;
  const gate = Promise.withResolvers<void>();
  const calls: Told[] = [];
  runner.pass = async (told) => {
    calls.push(told);
    if (calls.length === 1) await gate.promise;
    return { heads: {}, wrote: 1, read: 0, more: calls.length === 2, empty: false };
  };
  a.copies.told({ type: "threadRemoved", id: 5 });
  await mesh.clock.move(GATHER_MS);
  assert.equal(calls.length, 1);
  const tails = { entries: 2, letters: 1 };
  a.copies.told({ type: "sessionRemoved", key: "gone", tails });
  a.copies.told({ type: "session", key: "new" });
  const closed = a.copies.close();
  a.copies.told({ type: "threadRemoved", id: 6 });
  gate.resolve();
  await closed;
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0]!.removedThreads, [{ id: 5, ws: null }]);
  assert.deepEqual(calls[1]!.removedSessions, [{ key: "gone", ws: null, tails }]);
  assert.deepEqual(calls[1]!.sessions, ["new"]);
  assert.deepEqual(calls[1]!.removedThreads, []);
  assert.deepEqual(calls[2]!.removedSessions, []);
});

test("close shares its deadline with archive shutdown and stops exporting after it", async () => {
  const mesh = new Mesh();
  const a = mesh.add(id("a"), [HOME]);
  const runner = (a as Json).runner as InlineRunner;
  let exports = 0;
  runner.pass = async () => {
    exports++;
    return { heads: {}, wrote: 0, read: 0, more: false, empty: false };
  };
  a.copies.told({ type: "threadRemoved", id: 5 });
  const archive = Promise.withResolvers<void>();
  let stops = 0, closed = false;
  const closing = a.copies.close(() => {
    stops++;
    return archive.promise;
  });
  void closing.then(() => { closed = true; });
  assert.equal(a.copies.close(), closing);
  await mesh.clock.move(9999);
  assert.equal(closed, false);
  assert.equal(exports, 0);
  await mesh.clock.move(1);
  await closing;
  archive.resolve();
  await Promise.resolve();
  assert.equal(stops, 1);
  assert.equal(exports, 0);
});

test("a station rolled back to an older copy of its data loses nothing the others hold: a new generation beside it", async () => {
  const mesh = new Mesh();
  const [A, B, C] = [id("a"), id("b"), id("c")];
  mesh.rosters.set(HOME, [A, B, C]);
  const made = station();
  const a = mesh.add(A, [HOME], made);
  mesh.add(B, [HOME]);
  mesh.add(C, [HOME]);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  // its data as a backup keeps it
  const backup = dataDir("backup");
  rmSync(backup, { recursive: true, force: true });
  made.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  cpSync(made.data, backup, { recursive: true });
  const thread = made.store.sessionThreads("chat:a")[0]!.thread.id;
  made.store.insertMessage({ thread, ts: "after.backup", authorKind: "person", author: "p@x", text: "said after the backup" });
  await mesh.settle();
  const held = await new FolderPlace(keptDir(mesh.nodes.get(B)!.data)).held(HOME, A);
  const genBefore = held.gens.at(-1)!;
  // the backup put back, the station started again
  await a.copies.close();
  a.up = false;
  a.store.close();
  rmSync(made.data, { recursive: true, force: true });
  cpSync(backup, made.data, { recursive: true });
  mesh.nodes.delete(A);
  const again = mesh.add(A, [HOME], { data: made.data, store: Store.open(made.db, join(made.data, "archive")) });
  again.store.insertMessage({ thread, ts: "after.restore", authorKind: "person", author: "p@x", text: "said after it was put back" });
  await again.copies.start();
  await mesh.settle();
  for (const keeper of [B, C]) {
    const gens = (await new FolderPlace(keptDir(mesh.nodes.get(keeper)!.data)).held(HOME, A)).gens;
    assert.equal(gens.length, 2, "both generations kept");
    const old = gens.find((g) => g.gen === genBefore.gen)!;
    assert.equal(old.head!.to, genBefore.head!.to, "the older generation as it was");
    const { folded: lost } = readCopy(join(keptDir(mesh.nodes.get(keeper)!.data), HOME, A, old.gen));
    assert.ok(lost.table("entries").some((r) => r.text === "said after the backup"), "what the backup lacks is still held");
    const { folded: now } = readCopy(join(keptDir(mesh.nodes.get(keeper)!.data), HOME, A, gens.find((g) => g.gen !== genBefore.gen)!.gen));
    assert.ok(now.table("entries").some((r) => r.text === "said after it was put back"));
  }
});

test("a copy whose writer stopped between a batch and its head is the copy as its head says, and the next batch goes on from it", async () => {
  const mesh = new Mesh();
  const [A, B, D] = [id("a"), id("b"), id("d")];
  mesh.rosters.set(HOME, [A, B]);
  const made = station();
  const a = mesh.add(A, [HOME], made);
  const b = mesh.add(B, [HOME]);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  const place = new FolderPlace(keptDir(b.data));
  const gen = (await place.held(HOME, A)).gens[0]!;
  // a batch put there whole, then the writer stopped before the head (and half of another, left as it was)
  const stray = "9999999990-9999999990-deadbeef.ndjson.zst";
  mkdirSync(join(place.dir(HOME, A), gen.gen, "log"), { recursive: true });
  await place.put(HOME, A, gen.gen, "batch", stray, Buffer.from("not a whole batch"));
  const before = new DatabaseSync(made.db);
  a.up = false;
  mesh.rosters.set(HOME, [A, B, D]);
  const d = mesh.add(D, [HOME]);
  await d.copies.start();
  const of = ((await d.copies.restorable(HOME)) as Json[]).find((o) => o.station === A)!;
  await d.copies.restore(HOME, A, of.gen, { station: B });
  const after = startAgain(d);
  same(before, made.data, after, d.data, null);
  after.close();
  before.close();
  // the writer back (started again): what it writes next goes on from the head, and the stray batch goes
  a.up = true;
  mesh.rosters.set(HOME, [A, B]);
  await a.copies.start();
  const thread = made.store.sessionThreads("chat:a")[0]!.thread.id;
  made.store.insertMessage({ thread, ts: "on", authorKind: "person", author: "p@x", text: "goes on" });
  await a.copies.settle();
  const now = (await place.held(HOME, A)).gens[0]!;
  assert.equal(now.batches.includes(stray), false);
  assert.ok(now.head!.to > gen.head!.to);
});

test("a keeper is sent each new batch and head alone: what it holds is asked only as the station starts", async () => {
  const mesh = new Mesh();
  const [A, B] = [id("a"), id("b")];
  mesh.rosters.set(HOME, [A, B]);
  const made = station();
  const a = mesh.add(A, [HOME], made);
  mesh.add(B, [HOME]);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  const before = new Map(mesh.asked.get(B));
  const thread = made.store.sessionThreads("chat:a")[0]!.thread.id;
  const N = 12;
  for (let i = 0; i < N; i++) {
    made.store.insertMessage({ thread, ts: `n.${i}`, authorKind: "person", author: "p@x", text: `message ${i}` });
    await a.copies.settle();
  }
  // a pass with nothing new levels nothing
  await a.copies.settle();
  const after = mesh.asked.get(B)!;
  const delta = (k: string) => (after.get(k) ?? 0) - (before.get(k) ?? 0);
  assert.equal(delta("replica.held"), 0, "no listing asked of it");
  assert.equal(delta("put:head"), N, "a head a pass");
  // (a batch a pass, and those small batches folded into one now and then)
  assert.ok(delta("put:batch") >= N && delta("put:batch") <= N + Math.ceil(N / 3), `${delta("put:batch")} batches sent`);
  const { folded } = readCopy(join(keptDir(mesh.nodes.get(B)!.data), HOME, A, (await new FolderPlace(keptDir(mesh.nodes.get(B)!.data)).held(HOME, A)).gens[0]!.gen));
  assert.ok(folded.table("entries").some((r) => r.text === `message ${N - 1}`));
});

test("while a keeper is not reached, the next station holds the copy; once it is back, it is given the copy and the next lets its own go", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  const down = mesh.nodes.get(first!)!;
  down.up = false;
  for (const n of mesh.nodes.values()) if (n.up) await n.copies.start();
  await mesh.settle();
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort(), "the next one holds it while the first is away");
  const o = (await a.copies.overview(HOME)) as Json;
  const away = o.keepers.find((k: Json) => k.station === first);
  assert.equal(away.reason, "offline");
  assert.equal(o.keepers.find((k: Json) => k.station === third).error, null, "the next one is among those said to hold it");
  // the first back: it is brought the copy, the third hands over and lets its own go
  down.up = true;
  await down.copies.start();
  await mesh.settle();
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [first!, second!].sort());
});

test("a keeper whose dial times out before a connection comes is said offline at once, asked no hello after its failures, and the next station holds the copy (mesh/peer.ts: a dial late is NoLink)", async () => {
  /// The same four stations, the first kept from: `gone` by the test's mesh (NoLink at once), or `dial`, asked through
  /// the station transport whose dials hang until given up, as iroh's to a station that is not there (20 ms a request).
  const run = async (how: "gone" | "dial") => {
    const mesh = new Mesh();
    const A = id("a");
    const others = ["b", "c", "d"].map(id);
    mesh.rosters.set(HOME, [A, ...others]);
    const a = mesh.add(A, [HOME], station());
    for (const s of others) mesh.add(s, [HOME]);
    const [first, second] = keepers(HOME, A, [A, ...others]);
    const third = others.find((s) => s !== first && s !== second)!;
    const failures: unknown[] = [];
    // (requests through the transport fail by its wall timer, not the test's clock: each waited for before the clock
    // moves, so a retry's timer is armed before it is due, as it is for one failing at once)
    const pending = new Set<Promise<unknown>>();
    const quiet = async () => {
      for (;;) {
        await mesh.settle();
        if (pending.size === 0) return;
        await Promise.allSettled([...pending]);
      }
    };
    let givenUp = 0;
    if (how === "gone") mesh.gone.add(first!);
    else {
      const endpoints = memoryMesh();
      const source = await endpoints.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
      closing.push(() => source.close());
      const hanging = new Proxy(source, {
        get(e, prop) {
          if (prop === "connect") return (_addr: unknown, _offered: unknown, _more: unknown, gaveUp?: Promise<void>) =>
            new Promise((_, reject) => void gaveUp?.then(() => { givenUp++; reject(new Error("dial given up")); }));
          const v = (e as any)[prop];
          return typeof v === "function" ? v.bind(e) : v;
        },
      });
      const cloud: Json = Object.assign(Object.create(Cloud.prototype), {
        state: { workspace: HOME, workspace_name: HOME, name: "", station: source.id(), peers: [{ id: first }], revocations: [], joined: [] },
        lock: null,
        peersCurrent: true,
        relays: () => [],
      });
      const call = peerCall(hanging, cloud, (peer) => ({ id: peer }), undefined, 20, { checkMs: 60_000 });
      mesh.through.set(first!, (ws, request) => {
        const asked = call(first!, ws, request).catch((error) => { failures.push(error); throw error; });
        pending.add(asked);
        void asked.finally(() => pending.delete(asked)).catch(() => {});
        return asked;
      });
    }
    for (const n of mesh.nodes.values()) await n.copies.start();
    await quiet();
    await mesh.clock.move(60_000);
    await quiet();
    const o = (await a.copies.overview(HOME)) as Json;
    return {
      failures,
      givenUp,
      hellos: mesh.log.filter((r) => r.to === first && r.what === "replica.hello").length,
      asked: mesh.log.filter((r) => r.to === first && r.what !== "replica.hello").length,
      said: mesh.log.filter((r) => r.to === first).map((r) => r.what).join(","),
      holdersRight: JSON.stringify(holders(mesh, HOME, A).sort()) === JSON.stringify([second!, third].sort()),
      reason: o.keepers.find((k: Json) => k.station === first).reason,
      thirdError: o.keepers.find((k: Json) => k.station === third).error,
    };
  };
  const gone = await run("gone");
  const dial = await run("dial");
  assert.ok(dial.failures.length > 0, "the first was asked, through its dial");
  for (const e of dial.failures) {
    assert.ok(e instanceof NoLink, `failed as no link: ${(e as Error).message}`);
    assert.equal((e as Error).message, "the other station did not answer: its connection timed out");
  }
  assert.ok(dial.givenUp > 0, "its dials given up");
  assert.ok(dial.asked > 0 && gone.asked > 0, "copies asked of it");
  assert.equal(dial.hellos, gone.hellos, `no hello asked after its failures: only those every station is told, as of a station no link opens to (${dial.said} / ${gone.said})`);
  assert.ok(dial.holdersRight, "the next station holds the copy at once");
  assert.equal(dial.reason, "offline");
  assert.equal(dial.thirdError, null, "the next one is among those said to hold it");
});

test("copies go only to stations on the local network: one reached through a relay is sent nothing, said nowhere, and the next station keeps the copy", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  mesh.offLan.add(first!);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort(), "the stations on the local network hold it");
  const toFirst = mesh.asked.get(first!) ?? new Map();
  assert.deepEqual([...toFirst.keys()].filter((k) => k !== "replica.hello"), [], "nothing but hellos went to the one off the local network");
  const o = (await a.copies.overview(HOME)) as Json;
  assert.equal(o.keepers.some((k: Json) => k.station === first), false, "it is not said to keep the copy");
  assert.equal(a.copies.history(HOME).some((r) => r.target === first), false, "nor written in the history as failing");
  // still away from the local network once it is tried again: the copy stays where it is, and nothing more goes to it
  await mesh.clock.move(11 * 60_000);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort());
  assert.deepEqual([...(mesh.asked.get(first!) ?? new Map()).keys()].filter((k) => k !== "replica.hello"), []);
  // on the local network again: once its mark is over, it is brought the copy and the stand-in lets its own go
  mesh.offLan.delete(first!);
  await mesh.clock.move(11 * 60_000);
  await a.copies.placesChanged();
  await mesh.settle();
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [first!, second!].sort());
});

test("a station whose connection is not direct yet as its first copy is asked gets the copy once it is, with nothing else asking again", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const B = id("b");
  mesh.rosters.set(HOME, [A, B]);
  const a = mesh.add(A, [HOME], station());
  mesh.add(B, [HOME]);
  // (the two stations started together: the first ask finds the path not direct yet)
  mesh.offLan.add(B);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  await mesh.clock.move(5_000);
  await mesh.settle();
  assert.ok(mesh.offLanRefused > 0, "its copy was asked while the path was not direct");
  assert.deepEqual(holders(mesh, HOME, A), [], "nothing went off the local network");
  // (still off it once let back in: left out twice as long, nothing sent)
  const refused = mesh.offLanRefused;
  await mesh.clock.move(NOT_LAN_FIRST_MS);
  await a.copies.levelsSettled();
  assert.ok(mesh.offLanRefused > refused, "tried again once let back in, by its own timer");
  assert.deepEqual(holders(mesh, HOME, A), []);
  // (its path direct a moment later: the copy goes once it is let back in, by its own timer alone: no pass asked)
  mesh.offLan.delete(B);
  await mesh.clock.move(NOT_LAN_FIRST_MS);
  await a.copies.levelsSettled();
  assert.deepEqual(holders(mesh, HOME, A), [], "not before its time out is over (twice as long now)");
  await mesh.clock.move(NOT_LAN_FIRST_MS);
  await a.copies.levelsSettled();
  assert.deepEqual(holders(mesh, HOME, A), [B], "kept on the station once its path is direct");
  assert.ok(NOT_LAN_FIRST_MS * 2 < NOT_LAN_MS);
});

test("a keeper that answers but whose copies time out is tried again and gets no stand-in; it is not said offline", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  // (the first answers every request but its puts, which time out: this station's uplink full)
  mesh.slow.add(first!);
  for (const n of mesh.nodes.values()) await n.copies.start();
  await mesh.settle();
  for (let i = 0; i < 4; i++) {
    await mesh.clock.move(60_000);
    await mesh.settle();
  }
  assert.deepEqual(holders(mesh, HOME, A), [second], "the copy where it went; no stand-in holds one");
  assert.equal([...(mesh.asked.get(third) ?? new Map()).keys()].filter((k) => k.startsWith("put:")).length, 0, "nothing put to the next station");
  assert.ok((mesh.asked.get(first!)!.get("put:batch") ?? 0) >= 3, "the slow one tried again, with the backoff");
  const o = (await a.copies.overview(HOME)) as Json;
  assert.deepEqual(o.keepers.map((k: Json) => k.station).sort(), [first!, second!].sort(), "only the two it falls to keep it");
  const slow = o.keepers.find((k: Json) => k.station === first);
  assert.equal(slow.reason, "error", "it answers: said as an error, not offline");
  assert.match(slow.error, /timed out/);
  // (fast again: the next try brings it the copy)
  mesh.slow.delete(first!);
  await mesh.clock.move(RETRY_MOST_MS);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [first!, second!].sort());
  assert.equal(((await a.copies.overview(HOME)) as Json).keepers.find((k: Json) => k.station === first).error, null);
});

test("with both keepers away, the stand-ins are brought their first copies one at a time", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d", "e"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const order = keepers(HOME, A, [A, ...others]);
  const [first, second] = order;
  const standIns = others.filter((s) => s !== first && s !== second);
  // (no link to either keeper opens: they are away, and the next two stand in)
  mesh.gone.add(first!);
  mesh.gone.add(second!);
  for (const n of mesh.nodes.values()) if (!mesh.gone.has(n.id)) await n.copies.start();
  await mesh.settle();
  for (let i = 0; i < 3; i++) {
    await mesh.clock.move(60_000);
    await mesh.settle();
  }
  assert.deepEqual(holders(mesh, HOME, A).sort(), [...standIns].sort(), "both stand-ins hold it in the end");
  // (what was asked of each stand-in to bring it its copy: the one's requests all before the other's)
  const copying = mesh.log.map((x, i) => ({ ...x, i })).filter((x) => standIns.includes(x.to) && (x.what.startsWith("put:") || x.what === "replica.held"));
  const at = (s: string) => copying.filter((x) => x.to === s).map((x) => x.i);
  const [one, two] = [...standIns].sort((x, y) => Math.min(...at(x)) - Math.min(...at(y)));
  assert.ok(at(one!).length > 0 && at(two!).length > 0);
  assert.ok(Math.max(...at(one!)) < Math.min(...at(two!)), `one first copy at a time: ${JSON.stringify(copying.map((x) => [x.to.slice(0, 1), x.what]))}`);
  const o = (await a.copies.overview(HOME)) as Json;
  for (const k of [first, second]) assert.equal(o.keepers.find((x: Json) => x.station === k).reason, "offline", "one no link opens to is said offline");
});

test("a keeper from before copies is said old, warned of and asked nothing again until it says it is up; the next station holds the copy meanwhile", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  mesh.old.add(first!);
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    for (const n of mesh.nodes.values()) if (n.id !== first) await n.copies.start();
    await mesh.settle();
    await mesh.clock.move(60_000);
    await mesh.settle();
    assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort(), "the next one holds it in the old one's place");
    const o = (await a.copies.overview(HOME)) as Json;
    const old = o.keepers.find((k: Json) => k.station === first);
    assert.equal(old.reason, "old");
    assert.match(old.error, /are required/);
    assert.equal(o.keepers.find((k: Json) => k.station === third).error, null);
    const asked = () => [...(mesh.asked.get(first!) ?? new Map()).values()].reduce((x, y) => x + y, 0);
    // (the station standing in for it holds the copy and is not one to keep it: its hand-over waits for the old one,
    // asking it nothing, however its first hand-over and the copy it was brought came in turn)
    await mesh.nodes.get(third)!.copies.placesChanged();
    await mesh.settle();
    const before = asked();
    // a pass, and an hour on the clock: nothing asked of it again
    const thread = a.store.sessionThreads("chat:a")[0]!.thread.id;
    a.store.insertMessage({ thread, ts: "old.1", authorKind: "person", author: "p@x", text: "while it is old" });
    for (let i = 0; i < 6; i++) {
      await mesh.clock.move(10 * 60_000);
      await mesh.settle();
    }
    assert.equal(asked(), before, "no retry of a station from before copies");
    assert.deepEqual(lines.filter((l) => l.message === "a place not brought level" && l.fields.place === first), [], "no warning of it");
    // updated, it says it is up: brought level at once, and the third lets its own go
    mesh.old.delete(first!);
    await mesh.nodes.get(first!)!.copies.start();
    await mesh.settle();
    await mesh.clock.move(60_000);
    await mesh.settle();
    assert.deepEqual(holders(mesh, HOME, A).sort(), [first!, second!].sort());
    assert.equal(((await a.copies.overview(HOME)) as Json).keepers.find((k: Json) => k.station === first).error, null);
  } finally {
    hearLines(null);
  }
});

test("a stand-in hands a copy to the keeper that comes back while the other is from before copies, asking that one nothing, and keeps its own until it is up", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  mesh.old.add(first!);
  mesh.gone.add(second!);
  for (const n of mesh.nodes.values()) if (n.id !== first && n.id !== second) await n.copies.start();
  await mesh.settle();
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A), [third], "the third alone holds it while one keeper is old and the other away");
  // (the station whose copy it is goes away, and the keeper that was away comes back: the stand-in is all it has)
  a.up = false;
  const asked = () => [...(mesh.asked.get(first!) ?? new Map()).values()].reduce((x, y) => x + y, 0);
  mesh.gone.delete(second!);
  await mesh.nodes.get(second!)!.copies.start();
  await mesh.settle();
  const before = asked();
  for (let i = 0; i < 6; i++) {
    await mesh.clock.move(10 * 60_000);
    await mesh.settle();
  }
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort(), "handed to the keeper that came back, and kept by the stand-in meanwhile");
  assert.equal(asked(), before, "nothing asked of the old one by the hand-over or its retries");
});

test("the export failing is said in the settings, and tried again with a backoff until it goes", async () => {
  const mesh = new Mesh();
  const A = id("a");
  mesh.rosters.set(HOME, [A]);
  const a = mesh.add(A, [HOME], station());
  await a.copies.start();
  await mesh.settle();
  // its thread ends: every pass fails until it is started again
  const fail = { on: true };
  const real = (a as Json).runner as InlineRunner;
  const pass = real.pass.bind(real);
  real.pass = (told) => (fail.on ? Promise.reject(new Error("the copies' thread ended (1)")) : pass(told));
  const thread = a.store.sessionThreads("chat:a")[0]!.thread.id;
  a.store.insertMessage({ thread, ts: "x", authorKind: "person", author: "p@x", text: "while it is down" });
  await a.copies.settle();
  const o = (await a.copies.overview(HOME)) as Json;
  assert.match(o.stopped.error, /thread ended/);
  const tries = o.stopped.tries;
  await mesh.clock.move(4_000);
  assert.equal(((await a.copies.overview(HOME)) as Json).stopped.tries, tries, "not again before its backoff");
  fail.on = false;
  await mesh.clock.move(60_000);
  await a.copies.settle();
  assert.equal(((await a.copies.overview(HOME)) as Json).stopped, null);
});

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

test("a batch compacted away while an export pass is in flight: Copies waits for #passing and retries with the newer head without warning", async () => {
  const mesh = new Mesh();
  const [A, B] = [id("a"), id("b")];
  mesh.rosters.set(HOME, [A, B]);
  const made = station();
  const a = mesh.add(A, [HOME], made);
  const b = mesh.add(B, [HOME]);

  // Intercept B's first replica.held so A's initial #level pauses while holding head1 (keeping.error is null).
  const heldReached = deferred<void>();
  const heldGate = deferred<void>();
  const origHandle = b.bus.handle.bind(b.bus);
  let interceptHeld = true;
  b.bus.handle = async (ws, peer, req) => {
    if (interceptHeld && req?.method === "replica.held") {
      interceptHeld = false;
      heldReached.resolve();
      await heldGate.promise;
    }
    return origHandle(ws, peer, req);
  };

  // Wrap A's runner.pass: on the second pass, simulate compaction replacing b1 with b1New before #passing finishes.
  const real = (a as Json).runner as InlineRunner;
  const realPass = real.pass.bind(real);
  const passStarted = deferred<void>();
  const passGate = deferred<void>();
  let passCount = 0;
  let replacedFrom: string | null = null;
  let replacedTo: string | null = null;
  let replacedLogDir: string | null = null;
  real.pass = async (told) => {
    passCount++;
    const res = await realPass(told);
    const h = res.heads[HOME];
    if (passCount === 2 && h !== undefined && h.batches.length > 0) {
      const b1 = h.batches[0]!;
      const logDir = join(a.data, "replica", "own", HOME, h.gen, "log");
      const b1Path = join(logDir, b1);
      const b1New = b1.replace(/-([0-9a-f]{8})\.ndjson\.zst$/, "-deadbeef.ndjson.zst");
      cpSync(b1Path, join(logDir, b1New));
      rmSync(b1Path);
      replacedFrom = b1;
      replacedTo = b1New;
      replacedLogDir = logDir;
      h.batches = h.batches.map((x) => (x === b1 ? b1New : x));
      passStarted.resolve();
      await passGate.promise;
    } else if (replacedFrom !== null && replacedTo !== null && h !== undefined) {
      h.batches = h.batches.map((x) => (x === replacedFrom ? replacedTo! : x));
    }
    return res;
  };

  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    await b.copies.start();
    const aStart = a.copies.start();
    await heldReached.promise;

    // Trigger an in-flight #pass() on A that deletes b1 and holds #passing open on passGate.
    const thread = made.store.sessionThreads("chat:a")[0]!.thread.id;
    made.store.insertMessage({ thread, ts: "race.2", authorKind: "person", author: "p@x", text: "during compact" });
    await mesh.clock.move(1_000);
    await passStarted.promise;

    // Release replica.held: A's #level tries own.batch(b1) -> ENOENT -> awaits in-flight #passing.
    heldGate.resolve();
    await readFile(join(replacedLogDir!, replacedFrom!)).catch(() => {});
    passGate.resolve();

    await aStart;
    await mesh.settle();

    assert.deepEqual(
      lines.filter((l) => l.message === "a place not brought level"),
      [],
      "no warning emitted when ENOENT recovers via in-flight #passing",
    );
    const o = (await a.copies.overview(HOME)) as Json;
    assert.equal(o.keepers.find((k: Json) => k.station === B).error, null);
    const keptB = new FolderPlace(keptDir(b.data));
    const heldAfter = await keptB.held(HOME, A);
    const { folded } = readCopy(join(keptDir(b.data), HOME, A, heldAfter.gens.at(-1)!.gen));
    assert.ok(folded.table("entries").some((r) => r.text === "during compact"));
  } finally {
    hearLines(null);
  }
});

test("level treats putFile ENOENT for an ordinary attachment as missing, while rethrowing ENOENT for transcriptFiles chunks", async () => {
  const origin = id("a");
  const fileHash = "1".repeat(64);
  const chunkHash = "2".repeat(64);
  const batch = "0000000001-0000000004-00000000.ndjson.zst";
  const enoent = (path: string) => Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });

  // Case 1: ordinary attachment disappears between sources() and putFile() -> missing += 1, head still written.
  const putKinds: string[] = [];
  const place1: Place = {
    held: async () => nothingHeld(),
    put: async (_ws, _origin, _gen, kind, name) => { putKinds.push(`${kind}:${name}`); },
    putFile: async (_ws, _origin, _hash, source) => { throw enoent(String(source)); },
    drop: async () => {},
  };
  const head1: Head = {
    v: 1,
    origin,
    workspace: HOME,
    name: "a",
    dataDir: "",
    gen: "lz5x0-0123abcd",
    to: 4,
    made: 40,
    chats: 1,
    messages: 1,
    bytes: 10,
    batches: [batch],
    files: { [fileHash]: 10 },
    runs: [{ run: "r1", from: 1 }],
  };
  const done1 = await level(place1, HOME, {
    head: head1,
    batch: async () => Buffer.from("b"),
    sources: async () => new Map([[fileHash, "/gone/attachment"]]),
  });
  assert.equal(done1.behind, false);
  if (!done1.behind) {
    assert.equal(done1.missing, 1);
    assert.equal(done1.known.files.has(fileHash), false);
  }
  assert.deepEqual(putKinds, [`batch:${batch}`, "head:head.json"]);

  // Case 2: transcriptFiles chunk disappears -> ENOENT still throws so outer levelNewest can retry with a newer head.
  const head2: Head = {
    ...head1,
    files: {},
    transcriptFiles: { [chunkHash]: 10 },
  };
  await assert.rejects(
    level(place1, HOME, {
      head: head2,
      batch: async () => Buffer.from("b"),
      sources: async () => new Map([[chunkHash, "/gone/chunk"]]),
    }),
    (e: unknown) => (e as { code?: unknown } | null)?.code === "ENOENT",
  );
});

test("level puts the chats' head before the transcripts it lacks, partial, and the whole head after them", async () => {
  const origin = id("a");
  const fileHash = "1".repeat(64);
  const t = ["2", "3", "4", "5"].map((c) => c.repeat(64));
  const batch = "0000000001-0000000004-00000000.ndjson.zst";
  const head: Head = {
    v: 1,
    origin,
    workspace: HOME,
    name: "a",
    dataDir: "",
    gen: "lz5x0-0123abcd",
    to: 4,
    made: 40,
    chats: 1,
    messages: 1,
    bytes: 10,
    batches: [batch],
    files: { [fileHash]: 10 },
    transcriptFiles: Object.fromEntries(t.map((h) => [h, 1])),
    runs: [{ run: "r1", from: 1 }],
  };
  const puts: string[] = [];
  const heads: Head[] = [];
  const sent: string[] = [];
  let failAt: string | null = t[2]!;
  let held = { gens: [] as { gen: string; head: Head | null; batches: string[] }[], files: [t[0]!] };
  const place: Place = {
    held: async () => held,
    put: async (_ws, _origin, _gen, kind, name, bytes) => {
      puts.push(`${kind}:${name}`);
      if (kind === "head") heads.push(JSON.parse(Buffer.from(bytes).toString("utf8")) as Head);
    },
    putFile: async (_ws, _origin, hash) => {
      if (hash === failAt) throw new Error("connection lost");
      sent.push(hash);
    },
    drop: async () => {},
  };
  const own = { head, batch: async () => Buffer.from("b"), sources: async (hs: string[]) => new Map(hs.map((h) => [h, `/src/${h}`])) };
  await assert.rejects(level(place, HOME, own), /connection lost/);
  // The chat's file and batch went, then a head naming only the transcripts held, then the sending failed.
  assert.deepEqual(puts, [`batch:${batch}`, "head:head.json"]);
  assert.deepEqual(sent, [fileHash, t[1]]);
  assert.deepEqual(Object.keys(heads[0]!.transcriptFiles!), [t[0]]);
  assert.deepEqual(heads[0]!.files, head.files);
  assert.equal(heads[0]!.to, 4);
  assert.equal(heads[0]!.partial, true);
  // Asked again: the place holds the partial head at the same `to`, so the whole head still goes once all is sent.
  held = { gens: [{ gen: head.gen, head: heads[0]!, batches: [batch] }], files: [t[0]!, fileHash, t[1]!] };
  failAt = null;
  puts.length = 0;
  const done = await level(place, HOME, own);
  assert.equal(done.behind, false);
  if (!done.behind) assert.equal(done.missing, 0);
  assert.deepEqual(puts, ["head:head.json"]);
  assert.deepEqual(heads[1], head);
});

test("concurrent replica.put during handover aborts deletion without ENOENT/ENOTEMPTY and hands over cleanly after quiet window", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  const firstNode = mesh.nodes.get(first!)!;
  const thirdNode = mesh.nodes.get(third)!;

  // Start with first offline so A overflows to third.
  firstNode.up = false;
  for (const n of mesh.nodes.values()) if (n.up) await n.copies.start();
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort());

  // Advance past HANDOVER_QUIET_MS so third is eligible to start handover once first returns.
  await mesh.clock.move(HANDOVER_QUIET_MS + 5_000);
  await mesh.settle();

  // Pause third's handover between `this.kept.held(HOME, A)` and directory removal by intercepting third's
  // `replica.held` call to first during handover.
  const handoverPaused = deferred<void>();
  const handoverRelease = deferred<void>();
  let pausedOnce = false;
  const origFirstHandle = firstNode.bus.handle.bind(firstNode.bus);
  firstNode.bus.handle = async (ws, peer, req) => {
    if (!pausedOnce && peer === third && req?.method === "replica.held" && req?.origin === A) {
      pausedOnce = true;
      handoverPaused.resolve();
      await handoverRelease.promise;
    }
    return origFirstHandle(ws, peer, req);
  };

  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    // Bring first back up: first announces itself, A syncs to first, and third begins handing over A's copy.
    firstNode.up = true;
    const startFirst = firstNode.copies.start();
    await handoverPaused.promise;

    // While third's handover is in flight, a new replica.put arrives on third for A.
    const freshBody = Buffer.from("written-during-handover");
    const freshHash = createHash("sha256").update(freshBody).digest("hex");
    await a.bus.ask(third, withBytes({ method: "replica.put", workspace: HOME, origin: A, kind: "file", name: freshHash }, oneBytes(freshBody)));

    // Resume third's handover and let it finish its current pass.
    handoverRelease.resolve();
    await startFirst;
    await mesh.settle();

    // Third MUST NOT have deleted A's directory or the newly written file because writeSeq changed during handover.
    const thirdOriginDir = join(keptDir(thirdNode.data), HOME, A);
    assert.ok(existsSync(thirdOriginDir), "handover aborts deletion when a concurrent write arrives");
    assert.equal(readFileSync(join(thirdOriginDir, "files", freshHash), "utf8"), "written-during-handover");

    // Still within HANDOVER_QUIET_MS: triggering handover again keeps the directory intact.
    await mesh.clock.move(5_000);
    await mesh.settle();
    assert.ok(existsSync(thirdOriginDir), "handover respects HANDOVER_QUIET_MS quiet window");

    // Once writes stop and clock advances past HANDOVER_QUIET_MS, handover completes cleanly and copies freshHash.
    await mesh.clock.move(HANDOVER_QUIET_MS + 10_000);
    await mesh.settle();

    assert.equal(existsSync(thirdOriginDir), false, "source directory removed after quiet window");
    const wsEntries = existsSync(join(keptDir(thirdNode.data), HOME)) ? readdirSync(join(keptDir(thirdNode.data), HOME)) : [];
    assert.deepEqual(wsEntries.filter((e) => e.startsWith(".dropping-")), [], "no leftover .dropping-* directories");
    assert.deepEqual(holders(mesh, HOME, A).sort(), [first!, second!].sort());
    assert.equal(readFileSync(join(keptDir(firstNode.data), HOME, A, "files", freshHash), "utf8"), "written-during-handover");
    assert.equal(readFileSync(join(keptDir(mesh.nodes.get(second!)!.data), HOME, A, "files", freshHash), "utf8"), "written-during-handover");
    assert.deepEqual(
      lines.filter((l) => l.message === "copies not handed over" || /ENOENT|ENOTEMPTY/i.test(String(l.fields?.error ?? ""))),
      [],
      "zero ENOENT/ENOTEMPTY or handover failures",
    );
  } finally {
    handoverRelease.resolve();
    hearLines(null);
  }
});

test("primary keeper recovery cancels overflow keeper retry timer and stops zombie replica requests", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  const firstNode = mesh.nodes.get(first!)!;
  const thirdNode = mesh.nodes.get(third)!;

  // Start with first offline so A overflows to third.
  firstNode.up = false;
  for (const n of mesh.nodes.values()) if (n.up) await n.copies.start();
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort());

  // Make third fail once so A arms `keeping.again` retry timer on third.
  thirdNode.up = false;
  const thread = a.store.sessionThreads("chat:a")[0]!.thread.id;
  a.store.insertMessage({ thread, ts: "overflow.fail", authorKind: "person", author: "p@x", text: "triggers third retry" });
  await a.copies.settle();
  const oBefore = (await a.copies.overview(HOME)) as Json;
  assert.notEqual(oBefore.keepers.find((k: Json) => k.station === third)?.error, null, "third failed and armed retry");

  // Bring both first and third back online; first syncs successfully and prunes third's retry timer.
  thirdNode.up = true;
  firstNode.up = true;
  await firstNode.copies.start();
  await mesh.settle();

  const askedThird = () => {
    const m = mesh.asked.get(third) ?? new Map<string, number>();
    return (m.get("replica.held") ?? 0) + (m.get("put:batch") ?? 0) + (m.get("put:head") ?? 0) + (m.get("put:file") ?? 0);
  };
  const afterRecovery = askedThird();

  // Advance clock 60s and settle: third's old retry timer must NOT fire zombie replica.held/replica.put requests,
  // and third cleanly hands over its stale copy of A.
  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.equal(askedThird(), afterRecovery, "no zombie replica.held/replica.put sent to overflow keeper after primary recovery");
  assert.deepEqual(holders(mesh, HOME, A).sort(), [first!, second!].sort());
});

test("in-flight busy overflow keeper fails after primary recovery without arming retry or leaving stale error state", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const a = mesh.add(A, [HOME], station());
  for (const s of others) mesh.add(s, [HOME]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  const firstNode = mesh.nodes.get(first!)!;
  const thirdNode = mesh.nodes.get(third)!;

  // Start with first offline so A overflows to third.
  firstNode.up = false;
  for (const n of mesh.nodes.values()) if (n.up) await n.copies.start();
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort());

  // Intercept A's next replica.put to third so third stays `busy` in-flight while first recovers, then fails.
  const putStarted = deferred<void>();
  const failPut = deferred<void>();
  let interceptOnce = true;
  const origThirdHandle = thirdNode.bus.handle.bind(thirdNode.bus);
  thirdNode.bus.handle = async (ws, peer, req) => {
    if (interceptOnce && peer === A && req?.method === "replica.put") {
      interceptOnce = false;
      putStarted.resolve();
      await failPut.promise;
      throw new Error("station unreachable");
    }
    return origThirdHandle(ws, peer, req);
  };

  const thread = a.store.sessionThreads("chat:a")[0]!.thread.id;
  a.store.insertMessage({ thread, ts: "busy.overflow", authorKind: "person", author: "p@x", text: "in-flight to third" });
  await mesh.clock.move(1_000);
  await putStarted.promise;

  // Primary keeper `first` recovers and syncs successfully while `third` is still `busy`.
  firstNode.up = true;
  await firstNode.copies.start();
  // Wait for first to receive the new copy from A.
  await mesh.clock.move(1_000);

  // Release the in-flight `third` write as a failure: must NOT arm a retry timer or leave stale error state.
  failPut.resolve();
  await mesh.settle();

  const askedThird = () => {
    const m = mesh.asked.get(third) ?? new Map<string, number>();
    return (m.get("replica.held") ?? 0) + (m.get("put:batch") ?? 0) + (m.get("put:head") ?? 0) + (m.get("put:file") ?? 0);
  };
  const afterFailure = askedThird();

  await mesh.clock.move(60_000);
  await mesh.settle();
  assert.equal(askedThird(), afterFailure, "no zombie retry after busy overflow keeper failed post-recovery");
  assert.deepEqual(holders(mesh, HOME, A).sort(), [first!, second!].sort());

  // If primary goes down again later, third has no leftover error/backoff state and syncs immediately.
  firstNode.up = false;
  a.store.insertMessage({ thread, ts: "overflow.again", authorKind: "person", author: "p@x", text: "clean re-overflow" });
  await a.copies.settle();
  const oAfter = (await a.copies.overview(HOME)) as Json;
  assert.equal(oAfter.keepers.find((k: Json) => k.station === third)?.error, null, "re-overflow to third succeeds immediately with no stale retry state");
});

test("asHead and isHex64 validate 64-char lowercase hex keys without false accepts or rejects", () => {
  const validHex = "0123456789abcdef".repeat(4);
  assert.equal(isHex64(validHex), true);
  assert.equal(isHex64(validHex.toUpperCase()), false);
  assert.equal(isHex64(validHex.slice(0, 63)), false);
  assert.equal(isHex64(`${validHex}0`), false);
  assert.equal(isHex64(`g${validHex.slice(1)}`), false);
  assert.equal(isHex64(`/${validHex.slice(1)}`), false);
  assert.equal(isHex64(`:${validHex.slice(1)}`), false);
  assert.equal(isHex64(`\`${validHex.slice(1)}`), false);

  const makeHead = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    v: 1,
    origin: id("a"),
    workspace: HOME,
    gen: "1a2b3c-deadbeef",
    name: "test",
    dataDir: "/tmp/d",
    made: 1000,
    to: 1,
    batches: ["0000000001-0000000001-01234567.ndjson.zst"],
    files: { [validHex]: 123 },
    chats: 1,
    messages: 1,
    bytes: 123,
    runs: [{ run: "abcd1234", from: 1 }],
    ...overrides,
  });

  // Large transcriptFiles map accepted
  const largeTf: Record<string, number> = {};
  for (let i = 0; i < 1_000; i++) {
    largeTf[i.toString(16).padStart(64, "0")] = i + 1;
  }
  assert.notEqual(asHead(makeHead({ transcriptFiles: largeTf })), null);

  // Invalid files / transcriptFiles rejected
  assert.equal(asHead(makeHead({ files: null })), null);
  assert.equal(asHead(makeHead({ files: [] })), null);
  assert.equal(asHead(makeHead({ files: { [validHex.toUpperCase()]: 1 } })), null);
  assert.equal(asHead(makeHead({ files: { short: 1 } })), null);
  assert.equal(asHead(makeHead({ transcriptFiles: null })), null);
  assert.equal(asHead(makeHead({ transcriptFiles: [] })), null);
  assert.equal(asHead(makeHead({ transcriptFiles: { [`z${validHex.slice(1)}`]: 1 } })), null);
});

test("FolderPlace caches head metadata by (mtimeMs, size), skips re-reading head.json and readdir(files) in drop, and clears on remove", async () => {
  const root = dataDir("fp-cache");
  let headReads = 0;
  let filesDirReads = 0;
  const countingFs: Fs = {
    ...direct,
    async readAll(path: string) {
      if (path.endsWith("head.json")) headReads++;
      return direct.readAll(path);
    },
    async names(dir: string) {
      if (dir.endsWith("/files") || dir.endsWith("\\files")) filesDirReads++;
      return direct.names(dir);
    },
  };

  const place = new FolderPlace(root, countingFs);
  const origin = id("a");
  const gen1 = "1000-aaaaaaaa";
  const gen2 = "2000-bbbbbbbb";
  const b1 = "0000000001-0000000001-11111111.ndjson.zst";
  const b2 = "0000000002-0000000002-22222222.ndjson.zst";
  const fKeep = id("1");
  const fShared = id("2");
  const fOrphan = id("3");

  const makeHead = (gen: string, to: number, batches: string[], files: Record<string, number>, transcriptFiles?: Record<string, number>): Head => ({
    v: 1,
    origin,
    workspace: HOME,
    gen,
    name: "n",
    dataDir: "/d",
    made: to * 1000,
    to,
    batches,
    files,
    ...(transcriptFiles !== undefined ? { transcriptFiles } : {}),
    chats: 1,
    messages: to,
    bytes: 10,
    runs: [{ run: "12345678", from: 1 }],
  });

  await place.put(HOME, origin, gen1, "batch", b1, Buffer.from("batch1"));
  await place.put(HOME, origin, gen1, "batch", b2, Buffer.from("batch2"));
  await place.putFile(HOME, origin, fKeep, Buffer.from("keep"));
  await place.putFile(HOME, origin, fShared, Buffer.from("shared"));
  await place.putFile(HOME, origin, fOrphan, Buffer.from("orphan"));

  // First put("head"): head.json doesn't exist yet -> 0 reads, writes & caches.
  await place.put(HOME, origin, gen1, "head", "head.json", Buffer.from(JSON.stringify(makeHead(gen1, 1, [b1], { [fKeep]: 4, [fShared]: 6, [fOrphan]: 6 }))));
  assert.equal(headReads, 0);

  // Second put("head"): hits cache -> 0 reads, updates cache.
  await place.put(HOME, origin, gen1, "head", "head.json", Buffer.from(JSON.stringify(makeHead(gen1, 2, [b2], { [fKeep]: 4 }))));
  assert.equal(headReads, 0);

  // Stale head (to=1 < cached to=2): ignored with 0 reads.
  await place.put(HOME, origin, gen1, "head", "head.json", Buffer.from(JSON.stringify(makeHead(gen1, 1, [b1], { [fKeep]: 4 }))));
  assert.equal(headReads, 0);
  const headPath1 = join(place.dir(HOME, origin), gen1, "head.json");
  assert.equal((JSON.parse(readFileSync(headPath1, "utf8")) as Head).to, 2);

  // Put gen2 referencing fShared in transcriptFiles.
  await place.put(HOME, origin, gen2, "batch", b1, Buffer.from("batch1-g2"));
  await place.put(HOME, origin, gen2, "head", "head.json", Buffer.from(JSON.stringify(makeHead(gen2, 1, [b1], {}, { [fShared]: 6 }))));
  assert.equal(headReads, 0);

  // drop() on gen1: drops b1 and fOrphan, keeps b2, fKeep, and fShared (referenced by gen2).
  // Must NOT read head.json again and must NOT call names("files").
  await place.drop(HOME, origin, gen1, [b1, b2], [fOrphan, fShared, fKeep]);
  assert.equal(headReads, 0, "drop uses cached head metadata");
  assert.equal(filesDirReads, 0, "drop must not readdir(files)");
  assert.equal(existsSync(join(place.dir(HOME, origin), gen1, "log", b1)), false);
  assert.equal(existsSync(join(place.dir(HOME, origin), gen1, "log", b2)), true);
  assert.equal(existsSync(join(place.dir(HOME, origin), "files", fOrphan)), false);
  assert.equal(existsSync(join(place.dir(HOME, origin), "files", fShared)), true);
  assert.equal(existsSync(join(place.dir(HOME, origin), "files", fKeep)), true);

  // Externally overwrite head.json on disk with higher to=5 and newer mtime -> cache invalidates automatically.
  const externalHead = makeHead(gen1, 5, [b2], { [fKeep]: 4 });
  writeFileSync(headPath1, JSON.stringify(externalHead, null, 2));
  utimesSync(headPath1, new Date(1_800_000_000_000), new Date(1_800_000_000_000));
  await place.put(HOME, origin, gen1, "head", "head.json", Buffer.from(JSON.stringify(makeHead(gen1, 3, [b2], { [fKeep]: 4 }))));
  assert.equal(headReads, 1, "external disk modification invalidates cache and triggers re-read");
  assert.equal((JSON.parse(readFileSync(headPath1, "utf8")) as Head).to, 5, "externally written newer head is not overwritten");

  // remove() clears cache: re-putting to=1 after remove succeeds without stale cache interference.
  await place.remove(HOME, origin);
  await place.put(HOME, origin, gen1, "batch", b1, Buffer.from("batch1-again"));
  await place.put(HOME, origin, gen1, "head", "head.json", Buffer.from(JSON.stringify(makeHead(gen1, 1, [b1], { [fKeep]: 4 }))));
  assert.equal((JSON.parse(readFileSync(headPath1, "utf8")) as Head).to, 1);
});

test("FolderPlace.drop with allowCurrentGenTranscripts lets go of the current head's transcripts, never its chats' files or another generation's", async () => {
  const root = dataDir("folder-drop-current-transcripts");
  const place = new FolderPlace(root);
  const origin = id("a");
  const gen1 = "1000-aaaaaaaa";
  const gen2 = "2000-bbbbbbbb";
  const fChat = id("1");
  const fTr = id("3");
  const fOld = id("4");
  const head = (gen: string, to: number, files: Record<string, number>, transcriptFiles: Record<string, number>): Head => ({
    v: 1, origin, workspace: HOME, gen, name: "n", dataDir: "/d", made: to * 1000, to, batches: [],
    files, transcriptFiles, chats: 1, messages: to, bytes: 0, runs: [{ run: "12345678", from: 1 }],
  });
  for (const f of [fChat, fTr, fOld]) await place.putFile(HOME, origin, f, Buffer.from(f));
  await place.put(HOME, origin, gen1, "head", "head.json", Buffer.from(JSON.stringify(head(gen1, 1, {}, { [fOld]: 1 }))));
  await place.put(HOME, origin, gen2, "head", "head.json", Buffer.from(JSON.stringify(head(gen2, 2, { [fChat]: 1 }, { [fTr]: 1 }))));
  const has = (f: string) => existsSync(join(root, HOME, origin, "files", f));
  // Without it, every file a head names stays.
  await place.drop(HOME, origin, gen2, [], [fChat, fTr, fOld]);
  assert.ok(has(fChat) && has(fTr) && has(fOld));
  // With it, the current head's transcripts go; its chat's file and an older generation's transcript stay.
  await place.drop(HOME, origin, gen2, [], [fChat, fTr, fOld], { allowCurrentGenTranscripts: true });
  assert.ok(has(fChat), "the chat's own file stays");
  assert.ok(!has(fTr), "the current head's transcript goes");
  assert.ok(has(fOld), "another generation's transcript stays");
});

test("a keeper holding a copy with transcripts at the same head lets them go once levelled without them, its chats kept", async () => {
  const root = dataDir("keeper-same-head-transcripts");
  const place = new FolderPlace(root);
  const origin = id("a");
  const gen = "1000-aaaaaaaa";
  const fChat = id("1");
  const fTr = id("3");
  const head: Head = {
    v: 1, origin, workspace: HOME, gen, name: "n", dataDir: "/d", made: 2000, to: 2, batches: [],
    files: { [fChat]: 1 }, transcriptFiles: { [fTr]: 1 }, chats: 1, messages: 2, bytes: 0, runs: [{ run: "12345678", from: 1 }],
  };
  for (const f of [fChat, fTr]) await place.putFile(HOME, origin, f, Buffer.from(f));
  await place.put(HOME, origin, gen, "head", "head.json", Buffer.from(JSON.stringify(head)));
  const done = await level(place, HOME, { head, batch: async () => Buffer.alloc(0), sources: async () => new Map() }, null, { includeTranscripts: false });
  assert.equal(done.behind, false);
  assert.ok(existsSync(join(root, HOME, origin, "files", fChat)), "the chat's file stays");
  assert.ok(!existsSync(join(root, HOME, origin, "files", fTr)), "the transcript goes at once, the head unchanged");
  assert.equal(done.known.files.has(fTr), false);
});

test("level() fast path, missing+oldFiles cleanup, includeTranscripts:false drop, and overlap ENOENT semantics", async () => {
  const origin = id("a");
  const gen = "1000-aaaaaaaa";
  const fChat = id("1");
  const fOverlap = id("2");
  const fTr = id("3");
  const fOld = id("4");
  const fMissing = id("5");

  const makeHead = (to: number, files: Record<string, number>, transcriptFiles?: Record<string, number>): Head => ({
    v: 1,
    origin,
    workspace: HOME,
    gen,
    name: "n",
    dataDir: "/d",
    made: to * 1000,
    to,
    batches: [],
    files,
    ...(transcriptFiles !== undefined ? { transcriptFiles } : {}),
    chats: 1,
    messages: to,
    bytes: 0,
    runs: [{ run: "12345678", from: 1 }],
  });

  // 1. Fast path (no old files) -> drop not called.
  const drops: { batches: string[]; files: string[] }[] = [];
  const memFiles = new Set<string>([fChat, fTr]);
  const fakePlace: Place = {
    async held() {
      return { gens: [{ gen, head: makeHead(1, { [fChat]: 1 }, { [fTr]: 1 }), batches: [] }], files: [...memFiles] };
    },
    async put() {},
    async putFile(_ws, _o, hash) {
      memFiles.add(hash);
    },
    async drop(_ws, _o, _g, batches, files) {
      drops.push({ batches, files });
      for (const f of files) memFiles.delete(f);
    },
  };
  const r1 = await level(fakePlace, HOME, {
    head: makeHead(2, { [fChat]: 1 }, { [fTr]: 1 }),
    batch: async () => Buffer.alloc(0),
    sources: async () => new Map(),
  });
  assert.equal(r1.behind, false);
  assert.equal(r1.missing, 0);
  assert.equal(drops.length, 0, "fast path skips drop when k.files matches wanted");

  // 2. missing > 0 while an old file is in k.files AND chat/transcript hashes overlap -> old file is still dropped, overlap/live files kept!
  memFiles.add(fOld);
  memFiles.add(fOverlap);
  r1.known.files.add(fOld);
  r1.known.files.add(fOverlap);
  const r2 = await level(
    fakePlace,
    HOME,
    {
      head: makeHead(3, { [fChat]: 1, [fOverlap]: 1, [fMissing]: 1 }, { [fOverlap]: 1, [fTr]: 1 }),
      batch: async () => Buffer.alloc(0),
      sources: async () => new Map(), // fMissing has no source -> missing = 1
    },
    r1.known,
  );
  assert.equal(r2.behind, false);
  assert.equal(r2.missing, 1);
  assert.deepEqual(drops.at(-1)?.files, [fOld], "old file is dropped even when missing > 0 with overlapping chat+transcript hash");
  assert.equal(r2.known.files.has(fChat), true);
  assert.equal(r2.known.files.has(fOverlap), true);
  assert.equal(r2.known.files.has(fTr), true);

  // 3. includeTranscripts: false -> drops transcript-only files, keeps chat and overlap files.
  const r3 = await level(
    fakePlace,
    HOME,
    {
      head: makeHead(4, { [fChat]: 1, [fOverlap]: 1 }, { [fOverlap]: 1, [fTr]: 1 }),
      batch: async () => Buffer.alloc(0),
      sources: async () => new Map(),
    },
    r2.known,
    { includeTranscripts: false },
  );
  assert.equal(r3.behind, false);
  assert.deepEqual(drops.at(-1)?.files, [fTr], "includeTranscripts:false drops transcript-only hash");
  assert.equal(r3.known.files.has(fOverlap), true, "overlap hash in files is preserved");

  // 4. ENOENT semantics: chat-only hash swallows ENOENT into missing++, overlap (chat+transcript) hash rethrows ENOENT.
  const enoentPlace: Place = {
    async held() {
      return nothingHeld();
    },
    async put() {},
    async putFile() {
      throw Object.assign(new Error("ENOENT: gone"), { code: "ENOENT" });
    },
    async drop() {},
  };
  const rChatEnoent = await level(enoentPlace, HOME, {
    head: makeHead(1, { [fChat]: 1 }),
    batch: async () => Buffer.alloc(0),
    sources: async (hs) => new Map(hs.map((h) => [h, `/tmp/${h}`])),
  });
  assert.equal(rChatEnoent.behind, false);
  assert.equal(rChatEnoent.missing, 1, "chat-only ENOENT counted as missing");

  await assert.rejects(
    level(enoentPlace, HOME, {
      head: makeHead(1, { [fOverlap]: 1 }, { [fOverlap]: 1 }),
      batch: async () => Buffer.alloc(0),
      sources: async (hs) => new Map(hs.map((h) => [h, `/tmp/${h}`])),
    }),
    /ENOENT/,
    "overlap chat+transcript hash must rethrow ENOENT",
  );
});

test("FolderPlace serializes concurrent put('head') and drop() to prevent stale overwrite or cache-disk divergence", async () => {
  const root = dataDir("fp-race");
  const origin = id("a");
  const gen = "1000-aaaaaaaa";
  const b1 = "0000000001-0000000001-11111111.ndjson.zst";
  const b2 = "0000000002-0000000002-22222222.ndjson.zst";
  const b3 = "0000000003-0000000003-33333333.ndjson.zst";

  let pauseNextHeadRename = false;
  let renamePaused = deferred<void>();
  let releaseRename = deferred<void>();
  const raceFs: Fs = {
    ...direct,
    async rename(from: string, to: string) {
      if (pauseNextHeadRename && to.endsWith("head.json")) {
        pauseNextHeadRename = false;
        renamePaused.resolve();
        await releaseRename.promise;
      }
      return direct.rename(from, to);
    },
  };

  const place = new FolderPlace(root, raceFs);
  await place.put(HOME, origin, gen, "batch", b1, Buffer.from("b1"));
  await place.put(HOME, origin, gen, "batch", b2, Buffer.from("b2"));
  await place.put(HOME, origin, gen, "batch", b3, Buffer.from("b3"));

  const makeHead = (to: number, batches: string[]): Head => ({
    v: 1,
    origin,
    workspace: HOME,
    gen,
    name: "n",
    dataDir: "/d",
    made: to * 1000,
    to,
    batches,
    files: {},
    chats: 1,
    messages: to,
    bytes: 0,
    runs: [{ run: "12345678", from: 1 }],
  });

  // Case 1: older put(to=1) pauses before rename while newer put(to=2) arrives concurrently -> final disk & cache hold to=2.
  pauseNextHeadRename = true;
  const pOld = place.put(HOME, origin, gen, "head", "head.json", Buffer.from(JSON.stringify(makeHead(1, [b1]))));
  await renamePaused.promise;
  const pNew = place.put(HOME, origin, gen, "head", "head.json", Buffer.from(JSON.stringify(makeHead(2, [b1, b2]))));
  releaseRename.resolve();
  await Promise.all([pOld, pNew]);

  const headPath = join(place.dir(HOME, origin), gen, "head.json");
  assert.equal((JSON.parse(readFileSync(headPath, "utf8")) as Head).to, 2);
  // drop([b2]) must NOT delete b2 because to=2 references it.
  await place.drop(HOME, origin, gen, [b2], []);
  assert.equal(existsSync(join(place.dir(HOME, origin), gen, "log", b2)), true);

  // Case 2: newer put(to=3, [b1,b2,b3]) pauses before rename while older put(to=2) and drop([b3]) arrive concurrently.
  renamePaused = deferred<void>();
  releaseRename = deferred<void>();
  pauseNextHeadRename = true;
  const pNewest = place.put(HOME, origin, gen, "head", "head.json", Buffer.from(JSON.stringify(makeHead(3, [b1, b2, b3]))));
  await renamePaused.promise;
  const pStale = place.put(HOME, origin, gen, "head", "head.json", Buffer.from(JSON.stringify(makeHead(2, [b1, b2]))));
  const pDrop = place.drop(HOME, origin, gen, [b3], []);
  releaseRename.resolve();
  await Promise.all([pNewest, pStale, pDrop]);

  assert.equal((JSON.parse(readFileSync(headPath, "utf8")) as Head).to, 3, "stale concurrent put does not overwrite newer head");
  assert.equal(existsSync(join(place.dir(HOME, origin), gen, "log", b3)), true, "concurrent drop does not delete batch referenced by newer head");

  // Subsequent older put(to=2) is still rejected by cached to=3.
  await place.put(HOME, origin, gen, "head", "head.json", Buffer.from(JSON.stringify(makeHead(2, [b1]))));
  assert.equal((JSON.parse(readFileSync(headPath, "utf8")) as Head).to, 3);
});

test("FolderPlace handles corrupted head.json in drop, enforces LRU cap on #headFiles, and clears cache on forget()", async () => {
  const root = dataDir("fp-lru");
  const headReads = new Map<string, number>();
  const countingFs: Fs = {
    ...direct,
    async readAll(path: string) {
      if (path.endsWith("head.json")) {
        headReads.set(path, (headReads.get(path) ?? 0) + 1);
      }
      return direct.readAll(path);
    },
  };

  const place = new FolderPlace(root, countingFs);
  const origin = id("a");
  const fOrphan = id("9");
  await place.putFile(HOME, origin, fOrphan, Buffer.from("orphan"));

  const makeHead = (ws: string, gen: string, to: number, files: Record<string, number>): Head => ({
    v: 1,
    origin,
    workspace: ws,
    gen,
    name: "n",
    dataDir: "/d",
    made: to * 1000,
    to,
    batches: [],
    files,
    chats: 1,
    messages: to,
    bytes: 0,
    runs: [{ run: "12345678", from: 1 }],
  });

  // 1. Put 9 origins (> MAX_FILES_ENTRIES = 8) so origin0 is evicted from #headFiles while origin1..origin8 stay cached.
  const gen = "1000-00000001";
  const origins = ["0", "1", "2", "3", "4", "5", "6", "7", "8"].map(id);
  for (let i = 0; i < origins.length; i++) {
    const o = origins[i]!;
    await place.putFile(HOME, o, fOrphan, Buffer.from("orphan"));
    await place.put(HOME, o, gen, "head", "head.json", Buffer.from(JSON.stringify({
      ...makeHead(HOME, gen, 1, { [id(String(i))]: 1 }),
      origin: o,
    })));
  }
  assert.equal(headReads.size, 0, "putting 9 heads does not re-read any head.json");

  // Most recent origin8 is still cached in #headFiles -> 0 reads on drop.
  await place.drop(HOME, origins[8]!, gen, [], [fOrphan]);
  assert.equal(headReads.size, 0, "most recent origin stays cached in #headFiles");
  assert.equal(existsSync(join(place.dir(HOME, origins[8]!), "files", fOrphan)), false, "unreferenced file unlinked");

  // Oldest origin0 was evicted by LRU cap -> re-read once on drop.
  await place.drop(HOME, origins[0]!, gen, [], [fOrphan]);
  const origin0Head = join(place.dir(HOME, origins[0]!), gen, "head.json");
  assert.equal(headReads.get(origin0Head), 1, "oldest entry was evicted by LRU cap and re-read on drop");
  assert.equal(existsSync(join(place.dir(HOME, origins[0]!), "files", fOrphan)), false, "unreferenced file unlinked on evicted origin");

  // 2. Corrupted head.json on disk: fail-closed drop() MUST reject and preserve all files without unlinking.
  const corruptGen = "9999-cccccccc";
  const corruptDir = join(place.dir(HOME, origin), corruptGen);
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, "head.json"), "{corrupted-json");
  const fOrphan2 = id("e");
  await place.putFile(HOME, origin, fOrphan2, Buffer.from("orphan2"));
  await assert.rejects(() => place.drop(HOME, origin, corruptGen, [], [fOrphan2]), /corrupted head\.json/);
  assert.equal(existsSync(join(place.dir(HOME, origin), "files", fOrphan2)), true, "fail-closed drop preserves files on corrupted head.json");

  // 3. forget(ws, origin) and forget(ws) clear cache so subsequent put/drop re-reads disk cleanly.
  const origin8Head = join(place.dir(HOME, origins[8]!), gen, "head.json");
  const origin8Payload = Buffer.from(JSON.stringify({ ...makeHead(HOME, gen, 1, { [id("8")]: 1 }), origin: origins[8]! }));
  headReads.clear();
  place.forget(HOME, origins[8]!);
  await place.put(HOME, origins[8]!, gen, "head", "head.json", origin8Payload);
  assert.equal(headReads.get(origin8Head), 1, "forget(ws, origin) evicted cache entry");

  headReads.clear();
  place.forget(HOME);
  await place.put(HOME, origins[8]!, gen, "head", "head.json", origin8Payload);
  assert.equal(headReads.get(origin8Head), 1, "forget(ws) evicted cache entry");
});

test("D71: level() pages place.drop() by dropFilesPage, preserves remaining files on mid-page error, and drops batches-only", async () => {
  const origin = id("a");
  const gen = "1000-aaaaaaaa";
  const b1 = "0000000001-0000000001-11111111.ndjson.zst";
  const b2 = "0000000002-0000000002-22222222.ndjson.zst";
  const oldFiles = ["1", "2", "3", "4", "5"].map(id);
  const liveFile = id("9");

  const makeHead = (to: number, batches: string[], files: Record<string, number>): Head => ({
    v: 1,
    origin,
    workspace: HOME,
    gen,
    name: "n",
    dataDir: "/d",
    made: to * 1000,
    to,
    batches,
    files,
    chats: 1,
    messages: to,
    bytes: 0,
    runs: [{ run: "12345678", from: 1 }],
  });

  // 1. 5 oldFiles, dropFilesPage=2, oldBatches=[b1] -> 3 calls: ([b1], 2), ([], 2), ([], 1)
  const calls: { batches: string[]; files: string[] }[] = [];
  const place1: Place = {
    async held() {
      return { gens: [{ gen, head: makeHead(1, [b1], { [liveFile]: 1 }), batches: [b1] }], files: [liveFile, ...oldFiles] };
    },
    async put() {},
    async putFile() {},
    async drop(_ws, _o, _g, batches, files) {
      calls.push({ batches: [...batches], files: [...files] });
    },
  };
  const r1 = await level(
    place1,
    HOME,
    { head: makeHead(2, [b2], { [liveFile]: 1 }), batch: async () => Buffer.from("b2"), sources: async () => new Map() },
    null,
    { dropFilesPage: 2 },
  );
  assert.equal(r1.behind, false);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], { batches: [b1], files: oldFiles.slice(0, 2) });
  assert.deepEqual(calls[1], { batches: [], files: oldFiles.slice(2, 4) });
  assert.deepEqual(calls[2], { batches: [], files: oldFiles.slice(4, 5) });
  assert.deepEqual([...r1.known.batches], [b2]);
  assert.deepEqual([...r1.known.files], [liveFile]);

  // 2. Page 2 throws -> page 1's oldBatches and 2 files removed from k, remaining 3 files kept in k.files for retry
  let callNum = 0;
  const known2 = {
    gen,
    batches: new Set([b1, b2]),
    files: new Set([liveFile, ...oldFiles]),
    others: new Set<string>(),
    to: 1,
    made: 1000,
  };
  const place2: Place = {
    async held() {
      return nothingHeld();
    },
    async put() {},
    async putFile() {},
    async drop() {
      callNum++;
      if (callNum === 2) throw new Error("page 2 network failure");
    },
  };
  await assert.rejects(
    level(
      place2,
      HOME,
      { head: makeHead(2, [b2], { [liveFile]: 1 }), batch: async () => Buffer.from("b2"), sources: async () => new Map() },
      known2,
      { dropFilesPage: 2 },
    ),
    /page 2 network failure/,
  );
  assert.equal(known2.batches.has(b1), false, "page 1 oldBatch removed before page 2 failed");
  assert.equal(known2.files.has(oldFiles[0]!), false, "page 1 file 0 removed");
  assert.equal(known2.files.has(oldFiles[1]!), false, "page 1 file 1 removed");
  assert.equal(known2.files.has(oldFiles[2]!), true, "page 2 file 2 retained for retry");
  assert.equal(known2.files.has(oldFiles[3]!), true, "page 2 file 3 retained for retry");
  assert.equal(known2.files.has(oldFiles[4]!), true, "page 3 file 4 retained for retry");

  // 3. oldFiles=[] and oldBatches=[b1] -> 1 call place.drop(..., [b1], [])
  const batchOnlyCalls: { batches: string[]; files: string[] }[] = [];
  const place3: Place = {
    async held() {
      return { gens: [{ gen, head: makeHead(1, [b1], { [liveFile]: 1 }), batches: [b1] }], files: [liveFile] };
    },
    async put() {},
    async putFile() {},
    async drop(_ws, _o, _g, batches, files) {
      batchOnlyCalls.push({ batches: [...batches], files: [...files] });
    },
  };
  const r3 = await level(
    place3,
    HOME,
    { head: makeHead(2, [b2], { [liveFile]: 1 }), batch: async () => Buffer.from("b2"), sources: async () => new Map() },
    null,
    { dropFilesPage: 2 },
  );
  assert.equal(r3.behind, false);
  assert.deepEqual(batchOnlyCalls, [{ batches: [b1], files: [] }]);
  assert.deepEqual([...r3.known.batches], [b2]);
});

// D86: a paced first copy runs across several 10-minute chunk GCs; each try that sent something goes on with a newer
// head and what the place was found to hold, however many GCs it crosses.
const hexOf = (n: number) => n.toString(16).padStart(64, "0");
const enoentOf = (what: string) => Object.assign(new Error(`ENOENT: no such file or directory, stat '${what}'`), { code: "ENOENT" });

function staleWorld(opts: { gen?: string } = {}) {
  const origin = id("a");
  const gen = opts.gen ?? "lz5x0-0123abcd";
  const batch = "0000000001-0000000004-00000000.ndjson.zst";
  const counts = { held: 0, batch: new Map<string, number>(), file: new Map<string, number>() };
  const stale = new Set<string>();
  const goneBatches = new Set<string>();
  // (what the place holds is kept, so that a place asked again answers with the head a failed try put there)
  const kept = new Map<string, { head: Head | null; batches: string[] }>();
  const keptFiles = new Set<string>();
  const place: Place = {
    held: async () => {
      counts.held++;
      return {
        gens: [...kept].map(([g, h]) => ({ gen: g, head: h.head, batches: [...h.batches] })),
        files: [...keptFiles],
      };
    },
    put: async (_ws, _o, g, kind, name, _bytes, head) => {
      const at = kept.get(g) ?? { head: null, batches: [] };
      kept.set(g, at);
      if (kind === "batch") {
        counts.batch.set(name, (counts.batch.get(name) ?? 0) + 1);
        at.batches.push(name);
      } else {
        at.head = head ?? null;
      }
    },
    putFile: async (_ws, _o, hash) => {
      if (stale.has(hash)) throw enoentOf(`chunks/${hash}`);
      counts.file.set(hash, (counts.file.get(hash) ?? 0) + 1);
      keptFiles.add(hash);
    },
    drop: async () => {},
  };
  const headOf = (to: number, tf: string[], made = to * 1000, batches = [batch]): Head => ({
    v: 1,
    origin,
    workspace: HOME,
    name: "a",
    dataDir: "",
    gen,
    to,
    made,
    chats: 1,
    messages: to,
    bytes: 10,
    batches,
    files: {},
    transcriptFiles: Object.fromEntries(tf.map((h) => [h, 1])),
    runs: [{ run: "r1", from: 1 }],
  });
  const own = (head: Head) => ({
    head,
    batch: async (b: string) => {
      if (goneBatches.has(b)) throw enoentOf(`log/${b}`);
      return Buffer.from(b);
    },
    sources: async (hashes: string[]) => new Map(hashes.map((h) => [h, `/chunks/${h}`])),
  });
  return { place, counts, stale, goneBatches, headOf, own, batch };
}

test("levelNewest goes on past STALE_HEADS_MOST stale heads while each try sends something, sending nothing twice and asking the place once", async () => {
  const w = staleWorld();
  // head i names the chunks sent before it, one new chunk, and one the chunk GC takes before it is sent
  const heads: Head[] = [];
  for (let i = 0; i <= 4; i++) {
    const goods = Array.from({ length: i + 1 }, (_, j) => hexOf(100 + j));
    const tf = i < 4 ? [...goods, hexOf(200 + i)] : goods;
    if (i < 4) w.stale.add(hexOf(200 + i));
    heads.push(w.headOf(i + 1, tf));
  }
  let tries = 0;
  const { head, done } = await levelNewest(
    heads[0]!,
    null,
    async (cur) => heads[heads.indexOf(cur) + 1],
    (h, known, onProgress) => {
      tries++;
      return level(w.place, HOME, w.own(h), known, { onProgress });
    },
  );
  assert.equal(tries, 5, "4 stale heads, then the newest goes through");
  assert.equal(head, heads[4]);
  assert.equal(done.behind, false);
  if (!done.behind) assert.equal(done.to, 5);
  assert.equal(w.counts.held, 1, "the place is asked what it holds once; later tries go on from what it was found to hold");
  assert.deepEqual([...w.counts.batch.values()], [1], "the batch is sent once");
  for (let j = 0; j <= 4; j++) assert.equal(w.counts.file.get(hexOf(100 + j)), 1, `chunk ${j} sent once`);
});

test("levelNewest gives up after 1 + STALE_HEADS_MOST tries that sent nothing", async () => {
  const w = staleWorld();
  let n = 0;
  const headAt = (i: number) => {
    w.stale.add(hexOf(300 + i));
    return w.headOf(i + 1, [hexOf(300 + i)]);
  };
  let tries = 0;
  // (its batch folded away too: no try sends anything)
  w.goneBatches.add(w.batch);
  await assert.rejects(
    levelNewest(
      headAt(0),
      null,
      async () => headAt(++n),
      (h, known, onProgress) => {
        tries++;
        return level(w.place, HOME, w.own(h), known, { onProgress });
      },
    ),
    (e: unknown) => (e as { code?: unknown }).code === "ENOENT",
  );
  assert.equal(tries, 3);
});

test("levelNewest ends at STALE_HEADS_PROGRESS_MOST however much is sent, and asks the place again for a newer head of the same to", async () => {
  // a try that always sends something before a stale chunk: ends after progressMost newer heads
  {
    const w = staleWorld();
    let n = 0;
    const headAt = (i: number) => {
      w.stale.add(hexOf(500 + i));
      return w.headOf(i + 1, [hexOf(400 + i), hexOf(500 + i)]);
    };
    let tries = 0;
    await assert.rejects(
      levelNewest(
        headAt(0),
        null,
        async () => headAt(++n),
        (h, known, onProgress) => {
          tries++;
          return level(w.place, HOME, w.own(h), known, { onProgress });
        },
        { progressMost: 3 },
      ),
      (e: unknown) => (e as { code?: unknown }).code === "ENOENT",
    );
    assert.equal(tries, 4, "the first try and 3 more");
  }
  // a newer head of the same `to` (made again): what the place holds is asked again, not taken from the failed try,
  // so `level` holds it to the same-to partial head the failed try put there
  const sameTo = async (againBatches?: string[]) => {
    const w = staleWorld();
    w.stale.add(hexOf(601));
    const first = w.headOf(7, [hexOf(600), hexOf(601)], 7000);
    const again = w.headOf(7, [hexOf(600)], 7001, againBatches);
    const knowns: (Known | null)[] = [];
    const run = levelNewest(
      first,
      null,
      async () => again,
      (h, known, onProgress) => {
        knowns.push(known);
        return level(w.place, HOME, w.own(h), known, { onProgress });
      },
    );
    return { w, again, knowns, run };
  };
  {
    // the same chats as the partial head there: brought level
    const { w, again, knowns, run } = await sameTo();
    const { head } = await run;
    assert.equal(head, again);
    assert.deepEqual(knowns, [null, null]);
    assert.equal(w.counts.held, 2);
  }
  {
    // other batches at that `to`: the same-to check refuses it, as it would any levelling that asked the place
    const { w, knowns, run } = await sameTo(["0000000001-0000000004-0000beef.ndjson.zst"]);
    await assert.rejects(run, /head conflict: incoming head does not cover existing same-to partial head/);
    assert.deepEqual(knowns, [null, null]);
    assert.equal(w.counts.held, 2);
  }
});

test("levelNewest asks the place again where the holding given was of an older generation and the newer head goes no further", async () => {
  const w = staleWorld();
  const older: Known = { gen: "lz5w0-00000000", batches: new Set(), files: new Set(), others: new Set(), to: 3, made: 3000 };
  w.stale.add(hexOf(701));
  const first = w.headOf(7, [hexOf(700), hexOf(701)], 7000);
  const again = w.headOf(7, [hexOf(700)], 7001);
  const knowns: (Known | null)[] = [];
  const { head } = await levelNewest(
    first,
    older,
    async () => again,
    (h, known, onProgress) => {
      knowns.push(known);
      return level(w.place, HOME, w.own(h), known, { onProgress });
    },
  );
  assert.equal(head, again);
  assert.equal(knowns[0], older);
  assert.equal(knowns[1], null, "the holding asked for on the way is not carried to a head of the same to");
  assert.equal(w.counts.held, 2);
});

test("levelNewest with a known holding (as an S3 target or keeper after a whole copy) goes on from what the failed try sent", async () => {
  // as `#levelS3`: `keeping.known` from the copy before, transcripts left out, a batch folded away mid-copy
  const w = staleWorld();
  const b0 = w.batch;
  const b1 = "0000000005-0000000008-00000000.ndjson.zst";
  const b2 = "0000000009-0000000012-00000000.ndjson.zst";
  const b2f = "0000000005-0000000012-00000000.ndjson.zst";
  const first = await level(w.place, HOME, w.own(w.headOf(4, [], 4000, [b0])), null, { includeTranscripts: false });
  assert.equal(first.behind, false);
  if (first.behind) return;
  assert.equal(w.counts.held, 1);
  w.goneBatches.add(b2);
  const h1 = w.headOf(12, [], 12_000, [b0, b1, b2]);
  const h2 = w.headOf(12, [], 12_001, [b0, b1, b2f]);
  const knowns: (Known | null)[] = [];
  const { head, done } = await levelNewest(
    h1,
    first.known,
    async () => h2,
    (h, known, onProgress) => {
      knowns.push(known);
      return level(w.place, HOME, w.own(h), known, { includeTranscripts: false, onProgress });
    },
  );
  assert.equal(head, h2);
  assert.equal(done.behind, false);
  assert.equal(knowns.length, 2);
  assert.equal(knowns[0], first.known);
  assert.equal(knowns[1], first.known, "the same holding, carried on with what was sent");
  assert.equal(w.counts.held, 1, "never asked again");
  assert.deepEqual(Object.fromEntries(w.counts.batch), { [b0]: 1, [b1]: 1, [b2f]: 1 });
});

for (const busFirst of [true, false]) test(busFirst
  ? "PeerBus.close() before Copies.close() during an active displaced-keeper handover finishes immediately without sleeping waitMs"
  : "Copies.close() stops follow-up requests during a handover while the bus is still attached", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const others = ["b", "c", "d"].map(id);
  mesh.rosters.set(HOME, [A, ...others]);
  const [first, second] = keepers(HOME, A, [A, ...others]);
  const third = others.find((s) => s !== first && s !== second)!;
  let sleeps = 0;
  mesh.add(A, [HOME], station());
  for (const s of others) {
    mesh.add(s, [HOME], undefined, s === third ? { sleep: () => { sleeps++; return new Promise<void>(() => {}); } } : undefined);
  }
  const firstNode = mesh.nodes.get(first!)!;
  const secondNode = mesh.nodes.get(second!)!;
  const thirdNode = mesh.nodes.get(third)!;

  // Start with first offline so A overflows to third.
  firstNode.up = false;
  for (const n of mesh.nodes.values()) if (n.up) await n.copies.start();
  await mesh.settle();
  assert.deepEqual(holders(mesh, HOME, A).sort(), [second!, third].sort());

  // Advance past HANDOVER_QUIET_MS so third is eligible to hand over once first returns.
  await mesh.clock.move(HANDOVER_QUIET_MS + 5_000);
  await mesh.settle();

  // Pause third's handover on its first replica.held to first, let it SUCCEED (returning empty held so first
  // lacks all batches/files) during shutdown, and count any subsequent RPCs to first or second.
  const firstReached = deferred<void>();
  const firstResume = deferred<void>();
  let askedFirstTotal = 0;
  let askedSecondAfterClose = 0;
  let closing = false;
  const origFirstHandle = firstNode.bus.handle.bind(firstNode.bus);
  let paused = false;
  firstNode.bus.handle = async (ws, peer, req) => {
    if (peer === third && req?.origin === A) {
      askedFirstTotal++;
      if (!paused && req?.method === "replica.held") {
        paused = true;
        firstReached.resolve();
        await firstResume.promise;
        return { gens: [], files: [] };
      }
    }
    return origFirstHandle(ws, peer, req);
  };
  const origSecondHandle = secondNode.bus.handle.bind(secondNode.bus);
  secondNode.bus.handle = async (ws, peer, req) => {
    if (closing && peer === third && req?.origin === A) askedSecondAfterClose++;
    return origSecondHandle(ws, peer, req);
  };

  firstNode.up = true;
  const startFirst = firstNode.copies.start();
  await firstReached.promise;

  // Exercise the fallback when the bus has already closed.
  closing = true;
  if (busFirst) thirdNode.bus.close();
  const closed = thirdNode.copies.close();
  firstResume.resolve();
  await closed;
  await startFirst;

  assert.equal(sleeps, 0, "shutdown must reject follow-up asks immediately without entering waitMs");
  assert.equal(askedFirstTotal, 1, "no replica.put sent during shutdown");
  assert.equal(askedSecondAfterClose, 0, "no follow-up asks reached remaining peers during shutdown");
  assert.ok(existsSync(join(keptDir(thirdNode.data), HOME, A)), "local kept copy preserved when stopped mid-handover");
});

test("handover backs off exponentially per origin without blocking healthy origins, and resets only affected origins on hello", async () => {
  const m = new Mesh();
  const A = id("a");
  const B = id("b");
  const C = id("c");
  // Pick extra station IDs so C is guaranteed displaced for BOTH A and B under rendezvous hashing.
  const extras: string[] = [];
  for (let i = 0; i < 16; i++) {
    extras.push(id(i.toString(16)));
    const candidate = [A, B, C, ...extras.filter((x) => x !== A && x !== B && x !== C)];
    if (!keepers(HOME, A, candidate).includes(C) && !keepers(HOME, B, candidate).includes(C)) break;
  }
  const fullRoster = [A, B, C, ...extras.filter((x) => x !== A && x !== B && x !== C)];
  const keepA = keepers(HOME, A, fullRoster);
  const keepB = keepers(HOME, B, fullRoster);
  assert.ok(!keepA.includes(C), "C must be displaced for A");
  assert.ok(!keepB.includes(C), "C must be displaced for B");

  const a = m.add(A, [HOME]);
  const b = m.add(B, [HOME]);
  const c = m.add(C, [HOME]);
  for (const sId of fullRoster) {
    if (!m.nodes.has(sId)) m.add(sId, [HOME]);
  }

  // Initial roster: [A, B, C] -> C keeps both A and B.
  m.rosters.set(HOME, [A, B, C]);
  for (const sId of [A, B, C]) await m.nodes.get(sId)!.copies.start();
  chat(a.store, a.data, "chat:a", null, 3);
  chat(b.store, b.data, "chat:b", null, 3);
  await m.clock.move(GATHER_MS);
  await m.settle();
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C initially keeps A");
  assert.ok(existsSync(join(keptDir(c.data), HOME, B)), "C initially keeps B");

  // Start the remaining stations in fullRoster.
  for (const sId of fullRoster) {
    if (sId !== A && sId !== B && sId !== C) await m.nodes.get(sId)!.copies.start();
  }

  // Simulate one keeper of A failing for origin A specifically, while B's keepers stay healthy.
  const targetA = keepA[0]!;
  const unrelated = fullRoster.find((x) => x !== C && x !== A && !keepA.includes(x))!;
  let blockOriginA = true;
  let heldCallsForA = 0;
  const origAsk = c.bus.ask.bind(c.bus);
  c.bus.ask = async (to: string, req: any) => {
    if (req?.method === "replica.held" && req?.origin === A) {
      heldCallsForA++;
      if (blockOriginA && to === targetA) throw new Error("simulated peer offline for origin A");
    }
    return origAsk(to, req);
  };

  // Trigger displacement on C and advance past HANDOVER_QUIET_MS.
  m.rosters.set(HOME, fullRoster);
  c.copies.placesChanged();
  await m.clock.move(HANDOVER_QUIET_MS);
  await m.settle();

  // Healthy origin B must be handed over and removed immediately despite A failing.
  assert.ok(!existsSync(join(keptDir(c.data), HOME, B)), "healthy origin B must hand over immediately without being blocked by stuck origin A");
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "stuck origin A stays on C while targetA fails");

  // Advance 34s in 1s ticks: with exponential backoff (5s -> 10s -> 20s -> 40s), retries occur at +5s and +15s (<= 2 passes),
  // NOT every 5s (which would be 6-7 passes).
  const beforeBackoff = heldCallsForA;
  for (let i = 0; i < 34; i++) {
    await m.clock.move(1_000);
    await m.settle();
  }
  const retriesIn34s = (heldCallsForA - beforeBackoff) / keepA.length;
  assert.ok(retriesIn34s >= 1 && retriesIn34s <= 2.5, `expected exponential backoff (1..2 passes in 34s), got ${retriesIn34s} passes (${heldCallsForA - beforeBackoff} held calls)`);

  // Unrelated peer saying replica.hello must NOT reset A's backoff.
  const beforeUnrelatedHello = heldCallsForA;
  c.copies.heard(unrelated, HOME, [], true, ["zstd"]);
  await m.settle();
  assert.equal(heldCallsForA, beforeUnrelatedHello, "hello from unrelated peer must not reset stuck origin A's backoff");

  // Duplicate hello from an already-online keeper with unchanged acceptCopies must NOT reset A's backoff.
  const beforeDupHello = heldCallsForA;
  c.copies.heard(targetA, HOME, [], true, ["zstd"]);
  await m.settle();
  assert.equal(heldCallsForA, beforeDupHello, "duplicate hello from already-online keeper must not reset backoff");

  // targetA flips acceptCopies (false -> true) when recovering -> resets A's backoff and finishes handover immediately.
  c.copies.heard(targetA, HOME, [], false, ["zstd"]);
  blockOriginA = false;
  c.copies.heard(targetA, HOME, [], true, ["zstd"]);
  await m.settle();
  assert.ok(!existsSync(join(keptDir(c.data), HOME, A)), "acceptCopies recovery hello from A's keeper must reset backoff and complete handover");
});

test("handover skips redundant second replica.held RPC when new keepers already hold the copy", async () => {
  const m = new Mesh();
  const A = id("a");
  const C = id("c");
  const extras: string[] = [];
  for (let i = 0; i < 16; i++) {
    const cand = id(i.toString(16));
    if (cand === A || cand === C) continue;
    extras.push(cand);
    const full = [A, C, ...extras];
    if (!keepers(HOME, A, full).includes(C) && keepers(HOME, A, full).length === 2) break;
  }
  const full = [A, C, ...extras];
  const newKeepers = keepers(HOME, A, full);
  assert.equal(newKeepers.length, 2);
  assert.ok(!newKeepers.includes(C));

  const a = m.add(A, [HOME]);
  const c = m.add(C, [HOME]);
  for (const sId of extras) m.add(sId, [HOME]);

  // First sync A to C alone.
  m.rosters.set(HOME, [A, C]);
  await a.copies.start();
  await c.copies.start();
  chat(a.store, a.data, "chat:nodbl", null, 3);
  await m.clock.move(GATHER_MS);
  await m.settle();
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)));

  // Start newKeepers and sync A directly to them while C hasn't handed over yet.
  m.rosters.set(HOME, full);
  for (const sId of extras) await m.nodes.get(sId)!.copies.start();
  a.copies.placesChanged();
  await m.settle();
  for (const k of newKeepers) {
    assert.ok(existsSync(join(keptDir(m.nodes.get(k)!.data), HOME, A)), "new keeper holds A before C handover");
  }

  // Count replica.held RPCs sent by C for origin A during handover.
  const heldPerPeer = new Map<string, number>();
  const origAsk = c.bus.ask.bind(c.bus);
  c.bus.ask = async (to: string, req: any) => {
    if (req?.method === "replica.held" && req?.origin === A) {
      heldPerPeer.set(to, (heldPerPeer.get(to) ?? 0) + 1);
    }
    return origAsk(to, req);
  };

  c.copies.placesChanged();
  await m.clock.move(HANDOVER_QUIET_MS);
  await m.settle();
  assert.ok(!existsSync(join(keptDir(c.data), HOME, A)), "C handed over and removed A");
  for (const k of newKeepers) {
    assert.equal(heldPerPeer.get(k), 1, `expected exactly 1 replica.held to keeper ${k.slice(0, 6)}, got ${heldPerPeer.get(k)}`);
  }
});

test("large-head peer keeper syncs coalesce continuous write bursts to PEER_LEVEL_MIN_MS and flush on settle()", async () => {
  const m = new Mesh();
  const A = id("a");
  const B = id("b");
  const a = m.add(A, [HOME]);
  const b = m.add(B, [HOME]);
  m.rosters.set(HOME, [A, B]);
  await a.copies.start();
  await b.copies.start();

  // Seed enough chat attachments (>= 250 files => estimatedPeerHeadBytes >= 16 KiB) to trigger burst coalescing.
  chat(a.store, a.data, "chat:close", null, 1);
  const thread = chat(a.store, a.data, "chat:burst", null, 1);
  for (let i = 0; i < 250; i++) {
    const att = attach(a.data, "chat:burst", `f-${i}.txt`, `payload-${i}`);
    a.store.insertMessage({ thread, ts: `seed.${i}`, authorKind: "person", author: "p@x", text: `m-${i}`, attachments: [att] });
  }
  await m.clock.move(GATHER_MS);
  await m.settle();

  // Hook B's RPC handler to resolve deterministic waiters whenever put:head completes (no real-clock sleeps).
  let putHeadCount = 0;
  const putHeadWaiters: { target: number; resolve: () => void }[] = [];
  const waitForPutHead = (target: number): Promise<void> =>
    putHeadCount >= target
      ? Promise.resolve()
      : new Promise((resolve) => putHeadWaiters.push({ target, resolve }));
  const origAskA = a.bus.ask.bind(a.bus);
  a.bus.ask = async (to: string, req: any) => {
    const res = await origAskA(to, req);
    if (to === B && req?.method === "replica.put" && typeof req?.kind === "string" && req.kind.startsWith("head")) {
      putHeadCount++;
      for (let i = putHeadWaiters.length - 1; i >= 0; i--) {
        if (putHeadCount >= putHeadWaiters[i]!.target) {
          putHeadWaiters.splice(i, 1)[0]!.resolve();
        }
      }
    }
    return res;
  };
  const drainExports = async () => {
    // Wait deterministically for any in-flight export pass without flushing coalesced peer timers.
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };

  // Wait past PEER_LEVEL_MIN_MS so the station is idle.
  await m.clock.move(PEER_LEVEL_MIN_MS + 1_000);
  const putHeadsBefore = m.asked.get(B)?.get("put:head") ?? 0;

  // Write 1 after idle: syncs immediately after GATHER_MS (no coalescing delay).
  a.store.insertMessage({ thread, ts: "idle.1", authorKind: "person", author: "p@x", text: "after-idle" });
  const firstDone = waitForPutHead(1);
  await m.clock.move(GATHER_MS);
  await firstDone;
  const afterFirst = m.asked.get(B)?.get("put:head") ?? 0;
  assert.equal(afterFirst - putHeadsBefore, 1, "first write after idle must sync immediately after GATHER_MS");

  // Rapid burst: 3 writes at +2s, +4s, +6s -> all coalesced inside PEER_LEVEL_MIN_MS (0 extra put:head yet).
  for (let w = 1; w <= 3; w++) {
    await m.clock.move(2_000);
    a.store.insertMessage({ thread, ts: `burst.${w}`, authorKind: "person", author: "p@x", text: `burst-${w}` });
    await m.clock.move(GATHER_MS);
    await drainExports();
  }
  const midBurst = m.asked.get(B)?.get("put:head") ?? 0;
  assert.equal(midBurst, afterFirst, "burst writes within PEER_LEVEL_MIN_MS must coalesce without sending intermediate heads");

  // Advance past PEER_LEVEL_MIN_MS -> exactly 1 coalesced put:head sent.
  const coalescedDone = waitForPutHead(2);
  await m.clock.move(PEER_LEVEL_MIN_MS);
  await coalescedDone;
  const afterCoalesce = m.asked.get(B)?.get("put:head") ?? 0;
  assert.equal(afterCoalesce - afterFirst, 1, "coalesced burst must flush as a single put:head at PEER_LEVEL_MIN_MS");

  // Another write inside PEER_LEVEL_MIN_MS flushes immediately when settle() is called.
  await m.clock.move(2_000);
  a.store.insertMessage({ thread, ts: "settle.1", authorKind: "person", author: "p@x", text: "flush-on-settle" });
  await m.clock.move(GATHER_MS);
  await m.settle();
  const afterSettle = m.asked.get(B)?.get("put:head") ?? 0;
  assert.equal(afterSettle - afterCoalesce, 1, "settle() must flush pending coalesced peer sync immediately");

  a.store.deleteSession("chat:close");
  await a.copies.settleExport();
  assert.equal(m.asked.get(B)?.get("put:head"), afterSettle);
  await a.copies.close();
  assert.equal(m.asked.get(B)?.get("put:head"), afterSettle + 1);
});

test("levelNewest follows ENOENT to a folded deletion but skips an unused generation", async () => {
  const w = staleWorld();
  const first = w.headOf(1, []);
  w.goneBatches.add(w.batch);
  const follow = (to: number) => levelNewest(
    first, null, async () => ({ ...w.headOf(to, [], 2000, []), chats: 0, messages: 0 }),
    (h, known, onProgress) => level(w.place, HOME, w.own(h), known, { onProgress }),
  );
  await assert.rejects(follow(0), { code: "ENOENT" });
  const { head, done } = await follow(2);
  assert.equal(done.behind, false);
  assert.equal(head.to, 2);
  assert.deepEqual((await w.place.held(HOME, first.origin)).gens[0]?.head, head);
  assert.equal(w.counts.batch.size, 0);
});

test("NotLan exclusion skips level warning and ends replica.level span without error while real unreachability still warns and fails span", async () => {
  const mesh = new Mesh();
  const A = id("a");
  const B = id("b");
  const C = id("c");
  mesh.rosters.set(HOME, [A, B, C]);
  const ended: { name: string; attributes: [string, unknown][]; failed: boolean }[] = [];
  const fakeTraces = {
    startRoot: () => ({ id: "span", parent: { trace: "trace", span: "" }, started: 0n, wallNs: 0n }),
    endInternal: (_span: unknown, name: string, attributes: [string, unknown][], failed: boolean) => {
      ended.push({ name, attributes, failed });
    },
  } as unknown as Traces;
  const a = mesh.add(A, [HOME], station(), { traces: () => fakeTraces });
  const b = mesh.add(B, [HOME]);
  mesh.add(C, [HOME]);
  mesh.offLan.add(B);
  mesh.gone.add(C);
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    await a.copies.start();
    await b.copies.start();
    await mesh.settle();
    await mesh.clock.move(5_000);
    await mesh.settle();

    assert.deepEqual(
      lines.filter((l) => l.message === "a place not brought level" && l.fields.place === B),
      [],
      "NotLan must not emit a place not brought level warning",
    );
    assert.ok(
      lines.some((l) => l.level === "INFO" && l.message === "a station not reached directly on the local network: no copies go to it for now" && l.fields.place === B),
      "#foundNotLan info log is still emitted",
    );
    const levelSpans = ended.filter((s) => s.name === "replica.level");
    const attrMap = (attrs: [string, unknown][]) => new Map(attrs);
    const notLanSpan = levelSpans.find((s) => attrMap(s.attributes).get("stillfail.not_lan") === true);
    assert.ok(notLanSpan, "NotLan ends a replica.level span marked stillfail.not_lan=true");
    assert.equal(notLanSpan.failed, false, "NotLan replica.level span is not marked failed");
    assert.equal(attrMap(notLanSpan.attributes).get("stillfail.target_kind"), "station");
    assert.equal(attrMap(notLanSpan.attributes).has("error.type"), false, "NotLan replica.level span has no error.type");

    assert.ok(
      lines.some((l) => l.level === "WARN" && l.message === "a place not brought level" && l.fields.place === C),
      "real unreachable peer still emits a place not brought level warning",
    );
    const failedSpan = levelSpans.find((s) => s.failed === true && attrMap(s.attributes).get("error.type") === "network");
    assert.ok(failedSpan, "real unreachable peer still ends replica.level span with failed=true and error.type=network");
    assert.equal(attrMap(failedSpan.attributes).get("stillfail.target_kind"), "station");
    assert.equal(attrMap(failedSpan.attributes).has("stillfail.not_lan"), false);
  } finally {
    hearLines(null);
  }
});

// ── handing a kept copy over to stations off the local network or refusing copies (D241) ──

/// A station id of its own for each `n` (sha-256 of it): more than `id`'s sixteen, to find a ranking a test needs.
const sid = (n: number) => createHash("sha256").update(`station-${n}`).digest("hex");
/// The first `count` ids that `fits` takes together (in that order).
function pickIds(count: number, fits: (ids: string[]) => boolean): string[] {
  const pool = Array.from({ length: 48 }, (_, i) => sid(i));
  const go = (chosen: string[], from: number): string[] | null => {
    if (chosen.length === count) return fits(chosen) ? chosen : null;
    for (let i = from; i < pool.length; i++) {
      if (chosen.includes(pool[i]!)) continue;
      const got = go([...chosen, pool[i]!], 0);
      if (got !== null) return got;
    }
    return null;
  };
  const got = go([], 0);
  assert.ok(got !== null, "a ranking of the stations the test needs");
  return got;
}
const deferred_ = (lines: Line[]) => lines.filter((l) => l.message === "handover deferred");
const heldAsks = (node: Node, to: string, origin: string) => {
  const asked = { n: 0, seen: [] as string[] };
  const ask = node.bus.ask.bind(node.bus);
  node.bus.ask = async (s: string, req: Json) => {
    if (s === to) asked.seen.push(`${req?.method}:${req?.origin ?? ""}`.slice(0, 30));
    if (s === to && req?.method === "replica.held" && req?.origin === origin) asked.n++;
    return ask(s, req);
  };
  return asked;
};

test("a keeper off the local network that ranks above this station is left out at once: the copy stays here, no handover deferred said", async () => {
  const m = new Mesh();
  const A = id("a");
  const C = id("c");
  // (P and X rank above C for A's copy: with X counted, C is not one of its keepers; without it, C is. X keeps none of
  // C's own copies, so only the handover finds it off the local network)
  const [P, X] = pickIds(2, ([p, x]) => !keepers(HOME, A, [A, C, p!, x!]).includes(C) && !keepers(HOME, C, [A, C, p!, x!]).includes(x!));
  m.rosters.set(HOME, [A, C, P!, X!]);
  m.offLan.add(X!);
  const a = m.add(A, [HOME]);
  const c = m.add(C, [HOME]);
  m.add(P!, [HOME]);
  const toX = heldAsks(c, X!, A);
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    for (const n of m.nodes.values()) await n.copies.start();
    chat(a.store, a.data, "chat:notlan", null, 3);
    await m.clock.move(GATHER_MS);
    await m.settle();
    // (the stations change, as they do: C works out again what it keeps, X not found off the local network by it yet)
    await c.copies.placesChanged();
    // (past the quiet window, and X let back in and found off the local network again several times)
    for (let i = 0; i < 90; i++) {
      await m.clock.move(1_000);
      await m.settle();
    }
    assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy: with X out, C is one of its keepers");
    assert.ok(toX.n > 0, `C tried to hand A's copy to X (${toX.seen.join(" ")}; ${deferred_(lines).length} deferred)`);
    assert.deepEqual(deferred_(lines), [], "no handover deferred for a keeper found off the local network");
  } finally {
    hearLines(null);
  }
});

test("a keeper refusing copies as it is handed one is left out at once: the next station on the local network takes the copy", async () => {
  const m = new Mesh();
  const A = id("a");
  const C = id("c");
  // (R and P keep A's copy; without R, P and Q do; C ranks after all of them)
  const [P, Q, R] = pickIds(3, ([p, q, r]) => {
    const all = keepers(HOME, A, [A, C, p!, q!, r!]);
    const without = keepers(HOME, A, [A, C, p!, q!]);
    return all.includes(r!) && all.includes(p!) && without.includes(p!) && without.includes(q!);
  });
  m.rosters.set(HOME, [A, C]);
  const a = m.add(A, [HOME]);
  const c = m.add(C, [HOME]);
  await a.copies.start();
  await c.copies.start();
  chat(a.store, a.data, "chat:refused", null, 3);
  await m.clock.move(GATHER_MS);
  await m.settle();
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy first");

  // (R says it takes copies, but its disk is low by the time it is sent one)
  for (const s of [P!, Q!, R!]) m.add(s, [HOME]);
  const r = m.nodes.get(R!)!;
  const handle = r.bus.handle.bind(r.bus);
  r.bus.handle = async (ws: string, from: string, req: Json) => {
    if (req?.method === "replica.put") throw new Refused("disk is low");
    return handle(ws, from, req);
  };
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    m.rosters.set(HOME, [A, C, P!, Q!, R!]);
    for (const s of [P!, Q!, R!]) await m.nodes.get(s)!.copies.start();
    await a.copies.placesChanged();
    await c.copies.placesChanged();
    await m.clock.move(HANDOVER_QUIET_MS);
    await m.settle();
    assert.ok(!existsSync(join(keptDir(c.data), HOME, A)), "C handed A's copy to P and Q and let its own go");
    assert.ok(existsSync(join(keptDir(m.nodes.get(Q!)!.data), HOME, A)), "Q, next after R, keeps it");
    assert.ok(!holders(m, HOME, A).includes(R!), "R holds no head of it");
    assert.deepEqual(deferred_(lines), [], "no handover deferred for a keeper that refused the copy");
  } finally {
    hearLines(null);
  }
});

test("a handover's backoff stays through a change of the workspace's stations that leaves its keepers as they were, and starts over when they change", async () => {
  const m = new Mesh();
  const A = id("a");
  const C = id("c");
  // (P and Q keep A's copy, not C; Z ranks below them all; W above P and Q)
  const [P, Q, Z, W] = pickIds(4, ([p, q, z, w]) => {
    const ranks = (xs: string[]) => keepers(HOME, A, [A, C, ...xs]);
    const two = ranks([p!, q!]);
    return two.includes(p!) && two.includes(q!) &&
      ranks([p!, q!, z!]).join() === two.join() &&
      ranks([p!, q!, z!, w!]).includes(w!);
  });
  m.rosters.set(HOME, [A, C]);
  const a = m.add(A, [HOME]);
  const c = m.add(C, [HOME]);
  await a.copies.start();
  await c.copies.start();
  chat(a.store, a.data, "chat:backoff", null, 3);
  await m.clock.move(GATHER_MS);
  await m.settle();
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy first");

  // (P, Q, Z and W are not up: none answers)
  const toP = heldAsks(c, P!, A);
  const toW = heldAsks(c, W!, A);
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    m.rosters.set(HOME, [A, C, P!, Q!]);
    await c.copies.placesChanged();
    await m.clock.move(HANDOVER_QUIET_MS);
    await m.settle();
    await m.clock.move(RETRY_MS);
    await m.settle();
    const asked = toP.n;
    assert.ok(asked >= 2, `tried twice by now (${asked})`);
    assert.equal(deferred_(lines).length, 1, "said once, at the first try");

    // (a station ranked below A's keepers comes: they are the same, the backoff goes on)
    m.rosters.set(HOME, [A, C, P!, Q!, Z!]);
    await c.copies.placesChanged();
    await m.settle();
    assert.equal(toP.n, asked, "not tried again before its backoff is over");
    assert.equal(deferred_(lines).length, 1, "nothing said again");

    // (one ranked above them comes: the keepers change, tried at once)
    m.rosters.set(HOME, [A, C, P!, Q!, Z!, W!]);
    await c.copies.placesChanged();
    await m.settle();
    assert.ok(toW.n > 0, "the new keeper asked at once");
    assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy while none holds it");
  } finally {
    hearLines(null);
  }
});

test("with acceptOthers off and every other station off the local network or refusing copies, the copy waits here saying nothing", async () => {
  const m = new Mesh();
  const A = id("a");
  const C = id("c");
  const X = id("e");
  const R = id("f");
  let backup: NormalizedBackupConfig = { mode: "auto", stations: [], acceptOthers: true, s3: [] };
  m.rosters.set(HOME, [A, C]);
  const a = m.add(A, [HOME]);
  const c = m.add(C, [HOME], undefined, { backup: () => backup });
  await a.copies.start();
  await c.copies.start();
  chat(a.store, a.data, "chat:nowhere", null, 3);
  await m.clock.move(GATHER_MS);
  await m.settle();
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy first");

  m.offLan.add(X);
  const toX = heldAsks(c, X, A);
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    backup = { ...backup, acceptOthers: false };
    m.rosters.set(HOME, [A, C, X, R]);
    c.copies.heard(R, HOME, [], false);
    c.copies.configChanged();
    await c.copies.placesChanged();
    await m.settle();
    for (let i = 0; i < 60; i++) {
      await m.clock.move(1_000);
      await m.settle();
    }
    assert.ok(toX.n > 0, "C tried to hand A's copy to X");
    assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy: no station may take it");
    assert.deepEqual(deferred_(lines), [], "no handover deferred while no station may take it");
  } finally {
    hearLines(null);
  }
});

test("a keeper once off the local network let back in is asked first: a keeper not answering is not dialed before it is found off again", async () => {
  const m = new Mesh();
  const A = id("a");
  const C = id("c");
  // (P then X keep A's copy, P ranked first; without X, C is one of its keepers. X keeps none of C's own copies)
  const [P, X] = pickIds(2, ([p, x]) =>
    keepers(HOME, A, [A, C, p!, x!]).join() === [p!, x!].join() && keepers(HOME, A, [A, C, p!]).includes(C) &&
    !keepers(HOME, C, [A, C, p!, x!]).includes(x!));
  m.rosters.set(HOME, [A, C]);
  const a = m.add(A, [HOME]);
  const c = m.add(C, [HOME]);
  await a.copies.start();
  await c.copies.start();
  chat(a.store, a.data, "chat:order", null, 3);
  await m.clock.move(GATHER_MS);
  await m.settle();
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy first");

  // (P does not answer; X is reached only through a relay)
  m.gone.add(P!);
  m.offLan.add(X!);
  const toP = heldAsks(c, P!, A);
  const toX = heldAsks(c, X!, A);
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  try {
    m.rosters.set(HOME, [A, C, P!, X!]);
    await c.copies.placesChanged();
    await m.clock.move(HANDOVER_QUIET_MS);
    await m.settle();
    assert.ok(toX.n >= 1, "X found off the local network");
    const askedP = toP.n;
    const askedX = toX.n;
    // (X let back in: asked again, first)
    for (let i = 0; i < NOT_LAN_FIRST_MS / 1_000 + 2; i++) {
      await m.clock.move(1_000);
      await m.settle();
    }
    assert.ok(toX.n > askedX, "X asked again as it was let back in");
    assert.equal(toP.n, askedP, "P not dialed while X, asked first, is off the local network again");
    assert.deepEqual(deferred_(lines), [], "no handover deferred");
    assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy");
  } finally {
    hearLines(null);
  }
});

test("a handover's backoff is kept per set of keepers: one flipping off and on the local network does not start the others' over, and one saying it is up clears its own", async () => {
  const m = new Mesh();
  const A = id("a");
  const C = id("c");
  // (X and P keep A's copy; without X, P and Q do; C is one of neither)
  const [P, Q, X] = pickIds(3, ([p, q, x]) => {
    const all = keepers(HOME, A, [A, C, p!, q!, x!]);
    const without = keepers(HOME, A, [A, C, p!, q!]);
    return all.length === 2 && all.includes(x!) && all.includes(p!) &&
      without.length === 2 && without.includes(p!) && without.includes(q!);
  });
  m.rosters.set(HOME, [A, C]);
  const a = m.add(A, [HOME]);
  const c = m.add(C, [HOME]);
  await a.copies.start();
  await c.copies.start();
  chat(a.store, a.data, "chat:flip", null, 3);
  await m.clock.move(GATHER_MS);
  await m.settle();
  assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy first");

  // (P and Q do not answer; X is off the local network, then its stream resets, then off again)
  m.gone.add(P!);
  m.gone.add(Q!);
  let xMode: "notLan" | "reset" = "notLan";
  const ask = c.bus.ask.bind(c.bus);
  c.bus.ask = async (s: string, req: Json) => {
    if (s === X && req?.[LAN_ONLY] === true) {
      if (xMode === "notLan") throw new NotLan("that station is not reached directly on this station's local network");
      throw new Error("stream reset");
    }
    return ask(s, req);
  };
  const toP = heldAsks(c, P!, A);
  const lines: Line[] = [];
  hearLines((l) => lines.push(l));
  const tick = async (secs: number) => {
    for (let i = 0; i < secs; i++) {
      await m.clock.move(1_000);
      await m.settle();
    }
  };
  try {
    m.rosters.set(HOME, [A, C, P!, Q!, X!]);
    await c.copies.placesChanged();
    await m.clock.move(HANDOVER_QUIET_MS);
    await m.settle();
    // (X out: P and Q tried and failed, said once; tried again after RETRY_MS)
    assert.equal(deferred_(lines).length, 1, "said once, at the first try");
    await tick(RETRY_MS / 1_000);
    // (X let back in, its stream resetting: X and P tried, said once for them)
    xMode = "reset";
    await tick(NOT_LAN_FIRST_MS / 1_000);
    const flips = deferred_(lines).length;
    assert.equal(flips, 2, "said once more, for X and P");
    // (X off the local network again: P and Q's backoff goes on where it was)
    xMode = "notLan";
    await tick(3 * RETRY_MS / 1_000);
    assert.equal(deferred_(lines).length, flips, "P and Q's backoff not started over");
    for (const l of deferred_(lines)) assert.equal(l.fields.tries, 1, "each set of keepers said once, at its first try");

    // (P says it is up: its backoff cleared, tried at once)
    const askedP = toP.n;
    c.copies.heard(P!, HOME, [], true, ["zstd"]);
    await m.settle();
    assert.ok(toP.n > askedP, "P tried at once as it says it is up");
    assert.ok(existsSync(join(keptDir(c.data), HOME, A)), "C keeps A's copy while none holds it");
  } finally {
    hearLines(null);
  }
});
