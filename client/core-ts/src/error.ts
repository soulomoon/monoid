// The one error calls and topics report (error.rs): `code` stable and machine-readable (still.fail cloud's codes pass
// through as they are), `message` for people in their language, `status` the HTTP status when it came from still.fail
// cloud or a station.
import { t } from "./lang.ts";
import type { Span } from "./trace.ts";
import { local, remEuclid } from "./util.ts";
import { DROPPED, GONE, NETWORK } from "./wake-words.ts";

/// 10月28日 00:40:14, local: a moment said to the second, for an error people may report days later.
export function dateClockSeconds(ms: number, offsetMin: number): string {
  const [, month, day, , h, m] = local(ms, offsetMin);
  // Offsets are whole minutes: the second is the same everywhere.
  const s = Math.floor(remEuclid(Math.floor(ms), 60_000) / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return t("core-logic.format.date_time", { date: t(`core-logic.format.date.${month}`, { day }), time: `${two(h)}:${two(m)}:${two(s)}` });
}

export class CoreError extends Error {
  code: string;
  status?: number;
  /// When it failed (`stamped`), ms.
  at?: number;
  /// How long still.fail cloud said to wait before asking again (a 429's `Retry-After`, in whole seconds), ms; in memory
  /// only, never in `toJSON()` (sync/limited.ts).
  retryAfterMs?: number;
  /// Optional in-memory structured payload (e.g. 409 lock conflict `{ head, entries }`), never serialized in `toJSON()`.
  data?: unknown;
  /// The station's refusal as a code (`errorCode`: station/requests.ts `httpError`), which `message` is said from in this
  /// device's language. What a store keeps of the failure (the outbox) keeps it, to
  /// say it again in the language then.
  /// (a notice code of client/i18n/notice-code.ts, said structurally: the base imports nothing of the catalog's.)
  coded?: { readonly key: string; readonly args?: object };
  /// The client can act on this validated station refusal.
  sendCode?: true;
  /// The station's proof for a new confirmation of a refused write.
  forceToken?: string;
  /// What kind of error it was said from (`TypeError`, `HostError`), where it was no CoreError (`asCoreError`): for this
  /// device's log (`hostFailedLine`), never in `toJSON()`.
  fault?: string;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.code = code;
    if (status !== undefined) this.status = status;
  }

  withStatus(status: number): CoreError {
    this.status = status;
    return this;
  }

  /// The account's session is gone: it has to sign in again.
  static signedOut(message: string): CoreError {
    return new CoreError("signed_out", message);
  }

  static invalid(message: string): CoreError {
    return new CoreError("invalid_params", message);
  }

  static unsupported(): CoreError {
    return new CoreError("unsupported", t("core-logic.mesh.unsupported"));
  }

  /// What a host said went wrong (`From<HostError>`): what wake.rs gives up with, and what the core said itself
  /// (`HostError.said`), in the person's language; anything else (a system's, the network's, in its own words) as what
  /// kind of failure it was (`plainly`).
  static host(error: HostError | string): CoreError {
    const text = typeof error === "string" ? error : error.message;
    if (text === DROPPED) return new CoreError("host", t("core-misc.wake.dropped"));
    if (text === GONE) return new CoreError("host", t("core-misc.wake.gone"));
    if (text === NETWORK) return new CoreError("host", t("core-misc.wake.network"));
    if (error instanceof HostError && error.said === true) return new CoreError("host", text);
    return CoreError.plainly("host", text);
  }

  /// A failure under the core (a host's, the network's, a library's) said to people: in their words, as what kind of
  /// failure it was; what it said itself kept as its `cause`, which telemetry has (`failedIn`), never shown. `words`:
  /// what failed, where the caller can say it better.
  static plainly(code: string, said: unknown, words?: string): CoreError {
    const text = said instanceof Error ? said.message : String(said);
    const error = new CoreError(code, words ?? t(NETWORKISH.test(text) ? "core-misc.host.network" : "core-misc.host.failed"));
    error.cause = text;
    return error;
  }

  /// What the system's secure storage or its prompt said no with (host-of.ts `secureGet`, `secureAsk`): the host's word
  /// (`user_cancelled`, `no_device_lock`, `not_in_front`, `key_invalidated`, …) as the code a page goes by, said in the
  /// person's language; what is not such a word, as `otherwise` with what the host said.
  static refused(error: HostError, otherwise: string): CoreError {
    const said = error.message;
    if (!/^[a-z][a-z_]*$/.test(said)) return new CoreError(otherwise, said);
    const words: Record<string, string> = {
      user_cancelled: t("core-misc.call.cancelled"),
      no_device_lock: t("core-misc.secure.noDeviceLock"),
      not_in_front: t("core-misc.secure.notInFront"),
      key_invalidated: t("core-misc.secure.keyInvalidated"),
    };
    return new CoreError(said, words[said] ?? said);
  }

  /// As it goes on the wire: `{ code, message, status?, errorCode?, forceToken? }`.
  toJSON(): { code: string; message: string; status?: number; errorCode?: CoreError["coded"]; forceToken?: string } {
    const error = this.status === undefined ? { code: this.code, message: this.message } : { code: this.code, message: this.message, status: this.status };
    if (!this.sendCode || !this.coded) return error;
    return this.forceToken
      ? { ...error, errorCode: this.coded, forceToken: this.forceToken }
      : { ...error, errorCode: this.coded };
  }

  /// Gone wrong past what people did or can mend (the network, a host, a station's own fault, anything said `plainly`):
  /// said with the local date and time it failed at, to the second, by which an agent finds its spans
  ///. The first time, the deepest span's: the one that has what the transport said.
  stamped(atMs: number, offsetMin: number): void {
    if (this.at !== undefined) return;
    if (!(this.code === "mesh" || this.code === "host" || this.code === "timeout" || (this.status ?? 0) >= 500 || (typeof this.cause === "string" && this.coded === undefined))) return;
    this.at = atMs;
    this.message = t("core-misc.error.at", { message: this.message, time: dateClockSeconds(atMs, offsetMin) });
  }

  equals(other: CoreError): boolean {
    return this.code === other.code && this.message === other.message && this.status === other.status;
  }
}

/// What a host says when what it was asked failed: in its own words, or (`said`) in the person's,
/// as the core says it to them.
export class HostError extends Error {
  readonly said?: true;
  constructor(message: string, said = false) {
    super(message);
    if (said) this.said = true;
  }

  /// A failure the core words for people itself (with `t`): said as it is.
  static said(message: string): HostError {
    return new HostError(message, true);
  }
}

/// What a network failure says, in any host's words (Rust's reqwest and quinn, undici, a browser's fetch, the OS).
const NETWORKISH = /network|connect|connection|dns|resolve|timed? ?out|timeout|socket|reset|refused|unreachable|tls|certificate|fetch failed|load failed|offline|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|iroh operation failed|no answer within |nothing more came within /i;

/// Any failure as the core's error: a CoreError as it is, a host's as `host`.
export function asCoreError(error: unknown): CoreError {
  if (error instanceof CoreError) return error;
  const said = error instanceof HostError ? CoreError.host(error) : CoreError.host(error instanceof Error ? error.message : String(error));
  if (error instanceof HostError) said.fault = "HostError";
  else if (error instanceof Error) said.fault = error.name;
  return said;
}

/// What a failure under the core said, fit for a log people send with their feedback: its words and the system's codes
/// (`os error 123`, `not unsealed (13)`, an HRESULT), on one line of 200 characters at most. What it quotes, addresses,
/// paths, emails and anything long enough to be a key or a token are left out.
export function causeLine(cause: string): string {
  return cause
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/"[^"]*"|'[^']*'|`[^`]*`|“[^”]*”/g, "<…>")
    .replace(/(?:\b[a-z]:\\|\\\\)[^\r\n:*?"<>|(]*/gi, "<path> ")
    .replace(/(^|[\s(=])~?\/[^\s:)]+/g, "$1<path>")
    .replace(/[^\s<>]+@[^\s<>]+/g, "<email>")
    .replace(/[A-Za-z0-9+/_=-]{16,}/g, (run) => (/^[0-9a-f]+$/i.test(run) || (/[0-9]/.test(run) && /[A-Z]/.test(run)) || run.length >= 40 ? "<…>" : run))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/// The line this device's log has of `what` (a call's name, what a failure let go of was doing) failed under the core,
/// where people are told only that something went wrong on this device (`core-misc.host.failed`); null for any other
/// failure: one with words of its own, or the network's.
export function hostFailedLine(what: string, error: CoreError): string | null {
  if (typeof error.cause !== "string" || error.coded !== undefined || NETWORKISH.test(error.cause)) return null;
  return `host failed: ${what} code=${error.code} error=${error.fault ?? "Error"} cause=${causeLine(error.cause)}`;
}

/// `span` failed with `error`: what it was (`error.type`), what the transport said (its `cause`, an attribute of the
/// program's own: `Span.own`), and the error said with when (`stamped`).
export function failedIn(span: Span, error: CoreError): void {
  span.fail();
  span.set("error.type", error.code);
  if (typeof error.cause === "string") span.own("cause", error.cause);
  const now = span.host.nowMs();
  error.stamped(now, span.host.utcOffsetMin(now));
}

export type Result<T> = { ok: T } | { err: CoreError };
