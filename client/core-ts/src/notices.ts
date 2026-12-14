// What a person hears about while a client runs (the `notices` topic): a chat of
// theirs whose agent is blocked on them, went wrong, or finished with something new to read, or where someone else
// said something, or where a card newly waits for them. Noticed from the chat rows the core holds (what the sync keeps
// current), by how each row changed in a write (db/account.ts says each row before and after): looked at as they change
// (rule 2), never polled, and never all of them. A station's first rows are where it starts from. Each workspace hears
// of its own.
import { Marks } from "./reactive.ts";
import { startedBy } from "./chat-stage.ts";
import * as decisions from "./decisions.ts";
import * as format from "./format.ts";
import { t } from "./i18n.ts";
import { localId } from "./ids.ts";
import { encode } from "./ops.ts";
import * as present from "./present.ts";
import { arr as arrU, get as getU } from "./util.ts";
import type { Workspace, Workspaces } from "./workspace.ts";
import { isStationAuthor } from "./titles.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

/// How many notices a workspace holds, and the plain topic.
export const KEEP = 50;
/// How long a notice's body may be, in characters.
export const BODY = 140;

/// How a row stood when last looked at. `told`: the message its agent's need without a card asks with (its `need`) that
/// was last told, or there when first looked at: one that still waits is not told again.
type Seen = { state: string | null; seq: number; decision: number | null; pending: boolean; told: number | null };

/// What a workspace has heard of its chats: how the rows that changed this run stood when last looked at.
type Heard = { seen: Map<string, Map<string, Seen>>; items: J[]; loaded: boolean };

/// A row that changed: as it was and as it is (undefined: not there).
export type Changed = { id: string; before: J | undefined; after: J | undefined };

/// What notices read the rows with.
export type NoticesEnv = {
  workspaces: Workspaces;
  members: (workspace: string) => J[];
  slackUsers: (station: string) => string[];
  emailOf: (workspace: string) => string | null;
  now: () => number;
  stationNameOf?: (station: string) => string | null;
  load?: (workspace: string) => J[];
  save?: (workspace: string, items: J[]) => void;
};

export class Notices {
  readonly #env: NoticesEnv;
  /// What reads the notices (`value`) is made again as new ones are noticed.
  readonly #seen = new Marks();

  constructor(env: NoticesEnv) {
    this.#env = env;
  }

  #heard(w: Workspace): Heard {
    const h = w.part<Heard>("heard", () => ({ seen: new Map(), items: [], loaded: false }));
    if (!h.loaded) {
      h.loaded = true;
      if (this.#env.load !== undefined) {
        const kept = this.#env.load(w.id);
        if (kept.length > 0) h.items.push(...kept.slice(Math.max(kept.length - KEEP, 0)));
      }
    }
    return h;
  }

  /// Appends a system notice (`billed` / `connect_error` / `profile_login` / `invite`) into the workspace's ring buffer.
  recordSystem(notice: J): J {
    const ws = typeof get(notice, "workspace") === "string" ? notice.workspace : "";
    if (ws === "") return structuredClone(notice);
    const its = this.#env.workspaces.of(ws);
    const items = this.#heard(its).items;
    items.push(notice);
    while (items.length > KEEP) items.shift();
    this.#env.save?.(ws, items);
    this.#seen.touch();
    return structuredClone(notice);
  }

  /// A workspace's notices; with none given, every workspace's, the latest KEEP.
  value(workspace: string | null): J {
    this.#seen.read();
    if (workspace !== null) {
      const w = this.#env.workspaces.of(workspace);
      return { items: structuredClone(this.#heard(w).items) };
    }
    const all = this.#env.workspaces.all().flatMap((w) => structuredClone(this.#heard(w).items));
    const n = (v: J) => {
      const id = typeof v.id === "string" ? v.id.replace(/^n+/, "") : "";
      return /^[0-9]+$/.test(id) ? Number(id) : 0;
    };
    all.sort((a, b) => n(a) - n(b));
    return { items: all.slice(Math.max(all.length - KEEP, 0)) };
  }

  /// Forgets the stations no longer kept in sync (`stations`: those that are).
  keep(stations: string[]): void {
    for (const w of this.#env.workspaces.all()) {
      const seen = this.#heard(w).seen;
      for (const station of [...seen.keys()]) if (!stations.includes(station)) seen.delete(station);
    }
  }

  /// Rows of a station that changed (`first`: its rows read for the first time, where it starts from): what is worth
  /// telling is noticed, in its workspace, and answered.
  changed(station: string, rows: Changed[], first: boolean): J[] {
    const added: J[] = [];
    const its = this.#env.workspaces.ofStation(station);
    const heard = this.#heard(its);
    let seenHere = heard.seen.get(station);
    if (!seenHere) {
      seenHere = new Map();
      heard.seen.set(station, seenHere);
    }
    const workspace = station.includes("/") ? station.slice(0, station.indexOf("/")) : "";
    const email = this.#env.emailOf(workspace);
    const me = { id: email, email };
    const members = this.#env.members(workspace);
    const slackUsers = this.#env.slackUsers(station);
    for (const change of rows) {
      const row = change.after;
      if (row === undefined) {
        seenHere.delete(change.id);
        continue;
      }
      const old = seenHere.get(change.id) ?? (change.before !== undefined ? seen(change.before) : undefined);
      const next = seen(row);
      if (next.state === "run") next.pending = old !== undefined && (old.pending || next.seq > old.seq);
      if (old !== undefined) next.told = old.told;
      seenHere.set(change.id, next);
      if (first) continue;
      const found = noticed(row, old, me, slackUsers, members);
      if (found !== null && found[0] === "block") next.told = needSeq(row);
      if (found !== null && get(row, "muted") !== true) added.push(this.#add(its, station, row, found[0], found[1], found[0] === "wait" ? next.decision : next.seq));
    }
    if (added.length > 0) this.#seen.touch();
    return added;
  }

  /// `seq`: the message it is about (the card for `wait`, else the chat's last), which a notification opens the chat at.
  #add(into: Workspace, station: string, row: J, kind: string, body: string, seq: number | null): J {
    const at = station.indexOf("/");
    const [workspace, id] = at >= 0 ? [station.slice(0, at), station.slice(at + 1)] : ["", station];
    const session = typeof get(row, "id") === "string" ? row.id : "";
    const stationName = this.#env.stationNameOf?.(station) ?? null;
    const notice = {
      id: localId("n"),
      kind,
      station,
      workspace,
      stationId: id,
      ...(stationName !== null && stationName !== "" ? { stationName } : {}),
      session,
      thread: get(row, "thread") ?? null,
      seq: seq !== null && seq > 0 ? seq : null,
      title: title(row),
      body,
      tag: `${workspace}/${id}/${session}`,
      url: `/o/${workspace}/${id}/${encode(session)}${seq !== null && seq > 0 ? `?message=${seq}` : ""}`,
      at: Math.trunc(this.#env.now()),
    };
    const items = this.#heard(into).items;
    items.push(notice);
    while (items.length > KEEP) items.shift();
    this.#env.save?.(workspace, items);
    return structuredClone(notice);
  }
}

function seen(row: J): Seen {
  const p = decisions.pending(row);
  const decision = typeof get(p, "seq") === "number" ? p.seq : null;
  return { state: present.rowState(arr(get(row, "agents"))), seq: lastSeq(row), decision, pending: false, told: needSeq(row) };
}

/// The message its agent's need without a card asks with, while it waits for its people (the row's `need`, not let go).
function needSeq(row: J): number | null {
  const need = get(row, "need");
  const n = get(need, "seq");
  return typeof n === "number" && get(need, "dismissed") !== true ? n : null;
}

function lastSeq(row: J): number {
  const s = get(get(row, "last"), "seq");
  return typeof s === "number" && Number.isInteger(s) ? s : 0;
}

/// What a row's change is worth telling its person, and in what words. A chat that is not the viewer's (`mine`: not
/// started by them nor taken part in) tells them only what is put to them: a card or an agent's need that names them as
/// whom it asks (its assignee, the person its station says it answered), and, while one of its agents keeps watch
/// (`watch`), what it asks of them or what went wrong where they started it. Its colleagues' messages and turns done
/// tell them nothing, so a team's chats never flood each member.
function noticed(row: J, thenSeen: Seen | undefined, me: J, slackUsers: string[], members: J[]): [string, string] | null {
  const own = get(row, "mine") === true;
  const watching = !own && present.watches(arr(get(row, "agents")));
  // (a chat of a connect's thread (Slack, Feishu, Comma) is told in its platform as it goes: here only what waits on its
  // person or went wrong for them, as the badge and the attention list count it)
  const connected = get(row, "connect") !== undefined && row.connect !== null;
  // (a chat an agent leads tells its leader, not its people: decisions.led)
  if (decisions.led(row)) return null;
  const now = seen(row);
  const then = thenSeen ?? { state: null, seq: 0, decision: null, pending: false, told: null };
  const by = present.lastBy(row, me, slackUsers, members);
  const mine = get(by, "mine") === true;
  const card = decisions.ofRow(row);
  // (what it asks is told only to whom it asks: its assignee, else whoever started it, where it names one;
  // chat-stage.ts needsViewer)
  const asked = decisions.asked(row);
  const decider = asked === null ? null : decisions.decider(asked.card, get(row, "creator"));
  // (not the viewer's: asked of them by name, or, while it keeps watch, of them as whom it decides (its assignee, else
  // whoever started it); never where it names no one, which in a chat of theirs is theirs: decisions.forViewer)
  const named = asked === null ? null : decisions.named(asked.card);
  const asksMe = own
    ? decider === null || present.isViewer(me, decider, slackUsers)
    : watching
      ? decider !== null && present.isViewer(me, decider, slackUsers)
      : named !== null && present.isViewer(me, named, slackUsers);
  if (card !== null && now.decision !== null && now.decision !== then.decision) {
    if (!asksMe) return null;
    const text = typeof get(get(card, "message"), "text") === "string" ? card.message.text : "";
    const line = decisions.line(text);
    const cut = line.indexOf(" · ");
    const shown = cut >= 0 && line.slice(0, cut) === t("core-logic.decisions.line.empty") ? line.slice(cut + 3) : line;
    return ["wait", body("wait", "", shown)];
  }
  const last = get(row, "last");
  const hasLast = last !== null && typeof last === "object" && !Array.isArray(last);
  let text = hasLast ? format.cleanText(format.plainText(typeof last.text === "string" ? last.text : "")) : "";
  if (text === "" && hasLast) text = t("core-misc.notice.file");
  const byName = typeof get(by, "name") === "string" ? by.name : "";
  // Blocked on what it asks that waits for them and was not told yet: not on an ask told before (woken by a job between,
  // it ends blocked on it again), nor on one answered since (nothing waits for them).
  if (now.state === "block" && card === null && now.told !== null && now.told !== then.told) {
    if (!asksMe) return null;
    let need: string | null = null;
    for (const a of arr(get(row, "agents"))) {
      if (present.sessionStatus(a) !== "block") continue;
      const n = get(get(a, "lastTurn"), "need");
      if (typeof n === "string" && n.trim() !== "") {
        need = n.trim();
        break;
      }
    }
    return ["block", need !== null ? body("block", "", need) : body("block", byName, text)];
  }
  const fresh = now.seq > then.seq;
  const kind = get(by, "kind");
  // A failure's first paragraph: what it means (what failed said, under it, is for the chat).
  if (fresh && isStationAuthor(kind) && text.startsWith("⚠️")) {
    // (told to whoever started it, as it goes wrong for them alone: chat-stage.ts failedForViewer; of a chat not
    // theirs, only while it keeps watch)
    if (!startedBy(row, me) || (!own && !watching)) return null;
    const first = format.cleanText(format.plainText(String(last.text).split("\n\n")[0]!));
    return ["failed", body("failed", "", first.slice("⚠️".length).trim())];
  }
  if (connected || !own) return null;
  const unread = get(row, "unread") === true;
  if (!unread || !(fresh || then.pending) || mine || now.state === "run" || !hasLast) return null;
  const k = kind === "agent" ? "done" : kind === "person" ? "message" : null;
  if (k === null) return null;
  return [k, body(k, byName, text)];
}

/// A notice's body, as still.fail cloud words a push the same: one line, cut short.
export function body(kind: string, by: string, text: string): string {
  const words = format.splitWhitespace(text).join(" ");
  let line: string;
  if (kind === "block") line = t("core-misc.notice.block", { text: words });
  else if (kind === "wait") line = t("core-misc.notice.wait", { text: words });
  else if (kind === "failed") line = t("core-misc.notice.failed", { text: words });
  else if (by !== "") line = `${by}: ${words}`;
  else line = words;
  return cut(line.replace(/[ ·:]+$/, ""), BODY);
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

function title(row: J): string {
  const v = get(row, "title");
  const words = typeof v === "string" ? format.splitWhitespace(v).join(" ") : "";
  return words !== "" ? words : t("core-misc.notice.untitled");
}
