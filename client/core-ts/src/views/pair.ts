// Approving a new device face to face ( 新设备; the exchange is src/pair.ts), both ends, with no
// cloud between them: the new device dials its person's trusted devices straight (iroh, PAIR_ALPN, the ids its lock
// names), each that answers shows a fresh code, and the code typed on the new device lets the one showing it sign it in.
//
// A trusted device (an app whose key the lock names): takes the connection on its main endpoint (mesh-wire.ts `takes`),
// checks what it is asked (each workspace's member credential, with the cloud keys of the lock as checked here; that
// this device approves there, for that person), shows the code (`lockPrompts` `pairing`, wherever the person is) and
// signs a `device` entry in each of those workspaces once the new device proves it typed it; turned away (`lockPrompt.
// deny`), after PAIR_TRIES wrong codes, or PAIR_WAIT_MS after it showed the code (wrong ones do not put it off), it signs
// nothing. Its prompt closed (`lockPrompt.hide`), it is no longer shown and the code still holds: a person closes it
// once they have read the code.
//
// Someone made a member after the lock was turned on is in none of its entries: the cloud says they are a member, and
// nothing signs that as it happens (a web page may add them; they may not have signed in yet). An owner's or admin's
// device shows the code for their first device all the same, and the code typed makes them a member of the lock as it
// signs that device in (2026-11-06: a colleague added to a workspace in security mode asked, and no device anywhere
// showed a code: 「他请求安全码根本跳不出来」).
//
// A new device (`lock.pair`, its waiting page): dials them all, and once one or more show a code, proves the code typed
// (`lock.pairCode`) to each; the one whose code it was approves it. `me.pair` says how far it got. A trusted device that
// ends it while nothing is typed (turned away, the code too old, gone) is heard at once, not once a code is typed: the
// page says why and asks again (2026-10-30: the boxes stayed after the code was gone). One not reached (its app not
// open, a phone's put away) is dialled again every PAIR_REDIAL_MS, PAIR_DIAL_TRIES times in all, a code shown elsewhere
// or not: one the person opens after asking shows its code too (2026-11-05: they asked first, then went to open their
// phone and other computers, and nothing came up on any; each had been dialled once, for 20 seconds, when they asked).
// One reached is not dialled again in that try, whatever came of it: it shows its code once (the user: 「每 10 秒一次
// 也可以，但是比如说最多找 6 次这样。并且如果已经弹出来了，就不要重复弹」; a trusted device met again shows a new code).
//
// The wire, a line of JSON each way at a time on one stream: new → `hello {workspaces: [{ws, credential}], kind, label,
// sign_key}`; trusted → `code {workspaces}` (the ones it approves) or `no {error}`; new → `pake {y}`; trusted → `pake
// {y, mac, roots?}` (`roots`: asked into its person's own locks, the root of each, `rootsOf`); new → `confirm {mac}`
// when the trusted one's MAC is right, else `wrong`; trusted → `approved {workspaces,
// failed}`, or `wrong {left}` / `no`. A `no` says why: `tries` (out of them), `denied` (turned away there), `late` (the
// code too old), `bad_share`; a trusted device from before `late` closes the stream then with no word. An `approved`
// that signed it in nowhere (each workspace in `failed`, with why) is no approval: the new device says why.
import { ed25519 } from "@noble/curves/ed25519.js";
import { Deferred, Effect, Fiber, Queue, type Result } from "effect";
import type { Inner } from "../core.ts";
import { hooks } from "../core/execute.ts";
import { CoreError, asCoreError } from "../error.ts";
import { t } from "../i18n.ts";
import type { IrohConnection, IrohStream } from "../iroh.ts";
import { CARRY_BYTES, Signer, WEB_DEVICE_SECS, claimBy } from "../lock.ts";
import { Lines } from "../mesh.ts";
import { type Entry, entryHash } from "../lock.ts";
import { type Device, checkChain, isPerson, personOf } from "../personal-lock.ts";
import { PAIR_ALPN, PAIR_TRIES, PAIR_WIRE_V2, isPairNonce, joinCanon, joinFieldsOf, macNewV2, macTrustedV2, pairCode, pairNonce, pairSession, pakeKeyV2, pakeKeys, pakeStart, rootsCanon, sameMac, typedCode } from "../pair.ts";
import * as format from "../format.ts";
import * as prefs from "../prefs.ts";
import { get, hex, isObject, parseJson, utf8 } from "../util.ts";
import { type BoxCert, fromB64url } from "../vault/crypto.ts";
import { type Checked, checkLock } from "../vault/lock-check.ts";
import { Priority } from "../sync/scheduler.ts";
import { ownBuild } from "../station/oldest.ts";
import { PAIR_PENDING_TABLE } from "../data.ts";
import { type AdoptTargetHead, Lock, approvedHere, newcomerUnanswered, askPerson, asked, baseOf, beginsFor, beginsHere, bindsHere, boundHere, commitAdoptedRoot, leftAppsIn, leftIn, leftFirstIn, needsAppIn, deviceText, deviceVerifyCode, fold, held, inForceOf, live, lockSeen, movedHere, movedRootHeads, movedWorks, nameOf, offOwnLock, onBoundPerson, reboundIn, pairs, putOnBound, read, refusedAgain, safeMode, sayAdmit, signerKnown, signerLoading, signerOf, stateOf, stateWithOwn, unnote, view, withBound, notedRole, roleText } from "./lock.ts";
import { allFoldedDevices, type Folded } from "../lock-moved.ts";
import { BOX_KEY, type HandedVault, handoverForApproved, needsBoxForHandover, pairBoxCerts, previewHandoverVaults, takeHanded } from "./vault.ts";
import type { Said } from "../lock-statements.ts";
import { askedDone, letIn, requestedHere } from "./lock-newcomers.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const unhex = (h: string) => (/^([0-9a-f]{2})*$/.test(h) ? Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16)) : new Uint8Array());

/// How long a code waits to be typed, on the trusted device.
export const PAIR_WAIT_MS = 5 * 60_000;
/// How long the new device waits past PAIR_WAIT_MS before it takes a code for gone though its trusted device said
/// nothing (the connection lost without a word, an app put away).
export const PAIR_GRACE_MS = 10_000;
/// How often the new device dials a trusted one it has not reached (from when the last dial began), and how long each
/// dial tries to reach it: the person may open one only after asking.
export const PAIR_REDIAL_MS = 10_000;
export const PAIR_DIAL_MS = PAIR_REDIAL_MS;
/// How many times in all the new device dials a trusted one it does not reach, once asked (the first, then one each
/// PAIR_REDIAL_MS: about a minute).
export const PAIR_DIAL_TRIES = 6;
/// How long the trusted device waits for a bounded refresh of stale moved-workspace logs, workspace members, or its own
/// personal lock before answering `retry` so the asking device can dial again.
const PAIR_REFRESH_MS = 5_000;
/// Total UTF-8 byte budget for the serialized `hello` line (safely below mesh `MAX_HEAD` = 64 KiB).
const MAX_HELLO_BYTES = 56 * 1024;
/// How long the new device waits for a trusted device it reached to say whether it shows a code.
const PAIR_ANSWER_MS = 30_000;
/// How long the new device waits for a workspace's lock to name it, once a trusted device that had its confirmation
/// ended without a word and the lock read then did not name it: the trusted device signs within lock.ts ASKED_MS of the
/// confirmation, then brings the entry to the cloud. What it costs: a line that went before the trusted device had the
/// confirmation is said gone that much later.
export const PAIR_SIGNED_MS = 10_000;
/// Meanwhile, what is read again, after each of these (ms) in turn: a moved workspace's chain never moves as one of its
/// people's logs lets this device in, and a person's own lock is told to no device that is not on it, so nothing tells
/// the new device (a retry after a lost answer, with a backoff, within PAIR_SIGNED_MS).
const PAIR_SIGNED_AGAIN = [500, 1_000, 2_000, 3_000, 3_000];
/// How long a code typed waits for a trusted device reached that has not said yet whether it shows a code (its dial's
/// own wait, PAIR_ANSWER_MS, is far longer): its answer on its way over a slow line (6 s a message) is taken, while a
/// device that never answers (a phone put away as it was reached) holds no wrong code's answer back.
export const PAIR_LATE_CODE_MS = 8_000;
/// How long the new device waits for a trusted device to answer a code typed: its first answer (its pake, which it
/// makes at once) PAIR_REPLY_MS, the whole of it (that the code was wrong, or the approval: it signs within lock.ts
/// ASKED_MS, then brings the entry to the cloud) PAIR_PROVE_MS from the code typed, for every trusted device tried with
/// it, one that answered late (`prove`) too; no answer then is its end. A
/// trusted phone put away as its code was read off it closes nothing (its connection is kept 10 minutes idle), so
/// without these the new device waited on it that long (2026-11-18). Two round trips of a slow line fit in
/// PAIR_PROVE_MS (lock-pair-faults.test.ts: 6 s a message), and PAIR_SIGNED_MS after it, with lock.ts ASKED_MS of reads
/// once approved, is still under the 40 s a call is given (lock-pair-modes-faults.test.ts).
export const PAIR_REPLY_MS = 15_000;
export const PAIR_PROVE_MS = 25_000;
/// How long the new device waits, once the trusted device said it is asking its person (`asking`: the code proved, its
/// system's prompt up to read the key that signs), for what came of it: a person finding their phone, unlocking it and
/// looking at the prompt takes far longer than PAIR_PROVE_MS. A device that never says so (one from before, a dead
/// line) is still given PAIR_PROVE_MS alone.
export const PAIR_ASK_MS = 90_000;
/// While it asks, the trusted device says so again every PAIR_ASK_BEAT_MS, and the new device takes PAIR_ASK_QUIET_MS
/// without a word as the line gone: one that goes dead as the person is asked ends as soon as one that never said it
/// asks, not after the whole of PAIR_ASK_MS.
export const PAIR_ASK_BEAT_MS = 5_000;
export const PAIR_ASK_QUIET_MS = 15_000;
/// Who signs member credentials, and what kind they are (station/src/cloud/provider.ts STILLFAIL `credential`).
const ISSUERS = ["stillfail-cloud"];
const TYPES = ["stillfail-member+jwt"];

/// One way of a line of JSON at a time, on a stream.
export type Duplex = { send(message: J): Effect.Effect<void, CoreError>; next(): Effect.Effect<J | null, CoreError>; close(): void };

export function streamDuplex(stream: IrohStream, close: () => void): Duplex {
  const lines = new Lines(stream);
  return {
    send: (m) => Effect.mapError(stream.write(utf8(`${JSON.stringify(m)}\n`)), (e) => CoreError.plainly("pair", e)),
    next: () => Effect.map(lines.next(), (l) => (l === null ? null : (parseJson(l) ?? null))),
    close,
  };
}

/// A member credential's word on who the device is, checked against the lock's keys (station/src/mesh/credential.ts).
export function credentialOf(token: string, keys: unknown, ws: string, device: string, now: number): { sub: string; email: string; name: string } | null {
  try {
    const [head, body, sig] = token.split(".");
    if (!head || !body || !sig) return null;
    const header = JSON.parse(new TextDecoder().decode(fromB64url(head) ?? new Uint8Array()));
    if (header?.alg !== "EdDSA" || !TYPES.includes(header?.typ)) return null;
    const jwk = arr(get(keys, "keys")).find((k) => header.kid === undefined || k?.kid === header.kid);
    const x = typeof jwk?.x === "string" ? fromB64url(jwk.x) : null;
    const s = fromB64url(sig);
    if (x === null || s === null || !ed25519.verify(s, utf8(`${head}.${body}`), x)) return null;
    const c = JSON.parse(new TextDecoder().decode(fromB64url(body) ?? new Uint8Array()));
    if (!ISSUERS.includes(c?.iss) || c?.ws !== ws || c?.device !== device || !(Number.isInteger(c?.exp) && c.exp > now)) return null;
    return { sub: String(c.sub ?? ""), email: String(c.email ?? ""), name: String(c.name ?? "") };
  } catch {
    return null;
  }
}

// ── the trusted device ──

/// A new device showing this one's code: who, where it asks, the code, how to turn it away.
/// `hidden`: its prompt closed here, the code still good. `until`: when the code is too old (ms).
/// `personal`: it asks into this person's own locks, each account's it can be let into here, not a workspace
///; `places` is empty then. Nobody is asked as the code shows: the key is read once the code is proved (`approve`).
/// A place's `joins`: the lock there has not heard of this person (made a member since it was turned on); `moved`: its
/// chain moved to its people's own logs, where a web page is let in by an entry of its person's own log (`movedPlace`);
/// `admit`, there, someone's first device: who is said a member, with the log of their own its hello brought.
type Asking = { personal?: { subs: string[]; key: string; later?: true }; adoptRoot?: { ws: string; genesis: string; reqSub?: string; later?: true }; boxCerts?: Record<string, BoxCert>; device: string; name: string; email: string; kind: "app" | "web"; label: string; build: string; signKey: string | null; code: string; at: number; until: number; places: { ws: string; sub: string; account: string; joins?: boolean; moved?: true; admit?: Admit }[]; hidden: boolean; proved?: boolean; away: Deferred.Deferred<void>; settled?: Deferred.Deferred<J>; kept?: { account: string; id: string } };

const askings = new WeakMap<Inner, Map<string, Asking>>();
const askingsOf = (inner: Inner) => {
  let m = askings.get(inner);
  if (!m) askings.set(inner, (m = new Map()));
  return m;
};
const told = (inner: Inner) => lockSeen(inner).touch("prompts");

/// A new device's connection, as the mesh's endpoint took it: its one stream served, what it said last taken by the
/// new device (the stream finished and its end acknowledged), then closed. Closed at once, the close would race what is
/// still on its way (an approval, why it is turned away), and the new device could hear its connection cut instead.
/// Failed or stopped on the way, it is closed as it is.
export function served(inner: Inner, connection: IrohConnection): void {
  inner.runner.fork(
    Effect.ignore(
      Effect.ensuring(
        Effect.gen(function* () {
          const stream = yield* connection.acceptBi();
          const me = inner.meshNow()?.deviceId() ?? baseOf(inner);
          if (stream === null || me === null) return;
          yield* serveTrusted(inner, connection.remoteId(), me, streamDuplex(stream, () => connection.close(0, "done")));
          yield* stream.finish();
          yield* stream.stopped();
        }),
        Effect.sync(() => connection.close(0, "done")),
      ),
      { log: "Unhandled", message: "pairing served" },
    ),
  );
}

/// The workspaces of `hello` this device approves the new one (`peer`) in, as it sees itself (`me`, its base key).
/// Who asks to join their own locks, those of the accounts asked that this device is on: its key, and whose.
/// `later`: a new device asking into a lock its stations keep beside the one it is on (views/pair.ts `personalBegin`'s
/// `elsewhere`) says its key, its name and its box certificates only with its confirmation, once this device proved it
/// knows the code (`laterOf`): none till then.
function personalAsked(inner: Inner, hello: J): { key: string; later?: true; subs: string[]; who: { sub: string; email: string; name: string } } | null {
  const asked = get(hello, "personal");
  const later = get(asked, "later") === true;
  const key = later ? "ed25519:" : str(get(asked, "key"));
  const subs = arr(get(asked, "subs")).filter((s): s is string => typeof s === "string");
  const one = str(get(asked, "sub"));
  if (one !== null && !subs.includes(one)) subs.push(one);
  if (key === null || !key.startsWith("ed25519:") || !inner.host.appKeys) return null;
  // (or one with no lock of their own yet that approving it begins, a member a moved workspace carries bound to no log:
  // views/lock.ts `beginsFor`)
  const mine = subs.filter((sub) => (inner.adb.personal().standing(sub) === "member" || beginsFor(inner, sub)) && inner.accounts.list().some((a) => a.sub === sub));
  const account = inner.accounts.list().find((a) => a.sub === mine[0]);
  return account === undefined ? null : { key: later ? "" : key, ...(later ? { later: true as const } : {}), subs: mine, who: { sub: account.sub, email: account.email, name: account.name ?? "" } };
}

function helloWorkspaces(hello: J): { w: J; fallback: boolean }[] {
  return [
    ...arr(get(hello, "workspaces")).map((w) => ({ w, fallback: false })),
    ...arr(get(hello, "fallbackWorkspaces")).map((w) => ({ w, fallback: true })),
  ];
}

function placesFor(inner: Inner, hello: J, peer: string, me: string): { places: Asking["places"]; who: { sub: string; email: string; name: string } | null; off: string[] } {
  const signer = signerOf(inner);
  const now = Math.floor(inner.host.nowMs() / 1000);
  const places: Asking["places"] = [];
  let who: { sub: string; email: string; name: string } | null = null;
  const off: string[] = [];
  if (signer === null || !inner.host.appKeys) return { places, who, off };
  for (const { w, fallback } of helloWorkspaces(hello)) {
    const ws = str(get(w, "ws")) ?? "";
    const account = inner.workspaces.owner(ws);
    const h = held(inner, ws);
    if (account === null || !h?.head) continue;
    if (movedHere(inner, ws)) {
      const force = inForceOf(inner, ws);
      if (force.said === "off") {
        const c = credentialOf(str(get(w, "credential")) ?? "", force.settings?.cloud_keys, ws, peer, now);
        if (c !== null && c.sub !== "") off.push(ws);
        continue;
      }
      const m = movedPlace(inner, w, ws, account, hello, peer, me, now, fallback);
      if (m === null || (fallback && m.admit === undefined) || (who !== null && m.c.sub !== who.sub)) continue;
      if (who !== null && m.admit?.again === true) {
        if (who.email.trim().toLowerCase() !== m.admit.email.trim().toLowerCase()) continue;
        who = { sub: who.sub, email: m.admit.email, name: "" };
      } else {
        who ??= m.c;
      }
      places.push({ ws, sub: m.c.sub, account, moved: true, ...(m.admit !== undefined ? { admit: m.admit, joins: true } : {}) });
      continue;
    }
    if (fallback) continue;
    let lock;
    try {
      lock = checkLock(h.entries, now);
    } catch {
      continue;
    }
    if (lock.disabled) {
      const c = credentialOf(str(get(w, "credential")) ?? "", lock.cloudKeys, ws, peer, now);
      if (c !== null && c.sub !== "") off.push(ws);
      continue;
    }
    const mine = lock.devices.get(me);
    // One in the lock already: only an app that does not sign with the key it brings (let in before it kept one) is
    // approved again, as one that signs, and as its own person's.
    // (one whose approval ran out, a web page's: approved again as a new one is)
    const had = live(lock.devices.get(peer), now);
    const key = str(get(hello, "sign_key"));
    const upgrade = had !== undefined && had.kind === "app" && get(hello, "kind") === "app" && key !== null && had.sign_key !== key;
    if (mine?.sign_key !== signer || !mine.own || (had !== undefined && !upgrade)) continue;
    const c = credentialOf(str(get(w, "credential")) ?? "", lock.cloudKeys, ws, peer, now);
    if (c === null || c.sub === "" || (had !== undefined && c.sub !== had.sub)) continue;
    // Another person's: only their first device that signs, by an owner or admin (any later one they approve from a
    // device of their own: one approved for them would be no one's, signing nothing; lock-check.ts Device `own`).
    const role = lock.members.get(mine.sub);
    if (c.sub !== mine.sub && ((role !== "owner" && role !== "admin") || lock.signed.has(c.sub))) continue;
    who ??= c;
    if (c.sub !== who.sub) continue;
    // (not in the lock: the credential is the cloud's word they are a member; the person here, who gives them the code,
    // is what makes it so)
    places.push({ ws, sub: c.sub, account, ...(lock.members.has(c.sub) ? {} : { joins: true }) });
  }
  return { places, who, off };
}

/// Who asks in workspace `ws`, whose chain moved to its people's own logs (src/lock-moved.ts), where this device lets
/// them in there: a web page of this device's own person, its credential checked against the cloud keys the root's
/// `open` says, this device in force there as theirs (on the log that binds them, pinned here, signing it with the key
/// the state names). A web page is let in there by an entry of its person's own log, which only a device on that log
/// signs: an owner or admin lets nobody else's page in (fewer let in than on a chain, where one of theirs could let a
/// member's first page in). An app is not let in here: its person's own devices put it on their log (the personal
/// exchange, `personalAsked`), and every moved workspace of theirs follows that.
function movedPlace(inner: Inner, w: J, ws: string, account: string, hello: J, peer: string, me: string, now: number, later = false): { c: { sub: string; email: string; name: string }; admit?: Admit } | null {
  const force = inForceOf(inner, ws);
  if (force.said !== "on") return null;
  const personal = inner.adb.personal();
  const root = personal.root(account);
  const mine = force.f.devices.get(me);
  // (or a member the chain as it moved bound to no log, this device an own app of theirs it names: the approval binds
  // them to this log first, in its one ask, views/lock.ts `bindNeeded`; with no log yet, one begun in that ask,
  // `beginsHere`, for their own web page or admitting a newcomer app as owner/admin)
  const begins = root === null && beginsHere(inner, ws, account);
  if (!begins && (root === null || personal.standing(account) !== "member" || (force.f.persons.get(account) !== root && !bindsHere(inner, ws, account)))) return null;
  // (this device on the log that binds them by its own key there, which signs what it approves: the state names a device
  // by the key it signs the workspace's things with, never by that one, rules/src/lock/state4.mbt)
  const key = personal.keyId(account);
  if (mine === undefined || mine.kind !== "app" || mine.sub !== account || (!begins && (key === null || personal.chain(account)?.devices.get(key)?.id !== me))) return null;
  // (one let in there already, not run out: nothing to sign; renewed on the security page, `Lock.renew`)
  if (live(force.f.devices.get(peer), now) !== undefined) return null;
  const rawCred = str(get(w, "credential")) ?? "";
  let c: { sub: string; email: string; name: string } | null;
  if (later && rawCred === "") {
    // Minimal checked-admit hello carries only `{ ws, sub }` with no binding JWT; the signed cloud credential is
    // delivered in `confirm.later` and verified by `admitLaterOf` after PAKE proves the code.
    const sub = str(get(w, "sub")) ?? "";
    c = sub === "" ? null : { sub, email: "", name: "" };
  } else {
    c = credentialOf(rawCred, force.settings?.cloud_keys, ws, peer, now);
  }
  if (c === null || c.sub === "") return null;
  if (get(hello, "kind") === "web") return !later && c.sub === account ? { c } : null;
  const admit = admitOf(inner, ws, account, c, hello, peer, later);
  if (admit === null) return null;
  // For an existing roster entry (carried unbound with no app), display the roster's own email alone so an untrusted
  // cloud name cannot misidentify who in the roster is being bound.
  const shown = admit.again || later ? { sub: c.sub, email: admit.email, name: "" } : c;
  return { c: shown, admit };
}

/// Re-checks against the signed roster `f` (evaluated on the same `after` chain being signed, including pending
/// statements) that `sub` is still eligible for a first-device admission: unbound to any personal lock, zero app
/// devices on the roster, membership presence matching `expectedAgain`, and matching the roster's own email when `sub`
/// is already in `members`.
function firstAdmitRefusal(inner: Inner, ws: string, f: Folded, sub: string, expectedEmail: string, expectedAgain: boolean): CoreError | null {
  const existing = f.members.get(sub);
  const what = expectedEmail || nameOf(inner, ws);
  if (f.persons.has(sub) || [...f.devices.values()].some((d) => d.sub === sub && d.kind === "app")) {
    return new CoreError("lock_changed", t("core-misc.lock.changedMeanwhile", { what }));
  }
  if ((existing !== undefined) !== expectedAgain) {
    return new CoreError("lock_changed", t("core-misc.lock.changedMeanwhile", { what }));
  }
  if (existing !== undefined) {
    const rosterEmail = existing.email?.trim() ?? "";
    if (rosterEmail === "" || rosterEmail.toLowerCase() !== expectedEmail.trim().toLowerCase()) {
      return new CoreError("lock_changed", t("core-misc.lock.changedMeanwhile", { what }));
    }
  }
  return null;
}

/// Someone's first device where the chain moved (an app): who an owner's or admin's device here says a member, `member
/// {sub, email, lock, role}`, `lock` the log of their own the hello brought (`log`), checked by the person logs' rules
/// as the credential's person's (`sub`) with the asking device on it (its base key, the connection's peer). A member
/// already bound to a personal lock or already listed with an app device on this approver's roster (including pending
/// statements) is refused here (never replaced under a first-device admission prompt); only newcomers and carried
/// unbound members with zero app devices are admitted. For a carried member, the credential's email must match the
/// signed roster's email for `sub`, and the roster's own email is written and shown. For minimal checked-admit hellos
/// (`later = true`), both the binding credential and the personal log arrive with `confirm.later` after PAKE verifies
/// the code (`admitLaterOf`). The role is what the person on this device chose as they added them here (views/lock.ts
/// `notedRole`, else their carried roster role or a member), lowered to the view's where that is lower (a viewer, or
/// one lowered elsewhere since): never an admin or an owner on the view's word alone. The rules decide whether this
/// device may give it (`plan`, before the person is asked): one it may not, its note's or the view's (an admin's device
/// and an owner), shows no code. Null: no code shown for it.
export type Admit = { lock: string; role: string; email: string; again: boolean; later?: true };
const LATER_LOCK_PLACEHOLDER = "0".repeat(64);
function admitOf(inner: Inner, ws: string, account: string, c: { sub: string; email: string }, hello: J, peer: string, later = false): Admit | null {
  if (c.sub === account || (!later && c.email === "")) return null;
  const f = stateWithOwn(inner, ws, account, inner.adb.personal().entries(account));
  const role = f.members.get(account)?.role;
  if (role !== "owner" && role !== "admin") return null;
  // Never silently replace a member already bound to a personal lock or already holding an app device on the roster.
  if (f.persons.has(c.sub) || [...f.devices.values()].some((d) => d.sub === c.sub && d.kind === "app")) return null;
  const existing = f.members.get(c.sub);
  if (later && existing === undefined) return null;
  const rosterEmail = existing?.email?.trim() ?? "";
  if (existing !== undefined && (rosterEmail === "" || (c.email !== "" && rosterEmail.toLowerCase() !== c.email.trim().toLowerCase()))) return null;
  const viewedMember = arr(get(view(inner, ws), "members")).find((m) => m?.sub === c.sub);
  const viewedEmail = str(get(viewedMember, "email"))?.trim() ?? "";
  const email = existing !== undefined ? rosterEmail : (c.email !== "" ? c.email : viewedEmail);
  if (email === "") return null;
  let lock = LATER_LOCK_PLACEHOLDER;
  if (!later) {
    const rawLogs = get(hello, "logs");
    const log = (isObject(rawLogs) && Object.hasOwn(rawLogs, c.sub) && Array.isArray(rawLogs[c.sub]) ? rawLogs[c.sub] : arr(get(hello, "log"))) as Entry[];
    if (log.length === 0 || utf8(JSON.stringify(log)).length > CARRY_BYTES) return null;
    const chain = checkChain(log, c.sub);
    if (chain === null || ![...chain.devices.values()].some((d) => d.id === peer)) return null;
    lock = entryHash(log[0]!);
  }
  const viewed = str(arr(get(view(inner, ws), "members")).find((m) => m?.sub === c.sub)?.role);
  if (viewed !== "owner" && viewed !== "admin" && viewed !== "member" && viewed !== "viewer") return null;
  const again = existing !== undefined;
  // (the view's role only lowers or refuses: one this device may not give, as an admin's an owner, shows no code)
  if (movedPlan(inner, ws, account, c.sub, { lock, role: viewed, email, again }) === null) return null;
  // (a note this device may not give refuses as well, whatever the view lowers it to)
  const noted = notedRole(inner, ws, account, c.sub, email);
  if (noted !== null && movedPlan(inner, ws, account, c.sub, { lock, role: noted, email, again }) === null) return null;
  // (one the state names already, as a member the chain as it moved still names unbound with no app: their role there,
  // which their devices signed for, the note's where this device noted one; else a member; each lowered to the view's)
  const a: Admit = { lock: later ? "" : lock, role: lower(noted ?? existing?.role ?? "member", viewed), email, again, ...(later ? { later: true as const } : {}) };
  return movedPlan(inner, ws, account, c.sub, { ...a, lock }) === null ? null : a;
}
/// The lower of two roles (viewer, member, admin, owner): the view's word only lowers what this device noted.
const RANKS = ["viewer", "member", "admin", "owner"];
const lower = (a: string, b: string) => (RANKS.indexOf(a) <= RANKS.indexOf(b) ? a : b);

/// What this device would say for `a` (`plan`'s statements), or null where the rules would not have it do what it
/// means (a role it may not give, its own standing): worked out with nothing signed and nobody asked.
function movedPlan(inner: Inner, ws: string, account: string, sub: string, a: Admit): Said[] | null {
  const meant = admitSaid(sub, a);
  return movedWorks(inner, ws, account, meant) ? meant : null;
}
const admitSaid = (sub: string, a: Admit): Said[] => [
  ...(a.again ? [{ kind: "member.remove" as const, sub }] : []),
  { kind: "member", sub, email: a.email, lock: a.lock, role: a.role },
];

/// The requested workspaces this app knows about whose cloud view names a lock it has not read yet. If its held chain
/// already contains that head, it is further ahead than the view and does not need to wait for it.
function locksToRead(inner: Inner, hello: J): string[] {
  const workspaces = new Set<string>();
  for (const { w } of helloWorkspaces(hello)) {
    const ws = str(get(w, "ws"));
    if (ws === null || inner.workspaces.owner(ws) === null) continue;
    const v = view(inner, ws);
    if (!isObject(v) || !("lock" in v)) continue;
    const hash = str(get(v.lock, "hash")) ?? "";
    const h = held(inner, ws);
    if (hash === (h?.head?.hash ?? "")) continue;
    try {
      // (one held aside is known too: it lost its place by the rules' fork choice, and the cloud, which goes on only
      // from its head, may name it for good, as it did once the stations of a workspace forked while it was down and
      // the entry signed again after the head that won was refused there, 2026-11-12)
      if (hash !== "" && [...(h?.entries ?? []), ...(h?.aside ?? [])].some((e) => entryHash(e) === hash)) continue;
    } catch {
      // An incomplete held chain cannot prove it is ahead of the cloud view.
    }
    workspaces.add(ws);
  }
  return [...workspaces];
}

/// Workspaces whose newer lock has not been read cannot yet be used to decide who may approve.
function withoutLocks(hello: J, excluded: string[]): J {
  const blocked = new Set(excluded);
  return {
    ...hello,
    workspaces: arr(get(hello, "workspaces")).filter((w) => !blocked.has(str(get(w, "ws")) ?? "")),
    ...(Array.isArray(get(hello, "fallbackWorkspaces"))
      ? { fallbackWorkspaces: arr(get(hello, "fallbackWorkspaces")).filter((w) => !blocked.has(str(get(w, "ws")) ?? "")) }
      : {}),
  };
}

/// Verified moved-workspace requests whose local state on this approver may simply be behind:
/// - `lockWs`: moved workspace whose in-force state is `waiting` or `off` (its main chain head is frozen at `moved`, so
///   `locksToRead` never sees newer logs/bodies or a reopen);
/// - `viewWs`: moved workspace where this device is an owner/admin and a verified newcomer is missing from local
///   `view(ws).members`;
/// - `personalSubs`: accounts where this device is an app on the workspace lock but local personal-lock cache says it
///   is not a member yet (e.g. recently approved onto the personal lock elsewhere).
/// Ordinary requests need a verified credential. A checked admission can refresh only its signed member’s cached view.
type MovedRefresh = { lockWs: string[]; viewWs: string[]; personalSubs: string[] };
function movedRefreshNeeded(inner: Inner, hello: J, peer: string, me: string): MovedRefresh {
  const lockWs = new Set<string>();
  const viewWs = new Set<string>();
  const personalSubs = new Set<string>();
  if (signerOf(inner) === null || !inner.host.appKeys) return { lockWs: [], viewWs: [], personalSubs: [] };
  const now = Math.floor(inner.host.nowMs() / 1000);
  const personal = inner.adb.personal();
  for (const { w, fallback } of helloWorkspaces(hello)) {
    const ws = str(get(w, "ws"));
    if (ws === null) continue;
    const account = inner.workspaces.owner(ws);
    if (account === null || !movedHere(inner, ws)) continue;
    const h = held(inner, ws);
    if (!h?.head) continue;
    const force = inForceOf(inner, ws);
    if (fallback) {
      // The first frame has no credential. Only a carried member on this device's signed roster can prompt a view read.
      const sub = str(get(w, "sub"));
      if (sub !== null && force.said === "on" && force.f.members.has(sub) &&
          ["owner", "admin"].includes(force.f.members.get(account)?.role ?? "") &&
          !arr(get(view(inner, ws), "members")).some((m) => m?.sub === sub)) viewWs.add(ws);
      continue;
    }
    const cloudKeys = force.settings?.cloud_keys ?? (h.entries[0]?.kind === "genesis" ? (h.entries[0].body as J)?.cloud_keys : null);
    const c = credentialOf(str(get(w, "credential")) ?? "", cloudKeys, ws, peer, now);
    if (c === null || c.sub === "") continue;
    if (force.said === "waiting" || force.said === "off") {
      lockWs.add(ws);
      // (a reopen signed on another device of `account`'s sits on their own personal log, which `keepLogs` skips)
      personalSubs.add(account);
      continue;
    }
    if (force.said !== "on") continue;
    const mine = force.f.devices.get(me);
    const role = force.f.members.get(account)?.role;
    const isAdmin = role === "owner" || role === "admin";
    const newcomer = get(hello, "kind") === "app" && c.sub !== account;
    if (personal.standing(account) !== "member" && !beginsHere(inner, ws, account)) {
      personalSubs.add(account);
    }
    if (mine === undefined || (newcomer && !isAdmin)) {
      lockWs.add(ws);
    }
    if (newcomer && (isAdmin || lockWs.has(ws))) {
      const viewed = arr(get(view(inner, ws), "members")).some((m) => m?.sub === c.sub);
      if (!viewed) viewWs.add(ws);
    }
  }
  return { lockWs: [...lockWs], viewWs: [...viewWs], personalSubs: [...personalSubs] };
}
const hasMovedRefresh = (r: MovedRefresh): boolean => r.lockWs.length > 0 || r.viewWs.length > 0 || r.personalSubs.length > 0;

/// One new device, met: what it asks checked, its code shown until it is typed, turned away, or too late.
export function serveTrusted(inner: Inner, peer: string, me: string, d: Duplex): Effect.Effect<void, CoreError> {
  return Effect.scoped(Effect.gen(function* () {
    const hello = yield* Effect.timeoutOption(d.next(), "30 seconds");
    if (hello._tag === "None" || !isObject(hello.value) || hello.value.t !== "hello") return;
    // An app can accept a connection while its kept signing key is still being read at startup. That is not a refusal:
    // wait for the read, unless the new device goes away, before deciding whether this device may approve it.
    const firstPlaces = arr(get(hello.value, "fallbackWorkspaces"));
    if (firstPlaces.length > 0 && (firstPlaces.length !== 1 || arr(get(hello.value, "workspaces")).length > 0 || get(hello.value, "personal") != null)) {
      return yield* d.send({ t: "no", error: "not_here", admitCheck: true });
    }
    const loading = signerLoading(inner);
    const stale = locksToRead(inner, hello.value);
    const initial = loading === null ? placesFor(inner, withoutLocks(hello.value, stale), peer, me) : null;
    const initialPersonal = initial?.places.length === 0 ? personalAsked(inner, hello.value) : null;
    const needLock = initial === null || (initial.places.length === 0 && initialPersonal === null);
    const initialMoved = loading === null && needLock ? movedRefreshNeeded(inner, hello.value, peer, me) : null;
    const beginsSubsOf = (places: Asking["places"]) => [
      ...new Set(places.filter((p) => p.moved === true && inner.adb.personal().root(p.account) === null && beginsHere(inner, p.ws, p.account)).map((p) => p.account)),
    ];
    const initialBegins = loading === null && initial !== null ? beginsSubsOf(initial.places) : [];
    let receive = () => d.next();
    let asked = initial;
    const refreshedLocks = new Set<string>();
    const failedLocks = new Set<string>();
    const personalReads = new Map<string, RefreshOutcome>();
    const failedPersonal = new Set<string>();
    const failedViews = new Set<string>();
    const hasFallback = firstPlaces.length === 1;
    if ((loading !== null && helloWorkspaces(hello.value).length > 0) || initialBegins.length > 0 || (needLock && (stale.length > 0 || (initialMoved !== null && hasMovedRefresh(initialMoved))))) {
      // A host stream read may continue after its waiting effect is interrupted. Keep the same read alive and use its
      // result as the first message after showing the code, so it cannot consume that message behind another read.
      const pending = yield* Effect.forkChild(Effect.orElseSucceed(d.next(), () => null));
      const ready = Effect.gen(function* () {
        if (loading !== null) yield* loading;
        const stale = locksToRead(inner, hello.value);
        let places = placesFor(inner, withoutLocks(hello.value, stale), peer, me);
        const checkBegins = () => Effect.gen(function* () {
          const subs = beginsSubsOf(places.places).filter((s) => !personalReads.has(s) && !failedPersonal.has(s));
          if (subs.length === 0) return;
          const bDone = yield* Effect.timeoutOption(
            Effect.all(
              subs.map((sub) => Effect.map(Effect.result(inner.adb.personal().refresh(sub, undefined, inner.adb.personal().asked())), (r) => ({ sub, r }))),
              { concurrency: "unbounded" },
            ),
            PAIR_REFRESH_MS,
          );
          if (bDone._tag === "None") {
            for (const sub of subs) failedPersonal.add(sub);
          } else {
            for (const { sub, r } of bDone.value) {
              if (r._tag === "Success") personalReads.set(sub, r.success);
              else failedPersonal.add(sub);
            }
          }
          places = placesFor(inner, withoutLocks(hello.value, locksToRead(inner, hello.value)), peer, me);
        });
        // A carried unbound approver whose cached personal standing is `none` refreshes its personal lock first so we
        // never show a code when another device already created a personal lock on the station.
        yield* checkBegins();
        // A newer lock is already known but still loading. If no other workspace can answer now, wait for that read:
        // a device just approved in the newer lock can then show this try's code. A ready workspace can proceed now.
        if (signerOf(inner) !== null && places.places.length === 0 && personalAsked(inner, hello.value) === null) {
          if (stale.length > 0) {
            const completed = yield* Queue.unbounded<void>();
            yield* Effect.forkChild(Effect.forEach(stale, (ws) =>
              Effect.andThen(Effect.result(inner.scheduler.ask("cloud", `lock/${ws}`, Priority.asked, read(inner, ws))), Queue.offer(completed, undefined)),
            { concurrency: "unbounded", discard: true }));
            // Recheck after each read: an eligible workspace need not wait for an unrelated slow read. A read may
            // succeed while the cloud view moves on again, so never use a lock still known to be behind.
            for (const _ of stale) {
              yield* Queue.take(completed);
              places = placesFor(inner, withoutLocks(hello.value, locksToRead(inner, hello.value)), peer, me);
              if (places.places.length > 0) break;
            }
          }
          if (places.places.length === 0 && personalAsked(inner, hello.value) === null) {
            const extra = movedRefreshNeeded(inner, hello.value, peer, me);
            if (hasMovedRefresh(extra)) {
              const viewOk = new Set<string>();
              // Refresh own personal logs first so `keepBodies` during `read(ws)` sees newly committed bodies (e.g. a reopen signed on another device).
              const runExtra = Effect.gen(function* () {
                if (extra.personalSubs.length > 0) {
                  yield* Effect.all(
                    extra.personalSubs.map((sub) => Effect.map(Effect.result(inner.adb.personal().refresh(sub, undefined, inner.adb.personal().asked())), (r) => {
                      if (r._tag === "Success") personalReads.set(sub, r.success);
                      else failedPersonal.add(sub);
                    })),
                    { concurrency: "unbounded" },
                  );
                }
                const restTasks: Effect.Effect<void>[] = [
                  ...extra.lockWs.map((ws) => Effect.map(Effect.result(inner.scheduler.ask("cloud", `lock/${ws}`, Priority.asked, read(inner, ws))), (r) => {
                    if (r._tag === "Success") refreshedLocks.add(ws);
                    else failedLocks.add(ws);
                  })),
                  ...extra.viewWs.map((ws) => Effect.map(inner.cloudSync?.readWorkspaceNow?.(ws) ?? Effect.succeed(false), (ok) => {
                    if (ok) viewOk.add(ws);
                    else failedViews.add(ws);
                  })),
                ];
                if (restTasks.length > 0) yield* Effect.all(restTasks, { concurrency: "unbounded" });
              });
              const done = yield* Effect.timeoutOption(runExtra, PAIR_REFRESH_MS);
              if (done._tag === "None") {
                for (const sub of extra.personalSubs) if (!personalReads.has(sub)) failedPersonal.add(sub);
                for (const ws of extra.lockWs) if (!refreshedLocks.has(ws)) failedLocks.add(ws);
                for (const ws of extra.viewWs) if (!viewOk.has(ws)) failedViews.add(ws);
              }
              places = placesFor(inner, withoutLocks(hello.value, locksToRead(inner, hello.value)), peer, me);
            }
          }
        }
        // Re-verify any carried unbound approver candidate that surfaced after workspace/lock refreshes, using the exact
        // same `heardNone(sub, true, read)` evidence predicate that `PersonalLock.seedForWith` requires before signing.
        // Drop any candidate whose refresh failed, timed out, or returned without confirming no personal lock exists.
        yield* checkBegins();
        const unverifiedBegins = places.places.filter((p) => {
          if (p.moved !== true || inner.adb.personal().root(p.account) !== null || !beginsHere(inner, p.ws, p.account)) return false;
          return !personalReads.has(p.account) || !inner.adb.personal().heardNone(p.account, true, personalReads.get(p.account));
        });
        if (unverifiedBegins.length > 0) {
          for (const p of unverifiedBegins) failedPersonal.add(p.account);
          places = { ...places, places: places.places.filter((p) => !unverifiedBegins.includes(p)) };
        }
        return places;
      });
      const result = yield* Effect.raceFirst(Effect.map(ready, (places) => ({ places }) as const), Effect.as(Fiber.join(pending), { away: true } as const));
      if ("away" in result) return;
      asked = result.places;
      let first = true;
      receive = () => {
        if (!first) return d.next();
        first = false;
        return Fiber.join(pending);
      };
    }
    asked ??= placesFor(inner, hello.value, peer, me);
    const hasAdoptRoot = get(hello.value, "adoptRoot") !== undefined;
    if (hasAdoptRoot && loading !== null) yield* loading;
    const adoptReq = hasAdoptRoot ? adoptRootAsked(inner, hello.value, me) : null;
    if (hasAdoptRoot && adoptReq === null) {
      return yield* d.send({ t: "no", error: "not_here", adoptRoot: true });
    }
    const places = adoptReq !== null
      ? [adoptReq.place]
      : asked.places;
    // Into the person's own lock, where this device is on it (it signs it in with its own key, the person asked): beside
    // the workspaces that let it in by their own entry where it asks into both (one code for all of it, `begin`), only
    // for the person those are asked for, so that one code never lets in two people's devices.
    const rawPersonal = adoptReq !== null ? null : personalAsked(inner, hello.value);
    const personal = rawPersonal === null ? null : asked.who === null ? rawPersonal : rawPersonal.subs.includes(asked.who.sub) ? { ...rawPersonal, subs: rawPersonal.subs.filter((s) => s === asked.who!.sub) } : null;
    const who = adoptReq?.who ?? asked.who ?? personal?.who ?? null;
    if ((places.length === 0 && personal === null) || who === null) {
      if (asked.off.length > 0) {
        // A verified member asking for approval while this device still caches `off` may mean safe mode was just
        // turned back on and this approver is behind: refresh those workspaces in the background unless already refreshed.
        for (const ws of new Set(asked.off)) {
          if (!refreshedLocks.has(ws)) inner.runner.fork(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "serveTrusted off: workspace lock reread" }));
        }
      }
      const offSet = new Set(asked.off);
      const offUnconfirmed = asked.off.some((ws) => {
        const owner = inner.workspaces.owner(ws);
        return failedLocks.has(ws) || (owner !== null && failedPersonal.has(owner));
      });
      const otherFailed = [...failedLocks].some((ws) => !offSet.has(ws))
        || [...failedViews].some((ws) => !offSet.has(ws))
        || [...failedPersonal].some((sub) => helloWorkspaces(hello.value).some(({ w }) => {
          const ws = str(get(w, "ws"));
          return ws !== null && !offSet.has(ws) && inner.workspaces.owner(ws) === sub;
        }));
      if (offUnconfirmed || otherFailed) return yield* d.send({ t: "no", error: "retry" });
      if (asked.off.length > 0) return yield* d.send({ t: "no", error: "off" });
      // (to a hello whose personal part comes with the confirmation, said with `later`: this device reads such a hello,
      // so the new device knows its refusal is not that of a build from before it, `dial`; similarly `admitCheck` for
      // fallback first-device requests)
      return yield* d.send({ t: "no", error: "not_here", ...(get(get(hello.value, "personal"), "later") === true ? { later: true } : {}), ...(hasFallback ? { admitCheck: true } : {}) });
    }
    // (their lock begun with nobody asked where it can be, so that its root goes with the code, `rootsOf`)
    if (personal !== null) for (const sub of personal.subs) yield* inner.adb.personal().beginForQuietly(sub);
    const all = askingsOf(inner);
    const before = all.get(peer);
    if (before) Deferred.doneUnsafe(before.away, Effect.void);
    const kind = get(hello.value, "kind") === "app" ? "app" : "web";
    const rawCerts = get(hello.value, "boxCerts");
    const boxCerts = kind === "app" && isObject(rawCerts) ? (rawCerts as Record<string, BoxCert>) : undefined;
    const asking: Asking = {
      device: peer, name: who.name, email: who.email, kind, label: (str(get(hello.value, "label")) ?? "").slice(0, 120),
      build: (str(get(hello.value, "build")) ?? "").slice(0, 64),
      signKey: kind === "app" ? str(get(hello.value, "sign_key")) : null, code: pairCode((b) => inner.host.randomBytes(b)),
      at: Math.floor(inner.host.nowMs() / 1000), until: inner.host.nowMs() + PAIR_WAIT_MS, places, hidden: false, away: Deferred.makeUnsafe<void>(),
      ...(personal !== null ? { personal: { subs: personal.subs, key: personal.key, ...(personal.later ? { later: true as const } : {}) } } : {}),
      ...(adoptReq !== null ? { adoptRoot: { ws: adoptReq.ws, genesis: adoptReq.genesis, later: true as const } } : {}),
      ...(boxCerts !== undefined ? { boxCerts } : {}),
    };
    const where = [...new Set([...places.map((p) => p.ws), ...(personal !== null ? personal.subs.map(personOf) : [])])];
    yield* holdPair(inner, adoptReq === null ? where : [...where, adoptReq.ws]);
    all.set(peer, asking);
    told(inner);
    const session = pairSession(peer, me, where);
    // (a v2 try under way: its key, the nonces and what the trusted MAC bound, till its confirmation comes)
    let expectV2: { key: Uint8Array; nonce: string; tNonce: string; expiresAt: number; roots: string } | null = null;
    // (the new device's nonces this connection: one said again is a replay, ended)
    const nonces = new Set<string>();
    const forgetV2 = () => {
      expectV2?.key.fill(0);
      expectV2 = null;
    };
    yield* Effect.ensuring(
      Effect.gen(function* () {
        // (`v: 2`: this device binds its MACs to the transcript, `src/pair.ts` wire v2, where the new device says so too)
        yield* d.send({ t: "code", workspaces: where, v: PAIR_WIRE_V2, ...(hasFallback ? { admitCheck: true } : {}), ...(adoptReq !== null ? { adoptRoot: true } : {}) });
        let tries = 0;
        let expect: Uint8Array | null = null;
        const wrong = Effect.suspend(() => (tries >= PAIR_TRIES ? d.send({ t: "no", error: "tries" }) : d.send({ t: "wrong", left: PAIR_TRIES - tries })));
        for (;;) {
          const next = yield* Effect.raceAllFirst([
            Effect.map(receive(), (m) => ({ m }) as const),
            Effect.as(Deferred.await(asking.away), { away: true } as const),
            Effect.map(Deferred.await(settledOf(asking)), (settled) => ({ settled }) as const),
            Effect.as(Effect.sleep(Math.max(0, asking.until - inner.host.nowMs())), { late: true } as const),
          ]);
          if ("away" in next) return yield* d.send({ t: "no", error: "denied" });
          // (its code proved here before, approved since from what was kept of it, `approvePending`: that approval said on
          // this line as its own would be, never a refusal, so the new device still waiting on it is let in at once)
          if ("settled" in next) return yield* d.send(next.settled);
          if ("late" in next) return yield* d.send({ t: "no", error: "late" });
          if (next.m === null || !isObject(next.m)) return;
          const m = next.m;
          if (m.t === "pake") {
            if (tries >= PAIR_TRIES) return yield* d.send({ t: "no", error: "tries" });
            tries++;
            forgetV2();
            expect = null;
            const p = pakeStart(asking.code, session, (b) => inner.host.randomBytes(b));
            // (asked into the person's own locks: the root each is, which the new device takes a lock read elsewhere
            // by once its answer is lost, `recoverJoined`; it trusts it only once this MAC checks)
            const roots = asking.personal ? rootsOf(inner, asking.personal.subs) : null;
            if (m.v === PAIR_WIRE_V2) {
              if (!isPairNonce(m.nonce) || nonces.has(m.nonce)) return yield* d.send({ t: "no", error: "bad_share" });
              nonces.add(m.nonce);
              const key = pakeKeyV2(p, unhex(str(m.y) ?? ""), "trusted");
              if (key === null) return yield* d.send({ t: "no", error: "bad_share" });
              const tNonce = pairNonce((b) => inner.host.randomBytes(b));
              const expiresAt = Math.floor(asking.until);
              const rc = rootsCanon(roots);
              expectV2 = { key, nonce: m.nonce, tNonce, expiresAt, roots: rc };
              const mac = macTrustedV2(key, m.nonce, tNonce, expiresAt, rc);
              yield* d.send({ t: "pake", y: hex(p.share), mac: hex(mac), v: PAIR_WIRE_V2, tNonce, expiresAt, ...(roots !== null ? { roots } : {}) });
              continue;
            }
            const keys = pakeKeys(p, unhex(str(m.y) ?? ""), "trusted");
            if (keys === null) return yield* d.send({ t: "no", error: "bad_share" });
            expect = keys.theirs;
            yield* d.send({ t: "pake", y: hex(p.share), mac: hex(keys.mine), ...(roots !== null ? { roots } : {}) });
          } else if (m.t === "confirm" && (expectV2 !== null || (expect !== null && sameMac(expect, unhex(str(m.mac) ?? ""))))) {
            // Under v2 the new device's MAC is checked over all it said of itself (`joinCanon` of its hello and the
            // `later` its confirmation carries) before any of it is taken here. A MAC that does not check is a wrong code.
            if (expectV2 !== null) {
              const e: { key: Uint8Array; nonce: string; tNonce: string; expiresAt: number; roots: string } = expectV2;
              const join = joinCanon(joinFieldsOf(peer, hello.value, m.later));
              const ok = m.v === PAIR_WIRE_V2 && sameMac(macNewV2(e.key, e.nonce, e.tNonce, e.expiresAt, e.roots, join), unhex(str(m.mac) ?? ""));
              forgetV2();
              if (!ok) {
                yield* wrong;
                if (tries >= PAIR_TRIES) return;
                continue;
              }
            }
            const laterOk = laterChecks(inner, asking, m.later, me);
            // A new device that waits for it (`waitAsk`) is told its person is asked here now: what follows may take
            // them a while (their phone found, unlocked), and it waits PAIR_ASK_MS for it rather than PAIR_PROVE_MS.
            const waitAsk = m.waitAsk === true;
            // (a line gone meanwhile holds back nothing it would sign: its answer is lost as before, `signedAnyway`)
            if (waitAsk) yield* Effect.ignore(d.send({ t: "asking" }));
            const beat = waitAsk ? yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.sleep(PAIR_ASK_BEAT_MS), Effect.ignore(d.send({ t: "asking" }))))) : null; // timer: a heartbeat
            // (what it said of itself only now, the code proved: its key, name and box certificates, `personalAsked`;
            // or for a minimal fallback first-device hello, its personal log and device metadata, `admitLaterOf`)
            if (!laterOk) {
              if (beat !== null) yield* Fiber.interrupt(beat);
              return yield* d.send({ t: "no", error: "denied" });
            }
            // (kept before the person is asked, written down first: an approval their prompt or this app's end cuts off
            // is offered again on this device's prompts, `pendingApprovals`, with no code typed again; offered only once
            // this approval is over with something left (`proved`), never beside it: one asked for it meanwhile waits
            // for this approval's answer, `approvingPending`)
            asking.proved = false;
            const keptRes = yield* Effect.result(keepPending(inner, asking));
            const kept = keptRes._tag === "Success" ? keptRes.success : null;
            if (keptRes._tag === "Failure") {
              if (beat !== null) yield* Fiber.interrupt(beat);
              return yield* d.send({ t: "approved", workspaces: [], failed: [{ ws: asking.places[0]?.ws ?? (asking.personal ? personOf(asking.personal.subs[0]!) : ""), error: keptRes.failure.message }] });
            }
            const going = kept === null ? null : goingOf(inner, kept.id);
            const online = Effect.gen(function* () {
              const raw = yield* Effect.ensuring(approve(inner, asking, me), beat === null ? Effect.void : Fiber.interrupt(beat));
              const settled = yield* Effect.result(settlePending(inner, kept, raw));
              return { raw, settled };
            });
            // An interrupted run must also release callers waiting on this id.
            const { raw } = yield* Effect.onExit(online, (exit) => Effect.sync(() => {
              if (going === null) return;
              approvingPending.get(inner)?.delete(going.id);
              Deferred.doneUnsafe(going.done, exit._tag === "Failure" ? exit : pendingAnswer(exit.value.raw, exit.value.settled));
            }));
            const rawFailed = arr(raw.failed);
            asking.proved = kept !== null && rawFailed.length > 0 && pendingOf(inner, kept.account).some((x) => x.id === kept.id && pendingRemaining(inner, x) !== null);
            if (asking.proved) told(inner);
            // Nothing signed only because the person here did not get through the system's prompt (turned it down, or
            // the app not in front as it came up: a phone gone dark while the code was read off it): the code stays
            // good and that try is not counted, so the same code typed again once they are back signs it in.
            const retryable = waitAsk && arr(raw.workspaces).length === 0 && rawFailed.length > 0 && rawFailed.every((f) => f.code === "user_cancelled" || f.code === "not_in_front");
            if (retryable) {
              tries = Math.max(0, tries - 1);
              expect = null;
              // (said in this device's words, as its other answers are: what to do on it, then to type the code again)
              const away = rawFailed.some((f) => f.code === "not_in_front");
              // (kept: to approve it on that device too, where; nothing kept (a root's confirmation): the code alone)
              const said = asking.proved ? (away ? "core-misc.lock.pairRetryAwayKept" : "core-misc.lock.pairRetryCancelledKept") : (away ? "core-misc.lock.pairRetryAway" : "core-misc.lock.pairRetryCancelled");
              yield* d.send({ t: "retry", left: PAIR_TRIES - tries, error: t(said) });
              continue;
            }
            return yield* d.send({ ...raw, failed: rawFailed.map((f) => ({ ws: f.ws, error: f.error })) });
          } else {
            expect = null;
            forgetV2();
            yield* wrong;
            if (tries >= PAIR_TRIES) return;
          }
        }
      }),
      Effect.sync(() => {
        forgetV2();
        if (all.get(peer) === asking) all.delete(peer);
        told(inner);
      }),
    );
  }));
}

/// What the new device said of itself only with its confirmation (`later`), taken into `a` as each part of what it asks
/// needs (`laterOf`, `admitLaterOf`, `adoptRootLaterOf`): false where any refuses it.
function laterChecks(inner: Inner, a: Asking, later: unknown, me: string): boolean {
  if (a.personal?.later === true && !laterOf(a, later)) return false;
  if (a.places.some((p) => p.admit?.later === true) && !admitLaterOf(inner, a, later)) return false;
  if (a.adoptRoot?.later === true && !adoptRootLaterOf(inner, a, later, me)) return false;
  return true;
}


/// What a new device that asked with its personal part to come later said of itself with its confirmation (`later`):
/// taken into `a` (its key, name, signer and box certificates), as a hello says them. False where it said no key.
function laterOf(a: Asking, later: unknown): boolean {
  const key = str(get(get(later, "personal"), "key"));
  if (a.personal === undefined || key === null || !key.startsWith("ed25519:")) return false;
  const certs = get(later, "boxCerts");
  a.personal = { subs: a.personal.subs, key };
  a.label = (str(get(later, "label")) ?? "").slice(0, 120);
  a.signKey = a.kind === "app" ? str(get(later, "sign_key")) : null;
  if (a.kind === "app" && isObject(certs)) a.boxCerts = certs as Record<string, BoxCert>;
  return true;
}

/// What a new device that asked with a minimal checked-admit hello (`fallbackWorkspaces`) sent with its confirmation
/// (`later`): verifies the signed cloud credential (matching `sub` and the signed roster email) and the personal log
/// for each deferred admission place, and fills its `lock` genesis hash and device metadata before signing. False if
/// any credential or log is missing, invalid, mismatched, or rejected by the rules.
function admitLaterOf(inner: Inner, a: Asking, later: unknown): boolean {
  if (!isObject(later)) return false;
  const now = Math.floor(inner.host.nowMs() / 1000);
  const rawCreds = get(later, "credentials");
  const rawLogs = get(later, "logs");
  for (const p of a.places) {
    if (p.admit?.later !== true) continue;
    const force = inForceOf(inner, p.ws);
    if (force.said !== "on") return false;
    const token = isObject(rawCreds) ? str(rawCreds[p.ws]) : null;
    const c = token !== null ? credentialOf(token, force.settings?.cloud_keys, p.ws, a.device, now) : null;
    if (c === null || c.sub !== p.sub || c.email.trim().toLowerCase() !== p.admit.email.trim().toLowerCase()) return false;
    const log = (isObject(rawLogs) && Object.hasOwn(rawLogs, p.sub) && Array.isArray(rawLogs[p.sub]) ? rawLogs[p.sub] : arr(get(later, "log"))) as Entry[];
    if (log.length === 0 || utf8(JSON.stringify(log)).length > CARRY_BYTES) return false;
    const chain = checkChain(log, p.sub);
    if (chain === null || ![...chain.devices.values()].some((d) => d.id === a.device)) return false;
    const lock = entryHash(log[0]!);
    const filled: Admit = { lock, role: p.admit.role, email: p.admit.email, again: p.admit.again };
    if (movedPlan(inner, p.ws, p.account, p.sub, filled) === null) return false;
    p.admit = filled;
  }
  const label = str(get(later, "label"));
  if (label !== null) a.label = label.slice(0, 120);
  const build = str(get(later, "build"));
  if (build !== null) a.build = build.slice(0, 64);
  if (a.kind === "app") {
    const signKey = str(get(later, "sign_key"));
    if (signKey !== null) a.signKey = signKey;
    const certs = get(later, "boxCerts");
    if (isObject(certs)) a.boxCerts = certs as Record<string, BoxCert>;
  }
  return true;
}

const HEX64_ROOT = /^[0-9a-f]{64}$/;

function wsRootHead(raw: unknown): AdoptTargetHead | null {
  if (!isObject(raw)) return null;
  const seq = raw.seq;
  const hash = str(raw.hash);
  const genesis = str(raw.genesis);
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0 || hash === null || genesis === null || !HEX64_ROOT.test(hash) || !HEX64_ROOT.test(genesis)) return null;
  const rawMoved = raw.movedRoots;
  if (rawMoved !== undefined) {
    if (!isObject(rawMoved)) return null;
    const movedRoots: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawMoved)) {
      if (!HEX64_ROOT.test(k) || typeof v !== "string" || !HEX64_ROOT.test(v)) return null;
      movedRoots[k] = v;
    }
    return { seq, hash, genesis, movedRoots };
  }
  return { seq, hash, genesis };
}

/// Validates a pure zero-disclosure `adoptRoot` pairing hello on a trusted device (`me`): confirms this device holds an
/// active station-confirmed workspace lock matching `genesis` and is an active authorized signing app device in `ws`.
/// Root confirmation grants ZERO device admission, personal-lock membership, or vault handover (`ownRequest: false`,
/// `willSign: false`); unadmitted devices proceed to standard `lock.pair` / `adb.personalJoin` after switching roots.
function adoptRootAsked(
  inner: Inner,
  hello: J,
  me: string,
): { ws: string; genesis: string; account: string; moved: boolean; place: Asking["places"][number]; who: { sub: string; email: string; name: string } } | null {
  const raw = get(hello, "adoptRoot");
  const ws = str(get(raw, "ws"));
  const genesis = str(get(raw, "genesis"));
  if (ws === null || genesis === null || !HEX64_ROOT.test(genesis) || !inner.host.appKeys) return null;
  const account = inner.workspaces.owner(ws);
  const signer = signerOf(inner);
  if (account === null || signer === null) return null;
  const h = held(inner, ws);
  if (!h?.head || h.cloudOnly === true || fold(h.entries).disabled || h.head.genesis !== genesis) return null;
  const now = Math.floor(inner.host.nowMs() / 1000);
  const isMoved = movedHere(inner, ws);
  if (isMoved) {
    const force = inForceOf(inner, ws);
    if (force.said !== "on") return null;
    const personal = inner.adb.personal();
    const root = personal.root(account);
    const key = personal.keyId(account);
    const mine = force.f.devices.get(me);
    if (
      root === null
      || personal.standing(account) !== "member"
      || force.f.persons.get(account) !== root
      || key === null
      || mine === undefined
      || mine.kind !== "app"
      || mine.sub !== account
      || personal.chain(account)?.devices.get(key)?.id !== me
    ) return null;
  } else {
    let lock;
    try {
      lock = checkLock(h.entries, now);
    } catch {
      return null;
    }
    if (lock.disabled) return null;
    const mine = lock.devices.get(me);
    if (mine?.sign_key !== signer || !mine.own) return null;
  }
  return {
    ws,
    genesis,
    account,
    moved: isMoved,
    place: { ws, sub: "", account, ...(isMoved ? { moved: true as const } : {}) },
    who: { sub: "", email: "", name: "" },
  };
}

/// Validates the post-PAKE `later` payload (`{ label, sub }`) on a pure root-confirmation exchange. `sub` is a
/// requester-reported honest-client policy guard (not a cryptographic security boundary on the approver, since the
/// approver writes nothing; the adversarial boundary is PAKE + `commitAdoptedRoot`'s verification against verified
/// station/Cloud state) so an honest regular member's device declines confirming root replacement for another account
/// even when all stations refuse the requester, while self / owner / admin proceed to biometric confirmation.
function adoptRootLaterOf(inner: Inner, a: Asking, later: unknown, me: string): boolean {
  if (a.adoptRoot === undefined || !isObject(later)) return false;
  const reqSub = str(get(later, "sub"));
  if (reqSub === null || reqSub === "") return false;
  const label = str(get(later, "label"));
  if (label !== null) a.label = label.slice(0, 120);
  const { ws, genesis } = a.adoptRoot;
  const account = a.places[0]?.account;
  const signer = signerOf(inner);
  const h = held(inner, ws);
  if (!account || signer === null || !h?.head || h.cloudOnly === true || fold(h.entries).disabled || h.head.genesis !== genesis) return false;
  const nowS = Math.floor(inner.host.nowMs() / 1000);
  if (movedHere(inner, ws)) {
    const force = inForceOf(inner, ws);
    if (force.said !== "on") return false;
    const myRole = force.f.members.get(account)?.role;
    if (reqSub !== account && myRole !== "owner" && myRole !== "admin") return false;
  } else {
    try {
      const lock = checkLock(h.entries, nowS);
      const mine = lock.devices.get(me);
      if (lock.disabled || mine?.sign_key !== signer || !mine.own) return false;
      const myRole = lock.members.get(mine.sub);
      if (reqSub !== mine.sub && myRole !== "owner" && myRole !== "admin") return false;
    } catch {
      return false;
    }
  }
  a.adoptRoot = { ws, genesis, reqSub };
  return true;
}

/// The roots of the person's own locks of `subs` held here (a lock begun as the code showed, `seedFor`, too): what the
/// new device asking into them goes by where the approval does not reach it (`recoverJoined`). A root is no secret (the
/// stations keep it, a workspace binds it), so it goes before the code is proved; the new device takes it only once
/// this device proved it knows the code (`tryOne`). Null where none is held.
function rootsOf(inner: Inner, subs: readonly string[]): Record<string, string> | null {
  const personal = inner.adb.personal();
  const roots = Object.fromEntries(subs.flatMap((s) => {
    const r = personal.root(s);
    return r === null ? [] : [[s, r] as const];
  }));
  return Object.keys(roots).length > 0 ? roots : null;
}

/// The new device signed in where it asked and this device approves it: an app as one that signs too, a web page for
/// WEB_DEVICE_SECS; its person made a member first where the lock has not heard of them.
function approve(inner: Inner, a: Asking, me?: string): Effect.Effect<J> {
  return Effect.gen(function* () {
    // Pure workspace root confirmation (`lock.adoptNewRoot`): NEVER writes workspace locks, personal locks, or vault
    // handovers — prompts the user once, re-verifies this device's active standing & `inForce.said === "on"`, and
    // returns ONLY the PAKE-authenticated `wsRoots[ws]` commitment.
    if (a.adoptRoot !== undefined) {
      const adoptWs = a.adoptRoot.ws;
      const adoptGen = a.adoptRoot.genesis;
      const confirmed = yield* Effect.result(askPerson(inner, t("core-misc.lock.reason.adoptApprove", { name: deviceText(a) })));
      if (confirmed._tag === "Failure") {
        return { t: "approved", workspaces: [], failed: [{ ws: adoptWs, error: confirmed.failure.message, code: confirmed.failure.code }] };
      }
      const hNow = held(inner, adoptWs);
      const nowS = Math.floor(inner.host.nowMs() / 1000);
      const signerNow = signerOf(inner);
      const accountNow = a.places[0]?.account;
      const reqSub = a.adoptRoot.reqSub;
      let validNow = Boolean(hNow?.head && hNow.cloudOnly !== true && !fold(hNow.entries).disabled && hNow.head.genesis === adoptGen && signerNow !== null && accountNow && reqSub);
      let movedRoots: Record<string, string> | undefined;
      if (validNow && movedHere(inner, adoptWs)) {
        const forceNow = inForceOf(inner, adoptWs);
        const personal = inner.adb.personal();
        const myRoot = personal.root(accountNow!);
        const myKey = personal.keyId(accountNow!);
        const mineNow = me !== undefined ? live(forceNow.f.devices.get(me), nowS) : undefined;
        const myRoleNow = forceNow.f.members.get(accountNow!)?.role;
        if (
          forceNow.said !== "on"
          || myRoot === null
          || personal.standing(accountNow!) !== "member"
          || forceNow.f.persons.get(accountNow!) !== myRoot
          || myKey === null
          || mineNow === undefined
          || mineNow.kind !== "app"
          || mineNow.sub !== accountNow
          || personal.chain(accountNow!)?.devices.get(myKey)?.id !== me
          || (reqSub !== accountNow && myRoleNow !== "owner" && myRoleNow !== "admin")
        ) {
          validNow = false;
        } else {
          movedRoots = movedRootHeads(inner, adoptWs);
          if (Object.keys(movedRoots).length === 0) validNow = false;
        }
      } else if (validNow && hNow?.head) {
        try {
          const lockNow = checkLock(hNow.entries, nowS);
          const mineNow = me !== undefined ? lockNow.devices.get(me) : undefined;
          const myRoleNow = mineNow ? lockNow.members.get(mineNow.sub) : undefined;
          if (lockNow.disabled || mineNow?.sign_key !== signerNow || !mineNow.own || (reqSub !== mineNow.sub && myRoleNow !== "owner" && myRoleNow !== "admin")) validNow = false;
        } catch {
          validNow = false;
        }
      }
      if (!validNow || !hNow?.head) {
        return { t: "approved", workspaces: [], failed: [{ ws: adoptWs, error: t("core-misc.lock.changedMeanwhile", { what: t("core-misc.lock.reason.adoptNewRoot") }), code: "lock_refused" }] };
      }
      const wsRoots: Record<string, AdoptTargetHead> = {
        [adoptWs]: movedRoots !== undefined ? { ...hNow.head, movedRoots } : hNow.head,
      };
      return { t: "approved", workspaces: [adoptWs], failed: [], wsRoots };
    }
    const done: string[] = [];
    const failed: { ws: string; error: string; code: string }[] = [];
    const chains: Record<string, Entry[]> = {};
    let boxPriv: Uint8Array | null = null;
    const handed: HandedVault[] = [];
    // Into the person's own lock first, then (asked into both) the workspaces that let it in by their own entry, which
    // sign with this device's own key and ask nobody again.
    if (a.personal) {
      const { subs, key } = a.personal;
      const reason = t("core-misc.personal.reason.add");
      const needBox = a.kind === "app" && a.signKey !== null && needsBoxForHandover(inner, a.device, subs, [], a.boxCerts);
      // The key, read once the code is proved and once for every account (their lock begun in this ask where they have
      // none, personal-lock.ts `seedFor`): one turned down is not asked again for the next account. When personal
      // vaults also need unsealing for handover, read `BOX_KEY` in the very same biometric prompt (`seedForWith`).
      let seed: Uint8Array | null = null;
      let seedErr: CoreError | null = null;
      for (const sub of subs) {
        if (seed === null && seedErr === null) {
          const got = yield* Effect.result(needBox ? inner.adb.personal().seedForWith(sub, reason, [BOX_KEY]) : Effect.map(inner.adb.personal().seedFor(sub, reason), (s) => ({ seed: s, extra: [] as (Uint8Array | null)[] })));
          if (got._tag === "Success") {
            seed = got.success.seed;
            boxPriv = got.success.extra[0] ?? null;
          } else if (got.failure.code !== "personal_outside") seedErr = got.failure;
          else {
            failed.push({ ws: personOf(sub), error: got.failure.message, code: got.failure.code });
            continue;
          }
        }
        if (seedErr !== null) {
          failed.push({ ws: personOf(sub), error: seedErr.message, code: seedErr.code });
          continue;
        }
        // (put on the person's lock, then in the workspaces' where they bound it, as one: `withBound`)
        const add = inner.adb.personal().addDevice(sub, { key, id: a.device, label: a.label, ...(a.signKey !== null ? { sign_key: a.signKey } : {}) }, reason, seed, true);
        const added = yield* Effect.result(withBound(inner, sub, Effect.tap(add, () => putOnBound(inner, sub, { id: a.device, label: a.label, signKey: a.signKey }))));
        if (added._tag === "Success") chains[sub] = added.success;
        else failed.push({ ws: personOf(sub), error: added.failure.message, code: added.failure.code });
      }
      const joinedSubs = Object.keys(chains);
      done.push(...joinedSubs.map(personOf));
      if (joinedSubs.length > 0 && a.kind === "app" && a.signKey !== null && a.boxCerts) {
        handed.push(...(yield* handoverForApproved(inner, { device: a.device, signKey: a.signKey, subs: joinedSubs, workspaces: [], boxCerts: a.boxCerts, boxPriv, chains })));
      }
    }
    // Where the chain moved: one `web` entry of the person's own log lets the page into every such workspace of theirs,
    // the person asked once for all of them (not once a workspace); the others' chains as before, in the same approval.
    // Someone's first device where the chain moved: `member` (after the removal of what bound them before, where it
    // did) said in this person's own log, the person asked once a workspace; let in by the stations as their state
    // names it, its hello bringing its log.
    for (const p of a.places.filter((x) => x.admit !== undefined)) {
      const admit = p.admit!;
      // The role accepted at the code may be a day old. A newer view may veto it, never raise it.
      const guard = (f: Folded) => {
        const viewed = str(arr(get(view(inner, p.ws), "members")).find((m) => m?.sub === p.sub)?.role);
        if (viewed === null || lower(admit.role, viewed) !== admit.role) {
          return new CoreError("lock_changed", t("core-misc.lock.changedMeanwhile", { what: admit.email || nameOf(inner, p.ws) }));
        }
        return firstAdmitRefusal(inner, p.ws, f, p.sub, admit.email, admit.again);
      };
      const said = yield* Effect.result(sayAdmit(inner, p.account, p.ws, admitSaid(p.sub, admit), admit.again ? admit.email : (a.email || a.name), guard));
      // (what this person noted as they added them here is used: it goes, `unnote`)
      if (said._tag === "Success") {
        done.push(p.ws);
        unnote(inner, p.ws, p.sub, admit.email);
        // (a newcomer let in where the chain moved: their ask off the list, as below)
        if (requestedHere(inner, p.ws, a.device)) letIn(inner, p.ws, p.account, a.device);
      } else failed.push({ ws: p.ws, error: said.failure.message, code: said.failure.code });
    }
    // (and, moved nowhere, a web page of this person's own where the chain binds them to the lock of theirs pinned here:
    // that lock's `web` too, which lets it into every workspace that binds them at once, views/lock.ts `boundHere`)
    const viaLog = (p: (typeof a.places)[number]) => (p.moved === true && p.admit === undefined) || (a.kind === "web" && p.moved !== true && p.admit === undefined && p.joins !== true && p.sub === inner.workspaces.owner(p.ws) && boundHere(inner, p.ws, p.sub));
    const moved = a.places.filter(viaLog);
    if (moved.length > 0) {
      const sub = moved[0]!.sub;
      const exp = Math.floor(inner.host.nowMs() / 1000) + WEB_DEVICE_SECS;
      const put = yield* Effect.result(inner.adb.personal().web(sub, "web", { id: a.device, label: a.label, exp }, t("core-misc.personal.reason.add")));
      for (const p of moved) {
        if (put._tag === "Success") done.push(p.ws);
        else failed.push({ ws: p.ws, error: put.failure.message, code: put.failure.code });
      }
      const within = asked(inner);
      for (const p of moved) yield* within.wait(Effect.ignore(read(inner, p.ws), { log: "Unhandled", message: "pairing workspace read" }));
    // (a newcomer let in by their people's logs: their ask off the list too, as below)
    if (put._tag === "Success") for (const p of moved) if (requestedHere(inner, p.ws, a.device)) letIn(inner, p.ws, p.account, a.device);
    }
    const signedWs: string[] = [];
    for (const p of a.places) {
      if (p.moved === true || moved.includes(p)) continue;
      const body: J = { id: a.device, sub: p.sub, kind: a.kind, label: a.label };
      if (a.kind === "app" && a.signKey !== null) body.sign_key = a.signKey;
      if (a.kind === "web") body.exp = Math.floor(inner.host.nowMs() / 1000) + WEB_DEVICE_SECS;
      // (what it waits on of the workspace's stations ends with lock.ts ASKED_MS, the read after it too: the person who
      // typed the code waits on it; 2026-11-12, the workspace's one station asleep, 45 s)
      const within = asked(inner);
      const lock = new Lock(inner, p.ws, p.account, null, { byHand: true, within });
      const signed = yield* Effect.result(Effect.andThen(p.joins === true ? lock.admit(p.sub, a.email) : Effect.void, lock.append("device", body)));
      if (signed._tag === "Success") {
        done.push(p.ws);
        signedWs.push(p.ws);
        // (a newcomer let in: their ask to be let in off the list its owners and admins see, views/lock-newcomers.ts)
        if (requestedHere(inner, p.ws, a.device)) letIn(inner, p.ws, p.account, a.device);
      } else failed.push({ ws: p.ws, error: signed.failure.message, code: signed.failure.code });
      yield* within.wait(Effect.ignore(read(inner, p.ws), { log: "Unhandled", message: "pairing workspace read" }));
    }
    if (signedWs.length > 0 && a.kind === "app" && a.signKey !== null && a.boxCerts) {
      const remainingWs = signedWs.filter((ws) => !handed.some((h) => h.ws === ws));
      if (remainingWs.length > 0) {
        if (boxPriv === null && inner.host.secureGet && needsBoxForHandover(inner, a.device, [], remainingWs, a.boxCerts)) {
          const got = yield* Effect.result(inner.host.secureGet(BOX_KEY, { user: true, reason: t("core-misc.personal.reason.add") }));
          if (got._tag === "Success") boxPriv = got.success;
        }
        handed.push(...(yield* handoverForApproved(inner, { device: a.device, signKey: a.signKey, subs: [], workspaces: remainingWs, boxCerts: a.boxCerts, boxPriv })));
      }
    }
    boxPriv?.fill(0);
    return { t: "approved", workspaces: done, failed, ...(a.personal ? { chains } : {}), ...(handed.length > 0 ? { vaults: handed } : {}) };
  });
}

/// The `lockPrompts` topic's `pairing`: the new devices showing this one's code, oldest first, but those whose prompt
/// was closed.
function shown(inner: Inner): J[] {
  return [...askingsOf(inner).values()]
    .filter((a) => !a.hidden)
    .sort((a, b) => a.at - b.at)
    .map((a) => {
      // Who reads the code out decides this: that it also lets someone new into the lock is said as they do. Where the
      // chain moved, with the role approving says (`admitOf`'s, the note lowered to the view's): 批准后以管理员身份加入
      // where it asks into that one workspace alone, else each by its name (one bare among several listed would read
      // as said of them all).
      const joins = a.places.filter((p) => p.joins === true && p.admit === undefined).map((p) => nameOf(inner, p.ws));
      const admits = a.places.flatMap((p) => (p.admit !== undefined ? [{ ws: p.ws, text: t("core-misc.lock.pairRole", { role: roleText(p.admit.role) }) }] : []));
      const role = admits.length === 0 ? null : admits.length === 1 && a.places.length === 1 ? admits[0]!.text : admits.map((x) => t("core-misc.lock.inWorkspace", { name: nameOf(inner, x.ws), error: x.text })).join(t("core-misc.lock.listSep"));
      const code = deviceVerifyCode(a.device);
      const willSign = a.kind === "app" && a.signKey !== null;
      const handoverVaults = willSign && a.boxCerts
        ? previewHandoverVaults(inner, {
            device: a.device,
            subs: a.personal ? a.personal.subs : [],
            workspaces: a.places.filter((p) => p.moved !== true && p.sub === p.account).map((p) => p.ws),
            boxCerts: a.boxCerts,
          })
        : [];
      return {
        device: a.device, name: a.name, email: a.email, kind: a.kind, label: a.label, code: a.code, created_at: a.at,
        deviceText: deviceText(a) + (joins.length > 0 ? t("core-misc.lock.pairJoins", { names: joins.join(t("core-misc.lock.listSep")) }) : ""),
        ...(code ? { deviceCode: code } : {}),
        ...(a.build ? { build: a.build } : {}),
        ownRequest: (a.personal !== undefined || a.places.length > 0) && a.places.every((p) => p.sub === p.account),
        willSign,
        ...(handoverVaults.length > 0 ? { handoverVaults } : {}),
        ...(role !== null ? { roleText: role } : {}),
        until: a.until, untilText: untilText(inner, a.until),
        // (asked into the person's own lock: the workspaces that lock lets it in to, as one approved into theirs is
        // shown: people are not asked to tell the two apart, the user, 2026-11-10)
        workspaces: [...new Set([...(a.personal ? boundTo(inner, a.personal.subs) : []), ...a.places.map((p) => p.ws)])].map((ws) => {
          const v = view(inner, ws);
          return { id: ws, name: nameOf(inner, ws), emoji: str(get(v, "emoji")), icon: str(get(v, "icon")) };
        }),
      };
    });
}

/// The workspaces where the lock of their own that `subs` have here is the one their member bound: what a device put on
/// it is let in to.
function boundTo(inner: Inner, subs: string[]): string[] {
  const personal = inner.adb.personal();
  return inner.workspaces.owned().flatMap(([ws, sub]) => {
    const h = held(inner, ws);
    if (!subs.includes(sub) || !h?.head) return [];
    const f = stateOf(inner, ws, h.entries);
    const bound = f.persons.get(sub);
    return !f.disabled && bound !== undefined && bound === personal.root(sub) ? [ws] : [];
  });
}

/// 14:05 前有效 (live 5m code) / 12月12日 14:05 前有效 (24h pending approval).
const untilText = (inner: Inner, until: number) => t("core-misc.lock.pairUntil", { time: format.clock(until, inner.host.utcOffsetMin(until)) });
const pendingUntilText = (inner: Inner, until: number) => t("core-misc.lock.pairUntil", { time: format.dateClock(until, inner.host.utcOffsetMin(until)) });

function deny(inner: Inner, device: string): Effect.Effect<null, CoreError> {
  return Effect.gen(function* () {
    const a = askingsOf(inner).get(device);
    if (!a) return null;
    // The refusal is final only once the exact request on this connection is gone from disk.
    if (a.kept !== undefined) yield* dismissPending(inner, a.kept.id, a.kept.account);
    Deferred.doneUnsafe(a.away, Effect.void);
    return null;
  });
}

// ── approvals that did not finish (`pendingApprovals`) ──
//
// A new device whose code was proved here is kept, before the person is asked (`approve`), in the approving account's
// own database (data.ts PAIR_PENDING_TABLE, `pair-pending-joins`): what it asked and what it said of itself, never the
// code or the exchange's key. Approved whole, it goes at once. Its approval cut off (the person turned the system's
// prompt down, the app not in front, a part refused, the app ended as it asked), it stays: this device's prompts offer it
// (`lockPrompts` `pendingApprovals`), and only the person's press asks them again (`lockPrompt.approvePending`): nothing
// asks them as the app starts or in the background. At most PENDING_MOST, each PENDING_MS; one approved meanwhile
// elsewhere (on the person's own lock, its places let in) is no longer offered.

/// How long an approval that did not finish is offered, and how many at most.
export const PENDING_MS = 24 * 60 * 60_000;
export const PENDING_MOST = 16;

type Pending = {
  id: string; account: string; device: string; name: string; email: string; kind: "app" | "web"; label: string; build: string; signKey: string | null;
  personal?: { subs: string[]; key: string }; places: Asking["places"]; boxCerts?: Record<string, BoxCert>; created_at: number; expiresAt: number;
};

/// What is kept of one account; null when the stored document is malformed (never overwrite corrupt records).
function readPending(inner: Inner, account: string): Pending[] | null {
  const doc = inner.data.record(PAIR_PENDING_TABLE, account);
  if (doc === undefined) return [];
  if (!isObject(doc) || doc.v !== 1 || !Array.isArray(doc.items)) return null;
  const items: unknown[] = doc.items;
  return items.every((p): p is Pending => validPending(p, account)) ? items : null;
}

function validPending(p: unknown, account: string): p is Pending {
  if (!isObject(p) || p.account !== account || (p.kind !== "app" && p.kind !== "web")) return false;
  if (![p.id, p.device, p.name, p.email, p.label, p.build].every((v) => typeof v === "string")) return false;
  if (p.signKey !== null && typeof p.signKey !== "string") return false;
  if (!Number.isSafeInteger(p.created_at) || !Number.isSafeInteger(p.expiresAt)) return false;
  if (p.boxCerts !== undefined && !isObject(p.boxCerts)) return false;
  const own = p.personal;
  if (own !== undefined && (!isObject(own) || typeof own.key !== "string" || !Array.isArray(own.subs) || !own.subs.every((s) => typeof s === "string"))) return false;
  return Array.isArray(p.places) && p.places.every((x: unknown) => {
    if (!isObject(x) || typeof x.ws !== "string" || typeof x.sub !== "string" || typeof x.account !== "string") return false;
    if ((x.moved !== undefined && x.moved !== true) || (x.joins !== undefined && typeof x.joins !== "boolean")) return false;
    const ad = x.admit;
    return ad === undefined || (x.moved === true && isObject(ad) && typeof ad.lock === "string" && typeof ad.email === "string"
      && typeof ad.again === "boolean" && typeof ad.role === "string" && RANKS.includes(ad.role));
  });
}

/// What is kept of one account (none where it cannot be read as written).
function pendingOf(inner: Inner, account: string): Pending[] {
  return readPending(inner, account) ?? [];
}

/// Whether what is kept of `account` outlives the app: its database on disk and writable, never one kept in memory alone
/// (its file not opened) nor read-only. Nothing is written where it would not: the write fails `storage` first.
function pendingOnDisk(inner: Inner, account: string): Effect.Effect<void, CoreError> {
  return inner.data.isPersistentDb(inner.data.db(account)) ? Effect.void : Effect.fail(new CoreError("storage", "account database is not on disk"));
}

function putPending(inner: Inner, account: string, items: Pending[]): Effect.Effect<void, CoreError> {
  if (items.length === 0) inner.data.forgetRecord(PAIR_PENDING_TABLE, account);
  else inner.data.put(PAIR_PENDING_TABLE, account, { v: 1, items });
  // The cache has either committed or been restored when the writer answers.
  return Effect.uninterruptible(Effect.ensuring(
    Effect.mapError(inner.data.writtenDurableForAccount(account), (e) => new CoreError("storage", e.message)),
    Effect.sync(() => told(inner)),
  ));
}

/// Event-driven pruning of expired or already-admitted pending approvals across all accounts.
/// Whether anything kept is to go (`prunePending`), read of what is kept alone.
function pendingStaleAny(inner: Inner): boolean {
  return inner.accounts.list().some((acc) => (readPending(inner, acc.sub) ?? []).some((p) => pendingRemaining(inner, p) !== p));
}

const pruneAsked = new WeakSet<Inner>();

/// A write notifies the prompts after the transaction ends. Return whether one started.
function prunePending(inner: Inner): boolean {
  let writing = false;
  for (const acc of inner.accounts.list()) {
    const items = readPending(inner, acc.sub);
    if (items === null || items.length === 0) continue;
    // (each kept as what is left of it: a part let in since goes, the whole once nothing is left)
    const left = items.map((p) => approvingPending.get(inner)?.has(p.id) ? p : pendingRemaining(inner, p));
    if (left.some((x, i) => x !== items[i]) && inner.data.isPersistentDb(inner.data.db(acc.sub))) {
      writing = true;
      inner.runner.fork(Effect.ignore(putPending(inner, acc.sub, left.filter((x): x is Pending => x !== null))));
    }
  }
  return writing;
}

export function personalChanged(inner: Inner): void {
  if (!prunePending(inner)) told(inner);
}

/// What of `p` is still to be approved, as the locks held here say (`pendingRemaining`): the person's own locks it asked
/// into that do not name it yet, and the places that do not let it in yet; null where nothing is (all let in) or it is
/// too old. A part approved is never offered again, whatever was written of it (a write of its settling that failed).
function pendingRemaining(inner: Inner, p: Pending): Pending | null {
  const now = inner.host.nowMs();
  if (now > p.expiresAt) return null;
  if (p.personal === undefined && p.places.length === 0) return p;
  const secs = Math.floor(now / 1000);
  const personal = inner.adb.personal();
  const subs = p.personal?.subs.filter((sub) => {
    const chain = personal.chain(sub);
    return !chain || chain.retired === true || chain.devices.get(p.personal!.key)?.id !== p.device;
  }) ?? [];
  const places = p.places.filter((place) => {
    const h = held(inner, place.ws);
    if (!h?.head) return true;
    const f = stateOf(inner, place.ws, h.entries);
    if (place.admit !== undefined && f.persons.get(place.sub) !== place.admit.lock) return true;
    return !allFoldedDevices(f).some((d) => d.id === p.device && d.sub === place.sub && d.kind === p.kind
      && (p.kind !== "app" || p.signKey === null || d.sign_key === p.signKey) && live(d, secs) !== undefined);
  });
  if (subs.length === 0 && places.length === 0) return null;
  if (places.length === p.places.length && subs.length === (p.personal?.subs.length ?? 0)) return p;
  const rest: Pending = { ...p, places };
  if (p.personal !== undefined && subs.length > 0) rest.personal = { subs, key: p.personal.key };
  else delete rest.personal;
  return rest;
}

/// The oldest requests first. A live code offers a retry only once its approval has finished.
function pendingShownOf(inner: Inner): Pending[] {
  const live = askingsOf(inner);
  return inner.accounts.list()
    .flatMap((acc) => pendingOf(inner, acc.sub))
    .map((p) => pendingRemaining(inner, p))
    .filter((p): p is Pending => {
      if (p === null) return false;
      const la = live.get(p.device);
      return la === undefined || la.proved === true;
    })
    .sort((a, b) => a.created_at - b.created_at);
}

/// The account whose database keeps what `a` asked: its first place's, else its first person's.
const pendingAccount = (a: Asking): string | null => a.places[0]?.account ?? a.personal?.subs[0] ?? null;

/// `a` kept, before its person is asked, durably committed to SQLite (a root's confirmation is not: it lets nobody in).
/// The one kept before for the same device goes. Fails with `storage` if the existing document is corrupt or commit fails.
function keepPending(inner: Inner, a: Asking): Effect.Effect<{ account: string; id: string } | null, CoreError> {
  return Effect.gen(function* () {
    const account = pendingAccount(a);
    if (a.adoptRoot !== undefined || account === null || (a.personal === undefined && a.places.length === 0)) return null;
    const existing = readPending(inner, account);
    if (existing === null) return yield* Effect.fail(new CoreError("storage", "pending approvals record is unreadable"));
    yield* pendingOnDisk(inner, account);
    const b = new Uint8Array(8);
    inner.host.randomBytes(b);
    const now = inner.host.nowMs();
    const p: Pending = {
      id: hex(b), account, device: a.device, name: a.name, email: a.email, kind: a.kind, label: a.label, build: a.build, signKey: a.signKey,
      ...(a.personal !== undefined ? { personal: { subs: [...a.personal.subs], key: a.personal.key } } : {}),
      places: a.places.map((x) => ({ ...x })),
      ...(a.boxCerts !== undefined ? { boxCerts: a.boxCerts } : {}),
      created_at: Math.floor(now / 1000), expiresAt: Math.floor(now + PENDING_MS),
    };
    const kept = existing.filter((x) => x.device !== a.device).map((x) => pendingRemaining(inner, x)).filter((x): x is Pending => x !== null);
    a.kept = { account, id: p.id };
    yield* putPending(inner, account, [...kept, p].slice(-PENDING_MOST));
    return { account, id: p.id };
  });
}

/// What came of approving the one kept as `kept`: approved whole, it goes; else what was let in comes off it (where only
/// the person's prompt stood in the way, nothing was).
function settlePending(inner: Inner, kept: { account: string; id: string } | null, raw: J): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (kept === null) return;
    const items = readPending(inner, kept.account);
    if (items === null) return yield* Effect.fail(new CoreError("storage", "pending approvals record is unreadable"));
    const p = items.find((x) => x.id === kept.id);
    if (p === undefined) return;
    yield* pendingOnDisk(inner, kept.account);
    const failed = new Set(arr(raw.failed).map((f) => str(get(f, "ws")) ?? ""));
    if (failed.size === 0) {
      yield* putPending(inner, kept.account, items.filter((x) => x.id !== kept.id));
    } else {
      const subs = p.personal?.subs.filter((s) => failed.has(personOf(s))) ?? [];
      const places = p.places.filter((x) => failed.has(x.ws));
      const rest: Pending = { ...p, places, ...(p.personal !== undefined ? { personal: { subs, key: p.personal.key } } : {}) };
      if (subs.length === 0) delete rest.personal;
      yield* putPending(inner, kept.account, rest.places.length === 0 && rest.personal === undefined ? items.filter((x) => x.id !== kept.id) : items.map((x) => (x.id === kept.id ? rest : x)));
    }
  });
}

/// The same RPC answer whether the press started the approval or joined one already in progress.
function pendingAnswer(raw: J, settled: Result.Result<void, CoreError>): Effect.Effect<unknown, CoreError> {
  const workspaces = arr(raw.workspaces);
  const failed = arr(raw.failed);
  if (workspaces.length === 0 && failed.length > 0) return Effect.fail(new CoreError(str(failed[0].code) ?? "lock_refused", str(failed[0].error) ?? ""));
  return Effect.succeed({
    workspaces, failed: failed.map((f) => ({ ws: f.ws, error: f.error })),
    ...(settled._tag === "Failure" ? { notKept: settled.failure.message } : {}),
  });
}

/// The live line a kept approval's device still waits on, its approval to say there once it is approved here.
function settledOf(a: Asking): Deferred.Deferred<J> {
  if (a.settled === undefined) a.settled = Deferred.makeUnsafe<J>();
  return a.settled;
}

/// `approvePending` calls under way, by id: one asked again meanwhile waits for the same answer, so the
/// person's prompt and the signing run once whatever presses or pages ask it.
const approvingPending = new WeakMap<Inner, Map<string, Deferred.Deferred<unknown, CoreError>>>();

/// The approval of kept `id` begun now (`approvingPending`): its answer to settle, as one asked meanwhile waits for it.
function goingOf(inner: Inner, id: string): { id: string; done: Deferred.Deferred<unknown, CoreError> } {
  let going = approvingPending.get(inner);
  if (going === undefined) approvingPending.set(inner, (going = new Map()));
  const done = Deferred.makeUnsafe<unknown, CoreError>();
  going.set(id, done);
  return { id, done };
}

/// The `lockPrompts` topic's `pendingApprovals`.
function pendingShown(inner: Inner): J[] {
  return pendingShownOf(inner).map((p) => {
    const joins = p.places.filter((x) => x.joins === true && x.admit === undefined).map((x) => nameOf(inner, x.ws));
    const admits = p.places.flatMap((x) => (x.admit !== undefined ? [{ ws: x.ws, text: t("core-misc.lock.pairRole", { role: roleText(x.admit.role) }) }] : []));
    const role = admits.length === 0 ? null : admits.length === 1 && p.places.length === 1 ? admits[0]!.text : admits.map((x) => t("core-misc.lock.inWorkspace", { name: nameOf(inner, x.ws), error: x.text })).join(t("core-misc.lock.listSep"));
    const code = deviceVerifyCode(p.device);
    const willSign = p.kind === "app" && p.signKey !== null;
    const handoverVaults = willSign && p.boxCerts
      ? previewHandoverVaults(inner, {
          device: p.device,
          subs: p.personal ? p.personal.subs : [],
          workspaces: p.places.filter((x) => x.moved !== true && x.sub === x.account).map((x) => x.ws),
          boxCerts: p.boxCerts,
        })
      : [];
    return {
      id: p.id, device: p.device, name: p.name, email: p.email, kind: p.kind, label: p.label,
      deviceText: deviceText(p) + (joins.length > 0 ? t("core-misc.lock.pairJoins", { names: joins.join(t("core-misc.lock.listSep")) }) : ""),
      ...(code ? { deviceCode: code } : {}),
      ownRequest: (p.personal !== undefined || p.places.length > 0) && p.places.every((x) => x.sub === x.account),
      willSign,
      ...(handoverVaults.length > 0 ? { handoverVaults } : {}),
      ...(role !== null ? { roleText: role } : {}),
      workspaces: [...new Set([...(p.personal ? boundTo(inner, p.personal.subs) : []), ...p.places.map((x) => x.ws)])].map((ws) => {
        const v = view(inner, ws);
        return { id: ws, name: nameOf(inner, ws), emoji: str(get(v, "emoji")), icon: str(get(v, "icon")) };
      }),
      created_at: p.created_at, expiresAt: p.expiresAt, untilText: pendingUntilText(inner, p.expiresAt),
    };
  });
}

/// `lockPrompt.approvePending {id}`: the one kept approved as it was asked (the person asked now, on their press), then
/// settled as an approval with its code is. Nothing let in: why, as the first refusal says.
function approvePending(inner: Inner, id: string): Effect.Effect<unknown, CoreError> {
  return Effect.suspend(() => {
    // (one under way, here or as its code was typed, `serveTrusted`: its answer)
    const already = approvingPending.get(inner)?.get(id);
    if (already !== undefined) return Deferred.await(already);
    prunePending(inner);
    const p = pendingShownOf(inner).find((x) => x.id === id);
    if (p === undefined) return Effect.fail(new CoreError("not_found", t("core-misc.lock.pendingGone")));
    const { done } = goingOf(inner, id);
    const run = Effect.gen(function* () {
      const a: Asking = {
        device: p.device, name: p.name, email: p.email, kind: p.kind, label: p.label, build: p.build, signKey: p.signKey, code: "",
        at: p.created_at, until: p.expiresAt, places: p.places.map((x) => ({ ...x })), hidden: true, away: Deferred.makeUnsafe<void>(),
        ...(p.personal !== undefined ? { personal: { subs: [...p.personal.subs], key: p.personal.key } } : {}),
        ...(p.boxCerts !== undefined ? { boxCerts: p.boxCerts } : {}),
      };
      const raw = yield* approve(inner, a);
      if (!inner.accounts.list().some((acc) => acc.sub === p.account)) return yield* Effect.fail(CoreError.signedOut(t("core-logic.accounts.signed_out")));
      const failed = arr(raw.failed);
      const workspaces = arr(raw.workspaces);
      // (its device still on a line here, its code proved on it: told there as an approval with its code is)
      if (workspaces.length > 0) {
        const la = askingsOf(inner).get(p.device);
        if (la?.proved === true && la.kept?.id === id) Deferred.doneUnsafe(settledOf(la), Effect.succeed({ ...raw, failed: failed.map((f) => ({ ws: f.ws, error: f.error })) }));
      }
      // (what is kept of it settled; one not written says so beside what was let in, never taken for nothing done:
      // what it still names is dropped once the locks read name the device, `pendingRemaining`)
      const settled = yield* Effect.result(settlePending(inner, { account: p.account, id: p.id }, raw));
      return yield* pendingAnswer(raw, settled);
    });
    return Effect.onExit(run, (exit) => Effect.sync(() => {
      approvingPending.get(inner)?.delete(id);
      Deferred.doneUnsafe(done, exit);
    }));
  });
}

/// `lockPrompt.dismissPending {id}`: the one kept no longer offered; fails with `storage` if persistence fails.
function dismissPending(inner: Inner, id: string, account?: string): Effect.Effect<null, CoreError> {
  return Effect.gen(function* () {
    // (each account's apart: another's record that cannot be read neither hides this one nor fails its dismissal)
    let unreadable = false;
    for (const acc of inner.accounts.list()) {
      if (account !== undefined && acc.sub !== account) continue;
      const items = readPending(inner, acc.sub);
      if (items === null) {
        unreadable = true;
        continue;
      }
      if (!items.some((x) => x.id === id)) continue;
      yield* pendingOnDisk(inner, acc.sub);
      yield* putPending(inner, acc.sub, items.filter((x) => x.id !== id));
      return null;
    }
    if (unreadable) return yield* Effect.fail(new CoreError("storage", "pending approvals record is unreadable"));
    return null;
  });
}

/// Its prompt closed: no longer shown, the code good until it is typed, turned away, or too old. Asked again (a new
/// connection), the new device shows a new code, put up again.
function hide(inner: Inner, device: string): void {
  const a = askingsOf(inner).get(device);
  if (!a || a.hidden) return;
  a.hidden = true;
  told(inner);
}

// ── the new device ──

/// A trusted device that showed a code, and the workspaces it approves this one in; `until`, when its code is too old
/// (ms, as this device saw it come); `confirmed`: the code's confirmation went to it (only then may it have signed this
/// device in); `roots`: asked into its person's own locks, the root of each as it said it once it proved the code
/// (`rootsOf`), by which a lock read elsewhere is taken where its answer is lost (`recoverJoined`).
/// The first field names the workspace of a checked first admission, through its final reply.
/// `retried`: the code proved on this line, the person there not through their prompt (`retry`): an approval it says
/// later, from what it kept of that proof (`approvePending`), is taken as this try's (`keep`, `approvedOf`).
export type Met = { id: string; d: Duplex; workspaces: string[]; requested?: readonly string[]; first?: string; until?: number; confirmed?: boolean; roots?: Record<string, string>; rootsKept?: boolean; hello?: J; v2?: boolean; retried?: boolean };
/// This device's try: how far it got, the trusted devices showing a code.
/// `lost`: a trusted device that showed a code ended since, others still showing theirs (the code typed may be its).
/// `approvedIn`, once `done`: the workspaces it was signed in to (of those it waited in, the others still wait).
/// `approvers`: in each workspace, the trusted devices it dials (its page names them: the person opens one of those).
/// `credentialErrors`: workspaces for which this try could not obtain the credential needed to ask for approval.
/// `searching`: other devices or newer locks are still being sought; `lastEnds`: why the last codes went away then.
/// `lockMoved`: told a workspace's lock moved while looking; `lockSigned`, while waiting for the lock to name this
/// device after a code was proved (`prove`). `asking`, while `checking`: the trusted device took the code and asks its
/// person on its own screen (`tryOne`'s `asking`), which the page says (`checkingText`). `elsewhere`: the person whose
/// lock kept by their stations beside the one pinned here this try joins (`personalBegin`'s `elsewhere`), its only one;
/// `told`, the devices it dials for it; `later`, what it says of itself only with the confirmation (`tryOne`).
/// `unverified`: the people whose devices it dials are several geneses' the stations keep, none pinned here, as the read
/// before it began said (personal-lock.ts `approversUnverified`), those devices kept: what the try goes by to its end,
/// whatever a later read says (`approvedNow`, `signedAnyway`, `personalPairState`, views/lock.ts lockView's `pair`).
export type Trying = { elsewhere?: string; adoptRoot?: { ws: string; expectedGenesis: string; oldGenesis: string; oldHash: string }; told?: readonly Device[]; unverified?: Map<string, readonly Device[]>; later?: J; state: "finding" | "code" | "checking" | "wrong" | "none" | "failed" | "done"; asking?: boolean; left?: number; error?: string; lost?: boolean; approvedIn?: string[]; workspaces: string[]; met: Map<string, Met>; run: number; approvers?: Map<string, string[]>; credentialErrors?: Map<string, string>; lockMoved?: (ws: string) => void; lockSigned?: (ws: string) => void; lockReading?: (ws: string) => void; searching?: boolean; lastEnds?: CoreError[]; offReread?: boolean; answering?: Map<string, Deferred.Deferred<void>> };

const tryings = new WeakMap<Inner, Trying>();
const pairHolds = new WeakMap<Trying, Deferred.Deferred<void>>();
let runs = 0;

/// Whether `places` (where a trusted device shows its code, or this device was approved) take in workspace `ws`: by
/// itself, or by the person's own lock of the account `ws` is this device's under (`person:<sub>`), which a member
/// carried by a moved workspace's chain unbound (`carriedUnbound`) asks into from that workspace's page, where that lock
/// is what lets the device in there (`byOwnLock`).
function coversWorkspace(inner: Inner, places: readonly string[], ws: string): boolean {
  if (places.includes(ws)) return true;
  if (isPerson(ws)) return false;
  const owner = inner.workspaces.owner(ws);
  return owner !== null && places.includes(personOf(owner)) && byOwnLock(inner, ws, owner);
}

/// Whether workspace `ws` lets `sub`'s devices in by their own lock: its chain moved to its people's own logs, or binds
/// them to a lock of their own. One whose chain binds them to none lets a device in only by its own entry, which an
/// approval into their own lock does not sign.
function byOwnLock(inner: Inner, ws: string, sub: string): boolean {
  return movedHere(inner, ws) || stateOf(inner, ws).persons.get(sub) !== undefined;
}

function mine(inner: Inner, ws: string): J | null {
  const y = tryings.get(inner);
  if (!y || !y.workspaces.includes(ws)) return null;
  const base = inner.meshNow()?.deviceId() ?? baseOf(inner);
  const thisDeviceCode = base ? deviceVerifyCode(base) : "";
  const thisDeviceText = deviceText({ kind: inner.host.appKeys ? "app" : "web", label: prefs.deviceName(inner.data) ?? "" });
  const selfFields = {
    ...(thisDeviceCode ? { thisDeviceCode } : {}),
    thisDeviceText,
  };
  const credentialError = y.credentialErrors?.get(ws);
  if (credentialError !== undefined) return { state: "failed", devices: 0, error: credentialError, ...selfFields };
  // Signed in elsewhere, not here: no trusted device that answered approves it in this one (2026-11-04: a web page
  // waiting in three workspaces, approved in two, showed this one's page as it was, its code typed, as though nothing
  // had come of it). Put on its person's own lock is signed in to every workspace of theirs (`coversWorkspace`), and
  // said by those workspaces' names, never the lock's own (people are not asked to tell the two apart).
  if (y.state === "done" && y.approvedIn !== undefined && !coversWorkspace(inner, y.approvedIn, ws)) {
    const where = [...new Set(y.approvedIn.flatMap((w) => (isPerson(w) ? [...inner.workspaces.owned()].filter(([x, o]) => personOf(o) === w && x !== ws && byOwnLock(inner, x, o)).map(([x]) => x) : [w])))];
    const names = where.map((w) => nameOf(inner, w)).filter((n) => n !== "");
    // (none to name: said as one that went, never with a name left out)
    return { state: "failed", devices: 0, error: names.length === 0 ? endedText([]) : t("core-misc.lock.pairElsewhere", { names: names.join(t("core-misc.lock.listSep")) }), ...selfFields };
  }
  const until = Math.max(0, ...[...y.met.values()].map((m) => m.until ?? 0));
  const typing = y.state === "code" || y.state === "wrong";
  // The devices that may approve it here, each whether it shows a code for here now (the lock's view names them; one
  // showing it for the person's own lock shows it for each workspace of theirs).
  const approvers = (y.approvers?.get(ws) ?? []).map((id) => {
    const m = y.met.get(id);
    return { id, showing: m !== undefined && coversWorkspace(inner, m.workspaces, ws) };
  });
  return {
    state: y.state, devices: y.met.size, ...(y.left !== undefined ? { left: y.left } : {}), ...(y.error !== undefined ? { error: y.error } : {}),
    ...(typing && until > 0 ? { until, untilText: untilText(inner, until) } : {}),
    ...(y.state === "checking" && y.asking === true ? { checkingText: t("core-misc.lock.pairConfirming") } : {}),
    ...(y.approvers !== undefined ? { approvers } : {}),
    ...selfFields,
  };
}

function pairWorkspaces(inner: Inner, requested: readonly string[], workspace: string): boolean {
  if (requested.includes(workspace)) return true;
  const sub = inner.workspaces.owner(workspace);
  return sub !== null && requested.includes(personOf(sub));
}

function holdPair(inner: Inner, requested: readonly string[]): Effect.Effect<void, never, import("effect").Scope.Scope> {
  const mesh = inner.meshNow?.();
  if (mesh == null || typeof mesh.hold !== "function") return Effect.void;
  const active = new Set<string>();
  for (const [ws] of inner.workspaces.owned()) {
    if (!pairWorkspaces(inner, requested, ws)) continue;
    for (const station of arr(get(view(inner, ws), "stations"))) {
      if (typeof station?.id === "string") active.add(`${ws}/${station.id}`);
    }
  }
  return Effect.forEach(active, (addr) => mesh.hold(addr, "pairing"), { discard: true });
}

function endPairHold(y: Trying): void {
  const held = pairHolds.get(y);
  if (held !== undefined) {
    pairHolds.delete(y);
    Deferred.doneUnsafe(held, Effect.void);
  }
}

const changed = (inner: Inner, y: Trying) => {
  if (!looking(inner, y)) endPairHold(y);
  // (a person's own lock tried: their workspaces' locks show it too, where that lock is what lets this device in and the
  // page that waits there asked for it, views/lock.ts lockView's `pair`)
  const theirs = y.workspaces.some(isPerson) ? [...inner.workspaces.owned()].map(([ws]) => `lock ${ws}`) : [];
  lockSeen(inner).touch(...y.workspaces.map((ws) => `lock ${ws}`), ...theirs, "prompts");
  inner.adb.touched();
};

/// All searches ended: keep a code still shown, or explain why the last one went away, or say none was found.
function finishLooking(inner: Inner, y: Trying): void {
  if (tryings.get(inner) !== y || y.state !== "finding") return;
  if (y.met.size > 0) y.state = "code";
  else if (y.lastEnds) {
    y.state = "failed";
    y.error = endedText(y.lastEnds);
  } else {
    y.state = "none";
    // (none open: a newcomer's owners and admins told they wait, views/lock.ts `newcomerUnanswered`)
    for (const ws of y.workspaces) if (!isPerson(ws)) newcomerUnanswered(inner, ws);
  }
  changed(inner, y);
}

function drop(y: Trying): void {
  endPairHold(y);
  for (const m of y.met.values()) m.d.close();
  y.met.clear();
}

/// The workspaces this device waits in (a lock without it, or, an app, one where it does not sign with its key), and
/// the devices that may approve it in them: its person's own that sign, and the owners' and admins' while the person
/// has none that signs (their first; as the checked lock says, where it checks out: views/pair.ts `placesFor`).
/// `approvers`: those of each workspace.
export function waitingIn(inner: Inner, base: string): { workspaces: string[]; approvers: Map<string, string[]>; needsApp: string[] } {
  const workspaces: string[] = [];
  const needsApp: string[] = [];
  const approvers = new Map<string, string[]>();
  const signer = signerOf(inner);
  for (const [ws, sub] of inner.workspaces.owned()) {
    const h = held(inner, ws);
    if (!h?.head) continue;
    const f = stateOf(inner, ws, h.entries);
    const had = live(f.devices.get(base), Math.floor(inner.host.nowMs() / 1000));
    const unsigned = had !== undefined && had.kind === "app" && inner.host.appKeys === true && (signer === null || had.sign_key !== signer);
    // (nor where its person bound a lock of their own that it is not on: approved into this one it would still be
    // refused, the stations letting their app devices in on that lock alone; it joins that one, views/lock.ts `run`)
    // (nor where it is its person's only trusted device since it began their lock anew and the workspace binds the one
    // of before: nobody's approval lets it in till they are taken out, views/lock.ts `reboundIn`)
    const leftOut = movedHere(inner, ws) && leftIn(inner, ws) !== null;
    const force = movedHere(inner, ws) ? inForceOf(inner, ws) : null;
    const reopened = force?.said === "off" && leftOut;
    if ((!reopened && f.disabled) || (!reopened && had !== undefined && !unsigned) || (!reopened && onBoundPerson(inner, ws)) || offOwnLock(inner, ws) || reboundIn(inner, ws)) continue;
    // (where the chain moved: its state's, of its people's own logs; a web page is let in there by its own person's
    // devices alone, `movedPlace`)
    // An app there whose person the list does not name with the log this device is on (someone's first device, or
    // their lock begun anew) is let in by an owner's or admin's device; one whose person has a log it is not on joins
    // that one first (`run`'s pair). Where the state is not said here (this device not let in, so given no bodies),
    // those who may let it in are dialled as the chain held before it moved names them, and its person's own devices
    // this device has heard of: whom it dials lets nobody in (the device dialled checks everything itself).
    // Told by a station it is left out there (views/lock.ts `leftIn`, the state not given it): those it said to ask.
    if (force !== null) {
      if (force.said === "off" && !leftOut) continue;
      const personal = inner.adb.personal();
      if (inner.host.appKeys === true && personal.standing(sub) !== "none" && personal.standing(sub) !== "member") continue;
      workspaces.push(ws);
      const left = force.said === "waiting" || force.said === "off" ? leftIn(inner, ws) : null;
      // (a web page nobody could approve there asks nobody, views/lock.ts `needsAppIn`: left out from the start, or after
      // the chain carried it until its `exp`, the state it was given then naming it no more)
      if (needsAppIn(inner, ws)) {
        workspaces.pop();
        needsApp.push(ws);
        continue;
      }
      if (left !== null) {
        approvers.set(ws, left.filter((id) => id !== base));
        continue;
      }
      const known = force.said === "on" ? f : fold(h.entries);
      // (not someone's first device where the chain names them with an app of their own and binds them to no log: their
      // own devices approve it, `carriedUnbound`)
      const first = inner.host.appKeys === true && force.said === "on" && (!known.members.has(sub) || (known.persons.has(sub) && known.persons.get(sub) !== personal.root(sub))) && !carriedUnbound(inner, ws, sub);
      const here = [...known.devices.values()].filter((d) => d.id !== base && d.kind === "app" && typeof d.sign_key === "string" && (d.sub === sub || (first && ["owner", "admin"].includes(known.members.get(d.sub)?.role ?? ""))));
      // (a web page's own person's devices too, those of the lock it heard; never where they are several geneses' with
      // none pinned, the stations' word alone, `approversUnverified`: a web page has no key to ask them with the
      // confirmation, and the workspace's credential would go to them before any code)
      const theirs = inner.host.appKeys === true || personal.approversUnverified?.(sub) === true ? [] : personal.approvers(sub).map((d) => d.id);
      const ids = new Set([...here.map((d) => d.id as string), ...theirs]);
      ids.delete(base);
      approvers.set(ws, [...ids]);
      continue;
    }
    workspaces.push(ws);
    let checked: Checked | null = null;
    try {
      checked = checkLock(h.entries, Math.floor(inner.host.nowMs() / 1000));
    } catch {}
    const first = checked === null || !checked.signed.has(sub);
    // (whom it dials, never whom it trusts: the device dialled checks everything itself. Where the chain binds members to
    // their own logs, this device, let in nowhere yet, holds none of those logs and the state in force names none of
    // their devices (`linearOf`, fail closed): the chain's own app devices of theirs are dialled too)
    const dialled = new Map<string, { id: string; sub: string; kind: string; sign_key?: string }>(f.devices);
    for (const [id, d] of checked?.devices ?? fold(h.entries).devices) if (!dialled.has(id)) dialled.set(id, d);
    const here: string[] = [];
    for (const d of dialled.values()) {
      const role = f.members.get(d.sub)?.role;
      const own = checked === null || checked.devices.get(d.id)?.own === true;
      if (d.id !== base && own && typeof d.sign_key === "string" && d.kind === "app" && (d.sub === sub || (first && (role === "owner" || role === "admin")))) {
        here.push(d.id);
      }
    }
    approvers.set(ws, here);
  }
  return { workspaces, approvers, needsApp };
}

/// The log of its person's own an app brings to the moved workspaces it waits in (`admitOf` on the device it meets
/// names them a member with it): the one this device is on, or, where it heard of none for its person once its
/// stations were read (not knowing is not none), one begun now, its key made now and so in hand, nobody asked (asked
/// only where a key of its own was made before). None where no workspace it waits in moved, or the person's account is
/// not one of this device's.
type RefreshOutcome = Effect.Success<ReturnType<ReturnType<Inner["adb"]["personal"]>["refresh"]>>;

function ownLogAfterRead(inner: Inner, sub: string, moved: readonly string[], read: Result.Result<RefreshOutcome, CoreError>): Effect.Effect<Entry[] | null, CoreError> {
  return Effect.gen(function* () {
    const personal = inner.adb.personal();
    if (personal.standing(sub) === "none") {
      if (read._tag === "Failure") return yield* Effect.fail(read.failure);
      // (none begun for one the chain as it moved names with an app of their own and binds to no log: their own device
      // puts this one on the log it begins as it approves it, `carriedUnbound`, never an owner or admin)
      if (moved.every((ws) => carriedUnbound(inner, ws, sub))) return null;
      // (none known only where the stations that answered keep none of it, `heardNone`'s `acted`)
      if (!personal.heardNone(sub, true, read.success)) return yield* Effect.fail(personal.notKnownNone(read.success));
      // Begun on the person's act (they asked to be let in): with nobody asked where this device made no key of its own
      // before (`beginQuietly`'s `acted`: the read just made found none kept, every station it reached saying so; a
      // station that did not answer holds nobody out of the workspace, as it did not before a move: the lead,
      // 2026-11-14, after the owner refused a wait said in words), else the person asked once in this device's own
      // words, never the approver's (the locks' end to end after #6102: a newcomer's first app was asked 「批准你的新设备」).
      if (!(personal.mayBeginQuietly(sub) && (yield* personal.beginQuietly(sub, true, read.success)))) {
        // (another ask of this device's beginning it meanwhile, its lock the one this device is on once it is done:
        // nobody asked for nothing)
        yield* personal.settled(sub);
        if (personal.standing(sub) !== "member") yield* personal.begin(sub, t("core-misc.personal.reason.open"), read.success);
      }
    }
    if (personal.standing(sub) !== "member") return null;
    const log = personal.entries(sub);
    return utf8(JSON.stringify(log)).length <= CARRY_BYTES ? log : null;
  });
}

function ownLogForSub(inner: Inner, sub: string, moved: readonly string[]): Effect.Effect<Entry[] | null, CoreError> {
  return Effect.gen(function* () {
    const personal = inner.adb.personal();
    const read = yield* Effect.result(personal.refresh(sub, undefined, personal.asked()));
    return yield* ownLogAfterRead(inner, sub, moved, read);
  });
}

export function ownLogFor(inner: Inner, workspaces: readonly string[]): Effect.Effect<Entry[] | null, CoreError> {
  const moved = workspaces.filter((ws) => movedHere(inner, ws));
  const sub = moved.length === 0 ? null : inner.workspaces.owner(moved[0]!);
  return sub === null ? Effect.succeed(null) : ownLogForSub(inner, sub, moved.filter((ws) => inner.workspaces.owner(ws) === sub));
}

/// All accounts' own logs this app brings to the moved workspaces it waits in (`hello.logs`, keyed by `sub`), plus the
/// first surviving log as `hello.log` for approvers from before multi-account `logs`. Station refreshes run in parallel,
/// while lock creation (`beginQuietly` / `begin`) runs serially so a fresh device never races `#madeKey` across accounts.
export function ownLogsFor(inner: Inner, workspaces: readonly string[]): Effect.Effect<{ log: Entry[] | null; logs: Record<string, Entry[]> | null }, CoreError> {
  return Effect.gen(function* () {
    const byOwner = new Map<string, string[]>();
    for (const ws of workspaces) {
      if (!movedHere(inner, ws)) continue;
      const sub = inner.workspaces.owner(ws);
      if (sub === null) continue;
      const list = byOwner.get(sub) ?? [];
      list.push(ws);
      byOwner.set(sub, list);
    }
    const entries = [...byOwner.entries()];
    const personal = inner.adb.personal();
    const reads = yield* Effect.all(
      entries.map(([sub, moved]) => Effect.map(Effect.result(personal.refresh(sub, undefined, personal.asked())), (read) => ({ sub, moved, read }))),
      { concurrency: "unbounded" },
    );
    let first: Entry[] | null = null;
    const logs: Record<string, Entry[]> = Object.create(null);
    for (const { sub, moved, read } of reads) {
      const entry = yield* ownLogAfterRead(inner, sub, moved, read);
      if (entry === null) continue;
      logs[sub] = entry;
      first ??= entry;
    }
    return { log: first, logs: Object.keys(logs).length > 0 ? logs : null };
  });
}

/// Whether the chain held of moved workspace `ws` names `sub` a member with an own app device that signs, bound to no
/// log, this device not one of theirs it names, this device knows no lock of theirs, and a station of the workspace
/// that left it out said the list in force still names an app device of theirs (`leftAppsIn`): a new device of a member
/// whose devices are from before own logs, approved by one of those, which begins their log in that ask
/// (personal-lock.ts `seedFor`), as before the move; not by an owner's or admin's (`waitingIn`'s `first`, `ownLogFor`).
/// The chain held alone cannot say it: frozen at the move, it still names one taken out since (and added again), or
/// whose every device was taken off, whose new app is then a newcomer, its own log begun and an owner or admin asked
/// (the lead, 2026-11-14: else nobody could let them in). Nothing said yet: not carried, the newcomer's way.
export function carriedUnbound(inner: Inner, ws: string, sub: string): boolean {
  const h = held(inner, ws);
  if (!h?.head || !movedHere(inner, ws) || inner.adb.personal().standing(sub) !== "none") return false;
  const chain = fold(h.entries);
  const base = baseOf(inner);
  return leftAppsIn(inner, ws) && chain.members.has(sub) && !chain.persons.has(sub) && (base === null || chain.devices.get(base)?.sub !== sub) && [...chain.devices.values()].some((d) => d.sub === sub && d.kind === "app" && d.own !== false && typeof d.sign_key === "string");
}

/// Builds a pairing `hello` message guaranteed to fit within `maxBytes` UTF-8 bytes (below mesh `MAX_HEAD`).
/// Drops optional vault handover certificates and trims excess workspace credentials if the base frame itself exceeds
/// the budget, then attaches per-account logs without duplicating `log` when doing so would exceed the cap.
/// Returns `null` when even the minimal frame cannot fit within `maxBytes`.
export function buildPairHello(baseHello: J, logs: Record<string, Entry[]> | null, fallbackLog: Entry[] | null, maxBytes = MAX_HELLO_BYTES): J | null {
  const out: J = { ...baseHello };
  if (Array.isArray(out.workspaces)) out.workspaces = [...out.workspaces];
  if (utf8(JSON.stringify(out)).length > maxBytes) {
    delete out.box;
    delete out.boxCerts;
  }
  while (Array.isArray(out.workspaces) && out.workspaces.length > 0 && utf8(JSON.stringify(out)).length > maxBytes) {
    out.workspaces.pop();
  }
  if (utf8(JSON.stringify(out)).length > maxBytes) return null;
  if (logs !== null) {
    const keptLogs: Record<string, Entry[]> = Object.create(null);
    for (const sub of Object.keys(logs)) {
      keptLogs[sub] = logs[sub]!;
      if (utf8(JSON.stringify({ ...out, logs: keptLogs })).length > maxBytes) {
        delete keptLogs[sub];
        break;
      }
    }
    const keptKeys = Object.keys(keptLogs);
    if (keptKeys.length === 1) {
      const only = keptLogs[keptKeys[0]!];
      if (utf8(JSON.stringify({ ...out, log: only })).length <= maxBytes) out.log = only;
    } else if (keptKeys.length > 1) {
      out.logs = keptLogs;
      const firstLog = keptLogs[keptKeys[0]!];
      if (utf8(JSON.stringify({ ...out, log: firstLog })).length <= maxBytes) out.log = firstLog;
    }
  } else if (fallbackLog !== null && utf8(JSON.stringify({ ...out, log: fallbackLog })).length <= maxBytes) {
    out.log = fallbackLog;
  }
  return utf8(JSON.stringify(out)).length <= maxBytes ? out : null;
}

/// Selects credentials and logs scoped to a specific approver's workspaces first so multi-account logs that exceed
/// `maxBytes` together still fit independently for each account's own approvers, then enforces `buildPairHello`.
export function buildPairHelloForPeer(
  baseHello: J,
  credentials: readonly J[],
  logs: Record<string, Entry[]> | null,
  fallbackLog: Entry[] | null,
  peerWorkspaces: ReadonlySet<string>,
  ownerOf: (ws: string) => string | null,
  maxBytes = MAX_HELLO_BYTES,
): J | null {
  const scopedCreds = credentials.filter((c) => peerWorkspaces.has(c.ws as string));
  const scopedLogs: Record<string, Entry[]> | null = logs === null ? null : Object.create(null);
  if (scopedLogs !== null && logs !== null) {
    for (const ws of peerWorkspaces) {
      const owner = ownerOf(ws);
      if (owner !== null && Object.hasOwn(logs, owner)) scopedLogs[owner] = logs[owner]!;
    }
  }
  const scopedLogKeys = scopedLogs !== null ? Object.keys(scopedLogs) : [];
  const scopedFallback = scopedLogKeys.length > 0 ? scopedLogs![scopedLogKeys[0]!]! : (scopedCreds.length > 0 && logs === null ? fallbackLog : null);
  return buildPairHello(
    { ...baseHello, workspaces: scopedCreds },
    scopedLogKeys.length > 0 ? scopedLogs : null,
    scopedFallback,
    maxBytes,
  );
}

/// Where the new device reaches a trusted one: its mesh's endpoint, dialling the trusted device's id on PAIR_ALPN
/// (tests put a line of their own here).
export const dialer = {
  open(inner: Inner, id: string, relays: string[]): Effect.Effect<Duplex, CoreError> {
    return Effect.gen(function* () {
      const endpoint = (yield* inner.mesh()).endpoint();
      // (dialled on the core's fiber, given up as this one is interrupted: a dial that comes through after it was given
      // up on, a later round's under way, is closed, not left to show the trusted device's code again)
      let abandoned = false;
      const givenUp = Deferred.makeUnsafe<void>();
      let connection: IrohConnection | null = null;
      const dialled = Deferred.makeUnsafe<IrohConnection, CoreError>();
      inner.runner.fork(
        Effect.flatMap(Effect.result(endpoint.connect({ id, relays }, PAIR_ALPN, [], Deferred.await(givenUp))), (r) =>
          Effect.sync(() => {
            if (r._tag === "Success") {
              if (abandoned) return r.success.close(0, "done");
              connection = r.success;
              Deferred.doneUnsafe(dialled, Effect.succeed(r.success));
            } else Deferred.doneUnsafe(dialled, Effect.fail(CoreError.plainly("pair", r.failure)));
          }),
        ),
      );
      const conn = yield* Deferred.await(dialled).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            abandoned = true;
            Deferred.doneUnsafe(givenUp, Effect.void);
            (connection as IrohConnection | null)?.close(0, "done");
          }),
        ),
      );
      const stream = yield* Effect.mapError(conn.openBi(), (e) => {
        conn.close(0, "done");
        return CoreError.plainly("pair", e);
      });
      return streamDuplex(stream, () => conn.close(0, "done"));
    });
  },
};

/// Whether this device's try `y` still looks for trusted devices: the one it is on, not over (approved, ended, or
/// given up on: none reached in PAIR_DIAL_TRIES dials each).
const looking = (inner: Inner, y: Trying) => tryings.get(inner) === y && y.state !== "done" && y.state !== "failed" && y.state !== "none";

/// `lock.pair`: the trusted devices dialled, each that answers asked to show a code.
function begin(inner: Inner, requested: string, firstOnly: boolean): Effect.Effect<unknown, CoreError> {
  const wasFirst = firstOnly || (inner.host.appKeys === true && leftFirstIn(inner, requested));
  return Effect.gen(function* () {
    const mesh = yield* inner.mesh();
    const base = mesh.deviceId();
    const before = tryings.get(inner);
    if (before) drop(before);
    // Left out of a moved workspace (its stations' refusal said so, views/lock.ts `leftIn`): those stations tried again
    // first, as the person presses to ask, its lock read of them. Nothing tells a refused device that its person's log
    // said it meanwhile (their app, personal-lock.ts `#addWebs`), and nothing tries it on a timer; where one lets it in
    // now there is nothing to ask there, and the page, as before meanwhile (not confirmed, able to ask), is in.
    const was = waitingIn(inner, base);
    const left = wasFirst ? [requested] : [...was.workspaces, ...was.needsApp].filter((ws) => leftIn(inner, ws) !== null);
    yield* Effect.forEach(left, (ws) => Effect.ignore(Effect.andThen(Effect.sync(() => refusedAgain(inner, ws)), read(inner, ws)), { log: "Unhandled", message: "left out: tried again" }), { concurrency: "unbounded", discard: true });
    const waiting = waitingIn(inner, base);
    const { approvers, needsApp } = waiting;
    // The page the person acted on is the only workspace involved in its checked admission, through confirmation.
    const first = inner.host.appKeys === true && waiting.workspaces.includes(requested) && leftFirstIn(inner, requested);
    if (wasFirst && !first) {
      cancel(inner);
      return null;
    }
    const workspaces = first ? [requested] : waiting.workspaces.filter((ws) => !leftFirstIn(inner, ws));
    // The accounts here whose devices a workspace lets in by their own lock, which this device is not on
    // (views/lock.ts `offOwnLock`): asked into it on the same code, by the devices on it (`personalAsked` there), so
    // that one code and one ask on the device showing it let this one in everywhere it waits.
    // (and those trusted in a workspace in safe mode, waiting in none of it, while their own lock, begun on another
    // device, does not name this one: views/lock.ts `confirmedOffOwn`; a device still waiting there asks that
    // workspace's devices first, as before)
    const ownLocked = !first && inner.host.appKeys === true
      ? [...new Set([...inner.workspaces.owned()].filter(([ws, sub]) => offOwnLock(inner, ws) || (safeMode(inner, ws) && !workspaces.includes(ws) && inner.adb.personal().standing(sub) === "outside")).map(([, sub]) => sub))]
      : [];
    // (a web page whose person has no app in the list: nobody could approve it, so it says to install one first)
    if (workspaces.length === 0 && ownLocked.length === 0 && needsApp.length > 0) return yield* Effect.fail(new CoreError("lock_needs_app", t("core-misc.lock.needsApp")));
    if (workspaces.length === 0 && ownLocked.length === 0 && left.length > 0) return null;
    if (workspaces.length === 0 && ownLocked.length === 0) return yield* Effect.fail(CoreError.invalid("this device waits in no workspace"));
    const y = trying(inner, [...workspaces, ...ownLocked.map(personOf)]);
    y.approvers = approvers;
    // What it says of itself: an app's signing key, and each workspace's credential for its main endpoint.
    const signer = inner.host.appKeys ? yield* Effect.tapError(
      Effect.mapError(Signer.make(inner.host), (e) => CoreError.plainly("lock_key", e, t("core-misc.lock.keyNotKept", { error: asCoreError(e).message }))),
      (error) => Effect.sync(() => {
        // A failed key read ends the request; leaving it as "finding" would imply devices were still being contacted.
        // A cancelled or newer request must not be changed by this one's late failure.
        if (tryings.get(inner) !== y) return;
        y.state = "failed";
        y.error = error.message;
        changed(inner, y);
      }),
    ) : null;
    if (signer) signerKnown(inner, signer.id);
    const { log, logs } = inner.host.appKeys ? yield* ownLogsFor(inner, workspaces) : { log: null, logs: null };
    // (a member the chain names with an app of their own and binds to no log, `carriedUnbound`: the device of theirs
    // that approves this one puts it on the log it begins in that ask, by the key this device has on it, as the personal
    // exchange does, `personalAsked`)
    const hasOwnLog = (s: string) => logs !== null && Object.hasOwn(logs, s);
    const carriedSubs = !first && inner.host.appKeys === true
      ? [...new Set(workspaces.map((ws) => inner.workspaces.owner(ws)).filter((s): s is string => s !== null && !hasOwnLog(s) && workspaces.some((ws) => inner.workspaces.owner(ws) === s && carriedUnbound(inner, ws, s))))]
      : [];
    const personalSubs = [...new Set([...ownLocked.filter((sub) => !hasOwnLog(sub)), ...carriedSubs])];
    const personalKey = personalSubs.length > 0 ? yield* inner.adb.personal().makeKey() : null;
    const personal = inner.adb.personal();
    // (whom it dials for each of their own locks, by person: the page that waits names them, `personalBegin`)
    const personalApprovers = new Map(ownLocked.filter((sub) => personalSubs.includes(sub)).map((sub) => [personOf(sub), [...new Set(personal.approvers(sub).map((d) => d.id))].filter((id) => id !== base)] as const));
    // (several geneses' devices and none pinned: the stations' word alone, kept with the try, `Trying`'s `unverified`)
    const several = personalSubs.filter((sub) => personalApprovers.has(personOf(sub)) && personal.approversUnverified?.(sub) === true);
    if (several.length > 0) y.unverified = new Map(several.map((sub) => [sub, personal.approvers(sub)]));
    // (none of their own where this device brings a log of its own to a moved workspace: `admitOf` there, as before)
    y.workspaces = [...workspaces, ...personalApprovers.keys()];
    y.approvers = new Map([...approvers, ...personalApprovers]);
    changed(inner, y);
    // (through the relays of their workspaces too, as `personalBegin` dials: a device of theirs may be reached by those alone)
    const theirRelays = [...inner.workspaces.owned()].filter(([, o]) => personalApprovers.has(personOf(o))).flatMap(([ws]) => inner.cloudSync.workspaceRelays(ws));
    const relays = [...new Set([...(inner.cloudSync.relays ?? []), ...workspaces.flatMap((ws) => inner.cloudSync.workspaceRelays(ws)), ...theirRelays])];
    inner.runner.fork(
      Effect.gen(function* () {
        // Without any credential the trusted devices must refuse the request. A brief cloud outage used to be silently
        // dropped here, so even after it recovered each device was asked with no credential and showed no code.
        // Retry until one workspace can be asked, on the same schedule as the device dials. Keep partial success: a
        // workspace whose credential failed says why, while those with credentials can still be approved.
        let credentials: J[] = [];
        let failures = new Map<string, CoreError>();
        for (let n = 0; n < PAIR_DIAL_TRIES && looking(inner, y); n++) {
          const began = inner.host.nowMs();
          credentials = [];
          failures = new Map();
          // A request can connect yet never answer. Bound each attempt to the existing retry interval and fetch the
          // workspaces together, so one slow account cannot indefinitely prevent the others from asking for a code.
          const fetched = yield* Effect.forEach(workspaces, (ws) => Effect.map(
            Effect.result(Effect.timeoutOption(inner.cloudSync.credential(ws, base, false, base, claimBy(mesh, ws, base)), PAIR_REDIAL_MS)),
            (result) => ({ ws, result }),
          ), { concurrency: "unbounded" });
          if (!looking(inner, y)) break;
          for (const { ws, result } of fetched) {
            if (result._tag === "Failure") failures.set(ws, result.failure);
            else if (result.success._tag === "Some") {
              const c = result.success.value;
              credentials.push({ ws, credential: c.credential });
              // (its relay token too, for the endpoint the trusted devices are dialled from: a new device reaching no
              // station yet has none but this)
              if (c.relay_token !== undefined && c.relay_token_expires_at !== undefined) mesh.relayToken(base, c.relay_token, c.relay_token_expires_at);
            }
            else failures.set(ws, CoreError.plainly("timeout", "credential request timed out"));
          }
          // (or asked into their own lock as well, which needs none: asked now, what failed said beside it)
          if (credentials.length > 0 || personalApprovers.size > 0 || !looking(inner, y)) break;
          // A rejected or expired login will not recover by asking again, unlike a network failure or rate limit.
          if ([...failures.values()].every((e) => e.status !== undefined && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429)) break;
          const wait = PAIR_REDIAL_MS - (inner.host.nowMs() - began);
          if (wait > 0 && n + 1 < PAIR_DIAL_TRIES) yield* Effect.sleep(wait);
        }
        if (!looking(inner, y)) return;
        y.credentialErrors = new Map([...failures].map(([ws, error]) => [ws, error.message]));
        if (credentials.length === 0 && failures.size > 0 && personalApprovers.size === 0) {
          y.state = "failed";
          y.error = failures.values().next().value!.message;
          changed(inner, y);
          return;
        }
        changed(inner, y);
        const boxed = inner.host.appKeys === true && signer !== null ? yield* Effect.orElseSucceed(pairBoxCerts(inner, base, signer, personalSubs, workspaces), () => null) : null;
        // (its build, as its requests say it: read by approving cores from before 2026-11-14, which noted it)
        const baseHello: J = { t: "hello", v: 1, workspaces: credentials, kind: inner.host.appKeys ? "app" : "web", label: prefs.deviceName(inner.data) ?? "", sign_key: signer?.id ?? null, build: ownBuild() || "0.1.0", ...(personalKey !== null ? { personal: { subs: personalSubs, key: personalKey } } : {}), ...(boxed !== null ? { box: boxed.box, boxCerts: boxed.certs } : {}) };
        const sub = inner.workspaces.owner(requested);
        if (first && sub !== null && logs !== null && Object.hasOwn(logs, sub)) {
          y.later = { label: baseHello.label, sign_key: baseHello.sign_key, build: baseHello.build,
            credentials: { [requested]: credentials[0]?.credential }, log: logs[sub],
            ...(boxed?.certs[requested] ? { box: boxed.box, boxCerts: { [requested]: boxed.certs[requested] } } : {}) };
        }
        if (!first && boxed !== null) {
          for (const ws of Object.keys(boxed.certs)) if (leftFirstIn(inner, ws)) delete boxed.certs[ws];
        }
        const fullHello = buildPairHello(baseHello, logs, log);
        const fullFits = fullHello !== null
          && (!Array.isArray(fullHello.workspaces) || fullHello.workspaces.length === credentials.length)
          && (logs === null || Object.keys(logs).every((sub) => (
            isObject(fullHello.logs)
              ? Object.hasOwn(fullHello.logs, sub)
              : Object.keys(logs).length === 1 && fullHello.log !== undefined
          )));
        // (a device named only as one of several geneses' the stations keep, none pinned here, `approversUnverified`:
        // told nothing of this one but whom it asks for, neither a workspace's credential nor its keys, its name or its
        // box certificates, which go with the confirmation to the one whose code the person typed, `personalBegin`)
        const unverifiedSubs = several;
        if (unverifiedSubs.length > 0 && personalKey !== null) y.later = { label: baseHello.label, sign_key: baseHello.sign_key, personal: { subs: personalSubs, key: personalKey }, ...(boxed !== null ? { box: boxed.box, boxCerts: boxed.certs } : {}) };
        const unverifiedOnly = (id: string): boolean =>
          unverifiedSubs.some((sub) => (personalApprovers.get(personOf(sub)) ?? []).includes(id))
          && ![...(y.approvers ?? new Map<string, string[]>())].some(([ws, ids]) => ids.includes(id) && (!isPerson(ws) || !unverifiedSubs.some((sub) => personOf(sub) === ws)));
        const helloFor = (id: string): J | null => {
          if (first) {
            if (!y.later || utf8(JSON.stringify(y.later)).length > MAX_HELLO_BYTES) return null;
            return { t: "hello", v: 1, workspaces: [], fallbackWorkspaces: [{ ws: requested, sub }], kind: "app", label: "", sign_key: null };
          }
          if (y.later !== undefined && unverifiedOnly(id)) return laterHello(personalSubs);
          if (fullFits) return fullHello;
          const wsForId = new Set(y.workspaces.filter((ws) => (y.approvers?.get(ws) ?? []).includes(id)));
          return buildPairHelloForPeer(baseHello, credentials, logs, log, wsForId, (ws) => inner.workspaces.owner(ws));
        };
        // A lock can move while credentials or devices are being sought. Follow it for this try, asking newly named
        // approvers too, but never dial one a second time after its seek ended: it may already be showing a code.
        const asked = new Set<string>();
        let oversized = false;
        const done = Deferred.makeUnsafe<void>();
        let active = 1; // Hold completion until the initial seeks and any pending lock reads have been started.
        y.searching = true;
        const finish = () => {
          if (--active === 0) {
            y.searching = false;
            delete y.lockMoved;
            delete y.lockReading;
            Deferred.doneUnsafe(done, Effect.void);
          }
        };
        const track = (work: Effect.Effect<void>) => {
          active++;
          inner.runner.fork(Effect.ensuring(work, Effect.sync(finish)));
        };
        const credentialWorkspaces = new Set(credentials.map((c) => c.ws as string));
        const reads = new Set<string>();
        const watchRead = (ws: string) => {
          if (!looking(inner, y) || !credentialWorkspaces.has(ws) || !locksToRead(inner, baseHello).includes(ws)) return;
          // A later head may arrive while this workspace is already reading. Follow that head too; the scheduler
          // folds requests for the same read together, while each wait has its own deadline.
          const key = JSON.stringify([ws, str(get(get(view(inner, ws), "lock"), "hash"))]);
          if (reads.has(key)) return;
          reads.add(key);
          const work = Effect.ignore(Effect.timeoutOption(inner.scheduler.ask("cloud", `lock/${ws}`, Priority.asked, read(inner, ws)), PAIR_DIAL_TRIES * PAIR_REDIAL_MS));
          track(Effect.ensuring(work, Effect.sync(() => { reads.delete(key); })));
        };
        const refresh = () => {
          if (!looking(inner, y)) return;
          const current = waitingIn(inner, base);
          y.approvers = new Map([...current.approvers, ...personalApprovers]);
          if (workspaces.some((ws) => leftFirstIn(inner, ws) !== first)) return;
          changed(inner, y);
          for (const ws of y.workspaces) {
            if (!credentialWorkspaces.has(ws) && !personalApprovers.has(ws)) continue;
            for (const id of y.approvers.get(ws) ?? []) {
              if (asked.has(id)) continue;
              asked.add(id);
              const frame = helloFor(id);
              if (frame === null) {
                oversized = true;
                continue;
              }
              track(seek(inner, y, id, relays, frame));
            }
          }
        };
        y.lockMoved = (ws) => { if (y.workspaces.includes(ws)) refresh(); };
        y.lockReading = (ws) => { if (y.workspaces.includes(ws)) watchRead(ws); };
        // If a newer head is already known, wait a bounded time for its read even when the old approvers all answer
        // immediately. A ready workspace can show its code meanwhile, without waiting for another workspace's read.
        for (const ws of locksToRead(inner, baseHello)) watchRead(ws);
        refresh();
        finish();
        yield* Deferred.await(done);
        if (oversized && y.met.size === 0 && looking(inner, y)) {
          y.state = "failed";
          y.error = "pairing request exceeds frame size limit";
          changed(inner, y);
          return;
        }
        // Each reached without a code shown, or not reached in PAIR_DIAL_TRIES dials. If a code went away while the
        // others were still being sought, say why it ended once none of the remaining devices can show one.
        finishLooking(inner, y);
      }),
    );
    return null;
  });
}

/// One trusted device, dialled until it is reached, this try is over, or PAIR_DIAL_TRIES dials did not reach it: one
/// each PAIR_REDIAL_MS from when the last began. Reached, it is not dialled again, whatever it answered: a code (kept),
/// that it shows none, or nothing (its answer lost: it may show a code all the same, and met again it would show
/// another). A code shown by another meanwhile, it is still dialled: the person may have this one at hand, not that.
function seek(inner: Inner, y: Trying, id: string, relays: string[], hello: J): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (let n = 0; n < PAIR_DIAL_TRIES && looking(inner, y) && !y.met.has(id); n++) {
      const began = inner.host.nowMs();
      const reached = yield* Effect.orElseSucceed(dial(inner, y, id, relays, hello), () => false);
      if (reached) return;
      const wait = PAIR_REDIAL_MS - (inner.host.nowMs() - began);
      if (wait > 0 && n + 1 < PAIR_DIAL_TRIES) yield* Effect.sleep(wait);
    }
  });
}

/// One trusted device, dialled (PAIR_DIAL_MS to reach it): kept once it shows a code. Whether it was reached (it was
/// told who asks); not reached, it fails.
function dial(inner: Inner, y: Trying, id: string, relays: string[], hello: J): Effect.Effect<boolean, CoreError> {
  return Effect.gen(function* () {
    const reached = yield* Effect.timeoutOption(dialer.open(inner, id, relays), PAIR_DIAL_MS);
    if (reached._tag === "None") return yield* Effect.fail(CoreError.plainly("pair", "not reached"));
    const d = reached.value;
    // (reached and told who asks, its answer not here yet: it may be showing its code already, `prove` waits for it,
    // till it is kept or let go)
    const answering = Deferred.makeUnsafe<void>();
    (y.answering ??= new Map()).set(id, answering);
    return yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* Effect.onError(d.send(hello), () => Effect.sync(() => d.close()));
        const answer = yield* Effect.orElseSucceed(Effect.timeoutOption(d.next(), PAIR_ANSWER_MS), () => null);
        const first = str(get(arr(get(hello, "fallbackWorkspaces"))[0], "ws"));
        const wantsAdoptRoot = get(hello, "adoptRoot") !== undefined;
        // (no word from it, or this try over meanwhile, or another begun: nothing kept of it)
        if (answer === null || answer._tag === "None" || !looking(inner, y) || !isObject(answer.value) || answer.value.t !== "code") {
          // A device from before hellos whose personal part comes with the confirmation (`personalBegin`'s `elsewhere`)
          // reads such a hello as asking it nothing: it says so without `later`, and its person is to update it there.
          if (answer !== null && answer._tag === "Some" && isObject(answer.value) && answer.value.t === "no" && answer.value.error === "not_here" && ((answer.value.later !== true && get(get(hello, "personal"), "later") === true) || (first !== null && answer.value.admitCheck !== true) || (wantsAdoptRoot && answer.value.adoptRoot !== true)) && looking(inner, y)) {
            if (!(y.lastEnds ??= []).some((e) => e.code === "pair_old_app")) y.lastEnds.push(new CoreError("pair_old_app", "the trusted device's app is too old for this request"));
          }
          if (answer !== null && answer._tag === "Some" && isObject(answer.value) && answer.value.t === "no" && answer.value.error === "retry" && looking(inner, y)) {
            d.close();
            return false;
          }
          if (answer !== null && answer._tag === "Some" && isObject(answer.value) && answer.value.t === "no" && answer.value.error === "off" && looking(inner, y)) {
            if (!(y.lastEnds ??= []).some((e) => e.code === "pair_off")) {
              y.lastEnds.push(new CoreError("pair_off", "security mode is off"));
            }
            // A trusted device says safe mode is off: ask the stations again once per try so this device fetches the
            // signed `off` state if they have it, without ever taking the peer's word alone.
            if (!y.offReread) {
              y.offReread = true;
              for (const ws of y.workspaces) {
                if (!isPerson(ws)) inner.runner.fork(Effect.ignore(Effect.andThen(Effect.sync(() => refusedAgain(inner, ws)), read(inner, ws)), { log: "Unhandled", message: "pair off: workspace lock reread" }));
              }
            }
          }
          d.close();
          return true;
        }
        const wsList = arr(answer.value.workspaces).filter((w): w is string => typeof w === "string");
        if (wantsAdoptRoot && (answer.value.adoptRoot !== true || wsList.length !== 1 || wsList[0] !== y.adoptRoot?.ws)) {
          if (!(y.lastEnds ??= []).some((e) => e.code === "pair_old_app")) {
            y.lastEnds.push(new CoreError("pair_old_app", "the trusted device's app is too old for this request"));
          }
          d.close();
          return true;
        }
        if (first !== null && (answer.value.admitCheck !== true || wsList.length !== 1 || wsList[0] !== first)) {
          if (answer.value.admitCheck !== true && !(y.lastEnds ??= []).some((e) => e.code === "pair_old_app")) {
            y.lastEnds.push(new CoreError("pair_old_app", "the trusted device's app is too old for this request"));
          }
          d.close();
          return true;
        }
        const met = keep(inner, y, id, d, wsList, first ?? undefined);
        // (what it said of itself, which a v2 confirmation binds, and whether that device takes v2: `tryOne`)
        met.hello = hello;
        if (answer.value.v === PAIR_WIRE_V2) met.v2 = true;
        return true;
      }),
      Effect.sync(() => {
        if (y.answering?.get(id) === answering) y.answering.delete(id);
        Deferred.doneUnsafe(answering, Effect.void);
      }),
    );
  });
}

/// This device's try begun, in `workspaces`: what came of one before forgotten.
export function trying(inner: Inner, workspaces: string[]): Trying {
  const y: Trying = { state: "finding", workspaces, met: new Map(), run: ++runs };
  const before = tryings.get(inner);
  if (before !== undefined) endPairHold(before);
  tryings.set(inner, y);
  const stop = Deferred.makeUnsafe<void>();
  pairHolds.set(y, stop);
  inner.runner.fork(Effect.scoped(Effect.andThen(holdPair(inner, workspaces), Deferred.await(stop))));
  changed(inner, y);
  return y;
}

/// A trusted device that shows a code, kept: what it says while no code is being checked (`no`: turned away, the code
/// too old; its end), and its code's time up with no word from it (PAIR_WAIT_MS and PAIR_GRACE_MS since it came), end
/// it here at once. If another device is still being sought, keep looking; otherwise the last one ended says why
/// (`endedText`), so the page asks again. What it answers a code typed is `tryOne`'s.
export function keep(inner: Inner, y: Trying, id: string, raw: Duplex, workspaces: string[], first?: string): Met {
  const heard = Effect.runSync(Queue.unbounded<J | null>());
  const closed = Deferred.makeUnsafe<void>();
  const d: Duplex = {
    send: raw.send,
    next: () => Queue.take(heard),
    close: () => {
      Deferred.doneUnsafe(closed, Effect.void);
      raw.close();
    },
  };
  const m: Met = { id, d, workspaces, requested: y.workspaces, first, until: inner.host.nowMs() + PAIR_WAIT_MS };
  // Whether it is still one of this try's, nothing being checked with it now: what it says then is said to nobody.
  const idle = () => tryings.get(inner) === y && y.met.get(id) === m && y.state !== "checking";
  const end = (why: CoreError) => {
    d.close();
    y.met.delete(id);
    if (y.met.size === 0) {
      if (y.searching) {
        y.state = "finding";
        y.lastEnds = [why];
        y.lost = true;
        delete y.error;
      } else {
        y.state = "failed";
        y.error = endedText([why]);
      }
      delete y.left;
    } else y.lost = true;
    changed(inner, y);
  };
  y.met.set(id, m);
  if (y.state === "finding" || y.state === "none") y.state = "code";
  changed(inner, y);
  inner.runner.fork(
    Effect.gen(function* () {
      for (;;) {
        const next = yield* Effect.raceFirst(
          Effect.map(Effect.orElseSucceed(raw.next(), () => null), (msg) => ({ msg }) as const),
          Effect.as(Deferred.await(closed), { closed: true } as const),
        );
        if ("closed" in next) return;
        const msg = next.msg;
        if ((msg === null || (isObject(msg) && msg.t === "no")) && idle()) return end(ended(msg));
        // (the code proved on this line before, approved there since from what it kept, no code being checked now:
        // taken as this try's approval, `approvedLate`)
        if (isObject(msg) && msg.t === "approved" && m.retried === true && idle()) {
          if (yield* approvedLate(inner, y, m, msg)) return;
          continue;
        }
        Queue.offerUnsafe(heard, msg);
        if (msg === null) return;
      }
    }),
  );
  // (being checked then: its answer, or its end, is `tryOne`'s)
  inner.runner.fork(
    Effect.raceFirst(
      Effect.andThen(Effect.sleep(PAIR_WAIT_MS + PAIR_GRACE_MS), Effect.sync(() => idle() && end(new CoreError("pair_late", "the trusted device's code is too old")))),
      Deferred.await(closed),
    ),
  );
  return m;
}

/// An approval a trusted device said with no code being checked (`keep`): one whose code was proved on that line before,
/// approved there since from what it kept (`approvePending`), taken as `prove` takes one, the try done.
function approvedLate(inner: Inner, y: Trying, m: Met, a: Record<string, unknown>): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    // (of nowhere it asked in, or of nothing: no approval, ignored, the line still heard)
    const took = yield* Effect.result(approvedOf(m, a, y.adoptRoot?.ws, y.later));
    if (took._tag === "Failure" || tryings.get(inner) !== y) return false;
    const approved = took.success.approved;
    const approvedWs = arr(get(approved, "workspaces")).filter((w): w is string => typeof w === "string");
    y.state = "checking";
    changed(inner, y);
    const applied = yield* Effect.result(approvedNow(inner, y, m.id, approvedWs, get(approved, "chains"), get(approved, "vaults"), get(approved, "wsRoots")));
    if (tryings.get(inner) !== y) return true;
    drop(y);
    if (applied._tag === "Failure") {
      y.state = "failed";
      y.error = applied.failure.message;
    } else {
      y.state = "done";
      y.approvedIn = approvedWs;
      for (const w of approvedWs) askedDone(inner, w, inner.workspaces.owner(w));
    }
    changed(inner, y);
    return true;
  });
}

/// `lock.pairCode`: the code typed proved to each trusted device showing one; the one it was signs this device in.
function prove(inner: Inner, typed: string): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const y = tryings.get(inner);
    const code = typedCode(typed);
    if (y?.state === "failed") return yield* Effect.fail(new CoreError("pair_ended", y.error ?? ""));
    if (!y || y.met.size === 0) return yield* Effect.fail(CoreError.invalid("no trusted device shows a code"));
    if (code === null) return yield* Effect.fail(new CoreError("pair_code", t("core-misc.lock.pairBadCode")));
    const base = (yield* inner.mesh()).deviceId();
    y.state = "checking";
    delete y.asking;
    changed(inner, y);
    // A device can show its code while these are being checked. It did not receive this code and must not be reported
    // as having rejected it.
    const checked = [...y.met.values()];
    // (every trusted device tried with this code answers by PAIR_PROVE_MS from now, one that answered late too: what
    // the person waits on stays within the 40 s a call is given, PAIR_SIGNED_MS after it included)
    const proveUntil = inner.host.nowMs() + PAIR_PROVE_MS;
    // Each tried at once, and the first to take the code taken: the others are not waited for (2026-11-18: one trusted
    // phone approved in 50 ms while another, put away after it showed its code, held the new device on 正在验证).
    // Those not answered then are let go with the rest once approved (`drop`). Till one takes it, all are waited for.
    // (a trusted device asking its person now: the page says where to look, `checkingText`)
    const onAsking = () => {
      if (tryings.get(inner) === y && y.state === "checking" && !y.asking) {
        y.asking = true;
        changed(inner, y);
      }
    };
    const attempt = (m: Met) => Effect.result(tryOne(inner, m, base, code, proveUntil, onAsking, y.later, y.adoptRoot?.ws, y.elsewhere));
    const tryAll = (ms: Met[]) =>
      Effect.gen(function* () {
        const tried: (readonly [Met, Effect.Success<ReturnType<typeof attempt>>])[] = [];
        const took = Deferred.makeUnsafe<void>();
        yield* Effect.raceFirst(
          Effect.forEach(ms, (m) => Effect.map(attempt(m), (r) => {
            tried.push([m, r] as const);
            if (r._tag === "Success" && "approved" in r.success) Deferred.doneUnsafe(took, Effect.void);
          }), { concurrency: "unbounded", discard: true }),
          Deferred.await(took),
        );
        return tried;
      });
    const results = yield* tryAll(checked);
    // None took it, and a device reached is still to answer with its code (its dial's own wait, PAIR_ANSWER_MS): it may
    // show the code typed already, its answer on the way (2026-11-14, side run of 09719be0: D typed the code its second
    // trusted device showed while D had heard only the first's, which said it was wrong). Those it answers with, tried
    // with the same code; whatever else came meanwhile, as before, is the next code's. PAIR_LATE_CODE_MS at most: one
    // reached that never answers (a phone put away as it was reached, a computer on its system's unlock prompt) held a
    // wrong code's answer back for the whole of its dial's wait, and with a code shown elsewhere gone quiet took the call
    // past its 40 s. It goes on being heard meanwhile; a code it shows after is the next code's.
    if (!results.some(([, r]) => r._tag === "Success" && "approved" in r.success) && (y.answering?.size ?? 0) > 0) {
      const answering = Effect.forEach([...y.answering!.values()], (a) => Deferred.await(a), { discard: true });
      yield* Effect.timeoutOption(answering, Math.max(0, Math.min(PAIR_LATE_CODE_MS, proveUntil - inner.host.nowMs()))); // timer: a deadline
      const late = [...y.met.values()].filter((m) => !checked.includes(m));
      checked.push(...late);
      results.push(...(yield* tryAll(late)));
    }
    let approved: J | null = null;
    // (the trusted device that approved it, its code the one typed: none where `signedAnyway` found it so)
    let approvedBy: string | null = null;
    let left = 0;
    let retryError: string | null = null;
    const ends: CoreError[] = [];
    delete y.asking;
    for (const [m, r] of results) {
      if (r._tag === "Success" && "approved" in r.success) {
        approved = r.success.approved;
        approvedBy = m.id;
      } else if (r._tag === "Success" && "left" in r.success) {
        left = Math.max(left, r.success.left);
        retryError ??= r.success.retryError ?? null;
      } else {
        if (r._tag === "Failure") ends.push(r.failure);
        m.d.close();
        y.met.delete(m.id);
      }
    }
    // Not approved as far as this device heard, a trusted device having ended as the code was proved to it: it may have
    // signed it in all the same, its answer lost on the way back (its line gone, its app put away as it answered;
    // 2026-11-04 a phone signed a web page in and the page said the code was wrong). The locks as they are kept say.
    if (approved === null && ends.length > 0 && y.adoptRoot === undefined) approved = yield* signedAnyway(inner, y, base, results);
    // (not found yet, a device that took the code having said the root of the person's own lock it is asked into and
    // gone after the confirmation: that device may sign this one on still, its person not through their prompt there,
    // and this device takes it as it comes, personal-lock.ts `noteJoinRoot`; said so, not to ask again)
    const signLater = approved === null && results.some(([m, r]) => m.confirmed === true && m.rootsKept === true && r._tag === "Failure" && r.failure.code === "pair_gone");
    if (approved !== null) {
      const approvedWs = arr(get(approved, "workspaces")).filter((w): w is string => typeof w === "string");
      const applied = yield* Effect.result(approvedNow(inner, y, approvedBy, approvedWs, get(approved, "chains"), get(approved, "vaults"), get(approved, "wsRoots")));
      if (tryings.get(inner) === y) {
        drop(y);
        if (applied._tag === "Failure") {
          y.state = "failed";
          y.error = applied.failure.message;
          changed(inner, y);
          return yield* Effect.fail(applied.failure);
        }
        y.state = "done";
        y.approvedIn = approvedWs;
      } else if (applied._tag === "Failure") {
        return yield* Effect.fail(applied.failure);
      }
      // (taken in here: its ask to be let in, said to the cloud as a newcomer's, taken off; views/lock-newcomers.ts)
      for (const w of approvedWs) askedDone(inner, w, inner.workspaces.owner(w));
    } else if (checked.some((m) => y.met.get(m.id) === m)) {
      y.state = "wrong";
      y.left = left;
      // Wrong at those still showing a code, while another ended as it was proved to: the code may well have been that
      // one's (its line gone, its app put away), not wrong at all.
      // (or the code was right and its person there did not get through their prompt: why, and to type it again)
      y.error = retryError ?? t(ends.length > 0 || y.lost ? "core-misc.lock.pairWrongOrGone" : "core-misc.lock.pairWrong", { n: left });
    } else if (y.met.size > 0) {
      // A new code arrived while the previous one was checked and lost. Leave it ready to be entered.
      y.state = "code";
      y.lost = true;
      delete y.left;
      delete y.error;
    } else if (y.searching) {
      // The checked code is gone, but other trusted devices or newer lock entries are still being sought.
      y.state = "finding";
      y.lastEnds = ends;
      y.lost = true;
      delete y.left;
      delete y.error;
    } else {
      y.state = "failed";
      y.error = signLater ? t("core-misc.lock.pairSignLater") : endedText(ends);
    }
    changed(inner, y);
    if (approved === null) return yield* Effect.fail(y.state === "wrong" ? new CoreError("pair_wrong", y.error ?? "") : new CoreError("pair_ended", signLater ? t("core-misc.lock.pairSignLater") : endedText(ends)));
    return approved;
  });
}

/// What one trusted device answered a code typed (`tryOne`'s).
type Tried = readonly [Met, Result.Result<{ approved: J } | { left: number; retryError?: string }, CoreError>];

/// Where this device is signed in though no approval came (`prove`), as an approval would say it, or null: the
/// workspaces it waits in whose lock as read names it, and the person's own locks it asked into that a trusted device
/// put it on (`recoverJoined`, by the roots that device said, `Met`'s `roots`).
///
/// A trusted device that had the confirmation and went without a word (`unheard`) signs after it (a read, the
/// signature, bringing it to the stations), and the read here can come first (2026-11-12: signed in, the new device said
/// its code had failed). Then what tells this device is waited for, PAIR_SIGNED_MS at most: a chain's lock is told to
/// have moved (lock.ts `hold`, listened for from before the first read, so that a move while it reads is not missed).
/// What tells nothing is read again meanwhile (PAIR_SIGNED_AGAIN): a moved workspace's chain never moves as one of its
/// people's logs lets this device in (a newcomer's `member`, a web page's `web`), nor is a person's own lock told to a
/// device not on it, and a station that refused this device is asked again (views/lock.ts `refusedAgain`) to be read
/// at all. One that ended before the confirmation, or with a word, signed nothing to wait for: read once.
function signedAnyway(inner: Inner, y: Trying, base: string, results: readonly Tried[]): Effect.Effect<J | null> {
  return Effect.gen(function* () {
    const gone = results.filter(([m, r]) => m.confirmed === true && r._tag === "Failure" && r.failure.code === "pair_gone").map(([m]) => m);
    const places = y.workspaces.filter((w) => !isPerson(w));
    // (the roots the trusted devices said, by person: only one that proved it knows the code said any, `tryOne`)
    const roots = new Map<string, Set<string>>();
    for (const m of gone) for (const [sub, root] of Object.entries(m.roots ?? {})) roots.set(sub, (roots.get(sub) ?? new Set()).add(root));
    const unheard = gone.length > 0 && (places.length > 0 || roots.size > 0);
    const personal = inner.adb.personal();
    const chains: Record<string, Entry[]> = {};
    const signedIn = () => {
      const now = Math.floor(inner.host.nowMs() / 1000);
      return places.filter((ws) => live(stateOf(inner, ws).devices.get(base), now) !== undefined);
    };
    const found = (): J | null => {
      const inNow = signedIn();
      const subs = Object.keys(chains);
      if (inNow.length === 0 && subs.length === 0) return null;
      return { t: "approved", workspaces: [...inNow, ...subs.map(personOf)], failed: [], ...(subs.length > 0 ? { chains: { ...chains } } : {}) };
    };
    // Each lock of the person's not found yet looked for, then each place not signed in yet read, within one call's
    // wait of the stations (lock.ts ASKED_MS): a lock found first is pinned before the reads, so a station that lets
    // this device in by it takes it at the hello those reads make (a member carried unbound, `carriedUnbound`), and the
    // stations of the workspaces it lets this device in to are asked again (`approvedHere`).
    const look = Effect.gen(function* () {
      const within = asked(inner);
      const joins = (unheard ? [...roots] : []).filter(([sub]) => chains[sub] === undefined).map(([sub, of]) =>
        Effect.map(Effect.orElseSucceed(personal.recoverJoined(sub, of, within, unverifiedIn(inner, sub, y) ? new Set(gone.filter((m) => m.roots?.[sub] !== undefined).map((m) => m.id)) : undefined), () => null), (chain) => {
          if (chain === null) return;
          chains[sub] = chain;
          for (const [ws, o] of inner.workspaces.owned()) if (o === sub && held(inner, ws)?.head != null) approvedHere(inner, ws);
        }));
      yield* Effect.forEach(joins, (e) => e, { concurrency: "unbounded", discard: true });
      const signed = signedIn();
      const reads = places.filter((ws) => !signed.includes(ws)).map((ws) =>
        within.wait(Effect.ignore(Effect.andThen(Effect.sync(() => { if (unheard && movedHere(inner, ws)) refusedAgain(inner, ws); }), read(inner, ws)), { log: "Unhandled", message: "pairing workspace read" })));
      yield* Effect.forEach(reads, (e) => e, { concurrency: "unbounded", discard: true });
    });
    const named = Deferred.makeUnsafe<void>();
    if (unheard) {
      y.lockSigned = (ws) => {
        if (places.includes(ws) && signedIn().length > 0) Deferred.doneUnsafe(named, Effect.void);
      };
    }
    return yield* Effect.ensuring(
      Effect.gen(function* () {
        const until = inner.host.nowMs() + PAIR_SIGNED_MS;
        yield* look;
        if (found() !== null || !unheard) return found();
        const again = Effect.gen(function* () {
          for (const ms of PAIR_SIGNED_AGAIN) {
            yield* Effect.sleep(ms); // timer: a retry after a failure (its answer lost), with a backoff, within PAIR_SIGNED_MS
            yield* look;
            if (found() !== null) return;
          }
          yield* Effect.never;
        });
        yield* Effect.timeoutOption(Effect.raceFirst(Deferred.await(named), again), Math.max(0, until - inner.host.nowMs())); // timer: a deadline
        return found();
      }),
      Effect.sync(() => { if (unheard) delete y.lockSigned; }),
    );
  });
}

/// Approved in `approvedIn` (`chains`: the person's own locks it was put on, as the device that did it brought them):
/// those locks pinned, and every workspace that lets it in by them read at once, as each it was signed in to is, one
/// call's wait of the stations for all of them (lock.ts ASKED_MS). A moved workspace's stations that refused it are
/// asked again (`approvedHere`): put on its person's own lock, it is let in to each workspace of theirs that binds it,
/// and nothing would tell it so, its page left waiting.
/// `by`: the trusted device whose code was typed. A lock kept elsewhere that this try joins (`y.elsewhere`) is taken
/// only with that device on it, and leaves the one pinned (personal-lock.ts `joined`'s `by`); any other person's lock
/// brought is taken as before, never in place of the one this device is on.
function approvedNow(inner: Inner, y: Trying, by: string | null, approvedIn: readonly string[], chains: unknown, vaults?: unknown, wsRoots?: unknown): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    const personal = inner.adb.personal();
    if (y.adoptRoot !== undefined) {
      // Pure workspace root confirmation: NEVER accepts `person:*` chains or vault handovers from the peer, so a
      // workspace approver can never widen scope into the requester's personal lock or vaults.
      const adoptWs = y.adoptRoot.ws;
      const sub = inner.workspaces.owner(adoptWs);
      const targetHead = wsRootHead(get(wsRoots, adoptWs));
      if (
        !approvedIn.includes(adoptWs)
        || sub === null
        || by === null
        || targetHead === null
        || targetHead.genesis !== y.adoptRoot.expectedGenesis
      ) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
      }
      yield* commitAdoptedRoot(
        inner,
        sub,
        adoptWs,
        y.adoptRoot.expectedGenesis,
        y.adoptRoot.oldGenesis,
        y.adoptRoot.oldHash,
        by,
        targetHead,
        { isStillActive: () => tryings.get(inner) === y },
      );
      return;
    }
    const subs = new Set(approvedIn.filter(isPerson).map((p) => p.slice("person:".length)));
    for (const sub of subs) {
      const chain = arr(get(chains, sub)) as Entry[];
      if (chain.length === 0) continue;
      // (nothing pinned and the stations keeping several geneses: none chosen by itself, the one of the device whose code
      // was typed taken, and only with that device on it, personal-lock.ts `approvers`)
      if (!unverifiedIn(inner, sub, y)) yield* personal.joined(sub, chain);
      else if (by !== null) yield* personal.joined(sub, chain, new Set([by]));
    }
    const theirs = [...inner.workspaces.owned()].filter(([ws, o]) => subs.has(o) && held(inner, ws)?.head != null).map(([ws]) => ws);
    const affected = [...new Set([...approvedIn.filter((w) => !isPerson(w)), ...theirs])];
    for (const ws of affected) approvedHere(inner, ws);
    yield* asked(inner).wait(Effect.forEach(affected, (ws) => Effect.ignore(read(inner, ws), { log: "Unhandled", message: "pairing workspace read" }), { concurrency: "unbounded", discard: true }));
    if (vaults !== undefined) takeHanded(inner, vaults);
  });
}

/// What the new device says once no trusted device takes a code any more, as they ended (`tryOne`'s errors): one
/// could not sign it in, turned it away, ran out of tries, kept the code too long; else none could be reached.
function endedText(ends: CoreError[]): string {
  const codes = ends.map((e) => e.code);
  const unsigned = ends.find((e) => e.code === "pair_unsigned");
  if (unsigned) return t("core-misc.lock.pairUnsigned", { error: unsigned.message });
  if (codes.includes("pair_denied")) return t("core-misc.lock.pairDenied");
  if (codes.includes("pair_tries")) return t("core-misc.lock.pairTries");
  if (codes.includes("pair_late")) return t("core-misc.lock.pairLate");
  if (codes.includes("pair_off")) return t("core-misc.lock.pairOff");
  if (codes.includes("pair_old_app")) return t("core-misc.personal.elsewhereOldApp");
  return t("core-misc.lock.pairGone");
}

/// An `approved` that signed this device in nowhere: why, as the trusted device said it of each workspace.
function unsigned(answer: J): CoreError {
  const why = arr(answer.failed).map((f) => str(get(f, "error"))).filter((e): e is string => !!e);
  return new CoreError("pair_unsigned", [...new Set(why)].join(t("core-misc.lock.listSep")) || "nothing signed");
}

/// A trusted device's answer that ends it (`no {error}`, or the stream's end): why, as an error's code.
function ended(answer: unknown): CoreError {
  const why = isObject(answer) && answer.t === "no" ? str(answer.error) : null;
  if (why === "tries") return new CoreError("pair_tries", "the trusted device took its last try");
  if (why === "denied") return new CoreError("pair_denied", "turned away on the trusted device");
  if (why === "late") return new CoreError("pair_late", "the trusted device's code is too old");
  return new CoreError("pair_gone", "the trusted device gave up");
}

/// One trusted device: the code proved, its answer; ended there, why (`ended`). `proveUntil`: when every device tried
/// with this code is to have answered (`prove`'s), sooner than PAIR_PROVE_MS from now for one that answered late.
/// `onAsking`: it said it asks its person now (`asking`), and is waited for PAIR_ASK_MS from then. `retryError`: its
/// person did not get through its prompt, the code still good there (`retry`): why, to say.
/// `later`: what this device says of itself only to one that proved it knows the code, with the confirmation
/// (`personalBegin`'s `elsewhere`).
export function tryOne(inner: Inner, m: Met, base: string, code: string, proveUntil = Infinity, onAsking?: () => void, later?: J, adoptWs?: string, elsewhereSub?: string): Effect.Effect<{ approved: J } | { left: number; retryError?: string }, CoreError> {
  return Effect.gen(function* () {
    const p = pakeStart(code, pairSession(base, m.id, m.workspaces), (b) => inner.host.randomBytes(b));
    // (a fresh nonce each try: a confirmation of an earlier one never checks)
    const nonce = pairNonce((b) => inner.host.randomBytes(b));
    // (no answer in time is taken as its end: `ended(null)`)
    const until = Math.min(inner.host.nowMs() + PAIR_PROVE_MS, proveUntil);
    const next = (most: number) =>
      Effect.suspend(() => Effect.map(Effect.timeoutOption(m.d.next(), Math.max(0, Math.min(most, until - inner.host.nowMs()))), (o) => (o._tag === "Some" ? o.value : null))); // timer: a deadline
    yield* m.d.send(m.v2 === true ? { t: "pake", y: hex(p.share), nonce, v: PAIR_WIRE_V2 } : { t: "pake", y: hex(p.share) });
    const r = yield* next(PAIR_REPLY_MS);
    // (approved meanwhile from what that device kept of the code proved on this line before: taken, `retried`)
    if (isObject(r) && r.t === "approved" && m.retried === true) return yield* approvedOf(m, r, adoptWs, later);
    if (!isObject(r) || r.t !== "pake") return yield* Effect.fail(ended(r));
    // Under v2 (that device said so on its code, this one on its try) its MAC binds the nonces, when its code is too old
    // and the roots it says; this one's binds those and what it says of itself (`joinCanon`). A v2 try answered as v1
    // is taken as a wrong code (`src/pair.ts` wire v2).
    let mine: Uint8Array | null = null;
    if (m.v2 === true) {
      const key = pakeKeyV2(p, unhex(str(r.y) ?? ""), "new");
      const tNonce = r.tNonce;
      const expiresAt = r.expiresAt;
      const said = r.roots === undefined ? null : isObject(r.roots) ? (r.roots as Record<string, string>) : undefined;
      if (key !== null && r.v === PAIR_WIRE_V2 && isPairNonce(tNonce) && typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && said !== undefined && Object.values(said ?? {}).every((x) => typeof x === "string")) {
        const rc = rootsCanon(said);
        if (sameMac(macTrustedV2(key, nonce, tNonce, expiresAt, rc), unhex(str(r.mac) ?? ""))) {
          mine = macNewV2(key, nonce, tNonce, expiresAt, rc, joinCanon(joinFieldsOf(base, m.hello, later)));
        }
      }
      key?.fill(0);
    } else {
      const keys = pakeKeys(p, unhex(str(r.y) ?? ""), "new");
      if (keys !== null && sameMac(keys.theirs, unhex(str(r.mac) ?? ""))) mine = keys.mine;
    }
    if (mine !== null) {
      // (the roots of the person's own locks it said: taken only now, from a device that proved it knows the code, on
      // the connection to the device the lock names by that id; kept before the confirmation goes, as that device may
      // sign this one on after this try ends, personal-lock.ts `noteJoinRoot`: one not kept, no confirmation sent)
      const roots = m.first === undefined ? rootsSaid(r.roots) : null;
      if (roots !== null) {
        const personal = inner.adb.personal();
        for (const [sub, root] of Object.entries(roots)) if (m.workspaces.includes(personOf(sub)) && (yield* personal.noteJoinRoot(sub, root, m.id, elsewhereSub === sub))) m.rootsKept = true;
      }
      yield* m.d.send({ t: "confirm", mac: hex(mine), waitAsk: true, ...(m.v2 === true ? { v: PAIR_WIRE_V2 } : {}), ...(later !== undefined ? { later } : {}) });
      if (roots !== null) m.roots = roots;
      m.confirmed = true;
      let a = yield* next(PAIR_PROVE_MS);
      // (its person asked there: what comes of it is waited for past `proveUntil`, which is for one that says nothing,
      // PAIR_ASK_MS at most, as long as it goes on saying so)
      const askedUntil = inner.host.nowMs() + PAIR_ASK_MS;
      while (isObject(a) && a.t === "asking") {
        onAsking?.();
        a = yield* Effect.map(Effect.timeoutOption(m.d.next(), Math.max(0, Math.min(PAIR_ASK_QUIET_MS, askedUntil - inner.host.nowMs()))), (o) => (o._tag === "Some" ? o.value : null)); // timer: a deadline
      }
      if (isObject(a) && a.t === "approved") return yield* approvedOf(m, a, adoptWs, later);
      if (isObject(a) && a.t === "retry" && typeof a.left === "number" && a.left > 0) {
        // (nothing signed there: what was noted of this try's confirmation goes, so a code typed wrong next is not taken
        // for one it may have signed, `signedAnyway`; an approval it says later from what it kept is taken, `retried`)
        delete m.confirmed;
        delete m.roots;
        m.retried = true;
        return { left: a.left, ...(typeof a.error === "string" && a.error !== "" ? { retryError: a.error } : {}) };
      }
      return yield* Effect.fail(ended(a));
    }
    yield* m.d.send({ t: "wrong" });
    const w = yield* next(PAIR_PROVE_MS);
    if (isObject(w) && w.t === "wrong" && typeof w.left === "number" && w.left > 0) return { left: w.left };
    return yield* Effect.fail(ended(w));
  });
}

/// A trusted device's approval as this try takes it (`tryOne`): of the workspace whose root it confirms, or of the one a
/// first device asked into alone; else whatever it let this device into, none being no approval.
function approvedOf(m: Met, a: Record<string, unknown>, adoptWs?: string, later?: J): Effect.Effect<{ approved: J }, CoreError> {
  return Effect.suspend(() => {
    const workspaces = arr(a.workspaces);
    if (adoptWs !== undefined) {
      if (!workspaces.includes(adoptWs)) return Effect.fail(unsigned(a));
      return Effect.succeed({ approved: { t: "approved", workspaces: [adoptWs], wsRoots: a.wsRoots, failed: arr(a.failed) } });
    }
    if (m.first === undefined) {
      // A carried member can ask for their own lock in the hello or confirmation while requesting only a workspace.
      // As in pair_sanitize_approved, the trusted device must also have named it with the code.
      const askedSubs = [m.hello, later].flatMap((h) => arr(get(get(h, "personal"), "subs")).filter((s): s is string => typeof s === "string"));
      const inn = [...new Set(workspaces.filter((w): w is string =>
        typeof w === "string"
        && m.workspaces.includes(w)
        && (m.requested === undefined || m.requested.includes(w) || (isPerson(w) && askedSubs.includes(w.slice("person:".length))))
      ))];
      if (inn.length === 0) return Effect.fail(unsigned(a));
      const personal = inn.some((w) => w.startsWith("person:"));
      const vaults = arr(a.vaults).filter((v) => {
        const ws = str(get(v, "ws"));
        return ws !== null && (inn.includes(ws) || (personal && [m.hello, later].some((h) => isObject(get(get(h, "boxCerts"), ws)))));
      });
      const approved = { ...a, workspaces: inn, ...(a.vaults !== undefined ? { vaults } : {}) } as J;
      if (!personal) delete approved.chains;
      return Effect.succeed({ approved });
    }
    if (!workspaces.includes(m.first)) return Effect.fail(unsigned(a));
    // The pending row has no workspace field. Keep it when the reply names only the requested workspace.
    const pending = workspaces.length === 1 && get(a.pending, "state") === "waiting" ? a.pending : undefined;
    return Effect.succeed({ approved: { t: "approved", workspaces: [m.first], vaults: arr(a.vaults).filter((v) => get(v, "ws") === m.first), ...(pending === undefined ? {} : { pending }) } });
  });
}

/// The roots a trusted device said (`rootsOf`), as hashes by account: null where it said none.
function rootsSaid(raw: unknown): Record<string, string> | null {
  if (!isObject(raw)) return null;
  const roots = Object.fromEntries(Object.entries(raw).filter((x): x is [string, string] => typeof x[1] === "string" && /^[0-9a-f]{64}$/.test(x[1])));
  return Object.keys(roots).length > 0 ? roots : null;
}

/// Whom this device dials to join `sub`'s own lock: in a try of one kept elsewhere (`y.elsewhere`), the devices on those
/// locks as the read that decided it told them (`y.told`, personal-lock.ts `elsewhereDevices`: whom to dial and name,
/// never whom a lock is taken from); else those of the lock it would join (`approvers`).
function dialledFor(inner: Inner, sub: string, y: Trying | undefined): readonly Device[] {
  return y !== undefined && y.elsewhere === sub ? (y.told ?? []) : (y?.unverified?.get(sub) ?? inner.adb.personal().approvers(sub));
}

/// Whether whom try `y` dials for `sub` is the stations' word alone (`Trying`'s `elsewhere`, `unverified`); with no
/// try of their lock, whether the devices that would be dialled are (personal-lock.ts `approversUnverified`).
export function unverifiedIn(inner: Inner, sub: string, y: Trying | undefined): boolean {
  if (y !== undefined && (y.elsewhere === sub || (y.unverified?.has(sub) ?? false))) return true;
  if (y !== undefined && y.workspaces.includes(personOf(sub))) return false;
  return inner.adb.personal().approversUnverified?.(sub) === true;
}

/// The hello of a new device whose personal part comes with the confirmation (`later`): whom it asks for alone.
function laterHello(subs: readonly string[]): J {
  return { t: "hello", v: 1, workspaces: [], kind: "app", build: ownBuild() || "0.1.0", label: "", sign_key: null, personal: { subs: [...subs], later: true } };
}

/// `adb.personalJoin`: this device asks the devices on its person's own locks to show one code, for all of `subs`.
/// `elsewhere`: on its person's own lock already, it asks to join the one their stations keep beside it (personal-lock.ts
/// `elsewhere`), for that person alone (`subs`' first), dialling these devices, as the read that decided it told them.
/// The code typed decides which lock is joined, and joining it leaves the one pinned here (`approvedNow`). Those devices
/// are named by the stations alone: the hello says nothing of this one but whom it asks for, and what lets them put it on
/// a lock (its keys, its name, its box certificates) goes only to the one whose code the person typed, with the
/// confirmation (`tryOne`'s `later`; `serveTrusted`'s `laterOf`). So it asks too where nothing is pinned here and
/// their stations keep several geneses (personal-lock.ts `approversUnverified`): whom it dials is their word alone.
export function personalBegin(inner: Inner, subs: string[], elsewhere?: readonly Device[]): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const personal = inner.adb.personal();
    const key = yield* personal.makeKey();
    // (the key it signs the workspaces' locks with, made now as `begin` makes it: a new device has none yet, and
    // without one the device that approves it puts it in none of them)
    const signer = yield* Effect.mapError(Signer.make(inner.host), (e) => CoreError.plainly("lock_key", e, t("core-misc.lock.keyNotKept", { error: asCoreError(e).message })));
    signerKnown(inner, signer.id);
    const base = (yield* inner.mesh()).deviceId();
    const asks = elsewhere === undefined ? subs : subs.slice(0, 1);
    const boxed = inner.host.appKeys === true ? yield* Effect.orElseSucceed(pairBoxCerts(inner, base, signer, asks, []), () => null) : null;
    const before = tryings.get(inner);
    if (before) drop(before);
    const y = trying(inner, asks.map(personOf));
    if (elsewhere !== undefined) {
      y.elsewhere = asks[0]!;
      y.told = elsewhere;
    }
    const several = elsewhere !== undefined ? [] : asks.filter((sub) => personal.approversUnverified?.(sub) === true);
    if (several.length > 0) y.unverified = new Map(several.map((sub) => [sub, personal.approvers(sub)]));
    // (whom it dials, by person: the page that waits names them, views/lock.ts lockView's `pair`; 2026-11-17, a new app
    // whose other devices were all lost listed none, nothing on it saying which it had asked)
    y.approvers = new Map(asks.map((sub) => [personOf(sub), [...new Set(dialledFor(inner, sub, y).map((d) => d.id))]]));
    const trusted = [...new Set(asks.flatMap((sub) => dialledFor(inner, sub, y).map((d) => d.id)))];
    // (through the relays of their workspaces too, as `begin` dials: a device of theirs may be reached by those alone)
    const wsRelays = [...inner.workspaces.owned()].filter(([, owner]) => asks.includes(owner)).flatMap(([ws]) => inner.cloudSync.workspaceRelays(ws));
    const relays = [...new Set([...(inner.cloudSync.relays ?? []), ...wsRelays])];
    // (the key it signs the workspaces' locks with: a device on the person's lock puts it in those where they bound it)
    const about = { label: prefs.deviceName(inner.data) ?? "", sign_key: signer.id, personal: { subs: asks, key }, ...(boxed !== null ? { box: boxed.box, boxCerts: boxed.certs } : {}) };
    const unverified = elsewhere !== undefined || several.length > 0;
    const hello = unverified
      ? laterHello(asks)
      : { t: "hello", v: 1, workspaces: [], kind: "app", build: ownBuild() || "0.1.0", ...about };
    if (unverified) y.later = about;
    y.searching = true;
    inner.runner.fork(
      Effect.gen(function* () {
        yield* Effect.ensuring(
          Effect.forEach(trusted, (id) => seek(inner, y, id, relays, hello), { concurrency: "unbounded", discard: true }),
          Effect.sync(() => { y.searching = false; }),
        );
        finishLooking(inner, y);
      }),
    );
    return null;
  });
}

export const personalProve = (inner: Inner, typed: string): Effect.Effect<unknown, CoreError> => prove(inner, typed);
/// Whom this device dials, or would, to join `sub`'s own lock (`dialledFor`, the try's own where one is under way),
/// and whether they are named by the stations alone (`unverifiedIn`): the lists before it asks and while it looks
/// (`adbShare`'s `personal[].approvers`) say what the code step says.
export const personalDialled = (inner: Inner, sub: string): readonly Device[] => dialledFor(inner, sub, tryings.get(inner));
export const personalUnverified = (inner: Inner, sub: string): boolean => unverifiedIn(inner, sub, tryings.get(inner));
export const personalCancel = (inner: Inner): void => cancel(inner);
/// How far this device's try to join the person's own lock got (`adbShare`'s `personal.pair`). In a try of a lock kept
/// elsewhere, the names of the devices showing a code are the stations' word alone, said so (`unverifiedText`).
export const personalPairState = (inner: Inner, sub: string): J => {
  const y = tryings.get(inner);
  // (let in to the others on this code, not this one: nothing went wrong here, it is simply not on that device's locks)
  if (y?.state === "done" && y.approvedIn !== undefined && !y.approvedIn.includes(personOf(sub))) return null;
  const at = mine(inner, personOf(sub));
  if (at === null) return null;
  // Which of the person's devices show the code, by name: where to look. Only those that showed it for this person's
  // lock (`workspaces`: another account's signed in here may be met on the same device, whose lock it is not on).
  const known = new Map(dialledFor(inner, sub, y).map((d) => [d.id, deviceText({ kind: "app", label: d.label })]));
  const person = personOf(sub);
  const showing = [...(y?.met.values() ?? [])].filter((m) => m.workspaces.includes(person)).map((m) => known.get(m.id) ?? "").filter((n) => n !== "");
  // (named by the stations alone: a lock kept elsewhere, or several geneses where nothing is pinned here)
  const unverified = unverifiedIn(inner, sub, y);
  return { ...at, showing, ...(unverified && showing.length > 0 ? { unverifiedText: t("core-misc.personal.elsewhereUnverified") } : {}) };
};

/// Starts a pure zero-disclosure PAKE root-confirmation try (`lock.adoptNewRoot`) dialing candidate approvers on
/// `expectedGenesis`. Sends ONLY `{ ws, genesis }` before PAKE and ONLY `{ label, sub }` after PAKE confirmation
/// (zero credentials, keys, personal logs, or vault handovers); unadmitted devices use standard `lock.pair` /
/// `adb.personalJoin` once the workspace pin switches to `expectedGenesis`.
function beginAdoptRoot(inner: Inner, ws: string, expectedGenesis: string, oldGenesis: string, oldHash: string, approvers: string[]): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    yield* inner.mesh();
    const sub = inner.workspaces.owner(ws);
    if (sub === null) return yield* Effect.fail(CoreError.invalid("not a workspace of the signed-in accounts"));
    const before = tryings.get(inner);
    if (before) drop(before);
    const y = trying(inner, [ws]);
    y.adoptRoot = { ws, expectedGenesis, oldGenesis, oldHash };
    y.approvers = new Map([[ws, approvers]]);
    y.later = { label: prefs.deviceName(inner.data) ?? "", sub };
    changed(inner, y);
    const relays = [...new Set([...(inner.cloudSync.relays ?? []), ...inner.cloudSync.workspaceRelays(ws)])];
    const hello: J = {
      t: "hello",
      v: 1,
      workspaces: [],
      adoptRoot: { ws, genesis: expectedGenesis },
      kind: inner.host.appKeys ? "app" : "web",
      build: ownBuild() || "0.1.0",
      label: "",
      sign_key: null,
    };
    y.searching = true;
    inner.runner.fork(
      Effect.gen(function* () {
        yield* Effect.ensuring(
          Effect.forEach(approvers, (id) => seek(inner, y, id, relays, hello), { concurrency: "unbounded", discard: true }),
          Effect.sync(() => { y.searching = false; }),
        );
        finishLooking(inner, y);
      }),
    );
    return null;
  });
}

function cancel(inner: Inner): void {
  const y = tryings.get(inner);
  if (!y) return;
  drop(y);
  tryings.delete(inner);
  changed(inner, y);
}

export function install(_inner: Inner): void {
  hooks.lockPair = served;
  pairs.shown = shown;
  pairs.pending = (inner) => {
    // (what is kept past its time, or let in since, goes from the database as the prompts are read (the app opened,
    // brought back, a lock moved), in a turn of its own after this read: never written while a view is made)
    if (!pruneAsked.has(inner) && pendingStaleAny(inner)) {
      pruneAsked.add(inner);
      inner.runner.fork(Effect.sync(() => {
        pruneAsked.delete(inner);
        prunePending(inner);
      }));
    }
    return pendingShown(inner);
  };
  pairs.approvePending = approvePending;
  pairs.dismissPending = dismissPending;
  pairs.mine = mine;
  pairs.deny = deny;
  pairs.hide = hide;
  pairs.moved = (inner, ws) => {
    prunePending(inner);
    const y = tryings.get(inner);
    y?.lockMoved?.(ws);
    y?.lockSigned?.(ws);
  };
  pairs.reading = (inner, ws) => tryings.get(inner)?.lockReading?.(ws);
  pairs.dialled = personalDialled;
  pairs.unverified = personalUnverified;
  pairs.active = (inner, ws) => {
    const y = tryings.get(inner);
    return (y !== undefined && looking(inner, y) && pairWorkspaces(inner, y.workspaces, ws)) ||
      [...(askings.get(inner)?.values() ?? [])].some((ask) => pairWorkspaces(inner, [...ask.places.map((place) => place.ws), ...(ask.personal?.subs.map(personOf) ?? []), ...(ask.adoptRoot ? [ask.adoptRoot.ws] : [])], ws));
  };
  pairs.waiting = (inner) => {
    const base = inner.meshNow()?.deviceId() ?? baseOf(inner);
    return base != null && waitingIn(inner, base).workspaces.length > 0;
  };
  pairs.run = (inner, name, ws, params, firstOnly = false) => {
    if (name === "pair") return begin(inner, ws, firstOnly);
    if (name === "pairCode") return prove(inner, str(params.code) ?? "");
    cancel(inner);
    return Effect.succeed(null);
  };
  pairs.personalBegin = (inner, subs) => personalBegin(inner, subs);
  pairs.beginAdoptRoot = (inner, ws, expectedGenesis, oldGenesis, oldHash, approvers) => beginAdoptRoot(inner, ws, expectedGenesis, oldGenesis, oldHash, approvers);
  pairs.adoptingRoot = (inner, ws) => tryings.get(inner)?.adoptRoot?.ws === ws;
  pairs.adoptingGenesis = (inner, ws) => {
    const a = tryings.get(inner)?.adoptRoot;
    return a?.ws === ws ? a.expectedGenesis : null;
  };
}
