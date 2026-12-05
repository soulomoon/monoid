// session_send (the Rust station's hub/messages.rs): one session's agent writes to another's, on this station or on another
// station of the workspace (through the station transport, as station_task goes). The message is posted in the other
// chat for people to see, headed with a link back to the sender's chat, and handed to the sessions there like any
// message; they answer the same way. Nothing limits how long two agents talk: that is theirs to judge.
import { threadAddress } from "../agents/instructions.ts";
import { tr, stationLang } from "../ops/i18n.ts";
import { given, titleOf } from "../read/views.ts";
import { type Attachment, STILLFAIL_SURFACE, type SessionRow, type SessionThread, type ThreadRow } from "../store/store.ts";
import { type Args, jsString, slackWithFiles } from "./args.ts";
import { attach } from "./conversations.ts";
import type { Hub } from "./hub.ts";
import { Refused } from "../jobs/remote.ts";
import { assertDeliveryTargetAllowed, deliveryOf, fromBefore, linkedStation, named, isSharedWith, resolveDeliveryTarget, resolveHandoverDelivery, scopeOf, sessionThreadOf, sessionWorkspace, shareThreadOf, validateWirePeerRequest } from "./others.ts";
import { claim, sendable, sendAlong } from "./peer-files.ts";
import { dir as thumbsDir, keep } from "../drive/thumbs.ts";

export { linkedStation };

type Json = any;

/// The method another station's message comes as (Remote hands it to `fromPeer`).
export const METHOD = "session.message";

/// A `session.message` delivery request sent to another station:
/// `toWorkspace` is required so neither direct nor handover paths can drop the addressed workspace.
export type PeerMessageRequest = {
  method: typeof METHOD;
  session: string;
  to: string;
  toWorkspace: string;
  text: string;
  from: { title: string; link: string | null };
  files?: { id: string; name: string }[];
  opened?: boolean;
};

/// At most this much text in one message (a peer request is bounded at 1 MiB).
const MAX_TEXT = 200_000;

const chars = (s: string) => Array.from(s).length;

/// A chat by its title, linked when it has a link, as written on `surface`: Slack's mrkdwn in a Slack thread, Markdown
/// everywhere else (still.fail chats, and Feishu, Comma and group threads, which read it as still.fail does), where
/// Slack's `<link|title>` shows as the text it is (FB-47).
export function chatNamed(surface: string, title: string, link: string | null): string {
  if (link === null) return title;
  if (surface.startsWith("slack:")) return `<${link}|${title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("|", "/")}>`;
  return `[${title.replace(/[[\]]/g, "")}](${link})`;
}

/// Who a message comes from, as its header shows it: the sender's chat by its title, linked when it has a link. The
/// first message of a chat an agent opened (chat_create) says it opened it, and how (`led`: it leads it; false: opened
/// for its person; null: from before that was said).
export function header(surface: string, title: string, link: string | null, opened = false, led: boolean | null = null): string {
  const key = !opened ? "station.session.from" : led === true ? "station.session.ledBy" : led === false ? "station.session.openedForYou" : "station.session.openedBy";
  return tr(stationLang(), key, { from: chatNamed(surface, title, link) });
}

/// The name of a session once its preferred conversation is known.
function senderTitle(hub: Hub, row: SessionRow, thread: ThreadRow | null): string {
  // As the chat list calls it (read/views.ts titleOf): a session's own title only where its chat was never named.
  const named = thread === null ? null : given(thread);
  const own = row.title?.trim() || null;
  const first = thread === null || named !== null || own !== null || thread.surface === STILLFAIL_SURFACE ? null : hub.store.firstText(thread.id);
  return named ?? own ?? (thread !== null ? titleOf(thread, first, null) : row.key);
}

/// A sender's title when its preferred conversation is ready; undefined asks the caller to prepare its old order.
/// Read within the caller's snapshot when it also uses readiness to decide whether to wait.
export function senderTitleIfReady(hub: Hub, key: string): string | null | undefined {
  const row = hub.store.getSession(key);
  if (!row) return null;
  let thread = null;
  try {
    const home = hub.store.sessionHomeThread(key);
    const selected = home ?? hub.store.latestThreadIfReady(key);
    if (selected === undefined) return undefined;
    thread = selected?.thread ?? null;
  } catch {}
  return senderTitle(hub, row, thread);
}

/// The sender's chat as a message from it is headed: its title, and its link once the station is in a workspace.
export function sender(hub: Hub, key: string): [string, string | null] {
  const row = hub.store.getSession(key);
  if (!row) throw new Error("unknown session");
  let thread = null;
  try {
    thread = sessionThreadOf(hub, key).thread;
  } catch {}
  return [senderTitle(hub, row, thread), hub.link(key) ?? null];
}

/// A chat as a letter to it is kept (keptOut): as its session's messages are headed (sender), or by `named` when that
/// session is gone.
export function chatOf(hub: Hub, key: string, named: string): [string, string | null] {
  try {
    return sender(hub, key);
  } catch {
    return [named, null];
  }
}

/// session_send from session `key`: to a chat of its workspace (or one shared with it to write in), on this station or
/// another of that workspace.
export async function sessionSend(hub: Hub, key: string, args: Args): Promise<string> {
  const to = (args.to === undefined ? "" : jsString(args.to)).trim();
  const text = (args.text === undefined ? "" : jsString(args.text)).trim();
  if (to === "") throw new Error("to is required: the other chat's link, its session key or a thread address; chat_list lists this station's");
  if (text === "") throw new Error("text is empty");
  if (chars(text) > MAX_TEXT) throw new Error(`text is too long (at most ${MAX_TEXT} characters): put the rest in a file and name its path`);
  const paths: string[] = Array.isArray(args.files) ? args.files.map(jsString) : [];
  const [title, link] = sender(hub, key);
  const here = link !== null ? linkedStation(link) : null;
  const remote = resolveDeliveryTarget(hub, key, to, here);
  if (remote !== null) {
    const call = deliveryOf(hub, key);
    if (!call) throw new Error("other stations cannot be reached from this one yet");
    const files = await sendable(hub, key, paths);
    const request: PeerMessageRequest = { method: METHOD, session: key, to: remote.session, toWorkspace: remote.toWorkspace, text, from: { title: headedAs(hub, key, title, remote.toWorkspace), link } };
    let answer: Json;
    try {
      // The files first, the message naming them after (peer-files.ts).
      if (files.length > 0) request.files = await sendAlong(call, remote, key, files);
      answer = await call(remote.station, request);
    } catch (error) {
      // What a station from before session.message answers it with (it took it for a task).
      const old = (error as Error).message;
      if (error instanceof Refused && fromBefore(old)) {
        throw new Error(`not sent to ${to}: that station is not updated yet and takes no ${files.length > 0 ? "files" : "messages"}`);
      }
      if (error instanceof Refused) throw new Error(`not sent to ${to}: ${old}`);
      throw new Error(`not sent to ${to}: ${old}. If it timed out, it may have arrived: ask before sending it again`);
    }
    const place = typeof answer?.thread === "string" ? answer.thread : "its chat";
    // Named as that station says (one from before says only where).
    const named_ = typeof answer?.title === "string" && answer.title.trim() !== "" ? answer.title : remote.session;
    keptOut(hub, key, named_, typeof answer?.link === "string" && answer.link !== "" ? answer.link : to, text);
    return `Sent to ${remote.session} on station ${remote.station} (${place}). Its agent answers with session_send to your chat.`;
  }
  const scope = scopeOf(hub, key);
  const what = named(hub, to, scope, true);
  let thread: SessionThread;
  let targets: string[];
  if (what.type === "session") {
    if (what.key === key) throw new Error("that is this session: use chat_post for your own conversations");
    // Said in its chat: every agent there hears it, as they would a person. A session of another workspace is written
    // to in the one chat its share gives (shareThreadOf), which `named` checked is shared to write in.
    const shared = scope !== null && !hub.inWorkspace(what.key, scope) ? shareThreadOf(hub, what.key) : undefined;
    if (shared === null) throw new Error(`${to} is a chat of another workspace: that chat is not shared with your workspace`);
    thread = shared !== undefined ? { thread: shared, connect: hub.store.threadSessions(shared.id)[0]?.connect ?? "" } : sessionThreadOf(hub, what.key);
    targets = hub.store.threadSessions(thread.thread.id).map((m) => m.session);
    if (targets.includes(key)) throw new Error(`${threadAddress(thread.thread.channel, thread.thread.threadTs)} is one of your conversations: use chat_post there`);
  } else {
    const members = hub.store.threadSessions(what.thread.id);
    if (members.some((m) => m.session === key)) throw new Error(`${to} is one of your conversations: use chat_post there`);
    const connect = members[0]?.connect;
    if (connect === undefined) throw new Error(`no agent takes part in ${to}`);
    thread = { thread: what.thread, connect };
    targets = members.map((m) => m.session);
  }
  if (hub.store.manuallyArchived(thread.thread.id)) throw new Error(`not sent to ${to}: that chat was archived by hand: it takes no messages until someone restores it`);
  // Kept in the uploads of the session the chat's files are read from (its first agent's).
  const files = paths.length > 0 ? await attach(hub, key, paths, targets[0] ?? key) : [];
  // (headed as every agent hearing it may see: one of another workspace among them heads it for that one)
  const heard = [...new Set(targets.map((t) => sessionWorkspace(hub, t)))];
  const foreign = heard.find((w) => w !== scope) ?? scope;
  const place = await postFrom(hub, thread, key, heard.every((w) => w === scope || w === foreign) ? headedAs(hub, key, title, foreign) : key, link, text, targets, files);
  // A chat of another workspace is kept and said as the one chat its share gives (sharedTitle), and its agents by how
  // many: an agent's key may name where it began, a chat not shared with this one.
  const guest = what.type === "session" && scope !== null && !hub.inWorkspace(what.key, scope);
  const [theirTitle, theirLink] = guest ? [sharedTitle(hub, what.key, thread.thread), hub.link(what.key) ?? null] : chatOf(hub, thread.thread.home ?? targets[0]!, to);
  keptOut(hub, key, theirTitle, theirLink, text);
  return `Sent to ${place} (agents there: ${guest ? targets.length : targets.join(", ")}). They answer with session_send to your chat.`;
}

/// Runtime-validated wire `session.message` request.
type DecodedPeerMessage = {
  text: string;
  target: string;
  from: string;
  toWorkspace: string | null;
  as: string | null;
  fromTitle: string;
  fromLink: string | null;
  files: unknown;
  opened: boolean;
};

function decodeWireMessageRequest(raw: unknown): DecodedPeerMessage {
  const request = validateWirePeerRequest(raw);
  const text = typeof request.text === "string" ? request.text.trim() : "";
  const target = typeof request.to === "string" ? request.to : "";
  const from = typeof request.session === "string" ? request.session : "";
  if (text === "" || target === "" || from === "" || chars(text) > MAX_TEXT) {
    throw new Error(`a message needs to, session and text (at most ${MAX_TEXT} characters)`);
  }
  const toWorkspace = typeof request.toWorkspace === "string" && request.toWorkspace !== "" ? request.toWorkspace : null;
  const callerAs = typeof request.as === "string" && request.as !== "" ? request.as : null;
  const fromObj = request.from !== null && typeof request.from === "object" && !Array.isArray(request.from)
    ? (request.from as Record<string, unknown>)
    : null;
  const fromTitle = typeof fromObj?.title === "string" && fromObj.title.trim() !== "" ? fromObj.title : from;
  const fromLink = typeof fromObj?.link === "string" && fromObj.link !== "" ? fromObj.link : null;
  return {
    text,
    target,
    from,
    toWorkspace,
    as: callerAs,
    fromTitle,
    fromLink,
    files: request.files,
    opened: request.opened === true,
  };
}

/// A message another station's session sent here (session_send there), from station `peer`. `ws`: the workspace it was
/// sent in, whose chats (and those shared with it to write in) it reaches (null: any, as xshare/index.ts checked).
/// `targetWs`: when given (or present as `request.toWorkspace`), the destination session must actually belong to it.
export async function fromPeer(hub: Hub, peer: string, rawRequest: unknown, ws: string | null = null, targetWs: string | null = null, outside = false): Promise<Json> {
  const decoded = decodeWireMessageRequest(rawRequest);
  const { text, target, from, toWorkspace: reqTargetWs, as: callerAs } = decoded;
  if (reqTargetWs !== null && targetWs !== null && reqTargetWs !== targetWs) {
    throw new Error(`no session ${target} on this station (it may have been deleted)`);
  }
  const wantWs = reqTargetWs ?? targetWs;
  // Same-workspace deliveries to a handed-over chat forward to the new owner; cross-workspace writes are never
  // forwarded across a handover (resolveHandoverDelivery refuses authorized guests with a moved hint).
  const handed = hub.store.handedTo(target);
  if (handed !== null) {
    const forwardWs = resolveHandoverDelivery(hub, peer, target, handed, ws, wantWs, callerAs, outside);
    const forwarded: PeerMessageRequest & { workspace?: string } = {
      method: METHOD,
      session: from,
      to: target,
      toWorkspace: forwardWs,
      text,
      from: { title: decoded.fromTitle, link: decoded.fromLink },
      ...(Array.isArray(decoded.files) ? { files: decoded.files as { id: string; name: string }[] } : {}),
      ...(decoded.opened ? { opened: true } : {}),
      ...(ws !== null ? { workspace: ws } : {}),
    };
    return await hub.sendDelivery(handed.station, forwarded);
  }
  const destWs = assertDeliveryTargetAllowed(hub, target, ws, wantWs, callerAs);
  // One of another workspace writing by a share writes in the chat the share gives (shareThreadOf), not wherever the
  // session last was; an answer by a reply grant (xshare/index.ts canAnswer) goes to the session's chat as ever.
  const guestWs = callerAs !== null && callerAs !== destWs ? callerAs : ws !== null && ws !== destWs ? ws : null;
  const shared = guestWs !== null && isSharedWith(hub, target, guestWs, true) ? shareThreadOf(hub, target) : null;
  const thread = shared !== null ? { thread: shared, connect: hub.store.threadSessions(shared.id)[0]?.connect ?? "" } : sessionThreadOf(hub, target);
  if (hub.store.manuallyArchived(thread.thread.id)) throw new Error(`that chat was archived by hand: it takes no messages until someone restores it`);
  const targets = hub.store.threadSessions(thread.thread.id).map((m) => m.session);
  // Files sent ahead of it (session.put), into the uploads of the session the chat's files are read from,
  // bound to the addressed destination session and workspace.
  const files = await claim(hub, peer, from, targets[0] ?? target, decoded.files, target, destWs);
  const title = decoded.fromTitle;
  const link = decoded.fromLink;
  // The first message of a chat that session opened here (chat_create there): headed as its opening.
  const opener = hub.store.openerOf(target);
  const opened = decoded.opened && opener !== null && opener.parentStation === peer && opener.parent === from;
  // Not a session of this station: by its station and key, so it is never taken for one.
  const place = await postFrom(hub, thread, `${peer}/${from}`, title, link, text, targets, files, opened);
  // How the sender's chat keeps it: this chat by its title and link. One of another workspace is told only of the
  // chat its share gives (its title as that chat says it), and where a reply grant let it answer, not where the
  // session is now (its title and address are this workspace's own).
  if (guestWs !== null || callerAs !== null || outside) {
    if (shared === null) return { thread: "its chat", title: target, link: hub.link(target) ?? null };
    return { thread: place, title: sharedTitle(hub, target, shared), link: hub.link(target) ?? null };
  }
  const [here, at] = chatOf(hub, thread.thread.home ?? target, target);
  return { thread: place, title: here, link: at };
}

/// How a message of session `key` is headed in a chat of workspace `toWs`: its title (`title`) in its own workspace; in
/// another, the title of its chat shared with that workspace (sharedTitle), else its key alone, since its title may
/// come from a chat that workspace is not given.
function headedAs(hub: Hub, key: string, title: string, toWs: string | null): string {
  const own = scopeOf(hub, key);
  if (toWs === null || own === null || toWs === own) return title;
  return isSharedWith(hub, key, toWs) ? sharedTitle(hub, key) : key;
}

/// A chat as another workspace a share gives it to sees it named: the title of that one chat (`thread`, the chat the
/// share was checked by; else shareThreadOf), never of wherever its session is now, nor of a chat shared since. Its key
/// where no chat goes by it.
export function sharedTitle(hub: Hub, key: string, thread?: number | ThreadRow | null): string {
  const row = hub.store.getSession(key);
  const chat = thread === undefined ? shareThreadOf(hub, key) : typeof thread === "number" ? hub.store.getThread(thread) : thread;
  return row === null || chat === null ? key : senderTitle(hub, row, chat);
}

/// Records `text` from `author` in `thread`, headed with where it comes from, with `given` files, and hands it to
/// `targets`. A letter (rows.ts Letter) is kept apart from what is said there and posted nowhere, not even in a Slack
/// thread: only the first message of a chat an agent opened (`opened`) is said in it. Its address.
export async function postFrom(hub: Hub, thread: SessionThread, author: string, title: string, link: string | null, text: string, targets: string[], given: Attachment[] = [], opened = false): Promise<string> {
  const identity = hub.actors.get(author)?.messageIdentity() ?? undefined;
  const row = thread.thread;
  const led = opened && targets[0] !== undefined ? (hub.store.openerOf(targets[0])?.led ?? null) : null;
  let said = `${header(row.surface, title, link, opened, led)}\n\n${text}`;
  const files = await keep(given, thumbsDir(hub.config().dataDir));
  const here = { channel: row.channel, threadTs: row.threadTs };
  let ts: string;
  if (!opened) {
    ts = hub.nextTs();
  } else {
    const chat = hub.chat(thread.connect);
    try {
      ts = await chat.post(here, said, files);
    } catch (error) {
      // A Slack app that cannot upload: a link to the files in still.fail instead (as chat_post does).
      const page = targets.length > 0 ? hub.link(targets[0]!) : undefined;
      if (files.length === 0 || page === undefined || !String((error as Error).message).includes("missing_scope")) throw error;
      const [sent, kept] = slackWithFiles(said, files, page);
      ts = await chat.post(here, sent, []);
      said = kept;
    }
  }
  const hearing = targets.filter((t) => t !== author);
  if (opened) {
    const [n] = hub.store.insertMessage({ thread: row.id, ts, authorKind: "agent", author, text: said, attachments: files, agentIdentity: identity });
    hub.deliver(row.id, n, hearing, said);
  } else {
    // (in the chat's own log of letters, not among what is said in it: store/schema.ts LETTERS)
    const n = hub.store.insertLetter({ thread: row.id, ts, authorKind: "agent", author, text: said, attachments: files, letter: { way: "in", title, link } });
    hub.deliverLetter(row.id, n, hearing);
  }
  return threadAddress(row.channel, row.threadTs);
}

/// What session `key` wrote another chat (named `title`, at `link`), kept in its own chat as a letter going out
/// (rows.ts Letter): apart from what is said there, delivered to no one. A session without a chat keeps none.
export function keptOut(hub: Hub, key: string, title: string, link: string | null, text: string): void {
  let own: SessionThread;
  try {
    own = sessionThreadOf(hub, key);
  } catch {
    return;
  }
  const row = own.thread;
  const said = `${tr(stationLang(), "station.session.to", { to: chatNamed(row.surface, title, link) })}\n\n${text}`;
  hub.store.insertLetter({ thread: row.id, ts: hub.nextTs(), authorKind: "agent", author: key, text: said, letter: { way: "out", title, link } });
}
