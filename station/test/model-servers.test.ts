// Model servers the station starts itself (agents/model-servers.ts, Portato): started once for the sessions opening
// on one, kept while a session's process is on it, ended five minutes after the last went (at once where the machine is
// short of memory), taken up by the next station, and never started for a check.
import { tr } from "../src/ops/i18n.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Duration, Effect } from "effect";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { checkConfig } from "../src/accounts/check.ts";
import { Accounts } from "../src/accounts/index.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { checkProfile } from "../src/accounts/profiles.ts";
import { ModelServers, READY_MS, WARM_MS, portato, type Recipe, type ServerProcess } from "../src/agents/model-servers.ts";
import { llamaCpp, lmStudio, ollama } from "../src/agents/model-servers.ts";
import * as modelServers from "../src/agents/model-servers.ts";
import * as runners from "../src/agents/runner.ts";
import { profileEnv, profileModel, profileRuntimes, servedAt, servedBy } from "../src/agents/profiles.ts";
import { serves } from "../src/sessions/pool.ts";
import { UNSERVED, endpoints, find } from "../src/agents/providers.ts";
import type { BackgroundTask } from "../src/agents/runtime.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { shareRefusal } from "../src/share/index.ts";
import { FakeDriver, Rig, message, settle, testClock } from "./hub-fakes.ts";

const MIN = 60_000;

class FakeServer implements ServerProcess {
  ended = false;
  detached = false;
  said = "";
  /// Held open by a test: its end waits for it.
  endGate: Promise<void> | null = null;
  /// Its end cannot be confirmed (a test's): asked to end, it says it did not.
  stuck = false;
  ends = 0;
  gone!: () => void;
  exited = new Promise<void>((resolve) => (this.gone = resolve));
  async end() {
    this.ends++;
    if (this.stuck) throw new Error("the model server did not end");
    this.ended = true;
    if (this.endGate) await this.endGate;
    this.gone();
  }
  detach() {
    this.detached = true;
  }
  errors() {
    return this.said;
  }
}

type World = {
  users: number;
  missing: { key: string; args: Record<string, unknown> } | null;
  healthy: boolean;
  taken: Set<number>;
  found: { process: FakeServer; port: number; startedAt: number }[];
  started: { port: number; server: FakeServer }[];
  /// What a start waits for, where a test holds it.
  startGate: Promise<void> | null;
  changes: number;
  moved: string[];
  nextPort: number;
  /// One a person runs themselves, answering at this port now (null: none running).
  external: number | null;
  /// Whether the station may start one of its own (LM Studio: never).
  startable: boolean;
};

const recipe = (w: World): Recipe => ({
  id: "portato",
  name: "Portato",
  missing: async () => w.missing,
  external: async () => w.external,
  ...(w.startable
    ? { command: (port: number) => ({ program: "/nowhere/Portato", args: ["serve", "--port", String(port)], env: {} }) }
    : { closed: { key: "station.modelServer.lmstudioClosed", args: { name: "LM Studio" } } }),
});

function manager(over: Partial<World> = {}, dir = mkdtempSync(join(tmpdir(), "model-servers-")), users?: (id: string) => number) {
  const time = testClock();
  const w: World = { users: 0, missing: null, healthy: true, taken: new Set(), found: [], started: [], startGate: null, changes: 0, moved: [], nextPort: 41_000, external: null, startable: true, ...over };
  const servers = new ModelServers({
    data: dir,
    clock: time.clock,
    recipes: [recipe(w)],
    users: users ?? (() => w.users),
    changed: () => w.changes++,
    moved: (id) => w.moved.push(id),
    start: async (_recipe, port) => {
      const server = new FakeServer();
      w.started.push({ port, server });
      if (w.startGate) await w.startGate;
      return server;
    },
    found: async () => w.found,
    healthy: async () => w.healthy,
    portFree: async (port) => !w.taken.has(port),
    freePort: async () => w.nextPort++,
  });
  return { time, w, servers, dir };
}

test("two sessions opening at once start the server once, and both get its address", async () => {
  const { w, servers } = manager();
  servers.settled();
  let open!: () => void;
  w.startGate = new Promise((resolve) => (open = resolve));
  const a = servers.ensure("portato");
  const b = servers.ensure("portato");
  await settle();
  assert.equal(w.started.length, 1, "one start for both");
  assert.equal(servers.view("portato")?.state, "starting");
  assert.equal(servers.running("portato"), undefined, "not running until it answers its health check");
  open();
  assert.deepEqual(await Promise.all([a, b]), ["http://127.0.0.1:41000", "http://127.0.0.1:41000"]);
  assert.equal(w.started.length, 1);
  w.users = 2;
  servers.used();
  assert.equal(servers.view("portato")?.state, "using");
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000", "a third joins the one running");
  assert.equal(w.started.length, 1);
  await servers.close();
});

test("a start that fails tells every session waiting for it why, and the next one tries again", async () => {
  const { w, servers } = manager({ missing: { key: "station.modelServer.notInstalled", args: { name: "Portato" } } });
  servers.settled();
  const failed = await Promise.allSettled([servers.ensure("portato"), servers.ensure("portato")]);
  for (const f of failed) {
    assert.equal(f.status, "rejected");
    assert.match(String((f as PromiseRejectedResult).reason.message), /Portato/);
  }
  assert.equal(w.started.length, 0, "nothing is started where it is not installed");
  const view = servers.view("portato", "zh");
  assert.equal(view?.state, "failed");
  assert.match(view?.error ?? "", /没装 Portato/);
  // Installed since: the next session to open starts it.
  w.missing = null;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000");
  assert.equal(servers.view("portato")?.state, "warm");
  await servers.close();
});

test("one that does not answer within two minutes is ended and said so; one that exits as it starts says its last error", async () => {
  const { time, w, servers } = manager({ healthy: false });
  servers.settled();
  const slow = servers.ensure("portato");
  slow.catch(() => undefined);
  await time.begun(1);
  await time.adjust(READY_MS - 1);
  await settle();
  assert.equal(servers.view("portato")?.state, "starting", "still waited for a millisecond short of two minutes");
  await time.adjust(1);
  await assert.rejects(slow, /120/);
  assert.ok(w.started[0]!.server.ended, "what was started is ended, not left running");
  assert.equal(servers.view("portato")?.state, "failed");

  let open!: () => void;
  w.startGate = new Promise((resolve) => (open = resolve));
  const crashed = servers.ensure("portato");
  crashed.catch(() => undefined);
  await settle();
  w.started[1]!.server.said = "Error: model weights not found\n";
  w.started[1]!.server.gone();
  open();
  await assert.rejects(crashed, /model weights not found/);
  // Fixed since: it starts.
  w.startGate = null;
  w.healthy = true;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000");
  await servers.close();
});

test("it ends five minutes after its last session's process went, not a millisecond sooner, and a session opening meanwhile keeps it", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  w.users = 1;
  await servers.ensure("portato");
  const first = w.started[0]!.server;
  // Used for an hour: never ended.
  await time.adjust(60 * MIN);
  await settle();
  assert.ok(!first.ended, "in use");
  w.users = 0;
  servers.used();
  assert.equal(servers.view("portato")?.state, "warm");
  await time.adjust(WARM_MS - 1);
  await settle();
  assert.ok(!first.ended, "4:59.999 after the last went: still kept");
  // A session opens on it within the five minutes: kept, and the five minutes start over once that one goes.
  w.users = 1;
  await servers.ensure("portato");
  await time.adjust(WARM_MS);
  await settle();
  assert.ok(!first.ended, "a session is on it");
  w.users = 0;
  servers.used();
  await time.adjust(WARM_MS - 1);
  await settle();
  assert.ok(!first.ended);
  await time.adjust(1);
  await settle();
  assert.ok(first.ended, "five minutes after the last went");
  assert.equal(servers.view("portato")?.state, "cold");
  assert.equal(servers.running("portato"), undefined);
  assert.equal(w.started.length, 1);
  await servers.close();
});

test("a session opening the moment the server is being ended waits for its end and gets a new one at the same address", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  await servers.ensure("portato");
  const first = w.started[0]!.server;
  let ended!: () => void;
  first.endGate = new Promise((resolve) => (ended = resolve));
  await time.adjust(WARM_MS);
  await settle();
  assert.ok(first.ended, "being ended");
  let got: string | null = null;
  const opening = servers.ensure("portato").then((at) => (got = at));
  await settle();
  assert.equal(got, null, "not given the address of one on its way out");
  assert.equal(w.started.length, 1, "nor is a second started beside it");
  ended();
  await opening;
  assert.equal(got, "http://127.0.0.1:41000");
  assert.equal(w.started.length, 2, "a new one once the old is gone");
  assert.ok(!w.started[1]!.server.ended);
  await servers.close();
});

test("its port is chosen once and kept; one taken by something else is replaced, and the sessions on it told", async () => {
  const dir = mkdtempSync(join(tmpdir(), "model-servers-"));
  const first = manager({}, dir);
  first.servers.settled();
  assert.equal(await first.servers.ensure("portato"), "http://127.0.0.1:41000");
  await settle();
  assert.equal(JSON.parse(readFileSync(join(dir, "run", "model-servers.json"), "utf8")).portato, 41000);
  assert.deepEqual(first.w.moved, [], "a first port moves nobody");
  await first.servers.close();

  // The station (or the machine) started again: the same port, though another would be free.
  const again = manager({ nextPort: 42_000 }, dir);
  again.servers.settled();
  assert.equal(await again.servers.ensure("portato"), "http://127.0.0.1:41000");
  assert.deepEqual(again.w.moved, []);
  await again.servers.close();

  // Something else listens there now: another port, kept from here, and the sessions started on the old one told.
  const taken = manager({ nextPort: 42_000, taken: new Set([41_000]) }, dir);
  taken.servers.settled();
  assert.equal(await taken.servers.ensure("portato"), "http://127.0.0.1:42000");
  assert.deepEqual(taken.w.moved, ["portato"]);
  await settle();
  assert.equal(JSON.parse(readFileSync(join(dir, "run", "model-servers.json"), "utf8")).portato, 42000);
  await taken.servers.close();
});

test("the next station takes up the one running and ends none before its sessions are taken up; a machine restarted has none to take up", async () => {
  const kept = new FakeServer();
  const { time, w, servers } = manager({ found: [{ process: kept, port: 41_234, startedAt: 1 }] });
  await servers.takeUp();
  await settle();
  assert.equal(servers.running("portato"), "http://127.0.0.1:41234", "at the address it listens at");
  assert.equal(w.started.length, 0, "taken up, not started");
  // No session taken up yet says it uses it: it is not ended for that, however long taking them up takes.
  servers.used();
  assert.equal(await servers.evictIdle(), 0, "nor for the machine's memory");
  await time.adjust(60 * MIN);
  await settle();
  assert.ok(!kept.ended, "not ended before the sessions are taken up");
  // Taken up, one session on it: kept. Its process gone: five minutes more.
  w.users = 1;
  servers.settled();
  await time.adjust(WARM_MS * 2);
  await settle();
  assert.ok(!kept.ended);
  w.users = 0;
  servers.used();
  await time.adjust(WARM_MS);
  await settle();
  assert.ok(kept.ended);
  await servers.close();

  // The machine restarted: no runner alive, nothing taken up, nothing running until a session opens.
  const cold = manager();
  await cold.servers.takeUp();
  cold.servers.settled();
  assert.equal(cold.servers.running("portato"), undefined);
  assert.equal(cold.servers.view("portato")?.state, "cold");
  assert.equal(cold.w.started.length, 0);
  await cold.servers.close();
});

test("a station handing over lets go of the server without ending it", async () => {
  const { w, servers } = manager();
  servers.settled();
  w.users = 1;
  await servers.ensure("portato");
  await servers.close();
  assert.ok(w.started[0]!.server.detached);
  assert.ok(!w.started[0]!.server.ended, "the sessions handed over are on it still");
});

test("the machine short of memory: one nobody uses is ended at once, one in use never, and it goes as its last session does", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  await servers.ensure("portato");
  const idle = w.started[0]!.server;
  assert.equal(await servers.evictIdle(), 1, "ended now, not in five minutes");
  assert.ok(idle.ended);
  assert.equal(servers.view("portato")?.state, "cold");

  w.users = 1;
  await servers.ensure("portato");
  const used = w.started[1]!.server;
  assert.equal(await servers.evictIdle(), 0);
  assert.ok(!used.ended, "a session is on it: never ended");
  // The session let go under the same pressure ends a moment later: the server goes with it, not five minutes after.
  w.users = 0;
  servers.used();
  await settle();
  assert.ok(used.ended, "ended as its last session went");

  // Long after the pressure, its last session going keeps it warm as ever.
  w.users = 1;
  await servers.ensure("portato");
  const later = w.started[2]!.server;
  assert.equal(await servers.evictIdle(), 0);
  await time.adjust(2 * MIN);
  w.users = 0;
  servers.used();
  await settle();
  assert.ok(!later.ended, "kept warm");
  await time.adjust(WARM_MS);
  await settle();
  assert.ok(later.ended);
  await servers.close();
});

test("one that crashes under its sessions is started again at the same address: three times with a wait between, then it is failed", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  w.users = 1;
  await servers.ensure("portato");
  // It ran ten minutes, then went: started again a second later, for the warm sessions that ask for nothing.
  await time.adjust(10 * MIN);
  w.started[0]!.server.said = "Error: out of memory\n";
  w.started[0]!.server.gone();
  await settle();
  assert.equal(w.started.length, 1, "not at once");
  assert.equal(servers.view("portato")?.state, "starting", "its sessions' row says it is being started again");
  await time.adjust(1_000);
  await settle();
  assert.equal(w.started.length, 2, "started again for the sessions still on it");
  assert.equal(w.started[1]!.port, w.started[0]!.port, "where their processes look for it");
  assert.equal(servers.view("portato")?.state, "using");
  // It goes again within moments, and again: 5 seconds, then 30, between the tries.
  w.started[1]!.server.gone();
  await settle();
  await time.adjust(4_999);
  await settle();
  assert.equal(w.started.length, 2, "not before five seconds");
  await time.adjust(1);
  await settle();
  assert.equal(w.started.length, 3);
  w.started[2]!.server.gone();
  await settle();
  await time.adjust(30_000);
  await settle();
  assert.equal(w.started.length, 4, "a third and last time, thirty seconds on");
  // Once more: it is not started a fourth time by itself, and says why.
  w.started[3]!.server.said = "Error: out of memory\n";
  w.started[3]!.server.gone();
  await settle();
  await time.adjust(10 * MIN);
  await settle();
  assert.equal(w.started.length, 4, "no more tries by itself");
  const view = servers.view("portato", "zh");
  assert.equal(view?.state, "failed");
  assert.match(view?.error ?? "", /out of memory/);
  // The next session to open tries again; one that then runs a minute has its three tries again.
  await servers.ensure("portato");
  assert.equal(w.started.length, 5);
  await time.adjust(60_000);
  w.started[4]!.server.gone();
  await settle();
  await time.adjust(1_000);
  await settle();
  assert.equal(w.started.length, 6, "counted anew after a minute's run");
  // With nobody on it, one that goes is not started again.
  w.users = 0;
  servers.used();
  w.started[5]!.server.gone();
  await settle();
  await time.adjust(10 * MIN);
  await settle();
  assert.equal(w.started.length, 6);
  assert.equal(servers.view("portato")?.state, "cold");
  await servers.close();
});

test("whether its app is installed is looked at as the station starts: its tile is right the first time the pages ask", async () => {
  const { servers } = manager();
  await servers.takeUp();
  assert.equal(servers.offered("portato"), true, "known at the first asking, not a moment after it");
  const absent = manager({ missing: { key: "station.modelServer.notInstalled", args: { name: "Portato" } } });
  await absent.servers.takeUp();
  assert.equal(absent.servers.offered("portato"), false);
  await servers.close();
  await absent.servers.close();
});

test("the pages are told when its state changes, not at every look", async () => {
  const { w, servers } = manager();
  servers.settled();
  w.users = 1;
  await servers.ensure("portato");
  const told = w.changes;
  for (let i = 0; i < 5; i++) servers.used();
  assert.equal(w.changes, told, "nothing changed");
  w.users = 0;
  servers.used();
  assert.equal(w.changes, told + 1, "using to warm");
  await servers.close();
});

test("Portato's recipe: the app's own Electron as Node, this machine's address alone, weights let go after five minutes idle", async () => {
  const r = portato("/Applications/Portato.app", { os: "macos", arch: "arm64" });
  assert.deepEqual(r.command!(8765), {
    program: "/Applications/Portato.app/Contents/MacOS/Portato",
    args: ["/Applications/Portato.app/Contents/Resources/app/node_modules/@mlx-node/cli/dist/cli.js", "serve", "--host", "127.0.0.1", "--port", "8765", "--idle-release", "5m"],
    env: { ELECTRON_RUN_AS_NODE: "1", MLX_CORE_NATIVE_LIBRARY_PATH: "/Applications/Portato.app/Contents/Resources/native/mlx-core.darwin-arm64.node" },
  });
  const dir = mkdtempSync(join(tmpdir(), "portato-app-"));
  assert.deepEqual(await portato(join(dir, "Portato.app"), { os: "macos", arch: "arm64" }).missing(), { key: "station.modelServer.notInstalled", args: { name: "Portato" } });
  mkdirSync(join(dir, "Portato.app", "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(dir, "Portato.app", "Contents", "MacOS", "Portato"), "");
  assert.equal(await portato(join(dir, "Portato.app"), { os: "macos", arch: "arm64" }).missing(), null);
  assert.equal((await portato(join(dir, "Portato.app"), { os: "linux", arch: "x64" }).missing())?.key, "station.modelServer.macOnly");
});

test("a Portato profile: no address or key kept, Claude Code alone, its server's address given as a session opens", () => {
  const source = find("portato")!;
  assert.ok(source.served && !source.endpointRequired && source.keyOptional);
  const profile = { id: "portato", runtime: "claude" as const, home: "/h", access: { kind: "api-provider" as const, provider: "portato" } };
  assert.equal(servedBy(profile), "portato");
  assert.equal(servedBy({ id: "x", home: "/h", access: { kind: "api-provider", provider: "custom", endpoint: "http://127.0.0.1:8765/v1" } }), undefined);
  assert.deepEqual(profileRuntimes(profile), ["claude", "mar"]);
  // Not given its server's address, it points where nothing listens: what reads it so starts nothing and fails at once.
  assert.deepEqual(endpoints(source, undefined, undefined), { anthropic: UNSERVED });
  assert.equal(profileEnv(profile, "claude").ANTHROPIC_BASE_URL, UNSERVED);
  const env = profileEnv(servedAt(profile, "http://127.0.0.1:41000"), "claude");
  assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:41000");
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "none", "no key");
  // config.json takes none of what is the station's to choose.
  checkConfig({ profiles: [{ id: "portato", home: "homes/portato", access: { kind: "api-provider", provider: "portato" } }] }, "/tmp");
  for (const extra of [{ endpoint: "http://127.0.0.1:1" }, { key: "sk-1" }, { protocol: "anthropic" }]) {
    assert.throws(() => checkConfig({ profiles: [{ id: "portato", home: "homes/portato", access: { kind: "api-provider", provider: "portato", ...extra } }] }, "/tmp"), /started by the station/);
  }
  // Nor is it lent to another station.
  assert.match(shareRefusal({ access: { kind: "api-provider", provider: "portato" } }) ?? "", /this station's sessions alone/);
});

test("a check of a profile whose server is not running asks nothing of it and says it is fine", async () => {
  // Nothing listens at the address of one not given its server's: were it asked, the check would fail or say unknown.
  const cold = await checkProfile({ runtime: "claude", kind: "api-provider", key: "", via: { provider: "portato" }, home: "/nowhere", machine: false, env: {} });
  assert.equal(cold.state, "ok");
  assert.equal(cold.models, null);
  const { w, servers } = manager();
  servers.settled();
  assert.equal(servers.running("portato"), undefined, "what a check asks for: none while cold");
  assert.equal(servers.view("portato")?.state, "cold");
  assert.equal(w.started.length, 0, "and asking never starts it");
  await servers.close();
});

test("a Portato account that names no model is not chosen for a chat that names none", () => {
  const profiles = (model?: string) => hubConfig({ profiles: [{ id: "portato", home: "homes/portato", access: { kind: "api-provider", provider: "portato" }, ...(model ? { model, models: [model] } : {}) }] }, "/tmp").profiles;
  assert.equal(serves(profiles()[0]!, null), false, "nothing says which model Claude Code would ask for");
  assert.equal(serves(profiles("qwen-local")[0]!, null), true);
  assert.equal(serves(profiles("qwen-local")[0]!, "qwen-local"), true);
});

// ── review: an older station, a lost connection, two found, readiness after a takeover, the start's budget ─────────────

test("a model server's runner is kept where a station from before this never looks: it is not ended as an agent's orphan", async () => {
  const data = mkdtempSync(join(tmpdir(), "model-runners-"));
  const dir = modelServers.modelRunnersDir(data);
  assert.notEqual(dir, runners.runnersDir(data), "not among the agents' runners, which a station of before takes up or ends");
  mkdirSync(dir, { recursive: true });
  mkdirSync(runners.runnersDir(data), { recursive: true });
  // A runner alive (this process stands in for it), as its info file says.
  const info = { id: "model-portato-1a2b3c4d", runner: process.pid, pid: process.pid, pgid: process.pid, startedAt: Date.now(), program: "/nowhere/Portato", args: ["serve", "--port", "41000"], socket: join(dir, "model-portato-1a2b3c4d.sock") };
  writeFileSync(join(dir, `${info.id}.json`), JSON.stringify(info));
  assert.deepEqual(await runners.liveRunners(data), [], "what the hub takes up or ends as nobody's does not list it");
  const asked: string[] = [];
  await runners.sweepRunners(data, Date.now() + 3_600_000, async (found) => (asked.push(found.id), true));
  assert.deepEqual(asked, [], "nor is the sweep asked to end it as an orphan");
  assert.deepEqual((await runners.liveRunners(data, { dir })).map((r) => r.id), [info.id], "its manager finds it in its own place");
});

/// A runner's connection as a test drives it.
class FakeLink {
  opens: boolean;
  signals: string[] = [];
  done_ = false;
  detached = false;
  exit!: () => void;
  close!: () => void;
  exited = new Promise<void>((resolve) => (this.exit = resolve));
  closed = new Promise<void>((resolve) => (this.close = resolve));
  opened: Promise<boolean>;
  constructor(opens = true) {
    this.opens = opens;
    this.opened = Promise.resolve(opens);
    if (!opens) this.close();
  }
  signal(s: "TERM" | "KILL") { this.signals.push(s); }
  done() { this.done_ = true; }
  detach() { this.detached = true; }
}

/// A server's process under a runner, as `supervise` sees it: `alive` while its process group is, `links` each
/// connection made to its runner in turn (`reachable`: whether the next one opens).
function supervised() {
  const time = testClock();
  const state = { alive: "yes" as "yes" | "no" | "unknown", reachable: true, links: [] as FakeLink[], kills: [] as string[], dies: null as null | "TERM" | "KILL" };
  const held = modelServers.supervise({
    connect: () => {
      const link = new FakeLink(state.reachable);
      state.links.push(link);
      return link;
    },
    alive: async () => state.alive,
    kill: async (signal: "TERM" | "KILL") => {
      state.kills.push(signal);
      if (state.dies === signal) state.alive = "no";
    },
    sleep: (ms: number) => Effect.runPromise(time.clock.sleep(Duration.millis(ms))),
    errors: () => "",
  });
  let gone = false;
  void held.exited.then(() => (gone = true));
  return { time, state, held, gone: () => gone };
}

test("a connection to the server's runner lost while its process lives is made again: it is not taken for gone", async () => {
  const { time, state, held, gone } = supervised();
  state.links[0]!.close();
  await settle();
  assert.equal(gone(), false, "a closed socket is not an exit while the process group is alive");
  await time.adjust(60_000);
  await settle();
  assert.equal(state.links.length, 2, "connected again");
  assert.equal(gone(), false);
  assert.deepEqual(state.kills, [], "nothing is ended for a connection that came back");
  // Its runner says it exited: gone.
  state.links[1]!.exit();
  await settle();
  assert.equal(gone(), true);
  void held;
});

test("a runner that cannot be reached again is not a reason to end its process: it is gone only once its process group is", async () => {
  const { time, state, gone } = supervised();
  state.reachable = false;
  state.links[0]!.close();
  for (let i = 0; i < 30; i++) {
    await time.adjust(10_000);
    await settle();
  }
  assert.ok(state.links.length > 3, "tried again and again");
  assert.deepEqual(state.kills, [], "never ended for that: a session may be reading its answer");
  assert.equal(gone(), false, "its process lives: not gone");
  // Whether it is the process started cannot be told for a while: still not gone, still nothing signalled.
  state.alive = "unknown";
  await time.adjust(60_000);
  await settle();
  assert.equal(gone(), false);
  assert.deepEqual(state.kills, []);
  state.alive = "no";
  await time.adjust(60_000);
  await settle();
  assert.equal(gone(), true, "gone once its process group is");
});

test("ending a server signals its process group only while that is known to be the one started, and stops when it gives up", async () => {
  // Its connection lost, its group known: ended by its group.
  const lost = supervised();
  lost.state.reachable = false;
  lost.state.links[0]!.close();
  await settle();
  lost.state.dies = "TERM";
  const ending = lost.held.end();
  for (let i = 0; i < 6; i++) {
    await lost.time.adjust(5_000);
    await settle();
  }
  await ending;
  assert.deepEqual(lost.state.kills, ["TERM"]);
  assert.equal(lost.gone(), true);

  // Not known to be the one started (its start time cannot be read): nothing is signalled, and its end says it failed.
  const unknown = supervised();
  unknown.state.reachable = false;
  unknown.state.links[0]!.close();
  await settle();
  unknown.state.alive = "unknown";
  const unsure = unknown.held.end();
  unsure.catch(() => undefined);
  for (let i = 0; i < 8; i++) {
    await unknown.time.adjust(5_000);
    await settle();
  }
  await assert.rejects(unsure, /did not end/);
  assert.deepEqual(unknown.state.kills, [], "no signal to a process group that may be another's");

  // One that will not die: its end fails, and nothing goes on signalling it afterwards.
  const stuck = supervised();
  const failing = stuck.held.end();
  failing.catch(() => undefined);
  for (let i = 0; i < 8; i++) {
    await stuck.time.adjust(5_000);
    await settle();
  }
  await assert.rejects(failing, /did not end/);
  assert.equal(stuck.gone(), false);
  const signalled = stuck.state.kills.length;
  await stuck.time.adjust(10 * MIN);
  await settle();
  assert.equal(stuck.state.kills.length, signalled, "no signal after its end gave up: a session may have come to it");
});

test("a process group is the one started only where its start time is read and is the one recorded", () => {
  const at = 1_800_000_000_000;
  assert.equal(modelServers.sameStart(at + 1_000, at), "yes");
  assert.equal(modelServers.sameStart(at - 2_000, at), "yes", "ps says whole seconds, and the runner writes its record a moment after");
  assert.equal(modelServers.sameStart(null, at), "unknown", "not read: not known, never taken for the same");
  assert.equal(modelServers.sameStart(at + 30_000, at), "no", "a group of that id started later is another's");
});

test("a server whose end is not confirmed is neither running nor cold: a session opening is told so, none is started beside it", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  await servers.ensure("portato");
  const first = w.started[0]!.server;
  first.stuck = true;
  await time.adjust(WARM_MS);
  await settle();
  assert.equal(first.ends, 1, "asked to end");
  const view = servers.view("portato", "zh");
  assert.equal(view?.state, "failed", "not said cold (its process may hold its memory), nor running");
  assert.match(view?.error ?? "", /没能结束/);
  assert.equal(servers.running("portato"), undefined, "nothing is sent to one being ended");
  await assert.rejects(servers.ensure("portato"), /没能结束/, "a session opening is told, with what to do");
  assert.equal(w.started.length, 1, "no second one is started at another port beside it");
  // It went at last: cold, and the next session to open starts a new one.
  first.gone();
  await settle();
  assert.equal(servers.view("portato")?.state, "cold");
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000");
  assert.equal(w.started.length, 2);
  await servers.close();
});

test("while something a person asked for reads the server it counts as used: it is not ended under it", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  let done!: () => void;
  const reading = servers.use("portato", async (at) => {
    assert.equal(at, "http://127.0.0.1:41000");
    await new Promise<void>((resolve) => (done = resolve));
    return "read";
  });
  await settle();
  assert.equal(servers.view("portato")?.state, "using");
  assert.equal(await servers.evictIdle(), 0, "not ended for the machine's memory while it is read");
  await time.adjust(WARM_MS * 2);
  await settle();
  assert.ok(!w.started[0]!.server.ended, "nor for want of sessions");
  done();
  assert.equal(await reading, "read");
  await settle();
  // Its reader gone, it is kept warm as any nobody uses, then ended.
  assert.ok(!w.started[0]!.server.ended);
  await time.adjust(WARM_MS);
  await settle();
  assert.ok(w.started[0]!.server.ended);
  await servers.close();
});

test("one that goes under its sessions and does not start again at the first try is tried twice more, then failed", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  w.users = 1;
  await servers.ensure("portato");
  await time.adjust(10 * MIN);
  w.started[0]!.server.gone();
  await settle();
  // The first start again never answers and goes: the warm sessions still on it ask for nothing, so it is tried again.
  w.healthy = false;
  const dies = async (n: number) => {
    assert.equal(w.started.length, n);
    w.started[n - 1]!.server.gone();
    await settle();
  };
  await time.adjust(1_000);
  await settle();
  await dies(2);
  await time.adjust(5_000);
  await settle();
  await dies(3);
  await time.adjust(30_000);
  await settle();
  await dies(4);
  await time.adjust(10 * MIN);
  await settle();
  assert.equal(w.started.length, 4, "three tries, no more");
  assert.equal(servers.view("portato")?.state, "failed");
  await servers.close();
});

test("two servers found by the next station: neither is ended before the sessions are taken up, then the one their address names is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "model-servers-"));
  mkdirSync(join(dir, "run"), { recursive: true });
  // The port the sessions were started with is the one kept.
  writeFileSync(join(dir, "run", "model-servers.json"), JSON.stringify({ portato: 41_000 }));
  const older = new FakeServer();
  const newer = new FakeServer();
  const { time, w, servers } = manager({ found: [{ process: newer, port: 42_000, startedAt: 2 }, { process: older, port: 41_000, startedAt: 1 }] }, dir);
  await servers.takeUp();
  await settle();
  assert.ok(!older.ended && !newer.ended, "neither is ended while sessions are still being taken up");
  assert.equal(servers.running("portato"), "http://127.0.0.1:41000", "the one the sessions' processes look for");
  await time.adjust(60 * MIN);
  await settle();
  assert.ok(!older.ended && !newer.ended, "however long that takes");
  // A session taken up may be reading its answer from either: neither is ended while any session is on the server.
  w.users = 1;
  servers.settled();
  await time.adjust(60 * MIN);
  await settle();
  assert.ok(!newer.ended && !older.ended, "none is ended while a session uses the server");
  w.users = 0;
  servers.used();
  await settle();
  assert.ok(newer.ended, "the other is ended once no session is on the server");
  assert.ok(!older.ended, "the one held is kept warm as ever");
  await servers.close();

  // No port kept (nothing says which the sessions are on): the newest is kept.
  const a = new FakeServer();
  const b = new FakeServer();
  const none = manager({ found: [{ process: a, port: 41_000, startedAt: 1 }, { process: b, port: 42_000, startedAt: 2 }] });
  await none.servers.takeUp();
  await settle();
  assert.equal(none.servers.running("portato"), "http://127.0.0.1:42000");
  none.servers.settled();
  await settle();
  assert.ok(a.ended && !b.ended);
  await none.servers.close();
});

test("a server taken up counts as running only once it answers; one that never does is ended and said so", async () => {
  const kept = new FakeServer();
  const { time, w, servers } = manager({ healthy: false, found: [{ process: kept, port: 41_234, startedAt: 1 }] });
  await servers.takeUp();
  await settle();
  assert.equal(servers.view("portato")?.state, "starting", "taken up, not answering yet");
  assert.equal(servers.running("portato"), undefined, "a check asks nothing of it yet");
  assert.equal(servers.address("portato"), "http://127.0.0.1:41234", "the sessions taken up keep its address");
  let got: string | null = null;
  const opening = servers.ensure("portato").then((at) => (got = at));
  opening.catch(() => undefined);
  await settle();
  assert.equal(got, null, "a session opening waits for it to answer");
  w.healthy = true;
  await time.adjust(2_000);
  await opening;
  assert.equal(got, "http://127.0.0.1:41234");
  assert.equal(w.started.length, 0, "the one taken up, not another");
  await servers.close();

  // One that never answers while a session taken up is on it (its answer may be coming still) is not ended for that.
  const busy = new FakeServer();
  const slow = manager({ healthy: false, users: 1, found: [{ process: busy, port: 41_234, startedAt: 1 }] });
  await slow.servers.takeUp();
  slow.servers.settled();
  await settle();
  await slow.time.adjust(READY_MS * 2);
  await settle();
  assert.ok(!busy.ended, "never ended under a session");
  assert.equal(slow.servers.address("portato"), "http://127.0.0.1:41234");
  // Its last session gone: ended then.
  slow.w.users = 0;
  slow.servers.used();
  await slow.time.adjust(WARM_MS);
  await settle();
  assert.ok(busy.ended, "ended once nobody is on it");
  await slow.servers.close();

  const dead = new FakeServer();
  const never = manager({ healthy: false, found: [{ process: dead, port: 41_234, startedAt: 1 }] });
  await never.servers.takeUp();
  never.servers.settled();
  await settle();
  await never.time.adjust(READY_MS);
  await settle();
  assert.ok(dead.ended, "nobody on it: ended after two minutes without an answer");
  assert.equal(never.servers.view("portato")?.state, "failed");
  await never.servers.close();
});

test("the two minutes to answer count from before the runner is started: a start that hangs is given up at two minutes", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  let open!: () => void;
  w.startGate = new Promise((resolve) => (open = resolve));
  const slow = servers.ensure("portato");
  slow.catch(() => undefined);
  await time.begun(1);
  await time.adjust(READY_MS - 1);
  await settle();
  assert.equal(servers.view("portato")?.state, "starting");
  await time.adjust(1);
  await assert.rejects(slow, /120/);
  assert.equal(servers.view("portato")?.state, "failed");
  // The runner that started after all is ended, not left running unheld.
  open();
  await settle();
  assert.ok(w.started[0]!.server.ended, "what the late start made is ended");
  await servers.close();
});

test("an account on Portato: offered only where the app is, made without address or key, checked without starting its server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acc-portato-"));
  const store = Store.open(":memory:", null);
  const viewer = { sub: "sub-owner", email: "a@b.c", name: "A", role: "owner" as const, workspace: "ws", device: "d" };
  // The server as the station's manager says it: not installed, then installed and cold, then running at an address.
  const state = { missing: "这台机器没装 Portato" as string | null, running: undefined as string | undefined, asked: 0, starts: 0, broken: false, models: ["qwen-local", "qwen-small"] };
  // What stands in for the server once it runs: every request to it is counted.
  const requests: string[] = [];
  const http = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (state.broken) {
      res.statusCode = 500;
      res.end("{}");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: state.models.map((id) => ({ id })) }));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  const address = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const accounts = new Accounts({
    data: dir,
    store,
    config: new ConfigFile(dir),
    machine: null,
    checkOnStart: false,
    modelServers: {
      offered: () => state.missing === null,
      missing: async () => state.missing,
      running: () => {
        state.asked++;
        return state.running;
      },
      view: () => ({ state: state.running === undefined ? "cold" : "warm" }),
      // (a person's act starts it: here it is up at once, until a test says it ended)
      use: async <A>(_id: string, work: (at: string) => Promise<A>) => {
        state.starts++;
        return work((state.running = address));
      },
    },
  });
  try {
    assert.ok(!accounts.apiProviders().some((p) => p.id === "portato"), "no tile where the app is not installed");
    await assert.rejects(accounts.newKeyedProfile({ access: { kind: "api-provider", provider: "portato" } }, viewer, "zh"), /没装 Portato/);
    state.missing = null;
    assert.ok(accounts.apiProviders().some((p) => p.id === "portato" && p.group === "local"));
    // Its list of models cannot be read (the server answers an error): said as that, not as having none.
    state.broken = true;
    await assert.rejects(accounts.newKeyedProfile({ access: { kind: "api-provider", provider: "portato" } }, viewer, "zh"), /没能读到/);
    state.broken = false;
    // Portato has no model yet: no account is made, and the person is told what to do.
    state.models = [];
    await assert.rejects(accounts.newKeyedProfile({ access: { kind: "api-provider", provider: "portato" } }, viewer, "zh"), /下载/);
    assert.equal(accounts.profiles().filter((p) => (p.access as { provider?: string }).provider === "portato").length, 0);
    state.models = ["qwen-local", "qwen-small"];
    state.running = undefined;
    state.starts = 0;
    requests.length = 0;
    // Adding it is the person's act: the server is started once to read what it has, and that is kept on the account.
    // An address or key sent with it is not kept: where it listens is the station's.
    const id = await accounts.newKeyedProfile({ access: { kind: "api-provider", provider: "portato", endpoint: "http://10.0.0.1:1", key: "sk-x" } }, viewer, "zh");
    assert.equal(state.starts, 1, "started once to list its models");
    const profile = accounts.profiles().find((p) => p.id === id)!;
    assert.deepEqual(profile.runtimes, ["claude", "mar"]);
    assert.deepEqual(profile.access, { kind: "api-provider", provider: "portato" });
    assert.deepEqual(profile.models, ["qwen-local", "qwen-small"], "its models are the account's");
    assert.equal(profile.model, "qwen-local", "a chat that names no model runs its first");
    // That model reaches Claude Code: its --model (the profile's own, claude.ts) and its small model.
    assert.equal(profileModel(profile), "qwen-local");
    const env = profileEnv(servedAt(profile, address), "claude");
    assert.deepEqual([env.ANTHROPIC_DEFAULT_HAIKU_MODEL, env.ANTHROPIC_SMALL_FAST_MODEL], ["qwen-local", "qwen-local"]);
    await settle();
    // The server ended since (nobody used it). The station's own checks ask nothing of it and start nothing.
    state.running = undefined;
    state.starts = 0;
    requests.length = 0;
    const cold = await accounts.check(id, "zh");
    assert.equal(cold.state, "ok");
    assert.match(cold.detail, /用到时自动启动/);
    assert.deepEqual(requests, [], "nothing was asked of a server that is not running");
    assert.equal(state.starts, 0, "a check of the station's own never starts it");
    assert.deepEqual(cold.models, ["qwen-local", "qwen-small"], "the models it listed are kept");
    assert.deepEqual(accounts.profilesView(viewer).find((p) => p.id === id)!.serving, { state: "cold" });
    // The person presses 检查: that starts it and reads its models again.
    state.models = ["qwen-local", "qwen-small", "qwen-new"];
    // Asked without saying a person did (a core's own check of an account it has not seen checked): nothing started.
    await accounts.askedCheck(id, "zh");
    assert.equal(state.starts, 0, "a check nobody pressed starts nothing");
    const pressed = await accounts.askedCheck(id, "zh", true);
    assert.equal(state.starts, 1, "a person's check starts it");
    assert.deepEqual(pressed.models, ["qwen-local", "qwen-new", "qwen-small"]);
    assert.deepEqual(accounts.profilesView(viewer).find((p) => p.id === id)!.serving, { state: "warm" });
  } finally {
    await accounts.close();
    store.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

// ── a server a person runs themselves (Ollama, LM Studio): used as it is ─────────────────────────────────────────────

test("a server a person runs is used as it is: the station never starts, ends, evicts or restarts it", async () => {
  const { time, w, servers } = manager({ external: 11_434 });
  servers.settled();
  // (a session opening counts as on it, as the hub says it)
  w.users = 1;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:11434", "the one running is the one used");
  assert.equal(w.started.length, 0, "none of the station's own is started beside it");
  assert.equal(servers.view("portato")?.state, "using", "the same states as one the station runs");
  assert.equal(servers.running("portato"), "http://127.0.0.1:11434");
  // The machine short of memory, with and without sessions on it: nothing of it is ended.
  assert.equal(await servers.evictIdle(), 0);
  w.users = 0;
  servers.used();
  assert.equal(await servers.evictIdle(), 0, "not the station's to end, used or not");
  await time.adjust(WARM_MS * 3);
  await settle();
  assert.equal(servers.view("portato")?.state, "cold", "with nobody on it, it is simply not the station's concern");
  assert.equal(w.started.length, 0);
  assert.deepEqual(w.moved, []);
  // It goes while a session is on it (the person quit it): not started again for them by the station, as one of its
  // own would be.
  w.users = 1;
  await servers.ensure("portato");
  w.external = null;
  await time.adjust(10 * MIN);
  await settle();
  assert.equal(w.started.length, 0, "never restarted: it was not the station's");
  // The next session to open finds it gone and starts the station's own; the sessions that were on the other are told.
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000");
  assert.equal(w.started.length, 1);
  assert.deepEqual(w.moved, ["portato"]);
  await servers.close();
  assert.ok(!w.started[0]!.server.ended);
});

test("the station's own server is ended as ever though a person opened theirs meanwhile; theirs is never touched", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  w.users = 1;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000");
  // The person opens theirs: the sessions open and opening go on on the station's own.
  w.external = 11_434;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000");
  w.users = 0;
  servers.used();
  await time.adjust(WARM_MS);
  await settle();
  assert.ok(w.started[0]!.server.ended, "the station's own ends five minutes after its last session");
  // From then on the person's is used.
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:11434");
  assert.equal(w.started.length, 1);
  await servers.close();
});

test("one the station never starts (LM Studio) that is not running tells the chat what to open, and is used once it runs", async () => {
  const { w, servers } = manager({ startable: false });
  servers.settled();
  await assert.rejects(servers.ensure("portato"), /LM Studio/);
  assert.equal(w.started.length, 0, "never started by the station");
  const view = servers.view("portato", "zh");
  assert.equal(view?.state, "failed");
  assert.match(view?.error ?? "", /本地服务/);
  w.external = 1234;
  w.users = 1;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:1234");
  assert.equal(servers.view("portato")?.state, "using");
  assert.equal(await servers.evictIdle(), 0);
  await servers.close();
});

test("Ollama's recipe: the one at 11434 is used where it is Ollama; else `ollama serve` at the station's own port with a 64k context", async () => {
  const answers: Record<string, { ok: boolean; text: string }> = {};
  const probe = async (url: string) => answers[url] ?? null;
  const r = ollama({ probe, exists: async (path) => path === "/opt/homebrew/bin/ollama", dirs: ["/usr/bin", "/opt/homebrew/bin"] });
  assert.equal(r.id, "ollama-local");
  assert.equal(await r.missing(), null);
  assert.deepEqual(r.command!(41_000), { program: "/opt/homebrew/bin/ollama", args: ["serve"], env: { OLLAMA_HOST: "127.0.0.1:41000", OLLAMA_CONTEXT_LENGTH: "65536" } });
  assert.equal(r.health, "/");
  assert.equal(await r.external!(), null, "nothing at 11434");
  // Something else answers there: not taken for Ollama.
  answers["http://127.0.0.1:11434/"] = { ok: true, text: "hello" };
  assert.equal(await r.external!(), null);
  answers["http://127.0.0.1:11434/"] = { ok: true, text: "Ollama is running" };
  assert.equal(await r.external!(), null, "its greeting alone is not enough");
  answers["http://127.0.0.1:11434/api/version"] = { ok: true, text: '{"version":"0.40.17"}' };
  assert.equal(await r.external!(), 11_434);
  // Not installed, none running: not offered. Running though no binary is found: usable.
  const none = ollama({ probe: async () => null, exists: async () => false, dirs: [] });
  assert.equal((await none.missing())?.key, "station.modelServer.notInstalled");
  assert.equal(await ollama({ probe, exists: async () => false, dirs: [] }).missing(), null);
});

test("llama.cpp's recipe: `llama-server` as a router over its own cache, tools on, asleep after five minutes idle", async () => {
  const r = llamaCpp({ exists: async (path) => path === "/usr/local/bin/llama-server", dirs: ["/opt/homebrew/bin", "/usr/local/bin"] });
  assert.equal(r.id, "llama-cpp");
  assert.equal(await r.missing(), null);
  assert.deepEqual(r.command!(41_000), { program: "/usr/local/bin/llama-server", args: ["--host", "127.0.0.1", "--port", "41000", "--jinja", "--sleep-idle-seconds", "300"], env: {} });
  assert.equal(r.external, undefined, "only one the station starts");
  assert.equal((await llamaCpp({ exists: async () => false, dirs: ["/opt/homebrew/bin"] }).missing())?.key, "station.modelServer.notInstalled");
});

test("LM Studio's recipe: its own port, checked to be LM Studio; never started by the station", async () => {
  const files: Record<string, string> = { "/home/u/.cache/lm-studio/.internal/http-server-config.json": JSON.stringify({ port: 4321 }) };
  const answers: Record<string, { ok: boolean; text: string }> = {};
  const r = lmStudio({ home: "/home/u", read: async (path) => files[path] ?? null, probe: async (url) => answers[url] ?? null });
  assert.equal(r.id, "lmstudio");
  assert.equal(r.command, undefined, "the station has no command for it");
  assert.equal(r.closed?.key, "station.modelServer.lmstudioClosed");
  assert.equal(await r.missing(), null, "installed: it keeps its settings there");
  assert.equal(await r.external!(), null, "its server is not on");
  answers["http://127.0.0.1:4321/lmstudio-greeting"] = { ok: true, text: '{"hello":true}' };
  assert.equal(await r.external!(), null, "another program at its port is not it");
  answers["http://127.0.0.1:4321/lmstudio-greeting"] = { ok: true, text: '{"lmstudio":true}' };
  assert.equal(await r.external!(), 4321, "at the port its own settings name");
  assert.equal((await lmStudio({ home: "/home/v", read: async () => null, probe: async () => null }).missing())?.key, "station.modelServer.notInstalled");
});

test("the local sources: served, Claude Code alone, LM Studio without tool search; the Ollama of an address by hand is as it was", () => {
  for (const id of ["ollama-local", "llama-cpp", "lmstudio"]) {
    const source = find(id)!;
    assert.ok(source.served && !source.endpointRequired && source.keyOptional, id);
    const profile = { id, runtime: "claude" as const, home: "/h", model: "m", access: { kind: "api-provider" as const, provider: id } };
    assert.equal(servedBy(profile), id);
    assert.deepEqual(profileRuntimes(profile), ["claude", "mar"]);
    const env = profileEnv(servedAt(profile, "http://127.0.0.1:41000"), "claude");
    assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:41000");
    assert.equal(env.ENABLE_TOOL_SEARCH, id === "lmstudio" ? "false" : undefined, `${id}: LM Studio's /v1/messages refuses tool_reference blocks`);
    assert.match(shareRefusal({ access: { kind: "api-provider", provider: id } }) ?? "", /this station's sessions alone/);
  }
  const byHand = find("ollama")!;
  assert.ok(!byHand.served && byHand.endpointRequired, "the Ollama of an address typed in is not served");
  assert.deepEqual(endpoints(byHand, "http://127.0.0.1:11434/v1", undefined), { chat: "http://127.0.0.1:11434/v1" });
});

// ── review of the local clients ──────────────────────────────────────────────────────────────────────────────────────

test("the port of a server the station started is kept by its runner's id: one whose arguments name none is found again", async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-ports-"));
  assert.deepEqual(await modelServers.runnerPorts(data), {}, "none kept yet");
  await modelServers.keepRunnerPort(data, "model-ollama-local-1a2b3c4d", 41_000);
  await modelServers.keepRunnerPort(data, "model-portato-5e6f7a8b", 41_001);
  const kept = await modelServers.runnerPorts(data);
  // Ollama's port is in its environment alone (`OLLAMA_HOST`): its arguments say nothing of it.
  assert.equal(modelServers.portOf({ id: "model-ollama-local-1a2b3c4d", args: ["serve"] }, kept), 41_000);
  assert.equal(modelServers.portOf({ id: "model-portato-5e6f7a8b", args: ["cli.js", "serve", "--port", "8765"] }, kept), 41_001, "what was kept, before its arguments");
  // One started by a station from before this (nothing kept of it): by its arguments, as before.
  assert.equal(modelServers.portOf({ id: "model-portato-0000aaaa", args: ["cli.js", "serve", "--port", "8765"] }, kept), 8765);
  assert.equal(modelServers.portOf({ id: "model-ollama-local-0000aaaa", args: ["serve"] }, kept), null, "no port known: not taken up");
  // Only the runners alive are kept on.
  await modelServers.keepRunnerPort(data, "model-portato-9c9c9c9c", 41_002, ["model-portato-9c9c9c9c", "model-portato-5e6f7a8b"]);
  assert.deepEqual(Object.keys(await modelServers.runnerPorts(data)).sort(), ["model-portato-5e6f7a8b", "model-portato-9c9c9c9c"]);
});

test("a server started again by itself at another port tells the sessions on the old one", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  w.users = 1;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000");
  await time.adjust(10 * MIN);
  // It goes, and something else takes its port before it is started again.
  w.taken.add(41_000);
  w.started[0]!.server.gone();
  await settle();
  await time.adjust(1_000);
  await settle();
  assert.equal(w.started.length, 2);
  assert.equal(w.started[1]!.port, 41_001);
  assert.deepEqual(w.moved, ["portato"], "the sessions' processes look for it where it no longer is: started again");
  await servers.close();
});

test("the station's own server crashes after a person opened theirs: started again it is theirs, and the sessions on the old port are told", async () => {
  const { time, w, servers } = manager();
  servers.settled();
  w.users = 1;
  assert.equal(await servers.ensure("portato"), "http://127.0.0.1:41000", "the station's own, at its own port");
  // The person opens their own (it answers at its usual port); the sessions go on on the station's.
  w.external = 11_434;
  await time.adjust(10 * MIN);
  // The station's own goes under them. Started again by itself, the one found is the person's.
  w.started[0]!.server.gone();
  await settle();
  await time.adjust(1_000);
  await settle();
  assert.equal(w.started.length, 1, "none of the station's own is started beside the person's");
  assert.equal(servers.address("portato"), "http://127.0.0.1:11434");
  assert.deepEqual(w.moved, ["portato"], "the sessions' processes still look at the old port: told, so they are started again");
  await servers.close();
});

test("a probe of a server a person runs follows no redirect: what answers elsewhere is not it", async () => {
  const real = createServer((_req, res) => res.end("Ollama is running"));
  await new Promise<void>((resolve) => real.listen(0, "127.0.0.1", () => resolve()));
  const to = `http://127.0.0.1:${(real.address() as AddressInfo).port}/`;
  const redirecting = createServer((_req, res) => {
    res.statusCode = 302;
    res.setHeader("location", to);
    res.end();
  });
  await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", () => resolve()));
  try {
    assert.deepEqual(await modelServers.probeAt(to), { ok: true, text: "Ollama is running" });
    const sent = await modelServers.probeAt(`http://127.0.0.1:${(redirecting.address() as AddressInfo).port}/`);
    assert.equal(sent?.ok, false, "a redirect is not an answer");
    assert.ok(!sent?.text.includes("Ollama is running"), "and what it points to is not read");
  } finally {
    await new Promise<void>((resolve) => real.close(() => resolve()));
    await new Promise<void>((resolve) => redirecting.close(() => resolve()));
  }
});

test("a server taken up that does not answer is not ended before the sessions of before are taken up", async () => {
  const kept = new FakeServer();
  const { time, servers } = manager({ healthy: false, found: [{ process: kept, port: 41_234, startedAt: 1 }] });
  await servers.takeUp();
  await settle();
  // Taking the sessions up takes longer than its two minutes: who is on it is not known yet.
  await time.adjust(READY_MS * 2);
  await settle();
  assert.ok(!kept.ended, "not ended while its sessions are still being taken up");
  assert.equal(servers.address("portato"), "http://127.0.0.1:41234");
  // Taken up, nobody on it: ended as any nobody uses.
  servers.settled();
  await time.adjust(WARM_MS);
  await settle();
  assert.ok(kept.ended);
  await servers.close();
});

test("a server with no model says how to get one, each in its own way", () => {
  const words = (id: string) => tr("zh", modelServers.noModelsKey(id), { name: "X" });
  assert.match(words("ollama-local"), /ollama pull/);
  assert.match(words("llama-cpp"), /llama-server -hf/);
  assert.match(words("lmstudio"), /下载/);
  assert.match(words("portato"), /下载/);
  assert.match(words("splash"), /splash serve --model/);
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as const) {
    for (const id of ["ollama-local", "llama-cpp", "lmstudio", "splash"]) assert.notEqual(tr(lang, modelServers.noModelsKey(id), { name: "X" }), modelServers.noModelsKey(id), `${lang} ${id}`);
  }
});

test("Splash's recipe: Apple silicon Mac only, discovers running server via /ready + /status, else serves an installed model offline with idle release", async () => {
  const linux = modelServers.splash({ dirs: ["/bin"], exists: async () => true, readdir: async () => [], read: async () => null, probe: async () => null }, "/Applications/Splash.app", { os: "linux", arch: "arm64" });
  assert.equal((await linux.missing())?.key, "station.modelServer.macOnly");

  const home = "/home/u";
  const files = new Set<string>(["/opt/homebrew/bin/splash", `${home}/Library/Application Support/Splash/models/AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-Q4_K_M/model.json`, `${home}/Library/Application Support/Splash/models/mlx-community/Qwen3.8-27B-4bit/model.json`]);
  const dirs: Record<string, string[]> = {
    [`${home}/Library/Application Support/Splash/models`]: [".selections", "AtomicChat", "mlx-community"],
    [`${home}/Library/Application Support/Splash/models/AtomicChat`]: ["Qwen4-35B-A3B-Uncensored-GGUF:AD-Q4_K_M"],
    [`${home}/Library/Application Support/Splash/models/mlx-community`]: ["Qwen3.8-27B-4bit"],
    [`${home}/Library/Application Support/Splash/runtime`]: ["serve-8123.json"],
  };
  const texts: Record<string, string> = {
    [`${home}/Library/Application Support/Splash/runtime/serve-8123.json`]: JSON.stringify({ pid: 1234, phase: "ready" }),
  };
  const answers: Record<string, { ok: boolean; text: string }> = {};
  const r = modelServers.splash(
    {
      home,
      dirs: ["/opt/homebrew/bin"],
      env: {},
      exists: async (p) => files.has(p),
      readdir: async (p) => dirs[p] ?? [],
      read: async (p) => texts[p] ?? null,
      probe: async (url) => answers[url] ?? null,
    },
    "/Applications/Splash.app",
    { os: "macos", arch: "arm64" },
  );
  assert.equal(r.id, "splash");
  assert.equal(r.health, "/ready");
  assert.equal(await r.missing(), null);
  assert.equal(await r.external!(), null, "nothing running yet");

  // Fake server at 8123 is rejected.
  answers["http://127.0.0.1:8123/ready"] = { ok: true, text: "ok" };
  answers["http://127.0.0.1:8123/status"] = { ok: true, text: '{"hello":true}' };
  assert.equal(await r.external!(), null, "non-Splash /status is ignored");

  // Real Splash status at serve-8123.json port is discovered.
  answers["http://127.0.0.1:8123/status"] = { ok: true, text: JSON.stringify({ schema_version: 8, transport: { ready: true }, capabilities: { max_context_tokens: 131072 } }) };
  assert.equal(await r.external!(), 8123);

  // Command uses preferred model when installed, else first sorted model; offline + 5m idle release.
  const first = await r.command!(41_500);
  assert.equal(first?.program, "/opt/homebrew/bin/splash");
  assert.deepEqual(first?.args, ["serve", "--model", "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-Q4_K_M", "--host", "127.0.0.1", "--port", "41500", "--offline", "--idle-release", "5m", "--no-webui"]);
  const picked = await r.command!(41_500, "mlx-community/Qwen3.8-27B-4bit");
  assert.equal(picked?.args[2], "mlx-community/Qwen3.8-27B-4bit");

  // With no installed models, command returns null and closed explains how to download one.
  const empty = modelServers.splash({ home, dirs: ["/opt/homebrew/bin"], env: {}, exists: async (p) => p === "/opt/homebrew/bin/splash", readdir: async () => [], read: async () => null, probe: async () => null }, "/Applications/Splash.app", { os: "macos", arch: "arm64" });
  assert.equal(await empty.command!(41_500), null);
  assert.equal(empty.closed?.key, "station.modelServer.noModels.splash");

  // Splash provider exposes Claude Code, Codex, DeepSeek Harness, and Pi.
  const source = find("splash")!;
  assert.ok(source.served && !source.endpointRequired && source.keyOptional);
  const profile = { id: "splash", runtime: "claude" as const, home: "/h", model: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-Q4_K_M", access: { kind: "api-provider" as const, provider: "splash" } };
  assert.equal(servedBy(profile), "splash");
  assert.deepEqual(profileRuntimes(profile), ["claude", "codex", "dsh", "pi", "mar"]);
  const claudeEnv = profileEnv(servedAt(profile, "http://127.0.0.1:41500"), "claude");
  assert.equal(claudeEnv.ANTHROPIC_BASE_URL, "http://127.0.0.1:41500");
  assert.equal(claudeEnv.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
  assert.deepEqual(endpoints(source, "http://127.0.0.1:41500", undefined), { chat: "http://127.0.0.1:41500/v1", responses: "http://127.0.0.1:41500/v1", anthropic: "http://127.0.0.1:41500" });
  assert.match(shareRefusal({ access: { kind: "api-provider", provider: "splash" } }) ?? "", /this station's sessions alone/);
});

test("a runner's port is written down before the runner is started, and none is started where that fails", async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-ports-"));
  const r = recipe({ startable: true, missing: null, external: null } as World);
  const order: string[] = [];
  const spawned: string[] = [];
  const spawn = async (id: string) => {
    // What a station started after a crash would read, were this one to die right here.
    order.push(`spawn:${JSON.stringify(await modelServers.runnerPorts(data))}`);
    spawned.push(id);
    throw new Error("stop here: no real runner in a test");
  };
  await assert.rejects(modelServers.startServer(data, r, 41_000, spawn), /stop here/);
  assert.equal(spawned.length, 1);
  assert.deepEqual(order, [`spawn:${JSON.stringify({ [spawned[0]!]: 41_000 })}`], "its port was kept before it was started");
  // Where the record cannot be written, nothing is started.
  const broken = mkdtempSync(join(tmpdir(), "runner-ports-"));
  writeFileSync(join(broken, "run"), "not a directory");
  await assert.rejects(modelServers.startServer(broken, r, 41_000, spawn));
  assert.equal(spawned.length, 1, "no runner started without its port kept");
  // A record written for a runner that never came to be (the station died between the two) is let go of as it starts.
  await modelServers.keepRunnerPort(data, "model-portato-dead0000", 41_009);
  assert.deepEqual(Object.keys(await modelServers.prunedRunnerPorts(data, ["model-portato-live0000"])), []);
  assert.deepEqual(await modelServers.runnerPorts(data), {});
});

test("a station started again knows the address the sessions were last given, a person's too, and tells them when it changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "model-servers-"));
  // The sessions are on a person's own (11434) when the station is started again.
  const before = manager({ external: 11_434 }, dir);
  before.servers.settled();
  before.w.users = 1;
  assert.equal(await before.servers.ensure("portato"), "http://127.0.0.1:11434");
  await before.servers.close();
  // The next station: the person has quit theirs meanwhile; a session taken up is still on its address.
  const after = manager({ users: 1 }, dir);
  await after.servers.takeUp();
  after.servers.settled();
  assert.equal(await after.servers.ensure("portato"), "http://127.0.0.1:41000", "the station's own now");
  assert.deepEqual(after.w.moved, ["portato"], "the session taken up was given 11434: told");
  await after.servers.close();
});

test("with no address on record, sessions taken up on a server count as on another address; a session opening alone does not", async () => {
  // Sessions taken up are on the server, and nothing says at which address (a station from before kept none).
  const taken = manager({ users: 1 });
  await taken.servers.takeUp();
  taken.servers.settled();
  await taken.servers.ensure("portato");
  assert.deepEqual(taken.w.moved, ["portato"], "they cannot be known to be on this address: started again on it");
  await taken.servers.close();
  // Nobody was taken up on it: the first session to open is simply given its address.
  const fresh = manager();
  await fresh.servers.takeUp();
  fresh.servers.settled();
  fresh.w.users = 1;
  await fresh.servers.ensure("portato");
  assert.deepEqual(fresh.w.moved, []);
  await fresh.servers.close();
});

// ── with the hub: who uses a server is its sessions whose process is up ───────────────────────────────────────────────

/// A rig whose Claude sessions run on a Portato profile, its model servers the fakes above.
function served(o: { found?: World["found"] } = {}) {
  const time = testClock();
  const r = new Rig({ clock: time.clock, maxWarmClaude: 4, warmMinutes: 30 });
  r.raw.profiles[0] = { id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "api-provider", provider: "portato" } };
  r.config = hubConfig(r.raw, r.dir);
  const m = manager({ found: o.found ?? [] }, r.dir, (id) => r.hub.modelServerUsers(id));
  // How many sessions have asked for the server as they open, and a wait for the nth (what a test holding the start
  // open waits for: the actors are busy until it lets go, so there is nothing to settle).
  let asked = 0;
  let heard: (() => void)[] = [];
  const ensure = m.servers.ensure.bind(m.servers);
  m.servers.ensure = (id) => {
    asked++;
    for (const wake of heard.splice(0)) wake();
    return ensure(id);
  };
  const askedBy = async (n: number) => {
    while (asked < n) await new Promise<void>((resolve) => heard.push(resolve));
  };
  r.hub.setModelServers(m.servers);
  return { time, r, w: m.w, servers: m.servers, serverTime: m.time, askedBy };
}

test("two chats opening on a Portato profile at once start it once, each process given its address", async () => {
  const { r, w, servers, askedBy } = served();
  servers.settled();
  let open!: () => void;
  w.startGate = new Promise((resolve) => (open = resolve));
  await r.accept(message({ threadTs: "1.1", ts: "1.1" }));
  await r.accept(message({ threadTs: "2.2", ts: "2.2" }));
  await askedBy(2);
  assert.ok(w.started.length <= 1, "one start for both");
  assert.equal(r.claude.sessions.length, 0, "neither process is started before the server answers");
  assert.equal(r.hub.modelServerUsers("portato"), 2, "both count as on it while they open");
  open();
  await settle();
  assert.equal(w.started.length, 1, "one start for both");
  assert.equal(r.claude.sessions.length, 2);
  for (const s of r.claude.sessions) assert.equal((s.options.profile.access as { endpoint?: string }).endpoint, "http://127.0.0.1:41000");
  assert.equal(servers.view("portato")?.state, "using");
  await r.close();
  await servers.close();
});

test("a chat whose server cannot start is told why, and its next message tries again", async () => {
  const { r, w, servers } = served();
  servers.settled();
  w.missing = { key: "station.modelServer.notInstalled", args: { name: "Portato" } };
  const m = message();
  await r.accept(m);
  await settle();
  assert.equal(r.claude.sessions.length, 0);
  assert.ok(r.chat.posts.some(([, text]) => /Portato/.test(text)), `the chat is told why: ${JSON.stringify(r.chat.posts.map(([, t]) => t))}`);
  assert.equal(r.hub.modelServerUsers("portato"), 0, "a session that did not open is not on it");
  w.missing = null;
  await r.accept(message({ threadTs: m.threadTs, ts: "9.9", text: "again" }));
  await settle();
  assert.equal(w.started.length, 1);
  assert.equal(r.claude.sessions.length, 1);
  await r.close();
  await servers.close();
});

/// A session whose turn ended: its process idle (warm).
async function idle(r: Rig, ts: string) {
  const m = message({ threadTs: ts, ts });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "all_done", done: "answered" });
  r.claude.last().complete();
  await settle();
  return key;
}

test("a warm session's process keeps its server; the server ends five minutes after that process is let go", async () => {
  const { time, r, w, servers, serverTime } = served();
  servers.settled();
  const key = await idle(r, "1.1");
  const server = w.started[0]!.server;
  assert.equal(r.hub.processState(key), "warm");
  assert.equal(r.hub.modelServerUsers("portato"), 1, "a warm process is on it: it may ask its model with no turn of the station's");
  await serverTime.adjust(20 * MIN);
  await settle();
  assert.ok(!server.ended, "kept for the warm process, however long");
  // Its process let go (idle past warmMs): nobody on it, five minutes more.
  await time.adjust(30 * MIN);
  await r.quiet();
  assert.ok(r.claude.sessions[0]!.disposed);
  assert.equal(r.hub.modelServerUsers("portato"), 0);
  assert.equal(servers.view("portato")?.state, "warm");
  await serverTime.adjust(WARM_MS - 1);
  await settle();
  assert.ok(!server.ended);
  await serverTime.adjust(1);
  await settle();
  assert.ok(server.ended);
  await r.close();
  await servers.close();
});

test("a process with work in its background is not let go, so its server is not ended, under the machine's pressure too", async () => {
  const { time, r, w, servers, serverTime } = served();
  servers.settled();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const session = r.claude.last();
  const task: BackgroundTask = { id: "t1", kind: "command", description: "build", startedAt: 0 };
  session.tasks = [task];
  await r.call(key, "chat_state", { kind: "waiting", for: "the build", seconds: 3600 });
  session.complete();
  await settle();
  await time.adjust(35 * MIN);
  await serverTime.adjust(35 * MIN);
  await settle();
  assert.ok(!session.disposed, "its process holds background work");
  assert.equal(await r.hub.evictAllIdle().then(() => w.started[0]!.server.ended), false, "the server its background work may ask is never ended");
  await r.quiet();
  assert.ok(!session.disposed);
  assert.equal(r.hub.modelServerUsers("portato"), 1);
  await r.close();
  await servers.close();
});

test("under the machine's pressure an idle session's process is let go and its server ended once it has gone; a running turn keeps both", async () => {
  const { r, w, servers } = served();
  servers.settled();
  await idle(r, "1.1");
  const server = w.started[0]!.server;
  assert.equal(await r.hub.evictAllIdle(), 2, "the idle process and the server nobody is left on");
  assert.ok(r.claude.sessions[0]!.disposed);
  assert.ok(server.ended, "ended now, not five minutes on");

  // A turn running on it: neither its process nor the server is ended.
  await r.accept(message({ threadTs: "2.2", ts: "2.2" }));
  await settle();
  const running = r.claude.last();
  assert.equal(w.started.length, 2);
  await r.hub.evictAllIdle();
  await r.quiet();
  assert.ok(!running.disposed && !w.started[1]!.server.ended, "its turn goes on");
  await r.close();
  await servers.close();
});

test("a station taking over takes the server up with the sessions on it, and counts them as its users again", async () => {
  const before = served();
  before.servers.settled();
  const key = await idle(before.r, "1.1");
  const server = before.w.started[0]!.server;
  const r = before.r;
  await r.hub.handOver();
  await r.hub.shutdown();
  await before.servers.close();
  assert.ok(server.detached && !server.ended, "let go of, not ended");

  // The next station: its own manager finds the runner alive, then the hub takes its sessions up.
  const claude = new FakeDriver("claude");
  r.hub = r.newHub({ chats: (id) => (id === "cl" ? r.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  const next = manager({ found: [{ process: server, port: 41_000, startedAt: 1 }] }, r.dir, (id) => r.hub.modelServerUsers(id));
  r.hub.setModelServers(next.servers);
  await next.servers.takeUp();
  await r.hub.takeUp();
  next.servers.settled();
  r.hub.recover();
  await settle();
  assert.equal(next.w.started.length, 0, "taken up, not started again");
  assert.equal(r.hub.processState(key), "warm");
  assert.equal(r.hub.modelServerUsers("portato"), 1, "the session taken up is on it");
  assert.equal(next.servers.view("portato")?.state, "using");
  assert.equal((claude.sessions[0]!.options.profile.access as { endpoint?: string }).endpoint, "http://127.0.0.1:41000", "its process is on the address it was started with");
  await next.time.adjust(WARM_MS * 3);
  await settle();
  assert.ok(!server.ended, "kept for the session taken up");
  await r.close();
  await next.servers.close();
});
