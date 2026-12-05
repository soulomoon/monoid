// Keep the native database and the reader's JSONL as one import. Hard links publish complete files without replacing
// an existing conversation. The staging links also identify our files if the process stopped between publications.
import { execFile } from "node:child_process";
import { link, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agyConversations } from "../agents/agy.ts";
import { type Lang, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { transcriptDir } from "../read/transcript.ts";

const snapshot = fileURLToPath(import.meta.url.endsWith(".ts") ? new URL("../../assets/agents/agy-machine-snapshot.mjs", import.meta.url) : new URL("./agy-machine-snapshot.mjs", import.meta.url));
const run = promisify(execFile);
const meta = (path: string) => lstat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
  if (e.code === "ENOENT") return null;
  throw e;
});

class AgyImportError extends Error {}

const SNAPSHOT_KEYS: Record<string, string> = {
  busy: "station.session.agyUpdating",
  changed: "station.session.agyChanged",
  empty: "station.session.agyEmpty",
};

function parseHelperFailure(error: unknown): { code: string; detail: string } {
  const raw = typeof (error as { stderr?: unknown })?.stderr === "string" ? (error as { stderr: string }).stderr.trim() : "";
  const last = raw.split(/\r?\n/).filter(Boolean).pop() ?? "";
  try {
    const parsed = JSON.parse(last);
    if (parsed && typeof parsed === "object" && typeof parsed.code === "string") {
      return { code: parsed.code, detail: typeof parsed.detail === "string" ? parsed.detail : parsed.code };
    }
  } catch {}
  return { code: "unreadable", detail: error instanceof Error ? error.message : String(error) };
}

export async function withAgyMachineFiles<T>(
  id: string, source: string, home: string, lang: Lang, commit: (transcript: string) => Promise<T>, registered: () => boolean,
): Promise<T> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || basename(source) !== id + ".db") {
    throw new AgyImportError(tr(lang, "station.session.agyUnreadable"));
  }
  const conversations = agyConversations(home);
  const history = join(home, transcriptDir("agy"));
  try {
    await mkdir(conversations, { recursive: true, mode: 0o700 });
    await mkdir(history, { recursive: true, mode: 0o700 });
    if (await realpath(dirname(source)) === await realpath(conversations)) {
      throw new AgyImportError(tr(lang, "station.session.agySameLibrary"));
    }
  } catch (error) {
    if (error instanceof AgyImportError) throw error;
    log.warn("hub", "Antigravity machine import preparation failed", { id, error: error instanceof Error ? error.message : String(error) });
    throw new AgyImportError(tr(lang, "station.session.agyUnreadable"));
  }
  const db = join(conversations, id + ".db");
  const transcript = join(history, id + ".jsonl");
  const dbStage = join(conversations, ".machine-import-" + id);
  const logStage = join(history, ".machine-import-" + id);
  const files = [[join(dbStage, "native.db"), db], [join(logStage, "history.jsonl"), transcript]] as const;
  const discard = async () => {
    let collision = false;
    for (const [stage, final] of files) {
      const published = await meta(final);
      if (!published) continue;
      const ours = await meta(stage);
      if (!ours || !published.isFile() || published.dev !== ours.dev || published.ino !== ours.ino) {
        collision = true;
        continue;
      }
      await rm(final);
    }
    await Promise.all([dbStage, logStage].map(path => rm(path, { recursive: true, force: true })));
    if (collision) throw new AgyImportError(tr(lang, "station.session.agyAlreadyInProfile"));
  };
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (await meta(db + suffix).catch(() => null)) throw new AgyImportError(tr(lang, "station.session.agyAlreadyInProfile"));
  }
  try {
    await discard();
    await mkdir(dbStage, { mode: 0o700 });
  } catch (error) {
    if (error instanceof AgyImportError) throw error;
    log.warn("hub", "Antigravity machine import staging failed", { id, error: error instanceof Error ? error.message : String(error) });
    throw new AgyImportError(tr(lang, "station.session.agyUnreadable"));
  }
  try {
    try {
      await mkdir(logStage, { mode: 0o700 });
      try {
        await run(process.execPath, ["--no-warnings", snapshot, source, dbStage, files[1][0], id], { timeout: 120_000 });
      } catch (error) {
        const { code, detail } = parseHelperFailure(error);
        const key = SNAPSHOT_KEYS[code];
        if (!key) log.warn("hub", "Antigravity machine snapshot failed", { id, code, detail });
        throw new AgyImportError(tr(lang, key ?? "station.session.agyUnreadable"));
      }
      for (const [stage, final] of files) {
        try {
          await link(stage, final);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw new AgyImportError(tr(lang, "station.session.agyAlreadyInProfile"));
          log.warn("hub", "Antigravity machine publish failed", { id, error: error instanceof Error ? error.message : String(error) });
          throw new AgyImportError(tr(lang, "station.session.agyUnreadable"));
        }
      }
    } catch (error) {
      if (error instanceof AgyImportError) throw error;
      log.warn("hub", "Antigravity machine import failed", { id, error: error instanceof Error ? error.message : String(error) });
      throw new AgyImportError(tr(lang, "station.session.agyUnreadable"));
    }
    return await commit(transcript);
  } finally {
    if (!registered()) {
      await discard().catch((error) => {
        log.warn("hub", "Antigravity machine import cleanup failed", { id, error: error instanceof Error ? error.message : String(error) });
      });
    } else {
      await Promise.all([dbStage, logStage].map(path => rm(path, { recursive: true, force: true }))).catch((error) => {
        log.warn("hub", "Antigravity machine staging cleanup failed", { id, error: error instanceof Error ? error.message : String(error) });
      });
    }
  }
}
