// This station's copies as the station keeps them going (replica/AGENTS.md), on its main thread: what the store says
// changed gathered and handed to the export's thread (runner.ts) a moment later, what it wrote brought to the stations
// that keep this one's copies, the copies this station keeps of others handed over where they are not its to keep any
// more, and a lost station's copy brought back into a new one (restore.ts). Nothing here reads stillfail.db; what it does
// on this thread is a few messages per change and the files' bytes passed to the mesh as they are read.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type DiskTier, nextDiskLowPaused } from "../ops/disk.ts";
import { log } from "../ops/log.ts";
import { type Fibers, wall } from "../ops/fibers.ts";
import type { Store } from "../store/store.ts";
import { type LiveStamp, StaleExport, liveStamp, openLive } from "./live-access.ts";
import { levelLive } from "./live-publish.ts";
import { retireFormerLive } from "./live-retire-former.ts";
import { liveGenerations, liveOrigins, liveRestore } from "./live-restore.ts";
import type { StoreChange } from "../store/rows.ts";
import { type Places, type Told, nothingTold } from "./export.ts";
import { BATCH, GEN, HASH, type Head, STATION, VERSION, WORKSPACE, asHead, genMade } from "./format.ts";
import { loadLocalTranscriptFiles, loadTranscriptManifest, readStreamBounded } from "./manifest.ts";
import { FolderPlace, type Held, type Known, type Levelled, type Place, handOver, holdsAllLogical, level } from "./places.ts";
import { type Ask, COPIES, MOST, PeerPlace, REPLICA_ENCODINGS, REPLICA_HEADS, keepers, ranked, serve } from "./peers.ts";
import { CHECK_BYTES, guardBytes, LAN_ONLY, REUSE_ONLY, NoLink, NotLan, Refused, type Rtt, bytesOf, withBytes } from "../mesh/bus.ts";
import { Pace, bytesPerSecond } from "./pace.ts";
import { type SentPurpose, SentMinutes, countedAsk, sentKind } from "./sent.ts";
import { readBytes } from "../mesh/files.ts";
import type { Traces } from "../mesh/traces.ts";
import { NotEmpty, type LiveRestoreSource, type Outcome, type Ready, copyDir, outcomeFile, readyFile } from "./restore.ts";
import type { Runner, WorkPassed } from "./runner.ts";
import { type BackupView, type NormalizedBackupConfig, type NormalizedS3Target, buildBackupView } from "./backup-config.ts";
import { type S3ClientOptions, S3HttpError, S3Place } from "./s3.ts";
import { CHAT_READ_TIMEOUT, type ChatCopy, type ChatReading, newestWhole, readChatSoon } from "./chat.ts";

const DEFAULT_BACKUP: NormalizedBackupConfig = { mode: "auto", stations: [], acceptOthers: true, s3: [] };
export type RestoreFrom = { station: string } | { s3: string };

/// What the store says is gathered this long before the export's thread is told (a burst of changes, one pass).
export const GATHER_MS = 1_000;
/// Minimum interval between consecutive successful peer keeper syncs during continuous write bursts when wire `head.json`
/// is large (`>= PEER_LEVEL_COALESCE_BYTES`; idle stations and small heads still sync immediately after `GATHER_MS`, and
/// `settle()` / `now: true` flush without waiting).
export const PEER_LEVEL_MIN_MS = 15_000;
export const S3_LEVEL_MIN_MS = 60_000;
export const PEER_LEVEL_COALESCE_BYTES = 16 * 1024;

/// A head is never changed once made (a pass makes a new one), so its estimate is worked out once: each keeper's check
/// asked it again, walking every file's key.
const peerHeadBytes = new WeakMap<object, number>();

export function estimatedPeerHeadBytes(head: Head): number {
  const kept = peerHeadBytes.get(head);
  if (kept !== undefined) return kept;
  let bytes: number;
  if (head.transcriptManifest !== undefined) bytes = PEER_LEVEL_COALESCE_BYTES;
  else {
    const tfCount = head.transcriptFiles !== undefined ? Object.keys(head.transcriptFiles).length : 0;
    bytes = Object.keys(head.files).length * 76 + tfCount * 76 + head.batches.length * 48 + head.runs.length * 48 + 256;
  }
  peerHeadBytes.set(head, bytes);
  return bytes;
}
/// Transcript scans are debounced separately so chat sync stays sub-second while active turns write transcripts.
export const TRANSCRIPT_GATHER_MS = 30_000;
/// A place that could not be brought level is tried again after this, twice as long each time, up to RETRY_MOST_MS.
export const RETRY_MS = 5_000;
export const RETRY_MOST_MS = 10 * 60_000;
/// A station's refusal to take copies (`acceptOthers` off, or its disk low): it is left out until it says otherwise.
const refusesCopies = (e: unknown): boolean => e instanceof Refused && /not accepting copies|disk is low/i.test(e.message);
/// How long a station found not reached directly on the local network is left out of the places for copies
/// (`#targets`, `#handOver`) before it is tried again: NOT_LAN_FIRST_MS the first time, twice as long each time it is
/// still found so, up to NOT_LAN_MS; once a copy's ask goes to it, it starts over. A connection's path turns direct
/// a moment after it opens, or not at all within LAN_WAIT_MS while a station starts: one such ask is no reason to go
/// without its copies for long. A try costs a dial and nothing of the copy.
export const NOT_LAN_FIRST_MS = 10_000;
export const NOT_LAN_MS = 10 * 60_000;
/// Quiet period after the last incoming `replica.put`/`replica.drop` before handing over and removing a non-keeper copy.
export const HANDOVER_QUIET_MS = 15_000;
/// How many sets of keepers a kept copy's handover retries are kept by (`#handBackoffSets`).
const HAND_BACKOFF_SETS_CAP = 16;
/// How often at most the station's settings are told the copies went further (a pass a second while agents work);
/// what went wrong or came right, at once; a restore's progress, every second.
export const TELL_MS = 30_000;
export const TELL_RESTORE_MS = 1_000;

/// Where the stations this one keeps copies of are kept, and which station this one was (it took a lost one's place).
export const keptDir = (data: string) => join(data, "replicas");
export const formerlyFile = (data: string) => join(data, "replica", "formerly.json");
export const historyFile = (data: string) => join(data, "replica", "history.json");
export const HISTORY_MAX = 50;

export type BackupRecord = {
  id: string;
  at: number;
  kind: "sync" | "restore";
  targetKind: "station" | "s3";
  target: string;
  targetName: string;
  status: "ok" | "error";
  chats: number;
  messages: number;
  batches: number;
  bytes: number;
  reason: RestoreReason | null;
  error: string | null;
};

const VALID_REASONS = new Set<string>(["offline", "old", "error", "gone", "notEmpty"]);

function parseBackupRecord(raw: unknown): BackupRecord | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id === "") return null;
  if (typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
  if (r.kind !== "sync" && r.kind !== "restore") return null;
  if (r.targetKind !== "station" && r.targetKind !== "s3") return null;
  if (typeof r.target !== "string") return null;
  if (typeof r.targetName !== "string") return null;
  if (r.status !== "ok" && r.status !== "error") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
  const reason = typeof r.reason === "string" && VALID_REASONS.has(r.reason) ? (r.reason as RestoreReason) : null;
  const error = typeof r.error === "string" ? r.error : null;
  return {
    id: r.id,
    at: r.at,
    kind: r.kind,
    targetKind: r.targetKind,
    target: r.target,
    targetName: r.targetName,
    status: r.status,
    chats: num(r.chats),
    messages: num(r.messages),
    batches: num(r.batches),
    bytes: num(r.bytes),
    reason,
    error,
  };
}

function parseHistoryFile(raw: unknown): Map<string, BackupRecord[]> {
  const out = new Map<string, BackupRecord[]>();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || obj.workspaces === null || typeof obj.workspaces !== "object" || Array.isArray(obj.workspaces)) return out;
  for (const [ws, list] of Object.entries(obj.workspaces as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const parsed: BackupRecord[] = [];
    for (const item of list) {
      const rec = parseBackupRecord(item);
      if (rec !== null) parsed.push(rec);
    }
    parsed.sort((a, b) => b.at - a.at);
    if (parsed.length > HISTORY_MAX) parsed.length = HISTORY_MAX;
    if (parsed.length > 0) out.set(ws, parsed);
  }
  return out;
}

/// The stations this one took the place of, as `formerly.json` says (written before its store opens, never after: read
/// once as it starts).
export function formerlyOf(data: string): string[] {
  try {
    const list = JSON.parse(readFileSync(formerlyFile(data), "utf8")); // sync: read once, before the station serves
    return Array.isArray(list) ? list.filter((s) => typeof s === "string" && STATION.test(s)) : [];
  } catch {
    return [];
  }
}

export type CopiesDeps = {
  store?: Store;
  data: string;
  /// This station's id (null before it is enrolled).
  here: () => string | null;
  /// The workspaces it is in, its name in each.
  places: () => Places;
  /// The stations of `ws` (this one too) with their names, as its roster says now; null while the roster is not current.
  roster: (ws: string) => { id: string; name: string }[] | null;
  ask: Ask;
  /// Do not wait for the mesh to reattach during shutdown.
  attached?: () => boolean;
  /// The round trip of each connection to another station now (mesh/bus.ts `rtts`): backups give way by it (pace.ts).
  rtts?: () => Rtt[];
  runner: Runner;
  fibers: Fibers;
  /// What the station's settings show changed.
  changed: () => void;
  /// Asks the station's launcher to start it again (ops/restart.ts); null where there is none to ask.
  restart: () => Promise<(() => Promise<void>) | null>;
  /// The stations whose chats this one is taking (retire.ts): what it keeps of them is not handed over meanwhile.
  taking?: () => Set<string>;
  /// Current backup target configuration (`config.json` `backup`).
  backup?: () => NormalizedBackupConfig;
  /// Optional S3 client overrides (deterministic clock / multipart thresholds in tests).
  s3ClientOptions?: S3ClientOptions;
  /// Active OTLP traces batcher for `replica.export` and `replica.level` spans.
  traces?: () => Traces | null;
  /// Optional startup disk-tier probe so a station starting under low disk refuses copies immediately.
  diskTier?: () => Promise<DiskTier>;
  /// Persistent privacy-delete watermark per `(ws, targetId)`: when > 0, retire old S3 generations once synced.
  retireOldGensNeeded?: (ws: string, targetId: string) => number;
  clearRetireOldGens?: (ws: string, targetId: string, retiredAt: number) => void;
  chatBinary?: string;
};

/// How many chats read from kept copies are kept as read once done (`Copies.chat`): one asked again after a timed-out
/// request gets the same reading. One still being read is never let go.
const CHATS_KEPT = 4;
/// How many readings of chats may wait at once (one runs, the others queue behind it); one more is refused, busy.
const CHAT_READS_WAITING = 3;
/// How long one reading may take before its program is killed, so that one stuck never holds up those after it.
export const CHAT_READ_MS = 120_000;
/// The scratch databases of readings, by name: the ones a station ended in the middle of are let go as it starts.
const CHAT_WORK = /^chat-[0-9a-f]{12}\.db(-wal|-shm|-journal)?$/;

/// How a place for this station's copies stands: how far it goes, when it was brought level last, what went wrong.
/// `known`: what it holds, as this station left it (null: to be asked); `head`: the head it was brought level with.
/// How it stands at a place (`to`, `at`: as far as the place's head goes and when it went there): `partial` while that
/// head is a partial one, the chats there and `lacking` transcripts still to send (places.ts `partialHead`).
/// `answers`: its last try failed, but it answers (`#failedWhy`): slow, still counted among those that hold the copy.
/// `whole`: brought level at least once since this station started (else its next try may be a whole first copy).
type LiveStamps = Map<string, LiveStamp | undefined>;
type Keeping = { failedAtClose?: boolean; urgent?: boolean; to: number; at: number | null; error: string | null; reason: Reason | null; missing: number; busy: boolean; again: (() => void) | null; tries: number; asked: boolean; known: Known | null; head: string | null; partial: boolean; lacking: number; answers: boolean; whole: boolean };

/// Why a station is not brought level, as the settings say it: it is not reached, it is from before copies (it answers
/// none of `replica.*`), or something else (its words in the log), a keeper that answers but whose copy timed out too.
export type Reason = "offline" | "old" | "error";

/// A restore under way, as the station's settings show it; one that failed says why (`reason`; `error` the log's words).
export type Restoring = { origin: string; name: string; workspace: string; gen: string; from: string; done: number; total: number; error: string | null; reason: RestoreReason | null; restart: boolean };

/// Why a restore failed, as the settings say it: the station it came from not reached or from before copies, the copy
/// no longer kept there, this station got a chat of its own first, or something else.
export type RestoreReason = Reason | "gone" | "notEmpty";

/// A copy that the place asked for does not keep (any more).
class Gone extends Error {}

/// A retired station's copy put in beside this one's chats (restore.ts `Ready`).
type Merge = { merge: true; connects: Record<string, string>; ws: string | null };

/// The store's change put into `t`, what the next pass is to read again (a few keys, nothing read); false where it
/// says nothing of what is copied.
export function tell(t: Told, change: StoreChange): boolean {
  switch (change.type) {
    case "session":
    case "conversation":
      t.sessions.push(change.key);
      return true;
    case "sessionRemoved":
      t.removedSessions.push({ key: change.key, ws: change.ws ?? null, ...(change.tails && { tails: change.tails }) });
      return true;
    case "thread":
      // (its entries are found by their rowid; only what else of it changed is read by its id)
      if (change.entries.length === 0 || change.closed !== undefined || change.proposalResolved !== undefined) t.threads.push(change.id);
      return true;
    case "letters":
      return true;
    case "threadRemoved":
      t.removedThreads.push({ id: change.id, ws: change.ws ?? null });
      return true;
    case "read":
      t.marks.push({ table: "reads", key: { viewer: change.viewer, thread: change.thread } });
      return true;
    case "hidden":
      t.marks.push({ table: "hidden_chats", key: { viewer: change.viewer, thread: change.thread } });
      t.marks.push({ table: "shown_chats", key: { viewer: change.viewer, thread: change.thread } });
      return true;
    case "muted":
      t.marks.push({ table: "muted_chats", key: { viewer: change.viewer, thread: change.thread } });
      return true;
    case "pins":
      if (change.session !== undefined) t.marks.push({ table: "pins", key: { viewer: change.viewer, session: change.session } });
      return true;
    case "dismissed":
      if (change.card !== undefined) t.marks.push({ table: "dismissed", key: { viewer: change.viewer, thread: change.card.thread, n: change.card.n } });
      if (change.kept !== undefined) t.marks.push({ table: "kept_chats", key: { viewer: change.viewer, thread: change.kept.thread } });
      return true;
    case "chatMark":
      if (change.opened !== undefined) t.sessions.push(change.session);
      if (change.thread !== null) t.threads.push(change.thread);
      return true;
    default:
      return false;
  }
}

/// Times in a row a place is brought level again with a newer head where a batch or chunk the last named went meanwhile
/// and nothing was sent on that try. A try that sent something does not count: a paced first copy runs for an hour,
/// across several of the 10-minute chunk GCs, each superseding a chunk it was still to send.
const STALE_HEADS_MOST = 2;
/// Times in all one levelling goes on with a newer head, sent something or not: it ends.
const STALE_HEADS_PROGRESS_MOST = 64;

function isEnoent(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === "ENOENT" || (e instanceof Error && e.message.startsWith("ENOENT:"));
}

// Folding the last deletion can leave no batches. Its sequence still supersedes the old copy.
function publishableHead(head: Head): boolean {
  return head.batches.length > 0 || head.to > 0;
}

function headSaid(head: Head): string {
  return `${head.gen}:${head.to}:${head.made}`;
}

/// Brings a place level with `head`, going on with a newer head where something it named went meanwhile (ENOENT).
/// What the place was found to hold on a failed try (`onProgress`) is the next try's `Known`, so nothing sent is sent
/// again and the place is not asked again: the holding given, or one asked for on the way where the newer head goes past
/// it (`to`), so a place found holding a head of the same `to` is still checked against it (`level` `initialHoldingHead`).
export async function levelNewest(
  head: Head,
  initialKnown: Known | null,
  newest: (cur: Head) => Promise<Head | undefined>,
  go: (head: Head, known: Known | null, onProgress: (known: Known, uploaded: number) => void) => Promise<Levelled>,
  limits: { staleMost?: number; progressMost?: number } = {},
): Promise<{ head: Head; done: Levelled }> {
  const staleMost = limits.staleMost ?? STALE_HEADS_MOST;
  const progressMost = limits.progressMost ?? STALE_HEADS_PROGRESS_MOST;
  let cur = head;
  let attemptKnown = initialKnown;
  let noProgress = 0;
  let totalRetries = 0;
  for (;;) {
    let latestKnown = null as Known | null;
    let attemptUploaded = 0;
    const onProgress = (known: Known, uploaded: number) => {
      latestKnown = known;
      attemptUploaded = uploaded;
    };
    try {
      return { head: cur, done: await go(cur, attemptKnown, onProgress) };
    } catch (e) {
      if (isEnoent(e)) {
        const progressed = attemptUploaded > 0;
        if (progressed) noProgress = 0;
        else noProgress++;
        if (totalRetries < progressMost && (progressed || noProgress <= staleMost)) {
          const next = await newest(cur);
          if (next !== undefined && publishableHead(next) && headSaid(next) !== headSaid(cur)) {
            totalRetries++;
            // (the holding given at the start, carried on; else one this levelling asked the place for, which a
            // head of no higher `to` asks again, so `level` checks it against a same-to head found there)
            const seen = latestKnown;
            attemptKnown = seen !== null && seen.gen === next.gen && (seen === initialKnown || next.to > seen.to) ? seen : null;
            cur = next;
            continue;
          }
        }
      }
      throw e;
    }
  }
}

export class Copies {
  readonly #d: CopiesDeps;
  readonly kept: FolderPlace;
  #told: Told = nothingTold();
  #gathering: (() => void) | null = null;
  #transcriptGathering: (() => void) | null = null;
  #configSeq = 0;
  readonly #manifestMemo = new Map<string, Promise<Record<string, number>>>();
  #retrying: (() => void) | null = null;
  #wantTranscripts = false;
  /// What the last `configChanged` found of `#wantsTranscripts`.
  #transcriptsWanted = false;
  #passing: Promise<void> | null = null;
  #again = false;
  #closed = false;
  #deleting = false;
  // A local export can finish before a keeper's coalesced send. Keep only its deletion cursor.
  readonly #removalBases = new Map<string, { gen: string; to: number } | null>();
  readonly #peerDeletes = new Map<string, { gen: string; to: number }>();
  #peerUntil = 0;
  #closing: Promise<void> | null = null;
  #passed: WorkPassed | null = null;
  readonly #liveStamps = new WeakMap<Head, LiveStamps>();
  readonly #keeping = new Map<string, Keeping>();
  /// What other stations said they once were, by workspace: the lost station's id, the one that took its place.
  readonly #formerly = new Map<string, Map<string, string>>();
  #handing: Promise<void> | null = null;
  #handAgain: (() => void) | null = null;
  #handDirty = false;
  #handErrTries = 0;
  /// Each kept copy's handover retry, by `ws\norigin`: kept while the same stations should keep it (`shouldKey`), so a
  /// change elsewhere in the workspace does not start a stuck one's backoff over; other keepers are tried at once.
  readonly #handBackoff = new Map<string, { tries: number; nextAt: number; shouldKey: string }>();
  /// Each kept copy's handover retries by the stations that should keep it (`shouldKey`), the last HAND_BACKOFF_SETS_CAP:
  /// a keeper let back in and out again (`#notLan`) flips who should keep it and back, and the backoff of the stations
  /// it flips back to goes on where it was rather than from the first try. Kept while the copy is here, apart from a
  /// station of a set saying it is up (`#resetHandBackoffForPeer`).
  readonly #handBackoffSets = new Map<string, Map<string, { tries: number; nextAt: number }>>();
  readonly #peerZstd = new Map<string, boolean>();
  /// Which stations said they take heads as patches (`heads` in `replica.hello`/`replica.held`, peers.ts `REPLICA_HEADS`).
  readonly #peerPatch = new Map<string, boolean>();
  /// Per `(ws, origin)` incoming write tracking and atomic rename gate for safe handover removal.
  readonly #activeWrites = new Map<string, number>();
  readonly #writeSeq = new Map<string, number>();
  readonly #lastWriteAt = new Map<string, number>();
  readonly #removing = new Map<string, Promise<void>>();
  #restoring: Restoring | null = null;
  /// Why the export is not going (its thread ended, a pass failing), and how many times in a row.
  #exportError: string | null = null;
  #exportTries = 0;
  /// The stations found to be from before copies: they answered `replica.hello` with a refusal.
  readonly #old = new Set<string>();
  /// Whether each peer accepts copies of other stations (from `replica.hello`; absent means true).
  readonly #peerAccepts = new Map<string, boolean>();
  /// `replica.hello`s asked so far, and for each station how many had been asked as it last refused copies: an answer
  /// to one asked by then says nothing newer than that refusal, so it never takes the station for accepting again.
  #hellosAsked = 0;
  readonly #refusedAt = new Map<string, number>();
  /// When each station was last found not reached directly on the local network (mesh/bus.ts `NotLan`): copies go
  /// only on a direct path of the local network, never through a relay or across the internet.
  readonly #notLan = new Map<string, { until: number; tries: number }>();
  /// Each station's levels again once it is no longer left out (`#notLan`), by station.
  readonly #notLanAgain = new Map<string, () => void>();
  /// Transient low-disk pause (`nextDiskLowPaused` hysteresis): refuses new incoming `replica.put` and announces
  /// `acceptCopies: false`, without ever handing over or dropping already-kept copies.
  #diskLowPaused = false;
  /// Peers recently heard from (online).
  readonly #online = new Set<string>();
  /// The stand-in whose first copy is being brought, by workspace (`#level`): one at a time.
  readonly #standingIn = new Map<string, string>();
  /// Cached S3Place instances keyed by target id + config signature.
  readonly #s3Stop = new AbortController();
  readonly #s3Places = new Map<string, { sig: string; place: S3Place }>();
  #telling: (() => void) | null = null;
  /// Persisted backup & restore history per workspace (at most HISTORY_MAX entries, newest first).
  readonly #history: Map<string, BackupRecord[]>;
  #historySeq = 0;
  #savingHistory: Promise<void> | null = null;
  #saveHistoryAgain = false;
  /// The chats read from kept copies, by copy (generation, how far it goes) and chat: those being read, and the last
  /// CHATS_KEPT done; the reading under way, which the next waits for (one fold at a time); how many wait; and the
  /// scratch databases in use.
  readonly #chats = new Map<string, { reading: Promise<ChatCopy>; done: boolean }>();
  #chatTurn: Promise<unknown> = Promise.resolve();
  #chatsWaiting = 0;
  readonly #chatWork = new Set<string>();

  /// What came of the restore this station was started again for (null: none): written before its store opened and
  /// never after, so read once.
  readonly #restored: Outcome | null;
  readonly #liveRestoreSource: LiveRestoreSource | undefined;
  /// The stations this one took the place of (formerlyOf, read once).
  readonly #was: string[];

  /// The one rate every upload of a backup shares, to keepers and S3/R2 alike (pace.ts).
  readonly #pace: Pace;
  /// That rate, for the cloud archive's uploads too (cloud-archive.ts).
  get pace(): Pace {
    return this.#pace;
  }
  /// What each keeper was sent and answered, said a minute at a time (sent.ts).
  readonly #sent: SentMinutes;
  /// `ask`, the bytes a request sends at that rate; a backup's (`purpose`) counted by what the transport says it carried
  /// (mesh/bus.ts `METER`), an answer's bytes as they come (sent.ts).
  /// A copy's (`purpose` not null) goes only direct on the local network (`LAN_ONLY`): a station it would not go to so is
  /// left out for NOT_LAN_MS (`#notLan`).
  #asker(purpose: SentPurpose | null): Ask {
    return async (station, request) => {
      if (this.#closed && purpose === "handover") throw new Error("The station is stopping");
      const check = this.#closed && purpose === "sync" ? () => {
        if (!this.#canFinishPeer(request.workspace, station)) throw new Error("The station is stopping");
      } : undefined;
      check?.();
      const bytes = bytesOf(request);
      const body = bytes && this.#pace.paced(bytes);
      const paced = body ? withBytes({ ...request }, check ? guardBytes(body, check) : body) : request;
      const kind = purpose === null ? null : sentKind(request);
      if (purpose === null) return this.#d.ask(station, paced);
      const flags = check ? { [LAN_ONLY]: true, [REUSE_ONLY]: true, [CHECK_BYTES]: check } : { [LAN_ONLY]: true };
      const ask = (r: object) => this.#d.ask(station, Object.assign(r, flags)).then(
        (got) => {
          // (gone on the local network: found off it again later, from NOT_LAN_FIRST_MS again)
          this.#notLan.delete(station);
          this.#notLanAgain.get(station)?.();
          this.#notLanAgain.delete(station);
          return got;
        },
        (e) => {
          if (e instanceof NotLan) this.#foundNotLan(station);
          // A final send must not retry an unsupported encoding.
          if (check) throw new Error("Final peer transfer failed", { cause: e });
          throw e;
        },
      );
      if (kind === null) return ask(paced === request ? { ...request } : paced);
      return countedAsk(this.#sent, station, kind, purpose, paced === request ? { ...request } : paced, ask);
    };
  }

  #foundNotLan(station: string): void {
    if (this.#notLanNow(station)) return; // (asks under way at once: one finding)
    const tries = (this.#notLan.get(station)?.tries ?? -1) + 1;
    const wait = Math.min(NOT_LAN_MS, NOT_LAN_FIRST_MS * 2 ** Math.min(tries, 20));
    this.#notLan.set(station, { until: this.#d.fibers.now() + wait, tries });
    log.info("copies", "a station not reached directly on the local network: no copies go to it for now", { place: station, secs: wait / 1000 });
    this.#changed(0);
    this.#notLanAgain.get(station)?.();
    if (this.#closed) return;
    this.#notLanAgain.set(station, this.#d.fibers.after(wait, () => { // timer: a retry after a failure (its places tried again once it is let back in)
      this.#notLanAgain.delete(station);
      if (this.#closed) return;
      // (every workspace it is of: its place's record went as it left the places, `#level`, `#pruneNonTargets`)
      for (const { workspace: ws } of this.#d.places().workspaces) {
        if ((this.#d.roster(ws) ?? []).some((r) => r.id === station)) this.#levelAll(ws);
      }
      this.#handOverSoon();
      this.#changed(0);
    }));
  }

  /// Whether `station` is left out for now, found not reached directly on the local network (`#foundNotLan`).
  #notLanNow(station: string): boolean {
    const at = this.#notLan.get(station);
    return at !== undefined && this.#d.fibers.now() < at.until;
  }
  readonly #ask: Ask = this.#asker("sync");
  readonly #handoverAsk: Ask = this.#asker("handover");
  /// Asks of a copy a restore reads: not counted.
  readonly #readAsk: Ask = this.#asker(null);

  constructor(d: CopiesDeps) {
    this.#d = d;
    this.#transcriptsWanted = this.#wantsTranscripts();
    this.#sent = new SentMinutes(
      () => d.fibers.now(),
      (line) => log.info("replica", "replica sent minute", line),
      (ms, f) => d.fibers.after(ms, f), // timer: a minute of a keeper's sends said once it is over, set only while one has any
    );
    this.#pace = new Pace({
      now: () => d.fibers.now(),
      sleep: (ms) => d.fibers.sleep(ms),
      rate: () => bytesPerSecond(this.#backup().uploadMbps ?? 0),
      ...(d.rtts !== undefined ? { rtts: d.rtts } : {}),
    });
    this.kept = new FolderPlace(keptDir(d.data));
    let restored: Outcome | null = null;
    try {
      restored = JSON.parse(readFileSync(outcomeFile(d.data), "utf8")) as Outcome; // sync: read once, before the station serves
    } catch {}
    if (restored) {
      const { liveSource, ...outcome } = restored;
      if (outcome.error === null && outcome.missing === 0 && !outcome.pending) this.#liveRestoreSource = liveSource;
      restored = outcome;
    }
    this.#restored = restored;
    this.#was = formerlyOf(d.data);
    let history = new Map<string, BackupRecord[]>();
    try {
      history = parseHistoryFile(JSON.parse(readFileSync(historyFile(d.data), "utf8"))); // sync: read once, before the station serves
    } catch {}
    this.#history = history;
  }

  /// Begun: the export told where it is, a first pass (the small tables read whole), the other stations told it is up.
  async start(): Promise<void> {
    // (what each place holds asked of it again as this station starts)
    for (const k of this.#keeping.values()) k.known = null;
    if (this.#d.diskTier !== undefined) {
      const tier = await this.#d.diskTier().catch(() => "ok" as const);
      this.#diskLowPaused = nextDiskLowPaused(this.#diskLowPaused, tier);
    }
    await this.#sweepChatWork();
    await this.placesChanged();
  }

  /// The scratch databases of chat readings a station ended in the middle of, let go: none of them is in use.
  async #sweepChatWork(): Promise<void> {
    const scratch = join(this.#d.data, "replica");
    const names = await readdir(scratch).catch(() => [] as string[]);
    for (const name of names) {
      if (!CHAT_WORK.test(name) || this.#chatWork.has(name.replace(/-(wal|shm|journal)$/, ""))) continue;
      await rm(join(scratch, name), { force: true }).catch(() => {});
    }
  }

  /// `handover`: the launcher hands over to the next process, which exports, uploads and hands copies over from where
  /// this one stopped; waiting here held the next process's start (its events) for the whole shutdown budget.
  close(stopArchives?: () => Promise<void>, opts?: { handover?: boolean }): Promise<void> {
    return this.#closing ??= this.#close(stopArchives, opts);
  }

  #canFinishPeer(ws: string, peer: string): boolean {
    return !this.#s3Stop.signal.aborted && (this.#deleting || this.#peerDeletes.has(ws)) &&
      this.#d.attached?.() !== false && this.#online.has(peer) && !this.#old.has(peer) &&
      this.#peerAccepts.get(peer) !== false && this.now(ws, peer) === peer &&
      this.inWorkspace(peer, ws) && this.#targets(ws).includes(peer) && this.#d.fibers.now() < this.#peerUntil;
  }

  async #finishPeers(): Promise<void> {
    const passed = this.#passed;
    if (!passed || passed.more || this.#deleting) return;
    const sends: Promise<void>[] = [];
    for (const [ws, deletion] of this.#peerDeletes) {
      const head = passed.heads[ws];
      if (!head || head.workspace !== ws || head.gen !== deletion.gen || head.to < deletion.to || head.partial ||
          head.origin !== this.#d.here() || !publishableHead(head)) continue;
      for (const peer of new Set(this.#targets(ws))) {
        if (!this.#canFinishPeer(ws, peer)) continue;
        const key = ws + "\n" + peer;
        const confirmed = () => {
          const kept = this.#keeping.get(key);
          return kept?.known?.gen === deletion.gen && kept.to >= deletion.to && !kept.partial;
        };
        if (confirmed()) continue;
        sends.push((async () => {
          await this.#levelling.get(key);
          const kept = this.#keeping.get(key);
          if (confirmed() || kept?.failedAtClose || !this.#canFinishPeer(ws, peer)) return;
          // Leave the first full transfer to a stand-in to the normal serial queue.
          if (!kept?.whole && this.#standIns(ws).includes(peer)) return;
          // Check the remote generation once. A rollback must wait for normal startup.
          await level(this.#peerPlace(peer), ws, this.#own(head), null, { includeTranscripts: false });
        })());
      }
    }
    await Promise.allSettled(sends);
  }

  async #close(stopArchives?: () => Promise<void>, opts?: { handover?: boolean }): Promise<void> {
    this.#closed = true;
    const budget = 10_000;
    this.#peerUntil = this.#d.fibers.now() + budget;
    this.#again = false;
    this.#gathering?.();
    this.#gathering = null;
    this.#transcriptGathering?.();
    this.#transcriptGathering = null;
    this.#retrying?.();
    this.#retrying = null;
    this.#telling?.();
    for (const k of this.#keeping.values()) k.again?.();
    for (const cancel of this.#notLanAgain.values()) cancel();
    this.#notLanAgain.clear();
    this.#handAgain?.();
    if (opts?.handover === true) {
      this.#s3Stop.abort();
      if (stopArchives !== undefined) {
        await stopArchives().catch((error) => log.warn("copies", "archive shutdown failed", { error: String(error) }));
      }
      // (a pass under way is killed; an idle process gets a moment to close by itself)
      await this.#d.runner.close(this.#passing !== null ? 0 : 200).catch(() => {});
      while (this.#savingHistory !== null) await this.#savingHistory.catch(() => {});
      this.#sent.flush(true);
      return;
    }
    const s3Settled = () => Promise.all([...this.#levelling].filter(([key]) => key.includes("\ns3:")).map(([, run]) => run));
    const { signal } = this.#s3Stop;
    // The last export must read the ledger after in-flight archive deletions.
    // Archive shutdown, export and upload share one deadline.
    const flush = async () => {
      try {
        await stopArchives?.();
      } catch (error) {
        if (!signal.aborted) log.warn("copies", "archive shutdown failed", { error: String(error) });
      }
      if (signal.aborted) return;
      await this.#passing;
      while (this.#deleting && !signal.aborted) {
        if (!await this.#pass(true)) return;
      }
      if (signal.aborted) return;
      await Promise.all([flushS3(), this.#finishPeers().catch(error => {
        if (!signal.aborted) log.warn("copies", "the final peer backup failed", { error: String(error) });
      })]);
    };
    const flushS3 = async () => {
      if (signal.aborted || this.#backup().s3.length === 0) return;
      await s3Settled();
      if (signal.aborted) return;
      const original = this.#passed;
      let ready = original && !original.more ? this.#ledgerAdvanced(original.heads) : undefined;
      if (ready === null) return;
      if (original && ready) {
        do {
          if (signal.aborted || !await this.#pass(true)) return;
        } while (this.#passed?.more);
        ready = this.#ledgerAdvanced(original.heads, ready);
        if (!ready) return;
      }
      if (signal.aborted) return;
      for (const ws of Object.keys(this.#passed?.heads ?? {})) {
        for (const target of this.#backup().s3) {
          if (!ready || ready.get(ws)?.has(this.#s3Sig(target))) this.#levelS3(ws, target, { now: true });
        }
      }
      await s3Settled();
    };
    if (stopArchives !== undefined || this.#deleting || this.#peerDeletes.size || this.#backup().s3.length > 0) {
      let cancel: (() => void) | undefined;
      try {
        await Promise.race([flush(), new Promise<void>((resolve) => {
          cancel = this.#d.fibers.after(budget, resolve); // timer: bound export and uploads during shutdown
        })]);
      } catch (error) {
        if (!signal.aborted) log.warn("copies", "the final backup failed", { error: String(error) });
      } finally {
        cancel?.();
      }
    }
    this.#s3Stop.abort();
    // The runner watchdog rejects any pass still pending after the deadline.
    await this.#d.runner.close().catch(() => {});

    await this.#handing?.catch(() => {});
    while (this.#savingHistory !== null) await this.#savingHistory.catch(() => {});
    // (what was counted by now: a level still under way is not waited for, sent.ts)
    this.#sent.flush(true);
  }

  #stamp(store: Store, target: NormalizedS3Target, ws: string, owner: string): LiveStamp | undefined {
    try {
      return liveStamp(store, target, ws, owner, () => this.#backup());
    } catch {
      // A target with no readable stamp cannot publish. Local export and sibling targets still go on.
      return undefined;
    }
  }

  // Keep the target set fixed across shutdown. A bad pin excludes only its own target,
  // and a later pass cannot admit a target that failed the first check.
  #ledgerAdvanced(heads: Record<string, Head>, before?: Map<string, Map<string, LiveStamp>>) {
    const { store } = this.#d;
    if (!store) return;
    const targets = this.#backup().s3;
    const ready = new Map<string, Map<string, LiveStamp>>();
    let advanced = false;
    for (const [ws, head] of Object.entries(heads)) {
      const stamps = this.#liveStamps.get(head);
      const fresh = this.#passed?.heads[ws];
      if (!stamps || stamps.size !== targets.length || !fresh || fresh.gen !== head.gen || fresh.origin !== head.origin) return null;
      const row = new Map<string, LiveStamp>();
      ready.set(ws, row);
      for (const target of targets) {
        const sig = this.#s3Sig(target);
        if (!stamps.has(sig)) return null;
        const stamp = stamps.get(sig);
        const current = this.#stamp(store, target, ws, head.origin);
        if (!stamp || !current || (stamp.ledger && !current.ledger)) continue;
        // Replay and first claims change the shared export watermark.
        if (current.watermark !== stamp.watermark) return null;
        if (before) {
          const prior = before.get(ws)?.get(sig);
          const exported = this.#liveStamps.get(fresh)?.get(sig);
          if (!prior || !exported || exported.watermark !== current.watermark ||
            prior.ledger !== current.ledger || exported.ledger !== current.ledger) continue;
        }
        row.set(sig, current);
        if (current.ledger !== stamp.ledger && this.#d.retireOldGensNeeded?.(ws, target.id)) advanced = true;
      }
    }
    return advanced ? ready : undefined;
  }

  /// The station's settings told the copies changed: within `ms` (0: now).
  #changed(ms: number): void {
    if (ms === 0) {
      this.#telling?.();
      this.#telling = null;
      this.#d.changed();
      return;
    }
    if (this.#telling !== null || this.#closed) return;
    this.#telling = this.#d.fibers.after(ms, () => { // timer: a debounce of a burst (a pass a second while agents work)
      this.#telling = null;
      this.#d.changed();
    });
  }

  // ── what changed ──

  /// The store's change, put with what is to be exported: a few keys, nothing read.
  told(change: StoreChange): void {
    if (this.#closed) return;
    if (change.type === "sessionRemoved" || change.type === "threadRemoved") this.#deleting = true;
    if (tell(this.#told, change)) this.#gather();
    if (change.type === "sessionRemoved") {
      // The head that retires a session must also drop its last transcript references.
      this.#transcriptGathering?.();
      this.#transcriptGathering = null;
      this.#wantTranscripts = false;
      this.#told.transcripts = true;
    } else if (change.type === "session" || change.type === "conversation") {
      this.#gatherTranscripts();
    }
  }

  /// A pass a moment from now (what else changes meanwhile goes with it).
  #gather(): void {
    if (this.#gathering !== null || this.#retrying !== null || this.#closed) return;
    this.#gathering = this.#d.fibers.after(GATHER_MS, () => { // timer: a debounce of a burst of the store's changes
      this.#gathering = null;
      void this.#pass();
    });
  }

  /// An independently debounced transcript scan (never blocks the 1s chat export pass).
  #gatherTranscripts(): void {
    this.#wantTranscripts = true;
    if (this.#transcriptGathering !== null || this.#retrying !== null || this.#closed) return;
    this.#transcriptGathering = this.#d.fibers.after(TRANSCRIPT_GATHER_MS, () => { // timer: a debounce of a burst of transcript writes
      this.#transcriptGathering = null;
      this.#wantTranscripts = false;
      this.#told.transcripts = true;
      void this.#pass();
    });
  }

  /// One pass at a time; what is told meanwhile goes in the next.
  async #pass(draining = false): Promise<boolean> {
    if (this.#closed && !draining) {
      this.#again = false;
      return false;
    }
    if (this.#passing !== null) {
      this.#again = true;
      return false;
    }
    const told = this.#told;
    this.#told = nothingTold();
    told.noTranscripts = !this.#wantsTranscripts();
    this.#again = false;
    const reason = told.transcripts === true
      ? "transcripts"
      : told.sessions.length > 0 || told.threads.length > 0 || told.marks.length > 0 || told.removedSessions.length > 0 || told.removedThreads.length > 0
      ? "demand"
      : "pass";
    let completed = false;
    this.#passing = (async () => {
      const traces = this.#d.traces?.() ?? null;
      const span = traces?.startRoot() ?? null;
      try {
        const stamps = new Map<string, LiveStamps>();
        const owner = this.#d.here();
        if (owner && this.#d.store) {
          for (const { workspace } of this.#d.places().workspaces) {
            const row = new Map<string, LiveStamp | undefined>();
            for (const target of this.#backup().s3) {
              const stamp = this.#stamp(this.#d.store, target, workspace, owner);
              row.set(this.#s3Sig(target), stamp);
            }
            stamps.set(workspace, row);
          }
        }
        if (told.removedSessions.length || told.removedThreads.length) {
          const { home, workspaces } = this.#d.places();
          const remember = (ws: string | null) => {
            if (!ws || this.#removalBases.has(ws)) return;
            const before = this.#passed?.heads[ws];
            this.#removalBases.set(ws, before ? { gen: before.gen, to: before.to } : null);
          };
          for (const r of told.removedSessions) remember(r.ws ?? home);
          for (const r of told.removedThreads) if (r.ws != null) remember(r.ws);
          // An unscoped removal or a change to a shared thread can affect several exports.
          if (told.removedThreads.some(r => r.ws == null) || (told.removedSessions.length && told.threads.length)) {
            for (const { workspace } of workspaces) remember(workspace);
          }
        }
        const passed = await this.#d.runner.pass(told);
        if (!passed.more) for (const [ws, h] of Object.entries(passed.heads)) {
          const row = stamps.get(ws);
          if (row && h.origin === owner) this.#liveStamps.set(h, row);
        }
        if (span && traces) traces.endInternal(span, "replica.export", [["stillfail.reason", reason], ["stillfail.changed", passed.wrote]], false, { alwaysKeep: true });
        this.#passed = passed;
        if (!passed.more) {
          for (const [ws, before] of this.#removalBases) {
            const h = passed.heads[ws];
            if (h && (!before || (h.gen === before.gen && h.to > before.to))) this.#peerDeletes.set(ws, { gen: h.gen, to: h.to });
          }
          this.#removalBases.clear();
          for (const [ws, deletion] of this.#peerDeletes) {
            if (passed.heads[ws]?.gen !== deletion.gen) this.#peerDeletes.delete(ws);
          }
        }
        completed = true;
        if (!passed.more && !this.#told.removedSessions.length && !this.#told.removedThreads.length) this.#deleting = false;
        if (this.#closed) {
          this.#again = false;
          return;
        }
        this.#retrying?.();
        this.#retrying = null;
        if (this.#exportError !== null) {
          this.#exportError = null;
          this.#exportTries = 0;
          this.#changed(0);
        } else if (passed.wrote > 0) this.#changed(TELL_MS);
        for (const [ws, head] of Object.entries(passed.heads)) {
          if (publishableHead(head)) this.#levelAll(ws, told.removedSessions.length > 0);
          else if (this.#d.store) {
            // A restarted exporter can have a pending deletion even with a new generation.
            for (const target of this.#backup().s3) this.#levelS3(ws, target, { now: told.removedSessions.length > 0 });
          }
        }
        if (passed.more) this.#again = true;
      } catch (e) {
        if (this.#closed) {
          if (draining && !this.#s3Stop.signal.aborted) log.warn("copies", "the final export failed", { error: String(e) });
          if (span && traces) traces.endInternal(span, "replica.export", [["stillfail.reason", reason], ["stillfail.cancelled", true]], false, { alwaysKeep: true });
          this.#merge(told);
          this.#again = false;
          return;
        }
        if (span && traces) {
          const msg = ((e as Error).message ?? "").toLowerCase();
          const errType = msg.includes("locked") || msg.includes("busy") ? "locked" : msg.includes("enoent") || msg.includes("no such") ? "enoent" : "export";
          traces.endInternal(span, "replica.export", [["stillfail.reason", reason], ["error.type", errType]], true, { alwaysKeep: true });
        }
        log.warn("copies", "an export failed", { error: (e as Error).message });
        // (what was told goes with the next one, a while from now: its thread started again where it ended)
        this.#merge(told);
        this.#again = false;
        this.#gathering?.();
        this.#gathering = null;
        this.#transcriptGathering?.();
        this.#transcriptGathering = null;
        if (this.#exportError === null) this.#changed(0);
        this.#exportError = (e as Error).message;
        const wait = Math.min(RETRY_MS * 2 ** this.#exportTries, RETRY_MOST_MS);
        this.#exportTries++;
        this.#retrying?.();
        this.#retrying = null;
        if (!this.#closed) {
          this.#retrying = this.#d.fibers.after(wait, () => { // timer: a retry after a failure
            this.#retrying = null;
            if (this.#wantTranscripts && this.#transcriptGathering === null) this.#gatherTranscripts();
            void this.#pass();
          });
        }
      }
    })();
    await this.#passing;
    this.#passing = null;
    if (this.#again && !this.#closed) void this.#pass();
    return completed;
  }

  #merge(told: Told): void {
    const t = this.#told;
    t.sessions.push(...told.sessions);
    t.threads.push(...told.threads);
    t.removedSessions.push(...told.removedSessions);
    t.removedThreads.push(...told.removedThreads);
    t.marks.push(...told.marks);
    if (told.transcripts === true) t.transcripts = true;
  }

  /// The export done now, and the places levelled: what a test waits for (it does not wait on a timer).
  async settle(): Promise<void> {
    this.#gathering?.();
    this.#gathering = null;
    this.#transcriptGathering?.();
    this.#transcriptGathering = null;
    if (this.#wantTranscripts) {
      this.#wantTranscripts = false;
      this.#told.transcripts = true;
    }
    do {
      await this.#pass();
      while (this.#passing !== null) await this.#passing;
    } while (this.#again && !this.#closed);
    for (;;) {
      // Flush any coalescing peer-level timers (non-error pacing waits) so settle() leaves keepers level.
      for (const [k, v] of [...this.#keeping.entries()]) {
        if (v.busy || v.again === null || v.error !== null) continue;
        const [ws, dest] = k.split("\n");
        if (ws === undefined || dest === undefined) continue;
        if (dest.startsWith("s3:")) {
          const target = this.#backup().s3.find((t) => t.id === dest.slice(3));
          if (target !== undefined) this.#levelS3(ws, target, { now: true });
          continue;
        }
        if (!this.#targets(ws).includes(dest)) continue;
        v.again();
        v.again = null;
        this.#level(ws, dest, { now: true });
      }
      const busy = [...this.#keeping.values()].some((k) => k.busy);
      if (!busy && this.#handing === null && this.#savingHistory === null) break;
      await Promise.all([...this.#levelling.values(), this.#handing, this.#savingHistory]);
    }
  }

  // ── the workspaces and their stations ──

  /// The workspaces or their stations changed (or the station started): the export told, what is no longer this
  /// station's to keep let go, the stations told this one is up, the places brought level.
  async placesChanged(): Promise<void> {
    if (this.#closed) return;
    const places = this.#d.places();
    try {
      await this.#d.runner.places(places);
    } catch (e) {
      if (this.#closed) return;
      throw e;
    }
    if (this.#closed) return;
    const ins = new Set(places.workspaces.map((w) => w.workspace));
    // (a workspace this station is not in any more: nothing of it kept here)
    const keptRoot = keptDir(this.#d.data);
    for (const root of [keptRoot, join(this.#d.data, "replica", "own")]) {
      for (const ws of await readdir(root).catch(() => [] as string[])) {
        if (WORKSPACE.test(ws) && !ins.has(ws)) {
          await rm(join(root, ws), { recursive: true, force: true });
          if (root === keptRoot) this.kept.forget(ws);
        }
      }
    }
    if (this.#closed) return;
    for (const k of [...this.#keeping.keys()]) if (!ins.has(k.split("\n")[0]!)) this.#keeping.delete(k);
    const s3Ids = new Set(this.#backup().s3.map((t) => `s3:${t.id}`));
    for (const ws of ins) {
      const peerTargets = this.#targets(ws);
      for (const k of [...this.#keeping.keys()]) {
        const [w, dest] = k.split("\n");
        if (w === ws && !peerTargets.includes(dest!) && !s3Ids.has(dest!)) {
          this.#keeping.get(k)?.again?.();
          this.#keeping.delete(k);
        }
      }
    }
    void this.#pass().then(() => {
      if (!this.#closed && this.#passed?.empty === true) for (const ws of ins) void this.look(ws).catch(() => {});
    });
    this.#hello();
    this.#handOverSoon();
  }

  #backup(): NormalizedBackupConfig {
    return this.#d.backup?.() ?? DEFAULT_BACKUP;
  }

  /// Whether any place wants this station's transcripts: only an S3 target with `includeTranscripts` (keepers hold the
  /// chats alone, `#level`). None: the export packs none (`Told.noTranscripts`).
  #wantsTranscripts(): boolean {
    return this.#backup().s3.some((t) => t.includeTranscripts);
  }

  #s3Sig(t: NormalizedS3Target): string {
    return JSON.stringify([t.id, t.endpoint, t.region, t.bucket, t.prefix, t.forcePathStyle, t.accessKeyId, t.secretAccessKey, t.encryptionKey, t.includeTranscripts]);
  }

  #s3Place(t: NormalizedS3Target): S3Place {
    const sig = this.#s3Sig(t);
    const cur = this.#s3Places.get(t.id);
    if (cur !== undefined && cur.sig === sig) return cur.place;
    const place = new S3Place(t, { ...this.#d.s3ClientOptions, signal: this.#s3Stop.signal, pace: this.#pace });
    this.#s3Places.set(t.id, { sig, place });
    return place;
  }

  /// Called after `config.json`'s `backup` section changes: prunes removed targets, refreshes S3 places, levels active
  /// targets, re-announces `acceptCopies` to peers, hands over kept copies if `acceptOthers` turned false, and scans
  /// S3 for restorable backups if this station is empty.
  configChanged(): void {
    if (this.#closed) return;
    this.#configSeq++;
    const cfg = this.#backup();
    // (an export told whether the transcripts are wanted now: packed again, or let go of)
    if (this.#wantsTranscripts() !== this.#transcriptsWanted) {
      this.#transcriptsWanted = this.#wantsTranscripts();
      this.#gatherTranscripts();
    }
    const s3ById = new Map(cfg.s3.map((t) => [t.id, t]));
    for (const [id, entry] of [...this.#s3Places.entries()]) {
      const next = s3ById.get(id);
      if (next === undefined || this.#s3Sig(next) !== entry.sig) {
        this.#s3Places.delete(id);
        for (const [k, v] of this.#keeping) {
          if (k.endsWith(`\ns3:${id}`)) {
            v.known = null;
            v.head = null;
            v.again?.();
            v.again = null;
          }
        }
      }
    }
    const ins = this.#d.places().workspaces.map((w) => w.workspace);
    const s3Keys = new Set(cfg.s3.map((t) => `s3:${t.id}`));
    for (const ws of ins) {
      const peerTargets = this.#targets(ws);
      for (const k of [...this.#keeping.keys()]) {
        const [w, dest] = k.split("\n");
        if (w === ws && !peerTargets.includes(dest!) && !s3Keys.has(dest!)) {
          this.#keeping.get(k)?.again?.();
          this.#keeping.delete(k);
        }
      }
      this.#levelAll(ws);
      if (this.#passed?.empty === true) void this.look(ws).catch(() => {});
    }
    this.#hello();
    this.#handBackoff.clear();
    this.#handBackoffSets.clear();
    this.#handOverSoon();
    this.#changed(0);
  }

  #keepersOf(ws: string): string[] {
    const here = this.#d.here();
    const roster = this.#d.roster(ws);
    return here === null || roster === null ? [] : keepers(ws, here, roster.map((s) => s.id));
  }

  #acceptingCopies(): boolean {
    return this.#backup().acceptOthers && !this.#diskLowPaused;
  }

  /// Whether incoming `replica.put` is currently paused due to low local disk space.
  diskLowPaused(): boolean {
    return this.#diskLowPaused;
  }

  /// Updates the low-disk pause state with hysteresis (`low` pauses new incoming `replica.put` and announces
  /// `acceptCopies: false`, `ok` resumes, `soft` holds). Never hands over or drops already-kept copies.
  setDiskTier(tier: DiskTier): void {
    const next = nextDiskLowPaused(this.#diskLowPaused, tier);
    if (next === this.#diskLowPaused) return;
    this.#diskLowPaused = next;
    log.info("copies", next ? "pausing incoming replica copies while disk is low" : "resuming incoming replica copies after disk recovered", { tier });
    this.#hello();
    this.#changed(0);
  }

  /// Each other station of each workspace told this one is up (and what it once was): one that keeps this station's
  /// copies is brought level as it answers, one whose copies this one keeps knows to bring them.
  #hello(): void {
    if (this.#closed) return;
    const here = this.#d.here();
    if (here === null) return;
    const formerly = this.#was;
    const acceptCopies = this.#acceptingCopies();
    for (const { workspace: ws } of this.#d.places().workspaces) {
      for (const s of this.#d.roster(ws) ?? []) {
        if (s.id === here) continue;
        void this.#sayHello(ws, s.id, formerly, acceptCopies);
      }
    }
  }

  /// `peer` told this station is up in `ws` (`replica.hello`, a few bytes its station's process answers): "up" where it
  /// answers, "old" where it refuses as a station from before copies does, "away" where the request fails.
  #peerPlace(peer: string, purpose: SentPurpose | null = "sync"): PeerPlace {
    return new PeerPlace(peer, purpose === "handover" ? this.#handoverAsk : purpose === null ? this.#readAsk : this.#ask, {
      zstd: this.#peerZstd.get(peer) === true,
      onZstd: (v) => { this.#peerZstd.set(peer, v); },
      patch: this.#peerPatch.get(peer) === true,
      onPatch: (v) => { this.#peerPatch.set(peer, v); },
    });
  }

  /// What a station answered to the `asked`th `replica.hello` says of its taking copies (`#hellosAsked`).
  #heardAccepts(peer: string, asked: number, accepts: boolean): void {
    // (asked before the station's last accepted status update: ignore stale replies in either direction)
    if (asked > (this.#refusedAt.get(peer) ?? 0)) {
      this.#peerAccepts.set(peer, accepts);
      this.#refusedAt.set(peer, asked);
    }
  }

  #sayHello(ws: string, peer: string, formerly = this.#was, acceptCopies = this.#acceptingCopies()): Promise<"up" | "old" | "away"> {
    const asked = ++this.#hellosAsked;
    return this.#d.ask(peer, { method: "replica.hello", workspace: ws, formerly, acceptCopies, encodings: [...REPLICA_ENCODINGS], heads: [...REPLICA_HEADS] }).then(
      (answer) => {
        this.#old.delete(peer);
        this.#online.add(peer);
        this.#peerZstd.set(peer, Array.isArray(answer?.encodings) && answer.encodings.includes("zstd"));
        this.#peerPatch.set(peer, Array.isArray(answer?.heads) && answer.heads.includes("patch"));
        const prev = this.#peerAccepts.get(peer);
        this.#heardAccepts(peer, asked, answer?.acceptCopies !== false);
        const accepts = this.#peerAccepts.get(peer);
        this.#heardFormerly(ws, peer, Array.isArray(answer?.formerly) ? answer.formerly : []);
        if (prev !== accepts) {
          this.#changed(0);
          if (!accepts && this.#backup().mode === "auto") this.#levelAll(ws);
        }
        return "up" as const;
      },
      (e) => {
        // (one that answers with a refusal is up but knows no `replica.*`: from before copies)
        if (e instanceof Refused) {
          this.#old.add(peer);
          return "old" as const;
        }
        this.#online.delete(peer);
        return "away" as const;
      },
    );
  }

  #heardFormerly(ws: string, station: string, formerly: string[]): void {
    let m = this.#formerly.get(ws);
    if (m === undefined) this.#formerly.set(ws, (m = new Map()));
    for (const f of formerly) if (STATION.test(f)) m.set(f, station);
  }

  /// The station that took the place of `station` (a lost one) in `ws`, as it said; `station` itself where none did.
  now(ws: string | null, station: string): string {
    if (this.#was.includes(station)) return this.#d.here() ?? station;
    for (const [w, m] of this.#formerly) if (ws === null || w === ws) {
      const s = m.get(station);
      if (s !== undefined) return s;
    }
    return station;
  }

  /// Another station is up (`replica.hello`): it is brought what it keeps of this one; what this station keeps and
  /// should hand over may go to it now. What this station once was, said back.
  heard(peer: string, ws: string, formerly: string[], acceptCopies = true, encodings?: string[], heads?: string[]): string[] {
    this.#heardFormerly(ws, peer, formerly);
    this.#old.delete(peer);
    const wasOnline = this.#online.has(peer);
    this.#online.add(peer);
    if (encodings !== undefined) this.#peerZstd.set(peer, encodings.includes("zstd"));
    if (heads !== undefined) this.#peerPatch.set(peer, heads.includes("patch"));
    const prev = this.#peerAccepts.get(peer);
    this.#peerAccepts.set(peer, acceptCopies);
    this.#refusedAt.set(peer, this.#hellosAsked);
    if (prev !== acceptCopies) this.#changed(0);
    // (it is up: what it holds asked of it again, and brought level where it is one of those that keep this one's)
    const k = this.#keeping.get(`${ws}\n${peer}`);
    if (k !== undefined) k.known = null;
    if (acceptCopies && (this.#targets(ws).includes(peer) || (this.#backup().mode === "auto" && this.#keepersOf(ws).includes(peer)))) {
      this.#level(ws, peer, { now: true, fresh: true });
    } else if (!acceptCopies && this.#backup().mode === "auto") {
      this.#levelAll(ws);
    }
    const acceptChanged = prev !== undefined ? prev !== acceptCopies : !acceptCopies;
    if (!wasOnline || acceptChanged) {
      this.#resetHandBackoffForPeer(ws, peer, acceptChanged);
    }
    this.#handOverSoon();
    return this.#was;
  }

  inWorkspace(peer: string, ws: string): boolean {
    return this.#d.places().workspaces.some((w) => w.workspace === ws) && (this.#d.roster(ws) ?? []).some((s) => s.id === peer);
  }

  async #guardWrite<T>(ws: string, origin: string, fn: () => Promise<T>): Promise<T> {
    const key = `${ws}\n${origin}`;
    while (this.#removing.has(key)) await this.#removing.get(key);
    this.#activeWrites.set(key, (this.#activeWrites.get(key) ?? 0) + 1);
    this.#writeSeq.set(key, (this.#writeSeq.get(key) ?? 0) + 1);
    this.#lastWriteAt.set(key, this.#d.fibers.now());
    try {
      return await fn();
    } finally {
      const left = (this.#activeWrites.get(key) ?? 1) - 1;
      if (left <= 0) this.#activeWrites.delete(key);
      else this.#activeWrites.set(key, left);
      this.#lastWriteAt.set(key, this.#d.fibers.now());
    }
  }

  /// What this station answers of the copies it keeps (`replica.*`).
  answers() {
    return serve({
      place: this.kept,
      inWorkspace: (peer, ws) => this.inWorkspace(peer, ws),
      hello: (peer, ws, formerly, acceptCopies, encodings, heads) => this.heard(peer, ws, formerly, acceptCopies, encodings, heads),
      acceptOthers: () => this.#backup().acceptOthers,
      diskLow: () => this.#diskLowPaused,
      guardWrite: (ws, origin, fn) => this.#guardWrite(ws, origin, fn),
      chat: (ws, origin, thread) => this.chat(ws, origin, thread),
    });
  }

  // ── one chat of a copy this station keeps (handoff.ts) ──

  /// Whether `station` answers now: it says so to `replica.hello`, or refuses it as one from before copies does (it is
  /// up all the same). One that does not answer may still run, cut off: nothing here takes it for gone.
  async answering(ws: string, station: string): Promise<boolean> {
    const asked = ++this.#hellosAsked;
    try {
      const answer = await this.#d.ask(station, { method: "replica.hello", workspace: ws, formerly: this.#was, acceptCopies: this.#acceptingCopies(), encodings: [...REPLICA_ENCODINGS], heads: [...REPLICA_HEADS] });
      this.#old.delete(station);
      this.#online.add(station);
      this.#peerZstd.set(station, Array.isArray(answer?.encodings) && answer.encodings.includes("zstd"));
      this.#peerPatch.set(station, Array.isArray(answer?.heads) && answer.heads.includes("patch"));
      this.#heardAccepts(station, asked, answer?.acceptCopies !== false);
      this.#heardFormerly(ws, station, Array.isArray(answer?.formerly) ? answer.formerly : []);
      return true;
    } catch (e) {
      if (e instanceof Refused) {
        this.#old.add(station);
        return true;
      }
      this.#online.delete(station);
      return false;
    }
  }

  /// What this station keeps of `origin`'s copy in `ws`: each generation's head and the batches here (places.ts).
  held(ws: string, origin: string): Promise<Held> {
    return this.kept.held(ws, origin);
  }

  /// The chat `thread` of `origin`'s copy kept here in `ws`, read from its newest generation (chat.ts): "none" where no
  /// copy of `origin` is kept here, "newer" where its newest head is of a format newer than this station reads. One
  /// reading at a time, CHAT_READS_WAITING at most waiting (one more refused, busy); the same chat of the same copy asked
  /// again gets the reading under way or done.
  async chat(ws: string, origin: string, thread: number): Promise<ChatReading> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin) || !Number.isSafeInteger(thread)) return "none";
    const held = await this.kept.held(ws, origin);
    // (the newest generation's head not read: of a newer format, this station to be updated; else not there yet)
    const last = held.gens.at(-1);
    if (last !== undefined && last.head === null && (await this.#newerHead(ws, origin, last.gen))) return "newer";
    const newest = newestWhole(held, ws, origin);
    if (newest === undefined) return "none";
    const head = newest.head;
    const key = JSON.stringify([ws, origin, newest.gen, head.to, head.made, thread]);
    const had = this.#chats.get(key);
    if (had !== undefined) return had.reading;
    if (this.#chatsWaiting >= CHAT_READS_WAITING) throw new Refused("busy reading other chats from copies: try again in a minute");
    const dir = join(this.kept.dir(ws, origin), newest.gen);
    this.#chatsWaiting++;
    const reading = this.#chatTurn
      .then(() => this.#readChat(dir, thread))
      .then((chat) => {
        if (chat.origin !== origin || chat.gen !== newest.gen) throw new Error("the reading was of another copy");
        return chat;
      })
      .finally(() => void this.#chatsWaiting--);
    this.#chatTurn = reading.catch(() => {});
    const entry = { reading, done: false };
    this.#chats.set(key, entry);
    reading.then(
      () => {
        entry.done = true;
        // (the oldest done let go past CHATS_KEPT; one being read never)
        const done = [...this.#chats].filter(([, e]) => e.done);
        for (const [k] of done.slice(0, Math.max(0, done.length - CHATS_KEPT))) this.#chats.delete(k);
      },
      () => {
        // (one that failed is read again when asked again)
        if (this.#chats.get(key) === entry) this.#chats.delete(key);
      },
    );
    return await reading;
  }

  /// Whether generation `gen` of `origin`'s copy kept here has a head of a format newer than this station reads.
  async #newerHead(ws: string, origin: string, gen: string): Promise<boolean> {
    try {
      const v = JSON.parse(await readFile(join(this.kept.dir(ws, origin), gen, "head.json"), "utf8"));
      return typeof v?.v === "number" && v.v > VERSION;
    } catch {
      return false;
    }
  }

  /// One reading, its program killed if it takes longer than CHAT_READ_MS, its scratch database gone after.
  async #readChat(dir: string, thread: number): Promise<ChatCopy> {
    const scratch = join(this.#d.data, "replica");
    await mkdir(scratch, { recursive: true });
    const name = `chat-${randomBytes(6).toString("hex")}.db`;
    const work = join(scratch, name);
    this.#chatWork.add(name);
    const stop = new AbortController();
    const reading = readChatSoon({ dir, work, thread, shellDir: join(this.#d.data, "shell"), binary: this.#d.chatBinary, signal: stop.signal });
    try {
      return await wall.within(CHAT_READ_MS, reading, "the chat's reading took too long");
    } catch (e) {
      // (unsettled only when it took too long: one that failed by itself has settled, and this changes nothing)
      stop.abort(CHAT_READ_TIMEOUT);
      await reading.catch(() => {});
      throw e;
    } finally {
      await rm(work, { force: true }).catch(() => {});
      this.#chatWork.delete(name);
    }
  }

  // ── this station's copies, at the stations that keep them ──

  readonly #levelling = new Map<string, Promise<void>>();
  /// A new generation begun for a workspace, from the one found behind: the places that find it so wait on the one.
  readonly #begun = new Map<string, { from: string; done: Promise<void> }>();

  #levelAll(ws: string, urgent = false): void {
    if (this.#closed) return;
    for (const peer of this.#targets(ws)) this.#level(ws, peer, {});
    for (const target of this.#backup().s3) this.#levelS3(ws, target, { now: urgent });
  }

  /// The stations that should hold this station's copies in `ws` now: in manual mode, the configured station ids in
  /// the roster; in auto mode, those it falls to (`keepers`, skipping peers with `acceptOthers === false`) and, while
  /// one of them is not reached, the next in the same order (`ranked`), so that COPIES reached ones hold it. A keeper
  /// whose last try failed but that answers (`answers`, `#failedWhy`) is reached: slow, not away.
  #targets(ws: string): string[] {
    const here = this.#d.here();
    const roster = this.#d.roster(ws);
    if (here === null || roster === null) return [];
    const cfg = this.#backup();
    const rosterIds = new Set(roster.map((r) => r.id));
    if (cfg.mode === "manual") {
      return cfg.stations.filter((s) => s !== here && rosterIds.has(s) && !this.#notLanNow(s));
    }
    const out: string[] = [];
    let reached = 0;
    for (const s of ranked(ws, here, roster.map((r) => r.id))) {
      if (this.#peerAccepts.get(s) === false || this.#notLanNow(s)) continue;
      out.push(s);
      const k = this.#keeping.get(`${ws}\n${s}`);
      if (k === undefined || k.error === null || k.answers) reached++;
      if (reached >= COPIES) break;
    }
    return out;
  }

  /// The stand-ins of `ws`: the stations `#targets` names past the COPIES it falls to, while some of those are not
  /// reached.
  #standIns(ws: string): string[] {
    return this.#backup().mode === "auto" ? this.#targets(ws).slice(COPIES) : [];
  }

  /// Why `error` kept `peer` from being brought level, and whether it answers all the same. Only a keeper that does not
  /// answer is one not reached, for which the next station holds the copy (`#targets`). A request that got no answer in
  /// time, bytes the other end took nothing of for 30 s, a stream reset or a connection found gone say nothing of that:
  /// over this station's own slow uplink a keeper that is up fails so too, and each such failure brought one more
  /// station a whole first copy over that same uplink, so more timed out (2026-11-25: 29 of 50 copies to 6 stations in
  /// 11 hours failed, most of them timeouts). So such a failure is followed by a `replica.hello`, a few bytes that
  /// keeper's process answers (`#sayHello`): taken back, the keeper is up and slow. It is said as an error, not offline,
  /// stays among those that hold the copy, and is tried again with the backoff. A request no link for which would open
  /// (`NoLink`, the mesh's one failure that says a station is not there now) needs no hello, nor does a keeper found away
  /// on its last try (`wasAway`) and not heard from since (`#online`, which its own `replica.hello` puts it back in): a
  /// station away a month is asked once a try, not twice.
  async #failedWhy(ws: string, peer: string, error: unknown, wasAway: boolean): Promise<{ reason: Reason; answers: boolean }> {
    if (error instanceof Refused || this.#old.has(peer)) return { reason: this.#reason(peer, error), answers: false };
    if (error instanceof NoLink || (wasAway && !this.#online.has(peer))) {
      this.#online.delete(peer);
      return { reason: "offline", answers: false };
    }
    if (this.#closed) return { reason: "error", answers: false };
    const said = await this.#sayHello(ws, peer);
    if (said === "up") return { reason: "error", answers: true };
    return { reason: said === "old" ? "old" : "offline", answers: false };
  }

  /// Why `error` kept a place from being brought level, as the settings say it.
  #reason(peer: string, error: unknown): Reason {
    if (this.#old.has(peer)) return "old";
    // (a station from before copies answers `replica.*` as a task's request: "session and task key are required")
    if (error instanceof Refused) return /no such replica request|is required|are required|unknown/.test(error.message) ? "old" : "error";
    return "offline";
  }

  async #newestHead(ws: string, current: Head): Promise<Head | undefined> {
    let next = this.#passed?.heads[ws];
    if ((next === undefined || headSaid(next) === headSaid(current)) && this.#passing !== null) {
      await this.#passing.catch(() => {});
      next = this.#passed?.heads[ws];
    }
    return next;
  }

  /// `now`: not waiting for a retry already set; `fresh`: what the place holds asked of it, not taken as known.
  #level(ws: string, peer: string, o: { now?: boolean; fresh?: boolean }): void {
    if (this.#closed) return;
    const now = o.now === true;
    const key = `${ws}\n${peer}`;
    let k = this.#keeping.get(key);
    if (k === undefined) this.#keeping.set(key, (k = { to: 0, at: null, error: null, reason: null, missing: 0, busy: false, again: null, tries: 0, asked: false, known: null, head: null, partial: false, lacking: 0, answers: false, whole: false }));
    if (k.busy) {
      k.asked = true;
      return;
    }
    if (k.again !== null && !now) return;
    // (one from before copies, found so: asked again only once it is heard from, `heard`, never by a pass or a retry)
    if (!now && k.error !== null && k.reason === "old" && this.#old.has(peer)) return;
    k.again?.();
    k.again = null;
    const head = this.#passed?.heads[ws];
    if (head === undefined || !publishableHead(head)) return;
    if (o.fresh === true) k.known = null;
    // (a place level with this head already: nothing to send)
    const said = headSaid(head);
    if (k.known !== null && k.head === said && k.error === null) return;
    // Coalesce rapid repeat peer pushes during active write bursts when wire `head.json` is large: the first sync after
    // idle goes immediately, while back-to-back updates within PEER_LEVEL_MIN_MS wait once and send the latest head together.
    if (
      !now &&
      o.fresh !== true &&
      k.error === null &&
      k.known !== null &&
      k.at !== null &&
      estimatedPeerHeadBytes(head) >= PEER_LEVEL_COALESCE_BYTES
    ) {
      const elapsed = this.#d.fibers.now() - k.at;
      if (elapsed >= 0 && elapsed < PEER_LEVEL_MIN_MS) {
        if (!this.#closed) {
          const keeping = k;
          keeping.again = this.#d.fibers.after(PEER_LEVEL_MIN_MS - elapsed, () => { // timer: coalesce burst peer syncs
            keeping.again = null;
            if (!this.#targets(ws).includes(peer)) return;
            this.#level(ws, peer, { now: true });
          });
        }
        return;
      }
    }
    // (a stand-in's first copy is the whole copy, over the uplink the keepers it stands in for share: one at a time in
    // a workspace, the next begun as it ends)
    const standingIn = !k.whole && this.#standIns(ws).includes(peer);
    if (standingIn) {
      const other = this.#standingIn.get(ws);
      if (other !== undefined && other !== peer) return;
      this.#standingIn.set(ws, peer);
    }
    k.busy = true;
    const keeping = k;
    const wasError = k.error;
    const prevReason = k.reason;
    const startConfigSeq = this.#configSeq;
    // (the chats there before the transcripts: said as they are, while those go on)
    const onPartial = (to: number, lacking: number) => {
      keeping.to = to;
      keeping.at = this.#d.fibers.now();
      keeping.partial = true;
      keeping.lacking = lacking;
      this.#changed(0);
    };
    const run = (async () => {
      const traces = this.#d.traces?.() ?? null;
      const span = traces?.startRoot() ?? null;
      try {
        const place = this.#peerPlace(peer);
        let { head: syncedHead, done } = await levelNewest(
          head,
          keeping.known,
          (cur) => this.#closed ? Promise.resolve(undefined) : this.#newestHead(ws, cur),
          (h, known, onProgress) => level(place, ws, this.#own(h), known, { includeTranscripts: false, onPartial, onProgress }),
        );
        if (done.behind) {
          if (this.#closed) throw new Error("that station keeps more of this station's than it has");
          // This station's own copy is behind what that station keeps of it: its data was rolled back. A new
          // generation (one for all the places that find it so), written there beside what it keeps.
          let begun = this.#begun.get(ws);
          if (begun === undefined || begun.from !== syncedHead.gen) {
            const fromGen = syncedHead.gen;
            const origin = syncedHead.origin;
            begun = { from: fromGen, done: (async () => {
              const held = await place.held(ws, origin);
              if (this.#closed) throw new Error("The station is stopping");
              await this.#d.runner.newGenerations(Math.max(0, ...held.gens.map((g) => genMade(g.gen))));
              await this.settleExport();
            })() };
            this.#begun.set(ws, begun);
          }
          await begun.done;
          if (this.#closed) throw new Error("The station is stopping");
          const next = this.#passed?.heads[ws];
          if (next === undefined) throw new Error("no copy of this workspace's");
          ({ head: syncedHead, done } = await levelNewest(
            next,
            null,
            (cur) => this.#newestHead(ws, cur),
            (h, known, onProgress) => level(place, ws, this.#own(h), known, { includeTranscripts: false, onPartial, onProgress }),
          ));
          if (done.behind) throw new Error("that station keeps more of this station's than it has");
        }
        if (this.#configSeq === startConfigSeq) {
          keeping.known = done.known;
          keeping.head = headSaid(syncedHead);
        } else {
          keeping.known = null;
          keeping.head = null;
          keeping.asked = true;
        }
        keeping.reason = null;
        keeping.to = done.to;
        keeping.missing = done.missing;
        keeping.at = this.#d.fibers.now();
        keeping.error = null;
        keeping.answers = false;
        keeping.whole = true;
        keeping.tries = 0;
        keeping.partial = false;
        keeping.lacking = 0;
        this.#pruneNonTargets(ws);
        this.#record(ws, {
          at: keeping.at,
          kind: "sync",
          targetKind: "station",
          target: peer,
          targetName: this.#peerName(ws, peer),
          status: "ok",
          chats: syncedHead.chats,
          messages: syncedHead.messages,
          batches: syncedHead.batches.length,
          bytes: syncedHead.bytes,
          reason: null,
          error: null,
        });
        if (span && traces) traces.endInternal(span, "replica.level", [["stillfail.target_kind", "station"], ["stillfail.missing", done.missing]], false, { alwaysKeep: false, slowMs: 500 });
      } catch (e) {
        const refusedCopies = refusesCopies(e);
        const wasAccepting = this.#peerAccepts.get(peer) !== false;
        if (refusedCopies) {
          this.#peerAccepts.set(peer, false);
          this.#refusedAt.set(peer, this.#hellosAsked);
        }
        const notLan = e instanceof NotLan;
        const { reason, answers } = await this.#failedWhy(ws, peer, e, wasError !== null && prevReason === "offline");
        if (span && traces) {
          if (notLan) {
            traces.endInternal(span, "replica.level", [["stillfail.target_kind", "station"], ["stillfail.not_lan", true]], false, { alwaysKeep: false, slowMs: 500 });
          } else {
            const msg = ((e as Error).message ?? "").toLowerCase();
            const errType = msg.includes("enoent") || msg.includes("no such") ? "enoent" : reason === "offline" || answers || msg.includes("network") || msg.includes("timeout") || msg.includes("unreached") || msg.includes("reset") ? "network" : reason === "old" ? "old" : "other";
            traces.endInternal(span, "replica.level", [["stillfail.target_kind", "station"], ["error.type", errType]], true, { alwaysKeep: false, slowMs: 500 });
          }
        }
        // (one from before copies, which knows no `replica.*`: nothing to say or retry until it says it is up, as
        // share/memory.ts does; 15 stations said so 49 times an hour, 2026-11-18)
        if (reason === "old") this.#old.add(peer);
        else if (!notLan && keeping.error === null) log.warn("copies", "a place not brought level", { ws, place: peer, error: (e as Error).message });
        if (this.#closed) keeping.failedAtClose = true;
        keeping.error = (e as Error).message;
        keeping.reason = reason;
        keeping.answers = answers;
        keeping.known = null;
        if ((wasError === null || reason !== prevReason) && !(e instanceof NotLan)) {
          this.#record(ws, {
            at: this.#d.fibers.now(),
            kind: "sync",
            targetKind: "station",
            target: peer,
            targetName: this.#peerName(ws, peer),
            status: "error",
            chats: 0,
            messages: 0,
            batches: 0,
            bytes: 0,
            reason,
            error: keeping.error,
          });
        }
        if (reason !== "old" && this.#targets(ws).includes(peer)) {
          const wait = Math.min(RETRY_MS * 2 ** keeping.tries, RETRY_MOST_MS);
          keeping.tries++;
          if (!this.#closed) keeping.again = this.#d.fibers.after(wait, () => { // timer: a retry after a failure
            keeping.again = null;
            if (!this.#targets(ws).includes(peer)) return;
            this.#level(ws, peer, { now: true, fresh: true });
          });
        }
        // (one not reached or refusing copies: the next station after those this one's copies fall to holds them
        // meanwhile; one that answers is still among those that hold them)
        // (one found off the local network is out of the places now, answering or not: the next holds the copy)
        if (((wasError === null && !answers) || (refusedCopies && wasAccepting) || e instanceof NotLan) && this.#backup().mode === "auto") this.#levelAll(ws);
      } finally {
        keeping.busy = false;
        this.#changed(keeping.error === wasError ? TELL_MS : 0);
      }
    })();
    this.#levelling.set(key, run);
    void run.then(() => {
      if (this.#levelling.get(key) === run) this.#levelling.delete(key);
      // (a stand-in's first copy over, done or not: the next one waiting begun)
      if (standingIn && this.#standingIn.get(ws) === peer) {
        this.#standingIn.delete(ws);
        if (!this.#closed) this.#levelAll(ws);
      }
      if (keeping.asked && !this.#closed) {
        keeping.asked = false;
        if (this.#targets(ws).includes(peer)) this.#level(ws, peer, {});
      }
      if (!keeping.busy && keeping.again === null && !this.#targets(ws).includes(peer)) {
        if (this.#keeping.get(key) === keeping) this.#keeping.delete(key);
      }
    });
  }

  /// Cancels pending retries and drops idle keeping state for peers no longer targeted in `ws` (e.g. overflow keepers
  /// after a primary keeper recovers). Never touches other workspaces or `s3:` targets.
  #pruneNonTargets(ws: string): void {
    const active = new Set(this.#targets(ws));
    for (const [k, v] of [...this.#keeping.entries()]) {
      const [w, dest] = k.split("\n");
      if (w !== ws || dest === undefined || dest.startsWith("s3:") || active.has(dest)) continue;
      v.again?.();
      v.again = null;
      v.asked = false;
      if (!v.busy) this.#keeping.delete(k);
    }
  }

  #levelS3(ws: string, target: NormalizedS3Target, o: { now?: boolean; fresh?: boolean }): void {
    // A multi-pass export carries the deletion in its first pass. Only its final pass can publish.
    const retiring = !!this.#d.retireOldGensNeeded?.(ws, target.id);
    const now = o.now === true || retiring;
    const key = `${ws}\ns3:${target.id}`;
    let k = this.#keeping.get(key);
    if (k === undefined) {
      this.#keeping.set(
        key,
        (k = { to: 0, at: null, error: null, reason: null, missing: 0, busy: false, again: null, tries: 0, asked: false, known: null, head: null, partial: false, lacking: 0, answers: false, whole: false }),
      );
    }
    if (k.busy) {
      k.asked = true;
      if (now) k.urgent = true;
      return;
    }
    if (k.again !== null && !now) return;
    k.again?.();
    k.again = null;
    // A budget-limited export cannot release objects from the previous complete head.
    if (this.#d.store && this.#passed?.more) return;
    const head = this.#passed?.heads[ws];
    // Restarting after the last message disappeared can reset the export cursor.
    // Only a pending deletion permits an empty station to replace a prior generation.
    if (head === undefined || (!publishableHead(head) && !(this.#d.store && retiring))) return;
    if (o.fresh === true) k.known = null;
    const said = headSaid(head);
    if (k.known !== null && k.head === said && k.error === null && !k.missing && !retiring) return;
    if (!now && k.at !== null && k.known !== null && k.error === null) {
      const elapsed = this.#d.fibers.now() - k.at;
      if (elapsed >= 0 && elapsed < S3_LEVEL_MIN_MS) {
        const pending = k;
        pending.again = this.#d.fibers.after(S3_LEVEL_MIN_MS - elapsed, () => { // timer: coalesce S3 uploads
          pending.again = null;
          const latest = this.#backup().s3.find((t) => t.id === target.id);
          if (!this.#closed && latest !== undefined) this.#levelS3(ws, latest, { now: true });
        });
        return;
      }
    }
    k.busy = true;
    const keeping = k;
    const wasError = k.error;
    const prevReason = k.reason;
    const startConfigSeq = this.#configSeq;
    const run = (async () => {
      const traces = this.#d.traces?.() ?? null;
      const span = traces?.startRoot() ?? null;
      try {
        const place = this.#s3Place(target);
        const retireWatermark = this.#d.retireOldGensNeeded?.(ws, target.id) ?? 0;
        const opts = {
          includeTranscripts: target.includeTranscripts,
          retireOlderGens: retireWatermark > 0,
          onPruneError: (err: unknown) => {
            log.warn("copies", "S3 orphan cleanup failed", { ws, target: target.id, error: err instanceof Error ? err.message : String(err) });
          },
        };
        const sync = (h: Head, known: Known | null, onProgress: (k: Known, n: number) => void, retire: boolean) => {
          const store = this.#d.store;
          if (!store) return level(place, ws, this.#own(h), known, { ...opts, retireOlderGens: retire, onProgress });
          if (h.origin !== this.#d.here()) throw new Error("Invalid live backup origin");
          const stamp = this.#liveStamps.get(h)?.get(this.#s3Sig(target));
          const former = this.#liveRestoreSource;
          return levelLive(place.client, this.#own(h),
            () => openLive(place.client, store, ws, h.origin, stamp, () => this.#backup()), retire, (to) => {
              keeping.to = to;
              keeping.partial = true;
              this.#changed(0);
            }, known, stamp && !store.cloudDeletePending([target.id]) ? stamp.watermark : null, former &&
              (() => retireFormerLive(place.client, store, this.#d.data, ws, h.origin, this.#was, () => this.#backup(), former)));
        };
        let { head: syncedHead, done } = await levelNewest(
          head,
          keeping.known,
          (cur) => this.#newestHead(ws, cur),
          (h, known, onProgress) => sync(h, known, onProgress, retireWatermark > 0),
        );
        let rolledBack = false;
        if (done.behind) {
          if (this.#closed) return;
          rolledBack = true;
          let begun = this.#begun.get(ws);
          if (begun === undefined || begun.from !== syncedHead.gen) {
            const fromGen = syncedHead.gen;
            const origin = syncedHead.origin;
            begun = {
              from: fromGen,
              done: (async () => {
                const gens = this.#d.store
                  ? await liveGenerations(place, ws, origin, this.#d.store)
                  : (await place.held(ws, origin)).gens.map((g) => g.gen);
                await this.#d.runner.newGenerations(Math.max(genMade(fromGen), ...gens.map(genMade)));
                await this.settleExport();
              })(),
            };
            this.#begun.set(ws, begun);
          }
          await begun.done;
          const next = this.#passed?.heads[ws];
          if (next === undefined) throw new Error("no copy of this workspace's");
          ({ head: syncedHead, done } = await levelNewest(
            next,
            null,
            (cur) => this.#newestHead(ws, cur),
            (h, known, onProgress) => sync(h, known, onProgress, false),
          ));
          if (done.behind) throw new Error("that S3 target keeps more of this station's than it has");
        }
        if (!rolledBack && retireWatermark > 0 && !syncedHead.partial && done.missing === 0 && !done.known.hasUnverifiedHead) {
          this.#d.clearRetireOldGens?.(ws, target.id, retireWatermark);
        }
        if (this.#configSeq === startConfigSeq) {
          keeping.known = done.known;
          keeping.head = headSaid(syncedHead);
        } else {
          keeping.known = null;
          keeping.head = null;
          keeping.asked = true;
        }
        keeping.partial = false;
        keeping.reason = null;
        keeping.to = done.to;
        keeping.missing = done.missing;
        keeping.at = this.#d.fibers.now();
        keeping.error = null;
        keeping.tries = 0;
        this.#record(ws, {
          at: keeping.at,
          kind: "sync",
          targetKind: "s3",
          target: target.id,
          targetName: target.name || target.bucket,
          status: "ok",
          chats: syncedHead.chats,
          messages: syncedHead.messages,
          batches: syncedHead.batches.length,
          bytes: syncedHead.bytes,
          reason: null,
          error: null,
        });
        if (span && traces) traces.endInternal(span, "replica.level", [["stillfail.target_kind", "s3"], ["stillfail.missing", done.missing]], false, { alwaysKeep: false, slowMs: 500 });
      } catch (e) {
        if (e instanceof StaleExport && !this.#closed) {
          keeping.known = null;
          keeping.head = null;
          this.#manifestMemo.clear();
          if (e.rebuild) await this.#d.runner.newGenerations(genMade(head.gen));
          this.#told.transcripts = true;
          if (span && traces) traces.endInternal(span, "replica.level", [["stillfail.target_kind", "s3"]], true, { alwaysKeep: true });
          await this.settleExport();
          return;
        }
        const reason: Reason = e instanceof S3HttpError ? "error" : "offline";
        if (span && traces) {
          const msg = ((e as Error).message ?? "").toLowerCase();
          const errType = msg.includes("enoent") || msg.includes("no such") ? "enoent" : reason === "offline" || msg.includes("network") || msg.includes("timeout") || msg.includes("unreached") || msg.includes("reset") ? "network" : "other";
          traces.endInternal(span, "replica.level", [["stillfail.target_kind", "s3"], ["error.type", errType]], true, { alwaysKeep: false, slowMs: 500 });
        }
        if (keeping.error === null) log.warn("copies", "an S3 place not brought level", { ws, s3: target.id, error: (e as Error).message });
        keeping.error = (e as Error).message;
        keeping.reason = reason;
        keeping.known = null;
        if (wasError === null || reason !== prevReason) {
          this.#record(ws, {
            at: this.#d.fibers.now(),
            kind: "sync",
            targetKind: "s3",
            target: target.id,
            targetName: target.name || target.bucket,
            status: "error",
            chats: 0,
            messages: 0,
            batches: 0,
            bytes: 0,
            reason,
            error: keeping.error,
          });
        }
        const wait = Math.min(RETRY_MS * 2 ** keeping.tries, RETRY_MOST_MS);
        keeping.tries++;
        if (!this.#closed) {
          keeping.again = this.#d.fibers.after(wait, () => { // timer: a retry after a failure
            keeping.again = null;
            const latest = this.#backup().s3.find((t) => t.id === target.id);
            if (latest !== undefined) this.#levelS3(ws, latest, { now: true, fresh: true });
          });
        }
      } finally {
        keeping.busy = false;
        this.#changed(keeping.error === wasError ? TELL_MS : 0);
      }
    })();
    this.#levelling.set(key, run);
    void run.then(() => {
      if (this.#levelling.get(key) === run) this.#levelling.delete(key);
      if (keeping.asked && !this.#closed) {
        keeping.asked = false;
        const latest = this.#backup().s3.find((t) => t.id === target.id);
        const urgent = keeping.urgent === true;
        keeping.urgent = false;
        if (latest !== undefined) this.#levelS3(ws, latest, { now: urgent });
      }
    });
  }

  /// The levels and hand-overs under way done, with no pass asked (tests: what a timer of its own brought).
  async levelsSettled(): Promise<void> {
    while ([...this.#keeping.values()].some((k) => k.busy) || this.#handing !== null) {
      await Promise.all([...this.#levelling.values(), this.#handing]);
    }
  }

  /// The export brought to rest (no pass under way, nothing more waiting).
  async settleExport(): Promise<void> {
    do {
      await this.#pass();
      while (this.#passing !== null) await this.#passing;
    } while (this.#again && !this.#closed);
  }

  #loadLocalTranscriptFilesMemo(replicaDir: string, head: Head): Promise<Record<string, number>> {
    if (head.transcriptManifest === undefined) {
      return Promise.resolve(head.transcriptFiles ?? {});
    }
    const key = `${replicaDir}\n${head.gen}\n${head.transcriptManifest}`;
    const existing = this.#manifestMemo.get(key);
    if (existing !== undefined) {
      this.#manifestMemo.delete(key);
      this.#manifestMemo.set(key, existing);
      return existing;
    }
    const p = loadLocalTranscriptFiles(replicaDir, head).catch((err) => {
      if (this.#manifestMemo.get(key) === p) this.#manifestMemo.delete(key);
      throw err;
    });
    while (this.#manifestMemo.size >= 2) {
      const oldest = this.#manifestMemo.keys().next().value;
      if (oldest === undefined) break;
      this.#manifestMemo.delete(oldest);
    }
    this.#manifestMemo.set(key, p);
    return p;
  }

  #own(head: Head) {
    const replicaDir = join(this.#d.data, "replica");
    const dir = join(replicaDir, "own", head.workspace, head.gen);
    return {
      head,
      batch: (name: string) => readFile(join(dir, "log", name)),
      sources: async (hashes: string[]) => new Map(Object.entries(await this.#d.runner.sources(hashes))),
      loadTranscriptFiles: () => this.#loadLocalTranscriptFilesMemo(replicaDir, head),
    };
  }

  // ── what this station keeps of others ──

  #resetHandBackoffForPeer(ws: string, peer: string, clearWorkspace: boolean): void {
    const prefix = `${ws}\n`;
    if (clearWorkspace) {
      for (const k of [...this.#handBackoff.keys()]) if (k.startsWith(prefix)) this.#handBackoff.delete(k);
      for (const k of [...this.#handBackoffSets.keys()]) if (k.startsWith(prefix)) this.#handBackoffSets.delete(k);
      return;
    }
    const here = this.#d.here();
    const roster = this.#d.roster(ws);
    if (here === null || roster === null) return;
    const eligible = this.#handEligible(roster, here, this.#backup().acceptOthers);
    for (const k of [...this.#handBackoff.keys()]) {
      if (!k.startsWith(prefix)) continue;
      const origin = k.slice(prefix.length);
      if (keepers(ws, origin, eligible).includes(peer)) this.#handBackoff.delete(k);
    }
    // (and every set of keepers it is one of, whoever should keep the copy now)
    for (const [k, sets] of [...this.#handBackoffSets]) {
      if (!k.startsWith(prefix)) continue;
      if (keepers(ws, k.slice(prefix.length), eligible).includes(peer)) {
        this.#handBackoffSets.delete(k);
        continue;
      }
      for (const sk of [...sets.keys()]) if (sk.split(",").includes(peer)) sets.delete(sk);
      if (sets.size === 0) this.#handBackoffSets.delete(k);
    }
  }

  /// A kept copy's handover retry noted by the stations that should keep it (`#handBackoffSets`).
  #noteHandBackoffSet(key: string, shouldKey: string, tries: number, nextAt: number): void {
    if (shouldKey === "") return;
    let sets = this.#handBackoffSets.get(key);
    if (sets === undefined) this.#handBackoffSets.set(key, (sets = new Map()));
    // (a set put anew past the cap drops the oldest put; one noted again keeps its place, as station_common's BoundedFifoMap)
    if (!sets.has(shouldKey) && sets.size >= HAND_BACKOFF_SETS_CAP) sets.delete(sets.keys().next().value!);
    sets.set(shouldKey, { tries, nextAt });
  }

  /// The stations a copy kept here may be handed to now, as `#targets` takes them: none refusing copies or off the
  /// local network; this one too while it takes copies of others.
  #handEligible(roster: readonly { id: string }[], here: string, acceptOthers: boolean): string[] {
    return roster
      .filter((s) => (acceptOthers && s.id === here) || (s.id !== here && this.#peerAccepts.get(s.id) !== false && !this.#notLanNow(s.id)))
      .map((s) => s.id);
  }

  /// How long until a station of `roster` left out for being off the local network is let back in (`#foundNotLan`, whose
  /// timer hands over again), else RETRY_MOST_MS: a copy with no station to go to waits for one, saying nothing.
  #notLanSoonest(roster: readonly { id: string }[], now: number): number {
    let wait = RETRY_MOST_MS;
    for (const s of roster) {
      const at = this.#notLan.get(s.id);
      if (at !== undefined && at.until > now) wait = Math.min(wait, at.until - now);
    }
    return Math.max(1, wait);
  }

  /// A handover's ask of `peer` failed with `e`: a refusal of copies noted as `#level` notes it. Whether `peer` is now out
  /// of the stations the copy may go to (off the local network, `#asker` noted it, or refusing copies).
  #handOutOf(roster: readonly { id: string }[], here: string, acceptOthers: boolean, peer: string, e: unknown): boolean {
    const refused = refusesCopies(e);
    if (refused) {
      this.#peerAccepts.set(peer, false);
      this.#refusedAt.set(peer, this.#hellosAsked);
      this.#changed(0);
    }
    if (!refused && !(e instanceof NotLan)) return false;
    return !this.#handEligible(roster, here, acceptOthers).includes(peer);
  }

  #handOverSoon(external = true): void {
    if (this.#closed) return;
    if (this.#handing !== null) {
      if (external) this.#handDirty = true;
      return;
    }
    this.#handAgain?.();
    this.#handAgain = null;
    this.#handing = this.#handOver()
      .then((nextWait) => {
        this.#handErrTries = 0;
        this.#handing = null;
        if (this.#closed) return;
        if (this.#handDirty) {
          this.#handDirty = false;
          this.#handOverSoon(false);
          return;
        }
        if (nextWait !== null) {
          this.#handAgain = this.#d.fibers.after(nextWait, () => {
            this.#handAgain = null;
            this.#handOverSoon(false);
          }); // timer: next per-origin handover retry or quiet-window expiry
        }
      }, (e) => {
        this.#handing = null;
        log.warn("copies", "copies not handed over", { error: (e as Error).message });
        if (this.#closed) return;
        const wait = Math.min(RETRY_MS * 2 ** this.#handErrTries, RETRY_MOST_MS);
        this.#handErrTries++;
        this.#handAgain = this.#d.fibers.after(wait, () => {
          this.#handAgain = null;
          this.#handOverSoon(false);
        }); // timer: a retry after a failure
      });
  }

  /// The copies this station keeps that are not its to keep now (the stations that keep each are worked out again as
  /// stations come and go): handed to those that should keep them, and let go once each of them says it holds as much.
  /// Returns the earliest delay (ms) until any remaining origin is due, or `null` when nothing is left to retry.
  async #handOver(): Promise<number | null> {
    const here = this.#d.here();
    if (here === null) return null;
    let minWait: number | null = null;
    const noteWait = (ms: number) => {
      const w = Math.max(1, ms);
      minWait = minWait === null ? w : Math.min(minWait, w);
    };
    const seen = new Set<string>();
    // (the copies kept here, whoever should keep them: their retries by set of keepers kept while they are)
    const keptOrigins = new Set<string>();
    for (const { workspace: ws } of this.#d.places().workspaces) {
      const roster = this.#d.roster(ws);
      if (roster === null) continue;
      const taking = this.#d.taking?.() ?? new Set<string>();
      const wsDir = join(keptDir(this.#d.data), ws);
      origins: for (const origin of await readdir(wsDir).catch(() => [] as string[])) {
        if (origin.startsWith(".dropping-")) {
          await rm(join(wsDir, origin), { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (!STATION.test(origin) || origin === here || taking.has(origin)) continue;
        const acceptOthers = this.#backup().acceptOthers;
        const key = `${ws}\n${origin}`;
        keptOrigins.add(key);
        let should: string[] = [];
        let shouldKey = "";
        let prev: { tries: number; nextAt: number; shouldKey: string } | undefined;
        const deferQuiet = (waitMs: number) => {
          const w = Math.max(1, waitMs);
          const tries = prev?.tries ?? 0;
          const nextAt = this.#d.fibers.now() + w;
          this.#handBackoff.set(key, { tries, nextAt, shouldKey });
          this.#noteHandBackoffSet(key, shouldKey, tries, nextAt);
          noteWait(w);
        };
        const deferFail = (reason: string) => {
          const tries = prev?.tries ?? 0;
          const wait = Math.min(RETRY_MS * 2 ** tries, RETRY_MOST_MS);
          const nextAt = this.#d.fibers.now() + wait;
          this.#handBackoff.set(key, { tries: tries + 1, nextAt, shouldKey });
          this.#noteHandBackoffSet(key, shouldKey, tries + 1, nextAt);
          noteWait(wait);
          if (tries === 0 || tries % 10 === 0) {
            log.warn("copies", "handover deferred", { ws, origin, reason, tries: tries + 1, nextWaitMs: wait });
          }
        };
        let mine: Held | null = null;
        let seqBefore = 0;
        // (each peer found holding it all, at which ask; and the last ask that sent something: one found before that is
        // asked again, as a later one had to be sent something)
        const verifiedAt = new Map<string, number>();
        let step = 0;
        let lastUpload = -1;
        // (a keeper found off the local network or refusing copies as it is handed the copy is out of the stations it
        // may go to at once: who keeps it is worked out again without it, here among them again or the next station,
        // rather than a warning and a backoff for a keeper that is not one any more; each round leaves one out)
        for (let round = 0; round <= roster.length; round++) {
          should = keepers(ws, origin, this.#handEligible(roster, here, acceptOthers));
          if (should.includes(here)) {
            this.#handBackoff.delete(key);
            continue origins;
          }
          seen.add(key);
          const now = this.#d.fibers.now();
          shouldKey = should.join(",");
          const had = this.#handBackoff.get(key);
          const saved = this.#handBackoffSets.get(key)?.get(shouldKey);
          prev = had !== undefined && had.shouldKey === shouldKey ? had : saved !== undefined ? { ...saved, shouldKey } : undefined;
          // (no station to hand it to, not this one either: kept, said nowhere, until one is let back in or says it takes
          // copies, `heard`)
          if (should.length === 0) {
            deferQuiet(this.#notLanSoonest(roster, now));
            continue origins;
          }
          if (prev !== undefined && now < prev.nextAt) {
            noteWait(prev.nextAt - now);
            continue origins;
          }
          if ((this.#activeWrites.get(key) ?? 0) > 0) {
            deferQuiet(acceptOthers ? HANDOVER_QUIET_MS : RETRY_MS);
            continue origins;
          }
          const lastWrite = this.#lastWriteAt.get(key);
          if (acceptOthers && lastWrite !== undefined && now - lastWrite < HANDOVER_QUIET_MS) {
            deferQuiet(HANDOVER_QUIET_MS - (now - lastWrite));
            continue origins;
          }
          if (mine === null) {
            seqBefore = this.#writeSeq.get(key) ?? 0;
            try {
              mine = await this.kept.heldStrict(ws, origin);
            } catch {
              deferFail("held_strict_error");
              continue origins;
            }
            if (mine.hasUnverifiedHead === true) {
              deferFail("unverified_head");
              continue origins;
            }
          }
          const held: Held = mine;
          // (one of them from before copies is asked nothing: the others are handed it as ever, and once they hold it, it
          // is kept here and not tried again until that one says it is up, `heard`, which hands over again; asked on each
          // retry, a stand-in asked it every RETRY_MOST_MS forever)
          const waitsOld = should.some((p) => this.#old.has(p));
          let all = true;
          let left = false;
          // (one found off the local network before and let back in since asked first: found so again, it is left out
          // at once, before a keeper not answering holds this try for its dial's whole timeout)
          const ordered = should.some((p) => this.#notLan.has(p))
            ? [...should.filter((p) => this.#notLan.has(p)), ...should.filter((p) => !this.#notLan.has(p))]
            : should;
          for (const peer of ordered) {
            if (this.#old.has(peer) || verifiedAt.has(peer)) continue;
            step++;
            let uploaded = false;
            try {
              const ok = await handOver(this.kept, this.#peerPlace(peer, "handover"), ws, origin, {
                mine: held,
                onUploaded: () => { uploaded = true; },
              });
              if (uploaded) lastUpload = step;
              if (ok) verifiedAt.set(peer, step);
              else all = false;
            } catch (e) {
              all = false;
              if (this.#handOutOf(roster, here, acceptOthers, peer, e)) {
                left = true;
                break;
              }
            }
          }
          if (left) continue;
          if (waitsOld) {
            if (!all) deferFail("waits_old_incomplete");
            else {
              this.#handBackoff.delete(key);
              this.#handBackoffSets.delete(key);
            }
            continue origins;
          }
          if (all) {
            // `handOver` already verified `holdsAllLogical` on each peer's latest `held()`. Only re-check peers found so
            // before a later one had to be sent something (no second `replica.held` on every steady-state pass).
            const toRecheck = should.filter((p) => (verifiedAt.get(p) ?? Infinity) < lastUpload);
            const readMine = (hash: string, maxBytes: number) => this.kept.readBounded(ws, origin, null, hash, maxBytes);
            const still = await Promise.all(
              toRecheck.map(async (p) => {
                const peerPlace = this.#peerPlace(p, "handover");
                try {
                  const h = await peerPlace.held(ws, origin);
                  const readTheirs = async (hash: string, maxBytes: number) => {
                    try {
                      return await readBytes(await peerPlace.read(ws, origin, null, hash), Math.min(MOST, maxBytes));
                    } catch {
                      return null;
                    }
                  };
                  return await holdsAllLogical(held, h, { readMine, readTheirs }) ? null : false;
                } catch (e) {
                  return e;
                }
              }),
            );
            let recheckLeft = false;
            for (let i = 0; i < toRecheck.length; i++) {
              const got = still[i];
              if (got === null) continue;
              verifiedAt.delete(toRecheck[i]!);
              if (got !== false && this.#handOutOf(roster, here, acceptOthers, toRecheck[i]!, got)) recheckLeft = true;
            }
            if (recheckLeft) continue;
            if (still.every((x) => x === null)) {
              if ((this.#activeWrites.get(key) ?? 0) > 0 || (this.#writeSeq.get(key) ?? 0) !== seqBefore) {
                const lw = this.#lastWriteAt.get(key);
                const q = acceptOthers && lw !== undefined
                  ? Math.max(1, HANDOVER_QUIET_MS - (this.#d.fibers.now() - lw))
                  : (acceptOthers ? HANDOVER_QUIET_MS : RETRY_MS);
                deferQuiet(q);
                continue origins;
              }
              const dropping = join(wsDir, `.dropping-${origin}-${randomBytes(4).toString("hex")}`);
              let release!: () => void;
              this.#removing.set(key, new Promise<void>((r) => { release = r; }));
              let renamed = false;
              try {
                await rename(join(wsDir, origin), dropping);
                renamed = true;
                this.kept.forget(ws, origin);
                this.#lastWriteAt.delete(key);
                this.#handBackoff.delete(key);
                this.#handBackoffSets.delete(key);
              } catch (e) {
                if (!isEnoent(e)) throw e;
              } finally {
                this.#removing.delete(key);
                release();
              }
              if (renamed) {
                await rm(dropping, { recursive: true, force: true }).catch((e) => {
                  log.warn("copies", "dropping directory not removed", { ws, origin, error: (e as Error).message });
                });
              }
              log.info("copies", "a station's copies handed over", { ws, origin, to: should });
              continue origins;
            }
          }
          deferFail(all ? "recheck_failed" : "peer_incomplete");
          continue origins;
        }
        // (a round for each station of the roster left out and still none: as a failed try)
        deferFail("peer_incomplete");
      }
    }
    for (const k of [...this.#handBackoff.keys()]) if (!seen.has(k)) this.#handBackoff.delete(k);
    for (const k of [...this.#handBackoffSets.keys()]) if (!keptOrigins.has(k)) this.#handBackoffSets.delete(k);
    return minWait;
  }

  // ── backup & restore history ──

  #peerName(ws: string, peer: string): string {
    const found = (this.#d.roster(ws) ?? []).find((s) => s.id === peer);
    return found !== undefined && found.name !== "" ? found.name : peer.slice(0, 8);
  }

  #s3TargetName(id: string): string {
    const found = this.#backup().s3.find((t) => t.id === id);
    if (found === undefined) return id;
    return found.name !== "" ? found.name : found.bucket;
  }

  #record(ws: string, entry: Omit<BackupRecord, "id">): void {
    const id = `${Math.trunc(entry.at)}-${++this.#historySeq}`;
    const rec: BackupRecord = { id, ...entry };
    let list = this.#history.get(ws);
    if (list === undefined) this.#history.set(ws, (list = []));
    // (a sync that went well after one that went well to the same place takes its place: a place brought level at
    // every pass filled the history in minutes, 2026-11-23)
    if (rec.kind === "sync" && rec.status === "ok") {
      const i = list.findIndex((r) => r.kind === "sync" && r.target === rec.target);
      if (i >= 0 && list[i]!.status === "ok") list.splice(i, 1);
    }
    list.unshift(rec);
    list.sort((a, b) => b.at - a.at);
    if (list.length > HISTORY_MAX) list.length = HISTORY_MAX;
    this.#saveHistory();
  }

  #saveHistory(): void {
    if (this.#savingHistory !== null) {
      this.#saveHistoryAgain = true;
      return;
    }
    this.#saveHistoryAgain = false;
    const path = historyFile(this.#d.data);
    const tmp = `${path}.tmp`;
    const workspaces: Record<string, BackupRecord[]> = {};
    for (const [ws, list] of this.#history) workspaces[ws] = list.slice(0, HISTORY_MAX);
    const payload = JSON.stringify({ v: 1, workspaces });
    const run = (async () => {
      try {
        await mkdir(join(this.#d.data, "replica"), { recursive: true });
        await writeFile(tmp, payload, "utf8");
        await rename(tmp, path);
      } catch (e) {
        log.warn("copies", "backup history not saved", { error: (e as Error).message });
      }
    })();
    this.#savingHistory = run;
    void run.finally(() => {
      if (this.#savingHistory === run) this.#savingHistory = null;
      if (this.#saveHistoryAgain) this.#saveHistory();
    });
  }

  #restoredRecord(ws: string): BackupRecord | null {
    const o = this.#restored;
    if (o === null) return null;
    const isS3 = o.from.startsWith("s3:");
    const target = isS3 ? o.from.slice(3) : o.from;
    const targetName = isS3 ? this.#s3TargetName(target) : target !== "" ? this.#peerName(ws, target) : o.name;
    const reason: RestoreReason | null = o.reason === "full" ? "error" : (o.reason ?? null);
    return {
      id: `restore-${Math.trunc(o.at)}`,
      at: o.at,
      kind: "restore",
      targetKind: isS3 ? "s3" : "station",
      target,
      targetName,
      status: o.error === null ? "ok" : "error",
      chats: typeof o.rows?.sessions === "number" ? o.rows.sessions : 0,
      messages: typeof o.rows?.entries === "number" ? o.rows.entries : 0,
      batches: 0,
      bytes: 0,
      reason,
      error: o.error,
    };
  }

  /// Recent backup & restore records for `ws` (newest first, clamped to 1..50).
  history(ws: string, limit = 30): BackupRecord[] {
    const n = Math.max(1, Math.min(HISTORY_MAX, Number.isFinite(limit) ? Math.trunc(limit) : 30));
    const list = (this.#history.get(ws) ?? []).slice();
    const restored = this.#restoredRecord(ws);
    if (restored !== null && !list.some((r) => r.kind === "restore" && r.at === restored.at)) {
      list.push(restored);
      list.sort((a, b) => b.at - a.at);
    }
    return list.slice(0, n).map((r) => ({ ...r }));
  }

  // ── what the station's settings show ──

  /// Sanitized backup configuration & status view for `overview.copies.backup` and `GET /copies/settings`.
  backupView(ws: string): BackupView {
    const here = this.#d.here();
    const roster = this.#d.roster(ws) ?? [];
    const peers = roster
      .filter((s) => s.id !== here)
      .map((s) => ({
        station: s.id,
        name: s.name,
        acceptOthers: this.#peerAccepts.get(s.id) !== false,
        online: this.#online.has(s.id),
      }));
    return buildBackupView(this.#backup(), peers, (id) => {
      const k = this.#keeping.get(`${ws}\ns3:${id}`);
      return { to: k?.to ?? 0, at: k?.at ?? null, error: k?.error ?? null, reason: k?.reason ?? null };
    });
  }

  /// The copies of this station's chats in `ws`, as its settings show them: the stations that keep them and how far
  /// each goes; on a station with no chat of its own, the backups of stations no longer there it could restore.
  overview(ws: string, manage = false): unknown {
    const here = this.#d.here();
    const head = this.#passed?.heads[ws] ?? null;
    const names = new Map((this.#d.roster(ws) ?? []).map((s) => [s.id, s.name]));
    return {
      to: head?.to ?? 0,
      chats: head?.chats ?? 0,
      keepers: (here === null ? [] : this.#targets(ws)).map((station) => {
        const k = this.#keeping.get(`${ws}\n${station}`);
        return { station, name: names.get(station) ?? "", to: k?.to ?? 0, at: k?.at ?? null, error: k?.error ?? null, reason: k?.reason ?? null, partial: k?.partial ?? false, lacking: k?.lacking ?? 0 };
      }),
      backup: this.backupView(ws),
      // (the export not going: why, and since how many tries)
      stopped: this.#exportError === null ? null : { error: this.#exportError, tries: this.#exportTries, reason: /ENOSPC|disk is full|database or disk is full/i.test(this.#exportError) ? "full" : "error" },
      // (what came of the restore this station started again for: kept after the restart)
      restored: this.#restored,
      empty: this.#passed?.empty ?? false,
      restoring: this.#restoring !== null && this.#restoring.workspace === ws ? this.#restoring : null,
      // (on a station with no chat of its own: the lost stations' copies it could take back, as last looked for)
      restorable: this.#passed?.empty === true ? (this.#looked.get(ws) ?? null) : null,
      manage,
      formerly: this.#was,
    };
  }

  /// The copies a station with no chat of its own could take back, looked for again as it starts and as the
  /// workspace's stations change.
  readonly #looked = new Map<string, { copies: unknown[]; at: number; looking: boolean }>();

  async look(ws: string): Promise<void> {
    if (this.#passed?.empty !== true) return;
    const was = this.#looked.get(ws);
    this.#looked.set(ws, { copies: was?.copies ?? [], at: was?.at ?? 0, looking: true });
    this.#changed(0);
    let copies: unknown[] = [];
    try {
      copies = await this.restorable(ws);
    } finally {
      this.#looked.set(ws, { copies, at: this.#d.fibers.now(), looking: false });
      this.#changed(0);
    }
  }

  // ── a lost station's copy, brought back into this one ──

  /// The copies of stations of `ws` no longer there (none answers for it) that could be brought back here: each one's
  /// latest generation, as far as the furthest of the stations or S3 targets that keep it.
  async restorable(ws: string): Promise<unknown[]> {
    const here = this.#d.here();
    type FromEntry = { key: string; item: { station: string; name: string } | { s3: string; name: string } };
    const found = new Map<string, { head: Head; from: FromEntry[] }>();
    const add = (head: Head, entry: FromEntry) => {
      if (head.origin === here) return;
      const was = found.get(head.origin);
      const newer = was === undefined || genMade(head.gen) > genMade(was.head.gen) || (head.gen === was.head.gen && head.to > was.head.to);
      if (newer) found.set(head.origin, { head, from: [entry] });
      else if (head.gen === was!.head.gen && head.to === was!.head.to && !was!.from.some((f) => f.key === entry.key)) was!.from.push(entry);
    };
    const roster = this.#d.roster(ws) ?? [];
    const names = new Map(roster.map((s) => [s.id, s.name]));
    // (a lost station another already took the place of is not offered: two machines would both take it)
    const taken = new Set(this.#was);
    // (nor a station that is there: it answers, and its chats are its own to keep)
    const there = new Set<string>();
    const acceptCopies = this.#acceptingCopies();
    await Promise.all([
      ...roster.filter((s) => s.id !== here).map(async (s) => {
        const asked = ++this.#hellosAsked;
        try {
          const answer = await this.#d.ask(s.id, { method: "replica.hello", workspace: ws, formerly: this.#was, acceptCopies });
          there.add(s.id);
          this.#online.add(s.id);
          this.#heardAccepts(s.id, asked, answer?.acceptCopies !== false);
          const said = Array.isArray(answer?.formerly) ? answer.formerly.filter((f: unknown): f is string => typeof f === "string") : [];
          this.#heardFormerly(ws, s.id, said);
          for (const f of said) taken.add(f);
          for (const o of await this.#peerPlace(s.id).origins(ws)) {
            for (const h of o.heads as Head[]) add(h, { key: `station:${s.id}`, item: { station: s.id, name: names.get(s.id) ?? "" } });
          }
        } catch {}
      }),
      ...this.#backup().s3.map(async (target) => {
        try {
          for (const o of await liveOrigins(this.#s3Place(target), ws, this.#d.store)) {
            for (const h of o.heads) add(h, { key: `s3:${target.id}`, item: { s3: target.id, name: target.name } });
          }
        } catch {}
      }),
    ]);
    for (const m of this.#formerly.values()) for (const f of m.keys()) taken.add(f);
    for (const f of taken) found.delete(f);
    if (here !== null) {
      for (const o of await this.kept.origins(ws)) {
        for (const h of o.heads) add(h, { key: `station:${here}`, item: { station: here, name: names.get(here) ?? "" } });
      }
    }
    for (const f of taken) found.delete(f);
    for (const f of there) found.delete(f);
    return [...found.values()].map(({ head, from }) => ({
      station: head.origin, name: head.name || names.get(head.origin) || "", gen: head.gen, made: head.made, to: head.to,
      chats: head.chats, messages: head.messages, bytes: head.bytes, from: from.map((f) => f.item),
    }));
  }

  /// The stations this one took the place of.
  formerly(): string[] {
    return this.#was;
  }

  /// What came of the restore this station was started again for (null: none).
  restored(): Outcome | null {
    return this.#restored;
  }

  /// This station's copy of `ws` as it is now, brought to `peer` (a station this one's chats go to as it is retired,
  /// retire.ts): its generation.
  async bringTo(ws: string, peer: string): Promise<string> {
    await this.settleExport();
    const head = this.#passed?.heads[ws];
    if (head === undefined) throw new Error("no copy of this workspace's chats");
    const done = await level(this.#peerPlace(peer), ws, this.#own(head));
    if (done.behind) throw new Error("that station keeps more of this station's chats than it has");
    if (done.missing > 0) {
      throw new Error(`retired copy incomplete: ${done.missing} file${done.missing === 1 ? "" : "s"} missing or changed while sending`);
    }
    return head.gen;
  }

  /// A retired station's copy (`gen`), brought here before (retire.ts), put in beside this station's own chats as it
  /// starts again: `connects`, how the ids of that station's connects go here; `ws`, its sessions' `ws` here.
  takeOver(ws: string, origin: string, gen: string, extra: { connects: Record<string, string>; ws: string | null }): Promise<void> {
    return this.restore(ws, origin, gen, { station: this.#d.here() ?? "" }, { merge: true, connects: extra.connects, ws: extra.ws });
  }

  /// Brings `origin`'s copy (`gen`) here from `from` (a station or an S3 target that keeps it), then has the station
  /// start again to put it in before its store opens. Only into a station with no chat of its own, unless `merge` (takeOver).
  restore(ws: string, origin: string, gen: string, from: RestoreFrom, merge: Merge | null = null): Promise<void> {
    if (!STATION.test(origin) || !GEN.test(gen) || !WORKSPACE.test(ws)) throw new Error("not a copy's name");
    if (merge === null && this.#passed?.empty !== true) throw new NotEmpty();
    if (this.#restoring !== null && this.#restoring.error === null) throw new Error("a restore is under way");
    const fromLabel = "s3" in from ? `s3:${from.s3}` : from.station;
    const r: Restoring = { origin, name: "", workspace: ws, gen, from: fromLabel, done: 0, total: 0, error: null, reason: null, restart: false };
    this.#restoring = r;
    this.#changed(0);
    return this.#bring(r, from, merge).catch((e) => {
      r.error = (e as Error).message;
      r.reason = e instanceof NotEmpty ? "notEmpty" : e instanceof Gone ? "gone" : "s3" in from ? (e instanceof S3HttpError ? "error" : "offline") : this.#reason(from.station, e);
      log.warn("copies", "a copy not brought", { origin, from: r.from, error: r.error });
      this.#record(ws, {
        at: this.#d.fibers.now(),
        kind: "restore",
        targetKind: "s3" in from ? "s3" : "station",
        target: "s3" in from ? from.s3 : from.station,
        targetName: "s3" in from ? this.#s3TargetName(from.s3) : this.#peerName(ws, from.station),
        status: "error",
        chats: 0,
        messages: 0,
        batches: 0,
        bytes: 0,
        reason: r.reason,
        error: r.error,
      });
      this.#changed(0);
      throw e;
    });
  }

  async #bring(r: Restoring, from: RestoreFrom, merge: Merge | null, retry = true): Promise<void> {
    const { workspace: ws, origin, gen } = r;
    // (each batch and file written to disk as it comes, a piece at a time)
    let stream: (gen: string | null, name: string) => Promise<AsyncIterable<Buffer>>;
    let held: Held;
    let source: Awaited<ReturnType<typeof liveRestore>> | undefined;
    if ("s3" in from) {
      const target = this.#backup().s3.find((t) => t.id === from.s3);
      if (target === undefined) throw new Gone(`S3 target ${from.s3} is not configured`);
      const place = this.#s3Place(target);
      source = await liveRestore(place, ws, origin, gen, this.#d.store);
      held = source.held;
      stream = source.stream;
    } else if (from.station === this.#d.here()) {
      const place = this.kept;
      held = await place.held(ws, origin);
      stream = async (g, name) => place.stream(ws, origin, g, name);
    } else {
      const place = this.#peerPlace(from.station, null);
      held = await place.held(ws, origin);
      stream = (g, name) => place.read(ws, origin, g, name);
    }
    const writeAll = async (f: Awaited<ReturnType<typeof open>>, piece: Buffer) => {
      let off = 0;
      while (off < piece.length) {
        const { bytesWritten } = await f.write(piece, off, piece.length - off);
        if (bytesWritten <= 0) throw new Error("short write while saving restored replica object");
        off += bytesWritten;
      }
    };
    class FileSha256Mismatch extends Error {}
    const save = async (path: string, g: string | null, name: string) => {
      let expectedPrefix: string | null = null;
      if (g === null) {
        if (!HASH.test(name)) throw new Error(`unsafe restored file hash: ${name}`);
      } else {
        const m = /^(\d{10})-(\d{10})-([0-9a-f]{8})\.ndjson\.zst$/.exec(name);
        if (m === null || !BATCH.test(name)) throw new Error(`unsafe restored batch name: ${name}`);
        expectedPrefix = m[3]!;
      }
      const hash = createHash("sha256");
      const f = await open(`${path}.part`, "w");
      try {
        for await (const piece of await stream(g, name)) {
          hash.update(piece);
          await writeAll(f, piece);
        }
        await f.sync();
      } catch (e) {
        await f.close().catch(() => {});
        await rm(`${path}.part`, { force: true }).catch(() => {});
        throw e;
      }
      await f.close();
      const actual = hash.digest("hex");
      if (g === null) {
        if (actual !== name) {
          await rm(`${path}.part`, { force: true }).catch(() => {});
          throw new FileSha256Mismatch(`restored file sha256 mismatch for ${name}: got ${actual}`);
        }
      } else if (expectedPrefix !== null && !actual.startsWith(expectedPrefix)) {
        await rm(`${path}.part`, { force: true }).catch(() => {});
        throw new Error(`restored batch sha256 prefix mismatch for ${name}: got ${actual.slice(0, 8)}`);
      }
      await rename(`${path}.part`, path);
    };
    if (!GEN.test(gen)) throw new Gone("that copy is not kept there");
    const holding = held.gens.find((g) => g.gen === gen);
    const head = asHead(holding?.head);
    if (head === null || head.workspace !== ws || head.origin !== origin || head.gen !== gen) {
      throw new Gone("that copy is not kept there");
    }
    const heldFiles = new Set(held.files.filter((h) => HASH.test(h)));
    const dir = copyDir(this.#d.data);
    await rm(dir, { recursive: true, force: true });
    try {
      await mkdir(join(dir, gen, "log"), { recursive: true });
      await mkdir(join(dir, "files"), { recursive: true });
      // If head carries `transcriptManifest`, download and strictly verify root + all bucket leaves first
      // (corrupt/missing manifest aborts restore; prefer manifest over inline `transcriptFiles` for download).
      let transcriptMap: Record<string, number> | undefined;
      if (head.transcriptManifest !== undefined) {
        const manifestBlobs = new Map<string, Buffer>();
        const readManifestBlob = async (hash: string, maxBytes: number): Promise<Buffer | null> => {
          if (!HASH.test(hash)) throw new Error(`unsafe manifest blob hash: ${hash}`);
          let s: AsyncIterable<Buffer>;
          try {
            s = await stream(null, hash);
          } catch (e) {
            const missing =
              isEnoent(e) ||
              (e instanceof S3HttpError && e.status === 404) ||
              (e instanceof Refused && /not kept here/i.test(e.message));
            if (missing) return null;
            throw e;
          }
          const buf = await readStreamBounded(s, maxBytes);
          manifestBlobs.set(hash, buf);
          return buf;
        };
        const resolved = await loadTranscriptManifest(head.transcriptManifest, readManifestBlob);
        transcriptMap = resolved.files;
        for (const [hash, buf] of manifestBlobs) {
          if (!HASH.test(hash)) throw new Error(`unsafe manifest blob hash: ${hash}`);
          const target = join(dir, "files", hash);
          const f = await open(`${target}.part`, "w");
          try {
            await writeAll(f, buf);
            await f.sync();
          } finally {
            await f.close();
          }
          await rename(`${target}.part`, target);
        }
      } else {
        transcriptMap = head.transcriptFiles;
      }
      const chatWanted = new Set(Object.keys(head.files));
      for (const h of chatWanted) {
        if (!HASH.test(h)) throw new Error(`unsafe restored file hash in head.files: ${h}`);
      }
      const transcriptWanted: string[] = [];
      for (const h of Object.keys(transcriptMap ?? {})) {
        if (!HASH.test(h)) throw new Error(`unsafe restored transcript hash: ${h}`);
        if (!chatWanted.has(h) && heldFiles.has(h)) transcriptWanted.push(h);
      }
      for (const b of head.batches) {
        if (!BATCH.test(b)) throw new Error(`unsafe restored batch name in head.batches: ${b}`);
      }
      r.name = head.name;
      r.total = head.batches.length + chatWanted.size + transcriptWanted.length;
      this.#changed(0);
      for (const b of head.batches) {
        await save(join(dir, gen, "log", b), gen, b);
        r.done++;
        this.#changed(TELL_RESTORE_MS);
      }
      const isSkippableRestoreFile = (e: unknown) =>
        e instanceof FileSha256Mismatch ||
        isEnoent(e) ||
        (e instanceof S3HttpError && e.status === 404) ||
        (e instanceof Refused && /not kept here/i.test(e.message));
      for (const hash of chatWanted) {
        try {
          await save(join(dir, "files", hash), null, hash);
        } catch (e) {
          if (isSkippableRestoreFile(e)) {
            log.warn("replica", "skipping missing/mismatched restored chat file", { hash, error: (e as Error).message });
          } else {
            throw e;
          }
        }
        r.done++;
        this.#changed(TELL_RESTORE_MS);
      }
      // Chat-first fault tolerance: a missing or mismatched individual transcript chunk does not block chat DB/attachments restore;
      // takeBack records it in `missing`.
      for (const hash of transcriptWanted) {
        try {
          await save(join(dir, "files", hash), null, hash);
        } catch (e) {
          if (!isSkippableRestoreFile(e)) throw e;
        }
        r.done++;
        this.#changed(TELL_RESTORE_MS);
      }
      await writeFile(join(dir, gen, "head.json"), JSON.stringify(head, null, 1));
      // (still no chat of its own, as it is about to be put in: one made meanwhile, and it is not)
      await this.settleExport();
      if (merge === null && this.#passed?.empty !== true) throw new NotEmpty();
      const liveFilter = await source?.filter(join(dir, gen));
      await source?.check();
      const ready: Ready = { origin, workspace: ws, gen, name: head.name, from: r.from, ...(merge ?? {}), liveFilter,
        liveSource: merge === null ? source?.source(this.#d.here() ?? "") : undefined };
      await writeFile(readyFile(this.#d.data) + ".part", JSON.stringify(ready));
      await rename(readyFile(this.#d.data) + ".part", readyFile(this.#d.data));
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      await rm(readyFile(this.#d.data) + ".part", { force: true });
      if (retry && source && await source.changed()) return this.#bring(r, from, merge, false);
      throw error;
    }
    const go = await this.#d.restart();
    r.restart = go === null;
    this.#changed(0);
    if (go !== null) await go();
  }
}

export type { Place };
