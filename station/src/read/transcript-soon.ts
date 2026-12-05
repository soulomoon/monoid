// Where a runtime's transcripts are (read/transcript.ts, its `Looking`s), found off the station's thread: each question
// answered with node:fs/promises, a Codex rollout by a bounded walk. Apart from read/transcript.ts, which much reads that
// looks for no transcript (a copy's restore in a worker of a small heap among them) and keeps free of the walk's clock
// and the Effect under it.
import { access, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeKind } from "../agents/runtime.ts";
import { wall } from "../ops/fibers.ts";
import { walkBounded } from "../ops/walk.ts";
import { ROLLOUT_DEPTH, ROLLOUT_ENTRIES } from "./machine.ts";
import { type Look, type Looking, onTranscriptLocateCacheReset, rememberCodexRolloutLooking, transcriptPathsLooking, transcriptSourcesLooking } from "./transcript.ts";

/// Mtime-validated directory index of Claude project folders (`dir -> { dirMtimeNs, projects, byId }`): built by
/// `readdir`ing project subdirectories once instead of issuing `access`/`stat` ENOENT storms across every project on
/// every lookup. Cache hits verify the file with one `stat` (`storedSoon`); cache misses refresh only subdirectories
/// whose mtime changed (or whose mtime fell inside the same coarse FS timestamp tick as their last scan), so newly
/// written transcripts are never missed and `elsewhere` is never poisoned with stale negatives.
const CLAUDE_INDEX_MAX_DIRS = 64;
const CLAUDE_INDEX_CONCURRENCY = 16;
const SAME_TICK_MS = 1_500;
type ProjectEntry = { mtimeNs: bigint; mtimeMs: number; scannedAt: number; ids: string[] };
type ClaudeDirIndex = {
  dirMtimeNs: bigint;
  dirMtimeMs: number;
  dirScannedAt: number;
  projects: Map<string, ProjectEntry>;
  byId: Map<string, string[]>;
};
const claudeDirIndex = new Map<string, ClaudeDirIndex>();
const claudeDirBuilding = new Map<string, Promise<ClaudeDirIndex | null>>();
let claudeIndexGen = 0;
onTranscriptLocateCacheReset(() => {
  claudeIndexGen++;
  claudeDirIndex.clear();
  claudeDirBuilding.clear();
});

async function storedSoon(path: string): Promise<boolean> {
  try {
    if ((await stat(path)).isFile()) return true;
  } catch {}
  try {
    return (await stat(`${path}.zst`)).isFile();
  } catch {
    return false;
  }
}

async function pickStored(index: ClaudeDirIndex, id: string): Promise<string | null> {
  const list = index.byId.get(id);
  if (list === undefined) return null;
  for (const path of list) {
    if (await storedSoon(path)) return path;
  }
  return null;
}

async function buildOrRefreshClaudeDirIndex(dir: string, existing: ClaudeDirIndex | undefined, gen: number): Promise<ClaudeDirIndex | null> {
  const dirStat = await stat(dir, { bigint: true }).catch(() => null);
  if (dirStat === null || !dirStat.isDirectory()) {
    if (gen === claudeIndexGen) claudeDirIndex.delete(dir);
    return null;
  }
  const dirMtimeNs = dirStat.mtimeNs;
  const dirMtimeMs = Number(dirStat.mtimeMs);
  const dirScannedAt = wall.now();
  const listFresh = existing === undefined || dirMtimeNs !== existing.dirMtimeNs || Math.abs(existing.dirScannedAt - existing.dirMtimeMs) < SAME_TICK_MS;
  let projectNames: string[];
  if (listFresh) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (entries === null) return null;
    projectNames = [];
    for (const entry of entries) {
      if (!entry.isFile()) projectNames.push(entry.name);
    }
  } else {
    projectNames = [...existing.projects.keys()];
  }
  const results: (ProjectEntry | null)[] = new Array(projectNames.length).fill(null);
  let next = 0;
  const workers = Math.min(CLAUDE_INDEX_CONCURRENCY, projectNames.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const idx = next++;
        if (idx >= projectNames.length) return;
        const project = projectNames[idx]!;
        const pPath = join(dir, project);
        const prev = existing?.projects.get(project);
        const pStat = await stat(pPath, { bigint: true }).catch(() => null);
        if (pStat === null || !pStat.isDirectory()) continue;
        const pMtimeNs = pStat.mtimeNs;
        const pMtimeMs = Number(pStat.mtimeMs);
        if (prev !== undefined && prev.mtimeNs === pMtimeNs && Math.abs(prev.scannedAt - prev.mtimeMs) >= SAME_TICK_MS) {
          results[idx] = prev;
          continue;
        }
        const files = await readdir(pPath, { withFileTypes: true }).catch(() => null);
        if (files === null) {
          if (prev !== undefined) results[idx] = prev;
          continue;
        }
        const idSet = new Set<string>();
        for (const file of files) {
          if (file.isDirectory()) continue;
          const name = file.name;
          if (name.endsWith(".jsonl")) {
            const id = name.slice(0, -".jsonl".length);
            if (id !== "") idSet.add(id);
          } else if (name.endsWith(".jsonl.zst")) {
            const id = name.slice(0, -".jsonl.zst".length);
            if (id !== "") idSet.add(id);
          }
        }
        results[idx] = { mtimeNs: pMtimeNs, mtimeMs: pMtimeMs, scannedAt: wall.now(), ids: [...idSet] };
      }
    }),
  );
  const nextProjects = new Map<string, ProjectEntry>();
  const byId = new Map<string, string[]>();
  for (let i = 0; i < projectNames.length; i++) {
    const entry = results[i];
    if (entry === null || entry === undefined) continue;
    const project = projectNames[i]!;
    nextProjects.set(project, entry);
    for (const id of entry.ids) {
      const path = join(dir, project, `${id}.jsonl`);
      const list = byId.get(id);
      if (list === undefined) byId.set(id, [path]);
      else list.push(path);
    }
  }
  const built: ClaudeDirIndex = { dirMtimeNs, dirMtimeMs, dirScannedAt, projects: nextProjects, byId };
  if (gen === claudeIndexGen) {
    claudeDirIndex.delete(dir);
    claudeDirIndex.set(dir, built);
    if (claudeDirIndex.size > CLAUDE_INDEX_MAX_DIRS) claudeDirIndex.delete(claudeDirIndex.keys().next().value!);
  }
  return built;
}

async function refreshClaudeDirIndex(dir: string): Promise<ClaudeDirIndex | null> {
  const inflight = claudeDirBuilding.get(dir);
  if (inflight !== undefined) return inflight;
  const gen = claudeIndexGen;
  const build = buildOrRefreshClaudeDirIndex(dir, claudeDirIndex.get(dir), gen).finally(() => {
    if (claudeDirBuilding.get(dir) === build) claudeDirBuilding.delete(dir);
  });
  claudeDirBuilding.set(dir, build);
  return build;
}

async function claudeProjectSoon(dir: string, id: string, refreshed: Set<string>): Promise<string | null | undefined> {
  const existing = claudeDirIndex.get(dir);
  if (existing !== undefined) {
    const hit = await pickStored(existing, id);
    if (hit !== null) return hit;
  }
  if (refreshed.has(dir)) return null;
  refreshed.add(dir);
  const fresh = await refreshClaudeDirIndex(dir);
  if (fresh === null) return undefined;
  return pickStored(fresh, id);
}

/// A `Looking` answered off the station's thread: each question with node:fs/promises, a Codex rollout by a bounded walk
/// (`rolloutUnder`).
export async function looked<T>(looking: Looking<T>): Promise<T> {
  const realMemo = new Map<string, string | null>();
  const refreshed = new Set<string>();
  for (let step = looking.next(); ; step = looking.next(await answer(step.value, realMemo, refreshed))) if (step.done) return step.value;
}

async function answer(look: Look, realMemo: Map<string, string | null>, refreshed: Set<string>): Promise<unknown> {
  switch (look.ask) {
    case "there": return access(look.path).then(() => true, () => false);
    case "file": return stat(look.path).then((s) => s.isFile(), () => false);
    case "stored": return storedSoon(look.path);
    case "names": return readdir(look.path).catch(() => null);
    case "real": {
      if (realMemo.has(look.path)) return realMemo.get(look.path)!;
      const r = await realpath(look.path).catch(() => null);
      realMemo.set(look.path, r);
      return r;
    }
    case "claudeProject": return claudeProjectSoon(look.path, look.id, refreshed);
    case "rollout": return rolloutUnder(look.path, look.id);
  }
}

/// The Codex rollout of `id` under `dir` (sessions/<year>/<month>/<day>/rollout-…-<id>.jsonl, or its `.zst` once put
/// away: the path of the `.jsonl` then), walked as every walk of a tree the station does not own is (ops/walk.ts
/// `walkBounded`: bounded by ROLLOUT_DEPTH and ROLLOUT_ENTRIES, yielding as it goes). Links are followed, each real
/// directory gone into once (a home's sessions/ is one, to the shared place), and only a directory or a link is
/// stat'ed: a cold file cache made a stat of every rollout seconds.
async function rolloutUnder(dir: string, id: string): Promise<string | null> {
  let found: string | null = null;
  await walkBounded(dir, (entry) => {
    if (entry.depth === 0 || entry.directory || !entry.name.startsWith("rollout-")) return;
    if (entry.name.endsWith(`${id}.jsonl`)) found = entry.path;
    else if (entry.name.endsWith(`${id}.jsonl.zst`)) found = entry.path.slice(0, -".zst".length);
    else return;
    return "stop";
  }, { followRoot: true, followLinks: true, sameDevice: false, maxDepth: ROLLOUT_DEPTH, maxEntries: ROLLOUT_ENTRIES });
  return found;
}

/// read/transcript.ts `transcriptPathsLooking`, off the station's thread.
export const transcriptPathsSoon = (...args: Parameters<typeof transcriptPathsLooking>): Promise<{ paths: string[]; current: boolean }> => looked(transcriptPathsLooking(...args));

/// read/transcript.ts `transcriptSourcesLooking`, off the station's thread.
export const transcriptSourcesSoon = (...args: Parameters<typeof transcriptSourcesLooking>): Promise<{ paths: { path: string; runtime: RuntimeKind }[]; current: boolean }> => looked(transcriptSourcesLooking(...args));

/// read/transcript.ts `rememberCodexRolloutLooking`, off the station's thread.
export const rememberCodexRolloutSoon = (home: string, id: string, path: unknown): Promise<string | null> => looked(rememberCodexRolloutLooking(home, id, path));
