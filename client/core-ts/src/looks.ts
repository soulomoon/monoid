// What the clients show of the stations and their links: the stations' glyph and its line, what a list
// with no rows says instead, how a chat's link is when it is not as it should be, a station's face, a station update.
import { t } from "./i18n.ts";
import { bytes as size, relativeTime } from "./format.ts";
import { arr as arrU, get as getU, utf8 } from "./util.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);
const strOf = (v: J, k: string): string => (typeof get(v, k) === "string" ? v[k] : "");

export function glyph(stations: J[], days: J[]): J {
  return glyphOf(
    stations,
    days
      .flatMap((d) => arr(get(d, "items")))
      .filter((i) => get(i, "state") === "run")
      .map((i) => get(i, "station"))
      .filter((s): s is string => typeof s === "string"),
  );
}

/// The glyph of stations, of those whose listed chats have one at work (`running`, their addresses).
export function glyphOf(stations: J[], running: string[]): J {
  const state = (s: J) => strOf(s, "state");
  const online = stations.filter((s) => state(s) === "online");
  const dim = stations.filter((s) => state(s) === "offline" || state(s) === "connecting").length;
  const connecting = stations.filter((s) => state(s) === "connecting").length;
  const failing = stations.filter((s) => state(s) === "error").length;
  const working = online.filter((s) => typeof get(s, "station") === "string" && running.includes(s.station)).length;
  // Asleep only while the device reaches none of them as its own network is down: still.fail cloud not reached alone
  // (its events socket dropping as the network changes) says nothing of the stations, reached without it.
  const asleep = stations.length > 0 && stations.every((s) => state(s) === "offline" && strOf(s, "cause") === "network");
  const n = online.length + dim + failing;
  let summary: string;
  if (n === 1) {
    const name = strOf(stations[0], "name");
    const one = name !== "" ? name : t("core-logic.looks.stations", { n: 1 });
    summary = working > 0 ? t("core-logic.looks.one_working", { name: one }) : one;
  } else summary = working > 0 ? t("core-logic.looks.stations_working", { n, working }) : t("core-logic.looks.stations", { n });
  const label = [t("core-logic.looks.stations", { n }), t("core-logic.looks.online", { n: online.length })];
  if (working > 0) label.push(t("core-logic.looks.working", { n: working }));
  if (connecting > 0) label.push(t("core-logic.looks.connecting", { n: connecting }));
  if (dim > connecting) label.push(t("core-logic.looks.offline", { n: dim - connecting }));
  if (failing > 0) label.push(t("core-logic.looks.failing", { n: failing }));
  // the agents at work on them all, as each station counts its own (`doing`'s `running`)
  const agents = stations.reduce((n, s) => n + (typeof get(s, "running") === "number" ? s.running : 0), 0);
  const now = agents > 0 ? t("core-views.station.running_agents", { n: agents }) : t("core-logic.looks.none_running");
  return { online: online.length, dim, connecting, asleep, failing, working, summary, label: label.join(t("core-logic.looks.sep")), running: agents, now, unit: t("core-logic.looks.running_unit", { n: agents }) };
}

/// What a station is doing, as the stations' card says it under the line of all of them (8 个 agent 正在运行): up,
/// how many of its agents are at work as it counts them (its overview's `counts.running`; 0 while down) or idle, or
/// still connecting until its overview is read; on its way; down, as its link says why.
export function doing(state: string, cause: unknown, overview: J): { running: number; doing: string } {
  if (state === "online") {
    if (overview === undefined || overview === null) return { running: 0, doing: t("core-views.station.connecting") };
    const n = get(get(overview, "counts"), "running");
    const running = typeof n === "number" && n > 0 ? Math.floor(n) : 0;
    return { running, doing: running > 0 ? t("core-logic.looks.station_running", { n: running }) : t("core-views.station.idle") };
  }
  if (state === "connecting") return { running: 0, doing: t("core-views.station.connecting") };
  if (state === "error" || cause === "unreached") return { running: 0, doing: t("core-views.station.unreachable_short") };
  if (cause === "updating") return { running: 0, doing: t("core-views.station.updating_short") };
  if (cause === "network") return { running: 0, doing: t("core-views.station.network") };
  if (cause === "lock") return { running: 0, doing: t("core-views.station.lock_short") };
  return { running: 0, doing: t("core-views.station.offline_short") };
}

export function listNote(stations: J[], any: boolean, loading: boolean, unread: string[], filtered = false): J {
  const is = (s: J, w: string) => get(s, "state") === w;
  if (any) return { reading: false, failing: [], empty: false };
  // A filtered list (unread, mine, watching, hidden, project, tag) with 0 matching rows once at least one station's
  // chats have been read is empty: unreachable or retrying peer stations stay on `trouble` rather than turning the
  // empty filtered state into error pills and skeleton rows.
  if (filtered && stations.some((s) => typeof get(s, "station") === "string" && !unread.includes(s.station))) {
    return { reading: false, text: t("core-logic.looks.reading"), failing: [], empty: true };
  }
  const connecting = stations.some((s) => is(s, "connecting"));
  const failing = loading
    ? []
    : stations
        .filter((s) => is(s, "error") || (is(s, "offline") && typeof get(s, "station") === "string" && unread.includes(s.station)))
        .map((s) => {
          const name = strOf(s, "name");
          const cause = get(s, "cause");
          const text = is(s, "error") || cause === "unreached" ? t("core-logic.looks.failing.retrying", { name }) : cause === "network" ? t("core-logic.looks.failing.network")
            : cause === "lock" ? t("core-logic.looks.failing.lock", { name }) : cause === "updating" ? t("core-logic.looks.failing.updating", { name })
            : t("core-logic.looks.failing.offline", { name });
          return { station: get(s, "station") ?? null, text, message: get(s, "message") ?? null };
        });
  const empty = !loading && !connecting && failing.length === 0;
  const onWay = stations.filter((s) => is(s, "connecting")).map((s) => strOf(s, "name"));
  const text =
    onWay.length === 0 ? t("core-logic.looks.reading") : onWay.length === 1 ? t("core-logic.looks.reading.connecting_one", { name: onWay[0] }) : t("core-logic.looks.reading.connecting", { n: onWay.length });
  return { reading: loading || connecting, text, failing, empty };
}

/// What a view gathered from a workspace's stations still waits on (a ListNote, drawn as every list's first read is:
/// web/ui waiting.tsx, Android ui/Waiting.kt): the stations up whose part is not read yet (`waiting`, by name), those
/// whose part could not be read (`failing`, with why), and whether, all read, there is nothing (`empty`). `waiting` null:
/// the stations themselves are not known yet.
export function waitNote(waiting: string[] | null, failing: { station: string; name: string; message: string }[] = [], empty = false): J {
  if (waiting === null) return { reading: true, text: t("core-logic.looks.wait.stations"), failing: [], empty: false };
  const text =
    waiting.length === 0 ? null : waiting.length === 1 ? t("core-logic.looks.wait.from", { name: waiting[0] }) : t("core-logic.looks.wait.from_many", { n: waiting.length });
  return {
    reading: waiting.length > 0,
    text,
    failing: failing.map((f) => ({ station: f.station, text: t("core-logic.looks.wait.failing", { name: f.name }), message: f.message })),
    empty: waiting.length === 0 && failing.length === 0 && empty,
  };
}

/// A chat's link while it is down or coming back, in words; null while it is up. What is not the station being out of
/// reach is said as what it is, never as 无法连接: its update under way (`cause: "updating"`, busy: it comes back by
/// itself), one side too old for the other (`old`, a 426: which to update), the workspace's safe mode not letting this
/// device in (`cause: "lock"`, with the station's own words of it).
export function linkShown(link: J, name: string): J {
  const said = (key: string, named: string) => (name === "" ? t(key) : t(named, { name }));
  const state = get(link, "state");
  const cause = get(link, "cause");
  const old = get(link, "old");
  // (a side too old before an update under way: the update is the station's own and ends by itself, the 426 is what
  // the person has to act on, and it stands whether or not the station is also updating)
  if (state === "error" && old === "app") return { tone: "trouble", text: said("core-logic.looks.link.oldApp", "core-logic.looks.link.oldApp.named"), detail: null };
  if (state === "error" && old === "station") return { tone: "trouble", text: said("core-logic.looks.link.oldStation", "core-logic.looks.link.oldStation.named"), detail: null };
  if (state !== "online" && cause === "updating") return { tone: "busy", text: said("core-logic.looks.link.updating", "core-logic.looks.link.updating.named") };
  if ((state === "offline" || state === "error") && cause === "lock") {
    const m = strOf(link, "message");
    return { tone: "trouble", text: said("core-logic.looks.link.lock", "core-logic.looks.link.lock.named"), detail: m !== "" ? m : null };
  }
  if (state === "offline" || state === "error") {
    const m = strOf(link, "message");
    let why: string | null = null;
    if (m !== "") {
      const cut = (sep: string): [string, string] | null => {
        const i = m.indexOf(sep);
        return i < 0 ? null : [m.slice(0, i), m.slice(i + sep.length)];
      };
      const down = (s: string) => s.includes("连不上") || s.includes("无法连接") || s.startsWith("Can't reach") || s.startsWith("Couldn't reach");
      const split = cut("：") ?? cut(": ");
      // 无法连接此 station alone says no more than the line does.
      why = split && down(split[0]) ? split[1] : down(m) ? null : m;
    }
    return { tone: "trouble", text: said("core-logic.looks.link.down", "core-logic.looks.link.down.named"), detail: why };
  }
  if (state === "reconnecting" || get(link, "retrying") === true) return { tone: "busy", text: said("core-logic.looks.link.reconnecting", "core-logic.looks.link.reconnecting.named") };
  return null;
}

export function face(online: boolean, overview: J): string {
  const running = get(get(overview, "counts"), "running");
  return !online ? "offline" : typeof running === "number" && running > 0 ? "working" : "idle";
}

export function stationLine(online: boolean, host: J): string {
  const m = strOf(host, "cpuModel");
  return m !== "" ? m : t(online ? "core-logic.looks.station.online" : "core-logic.looks.station.offline");
}

function stripFrontmatter(text: string): string {
  if (text.startsWith("---\n")) {
    const rest = text.slice(4);
    const at = rest.indexOf("\n---");
    if (at >= 0) {
      const after = rest.slice(at + 4);
      return (after.startsWith("\n") ? after.slice(1) : after).trim();
    }
  }
  return text.trim();
}

function whenChangedOf(item: J, now: number, offsetMin: number): string | undefined {
  const at = get(item, "at");
  const by = strOf(item, "by");
  const ago = typeof at === "number" && at > 0 ? relativeTime(at, now, offsetMin) : "";
  const parts = [ago, by].filter((s) => s !== "");
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function memoryDiff(before: string, after: string): [string, string][] {
  if (before === after) return [];
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const out: [string, string][] = [];
  if (pre > 0 && a[pre - 1]!.trim() !== "") out.push([" ", a[pre - 1]!]);
  const removed = a.slice(pre, a.length - suf).filter((l) => l.trim() !== "");
  const added = b.slice(pre, b.length - suf).filter((l) => l.trim() !== "");
  for (const l of removed.slice(0, 2)) out.push(["-", l]);
  for (const l of added.slice(0, 2)) out.push(["+", l]);
  if (out.every(([m]) => m === " ")) return [];
  return out;
}

/// A station's answer as the clients show it: the agents' memory with each skill's text as people read it, what kind it
/// is, when it is read and its pages, the global memory in its parts, and how long each is.
export function answer(method: string, path: string, value: J, now = Date.now(), offsetMin = 0): void {
  if (method !== "GET" || path !== "/memory") return;
  const global = get(value, "global");
  if (global !== null && typeof global === "object") {
    const text = strOf(global, "text");
    const sections = memorySections(text);
    const wc = whenChangedOf(global, now, offsetMin);
    if (wc !== undefined) global.whenChanged = wc;
    if (typeof get(global, "prev") === "string") {
      const prevText = strOf(global, "prev");
      const gd = memoryDiff(prevText.trim(), text.trim());
      if (gd.length > 0) global.diff = gd;
      const prevSections = memorySections(prevText);
      for (const sec of sections) {
        const old = prevSections.find((p) => p.title === sec.title) ?? (prevSections.length === 1 && sections.length === 1 ? prevSections[0] : undefined);
        const sd = memoryDiff(old ? old.text : "", sec.text);
        if (sd.length > 0) {
          sec.diff = sd;
          if (wc !== undefined) sec.whenChanged = wc;
        }
      }
    }
    global.sections = sections;
    global.size = size(utf8(text).length);
  }
  for (const skill of arr(get(value, "skills"))) {
    const text = strOf(skill, "text");
    const description = strOf(skill, "description");
    const project = get(skill, "project") === true;
    skill.body = stripFrontmatter(text);
    const wc = whenChangedOf(skill, now, offsetMin);
    if (wc !== undefined) skill.whenChanged = wc;
    if (typeof get(skill, "prev") === "string") {
      const sd = memoryDiff(stripFrontmatter(strOf(skill, "prev")), skill.body);
      if (sd.length > 0) skill.diff = sd;
    }
    skill.about = project && description.startsWith("项目记忆：") ? description.slice("项目记忆：".length) : description;
    const brief = skill.about.replace(/（[^（）]*）/g, "").replace(/\s*\([^()]*\)/g, "").replace(/\s+/g, " ").trim();
    skill.brief = brief !== "" ? brief : skill.about;
    const files = arr(get(skill, "files")).filter((f) => typeof get(f, "name") === "string");
    let bytes = utf8(skill.body).length;
    for (const f of files) {
      const n = utf8(strOf(f, "text")).length;
      bytes += n;
      f.label = f.name.endsWith(".md") ? f.name.slice(0, -3) : f.name;
      f.size = size(n);
    }
    skill.files = files;
    skill.size = size(bytes);
    // Which part of the list it is under, and what its page and its row say: what kind it is, when it is read (its row's line), its pages to pick between (its
    // SKILL.md, 总览, then each other file).
    skill.group = project ? "project" : get(skill, "builtin") === true ? "builtin" : "skill";
    skill.kindText = t(skill.group === "project" ? "core-logic.memory.kind.project" : skill.group === "builtin" ? "core-logic.memory.kind.builtin" : "core-logic.memory.kind.skill");
    skill.whenText = skill.about !== "" ? skill.about : t("core-logic.memory.no_when");
    skill.line = skill.brief !== "" ? skill.brief : t("core-logic.memory.no_when");
    // Its sharing as its host has it: why a station does not have it, why it is not being shared now, in words.
    const share = get(skill, "share");
    if (share !== null && typeof share === "object") {
      for (const m of arr(get(share, "missing"))) {
        const why = strOf(m, "why");
        m.whyText = t(why === "name" ? "core-logic.memory.share.missing.name" : why === "same-name" ? "core-logic.memory.share.missing.same_name" : "core-logic.memory.share.missing.refused");
      }
      const unread = strOf(share, "unread");
      if (unread !== "") share.unreadText = t(unread === "too-large" ? "core-logic.memory.share.too_large" : "core-logic.memory.share.unreadable");
    }
    // The copies kept beside it (SKILL.conflict-<station>.md, only where there are any): which station's each is, how
    // long, what it changes of the whole SKILL.md (front matter too), and its text as people read it.
    for (const c of arr(get(skill, "conflicts"))) {
      const name = strOf(c, "name");
      const theirs = strOf(c, "text");
      c.source = name.startsWith("SKILL.conflict-") && name.endsWith(".md") ? name.slice("SKILL.conflict-".length, -".md".length) : name;
      c.size = size(utf8(theirs).length);
      c.diff = memoryDiff(text, theirs);
      c.body = stripFrontmatter(theirs);
    }
    skill.pages = [
      { key: "", label: t("core-logic.memory.overview"), text: skill.body !== "" ? skill.body : t("core-logic.memory.empty") },
      ...files.map((f) => ({ key: f.name, label: f.label, size: f.size, text: strOf(f, "text") !== "" ? strOf(f, "text") : t("core-logic.memory.empty") })),
    ];
  }
}

/// The global memory by its `##` headings (none inside a fenced block): what is before the first, without the page's
/// own `#` title, is 开头 (the whole of it, 全文, when there are none); each says how many points it has.
export function memorySections(text: string): J[] {
  const parts: { title: string; lines: string[] }[] = [];
  let lead: string[] = [];
  let title: string | null = null;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^## /.test(line)) {
      parts.push({ title: line.slice(3).trim(), lines: [] });
      continue;
    }
    if (parts.length > 0) parts[parts.length - 1]!.lines.push(line);
    else if (!fenced && title === null && /^# /.test(line) && lead.every((l) => l.trim() === "")) title = line.slice(2).trim();
    else lead.push(line);
  }
  const before = lead.join("\n").trim();
  if (before !== "") parts.unshift({ title: t(parts.length > 0 ? "core-logic.memory.lead" : "core-logic.memory.whole"), lines: lead });
  return parts.map((p) => {
    const body = p.lines.join("\n").trim();
    let points = 0;
    let inFence = false;
    for (const line of p.lines) {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      else if (!inFence && /^([-*+]|\d+[.)]) /.test(line)) points += 1;
    }
    return { title: p.title, text: body, note: points > 0 ? t("core-logic.memory.points", { n: points }) : size(utf8(body).length) };
  });
}

/// The outbox as its station's update leaves it (`notice`, stationUpdate's): what has not reached the station waits for
/// the update to finish, said under it (`waits`) in place of 正在发送.
export function outboxWaits(outbox: J[], notice: J): J[] {
  if (get(notice, "tone") !== "busy") return outbox;
  return outbox.map((e) => (get(e, "state") === "sending" && (get(e, "seq") === undefined || get(e, "seq") === null) ? { ...e, waits: t("core-logic.looks.update.waits") } : e));
}

/// Whether an entry of the outbox may be the station's already: its POST went out and no answer came (`queued` false,
/// failed as its station was not reached). Taken back here it would not be unsaid there, so it is only sent again, once
/// by its idempotency key: deleted (calls.ts chatDiscard) or held to be taken back (`outboxHeld`) it is not.
export function outboxUnsure(e: J): boolean {
  return get(e, "queued") === false && get(e, "unreached") === true && get(e, "state") === "failed" && get(e, "final") !== true;
}

/// The outbox as it is shown: what may be the station's already says so (`unsure`: 重试 under it, no 删除).
export function outboxShown(outbox: J[]): J[] {
  return outbox.some(outboxUnsure) ? outbox.map((e) => (outboxUnsure(e) ? { ...e, unsure: true } : e)) : outbox;
}

/// The outbox while its station is taken for down: what failed as the station was not reached (and is sent once it is:
/// calls.ts `stationBack`) waits for it, said under it (`waits`) in place of 未发送; what the station refused stays failed.
/// One whose POST never started may still be taken back (`held`: edited or deleted before it goes), not one that may be
/// the station's already (`outboxUnsure`).
export function outboxHeld(outbox: J[]): J[] {
  return outbox.map((e) => {
    if (get(e, "state") !== "failed" || get(e, "unreached") !== true || get(e, "final") === true) return e;
    const { error: _error, errorCode: _errorCode, ...rest } = e as Record<string, unknown>;
    const { unsure: _unsure, ...left } = rest;
    return { ...left, state: "sending", waits: t("core-logic.looks.outbox.held"), ...(!outboxUnsure(e) ? { held: true } : {}) };
  });
}

/// The line over a chat's composer while its station is taken for down: why, and that what is sent goes once it is
/// reached.
export function offlineNote(link: J, name: string): string {
  const cause = get(link, "cause");
  // Refused for a security mode: why, as the station's refusal says it.
  if (cause === "lock" && typeof get(link, "message") === "string") return t("core-logic.looks.offline.lock", { name: name === "" ? "station" : name, reason: get(link, "message") });
  const key = cause === "network" ? "core-logic.looks.offline.network" : cause === "unreached" ? "core-logic.looks.offline.unreached"
    : cause === "updating" ? "core-logic.looks.offline.updating" : "core-logic.looks.offline.station";
  return name === "" ? t(key, { name: "station" }) : t(key, { name });
}

/// What each stage of a chat's hand-over (the station's `HandoverStage`, `move.chats[].stage`) says over its composer.
/// Its files go in two rounds (`gather`, `lacking`, `put`: what the other lacks found and sent): the first while its chat
/// is not held, the last of the changes once it is (`held`). A stage not here (a newer station's) says none.
function stageWords(stage: string, held: boolean): string | null {
  switch (stage) {
    case "begin":
      return t("core-logic.looks.moving.stage.begin");
    case "gather":
    case "lacking":
    case "put":
      return held ? t("core-logic.looks.moving.stage.syncHeld") : t("core-logic.looks.moving.stage.sync");
    case "place":
      return t("core-logic.looks.moving.stage.place");
    case "turn":
      return t("core-logic.looks.moving.stage.turn");
    case "rows":
      return t("core-logic.looks.moving.stage.rows");
    case "prune":
      return t("core-logic.looks.moving.stage.prune");
    case "counts":
      return t("core-logic.looks.moving.stage.counts");
    case "show":
      return t("core-logic.looks.moving.stage.show");
    default:
      return null;
  }
}

/// How far the stage under way is (`move.chats[].progress`), as the station measured it: whole numbers, `done` of a
/// `total` above none, in bytes or files; anything else (none, a guess, a unit not known) says none.
function movingProgress(p: J): J {
  const done = getU(p, "done");
  const total = getU(p, "total");
  const unit = getU(p, "unit");
  if (typeof done !== "number" || typeof total !== "number" || !Number.isSafeInteger(done) || !Number.isSafeInteger(total)) return null;
  if (total <= 0 || done < 0 || done > total || (unit !== "bytes" && unit !== "files")) return null;
  const text = unit === "bytes" ? `${size(done)} / ${size(total)}` : t("core-logic.looks.moving.files", { done: String(done), total: String(total) });
  return { done, total, unit, text };
}

/// A chat going to another station now, as its station's overview says (`move.chats`: each its sessions, where it goes,
/// whether it is held yet, the stage under way, how far it is, whether it was asked to stop) and the chat's sessions are
/// `keys`: where it goes, what its composer says in its place (`text`), and what it is doing now (`detail`), with how
/// far (`progress`, the chat's page alone: `brief` leaves it out of a list's row, which moves with each byte
/// otherwise); none where it goes nowhere. `named`: what the workspace calls a station by its id (the overview's name
/// where it has none, its id's start where neither has one). `offline`: its station is not reached now, so what it
/// last said may be past: being confirmed, nothing of how far.
export function movingOf(chats: J, keys: string[], named: (id: string) => string, o: { offline?: boolean; checking?: boolean; brief?: boolean } = {}): J {
  const mine = keys.filter((k) => k !== "");
  const going = (arrU(chats) ?? []).find((c) => (arrU(getU(c, "sessions")) ?? []).some((k) => mine.includes(k as string)));
  if (going === undefined) return null;
  const id = typeof getU(going, "to") === "string" ? (getU(going, "to") as string) : "";
  const given = typeof getU(going, "toName") === "string" ? (getU(going, "toName") as string) : "";
  const listed = named(id);
  const to = listed !== "" && listed !== id ? listed : given !== "" ? given : id.slice(0, 12);
  const held = getU(going, "held") === true;
  const stage = getU(going, "stage");
  // (how far only of a stage known and going on: none while being confirmed, stopping, or of a stage not known)
  const staged = typeof stage === "string" ? stageWords(stage, held) : null;
  const confirming = o.offline === true || o.checking === true;
  const stopping = !confirming && getU(going, "stopping") === true;
  const detail = o.offline ? t("core-logic.looks.moving.confirming") : o.checking ? t("core-logic.looks.moving.checking") : stopping ? t("core-logic.looks.moving.stopping") : staged;
  const progress = confirming || stopping || staged === null || o.brief === true ? null : movingProgress(getU(going, "progress"));
  return {
    to,
    text: t("core-logic.looks.moving", { station: to }),
    held,
    ...(detail !== null ? { detail } : {}),
    ...(progress !== null ? { progress } : {}),
  };
}

/// A chat whose move this device asked for and its station took (`move.start` of its item), before the station's
/// overview says it moves (`movingOf`'s none): where it goes, its composer shut as it will be, saying it was asked.
export function movingAsked(to: string, offline: boolean, checking = false): J {
  return {
    to,
    text: t("core-logic.looks.moving", { station: to }),
    held: false,
    detail: offline ? t("core-logic.looks.moving.confirming") : checking ? t("core-logic.looks.moving.checking") : t("core-logic.looks.moving.asked"),
  };
}

/// A station's move part as a list reads it (`movingOf`'s `brief`): each chat going without how far it is, so a list
/// is made again only as a chat starts or ends moving, its stage or what it was asked changes, never with each byte.
/// The part itself where none of it says how far.
export function moveListed(move: J): J {
  const chats = arrU(getU(move, "chats"));
  if (chats === undefined || !chats.some((c) => getU(c, "progress") !== undefined)) return move;
  return { ...move, chats: chats.map((c) => {
    if (getU(c, "progress") === undefined) return c;
    const { progress: _progress, ...rest } = c as Record<string, unknown>;
    return rest;
  }) };
}

/// A chat's latest failed or refused move to another station (`move.failed`), matching any session in `keys` and newer
/// than `dismissedAt` (per-session lookup); null when none matches or already dismissed.
export function moveFailedOf(failed: J, keys: string[], named: (id: string) => string, dismissedAt: (session: string) => number = () => 0): J {
  const mine = keys.filter((k) => k !== "");
  if (mine.length === 0) return null;
  let best: { to: string; toName: string; error: string; at: number; sessions: string[] } | null = null;
  for (const item of arrU(failed) ?? []) {
    const sessions = (arrU(getU(item, "sessions")) ?? []).filter((k): k is string => typeof k === "string" && k !== "");
    if (!sessions.some((k) => mine.includes(k))) continue;
    const at = getU(item, "at");
    const error = typeof getU(item, "error") === "string" ? (getU(item, "error") as string) : "";
    if (typeof at !== "number" || at <= 0 || error === "") continue;
    if (best !== null && at <= best.at) continue;
    const id = typeof getU(item, "to") === "string" ? (getU(item, "to") as string) : "";
    const given = typeof getU(item, "toName") === "string" ? (getU(item, "toName") as string) : "";
    const listed = named(id);
    const toName = listed !== "" && listed !== id ? listed : given !== "" ? given : id.slice(0, 12);
    best = { to: id, toName, error, at, sessions };
  }
  if (best === null) return null;
  let cutoff = 0;
  for (const k of mine) cutoff = Math.max(cutoff, dismissedAt(k));
  for (const k of best.sessions) cutoff = Math.max(cutoff, dismissedAt(k));
  if (best.at <= cutoff) return null;
  return { to: best.to, toName: best.toName, error: best.error, at: best.at };
}

/// Shortcuts can install a release. Only Settings can confirm replacing a local build.
export function canUpdateStation(software: unknown): boolean {
  return get(software, "updatable") === true && get(software, "overridden") !== true;
}

/// Whether a station's software waits on conditions of its own before it updates itself (its overview's `autoWhen`,
/// e.g. `until <time>`: `software.update` with `wait`, which turns `auto` off and puts it back after): auto-update is
/// the station's own then, not off, so neither its newer release nor `software.auto` is offered for it.
export function hasAutoWhen(software: unknown): boolean {
  const when = get(software, "autoWhen");
  return Array.isArray(when) && when.some((w) => typeof w === "string" && w !== "");
}

/// Kept overview progress survives a handover's disconnected interval. No update is inferred from a disconnect.
/// `name` is the station's as its workspace has it, so people can tell which one it is.
export function stationUpdate(overview: J, chat: J, dismissed: string | null, open: boolean, manager: boolean, name = ""): J {
  const update = arr(get(overview, "updates")).find((v) => get(v, "id") === "station");
  if (update === undefined) return null;
  const linkState = get(get(chat, "link"), "state");
  const offline = typeof linkState === "string" && linkState !== "online";
  const station = name !== "" ? name : "station";
  const from = typeof update.version === "string" ? update.version : null;
  const to = typeof update.latest === "string" && update.latest !== from ? update.latest : null;
  const said = { station, from, to };
  if (update.state === "updating") {
    const sending = arr(get(chat, "outbox")).some((e) => get(e, "state") === "sending" && (get(e, "seq") === undefined || get(e, "seq") === null));
    const progress = offline ? t("core-logic.looks.update.reconnecting") : typeof update.progress === "string" ? update.progress : t("core-logic.looks.update.preparing");
    const detail = sending ? t("core-logic.looks.update.sending", { progress }) : progress;
    const percent = !offline && typeof update.percent === "number" ? Math.max(0, Math.min(100, update.percent)) : null;
    return { tone: "busy", label: t("core-logic.looks.update.updating"), text: t("core-logic.looks.update.updating.text", { name: station }), detail, ...said, percent, open, canUpdate: false, dismissible: false };
  }
  if (update.state === "failed") {
    const detail = typeof update.message === "string" ? update.message : t("core-logic.looks.update.retry");
    return { tone: "trouble", label: t("core-logic.looks.update.failed"), text: t("core-logic.looks.update.failed.text", { name: station }), detail, ...said, open, canUpdate: manager && !offline && canUpdateStation(update), dismissible: false };
  }
  if (update.newer === true && canUpdateStation(update) && !hasAutoWhen(update)) {
    const version = typeof update.latest === "string" ? `${typeof update.channel === "string" ? update.channel : ""}:${update.latest}` : null;
    if (version !== null && version === dismissed) return null;
    const detail = update.auto === true && update.idleOnly === true ? t("core-logic.looks.update.idle") : manager ? t("core-logic.looks.update.now") : t("core-logic.looks.update.admin");
    return { tone: "notice", label: t("core-logic.looks.update.newer"), text: t("core-logic.looks.update.newer.text", { name: station }), detail, ...said, version, open, canUpdate: manager && !offline, dismissible: version !== null };
  }
  return null;
}
