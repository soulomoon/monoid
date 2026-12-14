// Routes chat messages to session actors and creates sessions. Several connects share one hub;
// each has its own chat connection and its own sessions.
//
// A connect's mode decides the sessions: multi-session gives each thread its own session (started by an @mention);
// single-session sends every thread the connect sees into the one session bound to it, which people can switch or
// replace. Either way every message carries its source and the agent names the thread it answers, so a session never
// assumes it belongs to one conversation; replies go out through whichever connect the thread came in on.
//
// Everything said in a thread is recorded once (the store): people's messages are delivered to every session in the
// thread, and what agents and the station post there is recorded after the platform takes it.
//
// The Rust hub is one 2500-line type; here it is this core (actors, routing, holds, handover, eviction) and modules
// beside it, each a group of what the hub does: accounts.ts (which profile), conversations.ts (what agents post and
// read in their chats), others.ts (other chats), messages.ts (session_send), titles.ts, lifecycle.ts (sessions and
// chats made, archived, deleted), review.ts (the archive suggestion). The tools (src/tools/) are built on it.
//
// Redesigned where asks: no settle-by-polling and no handing over of processes: at a handover the
// hub holds turns, waits until every actor's queue has run what it had (`flushed`, pushed, not polled), and snapshots
// every actor into <data>/run/handover.json; the runners keep the processes. A starting hub takes them up from that
// file (`takeUp`), and from the runners a crashed station left (no snapshot), then `recover` resumes the turns marked
// running that nothing took up.
import { pluginAskWaits, SystemCards } from "./system-cards.ts";
import type { CloudArchive } from "../replica/cloud-archive.ts";

/// What the hub asks of the cloud archive (replica/cloud-archive.ts `CloudArchive`).
export type HubCloudArchive = Pick<CloudArchive, "kick" | "restoreForDeletion" | "bringBack" | "evicted" | "chats" | "transcripts" | "attachment" | "cancelConversation" | "releaseConversation">;
import { resolveSessionUploadsDir } from "./uploads-dir.ts";
import { CONTEXT_RUNTIMES } from "./context-cap.ts";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { Clock, Effect, Fiber } from "effect";
import { liveClock, wall, within } from "../ops/fibers.ts";
import { askOf, decisionTransport, firstDecisionModel } from "./model-tiers.ts";
import { chooseNew, visibilityOf, type NewChoice } from "./visibility.ts";
import type { Capability } from "./decision.ts";
import { recordTracePayload, type Traces } from "../mesh/traces.ts";
import { RUNTIME_KINDS, type AgentDriver, type AgentSession, type RuntimeEvent, type RuntimeKind } from "../agents/runtime.ts";
import { billedPerUse, servedAt, servedBy } from "../agents/profiles.ts";
import { latest as latestNote } from "../agents/migrations.ts";
import { formatWorkspaceProjectsDelta, hasProposalMarker, type ProjectsToldState } from "./projects.ts";
import { endRunner, runnerId } from "../agents/process.ts";
import type { ModelServers } from "../agents/model-servers.ts";
import { RUNNER_LEFT_MS, allLeft, isTerminalRunner, liveRunners, type RunnerInfo } from "../agents/runner.ts";
import { log } from "../ops/log.ts";
import { normalizeMemberEmail, resolveMemberEmail, resolveSessionGitIdentity } from "../ops/git-identity.ts";
import { samePath } from "../ops/paths.ts";
import { type UpkeepState, readUpkeepState as defaultReadUpkeepState } from "../ops/upkeep-state.ts";
import { tr, stationLang } from "../ops/i18n.ts";
import { type Coded, code, coded, failedCode, type NoticeCode, render } from "../ops/notice-code.ts";
import { iso, sessionPlaces } from "../read/transcript.ts";
import * as titles from "../../../shared/titles.ts";
import { transcriptSourcesSoon } from "../read/transcript-soon.ts";
import { type ArchivedWorkspace, type Attachment, AUTO, type DeferredFileRow, deferredFileId, KEPT_SEND_MS, MANUAL, MessageWriteBusy, safeUploadName, type SessionRow, type Store, STILLFAIL_SURFACE, feishuSurface, commaSurface, groupSurface, weixinSurface, telegramSurface, slackSurface, type MessageRow, type ThreadRow, type ThreadSummary } from "../store/store.ts";
import { dir as thumbsDir } from "../drive/thumbs.ts";
import type { KeptSend } from "../api/admin.ts";
import type { DeliveryCardState, InWorkspace, PendingMessage } from "../store/rows.ts";
import { comingWs, handedWs, sees, STATION_AUTHOR } from "../store/rows.ts";
import { isNotice, markNotice, sessionKey } from "./chat.ts";
import { runChanged, runShown } from "./run-change.ts";
import type { PolicyChecks } from "./archive-policy.ts";
import type { ChatListFilter, RecentChatList } from "../store/chat-list.ts";
import { AccountCapError, Accounts, capChoiceNotice, overageCreditsCode, type RunOn } from "./accounts.ts";
import type { SlotClaimResult } from "../share/index.ts";

/// Cross-station concurrency coordinator (`Sharing`) wired into `Hub`.
export type SlotCoordinator = {
  remoteActive(profileId: string): number;
  remoteCap?(profileId: string): number | undefined;
  needsRemoteSlot(profile: Profile): boolean;
  /// `ws`: the workspace of this station's the session's chat is in (null: the home one), which an account pool's
  /// copy holds its slot as.
  claimBorrowedSlot(profile: Profile, session: string, force?: boolean, ws?: string | null): Promise<SlotClaimResult>;
  adoptBorrowedSlot(profile: Profile, session: string, ws?: string | null): void;
  hasBorrowedSlot(session: string): boolean;
  releaseBorrowedSlot(session: string): void;
  /// Local active sessions changed for these accounts (`Accounts.accountKeyOf`), or for any when none are given.
  localActiveChanged(accountKeys?: Iterable<string>): void;
};
import type { CommaMemory } from "../agents/instructions.ts";
import { type Actor, type SessionDeps, type Snapshot, linkSkills, openOptions, personOf, postNotice } from "./actor.ts";
import { ActorsProgram } from "./mb-actor.ts";
import { Places } from "../ops/places.ts";
import { threadCommand, type Args } from "./args.ts";
import type { CardPage } from "../logins/index.ts";
import type { ChatEvent, ChatSurface, InboundFile, InboundMessage, ModelChoice, Person, ThreadRef } from "./chat.ts";
import { toolStatus } from "./chat.ts";
import { type AutoBind, type Connect, type DefaultVisibility, type HubConfig, type Profile, allowedIn, profilesFor, runtimeNamed, runtimeTitle } from "./config.ts";
import { modelKey } from "../read/usage.ts";
import { FEW_MOST, USED_WITHIN_MS, candidates as modelsRun, few } from "./model-choice.ts";
import { CHAT_KEY, INTERNAL_CONNECT, type InternalChat, nextTsAt, sessionRoomDirOf } from "./internal.ts";
import { LiveHub } from "./live.ts";
import type { Jobs } from "./neighbours.ts";
import { agentHomePaths, workspaceAgentHome, workspaceAgentHomePath } from "./agent-home.ts";
import { skillsForSession } from "./skills.ts";
import { Presets, RepoIndex } from "./presets.ts";
import { BoardDrafts } from "./board-drafts.ts";
import { Clones } from "./clones.ts";
import { type Roots, roots as machineRoots } from "../read/machine.ts";
import { carrySubagents, goesAfresh, startsAfresh, toldCleared, toldLongChat, toldResumeLost } from "./afresh.ts";
import { serves, usable } from "./pool.ts";
import { archive, archiveBy } from "./lifecycle.ts";
import { settled } from "./opened.ts";
import { type PeerDeliveryRequest, type PeerSender, sendDelivery } from "./others.ts";
import { untitledChat } from "./titles.ts";
import { type Facts, shownFactsSoon } from "./image-size.ts";
import { sandboxIndexEnabled } from "../store/sandbox-index.ts";
import { SandboxNameBuilder } from "./sandbox-name-builder.ts";
import { SessionDirectoryBuilder } from "./session-directory-builder.ts";
import { ProcessJobsBuilder } from "../jobs/process-jobs-builder.ts";

type Json = any;

export { sessionKey } from "./chat.ts";

/// A new session for a single-session connect.
export const newSingleSessionKey = (connect: string) => `${connect}:s-${randomBytes(4).toString("hex")}`;

/// A new session talked to in the station's chat.
export const newChatKey = () => `${CHAT_KEY}:c-${randomBytes(5).toString("hex")}`;

/// The bearer token a session presents to the MCP endpoint.
export const newToken = () => randomBytes(24).toString("base64url");

/// A delivery the reader committed, with the workspace it checked.
export type ServedTarget = { key: string; ws: string | null };

/// Why turns are held. Each is taken back on its own: a station drained for a restart while in no workspace takes no
/// turns once the drain ends either.
/// - drain: a restart or handover is coming.
/// - unbound: the station is in no workspace (never joined one, or removed from it): it does no work until it is.
/// - starting: the agents' door (their MCP endpoint) is not open yet: a runtime started now has no station tools.
export type Hold = "drain" | "unbound" | "starting";

/// A chat of another workspace shared with this one, as chat_list lists it (xshare/index.ts `Borrowed`).
export type OutsideChat = { workspace: string; workspaceName: string; station: string; chat: string; title: string; link: string; write: boolean };

/// Cold storage of archived sessions' files (archive.rs): an archived, idle session's workspace and
/// transcripts packed, and restored before its runtime starts again or when it is shown again. The station's is
/// cold.ts; the default keeps nothing cold.
export interface ColdStorage {
  isCold(key: string): Promise<boolean>;
  restore(key: string, opts?: { onlyIfUnarchived?: boolean }): void | Promise<void>;
  /// Cancels any in-flight `workspace.pack` for this session.
  cancelPack?(key: string): void;
  /// Packs what it can of an archived, idle session.
  pack(key: string): void | Promise<void>;
  /// Whether an archived session's directory holds more than its chat's files, and empties it of that.
  holdsMore?(key: string): Promise<boolean>;
  expire?(key: string, before: number): Promise<void>;
  /// Whether an archived session still lacks its `cold` mark and is eligible to be packed now.
  needsPack?(key: string): Promise<boolean>;
  /// Removes rebuildable build/install directories from an idle unarchived session without packing or marking cold.
  /// Returns removed bytes (>= 0) when measured, or null when skipped before measuring (not cleanable / shared / job).
  cleanIdleRebuildable?(key: string): Promise<number | null>;
  /// Packs the transcripts of runtime session `id` that unarchived session `key` went on from, once untouched long
  /// enough. Returns the bytes let go.
  packLeft?(key: string, id: string, now: number): Promise<number>;
  /// Lets go of the temporary files of Claude runtime session `id` that unarchived session `key` went on from, once
  /// long enough ago. Returns the bytes let go.
  dropLeftTmp?(key: string, id: string, now: number): Promise<number>;
  /// Lets go of what the Antigravity CLI keeps of conversation `id` that session `key` (archived or not) went on from,
  /// once long enough ago. Returns the bytes let go.
  dropLeftAgy?(key: string, id: string, now: number): Promise<number>;
}

/// The most of a shared file the station fetches, as much as an agent may attach.
export const MAX_INBOUND_FILE = 50 * 1024 * 1024;

/// Detects image format from magic bytes for cached platform thumbnails/video covers.
function sniffImageFormat(bytes: Uint8Array): { ext: string; type: string } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: "png", type: "image/png" };
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { ext: "webp", type: "image/webp" };
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { ext: "gif", type: "image/gif" };
  }
  return { ext: "jpg", type: "image/jpeg" };
}

/// Ephemeral end-to-end secrets (`group/surface.ts` `secret:<id>`) live only in RAM for a single immediate read and
/// must never be persisted in `deferred_files` or shared across sessions via `downloaded_files`.
function isEphemeralSecret(file: InboundFile): boolean {
  return file.url?.startsWith("secret:") === true;
}

/// Atomically copies (CoW clone where supported) an already-downloaded regular file into another session's uploads
/// directory without sharing an inode or following symlinks on the source path.
async function placeDownloadedCopy(srcPath: string, destPath: string): Promise<void> {
  if (samePath(srcPath, destPath)) return;
  const srcStat = await lstat(srcPath);
  if (!srcStat.isFile()) {
    const err = new Error(`refusing to copy non-regular cached upload: ${srcPath}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  await mkdir(dirname(destPath), { recursive: true });
  const part = `${destPath}.part-${randomBytes(4).toString("hex")}`;
  try {
    await copyFile(srcPath, part, fsConstants.COPYFILE_FICLONE);
    await rename(part, destPath);
  } catch (error) {
    await rm(part, { force: true }).catch(() => {});
    if ((await stat(destPath).catch(() => null))?.isFile()) return;
    throw error;
  }
}
/// How long transcripts' lengths are gathered before they are written (`noteLength`).
export const LENGTHS_GATHER_MS = 30_000;
/// Short retry delay when a non-blocking `transcript_lengths` write hits `SQLITE_BUSY`.
export const LENGTHS_BUSY_RETRY_MS = 250;

const NOTHING_COLD: ColdStorage = { isCold: async () => false, restore: () => {}, pack: () => {} };

/// What the hub hands to the next station: each actor's snapshot and kept idempotent sends (handover.json).
export type Handover = { sessions: Snapshot[]; keptSends?: KeptSend[] };

export type BilledFallback = { session: string; workspace: string | null; runtime: RuntimeKind; profile: Profile };

export type HubOptions = {
  /// Read on every use, so edits apply to the next decision.
  config: () => HubConfig;
  store: Store;
  /// The connected connects by id; configured connects without one are offline.
  chats: (connect: string) => ChatSurface | undefined;
  drivers: AgentDriver[];
  /// The agents' MCP endpoint (a function when it is known only once its server listens).
  mcpUrl: string | (() => string);
  /// External/session MCP server names visible to `session` (for Claude Code split `sf-<server>` mounting).
  mcpServersFor?: (session: string) => Promise<readonly string[]> | readonly string[];
  /// How many requests a session's token made of that endpoint (mcp.ts `heard`); absent where unknown.
  toolsHeard?: (session: string) => number;
  /// The station's own chat on its pages; sessions can be talked to there too.
  internal?: InternalChat | null;
  /// How the directories and files people and agents name are looked at (ops/places.ts: never on this thread in a
  /// folder macOS protects); default: without still.fail Helper.
  places?: Places;
  /// A session's page in still.fail (its /o/ link), when the station is in a workspace.
  link?: (key: string) => string | undefined;
  /// A chat's page on another station of workspace `ws` (where one of this station's chats was handed over to).
  linkAt?: (station: string, ws: string, key: string) => string | undefined;
  /// The workspaces the station is in now, its home one first; none outside any.
  workspaces?: () => string[];
  /// This station's id in its workspaces (null: none yet, outside any).
  station?: () => string | null;
  /// The name this station knows another station of its workspaces by (its mark's, else its roster's); null: none.
  stationName?: (id: string) => string | null;
  /// The runners alive on this machine now, by id (default: <data>/run/runners).
  runners?: () => string[];
  /// How a runner of an agent's that nobody holds is ended (`takeUp`, `endOrphan`; default: process.ts `endRunner`, that
  /// runner alone).
  endRunner?: (info: RunnerInfo) => Promise<unknown>;
  /// Another session being taken up: the launcher hears the station gets on with it (ops/launcher.ts `taking`).
  taking?: () => void;
  cold?: ColdStorage;
  /// Its time, and its sessions' (a TestClock in tests).
  clock?: Clock.Clock;
  /// Where the machine's own Claude Code and Codex keep their sessions (default: read/machine.ts `roots`).
  machineRoots?: () => Roots;
  /// Detached cleanup begun by the hub, for an owner of its environment to await before removing that environment.
  background?: (work: Promise<void>) => void;
  /// The previous station has released its foreground writes.
  previous?: Promise<void>;
  /// What the deployment adds to every session's instructions, as the station read it at its start
  /// (agents/instructions.ts `readSiteInstructions`); none by default.
  siteInstructions?: string;
  /// Whether moving to another station is on here (every station's; a test's may say not); on where none is said.
  moveOn?: () => boolean;
  /// Whether workspace project classification is on here (on on every station since 2026-12-04; tests may override to false).
  projectsOn?: () => boolean;
  /// Home workspace id from `cloud.home()` (falls back to `workspaces()[0]`).
  homeWorkspace?: () => string | null;
  /// Whether this station is a rig-only node in workspace `ws`.
  isRig?: (ws: string | null) => boolean;
  /// Fired whenever `PROJECTS.jsonl` changes locally so `/events` pushes `"projects"` to clients.
  onProjectsChanged?: (ws: string | null) => void;
  /// Fired whenever a user's `preset_projects` changes locally (e.g. during project rename/merge).
  onPresetProjectsChanged?: (ws: string, sub: string) => void;
  /// Reader for `<data>/upkeep-state.json` (default: `ops/upkeep-state.ts` `readUpkeepState`).
  readUpkeepState?: (dataDir: string) => Promise<UpkeepState>;
  /// Called when a session automatically falls back to a pay-as-you-go profile while subscriptions exist.
  onBilledFallback?: (info: BilledFallback) => void;
  /// Active OTLP traces batcher for internal spans (`agent.open`, `turn.run`).
  traces?: () => Traces | null;
  /// Optional Admin API idempotency hooks for cross-engine handover (`handover.json` `keptSends`).
  keptSends?: () => KeptSend[];
  keepSends?: (sends: readonly KeptSend[]) => void;
  /// Whether this station process started via a launcher handover (e.g. received `carried` from a retiring predecessor).
  handedOver?: () => boolean;
};

/// The handover file, in the data directory.
export const handoverFile = (dataDir: string) => join(dataDir, "run", "handover.json");
/// The most of a handover file a Pion station reads or writes (`station_sessions_host::HANDOVER_MAX_BYTES`): one over
/// it is still written and read here, told in the log, the Pion side taking its sessions up cold instead.
export const HANDOVER_MAX_BYTES = 256 * 1024 * 1024;
/// The handed-over idempotent sends (`keptSends`) in a small file of their own, published before handover.json, so a
/// successor that cannot read the snapshot (a Pion station sets one over HANDOVER_MAX_BYTES aside) still answers a
/// retried keyed write with its first answer (`whole_daemon_sessions_host.pion` `KEPT_SENDS_FILE`).
export const keptSendsFile = (dataDir: string) => join(dataDir, "run", "kept-sends.json");

/// Validates each entry of a legacy `kept-sends.json` or `handover.json` `keptSends` array so a `null` or malformed
/// item (for example missing `body`) never throws or shadows a valid key; skipped items are logged without content.
function validKeptSends(raw: unknown[], source: "file" | "snapshot"): KeptSend[] {
  const out: KeptSend[] = [];
  let skipped = 0;
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      skipped++;
      continue;
    }
    const r = item as Record<string, unknown>;
    if (
      typeof r.viewer !== "string" || r.viewer === "" ||
      typeof r.thread !== "number" || !Number.isInteger(r.thread) || r.thread < 0 ||
      typeof r.key !== "string" || r.key === "" ||
      typeof r.at !== "number" || !Number.isFinite(r.at) ||
      typeof r.status !== "number" || !Number.isInteger(r.status) || r.status < 100 || r.status >= 600 ||
      typeof r.body !== "string" ||
      (r.workspace !== undefined && typeof r.workspace !== "string") ||
      r.headers === null || typeof r.headers !== "object" || Array.isArray(r.headers) ||
      !Object.values(r.headers as Record<string, unknown>).every((v) => typeof v === "string")
    ) {
      skipped++;
      continue;
    }
    out.push({
      viewer: r.viewer,
      thread: r.thread,
      key: r.key,
      at: r.at,
      status: r.status,
      headers: r.headers as Record<string, string>,
      body: r.body,
      ...(r.workspace !== undefined ? { workspace: r.workspace } : {}),
    });
  }
  if (skipped > 0) log.warn("hub", "skipping malformed kept sends", { source, skipped });
  return out;
}

/// The file system calls `writeFileAtomic` makes (a test fails one of them).
function parseClaimedHandoverMeta(name: string): { pid: number; startMs: number | null } | null {
  const prefix = "handover.claimed-";
  const suffix = ".json";
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return null;
  const mid = name.slice(prefix.length, name.length - suffix.length);
  if (!mid) return null;
  const dash = mid.indexOf("-");
  if (dash >= 0) {
    const pidStr = mid.slice(0, dash);
    const startStr = mid.slice(dash + 1);
    if (!/^\d+$/.test(pidStr) || !/^\d+$/.test(startStr)) return null;
    const pid = Number(pidStr);
    const startMs = Number(startStr);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(startMs) || startMs <= 0) return null;
    return { pid, startMs };
  }
  if (!/^\d+$/.test(mid)) return null;
  const pid = Number(mid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { pid, startMs: null };
}

async function liveProcStartTimeMsLinux(pid: number): Promise<number | null> {
  try {
    const [statText, procStat] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile("/proc/stat", "utf8"),
    ]);
    const rp = statText.lastIndexOf(")");
    if (rp < 0) return null;
    const fields = statText.slice(rp + 2).trim().split(/\s+/);
    const startTicks = Number(fields[19]);
    const btimeMatch = procStat.match(/^btime\s+(\d+)/m);
    if (!Number.isFinite(startTicks) || !btimeMatch) return null;
    const btimeSec = Number(btimeMatch[1]);
    // Linux USER_HZ is 100 on all supported x64/arm64 targets.
    return btimeSec * 1000 + Math.round((startTicks / 100) * 1000);
  } catch {
    return null;
  }
}

async function isPidAliveForHandover(pid: number, startMs: number | null): Promise<boolean> {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return false;
  }
  if (startMs !== null) {
    const liveStart = await liveProcStartTimeMsLinux(pid);
    if (liveStart !== null && Math.abs(liveStart - startMs) > 5_000) {
      return false;
    }
  }
  return true;
}

async function discoverHandoverCandidates(
  runDir: string,
): Promise<{ winner: string; supersededDeadClaims: string[] } | null> {
  let entries: string[];
  try {
    entries = await readdir(runDir);
  } catch {
    return null;
  }
  type Candidate = { name: string; canonical: boolean; pid: number; startMs: number; mtimeMs: number };
  const candidates: Candidate[] = [];
  for (const name of entries) {
    if (name === "handover.json") {
      candidates.push({ name, canonical: true, pid: 0, startMs: -1, mtimeMs: -1 });
    } else {
      const meta = parseClaimedHandoverMeta(name);
      if (meta && !(await isPidAliveForHandover(meta.pid, meta.startMs))) {
        candidates.push({ name, canonical: false, pid: meta.pid, startMs: meta.startMs ?? -1, mtimeMs: -1 });
      }
    }
  }
  if (candidates.length === 0) return null;
  if (candidates.length > 1) {
    await Promise.all(
      candidates.map(async (c) => {
        try {
          const st = await lstat(join(runDir, c.name));
          c.mtimeMs = st.mtimeMs;
        } catch {
          c.mtimeMs = -1;
        }
      }),
    );
    candidates.sort((a, b) => {
      if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
      if (a.canonical !== b.canonical) return a.canonical ? -1 : 1;
      if (a.startMs !== b.startMs) return b.startMs - a.startMs;
      if (a.pid !== b.pid) return b.pid - a.pid;
      return b.name.localeCompare(a.name);
    });
  }
  const winner = candidates[0]!.name;
  return {
    winner,
    supersededDeadClaims: candidates.map((c) => c.name).filter((n) => n !== winner),
  };
}

export type AtomicWriteIo = { open: typeof open; rename: typeof rename; rm: typeof rm };
const atomicIo: AtomicWriteIo = { open, rename, rm };

/// Writes `text` to `file` whole or not at all: into a new temporary file beside it (`O_EXCL`), synced, then renamed
/// over it. Whatever fails, the temporary file is removed and `file` is left as it was (absent or its old content).
export async function writeFileAtomic(file: string, text: string, io: AtomicWriteIo = atomicIo): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let created = false;
  try {
    const handle = await io.open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    created = true;
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await io.rename(tmp, file);
  } catch (error) {
    if (created) await io.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/// A message refused, unrecorded, by a station handing its chats of that workspace to another (Hub `quiet`).
export class Retiring extends Error {
  constructor() {
    super("this station is handing its chats of this workspace to another station");
  }
}

/// Deterministic configuration error while opening a session (retrying will not succeed until config changes).
class PermanentSessionError extends Error {}

/// How many threads whose refusal was told are kept (the Pion station's `AWAY_TOLD_MAX`).
const REFUSED_TOLD_MOST = 4096;

/// What a station retired from `ws` says its chats there are of once the station they went to took them: no workspace
/// it is in, so they are out of every device's sight here (replica/retire.ts).
export const retiredWs = (ws: string) => `retired:${ws}`;
export { comingWs, handedWs } from "../store/rows.ts";
const transferredWorkspace = (ws: string | null) =>
  ws !== null && (ws.startsWith(retiredWs("")) || ws.startsWith(handedWs("")) || ws.startsWith(comingWs("")));

/// How long a wake waits for a platform to say who started its chat (`starterEmail`).
/// How long a chat a restart cut off is offered again after a later restart (store.ts `cutOffKept`), and how many at
/// most: what a night's or a weekend's stop leaves, not every chat ever cut off (host_sessions `CUT_OFF_KEPT_MS`).
const CUT_OFF_KEPT_MS = 7 * 24 * 60 * 60_000;
/// How many of those a restart cut off the overview says (all of them read as their card is open, GET /interrupted;
/// host_sessions `INTERRUPTED_SHOWN`).
export const INTERRUPTED_SHOWN = 20;
/// A chat a restart cut off, as its line in the list of them says it.
export type InterruptedItem = { key: string; thread: number | null; title: string; at?: number; last?: string; led?: true };
/// The order they are offered and taken up in: those no agent leads first (a leader is taken up before the chats it
/// leads, which it may steer), then newest active, then by key (host_sessions `cut_off_order`).
const cutOffOrder = (a: { row: SessionRow; led: boolean }, b: { row: SessionRow; led: boolean }): number => {
  if (a.led !== b.led) return a.led ? 1 : -1;
  const [x, y] = [a.row.lastActiveAt ?? 0, b.row.lastActiveAt ?? 0];
  return x !== y ? y - x : a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0;
};
const CUT_OFF_KEPT_MOST = 200;
const STARTER_EMAIL_MS = 3_000;
/// How long a platform that said no email of a chat's starter (none, an error, no answer in STARTER_EMAIL_MS) is not
/// asked again for them: each opening and wake would otherwise wait on it anew.
export const STARTER_EMAIL_MISS_TTL_MS = 5 * 60_000;
/// How long a chat whose agent's processes keep missing the station's tools, with none other to go on on, is not told so
/// again (`toolsUnreachable`): as long as a profile login lost alert waits (cloud/notify.ts `ProfileLoginCooldown`).
const TOOLS_OUT_TOLD_MS = 4 * 60 * 60_000;

export class Hub {
  /// The emails platforms said of the people who started chats, by how they are named.
  readonly #emails = new Map<string, string>();
  /// When each chat was last told its agent's processes keep missing the station's tools (`toolsUnreachable`).
  readonly #toolsOutTold = new Map<string, number>();
  /// Until when a platform that said none of a starter is not asked again (STARTER_EMAIL_MISS_TTL_MS), by name.
  readonly #emailMisses = new Map<string, number>();
  /// What is being asked of a platform now, by name: one ask for every opening and wake that needs it meanwhile.
  readonly #emailAsks = new Map<string, Promise<string | null>>();
  readonly options: HubOptions;
  readonly store: Store;
  readonly internal: InternalChat | null;
  readonly drivers: Map<string, AgentDriver>;
  readonly link: (key: string) => string | undefined;
  readonly linkAt: (station: string, ws: string, key: string) => string | undefined;
  readonly workspaces: () => string[];
  readonly station: () => string | null;
  readonly cold: ColdStorage;
  readonly readUpkeepState: (dataDir: string) => Promise<UpkeepState>;
  readonly accounts: Accounts;
  /// The last profile access scopes seen by `profilesChanged`, kept apart from config.json's mutable objects.
  private profileScopes: Profile[] | null = null;
  /// Idempotency hooks bound by `AdminApi.layer` once constructed; `pendingKeptSends` buffers any
  /// `keptSends` read during `takeUp()` before `AdminApi` attaches.
  #exportKeptSends: (() => KeptSend[]) | null = null;
  #restoreKeptSends: ((sends: readonly KeptSend[]) => void) | null = null;
  #pendingKeptSends: KeptSend[] = [];
  readonly clock: Clock.Clock;

  attachKeptSends(exportFn: () => KeptSend[], restoreFn: (sends: readonly KeptSend[]) => void): void {
    this.#exportKeptSends = exportFn;
    this.#restoreKeptSends = restoreFn;
    if (this.#pendingKeptSends.length > 0) {
      const pending = this.#pendingKeptSends;
      this.#pendingKeptSends = [];
      restoreFn(pending);
    }
  }
  readonly places: Places;
  readonly machineRoots: () => Roots;
  /// Told when a session's runtime was not found on PATH as it started (the pages read it again).
  private runtimeMissing: (runtime: RuntimeKind) => void = () => {};
  /// What running turns are doing, for the pages' live view.
  readonly live: LiveHub;
  /// Every thread as lists have it, read by the readers (agents.ts sets it): chat_list's, not read on the main thread
  /// (some 15 queries a thread, 1,200 threads on a station: 10 seconds held while memory was short). Unset (tests): the store.
  threadList: (() => Promise<ThreadSummary[]>) | null = null;
  /// A recent, unfiltered chat_list, with details for its page alone.
  recentChatList: ((ws: string | null, home: string | null, limit: number, signal?: AbortSignal) => Promise<RecentChatList>) | null = null;
  /// The matching chats and count for a chat_list search.
  searchChatList: ((ws: string | null, home: string | null, limit: number, query: string, filter?: ChatListFilter) => Promise<RecentChatList>) | null = null;
  /// A thread's latest `limit` messages, oldest first, read by the readers (agents.ts sets it): the archive review's
  /// (review.ts), up to 400 of them through the merged view, 3 seconds held on a station. Unset (tests): the store.
  latestMessages: ((thread: number, limit: number) => Promise<MessageRow[]>) | null = null;
  /// How a session's skills are linked where it runs before its process opens; none: on the disk (actor.ts
  /// `linkSkills`). A test's hub, whose sessions run nowhere, links none.
  skillsLinker: ((row: SessionRow, person: string) => Promise<string>) | null = null;
  /// What a week's checks say of a workspace's chats, counted by the readers (null: on the main thread, as the store is
  /// still preparing their lookups); none (tests): counted here.
  policyChecks: ((since: number, viewer: InWorkspace) => Promise<PolicyChecks | null>) | null = null;
  /// Check whether a chat's opener wrote among its latest messages without reading their edits.
  openedChatSaid: ((thread: number, author: string, agentOnly: boolean) => Promise<boolean>) | null = null;
  /// Read a chat_history page and its optional before-message boundary off the station thread.
  historyMessages: ((thread: number, before: string | null, limit: number) => Promise<MessageRow[] | null>) | null = null;
  /// Read a chat history's pending card post off the station thread.
  historyPendingCard: ((thread: number) => Promise<number | null>) | null = null;
  prepareCardPosts: ((threads: readonly number[], signal?: AbortSignal) => Promise<void>) | null = null;
  /// Check a named need against its visible question off the station thread.
  stateQuestion: ((key: string, threads: number[], ts: string) => Promise<import("../read/store.ts").StateQuestion>) | null = null;
  /// The pending card used by a need which does not name its question.
  statePendingCard: ((threads: number[]) => Promise<[number, number, string] | null>) | null = null;
  /// Card state accompanying a person's message to an agent.
  deliveryCardState: ((thread: number, n: number, signal?: AbortSignal) => Promise<DeliveryCardState | null>) | null = null;
  /// A session's undelivered messages and letters, merged by a reader.
  pendingDeliveries: ((key: string, signal?: AbortSignal) => Promise<PendingMessage[]>) | null = null;
  /// Read the pending post and its card for the background archive review.
  reviewPendingCard: ((thread: number) => Promise<[MessageRow, Json] | null>) | null = null;
  /// Prepare an old session's up-job lookup before its archived actor stops its jobs.
  prepareSessionUpJobs: ((session: string) => Promise<void>) | null = null;
  /// The station's logins (logins/module.ts sets it): the page a Slack login card opens for one (null: no card there,
  /// as for a loopback login), and the code from that page handed to it, entered by `by` on its card. Unset: no logins
  /// here. `deadline`: when one under way runs out of time (its ask's push says so). `live`: whether a card for login
  /// `id` (on `station`, null: this one) would wait on a login under way (one on another station is taken as so).
  logins: { page(id: string): CardPage | null; answer(id: string, code: string, by?: Person): void; deadline?(id: string): number | null; live?(id: string, station: string | null): boolean } | null = null;
  /// The system cards waiting on requests of this station's parts: those whose request no longer waits closed
  /// (system-cards.ts).
  readonly systemCards: SystemCards;
  /// Stops following the store's sessions starting and stopping (live.ts `running`).
  private unlistenRunning: () => void = () => {};
  readonly actors = new Map<string, Actor>();
  /// The reader its actors run in (mb-actor.ts), where it is built: opened with the first.
  private actorsProgram: ActorsProgram | null | undefined;
  /// Latest concurrency limit set on this hub (null: read from config() when actorsProgram opens).
  /// Installed by the agents' side: older stores finish indexing active keys without holding the station thread.
  waitForWorkspaceActivity: (() => Promise<boolean>) | null = null;
  /// An older store's session totals are built in bounded batches after handover.
  waitForSessionCounts: (() => Promise<boolean>) | null = null;
  /// An old thread's requested message suffix is indexed off the station thread before delivery.
  preparePostsAfter: ((messages: readonly { thread: number; n: number }[], signal?: AbortSignal) => Promise<void>) | null = null;
  /// The message files needed to identify an old widget's source.
  prepareWidgetSources: ((threads: readonly number[], signal?: AbortSignal) => Promise<void>) | null = null;
  /// Prepare an old store's merged-message lookup before accepting a platform edit.
  prepareLegacyEdits: ((signal?: AbortSignal) => Promise<void>) | null = null;
  /// The sessions whose old copy destinations are needed before posting a copy.
  prepareCcSessions: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null = null;
  /// The sessions whose old conversation order is needed to name them.
  prepareSessionChatNames: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null = null;
  /// The sessions whose latest conversation must be ready before an asynchronous operation can continue.
  prepareLatestThreads: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null = null;
  /// Cross-round cursor for `packUnfinishedArchived` (`lifecycle.ts`).
  packBackfillCursor: ArchivedWorkspace | null = null;
  /// Where `packLeftSegments` goes on from in the next round (lifecycle.ts).
  leftPackCursor: { key: string; id: string } | null = null;
  /// When this Hub instance started (by its clock), used for the short startup grace before periodic archive upkeep.
  readonly startedAt: number;
  /// The immutable cloud archive of archived conversations (replica/cloud-archive.ts), set by the copies' part; null:
  /// none, as in tests that make no copies.
  cloudArchive: HubCloudArchive | null = null;
  /// Last time periodic archive backfill & idle rebuildable cleanup ran (`lifecycle.ts` `runArchiveUpkeepIfDue`),
  /// loaded lazily from `<data>/upkeep-state.json`.
  lastArchiveUpkeepAt: number | null = null;
  /// Bounded `sessionKey -> lastActiveAt` memo for idle rebuildable cleanup (`lifecycle.ts`), persisted in
  /// `<data>/upkeep-state.json` and cleared on archive/delete.
  readonly idleMeasured = new Map<string, number>();
  /// Single-flight loader promise for `<data>/upkeep-state.json` into this Hub instance.
  upkeepStateLoad: Promise<void> | null = null;
  /// Whether `idleMeasured` has unpersisted mutations since the last write to `<data>/upkeep-state.json`.
  idleMeasuredDirty = false;
  /// Last time a full low-disk reclamation pass completed (`lifecycle.ts` `relieveLowDiskFull`), persisted in
  /// `<data>/upkeep-state.json`.
  lastFullRelieveAt: number | null = null;

  private taskMemoryReader: ((key: string) => CommaMemory | null) | null = null;
  private extraInstructionsReader: ((key: string) => string) | null = null;
  private hostIsolatedReader: ((key: string) => boolean) | null = null;

  /// Installs the persistent Comma task-memory lookup (`comma/module.ts`), surviving socket reconnects.
  setTaskMemory(reader: ((key: string) => CommaMemory | null) | null): void {
    this.taskMemoryReader = reader;
  }

  /// Installs a per-session extra-instructions lookup (e.g. CMFT v2 `system_instructions`).
  setExtraInstructions(reader: ((key: string) => string) | null): void {
    this.extraInstructionsReader = reader;
  }

  /// Installs the lookup of which sessions are host-isolated (CMFT `mcp_only`, actor.ts `SessionDeps.hostIsolated`).
  setHostIsolated(reader: ((key: string) => boolean) | null): void {
    this.hostIsolatedReader = reader;
  }

  /// Signals a live actor that its session configuration or instructions changed (`restart`: reopen process cleanly).
  notifySessionChanged(key: string, restart = true): Promise<void> {
    return this.actors.get(key)?.changed(restart) ?? Promise.resolve();
  }

  /// Unarchives a session through `lifecycle.archiveBy` so in-flight cold-storage packs cancel and files restore.
  unarchiveSession(key: string, by: string = AUTO): void {
    archiveBy(this, key, false, by);
  }

  /// Comma-managed memory for session `key` (`task.invite` `start.memory`), or null when the station owns memory.
  /// Any Comma Task session (`<connect>:TASK:<threadTs>`) defaults to empty read-only overlay mode even when
  /// `start.memory` was omitted or the Comma connector is currently offline.
  commaMemory(key: string): CommaMemory | null {
    const persisted = this.taskMemoryReader?.(key) ?? null;
    if (persisted !== null) return persisted;
    // Comma Task session keys use "<connect>:TASK:<threadTs>" (avoid importing the comma/ part from sessions/).
    const marker = ":TASK:";
    const idx = key.indexOf(marker);
    if (idx <= 0) return null;
    const connect = key.slice(0, idx);
    const threadTs = key.slice(idx + marker.length);
    if (threadTs === "") return null;
    return this.chatOf(connect)?.taskMemory?.(threadTs) ?? { mode: "comma", content: "" };
  }

  /// Drops a session's cached idle-rebuildable measurement (called on archive or delete).
  forgetIdleMeasured(key: string): void {
    if (this.idleMeasured.delete(key)) this.idleMeasuredDirty = true;
  }
  private awaitingWorkspaceActivity = new Set<string>();
  private sandboxNames: SandboxNameBuilder | null = null;
  private sessionDirectories: SessionDirectoryBuilder | null = null;
  private processJobs: ProcessJobsBuilder | null = null;
  /// When each idle process is next looked at for eviction.
  private deadlines = new Map<string, Fiber.Fiber<void>>();
  /// Fibers of the hub's own (archive reviews): interrupted at shutdown.
  readonly fibers = new Set<Fiber.Fiber<void>>();
  /// Why turns are held (SessionDeps.held): held while any reason stands.
  private holdsNow = new Set<Hold>();
  /// Sessions taken up from the previous station: their turns run on, not cut off.
  private adopted = new Set<string>();
  /// Whether `takeUp` found neither a handover file nor a launcher handover (crash / OOM / reboot, not an update).
  private nonUpdateRestart = false;
  /// Whether `handOver` is actively draining actors (propagated to newly created actors so they abort `node.open` too).
  #drainingForHandover = false;
  /// Turn opens aborted specifically because `handOver` started draining; restored as `running` for the next station.
  private readonly abortedHandoverOpens = new Set<string>();
  /// Sessions whose turns were cut off by a non-update restart and still await manual resume or dismissal.
  private readonly interruptedByRestart = new Set<string>();
  private interruptedHook: (() => void) | null = null;
  /// Whether its drivers hold every agent's process of this station's that goes on (`ownsRunner`): from the end of
  /// `takeUp` to a handover or the end.
  private holdsRunners = false;
  /// The runners `takeUp` found that nobody took up, being ended (tests wait for it).
  orphansEnded: Promise<void> = Promise.resolve();
  /// Chats made lately by session key: the key their client gave them, and when (NewChat.clientKey).
  readonly clientKeysMade = new Map<string, [string, number]>();
  /// Conversations a chat was relayed to whose agent has not posted there yet, by thread: the session and the station's
  /// first message there, which that post goes into (relay.ts), with its words and their code. Kept in memory: after a
  /// restart it is a reply.
  readonly openings = new Map<number, { session: string; ts: string; text: string; notice: NoticeCode; claimed?: boolean }>();
  /// Posts chat_post held back because messages the agent had not read came in their thread first (conversations.ts),
  /// by session and then by id, until it sends them with send or the station restarts.
  readonly heldPosts = new Map<string, Map<string, Args>>();
  heldCount = 0;
  /// One incoming message or edit at a time per thread: Slack also sends a mention twice (app_mention and message).
  readonly gates = new Map<string, { tail: Promise<{ error: unknown } | null>; waiting: number }>();
  private readonly incoming = new AbortController();
  /// Work waiting to start an external write must stop when this hub is handed over or shut down.
  get stoppingSignal(): AbortSignal { return this.incoming.signal; }
  /// The station's background jobs (made after the hub, which tells their agents).
  jobs: Jobs | null = null;
  /// Each workspace's presets, in its agent home (presets.ts).
  readonly presets = new Presets((ws) => workspaceAgentHomePath(this.config().agentHome, ws, this.workspaces()[0] ?? null), () => this.now(), {
    station: () => this.station(),
    workspace: (ws) => ws ?? this.workspaces()[0] ?? null,
    stationName: (id) => this.options.stationName?.(id) ?? null,
  });
  /// Each person's drafts of 待派发 and the files of those to run here (board-drafts.ts).
  readonly boardDrafts = new BoardDrafts({
    store: () => this.store,
    dir: () => join(this.config().dataDir, "board-files"),
    uploads: () => join(this.config().dataDir, "uploads"),
    now: () => wall.now(),
  });
  /// The repositories on the machine, offered as a preset's folders (presets.ts).
  readonly repoIndex = new RepoIndex({ roots: () => [homedir()], file: () => join(this.config().dataDir, "repo-index.json"), now: () => this.now(), besides: () => [this.config().dataDir] });
  /// Repositories cloned from git into the repository cache, for presets to name (clones.ts).
  readonly clones = new Clones({ reposDir: () => this.reposDir(), now: () => this.now(), index: this.repoIndex });
  private closedHook: ((key: string) => void) | null = null;
  private peersHook: PeerSender | null = null;
  private outsideHook: ((ws: string | null) => OutsideChat[]) | null = null;
  private slotCoordinator: SlotCoordinator | null = null;
  /// The model servers this station starts for the sessions on them (agents/model-servers.ts); none: none run here.
  private modelServers: ModelServers | null = null;
  /// The model server each session's process was started on (given its address as it opened, or taken up on it), until
  /// that process is gone: who uses a server is these whose process is up or opening (`modelServerUsers`), never counted.
  private servedSessions = new Map<string, string>();
  /// In-flight turn opens/starts reserving a local concurrency slot before `processState()` becomes `"running"`.
  private inFlightClaims = new Map<string, string>();
  /// A recent owner refusal confirms that a full snapshot is still current. A lower count always gets a new try.
  private readonly fullAt = new Map<string, { active: number; cap: number; at: number }>();
  /// Profile of each session whose actor runs now, as last synced (`syncActiveSlots`): counted without a store read.
  private runningProfiles = new Map<string, string>();
  /// Last overage-credit epoch (`${accountKey}\0${epochKey}`) already announced in each session's chat.
  #overageTold = new Map<string, string>();
  /// In-flight `runChanged` notice per session so an overage-credits notice always orders after `已切换账号`.
  #pendingMoveNotice = new Map<string, Promise<void>>();
  onBilledFallback: ((info: BilledFallback) => void) | null = null;
  readonly deps: SessionDeps;

  constructor(options: HubOptions) {
    this.options = options;
    this.onBilledFallback = options.onBilledFallback ?? null;
    this.clock = options.clock ?? liveClock;
    this.startedAt = this.now();
    this.store = options.store;
    this.systemCards = new SystemCards(this.store, (session, text) => this.notify(session, text));
    // (no part here asks plugin installs: an ask the Pion station left in this store still waits, any other card is closed)
    this.systemCards.holds("plugin", (card) => pluginAskWaits(this.store, card.request.id));
    this.internal = options.internal ?? null;
    this.drivers = new Map(options.drivers.map((d) => [d.runtime(), d]));
    this.link = options.link ?? (() => undefined);
    this.linkAt = options.linkAt ?? (() => undefined);
    this.workspaces = options.workspaces ?? (() => []);
    this.station = options.station ?? (() => null);
    this.cold = options.cold ?? NOTHING_COLD;
    this.readUpkeepState = options.readUpkeepState ?? defaultReadUpkeepState;
    this.machineRoots = options.machineRoots ?? machineRoots;
    this.places = options.places ?? new Places();
    this.accounts = new Accounts({
      config: () => this.config(),
      store: this.store,
      running: (except) => [...this.actors.values()].filter((a) => a.key !== except && a.processState() !== "cold").flatMap((a) => this.store.getSession(a.key)?.profile ?? []),
      active: (except) => this.activeProfileEntries(except).map(([, profile]) => profile),
      remoteActive: (id) => this.slotCoordinator?.remoteActive(id) ?? 0,
      remoteCap: (id) => this.slotCoordinator?.remoteCap?.(id),
      clock: this.clock,
      allows: (key, profile) => allowedIn(profile, this.wsOf(key), this.workspaces()[0] ?? null),
      // Moved to another account by the station (its allowance ran out, its login is over, its profile deleted): said in
      // its chat as a change by hand is (lifecycle.ts `configure`).
      moved: (key, was) => this.notifyMoved(key, was),
      billedFallback: (info) => this.noteBilledFallback(info),
    });
    this.live = new LiveHub(
      async (key) => {
        const row = this.store.getSession(key);
        const runtime = row && runtimeNamed(row.runtime);
        if (!row || !runtime || this.store.runtimeSessionSources(key).length === 0) return null;
        const { dataDir, profiles } = this.config();
        // In its places alone, as the live view asks it (read/transcript.ts `anywhere`).
        const { paths, current } = await transcriptSourcesSoon(dataDir, profiles, this.store.runtimeSessionSources(key), sessionPlaces(row), { anywhere: false });
        return paths.length === 0 ? null : { runtime, paths, current };
      },
      this.clock,
      () => this.program(),
    );
    // The sessions at work are followed by the station itself (live.ts `running`): as the store says each starts and
    // stops, and those at work now. Each transcript's length goes where its summary reads it (its usage, the usage
    // part keeps: usage/module.ts), gathered (`noteLength`).
    this.live.lengths = (key, n) => this.noteLength(key, n);
    this.live.identityOf = (key) => this.actors.get(key)?.messageIdentity() ?? null;
    this.unlistenRunning = this.store.subscribe((change) => {
      // Its summary is told now: with its transcript's length as read.
      if (change.type === "session" && this.lengths.has(change.key)) this.writeLengths([change.key]);
      if (change.type === "session") {
        const row = this.store.getSession(change.key);
        this.live.running(change.key, row?.running === true);
        if (this.interruptedByRestart.has(change.key) && (row === null || row.running || row.archivedAt !== null)) {
          this.interruptedByRestart.delete(change.key);
          this.interruptedHook?.();
        }
        // Only invalidate localProjectsCache when session membership/archive/ws actually changes (NOT on running/pending heartbeats).
        const sig = row === null ? "" : `${row.ws ?? ""}\0${row.archivedAt ?? ""}`;
        const prevSig = this.sessionProjectSig.get(change.key);
        if (prevSig !== sig) {
          this.sessionProjectSig.set(change.key, sig);
          this.localProjectsCache.clear();
        }
        this.syncActiveSlots(change.key, row);
      } else if (change.type === "sessionRemoved") {
        this.live.running(change.key, false);
        if (this.interruptedByRestart.delete(change.key)) this.interruptedHook?.();
        this.sessionProjectSig.delete(change.key);
        this.#overageTold.delete(change.key);
        this.#pendingMoveNotice.delete(change.key);
        this.localProjectsCache.clear();
        this.syncActiveSlots(change.key, null);
      } else if (change.type === "thread" && change.entries.length === 0) {
        // Ordinary message appends (`entries.length > 0`) never alter project/tag classification; keep cache hot!
        this.localProjectsCache.clear();
      }
    });
    this.deps = this.sessionDeps();
  }

  /// The sessions at work as the station starts are followed (live.ts `running`): once where their history is read
  /// is set (agents.ts), so none is read on the main thread.
  followRunning() {
    for (const row of this.store.runningSessions()) this.live.running(row.key, true);
  }

  config(): HubConfig {
    return this.options.config();
  }

  /// Now, by its clock.
  /// The email a platform already said of session `key`'s starter (`starterEmail`), never asking it: null where none is
  /// known here yet.
  #knownStarterEmail(key: string): string | null {
    const by = this.store.getSession(key)?.createdBy ?? "";
    return by.startsWith("slack:") ? (this.#emails.get(by) ?? null) : null;
  }

  /// Asks the platform who started session `key` (`slack:<connect>:<user>`) for their email: kept in `#emails`; a
  /// miss kept for STARTER_EMAIL_MISS_TTL_MS; one ask shared by everyone who wants it meanwhile.
  async #askStarterEmail(key: string): Promise<string | null> {
    // (`slack:<connect>:<user>`: a platform's person, each platform's the same)
    const by = this.store.getSession(key)?.createdBy ?? "";
    const on = /^slack:([^:]+):(.+)$/.exec(by);
    if (on === null) return null;
    const known = this.#emails.get(by);
    if (known !== undefined) return known;
    const missed = this.#emailMisses.get(by);
    if (missed !== undefined && this.now() < missed) return null;
    const asking = this.#emailAsks.get(by);
    if (asking !== undefined) return asking;
    let asked: Promise<string | null> | undefined;
    try {
      asked = this.chatOf(on[1]!)?.userEmail?.(on[2]!);
    } catch {
      asked = Promise.resolve(null);
    }
    if (asked === undefined) return null;
    // (a wake waits on it: not on a platform, or a station its connect is on, that does not answer)
    const ask = within(this.clock, STARTER_EMAIL_MS, asked, () => new Error("the platform did not say who started the chat"))
      .catch(() => null)
      .then((email) => {
        if (email !== null) this.#emails.set(by, email);
        else this.#emailMisses.set(by, this.now() + STARTER_EMAIL_MISS_TTL_MS);
        return email;
      })
      .finally(() => this.#emailAsks.delete(by));
    this.#emailAsks.set(by, ask);
    return ask;
  }

  /// The member email associated with session `key` (direct starter email or cached platform identity), or null.
  memberEmailOf(key: string): string | null {
    const by = this.store.getSession(key)?.createdBy ?? "";
    const email = resolveMemberEmail(by, () => this.#knownStarterEmail(key));
    // (not known here: a station that started since, or took the chat over, has not asked; asked now, one ask shared
    // and a miss kept as `starterEmail` keeps it, so the next look finds it)
    if (email === null && by.startsWith("slack:")) void this.#askStarterEmail(key).catch(() => null);
    return email;
  }

  /// Refreshes live runtime sessions owned by `email` (in `workspace` when given) after their Git commit identity changes.
  refreshMemberGitIdentity(email: string, workspace?: string | null): void {
    const normalized = normalizeMemberEmail(email);
    if (normalized === null) return;
    for (const [key, actor] of [...this.actors.entries()]) {
      if (this.memberEmailOf(key) !== normalized) continue;
      if (workspace != null && this.wsOf(key) !== workspace) continue;
      void actor.changed(true).catch(() => {});
    }
  }

  now(): number {
    return this.clock.currentTimeMillisUnsafe();
  }

  /// A Slack-style ts for something said now.
  nextTs(): string {
    return nextTsAt(this.now());
  }

  reposDir(): string {
    return join(this.config().dataDir, "repos");
  }

  // ── holds ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /// Holds turns for `reason`: none starts from now on, and messages stay pending. Those running go on.
  hold(reason: Hold) {
    this.holdsNow.add(reason);
  }

  /// Takes back `reason` to hold turns; once none is left, turns start again and what waited meanwhile goes on.
  release(reason: Hold) {
    if (!this.holdsNow.delete(reason) || this.holdsNow.size > 0) return;
    // (an actor released goes on with what waits for it itself, a recovery it put off or its messages: kicked as well,
    // it would start a turn on them again after one that failed to start, 2026-11-19)
    const released = new Set(this.actors.keys());
    for (const actor of this.actors.values()) void actor.release();
    for (const key of this.store.sessionsWithPending()) {
      if (released.has(key)) continue;
      const row = this.store.getSession(key);
      if (row) void this.actor(row).kick();
    }
  }

  /// Whether turns are held for `reason`.
  holds(reason: Hold): boolean {
    return this.holdsNow.has(reason);
  }

  /// The station left its workspace (turns are held first): every runtime process ends, running or idle, then what the
  /// drivers run themselves (codex's app-servers), so no agent goes on outside the workspace. Turns cut off stay marked
  /// running and messages given to them pending again (mb-actor.ts `suspend`): `recover` resumes them once the station
  /// is back in its workspace.
  async suspendAll() {
    for (const fiber of this.deadlines.values()) this.interrupt(fiber);
    this.deadlines.clear();
    // Taken up from the previous station or not, what was cut off now resumes the usual way.
    this.adopted.clear();
    await Promise.all([...this.actors.values()].map((a) => a.suspend()));
    await Promise.all([...this.drivers.values()].map((d) => d.shutdown(true)));
  }

  /// Whether a session's workspace is one the station is in now (a joined one may have taken it out): held otherwise.
  /// Outside every workspace the "unbound" hold says so instead. A workspace whose chats this station is handing to
  /// another (`quiet`) is one it is not in.
  private inAWorkspace(key: string): boolean {
    const all = this.workspaces();
    const ws = this.store.sessionWs(key) ?? null;
    if (this.quieted.has(ws ?? all[0] ?? "")) return false;
    if (all.length === 0) return true;
    return ws === null || all.includes(ws);
  }

  /// The workspaces whose chats this station hands to another as it is retired from them (replica/retire.ts).
  private readonly quieted = new Set<string>();
  /// Per-session delivered `<workspace-projects>` state (cleaned up on session delete).
  private readonly projectsTold = new Map<string, ProjectsToldState>();
  /// Per-workspace cached online peer project names (60s TTL, invalidated on projects event / list / rename / merge).
  private readonly peerProjectsCache = new Map<string, { at: number; names: string[] }>();
  /// Per-workspace cached local workspace project/tag names + PROJECTS.jsonl stat/names + check timestamp (0-SQL / 0-stat hot path).
  private readonly localProjectsCache = new Map<string, { projectNames: string[]; tagNames: string[]; infoMtime: number; infoSize: number; infoNames: string[]; infoCheckedAt: number }>();
  /// Tracks `(ws, archivedAt)` per session key so ordinary running/pending heartbeats never invalidate `localProjectsCache`.
  private readonly sessionProjectSig = new Map<string, string>();
  /// Per-workspace deduplicated background peer refresh promises (keeps message delivery hot path non-blocking).
  private readonly peerProjectsRefresh = new Map<string, Promise<void>>();
  /// Deduplicates concurrent `project_manage(action="propose")` calls for the same (thread, session, project).
  readonly inFlightProposals = new Map<string, Promise<string>>();
  /// In-process receipt cache keyed by outbox `proposal.id` so a crash/error persisting `posted_ts` never double-posts externally.
  readonly postedProposalsByOutboxId = new Map<string, string>();

  /// This station's home workspace id (unified via `cloud.home()`, falling back to `workspaces()[0]`).
  homeWorkspace(): string | null {
    return this.options.homeWorkspace?.() ?? this.workspaces()[0] ?? null;
  }

  /// Whether workspace project classification is enabled on this station.
  projectsOn(): boolean {
    return this.options.projectsOn?.() ?? true;
  }

  /// Whether this station is a rig-only node in workspace `ws`.
  isRigIn(ws: string | null): boolean {
    return this.options.isRig?.(ws ?? this.homeWorkspace()) ?? false;
  }

  /// Whether session `key` is allowed to run workspace-level project actions here
  /// (must be bound to at least one workspace, in its workspace, not quieted, and not a rig).
  canActInWorkspace(key: string): boolean {
    if (this.workspaces().length === 0) return false;
    if (!this.inAWorkspace(key)) return false;
    const ws = this.wsOf(key);
    return !this.isRigIn(ws);
  }

  /// Peer RPC caller scoped to workspace `ws` without requiring a local session key (for `classifyForPeer` & background cache refresh).
  peersInWorkspace(ws: string | null): PeerSender | null {
    const call = this.peersHook;
    if (!call) return null;
    const effective = ws ?? this.homeWorkspace();
    return (station, request) => call(station, effective !== null ? { workspace: effective, ...request } : request);
  }

  /// Triggers a deduplicated background refresh of peer project names for `wsKey` without blocking the caller.
  triggerPeerProjectsRefresh(wsKey: string, fetcher: () => Promise<string[]>): void {
    if (this.peerProjectsRefresh.has(wsKey)) return;
    const work = fetcher()
      .then((names) => {
        this.peerProjectsCache.set(wsKey, { at: this.store.now(), names });
      })
      .catch(() => {})
      .finally(() => {
        if (this.peerProjectsRefresh.get(wsKey) === work) this.peerProjectsRefresh.delete(wsKey);
      });
    this.peerProjectsRefresh.set(wsKey, work);
    this.options.background?.(work);
  }

  /// Clears a deleted session's `<workspace-projects>` delivery state.
  clearProjectsTold(key: string): void {
    this.projectsTold.delete(key);
  }

  /// Invalidates cached peer & local project names for workspace `ws` (or all workspaces when omitted).
  invalidateProjectsCache(ws?: string | null): void {
    if (ws === undefined) {
      this.peerProjectsCache.clear();
      this.localProjectsCache.clear();
      return;
    }
    const wsKey = ws ?? this.homeWorkspace() ?? "";
    this.peerProjectsCache.delete(wsKey);
    this.localProjectsCache.delete(wsKey);
  }

  getLocalProjectsCache(wsKey: string): { projectNames: string[]; tagNames: string[]; infoMtime: number; infoSize: number; infoNames: string[]; infoCheckedAt: number } | null {
    return this.localProjectsCache.get(wsKey) ?? null;
  }

  setLocalProjectsCache(wsKey: string, val: { projectNames: string[]; tagNames: string[]; infoMtime: number; infoSize: number; infoNames: string[]; infoCheckedAt: number }): void {
    this.localProjectsCache.set(wsKey, val);
  }

  /// Notifies connected clients and invalidates peer projects cache after a `PROJECTS.jsonl` mutation.
  notifyProjectsChanged(ws: string | null): void {
    this.invalidateProjectsCache(ws);
    this.options.onProjectsChanged?.(ws);
  }

  /// Notifies a user's clients that their `preset_projects` row changed locally (e.g. after project rename/merge).
  notifyPresetProjectsChanged(ws: string, sub: string): void {
    this.options.onPresetProjectsChanged?.(ws, sub);
  }

  getPeerProjectsCache(wsKey: string, now: number, ttlMs: number): string[] | null {
    const hit = this.peerProjectsCache.get(wsKey);
    if (!hit || now - hit.at >= ttlMs) return null;
    return hit.names;
  }

  setPeerProjectsCache(wsKey: string, now: number, names: string[]): void {
    this.peerProjectsCache.set(wsKey, { at: now, names });
  }

  /// Whether session `key` is one of `ws`'s chats here: its workspace, a home one's saying none (as `inAWorkspace`
  /// reads it), or one put out of sight as the station was retired from `ws` (`retiredWs`).
  ofWorkspace(key: string, ws: string): boolean {
    const was = this.store.sessionWs(key);
    if (was === undefined) return false;
    return (was ?? this.workspaces()[0] ?? null) === ws || was === retiredWs(ws);
  }

  /// This station's chats of `ws` go to another (replica/retire.ts): from now on none of them takes a turn, those
  /// running end as the station's leaving a workspace ends them (their deadlines with them), and what their platforms
  /// say is not taken here (`acceptInTurn` refuses it, unrecorded; connects/workspace.ts keeps it for that station).
  async quiet(ws: string) {
    this.quieted.add(ws);
    const keys = new Set([...this.deadlines.keys(), ...this.actors.keys()].filter((key) => this.ofWorkspace(key, ws)));
    for (const [key, fiber] of this.deadlines) if (keys.has(key)) (this.interrupt(fiber), this.deadlines.delete(key));
    await Promise.all([...this.actors.values()].filter((a) => keys.has(a.key)).map((a) => a.suspend("its workspace's chats go to another station")));
  }

  /// `quiet` taken back (the retirement cancelled): what it cut off resumes and what waited goes on, as `backIn` does.
  unquiet(ws: string) {
    if (!this.quieted.delete(ws)) return;
    // (the home one's chats say no workspace, which the index of a workspace's activity does not name)
    if (ws !== (this.workspaces()[0] ?? null)) return this.backIn(ws);
    const keys = new Set([...this.store.runningSessions().map((row) => row.key), ...this.store.sessionsWithPending()]);
    const rows = [...keys].filter((key) => this.ofWorkspace(key, ws)).map((key) => this.store.getSession(key)).filter((row): row is SessionRow =>
      row !== null && (row.running || this.store.hasPending(row.key))).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    for (const row of rows) {
      if (!this.online(row)) continue;
      if (row.running) void this.actor(row).recover();
      else void this.actor(row).kick();
    }
  }

  /// Whether this station is handing `ws`'s chats to another.
  quietIn(ws: string): boolean {
    return this.quieted.has(ws);
  }

  /// Whether session `key` is one of the chats this station hands, or handed, to another: of a workspace quiet here, put
  /// out of sight (`retiredWs`, `handedWs`, one coming here and not shown yet, `comingWs`), or held one at a time
  /// (`holdChat`).
  handedOver(key: string): boolean {
    const ws = this.store.sessionWs(key);
    if (ws === undefined) return false;
    if (this.heldChats.has(key)) return true;
    if (transferredWorkspace(ws)) return true;
    return this.quieted.has(ws ?? this.workspaces()[0] ?? "");
  }

  /// The chats held one at a time (replica/handover.ts: one being handed to another station; move/: one stopped as what
  /// it needs moved away), each with why: no turn starts, its process is ended as the station's leaving a workspace
  /// ends it (its turn cut off stays marked running, its messages pending), what is said to it is kept in its threads'
  /// logs, delivered where it ends up.
  private readonly heldChats = new Map<string, string>();

  /// What a chat stopped by a move says once, as a person next speaks in it (`stoppedNotice`): its words, made as it
  /// is said, and whether they were said in this stop. Nothing is said by the stop itself: a login moved away never posts
  /// into every chat that used it.
  private readonly stopNotices = new Map<string, { words: () => NoticeCode; told: boolean }>();

  /// What chat `key` stopped by a move says, once in its stop (`stopNotices`): its words and their code; null: nothing.
  private stoppedNotice(key: string): Coded | null {
    const n = this.stopNotices.get(key);
    if (n === undefined || n.told || !this.heldChats.has(key)) return null;
    n.told = true;
    return coded(n.words());
  }

  /// Holds session `key` (`why`: for the status), at once: none of its turns starts from now on. `notice`: what it
  /// answers, once in this hold, as a person speaks in it (a chat stopped by a move: what it waits for and where).
  async holdChat(key: string, why: string, notice?: () => NoticeCode): Promise<void> {
    this.heldChats.set(key, why);
    // (a stop anew, or what it waits for now: said once in it)
    if (notice !== undefined) this.stopNotices.set(key, { words: notice, told: false });
    const fiber = this.deadlines.get(key);
    if (fiber) (this.interrupt(fiber), this.deadlines.delete(key));
    // (held for what it is: moving to another station, or stopped as what it needs moved away)
    await this.actors.get(key)?.suspend(`the chat is held: ${why}`);
  }

  /// `holdChat` taken back: what it cut off resumes and what waited goes on, as `unquiet` does. False: it was not held.
  releaseChat(key: string): boolean {
    this.stopNotices.delete(key);
    if (!this.heldChats.delete(key)) return false;
    this.wakeChat(key);
    return true;
  }

  /// A chat that may take turns now (let go, shown here): what was cut off resumes, what waited goes on.
  wakeChat(key: string): void {
    const row = this.store.getSession(key);
    if (row === null || this.heldChats.has(key) || this.holdsNow.size > 0 || !this.online(row) || !this.inAWorkspace(key)) return;
    if (row.running) void this.actor(row).recover();
    else if (this.store.hasPending(key)) void this.actor(row).kick();
  }

  /// Whether session `key` is in a turn now.
  busy(key: string): boolean {
    return this.actors.get(key)?.processState() === "running";
  }

  /// Wait until the store reports the turn ended, or the caller stops waiting. Never stop the turn itself.
  turnEnded(key: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.busy(key)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        off();
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const off = this.store.subscribe((change) => {
        if (change.type === "session" && change.key === key && !this.busy(key)) done();
      });
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /// Why session `key` is held one at a time (null: it is not).
  chatHeld(key: string): string | null {
    return this.heldChats.get(key) ?? null;
  }

  /// What a connect's platform said in a thread, as far as it came, taken (`accept`'s turn of that thread waited for):
  /// a chat handed over sends the rest of its log after it.
  async drained(connectId: string, channel: string, threadTs: string): Promise<void> {
    await this.inThread(`${this.surface(connectId)}\0${channel}\0${threadTs}`, async () => {});
  }

  /// The station a chat of `connect`'s thread was handed to (store `handedTo`): what it says there goes there.
  movedTo(connect: string, channel: string, threadTs: string): string | null {
    const thread = this.store.threadAt(this.surface(connect), channel, threadTs);
    if (thread === null) return null;
    for (const m of this.store.threadSessions(thread.id)) {
      // (one being handed back here takes what comes here: it is to go on here)
      if (m.connect !== connect || this.store.sessionWs(m.session)?.startsWith(comingWs("")) === true) continue;
      const to = this.store.handedTo(m.session);
      if (to !== null) return to.station;
    }
    return null;
  }

  /// The station left one of its workspaces but is still in others: that workspace's
  /// sessions end their processes as `suspendAll` ends everyone's; `backIn` resumes them once it is back.
  async leftWorkspace(ws: string) {
    // Only actors and their eviction deadlines have anything to suspend. Historical sessions have neither.
    const candidates = new Set([...this.deadlines.keys(), ...this.actors.keys()]);
    const keys = new Set([...candidates].filter((key) => this.store.sessionWs(key) === ws));
    for (const [key, fiber] of this.deadlines) if (keys.has(key)) (this.interrupt(fiber), this.deadlines.delete(key));
    await Promise.all([...this.actors.values()].filter((a) => keys.has(a.key)).map((a) => a.suspend("the station left its workspace")));
  }

  /// The station is in a workspace again: its sessions' cut-off turns resume, and what waited goes on.
  backIn(ws: string) {
    let rows = this.store.returningSessionsIn(ws);
    if (rows === null && this.waitForWorkspaceActivity !== null) {
      if (!this.awaitingWorkspaceActivity.has(ws)) {
        this.awaitingWorkspaceActivity.add(ws);
        void this.waitForWorkspaceActivity().then((ready) => {
          this.awaitingWorkspaceActivity.delete(ws);
          if (ready && this.workspaces().includes(ws)) this.backIn(ws);
        }).catch((error) => {
          this.awaitingWorkspaceActivity.delete(ws);
          log.warn("hub", "could not find a rejoined workspace's active sessions", { error: (error as Error).message });
        });
      }
      return;
    }
    // A standalone hub without the agents' worker can still open an older store.
    if (rows === null) {
      const keys = new Set([...this.store.runningSessions().map((row) => row.key), ...this.store.sessionsWithPending()]);
      rows = [...keys].map((key) => this.store.getSession(key)).filter((row): row is SessionRow =>
        row !== null && row.ws === ws && (row.running || this.store.hasPending(row.key))).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    }
    for (const row of rows) {
      if (!this.online(row)) continue;
      if (row.running) void this.actor(row).recover();
      else void this.actor(row).kick();
    }
  }

  /// How many turns are running.
  running(): number {
    let n = 0;
    for (const a of this.actors.values()) if (a.processState() === "running") n++;
    return n;
  }

  /// How many turns are running on `runtime` (one is not removed from the machine under them: updates.ts `uninstall`).
  runningOn(runtime: RuntimeKind): number {
    let n = 0;
    for (const a of this.actors.values()) if (a.runtime === runtime && a.processState() === "running") n++;
    return n;
  }

  anyRunning(): boolean {
    for (const a of this.actors.values()) if (a.processState() === "running") return true;
    return false;
  }

  // ── handover ───────────────────────────────────────────────────────────────────────────────────────────────────

  /// Hands the sessions to the next station: turns held, in-flight runtime opens aborted, every queue run out, optional
  /// `beforeFreeze` (closing the `/mcp` door after actors drain), each actor's snapshot written to
  /// `<data>/run/handover.json`, and the drivers let go of their processes (the runners keep them). Once started,
  /// handover drain stays held; if settling, `beforeFreeze`, or freezing fails, the caller tears down with
  /// `abandonHandover()`.
  async handOver(limitMs = 30_000, beforeFreeze?: () => Promise<void>): Promise<Handover> {
    this.hold("drain");
    // (what its drivers let go is the next station's)
    this.holdsRunners = false;
    this.#drainingForHandover = true;
    this.abortedHandoverOpens.clear();
    for (const actor of this.actors.values()) {
      actor.beginHandover(() => this.abortedHandoverOpens.add(actor.key));
    }
    let settledSpentMs = 0;
    const settleWithinBudget = async () => {
      const remaining = Math.max(1, limitMs - settledSpentMs);
      const start = this.now();
      try {
        await this.settled(remaining);
      } finally {
        settledSpentMs += Math.max(0, this.now() - start);
      }
    };
    await settleWithinBudget();
    if (beforeFreeze) {
      await beforeFreeze();
      await settleWithinBudget();
    }
    // What the reader reads of the processes (agents/mb-agents.ts) held from here: what it said before is
    // taken in too, and the snapshots say where each stands then.
    const frozen = [...this.drivers.values()].filter((d) => d.freeze !== undefined);
    if (frozen.length > 0) {
      await Promise.all(frozen.map((d) => d.freeze!()));
      await settleWithinBudget();
    }
    // Settled: leave incoming events waiting for old preparation unacknowledged for the next station.
    this.incoming.abort();
    // Snapshotted at once, before anything else is taken in.
    const taking: (Snapshot | Promise<Snapshot>)[] = [];
    for (const actor of this.actors.values()) {
      if (actor.processState() !== "cold" || actor.holdsState()) taking.push(actor.snapshot());
      else actor.close();
    }
    // Taking a snapshot closes its actor, so from here the handover cannot be undone by thawing: a snapshot, the kept
    // sends or the file that fails lets go of the runners (they run on) and fails, and the next station takes the
    // sessions up cold.
    let sessions: Snapshot[];
    let keptSends: KeptSend[];
    let handed: Handover;
    let text: string;
    try {
      sessions = (await Promise.all(taking)).map((s) =>
        s.notices.length > 0 ? { ...s, notices: s.notices.map(redactPasswordNoticeForHandover) } : s,
      );
      const snapped = new Map(sessions.map((s) => [s.key, s]));
      for (const key of this.abortedHandoverOpens) {
        const row = this.store.getSession(key);
        if (!row || row.archivedAt !== null || row.running || this.store.hasPending(key)) continue;
        const snap = snapped.get(key);
        if (snap && (snap.agent !== null || snap.turn !== null || snap.notices.length > 0 || snap.deferredEnd != null || snap.waitingMs !== null || snap.refillMs !== null || snap.toolsRetryMs !== null)) continue;
        this.store.setRunning(key, true);
      }
      this.abortedHandoverOpens.clear();
      keptSends = this.exportKeptSendsForHandover();
      handed = keptSends.length > 0 ? { sessions, keptSends } : { sessions };
      text = JSON.stringify(handed);
    } catch (error) {
      await this.actorsProgram?.close();
      for (const driver of this.drivers.values()) driver.detach();
      this.stopTimers();
      throw error;
    }
    const bytes = Buffer.byteLength(text);
    // Node reads any size back; a Pion station sets a file over HANDOVER_MAX_BYTES aside (`.oversized`) and takes
    // every live runner up cold in the same start, so it is still written.
    if (bytes > HANDOVER_MAX_BYTES) log.warn("hub", "the handover file is over what a Pion station reads; it takes the sessions up cold", { bytes, most: HANDOVER_MAX_BYTES });
    await this.actorsProgram?.close();
    for (const driver of this.drivers.values()) driver.detach();
    // The next station attaches to their runners once this file is there: every ack is in by then.
    await allLeft();
    this.stopTimers();
    const file = handoverFile(this.config().dataDir);
    await mkdir(join(file, ".."), { recursive: true });
    // The kept sends first, on their own: the successor answers a retried keyed write whatever becomes of the snapshot.
    const keptFile = keptSendsFile(this.config().dataDir);
    if (keptSends.length > 0) await writeFileAtomic(keptFile, JSON.stringify({ keptSends }));
    else if (!this.#keptSendsUnread) await rm(keptFile, { force: true });
    log.info("hub", "writing the handover file", { bytes });
    await writeFileAtomic(file, text);
    log.info("hub", "handed over", { sessions: sessions.length, keptSends: keptSends.length });
    return handed;
  }

  /// Fallback teardown when `handOver()` fails during a station stop or handover: detaches all drivers without killing
  /// live agent runners so the successor station can take them up cold, flushes kept sends best-effort, and exits
  /// promptly inside the launcher's exit timeout.
  async abandonHandover(leftLimitMs = 2_000): Promise<void> {
    this.holdsRunners = false;
    this.#drainingForHandover = false;
    this.incoming.abort();
    this.stopTimers();
    this.unlistenRunning();
    for (const actor of this.actors.values()) actor.close();
    try {
      const keptSends = this.exportKeptSendsForHandover();
      if (keptSends.length > 0) {
        const keptFile = keptSendsFile(this.config().dataDir);
        await mkdir(join(keptFile, ".."), { recursive: true });
        await writeFileAtomic(keptFile, JSON.stringify({ keptSends }));
      }
    } catch (error) {
      log.warn("hub", "kept sends not written while abandoning handover", { error: (error as Error).message });
    }
    await this.actorsProgram?.close().catch(() => {});
    // Restore after actorsProgram closes so a late set_running(false) from an aborted open cannot overwrite it.
    for (const key of this.abortedHandoverOpens) {
      const row = this.store.getSession(key);
      if (!row || row.archivedAt !== null || row.running || this.store.hasPending(key)) continue;
      this.store.setRunning(key, true);
    }
    this.abortedHandoverOpens.clear();
    for (const driver of this.drivers.values()) driver.detach();
    await within(this.clock, leftLimitMs, allLeft(), () => new Error("runner detach timed out")).catch(() => {});
    await this.live.close().catch(() => {});
    await this.sandboxNames?.close().catch(() => {});
    await this.sessionDirectories?.close().catch(() => {});
    await this.processJobs?.close().catch(() => {});
  }

  /// Resolves once no actor has a task queued or running: each queue is run out, and again while new tasks came
  /// meanwhile (a runtime's events). Fails after `limitMs`.
  private async settled(limitMs: number) {
    if ([...this.actors.values()].every((a) => a.settled())) return;
    const runOut = async () => {
      for (;;) {
        await Promise.all([...this.actors.values()].map((a) => a.flushed()));
        if ([...this.actors.values()].every((a) => a.settled())) return;
      }
    };
    await within(this.clock, limitMs, runOut(), () => new Error(`sessions did not settle within ${Math.round(limitMs / 1000)} s`));
  }

  /// Gives handed-over kept sends to the admin API (or keeps them for it until it attaches).
  private keepSendsNow(sends: KeptSend[]) {
    if (sends.length === 0) return;
    const restore = this.#restoreKeptSends ?? this.options.keepSends;
    if (restore) restore(sends);
    else this.#pendingKeptSends.push(...sends);
  }

  /// Kept sends to hand over: admin's own, plus any still-valid file sends held back while the store's `kept_sends`
  /// table has not been read yet (so a handover or abandon before recovery never drops file-only keys).
  private exportKeptSendsForHandover(): KeptSend[] {
    const fromAdmin = (this.#exportKeptSends ?? this.options.keptSends)?.() ?? [];
    if (!this.#keptSendsUnread || this.#keptFileSends.length === 0) return fromAdmin;
    const now = this.clock.currentTimeMillisUnsafe();
    const seen = new Set(fromAdmin.map((s) => `${s.viewer}\0${s.workspace ?? ""}\0${s.thread}\0${s.key}`));
    const merged = [...fromAdmin];
    for (const s of this.#keptFileSends) {
      if (now - s.at >= KEPT_SEND_MS) continue;
      const k = `${s.viewer}\0${s.workspace ?? ""}\0${s.thread}\0${s.key}`;
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(s);
    }
    return merged;
  }

  /// Takes up what the station before kept of its keyed messages: first those a Pion station kept in the store with them
  /// within their time (`kept_sends`: there after a crash too, no file written), then <data>/run/kept-sends.json, the
  /// kept sends a station handing over wrote apart from its snapshot, for the keys the store keeps none of (the store's
  /// are the newer: host_mesh member_once_store.pion `recover`). Given back at once, then the file removed when the
  /// store read succeeded (if the store did not read, the file is left on disk and its valid entries stay preserved
  /// across restart, handOver and abandonHandover; recovery never fires an unawaited unlink that could race a later
  /// handover's file).
  private async takeUpKeptSends(): Promise<void> {
    const keptFile = keptSendsFile(this.config().dataDir);
    const text = await readFile(keptFile, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : error));
    if (text !== null) {
      try {
        if (text instanceof Error) throw text;
        const sends = (JSON.parse(text) as { keptSends?: unknown }).keptSends;
        if (Array.isArray(sends)) this.#keptFileSends = validKeptSends(sends, "file");
      } catch (error) {
        log.warn("hub", "the kept sends file does not read", { error: (error as Error).message });
      }
    }
    this.#keptSendsUnread = true;
    const readOk = this.keptSendsRead();
    if (!readOk) log.warn("hub", "the kept sends in the store do not read: keyed messages wait for them", { error: this.#keptSendsError });
    if (readOk && text !== null) await rm(keptFile, { force: true }).catch(() => {});
  }

  /// Whether what the station before kept of its keyed messages is taken up: the store's first, then its file's for the
  /// keys the store keeps none of. A store that does not read is read again as each keyed message asks (api/admin.ts
  /// \`handle\`, \`claimSay\`), which waits as for a station starting till it does: never taken for a store with none,
  /// so none is written twice; nothing else waits on it.
  keptSendsRead(): boolean {
    if (!this.#keptSendsUnread) return true;
    const now = this.clock.currentTimeMillisUnsafe();
    let stored: KeptSend[];
    try {
      stored = this.store.keptSendsWithin(now);
    } catch (error) {
      this.#keptSendsError = (error as Error).message;
      return false;
    }
    this.#keptSendsUnread = false;
    this.keepSendsNow(stored);
    const file = this.#keptFileSends.filter((s) => now - s.at < KEPT_SEND_MS);
    this.#keptFileSends = [];
    this.keepSendsNow(file);
    return true;
  }
  #keptSendsUnread = false;
  #keptSendsError = "";
  #keptFileSends: KeptSend[] = [];

  /// Takes up what the previous station left: the snapshots of its handover, then the runners it left without one (it
  /// crashed). Sessions taken up with their runtime run on; a turn marked running whose runtime is gone is `recover`'s.
  async takeUp() {
    const file = handoverFile(this.config().dataDir);
    const runDir = dirname(file);
    let handed: Handover = { sessions: [] };
    // The kept sends' own file first, given back at once, whatever becomes of the snapshot (a retried keyed write
    // may come in while the rest is taken up); an older station's in the snapshot are merged in below.
    await this.takeUpKeptSends();

    const discovered = await discoverHandoverCandidates(runDir);
    let claimedPath: string | null = null;
    let preserveClaimedOnDisk = false;
    let corruptClaimed = false;
    let hasSnapshot = false;
    const supersededDeadClaims = discovered?.supersededDeadClaims ?? [];
    const handedOverByLauncher = this.options.handedOver?.() === true;
    this.nonUpdateRestart = discovered === null && !handedOverByLauncher;
    if (discovered === null && handedOverByLauncher) {
      log.info("hub", "no handover file on launcher handover; resuming cut-off turns");
    }

    if (discovered !== null) {
      const srcPath = join(runDir, discovered.winner);
      const claimName = `handover.claimed-${process.pid}.json`;
      const targetClaim = join(runDir, claimName);
      let claimReady = false;
      if (srcPath === targetClaim) {
        claimReady = true;
      } else {
        try {
          await rename(srcPath, targetClaim);
          claimReady = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") {
            this.nonUpdateRestart = !handedOverByLauncher;
          } else {
            // Preserve the original file on non-ENOENT I/O errors so a transient error never drops the snapshot.
            log.warn("hub", "could not claim the handover file; preserving original", { file: discovered.winner, error: (error as Error).message });
          }
        }
      }
      if (claimReady) {
        claimedPath = targetClaim;
        const text = await readFile(claimedPath, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : error));
        if (text === null) {
          claimedPath = null;
          this.nonUpdateRestart = !handedOverByLauncher;
        } else if (text instanceof Error) {
          // Non-ENOENT I/O error: preserve the claimed file on disk.
          preserveClaimedOnDisk = true;
          log.warn("hub", "the handover file does not read; preserving snapshot", { error: text.message });
        } else {
          try {
            const bytes = Buffer.byteLength(text);
            log.info("hub", "reading the handover file", { bytes, source: discovered.winner });
            if (bytes > HANDOVER_MAX_BYTES) log.warn("hub", "the handover file is over what a Pion station writes", { bytes, most: HANDOVER_MAX_BYTES });
            handed = JSON.parse(text);
            hasSnapshot = true;
            if (Array.isArray(handed.keptSends)) {
              const now = this.clock.currentTimeMillisUnsafe();
              const live = validKeptSends(handed.keptSends, "snapshot").filter((s) => now - s.at < KEPT_SEND_MS);
              if (this.#keptSendsUnread) this.#keptFileSends.push(...live);
              else this.keepSendsNow(live);
            }
          } catch (error) {
            corruptClaimed = true;
            log.warn("hub", "the handover file is corrupt; quarantining after cold resume", { error: (error as Error).message });
          }
        }
      }
    }
    // Found before anything is taken up or started: what nobody takes up of these is ended, nothing started meanwhile.
    const before = (this.options.runners ? this.options.runners().map((id) => ({ id }) as RunnerInfo) : await liveRunners(this.config().dataDir, { strict: true })).filter((r) => !isTerminalRunner(r.id));
    this.options.taking?.();
    await this.adopt(handed, new Set(before.map((r) => r.id)));
    // Only remove/quarantine the claimed snapshot and superseded dead claims AFTER adopt() succeeds.
    if (claimedPath !== null && !preserveClaimedOnDisk) {
      if (corruptClaimed) {
        await rename(claimedPath, join(runDir, "handover.json.corrupt")).catch(() => {});
      } else {
        await rm(claimedPath, { force: true }).catch(() => {});
      }
    }
    for (const stale of supersededDeadClaims) {
      await rm(join(runDir, stale), { force: true }).catch(() => {});
    }
    // A crash left runners without a snapshot: what they keep is taken up as it stands.
    const runners = new Set(before.map((r) => r.id));
    const taken = new Set(handed.sessions.map((s) => s.key));
    // A shared Codex host can only have a session to recover when that session was marked running. Without a
    // session-owned runner there is no reason to load the station's idle and archived sessions.
    const ownRunners = [...runners].some((id) => !id.startsWith("codex-"));
    const parts = [...runners].flatMap((id) => {
      const kind = RUNTIME_KINDS.find((k) => k !== "codex" && id.startsWith(`${k}-`));
      return kind === undefined ? [] : [id.slice(kind.length + 1)];
    });
    const found = ownRunners ? this.sandboxNameLookup().takeUp(parts) : null;
    const candidates = !ownRunners ? this.store.runningSessions() : found === "fallback" ? this.store.listSessions() : found!;
    for (const row of candidates) {
      if (taken.has(row.key)) continue;
      const runtime = runtimeNamed(row.runtime);
      // Claude's and dsh's runner is the session's own (an idle one is taken up too); codex sessions share their
      // profile's host, which its driver finds, for a turn that was running. When a valid handover snapshot was read,
      // a running Codex session omitted from `handed.sessions` (e.g. mid-switch) is left for `recover()` on its new config.
      if (!runtime || (runtime !== "codex" ? !runners.has(runnerId(runtime, row.key)) : !row.running || hasSnapshot)) continue;
      // Its latest turn alone: every one it had read for it, the main thread took 254 ms for many on a station (2026-11-03).
      const turn = row.running ? (this.store.latestTurn(row.key) ?? undefined) : undefined;
      const snap: Snapshot = {
        key: row.key,
        runtime,
        agent: null,
        turn: turn && turn.summary.endedAt === null ? { id: turn.id, authRetried: turn.summary.kind === "auth_retry", codexRetried: turn.summary.kind === "codex_retry", by: { profile: null, person: null, thread: null }, declared: turn.summary.declared, wait: turn.summary.waitSeconds } : null,
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: false,
        // Idle since its session was last active (its turn's end set it), not from now: one found idle for hours is not
        // kept warmMs more. (A turn it has running sets its idle time again as it ends.)
        idleMs: Math.max(0, this.now() - row.lastActiveAt),
      };
      await this.adoptOne(row, snap, true);
    }
    this.holdsRunners = true;
    this.orphansEnded = this.endOrphans(before);
  }

  /// What a station left running that nobody took up (a session deleted or moved to another station since, one whose
  /// taking up failed, an app-server none of whose sessions had a turn): ended, off the way of what goes on. A runner
  /// left so went on for good, nothing ever asking for it again (a `claude -p` of 109 MB idle 35 hours, 2026-11-15).
  private async endOrphans(found: RunnerInfo[]) {
    const ending = found.filter((info) => !this.ownsRunner(info.id)).map(async (info) => {
      log.info("hub", "a runtime process nobody took up, ended", { runner: info.id });
      try {
        await this.endRunnerOf(info);
      } catch (error) {
        log.warn("hub", "a runtime process nobody took up was not ended", { runner: info.id, error: (error as Error).message });
      }
    });
    await Promise.all(ending);
  }

  private endRunnerOf(info: RunnerInfo): Promise<unknown> {
    return this.options.endRunner ? this.options.endRunner(info) : endRunner(this.config().dataDir, info.id, "a runtime process nobody took up", info);
  }

  /// Whether one of its drivers holds runner `id` (or may: a driver that does not say holds every one of its runtime's).
  ownsRunner(id: string): boolean {
    for (const driver of this.drivers.values()) {
      const owned = driver.ownedRunners?.();
      if (owned === undefined ? id.startsWith(`${driver.runtime()}-`) : owned.has(id)) return true;
    }
    return false;
  }

  /// A runner of an agent's alive past what takes it up that none of its drivers holds, while they hold all that goes on
  /// (Upkeep's sweep, agents/runner.ts `sweepRunners`): ended. One started RUNNER_LEFT_MS ago or less is left, its driver
  /// may not hold it yet. Whether it was.
  async endOrphan(info: RunnerInfo, now: number): Promise<boolean> {
    if (!this.holdsRunners || isTerminalRunner(info.id) || now - info.startedAt < RUNNER_LEFT_MS || this.ownsRunner(info.id)) return false;
    log.info("hub", "a runtime process nobody holds, ended", { runner: info.id });
    await this.endRunnerOf(info);
    return true;
  }

  /// Takes up a handover's snapshots (sessions handed over by the previous station).
  async adopt(handed: Handover, runners: ReadonlySet<string> = new Set()) {
    for (const snap of handed.sessions) {
      const row = this.store.getSession(snap.key);
      if (!row) {
        log.warn("hub", "session handed over is gone", { session: snap.key });
        continue;
      }
      const latestTurn = snap.turn || (snap.agent !== null && row.running) ? this.store.latestTurn(row.key) : null;
      const snapTurnOpen = latestTurn !== null && snap.turn !== null && latestTurn.id === snap.turn.id && latestTurn.summary.endedAt === null;
      const staleIdleWarmSnap = snap.agent !== null && snap.turn === null && row.running && latestTurn !== null && latestTurn.summary.endedAt === null;
      if ((snap.turn !== null && !snapTurnOpen) || staleIdleWarmSnap) {
        // Stale handover snapshot (snap.turn already ended in DB, e.g. replaying an older claim after a newer turn
        // or runtime switch): discard the untrusted snapshot (including old runtime/driver/actor fields) and adopt
        // via the existing snapshotless recovery path using the DB's current runtime and open turn, preserving only
        // session-level pending notices.
        const currentRuntime = runtimeNamed(row.runtime);
        if (!currentRuntime) continue;
        const liveTurn = row.running ? latestTurn : null;
        const hasLiveTurn = liveTurn !== null && liveTurn.summary.endedAt === null;
        const hasRunner =
          currentRuntime !== "codex"
            ? runners.has(runnerId(currentRuntime, row.key))
            : row.running && hasLiveTurn && row.runtimeSessionId !== null;
        if (!hasRunner && snap.notices.length === 0) continue;
        const freshSnap: Snapshot = {
          key: row.key,
          runtime: currentRuntime,
          agent: null,
          turn:
            hasRunner && hasLiveTurn
              ? {
                  id: liveTurn.id,
                  authRetried: liveTurn.summary.kind === "auth_retry",
                  codexRetried: liveTurn.summary.kind === "codex_retry",
                  by: { profile: null, person: null, thread: null },
                  declared: liveTurn.summary.declared,
                  wait: liveTurn.summary.waitSeconds,
                }
              : null,
          workingFor: [],
          notices: snap.notices,
          waitingMs: null,
          waitingSeconds: 0,
          nudges: 0,
          stopRequested: false,
          idleMs: Math.max(0, this.now() - row.lastActiveAt),
        };
        await this.adoptOne(row, freshSnap, hasRunner);
        continue;
      }
      // One handed over with no agent whose runner is left running (the Pion station host keeps no driver state to hand
      // on) is taken up as one found after a crash, its runner's output read again: never ended as nobody's.
      const left = snap.agent === null && (snap.runtime !== "codex" ? runners.has(runnerId(snap.runtime, row.key)) : row.running && snap.turn !== null);
      await this.adoptOne(row, snap, snap.agent !== null || left);
    }
  }

  private async adoptOne(row: SessionRow, snap: Snapshot, withProcess: boolean) {
    this.options.taking?.();
    let actor: Actor;
    try {
      actor = this.actor(row);
    } catch (error) {
      log.warn("hub", "session handed over could not be taken up; it resumes the usual way", { session: row.key, error: (error as Error).message });
      return;
    }
    const turnOpen = () => {
      if (!snap.turn) return false;
      const latest = this.store.latestTurn(row.key);
      return latest !== null && latest.id === snap.turn.id && latest.summary.endedAt === null;
    };
    const stopTargetOpen = snap.stopRequested && turnOpen();
    const codexRunner = snap.runtime === "codex" && snap.agent === null && typeof snap.codexRunner === "string" && snap.codexRunner ? snap.codexRunner : undefined;
    const hasAgent = snap.agent != null || codexRunner !== undefined;
    const switchOpen = hasAgent && !snap.stopRequested &&
      snap.switchAfter !== undefined && snap.turn?.id === snap.switchAfter && turnOpen();
    const codexInterruptPending = snap.runtime === "codex" && hasAgent && (switchOpen || stopTargetOpen) && snap.codexInterruptPending === true;
    if (!switchOpen && snap.switchAfter !== undefined) snap = { ...snap, switchAfter: undefined };

    // Its process runs on the profile it was started on (the one its runtime session last ran on), which the session may
    // have been moved off since: taken up there, not moved, it moves before its next turn (actor.ts `ensureAgent`).
    const ranOn = (row.runtimeSessionId ? this.store.ranOn(row.key, row.runtimeSessionId) : null) ?? row.profile;
    let queuedTurnEnd = false;
    let queuedClosed = false;
    let agent: AgentSession | null = null;
    if (withProcess) {
      const generation = actor.nextGeneration();
      const router = actor.beginAdopt(generation);
      try {
        const driver = this.sessionDriver(snap.runtime);
        // (taken up as the station starts, one after another: what is known here alone, never a platform asked)
        const person = await personOf(row, { starterEmail: async (key) => this.#knownStarterEmail(key) });
        const memory = await this.deps.linkSkills(row, person);
        const on = this.accounts.profile(ranOn) ?? this.accounts.runOn(row.key);
        if (snap.runtime === "acp" && (on.id !== row.profile || on.enabled === false || !allowedIn(on, row.ws, this.workspaces()[0] ?? null))) {
          throw new Error("The ACP profile is unavailable to this session");
        }
        // (one on a model server of this station's: its server was taken up before it, agents.ts, and is its still)
        const server = servedBy(on);
        if (server !== undefined) this.servedSessions.set(row.key, server);
        const options = await openOptions(row, this.servedNow(on), this.deps, memory, person);
        // (a Codex thread by its id, for the driver taking it up with no snapshot: a station that crashed left none, and
        // only the store knows which thread of the app-server's it is. Not for the others: their own output says whether
        // their session was open, and an id given here would take one stuck before it opened as open, own-process.ts)
        const resume = (snap.runtime === "mar" || (snap.agent === null && (snap.runtime === "codex" || snap.runtime === "acp"))) && row.runtimeSessionId ? { resume: row.runtimeSessionId } : {};
        const rawListener = actor.listener(generation);
        const listener = (event: RuntimeEvent) => {
          if (event.type === "turnEnded") queuedTurnEnd = true;
          if (event.type === "closed") queuedClosed = true;
          rawListener(event);
        };
        agent = await driver.adopt({ ...options, ...resume, router, taking: this.options.taking, codexRunner, codexInterruptPending }, snap.agent, listener);
      } catch (error) {
        actor.cancelAdopt(generation);
        log.warn("hub", "a session's runtime could not be taken up; it resumes the usual way", { session: row.key, error: (error as Error).message });
      }
      // Without a queued end the actor would wait forever. Let recover start the new run.
      if (agent && switchOpen && !agent.busy() && !queuedTurnEnd) {
        await agent.dispose().catch(() => {});
        agent = null;
        log.info("hub", "the old turn ended before handover, resuming with the new settings", { session: row.key });
      }
      if (!agent) actor.cancelAdopt(generation);
      this.options.taking?.();
    }
    // A stop-requested turn whose runner already exited (or returned an idle session with no queued terminal event)
    // before adoption must finish stopped here instead of being left open or stuck running — only when the exact
    // snap.turn.id is still the open turn.
    const idleStopTarget = agent !== null && stopTargetOpen && !agent.busy() && !queuedTurnEnd;
    if ((!agent || idleStopTarget) && snap.stopRequested && snap.turn) {
      if (stopTargetOpen) {
        this.store.endTurn(snap.turn.id, "aborted", "other: stopped", null, null);
        this.store.setRunning(row.key, false);
        const said = code("station.notice.stopped", {});
        await postNotice(this.deps, row.key, render(said), null, null, undefined, undefined, said);
        this.adopted.add(row.key);
        const adoptAgent = queuedClosed ? null : agent;
        await actor.adopt({ ...snap, turn: null, stopRequested: false }, adoptAgent, ranOn);
        if (adoptAgent) this.idleNow(row.key);
        this.options.taking?.();
        log.info("hub", "stopped session finalized without active turn during handover", { session: row.key, turn: snap.turn.id, withAgent: adoptAgent !== null });
        this.syncActiveSlots(row.key);
        this.modelServerChange(row.key);
        if (snap.notices.length > 0) void actor.release();
        return;
      }
      if (withProcess) return;
      return;
    }
    // Its runtime not taken up: a turn it had is resumed the usual way (recover), while preserving any session-level
    // pending notices independently of process adoption (never marking the session adopted).
    if (withProcess && !agent) {
      if (snap.notices.length > 0) {
        await actor.adopt(
          {
            key: row.key,
            runtime: snap.runtime,
            agent: null,
            turn: null,
            workingFor: [],
            notices: snap.notices,
            waitingMs: null,
            waitingSeconds: 0,
            nudges: 0,
            stopRequested: false,
            idleMs: Math.max(0, this.now() - row.lastActiveAt),
          },
          null,
          ranOn,
        );
        this.options.taking?.();
        this.syncActiveSlots(row.key);
        this.modelServerChange(row.key);
        if (!row.running) void actor.release();
      }
      return;
    }
    // (taken up whole before its idle time is looked at: `idleNow`)
    await actor.adopt(snap, agent, ranOn);
    // During adoption Codex can end the stopped turn and start another on the same thread.
    if (agent && stopTargetOpen && !codexInterruptPending && !queuedTurnEnd && agent.busy() && turnOpen()) {
      const handed = snap.runtime === "codex" ? (snap.agent as { turnId?: unknown } | null)?.turnId : null;
      if (typeof handed !== "string" || agent.runningTurnId?.() === handed) {
        void agent.abort().catch(() => {});
      }
    }
    this.options.taking?.();
    log.info("hub", "session taken up from the previous station", { session: row.key, withAgent: agent !== null });
    if (agent) {
      this.adopted.add(row.key);
      if (!snap.turn) this.idleNow(row.key);
    }
    this.syncActiveSlots(row.key);
    this.modelServerChange(row.key);
    if (snap.notices.length > 0 && (!row.running || agent !== null)) void actor.release();
  }

  // ── messages in ────────────────────────────────────────────────────────────────────────────────────────────────

  /// Takes one event from a connect's platform. Resolves once it is durably recorded (or deliberately ignored).
  async receive(connectId: string, event: ChatEvent) {
    if (event.type === "message") return this.accept(connectId, event.message);
    if (event.type === "ownNotice") return this.acceptOwnNotice(connectId, event.message);
    if (event.type === "loginCode") return this.enterCode(connectId, event);
    if (event.type === "stop") {
      const thread = this.store.threadAt(this.surface(connectId), event.channel, event.threadTs);
      if (!thread) return;
      for (const member of this.store.threadSessions(thread.id)) {
        if (member.connect !== connectId) continue;
        const row = this.store.getSession(member.session);
        if (row) await this.actor(row).stopFromSlack(connectId, event.channel, event.threadTs, event.ts, event.localAt);
      }
      return;
    }
    if (event.type !== "changed") return;
    const prepare = this.prepareLegacyEdits;
    if (prepare === null) {
      this.store.editMessage(this.surface(connectId), event.channel, event.threadTs, event.ts, event.text);
      return;
    }
    const surface = this.surface(connectId), at = `${surface}\0${event.channel}\0${event.threadTs}`;
    return this.inThread(at, async () => {
      for (;;) {
        this.incoming.signal.throwIfAborted();
        const changed = this.store.editMessageIfReady(surface, event.channel, event.threadTs, event.ts, event.text);
        if (changed !== undefined) return;
        await prepare(this.incoming.signal);
      }
    }, true);
  }

  /// A login card's field answered on a platform (Slack): the code goes to the login that card is of, and only if the
  /// message is one of the thread's with that card. Never recorded as a message. Throws what refused it.
  private async enterCode(connectId: string, event: Extract<ChatEvent, { type: "loginCode" }>) {
    const thread = this.store.threadAt(this.surface(connectId), event.channel, event.threadTs);
    const card = thread ? this.store.cardAt(thread.id, event.ts) : null;
    if (card?.type !== "login" || typeof card.login !== "string" || card.station !== undefined) throw new Error("this message is no login card");
    if (!this.logins) throw new Error("this station has no logins");
    const chat = this.chatOf(connectId);
    const email = (await chat?.userEmail?.(event.user).catch(() => null)) ?? null;
    const name = (await chat?.userName?.(event.user).catch(() => null)) ?? null;
    this.logins.answer(card.login, event.code, email ? { name: name ?? email, email } : undefined);
  }

  /// Accepts one message seen by a connect, one at a time per thread. Resolves once it is durably recorded (or
  /// deliberately ignored).
  async accept(connectId: string, message: InboundMessage) {
    const at = `${this.surface(connectId)}\0${message.channel}\0${message.threadTs}`;
    return this.inThread(at, () => this.acceptInTurn(connectId, message));
  }

  private async inThread<T>(at: string, run: () => Promise<T>, blockFollowingOnError = false): Promise<T> {
    let gate = this.gates.get(at);
    if (!gate) this.gates.set(at, (gate = { tail: Promise.resolve(null), waiting: 0 }));
    gate.waiting++;
    const previous = gate.tail;
    const turn = previous.then((blocked) => {
      if (blocked) throw blocked.error;
      return run();
    });
    // An unrecorded edit must be redelivered before the events already waiting behind it. Ordinary message failures
    // keep the previous behavior; once this queue has drained, a new delivery may try again.
    gate.tail = turn.then(
      () => null,
      async (error) => (await previous) ?? (blockFollowingOnError ? { error } : null),
    );
    try {
      return await turn;
    } finally {
      // No one waits on it any more.
      if (--gate.waiting === 0 && this.gates.get(at) === gate) this.gates.delete(at);
    }
  }

  /// A single-session connect's session made or chosen, by the connect: one at a time. A person's later binding must
  /// not be replaced by a session still being made for an earlier choice or the connect's first message.
  private readonly singles = new Map<string, Promise<unknown>>();
  oneSingle<T>(connect: string, f: () => Promise<T>): Promise<T> {
    const run = (this.singles.get(connect) ?? Promise.resolve()).then(f, f);
    const done = run.then(() => {}, () => {});
    this.singles.set(connect, done);
    void done.then(() => {
      if (this.singles.get(connect) === done) this.singles.delete(connect);
    });
    return run;
  }

  /// Accepts an `ownNotice` event (this station's own bot notice) inside the thread queue solely for proposal reconciliation.
  private async acceptOwnNotice(connectId: string, message: InboundMessage) {
    const at = `${this.surface(connectId)}\0${message.channel}\0${message.threadTs}`;
    return this.inThread(at, async () => {
      if (isNotice(message.text)) {
        this.reconcileNoticeProposalEcho(connectId, message);
      }
    });
  }

  private reconcileNoticeProposalEcho(senderConnectId: string, message: InboundMessage): void {
    if (!isNotice(message.text)) return;
    let surface: string;
    try {
      surface = this.surface(senderConnectId);
    } catch {
      return;
    }
    const existing = this.store.threadAt(surface, message.channel, message.threadTs);
    if (!existing) return;
    const outboxes = this.store.sendingOutboxesForThread(existing.id);
    if (outboxes.length === 0) return;
    const stripped = message.text.trimEnd().replace(/\u2063+$/, "").trim();
    const matches = outboxes.filter(
      (o) => o.connect === senderConnectId && hasProposalMarker(message.text, o.id),
    );
    // Only reconcile when there is a single unambiguous proposal-ID match for the sender bot's connect.
    if (matches.length !== 1) return;
    const outbox = matches[0]!;
    // Never attach a new proposal onto a pre-existing entry created at or before `outbox.baseN`.
    const existingN = this.store.messageNumberAt(existing.id, message.ts);
    if (existingN !== null && existingN <= outbox.baseN) return;
    const [n, fresh] = this.store.insertMessage({
      thread: existing.id,
      ts: message.ts,
      authorKind: "agent",
      author: message.user || outbox.author,
      text: stripped,
      attachments: [],
      proposal: outbox.payload,
    });
    if (!fresh) {
      const stored = this.store.getEntry(existing.id, n);
      if (stored?.proposal === undefined) {
        this.store.attachEntryProposal(existing.id, n, outbox.payload);
      }
    }
    const verified = this.store.getEntry(existing.id, n);
    if (verified?.proposal?.id === outbox.payload.id) {
      this.store.setPendingProposalPostedTs(existing.id, outbox.author, outbox.name, message.ts);
      this.store.deletePendingProposalOutbox(existing.id, outbox.author, outbox.name);
      this.postedProposalsByOutboxId.delete(outbox.payload.id);
    }
  }

  private async acceptInTurn(connectId: string, message: InboundMessage) {
    const config = this.config();
    // What a bot of this station posted is its agent's, recorded and handed to the thread as it was posted: Slack's
    // copy of it, seen through another connect, is not a message of its own.
    const senderConnects = this.ownBotConnectIds(config, message.user);
    if (senderConnects.length > 0) {
      // Only reconcile when the sender bot user uniquely identifies ONE connect of this station!
      if (senderConnects.length === 1 && isNotice(message.text)) {
        this.reconcileNoticeProposalEcho(senderConnects[0]!, message);
      }
      return;
    }
    // (a notice of another station's, come back through another bot's connect: no person said it)
    if (this.stationNotice(config, message)) return;
    const connect = connectOf(config, connectId);
    // (a workspace whose chats go to another station: not taken here, so that it is said there)
    if (this.quieted.size > 0 && this.quieted.has(connect.workspace ?? this.workspaces()[0] ?? "")) throw new Retiring();
    const chat = this.chat(connectId);
    const surface = this.surface(connectId);
    const single = connect.mode === "single-session";
    const bound = single ? this.store.binding(connect.id) : null;
    const existing = this.store.threadAt(surface, message.channel, message.threadTs);
    const members = existing ? this.store.threadSessions(existing.id) : [];
    // A thread this connect's bot already takes part in (a chat relayed there) is its session's: the bot mentioned
    // there goes to the one still following it, never to a second agent of the same bot (relay.ts refuses the other
    // way round), and one that left stays out while another follows.
    const own = single ? null : sessionKey(connect.id, message.channel, message.threadTs);
    const sameBot = single ? [] : members.filter((m) => m.connect === connect.id);
    const taken = sameBot.find((m) => m.leftAt === null) ?? sameBot.find((m) => m.session === own) ?? sameBot[0];
    let key = bound ?? taken?.session ?? own ?? newSingleSessionKey(connect.id);
    const sessionRow = this.store.getSession(key);
    const exists = sessionRow !== null;
    // Left (chat_leave), or archived by hand, the session or the thread itself: it hears the thread again only once
    // someone mentions it. What is said meanwhile is recorded.
    const left = members.some((m) => m.session === key && m.leftAt !== null);
    const selfManuallyArchived = sessionRow?.archivedBy === MANUAL;
    const threadHiddenByHand = existing !== null && existing.hiddenBy === MANUAL;
    const out = left || selfManuallyArchived || threadHiddenByHand;
    const wanted = message.addressed || (!out && (single ? !connect.requireMention || (exists && members.some((m) => m.session === key)) : exists));
    // Chatter this connect is not part of, in a thread no session takes part in.
    if (!wanted && members.length === 0) return;
    const here: ThreadRef = { channel: message.channel, threadTs: message.threadTs };
    let restored = false;
    if (message.addressed && (selfManuallyArchived || (existing !== null && existing.hiddenAt !== null))) {
      // One this session was given before (a platform sends again what it was slow to hear of): no one mentions it anew.
      const seen = existing === null ? null : this.store.messageNumberAt(existing.id, message.ts);
      if (existing !== null && seen !== null && this.store.wasDelivered(existing.id, seen, key)) return;
      // Mentioned: shown again as by hand, its whole conversation. Another bot's first mention here leaves it archived.
      if (sessionRow !== null && sessionRow.archivedAt !== null) {
        try {
          await archive(this, key, false);
        } catch (error) {
          // (left archived: its message is recorded, and the next mention or showing brings it back)
          log.warn("hub", "a mentioned conversation not brought back from its cloud archive", { session: key, error: (error as Error).message });
        }
      }
      if (existing !== null && existing.hiddenAt !== null) this.store.setThreadHidden(existing.id, false, MANUAL);
      restored = true;
    }
    const createdBy = `slack:${connect.id}:${message.user}`;
    // (a new session's: whether its connect keeps it out of the lists, visibility.ts)
    let madeHidden: boolean | Promise<boolean> = false;
    if (wanted && !exists) {
      try {
        if (!single) madeHidden = (await this.createSession(config, key, connect, "thread", message, null, createdBy, existing !== null)).hidden;
        else {
          // A single-session connect's one session, made once: messages of two channels at once (each its own
          // thread's turn) find the one the first made and bound.
          const making = key;
          key = await this.oneSingle(connect.id, async () => {
            const now = this.store.binding(connect.id);
            if (now !== null && this.store.getSession(now) !== null) return now;
            madeHidden = (await this.createSession(config, making, connect, "all", message, null, createdBy, existing !== null)).hidden;
            this.store.setBinding(connect.id, making);
            return making;
          });
        }
      } catch (error) {
        log.error("hub", "cannot create session", { session: key, error: (error as Error).message });
        // Durable-cursor transports like WeChat and Telegram must not acknowledge or advance their cursor on transient failures.
        if ((connect.kind === "weixin" || connect.kind === "telegram") && !(error instanceof PermanentSessionError)) {
          throw error;
        }
        // (a connect that is not Telegram's tells every refusal, as before: only a durable-cursor update that comes again needs a mark)
        if (connect.kind !== "telegram") {
          await chat.post(here, markNotice(`⚠️ ${tr(stationLang(), "station.slack.sessionFailed", { error: (error as Error).message })}`), []);
          return;
        }
        // (said once to a thread, and again to a message that mentions the bot)
        const told = `${connect.id}\0${here.channel}\0${here.threadTs}`;
        if (this.refusedTold.has(told) && !message.addressed) return;
        this.refusedTold.delete(told);
        this.refusedTold.add(told);
        if (this.refusedTold.size > REFUSED_TOLD_MOST) this.refusedTold.delete(this.refusedTold.values().next().value as string);
        // (a notice that fails keeps the update, as a durable-cursor transport must, and its thread is not marked as told;
        // one its platform can never take is passed)
        await chat.post(here, markNotice(`⚠️ ${tr(stationLang(), "station.slack.sessionFailed", { error: (error as Error).message })}`), []).catch((e) => {
          if (chat.undeliverable?.(e) !== true) {
            this.refusedTold.delete(told);
            throw e;
          }
          log.warn("hub", "notice of a refused chat cannot be delivered; its update is passed", { session: key, error: (e as Error).message });
        });
        return;
      }
      // (taken, so a later refusal of this thread is told anew)
      if (connect.kind === "telegram") this.refusedTold.delete(`${connect.id}\0${here.channel}\0${here.threadTs}`);
      // As the broker did: a new session says first where it can be followed. Once, as it starts; not waited for. In
      // Slack's own link form: what the station posts is sent as written.
      const link = single ? undefined : this.link(key);
      const said = link === undefined ? null : chat.sessionLink ? chat.sessionLink(link, tr(stationLang(), "station.slack.viewSession")) : `<${link}|${tr(stationLang(), "station.slack.viewSession")}>`;
      if (said !== null) {
        chat.post(here, markNotice(said), []).catch((error) => log.warn("hub", "session link not posted", { session: key, error: (error as Error).message }));
      }
    }
    const thread = existing ?? (await this.openSlackThread(chat, surface, message, createdBy, key));
    if (wanted) this.store.joinThread(thread.id, key, connect.id);
    // (only a conversation this message began: one joined in a thread already there keeps its listing)
    if (existing === null && madeHidden !== false) {
      const hide = (hidden: boolean) => {
        if (!hidden) return;
        try {
          this.store.hideNew(thread.id);
        } catch (error) {
          log.warn("hub", "new session not kept out of the lists", { session: key, error: (error as Error).message });
        }
      };
      if (madeHidden === true) hide(true);
      else void madeHidden.then(hide);
    }
    // Platform files are recorded as deferred metadata and downloaded on demand by the agent (`chat_history {to, fetch}`),
    // never eagerly downloaded during message ingestion. Quoted messages still bring in their blockquote text when an
    // active agent is present (their files are deferred alongside the message's own files).
    const shown = wanted || threadHiddenByHand ? [] : members.filter((m) => this.store.getSession(m.session)?.archivedBy !== MANUAL);
    const into = wanted ? key : ((shown.find((m) => m.leftAt === null) ?? shown[0])?.session ?? null);
    const at = this.store.messageNumberAt(thread.id, message.ts);
    // Recorded without its quoted message while no agent was active, and now one it mentions is there.
    const late = wanted && at !== null && this.unfetched.has(`${thread.id}:${at}`);
    // Edited on its platform since (an edit of the thread waits its turn, `receive`), it reads as edited.
    const words = late ? (this.store.editedText(thread.id, at) ?? message.text) : message.text;
    let said: { text: string; attachments: Attachment[] } = { text: words, attachments: [] };
    let quotedFiles: InboundFile[] = [];
    const ephemeralFiles = (message.files ?? []).filter(isEphemeralSecret);
    const deferredMessageFiles = (message.files ?? []).filter((f) => !isEphemeralSecret(f));
    if (into !== null && (at === null || late)) {
      if (ephemeralFiles.length > 0) {
        said = await this.fetched(chat, into, said.text, ephemeralFiles, surface);
      }
      if (wanted) {
        const quoted = await this.withQuoted(chat, thread.id, here, message, said);
        said = { text: quoted.text, attachments: quoted.attachments };
        quotedFiles = quoted.files;
      }
    } else if (into === null && at === null && ephemeralFiles.length > 0) {
      // No active session can take an ephemeral in-memory secret: note it as unfetched and drain it from the surface
      // so the secret bytes are not retained in RAM.
      const missing: string[] = [];
      for (const f of ephemeralFiles) {
        missing.push(tr(stationLang(), "station.slack.fileNotFetched", { name: f.name, error: tr(stationLang(), "station.slack.fileWhileArchived") }));
        void chat.download?.(f).catch(() => {});
      }
      said = { text: [said.text, ...missing].filter((t) => t !== "").join("\n\n"), attachments: said.attachments };
    }
    const fromBot = message.fromBot === true || chat.knownPerson?.(message.user)?.bot === true;
    // The files are recorded in the message's own transaction: a message kept without them could never get them, its
    // redelivery being the same message (a Telegram update whose files failed to write is delivered again).
    const deferred = [...quotedFiles, ...deferredMessageFiles];
    const [n, fresh] = this.store.insertMessage(
      { thread: thread.id, ts: message.ts, authorKind: "person", author: message.user, ...said, ...(fromBot ? { fromBot: true } : {}) },
      undefined,
      undefined,
      deferred,
    );
    if (fresh) {
      // (recorded above)
    } else if (late) {
      this.store.completeMessage(thread.id, n, said.text, said.attachments);
      if (quotedFiles.length > 0) this.store.recordDeferredFiles(thread.id, n, quotedFiles);
      this.unfetched.delete(`${thread.id}:${n}`);
    }
    if (fresh && into === null && message.quoted !== undefined) {
      this.unfetched.add(`${thread.id}:${n}`);
      if (this.unfetched.size > 2000) this.unfetched.delete(this.unfetched.keys().next().value!);
    }
    // A message seen by a second connect is already delivered to the thread; only a session it brings in lacks it, and
    // those restored with it. The thread itself archived by hand, no one is given it.
    const everyone = restored || (fresh && (wanted || !threadHiddenByHand));
    const targets = everyone ? this.store.threadSessions(thread.id).map((m) => m.session) : wanted ? [key] : [];
    // Deliver any proactive cross-session notes inserted into this Feishu thread before the person replied (FB-87).
    if (targets.length > 0 && thread.surface.startsWith("feishu:")) this.store.deliverUndeliveredIncomingLetters(thread.id, targets);
    // Its own words, never the quote's: a quoted `-stop` is no command.
    this.deliver(thread.id, n, targets, words);
  }

  /// The messages recorded without a quoted message (no agent active when first seen), as `thread:n` (the newest;
  /// a restart forgets them). Brought in should another connect of theirs bring an agent it mentions (`acceptInTurn`).
  private readonly unfetched = new Set<string>();
  /// The threads whose refused new chat was told, which the Pion station keeps alike (`AWAY_TOLD_MAX`): a thread is told
  /// once, and again to a message that mentions the bot, until its messages are taken again or the notice did not go.
  private readonly refusedTold = new Set<string>();

  /// The quoted messages already brought in, as `thread:message` (the newest; a restart forgets them, and one is brought once more).
  private readonly quotedIn = new Set<string>();

  /// In-flight platform downloads keyed by `${scope}\0${file.id}`, coalescing concurrent fetches on this station.
  private readonly downloading = new Map<string, Promise<{ name: string; size: number; path: string; facts: Facts | null }>>();
  /// In-flight platform thumbnail/poster downloads keyed by `${scope}\0${fileId}\0${thumbUrl}`.
  private readonly downloadingThumbs = new Map<string, Promise<{ path: string; type: string }>>();

  /// A message that quotes one the conversation does not have (Feishu's 回复, `InboundMessage.quoted`) brings it in:
  /// its words as a blockquote before the message's, its files deferred before the message's own.
  private async withQuoted(chat: ChatSurface, thread: number, here: ThreadRef, message: InboundMessage, said: { text: string; attachments: Attachment[] }): Promise<{ text: string; attachments: Attachment[]; files: InboundFile[] }> {
    if (message.quoted === undefined || !chat.quoted || this.store.messageNumberAt(thread, message.quoted) !== null) return { ...said, files: [] };
    // Once a conversation: every reply in a Feishu thread names the thread's first message as what it replies to.
    const once = `${thread}:${message.quoted}`;
    if (this.quotedIn.has(once)) return { ...said, files: [] };
    this.quotedIn.add(once);
    if (this.quotedIn.size > 2000) this.quotedIn.delete(this.quotedIn.keys().next().value!);
    const quoted = await chat.quoted(here, message.quoted);
    if (quoted === null || (quoted.text === "" && (quoted.files ?? []).length === 0)) return { ...said, files: [] };
    const block = quoted.text === "" ? "" : quoted.text.split("\n").map((line) => `> ${line}`).join("\n");
    return { text: [block, said.text].filter((t) => t !== "").join("\n\n"), attachments: said.attachments, files: quoted.files ?? [] };
  }

  /// A Slack thread the station starts following. When that happens mid-thread, what was said before is recorded first
  /// (without deliveries), so the thread on the pages and chat_history are complete and the log keeps Slack's order.
  /// Historical files are recorded as deferred metadata instead of eagerly downloaded during thread open.
  private async openSlackThread(chat: ChatSurface, surface: string, message: InboundMessage, createdBy: string, _key: string): Promise<ThreadRow> {
    let earlier: { ts: string; user: string; text: string; fromBot?: boolean; files?: InboundFile[] }[] = [];
    if (message.ts !== message.threadTs) {
      try {
        earlier = (await chat.history?.({ channel: message.channel, threadTs: message.threadTs }, message.ts, 200)) ?? [];
      } catch (error) {
        log.warn("hub", "cannot read what the thread said before; continuing without it", { channel: message.channel, threadTs: message.threadTs, error: (error as Error).message });
      }
    }
    // Asked before the thread exists, so a connect seeing the same message meanwhile cannot record it ahead of these.
    const thread = this.store.openThread(surface, message.channel, message.threadTs, null, createdBy);
    for (const m of earlier) {
      this.store.insertMessage(
        { thread: thread.id, ts: m.ts, authorKind: "person", author: m.user, text: m.text, attachments: [], ...(m.fromBot === true ? { fromBot: true } : {}) },
        undefined,
        undefined,
        m.files,
      );
    }
    return thread;
  }

  private downloadScope(key: string, surface: string): string {
    return `${this.wsOf(key) ?? ""}\0${surface}`;
  }

  /// Downloads one platform file into session `key`'s uploads with station-level deduplication and single-flight
  /// coalescing: repeated calls in the same session or across sessions in the same workspace reuse the local file
  /// without downloading from the platform again.
  private async downloadOne(chat: ChatSurface, key: string, surface: string, file: InboundFile): Promise<Attachment> {
    const row = this.store.getSession(key);
    if (!row) throw new Error("unknown session");
    await this.waitRestore(key);
    const dir = await resolveSessionUploadsDir(this.config().dataDir, key, row.workspace);
    const fileId = deferredFileId(file);
    const destPath = join(dir, safeUploadName(fileId, file.name));
    const secret = isEphemeralSecret(file);
    const cacheable = !secret && (file.id !== "" || (file.url !== null && file.url !== ""));
    const scope = this.downloadScope(key, surface);
    const flightKey = `${scope}\0${fileId}`;

    // Fast path 1: already present in this session's uploads.
    const localStat = await stat(destPath).catch(() => null);
    if (localStat?.isFile()) {
      return { name: file.name, path: destPath, size: localStat.size, ...(await shownFactsSoon(destPath)) };
    }

    // Fast path 2: already downloaded on this station in the same workspace+surface.
    if (cacheable) {
      const cached = this.store.downloadedFile(scope, fileId);
      if (cached !== null) {
        const cachedStat = await lstat(cached.path).catch(() => null);
        if (cachedStat?.isFile()) {
          try {
            await placeDownloadedCopy(cached.path, destPath);
            return { name: file.name, path: destPath, size: cachedStat.size, ...(await shownFactsSoon(destPath)) };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
    }

    // Single-flight path: join an in-flight download on this station if one is running. Callers sharing the same flight
    // observe the same rejection if the platform download fails, and may retry independently once the flight clears.
    if (cacheable) {
      const existing = this.downloading.get(flightKey);
      if (existing !== undefined) {
        const ready = await existing;
        const readyStat = await lstat(ready.path).catch(() => null);
        if (readyStat?.isFile()) {
          try {
            await placeDownloadedCopy(ready.path, destPath);
            const facts = readyStat.size === ready.size ? ready.facts : await shownFactsSoon(destPath);
            return { name: file.name, path: destPath, size: readyStat.size, ...facts };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
    }

    const work = (async () => {
      if (!chat.download) throw new Error("this platform does not give files");
      if (file.size > MAX_INBOUND_FILE) throw new Error("over 50 MB");
      const bytes = await chat.download(file);
      if (bytes.length > MAX_INBOUND_FILE) throw new Error("over 50 MB");
      await mkdir(dir, { recursive: true });
      const part = `${destPath}.part-${randomBytes(4).toString("hex")}`;
      try {
        await writeFile(part, bytes);
        await rename(part, destPath);
      } catch (error) {
        await rm(part, { force: true }).catch(() => {});
        throw error;
      }
      // Probe media facts inside the single-flight work before publishing to `downloaded_files` or waking waiters,
      // so coalesced callers avoid redundant header probes and cannot beat the leader to `resolveDeferredFile`.
      const facts = await shownFactsSoon(destPath);
      if (cacheable) this.store.recordDownloadedFile(scope, fileId, file.name, bytes.length, destPath);
      return { name: file.name, size: bytes.length, path: destPath, facts };
    })();
    if (cacheable) this.downloading.set(flightKey, work);
    try {
      const done = await work;
      return { name: file.name, path: done.path, size: done.size, ...done.facts };
    } finally {
      if (cacheable && this.downloading.get(flightKey) === work) this.downloading.delete(flightKey);
    }
  }

  /// Agent-triggered download of a deferred platform file in `thread`: verifies the file belongs to `thread`, downloads
  /// once via `downloadOne` (station-deduped and single-flight), attaches it to any unresolved messages in `thread`,
  /// and marks those `deferred_files` rows resolved. Repeated or cross-session calls in the same thread reuse the local
  /// copy with zero platform calls (or re-download if the earlier session's copy was cleaned up).
  async fetchDeferredFile(key: string, thread: ThreadRow, connect: string, fileId: string): Promise<Attachment> {
    const id = fileId.trim();
    if (id === "") throw new Error("file id is empty");
    const row = this.store.getSession(key);
    if (!row) throw new Error("unknown session");
    const matches = this.store.deferredFilesById(thread.id, id);
    if (matches.length === 0) {
      throw new Error(`no unfetched file ${id} in ${thread.channel}/${thread.threadTs}`);
    }
    const chat = this.chat(connect);
    const attachment = await this.downloadOne(chat, key, thread.surface, matches[0]!.file);
    if (matches.some((m) => m.resolvedAt === null)) {
      this.store.resolveDeferredFile(thread.id, id, attachment);
    }
    return attachment;
  }

  /// Session-scoped lookup of a deferred platform file by its deterministic upload basename (`safeUploadName`).
  deferredFileForSession(key: string, uploadName: string): { thread: ThreadRow; connect: string; file: DeferredFileRow } | null {
    return this.store.deferredFileForSession(key, uploadName);
  }

  /// Fetches only a platform-hosted thumbnail or video cover (`file.thumbUrl`) into `<data>/thumbs` without
  /// downloading the original file or resolving `deferred_files`. Deduplicated on disk and single-flight in memory.
  async downloadDeferredThumb(key: string, thread: ThreadRow, connect: string, file: DeferredFileRow): Promise<{ path: string; type: string } | null> {
    const thumbUrl = typeof file.thumbUrl === "string" ? file.thumbUrl : "";
    if (thumbUrl === "") return null;
    const fileId = deferredFileId(file);
    const scope = this.downloadScope(key, thread.surface);
    const thumbs = thumbsDir(this.config().dataDir);
    const hash = createHash("sha256").update(`${scope}\0${fileId}\0${thumbUrl}`).digest("hex").slice(0, 32);
    const base = join(thumbs, `deferred-${hash}`);
    for (const [ext, type] of [
      ["jpg", "image/jpeg"],
      ["png", "image/png"],
      ["webp", "image/webp"],
      ["gif", "image/gif"],
    ] as const) {
      const p = `${base}.${ext}`;
      if ((await stat(p).catch(() => null))?.isFile()) return { path: p, type };
    }
    const flightKey = `${scope}\0${fileId}\0${thumbUrl}`;
    const existing = this.downloadingThumbs.get(flightKey);
    if (existing !== undefined) return existing;
    const chat = this.chat(connect);
    const work = (async () => {
      if (!chat.download) throw new Error("this platform does not give files");
      const bytes = await chat.download({ id: `${fileId}:thumb`, name: file.name, size: 0, url: thumbUrl });
      if (bytes.length === 0 || bytes.length > MAX_INBOUND_FILE) throw new Error("invalid thumbnail size");
      const fmt = sniffImageFormat(bytes);
      const destPath = `${base}.${fmt.ext}`;
      await mkdir(thumbs, { recursive: true });
      const part = `${destPath}.part-${randomBytes(4).toString("hex")}`;
      try {
        await writeFile(part, bytes);
        await rename(part, destPath);
      } catch (error) {
        await rm(part, { force: true }).catch(() => {});
        throw error;
      }
      return { path: destPath, type: fmt.type };
    })();
    this.downloadingThumbs.set(flightKey, work);
    try {
      return await work;
    } finally {
      if (this.downloadingThumbs.get(flightKey) === work) this.downloadingThumbs.delete(flightKey);
    }
  }

  /// Fetches explicit files (e.g. `slack_api save_files`) into the session's uploads with station-level deduplication.
  /// A file that cannot be fetched is named in the text with why, so its reader knows one was there.
  async fetched(chat: ChatSurface, key: string, text: string, files: InboundFile[] | undefined, surface?: string): Promise<{ text: string; attachments: Attachment[] }> {
    const row = files && files.length > 0 ? this.store.getSession(key) : null;
    if (!files || !row) return { text, attachments: [] };
    const place = surface ?? (chat.workspace?.() ? `slack:${chat.workspace()}` : row.connect);
    const attachments: Attachment[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      const dedupKey = file.id !== "" ? file.id : `${file.name}\0${file.url ?? ""}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      try {
        attachments.push(await this.downloadOne(chat, key, place, file));
      } catch (error) {
        log.warn("hub", "shared file not fetched", { session: key, file: file.id, error: (error as Error).message });
        missing.push(tr(stationLang(), "station.slack.fileNotFetched", { name: file.name, error: (error as Error).message }));
      }
    }
    return { text: [text, ...missing].filter((t) => t !== "").join("\n\n"), attachments };
  }

  /// The reader committed these deliveries with the message. A command is already marked as taken.
  wakeDelivered(thread: number, n: number, text: string, targets: ServedTarget[]) {
    if (targets.length === 0) return;
    const command = threadCommand(text);
    for (const { key } of targets) this.store.notify(key);
    const chat = this.store.getThread(thread);
    if (!chat || chat.hiddenBy === MANUAL) {
      if (command !== null) log.warn("hub", "saved command lost its chat", { thread, n });
      return;
    }
    const hearing = new Set(this.store.threadSessions(thread).filter((m) => m.leftAt === null).map((m) => m.session));
    for (const [target, { key, ws }] of targets.entries()) {
      try {
        if (command !== null) this.store.told([{ type: "session", key, pending: this.store.pendingCount(key) }]);
        const row = hearing.has(key) ? this.store.getSession(key) : null;
        if (!row || row.archivedBy === MANUAL || row.ws !== ws || (command === null ? this.handedOver(key) : transferredWorkspace(ws))) {
          if (command !== null) log.warn("hub", "saved command lost its target", { thread, n, target });
          continue;
        }
        // A hold delays pending messages. Only the actor can run or refuse a command during the hold.
        if (command === null) {
          if (!this.store.deliveryPending(thread, n, key)) continue;
        } else if (!this.store.wasDelivered(thread, n, key) || this.store.deliveryPending(thread, n, key)) {
          log.warn("hub", "saved command has no completed delivery", { thread, n, target });
          continue;
        }
        this.runMessage(this.actor(row), command, thread, n);
      } catch {
        log.warn("hub", "could not wake a session for a saved message", { thread, n, target });
      }
    }
  }

  private runMessage(actor: Actor, command: ReturnType<typeof threadCommand>, thread: number, n: number) {
    const action = command === null ? actor.kick() : command === "stop" ? actor.stop() : command === "compact" ? actor.compact(true) : actor.clear(true);
    void Promise.resolve(action).catch(() => log.warn("hub", "session failed to take a saved message", { thread, n }));
  }

  /// Gives sessions a message they have not had: each runs it, or stops for `-stop`, compacts its
  /// context for `-compact`, clears it for `-clear` (saying in the thread why not, when it cannot now).
  /// A session archived by hand hears nothing until shown again.
  deliver(thread: number, n: number, sessions: string[], text: string, options: { retryPending?: boolean; workspace?: string | null } = {}) {
    // Neither archived by hand nor gone from the thread (chat_leave).
    const left = new Set(this.store.threadSessions(thread).filter((m) => m.leftAt !== null).map((m) => m.session));
    const hearing = sessions.filter((key) => !left.has(key) && this.store.getSession(key)?.archivedBy !== MANUAL);
    const workspace = options.workspace === undefined ? undefined : { expected: options.workspace, fallback: this.wsOf(null) };
    const added = this.store.deliver(thread, n, hearing, workspace);
    const command = threadCommand(text);
    const give = (key: string) => {
      this.store.touch(key);
      const row = this.store.getSession(key);
      if (!row) return;
      // Keep external input in deliveries for the destination (or for wakeChat if it stays).
      if (this.store.chatWrites.moving(key)) return;
      const actor = this.actor(row);
      if (command !== null) {
        // Another process can retry the same delivery. Only the one that marks it runs the command.
        const marked = this.store.markDelivered(key, [{ thread, n, apart: false }]);
        if (options.workspace !== undefined && marked === 0) return;
      }
      this.runMessage(actor, command, thread, n);
    };
    for (const key of added) give(key);
    // A process may have stopped after queuing a delivery but before waking its actor. Retry only what still waits.
    if (options.retryPending === true) {
      const fresh = new Set(added);
      for (const key of new Set(hearing)) {
        if (fresh.has(key) || !this.store.deliveryPending(thread, n, key)) continue;
        give(key);
      }
    }
  }

  /// Gives sessions a letter of their chat's own log (store/schema.ts LETTERS) they have not had: each runs it. A letter
  /// is no command (`-stop` and the like are a person's, in the thread). Archived by hand, as `deliver`.
  deliverLetter(thread: number, n: number, sessions: string[]) {
    const hearing = sessions.filter((key) => this.store.getSession(key)?.archivedBy !== MANUAL);
    for (const key of this.store.deliverLetter(thread, n, hearing)) {
      this.store.touch(key);
      const row = this.store.getSession(key);
      if (row) void this.actor(row).kick();
    }
  }

  /// An agent's post reaches the other sessions of its thread, as a person's would: agents work together there.
  shared(thread: number, n: number, author: string, text: string) {
    const others = this.store.threadSessions(thread).map((m) => m.session).filter((s) => s !== author);
    if (others.length > 0) this.deliver(thread, n, others, text);
  }

  /// The station's tools are open at `url`: a process taken up that was told another address (the station before had
  /// them elsewhere) starts again, as it can (stillfail-pion `tools_at`).
  toolsAt(url: string) {
    for (const actor of this.actors.values()) void actor.toolsAt(url);
  }

  /// Called whenever the set of sessions interrupted by a non-update restart changes (pushes `/overview`).
  onInterruptedChanged(f: () => void) {
    this.interruptedHook = f;
  }

  /// Sessions interrupted by a non-update restart visible to `viewer`, those no agent leads first, then newest active
  /// (`#interruptedRows`): how many, and the first `shown` of them (the overview's `INTERRUPTED_SHOWN`; all of them,
  /// GET /interrupted, read only while their card is open: what is kept of them is `CUT_OFF_KEPT_MOST` at most).
  interruptedIn(viewer: InWorkspace, shown = INTERRUPTED_SHOWN): { count: number; items: InterruptedItem[] } {
    const rows = this.#interruptedRows(viewer);
    return { count: rows.length, items: rows.slice(0, shown).map(({ row, led }) => this.#interruptedItem(row, led)) };
  }

  #interruptedItem(row: SessionRow, led: boolean): InterruptedItem {
    // Named by the chat list's rule (client/core-ts/src/titles.ts chatTitle: a chat its agent named has only
    // `auto_title`), with no words of the station's: "" where it has no name, said by the device in its own language.
    const chat = this.store.sessionChat(row.key);
    const title = (chat ? titles.chatTitle(chat.thread, chat.firstText, null, { untitled: "", directMessage: "" }) : "") || (row.title ?? "");
    const thread = chat?.thread.id ?? null;
    const d = this.store.cutOffDetail(row.key, thread);
    return { key: row.key, thread, title, ...(d.at !== null ? { at: d.at } : {}), ...(d.last !== null ? { last: d.last } : {}), ...(led ? { led: true as const } : {}) };
  }
  #interruptedRows(viewer: InWorkspace, wanted: Set<string> | null = null): { row: SessionRow; led: boolean }[] {
    const rows: { row: SessionRow; led: boolean }[] = [];
    for (const key of [...this.interruptedByRestart]) {
      if (wanted !== null && !wanted.has(key)) continue;
      const row = this.store.getSession(key);
      if (!row || row.running || row.archivedAt !== null || this.handedOver(key)) {
        if (wanted !== null) this.interruptedByRestart.delete(key);
        continue;
      }
      if (!sees(viewer, row.ws ?? null)) continue;
      rows.push({ row, led: this.store.cutOffLed(key) });
    }
    rows.sort(cutOffOrder);
    return rows;
  }

  /// Check the whole selection before either batch operation changes its first session.
  interruptedTargets(viewer: InWorkspace, keys?: string[]): string[] {
    return (keys ?? [...this.interruptedByRestart]).filter((key) => this.interruptedByRestart.has(key) && sees(viewer, this.store.sessionWs(key) ?? null));
  }

  /// Resumes sessions interrupted by a non-update restart visible to `viewer` (optionally narrowed to `keys`),
  /// gently staggered on the hub clock so a batch click does not spike the machine all at once.
  resumeInterrupted(viewer: InWorkspace, keys?: string[]): number {
    const wanted = keys ? new Set(keys) : new Set(this.interruptedByRestart);
    const rows = this.#interruptedRows(viewer, wanted).map((r) => r.row);
    for (const row of rows) this.interruptedByRestart.delete(row.key);
    if (rows.length === 0) return 0;
    this.interruptedHook?.();
    const eligible = rows.filter((row) => this.online(row));
    if (eligible.length === 0) return 0;
    void this.actor(eligible[0]!).recover();
    if (eligible.length > 1) {
      const rest = eligible.slice(1);
      const self = this;
      this.fork(
        Effect.gen(function* () {
          for (const row of rest) {
            // timer: stagger batch manual resume after non-update restart
            yield* Effect.sleep(250);
            const now = self.store.getSession(row.key);
            if (!now || now.running || now.archivedAt !== null || self.handedOver(row.key) || !self.online(now)) continue;
            void self.actor(now).recover();
          }
        }),
      );
    }
    return eligible.length;
  }

  /// Dismisses sessions interrupted by a non-update restart visible to `viewer` (optionally narrowed to `keys`).
  dismissInterrupted(viewer: InWorkspace, keys?: string[]): number {
    const wanted = keys ? new Set(keys) : null;
    const gone: string[] = [];
    for (const key of [...this.interruptedByRestart]) {
      if (wanted !== null && !wanted.has(key)) continue;
      const row = this.store.getSession(key);
      if (row && !sees(viewer, row.ws ?? null)) continue;
      if (this.interruptedByRestart.delete(key)) gone.push(key);
    }
    // (let be for good: a restart after does not offer it again, store.ts `cutOffKept`)
    this.store.letCutOffBe(gone);
    if (gone.length > 0) this.interruptedHook?.();
    return gone.length;
  }

  /// After a restart: resume cut-off turns (those not taken up with their runtime), then deliver whatever is still
  /// pending. On a non-update restart (no handover.json), cut-off turns are ended cleanly and await manual resume
  /// instead of auto-spawning every runtime process at once, unless the station is set to take them up after a crash
  /// (`resumeAfterCrash`): then each turn under way that said no state and asks nothing is taken up, once: one cut off
  /// again as it went on (a crash it may bring on itself) is left for a person, so a crash loop never runs on by itself
  /// (store.ts `crashResumable`).
  recover() {
    const manualResume = this.nonUpdateRestart;
    const resumeAfterCrash = manualResume && this.config().resumeAfterCrash;
    this.nonUpdateRestart = false;
    // Those a restart before cut off that nobody took up or let be since are offered again (a second restart lost
    // them while they were kept in memory alone).
    let kept = false;
    for (const key of this.store.cutOffKept(this.now() - CUT_OFF_KEPT_MS, CUT_OFF_KEPT_MOST)) {
      if (!this.interruptedByRestart.has(key)) {
        this.interruptedByRestart.add(key);
        kept = true;
      }
    }
    if (kept) this.interruptedHook?.();
    const recovering = new Set<string>();
    const running = [...this.store.runningSessions()].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0));
    for (const row of running) {
      // Taken up from the previous station: its turn runs on.
      if (this.adopted.has(row.key) || !this.online(row)) continue;
      if (row.runtime === "mar" || (manualResume && !(resumeAfterCrash && this.store.crashResumable(row.key)))) {
        log.info("hub", "turn cut off by non-update restart; awaiting manual resume", { session: row.key });
        void this.actor(row).cutOffByRestart().then((interrupted) => {
          if (!interrupted) return;
          const now = this.store.getSession(row.key);
          if (!now || now.running || now.archivedAt !== null || this.handedOver(row.key)) return;
          if (!this.interruptedByRestart.has(row.key)) {
            this.interruptedByRestart.add(row.key);
            this.interruptedHook?.();
          }
        }).catch(() => {});
        continue;
      }
      log.info("hub", "recovering a turn cut off by restart", { session: row.key });
      recovering.add(row.key);
      void this.actor(row).recover();
    }
    // A turn resumed takes what waits for it with it; while turns are held, `release` gives the rest theirs.
    if ((this.holdsNow?.size ?? 0) === 0) {
      for (const key of this.store.sessionsWithPending()) {
        if (recovering.has(key)) continue;
        const row = this.store.getSession(key);
        if (row && this.online(row)) void this.actor(row).kick();
      }
    }
    // Waits on record that were not handed over: taken up so each asks again when it would have, or put right by the
    // actor. An old store retains its original recovery path until its lookup has been prepared.
    const indexed = this.store.recoveryWaits?.();
    if (indexed != null) {
      for (const { row, refill } of indexed) {
        if (!this.online(row)) continue;
        if (refill) void this.actor(row).takeRefill();
        else void this.actor(row).takeWait();
      }
      return;
    }
    // Preserve the first recovery's timing while an older store's lookup is still being prepared.
    const live = this.store.liveSessions();
    const turns = this.store.lastTurnsOf(live.map((s) => s.key));
    for (const row of live) {
      const last = turns.get(row.key);
      if (row.running || last?.endedAt === null) continue;
      const refill = last?.outcome === "failed" && last.detail?.startsWith("rate_limit:");
      const waiting = last?.declared === "waiting";
      if ((!refill && !waiting) || !this.online(row)) continue;
      if (refill) void this.actor(row).takeRefill();
      else void this.actor(row).takeWait();
    }
  }

  /// What to do when a session's runtime was not found as it started.
  onRuntimeMissing(f: (runtime: RuntimeKind) => void) {
    this.runtimeMissing = f;
  }

  /// A runtime installed here (from the pages): the sessions on it whose messages wait (their start found it missing)
  /// take them now.
  installed(runtime: RuntimeKind) {
    for (const key of this.store.sessionsWithPending()) {
      const row = this.store.getSession(key);
      if (row && row.runtime === runtime && this.online(row)) void this.actor(row).kick();
    }
  }

  /// In-flight per-profile actor retirements started by `profilesChanged` or `profileGone`, so an explicit
  /// `profileGone` call waits for an already-started retirement even after `set_agent(None)` cleared `processProfile()`.
  private retiringByProfile = new Map<string, Set<Promise<void>>>();

  private trackRetirement(profileId: string, p: Promise<void>): Promise<void> {
    let set = this.retiringByProfile.get(profileId);
    if (!set) {
      set = new Set();
      this.retiringByProfile.set(profileId, set);
    }
    const tracked = p.finally(() => {
      set.delete(tracked);
      if (set.size === 0) this.retiringByProfile.delete(profileId);
    });
    set.add(tracked);
    return tracked;
  }

  private copyProfileScopes(profiles: Profile[]): Profile[] {
    return profiles.map((p) => ({ ...p, runtimes: [...p.runtimes], withheld: p.withheld?.slice(), share: structuredClone(p.share), ...(p.runtime === "acp" ? { acp: structuredClone(p.acp), env: structuredClone(p.env) } : {}) }));
  }

  /// Any profile that stops serving a session's workspace (deleted, disabled, paused, withheld, runtime removed, or
  /// borrowed lease withdrawn/narrowed) retires the live/opening processes using it there. A profile newly available
  /// to a workspace wakes its failed starts without a second message.
  profilesChanged() {
    const before = this.profileScopes;
    const after = this.config().profiles;
    this.profileScopes = this.copyProfileScopes(after);
    if (before === null) return;
    const share = (p: Profile) => p.share as { borrowed?: unknown; workspaces?: unknown; paused?: unknown } | undefined;
    const scope = (p: Profile) => JSON.stringify([p.runtimes, p.enabled !== false, p.withheld ?? [], share(p)?.borrowed, share(p)?.workspaces]);
    const previous = new Map(before.map((p) => [p.id, p]));
    const current = new Map(after.map((p) => [p.id, p]));
    const changed: Profile[] = [];
    const changedIds = new Set(previous.keys());
    let sessionsCache: SessionRow[] | null = null;
    const allSessions = () => (sessionsCache ??= this.store.listSessions());
    for (const p of after) {
      const prev = previous.get(p.id);
      if (!prev || scope(prev) !== scope(p)) {
        changed.push(p);
        changedIds.add(p.id);
      } else changedIds.delete(p.id);
      if (prev && (prev.claudeArtifacts !== false) !== (p.claudeArtifacts !== false)) {
        for (const row of allSessions()) {
          if (row.profile !== p.id || row.runtime !== "claude" || this.handedOver(row.key)) continue;
          void this.actors.get(row.key)?.changed(true).catch(() => {});
        }
      }
      if (prev?.runtime === "acp" && JSON.stringify([prev.acp, prev.env, prev.home]) !== JSON.stringify([p.acp, p.env, p.home])) {
        for (const row of allSessions()) {
          if (row.profile !== p.id || row.runtime !== "acp" || this.handedOver(row.key)) continue;
          void this.actors.get(row.key)?.changed(true).catch(() => {});
        }
      }
      if (prev && (prev.agyFastReset === true) !== (p.agyFastReset === true)) {
        for (const row of allSessions()) {
          if (row.profile !== p.id || row.runtime !== "agy" || this.handedOver(row.key)) continue;
          void this.actors.get(row.key)?.changed(true).catch(() => {});
        }
      }
      // Its default most context is what a process of a chat that chose none starts with (context-cap.ts): a new one
      // takes it, an idle one at once, a busy one once its turn ends.
      if (prev && (prev.contextDefault ?? null) !== (p.contextDefault ?? null)) {
        for (const row of allSessions()) {
          if (row.profile !== p.id || typeof row.context === "number" || !CONTEXT_RUNTIMES.includes(row.runtime) || this.handedOver(row.key)) continue;
          void this.actors.get(row.key)?.changed(true).catch(() => {});
        }
      }
    }
    if (changedIds.size === 0) return;
    const home = this.workspaces()[0] ?? null;
    const retiredByProfile = new Map<string, Promise<void>[]>();
    for (const actor of this.actors.values()) {
      const row = this.store.getSession(actor.key);
      if (!row || row.archivedAt !== null || this.handedOver(row.key)) continue;
      const allowed = (p: Profile) => p.enabled !== false && p.runtimes.includes(actor.runtime) && allowedIn(p, row.ws ?? null, home);
      const profileId = actor.processProfile() ?? (actor.isOpening() ? row.profile : null);
      if (profileId !== null && changedIds.has(profileId)) {
        const prior = previous.get(profileId);
        const next = current.get(profileId);
        if (prior && allowed(prior) && (!next || !allowed(next))) {
          const p = this.trackRetirement(profileId, actor.profileWithdrawn(profileId).catch((error) => log.warn("hub", "could not retire a withdrawn profile", { session: actor.key, profile: profileId, error: (error as Error).message })));
          const list = retiredByProfile.get(profileId) ?? [];
          list.push(p);
          retiredByProfile.set(profileId, list);
        }
      }
      if (changed.length === 0 || !this.store.hasPending(row.key) || !this.online(row)) continue;
      const added = new Set(changed.filter((p) => allowed(p) && (!previous.has(p.id) || !allowed(previous.get(p.id)!))).map((p) => p.id));
      if (added.size === 0) continue;
      // A start may still be in flight when the profile arrives. Once its queue reaches this barrier, retry only if
      // it actually failed and the profile still serves the workspace. Ordinary queued wakes retain their deduplication.
      void actor.flushed().then(() => {
        const now = this.store.getSession(actor.key);
        if (!now || now.archivedAt !== null || this.actors.get(actor.key) !== actor || this.handedOver(actor.key) ||
          !actor.startFailed() || !this.store.hasPending(actor.key) || !this.online(now)) return;
        const stillAllowed = this.config().profiles.some((p) => added.has(p.id) && p.enabled !== false && p.runtimes.includes(actor.runtime) &&
          allowedIn(p, now.ws ?? null, this.workspaces()[0] ?? null));
        if (stillAllowed) return actor.kick();
      }).catch((error) => log.warn("hub", "could not retry after a profile became available", { session: actor.key, error: (error as Error).message }));
    }
    for (const id of changedIds) {
      const prior = previous.get(id);
      if (!prior || prior.enabled === false || this.profileAllowedAnywhere(id)) continue;
      const waits = retiredByProfile.get(id) ?? [];
      void Promise.all(waits).then(() => this.retireDriverHosts(id));
    }
  }

  private profileAllowedAnywhere(id: string): boolean {
    const p = this.config().profiles.find((x) => x.id === id);
    if (!p || p.enabled === false) return false;
    const allWorkspaces = this.workspaces();
    const home = allWorkspaces[0] ?? null;
    if (allWorkspaces.length === 0) return allowedIn(p, null, home);
    return allWorkspaces.some((ws) => allowedIn(p, ws, home));
  }

  private async retireDriverHosts(id: string): Promise<void> {
    await Promise.all([...this.drivers.values()].map((d) =>
      d.retireProfile?.(id)?.catch((error) => log.warn("hub", "could not retire driver host for withdrawn profile", { profile: id, runtime: d.runtime(), error: (error as Error).message })),
    ));
  }

  // ── warm processes ─────────────────────────────────────────────────────────────────────────────────────────────

  /// Ends idle claude and dsh processes (one per session) beyond the warm limit (immediately, oldest first), and any
  /// remaining idle processes once they have idled past warmMs (when warmMs > 0). Codex threads share a process and
  /// stay. Runs when a process goes idle (the count grew) and at each idle process's deadline.
  private evictIdle() {
    const config = this.config();
    const now = this.now();
    const idle = [...this.actors.values()]
      .filter((a) => a.runtime !== "codex")
      .flatMap((a) => {
        const ms = a.idleMs(now);
        return ms === null ? [] : [[a, ms] as const];
      })
      .sort((a, b) => b[1] - a[1]);
    const cap = Math.max(0, Math.trunc(config.maxWarmClaude));
    let excess = idle.length - cap;
    for (const [actor, ms] of idle) {
      if (excess > 0) {
        void actor.evict();
        excess--;
      } else if (config.warmMs > 0 && ms >= config.warmMs) {
        void actor.evict();
      } else {
        break;
      }
    }
  }

  /// The session-name lookup of runners, whose ids use the session-key part (it served sessions' sandboxes before
  /// sandboxes as station_task's targets took their place: no longer prepared).
  private sandboxNameLookup(): SandboxNameBuilder {
    return this.sandboxNames ??= new SandboxNameBuilder(this.store, this.options?.previous ?? Promise.resolve(), () => false);
  }

  runnerNameSessions(runners: readonly { id: string; part: string }[]): Map<string, string> | "fallback" {
    return runners.length === 0 && this.sandboxNames === null ? new Map() : this.sandboxNameLookup().runners(runners);
  }

  sessionInDirectory(dir: string) {
    return (this.sessionDirectories ??= new SessionDirectoryBuilder(this.store, this.options?.previous ?? Promise.resolve())).find(dir);
  }

  sessionsInArguments(lines: readonly string[], home: string) {
    return (this.sessionDirectories ??= new SessionDirectoryBuilder(this.store, this.options?.previous ?? Promise.resolve())).findArguments(lines, home);
  }

  processJobLookup(): ProcessJobsBuilder {
    return this.processJobs ??= new ProcessJobsBuilder(this.store, this.options?.previous ?? Promise.resolve());
  }

  /// The lookup of sessions by their sandbox's name a station kept while sessions ran in sandboxes, taken down (its
  /// triggers on sessions with it). Every `SWEEP_MS` (agents.ts), till there is none.
  async sweepSandboxes() {
    if (this.sandboxNames?.isNeeded()) return;
    if (sandboxIndexEnabled(this.store.db)) await this.sandboxNameLookup().disable();
  }

  /// A process went idle: look again when it has idled past warmMs.
  idleNow(key: string) {
    // A manual archive may have arrived during the last turn. Finish that archive when the turn ends; any archive whose
    // packing did not finish is backfilled periodically by `packUnfinishedArchived` (bounded per round, with a cursor,
    // only for sessions not yet past `archivedWorkspaceMs`), never via a one-shot full sweep at startup.
    const row = this.store.getSession(key);
    if (row && row.archivedAt !== null) {
      const actor = this.actor(row);
      // (what it left in the background ends with it: an archived session keeps nothing running)
      void actor.evict(true).then(() => actor.cleanArchive());
    }
    const old = this.deadlines.get(key);
    if (old) this.interrupt(old);
    // When it will have idled long enough: from when it went idle (one taken up from the previous station may have been
    // idle a while already).
    const limit = this.config().warmMs;
    const idleFor = this.actors.get(key)?.idleMs(this.now()) ?? 0;
    const fiber = this.runFork(
      Effect.sleep(Math.max(0, limit - idleFor)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.deadlines.delete(key);
            this.evictIdle();
          }),
        ),
      ),
    );
    this.deadlines.set(key, fiber);
    this.evictIdle();
  }

  /// The machine short of memory (high, critical: ops/self-memory.ts): every idle claude and dsh process let go now,
  /// whatever the warm limit and however briefly idle; then what the drivers keep running with no turn on it (Codex's
  /// app-servers: `evictIdle`); how many were asked to end. Each session's ends only if still idle as its queue reaches
  /// it, and keeps what it runs in the background (`holding`); its conversation resumes on its next message. Last, a
  /// model server the station started that no session is left on (agents/model-servers.ts `evictIdle`).
  async evictAllIdle(): Promise<number> {
    const now = this.now();
    let asked = 0;
    const evicted: Promise<void>[] = [];
    for (const actor of this.actors.values()) {
      if (actor.runtime === "codex" || actor.idleMs(now) === null) continue;
      evicted.push(actor.evict().catch(() => undefined));
      asked++;
    }
    const ended = await Promise.all([...this.drivers.values()].map((d) => d.evictIdle?.().catch((error) => {
      log.warn("hub", "what a driver keeps idle was not ended", { runtime: d.runtime(), error: (error as Error).message });
      return 0;
    }) ?? 0));
    // A model server no session is left on is ended too, once the sessions let go here have ended (each as its queue
    // reaches it); one a session still uses is never ended.
    const servers = this.modelServers;
    const serversEnded = servers === null ? 0 : await Promise.all(evicted).then(() => servers.evictIdle()).catch((error) => {
      log.warn("hub", "an idle model server was not ended", { error: (error as Error).message });
      return 0;
    });
    return ended.reduce((a, b) => a + b, asked) + serversEnded;
  }

  /// Ends the session's runtime process if it is idle; the conversation resumes on the next message.
  async evict(key: string) {
    await this.actors.get(key)?.evict();
  }

  /// How a session runs changed: its process ends now if idle, else before its next turn (the actor's `changed`); `restart`:
  /// what changed is what its process started with, which only a new one takes; `now`: a turn under way is stopped and
  /// taken up again on the new run (a person's change from the app), not left to finish on the old one.
  async changed(key: string, restart = false, now = false) {
    await this.actors.get(key)?.changed(restart, now);
  }

  /// A manual allowance reset lets every waiting session on the same account, or left to the station and able to move
  /// to it, go on now.
  allowanceReset(profile: string) {
    const resetAccountKey = this.accounts.accountKeyOf(profile);
    for (const [k, sig] of this.#overageTold) {
      if (sig.startsWith(`${resetAccountKey}\0`)) this.#overageTold.delete(k);
    }
    this.accounts.resetAllowance(profile);
    const waiting = [...this.actors.values()].filter((actor) => {
      const row = this.store.getSession(actor.key);
      return row !== null && this.accounts.goesOnWith(row, profile);
    });
    for (const actor of waiting) void actor.allowanceReset().catch((error) => {
      log.warn("hub", "could not resume a session after its allowance was reset", { session: actor.key, error: (error as Error).message });
    });
    this.drainCapQueue();
  }

  /// A profile's allowance was updated: clears overage-credit memory when its windows refill, or notifies sessions
  /// actively running a turn on it when its windows just crossed 100% into overage credits.
  quotaUpdated(profile: string) {
    const acctKey = this.accounts.accountKeyOf(profile);
    if (this.accounts.isWithinWindows(profile)) {
      for (const [k, sig] of this.#overageTold) {
        if (sig.startsWith(`${acctKey}\0`)) this.#overageTold.delete(k);
      }
      return;
    }
    for (const [sessionKey, runningProfile] of this.activeProfileEntries()) {
      if (this.accounts.accountKeyOf(runningProfile) !== acctKey) continue;
      void this.noteOverageCredits(sessionKey).catch(() => {});
    }
  }

  /// What every runtime process starts with changed (the station's variables for its agents, ops/agent-env.ts): each
  /// session's process ends now if idle, else before its next turn, and the next starts with it (none retuned in place).
  everyChanged() {
    for (const actor of [...this.actors.values()]) void actor.changed(true).catch(() => {});
  }

  /// A runtime updated here (from the pages): the processes of its sessions still run the old executable, which the
  /// service may refuse from then on (a model a version before does not support), so each ends now if idle, else before
  /// its next turn, and the next starts on the new one, resuming. Codex's app-servers are its driver's (codex.ts
  /// `runtimeChanged`).
  runtimeUpdated(runtime: RuntimeKind) {
    for (const actor of [...this.actors.values()]) if (actor.runtime === runtime) void actor.changed(true).catch(() => {});
  }

  /// A profile signed in anew (accounts/index.ts `afterSignIn`, `sharedChanged`): the processes of the sessions on it keep
  /// the sign-in they started with, so each ends now if idle, else once its turn is over, and the next turn resumes in
  /// a new one on the new sign-in. A chat handed to another station is left as it is.
  profileLoginChanged(id: string) {
    for (const row of this.store.listSessions()) {
      if (row.profile !== id || this.handedOver(row.key)) continue;
      void this.actors.get(row.key)?.changed(true).catch(() => {});
    }
  }

  /// A profile was deleted (disabled, moved away): a session on it with a turn under way is taken on by another of its
  /// runtime's (its process ends when the turn is over), or stopped where no other profile can run it; one whose
  /// process is idle only has it ended. A session with no process is left as it is: no one is using it, and its next
  /// turn, if it ever has one, picks another account then (accounts.ts `runOn`), said in its chat as it goes on (the
  /// user, 2026-11-17: 「没人用的 session 为啥要切」「这种系统消息不应该给很久没活跃的 thread 发」, after an account
  /// deleted on the admin page moved every session it had ever run, 554 chats told 已切换账号 in a second, months-old
  /// Slack and group threads among them).
  /// A chat handed to another station as this one is retired is left as it is: it goes on there, and its account moving
  /// away from here (share/index.ts `moveProfile`) says nothing in it.
  async profileGone(id: string, workspaces?: readonly string[]) {
    const wsSet = workspaces ? new Set(workspaces) : null;
    const home = this.workspaces()[0] ?? null;
    const retires: Promise<void>[] = [];
    for (const actor of this.actors.values()) {
      const row = this.store.getSession(actor.key);
      if (!row || row.archivedAt !== null || this.handedOver(row.key)) continue;
      if (wsSet !== null) {
        const ws = this.wsOf(row.key) ?? home;
        if (ws === null || !wsSet.has(ws)) continue;
      }
      const profileId = actor.processProfile() ?? (actor.isOpening() ? row.profile : null);
      if (profileId !== id) continue;
      log.info("hub", "profile withdrawn under a session", { session: row.key, profile: id });
      retires.push(this.trackRetirement(id, actor.profileWithdrawn(id).catch((error) => log.warn("hub", "could not retire a withdrawn profile", { session: actor.key, profile: id, error: (error as Error).message }))));
    }
    const inFlight = [...(this.retiringByProfile.get(id) ?? [])];
    await Promise.all([...retires, ...inFlight]);
    if (!this.profileAllowedAnywhere(id)) {
      await this.retireDriverHosts(id);
    }
  }

  /// Chats moved here from a retired station whose accounts came after them (replica/retire.ts `retire.accounts`): those
  /// of `keys` that ran on an account of `map` (its id there) go on on the id it has here, their runtime sessions too, so
  /// that the next turn takes up its runtime session there and nothing is said in the chat; one with a process up takes
  /// it as it is next idle. How many moved.
  followAccounts(keys: string[], map: Map<string, string>): number {
    let n = 0;
    for (const key of keys) {
      if (!this.store.followProfiles(key, map)) continue;
      n++;
      void this.actors.get(key)?.changed().catch(() => {});
    }
    return n;
  }

  /// Starts a session's runtime ahead of a message (the actor's `warm`).
  async warm(key: string) {
    const row = this.store.getSession(key);
    if (row) await this.actor(row).warm();
  }

  /// Interrupts the session's running turn, or what it waits on, as `-stop` in a thread would.
  async stop(key: string) {
    const row = this.store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    await this.actor(row).stop();
  }

  /// Cancels the retry represented by this particular notice, if it is still waiting.
  async cancelRetry(key: string, thread: number, seq: number) {
    const row = this.store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    await this.actor(row).cancelRetry(thread, seq);
  }

  /// Takes up again the failed turn this particular notice is about (its 重试), if it is still the last.
  async retryFailed(key: string, thread: number, seq: number) {
    const row = this.store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    await this.actor(row).retryFailed(thread, seq);
  }

  /// Moves the session whose failed turn this particular notice is about to another account (its 重新分配账号), if it
  /// is still the last.
  async reassign(key: string, thread: number, seq: number) {
    const row = this.store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    await this.actor(row).reassign(thread, seq);
  }

  /// Compacts the session's context between turns, as `-compact` in a thread would (the actor's `compact`): why not,
  /// when it cannot now.
  async compact(key: string): Promise<string | null> {
    const row = this.store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    return this.actor(row).compact();
  }

  /// Clears the session's context between turns, as `-clear` in a thread would (the actor's `clear`; `readBack`: to go on
  /// afresh): why not, when it cannot now.
  async clear(key: string, readBack = false): Promise<string | null> {
    const row = this.store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    return this.actor(row).clear(false, readBack);
  }

  /// A word from the station for a session's agent, outside any conversation (the actor's `notify`).
  notify(key: string, text: string) {
    const row = this.store.getSession(key);
    if (!row) throw new Error(`unknown session ${key}`);
    void this.actor(row).notify(text);
  }

  /// Live process state of a session, for the pages.
  processState(key: string): "running" | "warm" | "cold" {
    return this.actors.get(key)?.processState() ?? "cold";
  }

  /// Every session's process state that is not cold (what the reads are given).
  processes(): Map<string, string> {
    return new Map([...this.actors].flatMap(([key, a]) => (a.processState() === "cold" ? [] : [[key, a.processState()] as [string, string]])));
  }

  /// The readers also need to distinguish a failed start from messages still queued for an agent.
  readProcesses(): Map<string, string> {
    const states = this.processes();
    for (const [key, actor] of this.actors) {
      if (actor.startFailed()) states.set(key, actor.processState() === "warm" ? "warmFailed" : "coldFailed");
    }
    return states;
  }

  /// The key the client that asked for a session gave it (NewChat.clientKey), while it is kept.
  clientKey(key: string): string | undefined {
    const kept = this.clientKeysMade.get(key);
    return kept && this.now() - kept[1] < CLIENT_KEY_KEPT_MS ? kept[0] : undefined;
  }

  clientKeys(): Map<string, string> {
    return new Map([...this.clientKeysMade].filter(([, [, at]]) => this.now() - at < CLIENT_KEY_KEPT_MS).map(([key, [client]]) => [key, client]));
  }

  // ── what goes beside it ────────────────────────────────────────────────────────────────────────────────────────

  /// The station's background jobs, once they are made.
  setJobs(jobs: Jobs) {
    this.jobs = jobs;
  }

  /// What to do when a session is archived or deleted (Remote.closeSession).
  onClose(closed: (key: string) => void) {
    this.closedHook = closed;
  }

  closed(key: string) {
    this.closedHook?.(key);
  }

  /// Hooks session_send up to the other stations of the workspace.
  onPeer(call: PeerSender) {
    this.peersHook = call;
  }

  peers(): PeerSender | null {
    return this.peersHook;
  }

  /// Sends a typed delivery request (`session.message` / `session.put`) to another station via the registered peer hook.
  sendDelivery(station: string, request: PeerDeliveryRequest): Promise<Json> {
    if (!this.peersHook) throw new Error("other stations cannot be reached from this one yet");
    return sendDelivery(this.peersHook, station, request);
  }

  /// Hooks chat_list up to the chats other workspaces share with this one (xshare/index.ts).
  onOutsideChats(list: (ws: string | null) => OutsideChat[]) {
    this.outsideHook = list;
  }

  /// The chats other workspaces share with workspace `ws` (null: the home one).
  outsideChats(ws: string | null = null): OutsideChat[] {
    return this.outsideHook?.(ws) ?? [];
  }

  /// Background cold-storage restores started by `archiveBy(..., false)`, by session key.
  private readonly restores = new Map<string, Set<Promise<void>>>();

  trackRestore(key: string, work: Promise<void>): void {
    let set = this.restores.get(key);
    if (!set) this.restores.set(key, (set = new Set()));
    const settled = work.then(() => {}, () => {});
    set.add(settled);
    void settled.finally(() => {
      set.delete(settled);
      if (set.size === 0) this.restores.delete(key);
    });
  }

  /// Session `key`'s conversation wholly on the disk: what its cloud archive holds brought back (replica/cloud-archive.ts).
  /// Throws when it cannot be (its archive not reached, or no cloud archive on this station to read it).
  async cloudHere(key: string): Promise<void> {
    const anchor = this.store.conversationOf(key);
    const cloud = this.cloudArchive;
    if (cloud === null) {
      if (this.store.cloudConversation(anchor).evicted) throw new Error("this conversation is in its cloud archive, which this station does not read now");
      return;
    }
    if (cloud.evicted(anchor)) await cloud.bringBack(anchor);
  }

  /// Whether a session's files are being restored now (`trackRestore`).
  restoring(key: string): boolean {
    return (this.restores.get(key)?.size ?? 0) > 0;
  }

  async waitRestore(key: string): Promise<void> {
    for (;;) {
      const set = this.restores.get(key);
      if (!set || set.size === 0) return;
      await Promise.all([...set]);
    }
  }

  async waitRestores(): Promise<void> {
    for (;;) {
      const all = [...this.restores.values()].flatMap((s) => [...s]);
      if (all.length === 0) return;
      await Promise.all(all);
    }
  }

  /// Stops all running/up jobs belonging to session `key` (reused by archive and session deletion).
  async endJobs(key: string): Promise<void> {
    const jobs = this.jobs;
    if (!jobs) return;
    let old = false;
    if (this.prepareSessionUpJobs !== null) {
      try {
        if (this.store.sessionHasUpJob(key) === null) await this.prepareSessionUpJobs(key);
      } catch (error) {
        // A failure must not leave an archived or deleted session's service running: the old lookup is still exact.
        old = true;
        log.warn("hub", "preparing jobs for session close failed", { session: key, error: (error as Error).message });
      }
    }
    for (const id of this.store.upJobIds(key, old)) {
      try {
        await jobs.stop(id);
        log.info("hub", "job stopped with its session closed", { session: key, job: id });
      } catch (error) {
        log.warn("hub", "job not stopped", { session: key, job: id, error: (error as Error).message });
      }
    }
  }

  /// Deferred `.retiring` disk cleanups from cascade deletes, awaited at shutdown.
  private retiringCleanups = new Set<Promise<void>>();

  trackRetiringCleanup(task: Promise<void>): void {
    const tracked = task.catch(() => undefined).finally(() => {
      this.retiringCleanups.delete(tracked);
    });
    this.retiringCleanups.add(tracked);
  }

  async waitRetiringCleanups(): Promise<void> {
    while (this.retiringCleanups.size > 0) {
      await Promise.all([...this.retiringCleanups]);
    }
  }

  async shutdown() {
    this.holdsRunners = false;
    this.incoming.abort();
    this.stopTimers();
    this.unlistenRunning();
    await this.live.close();
    await this.sandboxNames?.close();
    await this.sessionDirectories?.close();
    await this.processJobs?.close();
    await Promise.all([...this.actors.values()].map((a) => a.dispose()));
    await this.waitRestores();
    await this.waitRetiringCleanups();
    await this.actorsProgram?.close();
    await Promise.all([...this.drivers.values()].map((d) => d.shutdown()));
  }

  /// Transcripts' lengths not written yet, and whether their write is due (`noteLength`).
  private lengths = new Map<string, number>();
  private lengthsDue = false;
  private lengthsDueAt = 0;
  private lengthsFiber: Fiber.Fiber<void> | null = null;
  /// The last transcript length successfully written per session in this process.
  private lengthWritten = new Map<string, number>();

  /// A transcript's length, written with the others' that come within LENGTHS_GATHER_MS: one statement of its own at each
  /// read was one at every step of every agent at work, on the main thread. Only a session's summary reads it (its
  /// entries told as they come say more): its first in this process is written at once, the rest before its summary is
  /// next told (a change of the session), else within LENGTHS_GATHER_MS; one read between says the length before.
  /// Written as the hub stops (a handover, a shutdown); one lost in a crash is read again, as the next station follows
  /// its transcript from the start (live.ts `begin`).
  private noteLength(key: string, n: number) {
    if (this.lengthWritten.get(key) === n && !this.lengths.has(key)) return;
    const wasPending = this.lengths.has(key);
    this.lengths.set(key, n);
    if (!this.lengthWritten.has(key) && !wasPending) {
      this.writeLengths([key]);
      return;
    }
    this.scheduleLengths();
  }

  private scheduleLengths(delayMs = LENGTHS_GATHER_MS) {
    const target = this.clock.currentTimeMillisUnsafe() + delayMs;
    if (this.lengthsDue) {
      if (target >= this.lengthsDueAt) return;
      if (this.lengthsFiber) {
        const prev = this.lengthsFiber;
        this.lengthsFiber = null;
        this.interrupt(prev);
        this.fibers.delete(prev);
      }
    }
    this.lengthsDue = true;
    this.lengthsDueAt = target;
    const held: { fiber?: Fiber.Fiber<void>; done?: boolean } = {};
    // timer: coalesce transcript length writes or retry quickly after SQLITE_BUSY
    const fiber = this.runFork(
      Effect.sleep(delayMs).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (this.lengthsFiber === fiber) this.lengthsFiber = null;
            this.writeLengths();
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            held.done = true;
            if (held.fiber) this.fibers.delete(held.fiber);
            if (this.lengthsFiber === held.fiber) this.lengthsFiber = null;
          }),
        ),
      ),
    );
    held.fiber = fiber;
    if (!held.done) {
      this.fibers.add(fiber);
      this.lengthsFiber = fiber;
    }
  }

  private writeLengths(only?: string[], blocking = false) {
    if (only === undefined) {
      this.lengthsDue = false;
      this.lengthsDueAt = 0;
      if (this.lengthsFiber) {
        const active = this.lengthsFiber;
        this.lengthsFiber = null;
        this.interrupt(active);
        this.fibers.delete(active);
      }
    }
    const lengths = only === undefined ? this.lengths : new Map(only.flatMap((key) => this.lengths.has(key) ? [[key, this.lengths.get(key)!] as const] : []));
    if (only === undefined) this.lengths = new Map();
    else for (const key of only) this.lengths.delete(key);
    if (lengths.size === 0) return;
    try {
      this.store.setTranscriptLengths(lengths, !blocking);
      for (const [key, n] of lengths) this.lengthWritten.set(key, n);
    } catch (error) {
      if (error instanceof MessageWriteBusy) {
        // Another process holds the SQLite write lock: put back anything not superseded and retry quickly
        // instead of stalling the main thread behind SQLite's busy_timeout or waiting a full 30s gather window.
        for (const [key, n] of lengths) if (!this.lengths.has(key)) this.lengths.set(key, n);
        if (!blocking) this.scheduleLengths(LENGTHS_BUSY_RETRY_MS);
        return;
      }
      log.warn("hub", "transcripts' lengths not written", { error: (error as Error).message });
    }
  }

  private stopTimers() {
    this.writeLengths(undefined, true);
    for (const fiber of [...this.deadlines.values(), ...this.fibers]) this.interrupt(fiber);
    this.deadlines.clear();
    this.fibers.clear();
    this.lengthsDue = false;
    this.lengthsDueAt = 0;
    this.lengthsFiber = null;
  }

  /// Runs `effect` as a fiber of the hub's own, interrupted at shutdown or handover.
  fork(effect: Effect.Effect<void>) {
    // It may end before runFork returns.
    const held: { fiber?: Fiber.Fiber<void>; done?: boolean } = {};
    held.fiber = this.runFork(
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            held.done = true;
            if (held.fiber) this.fibers.delete(held.fiber);
          }),
        ),
      ),
    );
    if (!held.done) this.fibers.add(held.fiber);
  }

  /// Runs `effect` on the hub's clock.
  private runFork<A>(effect: Effect.Effect<A>): Fiber.Fiber<A> {
    return Effect.runFork(effect.pipe(Effect.provideService(Clock.Clock, this.clock)));
  }

  private interrupt(fiber: Fiber.Fiber<void>) {
    Effect.runFork(Fiber.interrupt(fiber));
  }

  // ── chats and connects ─────────────────────────────────────────────────────────────────────────────────────────

  chat(connect: string): ChatSurface {
    const chat = this.chatOf(connect);
    if (!chat) throw new Error(`connect ${connect} is not connected`);
    return chat;
  }

  chatOf(connect: string): ChatSurface | undefined {
    if (connect === INTERNAL_CONNECT) return this.internal ?? undefined;
    const external = this.options.chats(connect);
    if (external) return external;
    // CMFT sessions live on an internal still.fail home thread joined under connect="channel" (comma/cmft.ts).
    if (connect === "channel") return this.internal ?? undefined;
    return undefined;
  }

  /// Where a connect's threads live; the rule the v10 migration follows too. A Feishu connect's are its own (its people's
  /// ids are the app's own, so another bot's in the same chat are other people).
  surface(connect: string): string {
    if (connect === INTERNAL_CONNECT) return STILLFAIL_SURFACE;
    const kind = this.config().connects.find((c) => c.id === connect)?.kind;
    if (kind === "feishu") return feishuSurface(connect);
    if (kind === "comma") return commaSurface(connect);
    if (kind === "group") return groupSurface(connect);
    if (kind === "weixin") return weixinSurface(connect);
    if (kind === "telegram") return telegramSurface(connect);
    if (connect === "channel" && kind === undefined) return STILLFAIL_SURFACE;
    return slackSurface(connect, this.chatOf(connect)?.workspace() ?? null);
  }

  /// The bots of the connects the workspace's other stations run, as each told this one (connects/workspace.ts
  /// `connect.bots`, told as they change), by station.
  readonly toldBots = new Map<string, Set<string>>();

  /// A station's own notice (chat.ts `NOTICE_MARK`) from a bot of any connect this station knows of the workspace's: its
  /// own connects', those of other stations it learnt (their surfaces here), and those the other stations told it.
  private stationNotice(config: HubConfig, message: InboundMessage): boolean {
    if (!isNotice(message.text)) return false;
    if (config.connects.some((c) => (this.chatOf(c.id)?.botUserId() ?? "") === message.user && message.user !== "")) return true;
    for (const bots of this.toldBots.values()) if (bots.has(message.user)) return true;
    return false;
  }

  /// Connects of this station whose bot user id matches `user`.
  private ownBotConnectIds(config: HubConfig, user: string): string[] {
    if (user === "") return [];
    const out: string[] = [];
    for (const c of config.connects) {
      const bot = this.chatOf(c.id)?.botUserId() ?? "";
      if (bot !== "" && bot === user) out.push(c.id);
    }
    return out;
  }

  /// A Slack user that is one of this station's connects' bots.
  private ownBot(config: HubConfig, user: string): boolean {
    return this.ownBotConnectIds(config, user).length > 0;
  }

  private online(row: SessionRow): boolean {
    const via = this.store.latestThread(row.key)?.connect ?? row.connect;
    if (this.chatOf(via)) return true;
    log.warn("hub", "session's latest thread came through a connect that is not connected; leaving it", { session: row.key, connect: via });
    return false;
  }

  /// Which workspace a session's chat is in: its own, or the station's home one for those from before (null outside
  /// any workspace).
  wsOf(row: SessionRow | string | null): string | null {
    const s = typeof row === "string" ? this.store.getSession(row) : row;
    return s?.ws ?? this.workspaces()[0] ?? null;
  }

  /// The profiles sessions of workspace `ws` may run on: every one for the home workspace's.
  profilesIn(ws: string | null): Profile[] {
    const home = this.workspaces()[0] ?? null;
    return this.config().profiles.filter((p) => p.enabled !== false && allowedIn(p, ws, home));
  }

  /// Whether a session's chat is in `workspace` (a viewer's): what a member of one workspace may see and use.
  inWorkspace(row: SessionRow | string | null, workspace: string): boolean {
    const s = typeof row === "string" ? this.store.getSession(row) : row;
    return s !== null && s !== undefined && this.wsOf(s) === workspace;
  }

  /// The models a person can pick for a new chat with a connect (Slack's `/sf`): those its workspace's profiles run, its
  /// own first (what a chat with it runs unless told otherwise).
  modelsFor(connectId: string): ModelChoice[] {
    const config = this.config();
    const connect = connectOf(config, connectId);
    const own: ModelChoice = { runtime: connect.bind.runtime, model: connect.bind.model ?? null };
    const profiles = config.profiles.filter((p) => p.enabled !== false && allowedIn(p, connect.workspace ?? null, this.workspaces()[0] ?? null));
    const ownKey = own.model === null ? null : modelKey(own.model);
    const same = (c: ModelChoice) => c.runtime === own.runtime && (c.model === null || ownKey === null ? c.model === own.model : modelKey(c.model) === ownKey);
    const bound = connect.bind.profiles ?? (connect.bind.profile ? [connect.bind.profile] : []);
    const defaults = own.runtime !== "acp" || (bound.length === 1 && profiles.some((p) => p.id === bound[0] && p.runtime === "acp")) ? [own] : [];
    return [...defaults, ...modelsRun(profiles, null).filter((c) => c.runtime !== "acp" && !same(c))];
  }

  /// Of those, the few `user` (a person as the connect's platform names them) is offered before they type anything
  /// (model-choice.ts `few`): what they started chats on lately counts with any connect, as one person talks to
  /// several bots.
  modelsFirst(connectId: string, user: string): ModelChoice[] {
    const all = this.modelsFor(connectId);
    if (all.length <= FEW_MOST) return all;
    const config = this.config();
    const connect = connectOf(config, connectId);
    const since = this.now() - USED_WITHIN_MS;
    const used = user === "" ? [] : config.connects.flatMap((c) => this.store.modelsUsedBy(`slack:${c.id}:${user}`, since));
    const profiles = config.profiles.filter((p) => p.enabled !== false && allowedIn(p, connect.workspace ?? null, this.workspaces()[0] ?? null));
    return few(all, used, modelsRun(profiles.map((p) => ({ ...p, models: p.named })), null));
  }

  /// A session for a connect: the connect's own profile when it keeps to one (and it still can run it); else any of its
  /// runtime, the model's first (pool.ts). A message sent to a model (`model`) starts one on that model instead, on any
  /// profile of the connect's workspace that runs it.
  /// Whether it is kept out of the lists (visibility.ts): decided as it is made where it waits for its tier anyway, else
  /// after, the session not waiting for it; false for one made by a person (no first message) or one joining a chat
  /// already there (`joins`), whose listing is never asked.
  async createSession(config: HubConfig, key: string, given: Connect, scope: "thread" | "all", message: InboundMessage | null, title: string | null, createdBy: string | null, joins = false): Promise<{ hidden: boolean | Promise<boolean> }> {
    const home = this.workspaces()[0] ?? null;
    const chosen = message?.model ?? null;
    const visibility = message === null || joins ? "show" : visibilityOf(given, false);
    // (an automatic run's: the tier its first message is, the connect's own run otherwise; its listing asked with it)
    const tiering = chosen === null && message !== null && given.bind.auto !== undefined;
    let hidden: boolean | Promise<boolean> = visibility === "hide";
    let connect = given;
    if (tiering) {
      const choice = await this.choseNew(key, { connect: given.id, ws: given.workspace ?? null, auto: given.bind.auto }, message!.text, true, visibility);
      connect = { ...given, bind: given.bind.auto!.tiers[choice.tier!.tier] };
      hidden = choice.hidden;
    } else if (visibility === "auto") {
      // (never failing: one left behind by a session not made after all is let be)
      hidden = this.choseNew(key, { connect: given.id, ws: given.workspace ?? null }, message!.text, false, visibility).then((c) => c.hidden, (error) => {
        log.warn("hub", "new session's listing not decided", { session: key, error: (error as Error).message });
        return false;
      });
    }
    const runtime = chosen === null ? connect.bind.runtime : runtimeNamed(chosen.runtime);
    if (runtime === null) throw new PermanentSessionError(`unknown runtime ${chosen?.runtime}`);
    const model = chosen === null ? (connect.bind.model ?? null) : chosen.model;
    const fits = chosen === null ? profilesFor(config, connect, home) : config.profiles.filter((p) => p.enabled !== false && p.runtimes.includes(runtime) && allowedIn(p, connect.workspace ?? null, home) && serves(p, model));
    if (fits.length === 0 && chosen !== null) throw new PermanentSessionError(tr(stationLang(), "station.session.noProfileForModel", { model: model ?? runtimeTitle(runtime), runtime: runtimeTitle(runtime) }));
    if (fits.length === 0 && profilesFor(config, connect).length > 0) throw new PermanentSessionError(tr(stationLang(), "station.session.noProfileHere", { runtime: runtimeTitle(connect.bind.runtime) }));
    const useBind = chosen === null || (runtime === "acp" && connect.bind.runtime === "acp");
    const boundIds = !useBind ? null : connect.bind.profiles?.length ? connect.bind.profiles : connect.bind.profile === undefined ? null : [connect.bind.profile];
    const boundFits = boundIds !== null ? fits.filter((p) => boundIds.includes(p.id) && serves(p, model)) : [];
    if (runtime === "acp" && (boundIds?.length !== 1 || boundFits.length !== 1 ||
        (connect.bind.profile !== undefined && connect.bind.profile !== boundIds[0]))) {
      throw new PermanentSessionError("The ACP connect must bind one enabled profile that serves its model in the home workspace");
    }
    const savedProfiles = boundFits.length > 0 ? boundFits.map((p) => p.id) : null;
    const profile = boundFits.length === 1 ? boundFits[0]! : this.accounts.pick(boundFits.length > 0 ? boundFits : fits, model, false, { newChat: runtime });
    const roomDir = sessionRoomDirOf(
      config.dataDir,
      key,
      scope === "thread" && message ? { connect: connect.id, channel: message.channel, threadTs: message.threadTs } : null,
    );
    if (roomDir === null) throw new Error(`unsafe session room directory for key ${key}`);
    const workspace = join(roomDir, "workspace");
    await Promise.all([mkdir(workspace, { recursive: true }), mkdir(join(config.dataDir, "repos"), { recursive: true })]);
    // (made meanwhile by what was waiting on the same key: as it is)
    if (this.store.getSession(key) !== null) return { hidden: false };
    const now = this.now();
    this.store.insertSession({
      key,
      connect: connect.id,
      scope,
      title,
      createdBy,
      runtime,
      profile: profile.id,
      profilePinned: savedProfiles?.length === 1,
      profiles: savedProfiles,
      model,
      effort: chosen === null ? (connect.bind.effort ?? null) : null,
      fast: null,
      workspace,
      cwd: null,
      runtimeSessionId: null,
      token: newToken(),
      createdAt: now,
      lastActiveAt: now,
      ws: connect.workspace ?? null,
      toldNotes: latestNote({ projectsOn: this.deps.projectsOn?.() ?? true }),
    });
    log.info("hub", "session created", { session: key, connect: connect.id, scope, runtime, model: model ?? "", profile: profile.id });
    const pool = boundFits.length > 0 ? boundFits : fits;
    if (boundFits.length !== 1 && billedPerUse(profile) && pool.some((p) => !billedPerUse(p))) {
      this.noteBilledFallback({ session: key, workspace: connect.workspace ?? null, runtime, profile });
    }
    // (wrapped: an async function's promise would wait for one given back bare)
    return { hidden };
  }

  /// How to ask decision model `model` now for a connect of workspace `ws`: on the first profile that workspace may use,
  /// usable now and with that model verified (none: no such profile).
  decisionTransport(model: string, ws: string | null) {
    const read = this.accounts.healthReader();
    const allowed = this.profilesIn(ws).filter((p) => usable(read(p.id)));
    return decisionTransport(allowed, (p) => read(p.id)?.check?.decision as Capability | undefined, model);
  }

  /// A new session's tier (`tier`: its connect runs by tiers) and listing from its first message `text`, one request of
  /// one decision model (visibility.ts `chooseNew`): its automatic run's, else the first its workspace's profiles have
  /// verified now. `medium` and shown where none answers in time.
  async choseNew(key: string, of: { connect: string; ws: string | null; auto?: AutoBind }, text: string, tier: boolean, visibility: DefaultVisibility): Promise<NewChoice> {
    let ask: ReturnType<typeof askOf>;
    try {
      const model = of.auto?.decisionModel ?? (visibility === "auto" ? this.firstDecisionModel(of.ws) : undefined);
      ask = model === undefined ? undefined : askOf(this.decisionTransport(model, of.ws));
    } catch (error) {
      log.warn("hub", "no decision model for a new session", { session: key, error: (error as Error).message });
      ask = undefined;
    }
    const choice = await chooseNew(text, { tier, visibility }, ask, this.clock);
    log.info("hub", "new session decided", {
      session: key,
      connect: of.connect,
      ...(choice.tier ? { tier: choice.tier.tier, ...(choice.tier.decided ? {} : { fallback: choice.tier.why }) } : {}),
      ...(choice.listed ? { hidden: choice.hidden, ...(choice.listed.decided ? {} : { listedFallback: choice.listed.why ?? "" }) } : {}),
    });
    return choice;
  }

  /// The first decision model a profile workspace `ws` may use, usable now, has verified (model-tiers.ts).
  firstDecisionModel(ws: string | null): string | undefined {
    const read = this.accounts.healthReader();
    const allowed = this.profilesIn(ws).filter((p) => usable(read(p.id)));
    return firstDecisionModel(allowed, (p) => read(p.id)?.check?.decision as Capability | undefined);
  }


  /// Reports an automatic fallback to a billed-per-use profile unless the session was handed over.
  noteBilledFallback(info: BilledFallback): void {
    if (!this.handedOver(info.session)) this.onBilledFallback?.(info);
  }

  /// Wakes queued sessions waiting on per-account concurrency caps.
  drainCapQueue() {
    this.actorsProgram?.drainCapQueue();
  }

  /// Wires cross-station account concurrency coordination (`Sharing`).
  setModelServers(servers: ModelServers | null) {
    this.modelServers = servers;
  }

  /// How many sessions have a process on model server `id` now: those started on it (or opening on it) whose process
  /// is not cold. A warm one counts: its process may ask its model with no turn of the station's (a background task
  /// ending), and the server lets go of its model's memory by itself while nothing asks.
  modelServerUsers(id: string): number {
    let users = 0;
    for (const [key, server] of this.servedSessions) {
      if (server !== id) continue;
      const actor = this.actors.get(key);
      if (actor !== undefined && (actor.processState() !== "cold" || actor.isOpening())) users++;
    }
    return users;
  }

  /// Model server `id` listens at another address than the sessions on it were started with: each one's process ends now
  /// if idle, else before its next turn, and starts again with the new one.
  modelServerMoved(id: string) {
    for (const [key, server] of this.servedSessions) {
      if (server === id) void this.changed(key, true).catch((error) => log.warn("hub", "a session on a model server that moved was not started again", { session: key, error: (error as Error).message }));
    }
  }

  /// A session's process changed (started, went idle, ended): the servers look again at who uses them (a session whose
  /// process is gone stays its server's by name until it opens elsewhere, counting for nothing meanwhile). Nothing for a
  /// station with no session on a model server.
  private modelServerChange(key: string) {
    if (this.modelServers === null || this.servedSessions.size === 0) return;
    if (!this.actors.has(key)) this.servedSessions.delete(key);
    this.modelServers.used();
  }

  /// `profile` for a session opening on it: one on a model server of this station's waits for the server (started if
  /// it is not running) and is given its address; what the server says of a start that failed is the open's failure.
  private async served<P extends RunOn>(key: string, profile: P): Promise<P> {
    const server = servedBy(profile);
    if (server === undefined) {
      if (this.servedSessions.delete(key)) this.modelServers?.used();
      return profile;
    }
    if (this.modelServers === null) throw new Error(`session ${key}: this station runs no model server`);
    this.servedSessions.set(key, server);
    try {
      return servedAt(profile, await this.modelServers.ensure(server, profile.model));
    } catch (error) {
      this.servedSessions.delete(key);
      this.releaseClaim(key);
      this.modelServers.used();
      throw error;
    }
  }

  /// `profile` for a process already on it (taken up, or taking a change in place): its server's address as it is.
  private servedNow<P extends Profile>(profile: P): P {
    const server = servedBy(profile);
    const address = server === undefined ? undefined : this.modelServers?.address(server);
    return address === undefined ? profile : servedAt(profile, address);
  }

  setSlotCoordinator(coordinator: SlotCoordinator | null) {
    this.slotCoordinator = coordinator;
  }

  private activeProfileEntries(except?: string): [string, string][] {
    const out = new Map<string, string>();
    for (const a of this.actors.values()) {
      if (a.key === except || a.processState() !== "running") continue;
      // (one that began running without telling the hub, its runtime busy alone, is read once)
      let profile = this.runningProfiles.get(a.key);
      if (profile === undefined) {
        profile = this.store.getSession(a.key)?.profile ?? undefined;
        if (profile) this.runningProfiles.set(a.key, profile);
      }
      if (profile) out.set(a.key, profile);
    }
    for (const [key, profile] of this.inFlightClaims) {
      if (key === except || out.has(key)) continue;
      out.set(key, profile);
    }
    return [...out.entries()];
  }

  /// Count of locally active sessions on this station whose profile maps to canonical `accountKey`.
  localActiveForAccount(accountKey: string): number {
    let count = 0;
    for (const [, profile] of this.activeProfileEntries()) {
      if (this.accounts.accountKeyOf(profile) === accountKey) count++;
    }
    return count;
  }

  /// Session `key`'s processes of `runtime` on `ranOn` kept missing the station's tools (accounts.ts `toolsUnreachable`):
  /// the profile left and the one taken when it moved. Not moved (kept to its profile, or none other can run it), its
  /// chat is told why and what to do, once in TOOLS_OUT_TOLD_MS, so a chat asked again and again is not told each time.
  private async toolsUnreachable(key: string, ranOn: string | null, runtime: string): Promise<[string, string] | null> {
    const moved = this.accounts.toolsUnreachable(key, typeof ranOn === "string" && ranOn !== "" ? ranOn : null, runtime);
    if (moved) return moved;
    const now = this.now();
    for (const [k, at] of this.#toolsOutTold) if (now - at >= TOOLS_OUT_TOLD_MS) this.#toolsOutTold.delete(k);
    if (this.#toolsOutTold.has(key)) return null;
    this.#toolsOutTold.set(key, now);
    const row = this.store.getSession(key);
    const profile = row ? (this.accounts.profile(row.profile)?.name ?? row.profile) : (ranOn ?? "");
    const kind = runtimeNamed(runtime);
    const said = code("station.notice.toolsOutOfReach", { runtime: kind ? runtimeTitle(kind) : runtime, profile });
    await postNotice(this.deps, key, `⚠️ ${render(said)}`, null, null, undefined, undefined, failedCode(said));
    return null;
  }

  private notifyMoved(key: string, was: SessionRow) {
    const now = this.store.getSession(key);
    // (one handed to another station as this one was retired says nothing here: it goes on there)
    if (!now || this.handedOver(key)) return;
    if (now.profile !== was.profile && !this.accounts.sameAccount(was.profile, now.profile)) {
      this.#overageTold.delete(key);
    }
    const named = (id: string) => {
      const name = this.accounts.profile(id)?.name;
      return typeof name === "string" ? name : null;
    };
    const change = { was: runShown(was, named), now: runShown(now, named) };
    // Initial selection can include a local prewarm. Imported transcripts already have a conversation.
    if (
      !was.profilePinned &&
      !runChanged(change) &&
      !was.cwd &&
      (was.runtimeSessionId === null
        ? this.store.runtimeSessions(key).length === 0
        : !this.store.hasTurns(key) && this.store.ranOn(key, was.runtimeSessionId) === was.profile)
    ) {
      return;
    }
    const p: Promise<void> = this.actor(now)
      .runChanged(change)
      .catch(() => {})
      .finally(() => {
        if (this.#pendingMoveNotice.get(key) === p) this.#pendingMoveNotice.delete(key);
      });
    this.#pendingMoveNotice.set(key, p);
  }

  /// Posts a one-time notice in `key`'s chat when its subscription profile enters overage-credit spending.
  async noteOverageCredits(key: string, knownRow?: SessionRow | null): Promise<void> {
    const row = knownRow !== undefined ? knownRow : this.store.getSession(key);
    if (!row || !row.profile) return;
    if (this.#overageTold.has(key)) {
      const curAcct = this.accounts.accountKeyOf(row.profile);
      const prev = this.#overageTold.get(key);
      if (prev !== undefined && !prev.startsWith(`${curAcct}\0`)) {
        this.#overageTold.delete(key);
      }
    }
    const info = this.accounts.overageNoticeOf(row);
    if (!info) {
      if (this.#overageTold.has(key) && this.accounts.isWithinWindows(row.profile)) this.#overageTold.delete(key);
      return;
    }
    const sig = `${info.accountKey}\0${info.epochKey}`;
    if (this.#overageTold.get(key) === sig) return;
    if (this.handedOver(key)) return;
    const latest = this.store.latestThread(key);
    if (!latest) return;
    // Wait for any in-flight `已切换账号` notice so account switch always precedes the overage-credits notice.
    const pendingMove = this.#pendingMoveNotice.get(key);
    if (pendingMove) {
      if (this.#overageTold.get(key) === sig) return;
      this.#overageTold.set(key, sig);
      await pendingMove;
      if (this.handedOver(key)) return;
      if (this.store.hasOverageNoticeSince(key, latest.thread.id, info.sameAccountIds, info.sinceMs)) return;
      const said = overageCreditsCode(info.profileName, info.credits);
      const posted = await postNotice(this.deps, key, render(said), info.profileId, null, undefined, undefined, said);
      if (!posted && this.#overageTold.get(key) === sig) this.#overageTold.delete(key);
      return;
    }
    if (this.store.hasOverageNoticeSince(key, latest.thread.id, info.sameAccountIds, info.sinceMs)) {
      this.#overageTold.set(key, sig);
      return;
    }
    this.#overageTold.set(key, sig);
    const said = overageCreditsCode(info.profileName, info.credits);
    const posted = await postNotice(this.deps, key, render(said), info.profileId, null, undefined, undefined, said);
    if (!posted && this.#overageTold.get(key) === sig) this.#overageTold.delete(key);
  }

  /// The profile `key` counts against now (running, else holding an in-flight claim).
  private effectiveProfile(key: string): string | undefined {
    return this.runningProfiles.get(key) ?? this.inFlightClaims.get(key);
  }

  /// Tells the coordinator of the accounts whose local active count `key` moved between (none when it did not).
  private activeMoved(prev: string | undefined, next: string | undefined) {
    if (prev === next || !this.slotCoordinator) return;
    const keys = new Set<string>();
    for (const p of [prev, next]) if (p !== undefined) keys.add(this.accounts.accountKeyOf(p));
    this.slotCoordinator.localActiveChanged(keys);
  }

  /// Drops `key`'s in-flight claim (its open given up or refused), telling the coordinator if that moved a count.
  private dropInFlight(key: string) {
    const prev = this.effectiveProfile(key);
    this.inFlightClaims.delete(key);
    this.activeMoved(prev, this.effectiveProfile(key));
  }

  /// Releases any in-flight or borrowed concurrency slot for `key` when an open/start fails or aborts.
  private releaseClaim(key: string) {
    const prev = this.effectiveProfile(key);
    this.inFlightClaims.delete(key);
    const actor = this.actors.get(key);
    const running = actor !== undefined && actor.processState() === "running";
    if (!running) {
      this.runningProfiles.delete(key);
      this.slotCoordinator?.releaseBorrowedSlot(key);
    }
    this.activeMoved(prev, this.effectiveProfile(key));
  }

  /// Reconciles local in-flight claims, borrowed host slots, and hosted-profile pushes after an actor state change or a
  /// change of its session's row (`knownRow`, as the store just said it: null once removed). Called for every session
  /// write, so one that holds nothing returns at once, and the coordinator is told only when what `key` counts against
  /// changed.
  private syncActiveSlots(key: string, knownRow?: SessionRow | null) {
    const actor = this.actors.get(key);
    const running = actor !== undefined && actor.processState() === "running";
    const prevRunning = this.runningProfiles.get(key);
    const prevInFlight = this.inFlightClaims.get(key);
    const hasBorrowed = this.slotCoordinator?.hasBorrowedSlot(key) ?? false;
    if (!running && prevRunning === undefined && prevInFlight === undefined && !hasBorrowed) return;
    const prev = prevRunning ?? prevInFlight;
    const opening = actor !== undefined && actor.isOpening();
    if (running) {
      this.inFlightClaims.delete(key);
      // (its profile changes only by a write of its row, which comes here as `knownRow`: read only the first time, and
      // only for a coordinator, `activeProfileEntries` reading it otherwise as it is first counted)
      const profileId = knownRow !== undefined ? knownRow?.profile || undefined : prevRunning ?? (this.slotCoordinator ? this.store.getSession(key)?.profile || undefined : undefined);
      if (profileId) this.runningProfiles.set(key, profileId);
      else this.runningProfiles.delete(key);
      if (this.slotCoordinator && !hasBorrowed && profileId) {
        const profile = this.config().profiles.find((p) => p.id === profileId);
        if (profile && this.slotCoordinator.needsRemoteSlot(profile)) this.slotCoordinator.adoptBorrowedSlot(profile, key, this.store.getSession(key)?.ws ?? null);
      }
    } else {
      this.runningProfiles.delete(key);
      if (!opening && (actor === undefined || actor.settled())) {
        this.inFlightClaims.delete(key);
        this.slotCoordinator?.releaseBorrowedSlot(key);
      }
    }
    this.activeMoved(prev, this.effectiveProfile(key));
  }

  /// Run inside the same serial actor task that delivers the pending input. Reserve the slot before publishing
  /// a change, so a failed or late claim leaves the source profile, transcript and queue position untouched.
  private async reassignCap(key: string, thread: number, seq: number, ahead: number): Promise<boolean> {
    const actor = this.actors.get(key);
    const waiting = () => {
      if (!actor?.acceptsCapMove() || actor !== this.actors.get(key)) return null;
      const row = this.store.getSession(key);
      if (!row || row.running || row.archivedAt !== null || row.profilePinned || this.heldChats.has(key)) return null;
      const turn = this.store.latestTurnWithProfile(key);
      if (turn?.profile !== row.profile || !this.store.hasRunInContext(row) || turn.summary.outcome !== "failed" || turn.summary.detail !== "other: session_cap") return null;
      const about = turn.summary.about;
      if (!about || about.thread !== thread || about.seq !== seq) return null;
      const entry = this.store.getEntry(thread, seq);
      if (entry?.authorKind !== STATION_AUTHOR || entry.ts !== about.ts ||
          !capChoiceNotice(entry.noticeCode?.key)) return null;
      return { row, id: turn.id };
    };
    const initial = waiting();
    if (!initial) return false;
    const { row } = initial;
    const current = () => {
      const now = waiting();
      return now?.id === initial.id && now.row.profile === row.profile && now.row.runtime === row.runtime &&
        now.row.model === row.model && now.row.runtimeSessionId === row.runtimeSessionId ? now.row : null;
    };
    const coord = this.slotCoordinator;
    const source = this.accounts.profile(row.profile);
    // Drain a local opening in order. Only skip the switch if this chat can take a slot after earlier waiters.
    if (ahead >= 0 && source && !coord?.needsRemoteSlot(source) && this.accounts.accountMaxSessions(source.id) !== undefined &&
        this.accounts.underCap(source, key)) {
      const canResume = ahead === 0 || this.accounts.underCap(source, key, ahead);
      this.drainCapQueue();
      if (canResume) return false;
    }
    const rejected = new Set<string>();
    for (;;) {
      let live = current();
      if (!live) return false;
      const candidates = this.accounts.capAlternatives(live).filter((p) => !rejected.has(this.accounts.accountKeyOf(p.id)));
      if (candidates.length === 0) {
        const said = code("station.notice.accountCapChoiceUnavailable");
        const last = this.store.entriesBefore(thread, null, 1)[0];
        if (last?.authorKind === STATION_AUTHOR && last.noticeCode?.key === said.key) return false;
        await postNotice(this.deps, key, render(said), null, null, undefined, undefined, said);
        return false;
      }
      const target = this.accounts.pick(candidates, row.model, true, key);
      const account = this.accounts.accountKeyOf(target.id);
      const remote = coord?.needsRemoteSlot(target);
      this.inFlightClaims.set(key, target.id);
      let moved = false;
      try {
        if (remote && coord) {
          rejected.add(account);
          let grant;
          try {
            grant = await coord.claimBorrowedSlot(target, key, false, row.ws);
          } catch {
            continue;
          }
          if (!grant.ok || (grant.fallback && coord.needsRemoteSlot(target))) continue;
          live = current();
          if (!live) return false;
          if (!this.accounts.capAlternatives(live).some((p) => p.id === target.id && this.accounts.accountKeyOf(p.id) === account)) continue;
        } else {
          this.activeMoved(undefined, target.id);
        }
        // An imported id has no source row until its first open. Keep its owner for startsAfresh.
        if (live.runtimeSessionId) this.store.ranIn(key, live.runtimeSessionId, live.profile);
        this.store.setSessionProfile(key, target.id, false, live.profiles ?? null);
        moved = true;
        this.notifyMoved(key, row);
        return true;
      } finally {
        if (!moved) this.releaseClaim(key);
      }
    }
  }

  /// A borrowed count is a hint. Even a full snapshot may predate a release, but starting on that snapshot
  /// requires a real grant from the owner. No local fallback, forced admission or speculation on another account.
  private async claimWaitingSlot(row: SessionRow, profile: RunOn, coord: SlotCoordinator, full: AccountCapError): Promise<RunOn> {
    const key = row.key;
    const recent = this.fullAt.get(profile.id);
    if (recent && recent.cap === full.cap && recent.active === full.active && this.now() - recent.at < 5000) throw full;
    this.inFlightClaims.set(key, profile.id);
    let accepted = false;
    try {
      const grant = await coord.claimBorrowedSlot(profile, key, false, row.ws);
      if (!grant.ok || grant.fallback) {
        this.fullAt.set(profile.id, { active: full.active, cap: full.cap, at: this.now() });
        if (!grant.ok) throw this.accounts.waitingOn(row, grant.active, grant.cap, grant.protection);
        throw full;
      }
      this.fullAt.delete(profile.id);
      accepted = true;
      return profile;
    } finally {
      if (!accepted) this.releaseClaim(key);
    }
  }

  /// Select and claim a slot. Only chats without context can automatically reroute on a cap refusal.
  private async acquireRunOn(key: string, holding = false, across = false, forceCap = false): Promise<RunOn> {
    const coord = this.slotCoordinator;
    // Only a choice binds Retry to the original account. A legacy notice can be for an account its
    // session has yet to move to (a rate limit on A, waiting on B). Resolve this before any move.
    const queued = forceCap ? this.store.latestTurnWithProfile(key) : null;
    const about = queued?.summary.detail === "other: session_cap" ? queued.summary.about : null;
    const admission = about && capChoiceNotice(this.store.getEntry(about.thread, about.seq)?.noticeCode?.key)
      ? queued?.profile ?? false : forceCap;
    const forced = (profile: RunOn) => admission === true || admission === profile.id;
    // Started past the cap as a person asked: on that profile the cap never queues it again (`Store.capAdmitted`), its
    // later turns and a process opened again after it went idle alike.
    const admit = (profile: RunOn) => {
      // (a borrowed account whose host has not told its cap yet is let on too: its cap may come after)
      if (forced(profile) && !billedPerUse(profile) && (this.accounts.accountMaxSessions(profile.id) !== undefined || coord?.needsRemoteSlot(profile) === true)) this.store.admitOverCap(key, profile.id);
    };
    if (!coord) {
      const profile = this.accounts.runOn(key, holding, false, across, admission);
      if (!billedPerUse(profile) && this.accounts.accountMaxSessions(profile.id) !== undefined) {
        this.inFlightClaims.set(key, profile.id);
      }
      admit(profile);
      return profile;
    }
    const initialRow = this.store.getSession(key);
    if (!initialRow) throw new Error(`unknown session ${key}`);
    const rejectedCapped = new Set<string>();
    let lastReject: { profile: string; profileId: string; active: number; cap: number; protection: boolean } | null = null;
    const restoreInitial = () => {
      const cur = this.store.getSession(key);
      if (!cur) return;
      if (cur.runtime !== initialRow.runtime) {
        this.store.setSessionRuntime(key, initialRow.runtime, initialRow.profile, initialRow.profilePinned, initialRow.model, initialRow.effort, initialRow.fast, initialRow.context, initialRow.profiles ?? null);
        if (cur.runtimeSessionId !== initialRow.runtimeSessionId) this.store.setRuntimeSessionId(key, initialRow.runtimeSessionId);
      } else if (cur.profile !== initialRow.profile || cur.profilePinned !== initialRow.profilePinned || JSON.stringify(cur.profiles ?? null) !== JSON.stringify(initialRow.profiles ?? null)) {
        this.store.setSessionProfile(key, initialRow.profile, initialRow.profilePinned, initialRow.profiles ?? null);
      }
    };
    const maxAttempts = Math.max(1, this.config().profiles.length) + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let profile: RunOn;
      try {
        profile = this.accounts.runOn(key, holding, true, across, admission, rejectedCapped.size > 0 ? rejectedCapped : undefined);
      } catch (e) {
        this.dropInFlight(key);
        if (e instanceof AccountCapError && e.wait && e.profileId === initialRow.profile) {
          const own = this.accounts.profile(e.profileId);
          if (own && coord.needsRemoteSlot(own) && this.localActiveForAccount(e.wait.account) < e.cap) {
            return this.claimWaitingSlot(initialRow, own, coord, e);
          }
        }
        if (e instanceof AccountCapError && lastReject !== null && rejectedCapped.has(e.profileId) && e.active < lastReject.active) {
          throw new AccountCapError(lastReject.profile, lastReject.profileId, lastReject.active, lastReject.cap, lastReject.protection);
        }
        throw e;
      }
      if (!coord.needsRemoteSlot(profile)) {
        if (coord.hasBorrowedSlot(key)) coord.releaseBorrowedSlot(key);
        if (!billedPerUse(profile) && this.accounts.accountMaxSessions(profile.id) !== undefined) {
          const prev = this.effectiveProfile(key);
          this.inFlightClaims.set(key, profile.id);
          this.activeMoved(prev, this.effectiveProfile(key));
        }
        this.finishRunOnNotice(key, initialRow, profile);
        admit(profile);
        return profile;
      }
      // A switch claimed by reassignCap (or by the warm agent's profile check) already owns this slot.
      if (this.inFlightClaims.get(key) === profile.id && coord.hasBorrowedSlot(key)) return profile;
      this.fullAt.delete(profile.id);
      const force = forced(profile) || holding || initialRow.profilePinned || this.store.capAdmitted(key) === profile.id;
      this.inFlightClaims.set(key, profile.id);
      let claimed: SlotClaimResult;
      try {
        claimed = await coord.claimBorrowedSlot(profile, key, force, initialRow.ws);
      } catch (e) {
        this.dropInFlight(key);
        restoreInitial();
        throw e;
      }
      if (claimed.ok) {
        if (claimed.fallback && !force && profile.id === initialRow.profile) {
          const last = this.store.latestTurnWithProfile(key);
          // A timeout cannot wake a queued turn. An explicit legacy reply still needs room now.
          if (last?.profile === profile.id && last.summary.detail === "other: session_cap" && last.summary.outcome === "failed" &&
              (coord.needsRemoteSlot(profile) || !this.accounts.underCap(profile, key))) {
            this.releaseClaim(key);
            const cap = this.accounts.accountMaxSessions(profile.id) ?? 1;
            throw this.accounts.waitingOn(initialRow, cap, cap, this.accounts.accountInProtection(profile.id));
          }
        }
        this.finishRunOnNotice(key, initialRow, profile);
        admit(profile);
        return profile;
      }
      this.dropInFlight(key);
      restoreInitial();
      if (profile.id === initialRow.profile && !force && this.store.hasRunInContext(initialRow)) {
        this.fullAt.set(profile.id, { active: claimed.active, cap: claimed.cap, at: this.now() });
        throw this.accounts.waitingOn(initialRow, claimed.active, claimed.cap, claimed.protection);
      }
      rejectedCapped.add(profile.id);
      lastReject = { profile: profile.name, profileId: profile.id, active: claimed.active, cap: claimed.cap, protection: claimed.protection };
    }
    if (lastReject) throw new AccountCapError(lastReject.profile, lastReject.profileId, lastReject.active, lastReject.cap, lastReject.protection);
    throw new Error(`session ${key}: could not acquire profile`);
  }

  private finishRunOnNotice(key: string, initialRow: SessionRow, next: RunOn) {
    if (next.id === initialRow.profile) return;
    this.notifyMoved(key, initialRow);
    const profiles = this.config().profiles;
    const prev = profiles.find((p) => p.id === initialRow.profile);
    const runtime = runtimeNamed(this.store.getSession(key)?.runtime ?? initialRow.runtime);
    if (runtime && billedPerUse(next) && (!prev || !billedPerUse(prev)) && profiles.some((p) => p.runtimes.includes(runtime) && !billedPerUse(p))) {
      this.noteBilledFallback({ session: key, workspace: initialRow.ws ?? null, runtime, profile: next });
    }
  }

  /// The program its actors run in, the station's jobs too (jobs/jobs.ts), started for its first use (none: not built
  /// here).
  program(): ActorsProgram | null {
    if (this.actorsProgram === undefined) {
      this.actorsProgram = ActorsProgram.open(this.config().dataDir, this.clock, this.store);
    }
    return this.actorsProgram;
  }

  /// The session's actor, made on first use.
  actor(row: SessionRow): Actor {
    const existing = this.actors.get(row.key);
    if (existing) return existing;
    const runtime = runtimeNamed(row.runtime);
    if (!runtime) throw new Error(`session ${row.key} runs an unknown runtime ${row.runtime}`);
    const program = this.program();
    // (the program is built for every system the station runs on: a checkout that did not build it cannot run a session)
    if (program === null) throw new Error("the station's reader is not built here (pion/station/scripts/build.sh): no session can run");
    const actor = program.actor(row.key, runtime, this.deps, () => {
      this.syncActiveSlots(row.key);
      this.modelServerChange(row.key);
    });
    if (this.#drainingForHandover) actor.beginHandover(() => this.abortedHandoverOpens.add(actor.key));
    this.actors.set(row.key, actor);
    return actor;
  }

  /// Takes a session's actor out (deleted).
  dropActor(key: string): Actor | undefined {
    const actor = this.actors.get(key);
    this.actors.delete(key);
    const deadline = this.deadlines.get(key);
    if (deadline) this.interrupt(deadline);
    this.deadlines.delete(key);
    const prev = this.effectiveProfile(key);
    this.inFlightClaims.delete(key);
    this.runningProfiles.delete(key);
    this.slotCoordinator?.releaseBorrowedSlot(key);
    this.activeMoved(prev, undefined);
    return actor;
  }

  private sessionDriver(runtime: string): AgentDriver {
    const driver = this.drivers.get(runtime);
    if (!driver) throw new Error(`no ${runtime} driver`);
    return driver;
  }

  /// What a session needs of the station (SessionDeps).
  private sessionDeps(): SessionDeps {
    return {
      store: this.store,
      emitTrace: (payload) => recordTracePayload(this.options.traces?.(), payload),
      // (its workspace's agent home made first where it is a joined one's not made yet: its memory and skills)
      linkSkills: async (row, person = "") => {
        await workspaceAgentHome(this.config().agentHome, this.wsOf(row.key), this.workspaces()[0] ?? null);
        return this.skillsLinker ? this.skillsLinker(row, person) : linkSkills(row, this.deps, person);
      },
      sessionSkills: async (key) => (await skillsForSession(this, key)).resolved,
      moving: (key) => this.store.chatWrites.moving(key),
      pendingDeliveries: async (key, signal) => this.pendingDeliveries
        ? this.pendingDeliveries(key, signal) : this.store.pendingMessages(key),
      deliveryCardState: async (thread, n, signal) => {
        if (this.deliveryCardState) return this.deliveryCardState(thread, n, signal);
        const ended = this.store.cardEndedByMessage(thread, n);
        if (ended === null) return null;
        const current = this.store.pendingCard(thread)?.[0] ?? null;
        return { ended: { author: ended[0].author, ts: ended[0].ts }, card: ended[1],
          current: current === null ? null : { ts: current.ts } };
      },
      preparePostsAfter: (messages, signal) => {
        if (!this.preparePostsAfter) throw new Error("post block builder unavailable");
        return this.preparePostsAfter(messages, signal);
      },
      prepareWidgetSources: (threads, signal) => {
        if (!this.prepareWidgetSources) throw new Error("widget source builder unavailable");
        return this.prepareWidgetSources(threads, signal);
      },
      chat: (connect) => this.chatOf(connect),
      driver: (runtime) => this.sessionDriver(runtime),
      reassignCap: (key, thread, seq, ahead) => this.reassignCap(key, thread, seq, ahead),
      runOn: (key, holding, across, forceCap) => this.servedNow(this.accounts.runOn(key, holding, false, across, forceCap)),
      acquireRunOn: async (key, holding, across, forceCap) => this.served(key, await this.acquireRunOn(key, holding, across, forceCap)),
      // (what the actor is handed is the driver's view of a profile; the pool's own is the account's)
      keyReady: (profile) => this.accounts.keyReady(profile as Profile),
      releaseClaim: (key) => this.releaseClaim(key),
      spend: (key, ranOn, model, message, reason, tried) =>
        reason === "model_unsupported"
          ? this.accounts.modelUnsupported(key, ranOn, Array.isArray(tried) ? tried.filter((t): t is string => typeof t === "string") : [])
          : this.accounts.spend(key, ranOn, model, typeof message === "string" ? message : ""),
      turnSucceeded: (key, profile, model, startedAt) => this.accounts.noteTurnSucceeded(key, profile === undefined ? undefined : { profile, model: model ?? null, startedAt }),
      refillsAt: (key) => this.accounts.refillsAt(key),
      recheck: (profile, force, reason) => this.accounts.recheck(profile, force === true, typeof reason === "string" ? reason : undefined),
      canAuthRetry: (key, failedProfile, tried) => this.accounts.canAuthRetry(key, failedProfile, Array.isArray(tried) ? tried.filter((t): t is string => typeof t === "string") : []),
      limitAfter: (profile, model) => this.accounts.limitAfter(profile, model),
      toolsUnreachable: (key, ranOn, runtime) => this.toolsUnreachable(key, ranOn, runtime),
      noteOverageCredits: (key, knownRow) => this.noteOverageCredits(key, knownRow),
      mcpUrl: () => (typeof this.options.mcpUrl === "string" ? this.options.mcpUrl : this.options.mcpUrl()),
      ...(this.options.mcpServersFor ? { mcpServersFor: this.options.mcpServersFor } : {}),
      ...(this.options.toolsHeard ? { toolsHeard: this.options.toolsHeard } : {}),
      reposDir: () => this.reposDir(),
      siteInstructions: () => this.options.siteInstructions ?? "",
      extraInstructions: (key) => this.extraInstructionsReader?.(key) ?? "",
      hostIsolated: (key) => this.hostIsolatedReader?.(key) ?? false,
      channelPromptText: (key, msgId) => {
        if (!key.startsWith("channel:") || msgId === "") return null;
        try {
          const row = this.store.db
            .prepare("SELECT prompt_text FROM cloud_channel_inbound WHERE id = ?1 AND chat_key = ?2 LIMIT 1")
            .get(msgId, key) as { prompt_text?: string } | undefined;
          return typeof row?.prompt_text === "string" && row.prompt_text !== "" ? row.prompt_text : null;
        } catch {
          return null;
        }
      },
      moveOn: () => this.options.moveOn?.() ?? true,
      projectsOn: () => this.projectsOn(),
      homeWorkspace: () => this.homeWorkspace(),
      starterEmail: (key) => this.#askStarterEmail(key),
      gitIdentity: (person, key) => resolveSessionGitIdentity(this.config().dataDir, this.wsOf(key ?? null), person),
      untoldProjects: (key) => formatWorkspaceProjectsDelta(this, key, this.projectsTold),
      ownName: () => {
        const me = this.options.station?.() ?? null;
        return me === null ? "" : (this.options.stationName?.(me) ?? "");
      },
      memoryPath: (key) => agentHomePaths(workspaceAgentHomePath(this.config().agentHome, this.wsOf(key), this.workspaces()[0] ?? null))[0],
      commaMemory: (key) => this.commaMemory(key),
      maxNudges: () => this.config().maxNudges,
      untitled: (key) => (this.config().askToName ? untitledChat(this, key) : null),
      backgroundOnMessage: (key) => {
        const row = this.store.getSession(key);
        if (!row) return true;
        return this.config().profiles.find((p) => p.id === row.profile)?.backgroundOnMessage ?? true;
      },
      live: this.live,
      startsAfresh: (key, id, to, was) => startsAfresh(this, key, id, to, was),
      cleared: (key, readBack) => toldCleared(this, key, readBack),
      coldAfresh: (key, now) => goesAfresh(this, key, now),
      resumeLost: (key) => toldResumeLost(this, key),
      longChat: (key) => toldLongChat(this, key),
      carrySubagents: (from, to, on, ids) => carrySubagents(this, from, to, on, ids),
      ranIn: (key, id, profile) => this.store.ranIn(key, id, profile),
      idle: (key) => this.idleNow(key),
      archiveIsCold: async (key) => this.restores.has(key) || this.cloudArchive?.evicted(this.store.conversationOf(key)) === true || (await this.cold.isCold(key)),
      restoreArchive: async (key) => {
        await this.waitRestore(key);
        // (what its cloud archive holds first, however it came to be shown again: a runtime never resumes without
        // what it ran by; one that cannot be brought back keeps it from starting, its reason said)
        await this.cloudHere(key);
        if (await this.cold.isCold(key)) await this.cold.restore(key);
      },
      cleanArchive: (key) => this.cold.pack(key),
      held: (key) => this.holdsNow.size > 0 || this.heldChats.has(key) || !this.inAWorkspace(key),
      stoppedNotice: (key, coded) => {
        const n = this.stoppedNotice(key);
        return n === null ? null : coded === true ? n : n.text;
      },
      stopJobs: async (key) => {
        const jobs = this.jobs;
        if (!jobs) return;
        for (const id of this.store.runningWaitJobIds(key)) {
          try {
            await jobs.stop(id);
            log.info("hub", "job stopped with its session's wait", { session: key, job: id });
          } catch (error) {
            log.warn("hub", "job not stopped", { session: key, job: id, error: (error as Error).message });
          }
        }
      },
      endJobs: (key) => this.endJobs(key),
      settled: (key, state, words) => {
        if (state === "all_done" || state === "need_human") this.accounts.toolsReached(key);
        // (a chat its connect hid, asking a person now: shown again, never missed in 待处理)
        if (state === "need_human") this.store.surfaceAsked(key);
        return settled(this, key, state, words);
      },
      toolStatus,
      pageOf: (key) => this.link(key),
      places: this.places,
      runtimeMissing: (runtime) => this.runtimeMissing(runtime),
      nextTs: () => this.nextTs(),
      clock: this.clock,
    };
  }
}

/// How long a new chat's rows say the key its client gave it: long past its answer.
export const CLIENT_KEY_KEPT_MS = 10 * 60 * 1000;

export function connectOf(config: HubConfig, id: string): Connect {
  const connect = config.connects.find((c) => c.id === id);
  if (!connect) throw new Error(`unknown connect ${id}`);
  return connect;
}

/// Strip item field values and usernames from an undelivered password-manager approval notice
/// before writing `run/handover.json`, so no password item values touch disk across restart.
export function redactPasswordNoticeForHandover(text: string): string {
  const lines = text.split("\n");
  const head = lines[0] ?? "";
  if (!head.startsWith("Password manager request ") || !head.includes(" was approved")) {
    return text;
  }
  let stripped = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (line.startsWith("Field ") || line.startsWith("Username in ")) {
      stripped = true;
      continue;
    }
    kept.push(line);
  }
  if (stripped) {
    kept.push("Note: item username and custom field values were omitted from this handover notice across station restart.");
  }
  return kept.join("\n");
}
