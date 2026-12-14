// What the station holds of the secrets agents use (keeper): for each request still waiting, the private
// half of the box its secret is to be sealed to; for each grant, the opened secret, until it is used up, runs out or
// its chat is archived; and for each item its owner approved for all their chats here (`mine`), one shared grant of the
// station's own (`#pool`), tied to no chat, that their other chats take theirs from until it runs out. Only in memory: no secret is written to disk or logged, and a restart forgets the vaults'
// grants (the agent asks again); a handover to the next process (an update) carries them over, from memory to memory
// (`carried`, `carry`). The plain library's grants are told to `kept` (secrets.ts writes down all but the
// value, which the station's store holds anyway, and gives them back after a restart).
// Whether a grant may be taken is decided here, from the grant itself: who signed it (a member of the vault, by a
// device in the lock), that it answers the request as asked, and that it stays within what the item allows.
import type { LockState } from "../../../shared/lock.ts";
import { wall } from "../ops/fibers.ts";
import { type CrossListing, type Grant, type Item, type Mode, type Request, type Scope, type Vault, TAG, allows, grantContext, newBoxPair, openSeal, signedOk, signersOf } from "./crypto.ts";

/// The longest a grant may last, by its scope (seconds), with a minute's slack for the clocks of phone and station. A
/// chat's ends when the chat is archived; 30 days at most, should it never be.
export const LASTS: Record<Scope, number> = { once: 3600, hour: 3600, chat: 30 * 86400 };
const SLACK = 60;

/// An item's secret as the app seals it into a grant: its kind, name and fields.
export type Secret = { kind: string; name: string; fields: Record<string, string> };

/// `mineRev`: of a grant approved for all its owner's chats (`grant.mine`, one reused from it too), the last row of
/// `vault_mine_ended` there was as it was approved (store.ts MINE_ENDED_SCHEMA); none: shared with no other chat.
/// `mineEnd`: of such a grant, when the approval it comes from ends at the latest (its `at` and LASTS.chat): no use
/// carries it or a grant reused from it past then.
export type Held = { request: Request; grant: Grant; secret: Secret; uses: number; until?: number; signer?: { sub: string; device: string; signKey: string }; mineRev?: number; mineEnd?: number };

/// What a keeper holds, as it goes over to the next station process at a handover: the boxes of the requests still
/// waiting (their private halves, base64), the grants held and the station's shared ones (`pool`; none from before).
export type Carried = { boxes: [string, string][]; held: Held[]; pool?: Held[] };

/// What a keeper is told of: whether a session's chat is over (archived or gone), where its grants are kept
/// across restarts (`save` each grant taken or used, `forget` each one gone), and when a held grant is actively
/// revoked (failed `current` check or session ended on recheck, distinct from normal expiry); whether the station's
/// shared grant `h` is still given by its item as listed now (`fits`: its modes, hosts and lasts; not so, it ends for good).
export type KeeperDeps = { ended?(session: string): boolean; revoked?(h: Held): void; mineRev?(): number | null; fits?(h: Held): boolean; kept?: {
  save(h: Held): void; forget(h: Held): void; spendOnce?(h: Held): boolean | null;
  spendAgain?(h: Held): boolean | null; renew?(h: Held, until: number): number | false | null;
  current?(h: Held): { uses: number; until?: number } | false | null;
  expire?(h: Held, now: number): boolean | null;
} };

import { hostAllowed } from "../secret-run/host.ts";
export { hostAllowed };

/// The value a grant's secret is used as: a token's value, a login's password, an SSH key's private key, a file's
/// content (its bytes in base64), a sign-in's cookies.
export function valueOf(secret: Secret): string | null {
  const f = secret.fields ?? {};
  const v = secret.kind === "ssh_key" ? f.private_key : secret.kind === "login" ? f.password : secret.kind === "file" ? f.content : secret.kind === "browser" ? f.cookies : f.value;
  return typeof v === "string" && v !== "" ? v : null;
}

/// A login's account (not secret: its card shows it), given to commands beside the password; null for any other kind.
export function accountOf(secret: Secret): string | null {
  const u = secret.kind === "login" ? secret.fields?.username : undefined;
  return typeof u === "string" && u !== "" ? u : null;
}

export class Keeper {
  readonly #boxes = new Map<string, Uint8Array>();
  readonly #held = new Map<string, Held>();
  readonly #heldBySession = new Map<string, Set<string>>();
  readonly #heldOrder = new Map<string, number>();
  #nextHeldOrder = 0;
  readonly #timers = new Map<string, () => void>();
  /// The grants approved for all their owner's chats here, the station's own (no chat's): one an item, owner and mode.
  readonly #pool = new Map<string, Held>();
  readonly #poolTimers = new Map<string, () => void>();
  /// Unix seconds.
  readonly #now: () => number;
  readonly #d: KeeperDeps;

  constructor(now: () => number, d: KeeperDeps = {}) {
    this.#now = now;
    this.#d = d;
  }

  /// Restore this request's in-memory box and grant if its surrounding database transaction rolls back. The
  /// transaction also rolls back any `kept` writes, so restoring memory must not issue another database write.
  rollbackOnError<T>(id: string, run: () => T): T {
    const box = this.#boxes.get(id), held = this.#held.get(id), order = this.#heldOrder.get(id);
    try { return run(); }
    catch (error) {
      if (this.#boxes.get(id) === box && this.#held.get(id) === held) throw error;
      this.#timers.get(id)?.();
      this.#timers.delete(id);
      const current = this.#held.get(id);
      if (current !== undefined) {
        this.#held.delete(id);
        this.#removeFromSession(current.request.session, id);
        this.#heldOrder.delete(id);
      }
      if (held !== undefined) {
        this.#held.set(id, held);
        this.#heldOrder.set(id, order!);
        const ids = [...(this.#heldBySession.get(held.request.session) ?? []), id];
        ids.sort((a, b) => this.#heldOrder.get(a)! - this.#heldOrder.get(b)!);
        this.#heldBySession.set(held.request.session, new Set(ids));
        this.#schedule(held);
      }
      if (box === undefined) this.#boxes.delete(id);
      else this.#boxes.set(id, box);
      throw error;
    }
  }

  #hold(h: Held) {
    this.#put(h);
    this.#schedule(h);
    this.#d.kept?.save(h);
  }

  // A replacement keeps its position in #held, including when it moves to another session.
  #put(h: Held) {
    const id = h.request.id;
    const previous = this.#held.get(id);
    const session = h.request.session;
    if (previous === undefined) this.#heldOrder.set(id, this.#nextHeldOrder++);
    this.#held.set(id, h);
    if (previous?.request.session === session) return;
    if (previous !== undefined) this.#removeFromSession(previous.request.session, id);
    const ids = this.#heldBySession.get(session);
    if (ids === undefined) {
      this.#heldBySession.set(session, new Set([id]));
    } else if (previous === undefined) {
      ids.add(id);
    } else {
      const order = this.#heldOrder.get(id)!;
      const sorted = new Set<string>();
      let inserted = false;
      for (const other of ids) {
        if (!inserted && this.#heldOrder.get(other)! > order) { sorted.add(id); inserted = true; }
        sorted.add(other);
      }
      if (!inserted) sorted.add(id);
      this.#heldBySession.set(session, sorted);
    }
  }

  #removeFromSession(session: string, id: string) {
    const ids = this.#heldBySession.get(session);
    if (ids === undefined) return;
    ids.delete(id);
    if (ids.size === 0) this.#heldBySession.delete(session);
  }

  #schedule(h: Held, delay?: number) {
    const id = h.request.id;
    const old = this.#timers.get(id);
    if (old !== undefined) old();
    const ms = delay ?? Math.max(0, ((h.until ?? h.grant.exp) - this.#now()) * 1000);
    const timer = wall.after(ms, () => {
      const current = this.#held.get(id);
      if (current === undefined) return;
      if (!this.#refresh(current)) return;
      if ((current.until ?? current.grant.exp) <= this.#now()) this.#expire(current);
      else this.#schedule(current);
    });
    this.#timers.set(id, timer);
  }

  #forget(id: string, persisted = true) {
    const timer = this.#timers.get(id);
    if (timer !== undefined) timer();
    this.#timers.delete(id);
    const h = this.#held.get(id);
    if (h !== undefined) {
      this.#held.delete(id);
      this.#removeFromSession(h.request.session, id);
      this.#heldOrder.delete(id);
      if (persisted) this.#d.kept?.forget(h);
    }
  }

  #refresh(h: Held): boolean {
    const current = this.#d.kept?.current?.(h);
    if (current === false) {
      // Another connection removed or replaced the durable grant, or its lock/vault/item was revoked.
      // Do not delete a newer durable record; notify listeners of revocation so active browser sign-ins evict at once.
      this.#forget(h.request.id, false);
      this.#d.revoked?.(h);
      return false;
    }
    if (current !== null && current !== undefined) {
      h.uses = Math.max(h.uses, current.uses);
      const previousUntil = h.until;
      if (current.until === undefined) delete h.until;
      else h.until = current.until;
      if (h.until !== previousUntil) this.#schedule(h);
    }
    return true;
  }

  /// Expire only the version that is still due; another station may have renewed it after our last read.
  #expire(h: Held): boolean {
    const id = h.request.id;
    for (let attempt = 0; attempt < 3; attempt++) {
      const removed = this.#d.kept?.expire?.(h, this.#now());
      if (removed === null || removed === undefined) { this.#forget(id); return true; }
      if (removed) { this.#forget(id, false); return true; }
      if (!this.#refresh(h)) return true;
      if ((h.until ?? h.grant.exp) > this.#now()) { this.#schedule(h); return false; }
    }
    // Keep the row and retry later if another writer keeps changing it.
    this.#schedule(h, 250);
    return true;
  }

  /// A box for request `id`'s secret: its public half, to be sealed to; the private half stays here.
  open(id: string): string {
    const { pub, priv } = newBoxPair();
    this.#boxes.set(id, priv);
    return pub;
  }

  /// Check and open a grant without changing the keeper. The returned operation takes it once, provided the box
  /// still belongs to this request and the grant has not expired. This lets callers verify the decision's database
  /// state under a write transaction without holding that writer during signature verification and decryption.
  prepareAccept(lock: LockState, vault: Vault, item: Item, request: Request, grant: Grant, expectedSub?: string): string | (() => string | null) {
    const g = grant as any;
    if (g === null || typeof g !== "object" || g.v !== 1) return "a grant is {v: 1, …}";
    // (approved for all its owner's chats: shared from the revocations there are before its item is read on, so one
    // written meanwhile ends it; none where they cannot be read)
    const rev = g.mine === true ? (this.#d.mineRev?.() ?? null) : null;
    if (request.status !== "pending") return `the request is ${request.status}`;
    if (g.ws !== request.ws || g.request !== request.id || g.vault !== request.vault || g.item !== request.item || g.mode !== request.mode) return "the grant is not for this request as asked";
    if (vault.id !== request.vault || item.id !== request.item || item.deleted || item.listing === undefined) return "the item is not one agents may ask for";
    if (!item.listing.modes.includes(g.mode as Mode)) return `the item is not given by ${g.mode}`;
    if (typeof g.scope !== "string" || !Object.hasOwn(LASTS, g.scope)) return "scope is once, hour or chat";
    if (request.timeout && g.scope !== "once" && g.timeout === undefined) return "this request needs an approval with its timeout; update the app";
    if (g.timeout !== undefined && (g.timeout === null || typeof g.timeout !== "object" || !["idle", "fixed"].includes(g.timeout.kind) || !Number.isSafeInteger(g.timeout.seconds) || g.timeout.seconds < 1 || g.timeout.seconds > LASTS[g.scope as Scope] || g.scope === "once" || !Number.isSafeInteger(g.at) || g.exp !== g.at + g.timeout.seconds)) return "invalid grant timeout";
    const lasts = item.listing.lasts ?? vault.lasts;
    if (!allows(lasts, g.scope)) return `the item is granted for ${lasts} at most`;
    const now = this.#now();
    if (!Number.isSafeInteger(g.exp) || g.exp <= now || g.exp > now + LASTS[g.scope as Scope] + SLACK) return "the grant's expiry is out of range for its scope";
    if (!Array.isArray(g.hosts) || !g.hosts.every((h: unknown) => typeof h === "string" && (item.listing!.hosts.includes(h) || (!h.startsWith("*.") && hostAllowed(h, item.listing!.hosts))))) {
      return "the grant's hosts are not all the item's";
    }
    if (g.mode === "proxy" && g.hosts.length === 0) return "a grant through the proxy names its hosts";
    if (g.mode === "browser" && g.hosts.length === 0) return "a sign-in's grant names its sites (an app from before sign-ins sends none: update it)";
    const by = typeof g.sig?.key === "string" ? signersOf(lock, g.sig.key) : [];
    const matched = expectedSub !== undefined
      ? (vault.members.includes(expectedSub) ? by.find((s) => s.sub === expectedSub) : undefined)
      : by.find((s) => vault.members.includes(s.sub));
    if (matched === undefined) return "a grant is signed by a vault member's device in the lock";
    // For all its owner's chats on this station (`mine`): only as the station offered it (`mine`, or `mineAsk` once the
    // app has shared the item), for the item its owner shares so now, for the chat with a timeout, and approved by the vault's owner.
    if (g.mine !== undefined) {
      if (g.mine !== true) return "mine is true or absent";
      if (request.mine !== true && request.mineAsk !== true) return "this request was not offered for all your chats; approve it for this chat";
      if (item.listing.mine !== true || vault.scope === "workspace") return "the item is not shared with its owner's chats";
      if (g.scope !== "chat" || g.timeout === undefined) return "an approval for all your chats is for the chat, with a timeout";
      if (matched.sub !== vault.owner) return "only the vault's owner approves for all their chats";
    }
    if (!signedOk(g, TAG.grant)) return "the grant's signature is invalid";
    const box = this.#boxes.get(request.id);
    if (box === undefined) return "this station no longer holds the request's box (it restarted): ask again";
    let secret: Secret;
    try {
      secret = JSON.parse(Buffer.from(openSeal(box, g.secret, grantContext(request.ws, request.id))).toString("utf8"));
    } catch {
      return "the grant's secret does not open";
    }
    if (secret === null || typeof secret !== "object" || valueOf(secret) === null) return "the grant's secret has no value to use";
    const checked = structuredClone(grant);
    const signer = { sub: matched.sub, device: matched.device, signKey: g.sig.key as string };
    return () => {
      if (this.#boxes.get(request.id) !== box) return "this station no longer holds the request's box (it restarted): ask again";
      if (checked.exp <= this.#now()) return "the grant's expiry is out of range for its scope";
      this.#boxes.delete(request.id);
      const held: Held = { request: { ...request, status: "granted" }, grant: checked, secret, uses: 0, signer, ...(rev !== null ? { mineRev: rev } : {}) };
      this.#hold(held);
      if (checked.mine === true) this.#share(held);
      return null;
    };
  }

  /// The station's shared grant's key: an item, its owner and the mode it is given by.
  #poolKey(ws: string, vault: string, item: string, sub: string, mode: string): string {
    return [ws, vault, item, sub, mode].join("\0");
  }

  /// Approved for all its owner's chats (`h`, held for the chat that asked): the station keeps one of its own too, no
  /// chat's, until it runs out (fixed: its end; idle: its timeout from its last use, never past its approval's 30 days).
  /// One that lasts longer than the one there takes its place.
  #share(h: Held) {
    const mineEnd = h.grant.at + LASTS.chat;
    const shared: Held = { request: { ...h.request }, grant: structuredClone(h.grant), secret: structuredClone(h.secret), uses: 0, ...(h.signer ? { signer: { ...h.signer } } : {}), ...(h.mineRev !== undefined ? { mineRev: h.mineRev } : {}), mineEnd };
    const key = this.#poolKey(h.request.ws, h.request.vault, h.request.item, h.signer?.sub ?? "", h.grant.mode);
    const there = this.#pool.get(key);
    if (there !== undefined && (there.until ?? there.grant.exp) >= shared.grant.exp && this.#poolLive(key, there)) return;
    this.#pool.set(key, shared);
    this.#poolSchedule(key, shared);
  }

  #poolForget(key: string) {
    this.#poolTimers.get(key)?.();
    this.#poolTimers.delete(key);
    this.#pool.delete(key);
  }

  #poolSchedule(key: string, p: Held) {
    this.#poolTimers.get(key)?.();
    // timer: a deadline (the shared grant runs out then and its secret is let go)
    const stop = wall.after(Math.max(0, ((p.until ?? p.grant.exp) - this.#now()) * 1000), () => {
      if (this.#pool.get(key) === p && !this.#poolLive(key, p)) return;
      if (this.#pool.get(key) === p) this.#poolSchedule(key, p);
    });
    this.#poolTimers.set(key, stop);
  }

  /// Whether the station's shared grant `p` is still good: not run out (nor its approval's 30 days, `mineEnd`), its
  /// signer, vault and lock as they were, its item still shared with its owner's chats (`kept.current`, which says it is
  /// no longer so by dropping `mine`) and listed so it gives it (`fits`); else it is let go, for good.
  #poolLive(key: string, p: Held): boolean {
    const now = this.#now();
    const ok = (p.until ?? p.grant.exp) > now && (p.mineEnd === undefined || now < p.mineEnd)
      && this.#d.kept?.current?.(p) !== false && p.grant.mine === true && this.#d.fits?.(p) !== false;
    if (!ok) this.#poolForget(key);
    return ok;
  }

  /// The station's shared grant of `ws`'s `vault` and `item` its owner (`sub`) approved for all their chats, by `mode`,
  /// that another chat of theirs may take theirs from as it is now: given to all of `hosts`, still good (not revoked or
  /// run out, its item listed so it gives it: `#poolLive`); else null.
  source(d: { ws: string; vault: string; item: string; mode: Mode; hosts: string[]; sub: string }): Held | null {
    const key = this.#poolKey(d.ws, d.vault, d.item, d.sub, d.mode);
    const p = this.#pool.get(key);
    if (p === undefined || p.signer?.sub !== d.sub || p.request.runOn !== undefined || p.request.cross !== undefined) return null;
    if (!d.hosts.every((x) => p.grant.hosts.includes(x) || (!x.startsWith("*.") && hostAllowed(x, p.grant.hosts)))) return null;
    if (!this.#poolLive(key, p)) return null;
    return p;
  }

  /// Holds for `request` (a chat of the same owner, `mine`) what `source` holds: its opened secret, its signer (so a
  /// revoked device or vault ends it as it ends the source), for the chat with the source's timeout. No signature and no
  /// seal: it was never sent. Idle, it lasts its timeout from now; fixed, until the source's end; never past 30 days.
  reuse(source: Held, request: Request): string | null {
    const s = source.grant;
    if (s.mine !== true || s.timeout === undefined || source.signer === undefined) return "not a grant for all its owner's chats";
    if (request.mode === "browse" || request.mode !== s.mode) return "not the grant's mode";
    const now = this.#now();
    const mineEnd = source.mineEnd ?? s.at + LASTS.chat;
    const end = s.timeout.kind === "idle" ? now + s.timeout.seconds : (source.until ?? s.exp);
    const exp = Math.min(end, mineEnd);
    if (exp <= now) return "the grant ran out";
    const grant = { v: 1, ws: request.ws, request: request.id, vault: request.vault, item: request.item, mode: s.mode, hosts: request.hosts ?? [], scope: "chat", exp, timeout: { ...s.timeout }, mine: true, secret: "", at: now } as unknown as Grant;
    this.#hold({ request: { ...request, status: "granted" }, grant, secret: structuredClone(source.secret), uses: 0, signer: { ...source.signer }, ...(source.mineRev !== undefined ? { mineRev: source.mineRev } : {}), mineEnd });
    return null;
  }

  /// Takes `grant` for `request` (of `item` in `vault`, as the lock has it now); why not, or null when taken.
  accept(lock: LockState, vault: Vault, item: Item, request: Request, grant: Grant, expectedSub?: string): string | null {
    const prepared = this.prepareAccept(lock, vault, item, request, grant, expectedSub);
    return typeof prepared === "string" ? prepared : prepared();
  }

  /// Check and open a cross-workspace personal secret grant without changing the keeper.
  /// `expectedSub` is the authenticated viewer's sub (whose email matches `request.owner`).
  prepareAcceptCross(lock: LockState, entry: CrossListing, request: Request, grant: Grant, expectedSub: string): string | (() => string | null) {
    const g = grant as any;
    if (g === null || typeof g !== "object" || g.v !== 1) return "a grant is {v: 1, …}";
    // (never for all its owner's chats across workspaces: refused here, as the Pion station does (host_vault locked.pion
    // `mine_refused` with no vault owner), not taken and stripped later)
    if (g.mine !== undefined && g.mine !== true) return "mine is true or absent";
    if (g.mine === true) {
      return request.mine !== true && request.mineAsk !== true
        ? "this request was not offered for all your chats; approve it for this chat"
        : "only the vault's owner approves for all their chats";
    }
    if (request.status !== "pending") return `the request is ${request.status}`;
    if (request.cross === undefined) return "not a cross-workspace request";
    if (g.ws !== request.ws || g.request !== request.id || g.vault !== request.vault || g.item !== request.item || g.mode !== request.mode) return "the grant is not for this request as asked";
    if (g.sourceWs !== request.cross.workspace || entry.sourceWs !== request.cross.workspace || entry.vault !== request.vault || entry.item !== request.item) {
      return "the grant's source workspace does not match the request";
    }
    if (!entry.listing.modes.includes(g.mode as Mode)) return `the item is not given by ${g.mode}`;
    if (typeof g.scope !== "string" || !Object.hasOwn(LASTS, g.scope)) return "scope is once, hour or chat";
    if (request.timeout && g.scope !== "once" && g.timeout === undefined) return "this request needs an approval with its timeout; update the app";
    if (g.timeout !== undefined && (g.timeout === null || typeof g.timeout !== "object" || !["idle", "fixed"].includes(g.timeout.kind) || !Number.isSafeInteger(g.timeout.seconds) || g.timeout.seconds < 1 || g.timeout.seconds > LASTS[g.scope as Scope] || g.scope === "once" || !Number.isSafeInteger(g.at) || g.exp !== g.at + g.timeout.seconds)) return "invalid grant timeout";
    const lasts = entry.listing.lasts ?? entry.vaultLasts;
    if (!allows(lasts, g.scope)) return `the item is granted for ${lasts} at most`;
    const now = this.#now();
    if (!Number.isSafeInteger(g.exp) || g.exp <= now || g.exp > now + LASTS[g.scope as Scope] + SLACK) return "the grant's expiry is out of range for its scope";
    if (!Array.isArray(g.hosts) || !g.hosts.every((h: unknown) => typeof h === "string" && (entry.listing.hosts.includes(h) || (!h.startsWith("*.") && hostAllowed(h, entry.listing.hosts))))) {
      return "the grant's hosts are not all the item's";
    }
    if (g.mode === "proxy" && g.hosts.length === 0) return "a grant through the proxy names its hosts";
    if (g.mode === "browser" && g.hosts.length === 0) return "a sign-in's grant names its sites (an app from before sign-ins sends none: update it)";
    const by = typeof g.sig?.key === "string" ? signersOf(lock, g.sig.key) : [];
    const matched = by.find((s) => s.sub === expectedSub);
    if (matched === undefined) return "a cross-workspace grant is signed by its owner's device in the lock";
    if (!signedOk(g, TAG.grant)) return "the grant's signature is invalid";
    const box = this.#boxes.get(request.id);
    if (box === undefined) return "this station no longer holds the request's box (it restarted): ask again";
    let secret: Secret;
    try {
      secret = JSON.parse(Buffer.from(openSeal(box, g.secret, grantContext(request.ws, request.id))).toString("utf8"));
    } catch {
      return "the grant's secret does not open";
    }
    if (secret === null || typeof secret !== "object" || valueOf(secret) === null) return "the grant's secret has no value to use";
    const checked = structuredClone(grant);
    const signer = { sub: matched.sub, device: matched.device, signKey: g.sig.key as string };
    return () => {
      if (this.#boxes.get(request.id) !== box) return "this station no longer holds the request's box (it restarted): ask again";
      if (checked.exp <= this.#now()) return "the grant's expiry is out of range for its scope";
      this.#boxes.delete(request.id);
      this.#hold({ request: { ...request, status: "granted" }, grant: checked, secret, uses: 0, signer });
      return null;
    };
  }

  /// Holds an item of the plain library for `request`, as its owner decided ( 不加锁的库): no seal and no
  /// signature, the secret read from the station's own store; the same limits as a grant's otherwise.
  /// `lasts`: the longest grant it is given for (the item's own, else its owner's for the library; none: any).
  hold(request: Request, d: { scope: Scope; hosts: string[]; listing: { modes: Mode[]; hosts: string[] }; lasts: Scope | null; timeout?: { kind: "idle" | "fixed"; seconds: number } }, secret: Secret): string | null {
    if (request.status !== "pending") return `the request is ${request.status}`;
    if (!Object.hasOwn(LASTS, d.scope)) return "scope is once, hour or chat";
    if (request.timeout && d.scope !== "once" && d.timeout === undefined) return "this request needs an approval with its timeout; update the app";
    if (!allows(d.lasts, d.scope)) return `the item is granted for ${d.lasts} at most`;
    if (d.timeout !== undefined && (d.timeout === null || typeof d.timeout !== "object" || !["idle", "fixed"].includes(d.timeout.kind) || !Number.isSafeInteger(d.timeout.seconds) || d.timeout.seconds < 1 || d.timeout.seconds > LASTS[d.scope] || d.scope === "once")) return "invalid grant timeout";
    if (request.mode === "browse") return "browse requests cannot be granted";
    if (!d.listing.modes.includes(request.mode)) return `the item is not given by ${request.mode}`;
    if (!d.hosts.every((h) => d.listing.hosts.includes(h) || (!h.startsWith("*.") && hostAllowed(h, d.listing.hosts)))) return "the hosts are not all the item's";
    if (request.mode === "proxy" && d.hosts.length === 0) return "given through the proxy, it names its hosts";
    if (request.mode === "browser" && d.hosts.length === 0) return "a sign-in's grant names its sites";
    if (valueOf(secret) === null) return "the item has no value to use";
    const now = this.#now();
    const grant = { v: 1, ws: request.ws, request: request.id, vault: request.vault, item: request.item, mode: request.mode, hosts: d.hosts, scope: d.scope, exp: now + (d.timeout?.seconds ?? LASTS[d.scope]), ...(d.timeout ? { timeout: d.timeout } : {}), secret: "", at: now } as unknown as Grant;
    this.#hold({ request: { ...request, status: "granted" }, grant, secret, uses: 0 });
    return null;
  }

  /// A grant kept from before a restart, given back.
  restore(h: Held) {
    this.#put(h);
    this.#schedule(h);
  }

  /// All it holds, for the next process (a handover).
  carried(): Carried {
    return { boxes: [...this.#boxes].map(([id, priv]) => [id, Buffer.from(priv).toString("base64")]), held: [...this.#held.values()], pool: [...this.#pool.values()] };
  }

  /// What the process before held (`carried`), held here too: what runs out or ends with its chat goes as ever.
  carry(c: Carried) {
    for (const [id, priv] of c.boxes ?? []) if (!this.#boxes.has(id)) this.#boxes.set(id, new Uint8Array(Buffer.from(priv, "base64")));
    for (const p of c.pool ?? []) {
      if (p.grant?.mine !== true || p.signer === undefined) continue;
      const key = this.#poolKey(p.request.ws, p.request.vault, p.request.item, p.signer.sub, p.grant.mode);
      const there = this.#pool.get(key);
      if (there !== undefined && (there.until ?? there.grant.exp) >= (p.until ?? p.grant.exp)) continue;
      const shared: Held = { ...p, mineEnd: Math.min(p.mineEnd ?? p.grant.at + LASTS.chat, p.grant.at + LASTS.chat) };
      this.#pool.set(key, shared);
      this.#poolSchedule(key, shared);
    }
    for (const h of c.held ?? []) {
      const current = this.#held.get(h.request.id);
      if (current === undefined) this.restore(h);
      else if (current.request.ws === h.request.ws && current.request.session === h.request.session
        && current.request.vault === h.request.vault && current.request.item === h.request.item
        && current.grant.scope === "once" && h.grant.scope === "once" && current.grant.mode === h.grant.mode
        && current.grant.at === h.grant.at && current.grant.exp === h.grant.exp) {
        // Either process may have used the same one-use grant after the new one read it from disk.
        current.uses = Math.max(current.uses, h.uses);
      }
    }
  }

  /// The grant `id` as `session` may use it now; else why not.
  usable(session: string, id: string): Held | string {
    const h = this.#held.get(id);
    if (h === undefined) return "no such grant here: secret_list shows the grants you hold (a restart of the station forgets them; ask again)";
    if (h.request.session !== session) return "this grant is another session's";
    if (!this.#refresh(h)) return "this grant was ended or changed: ask again";
    if ((h.until ?? h.grant.exp) <= this.#now()) {
      if (this.#expire(h)) return "this grant ran out: ask again";
    }
    if (this.#d.ended?.(session)) {
      this.#forget(id);
      return "this grant ended with its chat (archived): ask again";
    }
    if (h.grant.scope === "once" && h.uses > 0) return "this grant was for one use and is used: ask again";
    return h;
  }

  /// A command already admitted may use its one-use grant during that command, but not after expiry or archive.
  active(session: string, id: string): boolean {
    const h = this.#held.get(id);
    if (h === undefined || h.request.session !== session) return false;
    if (!this.#refresh(h)) return false;
    if ((h.until ?? h.grant.exp) <= this.#now() && this.#expire(h)) return false;
    if (this.#d.ended?.(session)) { this.#forget(id); return false; }
    return true;
  }

  /// One use of grant `id` begins (a command run with it).
  spend(id: string): boolean {
    const h = this.#held.get(id);
    if (h === undefined || (h.grant.scope === "once" && h.uses > 0)) return false;
    const previousUntil = h.until;
    const saved = h.grant.scope === "once" ? this.#d.kept?.spendOnce?.(h) : this.#d.kept?.spendAgain?.(h);
    // A conditional write can lose to another valid use. Leave the local grant available for a fresh check and retry.
    if (saved === false) return false;
    h.uses++;
    if (saved !== true) this.#d.kept?.save(h);
    if (h.until !== previousUntil) this.#schedule(h);
    return true;
  }

  /// A successful use extends an idle grant, provided it has not ended in the meantime; one approved for all its owner's
  /// chats, or reused from such, extends the station's shared one it comes from too, never past its approval's end.
  renew(session: string, id: string) {
    const h = this.usable(session, id);
    if (typeof h === "string" || h.grant.timeout?.kind !== "idle") return;
    const now = this.#now();
    if (h.grant.mine === true) {
      const key = this.#poolKey(h.request.ws, h.request.vault, h.request.item, h.signer?.sub ?? "", h.grant.mode);
      const p = this.#pool.get(key);
      if (p !== undefined && (p.request.id === h.request.id || p.request.id === h.request.reused) && p.grant.timeout?.kind === "idle" && this.#poolLive(key, p)) {
        p.until = Math.min(now + p.grant.timeout.seconds, p.mineEnd ?? p.grant.at + LASTS.chat);
        this.#poolSchedule(key, p);
      }
    }
    const until = Math.min(now + h.grant.timeout.seconds, h.mineEnd ?? Number.MAX_SAFE_INTEGER);
    const saved = this.#d.kept?.renew?.(h, until);
    if (saved === false) return;
    h.until = saved ?? until;
    this.#schedule(h);
    if (saved === undefined || saved === null) this.#d.kept?.save(h);
  }

  /// A request decided otherwise (denied, expired): its box is dropped.
  drop(id: string) {
    this.#boxes.delete(id);
    this.#forget(id);
  }

  /// A stale waiting box can be discarded without ending a grant already accepted for the request.
  discardBox(id: string) {
    this.#boxes.delete(id);
  }

  /// Whether `session` holds a grant here (used up or not).
  holds(session: string): boolean {
    return this.#heldBySession.has(session);
  }

  /// Whether a particular grant has already been accepted or restored.
  hasGrant(id: string): boolean {
    return this.#held.has(id);
  }

  /// `session`'s chat archived or gone: its grants end.
  end(session: string) {
    for (const id of [...(this.#heldBySession.get(session) ?? [])]) this.#forget(id);
  }

  /// The grants `session` holds that may still be used.
  held(session: string): Held[] {
    const result: Held[] = [];
    for (const id of [...(this.#heldBySession.get(session) ?? [])]) {
      const h = this.usable(session, id);
      if (typeof h !== "string") result.push(h);
    }
    return result;
  }

  /// Active grants `session` holds whose expiry has not elapsed and whose backing lock/vault/item is still valid,
  /// including already-spent `once` grants (for restoring Chrome passkeys across handover without changing `uses`).
  activeHeld(session: string): Held[] {
    const result: Held[] = [];
    for (const id of [...(this.#heldBySession.get(session) ?? [])]) {
      const h = this.#held.get(id);
      if (h === undefined || h.request.session !== session) continue;
      if (!this.#refresh(h)) continue;
      if (this.#d.ended?.(session)) {
        this.#forget(id);
        continue;
      }
      if ((h.until ?? h.grant.exp) <= this.#now()) {
        this.#expire(h);
        continue;
      }
      result.push(h);
    }
    return result;
  }

  /// Proactively re-checks held grants (in `ws`, or across all workspaces when omitted) against live lock/vault/item
  /// state, immediately evicting any revoked or ended grant (firing `revoked`) and expiring any due grant.
  recheck(ws?: string): Held[] {
    const evicted: Held[] = [];
    for (const [key, p] of [...this.#pool]) {
      if (ws !== undefined && p.request.ws !== ws) continue;
      this.#poolLive(key, p);
    }
    for (const h of [...this.#held.values()]) {
      if (ws !== undefined && h.request.ws !== ws && h.request.cross?.workspace !== ws) continue;
      if (this.#held.get(h.request.id) !== h) continue;
      if (!this.#refresh(h)) {
        evicted.push(h);
        continue;
      }
      if (this.#d.ended?.(h.request.session)) {
        this.#forget(h.request.id);
        this.#d.revoked?.(h);
        evicted.push(h);
        continue;
      }
      if ((h.until ?? h.grant.exp) <= this.#now()) this.#expire(h);
    }
    return evicted;
  }

  /// Whether request `id` still has its box here.
  waiting(id: string): boolean {
    return this.#boxes.has(id);
  }
}
