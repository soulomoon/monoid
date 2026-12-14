// A thread's entries merged into its messages: the one place edits are applied. A message shows its
// latest edit's text, attachments and quotes, marked edited.
import { get, isObject, sharedValue } from "./util.ts";
import { messageFiles } from "./inline-previews.ts";
import { t } from "./i18n.ts";
import { CMFT_CHANNEL_PREFIX, cmftChannelAuthorName, extractLegacyCmftDisplay, isGenericChannelAuthor } from "./cmft-display.ts";

/// The message each entry makes (an entry held is the same object while it does not change: data.ts): made once, so the
/// messages of what did not change are the objects they were, which what is made of them keeps (views.ts).
const made = new WeakMap<object, Record<string, unknown>>();
/// What edits made of a message, by the entry that made it: the edits, in order, the message they made (a copy, the one
/// the entry made left as it was) and those that changed its words (`source` hears them again). The same edits make the
/// same object, so an edited message is kept by what is made of it as one never edited is.
const editedBy = new WeakMap<object, { edits: object[]; message: Record<string, unknown>; heard: object[] }>();

/// An entry's number in its thread.
export function nOf(entry: unknown): number | null {
  const n = get(entry, "n");
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

/// The messages of a run of entries, in thread order (`seq` is the message's n). `source`, when supplied, hears each
/// message and each edit changing its words; the last entry it hears for a message supplied its current words. Where
/// nothing hears them, the same entries (each the object it was, data.ts) give back the very list they gave the last
/// time it was asked of that list: a chat is made again on each change while its agent is working, its entries the same,
/// and those who read the list never write on it. (By what the list holds, not by the list alone: a list a page holds
/// may be the one it held, put together again in place.)
export function merge(entries: unknown[], source?: (seq: number, entry: object) => void): Record<string, unknown>[] {
  if (source !== undefined) return mergeNow(entries, source);
  const was = mergedOf.get(entries);
  if (was !== undefined && was.of.length === entries.length && was.of.every((e, i) => e === entries[i])) return was.out;
  const out = mergeNow(entries);
  mergedOf.set(entries, { of: [...entries], out });
  return out;
}

/// What `merge` made of a list of entries, by the list: the entries it held then, and the messages.
const mergedOf = new WeakMap<object, { of: unknown[]; out: Record<string, unknown>[] }>();

function mergeNow(entries: unknown[], source?: (seq: number, entry: object) => void): Record<string, unknown>[] {
  // Each message's entry and the edits put on it after it, in order.
  const runs = new Map<number, { entry: Record<string, unknown>; edits: Record<string, unknown>[] }>();
  for (const entry of entries) {
    const n = nOf(entry);
    if (n === null || !isObject(entry)) continue;
    if (entry.kind === "message") runs.set(n, { entry, edits: [] });
    else if (entry.kind === "edit") {
      const target = entry.target;
      if (typeof target === "number") runs.get(target)?.edits.push(entry);
    }
  }
  return [...runs.keys()].sort((a, b) => a - b).map((n) => {
    const { entry, edits } = runs.get(n)!;
    const message = messageOf(n, entry);
    source?.(n, entry);
    if (edits.length === 0) return message;
    const was = editedBy.get(entry);
    if (was !== undefined && was.edits.length === edits.length && was.edits.every((e, i) => e === edits[i])) {
      if (source) for (const e of was.heard) source(n, e);
      return was.message;
    }
    const out = { ...message };
    const heard: object[] = [];
    for (const edit of edits) {
      // Its card restated by its author (a vault request's outcome): the card alone when the words are the same.
      if (isObject(edit.card)) {
        out.card = edit.card;
        if ((edit.text ?? "") === out.text) continue;
      }
      // (an edit with no words, none given or null, still applies its `card` (above) but nothing else: words, code,
      // attachments and quotes stay as they were, as the Pion core's `chat_view` has it, `client/i18n/notice-edit-vectors.json`. Before codes one emptied
      // the words; no writer sends one, every edit a station or a person makes carries its text.)
      if (typeof edit.text !== "string") continue;
      const text = edit.text;
      const textChanged = text !== out.text;
      if (textChanged) {
        heard.push(edit);
        source?.(n, edit);
      }
      out.text = text;
      out.attachments = edit.attachments === undefined ? [] : messageFiles(edit.attachments, message.authorKind === "agent");
      out.quotes = edit.quotes === undefined ? [] : edit.quotes;
      if (textChanged) out.editedAt = edit.at === undefined ? null : edit.at;
      // (a code is of the words it came with: an edit's new words say their own, or none, and the same words keep
      // the code they have. `client/i18n/notice-edit-vectors.json`)
      if (textChanged) {
        if (isObject(edit.noticeCode)) out.noticeCode = edit.noticeCode;
        else delete out.noticeCode;
      }
    }
    const shared = sharedValue(out);
    editedBy.set(entry, { edits, message: shared, heard });
    return shared;
  });
}

/// The message entry `n` makes, made once (`made`).
function messageOf(n: number, entry: Record<string, unknown>): Record<string, unknown> {
  const once = made.get(entry);
  if (once !== undefined) return once;
  const field = (name: string) => (entry[name] === undefined ? null : entry[name]);
  const authorKind = field("authorKind");
  const author = field("author");
  const rawText = entry.text === undefined ? "" : entry.text;
  const legacyCmft = authorKind === "person" && typeof rawText === "string" && rawText.startsWith("<cmft-event ")
    ? extractLegacyCmftDisplay(rawText)
    : null;
  const baseAuthorName = authorNameOf(authorKind, author, field("authorName"));
  const authorName =
    legacyCmft !== null && typeof author === "string" && isGenericChannelAuthor(author)
      ? legacyCmft.sender
      : baseAuthorName;
  const message: Record<string, unknown> = {
    seq: n,
    thread: field("thread"),
    ts: field("ts"),
    authorKind,
    author,
    agentIdentity: field("agentIdentity"),
    authorName,
    text: legacyCmft !== null ? legacyCmft.text : rawText,
    attachments: entry.attachments === undefined ? [] : messageFiles(entry.attachments, authorKind === "agent"),
    quotes: entry.quotes === undefined ? [] : entry.quotes,
    declared: field("declared"),
    createdAt: field("at"),
    editedAt: null,
  };
  if (typeof entry.authorPicture === "string") message.authorPicture = entry.authorPicture;
  if (typeof entry.authorModel === "string") message.authorModel = entry.authorModel;
  if (typeof entry.authorRuntime === "string") message.authorRuntime = entry.authorRuntime;
  if (typeof entry.ending === "string") message.ending = entry.ending;
  if (entry.fromBot === true) message.fromBot = true;
  if (typeof entry.profile === "string") message.profile = entry.profile;
  if (typeof entry.runtime === "string") message.runtime = entry.runtime;
  if (Array.isArray(entry.options) && entry.options.length > 0) message.options = entry.options;
  if (isObject(entry.card)) message.card = entry.card;
  // Silent inline project-creation proposal (entries.proposal merged with proposal_outcomes).
  if (isObject(entry.proposal)) message.proposal = entry.proposal;
  // What two chats' agents wrote each other (views.ts isLetter): which way, and the other chat.
  if (isObject(entry.letter)) message.letter = entry.letter;
  // The station's notice that a chat's run changed: how it ran and runs (run-change.ts).
  if (isObject(entry.change)) message.change = entry.change;
  // The station's code of its own notice, said in the viewer's language (notice-code.ts): never sent on (views.ts).
  if (isObject(entry.noticeCode)) message.noticeCode = entry.noticeCode;
  const shared = sharedValue(message);
  made.set(entry, shared);
  return shared;
}

/// What a message's author is called: as its station names them, the local page's admin (whom a station names no more:
/// station/src/read/views.ts `authorNames`) in this device's words, and a fallback stripping raw `slack:<connect>:`
/// prefixes echoed verbatim by older stations on a `chat` surface.
export function authorNameOf(kind: unknown, author: unknown, named: unknown): unknown {
  if ((named === null || named === undefined) && kind === "person" && author === "local") return t("station.author.admin");
  if (kind === "person" && typeof author === "string" && named === author && author.startsWith("slack:")) {
    const rest = author.slice(6);
    const colon = rest.indexOf(":");
    if (colon > 0 && colon < rest.length - 1) return rest.slice(colon + 1);
  }
  if (kind === "person" && typeof author === "string" && (named === author || named === null || named === undefined) && author.startsWith(CMFT_CHANNEL_PREFIX)) {
    return cmftChannelAuthorName(author);
  }
  return named;
}
