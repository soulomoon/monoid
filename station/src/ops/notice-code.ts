// The station's own words as a code beside the text it writes in its own language (client/i18n/notice-code.ts says
// what one is and when a client takes it): what a `Said` is made of, what a notice keeps in `entries.notice`, what the
// program asking for words is given back. Its text here is `render` of it, so the two never say different things.
import enStation from "../../../client/i18n/catalog/en/station.json" with { type: "json" };
import enRefused from "../../../client/i18n/catalog/en/station.refused.json" with { type: "json" };
import type { NoticeArg, NoticeCode } from "../../../client/i18n/notice-code.ts";
import { type Lang, Said, stationLang, tr } from "./i18n.ts";

export type { NoticeArg, NoticeCode };

/// (with what a request is refused, station.refused.json: a refusal's code is one too)
const EN = { ...enStation, ...enRefused } as Record<string, string | Record<string, string>>;
const placeholders = new Map<string, string[]>();

/// The `{names}` the en words of `key` take, in their order (a plural's every form), each once.
export function placeholdersOf(key: string): string[] {
  let names = placeholders.get(key);
  if (names === undefined) {
    const value = EN[key];
    const texts = value === undefined ? [] : typeof value === "string" ? [value] : Object.values(value);
    names = [...new Set(texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!)))];
    placeholders.set(key, names);
  }
  return names;
}

/// The code of `key` with `args`: those its words name, in their order, the rest left out (a value given for one form
/// and not another is never asked of a client).
export function code(key: string, args: Record<string, NoticeArg | undefined> = {}): NoticeCode {
  const named: Record<string, NoticeArg> = {};
  for (const name of placeholdersOf(key)) {
    const v = args[name];
    if (v !== undefined) named[name] = v;
  }
  return Object.keys(named).length === 0 ? { key } : { key, args: named };
}

/// `c` as a notice's whose text begins with "⚠️ ".
export const failedCode = (c: NoticeCode): NoticeCode => ({ ...(c.args ? { key: c.key, args: c.args } : { key: c.key }), failed: true, ...(c.restAt !== undefined ? { restAt: c.restAt } : {}) });

/// `c` as a notice of `text` keeps it: `failed` exactly when `text` begins with "⚠️ " (whoever added it; the program's
/// `notice_code_for`, actor_run_turn.pion, does the same), in the contract's member order.
export const asNotice = (text: string, c: NoticeCode): NoticeCode => ({
  key: c.key,
  ...(c.args !== undefined ? { args: c.args } : {}),
  ...(text.startsWith("⚠️ ") ? { failed: true as const } : {}),
  ...(c.restAt !== undefined ? { restAt: c.restAt } : {}),
});

/// `c` with its text's own words ending at `restAt` (what follows is quoted as it was).
export const restingAt = (c: NoticeCode, restAt: number): NoticeCode => ({ ...c, restAt });

/// A code's words in `lang`: each nested code said first, however deep (one this station made is said whole; one from
/// elsewhere is checked before it is taken, `validCode`), a list joined as the station joins one. A value that is none
/// of a code's is said as nothing, never thrown on.
export function render(c: NoticeCode, lang: Lang = stationLang()): string {
  const args: Record<string, string | number> = {};
  const given = c.args !== null && typeof c.args === "object" ? c.args : {};
  for (const [name, v] of Object.entries(given)) args[name] = argWords(v, lang);
  return tr(lang, c.key, args);
}

function argWords(v: unknown, lang: Lang): string | number {
  if (typeof v === "string" || typeof v === "number") return v;
  if (v === null || typeof v !== "object") return "";
  const list = (v as { list?: unknown }).list;
  if (Array.isArray(list)) return list.filter((s) => typeof s === "string").join(tr(lang, "station.list.separator"));
  return typeof (v as { key?: unknown }).key === "string" ? render(v as NoticeCode, lang) : "";
}

/// Words and their code, as one call makes them.
export type Coded = { text: string; code: NoticeCode };

/// `c`'s words in the station's language, with it.
export const coded = (c: NoticeCode): Coded => ({ text: render(c), code: c });

/// `s` cut to at most `most` UTF-16 units, never inside a surrogate pair (Pion station_ops `utf16_cut`).
export function unitsCut(s: string, most: number): string {
  if (s.length <= most) return s;
  const end = most > 0 && /[\uD800-\uDBFF]/.test(s[most - 1]!) ? most - 1 : most;
  return s.slice(0, end);
}

/// Third-party words as a code's value: at most `MAX_TEXT` UTF-16 units of them (a surrogate pair never cut).
export const quote = (said: string): string => unitsCut(said, MAX_TEXT);

/// An error as a code's reason: a `Said`'s own code, else its words quoted as they are (a platform's, the OS's, a
/// `Said` of no code's from before codes).
export const reasonOf = (error: unknown): NoticeArg =>
  error instanceof Said && error.code !== null ? error.code : quote((error as Error)?.message ?? String(error));

const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const MAX_TEXT = 4000;
const MAX_LIST = 100;
/// How many codes deep one may be (the code itself the first): the clients' rule (client/core-ts/src/notice-code.ts).
const MAX_DEPTH = 4;
const TOP = new Set(["key", "args", "failed", "restAt"]);
const NESTED = new Set(["key", "args"]);

/// Whether `v` is a code a client takes (client/i18n/notice-code.ts; Pion station_ops `valid_code` is the same rule; the
/// core's `validCode` in client/core-ts/src/notice-code.ts is looser on `restAt`: stations take only a finite number,
/// a core drops a bad one at render): its key the station catalog's, its values exactly the names its en
/// words take (none: no `args`), each a string of at most 4,000 units, a finite number, a list of at most 100 such
/// strings or a code by the same rule, at most four codes deep; `failed` (true) and `restAt` (a finite number: a client
/// checks it against the text and drops it where it is not a place in it) only on the outermost. What another station or the
/// program sends is taken only so; else it is words of no code.
export function validCode(v: unknown, depth = 1): v is NoticeCode {
  if (depth > MAX_DEPTH || v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const c = v as Record<string, unknown>;
  if (typeof c.key !== "string" || !KEY.test(c.key) || EN[c.key] === undefined) return false;
  const members = depth === 1 ? TOP : NESTED;
  if (Object.keys(c).some((m) => !members.has(m))) return false;
  if (c.failed !== undefined && c.failed !== true) return false;
  if (c.restAt !== undefined && !(typeof c.restAt === "number" && Number.isFinite(c.restAt))) return false;
  const names = placeholdersOf(c.key);
  if (c.args === undefined) return names.length === 0;
  if (c.args === null || typeof c.args !== "object" || Array.isArray(c.args)) return false;
  const given = Object.keys(c.args);
  if (given.length === 0 || given.length !== names.length || given.some((n) => !names.includes(n))) return false;
  return given.every((n) => validArg((c.args as Record<string, unknown>)[n], depth + 1));
}

function validArg(v: unknown, depth: number): boolean {
  if (typeof v === "string") return v.length <= MAX_TEXT;
  if (typeof v === "number") return Number.isFinite(v);
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  if (Object.prototype.hasOwnProperty.call(v, "list")) {
    const list = (v as { list: unknown }).list;
    return Object.keys(v).length === 1 && Array.isArray(list) && list.length <= MAX_LIST && list.every((s) => typeof s === "string" && s.length <= MAX_TEXT);
  }
  return validCode(v, depth);
}

/// A refusal that may carry a code (`errorCode`, sent beside its text): every refusal class that can reach a device
/// extends it (api/request.ts `Refused`, a part's own), so one answer builder (api/request.ts `thrownAnswer`) finds its
/// code. Its message is always text (what the refusal said before codes); `errorCode` is what a new client says instead.
export class CodedRefusal extends Error {
  readonly errorCode: NoticeCode | undefined;
  constructor(message: string, opts: { errorCode?: NoticeCode } = {}) {
    super(message);
    this.errorCode = opts.errorCode;
  }
}

/// The code a thrown error is said with, when it has one a client takes (`validCode`): a `Said`'s (when it has one), or
/// any error's `errorCode` (a `CodedRefusal`'s). None otherwise: there is no generic code to fall back on.
export function errorCodeOf(error: unknown): NoticeCode | undefined {
  const c = error instanceof Said ? (error.code ?? undefined) : error !== null && typeof error === "object" ? (error as { errorCode?: unknown }).errorCode : undefined;
  return c !== undefined && validCode(c) ? c : undefined;
}

/// The generic refusal of an answer's status, for a refusal no person causes with a current app (a protocol's or the
/// station's own failure): its words stay the telemetry cause. `route`: a 404 that found no route. A 401, 403 or 501
/// has no code (no site makes a generic one; who is refused has the words of its own site).
export function genericCode(status: number, route?: { method: string; path: string }): NoticeCode | undefined {
  if (route !== undefined && status === 404) return code("station.refused.noRoute", { method: route.method, path: route.path });
  if (status < 400 || status === 401 || status === 403 || status === 501) return undefined;
  const name =
    status === 404 || status === 410 ? "notFound"
    : status === 409 || status === 412 ? "conflict"
    : status === 413 ? "tooLarge"
    : status === 408 || status === 429 || status === 503 ? "busy"
    : status >= 500 ? "failed"
    : "badRequest";
  return code(`station.refused.${name}`, { status });
}
