// What agents do in their own conversations (the Rust station's hub.rs: chat_post, chat_state, chat_history, slack_api and
// what they rest on): post (with files and a card, ending the turn or not), record how the turn ends, read a thread,
// and call Slack as their bot. What a tool says of the turn reaches its session's actor, in turn with the rest.
import { constants } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { PlaceRefused } from "../ops/places.ts";
import { wall } from "../ops/fibers.ts";
import { formatHistory, parseThreadAddress, threadAddress } from "../agents/instructions.ts";
import { log } from "../ops/log.ts";
import { restingAt } from "../ops/notice-code.ts";
import { isSlackWrite } from "../tools/mcp.ts";
import { LegacyEditsUnavailable, makeStore as makeReadStore, statePendingCard as readStatePendingCard, stateQuestion as readStateQuestion } from "../read/store.ts";
import { CARD_POSTS_PENDING } from "../store/card-post-index.ts";
import { type Attachment, type MessageRow, STILLFAIL_SURFACE, type SessionThread, type ThreadRow } from "../store/store.ts";
import type { Actor, DeclaredState } from "./actor.ts";
import {
  type Args,
  MAX_WAIT_SECONDS,
  MIN_WAIT_SECONDS,
  WATCH_WAIT_SECONDS,
  aboutTs,
  cardArg,
  cardSaid,
  declaredStr,
  firstLine,
  isSlackMethod,
  jsNumber,
  jsString,
  needArg,
  placeFigures,
  saidAs,
  slackWithFiles,
  stateArg,
} from "./args.ts";
import { type ChatSurface, callApi } from "./chat.ts";
import { threadsToldOf } from "./afresh.ts";
import type { Hub } from "./hub.ts";
import { shownFactsSoon } from "./image-size.ts";
import { readAt } from "../drive/fs.ts";
import { INLINE_PREVIEW_BYTES, previewFile, previewText } from "../store/rows.ts";
import { dir as thumbsDir, keep } from "../drive/thumbs.ts";
import { keepPosters } from "../drive/posters.ts";
import { INTERNAL_CONNECT } from "./internal.ts";
import { resolveSessionUploadsDir, sessionUploadsDir } from "./uploads-dir.ts";
import { namedLocalPaths, prepare } from "./local-links.ts";
import { suggestArchive } from "./review.ts";
import { cleanTitle, nameChat } from "./titles.ts";
import { copyAttachment } from "./attachment-copy.ts";
import { chatOf, header, keptOut, sender } from "./messages.ts";

type Json = any;

/// What a tool says of the running turn, given to the session's actor (when it has one), recorded in turn order.
const actorOf = (hub: Hub, key: string) => hub.actors.get(key);

/// A need must still point at an actionable question. A person's later message can be a clarification, but it has
/// already closed that card (or cleared the old plain-text need); it cannot be silently reinstated as if still visible.
function checkQuestion(hub: Hub, key: string, m: MessageRow): void {
  if (m.authorKind !== "agent" || m.author !== key || m.text.trim() === "") {
    throw new Error("need_human about must point to your visible question, not a person's message or another agent's post");
  }
  const entry = hub.store.entriesBetween(m.thread, m.n, m.n)[0];
  if (entry?.proposal !== undefined) {
    throw new Error("a project proposal is not a blocking question; do not end with need_human about it");
  }
  const carded = entry && (entry.card != null || entry.options != null);
  if (carded ? hub.store.pendingCard(m.thread)?.[0].n !== m.n : hub.store.askingMessage(m.thread, m.n, [0, 0]) === null) {
    throw new Error("that question is no longer pending. Read what the person said; if a decision is still needed, ask again with a new card");
  }
}

/// The message a state is about. A question must still be visible and actionable; other states only need its key.
function messageForAbout(hub: Hub, key: string, thread: number, ts: string, question: boolean): [number, number, string] | null {
  if (!question) {
    const n = hub.store.messageNumberAt(thread, ts);
    return n === null ? null : [thread, n, ts];
  }
  const message = hub.store.messageAt(thread, ts);
  if (message === null) return null;
  checkQuestion(hub, key, message);
  return [message.thread, message.n, message.ts];
}

function questionResult(found: ReturnType<typeof readStateQuestion>): [number, number, string] | null {
  if (found.kind === "missing") return null;
  if (found.kind === "proposal") throw new Error("a project proposal is not a blocking question; do not end with need_human about it");
  if (found.kind === "invalid") throw new Error("need_human about must point to your visible question, not a person's message or another agent's post");
  if (found.kind === "answered") throw new Error("that question is no longer pending. Read what the person said; if a decision is still needed, ask again with a new card");
  return found.about;
}

const needsQuestionPreparation = (error: unknown) => error instanceof LegacyEditsUnavailable ||
  (error instanceof Error && error.message.startsWith(CARD_POSTS_PENDING));

/// A reader's snapshot may have become stale before it answers. If so, confirm it with the bounded lookup in the
/// current snapshot; when an old lookup is not prepared yet, let the reader prepare it and try again.
async function stateRead<T>(hub: Hub, key: string, threadsOf: () => number[], read: (threads: number[]) => Promise<T>,
  confirm: (threads: number[]) => T, canConfirm: () => boolean = () => true): Promise<T> {
  const version = () => Number(hub.store.db.prepare("PRAGMA main.data_version").get()!.data_version);
  for (;;) {
    const before = version();
    const threads = threadsOf();
    const included = new Set(threads);
    let changed = false;
    const stop = hub.store.subscribe((change) => {
      if ((change.type === "thread" || change.type === "threadRemoved") && included.has(change.id)) changed = true;
      if (change.type === "sessionRemoved" && change.key === key) changed = true;
    });
    let found: T;
    try { found = await read(threads); }
    finally { stop(); }
    const current = threadsOf();
    const after = version();
    if (changed || before !== after || current.length !== threads.length || current.some((id, i) => id !== threads[i])) {
      if (!canConfirm()) continue;
      try { found = confirm(current); }
      catch (error) {
        if (needsQuestionPreparation(error)) continue;
        throw error;
      }
    }
    return found;
  }
}

class StateWriteBusy extends Error {}

/// Recheck and write in one SQLite transaction. Do not wait for another connection's writer on the station thread.
function stateWrite(hub: Hub, write: () => void): void {
  const db = hub.store.db;
  const timeout = Number(db.prepare("PRAGMA busy_timeout").get()!.timeout);
  db.exec("PRAGMA busy_timeout=0");
  let begun = false;
  try {
    try { db.exec("BEGIN IMMEDIATE"); begun = true; }
    catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code !== undefined && [5, 6].includes(code & 255)) throw new StateWriteBusy();
      throw error;
    }
  } finally {
    try { db.exec(`PRAGMA busy_timeout=${timeout}`); }
    catch (error) { if (begun) { try { db.exec("ROLLBACK"); } catch {} } throw error; }
  }
  try { write(); db.exec("COMMIT"); }
  catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

/// An answer can arrive after the reader returns, while the actor waits its turn. Confirm it inside the same bounded
/// transaction as the state write. An old lookup or a busy writer is waited for outside the actor's queue.
async function recordQuestionForTurn(hub: Hub, key: string, actor: Actor, turn: string, kind: DeclaredState,
  words: string | null, about: [number, number, string], watch: boolean, threadsOf: () => number[], ts: string,
  missing: string): Promise<boolean> {
  let delay = 10;
  for (;;) {
    try {
      return await actor.stateForTurn(turn, kind, words, about, watch, (save) => stateWrite(hub, () => {
        const current = questionResult(readStateQuestion(makeReadStore(hub.store.db, hub.config().dataDir), key, threadsOf(), ts));
        if (current === null) throw new Error(missing);
        save(current);
      }));
    } catch (error) {
      if (error instanceof StateWriteBusy) {
        await wall.sleep(delay);
        delay = Math.min(delay * 2, 250);
        continue;
      }
      if (needsQuestionPreparation(error)) { await questionForAbout(hub, key, threadsOf, ts); continue; }
      throw error;
    }
  }
}

async function questionForAbout(hub: Hub, key: string, threadsOf: () => number[], ts: string): Promise<[number, number, string] | null> {
  // An old native view can scan the chat after its index is removed. Do not use it on the station thread.
  const bounded = () => hub.store.db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='entries_edits') OR
    EXISTS (SELECT 1 FROM sqlite_master WHERE type='view' AND name='merged' AND instr(sql, 'legacy_edit_meta') > 0)`).get() !== undefined;
  const found = await stateRead(hub, key, threadsOf, (threads) => hub.stateQuestion!(key, threads, ts),
    (threads) => readStateQuestion(makeReadStore(hub.store.db, hub.config().dataDir), key, threads, ts), bounded);
  return questionResult(found);
}

async function pendingForState(hub: Hub, key: string, threadsOf: () => number[]): Promise<[number, number, string] | null> {
  return stateRead(hub, key, threadsOf, (threads) => hub.statePendingCard!(threads),
    (threads) => readStatePendingCard(makeReadStore(hub.store.db, hub.config().dataDir), threads));
}

const NEED_VISIBLE_QUESTION = "need_human requires a visible question: post what you need with chat_post kind=need_human, or give about pointing to your question (a pending answer card is used by default). need alone is not a message to the person";

/// As for a named question, the latest default card must be checked in the state-writing transaction.
async function recordPendingForTurn(hub: Hub, key: string, actor: Actor, turn: string, kind: DeclaredState,
  words: string | null, about: [number, number, string] | null, watch: boolean, threadsOf: () => number[],
  requireQuestion: boolean): Promise<boolean> {
  let delay = 10;
  for (;;) {
    if (hub.actors.get(key) !== actor) return false;
    try {
      return await actor.stateForTurn(turn, kind, words, about, watch, (save) => stateWrite(hub, () => {
        const current = readStatePendingCard(makeReadStore(hub.store.db, hub.config().dataDir), threadsOf());
        if (current === null && requireQuestion) throw new Error(NEED_VISIBLE_QUESTION);
        save(current);
      }));
    } catch (error) {
      if (error instanceof StateWriteBusy) {
        await wall.sleep(delay);
        delay = Math.min(delay * 2, 250);
        continue;
      }
      if (needsQuestionPreparation(error)) { await pendingForState(hub, key, threadsOf); continue; }
      throw error;
    }
  }
}

/// The threads what a state is about is looked for in (`about`, the pending card): the recent ones, which hold what an
/// agent answers and asks, however many threads its session joined.
const recentThreadIds = (hub: Hub, key: string) => hub.store.recentSessionThreads(key).threads.map((t) => t.thread.id);

/// A thread of this session the agent named with to=, and how the session posts there.
export function target(hub: Hub, key: string, to: Json): SessionThread {
  if (hub.store.getSession(key) === null) throw new Error("unknown session");
  const known = () => {
    const threads = threadsToldOf(hub, key);
    return threads.length === 0 ? "none yet" : threads.join(", ");
  };
  if (typeof to !== "string" || to.trim() === "") throw new Error(`to is required: the thread attribute of the message you are answering. This session's threads: ${known()}`);
  const address = parseThreadAddress(to);
  if (!address) throw new Error(`to must look like CHANNEL/THREAD_TS, got ${JSON.stringify(to)}`);
  const thread = hub.store.sessionThread(key, address[0], address[1]);
  if (!thread) throw new Error(`${to} is not a conversation of this session. Its threads: ${known()}`);
  return thread;
}

/// The most a file an agent attaches is (attach, peer-files.ts MAX_SENT).
const MOST_ATTACHED = 50 * 1024 * 1024;

/// Whether `staged` may have something to copy: files named, or (with `links`) a local link into a folder macOS
/// protects, on a Mac.
export function mayStage(hub: Hub, args: Args, links: boolean): boolean {
  if (!hub.places.mac) return false;
  if (Array.isArray(args.files) && args.files.length > 0) return true;
  return links && typeof args.text === "string" && namedLocalPaths(args.text).some(({ path }) => hub.places.protects(path));
}

/// Files an agent names for a message (`files`, and with `links` the local links in `text`) that are in a folder macOS
/// protects, copied into the session's uploads first (through still.fail Helper, else off the station's thread:
/// ops/places.ts), so that what reads them next (attach, prepare, sendable) never touches such a folder on the
/// station's thread. The arguments to go on with, and what removes the copies once the message is sent. A grant the
/// helper lacks refuses it, its window put up on the Mac, telling the agent to ask with the permissions tool.
export async function staged(hub: Hub, key: string, args: Args, links: boolean): Promise<{ args: Args; done: () => Promise<void> }> {
  const row = hub.store.getSession(key);
  const places = hub.places;
  const copies: string[] = [];
  const done = async () => {
    await Promise.all(copies.map((c) => rm(dirname(c), { recursive: true, force: true })));
  };
  if (!row || (!Array.isArray(args.files) && !(links && typeof args.text === "string"))) return { args, done };
  const dataDir = typeof hub.config === "function" ? hub.config().dataDir : "";
  const into = sessionUploadsDir(dataDir, key, row.workspace);
  const asker = { lang: "en" as const, agent: true };
  const take = async (path: string): Promise<string> => {
    const copy = await places.file(path, into, asker, MOST_ATTACHED);
    if (copy !== path) copies.push(copy);
    return copy;
  };
  try {
    let next: Args = args;
    if (Array.isArray(args.files)) {
      const files: Json[] = [];
      for (const f of args.files) {
        const given = jsString(f);
        const full = isAbsolute(given) ? given : join(row.workspace, given);
        const copy = await take(full);
        files.push(copy === full ? given : copy);
      }
      next = { ...next, files };
    }
    if (links && typeof args.text === "string") {
      let text = args.text;
      for (const { destination, path } of namedLocalPaths(text)) {
        if (!places.protects(path)) continue;
        // Codex's /path/file.rs:12 names the file without its line.
        const line = /:[0-9]+(:[0-9]+)?$/.exec(path);
        let copy: string;
        try {
          copy = await take(path);
        } catch (e) {
          if (line === null || !(e instanceof PlaceRefused) || e.reason !== "gone") throw e;
          copy = await take(path.slice(0, line.index));
        }
        const as = copy.includes(" ") ? `<${copy}>` : copy;
        text = text.split(`](<${destination}>`).join(`](${as}`).split(`](${destination}`).join(`](${as}`);
      }
      next = { ...next, text };
    }
    return { args: next, done };
  } catch (e) {
    await done();
    throw e;
  }
}

/// Only the copies just made for a local chat_post, never paths from a message or the original files.
/// One extra byte detects growth since stat. Leave placement to the core's Markdown parser.
async function inlinePreviews(files: Attachment[]): Promise<void> {
  let left = INLINE_PREVIEW_BYTES;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (const file of files) {
    if (!previewFile(file.name) || file.size <= 0 || file.size > left) continue;
    try {
      const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const bytes = await readAt(handle, 0, file.size + 1).finally(() => handle.close());
      if (bytes.length !== file.size) continue;
      const text = decoder.decode(bytes);
      if (!previewText(text)) continue;
      file.inlinePreview = text;
      left -= file.size;
    } catch {
      // A file that cannot be read as text still goes with the post.
    }
  }
}

/// Copies files the agent attaches into the session's uploads (`into`'s, when it sends them to that session), so the
/// message keeps them even if the originals change, and measures images so pages can hold their place.
export async function attach(hub: Hub, key: string, paths: string[], into: string = key): Promise<Attachment[]> {
  const row = hub.store.getSession(key);
  const target = into === key ? row : hub.store.getSession(into);
  if (!row || !target) throw new Error("unknown session");
  if (paths.length > 10) throw new Error("at most 10 files per message");
  const dataDir = typeof hub.config === "function" ? hub.config().dataDir : "";
  const dir = await resolveSessionUploadsDir(dataDir, target.key ?? into, target.workspace);
  await mkdir(dir, { recursive: true });
  // Copied off the station's thread: a large file, or one read back from disk on a machine short of memory, held it
  // for up to 10 seconds a post (a station, 2026-10-28).
  const out: Attachment[] = [];
  for (const given of paths) {
    const path = isAbsolute(given) ? given : join(row.workspace, given);
    let meta;
    try {
      meta = await stat(path);
    } catch {
      throw new Error(`no such file: ${given}`);
    }
    if (!meta.isFile()) throw new Error(`not a file: ${given}`);
    if (meta.size > 50 * 1024 * 1024) throw new Error(`too large (over 50 MB): ${given}`);
    const name = basename(path);
    const copy = await copyAttachment(path, dir, name, hub.now());
    // a picture or a film as it is shown, so pages hold its place (a film's length and frames with it)
    out.push({ name, path: copy, size: meta.size, ...(await shownFactsSoon(copy)) } satisfies Attachment);
  }
  return out;
}

/// Why a card may not wait for `assignee` in chat `thread`, or null: it is an account an agent runs on here (a profile's
/// name or email) and nobody of that email wrote in the chat. Claude Code tells its model its account's email as "the
/// user's", which agents took for the person deciding, and the card waited in a 待处理 nobody reads (2026-11-15). One who
/// runs their agents on their own account and writes in the chat is still theirs to be asked.
function runnerAssignee(hub: Hub, thread: number | null, assignee: string): string | null {
  const own = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  if (!hub.config().profiles.some((p) => own(p.name) === assignee || own(p.email) === assignee)) return null;
  // (a conversation not begun yet: nobody wrote in it)
  if (thread === null) return `card.assignee ${assignee} is an account agents run on here, not a person in this chat (an email your runtime calls its user's is that account). Set it to the deciding person's email from their message's from.`;
  const db = hub.store.db;
  if (db.prepare("SELECT 1 FROM thread_people WHERE thread = ? AND lower(author) = ? LIMIT 1").get(thread, assignee) !== undefined) return null;
  const wrote = db.prepare("SELECT author FROM thread_people WHERE thread = ? AND author LIKE '%@%' AND author NOT LIKE '%:%' LIMIT 10").all(thread) as { author: string }[];
  const people = wrote.map((r) => r.author);
  const who = people.length > 0 ? `: who wrote here is ${people.join(", ")}` : "";
  return `card.assignee ${assignee} is an account agents run on here, not a person in this chat (an email your runtime calls its user's is that account). Set it to the deciding person's email from their message's from${who}.`;
}

/// chat_post: a message to one of the session's conversations, maybe with files and a card, maybe ending its turn.
export async function chatPost(hub: Hub, key: string, args: Args, held: Held = { id: null, args }): Promise<string> {
  const identity = actorOf(hub, key)?.messageIdentity() ?? undefined;
  const { store } = hub;
  if (args.withdraw !== undefined) {
    if (Object.keys(args).some((k) => k !== "to" && k !== "withdraw")) throw new Error("withdraw uses only to and withdraw; post updates and record your ending separately");
    const ts = typeof args.withdraw === "string" && args.withdraw.trim() !== "" ? args.withdraw : null;
    if (ts === null) throw new Error("withdraw must be your question's message ts");
    if (feishuTargetOf(args.to) !== null) throw new Error(WITHDRAW_BEGUN);
    const thread = target(hub, key, args.to);
    // A vault request's card closed alone would leave the request waiting in its owner's 密钥: it is withdrawn whole.
    const vault = (store.cardAt(thread.thread.id, ts) as { vault?: { request?: unknown } } | null)?.vault;
    if (typeof vault?.request === "string") throw new Error(`That card is the vault request ${vault.request}: withdraw it with secret_cancel {request: "${vault.request}"}, which closes its card too.`);
    if (!store.withdrawCard(key, thread.thread.id, ts)) throw new Error("withdraw must name your own message with a card in this conversation");
    return "Withdrew the answer card; its message is kept. Continue your work and record the appropriate ending state.";
  }
  // A topic may become clear before there is a message to post. Name the conversation without creating a message or
  // changing the turn's state; all the same ownership, archive and naming rules apply as to a title on a post.
  if (args.title !== undefined && args.text === undefined && args.files === undefined) {
    if (Object.keys(args).some((k) => k !== "to" && k !== "title")) throw new Error("titling alone uses only to and title; post updates and record your ending separately");
    if (typeof args.title !== "string" || cleanTitle(args.title) === "") throw new Error("title is empty");
    if (feishuTargetOf(args.to) !== null) throw new Error("cannot set title before starting the Feishu conversation: give text or files with chat_post");
    const thread = target(hub, key, args.to);
    if (store.manuallyArchived(thread.thread.id)) throw new Error(`${threadAddress(thread.thread.channel, thread.thread.threadTs)} was archived by hand: it takes no messages until someone restores it`);
    return nameChat(hub, thread.thread, args.title).trim() || "The chat already has that title.";
  }
  let text = args.text === undefined ? "" : jsString(args.text).trim();
  const paths: string[] = Array.isArray(args.files) ? args.files.map(jsString) : [];
  // A post that says what was started and ends the turn on it, in one call: with waiting only chat_state's, agents ended
  // such a post need_human, the one kind it took that did not say the chat is done (and #8198 ends their turn there).
  const wait = args.kind === "waiting" ? waitingArg(hub, key, args) : null;
  const given: ReturnType<typeof stateArg> = wait ? [wait.kind, "now"] : stateArg(args.kind);
  const card = cardArg(args.card, args.options);
  // A login card waits on its login: one this station does not run (unknown, or ended) would wait for ever.
  if (card !== null && card.type === "login" && hub.logins?.live && !hub.logins.live(card.login, card.station ?? null)) {
    throw new Error(`login ${card.login} is not under way on ${card.station ? "that station" : "this station"} (unknown, or ended): start it with login, then post its card`);
  }
  if (wait && card !== null) throw new Error('a card waits on a person: end with kind "need_human"');
  // need_decision, as said before cards: a post with a card that ends the turn need_help.
  if (given?.[1] === "decision" && card === null) {
    throw new Error('need_decision carries options: a card {"type": "options", "options": [...]} people pick from (or end with kind "need_human" and say in need what they have to decide)');
  }
  const kind = given?.[0] ?? null;
  let need = given ? needArg(args, given[0], given[1]) : needArg(args, { kind: "waiting", seconds: 0 }, "now");
  // What the message keeps: a waiting post is a progress update there, its wait the turn's alone.
  const declared = kind && !wait ? declaredStr(kind) : null;
  // Without a need of its own, a decision asked in the words from before needs what its post asks: its first line.
  if (need === null && given && given[0].kind === "need_help" && given[1] !== "now" && card !== null) {
    const line = firstLine(text);
    if (line !== "") need = line;
  }
  if (kind === null && args.about !== undefined && args.about !== null) throw new Error("about goes with kind: the message the state this post records is about");
  if (text === "" && paths.length === 0) throw new Error("text is empty");
  const replyTo = typeof args.reply_to === "string" && args.reply_to.trim() !== "" ? args.reply_to.trim() : null;
  // A Feishu chat (oc_…) or direct user target (ou_… open_id or email) with no conversation yet.
  const feishuTarget = feishuTargetOf(args.to);
  if (feishuTarget !== null && aboutTs(args) !== null) throw new Error("about must be the ts of a message in an existing conversation (leave about out when starting a new Feishu chat)");
  const existing = feishuTarget === null ? target(hub, key, args.to) : null;
  if (existing !== null && store.manuallyArchived(existing.thread.id)) throw new Error(`${threadAddress(existing.thread.channel, existing.thread.threadTs)} was archived by hand: it takes no messages until someone restores it`);
  const connect = existing?.connect ?? feishuConnectOf(hub, key);
  const surface = existing?.thread.surface ?? hub.surface(connect);
  const chat = hub.chat(connect);
  // Where it answers is the agent's: under a message it names, in that message's thread (Feishu alone has such threads
  // inside a conversation). One the conversation does not have is refused, not said elsewhere.
  if (replyTo !== null) {
    if (existing === null || !surface.startsWith("feishu:")) throw new Error("reply_to is for an existing Feishu conversation: the ts of a message in it");
    if (store.messageNumberAt(existing.thread.id, replyTo) === null) throw new Error(`reply_to must be the ts of a message in ${threadAddress(existing.thread.channel, existing.thread.threadTs)}, got ${replyTo}`);
    // A card's answer is no message in Feishu (feishu/surface.ts `answered`): the card's own message is.
    if (replyTo.startsWith("card-")) throw new Error("reply_to cannot be a card's answer, which Feishu keeps as no message of its own: give the ts of the message with the card");
  }
  const refused = typeof card?.assignee === "string" ? runnerAssignee(hub, existing?.thread.id ?? null, card.assignee) : null;
  if (refused !== null) throw new Error(refused);
  // A login card on a platform: its page to open, with a field for the code that page gives or the device code to enter
  // there; so only for a login of this station at such a step. Elsewhere the card is still kept in the still.fail chat
  // (and its 待处理), while the platform message carries the link in its text.
  const page = card?.type === "login" && chat.loginCards === true && card.station === undefined ? (hub.logins?.page(String(card.login)) ?? null) : null;
  const loginHere = page !== null;
  // (the page goes only into what the platform shows, never into the card the chat keeps; a login card the platform
  // cannot show inline is omitted from the platform post while kept in the chat)
  const shown = loginHere ? { ...card, page } : card?.type === "login" && surface !== STILLFAIL_SURFACE ? null : card;
  if (card !== null && surface !== STILLFAIL_SURFACE && !(chat.cards === true && (card.type === "options" || card.type === "text")) && card.type !== "login") {
    throw new Error('cards (options, a text field) are not shown here; write the choices or the question in the text and end with kind "need_human"');
  }
  if (card !== null && text === "") throw new Error("text is required with a card: what it asks and the facts it turns on, so it can be answered from this message alone");
  let about: [number, number, string] | null = null;
  const ts = aboutTs(args);
  const checkingQuestion = kind?.kind === "need_help" && ts !== null && hub.stateQuestion != null;
  const checkingDefault = kind?.kind === "need_help" && ts === null && hub.statePendingCard != null;
  const guarded = checkingQuestion || checkingDefault;
  const questionActor = guarded ? actorOf(hub, key) : undefined;
  const questionTurn = questionActor?.currentTurnId() ?? null;
  const checkQuestionTurn = () => {
    if (guarded && questionActor && questionTurn !== null &&
      (hub.actors.get(key) !== questionActor || questionActor.currentTurnId() !== questionTurn))
      throw new Error("the turn ended while checking its question; no message was posted");
  };
  let questionThreads: (() => number[]) | null = null;
  if (ts !== null && existing !== null) {
    const thread = existing;
    if (checkingQuestion) {
      questionThreads = () => {
        const current = target(hub, key, args.to);
        if (current.thread.id !== thread.thread.id || current.connect !== thread.connect) throw new Error("the conversation changed while checking the question; try again");
        if (store.manuallyArchived(current.thread.id)) throw new Error(`${threadAddress(current.thread.channel, current.thread.threadTs)} was archived by hand: it takes no messages until someone restores it`);
        return [current.thread.id];
      };
      about = await questionForAbout(hub, key, questionThreads, ts);
      checkQuestionTurn();
    } else about = messageForAbout(hub, key, thread.thread.id, ts, kind?.kind === "need_help");
    if (about === null) throw new Error(`about must be the ts of a message in ${threadAddress(thread.thread.channel, thread.thread.threadTs)} (or leave it out), got ${ts}`);
    if (kind?.kind === "need_help" && card !== null) throw new Error("a new card is this post's question: omit about so the wait points to it");
  }
  // The post may no longer fit messages in this thread the agent has not read.
  const unseen = existing === null ? null : unseenIn(hub, key, existing.thread.id, Number.MAX_SAFE_INTEGER);
  if (existing !== null && unseen !== null && unseen.ts.length > 0) {
    const address = threadAddress(existing.thread.channel, existing.thread.threadTs);
    const id = held.id ?? hold(hub, key);
    const { kind: _k, need: _n, done: _d, about: _a, for: _f, seconds: _s, watch: _w, ...post } = held.args;
    hub.heldPosts.get(key)!.set(id, post);
    const { ts, pending, unread } = unseen;
    if (pending.length > 0 && actorOf(hub, key)?.hasStaleTurn()) {
      const read = unread.length ? ` Read the messages already delivered (ts ${unread.join(", ")}) in this turn.` : "";
      return `${NOT_POSTED} no state was recorded. Held as ${id}. This turn cannot receive the pending messages in ${address} (ts ${pending.join(", ")}) during handover.${read}` +
        " Do not wait or retry here. Save your work safely and end this turn normally without claiming unfinished work is done." +
        " In the next turn, reassess only after receiving and reading the new messages." +
        ` If the post still fits as written, call chat_post with only to, send="${id}" and any state for that turn. If the ID is gone or the post no longer fits, write a new post.`;
    }
    const one = ts.length === 1;
    return `${NOT_POSTED} ${one ? "a message" : "messages"} you had not read came in ${address} (ts ${ts.join(", ")}), and ${one ? "it comes" : "they come"} to you next; no state was recorded. Held as ${id}. After reading ${one ? "it" : "them"}, if this post still stands as written, call chat_post with to, send="${id}" and the state the turn now ends with (kind and what goes with it, about), without writing it again; otherwise post what fits now.`;
  }
  if (held.id !== null) hub.heldPosts.get(key)?.delete(held.id);
  // Slack gets the files in the thread below the text. An app made before it could upload (no files:write) links to
  // them in still.fail instead.
  if (surface === STILLFAIL_SURFACE) {
    const row = store.getSession(key);
    if (!row) throw new Error("unknown session");
    text = prepare(text, paths, row.workspace);
  }
  const slack = surface !== STILLFAIL_SURFACE && paths.length > 0;
  const link = () => {
    const link = hub.link(key);
    if (link === undefined) throw new Error("files cannot be shown from Slack until this station is in a still.fail workspace; mention their paths in the text instead");
    return link;
  };
  const thumbs = thumbsDir(hub.config().dataDir);
  const kept = await keep(paths.length === 0 ? [] : await attach(hub, key, paths), thumbs);
  const files = surface === STILLFAIL_SURFACE ? await keepPosters(kept, thumbs) : kept;
  if (surface === STILLFAIL_SURFACE && files.length > 0) await inlinePreviews(files);
  checkQuestionTurn();
  let posted: string;
  // A chat's first post where it was relayed goes into the station's first message there (relay.ts).
  const opening = existing !== null && card === null && files.length === 0 && replyTo === null ? await intoOpening(hub, key, chat, existing.thread, text, checkQuestionTurn) : null;
  let n: number;
  let thread: SessionThread;
  let joinedNew = false;
  if (opening !== null) {
    thread = existing!;
    [posted, n] = opening;
  } else if (existing === null) {
    checkQuestionTurn();
    const title = cleanTitle(typeof args.title === "string" ? args.title : "");
    const begun = await chat.begin!(feishuTarget!, text, title || undefined, files, shown);
    if (begun.joined === false) {
      const existingRow = store.threadAt(surface, begun.thread.channel, begun.thread.threadTs);
      const members = existingRow ? store.threadSessions(existingRow.id).filter((m) => m.connect === connect && m.leftAt === null) : [];
      if (members.some((m) => m.session === key)) {
        if (paths.length > 0) text = placeFigures(text, files);
        thread = { thread: existingRow!, connect };
        posted = begun.ts;
        [n] = store.insertMessage({ thread: existingRow!.id, ts: posted, authorKind: "agent", author: key, text, attachments: files, declared, card, agentIdentity: identity });
      } else {
        const row = existingRow ?? store.openThread(surface, begun.thread.channel, begun.thread.threadTs, null, null);
        const letterFiles = paths.length > 0 && members.length > 0
          ? await keep(await attach(hub, key, paths, members[0]!.session), thumbsDir(hub.config().dataDir))
          : files;
        const postedText = paths.length > 0 ? placeFigures(text, letterFiles) : text;
        const [fromTitle, fromLink] = sender(hub, key);
        const said = `${header(surface, fromTitle, fromLink)}\n\n${postedText}`;
        store.insertLetter({ thread: row.id, ts: begun.ts, authorKind: "agent", author: key, text: said, attachments: letterFiles, letter: { way: "in", title: fromTitle, link: fromLink } });
        const [theirTitle, theirLink] = members.length > 0 ? chatOf(hub, row.home ?? members[0]!.session, begun.thread.channel) : [feishuTarget!, null];
        keptOut(hub, key, theirTitle, theirLink, postedText);
        const actor = guarded ? questionActor : actorOf(hub, key);
        if (guarded) {
          if (actor && questionTurn !== null && hub.actors.get(key) === actor) await actor.postedForTurn(questionTurn);
        } else await actor?.postedNow();
        if (kind === null) await actor?.goesOn();
        if (wait) await actor?.waitFor(wait.words, wait.watch);
        else if (!guarded && need !== null) await actor?.need(need);
        let recorded = true;
        let stateError: string | null = null;
        if (kind !== null) {
          if (guarded) {
            if (actor && questionTurn !== null && checkingDefault) {
              try {
                const threadsOf = () => store.sessionThreads(key).map((t) => t.thread.id);
                recorded = await recordPendingForTurn(hub, key, actor, questionTurn, kind, need, null, false, threadsOf, false);
              } catch (error) { recorded = false; stateError = (error as Error).message; }
            }
          } else if (actor) {
            await actor.about(null);
            recorded = await actor.declare(kind);
          }
        }
        const place = members.length > 0
          ? `Feishu DM ${begun.thread.channel} (ts ${begun.ts}; cross-session note in ${members.map((m) => m.session).join(", ")}, replies come via session_send)`
          : `Feishu DM ${begun.thread.channel} (ts ${begun.ts}; cross-session note, replies start their own DM session and come via session_send)`;
        return kind !== null ? recorded
          ? `Posted to ${place}, and recorded state ${stateSaid(kind, wait?.watch === true)}.`
          : stateError !== null ? `Posted to ${place}, but its state was not recorded: ${stateError}.`
            : `Posted to ${place}, but its turn ended before its state was recorded.`
          : `Posted to ${place}.`;
      }
    } else {
      if (paths.length > 0) text = placeFigures(text, files);
      const row = store.openThread(surface, begun.thread.channel, begun.thread.threadTs, null, sessionThreadCreator(store, key));
      store.joinThread(row.id, key, connect);
      thread = { thread: row, connect };
      posted = begun.ts;
      joinedNew = true;
      [n] = store.insertMessage({ thread: row.id, ts: posted, authorKind: "agent", author: key, text, attachments: files, declared, card, agentIdentity: identity });
    }
  } else {
    thread = existing;
    const here = { channel: thread.thread.channel, threadTs: thread.thread.threadTs, ...(replyTo !== null ? { replyTo } : {}) };
    checkQuestionTurn();
    if (slack) {
      try {
        posted = await chat.post(here, text, files, shown);
        text = placeFigures(text, files);
      } catch (error) {
        if (!String((error as Error).message).includes("missing_scope")) throw error;
        const [sent, kept] = slackWithFiles(text, files, link());
        posted = await chat.post(here, sent, []);
        text = kept;
      }
    } else posted = await chat.post(here, text, files, shown);
    [n] = store.insertMessage({ thread: thread.thread.id, ts: posted, authorKind: "agent", author: key, text, attachments: files, declared, card, agentIdentity: identity });
  }
  const offered = card !== null ? `${cardSaid(card)} Card message ts: ${posted}.` : "";
  hub.shared(thread.thread.id, n, key, text);
  const actor = guarded ? questionActor : actorOf(hub, key);
  if (guarded) {
    if (actor && questionTurn !== null && hub.actors.get(key) === actor) await actor.postedForTurn(questionTurn);
  } else await actor?.postedNow();
  // A post with no state after one that ended the turn says it goes on: the end said before no longer stands.
  if (kind === null) await actor?.goesOn();
  if (wait) await actor?.waitFor(wait.words, wait.watch);
  else if (!guarded && need !== null) await actor?.need(need);
  let recorded = true;
  let stateError: string | null = null;
  if (kind !== null) {
    // What the state is about: as said, else for need_help the card still pending in this chat (this post's, when it
    // carries one).
    if (about === null && kind.kind === "need_help") {
      if (hub.statePendingCard) {
        try {
          about = await pendingForState(hub, key, () => {
            const current = store.sessionThreadById(key, thread.thread.id);
            return current !== null && current.connect === thread.connect ? [thread.thread.id] : [];
          });
        } catch (error) { recorded = false; stateError = (error as Error).message; }
      } else {
        const pending = store.pendingCard(thread.thread.id);
        if (pending) about = [pending[0].thread, pending[0].n, pending[0].ts];
      }
    }
    if (guarded) {
      if (recorded && actor && questionTurn !== null) {
        try {
          if (checkingQuestion && ts !== null && questionThreads !== null && about !== null) {
            recorded = hub.actors.get(key) === actor && await recordQuestionForTurn(hub, key, actor, questionTurn, kind,
              need, about, false, questionThreads, ts, `about must be the ts of a message in ${threadAddress(thread.thread.channel, thread.thread.threadTs)} (or leave it out), got ${ts}`);
          } else if (checkingDefault) {
            const threadsOf = () => {
              const current = store.sessionThreadById(key, thread.thread.id);
              return current !== null && current.connect === thread.connect ? [thread.thread.id] : [];
            };
            recorded = await recordPendingForTurn(hub, key, actor, questionTurn, kind, need, about, false, threadsOf,
              card !== null || about !== null);
          }
        } catch (error) { recorded = false; stateError = (error as Error).message; }
      }
    } else if (actor) {
      await actor.about(about);
      recorded = await actor.declare(kind);
    }
  }
  const titled = typeof args.title === "string" ? nameChat(hub, thread.thread, args.title) : "";
  const place = threadAddress(thread.thread.channel, thread.thread.threadTs) + (opening !== null ? ` (added to the station's first message there, ts ${posted})` : joinedNew ? " (now one of your conversations)" : "");
  const crossed = unreadBefore(hub, key, thread.thread.id, n);
  return kind !== null ? recorded
    ? `Posted to ${place}, and recorded state ${stateSaid(kind, wait?.watch === true)}.${crossed}${titled}${offered}`
    : stateError !== null ? `Posted to ${place}, but its state was not recorded: ${stateError}.${crossed}${titled}${offered}`
      : `Posted to ${place}, but its turn ended before its state was recorded.${crossed}${titled}${offered}`
    : `Posted to ${place}.${crossed}${titled}${offered}`;
}

/// How chat_post's answer begins when it held the post back.
export const NOT_POSTED = "Not posted:";

/// A post as the agent gave it (before its files are staged, which go once it returns) and, sent by send, its id.
export type Held = { id: string | null; args: Args };

/// chat_post's arguments with a held post sent by send (below) put back as it was written: its text, files, card and
/// title; its state is what this call gives, as the messages read meanwhile may change how the turn ends.
export function unheld(hub: Hub, key: string, args: Args): Held {
  if (args.send === undefined) return { id: null, args };
  if (Object.keys(args).some((k) => !SEND_KEYS.has(k))) throw new Error("send takes only to, send and the state (kind and what goes with it, about): the held post goes as it was written");
  const id = jsString(args.send);
  const held = hub.heldPosts.get(key)?.get(id);
  if (held === undefined) throw new Error(`no held post ${id}: it was sent already, or the station restarted since; write the post again`);
  if (args.to !== held.to) throw new Error(`held post ${id} goes to ${jsString(held.to)}`);
  const { send: _, ...state } = args;
  return { id, args: { ...held, ...state } };
}

/// What chat_post with send takes besides the held post.
const SEND_KEYS = new Set(["to", "send", "kind", "need", "done", "about", "for", "seconds", "watch"]);
/// Held posts kept per session: the oldest goes beyond it.
const HELD_KEPT = 20;

/// A new id for a post held back from session `key`.
function hold(hub: Hub, key: string): string {
  let held = hub.heldPosts.get(key);
  if (held === undefined) hub.heldPosts.set(key, held = new Map());
  while (held.size >= HELD_KEPT) held.delete(held.keys().next().value!);
  return `held-${++hub.heldCount}`;
}

/// The ts of the messages in the thread before entry `n` that the session has not read: not yet given to it, or given to
/// its running turn but not yet read by its model.
function unseenIn(hub: Hub, key: string, thread: number, n: number) {
  const pending = hub.store.pendingBefore(key, thread, n);
  const unread = (actorOf(hub, key)?.unreadIn(thread, n) ?? []).map((m) => m.message.ts);
  return { pending, unread, ts: [...new Set([...pending, ...unread])] };
}

/// Whether a call that ends the turn may also stop its model: a message steered into the turn and not read yet needs one
/// more request, in this turn, for the model to read it.
export const nothingUnread = (hub: Hub, key: string) => actorOf(hub, key)?.hasUnread() !== true;

/// Messages said in the thread before the agent's post (entry `n`) that it had not read when it wrote it, as the post's
/// result says them: they come to it next, written without seeing the post. Empty when none.
function unreadBefore(hub: Hub, key: string, thread: number, n: number): string {
  const { ts } = unseenIn(hub, key, thread, n);
  if (ts.length === 0) return "";
  const one = ts.length === 1;
  return ` Before this post went up, ${one ? "a message" : "messages"} you had not read yet came in this thread (ts ${ts.join(", ")}): written without seeing your post, ${one ? "it comes" : "they come"} to you next.`;
}

/// The agent's first post in a conversation its chat was relayed to (hub.openings): added under the station's first
/// message there, which is what people see without opening the thread. That message's ts and number, or null where it
/// is posted as a reply: not the first post, not the relaying agent's, too long to go into one message, or not changed.
async function intoOpening(hub: Hub, key: string, chat: ChatSurface, thread: ThreadRow, text: string, checkTurn: () => void): Promise<[string, number] | null> {
  const pending = hub.openings.get(thread.id);
  if (pending === undefined || pending.session !== key) return null;
  // A second post still becomes a reply, as it did while the first was editing the opening.
  if (pending.claimed) { hub.openings.delete(thread.id); return null; }
  pending.claimed = true;
  let retry = false, edited = false;
  try {
    const edit = chat.edit?.bind(chat);
    if (edit === undefined) return null;
    const prepare = hub.prepareLegacyEdits;
    let opening = prepare ? hub.store.messageAtIfReady(thread.id, pending.ts) : hub.store.messageAt(thread.id, pending.ts);
    let waited = false;
    while (opening === undefined) {
      waited = true;
      await prepare!(hub.stoppingSignal);
      hub.stoppingSignal.throwIfAborted();
      opening = hub.store.messageAtIfReady(thread.id, pending.ts);
    }
    if (waited) {
      const current = hub.store.sessionThread(key, thread.channel, thread.threadTs);
      if (!current || current.thread.id !== thread.id || hub.chat(current.connect) !== chat)
        throw new Error("the conversation changed while preparing its first message; try again");
      if (hub.store.manuallyArchived(thread.id)) throw new Error("the conversation was archived while preparing its first message; restore it first");
    }
    if (opening === null) return null;
    const whole = `${opening.text}\n\n${text}`;
    // (the station's words keep their code, the post after them quoted as it is, as the person's note before it is;
    // words changed meanwhile are no longer the code's)
    const notice = opening.text === pending.text ? restingAt(pending.notice, pending.notice.restAt ?? opening.text.length + 2) : undefined;
    checkTurn();
    try {
      if (!(await edit({ channel: thread.channel, threadTs: thread.threadTs }, pending.ts, whole))) return null;
    } catch (error) {
      log.warn("hub", "a relayed chat's first post did not go into the station's first message", { thread: thread.id, error: (error as Error).message });
      return null;
    }
    edited = true;
    if (prepare === null) hub.store.editMessage(thread.surface, thread.channel, thread.threadTs, pending.ts, whole, notice);
    else {
      // The platform edit has happened: finish recording it even if the caller goes away meanwhile.
      while (hub.store.editMessageIfReady(thread.surface, thread.channel, thread.threadTs, pending.ts, whole, notice) === undefined)
        await prepare();
    }
    return [pending.ts, opening.n];
  } catch (error) {
    if (edited) throw new Error(`The first message was updated on the platform, but could not be recorded here: ${(error as Error).message}`, { cause: error });
    retry = true;
    throw error;
  } finally {
    if (hub.openings.get(thread.id) === pending) {
      if (retry) pending.claimed = false;
      else hub.openings.delete(thread.id);
    }
  }
}

/// What a state recorded with chat_state is about: the message `about` names (by its ts, in one of the session's
/// threads); else for need_help, the card still pending in its chats (the latest, if several).
function stateAbout(hub: Hub, key: string, kind: DeclaredState, args: Args): [number, number, string] | null {
  const threads = hub.store.recentSessionThreads(key).threads;
  const ts = aboutTs(args);
  if (ts !== null) {
    for (const t of threads) {
      const message = messageForAbout(hub, key, t.thread.id, ts, kind.kind === "need_help");
      if (message !== null) return message;
    }
    throw new Error(`about must be the ts of a message in one of your conversations (or leave it out), got ${ts}`);
  }
  if (kind.kind !== "need_help") return null;
  const pending = threads.flatMap((t) => hub.store.pendingCard(t.thread.id)?.[0] ?? []);
  // A stable sort by when, the latest last.
  pending.sort((a, b) => a.createdAt - b.createdAt);
  const last = pending.at(-1);
  return last ? [last.thread, last.n, last.ts] : null;
}

/// A turn's end in waiting, with chat_post or chat_state: how long until it is asked again, what it waits for, and whether
/// all it waits on is a watch of its own.
/// On a watch the clock does not ask again, so seconds may be left out there (`WATCH_WAIT_SECONDS`, as Pion's
/// `parse_turn_declared`).
function waitingArg(hub: Hub, key: string, args: Args): { kind: Extract<DeclaredState, { kind: "waiting" }>; words: string; watch: boolean } {
  if (args.watch !== undefined && typeof args.watch !== "boolean") throw new Error("watch must be true or false");
  const watch = args.watch === true;
  const given = args.seconds === undefined ? null : jsNumber(args.seconds);
  const seconds = given ?? (watch ? WATCH_WAIT_SECONDS : null);
  if (seconds === null) throw new Error("seconds is required for waiting (unless watch is true): how long until the work brings you back");
  const words = args.for === undefined ? "" : jsString(args.for).trim();
  if (words === "") throw new Error("for is required for waiting: what you wait for, in a few words people read");
  if (watch && !hub.store.hasSessionActiveWatch(key)) {
    throw new Error("watch: true is for waiting on a watch of yours that runs (job_start with watch); none does: leave it out, or start the watch first");
  }
  const whole = Number.isNaN(seconds) ? 0 : Math.trunc(Math.max(0, seconds));
  return { kind: { kind: "waiting", seconds: Math.min(MAX_WAIT_SECONDS, Math.max(MIN_WAIT_SECONDS, whole)) }, words, watch };
}

/// A recorded state as its agent is told it: a wait with what brings it back.
function stateSaid(kind: DeclaredState, watch: boolean): string {
  if (kind.kind !== "waiting") return saidAs(kind);
  return watch
    ? "waiting on your watch: its notices, its end or a message bring you back"
    : `waiting: you are asked again in ${kind.seconds} seconds unless something brings you back first`;
}

/// chat_state: how this turn ends, recorded without posting.
export async function chatState(hub: Hub, key: string, args: Args): Promise<string> {
  // Checked whole before anything is recorded: its words (what it waits for, needs, ends with) and what it is about.
  let kind: DeclaredState;
  let words: string | null;
  let watch = false;
  if (args.kind === "waiting") {
    ({ kind, words, watch } = waitingArg(hub, key, args));
  } else {
    const given = stateArg(args.kind);
    if (given === null) throw new Error("kind is required");
    if (given[1] === "decision") throw new Error("need_decision is posted with chat_post: the question in the text, its options in a card; then the turn ends need_human");
    kind = given[0];
    words = needArg(args, given[0], given[1]);
  }
  const ts = aboutTs(args);
  const checkingQuestion = kind.kind === "need_help" && ts !== null && hub.stateQuestion != null;
  const checkingDefault = kind.kind === "need_help" && ts === null && hub.statePendingCard != null;
  const questionActor = checkingQuestion || checkingDefault ? actorOf(hub, key) : undefined;
  const questionTurn = questionActor?.currentTurnId() ?? null;
  let about: [number, number, string] | null;
  if (checkingQuestion) {
    about = await questionForAbout(hub, key, () => recentThreadIds(hub, key), ts);
    if (about === null) throw new Error(`about must be the ts of a message in one of your conversations (or leave it out), got ${ts}`);
  } else if (checkingDefault) {
    about = await pendingForState(hub, key, () => recentThreadIds(hub, key));
  } else about = stateAbout(hub, key, kind, args);
  if (kind.kind === "need_help" && about === null && args.kind !== "block") {
    throw new Error(NEED_VISIBLE_QUESTION);
  }
  if (checkingQuestion) {
    if (questionActor && questionTurn !== null &&
      (hub.actors.get(key) !== questionActor || about === null || !await recordQuestionForTurn(hub, key, questionActor,
        questionTurn, kind, words, about, watch, () => recentThreadIds(hub, key), ts,
        `about must be the ts of a message in one of your conversations (or leave it out), got ${ts}`)))
      throw new Error("the turn ended while checking its question; its state was not recorded");
  } else if (checkingDefault) {
    if (questionActor && questionTurn !== null &&
      !await recordPendingForTurn(hub, key, questionActor, questionTurn, kind, words, about, watch,
        () => recentThreadIds(hub, key), args.kind !== "block"))
      throw new Error("the turn ended while checking its question; its state was not recorded");
  } else {
    const actor = actorOf(hub, key);
    if (actor) {
      if (words !== null) {
        if (kind.kind === "waiting") await actor.waitFor(words, watch);
        else await actor.need(words);
      }
      await actor.about(about);
      if (!await actor.declare(kind)) {
        throw new Error("the turn ended before its state was recorded; its state was not recorded");
      }
    }
  }
  if (kind.kind === "all_done") suggestArchive(hub, key);
  return `Recorded state ${stateSaid(kind, watch)}.`;
}

/// chat_history: earlier messages of one of the session's conversations.
/// chat_leave: the session stops hearing a Slack, Feishu or group thread until someone mentions it there (hub `acceptInTurn`).
/// A still.fail chat is never left: people there talk to its agents, mentioned or not.
export function chatLeave(hub: Hub, key: string, args: Args): string {
  const thread = target(hub, key, args.to);
  const to = jsString(args.to);
  if (thread.thread.surface === STILLFAIL_SURFACE) throw new Error(`${to} is a still.fail chat: it cannot be left. Only Slack, Feishu and group threads can.`);
  hub.store.leaveThread(thread.thread.id, key);
  return `Left ${to}: its messages no longer reach you until someone mentions you there; chat_history still reads it and chat_post still posts there.`;
}

export async function chatHistory(hub: Hub, key: string, args: Args): Promise<string> {
  const thread = target(hub, key, args.to);
  const to = args.to === undefined ? "" : jsString(args.to);
  const rawFetch = Array.isArray(args.fetch) ? args.fetch : [];
  if (rawFetch.length > 0) {
    const ids: string[] = [];
    const seenIds = new Set<string>();
    for (const item of rawFetch) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (id === "" || seenIds.has(id)) continue;
      seenIds.add(id);
      ids.push(id);
    }
    if (ids.length > 20) throw new Error("at most 20 files may be fetched per chat_history call");
    const fetched: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        const a = await hub.fetchDeferredFile(key, thread.thread, thread.connect, id);
        fetched.push(`- ${id}: ${a.path} (${a.name}, ${a.size} bytes)`);
      } catch (error) {
        failed.push(`- ${id}: ${(error as Error).message}`);
      }
    }
    const parts: string[] = [];
    if (fetched.length > 0) parts.push(`Fetched files:\n${fetched.join("\n")}`);
    if (failed.length > 0) parts.push(`Not fetched:\n${failed.join("\n")}`);
    const summary = parts.join("\n\n");
    if (args.before === undefined && args.limit === undefined) return summary || "No file ids given.";
    const history = await threadHistory(hub, key, thread.thread, thread.connect, to, args);
    return summary === "" ? history : `${history}\n\n${summary}`;
  }
  return threadHistory(hub, key, thread.thread, thread.connect, to, args);
}

/// A thread's messages as chat_history and chat_read give them: `before` (a message ts) and `limit` from `args`,
/// people named through `connect`, `key`'s own posts as "you". `named`: the thread as the agent named it. `seen` gets the
/// attachments of the messages given.
export async function threadHistory(hub: Hub, key: string, thread: ThreadRow, connect: string, named: string, args: Args, seen?: Attachment[]): Promise<string> {
  const given = args.limit === undefined ? null : jsNumber(args.limit);
  const limit = given !== null && given !== 0 ? (Number.isNaN(given) ? 0 : Math.trunc(Math.min(200, Math.max(1, given)))) : 30;
  const before = typeof args.before === "string" && args.before !== "" ? args.before : null;
  let messages: MessageRow[] | null;
  if (hub.historyMessages) {
    messages = await hub.historyMessages(thread.id, before, limit);
  } else {
    // Hubs without readers (such as tests) keep the original store path.
    let from: number | null = null;
    if (before !== null) {
      const m = hub.store.messageAt(thread.id, before);
      if (!m) throw new Error(`no message ${before} in ${named}`);
      from = m.n;
    }
    messages = hub.store.messagesBefore(thread.id, from, limit);
  }
  if (messages === null) throw new Error(`no message ${before} in ${named}`);
  if (messages.length === 0) return "No earlier messages.";
  seen?.push(...messages.flatMap((m) => m.attachments));
  const chat = hub.chatOf(connect);
  const names = new Map<string, string>();
  const handles = new Map<string, string>();
  for (const m of messages.filter((m) => m.authorKind === "person")) {
    if (names.has(m.author)) continue;
    const name = (await chat?.userName?.(m.author).catch(() => null)) ?? null;
    if (name !== null) names.set(m.author, name);
    const handle = (await chat?.userHandle?.(m.author).catch(() => null)) ?? null;
    if (handle !== null) handles.set(m.author, handle);
  }
  const cards = new Map<number, { card: Json; pending: boolean; chose?: { by: string; option: string } }>();
  for (const e of hub.store.messagePageEntries(thread.id, messages.map((m) => m.n))) {
    if (e.kind !== "message") continue;
    const card = e.card ?? (e.options != null ? { type: "options", options: e.options } : null);
    if (card !== null) cards.set(e.n, { card, pending: false });
  }
  if (cards.size > 0) {
    const pending = hub.historyPendingCard ? await hub.historyPendingCard(thread.id) : hub.store.pendingCard(thread.id)?.[0].n;
    const current = pending == null ? undefined : cards.get(pending);
    if (current) current.pending = true;
    // Every system card still waiting is pending too: several wait at once (a vault's secrets asked one after another).
    for (const n of hub.store.systemCardsWaiting(thread.id, [...cards.keys()])) cards.get(n)!.pending = true;
    // A choice that closed a card sent no message: said on the card, as nothing else in the thread says it.
    for (const [n, c] of hub.store.cardChoices(thread.id, [...cards.keys()])) {
      const name = (await chat?.userName?.(c.by).catch(() => null)) ?? null;
      cards.get(n)!.chose = { by: name !== null ? `${name} (${c.by})` : c.by, option: c.option };
    }
  }
  const deferred = thread.surface === STILLFAIL_SURFACE || !thread.hasDeferred ? new Map() : hub.store.deferredFiles(thread.id, messages.map((m) => m.n));
  return formatHistory(messages, thread.surface, threadAddress(thread.channel, thread.threadTs), key, names, cards, deferred, handles);
}

/// The Slack connect a session calls as when it names none: its own, or (a still.fail chat) the station's Slack bot in its
/// workspace, `bot` naming one by its id or bot name; with several and no name, the one bound to the session's runtime.
export function slackConnectOf(hub: Hub, key: string, bot: string | null): string {
  const session = hub.store.getSession(key);
  const own = session?.connect ?? null;
  if (bot === null && own !== null && own !== INTERNAL_CONNECT) return own;
  const home = hub.workspaces()[0] ?? null;
  const ws = hub.wsOf(session ?? key);
  const bots = hub
    .config()
    .connects.filter((c) => c.kind === "slack" && c.enabled && (c.workspace ?? home) === ws && hub.chatOf(c.id) !== undefined);
  const named = (c: (typeof bots)[number]) => (c.slack.botName ? `${c.id} (${c.slack.botName})` : c.id);
  if (bot !== null) {
    const wanted = bot.trim().toLowerCase();
    const found = bots.find((c) => c.id.toLowerCase() === wanted || c.slack.botName?.toLowerCase() === wanted);
    if (!found) throw new Error(`no Slack bot ${JSON.stringify(bot)} here; bot is one of: ${bots.map(named).join(", ") || "none"}`);
    return found.id;
  }
  if (bots.length === 1) return bots[0].id;
  const runtime = session?.runtime ?? null;
  const bound = bots.filter((c) => c.bind.runtime === runtime);
  if (bound.length === 1) return bound[0].id;
  if (bots.length === 0) throw new Error("this station has no Slack bot in this chat's workspace");
  throw new Error(`this chat has no Slack bot of its own: give bot= one of: ${bots.map(named).join(", ")}`);
}

/// What withdrawing a card where no conversation began yet is told.
const WITHDRAW_BEGUN = "withdraw needs an existing CHANNEL/THREAD_TS conversation";

/// The Feishu chat a chat_post's `to` names where it begins a conversation there (`oc_…`, a `/` after it allowed); null
/// for anything else (a conversation's CHANNEL/THREAD_TS among them).
export function feishuChatId(to: Json): string | null {
  if (typeof to !== "string") return null;
  const chat = to.trim().replace(/\/$/, "");
  return /^oc_[A-Za-z0-9]+$/.test(chat) ? chat : null;
}

/// The Feishu user a chat_post's `to` names for a proactive direct message (`ou_…` open_id or email); null for anything
/// else (including CHANNEL/THREAD_TS, which always contains `/`).
export function feishuDirectTarget(to: Json): string | null {
  if (typeof to !== "string") return null;
  const s = to.trim();
  if (/^ou_[A-Za-z0-9]+$/.test(s)) return s;
  if (/^[^\s/@]+@[^\s/@]+\.[^\s/@]+$/.test(s)) return s.toLowerCase();
  return null;
}

const feishuTargetOf = (to: Json): string | null => feishuChatId(to) ?? feishuDirectTarget(to);

/// The Feishu connect a session begins a conversation through: its own; else the one of a recent conversation of it;
/// else the station's Feishu bot in its workspace (with several, the one bound to its profile, its runtime and model,
/// or its runtime). Only one whose surface can begin a conversation.
export function feishuConnectOf(hub: Hub, key: string): string {
  const session = hub.store.getSession(key);
  const usable = (id: string) => {
    const chat = hub.chatOf(id);
    const platform = chat?.platform?.() ?? null;
    const feishu = hub.config().connects.some((c) => c.id === id && c.kind === "feishu") || platform === "feishu" || platform === "lark";
    return feishu && typeof chat?.begin === "function";
  };
  if (session?.connect && session.connect !== INTERNAL_CONNECT && usable(session.connect)) return session.connect;
  const recent = hub.store.recentSessionThreads(key).threads.find((t) => usable(t.connect));
  if (recent !== undefined) return recent.connect;
  const home = hub.workspaces()[0] ?? null;
  const ws = hub.wsOf(session ?? key);
  const bots = hub.config().connects.filter((c) => c.kind === "feishu" && c.enabled && (home === null || (c.workspace ?? home) === ws) && usable(c.id));
  if (bots.length === 1) return bots[0]!.id;
  if (bots.length === 0) throw new Error("this station has no Feishu bot in this chat's workspace");
  const one = (picked: typeof bots) => (picked.length === 1 ? picked[0]!.id : null);
  const found =
    one(bots.filter((c) => c.bind.profile && c.bind.profile === session?.profile)) ??
    one(bots.filter((c) => c.bind.runtime === session?.runtime && c.bind.model && c.bind.model === session?.model)) ??
    one(bots.filter((c) => c.bind.runtime === session?.runtime));
  if (found !== null) return found;
  throw new Error(`this chat has no Feishu bot of its own, and this workspace has several Feishu bots (${bots.map((c) => c.id).join(", ")})`);
}

/// slack_api: a Slack Web API call from session `key`, as the bot of `via` (else `slackConnectOf`). Writes keep to the
/// threads rule: not in a thread another session of the same bot takes part in; one it writes in becomes its own.
/// `saveFiles`: the files in its answer also go into the session's uploads, as a file sent to it does, and the answer
/// starts with their paths: the addresses Slack gives open only with the bot's token, which no agent holds.
export async function slackApi(hub: Hub, key: string, method: string, params: Record<string, Json>, via: string | null, bot: string | null = null, saveFiles = false): Promise<string> {
  const { store } = hub;
  const identity = actorOf(hub, key)?.messageIdentity() ?? undefined;
  if (!isSlackMethod(method)) throw new Error(`not a Slack method: ${JSON.stringify(method)}`);
  if (["admin.", "apps.", "oauth."].some((p) => method.startsWith(p)) || method === "auth.revoke") throw new Error(`${method} is not for agents: it manages the Slack app itself`);
  const connect = via ?? slackConnectOf(hub, key, bot);
  const chat = hub.chat(connect);
  const textOf = (name: string): string | null => (typeof params[name] === "string" ? params[name] : null);
  const channel = textOf("channel") ?? textOf("channel_id");
  const surface = hub.surface(connect);
  // A write lands in a thread: the one named, the one its message is in, or (a new message) the one it starts.
  const write = isSlackWrite(method);
  const named = textOf("thread_ts");
  const about = textOf("ts") ?? textOf("timestamp");
  let threadTs: string | null = null;
  if (write && channel !== null) {
    threadTs = named ?? (about !== null ? (store.threadOfMessage(surface, channel, about)?.threadTs ?? about) : null);
    const known = threadTs !== null ? store.threadAt(surface, channel, threadTs) : null;
    // Another session of the same bot there: the thread is its (other bots' sessions keep to their own).
    if (known && store.threadSessions(known.id).some((m) => m.session !== key && m.connect === connect)) {
      throw new Error(`${channel}/${threadTs ?? ""} is another session's conversation: this session cannot write there`);
    }
  }
  const postedText = textOf("text") ?? "";
  const result = await callApi(chat, method, params);
  if (write && channel !== null) {
    // Its thread is the session's now: a new message starts one.
    const resultTs = typeof result?.ts === "string" ? (result.ts as string) : null;
    const root = threadTs ?? resultTs;
    // (a new message's channel as Slack says it: a person's id given opens their direct message, where replies come)
    const where = threadTs === null && typeof result?.channel === "string" && result.channel !== "" ? (result.channel as string) : channel;
    if (root !== null) {
      const thread = store.openThread(surface, where, root, null, sessionThreadCreator(store, key));
      if (store.joinThread(thread.id, key, connect)) log.info("hub", "session took part in a thread through slack_api", { session: key, channel, threadTs: root, method });
      if (resultTs !== null && method === "chat.postMessage") {
        const [n] = store.insertMessage({ thread: thread.id, ts: resultTs, authorKind: "agent", author: key, text: postedText, agentIdentity: identity });
        hub.shared(thread.id, n, key, postedText);
      }
    }
  }
  const saved = saveFiles ? await hub.fetched(chat, key, "", chat.answerFiles?.(result), surface) : null;
  const text = JSON.stringify(saved === null ? result : { saved_files: saved.attachments.map(({ name, path, size }) => ({ name, path, size })), not_saved: saved.text, ...result });
  const chars = Array.from(text);
  return chars.length > 60_000 ? `${chars.slice(0, 60_000).join("")}… (cut at 60000 characters; ask for less, e.g. a smaller limit)` : text;
}

/// The human starter to record on a new platform thread opened by agent session `key` (never `key` itself).
function sessionThreadCreator(store: Hub["store"], key: string): string | null {
  const by = store.getSession(key)?.createdBy ?? null;
  return by !== null && by !== "" && by !== key ? by : null;
}
