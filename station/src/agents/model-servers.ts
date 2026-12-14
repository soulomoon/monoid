// Model servers this station starts and ends itself (providers.ts `served`: Portato's `mlx serve`), one process for all
// the sessions on it. Nothing of one runs while no session has a process on it: it is started as the first opens (every
// session opening meanwhile waits for that one start), kept while any session's process is up, kept warm WARM_MS after
// the last went, then ended. It runs under a runner (runner.ts), so a station taking over, or one started after a
// crash, takes it up with its sessions. Who uses it is never counted here: the hub says it from its sessions' processes
// (`users`), so a session that crashed or was taken up cannot leave a count behind.
import { randomBytes } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Clock } from "effect";
import { profileFetch, startEnv } from "../ops/agent-env.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { Said, stationLang, tr, type Lang } from "../ops/i18n.ts";
import { code, type NoticeArg } from "../ops/notice-code.ts";
import { log } from "../ops/log.ts";
import { groupAlive, signalGroup } from "../ops/group.ts";
import { machineProxy } from "./profiles.ts";
import { platform } from "../platform/index.ts";
import { RunnerConnection, leave, listeningSoon, liveRunners, startRunner, type RunnerInfo } from "./runner.ts";

/// As its profile's row says it: nothing of it running; being started; a session's process on it; none, kept a while;
/// its last start failed.
export type ServerState = "cold" | "starting" | "using" | "warm" | "failed";
export type ServerView = { state: ServerState; error?: string };

/// How long one goes on with no session's process on it before it ends.
export const WARM_MS = 5 * 60_000;
/// How long one has to answer its health check after it is started.
export const READY_MS = 120_000;
/// How long after the machine ran short of memory one whose last session goes is ended at once, not kept warm (the
/// sessions let go then end a moment after they are asked to).
const PRESSED_MS = 60_000;
/// How long one must have run for its going by itself to be counted anew (`RESTART_WAITS_MS`).
const RESTART_AFTER_MS = 60_000;
/// The waits before one that went under its sessions is started again, one for each try in a row.
const RESTART_WAITS_MS = [1_000, 5_000, 30_000];
/// How long what was found of whether one can run here is believed before it is looked at again (`offered`).
const OFFERED_MS = 30_000;
/// How long after a server could not be ended its end is tried again.
const END_AGAIN_MS = 30_000;
/// Between two tries to reach a runner again whose connection closed while its process lives (the last, from then on).
const RECONNECT_MS = [200, 1_000, 5_000, 15_000];
/// Between two looks at whether one being started answers yet.
const READY_STEPS_MS = [100, 200, 400, 800, 1_000];

/// What one says for people: a key of the station's words and what fills it.
type Words = { key: string; args: Record<string, unknown> };
const said = (w: Words, lang: Lang = stationLang()) => tr(lang, w.key, w.args);
/// `w` as a code (ops/notice-code.ts), what a `Said` of it is made of.
const coded = (w: Words) => code(w.key, w.args as Record<string, NoticeArg>);

export type ServerCommand = { program: string; args: string[]; env: Record<string, string> };

/// A server the station knows how to start: nothing of it is anyone's to configure.
export type Recipe = {
  id: string;
  name: string;
  /// Why it cannot run on this machine (not installed, not this kind of machine), null when it can.
  missing(): Promise<Words | null>;
  /// How the station starts one of its own; none (or null) when it cannot start one (LM Studio: its server is its
  /// app's; Splash: no model installed yet).
  command?(port: number, model?: string): ServerCommand | null | Promise<ServerCommand | null>;
  /// Where it says it is up (default `/health`).
  health?: string;
  /// One a person runs themselves on this machine, where it runs now: the port it answers at, checked to be this
  /// server and not another program there. Such a one is used as it is: the station never starts, ends, restarts or
  /// changes anything of it.
  external?(): Promise<number | null>;
  /// What a chat is told where none runs and the station starts none: what to open.
  closed?: Words;
};

/// What a recipe looks at of this machine (a test's own).
export type Machine = {
  /// A GET of an address on this machine: whether it answered well and what it said; null where nothing answers.
  probe?: (url: string) => Promise<{ ok: boolean; text: string } | null>;
  exists?: (path: string) => Promise<boolean>;
  read?: (path: string) => Promise<string | null>;
  readdir?: (path: string) => Promise<string[]>;
  home?: string;
  env?: Record<string, string | undefined>;
  /// Where a program is looked for: PATH's directories and Homebrew's fixed places.
  dirs?: string[];
};

const machineOf = (m: Machine) => ({
  probe: m.probe ?? probeAt,
  exists: m.exists ?? ((path: string) => access(path).then(() => true, () => false)),
  read: m.read ?? ((path: string) => readFile(path, "utf8").catch(() => null)),
  readdir: m.readdir ?? ((path: string) => readdir(path).catch(() => [])),
  home: m.home ?? homedir(),
  env: m.env ?? process.env,
  dirs: m.dirs ?? [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/opt/homebrew/bin", "/usr/local/bin"],
});

/// (No redirect is followed: what answers elsewhere is not the program asked for at this address.)
export async function probeAt(url: string): Promise<{ ok: boolean; text: string } | null> {
  try {
    const response = await profileFetch(url, { signal: AbortSignal.timeout(1_000), redirect: "manual" });
    return { ok: response.ok, text: await response.text() };
  } catch {
    return null;
  }
}

/// The first of `dirs` that has program `name`.
async function programIn(name: string, dirs: string[], exists: (path: string) => Promise<boolean>): Promise<string | null> {
  for (const dir of dirs) if (await exists(join(dir, name))) return join(dir, name);
  return null;
}

/// Ollama on this machine. Its app (or a person's `ollama serve`) answering at its usual port is used as it is. With
/// none there the station starts `ollama serve` at a port of its own, with the 64k context Claude Code needs
/// (https://docs.ollama.com/integrations/claude-code): set only for the station's own, a person's is theirs to set, and
/// one of less still serves (its answers may be cut short). Ollama lets go of a model 5 minutes after its last answer
/// by itself (`OLLAMA_KEEP_ALIVE`).
export function ollama(machine: Machine = {}): Recipe {
  const m = machineOf(machine);
  const usual = 11_434;
  let program: string | null = null;
  const external = async () => {
    const said = await m.probe(`${address(usual)}/`);
    if (said === null || !said.ok || !said.text.includes("Ollama is running")) return null;
    const version = await m.probe(`${address(usual)}/api/version`);
    try {
      return version !== null && version.ok && typeof JSON.parse(version.text)?.version === "string" ? usual : null;
    } catch {
      return null;
    }
  };
  return {
    id: "ollama-local",
    name: "Ollama",
    health: "/",
    external,
    async missing() {
      program = await programIn("ollama", [...m.dirs, "/Applications/Ollama.app/Contents/Resources"], m.exists);
      return program !== null || (await external()) !== null ? null : { key: "station.modelServer.notInstalled", args: { name: "Ollama" } };
    },
    command: (port) => ({ program: program ?? "ollama", args: ["serve"], env: { OLLAMA_HOST: `127.0.0.1:${port}`, OLLAMA_CONTEXT_LENGTH: "65536" } }),
  };
}

/// llama.cpp's `llama-server` with no model named: a router over the models in llama.cpp's own cache (those fetched
/// with `-hf`), each loaded as it is first asked for by name. `--jinja` for tool calls; asleep (its models let go of)
/// after 5 minutes idle. Its port is always given: its default changed between versions.
export function llamaCpp(machine: Machine = {}): Recipe {
  const m = machineOf(machine);
  let program: string | null = null;
  return {
    id: "llama-cpp",
    name: "llama.cpp",
    async missing() {
      program = await programIn("llama-server", m.dirs, m.exists);
      return program !== null ? null : { key: "station.modelServer.notInstalled", args: { name: "llama.cpp" } };
    },
    command: (port) => ({ program: program ?? "llama-server", args: ["--host", "127.0.0.1", "--port", String(port), "--jinja", "--sleep-idle-seconds", "300"], env: {} }),
  };
}

/// LM Studio's local server, which runs inside its app: the station has no process of it to hold, so it starts none
/// and ends none. It is used where it runs, at the port its own settings name, checked by the greeting its own tools
/// know it by; where it does not, the chat is told to turn it on.
export function lmStudio(machine: Machine = {}): Recipe {
  const m = machineOf(machine);
  const settings = [join(m.home, ".cache", "lm-studio"), join(m.home, ".lmstudio")].map((home) => join(home, ".internal", "http-server-config.json"));
  const port = async (): Promise<number | null> => {
    for (const file of settings) {
      const text = await m.read(file);
      if (text === null) continue;
      try {
        const kept = JSON.parse(text)?.port;
        return Number.isInteger(kept) && kept > 0 && kept < 65536 ? kept : 1234;
      } catch {
        return 1234;
      }
    }
    return null;
  };
  return {
    id: "lmstudio",
    name: "LM Studio",
    closed: { key: "station.modelServer.lmstudioClosed", args: { name: "LM Studio" } },
    async missing() {
      return (await port()) !== null ? null : { key: "station.modelServer.notInstalled", args: { name: "LM Studio" } };
    },
    async external() {
      const at = await port();
      const said = at === null ? null : await m.probe(`${address(at)}/lmstudio-greeting`);
      try {
        return said !== null && said.ok && JSON.parse(said.text)?.lmstudio === true ? at : null;
      } catch {
        return null;
      }
    },
  };
}

export const SPLASH_APP = "/Applications/Splash.app";

function isSplashStatus(text: string): boolean {
  try {
    const j = JSON.parse(text);
    return j !== null && typeof j === "object" && typeof j.schema_version === "number" && j.transport !== null && typeof j.transport === "object" && j.capabilities !== null && typeof j.capabilities === "object";
  } catch {
    return false;
  }
}

function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/// Splash on Apple silicon Macs: used where a person runs it (Splash.app or `splash serve`), else started by the
/// station over an installed model with `--offline --idle-release 5m --no-webui`. Ready is `/ready` (200 only once the
/// engine finishes warming up).
export function splash(machine: Machine = {}, app: string = SPLASH_APP, host: { os: string; arch: string } = { os: platform.os, arch: process.arch }): Recipe {
  const m = machineOf(machine);
  const support = join(m.home, "Library", "Application Support", "Splash");
  const runtimeDir = join(support, "runtime");
  let found: { program: string; prefix: string[] } | null = null;

  const launcher = async (): Promise<{ program: string; prefix: string[] } | null> => {
    const bin = await programIn("splash", m.dirs, m.exists);
    if (bin !== null) return { program: bin, prefix: [] };
    const py = join(app, "Contents", "Resources", "splash", "python", "bin", "python3");
    const script = join(app, "Contents", "Resources", "splash", "install", "launcher.py");
    if ((await m.exists(py)) && (await m.exists(script))) return { program: py, prefix: ["-s", "-u", script] };
    return null;
  };

  const external = async (): Promise<number | null> => {
    const ports: number[] = [];
    const seen = new Set<number>();
    const addPort = (p: number) => {
      if (Number.isInteger(p) && p > 0 && p < 65536 && !seen.has(p)) {
        seen.add(p);
        ports.push(p);
      }
    };
    for (const name of (await m.readdir(runtimeDir)).sort()) {
      const match = /^serve-(\d+)\.json$/.exec(name);
      if (!match) continue;
      const text = await m.read(join(runtimeDir, name));
      if (text === null) continue;
      try {
        const rec = JSON.parse(text);
        if (rec?.phase !== "ready") continue;
        if (typeof rec.host === "string" && rec.host !== "127.0.0.1" && rec.host !== "localhost") continue;
        addPort(typeof rec.port === "number" ? rec.port : Number(match[1]));
      } catch {}
    }
    addPort(8_000);
    for (const port of ports) {
      const ready = await m.probe(`${address(port)}/ready`);
      if (ready === null || !ready.ok) continue;
      const status = await m.probe(`${address(port)}/status`);
      if (status !== null && status.ok && isSplashStatus(status.text)) return port;
    }
    return null;
  };

  const installedModels = async (): Promise<string[]> => {
    const raw = m.env.SPLASH_DATA_DIR?.trim();
    const splashDir = raw && (raw.startsWith("/") || raw === "~" || raw.startsWith("~/")) ? expandHome(raw, m.home) : support;
    const modelsDir = join(splashDir, "models");
    const out: string[] = [];
    for (const owner of (await m.readdir(modelsDir)).sort()) {
      if (owner.startsWith(".")) continue;
      for (const repo of (await m.readdir(join(modelsDir, owner))).sort()) {
        if (repo.startsWith(".")) continue;
        if (await m.exists(join(modelsDir, owner, repo, "model.json"))) out.push(`${owner}/${repo}`);
      }
    }
    return out;
  };

  return {
    id: "splash",
    name: "Splash",
    health: "/ready",
    closed: { key: "station.modelServer.noModels.splash", args: { name: "Splash" } },
    external,
    async missing() {
      if (host.os !== "macos" || host.arch !== "arm64") return { key: "station.modelServer.macOnly", args: { name: "Splash" } };
      found = await launcher();
      return found !== null || (await external()) !== null ? null : { key: "station.modelServer.notInstalled", args: { name: "Splash" } };
    },
    async command(port, model) {
      const run = found ?? (await launcher());
      if (run === null) return null;
      const models = await installedModels();
      const chosen = model !== undefined && models.includes(model) ? model : models[0];
      if (chosen === undefined) return null;
      return {
        program: run.program,
        args: [...run.prefix, "serve", "--model", chosen, "--host", "127.0.0.1", "--port", String(port), "--offline", "--idle-release", "5m", "--no-webui"],
        env: { PYTHONDONTWRITEBYTECODE: "1" },
      };
    },
  };
}

export const PORTATO_APP = "/Applications/Portato.app";

/// Portato's `mlx serve`, run by the app's own Electron as Node (the app ships no other): on Apple silicon Macs alone.
/// `--idle-release` lets go of the model's weights (some 20 GB) once it has answered nothing for five minutes, the
/// process itself (some 190 MB) staying for the sessions still up on it.
export function portato(app: string = PORTATO_APP, machine: { os: string; arch: string } = { os: platform.os, arch: process.arch }): Recipe {
  const program = join(app, "Contents", "MacOS", "Portato");
  return {
    id: "portato",
    name: "Portato",
    async missing() {
      if (machine.os !== "macos" || machine.arch !== "arm64") return { key: "station.modelServer.macOnly", args: { name: "Portato" } };
      return (await access(program).then(() => true, () => false)) ? null : { key: "station.modelServer.notInstalled", args: { name: "Portato" } };
    },
    command: (port) => ({
      program,
      args: [join(app, "Contents", "Resources", "app", "node_modules", "@mlx-node", "cli", "dist", "cli.js"), "serve", "--host", "127.0.0.1", "--port", String(port), "--idle-release", "5m"],
      env: { ELECTRON_RUN_AS_NODE: "1", MLX_CORE_NATIVE_LIBRARY_PATH: join(app, "Contents", "Resources", "native", "mlx-core.darwin-arm64.node") },
    }),
  };
}

/// A server's process as the manager holds it (its runner's connection; a test's own).
export type ServerProcess = {
  /// Once it is gone (ended, crashed, its runner lost).
  exited: Promise<void>;
  /// Ends it and waits until it is gone.
  end(): Promise<void>;
  /// Lets go of it without ending it (the next station takes it up).
  detach(): void;
  /// The last of what it wrote of errors.
  errors(): string;
};

export type ModelServersDeps = {
  data: string;
  clock?: Clock.Clock;
  recipes?: Recipe[];
  /// How many sessions have a process on server `id` now, one opening among them (the hub's: `Hub.modelServerUsers`).
  users: (id: string) => number;
  /// A server's state changed: the pages are told.
  changed?: () => void;
  /// Server `id` listens at another address than before: idle sessions' processes on it are started again.
  moved?: (id: string) => void;
  start?: (recipe: Recipe, port: number) => Promise<ServerProcess>;
  /// Those a station before this left running (one, but where something went wrong), each with the port it listens
  /// at and when it was started.
  found?: (recipe: Recipe) => Promise<Found[]>;
  healthy?: (port: number) => Promise<boolean>;
  portFree?: (port: number) => Promise<boolean>;
  freePort?: () => Promise<number>;
  warmMs?: number;
  readyMs?: number;
};

export type Found = { process: ServerProcess; port: number; startedAt: number };

type Entry = {
  recipe: Recipe;
  /// `stopping`: asked to end and not yet seen gone (its `error` set where that could not be confirmed): neither running
  /// nor cold, no session is given its address and none is started beside it.
  state: "cold" | "starting" | "up" | "stopping" | "failed";
  process: ServerProcess | null;
  /// Up as one a person runs themselves (`Recipe.external`): no process of the station's, nothing of it ever ended,
  /// restarted or kept warm by the station.
  external: boolean;
  port: number | null;
  error: Words | null;
  /// The one start every session opening meanwhile waits for.
  starting: Promise<string> | null;
  idleOff: (() => void) | null;
  /// Others of it found running as the station started, beside the one held: ended once the sessions are taken up.
  spares: ServerProcess[];
  pressedUntil: number;
  /// What a person asked for that is reading it now (`use`): counted with the sessions on it.
  reading: number;
  /// Sessions were taken up on it and nothing says at which address (`settled`, `at`).
  unplaced: boolean;
  /// What the pages were last told of it (`tell`).
  told: string;
  /// How many times in a row it was started again after going under its sessions (`hold`), and the wait before the
  /// next such start, while one is due.
  restarts: number;
  restartOff: (() => void) | null;
  /// Whether it can run on this machine as last looked (`offered`), and when that was (null: not yet).
  runs: boolean;
  looked: number | null;
};

const address = (port: number) => `http://127.0.0.1:${port}`;

export class ModelServers {
  private readonly deps: ModelServersDeps;
  private readonly time: Fibers;
  private readonly entries = new Map<string, Entry>();
  /// Starts, ends and takings up one after another: a session opening while one ends waits for its end, then starts
  /// the next.
  private queue: Promise<unknown> = Promise.resolve();
  /// Whether every session of before has been taken up (`settled`): none is ended for want of users until then.
  private ready = false;
  private closed = false;
  private ports: Record<string, number> | null = null;
  /// The port each server's sessions were last given (`at`), kept so a station started again knows it.
  private given: Record<string, number> = {};
  private keeping: Promise<void> = Promise.resolve();

  constructor(deps: ModelServersDeps) {
    this.deps = deps;
    this.time = new Fibers("model-servers", deps.clock);
    for (const recipe of deps.recipes ?? [portato(), ollama(), llamaCpp(), lmStudio(), splash()]) {
      this.entries.set(recipe.id, { recipe, state: "cold", process: null, external: false, port: null, error: null, starting: null, idleOff: null, spares: [], pressedUntil: 0, reading: 0, unplaced: false, told: "cold", restarts: 0, restartOff: null, runs: false, looked: null });
    }
  }

  private serial<A>(work: () => Promise<A>): Promise<A> {
    const done = this.queue.then(work, work);
    this.queue = done.catch(() => undefined);
    return done;
  }

  /// Server `id`'s address for a session opening on it, started first where it is not running; fails with why, for
  /// people (`Said`), where it cannot be. Every call while one start is going on waits for that start.
  ensure(id: string, model?: string): Promise<string> {
    const e = this.entries.get(id);
    if (!e) return Promise.reject(new Error(`unknown model server ${id}`));
    if (this.closed) return Promise.reject(new Error("the station is stopping"));
    this.idleOff(e);
    this.restartOff(e);
    e.pressedUntil = 0;
    if (e.starting) return e.starting;
    return this.begin(e, async () => {
      // (a person's own is used only while it still runs; gone, the station starts its own where it may, and the
      // sessions that were on the other are started again)
      if (e.state === "up" && e.external && (await e.recipe.external?.().catch(() => null)) !== e.port) {
        this.cold(e);
      }
      if (e.state === "up" && e.port !== null) return address(e.port);
      // (one being ended is waited for, never joined: a session given its address would be cut off as it goes)
      if (e.state === "stopping" && !(await this.finishEnd(e))) throw new Said(coded(e.error ?? this.notEnded(e)));
      return this.start(e, model);
    });
  }

  /// `work` on server `id`'s address, started first where it is not running, for what a person asked of it (adding an
  /// account on it, pressing its check): it counts as used until `work` is over, so it is not ended under it.
  async use<A>(id: string, work: (address: string) => Promise<A>, model?: string): Promise<A> {
    const e = this.entries.get(id);
    if (!e) throw new Error(`unknown model server ${id}`);
    e.reading++;
    try {
      return await work(await this.ensure(id, model));
    } finally {
      e.reading--;
      this.look(e);
    }
  }

  /// Who uses server `e` now: the sessions with a process on it (the hub's word), and what a person asked that reads it.
  private users(e: Entry): number {
    return this.deps.users(e.recipe.id) + e.reading;
  }

  private notEnded(e: Entry): Words {
    return { key: "station.modelServer.notEnded", args: { name: e.recipe.name } };
  }

  /// `work` (a start, or the wait for one taken up to answer) is server `e`'s one start from here to its end: every
  /// session opening meanwhile waits for it.
  private begin(e: Entry, work: () => Promise<string>): Promise<string> {
    const starting = this.serial(work);
    e.starting = starting;
    const over = () => {
      if (e.starting === starting) e.starting = null;
      this.look(e);
    };
    starting.then(over, over);
    return starting;
  }

  /// Why server `id` cannot run on this machine, for people; null when it can (a profile on it is not made where it
  /// cannot, and its tile not offered).
  async missing(id: string, lang: Lang = stationLang()): Promise<string | null> {
    const why = await this.entries.get(id)?.recipe.missing();
    return why === undefined ? `unknown model server ${id}` : why === null ? null : said(why, lang);
  }

  /// Whether server `id` can run on this machine, as last looked: the overview offers its tile only where it can. Looked
  /// at again (off the thread) when asked OFFERED_MS after, the pages told if it changed: an app installed since shows.
  offered(id: string): boolean {
    const e = this.entries.get(id);
    if (!e) return false;
    const now = this.time.now();
    if (e.looked === null || now - e.looked >= OFFERED_MS) {
      e.looked = now;
      this.time.spawn(async () => {
        const runs = (await e.recipe.missing()) === null;
        if (runs === e.runs) return;
        e.runs = runs;
        this.deps.changed?.();
      });
    }
    return e.runs;
  }

  /// Server `id`'s address while it runs, none otherwise: what reads it without a session (a profile's check) asks
  /// nothing of one that is not running, so never starts it.
  running(id: string): string | undefined {
    const e = this.entries.get(id);
    return e && e.state === "up" && e.port !== null ? address(e.port) : undefined;
  }

  /// Server `id`'s address as last known, for a process already on it (none started yet: none).
  address(id: string): string | undefined {
    const port = this.entries.get(id)?.port;
    return port === null || port === undefined ? undefined : address(port);
  }

  view(id: string, lang: Lang = stationLang()): ServerView | undefined {
    const e = this.entries.get(id);
    if (!e) return undefined;
    // (one that went under its sessions and is about to be started again is being started, to them)
    if (e.restartOff !== null) return { state: "starting" };
    if (e.state === "failed" || (e.state === "stopping" && e.error !== null)) return { state: "failed", ...(e.error ? { error: said(e.error, lang) } : {}) };
    if (e.state === "up" || e.state === "stopping") return { state: this.users(e) > 0 ? "using" : "warm" };
    return { state: e.state };
  }

  /// The sessions with a process on a server changed (the hub's, as a process starts, goes idle or ends).
  used() {
    for (const e of this.entries.values()) this.look(e);
  }

  /// Every session a station before this had running is taken up: from here one nobody uses is kept warm, then ended.
  settled() {
    this.ready = true;
    // Sessions taken up on a server whose address nothing says (none taken up, none on record): `at`.
    for (const e of this.entries.values()) e.unplaced = e.port === null && this.users(e) > 0;
    this.used();
  }

  /// One whose last session went is kept WARM_MS from then, a session opening on it meanwhile calling that off; ended
  /// at once where the machine ran short of memory a moment ago.
  private look(e: Entry) {
    if (!this.ready || this.closed) return;
    // Another of it found running beside the one held (`takeUp`): a session taken up may be reading its answer from
    // either, so it is ended only once no session is on the server.
    if (e.spares.length > 0 && e.starting === null && this.users(e) === 0) {
      for (const spare of e.spares.splice(0)) {
        log.warn("agents::model-servers", "a second model server found running, ended", { server: e.recipe.id });
        void this.serial(() => spare.end()).catch((error) => log.warn("agents::model-servers", "a second model server did not end", { server: e.recipe.id, error: String(error) }));
      }
    }
    if (e.state !== "up") return;
    // A person's own with nobody of the station's on it is no longer the station's concern: nothing is kept warm,
    // nothing ended.
    if (e.external && e.starting === null && this.users(e) === 0) return this.cold(e);
    this.tell(e);
    if (e.external || e.starting !== null || this.users(e) > 0) {
      this.idleOff(e);
      return;
    }
    if (e.pressedUntil > this.time.now()) {
      this.idleOff(e);
      void this.serial(() => this.endIdle(e, "the machine is short of memory")).catch(() => undefined);
      return;
    }
    if (e.idleOff !== null) return;
    const warm = this.deps.warmMs ?? WARM_MS;
    // timer: a timeout (how long a server nobody uses is kept)
    e.idleOff = this.time.after(warm, () => {
      e.idleOff = null;
      return this.serial(() => this.endIdle(e, `no session used it for ${Math.round(warm / 60_000)} minutes`));
    });
  }

  /// The pages are told of a server whose state, as they show it, changed.
  private tell(e: Entry) {
    const view = this.view(e.recipe.id);
    const now = `${view?.state}\0${view?.error ?? ""}`;
    if (now === e.told) return;
    e.told = now;
    this.deps.changed?.();
  }

  private restartOff(e: Entry) {
    e.restartOff?.();
    e.restartOff = null;
  }

  private idleOff(e: Entry) {
    e.idleOff?.();
    e.idleOff = null;
  }

  /// Ends one that no session uses, if none does still (looked at again here, in the queue: a session that began to
  /// open meanwhile keeps it). Whether it was ended.
  private async endIdle(e: Entry, why: string): Promise<boolean> {
    if (e.state !== "up" || e.external || e.process === null || e.starting !== null || this.users(e) > 0) return false;
    log.info("agents::model-servers", "ending a model server nobody uses", { server: e.recipe.id, why });
    this.idleOff(e);
    e.state = "stopping";
    return this.finishEnd(e);
  }

  /// Ends the process of one that is `stopping`: cold once it is seen gone. Not seen gone, it stays `stopping` (its
  /// process may hold its model's memory and its port), says so, and is ended again after END_AGAIN_MS. Whether it went.
  private async finishEnd(e: Entry): Promise<boolean> {
    const process = e.process;
    if (process !== null) {
      try {
        await process.end();
      } catch (error) {
        log.warn("agents::model-servers", "a model server did not end", { server: e.recipe.id, error: String(error) });
        if (e.state !== "stopping") return true;
        e.error = this.notEnded(e);
        this.tell(e);
        this.idleOff(e);
        // timer: a retry after a failure (a server that could not be ended is ended again)
        e.idleOff = this.time.after(END_AGAIN_MS, () => {
          e.idleOff = null;
          return this.serial(async () => e.state === "stopping" && (await this.finishEnd(e)));
        });
        return false;
      }
    }
    if (e.state === "stopping") this.cold(e);
    return true;
  }

  private cold(e: Entry) {
    e.process = null;
    e.external = false;
    e.state = "cold";
    e.error = null;
    this.tell(e);
  }

  /// The machine short of memory (the hub's `evictAllIdle`, once the sessions it let go have ended): every one no
  /// session uses is ended now; one in use is never ended, and ends as its last session goes within PRESSED_MS.
  /// How many were ended.
  evictIdle(): Promise<number> {
    return this.serial(async () => {
      let ended = 0;
      for (const e of this.entries.values()) {
        if (e.state !== "up" || e.external || !this.ready) continue;
        this.idleOff(e);
        if (await this.endIdle(e, "the machine is short of memory")) ended++;
        else e.pressedUntil = this.time.now() + PRESSED_MS;
      }
      return ended;
    });
  }

  /// Server `e` did not start: said so on its row, and to every session waiting (`Said`).
  private failed(e: Entry, error: Words): never {
    e.state = "failed";
    e.error = error;
    this.tell(e);
    throw new Said(coded(error));
  }

  private async start(e: Entry, model?: string): Promise<string> {
    const recipe = e.recipe;
    const missing = await recipe.missing();
    if (missing !== null) return this.failed(e, missing);
    // One a person runs themselves is used as it is; with none, one the station never starts says what to open.
    const theirs = (await recipe.external?.().catch(() => null)) ?? null;
    if (theirs !== null) {
      e.external = true;
      e.process = null;
      this.at(e, theirs);
      e.state = "up";
      e.error = null;
      this.tell(e);
      return address(theirs);
    }
    if (recipe.command === undefined) return this.failed(e, recipe.closed ?? { key: "station.modelServer.notInstalled", args: { name: recipe.name } });
    e.external = false;
    e.state = "starting";
    e.error = null;
    this.tell(e);
    // Its whole start has READY_MS, its runner's start counted in: a runner that hangs is not waited for longer.
    const deadline = this.time.now() + (this.deps.readyMs ?? READY_MS);
    let process: ServerProcess | null = null;
    let port: number;
    try {
      port = await this.portFor(e);
      const cmd = await recipe.command(port, model);
      if (cmd === null) return this.failed(e, recipe.closed ?? { key: "station.modelServer.notInstalled", args: { name: recipe.name } });
      const starting = (this.deps.start ?? ((r, p) => startServer(this.deps.data, r, p, undefined, cmd, () => !this.closed && this.time.now() < deadline)))(recipe, port);
      // timer: a deadline (a runner that never says it started)
      const late = this.time.sleep(Math.max(0, deadline - this.time.now())).then(() => null);
      process = await Promise.race([starting, late]);
      if (process === null) {
        // (what it starts after all is ended, never left running unheld)
        void starting.then((made) => made.end()).catch(() => undefined);
        return this.notReady(e);
      }
    } catch (error) {
      if (error instanceof Said) throw error;
      if (process !== null) await process.end().catch(() => undefined);
      log.warn("agents::model-servers", "a model server did not start", { server: recipe.id, error: String(error) });
      return this.failed(e, { key: "station.modelServer.startFailed", args: { name: recipe.name, detail: lastLine(String((error as Error)?.message ?? error)) } });
    }
    const at = await this.untilReady(e, process, port, deadline, false);
    log.info("agents::model-servers", "a model server started", { server: recipe.id, port });
    return at;
  }

  private notReady(e: Entry): never {
    return this.failed(e, { key: "station.modelServer.notReady", args: { name: e.recipe.name, seconds: Math.round((this.deps.readyMs ?? READY_MS) / 1000) } });
  }

  /// `process` (just started, or taken up from the station before) is server `e`'s once it answers its health check
  /// at `port`: its address then. One gone meanwhile, or not answering by `deadline` (ended then), fails.
  /// `adopted`: taken up from the station before, sessions maybe on it: one of those that does not answer is kept as
  /// it is while a session uses the server (its answer may be coming), never ended under it.
  private async untilReady(e: Entry, process: ServerProcess, port: number, deadline: number, adopted: boolean): Promise<string> {
    let gone = false;
    void process.exited.then(() => (gone = true));
    const healthy = this.deps.healthy ?? ((at: number) => healthyAt(at, e.recipe.health ?? "/health"));
    for (let step = 0; ; step++) {
      if (await healthy(port).catch(() => false)) break;
      // (one that went as it started is told at once, not waited for until the deadline)
      await Promise.resolve();
      if (gone) return this.failed(e, { key: "station.modelServer.exited", args: { name: e.recipe.name, detail: lastLine(process.errors()) } });
      if (this.time.now() >= deadline) {
        // (who is on one taken up is not known until the sessions of before are taken up: not ended before then)
        if (adopted && (!this.ready || this.users(e) > 0)) {
          log.warn("agents::model-servers", "a model server taken up does not answer, kept for the sessions on it", { server: e.recipe.id, port });
          break;
        }
        await process.end().catch((error) => log.warn("agents::model-servers", "a model server that did not answer did not end", { server: e.recipe.id, error: String(error) }));
        return this.notReady(e);
      }
      // timer: a retry with a backoff until a deadline (a server being started answers nothing until it listens)
      await Promise.race([process.exited, this.time.sleep(Math.min(READY_STEPS_MS[Math.min(step, READY_STEPS_MS.length - 1)]!, Math.max(1, deadline - this.time.now())))]);
    }
    this.hold(e, process, port);
    return address(port);
  }

  /// `process` is server `e`'s from here, until it is gone: one that goes while sessions are on it (it crashed) is
  /// started again at the same address, which their processes keep.
  private hold(e: Entry, process: ServerProcess, port: number) {
    e.process = process;
    this.at(e, port);
    e.state = "up";
    e.error = null;
    this.tell(e);
    const since = this.time.now();
    void process.exited.then(() => {
      if (e.process !== process || this.closed) return;
      this.idleOff(e);
      // (asked to end: gone as asked)
      if (e.state === "stopping") return this.cold(e);
      e.process = null;
      e.state = "cold";
      log.warn("agents::model-servers", "a model server went by itself", { server: e.recipe.id, used: this.users(e) > 0, errors: lastLine(process.errors()) });
      if (this.time.now() - since >= RESTART_AFTER_MS) e.restarts = 0;
      this.restartLater(e, { key: "station.modelServer.crashed", args: { name: e.recipe.name, detail: lastLine(process.errors()) } });
      this.tell(e);
    });
  }

  /// One that went under its sessions is started again for them (the warm ones ask the station for nothing before they
  /// ask it): RESTART_WAITS_MS between the tries, a try that does not start counted too, counted anew once one ran
  /// RESTART_AFTER_MS. Past the last it is failed, saying `why`; the next session to open, or a person's check, tries again.
  private restartLater(e: Entry, why: Words) {
    if (this.users(e) === 0) {
      e.restarts = 0;
      return;
    }
    if (e.restarts >= RESTART_WAITS_MS.length) {
      e.restarts = 0;
      e.state = "failed";
      e.error = why;
      return;
    }
    // timer: a retry after a failure, with a backoff (a server that went under its sessions is started again)
    e.restartOff = this.time.after(RESTART_WAITS_MS[e.restarts++]!, () => {
      e.restartOff = null;
      if (e.starting !== null || e.state !== "cold" && e.state !== "failed") return;
      return this.begin(e, () => this.start(e)).then(
        () => undefined,
        () => {
          this.restartLater(e, e.error ?? why);
          this.tell(e);
        },
      );
    });
  }

  /// The port server `e` listens at: the one kept from before while nothing else has it, else a free one, kept from
  /// here (and its sessions told: `moved`).
  private async portFor(e: Entry): Promise<number> {
    const ports = await this.readPorts();
    const kept = ports[e.recipe.id];
    // (the sessions of before were started with the port kept: what `at` compares the next address with)
    if (e.port === null && kept !== undefined) e.port = kept;
    const free = this.deps.portFree ?? portFree;
    if (kept !== undefined && (await free(kept))) return kept;
    const port = await (this.deps.freePort ?? freePort)();
    ports[e.recipe.id] = port;
    await this.writePorts(ports);
    if (kept !== undefined) log.warn("agents::model-servers", "a model server's port is taken by something else, another chosen", { server: e.recipe.id, was: kept, port });
    return port;
  }

  /// Server `e` answers at `port` from here. Where that is not where it last did (another port chosen, the station's
  /// own in place of a person's or the other way), the sessions started with the old address are told (`moved`):
  /// whatever brought the new one, a session's opening or a start by itself.
  private at(e: Entry, port: number) {
    const before = e.port;
    e.port = port;
    // (sessions taken up on it with no address on record cannot be known to be on this one: as if it had changed)
    if (before === null ? e.unplaced : before !== port) this.deps.moved?.(e.recipe.id);
    e.unplaced = false;
    if (this.given[e.recipe.id] === port) return;
    this.given[e.recipe.id] = port;
    this.keeping = this.keeping
      .then(async () => this.writePorts(await this.readPorts()))
      .catch((error) => log.warn("agents::model-servers", "the address a model server's sessions were given was not kept", { server: e.recipe.id, error: String(error) }));
  }

  private portsFile() {
    return join(this.deps.data, "run", "model-servers.json");
  }

  /// What is kept of the servers' ports (`<data>/run/model-servers.json`): by server, the port the station's own
  /// listens at (chosen once, used again); under `at`, the port its sessions were last given, a person's own too.
  private async readPorts(): Promise<Record<string, number>> {
    if (this.ports !== null) return this.ports;
    const valid = (port: unknown): port is number => Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536;
    const ports: Record<string, number> = {};
    try {
      const read = JSON.parse(await readFile(this.portsFile(), "utf8")) ?? {};
      for (const [id, port] of Object.entries(read)) if (valid(port)) ports[id] = port;
      for (const [id, port] of Object.entries(read.at ?? {})) if (valid(port)) this.given[id] = port;
    } catch {}
    return (this.ports = ports);
  }

  private async writePorts(ports: Record<string, number>) {
    const file = this.portsFile();
    await mkdir(join(this.deps.data, "run"), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify({ ...ports, at: this.given }), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  /// The servers a station before this left running (handed over, or left as it crashed) are this one's from here, at
  /// the address they listen at: running once they answer (the sessions opening meanwhile wait for that, READY_MS at
  /// most), their address the sessions' at once. Where two of one are found, the one at the port kept (the one the
  /// sessions were started with), else the newest, is held, and the others are left as they are until no session is on
  /// the server (`look`): none is ended under a session.
  takeUp(): Promise<void> {
    return this.serial(async () => {
      const found = this.deps.found ?? ((r: Recipe) => foundServers(this.deps.data, r));
      await this.readPorts();
      for (const e of this.entries.values()) {
        // (where the sessions of before were last given it, a person's own too: what a new address is compared with)
        if (e.port === null) e.port = this.given[e.recipe.id] ?? null;
        // (whether it can run here is known before the pages first ask: `offered` answers at once, right)
        e.runs = (await e.recipe.missing().catch(() => undefined)) === null;
        e.looked = this.time.now();
        if (e.state !== "cold") continue;
        const all = await found(e.recipe).catch((error): Found[] => {
          log.warn("agents::model-servers", "a model server of before was not looked for", { server: e.recipe.id, error: String(error) });
          return [];
        });
        if (all.length === 0) continue;
        const kept = (await this.readPorts())[e.recipe.id];
        const newest = all.reduce((a, b) => (b.startedAt > a.startedAt ? b : a));
        const mine = all.find((f) => f.port === kept) ?? newest;
        e.spares = all.filter((f) => f !== mine).map((f) => f.process);
        log.info("agents::model-servers", "a model server of before taken up", { server: e.recipe.id, port: mine.port, others: e.spares.length });
        e.port = mine.port;
        e.state = "starting";
        e.error = null;
        this.tell(e);
        const deadline = this.time.now() + (this.deps.readyMs ?? READY_MS);
        this.begin(e, () => this.untilReady(e, mine.process, mine.port, deadline, true)).catch(() => undefined);
      }
    });
  }

  /// The station stops or hands over: its servers go on for the next one, let go of here.
  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.queue.catch(() => undefined);
    await this.keeping;
    for (const e of this.entries.values()) {
      this.idleOff(e);
      this.restartOff(e);
      e.process?.detach();
      e.process = null;
      for (const spare of e.spares.splice(0)) spare.detach();
    }
    await this.time.close();
  }
}

const lastLine = (text: string) => text.trim().split("\n").at(-1)?.slice(0, 300) ?? "";

async function healthyAt(port: number, path: string): Promise<boolean> {
  const response = await profileFetch(`${address(port)}${path}`, { signal: AbortSignal.timeout(2_000) });
  return response.ok;
}

/// Whether nothing listens at `port` of this machine's own address now.
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const at = server.address();
      server.close(() => (at !== null && typeof at === "object" ? resolve(at.port) : reject(new Error("no free port"))));
    });
  });
}

/// Where model servers' runners keep their files: apart from the agents' (runner.ts `runnersDir`), so a station that
/// knows nothing of them (one from before, taking over after a rollback) neither takes them up nor ends them as an
/// agent's that nobody holds.
export const modelRunnersDir = (data: string) => join(data, "run", "model-runners");

const runnerPrefix = (recipe: Recipe) => `model-${recipe.id}-`;

/// The server's environment: the station's own without any proxy (it serves this machine alone and fetches nothing
/// through one), and what its recipe sets.
const serverEnv = (recipe: Record<string, string>): Record<string, string> => ({ ...Object.fromEntries(Object.entries(startEnv()).filter(([name]) => !machineProxy(name))), ...recipe });

/// Starts a server's runner. Its port is kept by its id before it is started, so a station started after a crash at
/// any moment finds it; where that cannot be written, none is started. `spawn`: a test's own. `wanted`: whether it is
/// still wanted (the station not stopping, its start's deadline not passed), asked right before a runner whose cgroup scope never ran is started again as before.
export async function startServer(data: string, recipe: Recipe, port: number, spawn?: (id: string) => Promise<RunnerInfo>, resolved?: ServerCommand, wanted: () => boolean = () => true): Promise<ServerProcess> {
  if (recipe.command === undefined) throw new Error(`${recipe.name} is not the station's to start`);
  const cmd = resolved ?? (await recipe.command(port));
  if (cmd === null) throw new Error(`${recipe.name} has no model to serve`);
  const { program, args, env } = cmd;
  const dir = modelRunnersDir(data);
  await mkdir(dir, { recursive: true });
  const id = `${runnerPrefix(recipe)}${randomBytes(4).toString("hex")}`;
  await keepRunnerPort(data, id, port);
  const info = await (spawn ?? ((runner) => startRunner(data, runner, program, args, serverEnv(env), homedir(), undefined, dir, wanted)))(id);
  return attached(info);
}

/// The server's runners alive, each attached to.
async function foundServers(data: string, recipe: Recipe): Promise<Found[]> {
  const found: Found[] = [];
  const live = await liveRunners(data, { dir: modelRunnersDir(data) });
  // (a port written for a runner that never came to be, or is gone, is let go of)
  const ports = await prunedRunnerPorts(data, live.map((r) => r.id)).catch(() => runnerPorts(data));
  for (const info of live) {
    if (!info.id.startsWith(runnerPrefix(recipe)) || !(await listeningSoon(info))) continue;
    const port = portOf(info, ports);
    if (port === null) continue;
    found.push({ process: attached(info), port, startedAt: info.startedAt });
  }
  return found;
}

/// The port each model server's runner was started at, by its runner's id: a server's port may be in its environment
/// alone (Ollama's `OLLAMA_HOST`), which its runner's record does not keep.
const runnerPortsFile = (data: string) => join(data, "run", "model-runner-ports.json");

export async function runnerPorts(data: string): Promise<Record<string, number>> {
  const ports: Record<string, number> = {};
  try {
    for (const [id, port] of Object.entries(JSON.parse(await readFile(runnerPortsFile(data), "utf8")) ?? {})) if (Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536) ports[id] = port as number;
  } catch {}
  return ports;
}

/// Runner `id` listens at `port`; `alive`: the runners there are now, the others' ports let go of.
export async function keepRunnerPort(data: string, id: string, port: number, alive?: readonly string[]) {
  const kept = await runnerPorts(data);
  const ports = Object.fromEntries(Object.entries(kept).filter(([runner]) => alive === undefined || alive.includes(runner)));
  ports[id] = port;
  await mkdir(join(data, "run"), { recursive: true });
  await writeFile(`${runnerPortsFile(data)}.tmp`, JSON.stringify(ports), { mode: 0o600 });
  await rename(`${runnerPortsFile(data)}.tmp`, runnerPortsFile(data));
}

/// The ports kept, less those of runners not among `alive`, written back where that let any go.
export async function prunedRunnerPorts(data: string, alive: readonly string[]): Promise<Record<string, number>> {
  const kept = await runnerPorts(data);
  const ports = Object.fromEntries(Object.entries(kept).filter(([runner]) => alive.includes(runner)));
  if (Object.keys(ports).length !== Object.keys(kept).length) {
    await writeFile(`${runnerPortsFile(data)}.tmp`, JSON.stringify(ports), { mode: 0o600 });
    await rename(`${runnerPortsFile(data)}.tmp`, runnerPortsFile(data));
  }
  return ports;
}

/// The port a runner's server listens at: the one kept for it, else (one started before ports were kept) the `--port`
/// of its arguments; none known: null.
export function portOf(info: { id: string; args: string[] }, kept: Record<string, number>): number | null {
  if (kept[info.id] !== undefined) return kept[info.id]!;
  const named = Number(info.args[info.args.indexOf("--port") + 1]);
  return info.args.includes("--port") && Number.isInteger(named) && named > 0 ? named : null;
}

/// What a person is told where a server has no model: how to get one, in that server's own way.
export const noModelsKey = (id: string): string =>
  id === "ollama-local" ? "station.modelServer.noModels.ollama" : id === "llama-cpp" ? "station.modelServer.noModels.llamaCpp" : id === "lmstudio" ? "station.modelServer.noModels.lmStudio" : id === "splash" ? "station.modelServer.noModels.splash" : "station.modelServer.noModels";

/// The most of a server's errors kept to say why it went.
const ERRORS_KEPT = 2_000;

/// A connection to a server's runner, as `supervise` uses it (runner.ts `RunnerConnection`; a test's own).
export type RunnerLink = {
  /// Whether it reached the runner.
  opened: Promise<boolean>;
  /// Once the runner said its process exited.
  exited: Promise<unknown>;
  /// Once the connection closed, whatever became of the process.
  closed: Promise<void>;
  signal(signal: "TERM" | "KILL"): void;
  done(): void;
  detach(): void;
};

/// Whether a process group is alive and is the one that was started: `unknown` where that cannot be told (its start
/// time is not read), which is never taken for either.
export type Alive = "yes" | "no" | "unknown";

/// How far a process's start as the system tells it may be from the one its runner recorded: `ps` says whole seconds
/// of how long it has run, and the runner writes its record a moment after it starts its process. (runner.ts allows a
/// minute for what it only reads; here a process group is signalled on this, so it is held to seconds.)
const START_SLACK_MS = 5_000;

export function sameStart(started: number | null, recorded: number): Alive {
  if (started === null || typeof recorded !== "number") return "unknown";
  return Math.abs(started - recorded) <= START_SLACK_MS ? "yes" : "no";
}

export type Supervised = {
  connect(): RunnerLink;
  alive(): Promise<Alive>;
  /// Signals the process group itself, its runner not asked.
  kill(signal: "TERM" | "KILL"): Promise<void>;
  sleep(ms: number): Promise<void>;
  errors(): string;
};

/// A server's process under its runner. A connection that closes is not the process gone, nor a reason to end it (a
/// session may be reading its answer): while its process group lives the runner is reached again, however long. It is
/// gone (`exited`) only once the runner says so or its process group is seen gone. Its process group is signalled only
/// by `end`, and only while it is known to be the one started.
export function supervise(o: Supervised): ServerProcess {
  let left = false;
  let isGone = false;
  let gone!: () => void;
  const exited = new Promise<void>((resolve) => (gone = () => {
    isGone = true;
    resolve();
  }));
  let link = o.connect();
  const watch = async (watched: RunnerLink): Promise<void> => {
    const what = await Promise.race([watched.exited.then(() => "exited" as const), watched.closed.then(() => "closed" as const)]);
    if (left || isGone || link !== watched) return;
    if (what === "exited") return gone();
    for (let n = 0; !left && !isGone; n++) {
      if ((await o.alive()) === "no") return gone();
      // timer: a retry with a backoff (a runner whose connection closed is reached again), then a look at this machine
      await o.sleep(RECONNECT_MS[Math.min(n, RECONNECT_MS.length - 1)]!);
      if (left || isGone) return;
      const next = o.connect();
      if (await next.opened) {
        link = next;
        return watch(next);
      }
    }
  };
  void watch(link);
  return {
    exited,
    async end() {
      link.signal("TERM");
      await Promise.race([exited, o.sleep(5_000)]);
      // Its runner did not end it, or is not reached: by its process group, while that is known to be the one started.
      for (const signal of ["TERM", "KILL"] as const) {
        if (isGone) break;
        const alive = await o.alive();
        if (alive === "no") gone();
        if (alive !== "yes") break;
        await o.kill(signal);
        await Promise.race([exited, o.sleep(5_000)]);
        if ((await o.alive()) === "no") gone();
      }
      if (!isGone) throw new Error("the model server did not end");
      link.done();
    },
    detach() {
      left = true;
      link.detach();
    },
    errors: o.errors,
  };
}

/// A server's runner attached to: every line it writes is acknowledged as it comes (the runner gives its file's disk
/// back up to there, so a server up for weeks keeps none), the last of its errors kept.
function attached(info: RunnerInfo): ServerProcess {
  let errors = "";
  const alive = async (): Promise<Alive> => (groupAlive(info.pgid) ? sameStart(await platform.startTimeOf(info.pgid).catch(() => null), info.startedAt) : "no");
  return supervise({
    connect: () => {
      const conn = new RunnerConnection(info, (stream, text) => {
        if (stream === "err") errors = `${errors}${text}\n`.slice(-ERRORS_KEPT);
      });
      return { opened: conn.opened, exited: conn.exited, closed: conn.closed, signal: (s) => conn.signal(s, true), done: () => conn.done(), detach: () => leave(conn.detach()) };
    },
    alive,
    kill: async (signal) => {
      if ((await alive()) !== "yes") return;
      signalGroup(info.pgid, signal === "TERM" ? "SIGTERM" : "SIGKILL");
    },
    sleep: wall.sleep,
    errors: () => errors,
  });
}
