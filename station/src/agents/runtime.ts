// The seam between the station and a coding-agent runtime (Claude Code, Codex, DeepSeek Harness, Grok Build, Cursor, Devin, Hermes Agent, Antigravity CLI, Pi, Copilot, Kiro, CodeBuddy), as the Rust station's
// runtime/mod.rs has it: everything above is runtime-agnostic. A driver opens sessions; what a session's runtime does
// comes back as events, in order, to the one listener it was opened with. Processes run under runners (./runner.ts): a
// station that starts again takes its sessions up from the runners (`adopt`), from what the previous one left
// (`snapshot`) or, after a crash, from what the runner kept unread.
import type { Router } from "./mb-agents.ts";
import { startEnv } from "../ops/agent-env.ts";
import type { SessionGitIdentity } from "../ops/git-identity.ts";

/// The runtimes a station runs, in the order they are offered.
export type RuntimeKind = "claude" | "codex" | "dsh" | "grok" | "cursor" | "devin" | "hermes" | "agy" | "pi" | "copilot" | "kiro" | "fx" | "acp" | "mar" | "codebuddy";
export const RUNTIME_KINDS: RuntimeKind[] = ["claude", "codex", "dsh", "grok", "cursor", "devin", "hermes", "agy", "pi", "copilot", "kiro", "fx", "acp", "mar", "codebuddy"];
/// A runtime as stored or sent (a name of one of them), none for anything else.
export const runtimeKind = (v: unknown): RuntimeKind | undefined => (RUNTIME_KINDS as unknown[]).includes(v) ? (v as RuntimeKind) : undefined;
/// How a runtime is named to people.
export const runtimeLabel = (r: RuntimeKind) => (r === "claude" ? "Claude Code" : r === "codex" ? "Codex" : r === "dsh" ? "DeepSeek Harness" : r === "grok" ? "Grok Build" : r === "cursor" ? "Cursor" : r === "hermes" ? "Hermes Agent" : r === "agy" ? "Antigravity CLI" : r === "pi" ? "Pi" : r === "copilot" ? "GitHub Copilot" : r === "kiro" ? "Kiro" : r === "fx" ? "fx" : r === "acp" ? "ACP" : r === "mar" ? "Monoid Agent Runtime" : r === "codebuddy" ? "CodeBuddy" : "Devin");

/// A runtime rejected the requested model during `open()` (for example `agy` offered a non-empty model catalog that omits
/// the model, or `session/set_model` refused it with "Unknown model ID"). Carries `profileId` so `sessions_actors` can
/// cool down `(profile, model)` and fail over to another eligible profile without losing a resumed conversation.
export class ModelUnsupportedError extends Error {
  profileId: string | null;
  constructor(message: string, profileId: string | null = null) {
    super(message);
    this.profileId = profileId;
  }
}

/// What failed a turn, as people are told it (sessions/actor.ts `failureNotice`, the client's `failureText`): the account
/// (`auth`), the provider turning away where the request comes from (`refused`: a region it does not serve, an address
/// or `blocked`: its CDN's firewall turning the address away, said so in its answer), or turning it away without saying why (`denied`: a bare 403), a limit, the provider out of room, the way to it (`network`), the conversation grown past what the model takes
/// (`context`), else the model's own error; the process gone (`exited`), or the station's (`other`).
export type FailureReason = "auth" | "refused" | "blocked" | "denied" | "rate_limit" | "overloaded" | "network" | "context" | "model" | "exited" | "other";

/// `stalled`: ended for its silence, to be reopened at once (acp.ts `autoReopenOnStall`); `silent`: ended for its silence and
/// left to a person, never tried again by itself (the station's own retries of a model not reached pass it over).
export type TurnOutcome = { kind: "completed" } | { kind: "aborted" } | { kind: "failed"; reason: FailureReason; message: string; stalled?: boolean; silent?: boolean };

/// A turn's steps as they happen (runtime/mod.rs `LiveEvent`, the same JSON).
export type LiveEvent =
  | { kind: "start"; id: string; step: "text" | "thinking" | "tool"; tool?: string; input?: string; subagent?: boolean; parent?: string }
  /// `tokens`: how many tokens the model wrote by it, where the runtime says so instead of the words (Claude's thinking
  /// left out of the stream, its `estimated_tokens`): the rate counts these in place of guessing them of `text`.
  | { kind: "delta"; id: string; field: "text" | "input" | "output"; text: string; tokens?: number }
  | { kind: "end"; id: string }
  | { kind: "phase"; phase: "starting" | "requesting" | "responding" | "working" }
  /// What it has going in the background now, all of it (said again whenever it changes; none once its process ends).
  | { kind: "tasks"; tasks: BackgroundTask[] }
  /// Its checklist as it said it last, whole (an ACP runtime's `plan` update): a runtime that writes it with a tool
  /// call says it in its transcript instead (stillfail-pion `read_plan`).
  | { kind: "plan"; plan: PlanItem[] };

/// What a session's runtime says, in order.
export type RuntimeEvent =
  /// A turn started without a prompt of ours: input written while the previous turn was finishing became a turn.
  | { type: "turnStarted" }
  | { type: "turnEnded"; outcome: TurnOutcome }
  /// The runtime process (or its shared host) went away; the session is unusable.
  | { type: "closed"; why: string }
  /// The station's tools (its MCP endpoint) failed it as unreachable: what it says through them reaches nobody until its
  /// process starts again.
  | { type: "toolsLost"; why: string }
  /// It compacted its context (on its own as it filled, or asked for by hand): what it had read is now a summary.
  | { type: "compacted" }
  | { type: "live"; event: LiveEvent };

export type Profile = {
  id: string;
  runtime?: RuntimeKind;
  acp?: { command: string; args: string[] };
  /// The profile's home (CLAUDE_CONFIG_DIR / CODEX_HOME / DSH_HOME; Grok Build's GROK_HOME is its grok/, Cursor's keeps cursor/, Devin's devin/, Pi's PI_CODING_AGENT_DIR pi/).
  home: string;
  /// Whatever else the profile's config says (env, access kind, machine…): read by the drivers as runtime/*.rs do.
  [key: string]: unknown;
};

export type OpenOptions = {
  router?: Router;
  /// During adoption, use the runner handed over by Pion. Interrupt only the switching turn still waiting for its id.
  codexRunner?: string;
  codexInterruptPending?: boolean;
  /// The station's session key: the runner's id is made from it.
  key: string;
  profile: Profile;
  cwd: string;
  /// Runtime-native session id to resume; a new session when absent.
  resume?: string;
  model?: string;
  /// Reasoning effort, in the runtime's own terms.
  effort?: string;
  /// The most context it runs with, in tokens: it compacts on its own at it (sessions/context-cap.ts); none, the
  /// model's whole window. Taken by Claude Code, Codex and the Antigravity CLI alone, as they start.
  context?: number;
  /// Fast as the session is set (none: as its profile is), for a runtime that takes it as it starts (Claude Code).
  fast?: boolean;
  /// Run Claude Code interactively for this chat.
  tui?: boolean;
  /// Appended to the runtime's own system prompt.
  instructions: string;
  /// The skills of the session's workspace (its agent home's skills/, sessions/agent-home.ts), for a runtime that
  /// loads skills from a folder of the session's own (Cursor, Devin); not a session continued from a terminal's.
  skills?: string;
  /// Where the runtime keeps its own temporary files (Claude Code's `CLAUDE_CODE_TMPDIR`: its scratchpads and its
  /// background commands' output): the session's `tmp/` beside its workspace, so they are the session's storage, counted
  /// and let go with it (sessions/cold.ts); none for a session continued from a terminal.
  tmpDir?: string;
  /// Bearer token the session presents to the station's MCP endpoint.
  mcpToken: string;
  mcpUrl: string;
  /// External/session MCP server mounts, each as a separate `sf-<display>` -> `/mcp/x/<mount>` entry (Claude Code), a
  /// mount `[<display>=]<server>[@<station>]` (managed-mcp-config.ts `mountOf`): another station's is pinned to it.
  mcpServers?: readonly string[];
  /// Stable per-session routing id for provider affinity headers.
  route: string;
  /// An isolated, temporary text-only request. Drivers must explicitly support this without exposing their tools.
  textOnly?: boolean;
  noLocalTools?: boolean;
  hostIsolated?: boolean;
  /// Aborted when the station gives up opening this session (timeout, stop, suspend, close: `node.cancelOpen`): a driver
  /// that opens again after a failure stops there, and starts no process after it.
  signal?: AbortSignal;
  /// Called during takeover (`adopt`) after each completed step so the launcher resets its takeover deadline when a
  /// heavily loaded machine slows recovery down without hanging.
  taking?: () => void;
  /// Per-member Git commit identity resolved for this chat's starter.
  gitIdentity?: SessionGitIdentity | null;
};

export interface AgentSession {
  /// Runtime-native id: claude session id, codex thread id, dsh, grok, Devin or Pi session id, Cursor's agent id. Persist it to resume.
  id(): string;
  /// The version of the runtime serving this session, when it reports one (it may predate the installed binary).
  runtimeVersion?(): string | null;
  /// Whether the software page updates the executable serving this session.
  runtimeUpdateMatchesStation?(): Promise<boolean>;
  busy(): boolean;
  /// Starts a turn. Fails when a turn is already running (or the runtime cannot take one as it is).
  prompt(text: string, options?: { resend?: boolean }): Promise<void>;
  /// Adds input to the running turn. False when nothing is running or the turn cannot take it.
  steer(text: string): Promise<boolean>;
  /// Moves the tool calls the running turn waits on to the background (Claude's ctrl+b); nothing for a runtime that
  /// cannot.
  backgroundTools(): Promise<void>;
  /// Interrupts the running turn; its end still arrives as turnEnded.
  abort(): Promise<void>;
  /// Between turns, compacts its context (asked for by hand): it runs as a turn of its own, whose end arrives as
  /// turnEnded (failed when nothing could be compacted). Absent for a runtime that cannot.
  compact?(): Promise<void>;
  /// Between turns, takes the model and effort of `options` (opened as they were otherwise) from its next turn on,
  /// without a new process. False when it cannot: it is then started again on them.
  retune?(options: OpenOptions): boolean | Promise<boolean>;
  /// Between turns, its process can no longer take one as it is (an Antigravity CLI process whose borrowed sign-in
  /// runs out): ended and opened again before the next turn. Absent: never.
  outlived?(): boolean;
  /// When a turn ends on an unnamed runtime termination, whether the process's borrowed sign-in has already reached
  /// expiry under the turn. Absent: never.
  signInExpired?(): boolean;
  /// Explicit credential lease currently bound to this session's process (decoupled from concurrency slot leases).
  /// Absent or null: externally managed credential with no process-bound expiry.
  credentialLease?(): CredentialLease | null;
  /// Releases the session; ends the runtime process when it is not shared.
  dispose(): Promise<void>;
  /// Codex turn ownership during handover.
  runningTurnId?(): string | null;
  interruptPending?(): boolean;
  /// What a next station needs to take this session up (its turn's state): written by the session layer at handover.
  snapshot(): unknown;
  /// Lets go of the process without ending it (this station stops; a next one adopts it).
  detach(): void;
  /// The address of the station's tools the runtime was given (one taken up from another station: as it was given
  /// then); null when not known.
  mcpUrl?(): string | null;
  /// What it has going in the background past its turns (Claude's background commands and subagents): it ends with
  /// the process, and nothing of it reports back. Empty for a runtime that does not say.
  background?(): BackgroundTask[];
}

/// A background task of a runtime process: a subagent (resumed by its id) or a command; `startedAt` (ms) when it was
/// seen starting, where the runtime says (one from before it was kept says none).
export type BackgroundTask = { id: string; kind: "agent" | "command"; description: string; startedAt?: number };

/// An item of an agent's checklist (Claude Code's todos and tasks, Codex's plan, an ACP plan's entries): what, and
/// where it stands (completed, in_progress, or anything else: still to do).
export type PlanItem = { text: string; status: string };

/// The station's tools by their server's name.
export const TOOL_SERVERS = ["stillfail"];

/// A tool call's error that says the station's tools could not be reached at all (not that the tool refused).
export function unreachable(text: string): boolean {
  return /ECONNREFUSED|ECONNRESET|Unable to connect|is not connected|fetch failed|socket hang up|connection refused|failed to connect to mcp server/i.test(text);
}

/// Whether a call, by the name the station gives it, is to one of the station's tools: an MCP tool's name is
/// mcp__<server>__<tool>, or <server>__<tool> where a runtime calls it so itself (Grok Build).
export const stationTool = (name: string) => TOOL_SERVERS.some((s) => name.startsWith(`mcp__${s}__`) || name.startsWith(`${s}__`));

/// What a runtime's failures say beyond what all of them may: words of its error codes and phrases of its messages that
/// are about its account, or about its limits.
export type FailureWords = { authCodes?: string[]; auth?: string[]; limitCodes?: string[]; limit?: string[] };

/// What a provider says when an account itself is restricted (for example Anthropic's Verification Portal), even while
/// its OAuth token still answers `/v1/models` and `/api/oauth/usage` (FB-68).
const ACCOUNT_RESTRICTED = ["can't receive replies", "cannot receive replies", "verification portal"];
export function accountRestricted(text: string): boolean {
  const lower = text.toLowerCase();
  return ACCOUNT_RESTRICTED.some((s) => lower.includes(s));
}
/// What its messages (any runtime's) say when it is the account: signed out, a key refused, not allowed, or restricted.
const AUTH = ["unauthorized", "authenticat", "not logged in", "sign in", "log in", "api key", "permission_denied", "invalid credential", "bearer token", "invalid_token", "invalid_grant", "token expired", "expired token", "expiredtoken", ...ACCOUNT_RESTRICTED];
/// What they say when the provider turns away where the request comes from, whoever asks: its region. Only what says
/// so: a 403 that does not is `denied`, its cause not known.
const REFUSED = ["request not allowed", "unsupported_country", "unsupported country", "not available in your region", "region is not supported", "not authorized in this region", "user location is not supported"];
/// What a 403 is answered with when the provider's CDN firewall blocks the address it comes from (its IP's reputation:
/// a datacenter's, a shared proxy's, whatever region): its page (Cloudflare's, HTML where an API answer was due).
const BLOCK_PAGE = ["<html", "<!doctype html", "attention required", "just a moment", "cloudflare"];
/// What they say when an API key or prepaid provider account ran out of credits / balance (402 Payment Required,
/// OpenRouter "This request requires more credits", Anthropic "Your credit balance is too low", DeepSeek "insufficient
/// balance"). Recognized before AUTH phrases because messages often mention "API key" or "sign in".
export const CREDIT_LIMIT = [
  "payment required",
  "insufficient credits",
  "more credits",
  "out of credits",
  "not enough credits",
  "no credits",
  "credits exhausted",
  "insufficient balance",
  "credit balance",
  "insufficient_quota",
  "exceeded your current quota",
  "billing hard limit",
];
/// Whether a runtime failure message indicates HTTP 402 or exhausted prepaid credits/balance on a provider key.
export function isCreditFailure(text: string): boolean {
  const lower = text.toLowerCase();
  const words = lower.split(/[^\p{L}\p{N}_]+/u);
  return words.includes("402") || CREDIT_LIMIT.some((s) => lower.includes(s));
}
/// What they say when it is a limit: of rate, quota or usage, or an API key's prepaid credits run out (Anthropic's
/// "Credit balance is too low"): another account may well have room, so it is moved off as from a spent one.
const LIMIT = ["rate limit", "rate_limit", "quota", "usage limit", "limit reached", "resource_exhausted", "too many requests", ...CREDIT_LIMIT];
/// What they say when it is the provider: the model has no room for anyone just now (whatever account asks).
export const OVERLOADED = ["overloaded", "at capacity"];
/// What they say when the conversation no longer fits the model.
/// pi-ai (DeepSeek Harness on a provider's route) says "context overflow" where the provider gave no words of its own,
/// and its code is CONTEXT_WINDOW_EXCEEDED (FB-17).
const CONTEXT = ["context window", "context_window", "context length", "context_length", "context overflow", "prompt is too long", "maximum context", "too many tokens", "input is too long"];
/// What they say when the way to the provider broke: the request not sent, its answer cut off.
const NETWORK = /stream disconnected|error sending request|connection (?:reset|refused|closed|error|failed)|network error|timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|dns error|tls handshake/i;

/// The model whose own allowance a limit was, as the runtime named it (Claude Code's "You've reached your Fable limit.
/// Switch to another model…", or "You've hit your Fable limit · resets …": Fable has a weekly cap of its own, under the
/// account's), so it is told apart from the account's limit, whose quota then still shows room (#4365); null for the
/// account's own ("your weekly usage limit", "You've hit your weekly limit").
export function modelLimitOf(text: string): string | null {
  const name = /\b(?:reached|hit) your ([\w.\- ]+?) limit\b/i.exec(text)?.[1]?.trim();
  return name && !ACCOUNT_LIMIT.test(name) ? name : null;
}
const ACCOUNT_LIMIT = /\b(?:usage|session|weekly|daily|monthly|spend|rate|\d+[- ]hour)\b/i;

/// The rest of a failure, once neither the account, the provider nor a limit: the network, the conversation's size,
/// else the model.
export function failureRest(text: string): FailureReason {
  const lower = text.toLowerCase();
  if (CONTEXT.some((s) => lower.includes(s))) return "context";
  if (NETWORK.test(text)) return "network";
  return "model";
}

/// What failed a turn, from what the runtime said of it (its error's code first, where it gives one): the account, the
/// provider refusing it, a limit, the provider out of room, else `failureRest`.
export function failureOf(text: string, extra: FailureWords = {}): FailureReason {
  const lower = text.toLowerCase();
  const words = lower.split(/[^\p{L}\p{N}_]+/u);
  const word = (w: string) => words.includes(w);
  const says = (s: string) => lower.includes(s);
  const account = (more: string[] = []) => [...AUTH, ...(extra.auth ?? []), ...more].some(says);
  // A code decides before any phrase: a limit's message may well mention the account ("upgrade your subscription").
  if (["401", ...(extra.authCodes ?? [])].some(word)) return "auth";
  // A 403 is the account's where it says so, the request's origin where it says that; else not known.
  if (word("403")) return account(["token", "scope"]) ? "auth" : REFUSED.some(says) ? "refused" : BLOCK_PAGE.some(says) ? "blocked" : "denied";
  if (["429", "402", ...(extra.limitCodes ?? [])].some(word)) return "rate_limit";
  if (word("529")) return "overloaded";
  if (REFUSED.some(says)) return "refused";
  if (says("forbidden")) return "denied";
  if (CREDIT_LIMIT.some(says)) return "rate_limit";
  if (account()) return "auth";
  if ([...LIMIT, ...(extra.limit ?? [])].some(says)) return "rate_limit";
  if (OVERLOADED.some(says)) return "overloaded";
  return failureRest(text);
}

/// How a session's runtime process holds its credential, strictly decoupled from concurrency slot leases.
/// `kind` is the single source of truth for hot-reloadability (`isCredentialLeaseHotReloadable`):
/// - `hot_reloadable`: credential can be refreshed on disk or via a local door under a running process (e.g. borrowed Codex `auth.json`, borrowed Copilot local door).
/// - `process_bound`: credential is read once at process start and never hot-reloaded (e.g. borrowed `agy`, wired via `AgySession.credentialLease()`; Claude TUI machine token semantics); process must be evicted before expiry.
/// - `external`: externally managed or CLI self-refreshed credential with no station-enforced process expiry (e.g. own subscription, API key, env).
export type CredentialLeaseKind = "hot_reloadable" | "process_bound" | "external";

/// Explicit runtime credential lease bound to a session/process (decoupled from concurrency slots).
/// Hot-reloadability is derived solely from `kind` via `isCredentialLeaseHotReloadable(lease)` so invalid
/// combinations (such as `process_bound` with hot-reload enabled) are unrepresentable.
export type CredentialLease = {
  profileId: string;
  kind: CredentialLeaseKind;
  /// Epoch ms when the leased credential expires (`0` = borrowed with unknown expiry after crash adoption; `null` = no expiry).
  expiresAtMs: number | null;
  /// Epoch ms when the process opened on this lease (used by `credentialLeaseLentExpired` anti-loop guard).
  openedAtMs?: number | null;
};

/// Single source of truth for whether a credential lease can be hot-reloaded without evicting the runtime process.
export function isCredentialLeaseHotReloadable(lease: CredentialLease | null | undefined): boolean {
  return !lease || lease.kind !== "process_bound";
}

export function externalCredentialLease(profileId: string): CredentialLease {
  return { profileId, kind: "external", expiresAtMs: null };
}

export function hotReloadableCredentialLease(profileId: string, expiresAtMs: number | null, openedAtMs?: number | null): CredentialLease {
  return { profileId, kind: "hot_reloadable", expiresAtMs, ...(openedAtMs !== undefined ? { openedAtMs } : {}) };
}

export function processBoundCredentialLease(profileId: string, expiresAtMs: number | null, openedAtMs?: number | null): CredentialLease {
  return { profileId, kind: "process_bound", expiresAtMs, ...(openedAtMs !== undefined ? { openedAtMs } : {}) };
}

/// Between turns, whether a session's process must be evicted because its non-hot-reloadable credential lease
/// is within `renewMarginMs` of expiry (or has unknown expiry `0` after crash adoption).
export function credentialLeaseNeedsEviction(lease: CredentialLease | null | undefined, nowMs: number, renewMarginMs: number): boolean {
  if (!lease || isCredentialLeaseHotReloadable(lease) || lease.expiresAtMs === null) return false;
  return lease.expiresAtMs - nowMs < renewMarginMs;
}

/// Whether a credential lease has reached expiry within `expireMarginMs` (including `expiresAtMs === 0` after crash adoption).
export function credentialLeaseExpired(lease: CredentialLease | null | undefined, nowMs: number, expireMarginMs: number): boolean {
  if (!lease || lease.expiresAtMs === null) return false;
  return lease.expiresAtMs - nowMs <= expireMarginMs;
}

/// Whether a process-bound borrowed lease opened with a known expiry, ran for at least `minRunMs`, and has now expired.
export function credentialLeaseLentExpired(lease: CredentialLease | null | undefined, nowMs: number, expireMarginMs: number, minRunMs: number): boolean {
  if (!lease || isCredentialLeaseHotReloadable(lease) || lease.expiresAtMs === null || lease.expiresAtMs <= 0) return false;
  if (lease.openedAtMs === undefined || lease.openedAtMs === null) return false;
  return lease.expiresAtMs - nowMs <= expireMarginMs && nowMs - lease.openedAtMs >= minRunMs;
}

/// Explicit capability table for a runtime driver (backward-compatible: drivers omitting optional methods default to false).
export type DriverCapabilities = {
  /// Session reports between-turn process eviction via `outlived()`.
  outlived: boolean;
  /// Session classifies unnamed mid-turn terminations as expired borrowed sign-in via `signInExpired()`.
  signInExpired: boolean;
  /// Session supports in-process model/effort switching between turns (`retune()` / `session/set_model`).
  setModel: boolean;
  /// Driver sends runtime protocol `_meta` on session open/load (e.g. `agy` `_meta.antigravity.systemPrompt.append`,
  /// `grok` `_meta.rules`; `pi` uses `STILLFAIL_PI_SETUP` env instead and its Pion `opening_meta_json` carries only
  /// host-side session file paths, so `pi.openMeta` is `false`).
  openMeta: boolean;
  /// Driver classifies runtime-emitted plain-text warning lines as turn failures (`noticeFailure()`).
  noticeFailure: boolean;
};

export const DRIVER_CAPABILITIES: Readonly<Record<RuntimeKind, DriverCapabilities>> = {
  claude: { outlived: true, signInExpired: false, setModel: true, openMeta: false, noticeFailure: false },
  codex: { outlived: false, signInExpired: false, setModel: true, openMeta: false, noticeFailure: false },
  dsh: { outlived: false, signInExpired: false, setModel: false, openMeta: false, noticeFailure: false },
  grok: { outlived: false, signInExpired: false, setModel: true, openMeta: true, noticeFailure: false },
  cursor: { outlived: false, signInExpired: false, setModel: true, openMeta: false, noticeFailure: false },
  devin: { outlived: false, signInExpired: false, setModel: true, openMeta: false, noticeFailure: false },
  hermes: { outlived: false, signInExpired: false, setModel: false, openMeta: false, noticeFailure: false },
  agy: { outlived: true, signInExpired: true, setModel: true, openMeta: true, noticeFailure: true },
  pi: { outlived: false, signInExpired: false, setModel: false, openMeta: false, noticeFailure: false },
  copilot: { outlived: false, signInExpired: false, setModel: true, openMeta: false, noticeFailure: false },
  kiro: { outlived: false, signInExpired: false, setModel: true, openMeta: false, noticeFailure: false },
  fx: { outlived: false, signInExpired: false, setModel: true, openMeta: false, noticeFailure: false },
  mar: { outlived: true, signInExpired: true, setModel: true, openMeta: false, noticeFailure: false },
  acp: { outlived: false, signInExpired: false, setModel: false, openMeta: false, noticeFailure: false },
  codebuddy: { outlived: false, signInExpired: false, setModel: false, openMeta: false, noticeFailure: false },
};

export function driverCapabilities(runtime: RuntimeKind): DriverCapabilities {
  return DRIVER_CAPABILITIES[runtime];
}

export interface AgentDriver {
  runtime(): RuntimeKind;
  /// Explicit driver capability table. Optional for backward compatibility with drivers that do not declare one.
  capabilities?(): DriverCapabilities;
  open(options: OpenOptions, events: (event: RuntimeEvent) => void): Promise<AgentSession>;
  /// Takes up a session whose process a runner kept: `snapshot` as the previous station left it, or null after a crash
  /// (then what the runner kept unread says where the turn is). What it does comes to `events` from now on.
  adopt(options: OpenOptions, snapshot: unknown | null, events: (event: RuntimeEvent) => void): Promise<AgentSession>;
  /// Ends every process this driver started. `again`: it is used again after (the station out of its workspace,
  /// `Hub.suspendAll`); else it is not (the station stops), and nothing it was asked before is started after: a process
  /// started then nobody would end (2026-11-16, CI of #6583: a Codex turn opening as hub-e2e.test.ts's station shut down
  /// left an app-server running and the program reading it holding the test file's process).
  shutdown(again?: boolean): Promise<void>;
  /// Lets go of every process without ending them (handover).
  detach(): void;
  /// Holds what is read of its processes for a handover (one read off the station's thread: agents/mb-agents.ts), and
  /// lets it be read on where the handover did not happen.
  freeze?(): Promise<void>;
  thaw?(): void;
  /// The runners (./runner.ts ids) of the processes it holds now, those it is starting or taking up too: a runner of an
  /// agent's that no driver holds is nobody's, and ended (sessions/hub.ts `takeUp`, `orphanRunner`).
  ownedRunners?(): ReadonlySet<string>;
  /// The machine short of memory: what it keeps running with no turn on it and no session opening on it (Codex's
  /// app-servers) ended now, its sessions closed to open again with their next turn; how many processes were.
  evictIdle?(): Promise<number>;
  /// A profile is no longer available on this station (deleted, disabled, or withdrawn): retire any shared host
  /// process holding its credentials (end immediately if idle, else drain so no new turn joins and it ends once
  /// residual turns finish).
  retireProfile?(profileId: string): Promise<void>;
}

/// A random UUID (v4), as runtimes take for session ids.
export const uuid = () => crypto.randomUUID();

/// The station's own environment with the variables its owners set for what it starts over it (ops/agent-env.ts), less
/// what would let a runtime authenticate as something other than its profile.
export const cleanEnv = (scrubbed: string[]): Record<string, string> => startEnv(scrubbed);
