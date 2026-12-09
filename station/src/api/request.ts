// A request to the admin API as the station takes it from the mesh (or another door), and its answer.
import type { HubEventStream } from "./events.ts";
import type { Viewer } from "../mesh/credential.ts";
import type { Answer as WireAnswer } from "../mesh/wire.ts";
import { type Lang, langOf, tr } from "../ops/i18n.ts";
import { CodedRefusal, type NoticeArg, type NoticeCode, code, errorCodeOf, genericCode, validCode } from "../ops/notice-code.ts";

export type Request = {
  method: string;
  /// After /admin/api, without the query.
  path: string;
  query: [string, string][];
  /// The query as asked (`?…`, or empty): what a preview passes on as it is.
  search?: string;
  headers: Record<string, string>;
  body: Buffer;
  viewer: Viewer;
  lang: Lang;
  /// Read in the background (a part of POST /batch: the history a client brings onto its device): after every other read
  /// waiting, one at a time (read/pool.ts).
  background?: boolean;
  /// The device no longer waits for this request (only reads use it).
  signal?: AbortSignal;
  hubEvents?: HubEventStream;
};

/// Its answer, as the mesh's wire writes it (mesh/wire.ts `send`), plus internal admin hints (`noCache`).
export type Answer = WireAnswer & {
  /// Internal hint: when true, `Admin.once()` does not cache this response under `Idempotency-Key`
  /// (e.g. a partial 200 with `infoError` where retrying with the same key must reconcile the side-effect).
  noCache?: boolean;
};

/// The language a core asks in: its `stillfail-lang`; Chinese for a core from before languages.
export function langOfCore(headers: Record<string, string>): Lang {
  const said = Object.entries(headers).find(([k]) => k.toLowerCase() === "stillfail-lang");
  return said ? langOf(said[1]) : "zh";
}

/// admin/mod.rs `percent_decode`: `%xx` a byte, `+` a space, the rest as it is; then UTF-8, lossily.
export function percentDecode(s: string): string {
  const bytes = Buffer.from(s, "utf8");
  const out: number[] = [];
  for (let i = 0; i < bytes.length; ) {
    const hex = bytes.subarray(i + 1, i + 3).toString("latin1");
    if (bytes[i] === 0x25 && /^[0-9a-fA-F]{2}$/.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 3;
    } else {
      out.push(bytes[i] === 0x2b ? 0x20 : bytes[i]);
      i += 1;
    }
  }
  return new TextDecoder("utf-8").decode(Buffer.from(out));
}

/// admin/mod.rs `query_pairs`.
export const queryPairs = (query: string): [string, string][] =>
  query
    .split("&")
    .filter((p) => p !== "")
    .map((p) => {
      const at = p.indexOf("=");
      return at < 0 ? [percentDecode(p), ""] : [percentDecode(p.slice(0, at)), percentDecode(p.slice(at + 1))];
    });

/// The first value of a name, as `Asked::param` has it.
export const param = (r: Request, name: string) => r.query.find(([k]) => k === name)?.[1];

const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" };

/// (`text` as bytes: a read's as the reader gave them, pool.ts `readBytes`)
export const json = (status: number, text: string | Buffer): Answer => ({ status, headers: { ...JSON_HEADERS }, body: typeof text === "string" ? Buffer.from(text) : text });
/// A refusal's answer, `{"error": message}`, with `errorCode` right after it when given one a client takes: a client from
/// before reads `error` alone; a new one says the code in its own language, `error` its telemetry cause.
export const error = (status: number, message: string, errorCode?: NoticeCode): Answer =>
  json(status, JSON.stringify(refusalFields(message, errorCode)));

/// A refusal's JSON members: `error`, then `errorCode` when given one a client takes (`takenCode`), then the rest in
/// their order (a part's own `code`, `head`, …). What every refusal body with members beside `error` is made of.
export const refusalFields = (message: string, errorCode: NoticeCode | undefined, rest: Record<string, unknown> = {}): Record<string, unknown> => ({
  error: message,
  ...(errorCode !== undefined && takenCode(errorCode) ? { errorCode } : {}),
  ...rest,
});

/// Whether a code a site made is one a client takes (`validCode`); one it would not is dropped, its words still sent.
/// Under `STILLFAIL_STRICT_CODES` (tests set it: test/setup-env.mjs) a dropped code is a bug stopped on: a key's
/// argument left out or misnamed, a key not in the catalog. A code from elsewhere is checked before it gets here
/// (`errorCodeOf`), so only this station's own reach it.
function takenCode(c: NoticeCode): boolean {
  if (validCode(c)) return true;
  if (process.env.STILLFAIL_STRICT_CODES === "1") throw new Error(`a refusal's code a client would not take: ${JSON.stringify(c)}`);
  return false;
}

/// A path segment as the pages send it (a + is a +).
export const segment = (s: string) => percentDecode(s.replace(/\+/g, "%2B"));

/// A value answered as JSON.
export const ok = (value: unknown, status = 200) => json(status, JSON.stringify(value));

/// What a request is refused, and with which status (admin/mod.rs `http_error`): every route's, and the stores'
/// readers' (read/views.ts HttpError). Its message is text; `opts.errorCode` goes beside it as `errorCode`, or none.
export class Refused extends CodedRefusal {
  readonly status: number;
  readonly noCache?: boolean;
  constructor(status: number, message: string, opts?: { noCache?: boolean; errorCode?: NoticeCode }) {
    super(message, opts?.errorCode !== undefined ? { errorCode: opts.errorCode } : {});
    this.status = status;
    if (opts?.noCache === true) this.noCache = true;
  }
}

type Args = Record<string, NoticeArg | undefined>;

/// Tier A: the site words it with `tr` already: `error` is `tr(lang, key, args)` in the requester's language, `errorCode`
/// its code.
export const saidError = (lang: Lang, status: number, key: string, args: Args = {}): Answer => error(status, tr(lang, key, args), code(key, args));
export const saidRefusal = (lang: Lang, status: number, key: string, args: Args = {}, opts?: { noCache?: boolean }): Refused =>
  new Refused(status, tr(lang, key, args), { ...opts, errorCode: code(key, args) });

/// Tier B and key-as-text: the text the route said before codes (`text`) stays as `error`; the code of `key` beside it.
export const codedError = (status: number, text: string, key: string, args: Args = {}): Answer => error(status, text, code(key, args));
export const codedRefusal = (status: number, text: string, key: string, args: Args = {}, opts?: { noCache?: boolean }): Refused =>
  new Refused(status, text, { ...opts, errorCode: code(key, args) });

/// Tier C, a refusal no person causes with a current app (a protocol's or the station's own fault): `cause` (English, for
/// the logs and reports) as `error`, the generic code of `status` beside it (`route`: the 404 that found no route). Only
/// at the sites the refusal map lists; anywhere else a refusal without a code says text alone.
export const genericRefusal = (status: number, cause: string, opts?: { noCache?: boolean; route?: { method: string; path: string } }): Refused =>
  new Refused(status, cause, { ...(opts?.noCache === true ? { noCache: true } : {}), errorCode: genericCode(status, opts?.route) });
export const genericError = (status: number, cause: string, route?: { method: string; path: string }): Answer => error(status, cause, genericCode(status, route));

/// A `Refused`'s answer: its status, its text, its code (none: text alone).
export const refusedAnswer = (e: Refused): Answer => {
  const answer = error(e.status, e.message, e.errorCode);
  if (e.noCache === true) answer.noCache = true;
  return answer;
};

/// What a thrown error is answered with (every route's catch-all): a `Refused` as `refusedAnswer`; any other with `status`,
/// its message, and the code it carries (a `Said`'s, a `CodedRefusal`'s: `errorCodeOf`), none otherwise. A thrown non-`Error`
/// has no message and answers `{}`, as it did before codes (never `String(e)`).
export const thrownAnswer = (e: unknown, status = 500): Answer =>
  e instanceof Refused ? refusedAnswer(e) : error(status, (e as Error)?.message, errorCodeOf(e));

/// `thrownAnswer` as a refusal to throw on (a route wrapping a part's call in its status): a `Refused` as it is.
export const thrownRefusal = (e: unknown, status: number): Refused =>
  e instanceof Refused ? e : new Refused(status, (e as Error)?.message, { errorCode: errorCodeOf(e) });

/// A request's JSON object (`read_json`): nothing is `{}`, as is anything not an object; more than a megabyte refused.
export function input(r: Request): Record<string, any> {
  if (r.body.length > 1_000_000) throw genericRefusal(413, "request too large");
  if (r.body.length === 0) return {};
  let value: unknown;
  try {
    value = JSON.parse(r.body.toString("utf8"));
  } catch {
    throw genericRefusal(400, "invalid JSON");
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}
