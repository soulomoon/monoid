import { readdir, realpath, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { isMarOwnedFile, sessionBytes } from "./mar-ids.ts";

/// A MAR session owns its segments and tool logs. The lock, compression
/// scratch files and any directories reached via aliases stay in place.
export async function marFiles(realData: string, id: string): Promise<string[]> {
  const sessionId = sessionBytes(id);
  if (!sessionId) return [];
  const out: string[] = [];
  for (const part of ["segments", "artifacts"] as const) {
    const dir = join(realData, "transcripts", "mar", id, part);
    const real = await realpath(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (real !== dir) continue;
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (file.isFile() && isMarOwnedFile(sessionId, part, file.name, false)) out.push(join(dir, file.name));
    }
  }
  return out.sort();
}

/// A deletion never follows a directory alias or removes unrelated files.
export async function removeMarSession(realData: string, id: string, referenced: () => boolean) {
  const sessionId = sessionBytes(id);
  if (!sessionId || referenced()) return;
  const root = join(realData, "transcripts", "mar", id);
  if (await realpath(root).catch(() => null) !== root) return;
  for (const part of ["segments", "artifacts", ""] as const) {
    const dir = join(root, part);
    if (await realpath(dir).catch(() => null) !== dir) continue;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      const owned = part === "" ? name === ".session.lock" || name === "session.lock"
        : isMarOwnedFile(sessionId, part, name, true);
      if (owned && !referenced()) await rm(join(dir, name), { force: true });
    }
    if (referenced()) return;
    await rmdir(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY") throw e;
    });
  }
}
