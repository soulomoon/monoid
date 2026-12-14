// A fence publishes encrypted archive manifests and shared objects. Keep the old SFB1
// paths readable for receipts from stations that predate the catalog.
import { ArchiveWriter } from "./archive-write.ts";
import { Catalog } from "./catalog.ts";
import { archiveManifest } from "./catalog-bundles.ts";
import { assertDeleteTarget, assertReceiptTarget, catalogAccess, catalogRead, cloudCatalogScopes, deleteTargetScope, exportWatermark, receiptTargetScope } from "./catalog-access.ts";
import { deleteChain, markArchives } from "./archive-gc.ts";
import { ArchiveRead, archiveBase, checkLegacyPaths } from "./archive-read.ts";
import { type FileMeta, STATION } from "./format.ts";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";
import { AGY_DERIVED, AGY_ID, agyHomes, agyKept, agyOwnReal, agyRemoveOneFs } from "../agents/agy-kept.ts";
import { runtimeNamed } from "../sessions/config.ts";
import { log } from "../ops/log.ts";
import { within } from "../ops/paths.ts";
import { walkBounded, yieldLoop } from "../ops/walk.ts";
import { homesFirst, sessionPlaces } from "../read/transcript.ts";
import { marFiles } from "../read/mar-files.ts";
import { transcriptPathsSoon } from "../read/transcript-soon.ts";
import { packed } from "../sessions/archive.ts";
import { sessionUploadsDir } from "../sessions/uploads-dir.ts";
import type { CloudConversation, CloudDeleteItem, CloudReceipt, CloudRow } from "../store/cloud-archive.ts";
import { catalogUpkeep, saveCatalogUpkeep, CLOUD_ROWS_PAGE, cmftBlocksEviction, receiptFresh, RESTORED_TABLES } from "../store/cloud-archive.ts";
import type { Store } from "../store/store.ts";
import type { NormalizedBackupConfig, NormalizedS3Target } from "./backup-config.ts";
import { DEFAULT_EVICT_ARCHIVED_AFTER_DAYS } from "./backup-config.ts";
import { type Sfb1Context, parseEncryptionKey, sfb1Open } from "./crypto.ts";
import { S3Client, S3HttpError, type S3ClientOptions } from "./s3.ts";
import type { FencePin } from "./s3-fence.ts";

const unzstd = promisify(zstdDecompress);

export const DAY_MS = 86_400_000;
/// How long a conversation stays archived before it is sealed: one shown again within a day is not sent at all.
export const SEAL_AFTER_MS = DAY_MS;
/// How long a part brought back for reading stays on the disk before it is let go again.
export const BACK_KEEP_MS = DAY_MS;
/// A transcript's piece in the archive (as the live copies' chunks).
export const CHUNK_BYTES = 4 * 1024 * 1024;
/// Conversations looked at, sealed and let go in one round of archive upkeep (lifecycle.ts `runArchiveUpkeepIfDue`).
export const CHECK_MOST = 64;
export const SEAL_MOST = 64;
export const EVICT_MOST = 8;
/// The most bytes one manifest may hold (a conversation's file list): past it the archive is refused as read.
export const MANIFEST_MOST = 32 * 1024 * 1024;
/// The most manifests a station restored from a copy reads to find its receipts again (`#recover`).
const RECOVER_MOST = 20_000;
/// How long a target's archives searched for receipts are not searched again.
const RECOVER_AGAIN_MS = 10 * 60_000;

/// The calls of an S3/R2 client the archive makes (s3.ts `S3Client`; a fake in tests).
export type ArchiveClient = Pick<S3Client, "headObject" | "putObject" | "putStream" | "getObject" | "getObjectStream" | "target" | "getVersioned" | "getRange" | "putConditional" | "listPrefix" | "listPrefixPages" | "deleteObject" | "deleteObjects">;

export type TranscriptFile = {
  /// Relative to the station's data directory (real path), `/`-separated.
  path: string;
  session: string;
  size: number;
  sha256: string;
  chunks: { sha256: string; rawSize: number; compSize: number; key: string; raw?: boolean; storedSha256?: string }[];
};

export type Attachment = Partial<FileMeta> & { session: string; name: string; size: number; sha256: string; key: string };

/// What one archive holds (`conv/<archiveId>/manifest.json.enc`, plain JSON inside SFB1).
export type Manifest = {
  v: 1;
  ws: string;
  origin: string;
  archiveId: string;
  conversationKey: string;
  sealedAt: number;
  maxArchivedAt: number;
  maxEntryNByThread: Record<string, [number, number]>;
  members: string[];
  threads: number[];
  chatBlob: { key: string; sha256: string; rawSize: number; compSize: number; rows: number };
  attachments: Attachment[];
  transcripts: TranscriptFile[];
  transcriptsComplete: true;
};

export type CloudArchiveDeps = {
  wakeCleanup?: () => void;
  store: Store;
  /// The station's data directory and its accounts (where runtimes keep transcripts).
  config: () => { dataDir: string; profiles: readonly { id: string; home: string }[] };
  backup: () => NormalizedBackupConfig;
  /// The station's home workspace (a session's `ws` null).
  home: () => string | null;
  /// This station's id (`origin`).
  origin: () => string;
  now: () => number;
  /// A session's files being restored from cold storage now (hub.ts `restoring`): not let go meanwhile.
  restoring?: (key: string) => boolean;
  /// Where a transcript copy of an archived session is kept (lifecycle.ts `transcriptCopy`), if any.
  transcriptCopy?: (key: string) => string;
  /// The stations this one took the place of (restore.ts `formerlyOf`): archives they sealed are found again by them.
  formerly?: () => readonly string[];
  client?: (target: NormalizedS3Target) => ArchiveClient;
  s3?: S3ClientOptions;
  /// A test can set smaller limits for one round.
  most?: { recover?: number; check?: number; seal?: number; evict?: number };
  /// Optional provider of live replica `head.files` SHA-256 hashes for a workspace, used to protect live blobs in `RootSet`.
  liveHeadFiles?: (ws: string) => Promise<Iterable<string>> | Iterable<string>;
};

/// The archive cannot be read now: what to do next is said.
export class CloudArchiveUnavailable extends Error {}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const posix = (p: string) => p.split(sep).join("/");

type Target = { t: NormalizedS3Target; key: Buffer; client: S3Client };
type Recovery = {
  pages: string;
  phase: "a" | "conv";
  after: string;
  clean: boolean;
  blocked?: boolean;
  found: Map<string, { receipt: CloudReceipt; members: string[] }>;
};
type Preview = { bytes: Buffer; kind: string; version: number };

function previewAttachment({ bytes, kind, version }: Preview, check: () => void) {
  check();
  return { size: bytes.length, kind: version ? kind : "", display: bytes, version,
    body: (async function* () { check(); yield bytes; })() };
}

/// One file of a session that goes with its conversation: where it is (logical: as runtimes name it; `real`: the file
/// there now, the logical one or its packed `.zst`).
type Exclusive = { session: string; real: string };

export class CloudArchive {
  readonly #d: CloudArchiveDeps;
  /// One piece of work a conversation at a time (seal, evict, bring back), each after the one before.
  readonly #locks = new Map<string, Promise<unknown>>();
  /// Conversations currently being deleted: any in-flight `#seal`/`#evict` aborts immediately.
  readonly #deleting = new Set<string>();
  readonly #clients = new Map<string, Target>();
  readonly #active = new Map<string, Set<() => void>>();
  /// Where the round of upkeep goes on from (an archived session, by `(archivedAt, key)`).
  #cursor: { archivedAt: number; key: string } | null = null;
  /// Where the last round of `#derivedOnly` stopped.
  #derivedCursor: { archivedAt: number; key: string } | null = null;

  constructor(d: CloudArchiveDeps) {
    this.#d = d;
  }

  #matches(r: CloudReceipt, target: Target) {
    const binding = receiptTargetScope(this.#d.store, r);
    return binding ? deleteTargetScope(target.t) === binding : r.targetId === target.t.id;
  }

  #targets(transcriptsOnly: boolean): Target[] {
    const configured = this.#d.backup().s3;
    for (const id of this.#clients.keys()) if (!configured.some((t) => t.id === id)) this.#clients.delete(id);
    return configured.filter((t) => !transcriptsOnly || t.includeTranscripts).map((t) => {
      const old = this.#clients.get(t.id);
      if (old && JSON.stringify(t) === JSON.stringify(old.t)) return old;
      const supplied = this.#d.client?.(t);
      const client = supplied instanceof S3Client ? supplied : Object.assign(new S3Client(t, this.#d.s3 ?? {}), supplied);
      const next = { t, key: parseEncryptionKey(t.encryptionKey), client };
      this.#clients.set(t.id, next);
      return next;
    });
  }

  #wsOf(conv: Pick<CloudConversation, "ws">): string | null {
    return conv.ws ?? this.#d.home();
  }

  /// `<prefix>/archive/<wsTag>/<originTag>` of `origin`'s archives (this station's unless said).
  #base(target: Target, ws: string, origin = this.#d.origin()): string {
    return archiveBase(target.t.prefix, target.key, ws, origin);
  }

  #ctx(ws: string, logicalPath: string, origin = this.#d.origin()): Sfb1Context {
    return { ws, origin, logicalPath };
  }

  /// The station that sealed a receipt's archive (one written before it was kept: this one).
  #originOf(receipt: CloudReceipt): string {
    return receipt.origin !== "" ? receipt.origin : this.#d.origin();
  }

  /// What `cloud_archive_objects` knows a target by: its id and the place it names (a target given another endpoint,
  /// bucket or prefix under the same id holds none of what the old one did).
  #scope(target: Target): string {
    return `${target.t.id}:${sha256(`${target.t.endpoint}\n${target.t.bucket}\n${target.t.prefix}`).slice(0, 16)}`;
  }

  /// Work on conversation `anchor`, after whatever else is under way on it.
  #locked<T>(anchor: string, work: () => Promise<T>): Promise<T> {
    const before = this.#locks.get(anchor) ?? Promise.resolve();
    const run = before.then(work, work);
    const settled = run.then(() => {}, () => {});
    this.#locks.set(anchor, settled);
    void settled.then(() => {
      if (this.#locks.get(anchor) === settled) this.#locks.delete(anchor);
    });
    return run;
  }

  // ── Upkeep ──

  #running: Promise<void> | null = null;
  #stopping = false;

  /// Starts a round of `upkeep` unless one runs (archive upkeep's beat, lifecycle.ts `runArchiveUpkeepIfDue`): never
  /// waited on there, so a first upload of gigabytes at the backup's pace holds up no other upkeep.
  kick(now: number): void {
    if (this.#running !== null || this.#stopping) return;
    this.#running = this.upkeep(now)
      .then(() => undefined, (error) => log.warn("copies", "keeping archived conversations' cloud archive failed", { error: (error as Error).message }))
      .finally(() => { this.#running = null; this.#d.wakeCleanup?.(); });
  }

  /// Marks `anchor` as being deleted so any in-flight `#seal`/`#evict` aborts, and waits for its lock to drain.
  async cancelConversation(anchor: string): Promise<void> {
    this.#deleting.add(anchor);
    for (const cancel of this.#active.get(anchor) ?? []) cancel();
    const pending = this.#locks.get(anchor);
    if (pending !== undefined) await pending.catch(() => undefined);
  }

  /// Releases the deleting mark on `anchor` once `deleteSession` has committed.
  releaseConversation(anchor: string): void {
    this.#deleting.delete(anchor);
  }

  /// No round starts from now; the one under way stops at its next conversation, waited for.
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#running;
  }

  /// A round of archive upkeep: drains pending remote deletions, seals archived conversations into each
  /// transcript-carrying target, and evicts those archived past `evictArchivedAfterDays` whose archive checks out.
  async upkeep(now: number): Promise<{ sealed: number; evicted: number }> {
    const done = { sealed: 0, evicted: 0 };
    // Recover restored stations' receipts BEFORE draining delete queue so shared CAS is never deleted during recovery.
    await this.#recover().catch((error) => log.warn("copies", "receipts of a restored station's cloud archives not found", { error: (error as Error).message }));
    await this.#drain(64, true).catch((error) => {
      log.warn("copies", "draining cloud archive delete queue failed", { error: (error as Error).message });
      return 0;
    });
    await this.compact(now, false).catch((error) => log.warn("copies", "archive compaction deferred", { error: (error as Error).message }));
    // (no target to seal into: what Antigravity makes again of an archived conversation goes all the same)
    if (this.#targets(true).length === 0) {
      await this.#derivedOnly(now);
      return done;
    }
    await this.#leftovers();
    const days = this.#d.backup().evictArchivedAfterDays ?? DEFAULT_EVICT_ARCHIVED_AFTER_DAYS;
    const checkMost = this.#d.most?.check ?? CHECK_MOST;
    const sealMost = this.#d.most?.seal ?? SEAL_MOST;
    const evictMost = this.#d.most?.evict ?? EVICT_MOST;
    const seen = new Set<string>();
    const anchors: string[] = [];
    const through = now - SEAL_AFTER_MS;
    let toSeal = 0;
    scan: while (!this.#stopping && anchors.length < checkMost) {
      const page = this.#d.store.archivedSessions(this.#cursor, through);
      if (!page.length) { this.#cursor = null; break; }
      for (const s of page) {
        if (this.#stopping || anchors.length >= checkMost) break scan;
        const anchor = this.#d.store.conversationOf(s.key);
        if (seen.has(anchor)) { this.#cursor = s; continue; }
        const needs = this.#needsSeal(anchor);
        if (needs && toSeal >= sealMost) break scan;
        seen.add(anchor);
        this.#cursor = s;
        try {
          await this.#locked(anchor, async () => {
            await this.dropDerivedCaches(anchor);
            if (needs) await this.#wholeIfStale(anchor, now, days);
          });
          anchors.push(anchor);
          if (needs) toSeal++;
        } catch (error) {
          log.warn("copies", "archive preparation deferred", { error: (error as Error).message });
        }
        await yieldLoop();
      }
    }
    if (this.#stopping) return done;
    if (toSeal) done.sealed = await this.#sealGroups(anchors);
    for (const anchor of anchors) {
      if (days <= 0 || done.evicted >= evictMost || this.#stopping) break;
      try {
        if (await this.#locked(anchor, () => this.#evictIfDue(anchor, now, days))) done.evicted++;
      } catch (error) {
        log.warn("copies", "archive eviction deferred", { error: (error as Error).message });
      }
    }
    return done;
  }

  /// A round of `dropDerivedCaches` alone, over conversations archived a
  /// day (`SEAL_AFTER_MS`), where no target seals them: bounded by CHECK_MOST, going on next round from the first it did not look at (`#derivedCursor`).
  async #derivedOnly(now: number): Promise<void> {
    const seen = new Set<string>();
    let checked = 0;
    for (;;) {
      const page = this.#d.store.archivedSessions(this.#derivedCursor, now - SEAL_AFTER_MS);
      if (page.length === 0) {
        this.#derivedCursor = null;
        return;
      }
      for (const s of page) {
        if (this.#stopping) return;
        const anchor = this.#d.store.conversationOf(s.key);
        if (!seen.has(anchor)) {
          if (checked >= (this.#d.most?.check ?? CHECK_MOST)) return;
          seen.add(anchor);
          checked++;
          await this.#locked(anchor, () => this.dropDerivedCaches(anchor)).catch((error) =>
            log.warn("copies", "an archived conversation's derived caches were not let go", { conversation: anchor, error: (error as Error).message }));
          await yieldLoop();
        }
        this.#derivedCursor = s;
      }
    }
  }

  /// What a bringing back left in the replica directory as the station stopped (a chat read before it was checked).
  async #leftovers(): Promise<void> {
    const dir = join(this.#d.config().dataDir, "replica");
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (name.startsWith("cloud-chat-")) await rm(join(dir, name), { force: true }).catch(() => undefined);
    }
  }

  // ── Sealing ──

  /// A conversation partly in its archive that went on meanwhile (a platform's thread said more; its receipt no longer
  /// holds it) cannot be sealed anew from what is left on the disk: once it is due again, all of it comes back first, so
  /// this round seals it whole and lets it go again (never a conversation stuck half in an archive that is out of date).
  async #wholeIfStale(anchor: string, now: number, days: number): Promise<boolean> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null || !conv.evicted) return false;
    // (with eviction off, one that went on is brought back whole all the same: it stays on the disk from then)
    if (days > 0 && now - conv.maxArchivedAt < days * DAY_MS) return false;
    // Upkeep already checked for missing receipts. Do not repeat the search for each conversation.
    const receipts = this.#d.store.cloudReceipts(anchor);
    if (!receipts.length || receipts.some((r) => r.evictedAt !== null && receiptFresh(r, conv))) return false;
    const read = await this.#chatBack(anchor);
    await this.#transcriptsBack(anchor, read);
    this.#d.store.cloudBack(anchor, this.#d.now());
    log.info("copies", "a conversation that went on in its cloud archive brought back to be sealed again", { conversation: anchor });
    return true;
  }

  /// Whether conversation `anchor` would be sealed into some target now (or brought back whole to be).
  #needsSeal(anchor: string): boolean {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null) return false;
    const receipts = this.#d.store.cloudReceipts(anchor);
    if (conv.evicted) return !receipts.some((r) => r.evictedAt !== null && receiptFresh(r, conv));
    return this.#targets(true).some((t) => !receipts.some((r) => this.#matches(r, t) && receiptFresh(r, conv)));
  }

  async #catalog(target: Target, ws: string, origin: string, write = false) {
    const d = this.#d;
    const access = write ? catalogAccess(d.store, target.t, ws, origin, d.origin(), d.formerly?.() ?? [], d.backup) : null;
    return Catalog.open(target.client, ws, origin, access, write ? undefined : catalogRead(d.store, target.t, ws, origin));
  }

  async seal(anchor: string, targetId: string): Promise<CloudReceipt> {
    const target = this.#targets(true).find((t) => t.t.id === targetId);
    if (!target) throw new Error("No archive target");
    const ws = this.#wsOf(this.#d.store.cloudConversation(anchor));
    if (!ws) throw new Error("No workspace");
    const receipts = await this.#batch(target, ws, [anchor]);
    if (!receipts.length) throw new Error("The conversation changed during seal");
    return receipts[0];
  }

  async #batch(target: Target, ws: string, anchors: string[]) {
    let cancelled = false;
    const cancel = () => { cancelled = true; };
    for (const a of anchors) {
      if (!this.#active.has(a)) this.#active.set(a, new Set());
      this.#active.get(a)!.add(cancel);
    }
    let cat: Catalog | undefined;
    try {
      cat = await this.#catalog(target, ws, this.#d.origin(), true);
      cat.trackUnpublished();
      return await this.#stageBatch(cat, target, ws, anchors, () => cancelled);
    } finally {
      await cat?.discardUnpublished().catch(() => {});
      for (const a of anchors) {
        const jobs = this.#active.get(a)!;
        jobs.delete(cancel);
        if (!jobs.size) this.#active.delete(a);
      }
    }
  }

  async #stageBatch(cat: Catalog, target: Target, ws: string, anchors: string[], cancelled: () => boolean) {
    const store = this.#d.store;
    const staged: [CloudConversation, CloudReceipt][] = [];
    const check = () => {
      if (this.#stopping) throw new Error("the station is stopping");
      if (cancelled() || anchors.some((a) => this.#deleting.has(a))) throw new Error("Archive cancelled");
    };
    const writer = new ArchiveWriter(cat, store, check);
    for (const anchor of anchors) {
      check();
      const conv = store.cloudConversation(anchor);
      if (conv.blocked || conv.evicted || this.#wsOf(conv) !== ws) continue;
      const { realData, files } = await this.#exclusive(conv);
      const transcripts: TranscriptFile[] = [];
      for (const f of files) transcripts.push(await writer.transcript(realData, f.session, f.real));
      const attachments: Attachment[] = [];
      for (const m of conv.members) {
        for (const file of await uploadsOf(this.#d.config().dataDir, m.key, m.workspace, realData)) {
          attachments.push(await writer.attachment(m.key, file, fileSha256));
        }
      }
      staged.push([conv, await writer.stage(conv, transcripts, attachments, this.#d.now())]);
      if (writer.bytes >= 8 << 20) break;
    }
    if (!staged.length) return [];
    check();
    const unchanged = (a: CloudConversation, b: CloudConversation) => !b.blocked && !b.evicted && sameState(a, b);
    for (const [conv] of staged) {
      if (!unchanged(conv, store.cloudConversation(conv.anchor))) throw new Error("The conversation changed during seal");
    }
    await cat.commit([], this.#d.now(), check);
    const receipts: CloudReceipt[] = [];
    for (const [conv, receipt] of staged) {
      if (!this.#deleting.has(conv.anchor) && store.putCloudReceiptIf(receipt, (b) => unchanged(conv, b), deleteTargetScope(target.t))) receipts.push(receipt);
      else store.cloudDeleteQueueEnqueueOne(receipt, deleteTargetScope(target.t));
    }
    return receipts;
  }

  async #sealGroups(anchors: string[]) {
    const sealed = new Set<string>();
    for (const target of this.#targets(true)) {
      const groups = new Map<string, string[]>();
      for (const anchor of anchors) {
        const conv = this.#d.store.cloudConversation(anchor);
        const ws = this.#wsOf(conv);
        if (!ws || conv.blocked || conv.evicted) continue;
        if (this.#d.store.cloudReceipts(anchor).some((r) => this.#matches(r, target) && receiptFresh(r, conv))) continue;
        if (!groups.has(ws)) groups.set(ws, []);
        groups.get(ws)!.push(anchor);
      }
      for (const [ws, group] of groups) {
        try {
          for (const r of await this.#batch(target, ws, group)) sealed.add(r.conversationKey);
        } catch (error) {
          log.warn("copies", "archive batch deferred", { target: target.t.id, error: (error as Error).message });
        }
      }
    }
    return sealed.size;
  }

  /// The transcripts and files that go with conversation `conv` alone: under the data directory, of its sessions, and
  /// gone on with by no session of another conversation (store `transcriptReferencedOutside`). Unreadable: throws.
  async #exclusive(conv: CloudConversation): Promise<{ realData: string; files: Exclusive[] }> {
    const { dataDir, profiles } = this.#d.config();
    const realData = await realpath(dataDir);
    const keys = new Set(conv.members.map((m) => m.key));
    const out = new Map<string, Exclusive>();
    const add = async (session: string, path: string) => {
      const st = await lstat(path).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
      if (st === null || !st.isFile()) return;
      const real = await realpath(path);
      if (!within(real, realData)) return;
      if (!out.has(real)) out.set(real, { session, real });
    };
    for (const m of conv.members) {
      const row = this.#d.store.getSession(m.key);
      if (row === null) continue;
      const copy = this.#d.transcriptCopy?.(m.key);
      if (copy !== undefined) await add(m.key, copy);
      for (const source of this.#d.store.runtimeSessionSources(m.key, row)) {
        if (this.#d.store.transcriptReferencedOutside(source.runtime, source.id, keys)) continue;
        const runtime = runtimeNamed(source.runtime);
        if (!runtime) continue;
        const homes = homesFirst(profiles, source.profile);
        if (runtime === "mar") {
          for (const path of await marFiles(realData, source.id)) await add(m.key, path);
          continue;
        }
        const found = (await transcriptPathsSoon(runtime, dataDir, homes, [source.id], sessionPlaces(row), { retryMisses: true })).paths[0];
        if (found !== undefined) {
          const logical = found.endsWith(".zst") ? found.slice(0, -4) : found;
          await add(m.key, logical);
          await add(m.key, packed(logical));
          if (runtime === "claude") {
            const sub = join(dirname(logical), basename(logical, ".jsonl"));
            for (const f of await filesUnder(sub, realData)) await add(m.key, f);
          }
        }
        if (runtime === "agy" && AGY_ID.test(source.id)) {
          for (const home of homes) {
            for (const f of await agyFiles(home, source.id, realData)) await add(m.key, f);
          }
        }
      }
    }
    return { realData, files: [...out.values()] };
  }

  /// What Antigravity makes again itself of an archived conversation's runs (agents/agy-kept.ts `AGY_REMADE`), let go
  /// once it is archived and idle, where no session of another conversation goes on with them, in every home of the
  /// station that keeps it (`agyHomes`), before it is sealed or with no target to seal into (`#derivedOnly`). Never its
  /// scratch: an agent's own work, which no archive holds (`agyFiles`), goes only with its session.
  async dropDerivedCaches(anchor: string): Promise<number> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null) return 0;
    const { dataDir, profiles } = this.#d.config();
    const realData = await realpath(dataDir).catch(() => null);
    if (realData === null) return 0;
    // (on the data directory's own file system alone: one mounted in or as what is made again stays, agy-kept.ts `agyRemoveOneFs`)
    const dev = (await lstat(realData, { bigint: true }).catch(() => null))?.dev;
    if (dev === undefined) return 0;
    const keys = new Set(conv.members.map((m) => m.key));
    let dropped = 0;
    for (const m of conv.members) {
      for (const source of this.#d.store.runtimeSessionSources(m.key)) {
        if (source.runtime !== "agy" || !AGY_ID.test(source.id)) continue;
        if (this.#d.store.transcriptReferencedOutside(source.runtime, source.id, keys)) continue;
        for (const home of await agyHomes(dataDir, homesFirst(profiles, source.profile))) {
          for (const dir of agyKept(home, source.id)?.remade ?? []) {
            const st = await lstat(dir).catch(() => null);
            if (st === null || !st.isDirectory()) continue;
            if ((await agyOwnReal(home, dir, realData)) === null) continue;
            await agyRemoveOneFs(dir, dev);
            dropped++;
          }
        }
      }
    }
    return dropped;
  }

  // ── Eviction ──

  /// The receipt of `anchor` that can be relied on now: on a target still configured to keep transcripts, sealed with
  /// the chat and transcripts whole and holding the conversation as it stands.
  #usableReceipt(anchor: string, conv: CloudConversation): { receipt: CloudReceipt; target: Target } | null {
    const targets = this.#targets(true);
    for (const receipt of this.#d.store.cloudReceipts(anchor)) {
      const target = targets.find((t) => this.#matches(receipt, t));
      if (target !== undefined && receiptFresh(receipt, conv)) return { receipt, target };
    }
    return null;
  }

  async #evictIfDue(anchor: string, now: number, days: number): Promise<boolean> {
    const conv = this.#d.store.cloudConversation(anchor);
    if (conv.blocked !== null || conv.wholly) return false;
    if (now - conv.maxArchivedAt < days * DAY_MS) return false;
    if (conv.members.some((m) => this.#d.restoring?.(m.key) === true)) return false;
    const usable = this.#usableReceipt(anchor, conv);
    if (usable === null) return false;
    // Brought back to be read lately: it stays a while.
    if (usable.receipt.touchedAt !== null && now - usable.receipt.touchedAt < BACK_KEEP_MS) return false;
    return await this.#evict(anchor, conv, usable);
  }

  /// Lets conversation `anchor` go from the disk now, whatever its age, if its archive checks out (tests, and an
  /// owner's explicit ask). False: it did not.
  evictNow(anchor: string): Promise<boolean> {
    return this.#locked(anchor, async () => {
      const conv = this.#d.store.cloudConversation(anchor);
      if (conv.blocked !== null || conv.wholly) return false;
      const usable = this.#usableReceipt(anchor, conv);
      return usable === null ? false : await this.#evict(anchor, conv, usable);
    });
  }

  async #evict(anchor: string, conv: CloudConversation, { receipt, target }: { receipt: CloudReceipt; target: Target }): Promise<boolean> {
    if (this.#deleting.has(anchor) || cmftBlocksEviction(this.#d.store.db, anchor)) return false;
    let manifest: Manifest;
    let read: ArchiveRead;
    try {
      read = await this.#openReceipt(target, receipt, "");
      manifest = read.manifest;
      await read.verify();
    } catch (error) {
      if (error instanceof S3HttpError && error.status === 404) this.#d.store.cloudReceiptStale(anchor, receipt.targetId);
      log.warn("copies", "the archive is incomplete or unreachable", { anchor, error: (error as Error).message });
      return false;
    }
    // What goes is what the archive holds byte for byte, of this conversation alone (found again now).
    const { realData, files } = await this.#exclusive(conv);
    const held = new Map(manifest.transcripts.map((t) => [t.path, t]));
    const going: string[] = [];
    for (const f of files) {
      const t = held.get(posix(relative(realData, f.real)));
      if (t === undefined || (await fileSha256(f.real)) !== t.sha256) {
        log.warn("copies", "a transcript is not in the conversation's cloud archive as it is: it stays on the disk, sealed again", { conversation: anchor, path: f.real });
        this.#d.store.cloudReceiptStale(anchor, receipt.targetId);
        return false;
      }
      going.push(f.real);
    }
    const uploads: string[] = [];
    const sent = new Set(manifest.attachments.map((a) => `${a.session}\n${a.name}\n${a.sha256}`));
    const dataDir = this.#d.config().dataDir;
    for (const m of conv.members) {
      for (const file of await uploadsOf(dataDir, m.key, m.workspace, realData)) {
        if (!sent.has(`${m.key}\n${basename(file)}\n${await fileSha256(file)}`)) {
          log.warn("copies", "a file sent in a conversation is not in its cloud archive: it stays on the disk, sealed again", { conversation: anchor, file });
          this.#d.store.cloudReceiptStale(anchor, receipt.targetId);
          return false;
        }
        uploads.push(file);
      }
    }
    const targets = this.#d.store.cloudReceipts(anchor).filter((r) => r.targetId === receipt.targetId || receiptFresh(r, conv)).map((r) => r.targetId);
    const plan = { anchor, members: conv.members.map((m) => m.key), threads: conv.threads, maxArchivedAt: conv.maxArchivedAt, maxN: conv.maxN, targets };
    // (its target as it was checked: one pointed elsewhere meanwhile holds none of it)
    if (this.#deleting.has(anchor)) return false;
    const now = this.#targets(true).find((t) => t.t.id === target.t.id);
    if (now === undefined || this.#scope(now) !== this.#scope(target) || now.t.encryptionKey !== target.t.encryptionKey) return false;
    read.check();
    if (!this.#d.store.cloudEvict(plan)) return false;
    for (const path of [...going, ...uploads]) {
      const real = await realpath(path).catch(() => null);
      if (real === null || !within(real, realData)) continue;
      await rm(path, { force: true }).catch((error) => log.warn("copies", "a file let go to the cloud archive was not removed", { path, error: (error as Error).message }));
    }
    log.info("copies", "an archived conversation let go to its cloud archive", { conversation: anchor, target: target.t.id, transcripts: going.length, uploads: uploads.length });
    return true;
  }

  // ── Bringing back ──

  async #read(target: Target, r: CloudReceipt, replayKey = "") {
    try {
      return await this.#openReceipt(target, r, replayKey);
    } catch (error) {
      if (!r.manifestKey.startsWith("a:") || !(error instanceof S3HttpError && error.status === 404)) throw error;
      return this.#openReceipt(target, r, replayKey);
    }
  }

  // A cold snapshot can still name the author who owned a shared picture.
  // Read a replacement only for the same pending deletion. Do not advance the pin.
  async #replayOwners(target: Target, r: CloudReceipt, cat: Catalog, m: Manifest | null, replayKey: string) {
    const d = this.#d;
    const store = d.store;
    const invalid = () => new Error("Cannot verify the shared archive after deletion");
    const conv = store.cloudConversation(r.conversationKey);
    const survivors = m?.members ?? [];
    const removed = conv.members.filter(a => !survivors.includes(a.key));
    const expected = removed.length ? removed : conv.members.filter(a => a.key === replayKey);
    if (!expected.some(a => a.key === replayKey)) throw invalid();
    const binding = deleteTargetScope(target.t);
    // Only the active page schedules work. Later pages still prove the other removals.
    const pending = () => expected.some(a => {
      if (a.key !== replayKey) return false;
      const job = store.cloudReplay?.pending?.(r.ws, binding, r.origin, a.key);
      return job && job.createdAt === a.createdAt && job.targetId === target.t.id && job.base === cat.fence.base;
    });
    if (r.evictedAt === null || !pending() || !conv.evicted || survivors.length + removed.length !== conv.members.length ||
        !conv.members.some(a => a.key === r.conversationKey) || new Set(survivors).size !== survivors.length) throw invalid();
    const access = catalogAccess(store, target.t, r.ws, r.origin, d.origin(), d.formerly?.() ?? [], d.backup);
    access.check();
    const needed = new Set(expected.map(a => cat.fence.sessionTag(a.key, a.createdAt)));
    const tags = (await cat.get("m:" + r.archiveId))?.split(" ");
    const current = await cat.fence.read(access.pin, async events => {
      for (const event of events) needed.delete(event.sessionTag);
    });
    access.check();
    if (!current?.root || current.pin.hash !== cat.revisionHash || needed.size || !pending() || (m && tags?.length !== survivors.length)) throw invalid();
    const now = store.cloudConversation(r.conversationKey);
    if (now.members.length !== conv.members.length || !now.members.every(a =>
      (a.ws ?? d.home()) === r.ws && conv.members.some(b => b.key === a.key && b.createdAt === a.createdAt))) throw invalid();
    if (!m) {
      if (now.members.length > 64 || now.threads.length > 512) throw invalid();
      return removed.map(a => a.key);
    }
    if (!tags) throw invalid();
    for (const [i, key] of m.members.entries()) {
      const member = now.members.find(a => a.key === key);
      if (!member || tags[i] !== cat.fence.sessionTag(key, member.createdAt)) throw invalid();
    }
    const threads = store.db.prepare(`SELECT DISTINCT thread FROM thread_sessions INDEXED BY thread_sessions_session
      WHERE session IN (SELECT value FROM json_each(?)) LIMIT 513`).all(JSON.stringify(m.members));
    if (threads.length !== m.threads.length || !threads.every(t => m.threads.includes(Number(t.thread))) ||
        m.attachments.some(a => !m.members.includes(a.session)) || m.transcripts.some(t => !m.members.includes(t.session))) throw invalid();
    return removed.map(a => a.key);
  }

  async #openReceipt(target: Target, r: CloudReceipt, replayKey: string) {
    assertReceiptTarget(this.#d.store, r, target.t, this.#d.origin());
    const origin = this.#originOf(r);
    const base = this.#base(target, r.ws, origin);
    const cat = replayKey ? await Catalog.open(target.client, r.ws, origin, null) :
      STATION.test(origin) ? await this.#catalog(target, r.ws, origin) : null;
    const key = "a:" + r.archiveId;
    const text = cat ? await cat.get(key) : null;
    let m: Manifest;
    let rewrittenOwners: string[] = [];
    if (cat && text !== null) {
      m = archiveManifest(cat, key, text);
      if (sha256(text) !== r.manifestSha256) {
        if (await cat.get("u:" + r.archiveId + ":" + r.manifestSha256) !== "1") {
          throw new Error("The archive receipt does not match its manifest");
        }
      }
      if (replayKey) rewrittenOwners = await this.#replayOwners(target, r, cat, m, replayKey);
      else if (this.#d.store.cloudReplay?.busy(r.ws, deleteTargetScope(target.t), origin)) {
        const pending = this.#d.store.cloudReplay;
        if (this.#d.store.cloudConversation(r.conversationKey).members.some(a =>
          pending.pending?.(r.ws, deleteTargetScope(target.t), origin, a.key))) throw new Error("Session cleanup pending");
      }
    } else {
      if (replayKey || !/^[0-9a-f]{32}$/.test(r.archiveId) || r.manifestKey !== base + "/conv/" + r.archiveId + "/manifest.json.enc" ||
          (cat && await cat.get("x:" + r.archiveId))) {
        throw new S3HttpError(404, "Missing archive manifest");
      }
      const enc = await target.client.getObject(r.manifestKey, MANIFEST_MOST + 1024 * 1024);
      const plain = sfb1Open(target.key, this.#ctx(r.ws, "archive/conv/" + r.archiveId + "/manifest", origin), enc);
      if (sha256(plain) !== r.manifestSha256) throw new Error("The legacy manifest changed");
      m = JSON.parse(plain.toString()) as Manifest;
      checkLegacyPaths(m, target.key, base);
    }
    if (m.v !== 1 || m.ws !== r.ws || m.origin !== origin || (!m.members.includes(r.conversationKey) && !rewrittenOwners.includes(r.conversationKey)) ||
        m.archiveId !== r.archiveId || m.transcriptsComplete !== true) throw new Error("Invalid archive manifest");
    if (cat?.read && !cat.read.allowed(m.members)) throw new Error("This archive includes a deleted session.");
    return new ArchiveRead(cat ?? { client: target.client, key: target.key, ws: r.ws, origin }, m, rewrittenOwners, !!replayKey);
  }

  /// The archive conversation `anchor` was let go to, on a target still configured (credentials there); one with no
  /// receipt here (a station restored from a copy) has its receipt found again in the targets first.
  async #evictedFrom(anchor: string, replayKey = ""): Promise<{ receipt: CloudReceipt; target: Target }> {
    if (this.#d.store.cloudReceipts(anchor).length === 0) await this.#recover();
    const receipts = this.#d.store.cloudReceipts(anchor).filter((r) => r.evictedAt !== null);
    const targets = this.#targets(false);
    for (const receipt of receipts) {
      const target = targets.find((t) => this.#matches(receipt, t));
      if (!target) continue;
      if (replayKey && !this.#d.store.cloudReplay?.pending?.(receipt.ws, deleteTargetScope(target.t), receipt.origin, replayKey)) continue;
      return { receipt, target };
    }
    const named = receipts.map((r) => r.targetId).join(", ") || "none";
    throw new CloudArchiveUnavailable(`this conversation is kept in its cloud archive on the S3/R2 target ${named}, which is not configured on this station: add it again in the station's backup settings, with the same encryption key, to read it`);
  }

  #recovering: Promise<void> | null = null;

  /// The receipts of conversations let go to the cloud that have none here (a station restored from a copy, whose
  /// rows came without them), found again in the targets: the manifests this station and those it took the place of
  /// sealed, each read and checked, the newest of a conversation taken. One search at a time.
  #recover(only?: Target): Promise<void> {
    this.#recovering ??= this.#recoverNow(only).finally(() => (this.#recovering = null));
    return this.#recovering;
  }

  /// When each `(target, workspace, origin)` was last searched: not searched again within RECOVER_AGAIN_MS (a
  /// conversation whose archive is nowhere would have every read list the bucket again).
  readonly #searched = new Map<string, number>();
  // Only a complete pass without errors permits shared object cleanup.
  readonly #verifiedRecoveryScopes = new Set<string>();
  readonly #recovery = new Map<string, Recovery | null>();

  #recoveryWorkspaces(target: Target) {
    const wss = new Set(this.#d.store.cloudUnreceiptedWs(target.t.id)
      .map(w => w || this.#d.home()).filter((w): w is string => w !== null));
    // Another origin can supply the last missing receipt before this origin finishes.
    const prefix = deleteTargetScope(target.t) + "\n";
    for (const at of this.#recovery.keys()) if (at.startsWith(prefix)) wss.add(at.split("\n")[1]);
    return wss;
  }

  #hasUnverifiedRecovery(target: Target, allowPartial = false): boolean {
    const origins = [...new Set([this.#d.origin(), ...(this.#d.formerly?.() ?? [])])];
    const scope = deleteTargetScope(target.t);
    for (const ws of this.#recoveryWorkspaces(target)) {
      for (const origin of origins) {
        const at = `${scope}\n${ws}\n${origin}`;
        const pass = this.#recovery.get(at);
        if (!this.#verifiedRecoveryScopes.has(at) && !(allowPartial && pass && !pass.blocked)) return true;
      }
    }
    return false;
  }

  // Keep the newest receipt across pages. A partial pass cannot decide which archive to keep.
  async #recoverPage(target: Target, ws: string, origin: string, cat: Catalog | null, pass: Recovery) {
    let left = Math.min(this.#d.most?.recover ?? RECOVER_MOST, RECOVER_MOST);
    const remember = (m: Manifest, key: string, hash: string) => {
      const was = pass.found.get(m.conversationKey);
      if (was && was.receipt.uploadedAt >= m.sealedAt) return;
      pass.found.set(m.conversationKey, { members: m.members, receipt: {
        conversationKey: m.conversationKey, targetId: target.t.id, ws, origin, archiveId: m.archiveId,
        manifestKey: key, manifestSha256: hash, maxArchivedAt: m.maxArchivedAt, maxN: m.maxEntryNByThread,
        hasChat: true, hasTranscripts: true, uploadedAt: m.sealedAt, evictedAt: this.#d.now(), touchedAt: null,
        bytesChat: m.chatBlob.rawSize, bytesTranscripts: 0, bytesUploads: 0,
      } });
    };
    if (pass.phase === "a") {
      if (cat) for await (const [key, text] of cat.scan("a:", pass.after)) {
        if (left === 0 || this.#stopping) return false;
        remember(archiveManifest(cat, key, text), key, sha256(text));
        pass.after = key;
        left--;
      }
      pass.phase = "conv";
      pass.after = "";
    }
    const base = this.#base(target, ws, origin);
    const prefix = base + "/conv/";
    let previous = pass.after;
    let truncated = false;
    const complete = await target.client.listPrefixPages(prefix, async keys => {
      const suffix = "/manifest.json.enc";
      const manifests: [string, string][] = [];
      for (const key of keys) {
        if (!key.startsWith(prefix) || key <= previous) throw new Error("Invalid archive listing");
        previous = key;
        if (key.endsWith(suffix)) manifests.push([key, key.slice(prefix.length, -suffix.length)]);
      }
      // The catalog groups checks by page. Advance the S3 cursor in listing order.
      const valid = (id: string) => /^[0-9a-f]{32}$/.test(id);
      const visible = new Set<string>();
      if (cat) for await (const id of cat.visibleLegacy(manifests.map(([, id]) => id).filter(valid))) visible.add(id);
      for (const [key, id] of manifests) {
        if (!valid(id)) {
          pass.clean = false;
          log.warn("copies", "a cloud archive manifest has an invalid name", { key });
          pass.after = key;
          continue;
        }
        if (cat && !visible.has(id)) {
          pass.after = key;
          continue;
        }
        if (!left || this.#stopping) {
          truncated = true;
          return false;
        }
        left--;
        try {
          const plain = sfb1Open(target.key, this.#ctx(ws, `archive/conv/${id}/manifest`, origin), await target.client.getObject(key, MANIFEST_MOST + 1024 * 1024));
          const m = JSON.parse(plain.toString("utf8")) as Manifest;
          if (m.v !== 1 || m.archiveId !== id || m.transcriptsComplete !== true || m.ws !== ws || m.origin !== origin ||
              !Array.isArray(m.members) || !m.members.includes(m.conversationKey)) throw new Error("Invalid legacy manifest");
          checkLegacyPaths(m, target.key, base);
          remember(m, key, sha256(plain));
        } catch (error) {
          pass.clean = false;
          pass.blocked = true;
          log.warn("copies", "a cloud archive's manifest not read", { key, error: (error as Error).message });
        }
        pass.after = key;
      }
      return true;
    }, pass.after);
    if (!complete && !truncated) throw new Error("Incomplete archive listing");
    return !truncated;
  }

  async #recoverNow(only?: Target): Promise<void> {
    const origins = [...new Set([this.#d.origin(), ...(this.#d.formerly?.() ?? [])])];
    const now = this.#d.now();
    const visited = new Set<string>();
    const targets = only ? [only] : this.#targets(false);
    if (!only) {
      const scopes = new Set(targets.map(t => deleteTargetScope(t.t)));
      for (const at of this.#recovery.keys()) {
        const [scope, , origin] = at.split("\n");
        if (!scopes.has(scope) || !origins.includes(origin)) this.#recovery.delete(at);
      }
    }
    for (const target of targets) {
      for (const ws of this.#recoveryWorkspaces(target)) {
        for (const origin of origins) {
          const scope = deleteTargetScope(target.t);
          const at = `${scope}\n${ws}\n${origin}`;
          if (visited.has(at)) continue;
          visited.add(at);
          const last = this.#searched.get(at);
          if (only ? this.#verifiedRecoveryScopes.has(at) : last !== undefined && now - last < RECOVER_AGAIN_MS) continue;
          this.#searched.delete(at);
          this.#verifiedRecoveryScopes.delete(at);
          const prior = this.#recovery.get(at);
          // Keep the scope blocked if a retry fails after we restore the last receipt.
          this.#recovery.set(at, null);
          let cat: Catalog | null;
          let pass: Recovery;
          try {
            cat = STATION.test(origin) ? await this.#catalog(target, ws, origin) : null;
            const pages = cat?.archivePagesHash ?? "";
            pass = prior?.pages === pages ? prior : { pages, phase: "a", after: "", clean: true, found: new Map() };
            const complete = await this.#recoverPage(target, ws, origin, cat, pass);
            // A legacy retirement can change x: without changing an archive page.
            if (complete && prior === pass && cat) {
              const legacy = [...pass.found.values()].filter(x => !x.receipt.manifestKey.startsWith("a:"));
              const ids = legacy.map(x => x.receipt.archiveId);
              let visible = 0;
              for await (const _ of cat.visibleLegacy(ids)) visible++;
              if (visible !== ids.length) continue;
            }
            cat?.read?.check();
            if (this.#stopping) return;
            if (!this.#d.backup().s3.some(t => t.id === target.t.id && deleteTargetScope(t) === scope)) continue;
            if (!complete) {
              this.#recovery.set(at, pass);
              continue;
            }
          } catch (error) {
            log.warn("copies", "a target's cloud archive listing failed during recovery", { target: target.t.id, ws, origin, error: (error as Error).message });
            continue;
          }
          for (const { receipt, members } of pass.found.values()) {
            if (cat?.read && !cat.read.allowed(members)) continue;
            try {
              receipt.targetId = target.t.id;
              let resolvedAnchor: string | null = null;
              const directConv = this.#d.store.cloudConversation(receipt.conversationKey);
              if (directConv.evicted) {
                resolvedAnchor = receipt.conversationKey;
              } else if (directConv.members.length === 0) {
                // Multi-member conversation re-anchored after original anchor deletion: resolve surviving member's current anchor.
                for (const mk of members) {
                  if (mk === "" || mk === receipt.conversationKey) continue;
                  const candidateAnchor = this.#d.store.conversationOf(mk);
                  if (candidateAnchor !== "" && this.#d.store.cloudConversation(candidateAnchor).evicted) {
                    resolvedAnchor = candidateAnchor;
                    break;
                  }
                }
              }
              if (resolvedAnchor === null) continue;
              const resolvedReceipt: CloudReceipt = resolvedAnchor === receipt.conversationKey ? receipt : { ...receipt, conversationKey: resolvedAnchor };
              const conv = this.#d.store.cloudConversation(resolvedAnchor);
              if (!receiptFresh(resolvedReceipt, conv)) continue;
              if (this.#d.store.cloudReceipts(resolvedAnchor).some((r) => this.#matches(r, target) &&
                  receiptFresh(r, conv) && r.uploadedAt >= resolvedReceipt.uploadedAt)) continue;
              this.#d.store.putCloudReceiptIf(resolvedReceipt, (c) => c.evicted, STATION.test(origin) ? deleteTargetScope(target.t) : "");
              log.info("copies", "a restored conversation's cloud archive found again", { conversation: resolvedAnchor, target: target.t.id });
            } catch (error) {
              pass.clean = false;
              pass.blocked = true;
              log.warn("copies", "a cloud archive receipt recovery DB write failed", { conversation: receipt.conversationKey, target: target.t.id, error: (error as Error).message });
            }
          }
          this.#searched.set(at, now);
          if (pass.clean) {
            this.#recovery.delete(at);
            this.#verifiedRecoveryScopes.add(at);
          } else if (!pass.blocked) {
            // Invalid names allow private withdrawals. Retry from the start before shared cleanup.
            this.#recovery.set(at, { pages: pass.pages, phase: "a", after: "", clean: true, found: new Map() });
          }
        }
      }
    }
  }

  #anchorOfThread(thread: number): string | null {
    const s = this.#d.store.threadSessions(thread)[0]?.session;
    return s === undefined ? null : this.#d.store.conversationOf(s);
  }

  /// The chats of `threads` read from their cloud archive back into the store (each conversation once).
  async chats(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    const anchors = new Set<string>();
    for (const t of this.#d.store.cloudEvictedThreads(threads)) {
      const a = this.#anchorOfThread(t);
      if (a !== null) anchors.add(a);
    }
    for (const a of anchors) {
      signal?.throwIfAborted();
      await this.#locked(a, () => this.#chatBack(a));
    }
    // (a read asks again only for what is back: one left away would be refused again and again)
    const left = this.#d.store.cloudEvictedThreads(threads);
    if (left.length > 0) throw new CloudArchiveUnavailable(`the chat of thread ${left.join(", ")} is in a cloud archive that names it no more: show its conversation again to bring all of it back`);
  }

  /// The transcripts (and files sent) of `sessions` read back from their cloud archive.
  async transcripts(sessions: readonly string[], signal?: AbortSignal): Promise<void> {
    const anchors = new Set<string>();
    for (const k of sessions) if (this.#d.store.cloudEvictedSession(k)) anchors.add(this.#d.store.conversationOf(k));
    for (const a of anchors) {
      signal?.throwIfAborted();
      await this.#locked(a, () => this.#transcriptsBack(a));
    }
    const left = sessions.filter((k) => this.#d.store.cloudEvictedSession(k));
    if (left.length > 0) throw new CloudArchiveUnavailable(`the history of ${left.join(", ")} is in a cloud archive that names it no more: show its conversation again to bring all of it back`);
  }

  // No manifest remains after the final deletion. Only a verified event for
  // every local instance can waive a transfer. Recheck the set inside the write.
  async restoreForDeletion(anchor: string, key: string) {
    const { receipt, target } = await this.#evictedFrom(anchor, key);
    const store = this.#d.store;
    assertReceiptTarget(store, receipt, target.t, this.#d.origin());
    const cat = await Catalog.open(target.client, receipt.ws, receipt.origin, null);
    if (await cat.get("a:" + receipt.archiveId) !== null) {
      await this.bringBack(anchor, undefined, key);
      return;
    }
    const snapshot = () => {
      const conv = store.cloudConversation(anchor);
      if (store.db.prepare(`SELECT 1 FROM thread_sessions WHERE thread IN (SELECT value FROM json_each(?))
        AND session NOT IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(conv.threads), JSON.stringify(conv.members.map(a => a.key)))) {
        throw new Error("The shared chat changed during backup replay.");
      }
      const links = store.db.prepare("SELECT thread,session,joined_at,left_at FROM thread_sessions " +
        "WHERE thread IN (SELECT value FROM json_each(?)) ORDER BY thread,session LIMIT 32769").all(JSON.stringify(conv.threads));
      if (links.length > 32768) throw new Error("Too many members in a shared archive");
      return JSON.stringify([conv.members, conv.threads, links]);
    };
    const before = snapshot();
    await this.#replayOwners(target, receipt, cat, null, key);
    return () => {
      if (snapshot() !== before || !store.cloudReplay?.pending?.(receipt.ws, deleteTargetScope(target.t), receipt.origin, key)) {
        throw new Error("The shared chat changed during backup replay.");
      }
    };
  }

  /// Everything of conversation `anchor` back on the disk (as it is shown again): its chat, transcripts and files.
  /// Throws `CloudArchiveUnavailable` (or the target's error) when it cannot be: nothing of it is lost, it stays in its
  /// archive and is brought back the next time.
  /// `then`: done under the same lock once it is back (shown again: no eviction can come between).
  bringBack(anchor: string, then?: () => void, replayKey = ""): Promise<void> {
    return this.#locked(anchor, async () => {
      if (this.#d.store.cloudConversation(anchor).evicted) {
        const read = await this.#chatBack(anchor, replayKey);
        await this.#transcriptsBack(anchor, read, replayKey);
        this.#d.store.cloudBack(anchor, this.#d.now());
      }
      then?.();
    });
  }

  /// Its receipts say it is back once nothing of it is away any more (its chat and history read back apart), else it
  /// was read now (its eviction waits a while).
  #broughtBack(anchor: string): void {
    if (this.#d.store.cloudConversation(anchor).evicted) this.#d.store.touchCloudArchive(anchor, this.#d.now());
    else this.#d.store.cloudBack(anchor, this.#d.now());
  }

  /// Whether any of conversation `anchor` is in its cloud archive rather than on the disk.
  evicted(anchor: string): boolean {
    return this.#d.store.cloudConversation(anchor).evicted;
  }

  async #chatBack(anchor: string, replayKey = ""): Promise<ArchiveRead | undefined> {
    const conv = this.#d.store.cloudConversation(anchor);
    const threads = this.#d.store.cloudEvictedThreads(conv.threads);
    if (threads.length === 0) return;
    const { receipt, target } = await this.#evictedFrom(anchor, replayKey);
    const read = await this.#read(target, receipt, replayKey);
    const m = read.manifest;
    const wanted = new Set(threads);
    // Only a verified rewrite during deletion replay can redirect a retained tail row.
    const uploads = new Map<string, string>();
    if (read.rewrittenOwners.length) {
      const dirs = new Map<string, string>();
      for (const member of conv.members) {
        const dir = sessionUploadsDir(this.#d.config().dataDir, member.key, member.workspace);
        dirs.set(member.key, dir);
        if (read.rewrittenOwners.includes(member.key)) uploads.set(dir, member.key);
      }
      for (const a of m.attachments) {
        const dir = dirs.get(a.session);
        if (dir && m.members.includes(a.session) && a.name === basename(a.name) && a.name !== "." && a.name !== ".." && a.name) {
          uploads.set(join(dir, a.name), a.session);
        }
      }
    }
    // (every turn of its sessions: one whose history came back first is out of the archive, its turns not yet)
    const sessions = new Set(conv.members.map((x) => x.key));
    // Read whole into a file first and checked against the manifest: nothing goes into the store from a chat that is
    // not the one sealed (cut short, or another).
    const dir = join(this.#d.config().dataDir, "replica");
    await mkdir(dir, { recursive: true });
    const scratch = join(dir, `cloud-chat-${randomBytes(6).toString("hex")}.jsonl`);
    try {
      const out = await open(scratch, "wx", 0o600);
      await pipeline(Readable.from(read.chat()), out.createWriteStream());
      if ((await fileSha256(scratch)) !== m.chatBlob.sha256) throw new Error("the cloud archive's chat is not the one sealed");
      let batch: CloudRow[] = [];
      const flush = () => {
        read.check();
        if (batch.length > 0) this.#d.store.cloudRestoreRows(threads, batch, uploads);
        batch = [];
      };
      const take = (line: string) => {
        if (line === "") return;
        const row = JSON.parse(line) as CloudRow;
        if (!(RESTORED_TABLES as readonly string[]).includes(row.t)) return;
        const ofThread = row.t !== "turns" && wanted.has(Number(row.r.thread));
        const ofSession = row.t === "turns" && sessions.has(String(row.r.session_key));
        if (ofThread || ofSession) batch.push(row);
        if (batch.length >= CLOUD_ROWS_PAGE) flush();
      };
      const input = await open(scratch, "r");
      try {
        const decoder = new TextDecoder();
        let rest = "";
        for await (const piece of input.createReadStream({ highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
          rest += decoder.decode(piece, { stream: true });
          const lines = rest.split("\n");
          rest = lines.pop()!;
          for (const line of lines) take(line);
          flush();
          await yieldLoop();
        }
        rest += decoder.decode();
        take(rest);
        flush();
      } finally {
        await input.close();
      }
    } finally {
      await rm(scratch, { force: true });
    }
    read.check();
    this.#d.store.cloudChatBack(threads);
    this.#broughtBack(anchor);
    log.info("copies", "a conversation's chat brought back from its cloud archive", { conversation: anchor, threads: threads.length });
    return read;
  }

  async #transcriptsBack(anchor: string, shared?: ArchiveRead, replayKey = ""): Promise<void> {
    const conv = this.#d.store.cloudConversation(anchor);
    const keys = conv.members.filter((m) => m.evictedAt !== null).map((m) => m.key);
    if (keys.length === 0) return;
    const { receipt, target } = await this.#evictedFrom(anchor, replayKey);
    const read = shared && shared.manifest.archiveId === receipt.archiveId ? shared : await this.#read(target, receipt, replayKey);
    const m = read.manifest;
    const realData = await realpath(this.#d.config().dataDir);
    for (const t of m.transcripts) {
      if (!keys.includes(t.session)) continue;
      const parts = t.path.split("/");
      const path = join(realData, ...parts);
      if (isAbsolute(t.path) || t.path.includes("\\") || parts.some((p) => p === "" || p === "." || p === "..") || !within(path, realData)) {
        throw new Error(`the cloud archive names a file outside the station's data: ${t.path}`);
      }
      if (await there(path)) continue;
      const logical = path.endsWith(".zst") ? path.slice(0, -4) : null;
      if (logical !== null && (await there(logical))) continue;
      await this.#fileBack(read, t, path);
    }
    const dataDir = this.#d.config().dataDir;
    for (const a of m.attachments) {
      if (!keys.includes(a.session)) continue;
      const row = this.#d.store.getSession(a.session);
      if (row === null || a.name.includes("/") || a.name.includes("\\") || a.name === "" || a.name === "." || a.name === "..") continue;
      // (only into a session's own directory under the station's data, never a person's own repository)
      const upDir = sessionUploadsDir(dataDir, a.session, row.workspace);
      await mkdir(upDir, { recursive: true });
      const realUp = await realpath(upDir).catch(() => null);
      if (realUp === null || !within(realUp, realData)) continue;
      const path = join(realUp, a.name);
      if (await there(path)) continue;
      await this.#blobBack(read, a, path);
    }
    read.check();
    this.#d.store.cloudTranscriptsBack(keys);
    this.#broughtBack(anchor);
    log.info("copies", "a conversation's transcripts brought back from its cloud archive", { conversation: anchor, sessions: keys.length });
  }

  async #fileBack(read: ArchiveRead, t: TranscriptFile, path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const part = `${path}.cloud-${randomBytes(4).toString("hex")}.part`;
    const handle = await open(part, "wx", 0o600);
    const whole = createHash("sha256");
    try {
      for (const c of t.chunks) {
        const opened = await read.chunk(c);
        const piece = c.raw === true ? opened : await unzstd(opened, { maxOutputLength: c.rawSize });
        if (piece.length !== c.rawSize || sha256(piece) !== c.sha256) throw new Error("a transcript piece in the cloud archive is not the one sealed");
        whole.update(piece);
        await handle.write(piece);
      }
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(part, { force: true });
      throw error;
    }
    await handle.close();
    if (whole.digest("hex") !== t.sha256) {
      await rm(part, { force: true });
      throw new Error("a transcript in the cloud archive is not the one sealed");
    }
    try {
      read.check();
      await rename(part, path);
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
  }

  async #blobBack(read: ArchiveRead, a: Attachment, path: string): Promise<void> {
    const part = `${path}.cloud-${randomBytes(4).toString("hex")}.part`;
    const handle = await open(part, "wx", 0o600);
    const whole = createHash("sha256");
    try {
      for await (const piece of read.blob(a)) {
        whole.update(piece);
        await handle.write(piece);
      }
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(part, { force: true });
      throw error;
    }
    await handle.close();
    if (whole.digest("hex") !== a.sha256) {
      await rm(part, { force: true });
      throw new Error("a file in the cloud archive is not the one sent");
    }
    try {
      read.check();
      await rename(part, path);
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
  }

  #preview?: { stamp: string; pin: FencePin; frame: Preview };

  #previewStamp(key: string, name: string, receipt: CloudReceipt, target: Target): string | null {
    const { store, backup, home } = this.#d;
    const { conversationKey, targetId, ws, origin, archiveId, manifestKey, manifestSha256, evictedAt } = receipt;
    const config = JSON.stringify(target.t);
    if (JSON.stringify(backup().s3.find(t => t.id === target.t.id)) !== config) {
      throw new Error("The backup target changed. Read the archive again.");
    }
    if (manifestKey !== "a:" + archiveId || evictedAt === null || targetId !== target.t.id ||
        this.#deleting.has(conversationKey) || !store.cloudEvictedSession(key) || store.conversationOf(key) !== conversationKey) return null;
    const scope = deleteTargetScope(target.t);
    if (receiptTargetScope(store, receipt) !== scope || store.cloudReplay?.busy(ws, scope, origin)) return null;
    const row = store.db.prepare("SELECT created_at,ws FROM sessions WHERE key=?").get(key);
    if (!row || (row.ws ?? home()) !== ws ||
        store.db.prepare("SELECT 1 FROM cloud_delete_queue WHERE ws=? AND target_scope IN (?,'') LIMIT 1").get(ws, scope) ||
        store.db.prepare("SELECT evicted_at FROM cloud_archives WHERE conversation_key=? AND target_id=?")
          .get(conversationKey, targetId)?.evicted_at !== evictedAt) return null;
    return sha256(JSON.stringify([config, ws, origin, key, row.created_at, name, conversationKey,
      archiveId, manifestKey, manifestSha256, evictedAt, exportWatermark(store, ws)]));
  }

  async attachment(key: string, name: string, preview = false): Promise<{ kind?: string; display?: Buffer; version?: number; size: number; body: AsyncIterable<Buffer> } | null> {
    const { store } = this.#d;
    if (!store.cloudEvictedSession(key)) return null;
    const { receipt, target } = await this.#evictedFrom(store.conversationOf(key));
    const stamp = preview ? this.#previewStamp(key, name, receipt, target) : null;
    const cached = this.#preview;
    if (stamp !== null && cached?.stamp === stamp) {
      const { ws, origin } = receipt;
      const local = catalogRead(store, target.t, ws, origin);
      if (local.matchesPin(cached.pin)) {
        assertReceiptTarget(store, receipt, target.t, this.#d.origin());
        // Exact ciphertext confirms the fence authenticated for this frame.
        const { body } = await target.client.getVersioned(this.#base(target, ws, origin) + "/fence.enc", 4096);
        const check = () => {
          local.check();
          if (!local.matchesPin(cached.pin) || this.#previewStamp(key, name, receipt, target) !== stamp) {
            throw new Error("The archive changed during preview. Read it again.");
          }
        };
        if (sha256(body) === cached.pin.hash) return previewAttachment(cached.frame, check);
        check();
      }
      if (this.#preview === cached) this.#preview = undefined;
    }
    const read = await this.#read(target, receipt);
    const a = read.manifest.attachments.find((x) => x.session === key && x.name === name);
    if (!a) return null;
    if (preview && a.codec === "precomp2+zstd") {
      const pin = read.previewPin;
      const { bytes, kind } = await read.decode(a, true);
      const version = bytes.length === a.origSize ? 0 : Number.parseInt(sha256(bytes).slice(0, 12), 16) || 1;
      const frame = { bytes, kind, version };
      if (version && pin && pin === read.previewPin && stamp !== null && stamp === this.#previewStamp(key, name, receipt, target)) {
        this.#preview = { stamp, pin, frame };
      }
      return previewAttachment(frame, () => read.check());
    }
    return { size: a.size, body: read.blob(a) };
  }

  // ── Remote Deletion (`cloud_delete_queue`) ──

  readonly #drainingChains = new Set<string>();
  readonly #legacyCursor = new Map<string, { next: number }>();

  drainDeleteQueue(limit = 64): Promise<number> {
    return this.#drain(limit, false);
  }

  async #drain(limit: number, recovered: boolean): Promise<number> {
    let recovery: Promise<void> | undefined;
    const store = this.#d.store;
    limit = Math.max(0, Math.min(512, limit));
    const items = store.cloudDeleteQueueList(limit, true, [...this.#drainingChains]);
    const groups = new Map<string, CloudDeleteItem[]>();
    for (const item of items) {
      this.#drainingChains.add(deleteChain(item));
      const key = JSON.stringify([item.targetScope || "id:" + item.targetId, item.ws, item.origin]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(item);
    }
    const drain = async (batch: CloudDeleteItem[]) => {
      const first = batch[0];
      try {
        const target = this.#targets(false).find((t) => first.targetScope ? deleteTargetScope(t.t) === first.targetScope : t.t.id === first.targetId);
        if (!target) throw new Error("The backup target is unavailable");
        for (const item of batch) assertDeleteTarget(item, target.t);
        if (!recovered && this.#hasUnverifiedRecovery(target)) await (recovery ??= this.#recover());
        const deferShared = this.#hasUnverifiedRecovery(target);
        if (deferShared && this.#hasUnverifiedRecovery(target, true)) throw new Error("Archive recovery is incomplete");
        const origin = first.origin || this.#d.origin();
        const cat = await this.#catalog(target, first.ws, origin, true);
        this.#preview = undefined;
        const failed = await markArchives(cat, store, batch, undefined, undefined, deferShared);
        const blocked = new Map<string, string>();
        let done = 0;
        for (const item of batch) {
          const key = deleteChain(item);
          const error = failed?.get(item.id) ?? blocked.get(key);
          if (error !== undefined) {
            blocked.set(key, error);
            store.cloudDeleteQueueFail(item.id, error);
          } else {
            store.cloudDeleteQueueDone(item.id);
            done++;
          }
        }
        if (!done || !await cat.bundles.due(this.#d.now(), false)) return done;
        const next = await this.#catalog(target, first.ws, origin, true);
        await next.bundles.compact(this.#d.now(), false);
        if (next.changed) await next.commit([], this.#d.now());
        return done;
      } catch (error) {
        for (const item of batch) store.cloudDeleteQueueFail(item.id, (error as Error).message);
        log.warn("copies", "archive deletion deferred", { target: first.targetId, error: (error as Error).message });
        return 0;
      } finally {
        for (const item of batch) this.#drainingChains.delete(deleteChain(item));
        this.#d.wakeCleanup?.();
      }
    };
    const work = [...groups.values()];
    const workers = Array.from({ length: Math.min(work.length, 8) }, async () => {
      let n = 0;
      while (work.length) n += await drain(work.shift()!);
      return n;
    });
    return (await Promise.all(workers)).reduce((a, b) => a + b, 0);
  }

  async compact(now: number, force: boolean, workspace?: string, scope?: string): Promise<void> {
    if (force && !workspace) throw new Error("Select a workspace to compact");
    const targets = this.#targets(false).filter(t => !scope || deleteTargetScope(t.t) === scope);
    if (scope && !targets.length) throw new Error("The backup target changed");
    let failure: unknown;
    const visited = new Set<string>();
    for (const target of targets) {
      if (this.#hasUnverifiedRecovery(target)) {
        if (!force) continue;
        await this.#recover(target);
        if (this.#hasUnverifiedRecovery(target)) throw new Error("Archive recovery is incomplete");
      }
      for (const [ws, origin] of cloudCatalogScopes(this.#d.store, target.t)) {
        if (workspace && ws !== workspace) continue;
        if (force && this.#stopping) throw new Error("Backup cleanup stopped");
        try {
          const binding = deleteTargetScope(target.t);
          const key = JSON.stringify([binding, ws, origin]);
          if (visited.has(key)) continue;
          visited.add(key);
          const db = this.#d.store.db;
          const cat = await this.#catalog(target, ws, origin, true);
          const { pending, swept } = catalogUpkeep(db, binding, ws, origin);
          const sweep = !force && (swept === null || now < swept || now - swept >= DAY_MS);
          if (!sweep && !pending && !await cat.bundles.due(now, force)) continue;
          const cursor = this.#legacyCursor.get(key) ?? { next: 0 };
          if (pending) this.#legacyCursor.set(key, cursor);
          await markArchives(cat, this.#d.store, [], sweep ? now : undefined, cursor);
          if (force && this.#stopping) throw new Error("Backup cleanup stopped");
          await cat.bundles.compact(now, force);
          const remains = await cat.get("v:pending") === "1";
          if (cat.changed) await cat.commit([], now);
          const hash = cat.committedHash ?? cat.revisionHash;
          if (!remains) this.#legacyCursor.delete(key);
          if (hash && sweep) saveCatalogUpkeep(db, binding, ws, origin, target.t.id, hash, { sweptAt: now });
        } catch (error) {
          // An unavailable bucket must not postpone another bucket's deadline.
          failure ??= error;
        }
      }
    }
    if (failure) throw failure;
  }

}

/// Whether two readings of a conversation are of the same state (members, threads, how far each went).
function sameState(a: CloudConversation, b: CloudConversation): boolean {
  if (a.maxArchivedAt !== b.maxArchivedAt) return false;
  if (a.members.map((m) => [m.key, m.createdAt]).sort().join("\n") !== b.members.map((m) => [m.key, m.createdAt]).sort().join("\n")) return false;
  if (a.threads.join(",") !== b.threads.join(",")) return false;
  return a.threads.every((t) => {
    const x = a.maxN[String(t)] ?? [0, 0];
    const y = b.maxN[String(t)] ?? [0, 0];
    return x[0] === y[0] && x[1] === y[1];
  });
}

/// What Antigravity makes again of a conversation (agents/agy-kept.ts).
export { AGY_DERIVED };

const there = (path: string) => lstat(path).then(() => true, () => false);

async function fileSha256(path: string): Promise<string> {
  const h = createHash("sha256");
  const handle = await open(path, "r");
  try {
    for await (const piece of handle.createReadStream({ highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) h.update(piece);
  } finally {
    await handle.close().catch(() => undefined);
  }
  return h.digest("hex");
}

/// Every file under `dir` (none outside `realData`), none under `skip`, which is not walked into; a walk cut short throws,
/// so nothing is let go half-known.
async function filesUnder(dir: string, realData: string, skip: readonly string[] = []): Promise<string[]> {
  const st = await lstat(dir).catch(() => null);
  if (st === null || !st.isDirectory()) return [];
  const real = await realpath(dir);
  if (!within(real, realData)) return [];
  const out: string[] = [];
  const skipped = new Set(skip);
  const walked = await walkBounded(dir, (entry) => {
    if (skipped.has(entry.path)) return "skip";
    if (entry.file) out.push(entry.path);
  });
  if (walked.truncated) throw new Error(`too many files to archive under ${dir}`);
  return out;
}

/// An Antigravity conversation's files in profile home `home` (agents/agy-kept.ts `agyKept`: its database, its brain
/// without what is made again, its annotations), under the data directory only.
async function agyFiles(home: string, id: string, realData: string): Promise<string[]> {
  const kept = agyKept(home, id);
  if (kept === null) return [];
  const real = await realpath(dirname(dirname(kept.brain))).catch(() => null);
  if (real === null || !within(real, realData)) return [];
  const out: string[] = [...kept.db];
  // (what no archive holds not walked into, so a large scratch, a checkout in it, never cuts the walk short)
  for (const f of await filesUnder(kept.brain, realData, kept.derived)) {
    if (!kept.derived.some((d) => f === d || f.startsWith(d + sep))) out.push(f);
  }
  if (await there(kept.annotations)) out.push(kept.annotations);
  return out;
}

/// The files sent in a session's chat that are on the disk (`<workspace>/uploads/` for managed rooms or
/// `<data>/session-uploads/<tag>/` for external workspaces), under the station's data only.
async function uploadsOf(dataDir: string, sessionKey: string, workspace: string, realData: string): Promise<string[]> {
  const dir = sessionUploadsDir(dataDir, sessionKey, workspace);
  const realDir = await realpath(dir).catch(() => null);
  if (realDir === null || !within(realDir, realData)) return [];
  const names = await readdir(realDir, { withFileTypes: true }).catch(() => []);
  return names.filter((e) => e.isFile() && !e.name.endsWith(".part") && !e.name.startsWith(".part-")).map((e) => join(realDir, e.name));
}
