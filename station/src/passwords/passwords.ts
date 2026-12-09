// Third-party password-manager requests, cards, grants, and command runs on the station.
// Completely separate from the built-in vault: the station keeps NO item listings and NO secret copies.
// Pending requests wait for approval on the person's device; approved grants hold the opened secret in memory only.
import { randomBytes } from "node:crypto";
import type { Clock } from "effect";
import type { DatabaseSync } from "node:sqlite";
import { resolve, sep } from "node:path";
import type { LockState } from "../../../shared/lock.ts";
import { Fibers } from "../ops/fibers.ts";
import { postCard } from "../sessions/card-place.ts";
import type { PartCards } from "../sessions/system-cards.ts";
import { starterOf } from "../sessions/starter.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import type { CardOutcomeSaver } from "../store/card-outbox.ts";
import type { SessionThread } from "../store/store.ts";
import { Proxy, placeholder } from "../secret-run/proxy.ts";
import { ACCOUNT_VAR, SECRET_VAR, runWithGrant } from "../secret-run/run.ts";
import {
  PASSWORD_KINDS,
  PASSWORD_MODES,
  type PasswordDeny,
  type PasswordGrant,
  type PasswordHistoryEntry,
  type PasswordKind,
  type PasswordMode,
  type PasswordRequest,
  type PasswordScope,
  type PasswordTimeout,
  type PasswordUseEntry,
  foldNoticeValue,
  passwordAccountOf,
  passwordFieldEnv,
  passwordFieldNotes,
  passwordValueOf,
} from "./crypto.ts";
import { type CarriedPasswords, type HeldPassword, PasswordKeeper } from "./keeper.ts";

const SCHEMA = `CREATE TABLE IF NOT EXISTS password_requests (
  id TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  session TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  at INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS password_requests_by_ws_owner ON password_requests (ws, owner, status, at DESC);
CREATE INDEX IF NOT EXISTS password_requests_by_ws_owner_at ON password_requests (ws, owner, at DESC);
CREATE INDEX IF NOT EXISTS password_requests_by_session ON password_requests (session, status);
CREATE INDEX IF NOT EXISTS password_requests_by_status_at ON password_requests (status, at);`;

const RUN_MS = 10 * 60_000;
const PENDING_SECS = 86400;
const MAX_USES_PER_REQUEST = 20;
const MAX_HISTORY_ROWS = 50;
/// How many requests past their day are let go a step (one read of `password_requests_by_status_at` each).
const DUE_PAGE = 64;
/// A sweep one of whose requests could not be let go (its card's outcome not saved) is tried again after this.
const DUE_RETRY_MS = 60_000;

const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulid(ms: number): string {
  let t = Math.max(0, Math.floor(ms));
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCK[t % 32]! + head;
    t = Math.floor(t / 32);
  }
  const rand = randomBytes(16);
  let tail = "";
  for (let i = 0; i < 16; i++) tail += CROCK[rand[i]! & 31]!;
  return head + tail;
}

const baseEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^(STILLFAIL_|ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_)/.test(e[0])));

export type PasswordsDeps = {
  db: DatabaseSync;
  data: string;
  home: () => string | null;
  now: () => number;
  cardOutcomes?: CardOutcomeSaver;
  proxy?: Proxy;
  hub: {
    store: {
      getSession(key: string): { workspace?: string | null; archivedAt?: number | null } | null;
      sessionWs?(session: string): string | null | undefined;
      starter(session: string): string | null;
      participants?(session: string): Map<string, string[]>;
      latestThread(session: string): SessionThread | null;
      latestThreadIfReady?(session: string): SessionThread | null | undefined;
      sessionThreadById(session: string, thread: number): SessionThread | null;
      pendingCardHeader(thread: number): [{ ts: string }, unknown] | null;
      pendingCardHeaderIfReady?(thread: number): [{ ts: string }, unknown] | null | undefined;
      insertMessage(m: Record<string, unknown>): readonly unknown[];
      withdrawCard(agent: string, thread: number, ts: string): boolean;
      restateCard(agent: string, thread: number, ts: string, card: (was: any) => any): boolean;
      subscribe(f: (c: { type: string; key?: string }) => void): void;
      notePasswordRequestsTable?(): void;
    };
    prepareLatestThreads?: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null;
    prepareCardPosts?: ((threads: readonly number[], signal?: AbortSignal) => Promise<void>) | null;
    chat(connect: string): { post(where: { channel: string; threadTs: string }, text: string, files: never[]): Promise<string> };
    shared(thread: number, n: number, session: string, text: string): void;
    notify(session: string, text: string): void;
    /// The email a platform said of a session's starter (hub.ts `memberEmailOf`, sessions/starter.ts).
    memberEmailOf?(session: string): string | null;
    /// The hub's clock: a pending request's day is waited on it (none: let go only as it is read).
    clock?: Clock.Clock;
    /// Told which password cards still wait on a request here (sessions/system-cards.ts).
    systemCards?: PartCards;
  };
  title?: (session: string) => string | null;
};

export type AskPasswordParams = {
  name?: string;
  uri?: string;
  kind?: string;
  reason: string;
  command?: string;
  mode?: string;
  hosts?: string[];
  env?: string;
  timeout?: PasswordTimeout;
  person?: string;
};

export type RunPasswordParams = {
  grant: string;
  command: string;
  env?: string;
  cwd?: string;
  timeout?: number;
  workspace: string;
};

function validEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function validHostPattern(h: string): boolean {
  return h.length > 0 && !/\s/.test(h) && h === h.toLowerCase();
}

function resolveCwd(workspace: string, sub?: string): string {
  const root = resolve(workspace);
  if (!sub || sub.trim() === "") return root;
  const target = resolve(root, sub);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error("cwd must stay inside your workspace directory");
  }
  return target;
}

export class Passwords {
  readonly #d: PasswordsDeps;
  readonly #keeper: PasswordKeeper;
  readonly proxy: Proxy;
  readonly #ownsProxy: boolean;
  readonly #listeners = new Set<(r: PasswordRequest) => void>();
  readonly #fibers: Fibers | null;
  /// The day of the request pending longest, waited on: when it ends (ms) and how it is called off.
  #due: { at: number; cancel: () => void } | null = null;

  constructor(deps: PasswordsDeps) {
    this.#d = deps;
    deps.db.exec(SCHEMA);
    deps.hub.store.notePasswordRequestsTable?.();
    this.#keeper = new PasswordKeeper(() => Math.floor(deps.now() / 1000), {
      ended: (session) => {
        const s = deps.hub.store.getSession(session);
        return s === null || s.archivedAt !== null && s.archivedAt !== undefined;
      },
    });
    if (deps.proxy !== undefined) {
      this.proxy = deps.proxy;
      this.#ownsProxy = false;
    } else {
      this.proxy = new Proxy(`${deps.data}/passwords-proxy`, () => deps.now());
      this.#ownsProxy = true;
    }
    deps.hub.store.subscribe((change) => {
      if (!change.key) return;
      const ended =
        change.type === "archived" ||
        change.type === "deleted" ||
        (change.type === "session" && (() => {
          const s = deps.hub.store.getSession(change.key!);
          return s === null || (s.archivedAt !== null && s.archivedAt !== undefined);
        })());
      if (!ended) return;
      this.#keeper.archive(change.key);
      const rows = this.#d.db
        .prepare(
          "SELECT id, status, body FROM password_requests WHERE session = ? AND (status = 'pending' OR (status = 'withdrawn' AND json_extract(body, '$.archivePendingNotify') = 1))",
        )
        .all(change.key) as { id: string; status: string; body: string }[];
      for (const row of rows) {
        this.#keeper.dropBox(row.id);
        if (row.status === "withdrawn") {
          const upd = this.#d.db
            .prepare("UPDATE password_requests SET body = json_remove(body, '$.archivePendingNotify') WHERE id = ? AND json_extract(body, '$.archivePendingNotify') = 1")
            .run(row.id);
          if (Number(upd.changes) !== 1) continue;
          try {
            const parsed = JSON.parse(row.body) as PasswordRequest & { archivePendingNotify?: unknown };
            delete parsed.archivePendingNotify;
            this.#closeCard(parsed, true);
            this.#emit(parsed);
          } catch {
            // ignore corrupt body
          }
        }
      }
      this.#arm();
    });
    this.#fibers = deps.hub.clock === undefined ? null : new Fibers("passwords", deps.hub.clock);
    deps.hub.systemCards?.holds("password", (card) => this.#get(card.request.id)?.status === "pending");
    // (once the station has taken up what the process before left: those past their day let go quietly, then armed)
    if (deps.hub.systemCards) deps.hub.systemCards.onStart(() => this.#letGo());
    else this.#arm();
  }

  /// The day of the request pending longest waited on, so one nobody reads is let go as it ends (its card closed,
  /// its agent told), not left waiting for ever.
  #arm(retry = 0): void {
    if (this.#fibers === null || this.#d.hub.systemCards?.started === false) return;
    const row = this.#d.db.prepare("SELECT at FROM password_requests WHERE status = 'pending' ORDER BY at LIMIT 1").get() as { at: number } | undefined;
    // (let go once more than its day old: `#expired`)
    const at = row === undefined ? null : Math.max((row.at + PENDING_SECS + 1) * 1000, this.#d.now() + retry);
    if (this.#due !== null && this.#due.at === at) return;
    this.#due?.cancel();
    this.#due = null;
    if (at === null) return;
    // timer: a deadline (a pending request's 24 h)
    const cancel = this.#fibers.after(at - this.#d.now(), () => {
      this.#due = null;
      this.#letGo();
    });
    this.#due = { at, cancel };
  }

  /// The requests past their day let go, a page at a time; then the next day waited on.
  #letGo(): void {
    let failed = false;
    for (;;) {
      const nowSec = Math.floor(this.#d.now() / 1000);
      const rows = this.#d.db
        .prepare("SELECT body FROM password_requests WHERE status = 'pending' AND at < ? ORDER BY at LIMIT ?")
        .all(nowSec - PENDING_SECS, DUE_PAGE) as { body: string }[];
      let gone = 0;
      for (const row of rows) {
        try {
          this.#expire(JSON.parse(row.body) as PasswordRequest, nowSec);
          gone++;
        } catch {
          failed = true;
        }
      }
      if (rows.length < DUE_PAGE || gone === 0) break;
    }
    this.#arm(failed ? DUE_RETRY_MS : 0);
  }

  #expired(r: PasswordRequest, nowSec: number): boolean {
    return r.status === "pending" && nowSec - r.at > PENDING_SECS;
  }

  /// A request nobody decided within a day: let go, its card closed and its agent told.
  #expire(req: PasswordRequest, nowSec: number): void {
    const expired: PasswordRequest = { ...req, status: "expired", decidedAt: nowSec };
    this.#closeCard(expired, true, () => this.#save(expired));
    this.#keeper.dropBox(req.id);
    this.#emit(expired);
    // (as the station starts, quietly: SystemCards.start)
    if (!this.#d.hub.systemCards?.quiet) try {
      this.#d.hub.notify(expired.session, `Password manager request ${expired.id} (${expired.query}) expired: nobody approved it within a day. Ask again with password_use only if it is still needed.`);
    } catch {
      // The session is gone: nobody to tell.
    }
  }

  listen(fn: (r: PasswordRequest) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(r: PasswordRequest): void {
    for (const fn of this.#listeners) fn(r);
  }

  #save(r: PasswordRequest): void {
    this.#d.db
      .prepare(
        `INSERT INTO password_requests (id, ws, session, owner, status, at, body)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, body=excluded.body`,
      )
      .run(r.id, r.ws, r.session, r.owner, r.status, r.at, JSON.stringify(r));
  }

  #get(id: string): PasswordRequest | null {
    const row = this.#d.db.prepare("SELECT body FROM password_requests WHERE id = ?").get(id) as { body: string } | undefined;
    if (row === undefined) return null;
    try {
      return JSON.parse(row.body) as PasswordRequest;
    } catch {
      return null;
    }
  }

  /// Pending requests for `ownerEmail` in `ws` (expiring stale ones older than 24h).
  pending(ws: string, ownerEmail: string): PasswordRequest[] {
    const owner = ownerEmail.trim().toLowerCase();
    const nowSec = Math.floor(this.#d.now() / 1000);
    const rows = this.#d.db
      .prepare("SELECT body FROM password_requests WHERE ws = ? AND owner = ? AND status = 'pending' ORDER BY at DESC LIMIT 64")
      .all(ws, owner) as { body: string }[];
    const out: PasswordRequest[] = [];
    let expired = false;
    for (const row of rows) {
      let r: PasswordRequest;
      try {
        r = JSON.parse(row.body) as PasswordRequest;
      } catch {
        continue;
      }
      if (this.#expired(r, nowSec)) {
        this.#expire(r, nowSec);
        expired = true;
        continue;
      }
      if (!this.#keeper.hasBox(r.id)) {
        r.box = this.#keeper.open(r.id);
        this.#save(r);
      }
      out.push(r);
    }
    if (expired) this.#arm();
    return out;
  }

  /// Recent request/grant/use/deny/withdraw/expire history for `ownerEmail` in `ws` (newest first).
  history(ws: string, ownerEmail: string): PasswordHistoryEntry[] {
    const owner = ownerEmail.trim().toLowerCase();
    const rows = this.#d.db
      .prepare(`SELECT body FROM password_requests WHERE ws = ? AND owner = ? ORDER BY at DESC LIMIT ${MAX_HISTORY_ROWS}`)
      .all(ws, owner) as { body: string }[];
    const out: PasswordHistoryEntry[] = [];
    for (const row of rows) {
      let r: PasswordRequest;
      try {
        r = JSON.parse(row.body) as PasswordRequest;
      } catch {
        continue;
      }
      out.push({
        id: r.id,
        ws: r.ws,
        session: r.session,
        chat: r.chat,
        query: r.query,
        ...(r.uri ? { uri: r.uri } : {}),
        ...(r.kind ? { kind: r.kind } : {}),
        mode: r.mode,
        hosts: r.hosts,
        status: r.status,
        at: r.at,
        ...(r.decidedAt !== undefined ? { decidedAt: r.decidedAt } : {}),
        ...(r.matched?.provider ? { provider: r.matched.provider } : {}),
        ...(r.matched?.name ? { matchedName: r.matched.name } : {}),
        uses: Array.isArray(r.uses) ? r.uses : [],
      });
    }
    return out;
  }

  #recordUse(id: string, command: string, host?: string): void {
    const req = this.#get(id);
    if (req === null) return;
    const entry: PasswordUseEntry = {
      at: Math.floor(this.#d.now() / 1000),
      command: command.length > 500 ? command.slice(0, 500) : command,
      ...(host && host.trim() !== "" ? { host: host.trim() } : {}),
    };
    const next = [...(Array.isArray(req.uses) ? req.uses : []), entry].slice(-MAX_USES_PER_REQUEST);
    const updated: PasswordRequest = { ...req, uses: next };
    this.#save(updated);
    this.#emit(updated);
  }

  /// The person a request is for: `person` (an email) when named, someone who wrote in this chat from still.fail;
  /// else whoever started the chat (matches `station/src/vault/secrets.ts` `#personFor`).
  #personFor(session: string, person: string | undefined): string {
    const starter = (starterOf(this.#d.hub, session) ?? "").trim().toLowerCase();
    const named = (person ?? "").trim().toLowerCase();
    if (named === "" || (starter !== "" && named === starter)) {
      if (starter === "" || !starter.includes("@")) {
        throw new Error("cannot determine who should approve this request; pass person (their email)");
      }
      return starter;
    }
    const people = (this.#d.hub.store.participants?.(session).get(session) ?? [])
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.includes("@") && !p.includes(":"));
    if (people.includes(named)) return named;
    const who =
      people.length > 0
        ? `the people who wrote in it from still.fail: ${people.join(", ")}`
        : "no one has written in it from still.fail yet: ask them to write in this chat in the still.fail app, then name them";
    throw new Error(`${person} has not written in this chat: name one of ${who}; or leave person out for whoever started it.`);
  }

  /// Create a new `password_use` request and post its approval card in the chat.
  async ask(session: string, p: AskPasswordParams): Promise<string> {
    const name = (p.name ?? "").trim();
    const uri = (p.uri ?? "").trim();
    const query = name || uri;
    if (query === "") throw new Error("give name or uri so the person's device can look up the item");
    const kindRaw = (p.kind ?? "").trim();
    if (kindRaw !== "" && !PASSWORD_KINDS.includes(kindRaw as PasswordKind)) {
      throw new Error(`unsupported kind "${kindRaw}": use token, login, or ssh_key`);
    }
    const kind = kindRaw !== "" ? (kindRaw as PasswordKind) : undefined;
    const reason = (p.reason ?? "").trim();
    if (reason === "") throw new Error("reason is required: explain why you need this credential");
    const hosts = (p.hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (!hosts.every(validHostPattern)) throw new Error("hosts must be lowercase hostnames or *.domain patterns");
    const modeRaw = (p.mode ?? (hosts.length > 0 ? "proxy" : "env")).trim();
    if (!PASSWORD_MODES.includes(modeRaw as PasswordMode)) {
      throw new Error(`unsupported mode "${modeRaw}": use proxy, ssh, env, or file`);
    }
    const mode = modeRaw as PasswordMode;
    if (mode === "proxy" && hosts.length === 0) {
      throw new Error("mode proxy requires at least one host in hosts");
    }
    if (p.env !== undefined && p.env !== "" && !validEnvName(p.env)) {
      throw new Error(`invalid env variable name "${p.env}"`);
    }
    if (p.timeout !== undefined) {
      if (
        (p.timeout.kind !== "idle" && p.timeout.kind !== "fixed") ||
        !Number.isSafeInteger(p.timeout.seconds) ||
        p.timeout.seconds < 60 ||
        p.timeout.seconds > 30 * 86400
      ) {
        throw new Error("timeout must be {kind: 'idle'|'fixed', seconds: 60..2592000}");
      }
    }
    const ws = this.#d.hub.store.sessionWs?.(session) ?? this.#d.hub.store.getSession(session)?.workspace ?? this.#d.home();
    if (!ws) throw new Error("unknown workspace for this session");
    const owner = this.#personFor(session, p.person);
    const id = `p_${ulid(this.#d.now())}`;
    const box = this.#keeper.open(id);
    const at = Math.floor(this.#d.now() / 1000);
    const chat = this.#d.title?.(session) ?? session;
    const req: PasswordRequest = {
      id,
      ws,
      session,
      chat,
      owner,
      query,
      ...(uri ? { uri } : {}),
      ...(kind ? { kind } : {}),
      reason,
      ...(p.command ? { command: p.command } : {}),
      mode,
      hosts,
      ...(p.env ? { env: p.env } : {}),
      ...(p.timeout ? { timeout: p.timeout } : {}),
      box,
      at,
      status: "pending",
    };
    const latest = this.#d.hub.store.latestThread(session);
    if (latest !== null) {
      const card = {
        type: "password",
        assignee: owner,
        password: {
          request: id,
          ws,
          query,
          ...(uri ? { uri } : {}),
          ...(kind ? { kind } : {}),
          reason,
          ...(p.command ? { command: p.command } : {}),
          mode,
          hosts,
          ...(p.env ? { env: p.env } : {}),
          ...(p.timeout ? { timeout: p.timeout } : {}),
          owner,
          box,
        },
      };
      const label = uri && name ? `${name} (${uri})` : query;
      const posted = await postCard(this.#d.hub, session, latest, tr(stationLang(), "station.password.card.title", { label, reason }), card, null);
      if (posted !== null) {
        req.thread = latest.thread.id;
        req.cardTs = posted;
      }
    }
    this.#save(req);
    this.#emit(req);
    this.#arm();
    return JSON.stringify({
      request: id,
      status: "pending",
      owner,
      query,
      mode,
      hosts,
      note: "Approval card sent. End your turn with need_human and wait for approval; do not poll.",
    });
  }

  /// Accept a signed grant from the owner's device on `lock`.
  grant(lock: LockState, viewerWorkspace: string, viewerSub: string, viewerEmail: string, grant: PasswordGrant): string | null {
    const id = typeof grant?.request === "string" ? grant.request : "";
    const req = this.#get(id);
    if (req === null || req.ws !== viewerWorkspace) return "no such password request";
    if (req.owner !== viewerEmail.trim().toLowerCase()) return "only the requested person can approve this password request";
    const nowSec = Math.floor(this.#d.now() / 1000);
    if (this.#expired(req, nowSec)) {
      this.#expire(req, nowSec);
      this.#arm();
      return "the request is expired";
    }
    const prepared = this.#keeper.prepareAccept(lock, req, grant, viewerSub);
    if (typeof prepared === "string") return prepared;
    let committed!: { error: string | null; held?: HeldPassword };
    let updated!: PasswordRequest;
    this.#keeper.rollbackOnError(req.id, () => {
      committed = prepared();
      if (committed.error !== null || !committed.held) return;
      updated = { ...committed.held.request, decidedAt: nowSec };
      this.#closeCard(updated, true, () => this.#save(updated), {
        scope: committed.held.grant.scope,
        timeout: committed.held.grant.timeout,
      });
    });
    if (committed.error !== null || !committed.held) return committed.error ?? "failed to hold grant";
    this.#emit(updated);
    this.#arm();
    const account = passwordAccountOf(committed.held.secret);
    const details = [
      `Password manager request ${updated.id} was approved (${updated.matched?.provider}: ${updated.matched?.name}).`,
      `Use password_run with grant="${updated.id}" (mode: ${grant.mode}${grant.hosts.length ? `, hosts: ${grant.hosts.join(", ")}` : ""}).`,
      ...(grant.mode === "proxy" ? [`Placeholder in ${req.env ?? SECRET_VAR}: ${placeholder(updated.id)}`] : []),
      ...(account !== null ? [`Username in ${ACCOUNT_VAR}: ${foldNoticeValue(account)}`] : []),
      ...passwordFieldNotes(committed.held.secret, grant.mode),
    ].join("\n");
    this.#d.hub.notify(updated.session, details);
    return null;
  }

  /// Record a signed denial from the owner's device on `lock`.
  deny(lock: LockState, viewerWorkspace: string, viewerSub: string, viewerEmail: string, deny: PasswordDeny): string | null {
    const id = typeof deny?.request === "string" ? deny.request : "";
    const req = this.#get(id);
    if (req === null || req.ws !== viewerWorkspace) return "no such password request";
    if (req.owner !== viewerEmail.trim().toLowerCase()) return "only the requested person can deny this password request";
    const err = this.#keeper.verifyDeny(lock, req, deny, viewerSub);
    if (err !== null) return err;
    const updated: PasswordRequest = { ...req, status: "denied", decidedAt: Math.floor(this.#d.now() / 1000) };
    this.#closeCard(updated, true, () => this.#save(updated));
    this.#keeper.dropBox(req.id);
    this.#emit(updated);
    this.#arm();
    const reason = typeof deny.reason === "string" && deny.reason.trim() ? `: ${deny.reason.trim()}` : "";
    this.#d.hub.notify(updated.session, `Password manager request ${updated.id} (${updated.query}) was denied${reason}.`);
    return null;
  }

  /// Withdraw an undecided request of `session`, closing its card.
  cancel(session: string, requestId: string): string {
    const req = this.#get(requestId);
    if (req === null || req.session !== session) throw new Error(`no such password request ${requestId} for this chat`);
    if (req.status !== "pending") throw new Error(`password request ${requestId} is already ${req.status}`);
    const updated: PasswordRequest = { ...req, status: "withdrawn", decidedAt: Math.floor(this.#d.now() / 1000) };
    this.#closeCard(updated, true, () => this.#save(updated));
    this.#keeper.dropBox(req.id);
    this.#emit(updated);
    this.#arm();
    return JSON.stringify({ request: req.id, status: "withdrawn" });
  }

  /// Run a shell command with an active password grant using the shared generic `runWithGrant` layer.
  async run(session: string, p: RunPasswordParams): Promise<string> {
    if (!p.grant || !p.command.trim()) throw new Error("grant and command are required");
    if (p.env !== undefined && p.env !== "" && !validEnvName(p.env)) throw new Error(`invalid env variable name "${p.env}"`);
    const cwd = resolveCwd(p.workspace, p.cwd);
    if (!this.#isDbGrantActive(p.grant, session)) {
      throw new Error(`no active password grant ${p.grant} for this chat (expired, already used, or station restarted); call password_use again`);
    }
    const held = this.#keeper.spend(session, p.grant);
    if (held === null) {
      throw new Error(`no active password grant ${p.grant} for this chat (expired, already used, or station restarted); call password_use again`);
    }
    const value = passwordValueOf(held.secret);
    if (value === null) throw new Error("the grant holds no usable secret value");
    const timeoutMs = p.timeout !== undefined && Number.isSafeInteger(p.timeout) ? Math.min(Math.max(1, p.timeout), 3600) * 1000 : RUN_MS;
    const envVar = p.env ?? held.request.env;
    const isOnce = held.grant.scope === "once";
    const deliveredValue = held.grant.mode === "file" ? Buffer.from(value, "utf8").toString("base64") : value;
    const extra = passwordFieldEnv(held.secret, held.grant.mode);
    const ran = await runWithGrant(
      {
        id: held.request.id,
        mode: held.grant.mode,
        hosts: held.grant.hosts,
        value: deliveredValue,
        account: passwordAccountOf(held.secret),
        extraEnv: extra.env,
        extraHidden: extra.hidden,
      },
      { command: p.command, cwd, timeoutMs, ...(envVar ? { env: envVar } : {}) },
      this.proxy,
      baseEnv(),
      (host) => this.#recordUse(held.request.id, p.command, host),
      () => this.#keeper.active(session, held.request.id, isOnce) && this.#isDbGrantActive(held.request.id, session),
    );
    const status = ran.timedOut ? "timed out" : ran.signal ? `signal ${ran.signal}` : `exit ${ran.code ?? "error"}`;
    const body = ran.output.trimEnd();
    return body ? `[${status}]\n${body}` : `[${status}]`;
  }

  #isDbBoxPending(id: string): boolean {
    const row = this.#d.db
      .prepare("SELECT status, session FROM password_requests WHERE id = ?")
      .get(id) as { status: string; session: string } | undefined;
    if (row === undefined || row.status !== "pending") return false;
    const s = this.#d.hub.store.getSession(row.session);
    return s !== null && (s.archivedAt === null || s.archivedAt === undefined);
  }

  #isDbGrantActive(id: string, session: string): boolean {
    const row = this.#d.db
      .prepare("SELECT status, session, json_extract(body, '$.revokedAt') AS revoked_at FROM password_requests WHERE id = ?")
      .get(id) as { status: string; session: string; revoked_at: unknown } | undefined;
    if (row === undefined) return false;
    if (row.session !== session || row.status !== "granted") return false;
    if (row.revoked_at !== null && row.revoked_at !== undefined) return false;
    const s = this.#d.hub.store.getSession(session);
    return s !== null && (s.archivedAt === null || s.archivedAt === undefined);
  }

  #closeCard(
    req: PasswordRequest,
    close: boolean,
    save?: () => void,
    granted?: { scope?: PasswordScope; timeout?: PasswordTimeout },
  ): void {
    if (req.thread === undefined || req.cardTs === undefined) {
      save?.();
      return;
    }
    const outcome: Record<string, unknown> = {
      status: req.status,
      ...(req.matched ? { matched: req.matched } : {}),
      ...(req.status === "granted" && granted?.scope ? { scope: granted.scope } : {}),
      ...(req.status === "granted" && granted?.timeout ? { timeout: granted.timeout } : {}),
    };
    if (this.#d.cardOutcomes) {
      this.#d.cardOutcomes.save({ thread: req.thread, ts: req.cardTs, agent: req.session, field: "password", close, outcome }, () => {
        save?.();
      });
    } else {
      save?.();
      if (close) this.#d.hub.store.withdrawCard(req.session, req.thread, req.cardTs);
    }
  }

  carried(): CarriedPasswords {
    return this.#keeper.carried();
  }

  carry(c: CarriedPasswords): void {
    const boxes = (c.boxes ?? []).filter(([id]) => typeof id === "string" && id !== "" && this.#isDbBoxPending(id));
    const held = (c.held ?? []).filter((item) => {
      const id = item?.request?.id;
      const sess = item?.request?.session;
      return typeof id === "string" && id !== "" && typeof sess === "string" && sess !== "" && this.#isDbGrantActive(id, sess);
    });
    this.#keeper.carry({ boxes, held });
  }

  async close(): Promise<void> {
    this.#due = null;
    await this.#fibers?.close();
    this.#keeper.close();
    if (this.#ownsProxy) this.proxy.close();
  }
}
