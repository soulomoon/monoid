// Refuse user writes from move acceptance until the station confirms the outcome. Drafts, read marks and
// the outbox keep working. Both cores use write-classes.json. See cc_moving_gate.pion for the Pion implementation.
import { Effect } from "effect";
import CLASSES from "../write-classes.json" with { type: "json" };
import type { AccountDb } from "../db/account.ts";
import type { ClientId, Topic } from "../protocol.ts";
import type { Inner } from "../core.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { remoteOwner } from "../jobs.ts";
import { ofAddress } from "../workspace.ts";
import { arr, get, isObject } from "../util.ts";

/// Every write a UI can name, as `write-classes.json` classes them.
const WRITES: ReadonlySet<string> = new Set([
  ...CLASSES.put, ...CLASSES.overlay, ...CLASSES.carried, ...CLASSES.outbox, ...Object.values(CLASSES.server).flat(),
]);

/// The sessions of the chat call `name`'s `params` name on their `station` (none where they name no chat).
function sessionsNamed(inner: Inner, name: string, params: Record<string, unknown>, station: string): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v !== "" && !out.includes(v)) out.push(v);
  };
  if (name === "pick.save" || name === "pick.repick" || name === "pick.borrow") {
    if (typeof params.of === "string" && params.of.startsWith("session:")) add(params.of.slice(8));
    return out;
  }
  if (typeof params.thread === "number") {
    const row = inner.data.chatOfThread(station, params.thread);
    add(get(row, "session") ?? get(row, "id"));
    if (out.length === 0) for (const key of inner.data.threadSessions(station, params.thread)) add(key);
  }
  if (name === "copies.handoff") return out;
  add(params.session);
  add(params.chat);
  if (name.startsWith("session.") || name === "widget.setState") add(params.key);
  if (name === "move.start" && params.module === "chats") add(params.item);
  return out;
}

/// A task can run on a station where no chat is moving. Resolve its owner before checking that station's moves.
function jobOwner(inner: Inner, runner: string, id: unknown): { station: string; keys: string[] } | null {
  if (typeof id !== "string" || !id) return null;
  const job = inner.data.of(runner)?.jobForMove(runner, id);
  const session = typeof job?.session === "string" ? job.session : "";
  const remote = remoteOwner(session);
  const from = get(job?.chat, "station");
  const station = typeof from === "string" && from ? (from.includes("/") ? from : ofAddress(runner) + "/" + from) : remote?.station ?? runner;
  const chat = get(job?.chat, "id");
  const keys = [remote?.session ?? session, chat].filter((k): k is string => typeof k === "string" && k !== "");
  return keys.length ? { station, keys } : null;
}

/// Why call `name` with `params` (aimed where its chat is now) is refused, its chat going to another station now; null
/// where it goes on.
export function movingRefusal(inner: Inner, name: string, params: unknown): CoreError | null {
  if (!WRITES.has(name) || !isObject(params) || typeof params.station !== "string" || params.station === "") return null;
  const views = inner.views;
  if (views === undefined) return null;
  const job = name === "job.stop" ? jobOwner(inner, params.station, params.id) : null;
  if (name === "job.stop" && !job) return null;
  // A handoff names its source by id and thread. Its station is the destination and its key deduplicates the request.
  const station = name === "copies.handoff" ? `${ofAddress(params.station)}/${params.origin}` : job?.station ?? params.station;
  // (a station moving none of its chats, and none asked here: nothing read of which chat it names)
  if (!views.anyMoving(station)) return null;
  const keys = job?.keys ?? sessionsNamed(inner, name, params, station);
  if (keys.length === 0) return null;
  const moving = views.movingNowOf(station, keys);
  if (moving === null) return null;
  return new CoreError("chat_moving", t("core-logic.looks.moving.refused", { station: String(get(moving, "to") ?? "") }));
}

/// A station can accept a move by any session of the chat. Look up its thread once and index all known members.
function moveMembers(inner: Inner, station: string, item: string): { thread: number | null; members: string[] } {
  const thread = inner.views.boundThread(station, item) ?? inner.data.of(station)?.listedThreadForSession(station, item) ?? null;
  if (thread === null) return { thread, members: [item] };
  const row = inner.data.chatOfThread(station, thread);
  const members = new Set([item, ...inner.data.threadSessions(station, thread)]);
  const primary = get(row, "session") ?? get(row, "id");
  if (typeof primary === "string" && primary !== "") members.add(primary);
  for (const agent of arr(get(row, "agents")) ?? []) {
    const key = get(agent, "key");
    if (typeof key === "string" && key !== "") members.add(key);
  }
  return { thread, members: [...members] };
}

type MoveRequest = { db: AccountDb; station: string; item: string; to: string; thread: number | null; failedBefore: number };

/// The latest failure `station`'s overview says of the chat `params` (`move.start`'s, aimed) name, by the station's
/// clock (0 none): what a failure of the move asked now must come after (`local.ts` `askMove`).
export function beforeMove(inner: Inner, params: unknown): MoveRequest | null {
  if (!isObject(params) || params.module !== "chats" || params.all === true || typeof params.station !== "string" || typeof params.item !== "string") return null;
  if (!params.item || typeof params.to !== "string" || !params.to) return null;
  const db = inner.data.of(params.station);
  if (db === undefined) return null;
  const { thread, members } = moveMembers(inner, params.station, params.item);
  let at = 0;
  for (const f of arr(get(get(inner.data.overviewPart(params.station), "move"), "failed")) ?? []) {
    const when = get(f, "at");
    if (typeof when === "number" && when > at && (arr(get(f, "sessions")) ?? []).some((k) => typeof k === "string" && members.includes(k))) at = when;
  }
  return { db, station: params.station, item: params.item, to: params.to, thread, failedBefore: at };
}

/// Which pages can show the move. A page may still name the station where it opened, before an earlier move.
/// Lists are scoped to the workspace. Only the pending topics subscribed by this client reach this check.
function showsMove(inner: Inner, topic: Topic, station: string, thread: number | null, members: string[]): boolean {
  switch (topic.topic) {
    case "chats":
    case "chatSearch":
    case "search":
    case "shareIn":
      return topic.scope === ofAddress(station) && (!topic.station || topic.station === station);
    case "chat":
    case "chatRow":
    case "chatPeek":
      break;
    default:
      return false;
  }
  const from = topic.station;
  if (typeof from !== "string" || ofAddress(from) !== ofAddress(station)) return false;
  if (typeof topic.thread === "number") {
    if (from === station) return topic.thread === thread;
    const now = inner.data.chatNow(from, { thread: topic.thread });
    return now?.station === station && (members.includes(now.session) || (thread !== null && now.thread === thread));
  }
  if (typeof topic.session !== "string") return false;
  if (from === station && thread !== null && inner.views.local.pendingThread(from, topic.session) === thread) return true;
  return members.includes(topic.session) && (from === station || inner.data.chatNow(from, { session: topic.session })?.station === station);
}

/// Hand the page from its pending request to the station's move before the successful reply clears that request.
/// The station can already have listed the move, failed it, or completed the handover while the reply was in flight.
export function moveTaken(inner: Inner, client: ClientId, before: MoveRequest): void {
  const { station, item, to } = before;
  if (inner.data.of(station) !== before.db) return;
  const local = inner.views?.local;
  if (local === undefined) return;
  const { thread, members } = moveMembers(inner, station, item);
  if (inner.data.chatNow(station, { session: item }) === null) {
    local.askMove(station, members, to, before.failedBefore);
    local.overviewHeard(station, get(inner.data.overviewPart(station), "move"));
    if (local.anyMoveAsked(station)) inner.runner.fork(Effect.ignore(confirmAsked(inner, station)));
  }
  inner.store.flushSubscribed(client, (topic) => showsMove(inner, topic, station, thread ?? before.thread, members));
}

/// Ask for one overview after acceptance or reconnect. Only an applied answer confirms the moves (sync.ts #read).
function confirmAsked(inner: Inner, station: string): Effect.Effect<void, CoreError> {
  return inner.views.local.anyMoveAsked(station) ? inner.stations.overviewNow(station) : Effect.void;
}

/// What settles the moves asked here: each station's overview as it is written (`local.ts` `overviewHeard`: listed or
/// failed since), its overview read as a move is taken and as its stream opens (`confirmAsked`), a chat heard gone
/// (moved.ts `heard`). Never a clock, never another poll.
export function install(inner: Inner): void {
  inner.data.overviewHeard.push((station, overview) => inner.views?.local.overviewHeard(station, get(overview, "move")));
  inner.stations.also.push({
    // A cold snapshot already reads the overview. A resumed stream may have nothing to replay.
    read: () => Effect.void,
    resumed: (address) => Effect.suspend(() => inner.views.local.checkingMoves(address) ? inner.stations.overviewNow(address) : confirmAsked(inner, address)),
    event: () => {},
  });
}
