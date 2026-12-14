// Newcomers of safe mode, waiting to be let in while nobody who could is there (S0-1). Someone made a member after the
// lock was turned on has no trusted device of their own: their first one is let in only by an owner's or admin's
// device showing a code (views/pair.ts), which the new device dials straight, about a minute, while that device is
// open. Nobody else heard of it: the new device said, wrongly, to open "your" trusted device, and the owners and admins
// learned of it only if told by word of mouth.
//
// What is added never decides anything of the lock. Where no trusted device answered (views/pair.ts `finishLooking`'s
// `none`), the new device's ask to be let in is said to the cloud, as a hint of whom to let in (cloud `lock_requests`,
// `POST /v1/workspaces/:ws/lock/requests`), which pushes it to the workspace's owners and admins (`notified`, how many
// devices; `cooled`, told within the last minutes); they see who waits on 设置 › 安全 (`waitingPeople`, counted in
// `attention`) and may say they are there now (`lock.readyNewcomer`, `POST …/lock/requests/:base/ready`), which the
// cloud notes on the request (`ready_by`, `ready_at`) and pushes to the newcomer, whose waiting page reads it of the
// list as the cloud's `requests` event tells it (a page in front, which shows no push, included). The device is still
// let in only by the code compared face to face and signed by a trusted device: the cloud's list (the lock's adversary)
// only names a person who can then be told, never a key, so a request the cloud made up or kept shows a name and lets
// nobody in.
//
// What is read: of the asks the cloud lists, all of them by an owner's or admin's device, its own by a newcomer's device
// that asked, as the cloud tells them changed (its `requests` event), as the lock is first shown and as 设置 › 安全
// shows (`lockLive`); one read at a time a workspace, an answer to an older one dropped. A request is taken off as its
// device is let in: by the newcomer's device once it is approved, and by the trusted device that signed it in.
//
// 1:1 with `pion/client-core/packages/sync/src/cc_lock_newcomers.pion`.
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import { t } from "../i18n.ts";
import * as prefs from "../prefs.ts";
import { get, isObject } from "../util.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/// How many waiting people the topic lists at most.
export const WAITING_MOST = 16;
/// How long an owner's or admin's word that they are there stands on the newcomer's page (seconds).
export const READY_FOR_SECS = 10 * 60;

/// A request the cloud listed, as kept here.
type Asked = { base: string; sub: string; email: string; kind: string; label: string; at: number; readyAt: number; readyBy: string };
/// How this device's own ask went: being said, told that many devices, told within the last minutes, or not said at all.
type Said = { sending: true } | { notified: number; cooled: boolean } | { failed: true };

/// What each account's devices keep of each workspace's asks: the cloud's list as last read (`requests`; `reading`:
/// the one read under way of each `account workspace`, and whether it is to be read once more after it), the base this
/// device asked to be let in with (`asked`) and how its ask went (`said`).
const kept = new WeakMap<Inner, { requests: Map<string, Asked[]>; reading: Map<string, { again: boolean }>; asked: Map<string, string>; said: Map<string, Said> }>();
const keptOf = (inner: Inner) => {
  let k = kept.get(inner);
  if (!k) kept.set(inner, (k = { requests: new Map(), reading: new Map(), asked: new Map(), said: new Map() }));
  return k;
};

/// Whether person `sub` is a newcomer of the workspace whose lock in force has `devices` (its folded devices): the lock
/// names no app device of theirs, so nobody of their own can let them in, only an owner or admin.
export function newcomerOf(devices: Iterable<J>, sub: string | null): boolean {
  if (sub === null) return false;
  for (const d of devices) if (d?.sub === sub && d?.kind === "app") return false;
  return true;
}

const path = (ws: string, rest = "") => `/v1/workspaces/${encodeURIComponent(ws)}/lock/requests${rest}`;

/// Says to the cloud that this device (`base`) of `sub`, a newcomer of `ws`, asks to be let in: its owners and admins
/// are pushed to. Never failing the ask itself: the face-to-face exchange goes on whatever comes of it; how it went is
/// kept for the page (`askText`), `then` once it is.
export function askManagers(inner: Inner, ws: string, sub: string, base: string, then: () => void): void {
  const k = keptOf(inner);
  k.asked.set(ws, base);
  k.said.set(ws, { sending: true });
  then();
  const body = { base, kind: inner.host.appKeys ? "app" : "web", label: prefs.deviceName(inner.data) ?? "" };
  inner.runner.fork(Effect.ignore(Effect.tap(
    Effect.match(inner.provider.request(sub, "POST", path(ws), body, null), {
      onFailure: (): Said => ({ failed: true }),
      onSuccess: (answer): Said => ({ notified: num(get(answer, "notified")), cooled: get(answer, "cooled") === true }),
    }),
    (said) => Effect.sync(() => {
      // (an answer to an account no longer the workspace's here, or to an ask made again since, is dropped)
      if (k.asked.get(ws) !== base || inner.workspaces.owner(ws) !== sub) return;
      k.said.set(ws, said);
      then();
    }),
  ), { log: "Unhandled", message: "lock request said to the cloud" }));
}

/// This device let in: its request taken off, once.
export function askedDone(inner: Inner, ws: string, sub: string | null): void {
  const k = keptOf(inner);
  const base = k.asked.get(ws);
  if (base === undefined || sub === null) return;
  k.asked.delete(ws);
  k.said.delete(ws);
  inner.runner.fork(Effect.ignore(inner.provider.request(sub, "DELETE", path(ws, `/${base}`), null, null), { log: "Unhandled", message: "lock request taken off" }));
}

/// Whether this device asked to be let into `ws` and was not let in yet.
export const askedIn = (inner: Inner, ws: string): boolean => keptOf(inner).asked.has(ws);

/// A device let in by this one (`base`, of a newcomer of `ws`): its request taken off the list, as it is here.
export function letIn(inner: Inner, ws: string, sub: string, base: string): void {
  const k = keptOf(inner);
  const held = k.requests.get(ws);
  if (held !== undefined) k.requests.set(ws, held.filter((r) => r.base !== base));
  inner.runner.fork(Effect.ignore(inner.provider.request(sub, "DELETE", path(ws, `/${base}`), null, null), { log: "Unhandled", message: "lock request taken off" }));
}

/// Whether device `base` is one an owner's or admin's device here last read waiting in `ws`.
export function requestedHere(inner: Inner, ws: string, base: string): boolean {
  return (keptOf(inner).requests.get(ws) ?? []).some((r) => r.base === base);
}

/// Reads the requests of `ws` the cloud lists as `sub` (the workspace's account here) sees them: an owner's or admin's
/// all, a member's own; `then` as they changed. One at a time an account and workspace: asked again while one is under
/// way, it is read once more after it, never beside it.
export function readRequests(inner: Inner, ws: string, sub: string, then: () => void): Effect.Effect<void> {
  const k = keptOf(inner);
  const key = `${sub} ${ws}`;
  const under = k.reading.get(key);
  if (under !== undefined) {
    under.again = true;
    return Effect.void;
  }
  const reading = { again: false };
  k.reading.set(key, reading);
  const once: Effect.Effect<void> = Effect.ignore(Effect.gen(function* () {
    const answer = yield* inner.provider.request(sub, "GET", path(ws), null, null);
    // (read as an account no longer the workspace's here: dropped, never put over the one it is now)
    if (inner.workspaces.owner(ws) !== sub) return;
    const rows: Asked[] = arr(get(answer, "requests")).flatMap((r) =>
      isObject(r) && typeof r.base === "string" && typeof r.sub === "string"
        ? [{ base: r.base, sub: r.sub, email: str(r.email) ?? "", kind: str(r.kind) ?? "", label: str(r.label) ?? "", at: num(r.created_at), readyAt: num(r.ready_at), readyBy: str(r.ready_by) ?? "" }]
        : []);
    // (the cloud lists them oldest first, in the order made within one second too: turned round, the latest first, so
    // the latest device of each person is the one that waits)
    rows.reverse();
    k.requests.set(ws, rows);
    then();
  }), { log: "Unhandled", message: "lock requests read" });
  const loop = (): Effect.Effect<void> => Effect.flatMap(once, () => {
    if (!reading.again) return Effect.void;
    reading.again = false;
    return loop();
  });
  return Effect.ensuring(loop(), Effect.sync(() => {
    if (k.reading.get(key) === reading) k.reading.delete(key);
  }));
}

/// Says to the newcomer whose device `base` waits in `ws` that `sub`, an owner or admin, is there now: noted and pushed
/// to them. The cloud's answer: `sent` (devices pushed to), `cooled` (said within the last minute).
export function readyNewcomer(inner: Inner, ws: string, sub: string, base: string): Effect.Effect<unknown, unknown> {
  return inner.provider.request(sub, "POST", path(ws, `/${base}/ready`), {}, null);
}

/// What the ask to be let into `ws` of this device (`base`) says to its person now, "" nothing more than its page says:
/// an owner or admin there now (`ready_by`, within READY_FOR_SECS of `at`, unix seconds, as the list last read says it,
/// whether this run asked or one before it did), else how this run's ask went: being said, its owners and admins told a
/// moment ago, or not told.
export function askText(inner: Inner, ws: string, base: string | null, at: number): string {
  const k = keptOf(inner);
  const mine = k.asked.get(ws) ?? base;
  const sub = inner.workspaces.owner(ws);
  if (mine === null || sub === null) return "";
  // (its own: this device's, of the account the workspace is of here)
  const own = (k.requests.get(ws) ?? []).find((r) => r.base === mine && r.sub === sub);
  if (own !== undefined && own.readyBy !== "" && at - own.readyAt < READY_FOR_SECS) return t("web-pages.security.newcomerReady", { name: own.readyBy });
  const said = k.said.get(ws);
  if (said === undefined) return "";
  if ("sending" in said) return t("web-pages.security.newcomerSending");
  if ("failed" in said || (said.notified === 0 && !said.cooled)) return t("web-pages.security.newcomerUnsent");
  if (said.notified === 0) return t("web-pages.security.newcomerCooled");
  return "";
}

/// The people waiting in `ws` to be let in, as an owner's or admin's 设置 › 安全 lists them: the cloud's requests last
/// read whose person is a member (`people`, the workspace's view) the lock lets in no device of yet, the latest of
/// each person, `WAITING_MOST` at most; none for anyone else. `devices`: the lock's folded devices in force; `codeOf`,
/// a device's code as its own page shows it (`thisDeviceCode`, lock.ts `deviceVerifyCode`).
export function waitingPeople(inner: Inner, ws: string, manages: boolean, devices: J[], people: Map<string, J>, codeOf: (base: string) => string): J[] {
  if (!manages) return [];
  const rows = keptOf(inner).requests.get(ws) ?? [];
  const inLock = new Set(devices.map((d) => d?.id));
  const seen = new Set<string>();
  const out: J[] = [];
  for (const r of rows) {
    if (out.length >= WAITING_MOST) break;
    if (seen.has(r.sub) || inLock.has(r.base) || !people.has(r.sub) || !newcomerOf(devices, r.sub)) continue;
    seen.add(r.sub);
    const m = people.get(r.sub);
    const name = str(get(m, "name")) || str(get(m, "email")) || r.email;
    const device = r.label || t(r.kind === "web" ? "web-pages.security.webDevice" : "web-pages.security.appDevice");
    const code = codeOf(r.base);
    // (the device's own code as its waiting page shows it, said as that: never taken for the code a pairing shows)
    out.push({ base: r.base, sub: r.sub, nameText: name, email: str(get(m, "email")) ?? r.email, metaText: code === "" ? device : `${device} · ${t("web-pages.security.deviceCodeText", { code })}` });
  }
  return out;
}
