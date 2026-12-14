// A chat shared with the viewer's other workspaces: what its "…" shows of it, and `chat.xshare`,
// which changes it. The chat's station keeps who it is shared with (`PUT /sessions/:key/xshare`); each workspace newly
// given it is told, through one of its own stations, to trust that station (`PUT /xshare/hosts`). Each workspace's part
// stays its own: what was asked here and not answered yet is kept in the chat's workspace (workspace.ts `part`), and
// shown at once over what its station holds (rule 4).
import { movingRefusal } from "./moving-gate.ts";
import { SignalMap } from "../reactive.ts";
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import { handlers } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { encode } from "../ops.ts";
import { StationAddr } from "../station/addr.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import { noRoute } from "../notice-code.ts";
import * as refs from "../refs.ts";
import { chatLinkId, mentionLinksIn } from "../refLinks.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/// A station's refusal that another chat of this agent is shared: taken by its code, else by its English.
/// The English a station from before says to a sharing it refuses with a 409: another chat of the agent is shared
/// (`otherShared`), this chat is not shared by its own key (`notItself`), or the app must be updated (`updateApp`).
const OTHER_SHARED_SAYS = "another chat of this agent is shared: stop sharing that one first";
const NOT_ITSELF_SAYS = "this conversation cannot be shared by itself: it goes by an agent of another chat; start a chat for this work and share it";
const UPDATE_APP_SAYS = "this chat's agent goes by more than one conversation: update the app to share it";

/// A 409 answer to a sharing. One of those three English sentences (a station from before) is said in this core's words.
/// Any other is the station's own and kept as it is: a coded one is already in the reader's language, and a chat that
/// moved (`chat_moved`) keeps its code.
export const xshareConflict = (e: CoreError): CoreError =>
  e.message === OTHER_SHARED_SAYS
    ? new CoreError("http_409", t("core-misc.xshare.otherShared"), 409)
    : e.message === NOT_ITSELF_SAYS
      ? new CoreError("http_409", t("core-misc.xshare.notItself"), 409)
      : e.message === UPDATE_APP_SAYS
        ? new CoreError("http_409", t("station.refused.xshare.updateApp"), 409)
        : e;

export const otherShared = (e: CoreError): boolean => (e.coded !== undefined ? e.coded.key === "station.refused.xshare.otherShared" : e.message.includes("another chat of this agent"));

/// One of the workspaces the signed-in accounts are in, as their `/v1/me` says: its name and mark, the account's role
/// there.
export type Place = { id: string; name: string; role: string | null; emoji: string | null; icon: string | null };

/// A workspace's mark as its managers gave it (`emoji`, `icon`), for the places that name it: none when it has none or
/// is not one of the viewer's. `prefix` names the fields (`workspaceEmoji`) where the record says more than the workspace.
export function markOf(p: Place | undefined, prefix?: string): { [k: string]: string } {
  const key = (k: string) => (prefix ? `${prefix}${k[0]!.toUpperCase()}${k.slice(1)}` : k);
  return { ...(p?.emoji ? { [key("emoji")]: p.emoji } : {}), ...(p?.icon ? { [key("icon")]: p.icon } : {}) };
}
/// What `chat.xshare` asked: the workspaces to share with, whether their agents may send, and optional idle expiry.
export type Asked = { to: string[]; write: boolean; idleMs?: number | null };

const PART = "xshare";

/// What was asked of a workspace's chats and not answered yet, by station and session.
function askedOf(inner: Inner, station: string): SignalMap<string, Asked> {
  return inner.workspaces.ofStation(station).part(PART, () => new SignalMap<string, Asked>());
}

const askedKey = (station: string, session: string) => `${station}\t${session}`;

const OWED = "xshareOwed";

/// The workspaces a chat's station was asked to share it with that were not told yet to trust that station, by
/// `<station>\t<session>`: kept in the chat's workspace's record (`xshareOwed`, `{ owed: { [key]: [workspace] } }`,
/// the Pion core's alike) before its station is asked, so a sharing asked again finishes what one before left, across
/// a restart or an answer that never came too.
function owedHeld(inner: Inner, station: string): Record<string, string[]> {
  const o = get(inner.data.record(OWED, ofAddress(station)), "owed");
  return isObject(o) ? (o as Record<string, string[]>) : {};
}

/// Which sharing of a chat was asked last, by `<station>\t<session>`: an earlier one's answer leaves what is owed to
/// the later one (it asked to share it with more, maybe), never pruned by what the station said to the earlier.
function seqOf(inner: Inner, station: string): { n: number; last: Map<string, number> } {
  return inner.workspaces.ofStation(station).part("xshareSeq", () => ({ n: 0, last: new Map<string, number>() }));
}

/// Whether workspace `ws` is still to be told to trust the station of the chat kept by `key`.
function owes(inner: Inner, station: string, key: string, ws: string): boolean {
  return arr(owedHeld(inner, station)[key]).includes(ws);
}

/// What is still to be told of the chat kept by `key`, written down (none: nothing).
function owe(inner: Inner, station: string, key: string, wss: string[]): void {
  const all: Record<string, string[]> = { ...owedHeld(inner, station) };
  const now = [...new Set(wss)];
  if (now.length === 0) delete all[key];
  else all[key] = now;
  inner.data.put(OWED, ofAddress(station), Object.keys(all).length === 0 ? undefined : { owed: all });
}

/// A chat's sharing asked here and not answered yet.
export function asked(inner: Inner, station: string, session: string): Asked | undefined {
  // (read in a chat's view, it is made again as it is asked or answered: reactive.ts SignalMap)
  return inner.workspaces.get(ofAddress(station)) !== undefined ? askedOf(inner, station).get(askedKey(station, session)) : undefined;
}

/// Every workspace the signed-in accounts are in (each once, as the account that reaches it has it).
export function places(inner: Inner): Place[] {
  const out: Place[] = [];
  for (const account of inner.accounts.list()) {
    for (const w of arr(get(inner.data.record("me", account.sub), "workspaces"))) {
      const id = str(get(w, "id"));
      if (id === null || out.some((p) => p.id === id) || inner.workspaces.owner(id) !== account.sub) continue;
      out.push({ id, name: str(get(w, "name")) ?? id, role: str(get(w, "role")), emoji: str(get(w, "emoji")) || null, icon: str(get(w, "icon")) || null });
    }
  }
  return out;
}

/// The workspaces a chat's thread says it is shared with (none from a station before sharing), whether to write, and idleMs.
function held(thread: J): { to: { workspace: string; name: string }[]; write: boolean; idleMs?: number } {
  const x = get(thread, "xshare");
  if (!isObject(x)) return { to: [], write: false };
  const to = arr(x.to).flatMap((w) => {
    const workspace = str(get(w, "workspace"));
    return workspace === null ? [] : [{ workspace, name: str(get(w, "name")) ?? workspace }];
  });
  const idleMs = typeof x.idleMs === "number" && Number.isSafeInteger(x.idleMs) && x.idleMs >= 0 ? x.idleMs : undefined;
  return { to, write: x.write === true, ...(idleMs !== undefined ? { idleMs } : {}) };
}

/// The session a chat's sharing is kept by on its station: its thread's own (`home`), else (a Slack thread) its first.
export function sessionOf(thread: J): string | null {
  return str(get(thread, "home")) ?? str(get(arr(get(thread, "sessions"))[0], "session"));
}

/// What a chat's "…" shows of its sharing (`ChatView.xshare`), or null: no chat or agent yet, or no other workspace.
export function shown(env: { places: Place[]; asked: (session: string) => Asked | undefined; me: string | null }, station: string, thread: J): J | null {
  const session = isObject(thread) ? sessionOf(thread) : null;
  if (!isObject(thread) || session === null) return null;
  const scope = ofAddress(station);
  const others = env.places.filter((p) => p.id !== scope);
  if (others.length === 0) return null;
  const now = held(thread);
  const nameOf = (id: string) => others.find((p) => p.id === id)?.name ?? now.to.find((w) => w.workspace === id)?.name ?? id;
  const asked = env.asked(session);
  const ids = asked ? asked.to : now.to.map((w) => w.workspace);
  const write = asked ? asked.write : now.write;
  const idleMs = ids.length === 0 ? undefined : asked ? (asked.idleMs !== undefined && asked.idleMs !== null ? asked.idleMs : now.idleMs) : now.idleMs;
  const to = ids.map((id) => ({ workspace: id, name: nameOf(id), ...markOf(others.find((p) => p.id === id)) }));
  const role = env.places.find((p) => p.id === scope)?.role ?? null;
  const starter = env.me !== null && (str(get(get(thread, "creator"), "id")) === env.me || str(thread.createdBy) === env.me);
  const text = to.length === 0
    ? t("core-views.xshare.none")
    : `${to.map((w) => w.name).join(t("core-views.list_separator"))} · ${write ? t("core-views.xshare.write") : t("core-views.xshare.read")}`;
  return {
    session,
    text,
    to,
    write,
    may: starter || role === "owner" || role === "admin",
    places: others.map((p) => ({ workspace: p.id, name: p.name, ...markOf(p), on: ids.includes(p.id) })),
    ...(idleMs !== undefined ? { idleMs } : {}),
  };
}

type Of<K extends Call["kind"]> = Extract<Call, { kind: K }>;

/// Whether a failure is the station not being reached (rather than its answer): another of the workspace's is tried.
const unreached = (e: CoreError) => e.status === undefined;

/// What a sharing is asked to be: the chat (its station, its session, its thread when known), the workspaces, whether
/// their agents may send, what it was before, and (`prefer`) the station of a workspace newly given it to tell first.
/// `add`: one workspace more, the rest as its station keeps them (`chat.xshareAdd`: a row's word of them may be of
/// another chat that goes by the same key).
type Asking = { station: string; session: string; thread: number | null; to: string[]; write: boolean; idleMs?: number | null; before: { to: { workspace: string; name: string }[]; write: boolean } | null; prefer: string | null; add?: string };

/// Shares a chat with the workspaces asked (with those it is shared with that the viewer is not in, kept): its station
/// told, then each workspace newly given it told to trust that station, through one of its own that answers (`prefer`
/// first). Shown so at once (`asked`).
function share(inner: Inner, a: Asking, ctx: J): Effect.Effect<unknown, CoreError> {
  const station = a.station;
  const key = askedKey(station, a.session);
  return Effect.gen(function* () {
    const addr = yield* Effect.try({ try: () => StationAddr.parse(station), catch: (e) => e as CoreError });
    const all = places(inner);
    const here = all.find((p) => p.id === addr.workspace);
    const thread = a.thread ?? inner.views.boundThread(station, a.session);
    const kept = thread !== null ? inner.data.thread(station, thread) : undefined;
    const before = a.before ?? held(kept);
    // Those it is shared with that the viewer is not in stay: they are not ticked or unticked here.
    const to = [...new Set([...a.to.filter((id) => id !== addr.workspace), ...before.to.map((w) => w.workspace).filter((id) => !all.some((p) => p.id === id))])];
    const targets: { workspace: string; name: string; stations: { id: string; name: string }[] }[] = [];
    for (const id of to) {
      const place = all.find((p) => p.id === id);
      if (!place) {
        // Not the viewer's: as its station has it (its stations are its own to tell).
        const was = before.to.find((w) => w.workspace === id);
        targets.push({ workspace: id, name: was?.name ?? id, stations: [] });
        continue;
      }
      let workspace = inner.data.shared({ topic: "workspace", workspace: id });
      if (!isObject(workspace) || !Array.isArray(workspace.stations)) {
        yield* inner.cloudSync.readWorkspaceNow(id);
        workspace = inner.data.shared({ topic: "workspace", workspace: id });
      }
      if (!isObject(workspace) || !Array.isArray(workspace.stations)) return yield* Effect.fail(new CoreError("not_ready", t("core-misc.xshare.notRead", { name: place.name })));
      const stations = workspace.stations.flatMap((s) => {
        const sid = str(get(s, "id"));
        return sid === null ? [] : [{ id: sid, name: str(get(s, "name")) ?? sid }];
      });
      targets.push({ workspace: id, name: place.name, stations });
    }
    // (what was asked before it, kept to be put back where this one asks its station nothing)
    const askedBefore = askedOf(inner, station).get(key);
    askedOf(inner, station).set(key, { to, write: a.write, ...(a.idleMs !== undefined && a.idleMs !== null ? { idleMs: a.idleMs } : {}) });
    // Each workspace newly given it trusts the chat's station, told through one of its own that answers (and each its
    // station shares it with that was not told yet: a sharing asked again finishes what one before left). Written down
    // before its station is asked: it may take it and its answer never come.
    const tell = targets.filter((t) => (!before.to.some((w) => w.workspace === t.workspace) || owes(inner, station, key, t.workspace)) && t.stations.length > 0);
    const seqs = seqOf(inner, station);
    // (numbered as its station is about to be asked, never before: one that asks it nothing displaces no other)
    let mySeq = -1;
    const done = yield* Effect.result(
      Effect.gen(function* () {
        // (the conversation shared, so a station refuses where the session's key would give another: 409)
        const whole = { to: targets, write: a.write, ...(thread !== null ? { thread } : {}), ...(a.idleMs !== undefined && a.idleMs !== null ? { idleMs: a.idleMs } : {}) };
        const added = a.add === undefined ? undefined : targets.find((t) => t.workspace === a.add);
        const put = (body: J) => inner.stations.requests.call(addr, "PUT", `/sessions/${encode(a.session)}/xshare`, body, { ctx });
        // One more: as the station keeps the rest, never a list guessed here; a station from before (it asks for `to`)
        // is to be updated first.
        // (an add whose workspace is none to add, the chat's own, writes nothing: never the whole list)
        if (a.add !== undefined && added === undefined) return null;
        // (what is owed on disk first: one that could not be written down asks its station nothing)
        if (tell.length > 0) {
          owe(inner, station, key, [...arr(owedHeld(inner, station)[key]), ...tell.map((t) => t.workspace)]);
          yield* Effect.mapError(inner.data.writtenDurableForWorkspace(addr.workspace), (e) => new CoreError("storage", e.message));
        }
        mySeq = ++seqs.n;
        seqs.last.set(key, mySeq);
        const asked = added === undefined
          ? put(whole)
          : Effect.catch(put({ add: added, ...(thread !== null ? { thread } : {}) }), (e: CoreError) => Effect.fail(e.status === 400 && e.message.startsWith("to:") ? new CoreError("http_404", t("core-misc.xshare.oldStation"), 404) : e));
        // (a station from before sharing; its own 404, no chat going by the key there, is said as it said it)
        const answer = yield* Effect.mapError(
          asked,
          (e) => (e.status === 404 && noRoute(e) ? new CoreError("http_404", t("core-misc.xshare.oldStation"), 404) : e.status === 409 ? xshareConflict(e) : e),
        );
        // What it says now, into its thread as held: the chat shows it without reading it again.
        // (an answer to a sharing asked again since says what was, not what is asked now: the later one's says it)
        const latest = seqs.last.get(key) === mySeq;
        if (thread !== null && latest) {
          const now = inner.data.thread(station, thread);
          if (isObject(now)) inner.stations.putThread(station, { ...now, xshare: get(answer, "xshare") ?? null });
        }
        // (its station answered: what it no longer shares it with, as it says, is owed nothing; an answer that says
        // nothing of it, or one to a sharing asked again since, leaves what is owed as it was)
        if (isObject(answer) && "xshare" in answer && latest) {
          const shared = new Set(arr(get(get(answer, "xshare"), "to")).map((w) => str(get(w, "workspace"))));
          owe(inner, station, key, arr(owedHeld(inner, station)[key]).filter((w: string) => shared.has(w)));
        }
        const stationName = inner.views.stationName(station);
        const releases = tell.map((t) => inner.stations.holdWorkspace(t.workspace));
        return yield* Effect.gen(function* () {
          for (const target of tell) {
            const body = { workspace: addr.workspace, name: here?.name ?? addr.workspace, station: addr.station, stationName };
            const rank = (s: { id: string }) => (`${target.workspace}/${s.id}` === a.prefer ? 0 : inner.stations.reachable(`${target.workspace}/${s.id}`) ? 1 : 2);
            const order = [...target.stations].sort((x, y) => rank(x) - rank(y));
            let told = false;
            for (const s of order) {
              const r = yield* Effect.result(inner.stations.requests.call(new StationAddr(target.workspace, s.id), "PUT", "/xshare/hosts", body, { ctx }));
              if (r._tag === "Success") {
                told = true;
                break;
              }
              if (!unreached(r.failure)) return yield* Effect.fail(r.failure);
            }
            if (!told) return yield* Effect.fail(new CoreError("unreached", t("core-misc.xshare.noStation", { name: target.name })));
            owe(inner, station, key, arr(owedHeld(inner, station)[key]).filter((w: string) => w !== target.workspace));
          }
          return answer;
        }).pipe(Effect.ensuring(Effect.sync(() => { for (const release of releases) release(); })));
      }),
    );
    // (only its own asking let go: one asked after it, still on its way, stays shown)
    if (mySeq === -1) {
      if (askedBefore !== undefined) askedOf(inner, station).set(key, askedBefore);
      else askedOf(inner, station).delete(key);
    } else if (seqs.last.get(key) === mySeq) askedOf(inner, station).delete(key);
    if (done._tag === "Failure") return yield* Effect.fail(done.failure);
    return done.success;
  });
}

/// A chat's row in its station's list (by its id, else its agent's session): what says whom it is shared with, who
/// started it.
function rowOf(inner: Inner, station: string, id: string): J {
  return inner.data.chatFindByIds([[station, id]], { archivedRecords: true, includeAgent: true }).get(`${station}\u0001${id}`)?.row;
}

/// What a row says of a chat's sharing (`xshare` from stations that know it): the workspaces' ids, whether to write.
function rowShare(row: J): { to: string[]; write: boolean } {
  const x = get(row, "xshare");
  return { to: arr(get(x, "to")).filter((w): w is string => typeof w === "string"), write: get(x, "write") === true };
}

/// The chats of other workspaces a text written on `station` refers to (its links when `serialized`, else legacy marks)
/// that are not shared with its workspace yet: what sending it would share (`chat.xshareAdd`), with whether the viewer may.
export function outsideRefs(inner: Inner, station: string, text: string, serialized = false): J[] {
  const here = ofAddress(station);
  const all = places(inner);
  const out: J[] = [];
  const parsed: { l: string; station: string; id: string }[] = [];
  const seen = new Set<string>();
  const addTarget = (l: string, st: string, id: string) => {
    if (ofAddress(st) === here) return;
    const key = `${st}\u0001${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    parsed.push({ l, station: st, id });
  };
  const origin = inner.host.cloudOrigin();
  if (serialized) {
    for (const { link, chat } of mentionLinksIn(text, origin)) addTarget(link, chat.station, chat.id);
  } else {
    for (const l of refs.marked(inner.data, station, text, origin)) {
      const chat = chatLinkId(l, origin) ?? refs.linkedChat(l);
      if (chat === null) continue;
      addTarget(l, chat.station, chat.id);
    }
  }
  if (parsed.length === 0) return out;
  const rows = inner.data.chatFindByIds(
    parsed.map((p) => [p.station, p.id] as const),
    { archivedRecords: true, includeAgent: true },
  );
  for (const chat of parsed) {
    const row = rows.get(`${chat.station}\u0001${chat.id}`)?.row;
    // (shared with it already, but its trust of the chat's station not told yet: to be shared again, which tells it)
    if (rowShare(row).to.includes(here) && !owes(inner, chat.station, askedKey(chat.station, str(get(row, "session")) ?? chat.id), here)) continue;
    const place = all.find((p) => p.id === ofAddress(chat.station));
    const me = place ? str(get(inner.views.me(place.id), "email")) : null;
    const starter = me !== null && str(get(get(row, "creator"), "id")) === me;
    out.push({
      station: chat.station,
      id: chat.id,
      title: str(get(row, "title")) ?? chat.l,
      workspace: ofAddress(chat.station),
      workspaceName: place?.name ?? ofAddress(chat.station),
      ...markOf(place, "workspace"),
      may: place === undefined ? false : row === undefined || starter || place.role === "owner" || place.role === "admin",
    });
  }
  return out;
}

/// `chat.xshare`: shared with the workspaces ticked, and whether their agents may send. `chat.xshareAdd`: shared with one
/// workspace more, as it was otherwise (a chat of another workspace referred to in a message, `outsideRefs`).
/// `chat.outsideRefs`: what sending a text would share. `chat.outsideShare`: those of them the viewer may share, shared
/// with the workspace it is written in (its station trusted first), all at once; one failing fails it.
export function install(inner: Inner): void {
  handlers.chatXshare = (_inner, call, _progress, _at, ctx) => {
    const c = call as Of<"chatXshare">;
    return Effect.gen(function* () {
      const addr = yield* Effect.try({ try: () => StationAddr.parse(c.station), catch: (e) => e as CoreError });
      if (c.workspace !== null && c.workspace !== addr.workspace) return yield* Effect.fail(CoreError.invalid(t("core-misc.xshare.workspace")));
      return yield* share(inner, { station: c.station, session: c.session, thread: c.thread, to: c.to, write: c.write, ...(c.idleMs !== undefined ? { idleMs: c.idleMs } : {}), before: null, prefer: null }, ctx);
    });
  };
  handlers.chatXshareAdd = (_inner, call, _progress, _at, ctx) => {
    const c = call as Of<"chatXshareAdd">;
    const row = rowOf(inner, c.station, c.id);
    // Not read yet: whom it is shared with is not known, and must not be lost.
    if (row === undefined) return Effect.fail(new CoreError("not_ready", t("core-misc.xshare.notRead", { name: inner.views.stationName(c.station) })));
    const was = rowShare(row);
    const session = str(get(row, "session")) ?? c.id;
    // (its own workspace is none to share it with; one shared with already but not told yet to trust its station is
    // told again)
    if ((was.to.includes(c.workspace) && !owes(inner, c.station, askedKey(c.station, session), c.workspace)) || c.workspace === ofAddress(c.station)) return Effect.succeed(null);
    const thread = typeof get(row, "thread") === "number" ? (get(row, "thread") as number) : null;
    // Both a direct call and outsideShare reach this point with the source row resolved.
    const refusal = movingRefusal(inner, "chat.xshareAdd", { station: c.station, session, thread });
    if (refusal !== null) return Effect.fail(refusal);
    const names = places(inner);
    const before = { to: was.to.map((w) => ({ workspace: w, name: names.find((p) => p.id === w)?.name ?? w })), write: was.write };
    return share(inner, { station: c.station, session, thread, to: [...was.to, c.workspace], write: was.write, before, prefer: c.prefer, add: c.workspace }, ctx);
  };
  handlers.chatOutsideRefs = (_inner, call) => {
    const c = call as Of<"chatOutsideRefs">;
    return Effect.sync(() => ({ chats: outsideRefs(inner, c.station, c.text, c.serialized === true) }));
  };
  handlers.chatOutsideShare = (_inner, call, progress, at, ctx) => {
    const c = call as Of<"chatOutsideShare">;
    if (c.draftKey && (c.draftId != null || c.contentRev != null)) {
      try {
        inner.composers.checkRevision(c.draftKey, c.draftId ?? null, c.contentRev ?? null);
      } catch (e) {
        return Effect.fail(e as CoreError);
      }
    }
    const may = outsideRefs(inner, c.station, c.text, c.serialized === true).filter((o) => o.may === true);
    const add = handlers.chatXshareAdd!;
    return Effect.forEach(
      may,
      (o) => add(inner, { kind: "chatXshareAdd", station: o.station, id: o.id, workspace: ofAddress(c.station), prefer: c.station }, progress, at, ctx),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.as({ shared: may.length }));
  };
}
