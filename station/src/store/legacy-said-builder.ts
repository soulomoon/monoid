import type { EventEmitter } from "node:events";
import { MbBackfill, readerBinary } from "../read/mb-reader.ts";
import { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { releaseStoppedBackfill } from "./backfill.ts";
import { hasLegacySaid, legacySaidNeedsWork } from "./legacy-said-build.ts";
import { hasLegacyAgent, legacyAgentNeedsWork } from "./legacy-agent-build.ts";
import { hasLegacyLoginCards, legacyLoginCardsNeedsWork } from "./legacy-login-cards.ts";
import { hasLegacyEdits, legacyEditsNeedsWork } from "./legacy-edits-build.ts";
import { pageLetterGcNeedsWork } from "./page-letter-index.ts";
import { archivePolicyIndexNeedsWork, hasLegacyArchivePolicy } from "./archive-policy-index.ts";
import { hasJobEnds, jobEndsNeedsWork } from "./job-ends.ts";
import { hasJobEndedTime, jobEndedTimeNeedsWork } from "./job-ended-time.ts";
import { hasJobWorkloadEnded, jobWorkloadEndedNeedsWork } from "./job-workload-ended.ts";
import { hasTurnWorkloadEnded, turnWorkloadEndedNeedsWork } from "./turn-workload-ended.ts";
import { hasUsageFilesSession, usageFilesSessionNeedsWork } from "./usage-files-session.ts";
import { agentWritersLettersNeedsWork, agentWritersSaidNeedsWork, hasAgentWriters } from "./agent-writers.ts";
import { decisionTimeIndexNeedsWork, hasLegacyDecisionTime } from "./legacy-decision-time.ts";
import { decisionSessionIndexNeedsWork, decisionSessionRepairNeedsWork,
  hasLegacyDecisionSession, hasSharedDecisionSession, installDecisionSessionIndex } from "./legacy-decision-session.ts";
import type { Store } from "./store.ts";

type Kind = "legacy-said" | "legacy-agent" | "legacy-login" | "legacy-edits" | "legacy-policy" | "legacy-decision-time" | "legacy-decision-session" | "legacy-decision-session-repair" | "page-letter-gc" | "job-ends" | "job-ended-time" | "job-workload-ended" | "turn-workload-ended" | "usage-files-session" | "agent-writers-said" | "agent-writers-letters";
type Lookup = { kind: Kind; needsWork: () => boolean };
interface LookupWorker extends EventEmitter {
  readonly threadId: number;
  postMessage(message: unknown): void;
  unref(): void;
  terminate(): Promise<number>;
}
type StartLookupWorker = (binary: string, args: string[], priority: SharedArrayBuffer | undefined, pauseMs: number) => LookupWorker;

const PERIODIC_MS = 5_000;
/// When only ongoing `page-letter-gc` maintenance remains and decision sessions are settled, local thread deletions
/// already wake the builder via `store.subscribe`; back off the out-of-process periodic probe so `PRAGMA schema_version`
/// does not run on the station's main thread every 5 s indefinitely.
const PAGE_LETTER_GC_PERIODIC_MS = 5 * 60_000;

/// Keep an old store readable during handover. One builder takes turns preparing its missing entry lookups, so one
/// steadily changing lookup cannot starve another and their transactions still yield to foreground writes. By the
/// builder (stillfail-pion; `MbBackfill`; `binary`: the program, a test's own where it gives one).
/// A test can give `startWorker` to decide when each batch answers without starting a process.
function buildLookups(store: Store, previous: Promise<void>, kinds: readonly Kind[], binary?: string,
  startWorker?: StartLookupWorker): {
  ready: Promise<boolean>; waitForDecisionSessions: () => Promise<boolean>;
  wake: () => void; close: () => Promise<void>;
} {
  const { promise: ready, resolve } = Promise.withResolvers<boolean>();
  let decisionSessionsReady = Promise.withResolvers<boolean>();
  let decisionSessionsSettled = false;
  let decisionProbeCancel: (() => void) | null = null;
  let allowed = false, handoverFailed = false, closed = false, requested = false, retryMs = 250, next = 0, periodicMs = 0;
  let off: () => void = () => {}, periodicCancel: () => void = () => {};
  let schedulePeriodic = () => {};
  const finishDecisionSessions = (value: boolean) => {
    if (!decisionSessionsSettled) {
      decisionSessionsSettled = true;
      decisionSessionsReady.resolve(value);
      decisionProbeCancel?.();
      decisionProbeCancel = null;
      if (periodicMs !== 0) schedulePeriodic();
    }
  };
  const checkDecisionSessions = () => {
    if (!decisionSessionsSettled && store.decisionSessionsReady()) finishDecisionSessions(true);
  };
  const lookups: Lookup[] = [];
  if (kinds.includes("legacy-said") && hasLegacySaid(store.db)) lookups.push({ kind: "legacy-said",
    needsWork: () => legacySaidNeedsWork(store.db) });
  if (kinds.includes("legacy-agent") && hasLegacyAgent(store.db)) lookups.push({ kind: "legacy-agent",
    needsWork: () => legacyAgentNeedsWork(store.db) });
  if (kinds.includes("legacy-login") && hasLegacyLoginCards(store.db) && legacyLoginCardsNeedsWork(store.db)) lookups.push({ kind: "legacy-login",
    needsWork: () => legacyLoginCardsNeedsWork(store.db) });
  if (kinds.includes("legacy-edits") && hasLegacyEdits(store.db)) lookups.push({ kind: "legacy-edits",
    needsWork: () => legacyEditsNeedsWork(store.db) });
  if (kinds.includes("page-letter-gc")) lookups.push({ kind: "page-letter-gc",
    needsWork: () => pageLetterGcNeedsWork(store.db) });
  if (kinds.includes("legacy-policy") && hasLegacyArchivePolicy(store.db) && archivePolicyIndexNeedsWork(store.db)) lookups.push({ kind: "legacy-policy",
    needsWork: () => archivePolicyIndexNeedsWork(store.db) });
  if (kinds.includes("job-ends") && hasJobEnds(store.db) && jobEndsNeedsWork(store.db)) lookups.push({ kind: "job-ends",
    needsWork: () => jobEndsNeedsWork(store.db) });
  if (kinds.includes("job-ended-time") && hasJobEndedTime(store.db) && jobEndedTimeNeedsWork(store.db)) lookups.push({ kind: "job-ended-time",
    needsWork: () => jobEndedTimeNeedsWork(store.db) });
  if (kinds.includes("job-workload-ended") && hasJobWorkloadEnded(store.db) && jobWorkloadEndedNeedsWork(store.db)) lookups.push({ kind: "job-workload-ended",
    needsWork: () => jobWorkloadEndedNeedsWork(store.db) });
  if (kinds.includes("turn-workload-ended") && hasTurnWorkloadEnded(store.db) && turnWorkloadEndedNeedsWork(store.db)) lookups.push({ kind: "turn-workload-ended",
    needsWork: () => turnWorkloadEndedNeedsWork(store.db) });
  if (kinds.includes("usage-files-session") && hasUsageFilesSession(store.db) && usageFilesSessionNeedsWork(store.db)) lookups.push({ kind: "usage-files-session",
    needsWork: () => usageFilesSessionNeedsWork(store.db) });
  if (kinds.includes("agent-writers-said") && hasAgentWriters(store.db) && agentWritersSaidNeedsWork(store.db)) lookups.push({ kind: "agent-writers-said",
    needsWork: () => agentWritersSaidNeedsWork(store.db) });
  if (kinds.includes("agent-writers-letters") && hasAgentWriters(store.db) && agentWritersLettersNeedsWork(store.db)) lookups.push({ kind: "agent-writers-letters",
    needsWork: () => agentWritersLettersNeedsWork(store.db) });
  if (kinds.includes("legacy-decision-time") && hasLegacyDecisionTime(store.db) && decisionTimeIndexNeedsWork(store.db)) lookups.push({ kind: "legacy-decision-time",
    needsWork: () => decisionTimeIndexNeedsWork(store.db) });
  // An older opener may already have installed the native index. Keep the old table for live connections, but do not
  // finish copying it when this Store does not read it.
  if (kinds.includes("legacy-decision-session") && !store.decisionSessionsReady()
    && hasLegacyDecisionSession(store.db) && decisionSessionIndexNeedsWork(store.db)) lookups.push({ kind: "legacy-decision-session",
    needsWork: () => !store.decisionSessionsReady() && decisionSessionIndexNeedsWork(store.db) });
  if (kinds.includes("legacy-decision-session") && !store.decisionSessionsReady()
    && decisionSessionRepairNeedsWork(store.db)) lookups.push({ kind: "legacy-decision-session-repair",
    needsWork: () => !store.decisionSessionsReady() && decisionSessionRepairNeedsWork(store.db) });
  checkDecisionSessions();
  if (!decisionSessionsSettled && !lookups.some((lookup) => lookup.kind === "legacy-decision-time" || lookup.kind === "legacy-decision-session" || lookup.kind === "legacy-decision-session-repair"))
    finishDecisionSessions(false);
  const path = store.db.location();
  const work = new Fibers("old message lookup", store.clock);
  let worker: LookupWorker | null = null;
  let retryCancel: (() => void) | null = null;
  const periodicInterval = () =>
    decisionSessionsSettled && lookups.every((lookup) => lookup.kind === "page-letter-gc")
      ? PAGE_LETTER_GC_PERIODIC_MS
      : PERIODIC_MS;
  const stopPeriodic = () => { periodicCancel(); periodicCancel = () => {}; periodicMs = 0; };
  // Login, policy, decision keys and jobs' ends are kept current by their triggers and have no later reconciliation queue. Once
  // published, these scans cannot become unfinished again; stop probing them on each message and periodic wake.
  const retireComplete = () => {
    // Another opener can finish a lookup before this worker starts or between its batches.
    checkDecisionSessions();
    for (let index = lookups.length - 1; index >= 0; index--) {
      const lookup = lookups[index]!;
      if ((lookup.kind !== "legacy-login" && lookup.kind !== "legacy-policy" && lookup.kind !== "job-ends" && lookup.kind !== "job-ended-time" && lookup.kind !== "job-workload-ended" && lookup.kind !== "turn-workload-ended" && lookup.kind !== "usage-files-session" && lookup.kind !== "agent-writers-said" && lookup.kind !== "agent-writers-letters" && lookup.kind !== "legacy-decision-time"
        && lookup.kind !== "legacy-decision-session" && lookup.kind !== "legacy-decision-session-repair") || lookup.needsWork()) continue;
      lookups.splice(index,1);
      if (index < next) next--;
    }
    // The native index may have appeared between the first check and retiring the session lookup.
    checkDecisionSessions();
    if (next >= lookups.length) next = 0;
    if (lookups.length === 0) { off(); off = () => {}; stopPeriodic(); }
    else if (periodicMs !== 0 && periodicInterval() !== periodicMs) schedulePeriodic();
  };
  const nextLookup = (): Lookup | null => {
    retireComplete();
    for (let i=0;i<lookups.length;i++) {
      const index = (next+i)%lookups.length, lookup = lookups[index];
      if (lookup.needsWork()) { next = (index+1)%lookups.length; return lookup; }
    }
    return null;
  };
  const retry = () => {
    if (closed || retryCancel !== null) return;
    const ms = retryMs;
    retryMs = Math.min(retryMs * 2, 30_000);
    retryCancel = work.after(ms, () => { retryCancel = null; start(); });
  };
  const start = () => {
    if (lookups.length === 0 || !allowed || closed || worker !== null || retryCancel !== null) return;
    try {
      retireComplete();
      if (!lookups.some((lookup) => lookup.needsWork())) { requested = false; retryMs = 250; resolve(true); return; }
    } catch (error) {
      log.warn("store", "the old message lookup could not be checked", { error: (error as Error).message });
      retry();
      return;
    }
    if (path === null) {
      // (no step in TypeScript to fall back to)
      log.warn("store", "the old message lookup's backfill requires a file-backed store");
      finishDecisionSessions(false);
      resolve(false);
      return;
    }
    let current: LookupWorker;
    try {
      current = startWorker !== undefined
        ? startWorker(readerBinary(binary), ["--builder", "session-backfill", "--db", path], store.backfillPriority, 20)
        : new MbBackfill(binary, ["--builder", "session-backfill", "--db", path], store.backfillPriority, 20);
    }
    catch (error) {
      log.warn("store", "the old message lookup worker could not start", { error: (error as Error).message });
      retry();
      return;
    }
    const owner = current.threadId;
    let failed = false, finished = false;
    worker = current;
    current.unref();
    const send = () => {
      try {
        const lookup = nextLookup();
        if (!lookup) { requested = false; retryMs = 250; finished = true; resolve(true); void current.terminate(); return; }
        requested = false;
        current.postMessage({ kind: lookup.kind });
      } catch (error) {
        failed = true;
        log.warn("store", "the old message lookup could not be checked", { error: (error as Error).message });
        void current.terminate();
      }
    };
    current.on("message", (result: { done: boolean; error?: string }) => {
      if (closed || worker !== current) return;
      if (result.error) {
        failed = true;
        log.warn("store", "an old message lookup batch stopped", { error: result.error });
        void current.terminate();
      } else {
        retryMs = 250;
        try { checkDecisionSessions(); }
        catch (error) {
          failed = true;
          log.warn("store", "the decision-session lookup could not be checked", { error: (error as Error).message });
          void current.terminate();
          return;
        }
        send();
      }
    });
    current.once("error", (error) => {
      failed = true;
      log.warn("store", "the old message lookup worker failed", { error: error.message });
    });
    current.once("exit", () => {
      releaseStoppedBackfill(store.backfillPriority, owner);
      if (worker === current) worker = null;
      if (closed) return;
      if (failed || !finished) { requested = true; retry(); }
      else if (requested) start();
    });
    send();
  };
  const wake = () => { requested = true; start(); };
  schedulePeriodic = () => {
    if (closed || lookups.length === 0) { stopPeriodic(); return; }
    const nextMs = periodicInterval();
    if (periodicMs === nextMs) return;
    stopPeriodic();
    periodicMs = nextMs;
    // timer: periodic maintenance probe for out-of-process legacy lookup and page-letter-gc writes
    periodicCancel = work.every(nextMs, () => {
      if (closed || worker !== null) return;
      try {
        checkDecisionSessions();
        if (!allowed) return;
        retireComplete();
        if (lookups.length === 0) { requested = false; resolve(true); }
        else if (lookups.some((lookup) => lookup.needsWork())) wake();
      }
      catch (error) { log.warn("store", "the old message lookup could not be checked", { error: (error as Error).message }); retry(); }
    });
  };
  // Garbage collection is ongoing maintenance, not an old lookup whose readiness delays startup.
  if (lookups.every((lookup) => lookup.kind === "page-letter-gc")) resolve(true);
  if (lookups.length > 0) {
    off = store.subscribe((change) => {
      // Ordinary messages cannot add page-letter garbage. If that is the only maintenance left, do not probe the
      // database on every message; thread deletion wakes it, and the periodic check covers older connections.
      if ((change.type === "thread" && change.entries.length > 0 && lookups.some((lookup) => lookup.kind !== "page-letter-gc"))
        || change.type === "threadRemoved") wake();
    });
    // An older connection's writes do not notify this Store. Probe one indexed key periodically once handover ends.
    schedulePeriodic();
  } else resolve(true);
  // A session index can disappear after all startup work has retired, so keep the handover state even for an idle
  // builder. A later reader can add a bounded repair without starting a second worker.
  void previous.then(() => { allowed = true; wake(); }, (error) => {
    handoverFailed = true;
    log.warn("store", "could not wait for the previous station before preparing messages", { error: (error as Error).message });
    finishDecisionSessions(false);
    resolve(false);
  });
  const ensureDecisionSessions = () => {
    installDecisionSessionIndex(store.db);
    const add = (lookup: Lookup) => { if (!lookups.some((existing) => existing.kind === lookup.kind)) lookups.push(lookup); };
    if (hasSharedDecisionSession(store.db) && decisionTimeIndexNeedsWork(store.db)) add({ kind: "legacy-decision-time",
      needsWork: () => decisionTimeIndexNeedsWork(store.db) });
    if (hasLegacyDecisionSession(store.db) && decisionSessionIndexNeedsWork(store.db)) add({ kind: "legacy-decision-session",
      needsWork: () => !store.decisionSessionsReady() && decisionSessionIndexNeedsWork(store.db) });
    if (decisionSessionRepairNeedsWork(store.db)) add({ kind: "legacy-decision-session-repair",
      needsWork: () => !store.decisionSessionsReady() && decisionSessionRepairNeedsWork(store.db) });
    schedulePeriodic();
    wake();
  };
  return {
    ready, wake,
    waitForDecisionSessions: () => {
      if (closed) return Promise.resolve(false);
      if (store.decisionSessionsReady()) return Promise.resolve(true);
      if (handoverFailed) return Promise.resolve(false);
      if (decisionSessionsSettled) { decisionSessionsReady = Promise.withResolvers<boolean>(); decisionSessionsSettled = false; }
      const probe = () => {
        try {
          checkDecisionSessions();
          if (!decisionSessionsSettled) {
            // An index can disappear between batches. Recheck while a reader is waiting so the worker can retire
            // the now-useless lookup and start the bounded repair instead of leaving that reader waiting forever.
            ensureDecisionSessions();
            checkDecisionSessions();
          }
        }
        catch (error) {
          log.warn("store", "the decision-session lookup could not be checked", { error: (error as Error).message });
          finishDecisionSessions(false);
        }
      };
      probe();
      // Another process can finish the lookup while handover is still in progress. Probe promptly only while a
      // reader is actually waiting; the ordinary maintenance check continues at its slower interval otherwise.
      if (!decisionSessionsSettled && decisionProbeCancel === null) decisionProbeCancel = work.every(250, probe);
      return decisionSessionsReady.promise;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      finishDecisionSessions(false);
      resolve(false);
      off(); stopPeriodic(); retryCancel?.();
      await work.close();
      if (worker !== null) await worker.terminate();
    },
  };
}

/// Prepare only the old ordinary-message lookup (also used by its standalone recovery tests).
export function buildLegacySaid(store: Store, previous: Promise<void>, binary?: string): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["legacy-said"],binary);
}

/// Prepare the old lookups a store needs after the old station has handed over.
export function buildLegacyEntryLookups(store: Store, previous: Promise<void>, binary?: string,
  startWorker?: StartLookupWorker): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["legacy-said","legacy-agent","legacy-login","legacy-edits","legacy-policy","job-ends","job-ended-time","job-workload-ended","turn-workload-ended","usage-files-session","agent-writers-said","agent-writers-letters","legacy-decision-time","legacy-decision-session","page-letter-gc"],binary,startWorker);
}

/// Copy only the jobs' ends (job-ends.ts) of an old store (its own tests).
export function buildJobEnds(store: Store, previous: Promise<void>, binary?: string,
  startWorker?: StartLookupWorker): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["job-ends"],binary,startWorker);
}

/// Copy only the jobs' ended-by-time lookup (`job-ended-time.ts`) of an old store.
export function buildJobEndedTime(store: Store, previous: Promise<void>, binary?: string,
  startWorker?: StartLookupWorker): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["job-ended-time"],binary,startWorker);
}

/// Copy only the jobs' covering workload lookup (`job-workload-ended.ts`) of an old store.
export function buildJobWorkloadEnded(store: Store, previous: Promise<void>, binary?: string,
  startWorker?: StartLookupWorker): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["job-workload-ended"],binary,startWorker);
}

/// Copy only the turns' covering workload lookup (`turn-workload-ended.ts`) of an old store.
export function buildTurnWorkloadEnded(store: Store, previous: Promise<void>, binary?: string,
  startWorker?: StartLookupWorker): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["turn-workload-ended"],binary,startWorker);
}

/// Copy only the usage files' by-session lookup (`usage-files-session.ts`) of an old store.
export function buildUsageFilesSession(store: Store, previous: Promise<void>, binary?: string,
  startWorker?: StartLookupWorker): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["usage-files-session"],binary,startWorker);
}

/// Copy only the agents' writers of each chat (`agent-writers.ts`) of an old store.
export function buildAgentWriters(store: Store, previous: Promise<void>, binary?: string,
  startWorker?: StartLookupWorker): ReturnType<typeof buildLookups> {
  return buildLookups(store,previous,["agent-writers-said","agent-writers-letters"],binary,startWorker);
}
