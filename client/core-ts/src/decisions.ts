// Cards: what an agent's post asks people to answer it with (options to pick from, or a field to write
// in), for the viewer: a row's card and line (待处理 · …), how each card in a chat's messages stands, the options in the
// order they are shown (the recommended one last). Dismissing one is kept by the station for the viewer.
import * as format from "./format.ts";
import { current as lang, t } from "./i18n.ts";
import * as present from "./present.ts";
import { aboutText, describeText, howText } from "./vault-words.ts";
import { arr as arrU, equal, get as getU, isObject, sharedValue, str, u64 } from "./util.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);
const trimmed = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/// Which of the station's own approval cards `card` is (an MCP server change, a station's retirement, moving all of a
/// station), or null: their options are the station's words, said again here in the viewer's language.
export function systemCardKind(card: J): "mcpServer" | "retire" | "move" | null {
  if (isObject(get(card, "mcpServer"))) return "mcpServer";
  if (isObject(get(card, "retire"))) return "retire";
  if (isObject(get(card, "move"))) return "move";
  return null;
}

/// Which option of a station approval card `rawOpt` is: its id, or on a card from before ids (two closing options, one
/// recommended) the recommended one confirming. Null for any other card or option.
export function systemOptionId(card: J, rawOpt: J, allOptions: J[]): "confirm" | "decline" | null {
  if (systemCardKind(card) === null || get(rawOpt, "action") !== "close") return null;
  const id = trimmed(get(rawOpt, "id"));
  if (id === "confirm" || id === "decline") return id;
  if (id !== null) return null;
  const closing = allOptions.filter((o) => isObject(o) && get(o, "action") === "close" && trimmed(get(o, "label")) !== null);
  if (closing.length !== 2 || closing.filter((o) => get(o, "recommended") === true).length !== 1 || !closing.includes(rawOpt)) return null;
  return get(rawOpt, "recommended") === true ? "confirm" : "decline";
}

/// A station approval card's option in the viewer's language (the station posted it in its own), or null.
export function localizeSystemOption(card: J, rawOpt: J, allOptions: J[]): { label: string; detail: string } | null {
  const id = systemOptionId(card, rawOpt, allOptions);
  if (id === null) return null;
  let prefix: string;
  let declineDetail: string;
  switch (systemCardKind(card)) {
    case "mcpServer":
      prefix = "station.mcp.card";
      declineDetail = `${prefix}.declineDetail`;
      break;
    case "move":
      prefix = "station.move.card";
      declineDetail = `${prefix}.declineDetail`;
      break;
    case "retire": {
      const kind = str(get(get(card, "retire"), "kind"));
      if (kind === "start") prefix = "station.retire.card.start";
      else if (kind === "hand_over") prefix = "station.retire.card.handOver";
      else return null;
      declineDetail = "station.retire.card.declineDetail";
      break;
    }
    default:
      return null;
  }
  return id === "confirm"
    ? { label: t(`${prefix}.confirm`), detail: t(`${prefix}.confirmDetail`) }
    : { label: t(`${prefix}.decline`), detail: t(declineDetail) };
}

/// The answers an options card offers, as shown: labelled ones, the recommended moved last for single-select
/// (original order kept when `card.multiple === true`). Given the card, a station approval card's options are in the
/// viewer's language.
export function optionsShown(options: J, card?: J): J[] {
  const raw = arr(options);
  const all: J[] = [];
  for (const o of raw) {
    const label = trimmed(get(o, "label"));
    if (label === null) continue;
    const said = card === undefined ? null : localizeSystemOption(card, o, raw);
    const shown: J = { label: trimmed(said?.label) ?? label };
    const detail = trimmed(said?.detail) ?? trimmed(get(o, "detail"));
    if (detail !== null) shown.detail = detail;
    if (get(o, "recommended") === true) shown.recommended = true;
    // Answered with, the card closes without a message from the viewer (decision.close): an app has nothing come in for it.
    if (get(o, "action") === "close") shown.closes = true;
    all.push(shown);
  }
  if (get(card, "multiple") === true) return all;
  return [...all.filter((o) => o.recommended === undefined), ...all.filter((o) => o.recommended !== undefined)];
}

/// The most answers, and the longest one, a card may have to be answered in 待处理's row (`quickOptions`).
export const QUICK_MOST = 4;
export const QUICK_LONGEST = 24;
/// The longest an answer's `detail` is said in 待处理's row (`quickOptions`' `details`), in UTF-16 units: what it would do,
/// read before it is pressed there; whole on the card, in its chat.
export const QUICK_DETAIL = 60;
/// How many of a workspace's 待处理 carry their answers, the first as it lists them: what a page of it shows, the rest
/// answered as they come up or in their chat, so the marks the app holds whole keep to their bar (each answer's
/// detail beside it at most `QUICK_DETAIL`: 6 × 4 × 60 units at most).
export const QUICK_ITEMS = 6;

/// A detail as 待处理's row says it: at most `QUICK_DETAIL` UTF-16 units, cut short with "…" and never between the two
/// halves of a character (pion `quick_detail`).
export function quickDetail(detail: string): string {
  if (detail.length <= QUICK_DETAIL) return detail;
  let end = QUICK_DETAIL - 1;
  const c = detail.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return detail.slice(0, end) + "…";
}

/// A card's answers in 待处理's row (`quickOptions`) and, where any says more of itself, each one's detail.
export type Quick = { labels: string[]; details?: string[] };

/// A card's answers as 待处理 offers them in its row (`MarkItem.options`), or null where it is answered in its chat: an
/// agent's own options card (none of a station's approvals, nor an ask of a vault item, a password, a sign-in, a phone,
/// a rig or a plugin) of 1 to `QUICK_MOST` labelled answers each at most `QUICK_LONGEST` long, as its chat shows them
/// (`optionsShown`: the recommended last). Where any says more of itself (a `detail`: what it would do), `details`
/// says each one's (`quickDetail`, "" for one that says none), so it is read before it is pressed
/// (`MarkItem.optionDetails`).
export function quickOptions(card: J): Quick | null {
  if (kind(card) !== "options" || get(card, "multiple") === true || systemCardKind(card) !== null) return null;
  for (const ask of ["vault", "password", "signin", "adb", "rig", "plugin"]) if (isObject(get(card, ask))) return null;
  const shown = optionsShown(get(card, "options"));
  if (shown.length === 0 || shown.length > QUICK_MOST) return null;
  const labels: string[] = [];
  const details: string[] = [];
  let said = false;
  for (const o of shown) {
    if (o.label.length > QUICK_LONGEST) return null;
    labels.push(o.label);
    const detail = typeof o.detail === "string" ? quickDetail(o.detail) : "";
    if (detail !== "") said = true;
    details.push(detail);
  }
  return said ? { labels, details } : { labels };
}

export function kind(card: J): string {
  return str(get(card, "type")) ?? "";
}

function optionsCard(options: J): J {
  return { type: "options", options: options ?? null };
}

export function ofMessage(m: J): J | null {
  const card = get(m, "card");
  if (card !== undefined && typeof get(card, "type") === "string") return structuredClone(card);
  if (isObject(card) && isObject(get(card, "password"))) return { type: "password", ...structuredClone(card) };
  const options = get(m, "options");
  return Array.isArray(options) && options.length > 0 ? optionsCard(structuredClone(options)) : null;
}

/// A card as the clients show it (`MessageCard`).
export function cardShown(card: J): J {
  const v: J = { type: kind(card) };
  for (const field of ["assignee", "assigneeText"]) if (get(card, field) !== undefined) v[field] = card[field];
  // An agent's request for a vault item: its id, for an app to approve it.
  const request = trimmed(get(get(card, "vault"), "request"));
  if (request !== null) v.vault = request;
  const ask = vaultAsk(get(card, "vault"));
  if (ask !== null) v.vaultAsk = ask;
  // An agent's request for a third-party password manager item (station/src/passwords/).
  const pw = passwordAsk(get(card, "password"));
  if (pw !== null) v.passwordAsk = pw;
  // An agent's ask to sign in to a site ( 登录态): which, why, on which tab, how it goes.
  const signin = signinAsk(get(card, "signin"));
  if (signin !== null) v.signinAsk = signin;
  // An agent's request for its person's phone: what it asks, and once decided, how.
  const phone = phoneAsk(get(card, "adb"));
  if (phone !== null) v.phoneAsk = phone;
  // An agent's request for a rig of the workspace: which, why, for how long, and once its person decided, how.
  const rig = rigAsk(get(card, "rig"));
  if (rig !== null) v.rigAsk = rig;
  // An agent's ask to install a plugin, or to have one approved again: which, and once decided, how.
  const plugin = pluginAsk(get(card, "plugin"));
  if (plugin !== null) v.pluginAsk = plugin;
  if (kind(card) === "options") {
    v.options = optionsShown(get(card, "options"), card);
    if (get(card, "multiple") === true) v.multiple = true;
  } else if (kind(card) === "text") {
    const p = trimmed(get(card, "placeholder"));
    if (p !== null) v.placeholder = p;
  } else if (kind(card) === "login") {
    // A login a person finishes from the card: its id, and its station when another's.
    const login = trimmed(get(card, "login"));
    const station = trimmed(get(card, "station"));
    if (login !== null) v.login = login;
    if (station !== null) v.station = station;
  }
  return v;
}

/// A card's fields that stand for an ask living beyond its post (inMessages: one card on screen for each).
const LIVE_ASK_FIELDS = ["login", "station", "vault", "vaultAsk", "passwordAsk", "signinAsk", "phoneAsk", "rigAsk", "pluginAsk"];

/// Which ask living beyond its post a shown card is (cardShown's), or null: the same one twice is one ask.
function liveAsk(s: J): string | null {
  if (s.login !== undefined) return `login ${s.station ?? ""} ${s.login}`;
  if (s.vault !== undefined) return `vault ${s.vault}`;
  if (s.passwordAsk !== undefined) return `password ${s.passwordAsk.request}`;
  if (s.signinAsk !== undefined) return `signin ${s.signinAsk.id}`;
  if (s.phoneAsk !== undefined) return `phone ${s.phoneAsk.request}`;
  if (s.rigAsk !== undefined) return `rig ${s.rigAsk.request}`;
  if (s.pluginAsk !== undefined) return `plugin ${s.pluginAsk.request}`;
  return null;
}

/// A third-party password manager request as its card says it (station/src/passwords/).
function passwordAsk(v: J): J | null {
  const request = trimmed(get(v, "request"));
  const mode = trimmed(get(v, "mode"));
  if (request === null || mode === null) return null;
  const hosts = arr(get(v, "hosts")).filter((h): h is string => typeof h === "string");
  const out: J = {
    request,
    reason: str(get(v, "reason")) ?? "",
    mode,
    hosts,
    howText: howText(mode, hosts),
  };
  const query = trimmed(get(v, "query")) ?? trimmed(get(v, "name"));
  if (query !== null) out.query = query;
  const uri = trimmed(get(v, "uri"));
  if (uri !== null) out.uri = uri;
  const kind = trimmed(get(v, "kind"));
  if (kind !== null) out.kind = kind;
  const command = trimmed(get(v, "command"));
  if (command !== null) out.command = command;
  const timeoutKind = get(get(v, "timeout"), "kind");
  const timeoutSeconds = get(get(v, "timeout"), "seconds");
  if ((timeoutKind === "idle" || timeoutKind === "fixed") && typeof timeoutSeconds === "number") {
    out.timeoutKind = timeoutKind;
    out.timeoutSeconds = timeoutSeconds;
  }
  const outcome = get(v, "outcome");
  const status = trimmed(get(outcome, "status"));
  if (status !== null) out.status = status;
  const scope = trimmed(get(outcome, "scope"));
  if (scope !== null) out.scope = scope;
  const approved = get(outcome, "timeout");
  if ((get(approved, "kind") === "idle" || get(approved, "kind") === "fixed") && typeof get(approved, "seconds") === "number") {
    out.approvedTimeoutKind = get(approved, "kind");
    out.approvedTimeoutSeconds = get(approved, "seconds");
  }
  const matched = get(outcome, "matched");
  const provider = trimmed(get(matched, "provider")) ?? trimmed(get(outcome, "provider"));
  if (provider !== null) out.provider = provider;
  const matchedName = trimmed(get(matched, "name")) ?? trimmed(get(outcome, "matchedName"));
  if (matchedName !== null) out.matchedName = matchedName;
  return out;
}

/// A vault request as its card says it (station/src/vault/secrets.ts): which item, why, the command, how (or, one to
/// keep a secret, what it is); and once decided, how. Null for a card from before it said so (its post's words say it).
function vaultAsk(v: J): J | null {
  const name = trimmed(get(v, "name"));
  const mode = trimmed(get(v, "mode"));
  if (name === null || mode === null) return null;
  const hosts = arr(get(v, "hosts")).filter((h): h is string => typeof h === "string");
  const out: J = { name, reason: str(get(v, "reason")) ?? "", mode, hosts };
  const timeoutKind = get(get(v, "timeout"), "kind");
  const timeoutSeconds = get(get(v, "timeout"), "seconds");
  if ((timeoutKind === "idle" || timeoutKind === "fixed") && typeof timeoutSeconds === "number") {
    out.timeoutKind = timeoutKind;
    out.timeoutSeconds = timeoutSeconds;
  }
  const command = trimmed(get(v, "command"));
  if (command !== null) out.command = command;
  // The station offers sharing the grant with its owner's other chats there (a use only): `mineAsk` where its item is
  // not shared so yet (approving so shares it first).
  if ((get(v, "mine") === true || get(v, "mineAsk") === true) && get(v, "save") === undefined && get(v, "describe") === undefined && get(v, "remove") === undefined && get(v, "browse") === undefined && get(v, "cross") === undefined) {
    out.mine = true;
    if (get(v, "mine") !== true) out.mineAsk = true;
  }
  // Another station its commands run on (or a secret to keep was read on), by name.
  const station = trimmed(get(v, "station"));
  if (station !== null) out.station = station;
  const status = trimmed(get(get(v, "outcome"), "status"));
  if (status !== null) out.status = status;
  const scope = trimmed(get(get(v, "outcome"), "scope"));
  if (scope !== null) out.scope = scope;
  const approved = get(get(v, "outcome"), "timeout");
  if ((get(approved, "kind") === "idle" || get(approved, "kind") === "fixed") && typeof get(approved, "seconds") === "number") {
    out.approvedTimeoutKind = get(approved, "kind");
    out.approvedTimeoutSeconds = get(approved, "seconds");
  }
  // A request to keep a secret (secret_save): what kind, the account it is for, whether the person types it in (or
  // signs in to a service for it: `oauth`).
  const kind = trimmed(get(get(v, "save"), "kind"));
  if (kind !== null) {
    const username = trimmed(get(get(v, "save"), "username"));
    const filename = trimmed(get(get(v, "save"), "filename"));
    const oauth = trimmed(get(get(v, "save"), "oauth"));
    out.save = { kind, ...(username !== null ? { username } : {}), ...(filename !== null ? { filename } : {}), ...(get(get(v, "save"), "typed") === true ? { typed: true } : {}), ...(oauth !== null ? { oauth } : {}) };
  } else if (isObject(get(v, "describe")) && typeof get(get(v, "describe"), "name") === "string") {
    // A request to rename the item or change its about (secret_describe): as they would be, and its about as it was.
    const d = get(v, "describe");
    out.describe = { name: d.name, about: str(d.about) ?? "", wasAbout: str(d.wasAbout) ?? "" };
    out.howText = describeText(name, out.describe);
  } else if (isObject(get(v, "remove"))) {
    // A request to delete the item (secret_delete): its name and why say it all.
    out.remove = true;
  } else if (isObject(get(v, "browse"))) {
    const b = isObject(get(get(v, "outcome"), "browse")) ? get(get(v, "outcome"), "browse") : get(v, "browse");
    const browse: J = {};
    const wsHint = trimmed(get(b, "workspace")) ?? trimmed(get(get(v, "browse"), "workspace"));
    if (wsHint !== null) browse.workspace = wsHint;
    if (typeof get(b, "workspaces") === "number") browse.workspaces = get(b, "workspaces");
    if (typeof get(b, "items") === "number") browse.items = get(b, "items");
    out.browse = browse;
  } else {
    out.howText = howText(mode, hosts);
  }
  const cross = get(v, "cross");
  if (isObject(cross)) {
    const cws = trimmed(get(cross, "workspace"));
    const cwsName = trimmed(get(cross, "workspaceName"));
    const cvaultName = trimmed(get(cross, "vaultName"));
    if (cws !== null && cwsName !== null && cvaultName !== null) {
      out.cross = { workspace: cws, workspaceName: cwsName, vaultName: cvaultName };
    }
  }
  // What a secret to keep is for and how it is used, as the agent said it: said where how it is given would be.
  const about = trimmed(get(v, "about"));
  if (about !== null && out.save !== undefined) out.howText = aboutText(about);
  return out;
}

/// A site's sign-in as its card says it (station/src/vault/signin.ts): its id, site, why, tab, and how it goes.
function signinAsk(v: J): J | null {
  const id = trimmed(get(v, "id"));
  const site = trimmed(get(v, "site"));
  const screen = trimmed(get(v, "screen"));
  if (id === null || site === null || screen === null) return null;
  const out: J = { id, site, reason: str(get(v, "reason")) ?? "", screen };
  const origin = trimmed(get(v, "origin"));
  if (origin !== null) out.origin = origin;
  const farview = get(v, "farview");
  if (typeof farview === "boolean") out.farview = farview;
  const outcome = get(v, "outcome");
  for (const field of ["status", "why", "said", "save", "kept"]) {
    const said = trimmed(get(outcome, field));
    if (said !== null) out[field] = said;
  }
  const keep = get(outcome, "keep");
  if (typeof keep === "boolean") out.keep = keep;
  return out;
}

/// A request for a person's phone as its card says it (station/src/adb/grants.ts): its id, why, and once decided how.
function phoneAsk(v: J): J | null {
  const request = trimmed(get(v, "request"));
  if (request === null) return null;
  const out: J = { request, reason: str(get(v, "reason")) ?? "" };
  for (const field of ["status", "scope", "why", "link", "lasts"]) {
    const said = trimmed(field === "lasts" ? get(v, field) : get(get(v, "outcome"), field));
    if (said !== null) out[field] = said;
  }
  return out;
}

/// A request for a rig as its card says it (station/src/rigs/requests.ts): what its person's device signs to grant it,
/// and once decided how.
function rigAsk(v: J): J | null {
  const request = trimmed(get(v, "request"));
  const rig = trimmed(get(v, "rig"));
  if (request === null || rig === null) return null;
  const text = (field: string) => str(get(v, field)) ?? "";
  const seconds = (t: J) => (typeof get(t, "seconds") === "number" ? get(t, "seconds") : 0);
  const out: J = {
    request, rig, name: text("name"), owner: text("owner"), reason: text("reason"),
    timeoutKind: str(get(get(v, "timeout"), "kind")) ?? "idle", timeoutSeconds: seconds(get(v, "timeout")),
    session: text("session"), chat: text("chat"), title: text("title"), by: text("by"),
  };
  const outcome = get(v, "outcome");
  for (const field of ["status", "why"]) {
    const said = trimmed(get(outcome, field));
    if (said !== null) out[field] = said;
  }
  const device = trimmed(get(v, "device"));
  if (device !== null) {
    out.device = device;
    out.deviceName = text("deviceName");
  }
  const targetStation = trimmed(get(v, "targetStation"));
  if (targetStation !== null) out.station = targetStation;
  if (typeof get(outcome, "delivered") === "boolean") out.delivered = get(outcome, "delivered");
  if (typeof get(outcome, "until") === "number") out.until = get(outcome, "until");
  const granted = get(outcome, "timeout");
  if (str(get(granted, "kind")) !== null && out.status === "granted") {
    out.grantedKind = str(get(granted, "kind"));
    out.grantedSeconds = seconds(granted);
  }
  return out;
}

/// How a plugin ask ended (pion/station-host host_plugins `plugin_asks.status` but `pending`).
const PLUGIN_ASK_ENDS = ["approved", "rejected", "expired", "withdrawn"];

/// UTF-8 bytes of `s`.
const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

/// An agent's ask to install a plugin as its card says it (pion/station-host host_plugins `asks_store.pion`
/// `ask_card`): its id, workspace, kind, plugin, version, name and module's size, and once it ended, how (its
/// `outcome.status`, else its own `status`). Nothing of what the plugin may do: a device reads that of the manifest
/// (`plugin.inspectAsk`). Null where it names no ask, or names one at more bytes than any ask has; a name longer than
/// the card's 64 bytes is left empty.
function pluginAsk(v: J): J | null {
  const request = trimmed(get(v, "request"));
  const pluginId = str(get(v, "pluginId")) ?? "";
  const version = str(get(v, "version")) ?? "";
  const ws = str(get(v, "ws")) ?? "";
  if (request === null || bytesOf(request) > 64 || pluginId === "" || bytesOf(pluginId) > 64 || bytesOf(version) > 64 || bytesOf(ws) > 128) return null;
  const name = str(get(v, "name")) ?? "";
  const size = get(v, "wasmSize");
  const out: J = {
    request, ws, kind: get(v, "kind") === "reapprove" ? "reapprove" : "install", pluginId, version,
    name: bytesOf(name) > 64 ? "" : name, wasmSize: typeof size === "number" && Number.isSafeInteger(size) && size >= 0 && size <= 4194304 ? size : 0,
  };
  const status = trimmed(get(get(v, "outcome"), "status")) ?? trimmed(get(v, "status"));
  if (status !== null && PLUGIN_ASK_ENDS.includes(status)) out.status = status;
  return out;
}

/// Whom a card asks by name (its assignee; an agent's need, the person its station says it answered): none where it
/// names no one, never whoever started its chat (`decider`'s fallback).
export function named(card: J): string | null {
  return trimmed(get(card, "assignee"));
}

/// Who decides a card: its assignee, else whoever started its chat.
export function decider(card: J, creator: J): string | null {
  return trimmed(get(card, "assignee")) ?? trimmed(get(creator, "email")) ?? trimmed(get(creator, "id"));
}

/// Whether an agent leads the row's chat (chat_create `for: "me"`, its station's `opener.led`): what it asks is its
/// leader's to take up, so it waits for no person (the user, 2026-11-15).
export function led(row: J): boolean {
  return get(get(row, "opener"), "led") === true;
}

// Public answers are independent copies. A view reading a frozen row can borrow its nested values.
type Access = "read" | "copy";

function openAsk(d: J): J | null {
  return d !== null && !dismissed(d) ? d : null;
}

function viewerAsk(row: J, me: J, access: Access): J | null {
  if (led(row)) return null;
  const d = openAsk(selectAsk(row, access));
  if (d === null) return null;
  const who = decider(d.card, get(row, "creator"));
  return who !== null && present.isViewer(me, who, []) ? d : null;
}

export function forViewer(row: J, me: J): J | null {
  return viewerAsk(row, me, "copy");
}

/// For workspace marks only. The card belongs to the row and is read-only, including its options.
export function readForViewer(row: J, me: J): { readonly seq: number; readonly card: unknown } | null {
  return viewerAsk(row, me, "read");
}

/// What a chat asks that no one has decided and the viewer has not let go, the oldest first: its card still waiting,
/// else the message one of its agents needs a person with. A station gives one at most.
export function undecided(row: J): J[] {
  const d = openAsk(asked(row));
  return d === null ? [] : [d];
}

/// One of them for the bar above the chat's composer (`ChatView.asks`): the post it is about, whether it is a card
/// (its options are on that post), whether the viewer is the one to decide it, and in a line what is wanted: the
/// agent's need as it said it, else the post's first line.
export function askOf(row: J, d: J, me: J): J {
  const need = arr(get(row, "agents"))
    .map((a) => get(get(a, "lastTurn"), "need"))
    .find((n) => typeof n === "string" && n.trim() !== "");
  const text = typeof need === "string" ? need.trim() : question(str(get(d.message, "text")) ?? "");
  const who = decider(d.card, get(row, "creator"));
  return { seq: d.seq, card: ofRow(row) !== null, mine: !led(row) && who !== null && present.isViewer(me, who, []), text };
}

export function asked(row: J): J | null {
  return selectAsk(row, "copy");
}

function selectAsk(row: J, access: Access): J | null {
  const card = selectCard(row, access);
  if (card !== null) return card;
  const need = get(row, "need");
  if (u64(get(need, "seq")) === undefined || !isObject(get(need, "message"))) return null;
  const v = access === "copy" ? structuredClone(need) : { ...need };
  // (whom its agent asks: the person it answered, as its station says, `decider`; else whoever started the chat)
  const asks = trimmed(get(need, "decider"));
  v.card = asks !== null ? { type: "text", assignee: asks } : { type: "text" };
  return v;
}

export function labelAssignee(card: J, me: J, members: J[], creator: J): J {
  const who = decider(card, creator);
  let text: string;
  if (who !== null) {
    if (present.isViewer(me, who, [])) text = t("core-logic.decisions.assignee.you");
    else {
      const started = creator !== undefined && creator !== null && typeof get(card, "assignee") !== "string" ? str(get(creator, "name")) || null : null;
      text = t("core-logic.decisions.assignee", { name: present.memberName(members, who) ?? started ?? who });
    }
  } else text = t("core-logic.decisions.assignee.none");
  return { ...card, assigneeText: text };
}

export function line(text: string): string {
  const first = firstLine(text);
  return first === "" ? t("core-logic.decisions.line.empty") : t("core-logic.decisions.line", { text: first });
}

function firstLine(text: string): string {
  // Choose the source line before removing marks. An empty heading or list item still needs its trailing space.
  const start = text.trimStart();
  const end = start.indexOf("\n");
  const first = (end < 0 ? start : start.slice(0, end)).replace(/\r$/, "");
  return format.cleanText(format.plainText(first));
}

export function question(text: string): string {
  const first = firstLine(text);
  return first === "" ? t("core-logic.decisions.line.empty") : first;
}

/// The card a row waits on, as its station gives it.
export function ofRow(row: J): J | null {
  return selectCard(row, "copy");
}

function selectCard(row: J, access: Access): J | null {
  const card = get(row, "card");
  if (u64(get(card, "seq")) !== undefined && isObject(get(card, "card"))) return access === "copy" ? structuredClone(card) : card;
  const decision = get(row, "decision");
  if (u64(get(decision, "seq")) === undefined) return null;
  if (access === "read") return isObject(decision.card) ? decision : { ...decision, card: optionsCard(decision.options) };
  const v = structuredClone(decision);
  // Legacy callers can edit the two lists independently.
  if (!isObject(v.card)) v.card = optionsCard(structuredClone(decision.options ?? null));
  return v;
}

/// Whether a card is a system card (a login, a vault's secret, a phone, a rig, a sign-in, a password, a plugin install),
/// as its station says it (station/src/store/card-kinds.ts `isSystemCard`): settled only where it is decided, never by
/// a person's message. Distinct from `systemCardKind`, which matches station-posted approval cards (`mcpServer`,
/// `retire`, `move`) whose option labels are localized here and which are conversational cards.
export function system(card: J): boolean {
  return kind(card) === "login" || ["vault", "adb", "rig", "signin", "password", "plugin"].some((f) => isObject(get(card, f)));
}

export function dismissed(card: J): boolean {
  return get(card, "dismissed") === true;
}

export function pending(row: J): J | null {
  return openAsk(ofRow(row));
}

/// For the row's state line only. Borrow the pending card's words without copying its message. A need is not a card.
export function readPending(row: J): { readonly text?: unknown; readonly message?: unknown } | null {
  return openAsk(selectCard(row, "read"));
}

export function waits(row: J): boolean {
  return readPending(row) !== null;
}

/// The viewer let go of what the chat asks (its card, or what its agent needs a person for): nothing in it waits for
/// them, though its agent still stands asking.
export function letGo(row: J): boolean {
  const d = selectAsk(row, "read");
  return d !== null && dismissed(d);
}

/// `row` with what it asks let go (its card, or what its agent needs a person for), as its station says it once told
/// (`dismissed`): the viewer's 忽略 said at once.
export function withLetGo(row: J): J {
  const v = structuredClone(row);
  // (the one ofRow and asked read: a card, else a decision, else what its agent needs)
  if (isObject(v.card) && u64(v.card.seq) !== undefined && isObject(v.card.card)) v.card.dismissed = true;
  else if (isObject(v.decision) && u64(v.decision.seq) !== undefined) v.decision.dismissed = true;
  else if (isObject(v.need)) v.need.dismissed = true;
  return v;
}

/// Whether the viewer started a chat (a row that does not say who started it, or no viewer: whether they take part in
/// it). (chat-stage.ts says it again: what a failure is told to.)
export function startedBy(row: J, me: J): boolean {
  const creator = get(row, "creator");
  const who = typeof creator === "string" ? creator : (str(get(creator, "email")) || str(get(creator, "id")) || null);
  return me === null || me === undefined || who === null ? get(row, "mine") === true : present.isViewer(me, who, []);
}

/// What a row asks of its viewer, the one rule the sidebar's mark (`tone`, presentRow) and the bell's 待处理
/// (views/marks.ts rowMade, the workspace's mark) both read, so neither shows what the other does not:
/// - `wait`: a card or need they decide, not let go (forViewer). An agent asking with no card or need its station
///   names (an orphan `block`, e.g. an external-connect thread with no still.fail chat thread) waits for no one the
///   viewer can answer here and is not running: neither `wait` nor `busy` (null).
/// - `alert`: it went wrong in a chat they take part in and started (chat-stage.ts failedForViewer); another's failure
///   is not theirs to see to (one they take part in is read or unread as any other).
/// - `busy` (the sidebar's alone; the bell counts nothing of it): its agents at work, or a colleague/leader deciding
///   an open card or need (`undecided(row).length > 0`).
/// - `done`: unread, of a chat they take part in (`mine`): one of someone else's read by no one is not theirs to read.
/// `state` is its agents' (present.rowState), before a let-go ask is taken off it. With `asks` false what it asks is
/// left out, as though let go (the bell's after an answer from here; the `chat.tone` column, made with no viewer).
export function attention(row: J, me: J, state: string | null = present.rowState(arr(get(row, "agents"))), asks = true): "alert" | "wait" | "busy" | "done" | null {
  if (asks && readForViewer(row, me) !== null) return "wait";
  const mine = get(row, "mine") === true;
  if (state === "failed" && mine && startedBy(row, me)) return "alert";
  if (state === "run" || (asks && openAsk(selectAsk(row, "read")) !== null)) return "busy";
  if (state === "block") return null;
  return mine && get(row, "unread") === true ? "done" : null;
}

/// A row's mark (attention's) for a viewer. Without one (`me` undefined: a chat an agent opened, as its opener's info
/// shows it), the most urgent first: an agent failed; a card waits for whoever looks, or an agent asks; at work;
/// something unread.
export function tone(row: J, me?: J): string | null {
  const state = str(get(row, "state")) ?? null;
  if (me !== undefined) return attention(row, me, state);
  if (state === "failed") return "alert";
  if (waits(row) || (state === "block" && !letGo(row))) return "wait";
  if (state === "run") return "busy";
  return get(row, "unread") === true ? "done" : null;
}

/// A row's card as the clients show it (`RowDecision`).
export function shown(card: J): J {
  const s = cardShown(get(card, "card"));
  const v: J = { seq: card.seq ?? null, options: s.options ?? [], card: s };
  if (dismissed(card)) v.dismissed = true;
  else v.text = line(str(get(get(card, "message"), "text")) ?? "");
  return v;
}

export function presentRow(row: J, me?: J): J {
  if (!isObject(row)) return row;
  const card = ofRow(row);
  const { card: _card, decision: _decision, ...out } = row as J;
  const state = str(out.state) ?? null;
  // Let go by the viewer: its agent asking is not its state for them (no mark, no 要你帮忙).
  if (state === "block" && letGo(row)) delete out.state;
  if (card !== null) out.decision = shown(card);
  // (its mark of its agents' state as it was: one let go asks nothing, nor is it unread under an agent still asking)
  const t0 = me === undefined ? tone(out) : attention({ ...out, card: row.card, decision: row.decision }, me, state);
  if (t0 !== null) out.tone = t0;
  return out;
}

const inMessagesKept = new WeakMap<object, { lang: string; rawCard: unknown; rawOpts: unknown; stripped: boolean; decision: J; out: J }>();

function rawCardOf(m: J): J | null {
  const card = get(m, "card");
  if (card !== undefined && typeof get(card, "type") === "string") return card;
  if (isObject(card) && isObject(get(card, "password"))) return { type: "password", ...card };
  const options = get(m, "options");
  return Array.isArray(options) && options.length > 0 ? optionsCard(options) : null;
}

/// Where each card in a chat's messages stands. `pending`: undefined when the row is not known; null when none waits.
/// `sending`: what the viewer sent into the chat that has not come back as its entries yet (the outbox, not failed): it
/// answers the last card at once, as the chat shows it sent, rather than when the station has it.
export function inMessages(messages: J[], pendingOf: [number, boolean] | null | undefined, sending: J[] = []): J[] {
  const cards: [number, J][] = [];
  for (let i = 0; i < messages.length; i++) {
    const c = rawCardOf(messages[i]);
    if (c !== null) cards.push([i, c]);
  }
  if (cards.length === 0) return messages;
  const out = [...messages];
  const curLang = lang();
  // Precompute shown cards once and mark earlier duplicate live asks in O(N) backward pass (instead of O(N^2)).
  const shownCards: J[] = new Array(cards.length);
  const strippedFlags: boolean[] = new Array(cards.length).fill(false);
  const laterAsks = new Set<string>();
  for (let at = cards.length - 1; at >= 0; at--) {
    const s = cardShown(cards[at]![1]);
    shownCards[at] = s;
    const ask = liveAsk(s);
    if (ask !== null) {
      if (laterAsks.has(ask)) strippedFlags[at] = true;
      else laterAsks.add(ask);
    }
  }
  cards.forEach(([i, card], at) => {
    const seq = u64(get(messages[i], "seq")) ?? 0;
    const ts = str(get(messages[i], "ts")) ?? "";
    const s = shownCards[at]!;
    const options: J[] = s.options ?? [];
    const replaced = at + 1 < cards.length;
    // Whatever a card asks that lives beyond it (a login, a vault request, a sign-in, a phone request) asked again in a
    // later post is that post's card alone: the ask is one card on screen, its field (a login's code, a secret typed in)
    // one editor, and this post says how it went as any replaced card does. Not one kind at a time: #3798 took a login
    // alone and a vault request asked again (secret_reask) still drew two cards of one field (2026-11-04).
    const stripped = strippedFlags[at]!;
    if (stripped) {
      for (const field of LIVE_ASK_FIELDS) delete s[field];
    }
    const answer = messages.slice(i + 1).find((m) => get(m, "authorKind") === "person")
      ?? (replaced || sending.length === 0 ? undefined : { ...sending[0], authorKind: "person", mine: true });
    let isWaiting: boolean;
    let isDismissed: boolean;
    if (pendingOf === undefined) {
      isWaiting = answer === undefined && !replaced;
      isDismissed = false;
    } else if (pendingOf === null) {
      isWaiting = false;
      isDismissed = false;
    } else {
      // (an answer from here on its way settles a conversational card at once, as when the row is not known: its
      // station's row says so only once it has it; a system card is never settled by words sent here)
      const sentHere = !replaced && sending.length > 0 && answer !== undefined && !system(card);
      isWaiting = pendingOf[0] === seq && !sentHere;
      isDismissed = pendingOf[0] === seq && pendingOf[1] && !sentHere;
    }
    const decision: J = { resolved: !isWaiting };
    if (isDismissed) {
      decision.dismissed = true;
      decision.text = t("core-logic.decisions.dismissed");
    }
    if (!isWaiting) {
      if (answer !== undefined) {
        const name = get(answer, "mine") === true ? t("core-logic.decisions.you") : (str(get(get(answer, "by"), "name")) ?? "");
        const quoted = arr(get(answer, "quotes")).some((q) => {
          const qt = str(get(q, "ts"));
          return qt !== undefined && ts !== "" && qt === ts;
        });
        const saidText = (str(get(answer, "text")) ?? "").trim();
        decision.answeredBy = name;
        if (s.multiple === true) {
          const chosenList = quoted ? matchMultiAnswer(options, saidText) : null;
          if (chosenList !== null && chosenList.length === 1) {
            decision.chosen = chosenList[0];
            decision.chosenOptions = chosenList;
            decision.text = t("core-logic.decisions.chose", { name, label: chosenList[0]! });
          } else if (chosenList !== null && chosenList.length >= 2) {
            decision.chosenOptions = chosenList;
            decision.text = t("core-logic.decisions.choseMany", {
              name,
              first: chosenList[0]!,
              count: String(chosenList.length),
              rest: String(chosenList.length - 1),
            });
          } else {
            decision.text = t("core-logic.decisions.replied", { name });
          }
        } else {
          const chosen = options.map((o) => str(get(o, "label"))).find((l) => l !== undefined && quoted && l === saidText);
          if (chosen !== undefined) {
            decision.chosen = chosen;
            decision.text = t("core-logic.decisions.chose", { name, label: chosen });
          } else decision.text = t("core-logic.decisions.replied", { name });
        }
      } else if (replaced) decision.text = t("core-logic.decisions.replaced");
    }
    const m = messages[i];
    if (!isObject(m)) return;
    const rawCard = get(m, "card");
    const rawOpts = get(m, "options");
    const kept = inMessagesKept.get(m);
    if (kept !== undefined && kept.lang === curLang && kept.rawCard === rawCard && kept.rawOpts === rawOpts && kept.stripped === stripped && equal(kept.decision, decision)) {
      out[i] = kept.out;
      return;
    }
    const { options: _options, ...rest } = m as J;
    const next = sharedValue({ ...rest, ...(kind(card) === "options" ? { options } : {}), card: s, decision });
    inMessagesKept.set(m, { lang: curLang, rawCard, rawOpts, stripped, decision, out: next });
    out[i] = next;
  });
  return out;
}

function quoteOf(card: J): J[] | null {
  const message = get(card, "message");
  if (!isObject(message)) return null;
  const text = str(message.text) ?? "";
  // (named as its message's head names it: by the model it said it with, else the name it was given, else `agent`)
  const identity = get(message, "agentIdentity");
  const author = (isObject(identity) ? format.agentLabel(str(identity.model), str(identity.effort)) : null) || str(message.authorName) || "agent";
  const quote: J = { author, text, comment: "", role: "agent" };
  const ts = str(message.ts);
  if (ts) quote.ts = ts;
  return [quote];
}

/// The option of a row's card (`card`, as `ofRow` gives it) a viewer picked, named by the words it was shown in, the
/// card's own label, or its id: the card's own label (what the station keeps), as shown, its id when it has one, and
/// whether it closes the card. The words shown win over another option's own label, then the id.
export function resolveOption(card: J, option: string): { label: string; shownLabel: string; id?: string; closes: boolean } | null {
  const raw = get(card, "card");
  if (kind(raw) !== "options") return null;
  const want = option.trim();
  if (want === "") return null;
  const all = arr(get(raw, "options"));
  const known = all.flatMap((o) => {
    const label = trimmed(get(o, "label"));
    if (label === null) return [];
    const id = systemOptionId(raw, o, all) ?? trimmed(get(o, "id"));
    const shownLabel = trimmed(localizeSystemOption(raw, o, all)?.label) ?? label;
    return [{ label, shownLabel, ...(id !== null ? { id } : {}), closes: get(o, "action") === "close" }];
  });
  return known.find((o) => o.shownLabel === want) ?? known.find((o) => o.id === want) ?? known.find((o) => o.label === want) ?? null;
}

/// Formats one or more chosen option labels as the user reply text sent to the chat.
export function formatMultiAnswer(labels: readonly string[]): string {
  return labels.length === 1 ? labels[0]! : labels.map((l) => `- ${l}`).join("\n");
}

/// Parses a quoted reply to a multi-select options card against `options` (in card order).
/// Matches either a single exact option label, or newline-separated lines (with optional `"- "` or `"• "` prefix)
/// where every non-empty line matches a distinct option label. Returns matched labels in card order, or null.
function matchMultiAnswer(options: readonly J[], saidText: string): string[] | null {
  if (saidText === "") return null;
  const labels = options.map((o) => str(get(o, "label"))).filter((l): l is string => l !== undefined);
  if (labels.length === 0) return null;
  if (labels.includes(saidText)) return [saidText];
  const lines = saidText.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length === 0) return null;
  const seen = new Set<number>();
  for (const rawLine of lines) {
    let item = rawLine;
    if (item.startsWith("- ")) item = item.slice(2).trim();
    else if (item.startsWith("• ")) item = item.slice(2).trim();
    const idx = labels.indexOf(item);
    if (idx < 0 || seen.has(idx)) return null;
    seen.add(idx);
  }
  return [...seen].sort((a, b) => a - b).map((idx) => labels[idx]!);
}

/// Resolves one or more picked options on a row's card (`card`, as `ofRow` gives it): validates every entry exists on
/// the card, deduplicates, orders by card display order, rejects >1 distinct options on single-select cards, and
/// rejects `closes` on multi-select cards.
export function resolveOptions(
  card: J,
  options: readonly string[],
): { label: string; shownLabel: string; id?: string; closes: boolean }[] | null {
  const raw = get(card, "card");
  if (kind(raw) !== "options" || options.length === 0) return null;
  const isMultiple = get(raw, "multiple") === true;
  const all = arr(get(raw, "options"));
  const known = all.flatMap((o, idx) => {
    const label = trimmed(get(o, "label"));
    if (label === null) return [];
    const id = systemOptionId(raw, o, all) ?? trimmed(get(o, "id"));
    const shownLabel = trimmed(localizeSystemOption(raw, o, all)?.label) ?? label;
    return [{ idx, label, shownLabel, ...(id !== null ? { id } : {}), closes: get(o, "action") === "close" }];
  });
  const matchedByIdx = new Map<number, (typeof known)[number]>();
  for (const opt of options) {
    const want = opt.trim();
    if (want === "") return null;
    const hit = known.find((o) => o.shownLabel === want) ?? known.find((o) => o.id === want) ?? known.find((o) => o.label === want);
    if (hit === undefined) return null;
    if (isMultiple && hit.closes) return null;
    matchedByIdx.set(hit.idx, hit);
  }
  if (!isMultiple && matchedByIdx.size > 1) return null;
  return [...matchedByIdx.values()]
    .sort((a, b) => a.idx - b.idx)
    .map(({ idx: _idx, ...rest }) => rest);
}

/// The text and quote picked option(s) send.
export function answer(card: J, option: string | readonly string[]): [string, J[]] | null {
  const list = typeof option === "string" ? [option] : option;
  const picked = resolveOptions(card, list);
  if (picked === null || picked.length === 0) return null;
  const q = quoteOf(card);
  return q === null ? null : [formatMultiAnswer(picked.map((p) => p.shownLabel)), q];
}

/// Only an explicit agent-provided action closes silently.
export function closes(card: J, option: string): boolean {
  return resolveOption(card, option)?.closes === true;
}

export function reply(card: J, text: string, hasExtras: boolean): [string, J[]] | null {
  const k = kind(get(card, "card"));
  if (!(k === "text" || k === "options") || (text.trim() === "" && !hasExtras)) return null;
  const q = quoteOf(card);
  return q === null ? null : [text.trim(), q];
}
