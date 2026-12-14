// A retired station's agent home put into this station's, as its chats are taken here (retire.ts `#tookPlace`; the
// lead, 2026-11-14: the agents' own memory and skills go along). What it sent is its MEMORY.md, its presets.json and
// the skills people or agents made there (stillfail-pion `home_files`), each file by its hash as the rooms' are. Nothing
// this station has is overwritten:
// - MEMORY.md: put where this one has none (or only the empty one a home is made with), else the retired station's
//   appended under a heading that says which station it came from and when, once (the line under it names the station);
// - presets.json: of each preset (and each deleted one, presets.json `gone`) the newer of the two by the rule the
//   devices carry them by (client/core-ts/src/preset-records.ts `newerRecord`; one from before is its first change),
//   each kept as it was written; one this station has not added after its own. One from before of the retired
//   station's says no `home`, so it is listed here to apps from before as it was there;
// - a skill: put whole where this one has none of that name, through a directory beside it that is renamed into place,
//   so a skill is never half there; one of the same name stays as it is here.
// On the main thread, its files read and written by fs/promises: an agent home is a few files, not a room.
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { cloneFile } from "../ops/clone.ts";
import { type CarriedFile, type CarriedHome, safePlaceUnder, safeSingleFileIn, validSingleFilename } from "./carry.ts";
import { HASH } from "./format.ts";
import { type KeptRecord, PRESETS_MOST, canonical, goneKept, newerRecord } from "../../../shared/preset-records.ts";

/// What an agent home is made with (sessions/agent-home.ts `workspaceAgentHome`): as good as none.
const MADE_EMPTY = "# still.fail memory";

export type HomeMerged = { memory: "put" | "appended" | "kept" | "none"; presets: number; skills: string[]; skillsKept: string[] };

const there = (path: string) => stat(path).then(() => true, () => false);

async function writeWhole(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.carrying`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

/// The line under a retired station's memory appended here, by which it is found again (put in once).
export const memoryMark = (origin: string) => `<!-- the memory of station ${origin}, retired into this one -->`;

/// `home`'s files (as sent: `list` the list's file, each file's bytes `files/<hash>`) merged into `to`, this station's
/// agent home of the workspace. `from`: the retired station's id, its name, and when (the station's clock, ms).
export async function mergeAgentHome(to: string, home: CarriedHome, list: string, files: string, from: { origin: string; name: string; at: number }): Promise<HomeMerged> {
  const out: HomeMerged = { memory: "none", presets: 0, skills: [], skillsKept: [] };
  const listRel = relative(resolve(files), resolve(list));
  const resolvedList = await safeSingleFileIn(files, listRel);
  if (resolvedList === null) throw new Error(`unsafe agent home list path: ${list}`);

  let memory: CarriedFile | null = null;
  let presets: CarriedFile | null = null;
  const skills = new Map<string, { rel: string; f: Extract<CarriedFile, { hash: string }> }[]>();
  const lines = createInterface({ input: createReadStream(resolvedList), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line === "") continue;
      let f: CarriedFile;
      try {
        f = JSON.parse(line) as CarriedFile;
      } catch {
        continue;
      }
      if (!("hash" in f) || typeof f.hash !== "string" || !HASH.test(f.hash)) continue;
      const rel = relative(home.dir, f.path);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
      const parts = rel.split(sep);
      if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) continue;
      if (rel === "MEMORY.md") memory = f;
      else if (rel === "presets.json") presets = f;
      else if (parts[0] === "skills" && parts.length > 2 && !parts[1]!.startsWith(".") && validSingleFilename(parts[1]!)) {
        const group = skills.get(parts[1]!) ?? [];
        group.push({ rel: parts.slice(2).join(sep), f });
        skills.set(parts[1]!, group);
      }
    }
  } finally {
    lines.close();
  }
  const verifiedBlob = async (f: { hash: string }): Promise<string | null> => {
    const p = await safeSingleFileIn(files, f.hash, true);
    if (p === null) return null;
    const h = createHash("sha256");
    for await (const piece of createReadStream(p)) h.update(piece as Buffer);
    if (h.digest("hex") !== f.hash) return null;
    return p;
  };
  const m = memory as CarriedFile | null;
  if (m !== null && "hash" in m) {
    const bp = await verifiedBlob(m);
    if (bp !== null) {
      const theirs = (await readFile(bp, "utf8")).trim();
      const path = await safePlaceUnder(to, join(to, "MEMORY.md"));
      const ours = await readFile(path, "utf8").catch(() => "");
      const mark = memoryMark(from.origin);
      if (theirs === "" || theirs === MADE_EMPTY || ours.includes(mark)) out.memory = "kept";
      else if (ours.trim() === "" || ours.trim() === MADE_EMPTY) {
        await writeWhole(path, `${theirs}\n\n${mark}\n`);
        out.memory = "put";
      } else {
        const day = new Date(from.at).toISOString().slice(0, 10);
        await writeWhole(path, `${ours.trimEnd()}\n\n## From station ${from.name || from.origin.slice(0, 12)} (retired into this one on ${day})\n\n${mark}\n\n${theirs}\n`);
        out.memory = "appended";
      }
    }
  }
  const p = presets as CarriedFile | null;
  if (p !== null && "hash" in p) {
    const bp = await verifiedBlob(p);
    if (bp !== null) {
      const theirs = parsedFile(await readFile(bp, "utf8"));
      const path = await safePlaceUnder(to, join(to, "presets.json"));
      const text = await readFile(path, "utf8").catch(() => null);
      const ours = text === null ? { presets: [] as any[] } : parsedFile(text);
      // (a presets.json here that does not read as one is left as it is: nothing of it is lost by a merge)
      if (theirs !== null && ours !== null) {
        const merged = mergePresets(ours, theirs);
        if (merged.taken > 0) {
          await writeWhole(path, `${JSON.stringify(merged.file, null, 2)}\n`);
          out.presets = merged.taken;
        }
      }
    }
  }
  for (const [name, group] of [...skills].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!validSingleFilename(name)) continue;
    const dir = await safePlaceUnder(to, join(to, "skills", name));
    if (await there(dir)) {
      out.skillsKept.push(name);
      continue;
    }
    const beside = await safePlaceUnder(to, join(to, "skills", `.carrying-${name}`));
    await rm(beside, { recursive: true, force: true });
    for (const { rel, f } of group) {
      const bp = await verifiedBlob(f);
      if (bp === null) continue;
      const path = await safePlaceUnder(beside, join(beside, rel));
      await mkdir(dirname(path), { recursive: true });
      await cloneFile(bp, path);
      await chmod(path, f.mode & 0o777).catch(() => {});
    }
    if (!(await there(beside))) continue;
    await rename(beside, dir);
    out.skills.push(name);
  }
  return out;
}

function parsedFile(text: string): { presets: any[] } | null {
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === "object" && Array.isArray(v.presets) ? v : null;
  } catch {
    return null;
  }
}

/// A preset or a deleted one as presets.json says it, for `newerRecord` to weigh: one from before its first change.
const weighed = (x: any): KeptRecord => ({ ...x, rev: Number.isSafeInteger(x?.rev) && x.rev >= 1 ? x.rev : 1, updatedAt: typeof x?.updatedAt === "number" ? x.updatedAt : 0 });

/// `theirs` merged into `ours`, two presets.json: of each id the newer, kept as written, live or deleted as it is; what
/// this one has first, in its order, what it has not after. `taken`: how many of theirs were.
export function mergePresets(ours: { presets: any[]; gone?: any[] }, theirs: { presets: any[]; gone?: any[] }): { file: { presets: any[]; gone: any[] }; taken: number } {
  const all = new Map<string, any>();
  const order: string[] = [];
  let liveCount = 0;
  const put = (x: any, enforceCap: boolean): boolean => {
    if (typeof x?.id !== "string") return false;
    const was = all.get(x.id);
    if (was !== undefined) {
      const a = weighed(was);
      const b = weighed(x);
      if (canonical(a) === canonical(b) || newerRecord(a, b) === a) return false;
    }
    const wasLive = was !== undefined && was?.gone !== true;
    const nowLive = x?.gone !== true;
    if (enforceCap && !wasLive && nowLive && liveCount >= PRESETS_MOST) return false;
    if (was === undefined) order.push(x.id);
    if (!wasLive && nowLive) liveCount++;
    else if (wasLive && !nowLive) liveCount--;
    all.set(x.id, x);
    return true;
  };
  for (const x of [...ours.presets, ...(Array.isArray(ours.gone) ? ours.gone : [])]) put(x, false);
  let taken = 0;
  for (const x of [...theirs.presets, ...(Array.isArray(theirs.gone) ? theirs.gone : [])]) if (put(x, true)) taken++;
  const kept = order.map((id) => all.get(id));
  const live = kept.filter((x) => x?.gone !== true);
  const rawGone = kept.filter((x) => x?.gone === true);
  const keptGoneIds = new Set(
    goneKept(rawGone.map((x) => ({ ...weighed(x), owner: typeof x?.owner === "string" ? x.owner : "", gone: true as const }))).map((g) => g.id),
  );
  return { file: { ...ours, presets: live, gone: rawGone.filter((x) => keptGoneIds.has(x.id)) }, taken };
}
