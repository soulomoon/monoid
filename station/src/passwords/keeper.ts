// In-memory keeper for third-party password-manager requests and grants.
// Holds one-time X25519 box private keys while requests are pending and opened secrets only in memory
// until used up, expired, or their chat is archived. Handovers carry boxes and grants memory-to-memory.
import type { LockState } from "../../../shared/lock.ts";
import { wall } from "../ops/fibers.ts";
import { hostAllowed } from "../secret-run/host.ts";
import {
  PASSWORD_KINDS,
  PASSWORD_MODES,
  PASSWORD_SEAL_INFO,
  PASSWORD_TAG,
  type PasswordDeny,
  type PasswordGrant,
  type PasswordKind,
  type PasswordMode,
  type PasswordRequest,
  type PasswordScope,
  type PasswordSecret,
  isPasswordProvider,
  newBoxPair,
  openSeal,
  passwordGrantContext,
  passwordValueOf,
  signedOk,
  signersOf,
} from "./crypto.ts";

export const PASSWORD_LASTS: Record<PasswordScope, number> = { once: 3600, hour: 3600, chat: 30 * 86400 };
const SLACK = 60;

export type HeldPassword = {
  request: PasswordRequest;
  grant: PasswordGrant;
  secret: PasswordSecret;
  uses: number;
  until?: number;
};

export type CarriedPasswords = {
  boxes: [string, string][];
  held: HeldPassword[];
};

export type PasswordKeeperDeps = {
  ended?(session: string): boolean;
};

function validHostPattern(h: unknown): h is string {
  return typeof h === "string" && h.trim() !== "" && !/\s/.test(h) && h === h.toLowerCase();
}

export class PasswordKeeper {
  readonly #boxes = new Map<string, Uint8Array>();
  readonly #held = new Map<string, HeldPassword>();
  readonly #heldBySession = new Map<string, Set<string>>();
  readonly #timers = new Map<string, () => void>();
  /// Unix seconds.
  readonly #now: () => number;
  readonly #d: PasswordKeeperDeps;

  constructor(now: () => number, d: PasswordKeeperDeps = {}) {
    this.#now = now;
    this.#d = d;
  }

  /// Create a one-time X25519 box for `id`; return its public half (`x25519:<hex>`).
  open(id: string): string {
    const { pub, priv } = newBoxPair();
    this.#boxes.set(id, priv);
    return pub;
  }

  hasBox(id: string): boolean {
    return this.#boxes.has(id);
  }

  dropBox(id: string): void {
    this.#boxes.delete(id);
  }

  /// Restore this request's in-memory box and grant if its surrounding database save rolls back.
  rollbackOnError<T>(id: string, run: () => T): T {
    const box = this.#boxes.get(id);
    const held = this.#held.get(id);
    try {
      return run();
    } catch (error) {
      if (this.#boxes.get(id) === box && this.#held.get(id) === held) throw error;
      this.#forget(id);
      if (held !== undefined) this.#hold(held);
      if (box === undefined) this.#boxes.delete(id);
      else this.#boxes.set(id, box);
      throw error;
    }
  }

  /// Verify a signed grant against `lock`, `request`, and `expectedSub` (the owner whose device must be on `lock` now),
  /// open its sealed secret, and return a commit closure.
  prepareAccept(lock: LockState, request: PasswordRequest, grant: PasswordGrant, expectedSub: string): string | (() => { error: string | null; held?: HeldPassword }) {
    const g = grant as any;
    if (g === null || typeof g !== "object" || g.v !== 1) return "a grant is {v: 1, …}";
    if (request.status !== "pending") return `the request is ${request.status}`;
    if (g.ws !== request.ws || g.request !== request.id || g.mode !== request.mode) return "the grant is not for this request as asked";
    if (!PASSWORD_MODES.includes(g.mode as PasswordMode)) return `unsupported mode ${String(g.mode)}`;
    if (typeof g.scope !== "string" || !Object.hasOwn(PASSWORD_LASTS, g.scope)) return "scope is once, hour or chat";
    if (request.timeout && g.scope !== "once" && g.timeout === undefined) return "this request needs an approval with its timeout; update the app";
    if (
      g.timeout !== undefined &&
      (g.timeout === null ||
        typeof g.timeout !== "object" ||
        !["idle", "fixed"].includes(g.timeout.kind) ||
        !Number.isSafeInteger(g.timeout.seconds) ||
        g.timeout.seconds < 1 ||
        g.timeout.seconds > PASSWORD_LASTS[g.scope as PasswordScope] ||
        g.scope === "once" ||
        !Number.isSafeInteger(g.at) ||
        g.exp !== g.at + g.timeout.seconds)
    ) {
      return "invalid grant timeout";
    }
    const now = this.#now();
    if (!Number.isSafeInteger(g.exp) || g.exp <= now || g.exp > now + PASSWORD_LASTS[g.scope as PasswordScope] + SLACK) {
      return "the grant's expiry is out of range for its scope";
    }
    if (!Array.isArray(g.hosts) || !g.hosts.every(validHostPattern)) return "the grant's hosts must be lowercase hostnames or *.domain patterns";
    if (g.mode === "proxy" && g.hosts.length === 0) return "a grant through the proxy names its hosts";
    if (request.hosts.length > 0 && !g.hosts.every((h: string) => request.hosts.includes(h) || (!h.startsWith("*.") && hostAllowed(h, request.hosts)))) {
      return "the grant's hosts must stay within the requested hosts";
    }
    if (!isPasswordProvider(g.provider) || typeof g.matchedName !== "string" || g.matchedName.trim() === "") {
      return "the grant must name a supported password provider (typed, bitwarden, 1password) and matched item";
    }
    const by = typeof g.sig?.key === "string" ? signersOf(lock, g.sig.key) : [];
    if (!by.some((s) => s.sub === expectedSub)) return "a password grant must be signed by a device of the owner currently on their lock";
    if (!signedOk(g, PASSWORD_TAG.grant)) return "the grant's signature is invalid";
    const box = this.#boxes.get(request.id);
    if (box === undefined) return "this station no longer holds the request's box (it restarted): ask again";
    let secret: PasswordSecret;
    try {
      secret = JSON.parse(Buffer.from(openSeal(box, g.secret, passwordGrantContext(request.ws, request.id), PASSWORD_SEAL_INFO)).toString("utf8"));
    } catch {
      return "the grant's secret does not open";
    }
    if (
      secret === null ||
      typeof secret !== "object" ||
      !PASSWORD_KINDS.includes(secret.kind as PasswordKind) ||
      typeof secret.name !== "string" ||
      secret.name.trim() === "" ||
      !isPasswordProvider(secret.provider) ||
      secret.provider !== g.provider ||
      passwordValueOf(secret) === null
    ) {
      return "the grant's secret has no usable value";
    }
    if (g.mode === "ssh" && secret.kind !== "ssh_key") return "an ssh grant requires an ssh_key item";
    if (request.kind && secret.kind !== request.kind) return `this request requires a ${request.kind} item`;
    const checked = structuredClone(grant);
    return () => {
      if (this.#boxes.get(request.id) !== box) return { error: "this station no longer holds the request's box (it restarted): ask again" };
      if (checked.exp <= this.#now()) return { error: "the grant's expiry is out of range for its scope" };
      this.#boxes.delete(request.id);
      const held: HeldPassword = {
        request: { ...request, status: "granted", matched: { provider: checked.provider, name: checked.matchedName, kind: secret.kind } },
        grant: checked,
        secret,
        uses: 0,
      };
      this.#hold(held);
      return { error: null, held };
    };
  }

  /// Verify a signed denial from a device of `expectedSub` currently on `lock`.
  verifyDeny(lock: LockState, request: PasswordRequest, deny: PasswordDeny, expectedSub: string): string | null {
    const d = deny as any;
    if (d === null || typeof d !== "object" || d.v !== 1) return "a denial is {v: 1, …}";
    if (request.status !== "pending") return `the request is ${request.status}`;
    if (d.ws !== request.ws || d.request !== request.id) return "the denial is not for this request";
    const by = typeof d.sig?.key === "string" ? signersOf(lock, d.sig.key) : [];
    if (!by.some((s) => s.sub === expectedSub)) return "a password denial must be signed by a device of the owner currently on their lock";
    if (!signedOk(d, PASSWORD_TAG.deny)) return "the denial's signature is invalid";
    return null;
  }

  #hold(h: HeldPassword): void {
    const id = h.request.id;
    this.#held.set(id, h);
    let set = this.#heldBySession.get(h.request.session);
    if (set === undefined) {
      set = new Set();
      this.#heldBySession.set(h.request.session, set);
    }
    set.add(id);
    this.#schedule(h);
  }

  #schedule(h: HeldPassword): void {
    const id = h.request.id;
    this.#timers.get(id)?.();
    const ms = Math.max(0, ((h.until ?? h.grant.exp) - this.#now()) * 1000);
    const stop = wall.after(ms, () => {
      const cur = this.#held.get(id);
      if (cur === undefined) return;
      if ((cur.until ?? cur.grant.exp) <= this.#now()) this.#forget(id);
      else this.#schedule(cur);
    });
    this.#timers.set(id, stop);
  }

  #forget(id: string): void {
    this.#timers.get(id)?.();
    this.#timers.delete(id);
    const h = this.#held.get(id);
    if (h !== undefined) {
      this.#held.delete(id);
      const set = this.#heldBySession.get(h.request.session);
      if (set !== undefined) {
        set.delete(id);
        if (set.size === 0) this.#heldBySession.delete(h.request.session);
      }
    }
  }

  /// Active grant for `session` and `id`, or null if missing, expired, or chat ended.
  get(session: string, id: string): HeldPassword | null {
    const h = this.#held.get(id);
    if (h === undefined || h.request.session !== session) return null;
    if ((h.until ?? h.grant.exp) <= this.#now() || this.#d.ended?.(session)) {
      this.#forget(id);
      return null;
    }
    return h;
  }

  /// Spend one use of `id` for `session` (single-use grants are removed on first spend; idle timeouts renew).
  spend(session: string, id: string): HeldPassword | null {
    const h = this.get(session, id);
    if (h === null) return null;
    h.uses++;
    if (h.grant.scope === "once") {
      this.#forget(id);
    } else if (h.grant.timeout?.kind === "idle") {
      const next = Math.min(this.#now() + h.grant.timeout.seconds, h.grant.at + PASSWORD_LASTS[h.grant.scope]);
      if (next > (h.until ?? h.grant.exp)) {
        h.until = next;
        this.#schedule(h);
      }
    }
    return h;
  }

  /// Whether `id` is still active during an in-flight command (single-use grants remain allowed for their active run).
  active(session: string, id: string, oneUseActive = false): boolean {
    if (this.#d.ended?.(session)) return false;
    if (oneUseActive) return true;
    return this.get(session, id) !== null;
  }

  /// Active grants held by `session`.
  forSession(session: string): HeldPassword[] {
    const ids = this.#heldBySession.get(session);
    if (ids === undefined) return [];
    const out: HeldPassword[] = [];
    for (const id of [...ids]) {
      const h = this.get(session, id);
      if (h !== null) out.push(h);
    }
    return out;
  }

  /// Drop all grants for an archived or deleted session.
  archive(session: string): void {
    const ids = this.#heldBySession.get(session);
    if (ids === undefined) return;
    for (const id of [...ids]) this.#forget(id);
  }

  /// Export boxes and grants for process handover.
  carried(): CarriedPasswords {
    return {
      boxes: [...this.#boxes].map(([id, priv]) => [id, Buffer.from(priv).toString("base64")]),
      held: [...this.#held.values()],
    };
  }

  /// Restore boxes and grants from predecessor process at handover.
  carry(c: CarriedPasswords): void {
    for (const [id, priv] of c.boxes ?? []) {
      if (!this.#boxes.has(id)) this.#boxes.set(id, new Uint8Array(Buffer.from(priv, "base64")));
    }
    for (const h of c.held ?? []) {
      if (!this.#held.has(h.request.id)) this.#hold(h);
    }
  }

  close(): void {
    for (const stop of this.#timers.values()) stop();
    this.#timers.clear();
  }
}
