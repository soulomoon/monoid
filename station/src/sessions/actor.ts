// What a session's actor is and asks of the station: its types (what a turn declares, a snapshot handed to the next
// station, what it needs of the store, a chat surface and the hub), and the station's side of what it does that is not
// the program's yet (formatting what the agent is handed, its prompt, opening its runtime session, the station's
// notices). The actor itself runs in the reader (stillfail-pion), the hub holding a shell of
// each (mb-actor.ts) that answers it with these.
import { presetCopyOf, presetInstructions } from "./presets.ts";
import { RenewRefused, ShareNotLent } from "../accounts/console.ts";
import { markNotice, sessionKey, type ChatSurface } from "./chat.ts";
import { capChoiceNotice } from "./accounts.ts";
import { sessionSkills } from "./agent-home.ts";
import { extractSlashInvocations, formatSkillInvocations, type ResolvedSkill } from "./skills.ts";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { sessionTmpDir } from "./footprint.ts";
import { Clock } from "effect";
import type { MbActor } from "./mb-actor.ts";
import { contextDefaultOf, contextOfRun } from "./context-cap.ts";
import type { AgentDriver, AgentSession, BackgroundTask, FailureReason, LiveEvent, OpenOptions, Profile, RuntimeEvent, TurnOutcome } from "../agents/runtime.ts";
import type { SessionGitIdentity } from "../ops/git-identity.ts";
import { type CommaMemory, afresh as afreshNote, backgroundStopped, cleared, continuedHere, formatCardChoices, formatInbound, formatWidgetModels, isolatedSessionInstructions, personTag, readMemory, resumeLost, sessionInstructions } from "../agents/instructions.ts";
import { platform } from "../platform/index.ts";
import { hasUntold, latest as latestNote, nextTold, untold } from "../agents/migrations.ts";
import { unreadableDirAsync, unreadableDirCode } from "../ops/files.ts";
import { Places } from "../ops/places.ts";
import { log } from "../ops/log.ts";
import { chars } from "../agents/live.ts";
import { Said, tr, stationLang } from "../ops/i18n.ts";
import { type Coded, code, coded, failedCode, type NoticeCode, reasonOf, render, unitsCut } from "../ops/notice-code.ts";
import { failureOf, modelLimitOf, ModelUnsupportedError, runtimeKind, runtimeLabel, type RuntimeKind } from "../agents/runtime.ts";
import { CommandMissing } from "../agents/runner.ts";
import { type CardChoice, type DeliveryCardState, type Handed, type MessageRow, type PendingMessage, type RunChange, type SessionRow } from "../store/rows.ts";
import { PostBlocksUnavailable } from "../store/post-blocks.ts";
import { WidgetSourcesUnavailable } from "../store/widget-sources.ts";
import { STATION_AUTHOR, STILLFAIL_SURFACE } from "../store/rows.ts";
import { INTERNAL_CONNECT } from "./internal.ts";

/// How an agent ended its turn (chat_post / chat_state `kind`).
export type DeclaredState = { kind: "all_done" } | { kind: "need_help" } | { kind: "waiting"; seconds: number };

/// A kind as kept or given, the words from before these included: final is all_done, block and need_decision need_help.
export function parseDeclared(kind: string, wait: number): DeclaredState | null {
  if (kind === "all_done" || kind === "final") return { kind: "all_done" };
  if (["need_human", "need_help", "block", "need_decision"].includes(kind)) return { kind: "need_help" };
  if (kind === "waiting") return { kind: "waiting", seconds: wait };
  return null;
}


/// The runtime may keep a session open across long waits: say the time with every turn and every steer.
export const timed = (text: string, now: number) => `[Delivered at ${new Date(now).toISOString()} (UTC)]\n${text}`;



/// The reasons a failed turn can be taken up again by a press of its notice's 重试 (`retryFailed`), as a person's reply
/// would: what failed was the provider's or the connection's, or not said (`other`).
const AGAIN = ["network", "model", "model_unsupported", "other", "exited"];

/// The reasons a failed turn can be resumed by a press of its notice's 继续 (`retryFailed`): clearly external limits or
/// refusals where the person can resume once ready rather than reporting a still.fail bug.
const CONTINUE = ["rate_limit", "blocked", "denied", "context"];

/// A turn that failed for one of `AGAIN`'s reasons and waits on nothing: its notice offers 重试.
const failedAgain = (turn: { outcome: string | null; declared: string | null; detail: string | null }) =>
  turn.outcome === "failed" && turn.declared === null && AGAIN.some((reason) => (turn.detail ?? "").startsWith(`${reason}:`));

/// A turn that failed for one of `CONTINUE`'s reasons and waits on nothing: its notice offers 继续.
const failedContinue = (turn: { outcome: string | null; declared: string | null; detail: string | null }) =>
  turn.outcome === "failed" && turn.declared === null && CONTINUE.some((reason) => (turn.detail ?? "").startsWith(`${reason}:`));

/// A turn that completed in no state after the station stopped asking it again (`giveUp`): its notice (回复即可继续)
/// offers 重试 too, as every notice that says a reply goes on does (the user, 2026-11-14).
const givenUp = (turn: { outcome: string | null; declared: string | null }) => turn.outcome === "completed" && turn.declared === null;

/// A turn cut off by a non-update station restart without a declared final state: its notice offers 重试 to resume.
export const cutOffByRestart = (turn: { outcome: string | null; declared: string | null; detail: string | null }) =>
  turn.outcome === "aborted" && turn.declared === null && turn.detail === "other: cut off by restart";

/// A turn its notice's 重试 or 继续 takes up again.
export const retryable = (turn: { outcome: string | null; declared: string | null; detail: string | null }) =>
  failedAgain(turn) || failedContinue(turn) || givenUp(turn) || cutOffByRestart(turn);


export type TurnFor = { profile: string | null; person: string | null; thread: number | null };

/// A chat thread the running turn works for, with the message that brought it in: it is told what the turn does.
type Working = { connect: string; channel: string; threadTs: string; ts: string | null; firstTs?: string | null; since?: number };

/// What the actor needs of the store: the Rust Store's methods, camelCase (src/store/store.ts).
export type SessionStore = {
  hasPending(key: string): boolean;
  pendingHanded?(key: string, limit?: number): Handed[];
  markDelivered(key: string, handed: Handed[]): void;
  markUndelivered(key: string, handed: Handed[]): void;
  untoldWidgetModels(key: string): any[];
  markWidgetModelsTold(key: string, pairs: [string, string][]): void;
  untoldCardChoices(key: string): CardChoice[];
  markCardChoicesTold(key: string, told: readonly CardChoice[]): void;
  /// What it is told once of its chat having moved here from a station retired (store.ts `untoldMovedNote`).
  untoldMovedNote?(key: string): string | null;
  markMovedNoteTold?(key: string): void;
  heardThreads(key: string, threads: number[]): Set<number> | number[];
  deferredFiles?(thread: number, ns: readonly number[]): Map<number, { id: string; name: string; size: number; url: string | null }[]>;
  postsAfter(key: string, messages: readonly { thread: number; n: number }[]): (string | null)[];
  cardEndedByMessage(thread: number, n: number): [MessageRow, any] | null;
  pendingCard(thread: number): [MessageRow, any] | null;
  /// What a turn that said no state asked (stillfail-pion `on_turn_ended`, mb-actor.ts `cardAsks`, `keepAsk`): the
  /// session's recent threads, an agent's question there, and whether a card there was closed since (ms).
  recentSessionThreads(session: string): { threads: { thread: { id: number } }[] };
  askingMessage(thread: number, about: number | null, during: [number, number]): [MessageRow, MessageRow[]] | null;
  cardClosedSince(thread: number, since: number): boolean;
  threadSessions(thread: number): { session: string; connect: string }[];
  /// Whether the session left this thread (chat_leave) and was not mentioned there since (optional: never without it).
  leftThread?(session: string, connect: string, channel: string, threadTs: string): boolean;
  getSession(key: string): any | null;
  hasTurns(key: string): boolean;
  toldNotes(key: string): number | null;
  setToldNotes(key: string, n: number): void;
  startTurnFor(id: string, key: string, kind: string, by: TurnFor): void;
  endTurn(id: string, outcome: string, detail: string | null, declared: string | null, wait: number | null): void;
  declareTurn(id: string, declared: string | null, wait: number | null): void;
  /// The turns a restart cut off, ended as aborted (store.ts `endCutOff`; optional: none ended without it).
  endCutOff?(key: string): number;
  setRunning(key: string, running: boolean): void;
  setSessionContextBefore(key: string, before: number | null): void;
  setRuntimeSessionId(key: string, id: string | null): void;
  /// Its runtime session compacted its context once more (optional: a store from before counts none).
  noteCompacted?(key: string): void;
  /// The runtime sessions it ran in, the first first (optional: none known without it).
  runtimeSessions?(key: string): string[];
  runtimeSessionSources?(key: string): { id: string; runtime: string; profile: string | null }[];
  runtimeSessionSource?(key: string, id: string): { id: string; runtime: string; profile: string | null } | null;
  setWaitFor(turn: string, what: string, watch: boolean): void;
  setNeed(turn: string, what: string): void;
  setAbout(turn: string, about: [number, number, string] | null): void;
  lastTurn(key: string): any | null;
  latestTurn?(key: string): { id: string; summary: any } | null;
  slackStop(session: string, connect: string, channel: string, threadTs: string): { ts: string; turn: string | null } | null;
  rememberSlackStop(session: string, connect: string, channel: string, threadTs: string, ts: string, turn: string | null): void;
  stopWait(key: string, refill?: boolean): void;
  forgetWait(key: string): void;
  hasSessionActiveWatch(session: string): boolean;
  progressOf(session: string, home: string | null, email?: string | null): { minutes: number; strength: "require" | "remind"; duringTurn?: boolean };
  latestThread(key: string): any | null;
  entriesBefore(thread: number, n: number | null, limit: number): any[];
  insertMessage(message: any): [number, boolean];
  notify(key: string): void;
};

/// A chat surface, as far as a session uses one (chat/mod.rs `ChatSurface`).
export type Surface = Pick<ChatSurface, "platform" | "sessionLink"> & {
  post(thread: { channel: string; threadTs: string }, text: string, files: unknown[]): Promise<string>;
  userName?(user: string): Promise<string | null>;
  userHandle?(user: string): Promise<string | null>;
  working?(thread: { channel: string; threadTs: string }, messageTs: string | null, status: string, page?: string | null): void;
  standsAt?(thread: { channel: string; threadTs: string }, stands: { kind: "done" | "need" | "left"; words: string | null } | null): void;
  mention?(user: string): string;
  botName?(): string;
  botUserId?(): string;
};

/// What a session needs of the station; the hub gives it.
export type SessionDeps = {
  store: SessionStore;
  /// What its process opening needs read first: its workspace's skills linked where it runs, its memory given back
  /// (`linkSkills`), with `person`'s own memory (`personOf`) where one is given.
  linkSkills(row: any, person?: string): Promise<string>;
  /// Slash-invocable skills resolved for session `key`'s attached runtime, used when a person's message invokes `/<skill>`.
  sessionSkills?(key: string): Promise<readonly ResolvedSkill[]>;
  /// A move has closed this chat to new turns while the current one finishes.
  moving?(key: string): boolean;
  /// Pending messages and letters, merged as they are now, read off the station thread.
  pendingDeliveries(key: string, signal?: AbortSignal): Promise<PendingMessage[]>;
  /// Card state for a person's delivery, read off the station thread.
  deliveryCardState(thread: number, n: number, signal?: AbortSignal): Promise<DeliveryCardState | null>;
  /// An older store brings forward only the message ranges this delivery needs.
  preparePostsAfter?(messages: readonly { thread: number; n: number }[], signal?: AbortSignal): Promise<void>;
  prepareWidgetSources?(threads: readonly number[], signal?: AbortSignal): Promise<void>;
  chat(connect: string): Surface | undefined;
  driver(runtime: RuntimeKind): AgentDriver;
  /// The profile a session's runtime starts on now: its own while usable, else another that can take it on (`holding`:
  /// its process has work going in the background, kept on its account unless that cannot run it; `across`: before a turn, so another
  /// runtime's when none of its own can run it, accounts.ts `runOn`; `forceCap`: bypasses account concurrency caps).
  runOn(key: string, holding?: boolean, across?: boolean, forceCap?: boolean): Profile & { spelling?(model: string): string | null };
  /// Explicitly change the subscription of a queued turn, if its notice and another slot are still current.
  /// `ahead` counts live waiters on the source account before this chat, or -1 before its queue is restored.
  reassignCap?(key: string, thread: number, seq: number, ahead: number): Promise<boolean>;
  /// Async version of `runOn` that claims a cross-station concurrency slot when the chosen profile is borrowed.
  acquireRunOn?(key: string, holding?: boolean, across?: boolean, forceCap?: boolean): Promise<Profile & { spelling?(model: string): string | null }>;
  /// A profile's key made current before its process is given it (a Kimi sign-in's token: accounts.ts `keyReady`):
  /// what to tell the person when it cannot be, null when it is. A runtime reads a key of its own only as it opens.
  keyReady?(profile: Profile): Promise<NoticeCode | null>;
  /// Releases an in-flight / borrowed concurrency slot claim if opening or starting a turn fails before running.
  releaseClaim?(key: string): void;
  /// A turn ran into the allowance of `ranOn`, the profile its process was started on (null: the session's own), or
  /// `model`'s own limit there (that model alone passed over on it): the profile left and the one moved to, when it moved,
  /// `{ retry, credit: true }` when a billed-per-use key should wait and retry before failing over,
  /// or `{ paused: "session_cap", ... }` when only capped accounts remain.
  spend(key: string, ranOn: string | null, model?: string | null, message?: string, reason?: string, tried?: readonly string[]): [string, string] | { paused: "session_cap"; profile: string; profileId: string; active: number; cap: number } | { retry: number; credit: true } | null;
  /// A turn completed on session `key`, its process on `profile` running `model` (null: the profile's default), begun
  /// at `startedAt`: clears what it says is over of that account's limits.
  turnSucceeded?(key: string, profile?: string, model?: string | null, startedAt?: number): void;
  /// When session `key`'s profile, its allowance run out, is expected to run again (absent: in an hour).
  refillsAt?(key: string): number;
  /// A runtime failed to sign in on `profile`: it is checked again (the pool passes over one whose login is over);
  /// `force`: refused on it again in the same turn, its login taken as over; `reason`: the failure text (FB-68).
  recheck?(profile: string, force?: boolean, reason?: string): Promise<void>;
  /// Read-only check whether a turn that failed with `auth` on `failedProfile` should automatically reopen and retry,
  /// `tried` the profiles it was refused on before in the same turn.
  canAuthRetry?(key: string, failedProfile: string, tried?: readonly string[]): boolean;
  /// A turn on `profile` failed with words that name no limit: what its allowance, asked again, says it ran into
  /// (accounts.ts `limitAfter`: a model's own limit by its name, null the account's, undefined none).
  limitAfter?(profile: string, model: string | null): Promise<string | null | undefined>;
  /// Its processes of `runtime` on `ranOn` (null: its own profile) kept missing the station's tools (FB-66): the profile
  /// left and the one taken when it moved to another, else null (its chat told why, hub.ts `toolsUnreachable`).
  toolsUnreachable?(key: string, ranOn: string | null, runtime: string): Promise<[string, string] | null> | [string, string] | null;
  /// Posts a one-time notice in `key`'s chat when its subscription profile enters overage-credit spending.
  noteOverageCredits?(key: string, knownRow?: SessionRow | null): Promise<void> | void;
  mcpUrl(): string;
  /// External/session MCP server names visible to `key` (for Claude Code split `sf-<server>` mounting).
  mcpServersFor?(key: string): Promise<readonly string[]> | readonly string[];
  /// How many requests session `key`'s token made of the agents' MCP endpoint (mcp.ts `heard`); absent where unknown.
  toolsHeard?(key: string): number;
  reposDir(): string;
  /// Session `key`'s MEMORY.md: its workspace's (agent-home.ts `workspaceAgentHome`).
  memoryPath(key: string): string;
  /// Comma-managed memory for session `key` (`task.invite` `start.memory`), or null when the station owns memory.
  commaMemory?(key: string): CommaMemory | null;
  /// What the deployment adds to every session's instructions (instructions.ts `readSiteInstructions`); none by default.
  siteInstructions?(): string;
  /// Per-session extra instructions (e.g. CMFT v2 `cloud_channel_sessions.system_instructions`); empty by default.
  extraInstructions?(key: string): string;
  /// Whether session `key` is host-isolated (a CMFT `mcp_only` session, comma/cmft.ts `hostIsolated`): told only
  /// `isolatedSessionInstructions` and its `extraInstructions`, never still.fail's chat rules, notes, workspace
  /// `MEMORY.md` or a person's memory. Its workspace's skills are still linked where it runs. False by default.
  hostIsolated?(key: string): boolean;
  /// Full `<cmft-event>` prompt text for a `channel:*` inbound message stored separately from display `entries.text`.
  channelPromptText?(key: string, msgId: string): string | null;
  /// This station's name (what its agents are told they run on); "" where it has none.
  ownName?(): string;
  /// Whether moving to another station is on here (every station's; a test's may say not): its skill named in the instructions.
  moveOn?(): boolean;
  /// Whether workspace project classification is active on this station (on by default since 2026-12-04; tests may opt out).
  projectsOn?(): boolean;
  /// The workspace of a session that says none of its own.
  homeWorkspace?(): string | null;
  /// The email of who started the session on a platform (Slack, Feishu), where the platform shares it.
  starterEmail?(key: string): Promise<string | null>;
  /// Per-member Git commit identity resolved for a member email (null: use station default).
  gitIdentity?(person: string, key?: string): SessionGitIdentity | null | Promise<SessionGitIdentity | null>;
  /// Compact (<= 1 KB) workspace projects/tags delta header for normal message delivery when first seen or changed.
  untoldProjects?(key: string): Promise<{ text: string; markTold: () => void } | null>;
  maxNudges(): number;
  /// The chat session `key` last heard from (its address), when it has no title and nobody is at work in it.
  untitled?(key: string): string | null;
  backgroundOnMessage(key: string): boolean;
  /// Where the runtime's live steps go, for whoever watches the session (and that it went on in a new runtime session).
  live?: { event(key: string, event: LiveEvent): void; turnEnded(key: string): Promise<void> | void; moved?(key: string): void };
  /// Records an internal trace span emitted by the reader's `--sessions` program (`agent.open`, `turn.run`).
  emitTrace?(payload: unknown): void;
  /// What it is told when it goes on on `to` in a new runtime session rather than take up `id` (last run on `was`, when
  /// the store does not know); null: it takes it up (sessions/afresh.ts).
  startsAfresh?(key: string, id: string, to: Profile, was: string | null): string | null;
  /// What a session whose context was cleared is told with its next prompt (sessions/afresh.ts `toldCleared`): to read
  /// back what it needs of its work too when `readBack` (cleared to go on afresh, as on another account).
  cleared?(key: string, readBack: boolean): string;
  /// Whether its next message or notice is to start it afresh, at `now` (sessions/afresh.ts `goesAfresh`): its chat or
  /// station set to, and its large context's prompt cache over.
  coldAfresh?(key: string, now: number): boolean | "compactions";
  /// What a session whose runtime session could not be resumed is told with its next prompt (sessions/afresh.ts
  /// `toldResumeLost`), found off the station's thread.
  resumeLost?(key: string): string | Promise<string>;
  /// What a session compacted or gone on in a new conversation is told when its chats are long (sessions/afresh.ts
  /// `toldLongChat`): to read back what people said in them. Null when they are not.
  longChat?(key: string): string | null;
  /// Its subagents `ids` of runtime session `from`, stopped with its process, taken to runtime session `to` begun on
  /// `on`, so that they are taken up there (sessions/afresh.ts): the ids taken.
  carrySubagents?(from: string, to: string, on: Profile, ids: string[]): Promise<string[]>;
  /// The runtime session it runs in, on `profile` (null: not known).
  ranIn?(key: string, id: string, profile: string | null): void;
  idle(key: string): void;
  archiveIsCold(key: string): Promise<boolean>;
  restoreArchive(key: string): void | Promise<void>;
  /// An archived session's process is gone: its files may go to cold storage now (session.rs `clean_archive`).
  cleanArchive?(key: string): void | Promise<void>;
  /// A turn ended as its opener (an agent that opened its chat) is told: all_done or need_human with its words, or
  /// failed or stopped.
  settled?(key: string, state: "all_done" | "need_human" | "failed" | "stopped", words: string | null): void;
  /// Turns are held (the station is about to stop or hand over, or is out of the session's workspace): none starts,
  /// messages stay pending.
  held(key: string): boolean;
  /// What a chat stopped by a move answers, once a stop, as a person speaks in it (null: nothing now): its words, or
  /// with `coded` (a program that takes codes asks so) its words and their code (ops/notice-code.ts). The program posts
  /// it "⚠️ " first, its code then marked failed. A program from before asks without `coded` and is given words.
  stoppedNotice?(key: string, coded?: boolean): string | Coded | null;
  /// Stopped while it waits: ends the session's jobs that would bring it back.
  stopJobs(key: string): Promise<void>;
  /// Archived: ends every job and service of the session.
  endJobs(key: string): Promise<void>;
  toolStatus(tool: string): string;
  /// A session's page in still.fail, when the station is in a workspace: what a platform's status line points to.
  pageOf?(key: string): string | undefined;
  /// How a directory it is to run in is looked at (ops/places.ts); default: without still.fail Helper.
  places?: Places;
  /// Its runtime was not found on PATH as it started.
  runtimeMissing?(runtime: RuntimeKind): void;
  /// Updates the local Codex installation and waits until it can serve new turns.
  updateOldCodex?(runningVersion: string | null): Promise<void>;
  nextTs(): string;
  /// Its time (the hub's).
  clock: Clock.Clock;
};



/// What a next station takes up from this one (session.rs `HandedSession`, without the process: the runner keeps it).
export type Snapshot = {
  key: string;
  runtime: RuntimeKind;
  agent: unknown | null;
  turn: { id: string; authRetried: boolean; codexRetried?: boolean; by: TurnFor; declared: string | null; wait: number | null;
    /// Tool calls begun and not ended (once steered to check its wait: since then; optional: a station from before does not say).
    openTools?: string[];
    /// Tool calls started in this turn (optional: a station from before does not say).
    toolsCount?: number } | null;
  /// Undeclared turn end deferred while the session was held (optional: a station from before does not say).
  deferredEnd?: { lost: boolean; unheard?: boolean; recorded: string | null } | null;
  workingFor: Working[];
  notices: string[];
  waitingMs: number | null;
  waitingSeconds: number;
  /// Remaining mid-turn wait when an in-flight turn declared waiting without ending yet (optional: a station from before does not say).
  midWaitingMs?: number | null;
  midWaitingSeconds?: number;
  /// How long a turn steered to check its wait may yet stay silent before it is ended as hung (optional: a station from before does not say).
  steerSilentMs?: number | null;
  /// How long the current waiting chain has gone without posting in the chat, and how long since the last progress reminder (optional).
  silentWaitingMs?: number | null;
  progressRemindedMs?: number | null;
  nudges: number;
  /// Consecutive silent-stall reopens without tool progress (optional: a station from before does not say).
  stallRetries?: number;
  /// Total silent-stall reopens across the current prompt chain (optional: a station from before does not say).
  stallReopens?: number;
  /// `stallRetries` at the start of the current turn for confirmed `loadReplay` rollback (optional: a station from before does not say).
  turnStallRetriesStart?: number;
  /// Original prompt text of the current turn for zero-output stall resends (optional: a station from before does not say).
  turnText?: string;
  /// Whether the current turn had produced real output before handover (optional: a station from before does not say).
  turnHadOutput?: boolean;
  stopRequested: boolean;
  /// Resume on the new settings after this turn ends.
  switchAfter?: string;
  /// Pion hands over the runner id without a Node driver snapshot.
  codexRunner?: string;
  /// The switching turn was prompted but still lacks the id needed for turn/interrupt.
  codexInterruptPending?: boolean;
  /// Its allowance ran out with no account to move to: how long until it goes on (optional: a station from before
  /// it does not say).
  refillMs?: number | null;
  /// How long its process had been idle (optional: a station from before it does not say): taken up, it has been idle
  /// that long already, so a station updated often still ends idle processes (hub.ts `evictIdle`).
  idleMs?: number;
  /// Changed while busy (optional: a station from before it does not say).
  stale?: boolean;
  /// What it was changed in needs a new process, not one retuned (optional: a station from before it does not say).
  restart?: boolean;
  /// Its context was being compacted by hand (optional: a station from before it does not say).
  compacting?: boolean;
  /// Its process had not yet reached the station's tools as it was handed over (optional: a station from before does not say).
  toolsUnheard?: boolean;
  /// Its process made no tool requests before being nudged as it was handed over (optional: a station from before does not say).
  nudgeUnheard?: boolean;
  /// How many tools-lost restarts have already been attempted in this recovery sequence (optional: a station from before does not say).
  toolsRestarts?: number;
  /// Remaining backoff before a deferred toolsUnheard restart fires (optional: a station from before does not say).
  toolsRetryMs?: number | null;
  identity?: { model: string | null; effort: string | null; runtime: RuntimeKind } | null;
};

export const t = (key: string, args?: Record<string, unknown>) => tr(stationLang(), key, args);

let places: Places | null = null;
const defaultPlaces = () => (places ??= new Places());

/// The most of the agent's last words shown in its place.
export const FALLBACK_MOST = 4000;

/// A session's actor as the hub holds it: run by the reader (mb-actor.ts `MbActor`).
export type Actor = MbActor;

// ── what the actor asks of the station (mb-actor.ts answers the program with these) ────────────────────────────

/// The station's own words (not the agent's) go to the thread people spoke in last, and are recorded there; one about
/// a profile (`profile`, its id) is linked to that profile's page, one about a runtime not installed (`runtime`)
/// offers to install it; one that its run changed keeps how (`change`).
export async function postNotice(deps: SessionDeps, key: string, text: string, profile: string | null = null, runtime: RuntimeKind | null = null, recorded?: (where: [number, number, string]) => void, change?: RunChange, notice?: NoticeCode | null): Promise<boolean> {
  const store = deps.store;
  const latest = store.latestThread(key);
  const chat = latest ? deps.chat(latest.connect) : undefined;
  if (!latest || !chat) {
    log.warn("session", "no thread to post a notice to", { session: key, text });
    return false;
  }
  try {
    const { channel, threadTs } = latest.thread;
    let outgoing = text;
    if (capChoiceNotice(notice?.key) && latest.connect !== INTERNAL_CONNECT && latest.thread.surface !== STILLFAIL_SURFACE) {
      // Only this thread's own session may share its page. A single-session connect or a handoff can lead elsewhere.
      const label = tr(stationLang(), "station.slack.viewSession");
      const page = key === sessionKey(latest.connect, channel, threadTs) ? deps.pageOf?.(key) : undefined;
      let hint = label;
      if (page) {
        // A queued turn has no Feishu status card to carry its link.
        const via = chat.platform?.();
        if (via === "feishu" || via === "lark") hint = `${label} ${page}`;
        else hint = chat.sessionLink ? chat.sessionLink(page, label) ?? label : `<${page}|${label}>`;
      }
      outgoing += `\n${hint}`;
    }
    const ts = await chat.post({ channel, threadTs }, markNotice(outgoing), []);
    const [n] = store.insertMessage({ thread: latest.thread.id, ts, authorKind: STATION_AUTHOR, author: STATION_AUTHOR, text, profile, runtime, attachments: [], quotes: [], declared: null, client: null, card: null, options: null, agentIdentity: null, ...(change !== undefined ? { change } : {}), ...(notice ? { notice } : {}) });
    recorded?.([latest.thread.id, n, ts]);
    return true;
  } catch (error) {
    log.warn("session", "notice failed", { session: key, error: (error as Error).message });
    return false;
  }
}
/// What the thread people spoke in last ends with, where the station said it: nothing said since (actor.ts `saidLast`).
export function lastStationSaid(deps: SessionDeps, key: string): string | null {
  const latest = deps.store.latestThread(key);
  const last = latest ? deps.store.entriesBefore(latest.thread.id, null, 1).at(-1) : undefined;
  return last !== undefined && last.authorKind === STATION_AUTHOR ? last.text : null;
}

/// Its process takes how its session runs now in place, when it runs on the same profile (`profile`) and can: how it
/// runs then; else null (actor.ts `catchUp`).
export async function retuneAgent(deps: SessionDeps, key: string, session: AgentSession, runtime: RuntimeKind, profileNow: string | null, restart: boolean, holding: boolean) {
  const before = deps.store.getSession(key);
  let profile: ReturnType<SessionDeps["runOn"]> | null = null;
  try {
    profile = before ? deps.runOn(key, holding, true) : null;
  } catch {}
  // As it is now: moved to another runtime, its process cannot take it in place (it is ended and opened anew).
  const current = deps.store.getSession(key);
  const row = current && current.runtime === runtime ? current : undefined;
  const retunes = row && profile && !restart && profile.id === profileNow && session.retune;
  const person = retunes ? await personOf(row, deps) : "";
  const ready = retunes ? await deps.linkSkills(row, person) : "";
  if (!restart && row && profile && profile.id === profileNow && await session.retune?.(await openOptions(row, profile, deps, ready, person))) {
    return { runtime, model: (row.model ?? null) as string | null, effort: (row.effort ?? null) as string | null };
  }
  return null;
}

/// How a session's runtime session is opened (actor.ts `ensureAgent`): `how`, what of the actor it needs.
export type OpenHow = {
  stopped: BackgroundTask[];
  readBack: boolean;
  /// the profile its process before ran on
  profile: string | null;
  /// bypasses account concurrency caps (manual jump-the-queue start)
  forceCap?: boolean;
  /// given up (a stop, a suspension, a close, its deadline: mb-actor.ts `cancelOpen`): it fails at once, a process that
  /// comes of it later ended, the session's row untouched
  signal?: AbortSignal;
  /// its runtime, once the session's row says it (before it is opened: what failing to start it is about)
  runtime(runtime: RuntimeKind): void;
  generation(): number;
  listener(generation: number): (event: RuntimeEvent) => void;
};

export type Opened = {
  session: AgentSession;
  generation: number;
  identity: { model: string | null; effort: string | null; runtime: RuntimeKind };
  profile: string;
  /// what it is told of going on afresh with its next prompt; its runtime session not resumed; its read-back told
  afresh: string | null;
  resumeLost: boolean;
  readBackTold: boolean;
  stoppedNote: string | null;
};

/// Opening a runtime session given up (`OpenHow.signal`).
export class OpenAborted extends Error {
  /// why (its signal's reason): "closed", "cancelled" (by the sessions' program), …
  readonly why: string;
  constructor(why = "cancelled") {
    super("open aborted");
    this.why = why;
  }
}

const abortedBy = (signal: AbortSignal) => new OpenAborted(typeof signal.reason === "string" ? signal.reason : "cancelled");

/// `opening`, a runtime session's process being opened, given up with `signal`: failing at once as it is, the process
/// that comes of it later ended.
function unlessAborted(opening: Promise<AgentSession>, signal: AbortSignal | undefined): Promise<AgentSession> {
  if (signal === undefined) return opening;
  const end = () => void opening.then((agent) => agent.dispose(), () => {}).catch(() => {});
  if (signal.aborted) {
    end();
    return Promise.reject(abortedBy(signal));
  }
  return new Promise((resolve, reject) => {
    const aborted = () => {
      end();
      reject(abortedBy(signal));
    };
    signal.addEventListener("abort", aborted, { once: true });
    opening.then(
      (agent) => {
        signal.removeEventListener("abort", aborted);
        // (given up meanwhile: `aborted` ends it)
        if (!signal.aborted) resolve(agent);
      },
      (error) => {
        signal.removeEventListener("abort", aborted);
        reject(signal.aborted ? abortedBy(signal) : error);
      },
    );
  });
}

/// Opens session `key`'s runtime session, as `how` has it (actor.ts `ensureAgent`).
export async function openAgent(deps: SessionDeps, key: string, how: OpenHow): Promise<Opened> {
  const told = { afresh: null as string | null, resumeLost: false, readBackTold: false, stoppedNote: null as string | null };
  if (await deps.archiveIsCold(key)) await deps.restoreArchive(key);
  const store = deps.store;
  const initial = store.getSession(key);
  if (!initial) throw new Error(`session ${key} disappeared`);
  const was = runtimeKind(initial.runtime);
  if (!was) throw new Error(`session ${key} runs an unknown runtime ${initial.runtime}`);
  how.runtime(was);
  // Its account first: none of its runtime's able to run it, it may go on on another runtime's (accounts.ts `runOn`),
  // whose driver then opens it, afresh.
  const profile = deps.acquireRunOn ? await deps.acquireRunOn(key, false, true, how.forceCap === true) : deps.runOn(key, false, true, how.forceCap === true);
  if (how.signal?.aborted) {
    deps.releaseClaim?.(key);
    throw abortedBy(how.signal);
  }
  // (a login found over as it opens is said as the profile it is of, for the program to go on on another: mb-actor.ts
  // `errorOf` `open_over`)
  try {
    const row = store.getSession(key);
    if (!row) throw new Error(`session ${key} disappeared`);
    const runtime = runtimeKind(row.runtime);
    if (!runtime) throw new Error(`session ${key} runs an unknown runtime ${row.runtime}`);
    if (runtime !== was) how.runtime(runtime);
    const driver = deps.driver(runtime);
    // Its key made current first: a runtime given a key of its own (agents/claude.ts `apiKeyHelper`) reads it as it
    // opens and not again for a minute, and one that ran out fails every request until it does (accounts.ts `keyReady`).
    const notReady = (await deps.keyReady?.(profile)) ?? null;
    // (a sign-in found over, said as the profile it is of: a session not kept to it goes on on another, mb-actor.ts
    // `errorOf` `auth`, and the pool passes it over — `RenewRefused`, not a plain `Said`)
    if (notReady !== null) throw new RenewRefused(null, notReady);
    const person = await personOf(row, deps);
    const memory = await deps.linkSkills(row, person);
    const base = await openOptions(row, profile, deps, memory, person);
    // Its context cleared by hand (clear): no runtime session now, those before on record. A new one, told so; one
    // continued from a terminal is given still.fail's instructions as a new session is (no cache of its own to keep).
    const wasCleared = row.runtimeSessionId === null && (store.runtimeSessions?.(key).length ?? 0) > 0;
    const cm = deps.commaMemory?.(key) ?? null;
    const extra = deps.extraInstructions?.(key)?.trim() ?? "";
    if (wasCleared && row.cwd && !isolatedOf(deps, key)) {
      const baseInstr = sessionInstructions(row.workspace, row.cwd, deps.reposDir(), deps.memoryPath(key), memory, deps.siteInstructions?.(), deps.ownName?.(), deps.moveOn?.() ?? true, deps.projectsOn?.() ?? true, person, cm);
      base.instructions = extra === "" ? baseInstr : `${baseInstr}\n\n${extra}`;
    }
    // A runtime started where the station may not read exits at once with nothing to say why (macOS privacy protection
    // on a session continued in ~/Documents): told as it is instead. A directory someone named (one continued from a
    // terminal) is looked at as ops/places.ts does, never on this thread in a folder macOS protects (still.fail Helper
    // asked for it, its window put up for a grant it lacks); the session's own workspace is the station's.
    if (row.cwd) await (deps.places ?? defaultPlaces()).directory(row.cwd, { lang: stationLang() });
    else if (await unreadableDirAsync(base.cwd)) throw new Said(unreadableDirCode(base.cwd));
    const generation = how.generation();
    let agent: AgentSession;
    // (its signal the driver's too: one opening again after a failure gives up with it, AgyDriver.begin)
    const open = (options: OpenOptions) => {
      if (how.signal?.aborted) return Promise.reject(abortedBy(how.signal));
      const withSignal = how.signal === undefined ? options : { ...options, signal: how.signal };
      return unlessAborted(driver.open(withSignal, how.listener(generation)), how.signal);
    };
    // Recorded before it may be left, so the history reads on from it.
    if (row.runtimeSessionId) deps.ranIn?.(key, row.runtimeSessionId, null);
    const afresh = row.runtimeSessionId ? (deps.startsAfresh?.(key, row.runtimeSessionId, profile, how.profile) ?? null) : null;
    // What its process before had going in the background, stopped with it: its subagents are taken up again in the
    // runtime session resumed, or taken to the new one.
    const stopped = how.stopped;
    const subagents = stopped.filter((t) => t.kind === "agent").map((t) => t.id);
    let resumable: string[] = [];
    if (afresh !== null) {
      log.info("session", "going on in a new runtime session on another account", { session: key, left: row.runtimeSessionId, profile: profile.id });
      agent = await open(base);
      const from = store.runtimeSessionSource ? store.runtimeSessionSource(key, row.runtimeSessionId!) ?? undefined
        : store.runtimeSessionSources?.(key).find((s) => s.id === row.runtimeSessionId);
      // A local prewarm on another account needs a new process, but has no conversation to read back.
      const prewarmed = from !== undefined && from.runtime === row.runtime && !!from.profile && from.profile !== profile.id
        && !row.cwd && !how.readBack && !store.hasTurns(key);
      if (!prewarmed) told.afresh = afresh;
      if (from === undefined || from.runtime === row.runtime) resumable = (await deps.carrySubagents?.(row.runtimeSessionId!, agent.id(), profile, subagents)) ?? [];
    } else if (row.runtimeSessionId) {
      try {
        agent = await open({ ...base, resume: row.runtimeSessionId });
        if (runtime === "acp" && row.runtimeSessionId !== agent.id()) told.resumeLost = true;
        else resumable = subagents;
      } catch (error) {
        // (given up, or timed out: nothing said of the conversation, which stays the session's)
        if (error instanceof OpenAborted || how.signal?.aborted) throw error;
        // Nothing wrong with the conversation (the network, the account, a borrowing): it stays the session's, opened
        // again with its next turn. Left for a new one, a long chat lost its whole conversation to a process that could
        // not reach its provider once (tokyo-mac-studio-0, 2026-11-16, as the machine came up).
        if (runtime === "acp" || isNonSessionOpenError(error)) throw error;
        log.warn("session", "resume failed; starting a new runtime session", { session: key, id: row.runtimeSessionId, error: (error as Error).message });
        agent = await open(base);
        told.resumeLost = true;
      }
    } else {
      agent = await open(base);
      if (wasCleared) told.afresh = deps.cleared?.(key, how.readBack) ?? (how.readBack ? afreshNote(key, []) : cleared(key, []));
      told.readBackTold = true;
    }
    // (given up while its subagents were carried: ended, the session's row left as it was)
    if (how.signal?.aborted) {
      await agent.dispose().catch(() => {});
      throw abortedBy(how.signal);
    }
    // Recorded before it is the one gone on with: its conversation's calls are those from then (store.ts `conversationSince`).
    deps.ranIn?.(key, agent.id(), profile.id);
    if (row.runtimeSessionId !== agent.id()) {
      store.setRuntimeSessionId(key, agent.id());
      if (row.runtimeSessionId || wasCleared) deps.live?.moved?.(key);
    }
    if (stopped.length > 0) told.stoppedNote = backgroundStopped(stopped, resumable);
    return { ...told, session: agent, generation, identity: { runtime, model: row.model ?? null, effort: row.effort ?? null }, profile: profile.id };
  } catch (error) {
    deps.releaseClaim?.(key);
    if ((error instanceof RenewRefused || error instanceof ShareNotLent || error instanceof ModelUnsupportedError) && error.profileId === null) error.profileId = profile.id;
    throw error;
  }
}

/// Whether opening a runtime session failed for something other than the conversation itself (`openAgent`): the
/// station's own words (`Said`: a sign-in not lent, a folder it may not read), its runtime not installed, or what the
/// failure says is the network, the account, the provider or a limit. Resuming again later may well work, so the
/// conversation is kept rather than left for a new one.
export function isNonSessionOpenError(error: unknown): boolean {
  if (error instanceof Said || error instanceof CommandMissing || error instanceof OpenAborted || error instanceof ModelUnsupportedError) return true;
  if ((error as { missing?: unknown } | null)?.missing === true) return true;
  // (its process not starting in time, the runner's or the runtime's own: nothing of the conversation)
  if (/timed out|did not start within/i.test((error as Error | null)?.message ?? String(error))) return true;
  const reason = failureOf((error as Error | null)?.message ?? String(error));
  return reason === "network" || reason === "auth" || reason === "refused" || reason === "blocked" || reason === "rate_limit" || reason === "overloaded";
}

/// What a turn is prompted with (actor.ts `startTurn`): what it is handed, after what it is told first (its resume
/// lost, what was stopped, a long chat, going on afresh, a session continued here, what changed in how it works since it
/// was last told), timed.
export async function promptFor(deps: SessionDeps, key: string, now: number, handed: string, lost: boolean, stopped: string | null, afresh: string | null, compacted: boolean): Promise<string> {
  const store = deps.store;
  const row = store.getSession(key);
  await deps.noteOverageCredits?.(key, row);
  // (who it is for looked up once, only where instructions are written out)
  let personAsked: Promise<string> | null = null;
  const person = () => (personAsked ??= row ? personOf(row, deps) : Promise.resolve(""));
  const cm = deps.commaMemory?.(key) ?? null;
  const isolated = isolatedOf(deps, key);
  // A session begun in a terminal and continued here: its first turn here says so, with how still.fail works.
  const continued = row && row.cwd && !isolated && !store.hasTurns(key) ? continuedHere(sessionInstructions(row.workspace, row.cwd, deps.reposDir(), deps.memoryPath(key), await deps.linkSkills(row, await person()), deps.siteInstructions?.(), deps.ownName?.(), deps.moveOn?.() ?? true, deps.projectsOn?.() ?? true, await person(), cm)) : null;
  let prompt = lost ? `${(await deps.resumeLost?.(key)) ?? resumeLost(key, [])}\n\n${handed}` : handed;
  if (stopped !== null) prompt = `${stopped}\n\n${prompt}`;
  // Gone on in a new conversation, or compacted: in a long chat, told to read back what people said in it.
  const long = lost || afresh !== null || compacted ? (deps.longChat?.(key) ?? null) : null;
  if (long !== null) prompt = `${long}\n\n${prompt}`;
  if (afresh !== null) prompt = `${afresh}\n\n${prompt}`;
  if (continued !== null) prompt = `${continued}\n\n${prompt}`;
  // What changed in how it works since it was last told (migrations): once, before what it is handed.
  const projectsOn = deps.projectsOn?.() ?? true;
  const latest = latestNote({ projectsOn });
  const told = store.toldNotes(key) ?? latest;
  if (hasUntold(told, { projectsOn })) {
    // (a host-isolated session is never told still.fail's notes: they are about its chat rules; marked told)
    const full = row && !isolated ? join(row.workspace, ".stillfail-instructions.md") : "";
    if (row && !isolated) {
      try {
        const preset = row.cwd ? null : await presetCopyOf(row.workspace);
        const memory = await deps.linkSkills(row, await person());
        await writeFile(full, sessionInstructions(row.workspace, row.cwd ?? null, deps.reposDir(), deps.memoryPath(key), memory, deps.siteInstructions?.(), deps.ownName?.(), deps.moveOn?.() ?? true, projectsOn, await person(), cm) + (preset ? presetInstructions(preset) : ""));
      } catch {}
    }
    store.setToldNotes(key, nextTold(told, { projectsOn }));
    const notesText = isolated ? "" : untold(told, full, { projectsOn });
    if (notesText !== "") prompt = `${notesText}\n\n${prompt}`;
  }
  return timed(prompt, now);
}

export async function formatDelivery(deps: SessionDeps, key: string, said: any[], signal: AbortSignal): Promise<[string, [string, string][]]> {
  const store = deps.store;
  const threads: number[] = said.map((m) => m.message.thread);
  const heard = new Set(store.heardThreads(key, threads));
  const newThreads = new Set<number>(threads.filter((t) => !heard.has(t)));
  const names = new Map<string, string>();
  const handles = new Map<string, string>();
  for (const m of said) {
    if (names.has(m.message.author)) continue;
    if (m.message.authorKind === "agent") {
      // A letter goes by the chat it came from, as its station marked it: its writer may be of another station.
      const letter = m.message.letter;
      names.set(m.message.author, letter?.way === "in" && letter.title !== "" ? letter.title : agentName(deps, m.message.author, m.message.thread));
      continue;
    }
    if (m.message.authorKind !== "person") continue;
    const name = await deps.chat(m.connect)?.userName?.(m.message.author).catch(() => null);
    if (name) names.set(m.message.author, name);
    const handle = await deps.chat(m.connect)?.userHandle?.(m.message.author).catch(() => null);
    if (handle) handles.set(m.message.author, handle);
  }
  // What the agent is called in each connect these came through: the bot's name there and its mention.
  const selves = new Map<string, string>();
  for (const m of said) {
    if (selves.has(m.connect)) continue;
    const chat = deps.chat(m.connect);
    const [name, user] = [chat?.botName?.() ?? "", chat?.botUserId?.() ?? ""];
    if (name !== "") selves.set(m.connect, user === "" ? name : `${name} (${chat?.mention?.(user) ?? `<@${user}>`})`);
  }
  // What it posted in a thread after a message there was said: the message was written without seeing that post.
  const posts = new Map<PendingMessage, string>();
  const fromChat = (said as PendingMessage[]).filter((m) => m.message.apart !== true);
  const positions = fromChat.map((m) => ({ thread: m.message.thread, n: m.message.n }));
  let laterPosts: (string | null)[];
  for (;;) {
    if (signal.aborted) throw new Error("delivery cancelled");
    try { laterPosts = store.postsAfter(key, positions); break; }
    catch (error) {
      if (!(error instanceof PostBlocksUnavailable) || !deps.preparePostsAfter) throw error;
      await deps.preparePostsAfter(error.positions, signal);
    }
  }
  fromChat.forEach((m, i) => { const ts = laterPosts[i]; if (ts !== undefined && ts !== null) posts.set(m, ts); });
  const cards = new Map<PendingMessage, { ended: DeliveryCardState["ended"]; current: DeliveryCardState["current"]; special: string | null }>();
  for (const m of said as PendingMessage[]) {
    if (m.message.apart === true || m.message.authorKind !== "person") continue;
    if (signal.aborted) throw new Error("delivery cancelled");
    const state = await deps.deliveryCardState(m.message.thread, m.message.n, signal);
    if (state === null) continue;
    const card = state.card;
    const special = typeof card?.vault?.request === "string" ? `Use secret_reask {request: ${JSON.stringify(card.vault.request)}} if the request is still needed.`
      : typeof card?.adb?.request === "string" ? `Use phone_use {reason: ${JSON.stringify(card.adb.reason ?? "")}, reask: true} if the request is still needed.`
      : typeof card?.signin?.site === "string" ? `Use sign_in {site: ${JSON.stringify(card.signin.site)}, reask: true} if the sign-in is still needed.`
      : card?.type === "login" ? "Check the login with its tool; if it still needs the person, post its login card again."
      : null;
    cards.set(m, { ended: state.ended, current: state.current, special });
  }
  const deferred = new Map<string, { id: string; name: string; size: number; url: string | null }[]>();
  const byThread = new Map<number, number[]>();
  for (const m of fromChat) {
    if (m.surface === STILLFAIL_SURFACE || m.hasDeferred === false) continue;
    let ns = byThread.get(m.message.thread);
    if (ns === undefined) {
      ns = [];
      byThread.set(m.message.thread, ns);
    }
    ns.push(m.message.n);
  }
  if (store.deferredFiles && byThread.size > 0) {
    for (const [tid, ns] of byThread) {
      for (const [n, files] of store.deferredFiles(tid, ns)) deferred.set(`${tid}:${n}`, files);
    }
  }
  const inboundSaid = key.startsWith("channel:") && deps.channelPromptText
    ? said.map((m) => {
        if (m.message?.authorKind !== "person" || typeof m.message?.ts !== "string") return m;
        const prompt = deps.channelPromptText!(key, m.message.ts);
        if (prompt === null || prompt === "") return m;
        const next = { ...m, message: { ...m.message, text: prompt } };
        if (posts.has(m)) posts.set(next, posts.get(m)!);
        if (cards.has(m)) cards.set(next, cards.get(m)!);
        return next;
      })
    : said;
  let text = formatInbound(inboundSaid, newThreads, names, selves, posts, cards, key, deferred, handles);
  if (deps.sessionSkills) {
    const humanTexts = said
      .filter((m) => m.message?.authorKind === "person" && typeof m.message?.text === "string")
      .map((m) => m.message.text as string);
    if (humanTexts.some((t) => extractSlashInvocations(t).length > 0)) {
      if (signal.aborted) throw new Error("delivery cancelled");
      const resolved = await deps.sessionSkills(key).catch(() => [] as readonly ResolvedSkill[]);
      const hint = formatSkillInvocations(humanTexts, resolved);
      if (hint !== "") text = text === "" ? hint : `${text}\n\n${hint}`;
    }
  }
  let models: any[];
  for (;;) {
    if (signal.aborted) throw new Error("delivery cancelled");
    try { models = store.untoldWidgetModels(key); break; }
    catch (error) {
      if (!(error instanceof WidgetSourcesUnavailable) || !deps.prepareWidgetSources) throw error;
      await deps.prepareWidgetSources(error.threads, signal);
    }
  }
  const widgets = models.map((w: any): [string, string] => [w.path, w.model]);
  const told = formatWidgetModels(models);
  return [told === "" ? text : text === "" ? told : `${text}\n\n${told}`, widgets];
}

/// `text` as the agent is handed it, after what people chose on its cards with an option that closes them (no message
/// was sent then, so it has not heard: store.ts closeCard), and what marks those told once it has been handed.
export async function handedWithChoices(deps: SessionDeps, key: string, now: number, text: string): Promise<[string, () => void]> {
  const store = deps.store;
  const commaManaged = (deps.commaMemory?.(key) ?? null) !== null;
  const projects = !commaManaged && !isolatedOf(deps, key) && (deps.projectsOn?.() ?? true) && deps.untoldProjects ? await deps.untoldProjects(key).catch(() => null) : null;
  const withProjects = (rest: string, told: () => void): [string, () => void] => {
    if (projects === null) return [rest, told];
    return [rest === "" ? projects.text : `${projects.text}\n\n${rest}`, () => (told(), projects.markTold())];
  };
  // (its chat moved here from a station retired: said once, before the rest)
  const moved = store.untoldMovedNote?.(key) ?? null;
  if (moved !== null) {
    const [rest, told] = await choicesWith(deps, key, now, text);
    return withProjects(rest === "" ? moved : `${moved}\n\n${rest}`, () => (told(), store.markMovedNoteTold?.(key)));
  }
  const [rest, told] = await choicesWith(deps, key, now, text);
  return withProjects(rest, told);
}

async function choicesWith(deps: SessionDeps, key: string, now: number, text: string): Promise<[string, () => void]> {
  const store = deps.store;
  const chose = store.untoldCardChoices(key);
  if (chose.length === 0) return [text, () => {}];
  const names = new Map<string, string>();
  for (const c of chose) {
    if (names.has(c.by)) continue;
    const via = store.threadSessions(c.thread).find((m) => m.session === key)?.connect;
    const name = via === undefined ? undefined : await deps.chat(via)?.userName?.(c.by).catch(() => null);
    if (name) names.set(c.by, name);
  }
  const said = formatCardChoices(chose, names, now);
  return [text === "" ? said : `${said}\n\n${text}`, () => store.markCardChoicesTold(key, chose)];
}

/// What another agent goes by in a thread: the bot of the connect it posts there through, with its mention; in the
/// station's own chats, its birth connect's bot name when born on an external connect, else its runtime and model.
function agentName(deps: SessionDeps, key: string, thread: number): string {
  const via = deps.store.threadSessions(thread).find((m) => m.session === key)?.connect;
  const row = deps.store.getSession(key);
  const externalVia = via && via !== INTERNAL_CONNECT ? via : undefined;
  const connect = externalVia ?? (row && row.connect !== INTERNAL_CONNECT ? row.connect : undefined);
  const chat = connect ? deps.chat(connect) : undefined;
  const name = chat?.botName?.() ?? "";
  if (name !== "") {
    if (externalVia !== undefined) {
      const user = chat?.botUserId?.() ?? "";
      return user === "" ? name : `${name} (<@${user}>)`;
    }
    return name;
  }
  return row ? `${runtimeLabel(runtimeKind(row.runtime) ?? "claude")}${row.model ? ` ${row.model}` : ""}` : "another agent";
}


/// Whether session `key` is host-isolated (`SessionDeps.hostIsolated`).
function isolatedOf(deps: Pick<SessionDeps, "hostIsolated">, key: string): boolean {
  return deps.hostIsolated?.(key) === true;
}

/// How a session's runtime session is opened (or taken up) on `profile`: its directory, model as the profile spells it,
/// effort, instructions and MCP token.
/// What a session's process opening needs off the station's thread, before `openOptions`: its workspace's skills where
/// it runs (agent-home.ts), kept up with each time it is opened or retuned (a session continued from a terminal runs in
/// the person's own project, given none), and its workspace's memory as it is now, which it gives back, with `person`'s
/// own (`personOf`).
export async function linkSkills(row: any, deps: Pick<SessionDeps, "memoryPath" | "ownName" | "commaMemory" | "hostIsolated">, person = ""): Promise<string> {
  const commaManaged = (deps.commaMemory?.(row.key) ?? null) !== null;
  // (a host-isolated session is given no memory: nothing read)
  const memory = isolatedOf(deps, row.key) ? Promise.resolve("") : readMemory(deps.memoryPath(row.key), deps.ownName?.() ?? "", commaManaged ? "" : person);
  if (!row.cwd) {
    try {
      await sessionSkills(row.workspace, join(dirname(deps.memoryPath(row.key)), "skills"));
    } catch (error) {
      log.warn("session", "its workspace's skills not linked where it runs", { session: row.key, error: (error as Error).message });
    }
  }
  return memory;
}

/// The email of the person session `row` is for, lower-cased, whose `skills/people/` memory it is given: who started it
/// where that is an email (a still.fail chat, one opened for them by another chat), else what its platform says of its
/// starter (`slack:<connect>:<user>`, Slack's, Feishu's or a group's; `starterEmail`, bounded by the hub). "" where none
/// is known or the platform does not say: a session is never kept from opening by it.
export async function personOf(row: any, deps: Pick<SessionDeps, "starterEmail">): Promise<string> {
  const by = typeof row?.createdBy === "string" ? row.createdBy.trim() : "";
  if (by.startsWith("slack:")) {
    const asked = deps.starterEmail === undefined ? null : await Promise.resolve().then(() => deps.starterEmail!(row.key)).catch(() => null);
    const email = typeof asked === "string" ? asked.trim().toLowerCase() : "";
    return personTag(email) === "" ? "" : email;
  }
  return personTag(by) === "" ? "" : by.toLowerCase();
}

/// The runtimes that mount each third-party server apart from `stillfail` (`/mcp/core`): one budget, `stillfail`'s, no
/// longer pushes a server's tools behind `station_tool` (Pion `turns.pion` `mounts_apart`).
export const MOUNTS_APART: ReadonlySet<string> = new Set(["claude", "pi", "agy"]);

/// `memory`: its workspace's memory as `linkSkills` gave it. `person`: who it is for (`personOf`).
export async function openOptions(row: any, profile: Profile & { spelling?(model: string): string | null }, deps: Pick<SessionDeps, "mcpUrl" | "mcpServersFor" | "reposDir" | "memoryPath" | "siteInstructions" | "extraInstructions" | "hostIsolated" | "ownName" | "moveOn" | "projectsOn" | "commaMemory" | "gitIdentity">, memory: string, person = ""): Promise<OpenOptions> {
  const cm = deps.commaMemory?.(row.key) ?? null;
  const extra = deps.extraInstructions?.(row.key)?.trim() ?? "";
  const skills = row.cwd ? undefined : join(dirname(deps.memoryPath(row.key)), "skills");
  // The model as this profile spells it (openai/gpt-6-astra on a router for gpt-6-astra).
  let model: string | undefined;
  if (profile.modelPolicy === "allowlist") {
    const requested = row.model || (typeof profile.model === "string" ? profile.model : "");
    model = profile.spelling?.(requested) ?? undefined;
    if (model === undefined) {
      const name = typeof profile.name === "string" ? profile.name : profile.id;
      throw new Error(row.model ? t("station.session.modelOff", { profile: name, model: row.model })
        : `profile "${name}" has all models disabled; enable a model first`);
    }
  } else if (row.model) {
    model = row.runtime === "acp" ? row.model : profile.spelling?.(row.model) ?? row.model;
  }
  // What its chat was opened with (presets.ts): told after the station's own instructions (its folders' skills are in
  // its workspace already).
  if (row.runtime === "mar" && /^plugin:/i.test(String(row.createdBy ?? row.created_by ?? "").trim())) throw new Error("MAR cannot run an external plugin session");
  const isolated = isolatedOf(deps, row.key);
  const preset = row.cwd || isolated ? null : await presetCopyOf(row.workspace);
  const gitIdentity = person !== "" && deps.gitIdentity ? await deps.gitIdentity(person, row.key) : null;
  const baseInstructions = isolated ? isolatedSessionInstructions(row.workspace, deps.reposDir(), deps.ownName?.() ?? "", platform.os) : row.cwd ? "" : sessionInstructions(row.workspace, null, deps.reposDir(), deps.memoryPath(row.key), memory, deps.siteInstructions?.(), deps.ownName?.(), deps.moveOn?.() ?? true, deps.projectsOn?.() ?? true, person, cm) + (preset ? presetInstructions(preset) : "");
  return {
    key: row.key,
    profile,
    cwd: row.cwd ?? row.workspace,
    model,
    effort: row.effort ?? undefined,
    ...((context) => (context === undefined ? {} : { context }))(contextOfRun(row.runtime, row.context, contextDefaultOf(profile.contextDefault))),
    ...(row.tui ? { tui: true } : {}),
    ...(typeof row.fast === "boolean" ? { fast: row.fast } : {}),
    // A session continued from a terminal keeps the system prompt it began with (its cache holds).
    instructions: extra === "" ? baseInstructions : baseInstructions === "" ? extra : `${baseInstructions}\n\n${extra}`,
    ...(skills !== undefined ? { skills } : {}),
    ...(row.cwd || basename(row.workspace) !== "workspace" ? {} : { tmpDir: sessionTmpDir(row.workspace) }),
    mcpToken: row.token,
    mcpUrl: deps.mcpUrl(),
    // (Claude Code, Pi and Antigravity CLI mount each third-party server apart from `stillfail`: claude.ts `mcpMounts`)
    ...(MOUNTS_APART.has(runtimeKind(row.runtime) ?? "") && deps.mcpServersFor !== undefined
      ? { mcpServers: await Promise.resolve(deps.mcpServersFor(row.key)).catch(() => []) }
      : {}),
    route: row.key,
    ...(row.runtime === "mar" ? { hostIsolated: isolated, noLocalTools: isolated } : {}),
    ...(row.runtime === "acp" && (row.noLocalTools === true || isolated) ? { noLocalTools: true } : {}),
    ...(gitIdentity !== null ? { gitIdentity } : {}),
  };
}


export const SPENT_BEFORE = ["⚠️ 已达到额度或速率限制", "⚠️ Hit a usage or rate limit"];


/// Codex relays the provider's exact refusal inside its error message, sometimes wrapped in a JSON response.
export const codexTooOld = (message: string) => /\bmodel requires a newer version of Codex\.\s*Please upgrade to the latest app or CLI and try again\./i.test(message);

/// A failed turn as its chat is told it: what it means and what to do, by its reason, on its first line (what a
/// notice shows closed, and a push says); what the runtime said after it, as it said it (`withSaid`). A reason the
/// station cannot put in words of its own (the model's, any other) has the runtime's first line in it: "模型服务出错"
/// alone told people nothing (2026-11-05). A model's own limit names the model: "额度已用完" beside quota bars with room
/// left read as a mistake (#4365).
export function failureNotice(outcome: TurnOutcome): string {
  return failureNoticeCoded(outcome).text;
}

/// `failureNotice`, with its code (ops/notice-code.ts; the runtime's first line a quote in it): none where the turn did
/// not fail.
export function failureNoticeCoded(outcome: TurnOutcome): { text: string; code: NoticeCode | null } {
  if (outcome.kind !== "failed") return { text: "", code: null };
  const reason = outcome.reason as string;
  const model = reason === "rate_limit" ? modelLimitOf(outcome.message) : null;
  if (model !== null) return failedWith(code("station.notice.modelLimit", { model }), outcome.message);
  const key = reason === "rate_limit" ? "rateLimit" : reason === "other" ? "failed" : reason === "model_unsupported" ? "model" : reason;
  const why = reason === "model" || reason === "model_unsupported" || reason === "other" ? firstLine(outcome.message) : "";
  return failedWith(why === "" ? code(`station.notice.${key}`) : code(`station.notice.${key}Why`, { why }), outcome.message);
}

/// A failure's notice: "⚠️ ", its code's words, what failed said under them (`withSaid`); its code marked failed.
function failedWith(c: NoticeCode, said: string): Coded {
  return { text: `⚠️ ${withSaid(render(c), said)}`, code: failedCode(c) };
}

/// How a turn's detail begins where its failure's words named no limit and its allowance asked again showed one: the
/// model's name whose own limit it is, or nothing for the account's, then ": " and what failed said. Its notice offers
/// 重新分配账号 (`reassign`), not 重试: on the same account it would fail again.
export const LIMIT_SHOWN = "limit:";

/// What a turn's detail says its allowance showed (`LIMIT_SHOWN`): the model's own limit by its name, null the
/// account's, undefined none.
export function shownLimitOf(detail: string | null): string | null | undefined {
  if (detail === null || !detail.startsWith(LIMIT_SHOWN)) return undefined;
  const end = detail.indexOf(": ", LIMIT_SHOWN.length);
  const name = detail.slice(LIMIT_SHOWN.length, end < 0 ? undefined : end);
  return name === "" ? null : name;
}

/// The notice of such a failure: what the allowance shows, and the press that moves it (`reassign`).
export function limitShownNotice(model: string | null, said: string): string {
  return limitShownNoticeCoded(model, said).text;
}

/// `limitShownNotice`, with its code.
export function limitShownNoticeCoded(model: string | null, said: string): Coded {
  return failedWith(model === null ? code("station.notice.limitShownAccount") : code("station.notice.limitShown", { model }), said);
}

/// The first line of what failed said, short enough for a notice's line and a push: over `FIRST_LINE` UTF-16 units,
/// its first ones but one (never half a surrogate pair) and "…", as the Pion station cuts it (sessions_host_words.pion
/// `words_first_line`).
function firstLine(said: string): string {
  const line = said.trim().split("\n")[0]!.trim();
  return line.length > FIRST_LINE ? `${unitsCut(line, FIRST_LINE - 1).trimEnd()}…` : line;
}
const FIRST_LINE = 200;

/// `words`, and under them what failed said itself (a provider's, a process's, in its own words), as a code block: a
/// notice opened shows it, for whoever wants to see the error as it was (2026-11-03).
export function withSaid(words: string, said: string): string {
  const raw = said.trim().replace(/```/g, "ʼʼʼ");
  return raw === "" ? words : `${words}\n\n\`\`\`\n${raw}\n\`\`\``;
}

/// That its compaction failed, as its chat is told it.
export function compactFailedNotice(outcome: TurnOutcome & { kind: "failed" }): string {
  return compactFailedNoticeCoded(outcome).text;
}

/// `compactFailedNotice`, with its code.
export function compactFailedNoticeCoded(outcome: TurnOutcome & { kind: "failed" }): Coded {
  // Claude Code's own reason for compacting nothing is one people can act on.
  const why = /not enough messages/i.test(outcome.message) ? code("station.context.tooShort") : failureCode(outcome.reason);
  return failedWith(code("station.notice.compactFailed", { why }), outcome.message);
}

/// A failure's reason in a few words, after what failed ("Couldn't compact the context: …"), as a code.
const failureCode = (reason: FailureReason | "model_unsupported"): NoticeCode =>
  code(`station.failure.${reason === "rate_limit" ? "rateLimit" : reason === "model_unsupported" ? "model" : reason}`);

/// Why its agent could not start, as its chat is told it: the station's own words as they are (`Said`); else what the
/// error means where that is the account, the provider or the network, and otherwise only that it could not.
export function cannotStartWords(error: unknown): string {
  return cannotStartWordsCoded(error).text;
}

/// `cannotStartWords`, with its code: a `Said`'s own nested as its reason (its words as it said them in the text).
export function cannotStartWordsCoded(error: unknown): Coded {
  if (error instanceof Said) return { text: t("station.notice.cannotStartWhy", { why: error.message }), code: code("station.notice.cannotStartWhy", { why: reasonOf(error) }) };
  if (error instanceof ModelUnsupportedError) {
    const c = code("station.notice.cannotStartWhy", { why: code("station.failure.modelUnsupported") });
    return { text: withSaid(render(c), error.message), code: c };
  }
  const reason = failureOf((error as Error)?.message ?? "");
  const c = reason === "auth" || reason === "refused" || reason === "blocked" || reason === "network" ? code("station.notice.cannotStartWhy", { why: failureCode(reason) }) : code("station.notice.cannotStart");
  return { text: withSaid(render(c), (error as Error)?.message ?? ""), code: c };
}

/// Compaction that could not begin, in words: the station's own as they are, else what kind of failure it was.
export function compactFailed(error: unknown): string {
  return compactFailedCoded(error).text;
}

/// `compactFailed`, with its code.
export function compactFailedCoded(error: unknown): Coded {
  if (error instanceof Said) return { text: t("station.notice.compactFailed", { why: error.message }), code: code("station.notice.compactFailed", { why: reasonOf(error) }) };
  log.warn("session", "compaction could not begin", { error: (error as Error)?.message ?? String(error) });
  return coded(code("station.notice.compactFailed", { why: failureCode(failureOf((error as Error)?.message ?? "")) }));
}

/// That Codex updated still does not take the model, with what it said: the notice and its code.
export function codexStillOldCoded(said: string): Coded {
  return failedWith(code("station.notice.codexStillOld"), said);
}

/// An agent's last words as a quote (at most FALLBACK_MOST of them).
export const quoted = (said: string) => chars(said, FALLBACK_MOST).split("\n").map((line) => `> ${line}`).join("\n");

/// Who wrote a message, as a creator reference: their email on the page, their Slack user through the connect it came by.
export const personRef = (m: any) => (m.surface === STILLFAIL_SURFACE ? m.message.author : `slack:${m.connect}:${m.message.author}`);
