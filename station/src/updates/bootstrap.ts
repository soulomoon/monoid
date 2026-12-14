// Declarative one-shot local station bootstrap on <data>/run/status.sock (GET/PUT /v1/bootstrap):
// enables `acceptAutoChats` and installs requested default agent runtimes once per monotonic `revision`,
// persisted atomically (0600) in `<data>/bootstrap.json`, without ever overwriting later customer edits.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConfigFile } from "../ops/config.ts";
import { writePrivateSoon } from "../ops/files.ts";
import type { Lang } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { RUNTIMES } from "./runtimes.ts";
import type { SoftwareVersion } from "./updates.ts";

export const BOOTSTRAP_FILE = "bootstrap.json";
export const BOOTSTRAP_BODY_MOST = 16 << 10;
export const BOOTSTRAP_RUNTIMES_MOST = 16;

const ALLOWED_REQ_KEYS = new Set(["revision", "accept_auto_chats", "runtimes"]);
const ALLOWED_PERSISTED_KEYS = new Set(["revision", "completed_revision", "accept_auto_chats", "runtimes"]);
const ALLOWED_RUNTIMES = new Set<string>(RUNTIMES);

export const bootstrapPath = (data: string) => join(data, BOOTSTRAP_FILE);

export type BootstrapErrorCode = "install_failed" | "install_refused" | "runtime_unusable";

export class BootstrapError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type BootstrapRequest = {
  revision: number;
  accept_auto_chats: boolean | null;
  runtimes: string[];
};

export type BootstrapPersisted = {
  revision: number;
  completed_revision: number;
  accept_auto_chats: boolean | null;
  runtimes: string[];
};

export type BootstrapRuntimeStatus = {
  state: "installed" | "installing" | "pending" | "failed";
  version: string | null;
  error: BootstrapErrorCode | null;
};

export type BootstrapSnapshot = {
  revision: number;
  completed_revision: number;
  state: "idle" | "applying" | "ready" | "failed";
  accept_auto_chats: boolean;
  runtimes: Record<string, BootstrapRuntimeStatus>;
  error: BootstrapErrorCode | null;
};

export type BootstrapLine = Pick<SoftwareVersion, "id" | "installed" | "version" | "state" | "message" | "checkedAt" | "repairable"> & {
  unusable?: boolean;
};

export type BootstrapUpdates = {
  get(lang?: Lang): BootstrapLine[];
  bootstrapLines?(lang?: Lang): BootstrapLine[];
  update(id: string, lang?: Lang): Promise<void>;
};

function readBootstrapLines(u: BootstrapUpdates): BootstrapLine[] {
  return u.bootstrapLines ? u.bootstrapLines("en") : u.get("en");
}

export type BootstrapSide = {
  get(): Promise<BootstrapSnapshot>;
  put(req: BootstrapRequest): Promise<BootstrapSnapshot>;
};

const EMPTY_PERSISTED: BootstrapPersisted = {
  revision: 0,
  completed_revision: 0,
  accept_auto_chats: null,
  runtimes: [],
};

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v) && v >= 0;
}

export function parseBootstrapRequest(raw: unknown): BootstrapRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new BootstrapError(400, "bootstrap request must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_REQ_KEYS.has(key)) throw new BootstrapError(400, "unknown field");
  }
  const rev = obj.revision;
  if (!isNonNegativeSafeInt(rev) || rev < 1) {
    throw new BootstrapError(400, "revision must be a positive integer");
  }
  let acceptAutoChats: boolean | null = null;
  if (obj.accept_auto_chats !== undefined && obj.accept_auto_chats !== null) {
    if (typeof obj.accept_auto_chats !== "boolean") {
      throw new BootstrapError(400, "accept_auto_chats must be a boolean");
    }
    acceptAutoChats = obj.accept_auto_chats;
  }
  const runtimes: string[] = [];
  if (obj.runtimes !== undefined && obj.runtimes !== null) {
    if (!Array.isArray(obj.runtimes)) throw new BootstrapError(400, "runtimes must be an array");
    if (obj.runtimes.length > BOOTSTRAP_RUNTIMES_MOST) {
      throw new BootstrapError(400, "runtimes may have at most 16 items");
    }
    const seen = new Set<string>();
    for (const item of obj.runtimes) {
      if (typeof item !== "string" || !ALLOWED_RUNTIMES.has(item)) {
        throw new BootstrapError(400, "unsupported runtime");
      }
      if (!seen.has(item)) {
        seen.add(item);
        runtimes.push(item);
      }
    }
  }
  return { revision: rev, accept_auto_chats: acceptAutoChats, runtimes };
}

function parsePersisted(text: string): BootstrapPersisted {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BootstrapError(500, "invalid bootstrap state");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new BootstrapError(500, "invalid bootstrap state");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PERSISTED_KEYS.has(key)) throw new BootstrapError(500, "invalid bootstrap state");
  }
  if (!isNonNegativeSafeInt(obj.revision) || !isNonNegativeSafeInt(obj.completed_revision)) {
    throw new BootstrapError(500, "invalid bootstrap state");
  }
  if (obj.completed_revision > obj.revision) {
    throw new BootstrapError(500, "invalid bootstrap state");
  }
  if (obj.accept_auto_chats !== null && typeof obj.accept_auto_chats !== "boolean") {
    throw new BootstrapError(500, "invalid bootstrap state");
  }
  if (!Array.isArray(obj.runtimes) || obj.runtimes.length > BOOTSTRAP_RUNTIMES_MOST) {
    throw new BootstrapError(500, "invalid bootstrap state");
  }
  const runtimes: string[] = [];
  const seen = new Set<string>();
  for (const item of obj.runtimes) {
    if (typeof item !== "string" || !ALLOWED_RUNTIMES.has(item)) {
      throw new BootstrapError(500, "invalid bootstrap state");
    }
    if (!seen.has(item)) {
      seen.add(item);
      runtimes.push(item);
    }
  }
  return {
    revision: obj.revision,
    completed_revision: obj.completed_revision,
    accept_auto_chats: obj.accept_auto_chats,
    runtimes,
  };
}

function isRuntimeReady(line: BootstrapLine | undefined): boolean {
  return (
    line !== undefined &&
    line.installed === true &&
    line.state === "idle" &&
    typeof line.version === "string" &&
    line.version.length > 0 &&
    line.repairable !== true &&
    line.unusable !== true
  );
}

function updatesChecked(lines: readonly BootstrapLine[]): boolean {
  return lines.length > 0 && lines.some((l) => typeof l.checkedAt === "number" && Number.isFinite(l.checkedAt));
}

function updatesNotReadyReason(lines: readonly BootstrapLine[], runtimes: readonly string[]): string | null {
  if (!updatesChecked(lines)) return "updates initializing";
  const byId = new Map(lines.map((l) => [l.id, l]));
  if (byId.get("station")?.state === "updating" && runtimes.some((id) => !isRuntimeReady(byId.get(id)))) {
    return "station update in progress";
  }
  return null;
}

export class BootstrapManager implements BootstrapSide {
  readonly #data: string;
  readonly #config: ConfigFile;
  readonly #updates: () => BootstrapUpdates | null;
  readonly #triggerErrors = new Map<string, BootstrapErrorCode>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: { data: string; config: ConfigFile; updates: () => BootstrapUpdates | null }) {
    this.#data = opts.data;
    this.#config = opts.config;
    this.#updates = opts.updates;
  }

  get(): Promise<BootstrapSnapshot> {
    return this.#serial(async () => this.#snapshot(await this.#readPersisted()));
  }

  put(req: BootstrapRequest): Promise<BootstrapSnapshot> {
    return this.#serial(async () => {
      const persisted = await this.#readPersisted();
      // Completed revision or older: strict no-op, never touch config.json or runtimes.
      if (req.revision <= persisted.completed_revision || req.revision < persisted.revision) {
        return this.#snapshot(persisted);
      }
      if (req.revision > persisted.revision) {
        if (req.runtimes.length > 0) {
          const u = this.#updates();
          if (u === null) throw new BootstrapError(503, "updates unavailable");
          const notReady = updatesNotReadyReason(readBootstrapLines(u), req.runtimes);
          if (notReady !== null) throw new BootstrapError(503, notReady);
        }
        if (req.accept_auto_chats !== null) {
          const enabled = req.accept_auto_chats;
          const existingRev = this.#config.raw()?.bootstrapAutoChatsRevision;
          if (!isNonNegativeSafeInt(existingRev) || existingRev < req.revision) {
            try {
              await this.#config.updateDurable((raw) => {
                const curRev = raw.bootstrapAutoChatsRevision;
                if (isNonNegativeSafeInt(curRev) && curRev >= req.revision) return;
                raw.acceptAutoChats = enabled;
                raw.bootstrapAutoChatsRevision = req.revision;
              });
            } catch (e) {
              log.warn("bootstrap", "failed to update config.json", { error: e instanceof Error ? e.message : String(e) });
              throw new BootstrapError(500, "cannot update station configuration");
            }
          }
        }
        const next: BootstrapPersisted = {
          revision: req.revision,
          completed_revision: persisted.completed_revision,
          accept_auto_chats: req.accept_auto_chats,
          runtimes: [...req.runtimes],
        };
        const saved = await this.#writePersistedMonotonic(next);
        if (saved.revision !== next.revision || saved.completed_revision !== next.completed_revision) {
          return this.#snapshot(saved);
        }
        this.#triggerErrors.clear();
        if (saved.runtimes.length > 0) {
          await this.#triggerRuntimes(saved.runtimes, false);
        }
        return this.#snapshot(saved);
      }
      // req.revision === persisted.revision && req.revision > persisted.completed_revision:
      // never rewrite acceptAutoChats; only re-trigger runtimes that are not ready, updating, or failed.
      if (persisted.runtimes.length > 0) {
        const u = this.#updates();
        if (u === null) throw new BootstrapError(503, "updates unavailable");
        const notReady = updatesNotReadyReason(readBootstrapLines(u), persisted.runtimes);
        if (notReady !== null) throw new BootstrapError(503, notReady);
        await this.#triggerRuntimes(persisted.runtimes, true);
      }
      return this.#snapshot(persisted);
    });
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #readPersisted(): Promise<BootstrapPersisted> {
    try {
      const text = await readFile(bootstrapPath(this.#data), "utf8");
      return parsePersisted(text);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { ...EMPTY_PERSISTED, runtimes: [] };
      if (e instanceof BootstrapError) throw e;
      throw new BootstrapError(500, "cannot read bootstrap state");
    }
  }

  async #writePersistedMonotonic(target: BootstrapPersisted): Promise<BootstrapPersisted> {
    const current = await this.#readPersisted();
    if (current.revision > target.revision || current.completed_revision > target.completed_revision) {
      return current;
    }
    try {
      await writePrivateSoon(bootstrapPath(this.#data), `${JSON.stringify(target, null, 2)}\n`);
    } catch (e) {
      log.warn("bootstrap", "failed to persist bootstrap.json", { error: e instanceof Error ? e.message : String(e) });
      throw new BootstrapError(500, "cannot write bootstrap state");
    }
    return target;
  }

  async #triggerRuntimes(runtimes: string[], retryOnly: boolean): Promise<void> {
    const u = this.#updates();
    if (u === null) throw new BootstrapError(503, "updates unavailable");
    const byId = new Map(readBootstrapLines(u).map((l) => [l.id, l]));
    for (const id of runtimes) {
      const line = byId.get(id);
      // Only install missing runtimes; an already-installed unusable runtime is reported failed without update loops.
      if (line?.installed === true || line?.state === "updating") continue;
      if (retryOnly && (line?.state === "failed" || this.#triggerErrors.has(id))) continue;
      try {
        await u.update(id, "en");
        this.#triggerErrors.delete(id);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.warn("bootstrap", "runtime install trigger refused", { runtime: id, error: msg });
        const curUpdates = this.#updates();
        if (curUpdates === null || msg === "updates are closed") {
          throw new BootstrapError(503, "updates unavailable");
        }
        const latest = readBootstrapLines(curUpdates);
        if (!updatesChecked(latest)) {
          throw new BootstrapError(503, "updates initializing");
        }
        const latestById = new Map(latest.map((l) => [l.id, l]));
        if (latestById.get("station")?.state === "updating") {
          throw new BootstrapError(503, "station update in progress");
        }
        const curLine = latestById.get(id);
        if (curLine?.state === "updating" || isRuntimeReady(curLine)) {
          this.#triggerErrors.delete(id);
          continue;
        }
        this.#triggerErrors.set(id, "install_refused");
      }
    }
  }

  async #snapshot(persisted: BootstrapPersisted): Promise<BootstrapSnapshot> {
    const acceptAutoChats = this.#config.raw()?.acceptAutoChats === true;
    if (persisted.revision === 0) {
      return {
        revision: 0,
        completed_revision: 0,
        state: "idle",
        accept_auto_chats: acceptAutoChats,
        runtimes: {},
        error: null,
      };
    }

    const runtimes: Record<string, BootstrapRuntimeStatus> = {};
    if (persisted.runtimes.length > 0) {
      const u = this.#updates();
      if (u === null) {
        if (persisted.completed_revision < persisted.revision) {
          throw new BootstrapError(503, "updates unavailable");
        }
        for (const id of persisted.runtimes) {
          runtimes[id] = { state: "pending", version: null, error: null };
        }
      } else {
        const lines = readBootstrapLines(u);
        if (persisted.completed_revision < persisted.revision && !updatesChecked(lines)) {
          throw new BootstrapError(503, "updates initializing");
        }
        const byId = new Map(lines.map((l) => [l.id, l]));
        for (const id of persisted.runtimes) {
          const line = byId.get(id);
          const version = typeof line?.version === "string" && line.version.length > 0 ? line.version : null;
          if (line?.state === "updating") {
            this.#triggerErrors.delete(id);
            runtimes[id] = { state: "installing", version, error: null };
          } else if (line?.state === "failed") {
            runtimes[id] = { state: "failed", version, error: "install_failed" };
          } else if (line?.installed === true) {
            if (version !== null && line.repairable !== true && line.unusable !== true) {
              this.#triggerErrors.delete(id);
              runtimes[id] = { state: "installed", version, error: null };
            } else {
              runtimes[id] = { state: "failed", version, error: "runtime_unusable" };
            }
          } else if (this.#triggerErrors.has(id)) {
            runtimes[id] = { state: "failed", version, error: this.#triggerErrors.get(id)! };
          } else {
            runtimes[id] = { state: "pending", version, error: null };
          }
        }
      }
    }

    if (persisted.completed_revision >= persisted.revision) {
      return {
        revision: persisted.revision,
        completed_revision: persisted.completed_revision,
        state: "ready",
        accept_auto_chats: acceptAutoChats,
        runtimes,
        error: null,
      };
    }

    const allInstalled = persisted.runtimes.every((id) => runtimes[id]?.state === "installed");
    if (allInstalled) {
      const done: BootstrapPersisted = { ...persisted, completed_revision: persisted.revision };
      const saved = await this.#writePersistedMonotonic(done);
      if (saved.revision !== done.revision || saved.completed_revision !== done.completed_revision) {
        return this.#snapshot(saved);
      }
      this.#triggerErrors.clear();
      return {
        revision: saved.revision,
        completed_revision: saved.completed_revision,
        state: "ready",
        accept_auto_chats: acceptAutoChats,
        runtimes,
        error: null,
      };
    }

    const failedId = persisted.runtimes.find((id) => runtimes[id]?.state === "failed");
    if (failedId !== undefined) {
      return {
        revision: persisted.revision,
        completed_revision: persisted.completed_revision,
        state: "failed",
        accept_auto_chats: acceptAutoChats,
        runtimes,
        error: runtimes[failedId]!.error ?? "install_failed",
      };
    }

    return {
      revision: persisted.revision,
      completed_revision: persisted.completed_revision,
      state: "applying",
      accept_auto_chats: acceptAutoChats,
      runtimes,
      error: null,
    };
  }
}
