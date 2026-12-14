// The Agent Client Protocol (JSON-RPC over stdio, agentclientprotocol.com) as the station speaks it to the runtimes that
// serve it (Antigravity CLI, Grok Build, Devin, Hermes Agent: agy.ts, grok.ts, devin.ts, hermes.ts), one ACP session in
// a process of its own (own-process.ts):
// - `initialize`, then `session/new` (the agent names the session) or `session/load` (one it keeps), given the station's
//   tools as an HTTP MCP server; what session/load says again of the session's past is no turn;
// - a turn is a `session/prompt`, ended by its answer: `stopReason` (`cancelled` after `session/cancel`), or an error
//   whose message says why it failed;
// - what the model says and does streams in `session/update`s: text and thinking in chunks, a call as `tool_call`, then
//   `tool_call_update`s until it completed or failed. A step with no turn running is not the session's turn's, unless a
//   prompt of ours put in the turn as it ended became a turn of its own;
// - a permission it asks is granted for the call (the station runs its agents without approvals); any other request of
//   its own is refused (what it would ask is asked in the chat);
// - a call to the station's tools failing as unreachable says the tools are lost;
// - a turn that hears nothing for `ACP_STALL_MS` with no call open and nothing in the background has its process ended
//   and fails (a request upstream that never answers: agy's sat 46 minutes at 0% CPU, FB-80).
// The updates and a prompt's answer are read by the station's reader (stillfail-pion
// stillfail-pion), off the station's thread: what the model says is put together there, its steps given the session's
// actor there, and this is told what it keeps of them (the transcript's lines, a prompt's answer, the usage) and given
// the lines it answers (its requests' answers, the runtime's requests). What each runtime does its own way (how it is
// started and signed in, how it is given the station's instructions, a message for the running turn, what it says of
// its usage) is its driver's, by the hooks below; and so is a transcript kept by the station (KeptTranscript), for a
// runtime whose own the station cannot read.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { appendFile, open } from "node:fs/promises";
import { join } from "node:path";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { chars } from "./live.ts";
import { mcpMounts, normalizeMcpUrl } from "./claude.ts";
import type { Heard } from "./mb-agents.ts";
import { type Events, type Hosting, type ProcessSnapshot, type Replayed, OwnProcessDriver, OwnProcessSession, parseLine } from "./own-process.ts";
import { profileModel } from "./profiles.ts";
import type { RunnerInfo } from "./runner.ts";
import { runtimeLabel, uuid, type FailureReason, type OpenOptions, type RuntimeKind, type TurnOutcome } from "./runtime.ts";

type Json = any;

/// How long a running turn may hear nothing of its process (no line, no chunk, no update) with no call open and nothing
/// in the background before its process is ended and the turn fails: a call or a background task may run quietly for
/// long, the model's own request does not.
export const ACP_STALL_MS = 15 * 60_000;
/// Maximum number of proxy fast-reset / retry-start watchdog re-arms honored during one silent stretch before genuine
/// ACP output arrives (bounds the Level 0 -> Level 1 -> Level 2 backoff ladder so a misbehaving writer cannot extend
/// the stall deadline indefinitely).
export const ACP_PROXY_MAX_REARMS = 4;

/// The ids of the requests the station makes. A prompt carries its own (prompt:<uuid>), and so does a prompt put in the
/// running turn (steer:<uuid>), so whatever answers one (after a crash too) is known for what it is.
export const INIT = "init";
export const OPEN = "open";
export const PROMPT = "prompt:";
export const STEER = "steer:";

const CLIENT = { name: "still.fail", version: "1" };

export const rpc = (id: string, method: string, params: Json) => JSON.stringify({ jsonrpc: "2.0", id, method, params });

/// The station's tools as ACP gives an MCP server.
export const mcpServers = (url: string, token: string) => [{ type: "http", name: "stillfail", url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] }];

/// The header naming which of the station's MCP scopes a request on `/mcp` asks for (`core`, `x:<encoded server>`,
/// `plugins`): a `unix://` server is always reached at `POST /mcp`, so its mounts are told apart by it (tools/http.ts
/// `parseMcpScope`, Pion `routes.pion` `register_mcp`).
export const MCP_SCOPE_HEADER = "X-Stillfail-Mcp-Scope";

/// The station's tools as ACP gives them apart, as Claude Code mounts them (claude.ts): `stillfail` its own (`/mcp/core`)
/// and each third-party server the session is given (`servers`, `[<display>=]<server>[@<station>]`) as `sf-<display>`
/// (`/mcp/x/<server>`), so no one budget pushes a server's tools behind `station_tool`. Over `unix://` (Antigravity's
/// proxied processes, which always `POST /mcp`) each keeps the socket's URL and names its scope in `MCP_SCOPE_HEADER`.
export function splitMcpServers(url: string, token: string, servers: readonly string[]): Json[] {
  const auth = { name: "Authorization", value: `Bearer ${token}` };
  const unix = url.startsWith("unix://");
  const base = unix ? url : normalizeMcpUrl(url);
  const mount = (name: string, path: string, scope: string) => ({
    type: "http",
    name,
    url: unix ? url : `${base}${path}`,
    headers: unix ? [auth, { name: MCP_SCOPE_HEADER, value: scope }] : [auth],
  });
  const out: Json[] = [mount("stillfail", "/core", "core")];
  for (const { display, server } of mcpMounts(base, servers)) {
    const encoded = encodeURIComponent(server);
    out.push(mount(`sf-${display}`, `/x/${encoded}`, `x:${encoded}`));
  }
  return out;
}

/// What an error answer says: its message, and its data's.
export function errorText(error: Json): string {
  const text = typeof error?.message === "string" ? error.message.replace(/^Internal error: /, "") : JSON.stringify(error);
  const data = typeof error?.data === "string" ? `: ${error.data}` : typeof error?.data?.message === "string" ? `: ${error.data.message}` : typeof error?.data?.details === "string" ? `: ${error.data.details}` : "";
  return `${text}${data}`;
}

/// How a prompt's answer ends the turn, told apart by `classify` when it failed. What the program reads a process by
/// does this (stillfail-pion `acp_outcome`); this is what it is held to.
export function acpOutcome(answer: Json, classify: (text: string) => FailureReason): TurnOutcome {
  if (answer?.error !== undefined) {
    const said = errorText(answer.error);
    return { kind: "failed", reason: classify(said), message: chars(said, 1000) };
  }
  const stop = answer?.result?.stopReason;
  if (stop === "cancelled") return { kind: "aborted" };
  if (stop === "refusal") return { kind: "failed", reason: "model", message: "the model refused" };
  return { kind: "completed" };
}

/// A call under way, as it started: its name (as the station names it: stillfail-pion `acp_named`), its input and when it
/// began.
export type Call = { name: string; input: Json; startedAt?: number };

/// What is being said, as a transcript keeps it: the step's kind and its text so far.
export type Said = { type: "assistant" | "thinking"; text: string };

/// Its live steps as the program keeps them (stillfail-pion `Live::state`).
export type AcpLiveState = { open: string[]; said: string | null; n: number; phase: string | null; background?: string[] };

/// A session as a next station takes it up. What a station before this one's handed over may lack.
export type AcpSnapshot = ProcessSnapshot & {
  turn: { busy: boolean; aborting: boolean };
  tools: string | null;
  live: AcpLiveState;
  model?: string | null;
  owner?: string | null;
  steering?: string[];
  said?: Said | null;
  calls?: [string, Call][];
  /// What the model said last in the running turn, and Grok Build's subagents' steps (stillfail-pion `Session::state`).
  saidLast?: string;
  /// fx's: the message `saidLast` is of (its `messageId`; stillfail-pion `Session::state` says it only where there is one).
  saidMsg?: string;
  children?: [string, Json][];
  /// Clock timestamp (ms) when the running turn's current silent stretch began, persisted across handovers so station
  /// updates subtract elapsed silence instead of resetting the stall watchdog back to zero.
  silentSince?: number | null;
  /// Proxy fast-reset watchdog re-arms already spent in the current silent stretch (bounded by `ACP_PROXY_MAX_REARMS`).
  proxyRearms?: number;
};

/// The transcript the station keeps of a session whose runtime keeps none it can read (Devin keeps its sessions in a
/// database of its own; Hermes'; Antigravity CLI's): <dir>/<session id>.jsonl, a line for each thing said and done, as
/// Cursor's bridge keeps its own (read/transcript.ts reads them alike): the person's messages, what was said once whole
/// (something else came), a call once done with what it said, the turn's usage, its end. The program says each line
/// (stillfail-pion `kept`) but the session's opening, a turn's usage and an end by its process exiting; each is written in
/// turn off the station's thread, a turn's end said once what came before it is (`settled`).
/// How much of a kept transcript's end is read for its running turn (lastOfTurn).
const TAIL = 1 << 20;

export class AcpRpcError extends Error {
  readonly rpcError: Json;

  constructor(kind: RuntimeKind, method: string, rpcError: Json) {
    super(`${kind} ${method}: ${errorText(rpcError)}`);
    this.rpcError = rpcError;
  }
}

export class KeptTranscript {
  private readonly kind: RuntimeKind;
  private readonly dir: string;
  private readonly fileId: (id: string) => string;
  /// Read again after a crash: what was written then is not written twice.
  private quiet = false;
  /// What is being written, in order.
  #writing: Promise<void> | null = null;

  constructor(kind: RuntimeKind, dir: string, fileId: (id: string) => string = (id) => id) {
    this.kind = kind;
    this.dir = dir;
    this.fileId = fileId;
  }

  keep(id: string, line: Json) {
    if (id === "" || this.quiet) return;
    const text = `${JSON.stringify({ time: wall.now(), ...line })}\n`;
    const path = join(this.dir, `${this.fileId(id)}.jsonl`);
    const write = async () => {
      try {
        if (this.kind === "acp") {
          const file = await open(path, constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            if (!(await file.stat()).isFile()) throw new Error("not a regular transcript");
            await file.writeFile(text);
          } finally {
            await file.close();
          }
        } else await appendFile(path, text);
      } catch (e) {
        log.warn(`agents::${this.kind}`, "a transcript line was not kept", { session: id, error: (e as Error).message });
      }
    };
    const next: Promise<void> = (this.#writing ?? Promise.resolve()).then(write);
    this.#writing = next;
    void next.then(() => {
      if (this.#writing === next) this.#writing = null;
    });
  }

  /// The last line of `type` kept of `id` since its last turn's end (null: none, or none in the file's last `TAIL`
  /// bytes): what a station taken up after a crash goes on from, where what the one before wrote was not yet
  /// acknowledged to its runner and comes again.
  lastOfTurn(id: string, type: string): Json | null {
    if (id === "") return null;
    let fd: number;
    try {
      fd = openSync(join(this.dir, `${this.fileId(id)}.jsonl`), this.kind === "acp" ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : "r"); // sync: once, as a crashed session is taken up, before it is told anything
    } catch {
      return null;
    }
    try {
      const stats = fstatSync(fd); // sync: as above
      if (!stats.isFile()) return null;
      const size = stats.size;
      const from = Math.max(0, size - TAIL);
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from); // sync: as above, its last TAIL bytes at most
      const lines = buf.toString("utf8").split("\n");
      if (from > 0) lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        let line: Json;
        try {
          line = JSON.parse(lines[i]!);
        } catch {
          continue;
        }
        if (line?.type === "end") return null;
        if (line?.type === type) return line;
      }
      return null;
    } finally {
      closeSync(fd); // sync: as above
    }
  }

  /// What is being written, done (null: nothing is).
  settled(): Promise<void> | null {
    return this.#writing;
  }

  ended(id: string, outcome: TurnOutcome) {
    this.keep(id, { type: "end", status: outcome.kind === "completed" ? "finished" : outcome.kind === "aborted" ? "cancelled" : "error", ...(outcome.kind === "failed" ? { error: { message: outcome.message } } : {}) });
  }

  /// `f`, nothing written of it.
  quietly(f: () => void) {
    this.quiet = true;
    try {
      f();
    } finally {
      this.quiet = false;
    }
  }
}

/// Where an ACP session's turn stands: the prompt whose answer ends it (ours, or one put in the turn that became a turn
/// of its own), and the prompts put in the running turn not answered yet.
type AcpTurn = { busy: boolean; aborting: boolean; closed: boolean; owner: string | null; steering: string[] };

export abstract class AcpSession extends OwnProcessSession<AcpTurn> {
  /// The model its turns run on (null when not known).
  model: string | null = null;
  /// The transcript the station keeps of it (null: the runtime's own is read).
  protected readonly transcript: KeptTranscript | null;
  /// When true, every runtime permission request is cancelled instead of granted.
  textOnly = false;

  constructor(driver: AcpDriver<any>, events: Events, transcript: KeptTranscript | null = null) {
    super(driver, "", { busy: false, aborting: false, closed: false, owner: null, steering: [] }, events);
    this.transcript = transcript;
  }

  /// An update of the session's usage (`owner`: the prompt whose turn it is in).
  protected updated(_update: Json, _owner: string | null): void {}
  /// The turn ends as `answer` says, before what is open of it ends.
  protected ending(_id: string, _answer: Json): void {}
  /// A steering or superseded prompt's answer was ignored while the turn continues.
  protected ignored(_id: string, _answer: Json): void {}
  /// What a message of the person's is given to it as.
  protected promptText(text: string): string {
    return text;
  }
  /// Number of proxy fast-reset / retry-start watchdog re-arms granted during the current silent stretch.
  get proxyRearms(): number {
    return this.#proxyRearms;
  }
  /// How long a running turn may stay silent with no tool call or background task open before its process is ended.
  protected stallMs(): number {
    return ACP_STALL_MS;
  }
  /// Optional shorter stall deadline (ms) when the running turn has already streamed a terminal runtime error notice
  /// (`agy` `noticeFailure`) and gone silent without returning `session/prompt`, or null to use `stallMs()`.
  protected terminalNoticeGraceMs(): number | null {
    return null;
  }
  /// Accumulated assistant text since the last non-text turn step in this turn (synced from live text deltas and
  /// `snapshot.saidLast`), so subclasses can inspect terminal runtime error notices on stall or mid-turn exit.
  protected saidLast(): string {
    return this.#saidLast;
  }
  /// Whether a silent stall sets `stalled: true` so `sessions_actors` automatically reopens and continues it.
  /// Only `agy` with `agyFastReset` enabled opts in; runtimes at the 15-minute ceiling surface the failure notice right away instead of waiting 45 minutes.
  protected autoReopenOnStall(): boolean {
    return false;
  }
  /// Whether tool calls left `in_progress` once the model resumes thinking, text, or a superseded steering prompt
  /// move out of `#calls` so the stall timer can re-arm. Opt-in under `agy`'s `agyFastReset`; off by default so
  /// backgrounded workflows/subagents never trigger 4-minute silent-turn kills.
  protected backgroundCallsRearmStall(): boolean {
    return false;
  }
  /// What a snapshot keeps besides the protocol's (the runtime's own), and takes back.
  protected kept(): Record<string, unknown> {
    return {};
  }
  protected taken(_snapshot: Json): void {}

  /// Whether it is open (`opened`): what it says of its past before is no turn's.
  #open = false;
  /// Whether it opened via session/load (cleared once the first turn ends or replays).
  #resumed = false;
  /// Original prompt text of the running turn, kept for one-shot resend on agy session/load ghost replay.
  #pendingPrompt: string | null = null;
  /// Previous prompt id when the reader reported `loadReplay`, resent after `heardHosted` finishes `take(turn)`.
  #resendFrom: string | null = null;
  /// The running turn's calls open and its background tasks, as its live steps say: while any runs, the turn may be
  /// quiet (`ACP_STALL_MS`).
  #calls = new Set<string>();
  /// Calls moved out of `#calls` by `#backgroundOpenCalls` that have not yet emitted a completion `end` event.
  #bgCalls = new Set<string>();
  /// Set when the main session streams assistant text while a main-session call is still in `#bgCalls` (e.g.
  /// `run_workflow` or a backgrounded subagent waiting for reactive wakeup inside `session/prompt`). Passive wait
  /// steps up from the 4-minute watchdog to the 15-minute `ACP_STALL_MS` ceiling until that call ends, thinking or
  /// a new foreground tool starts, or a steer arrives.
  #awaitingBgAfterText = false;
  #background = 0;
  /// Calls off the running turn's deadline for hearing something.
  #stallDeadline: (() => void) | null = null;
  /// Number of proxy fast-reset / retry-start watchdog re-arms already granted since the last ACP activity.
  #proxyRearms = 0;
  /// Its process was ended for its turn heard nothing (`ACP_STALL_MS` or `AGY_STALL_MS`).
  #stalled = false;
  /// Timeout duration (ms) that fired `#stalled`, so `exitOutcome` reports the actual deadline.
  #stalledMs: number | null = null;
  /// Whether `#stalled` fired at the 15-minute ceiling while passively waiting on a backgrounded call.
  #stalledPassiveWait = false;
  /// Accumulated assistant text since the last non-text turn step (capped to keep tail lines bounded).
  #saidLast = "";
  /// Driver clock timestamp (ms) when the current armed silent stretch began (null when disarmed or idle).
  #silentSince: number | null = null;

  /// Open: session/new's or session/load's answer (`result`) says what it runs on besides. What it says of its past
  /// before is no turn's (the program is told).
  opened(_result: Json, resumed = false) {
    this.#open = true;
    this.#resumed = resumed;
    (this.proc as typeof this.proc | undefined)?.say("acpOpened", resumed ? { resumed: true } : {});
  }

  /// The program started again reads it from what it was told last: the session it is, open.
  protected attached() {
    const proc = this.proc as typeof this.proc | undefined;
    if (proc === undefined) return;
    if (this.sessionId !== "") proc.say("acpSession", { id: this.sessionId });
    if (this.#open) proc.say("acpOpened", this.#resumed ? { resumed: true } : {});
  }

  named(id: string) {
    super.named(id);
    (this.proc as typeof this.proc | undefined)?.say("acpSession", { id });
  }

  /// A session made new: the transcript says so first.
  began(cwd: string) {
    this.transcript?.keep(this.sessionId, { type: "session", id: this.sessionId, cwd });
  }

  /// Its opening given up (`OpenOptions.signal`): every request waiting fails with `error` now.
  gaveUp(error: Error) {
    this.waiting.failAll(error);
  }

  /// A request whose answer is waited for: an error answer rejects.
  request(id: string, method: string, params: Json, timeoutMs?: number): Promise<Json> {
    const answer = this.waiting.wait(id, (m) => (m?.error !== undefined ? this.kind === "acp" ? new AcpRpcError(this.kind, method, m.error) : new Error(`${this.kind} ${method}: ${errorText(m.error)}`) : null), undefined, timeoutMs);
    this.proc.write(rpc(id, method, params));
    return answer;
  }

  /// A request whose answer is not waited for.
  protected send(method: string, params: Json) {
    this.proc.write(rpc(`${method}:${uuid()}`, method, params));
  }

  /// A line the program gives this: a request of the runtime's, or the answer to one of ours.
  protected heard(line: string) {
    const message = parseLine(this.kind, line);
    if (message === undefined) return;
    const id = message.id;
    if (message.method === "session/request_permission" && id !== undefined) return this.permit(id, message.params);
    // A request of its own the station has no answer for (asking the person a question, a plan to approve): what it
    // asks is answered in the chat, not here.
    if (message.method !== undefined) {
      if (id !== undefined) this.proc.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `${message.method} is not supported` } }));
      return;
    }
    this.waiting.answer(id, message);
  }

  /// What the program says of the session for this alone: the transcript's lines, its usage, a prompt's answer.
  protected took(e: Json): boolean {
    this.#watch(e);
    if (e?.type === "kept") {
      this.transcript?.keep(this.sessionId, e.line);
      return true;
    }
    if (e?.type === "usage") {
      this.updated(e.update, typeof e.owner === "string" ? e.owner : null);
      return true;
    }
    if (e?.type === "answered") {
      if (e.outcome !== undefined) {
        this.#resumed = false;
        this.#pendingPrompt = null;
        this.ending(String(e.id), e.answer);
      } else this.ignored(String(e.id), e.answer);
      return true;
    }
    if (e?.type === "loadReplay") {
      this.#resumed = false;
      this.#resendFrom = typeof e.id === "string" ? e.id : "";
      return true;
    }
    return false;
  }

  protected override heardHosted(heard: Heard): void | Promise<void> {
    const meaningful = heard.events.length > 0 || (heard.lines?.length ?? 0) > 0;
    if (meaningful) this.#proxyRearms = 0;
    const out = super.heardHosted(heard);
    if (this.#resendFrom !== null) {
      const prev = this.#resendFrom;
      this.#resendFrom = null;
      this.resendPrompt(prev);
    }
    // (something heard: its deadline starts again, once what it said is taken; an empty offset-ack batch from an
    // ignored frame like `user_message_chunk` carries no turn progress and must not reset the stall watchdog based on
    // whether the previous batch's ack arrived first)
    if (!meaningful) return out;
    this.#armStall();
    if (out instanceof Promise) return out.then(() => this.#armStall());
    return out;
  }

  #hasMainBgCall(): boolean {
    for (const id of this.#bgCalls) {
      if (id.startsWith("call:")) return true;
    }
    return false;
  }

  /// Whether the turn is waiting passively after assistant text for an in-progress main-session backgrounded call.
  #isPassiveBgWait(): boolean {
    return this.#awaitingBgAfterText && this.#hasMainBgCall();
  }

  /// Moves foreground calls for the main session (`call:`) or one subagent (`sub:<child>:call:`) into `#bgCalls` once
  /// that session moves on to thinking, text, or a superseded steering prompt (`parse_acp` `Live.background_open`).
  /// Active only when `backgroundCallsRearmStall()` is enabled.
  #backgroundOpenCalls(prefix = "call:") {
    if (!this.backgroundCallsRearmStall()) return;
    for (const id of this.#calls) {
      if (id.startsWith(prefix)) {
        this.#calls.delete(id);
        this.#bgCalls.add(id);
      }
    }
  }

  /// What the running turn has open, as its events say.
  #watch(e: Json) {
    if (e?.type === "turnStarted") {
      this.#stalled = false;
      this.#stalledMs = null;
      this.#stalledPassiveWait = false;
      this.#proxyRearms = 0;
      this.#saidLast = "";
      this.#silentSince = null;
      this.#calls.clear();
      this.#bgCalls.clear();
      this.#awaitingBgAfterText = false;
      this.#background = 0;
      return;
    }
    if (e?.type === "turnEnded") {
      this.#proxyRearms = 0;
      this.#saidLast = "";
      this.#silentSince = null;
      this.#calls.clear();
      this.#bgCalls.clear();
      this.#awaitingBgAfterText = false;
      this.#background = 0;
      this.#stopStall();
      this.onTurnEnded();
      return;
    }
    if (e?.type === "answered") {
      if (e.outcome === undefined && this.turn.busy) {
        this.#backgroundOpenCalls("call:");
        this.#awaitingBgAfterText = false;
      }
      return;
    }
    if (e?.type !== "live") return;
    const live = e.event;
    if (live?.kind === "start" && live.step === "tool" && typeof live.id === "string") {
      this.#calls.add(live.id);
      this.#bgCalls.delete(live.id);
      if (!live.id.startsWith("sub:")) {
        this.#awaitingBgAfterText = false;
        this.#saidLast = "";
      }
    } else if (live?.kind === "end" && typeof live.id === "string") {
      this.#calls.delete(live.id);
      const wasBg = this.#bgCalls.delete(live.id);
      if (wasBg && !live.id.startsWith("sub:")) this.#awaitingBgAfterText = false;
    } else if (live?.kind === "tasks") {
      this.#background = Array.isArray(live.tasks) ? live.tasks.length : 0;
    } else if (
      typeof live?.id === "string" &&
      ((live.kind === "start" && (live.step === "text" || live.step === "thinking")) || (live.kind === "delta" && live.field === "text"))
    ) {
      if (!live.id.startsWith("sub:")) {
        this.#backgroundOpenCalls("call:");
        const isAssistantText = (live.kind === "start" && live.step === "text") || (live.kind === "delta" && live.field === "text" && live.id.endsWith("/text"));
        if (isAssistantText) {
          if (live.kind === "delta" && typeof live.text === "string") {
            this.#saidLast += live.text;
            if (this.#saidLast.length > 16384) this.#saidLast = `\n${this.#saidLast.slice(-8192)}`;
          }
          if (this.backgroundCallsRearmStall() && this.#hasMainBgCall()) this.#awaitingBgAfterText = true;
        } else {
          this.#awaitingBgAfterText = false;
          this.#saidLast = "";
        }
      } else {
        const saidAt = live.id.indexOf(":said:");
        if (saidAt > 4) this.#backgroundOpenCalls(`${live.id.slice(0, saidAt)}:call:`);
      }
    }
  }

  /// Its running turn's deadline for hearing something, from now (or subtracting elapsed silence after a handover when
  /// `preserveElapsed` is true): only while it runs, is not being stopped (that has its own deadline, own-process.ts
  /// `abort`), and has no foreground call open and nothing in the background. When passively waiting after assistant
  /// text on a main-session backgrounded call, the deadline steps up to the 15-minute `ACP_STALL_MS` ceiling so
  /// legitimate waits are not killed at 4 min while hung calls still terminate. When `terminalNoticeGraceMs()` returns
  /// a shorter grace window (e.g. `agy` already streamed a fatal `⚠ agent executor error:` banner without returning
  /// `session/prompt`), use that shorter grace window so dead turns recover quickly.
  #armStall(preserveElapsed = false) {
    this.#stopStall();
    const proc = this.proc as typeof this.proc | undefined;
    if (proc === undefined || this.turn.closed || !this.turn.busy || this.stopAsked() || this.#calls.size > 0 || this.#background > 0) {
      this.#silentSince = null;
      return;
    }
    const passiveBgWait = this.#isPassiveBgWait();
    const baseMs = passiveBgWait ? Math.max(this.stallMs(), ACP_STALL_MS) : this.stallMs();
    const noticeGrace = this.terminalNoticeGraceMs();
    const terminalNotice = noticeGrace !== null && noticeGrace < baseMs;
    const ms = terminalNotice ? noticeGrace : baseMs;
    const now = this.driver.fibers.now();
    const since = preserveElapsed && this.#silentSince !== null ? this.#silentSince : now;
    this.#silentSince = since;
    const elapsed = preserveElapsed ? Math.max(0, now - since) : 0;
    const waitMs = Math.max(0, ms - elapsed);
    // timer: a timeout or deadline (a running ACP turn that hears nothing for ms has its process ended)
    this.#stallDeadline = this.driver.fibers.after(waitMs, () => {
      this.#stallDeadline = null;
      if (this.turn.closed || !this.turn.busy || this.stopAsked() || this.#calls.size > 0 || this.#background > 0) return;
      this.#stalled = true;
      this.#stalledMs = ms;
      this.#stalledPassiveWait = passiveBgWait;
      this.endProcess(
        terminalNotice
          ? `its turn emitted a terminal error notice and heard nothing for ${ms / 1000} s`
          : passiveBgWait
            ? `its turn heard nothing for ${ms / 60_000} min while waiting on a backgrounded call`
            : `its turn heard nothing for ${ms / 60_000} min with no call open`,
      );
    });
  }

  /// Called when a turn finishes (`turnEnded`, after `settled()` has run).
  protected onTurnEnded(): void {}

  /// Whether the running turn may still read `_proxy_reset.json` (checked before disk I/O so notifications when idle
  /// or past `ACP_PROXY_MAX_REARMS` do no I/O; remains true while foreground tool calls are open so `#lastProxySeq`
  /// advances without letting a stale `seq` replay as a re-arm after the call finishes).
  protected canObserveProxySignal(): boolean {
    const proc = this.proc as typeof this.proc | undefined;
    if (proc === undefined || this.turn.closed || !this.turn.busy || this.stopAsked()) return false;
    return this.#proxyRearms < ACP_PROXY_MAX_REARMS;
  }

  /// Whether the running turn is currently eligible for a bounded proxy watchdog re-arm.
  protected canRearmStallForProxy(): boolean {
    return this.canObserveProxySignal() && this.#calls.size === 0 && this.#background === 0 && !this.#isPassiveBgWait();
  }

  /// Re-arms the running turn's stall deadline when the per-process upstream proxy triggers a bounded silent-stream
  /// reset or starts the subsequent retry attempt, so `agy`'s internal HTTP retries (which emit no ACP frames) are not
  /// killed before Level 1 or Level 2 passthrough can complete. Hard-capped at `ACP_PROXY_MAX_REARMS` per silent stretch.
  protected rearmStallForProxy(): boolean {
    if (!this.canRearmStallForProxy()) return false;
    this.#proxyRearms += 1;
    this.#armStall();
    return true;
  }

  #stopStall() {
    this.#stallDeadline?.();
    this.#stallDeadline = null;
  }

  /// Seeds what is open of a turn taken up (a snapshot's or a crash's live steps): its tool calls (a subagent's too),
  /// partitioning calls already backgrounded (`live.background`) into `#bgCalls` when `backgroundCallsRearmStall()` is
  /// enabled, named by their live step ids (`call:…`, `sub:<child>:call:…`) so their `end` events clear them.
  #seed(state: Json) {
    this.#calls.clear();
    this.#bgCalls.clear();
    this.#awaitingBgAfterText = false;
    this.#background = 0;
    const rearm = this.backgroundCallsRearmStall();
    const bg = rearm ? new Set(Array.isArray(state?.live?.background) ? state.live.background.filter((id: unknown): id is string => typeof id === "string") : []) : new Set<string>();
    for (const id of Array.isArray(state?.live?.open) ? state.live.open : []) {
      if (typeof id !== "string" || !id.startsWith("call:")) continue;
      if (bg.has(id)) this.#bgCalls.add(id);
      else this.#calls.add(id);
    }
    for (const child of Array.isArray(state?.children) ? state.children : []) {
      if (!Array.isArray(child) || typeof child[0] !== "string") continue;
      const childBg = rearm ? new Set(Array.isArray(child[1]?.live?.background) ? child[1].live.background.filter((id: unknown): id is string => typeof id === "string") : []) : new Set<string>();
      for (const id of Array.isArray(child[1]?.live?.open) ? child[1].live.open : []) {
        if (typeof id !== "string" || !id.startsWith("call:")) continue;
        const scoped = `sub:${child[0]}:${id}`;
        if (childBg.has(id)) this.#bgCalls.add(scoped);
        else this.#calls.add(scoped);
      }
    }
    if (rearm && this.#calls.size === 0 && this.#hasMainBgCall() && typeof state?.live?.said === "string" && state.live.said.endsWith("/text")) {
      this.#awaitingBgAfterText = true;
    }
  }

  async adopted() {
    await super.adopted();
    this.#armStall(true);
  }

  /// A turn its process went away during, ended for it heard nothing: failed as such (its notice offers 重试).
  protected override exitOutcome(said: string, why: string): TurnOutcome {
    const outcome = super.exitOutcome(said, why);
    if (outcome.kind !== "failed" || !this.#stalled) return outcome;
    const mins = (this.#stalledMs ?? this.stallMs()) / 60_000;
    const message = this.#stalledPassiveWait
      ? `${runtimeLabel(this.kind)} heard nothing from its model for ${mins} minutes while waiting on a backgrounded call: its process was ended`
      : `${runtimeLabel(this.kind)} heard nothing from its model for ${mins} minutes with no tool running: its process was ended`;
    return this.autoReopenOnStall() && !this.#stalledPassiveWait
      ? { kind: "failed", reason: "network", message, stalled: true }
      : { kind: "failed", reason: "network", message, silent: true };
  }

  protected override exited(said: string, stderr: string): void | Promise<void> {
    this.#stopStall();
    return super.exited(said, stderr);
  }

  async dispose() {
    this.#stopStall();
    await super.dispose();
  }

  detach() {
    this.#stopStall();
    super.detach();
  }

  private resendPrompt(previous: string) {
    const text = this.#pendingPrompt;
    this.#pendingPrompt = null;
    if (text === null || this.turn.closed || !this.turn.busy || this.turn.aborting) return;
    const owner = `${PROMPT}${uuid()}`;
    this.turn.owner = owner;
    log.info(`agents::${this.kind}`, "agy session/load replayed history on first prompt; resending prompt", { session: this.sessionId, previous, owner });
    this.proc.say("acpPrompt", { owner, resend: true });
    this.proc.write(rpc(owner, "session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: this.promptText(text) }] }));
  }

  protected settled(): Promise<void> | null {
    return this.transcript?.settled() ?? null;
  }

  /// A permission it asks: granted for this call, as the other runtimes run without approvals here, and only for it
  /// (nothing of it is kept in the runtime's settings); refused when it offers no way to allow just this call.
  private permit(id: Json, params: Json) {
    if (this.textOnly || (this.kind === "acp" && (!this.turn.busy || this.turn.closed || this.turn.aborting || params?.sessionId !== this.sessionId))) {
      this.proc.write(JSON.stringify({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } }));
      return;
    }
    const offered: Json[] = Array.isArray(params?.options) ? params.options : [];
    const chosen = offered.find((o) => o?.kind === "allow_once" && (this.kind !== "acp" || (typeof o.optionId === "string" && o.optionId.trim() !== "")));
    const result = chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : { outcome: { outcome: "cancelled" } };
    this.proc.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  /// Its process went away during a turn: what was being said is written by the program (its steps end there), its end
  /// here.
  protected cutShort(_said: string, outcome: TurnOutcome) {
    this.#pendingPrompt = null;
    this.transcript?.ended(this.sessionId, outcome);
  }

  async prompt(text: string, options?: { resend?: boolean }) {
    this.startable();
    const owner = `${PROMPT}${uuid()}`;
    this.#pendingPrompt = text;
    this.turn.busy = true;
    this.turn.owner = owner;
    // Only suppress the kept `user` line when this reopen actually went through `session/load` onto the same
    // transcript; if `session/load` was refused and a fresh conversation opened via `session/new`, keep it.
    const resend = options?.resend === true && this.#resumed;
    this.proc.say("acpPrompt", resend ? { owner, resend: true } : { owner, ...(this.transcript !== null ? { text } : {}) });
    this.proc.write(rpc(owner, "session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: this.promptText(text) }] }));
    this.#stalled = false;
    this.#stalledMs = null;
    this.#stalledPassiveWait = false;
    this.#proxyRearms = 0;
    this.#saidLast = "";
    this.#silentSince = null;
    this.#calls.clear();
    this.#bgCalls.clear();
    this.#awaitingBgAfterText = false;
    this.#background = 0;
    this.#armStall();
  }

  /// Not into the running turn: the station gives it as the next turn's.
  async steer(_text: string): Promise<boolean> {
    return false;
  }

  private injectPrompt(text: string, takeOver: boolean): boolean {
    if (this.turn.closed || !this.turn.busy || this.turn.aborting) return false;
    const id = `${STEER}${uuid()}`;
    const steering = new Set(this.turn.steering);
    if (takeOver) {
      if (this.turn.owner !== null) steering.add(this.turn.owner);
      this.turn.owner = id;
    } else {
      steering.add(id);
    }
    this.turn.steering = [...steering];
    this.proc.say("acpInject", { id, takeOver, ...(this.transcript !== null ? { text } : {}) });
    this.proc.write(rpc(id, "session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: this.promptText(text) }] }));
    this.#saidLast = "";
    this.#silentSince = null;
    this.#awaitingBgAfterText = false;
    this.#armStall();
    return true;
  }

  /// Into the running turn as a prompt of its own, read at the turn's next step and answered with it. Not when nothing
  /// runs: it would be a turn of its own, which the station starts itself.
  protected promptInto(text: string): boolean {
    return this.injectPrompt(text, false);
  }

  /// Into the running turn as a prompt that takes ownership of it from the current prompt (the runtime answers the
  /// superseded prompt immediately and answers this one when the turn finishes). Not when nothing runs.
  protected promptTakeover(text: string): boolean {
    return this.injectPrompt(text, true);
  }

  /// Asked to stop its running turn (own-process.ts `abort`): its deadline for hearing something is the stop's now.
  protected cancel() {
    this.#stopStall();
    this.proc.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } }));
  }

  /// What the station that handed it over knew of it.
  handed(snapshot: AcpSnapshot) {
    this.sessionId = snapshot.id;
    this.turn = { busy: snapshot.turn.busy, aborting: snapshot.turn.aborting, closed: false, owner: snapshot.owner ?? null, steering: snapshot.steering ?? [] };
    this.liveState = { live: snapshot.live, said: snapshot.said ?? null, calls: snapshot.calls ?? [], saidLast: snapshot.saidLast ?? "", ...(snapshot.saidMsg ? { saidMsg: snapshot.saidMsg } : {}), children: snapshot.children ?? [], loading: false, session: snapshot.id };
    this.toolsUrl = snapshot.tools;
    this.model = snapshot.model ?? this.model;
    this.#saidLast = typeof snapshot.saidLast === "string" ? snapshot.saidLast : "";
    this.#silentSince = snapshot.turn.busy && typeof snapshot.silentSince === "number" && Number.isFinite(snapshot.silentSince) && snapshot.silentSince >= 0 ? snapshot.silentSince : null;
    this.#proxyRearms =
      snapshot.turn.busy && typeof snapshot.proxyRearms === "number" && Number.isInteger(snapshot.proxyRearms) && snapshot.proxyRearms > 0
        ? Math.min(snapshot.proxyRearms, ACP_PROXY_MAX_REARMS)
        : 0;
    this.#open = true;
    this.taken(snapshot);
    this.#seed(this.liveState);
  }

  /// What the program read again of what the station before had handled of its output when it crashed: the session,
  /// whether a turn runs, what the turn had said and called so far; what it was opened with and the running turn's
  /// usage, read here as if heard now, nothing of it written again.
  replayed(replayed: Replayed, resume: string | undefined) {
    this.sessionId = replayed.session || (resume ?? "");
    const t = replayed.turn ?? {};
    this.turn = { busy: t.busy === true, aborting: false, closed: false, owner: null, steering: [] };
    this.liveState = replayed.live ?? null;
    this.#saidLast = typeof replayed.live?.saidLast === "string" ? replayed.live.saidLast : "";
    this.#silentSince = null;
    this.#proxyRearms = 0;
    this.#seed(this.liveState);
    this.#open = true;
    const configured = this.model;
    if (replayed.opened !== undefined && replayed.opened !== null) this.opened(replayed.opened);
    if (configured !== null) this.model = configured;
    const again = () => {
      for (const update of replayed.usages ?? []) this.updated(update, null);
    };
    if (this.transcript !== null) this.transcript.quietly(again);
    else again();
  }

  snapshot(): AcpSnapshot {
    const silentSince = this.#silentSince;
    const proxyRearms = this.#proxyRearms;
    this.#stopStall();
    const frozen = this.handOver();
    const turn = frozen?.turn ?? this.turnNow();
    const state = frozen?.live ?? this.liveState ?? {};
    const busy = turn.busy === true;
    return {
      runtime: this.kind,
      id: this.sessionId,
      runner: this.proc.info.id,
      turn: { busy, aborting: turn.aborting === true },
      tools: this.toolsUrl,
      live: state.live ?? { open: [], said: null, n: 0, phase: null },
      model: this.model,
      owner: turn.owner ?? null,
      steering: turn.steering ?? [],
      said: state.said ?? null,
      calls: state.calls ?? [],
      saidLast: (typeof state.saidLast === "string" && state.saidLast !== "" ? state.saidLast : this.#saidLast),
      ...(state.saidMsg ? { saidMsg: state.saidMsg } : {}),
      children: state.children ?? [],
      ...(busy && silentSince !== null ? { silentSince } : {}),
      ...(busy && proxyRearms > 0 ? { proxyRearms } : {}),
      ...this.kept(),
    };
  }
}

/// How a runtime's process is started for a session, and what the protocol's own requests carry of it.
export type AcpStart = {
  /// Only initialize: a runtime may prepare its profile dependencies before it can speak ACP.
  initializeTimeoutMs?: number;
  command: string;
  args: string[];
  env: Record<string, string>;
  /// The `_meta` of initialize, session/new and session/load (Grok Build's rules).
  meta?: Json;
  /// What session/new and session/load are given besides the working directory and the station's tools.
  opening?: Json;
  /// Alternate MCP server URL sent in `session/new` and `session/load` (e.g., `unix://<data>/run/mcp.sock`).
  mcpUrl?: string;
  /// How a session it keeps is taken up: `session/load` (its history said again, no turn's), or `session/resume` where
  /// the runtime goes on without saying it (fx).
  resumeMethod?: "session/load" | "session/resume";
};

/// An opening given up (`OpenOptions.signal`): failed here, so that nothing more of it is started.
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("open aborted");
}

export abstract class AcpDriver<S extends AcpSession> extends OwnProcessDriver<S> {
  /// Whether the station keeps its transcript (KeptTranscript).
  protected readonly keepsTranscript: boolean = false;

  hosting(): Hosting {
    return { kind: "acp", flavor: this.runtime(), kept: this.keepsTranscript };
  }

  /// A session of it, not open yet (`start`: what `starting` built when opening a new process).
  protected abstract session(options: OpenOptions, events: Events, start?: AcpStart): S;
  /// How its process is started for a session (`probe`: one opened only to learn what it offers, with no tools of the
  /// station's, nothing of it kept). What must be there first is made here; a session it would not find to load fails
  /// here, before anything starts, so that the caller starts afresh.
  protected abstract starting(options: OpenOptions, probe: boolean): AcpStart | Promise<AcpStart>;
  /// Once initialize is answered (`answer`): signing in, its version.
  protected async initialized(_session: S, _answer: Json, _options: OpenOptions): Promise<void> {}
  /// Once the session is open: what it runs with (no approvals, its model).
  protected async ready(_session: S, _options: OpenOptions, _probe: boolean): Promise<void> {}

  open(options: OpenOptions, events: Events): Promise<S> {
    return this.begin(options, events, false);
  }

  protected async begin(options: OpenOptions, events: Events, probe: boolean): Promise<S> {
    throwIfAborted(options.signal);
    const start = await this.starting(options, probe);
    // (given up while it was made ready: no process started)
    throwIfAborted(options.signal);
    // An opening that failed is nobody's: what its process says as it is ended (its `closed`) is not told. Told, it
    // would close the session's process opened after it under the same open (`agy` opening again, its process ended
    // late: ccvm 2026-11-22, the session's live process taken for gone and its turn heard by no one).
    let failed = false;
    const session = this.session(options, (event) => {
      if (!failed) events(event);
    }, start);
    session.toolsUrl = options.mcpUrl;
    session.textOnly = options.textOnly === true;
    await this.start(session, options, start.command, start.args, start.env);
    const signal = options.signal;
    // Given up while it opens: what it waits on fails at once, and its process is ended below.
    const onAbort = () => session.gaveUp(new Error("open aborted"));
    try {
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
        // (given up as it started)
        if (signal.aborted) throw new Error("open aborted");
      }
      const meta = start.meta === undefined ? {} : { _meta: start.meta };
      const answer = await session.request(INIT, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: CLIENT, ...meta }, start.initializeTimeoutMs);
      await this.initialized(session, answer, options);
      await this.openSession(session, options, start, probe, meta);
      await this.ready(session, options, probe);
      // (what it keeps of its opening written before it is anyone's)
      await session.adopted();
      throwIfAborted(signal);
    } catch (error) {
      failed = true;
      await session.dispose();
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    return session;
  }

  /// The MCP servers session/new and session/load are given for the station's tools at `url`: `stillfail` alone, but
  /// where a runtime mounts them apart (agy.ts).
  protected toolServers(url: string, options: OpenOptions): Json[] {
    return mcpServers(url, options.mcpToken);
  }

  protected async openSession(session: S, options: OpenOptions, start: AcpStart, probe: boolean, meta: Json) {
    const mcpUrl = probe || options.textOnly || options.mcpUrl === "" ? "" : (start.mcpUrl ?? options.mcpUrl);
    const opening = { cwd: options.cwd, mcpServers: mcpUrl === "" ? [] : this.toolServers(mcpUrl, options), ...start.opening, ...meta };
    let opened: Json;
    if (options.resume !== undefined) {
      session.named(options.resume);
      opened = await session.request(OPEN, start.resumeMethod ?? "session/load", { sessionId: options.resume, ...opening });
    } else {
      opened = await session.request(OPEN, "session/new", opening);
      const id = opened?.result?.sessionId;
      if (typeof id !== "string" || id === "") throw new Error(`${runtimeLabel(this.runtime())} named no session`);
      session.named(id);
      if (!probe) session.began(options.cwd);
    }
    session.opened(opened?.result, options.resume !== undefined);
  }

  protected handedOver(options: OpenOptions, snapshot: Json, _info: RunnerInfo, events: Events): S {
    const session = this.session(options, events);
    session.handed(snapshot as AcpSnapshot);
    return session;
  }

  protected crashed(options: OpenOptions, replayed: Replayed, _info: RunnerInfo, events: Events): S | Promise<S> {
    const session = this.session(options, events);
    session.model = options.model ?? profileModel(options.profile) ?? session.model;
    session.replayed(replayed, options.resume);
    session.toolsUrl = options.mcpUrl || null;
    return session;
  }
}
