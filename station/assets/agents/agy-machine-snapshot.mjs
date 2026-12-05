// Prepare a machine conversation off the station thread. SQLite only opens the private copy, so a source in WAL
// mode can be imported without creating a -shm in the person's library. The caller publishes both files exclusively.
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { backup, DatabaseSync } from "node:sqlite";

class SnapshotError extends Error {
  constructor(code, detail) {
    super(detail ?? code);
    this.code = code;
  }
}

const [source, databaseDir, transcript, id] = process.argv.slice(2);
const root = dirname(dirname(source));
const log = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");

async function fingerprint(file, optional) {
  const info = await lstat(file, { bigint: true }).catch(error => {
    if (optional && error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || await realpath(file) !== file) throw new SnapshotError("invalid_file");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function snapshot() {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || basename(source) !== id + ".db") throw new SnapshotError("invalid_id");
  const files = [source, log, source + "-wal", source + "-journal"];
  const stamps = () => Promise.all(files.map((file, i) => fingerprint(file, i >= 2)));
  const before = await stamps();
  if (before[3]) throw new SnapshotError("busy");
  const raw = join(databaseDir, "source.db");
  await copyFile(source, raw);
  if (before[2]) await copyFile(source + "-wal", raw + "-wal");
  const db = new DatabaseSync(raw);
  try {
    if (!db.prepare("SELECT 1 FROM trajectory_meta WHERE cascade_id = ? OR trajectory_id = ? LIMIT 1").get(id, id)
      || db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") throw new SnapshotError("invalid_db");
    const native = join(databaseDir, "native.db");
    await backup(db, native);
    await chmod(native, 0o600);
  } finally {
    db.close();
  }
  const output = await open(transcript, "wx", 0o600);
  let users = 0;
  try {
    const input = createReadStream(log);
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!message || typeof message !== "object") continue;
        const user = message.type === "USER_INPUT";
        if (!(user || message.type === "PLANNER_RESPONSE") || typeof message.content !== "string") continue;
        const text = (user ? /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(message.content)?.[1] ?? message.content : message.content).trim();
        if (!text) continue;
        const time = Date.parse(message.created_at);
        await output.writeFile(JSON.stringify({type: user ? "user" : "assistant", text, ...(Number.isFinite(time) ? {time} : {})}) + "\n");
        if (user) users++;
      }
    } finally {
      input.destroy();
    }
    await output.sync();
  } finally {
    await output.close();
  }
  if (!users) throw new SnapshotError("empty");
  const after = await stamps();
  if (before.some((stamp, i) => stamp !== after[i])) throw new SnapshotError("changed");
}

try {
  await snapshot();
} catch (error) {
  const code = error instanceof SnapshotError ? error.code : "unreadable";
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(JSON.stringify({ code, detail }) + "\n");
  process.exitCode = 1;
}
