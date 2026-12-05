// G4 Scale Latency Budget Harness: 20,000 transcriptManifest chunks + 5,000-file host-I/O tree.
// Spawns real Rust Launcher + Node station (`engine: "node"`) and Pion station (`engine: "pion"`),
// seeds a station that already chunked a Claude session's 200 real transcripts into 20,000 chunks
// (files under `transcripts/claude/`, `export.db` naming each as found on disk, real sha256(content)
// == chunk hash) + a 5k-file workspace tree (concurrent host disk-I/O contention; station-side
// `#remote` 5k dirsync scale gating lands with W2-B2), uploads to an in-memory S3 bucket, probes
// `/mcp` (`tools/list` and `chat_state`) and `/healthz` heartbeat concurrently every 100ms, then
// restarts the station on the same data and bucket, and reports:
//   - max_tick_ms, mcp_p50_ms, mcp_p99_ms, mcp_errors, mcp_timeouts
//   - rss_baseline_mib, rss_peak_mib, rss_delta_mib (null if process RSS unavailable)
//   - s3_put_files_observed / s3_put_log_observed / s3_put_head_observed / s3_lists_observed
//     (transcript chunks really PUT: the 20k manifest was planned and sent, not only a head)
//   - transcript_files_kept / transcript_chunks_kept (the exporter kept every seeded chunk, re-chunked none)
//   - restart_s3_put_files, restart_dup_put_files / restart_dup_put_log (sent after the restart, and held keys PUT again)
//   - s3_refused (requests without SigV4 headers, refused 403 like S3)
//
// Both engines must PUT transcript chunks and keep all 20,000; Pion must PUT no held key after a
// restart. Set STILLFAIL_SCALE_ENFORCE=1 to hard-fail if `pion` exceeds the G4 latency budget
// (mcp_timeouts === 0, mcp_errors === 0, mcp_p99_ms < 50ms, max_tick_ms < 500ms).
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodeTranscriptManifest } from "../src/replica/manifest.ts";
import { Store } from "../src/store/store.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mainTs = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const SCALE_CHUNKS = Number(process.env.STILLFAIL_SCALE_CHUNKS ?? 20_000);
const SCALE_DIRSYNC_FILES = Number(process.env.STILLFAIL_SCALE_DIRSYNC_FILES ?? 5_000);
const PROBE_INTERVAL_MS = 100;
const PROBE_WINDOW_MS = Number(process.env.STILLFAIL_SCALE_WINDOW_MS ?? 8_000);
const S3_WAIT_MAX_MS = Number(process.env.STILLFAIL_SCALE_S3_WAIT_MS ?? 18_000);
/// After a restart: how long to wait for the listing and the first `files/` PUT, then how long to keep counting PUTs.
const RESTART_WAIT_MAX_MS = Number(process.env.STILLFAIL_SCALE_RESTART_WAIT_MS ?? 18_000);
const RESTART_OBSERVE_MS = Number(process.env.STILLFAIL_SCALE_RESTART_OBSERVE_MS ?? 1_500);
const MCP_TIMEOUT_MS = 2_000;
const BUDGET_MCP_P99_MS = 50;
const BUDGET_MAX_TICK_MS = 500;
const ENFORCE_PION_BUDGET = process.env.STILLFAIL_SCALE_ENFORCE === "1";

const trackedDirs: string[] = [];
const trackedChildren: Array<{ child: ChildProcess; dataDir?: string }> = [];
const trackedServers: HttpServer[] = [];

function freshDir(tag: string): string {
  // The real path: transcript paths in `export.db` must equal the paths the exporter finds (macOS `/var` -> `/private/var`).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `sf-scale-${tag}-`)));
  trackedDirs.push(dir);
  return dir;
}

/// Measure resident set size in MiB on Linux (`/proc/<pid>/statm`) or macOS (`ps -o rss=`).
/// Returns `null` when unavailable rather than silently reporting `0`.
function rssMiBOf(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const statm = readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/);
      const pages = Number(statm[1]);
      if (!Number.isFinite(pages) || pages <= 0) return null;
      return (pages * 4096) / (1024 * 1024);
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 }).trim();
      const kib = Number(out);
      if (!Number.isFinite(kib) || kib <= 0) return null;
      return kib / 1024;
    } catch {
      return null;
    }
  }
  return null;
}

function readPidFromJson(path: string): number | null {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return typeof j.pid === "number" && j.pid > 0 ? j.pid : null;
  } catch {
    return null;
  }
}

function readPidFromFile(path: string): number | null {
  try {
    const n = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function readRunningStationPid(data: string): number | null {
  return readPidFromJson(join(data, "run/health.json")) ?? readPidFromJson(join(data, "run/mcp.json"));
}

function readMcpPort(data: string): number | null {
  try {
    const j = JSON.parse(readFileSync(join(data, "run/mcp.json"), "utf8"));
    return typeof j.port === "number" && j.port > 0 ? j.port : null;
  } catch {
    return null;
  }
}

function readAdminPort(data: string): number | null {
  for (const [file, key] of [["admin.json", "port"], ["ports.json", "admin"]] as const) {
    try {
      const j = JSON.parse(readFileSync(join(data, "run", file), "utf8"));
      if (typeof j[key] === "number" && j[key] > 0) return j[key];
    } catch {}
  }
  return null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/// Stop launcher process group plus any exact station/front child PIDs recorded under `<data>/run/`.
async function stopChild(child: ChildProcess, dataDir?: string): Promise<void> {
  const extraPids = new Set<number>();
  if (dataDir) {
    for (const p of [
      readPidFromJson(join(dataDir, "run/health.json")),
      readPidFromJson(join(dataDir, "run/mcp.json")),
      readPidFromFile(join(dataDir, "run/front.pid")),
    ]) {
      if (p !== null && p !== process.pid && p !== child.pid) extraPids.add(p);
    }
  }

  if (child.exitCode === null && child.signalCode === null) {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {}
    try {
      child.kill("SIGTERM");
    } catch {}
    await Promise.race([
      new Promise<void>((r) => child.once("exit", () => r())),
      new Promise<void>((r) => setTimeout(r, 1_500)),
    ]);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {}
      try {
        child.kill("SIGKILL");
      } catch {}
      await Promise.race([
        new Promise<void>((r) => child.once("exit", () => r())),
        new Promise<void>((r) => setTimeout(r, 1_000)),
      ]);
    }
  }

  for (const pid of extraPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
  if (extraPids.size > 0) {
    await new Promise((r) => setTimeout(r, 150));
    for (const pid of extraPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  }

  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

after(async () => {
  for (const s of trackedServers.splice(0)) {
    try {
      s.closeAllConnections?.();
      s.close();
    } catch {}
  }
  await Promise.all(trackedChildren.splice(0).map(({ child, dataDir }) => stopChild(child, dataDir)));
  for (const d of trackedDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function resolveTarget(): string {
  if (process.platform === "darwin") return "darwin-arm64";
  return process.arch === "arm64" ? "linux-arm64" : "linux-x64";
}

function resolvePionBinary(): string {
  const envBin = process.env.STILLFAIL_STATION_PION;
  if (envBin && existsSync(envBin)) return envBin;
  const target = resolveTarget();
  const out = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  if (!existsSync(out)) {
    execFileSync("bash", [join(root, "pion/station-host/scripts/build.sh"), target, out], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return out;
}

function resolveNativeTool(envKey: string, name: string, binName: string): string {
  const envBin = process.env[envKey];
  if (envBin && existsSync(envBin)) return envBin;
  const target = resolveTarget();
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", name, target], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const candidate = join(dir, process.platform === "win32" ? `${binName}.exe` : binName);
  assert.ok(existsSync(candidate), `${name} binary not found at ${candidate}`);
  return candidate;
}

function installReleaseDir(appDir: string, pionBin: string, pionReaderBin: string, runnerBin: string): void {
  mkdirSync(join(appDir, "station"), { recursive: true });
  for (const [src, dst] of [
    [pionBin, "stillfail-station-pion"],
    // The launcher's mesh front and Node's reader.
    [pionReaderBin, "stillfail-pion"],
    [runnerBin, "stillfail-runner"],
  ] as const) {
    const target = join(appDir, "station", dst);
    copyFileSync(src, target);
    chmodSync(target, 0o755);
  }
  mkdirSync(join(appDir, "node", "bin"), { recursive: true });
  const nodeLink = join(appDir, "node", "bin", "node");
  if (!existsSync(nodeLink)) symlinkSync(process.execPath, nodeLink);
  writeFileSync(join(appDir, "station", "main.js"), `import ${JSON.stringify(pathToFileURL(mainTs).href)};\n`);
  writeFileSync(join(appDir, "BUILD"), "9918\n");
}

function sha256Hex(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

interface ScaleChunkSpec {
  plain: string;
  chunk: string;
  bytes: Buffer;
}

/// Chunks per seeded transcript file: 20,000 chunks over 200 files (one session transcript + 199 subagent transcripts).
const CHUNKS_PER_TRANSCRIPT = 100;

/// `locate` `claude_project` (`transcript.ts` `claudeProject`): every UTF-16 unit other than an ASCII letter or digit is `-`.
function claudeProject(cwd: string): string {
  // Longer rooms have no project name (`locate` `claude_project`), and their transcripts are found only by search.
  assert.ok(cwd.length <= 200, `session room is ${cwd.length} UTF-16 units, over 200: set a shorter TMPDIR`);
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export interface ScaleTranscriptSession {
  /// The session's room (`sessions.cwd`): the exporter keys `transcript_files.room` by it.
  cwd: string;
  /// `sessions.runtime_session_id`: the Claude session id the exporter's finder looks the transcripts up by.
  runtimeSessionId: string;
}

/// Deterministic 20,000-chunk two-level 256-bucket `transcriptManifest` + `export.db` + transcript tree generator.
///
/// A station that already chunked its transcripts: real Claude transcripts sit under
/// `<data>/transcripts/claude/<project>/<id>.jsonl` and `<id>/subagents/agent-NNNN.jsonl`, and `export.db`
/// `transcript_files` names each by its exact path, room, size, whole-millisecond mtime and mode, with `chunks_json`
/// the array of chunk hashes the exporter writes (`export.pion` `strs_jval`). The exporter's pass then finds every
/// file unchanged (no file read, no chunk made) and carries all 20,000 chunks into the manifest it uploads. Every
/// chunk's hash is `sha256` of its payload under `<data>/replica/chunks/`.
export function generateScaleReplicaFixture(
  dataDir: string,
  workspace: string,
  origin: string,
  stationName: string,
  chunkCount: number,
  session: ScaleTranscriptSession,
): {
  rootHash: string;
  leafCount: number;
  chunkCount: number;
  gen: string;
  transcripts: Array<{ path: string; chunks: string[] }>;
} {
  const replicaDir = join(dataDir, "replica");
  const manifestsDir = join(replicaDir, "manifests");
  const chunksDir = join(replicaDir, "chunks");
  const gen = "00000001-a1b2c3d4";
  const ownGenDir = join(replicaDir, "own", workspace, gen);
  mkdirSync(manifestsDir, { recursive: true });
  mkdirSync(chunksDir, { recursive: true });
  mkdirSync(ownGenDir, { recursive: true });

  const files: Record<string, number> = {};
  const chunks: ScaleChunkSpec[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const bytes = Buffer.from(`synthetic-scale-chunk-${i}\n`, "utf8");
    const chunk = sha256Hex(bytes);
    const plain = sha256Hex(`synthetic-scale-plain-${i}\n`);
    files[chunk] = bytes.length;
    chunks.push({ plain, chunk, bytes });
    writeFileSync(join(chunksDir, chunk), bytes);
  }

  const encoded = encodeTranscriptManifest(files);
  writeFileSync(join(manifestsDir, encoded.rootHash), encoded.rootBytes);
  for (const [leafHash, leaf] of encoded.leaves) {
    writeFileSync(join(manifestsDir, leafHash), leaf.bytes);
  }

  // Write schema-valid own/<ws>/<gen>/head.json with compact transcriptManifest reference.
  const head = {
    v: 1,
    origin,
    workspace,
    gen,
    name: stationName,
    dataDir,
    made: 1_700_000_000_000,
    to: 1,
    batches: [],
    files: {},
    transcriptManifest: encoded.rootHash,
    chats: 1,
    messages: 0,
    bytes: 0,
    runs: [],
  };
  writeFileSync(join(ownGenDir, "head.json"), JSON.stringify(head));

  // The session's real transcripts: the main one, then subagents', each a few JSONL lines of synthetic content,
  // their mtimes set to a whole second so `Math.floor(mtimeMs)` is exact on every filesystem.
  const projectDir = join(dataDir, "transcripts", "claude", claudeProject(session.cwd));
  const subagentsDir = join(projectDir, session.runtimeSessionId, "subagents");
  mkdirSync(subagentsDir, { recursive: true });
  const fileCount = Math.ceil(chunkCount / CHUNKS_PER_TRANSCRIPT);
  const mtimeSec = 1_700_000_000;
  const transcripts: Array<{ path: string; chunks: string[] }> = [];
  for (let f = 0; f < fileCount; f++) {
    const path =
      f === 0
        ? join(projectDir, `${session.runtimeSessionId}.jsonl`)
        : join(subagentsDir, `agent-${String(f - 1).padStart(4, "0")}.jsonl`);
    const lines = [
      { type: "user", sessionId: session.runtimeSessionId, cwd: session.cwd, message: { role: "user", content: `scale probe ${f}` } },
      { type: "assistant", sessionId: session.runtimeSessionId, message: { role: "assistant", content: [{ type: "text", text: `synthetic reply ${f} for lin@example.com` }] } },
    ];
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { mode: 0o644 });
    utimesSync(path, mtimeSec, mtimeSec);
    transcripts.push({
      path,
      chunks: chunks.slice(f * CHUNKS_PER_TRANSCRIPT, (f + 1) * CHUNKS_PER_TRANSCRIPT).map((c) => c.chunk),
    });
  }

  // Seed replica/export.db: all 20,000 chunks known and every transcript recorded exactly as found on disk.
  const expDb = new DatabaseSync(join(replicaDir, "export.db"));
  expDb.exec(`
    PRAGMA synchronous = OFF;
    PRAGMA journal_mode = MEMORY;
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS digests (ws TEXT NOT NULL, k TEXT NOT NULL, d TEXT NOT NULL, PRIMARY KEY (ws, k)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS threads (ws TEXT NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY (ws, thread)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS files_hash ON files (hash);
    CREATE TABLE IF NOT EXISTS sent (ws TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (ws, path)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS entering (ws TEXT NOT NULL, thread INTEGER NOT NULL, tbl TEXT NOT NULL, after INTEGER NOT NULL, upto INTEGER NOT NULL, PRIMARY KEY (ws, thread, tbl)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS transcript_files (ws TEXT NOT NULL, path TEXT NOT NULL, room TEXT, size INTEGER NOT NULL, mtime INTEGER NOT NULL, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL, PRIMARY KEY (ws, path)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS transcript_chunks (plain_hash TEXT PRIMARY KEY, chunk_hash TEXT NOT NULL, comp_size INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS transcript_chunk_gc (chunk_hash TEXT PRIMARY KEY, gone_at INTEGER NOT NULL) WITHOUT ROWID;
  `);
  expDb.exec("BEGIN");
  const insChunk = expDb.prepare(
    "INSERT OR REPLACE INTO transcript_chunks (plain_hash, chunk_hash, comp_size) VALUES (?, ?, ?)",
  );
  for (const c of chunks) {
    insChunk.run(c.plain, c.chunk, c.bytes.length);
  }
  const insTf = expDb.prepare(
    "INSERT OR REPLACE INTO transcript_files (ws, path, room, size, mtime, mode, chunks_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const t of transcripts) {
    const st = statSync(t.path);
    insTf.run(workspace, t.path, session.cwd, st.size, Math.floor(st.mtimeMs), st.mode & 0o777, JSON.stringify(t.chunks));
  }
  const insMeta = expDb.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)");
  insMeta.run(`gen:${workspace}`, gen);
  insMeta.run(`to:${workspace}`, "1");
  expDb.exec("COMMIT");
  expDb.exec("CREATE INDEX IF NOT EXISTS transcript_chunks_hash ON transcript_chunks (chunk_hash);");
  expDb.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  expDb.close();

  return { rootHash: encoded.rootHash, leafCount: encoded.leaves.size, chunkCount, gen, transcripts };
}

/// What `export.db` still records of the seeded transcripts after the run: rows whose chunk list is exactly the
/// seeded one (an exporter that found a file changed re-chunks it into a different list), and their chunks.
function keptTranscripts(dataDir: string, workspace: string, seeded: Array<{ path: string; chunks: string[] }>): { files: number; chunks: number } {
  const db = new DatabaseSync(join(dataDir, "replica", "export.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT path, chunks_json FROM transcript_files WHERE ws = ?").all(workspace) as Array<{ path: string; chunks_json: string }>;
    const byPath = new Map(rows.map((r) => [r.path, r.chunks_json]));
    let files = 0;
    let chunks = 0;
    for (const t of seeded) {
      if (byPath.get(t.path) === JSON.stringify(t.chunks)) {
        files++;
        chunks += t.chunks.length;
      }
    }
    return { files, chunks };
  } finally {
    db.close();
  }
}

/// Deterministic 5,000-file tree generator (50 subdirs x 100 files) used for concurrent host
/// disk-I/O contention in an isolated child process during the probe window (station-side
/// `#remote` 5k dirsync scale gating lands with W2-B2).
export function generateDirsyncTree(targetDir: string, fileCount: number): { treeDir: string; count: number } {
  const treeDir = join(targetDir, "dirsync-tree");
  mkdirSync(treeDir, { recursive: true });
  const subdirs = 50;
  for (let d = 0; d < subdirs; d++) {
    mkdirSync(join(treeDir, `pkg-${String(d).padStart(2, "0")}`), { recursive: true });
  }
  for (let i = 0; i < fileCount; i++) {
    const d = i % subdirs;
    const f = Math.floor(i / subdirs);
    const p = join(treeDir, `pkg-${String(d).padStart(2, "0")}`, `mod-${String(f).padStart(4, "0")}.txt`);
    writeFileSync(p, `synthetic-dirsync-file-${i}\n`);
  }
  return { treeDir, count: fileCount };
}

interface MockS3Stats {
  /// Every PUT, and by key: `files/` (chunks, manifests, attachments), `log/` (batches), `head/`.
  puts: number;
  putFiles: number;
  putLog: number;
  putHead: number;
  /// PUTs of a `files/` or `log/` key the bucket already held: a restarted station resending what it listed.
  dupPutFiles: number;
  dupPutLog: number;
  /// `ListObjectsV2` pages served (`list-type=2` GETs) and every other GET.
  lists: number;
  /// Requests refused for missing SigV4 headers.
  refused: number;
  gets: number;
  heads: number;
  posts: number;
}

function freshS3Stats(): MockS3Stats {
  return { puts: 0, putFiles: 0, putLog: 0, putHead: 0, dupPutFiles: 0, dupPutLog: 0, lists: 0, refused: 0, gets: 0, heads: 0, posts: 0 };
}

const MOCK_S3_BUCKET = "synthetic-scale-bucket";
const S3_STOP_FILE_BYTES = 4 * 1024 * 1024;

/// A bucket in memory: keeps every PUT key (path or virtual-host style) and pages `ListObjectsV2` by
/// `continuation-token`, so a restarted station's listing (`places.ts` `Known`, `s3_known.pion`) sees what it sent.
async function startMockS3Server() {
  let heldPut: { prefix: string; bytes: number; closedAt: number | null } | undefined;
  let stats = freshS3Stats();
  const held = new Map<string, Buffer>();
  const keyOf = (req: { url?: string; headers: Record<string, string | string[] | undefined> }): { key: string; query: URLSearchParams } => {
    const url = new URL(req.url ?? "/", "http://mock");
    let path = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const host = String(req.headers.host ?? "");
    if (!host.startsWith(`${MOCK_S3_BUCKET}.`)) {
      path = path === MOCK_S3_BUCKET ? "" : path.startsWith(`${MOCK_S3_BUCKET}/`) ? path.slice(MOCK_S3_BUCKET.length + 1) : path;
    }
    return { key: path, query: url.searchParams };
  };
  const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const server = createHttpServer((req, res) => {
    // Every request is signed (SigV4): a request without its signature headers is refused as S3 refuses it.
    const auth = String(req.headers.authorization ?? "");
    if (
      !auth.startsWith("AWS4-HMAC-SHA256 ") ||
      !auth.includes("Credential=synthetic-ak/") ||
      !req.headers.host ||
      !req.headers["x-amz-date"] ||
      !req.headers["x-amz-content-sha256"]
    ) {
      stats.refused++;
      req.resume();
      res.writeHead(403, { "content-type": "application/xml" });
      res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>missing SigV4 headers</Message></Error>');
      return;
    }
    const { key, query } = keyOf(req);
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      parts.push(c);
    });
    req.on("end", () => {
      if (req.method === "PUT") {
        if (heldPut && key.startsWith(heldPut.prefix) && Number(req.headers["content-length"]) >= S3_STOP_FILE_BYTES) {
          const stalled = heldPut;
          heldPut = undefined;
          stalled.bytes = parts.reduce((size, part) => size + part.length, 0);
          res.once("close", () => { stalled.closedAt = performance.now(); });
          return;
        }
        stats.puts++;
        const seen = held.has(key);
        if (/\/files\/[^/]+\.enc$/.test(key)) {
          stats.putFiles++;
          if (seen) stats.dupPutFiles++;
        } else if (/\/log\/[^/]+\/[^/]+\.enc$/.test(key)) {
          stats.putLog++;
          if (seen) stats.dupPutLog++;
        } else if (/\/head\/[^/]+\.enc$/.test(key)) {
          stats.putHead++;
        }
        held.set(key, Buffer.concat(parts));
        res.writeHead(200, { etag: '"synthetic-etag"' });
        res.end();
        return;
      }
      if (req.method === "GET" && query.get("list-type") === "2") {
        stats.lists++;
        const prefix = query.get("prefix") ?? "";
        const max = Math.max(1, Math.min(1000, Number(query.get("max-keys") ?? 1000) || 1000));
        const after = query.get("continuation-token") ?? query.get("start-after") ?? "";
        const keys = [...held.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
        const page = keys.slice(0, max);
        const truncated = keys.length > page.length;
        const body =
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${MOCK_S3_BUCKET}</Name><Prefix>${xmlEscape(prefix)}</Prefix>` +
          `<KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
          page.map((k) => `<Contents><Key>${xmlEscape(k)}</Key><Size>${held.get(k)!.length}</Size><ETag>"synthetic-etag"</ETag></Contents>`).join("") +
          (truncated ? `<NextContinuationToken>${xmlEscape(page.at(-1)!)}</NextContinuationToken>` : "") +
          `</ListBucketResult>`;
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(body);
        return;
      }
      if (req.method === "HEAD") {
        stats.heads++;
        const obj = held.get(key);
        if (obj === undefined) res.writeHead(404);
        else res.writeHead(200, { etag: '"synthetic-etag"', "content-length": String(obj.length) });
        res.end();
        return;
      }
      if (req.method === "POST") {
        stats.posts++;
        // `DeleteObjects` (`POST /?delete`): every key named is deleted and answered as such.
        const named = [...Buffer.concat(parts).toString("utf8").matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]!);
        for (const k of named) held.delete(k.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${named.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join("")}</DeleteResult>`);
        return;
      }
      stats.gets++;
      const body = held.get(key);
      if (body === undefined) {
        res.writeHead(404, { "content-type": "application/xml" });
        res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      res.writeHead(200, { etag: '"synthetic-etag"', "content-length": String(body.length) });
      res.end(body);
    });
  });
  server.on("close", () => held.clear());
  trackedServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  server.unref();
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const handle = {
    server,
    port: addr.port,
    holdLargePut(prefix: string) {
      const state = { prefix, bytes: 0, closedAt: null as number | null };
      heldPut = state;
      return state;
    },
    get stats() {
      return stats;
    },
    reset: () => {
      stats = freshS3Stats();
    },
  };
  return handle;
}

/// Strictly validates JSON-RPC 200 OK with a real `result` (never counts 4xx or JSON-RPC errors as ok).
function httpMcpProbe(
  port: number,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  requireJsonRpcResult: boolean,
): Promise<{ ok: boolean; status: number; latencyMs: number; timedOut: boolean; body: string }> {
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let answer = "";
    const done = (ok: boolean, status: number, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      resolve({ ok, status, latencyMs: performance.now() - started, timedOut, body: answer });
    };
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers, timeout: timeoutMs, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        const finish = () => {
          const status = res.statusCode ?? 0;
          if (!requireJsonRpcResult) {
            done(status > 0, status, false);
            return;
          }
          if (status !== 200) {
            answer = Buffer.concat(chunks).toString("utf8").slice(0, 2_000);
            done(false, status, false);
            return;
          }
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          answer = raw.slice(0, 2_000);
          // Support both plain JSON and SSE `data: {...}` Streamable HTTP framing.
          const jsonLine = raw.startsWith("data:")
            ? raw
                .split("\n")
                .map((l) => l.trim())
                .find((l) => l.startsWith("data:"))
                ?.slice(5)
                .trim() ?? ""
            : raw;
          try {
            const parsed = JSON.parse(jsonLine);
            const hasResult = parsed && typeof parsed === "object" && "result" in parsed && !("error" in parsed);
            done(Boolean(hasResult), status, false);
          } catch {
            done(false, status, false);
          }
        };
        res.on("end", finish);
        res.on("close", finish);
      },
    );
    hardTimer = setTimeout(() => {
      req.destroy();
      done(false, 0, true);
    }, timeoutMs);
    hardTimer.unref?.();
    req.on("timeout", () => {
      req.destroy();
      done(false, 0, true);
    });
    req.on("error", () => done(false, 0, false));
    req.write(body);
    req.end();
  });
}

function httpGetWithTimeout(
  port: number,
  path: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; latencyMs: number; timedOut: boolean }> {
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (ok: boolean, status: number, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      resolve({ ok, status, latencyMs: performance.now() - started, timedOut });
    };
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", timeout: timeoutMs, agent: false }, (res) => {
      res.resume();
      const finish = () => done((res.statusCode ?? 0) === 200, res.statusCode ?? 0, false);
      res.on("end", finish);
      res.on("close", finish);
    });
    hardTimer = setTimeout(() => {
      req.destroy();
      done(false, 0, true);
    }, timeoutMs);
    hardTimer.unref?.();
    req.on("timeout", () => {
      req.destroy();
      done(false, 0, true);
    });
    req.on("error", () => done(false, 0, false));
    req.end();
  });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function until<T>(what: string, fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 25_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`timeout waiting for ${what}`);
}

export interface ScaleMetrics {
  engine: "node" | "pion";
  chunks: number;
  host_io_tree_files: number;
  probes_total: number;
  mcp_ok: number;
  mcp_errors: number;
  mcp_timeouts: number;
  mcp_p50_ms: number;
  mcp_p95_ms: number;
  mcp_p99_ms: number;
  max_tick_ms: number;
  heartbeat_max_ms: number;
  rss_baseline_mib: number | null;
  rss_peak_mib: number | null;
  rss_delta_mib: number | null;
  s3_puts_observed: number;
  s3_put_files_observed: number;
  s3_put_log_observed: number;
  s3_put_head_observed: number;
  s3_lists_observed: number;
  s3_gets_observed: number;
  /// Requests the bucket refused for missing SigV4 headers, before and after the restart.
  s3_refused: number;
  /// Seeded transcripts (and their chunks) `export.db` still records with the seeded chunk list after the run.
  transcript_files_kept: number;
  transcript_chunks_kept: number;
  /// After a restart on the same data directory and bucket.
  restart_s3_lists: number;
  restart_s3_put_files: number;
  restart_dup_put_files: number;
  restart_dup_put_log: number;
  budget_pass: boolean;
}

interface RunningStation {
  lc: ChildProcess;
  mcpPort: number;
  adminPort: number | null;
  stderr: () => string;
}

function mcpHeaders(port: number, token: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    host: `127.0.0.1:${port}`,
  };
}

async function startStation(
  engine: "node" | "pion",
  appDir: string,
  launcherBin: string,
  dataDir: string,
  token: string,
): Promise<RunningStation> {
  // A restart must not read the previous run's ports.
  for (const f of ["run/mcp.json", "run/admin.json", "run/health.json"]) rmSync(join(dataDir, f), { force: true });
  const lc = spawn(launcherBin, ["run", "--app", appDir, "--data", dataDir], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_PION_READER: join(appDir, "station", "stillfail-pion"),
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_NO_DHT: "1",
      STILLFAIL_NO_CLOUD: "1",
      ...(engine === "pion" ? { STILLFAIL_LOCAL_ADMIN: "1" } : {}),
    },
  });
  trackedChildren.push({ child: lc, dataDir });
  let lcErr = "";
  lc.stderr?.on("data", (d: Buffer) => {
    if (lcErr.length < 16384) lcErr += d.toString("utf8");
  });
  lc.stdout?.resume();

  const tBoot = performance.now();
  const mcpPort = await until(`${engine} mcp.json port`, () => readMcpPort(dataDir), 15_000);
  let lastReady = "";
  // Ready is an authenticated `tools/list` answered with a result: `mcp.json` can name the port before the
  // station serves it (a launcher-held socket), and answers before then are refusals, not readiness.
  await until(
    `${engine} /mcp ready`,
    async () => {
      const res = await httpMcpProbe(
        mcpPort,
        mcpHeaders(mcpPort, token),
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        1_000,
        true,
      );
      lastReady = `${res.status} ${res.body}`;
      return res.ok;
    },
    25_000,
  ).catch((err) => {
    let stationLog = "";
    try {
      stationLog = readFileSync(join(dataDir, "logs/station.log"), "utf8").split("\n").slice(-30).join("\n");
    } catch {}
    throw new Error(`${(err as Error).message} (last answer on :${mcpPort}: ${lastReady})\n--- ${engine} stderr ---\n${lcErr}\n--- station.log ---\n${stationLog}`);
  });
  process.stderr.write(`[scale-gate] ${engine}: /mcp ready on :${mcpPort} in ${(performance.now() - tBoot).toFixed(0)}ms\n`);
  const adminMatch = /serves admin on port (\d{1,5})(?:\D|$)/.exec(lcErr);
  const parsedAdmin = adminMatch ? Number(adminMatch[1]) : null;
  const adminPort = readAdminPort(dataDir) ?? (parsedAdmin !== null && parsedAdmin > 0 && parsedAdmin < 65536 ? parsedAdmin : null);
  return { lc, mcpPort, adminPort, stderr: () => lcErr };
}

async function runEngineScaleBaseline(
  engine: "node" | "pion",
  appDir: string,
  launcherBin: string,
): Promise<ScaleMetrics> {
  const ws = "test-ws-01";
  const dataDir = freshDir(`data-${engine}`);
  const driveRoot = join(dataDir, "drive");
  mkdirSync(join(dataDir, "mesh"), { recursive: true });
  mkdirSync(driveRoot, { recursive: true });

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" }) as Buffer;
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const stationId = spki.subarray(spki.length - 32).toString("hex");
  const encKey = sha256Hex("synthetic-s3-encryption-key");
  const stationName = `scale-${engine}`;

  writeFileSync(join(dataDir, "mesh/secret.key"), seed, { mode: 0o600 });
  writeFileSync(
    join(dataDir, "mesh/cloud.json"),
    JSON.stringify({
      origin: "",
      station: stationId,
      workspace: ws,
      workspace_name: "Synthetic Scale WS",
      name: stationName,
      relay_url: "",
      relay_urls: [],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
    }),
    { mode: 0o600 },
  );

  const s3 = await startMockS3Server();
  const baseConfig = {
    engine,
    driveRoots: [driveRoot],
    backup: {
      stations: [],
      acceptOthers: true,
      uploadMbps: 0,
      s3: [
        {
          id: "local-s3",
          name: "local-s3",
          endpoint: `http://127.0.0.1:${s3.port}`,
          region: "us-east-1",
          bucket: MOCK_S3_BUCKET,
          prefix: "scale/",
          accessKeyId: "synthetic-ak",
          secretAccessKey: "synthetic-sk",
          encryptionKey: encKey,
          includeTranscripts: true,
        },
      ],
    },
  };
  writeFileSync(join(dataDir, "config.json"), JSON.stringify(baseConfig) + "\n");

  // Seed 1 synthetic Claude session + thread + 5,000-file tree for concurrent host disk-I/O contention
  // (generated strictly BEFORE the 100ms probe window; station-side `#remote` 5k dirsync scale
  // gating lands with W2-B2).
  const syntheticToken = sha256Hex(`synthetic-mcp-token-${engine}`);
  const runtimeSessionId = "11111111-1111-4111-8111-111111111111";
  const sessWs = join(dataDir, "sessions/chat/scale-probe-01/workspace");
  mkdirSync(sessWs, { recursive: true });
  const { count: dirsyncCount } = generateDirsyncTree(sessWs, SCALE_DIRSYNC_FILES);
  assert.equal(dirsyncCount, SCALE_DIRSYNC_FILES);

  const seededStore = Store.open(join(dataDir, "stillfail.db"));
  seededStore.insertSession({
    key: "chat:scale-probe-01",
    connect: "chat",
    scope: "thread",
    title: "Scale Probe Session",
    createdBy: "lin@example.com",
    runtime: "claude",
    profile: "synthetic-prof",
    workspace: sessWs,
    cwd: sessWs,
    runtimeSessionId,
    token: syntheticToken,
    createdAt: 1_700_000_000_000,
    lastActiveAt: 1_700_000_000_000,
    ws,
  });
  const thread = seededStore.openThread("chat", "CHAT", "1700000000.000001", "Scale Probe", "lin@example.com");
  seededStore.joinThread(thread.id, "chat:scale-probe-01", "chat");
  const uploads = join(sessWs, "uploads");
  const attachment = join(uploads, "scale-attachment.bin");
  mkdirSync(uploads, { recursive: true });
  writeFileSync(attachment, Buffer.alloc(S3_STOP_FILE_BYTES, 0x73));
  seededStore.insertMessage({
    thread: thread.id,
    ts: "1700000000.000002",
    authorKind: "person",
    author: "lin@example.com",
    text: "Scale attachment",
    attachments: [{ name: "scale-attachment.bin", path: attachment, size: S3_STOP_FILE_BYTES }],
  });
  seededStore.close();

  // Seed 20,000 transcriptManifest chunks (files under replica/chunks/), the session's 200 real transcripts and
  // export.db BEFORE boot.
  const tFix = performance.now();
  const replicaFixture = generateScaleReplicaFixture(dataDir, ws, stationId, stationName, SCALE_CHUNKS, {
    cwd: sessWs,
    runtimeSessionId,
  });
  process.stderr.write(
    `[scale-gate] ${engine}: ${SCALE_CHUNKS} chunks + ${replicaFixture.transcripts.length} transcripts + 5k tree seeded in ${(performance.now() - tFix).toFixed(0)}ms\n`,
  );

  let station = await startStation(engine, appDir, launcherBin, dataDir, syntheticToken);
  try {
    const authHeaders = (port: number) => mcpHeaders(port, syntheticToken);
    const stationPid = readRunningStationPid(dataDir) ?? station.lc.pid ?? 0;
    const rssBaseline = rssMiBOf(stationPid);

    // A real chat write via /mcp `chat_create` so both engines schedule `replica-export` -> 20k manifest -> S3.
    const createRes = await httpMcpProbe(
      station.mcpPort,
      authHeaders(station.mcpPort),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9999,
        method: "tools/call",
        params: {
          name: "chat_create",
          arguments: { key: `scale-trig-${engine}`, for: "person", title: "Scale Trigger", text: "trigger 20k replica export" },
        },
      }),
      3_000,
      true,
    );
    assert.equal(createRes.ok, true, `${engine}: chat_create trigger must return HTTP 200 + JSON-RPC result, got ${createRes.status} ${createRes.body}`);

    // Spawn the 5,000-file host disk-I/O tree walk in a separate child process (strictly isolated
    // from this test process's 100ms probe event loop; station-side `#remote` 5k dirsync scale
    // gating lands with W2-B2) while probing `/mcp` (`tools/list` & `chat_state`) and `/healthz`
    // heartbeat every 100ms.
    const dirsyncWorker = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { listLocal } from ${JSON.stringify(pathToFileURL(join(root, "station/test/dirsync-reference.ts")).href)}; const r = await listLocal(process.argv[1]); if (r.files.length !== Number(process.argv[2])) process.exit(2);`,
        join(sessWs, "dirsync-tree"),
        String(SCALE_DIRSYNC_FILES),
      ],
      { stdio: "ignore", detached: true },
    );
    trackedChildren.push({ child: dirsyncWorker });
    const dirsyncDone = new Promise<number>((resolve) => {
      dirsyncWorker.once("exit", (code) => resolve(code ?? 1));
    });

    const mcpLatencies: number[] = [];
    const hbLatencies: number[] = [];
    let mcpOk = 0;
    let mcpErrors = 0;
    let mcpTimeouts = 0;
    let rssPeak = rssBaseline;
    let probesTotal = 0;

    const startedAt = Date.now();
    const minEndAt = startedAt + PROBE_WINDOW_MS;
    const maxEndAt = startedAt + Math.max(PROBE_WINDOW_MS, S3_WAIT_MAX_MS);
    let seq = 0;
    try {
      // The window runs at least PROBE_WINDOW_MS, longer (to S3_WAIT_MAX_MS) until a transcript chunk is PUT.
      while (Date.now() < minEndAt || (s3.stats.putFiles === 0 && Date.now() < maxEndAt)) {
        const tickStart = performance.now();
        seq++;
        const payload =
          seq % 2 === 1
            ? JSON.stringify({ jsonrpc: "2.0", id: seq, method: "tools/list", params: {} })
            : JSON.stringify({
                jsonrpc: "2.0",
                id: seq,
                method: "tools/call",
                params: { name: "chat_state", arguments: { kind: "all_done", done: "scale probe" } },
              });
        const mcpPromise = httpMcpProbe(station.mcpPort, authHeaders(station.mcpPort), payload, MCP_TIMEOUT_MS, true);
        const hbPromise =
          station.adminPort !== null
            ? httpGetWithTimeout(station.adminPort, "/healthz", MCP_TIMEOUT_MS)
            : Promise.resolve({ ok: true, status: 200, latencyMs: 0, timedOut: false });

        const [mcpRes, hbRes] = await Promise.all([mcpPromise, hbPromise]);
        probesTotal++;
        if (mcpRes.timedOut) {
          mcpTimeouts++;
        } else if (mcpRes.ok) {
          mcpOk++;
        } else {
          mcpErrors++;
        }
        mcpLatencies.push(mcpRes.latencyMs);
        if (station.adminPort !== null) hbLatencies.push(hbRes.latencyMs);

        const curPid = readRunningStationPid(dataDir) ?? stationPid;
        const curRss = rssMiBOf(curPid);
        if (curRss !== null && (rssPeak === null || curRss > rssPeak)) rssPeak = curRss;

        const elapsed = performance.now() - tickStart;
        if (elapsed < PROBE_INTERVAL_MS) {
          await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS - elapsed));
        }
      }
    } finally {
      await stopChild(dirsyncWorker);
    }
    const dirsyncCode = await dirsyncDone;
    assert.equal(dirsyncCode, 0, `${engine}: isolated 5k dirsync worker must exit 0`);
    const first = { ...s3.stats };
    process.stderr.write(
      `[scale-gate] ${engine}: done (${probesTotal} probes, ok=${mcpOk}, err=${mcpErrors}, timeouts=${mcpTimeouts}, s3=${JSON.stringify(first)})\n`,
    );

    if (engine === "pion" && first.putHead > 0) {
      const view = await until("S3 target progress in backup settings", async () => {
        const rsp = await fetch(`http://127.0.0.1:${station.mcpPort}/admin-api/copies/settings`, {
          signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
        });
        if (!rsp.ok) return false;
        const raw = await rsp.text();
        const target = JSON.parse(raw).s3.find((item: { id: string }) => item.id === "local-s3");
        return target?.to > 0 ? { raw, target } : false;
      }, MCP_TIMEOUT_MS);
      assert.ok(view.target.at > 0);
      assert.equal(view.target.error, null);
      assert.equal(view.target.reason, null);
      assert.ok(!view.raw.includes(encKey) && !view.raw.includes("synthetic-sk"), "backup view omits credentials");
    }

    // Restart on the same data directory and bucket: the station lists what the bucket holds and sends only
    // what it lacks, so no `files/` or `log/` key held is PUT again.
    await stopChild(station.lc, dataDir);
    s3.reset();
    station = await startStation(engine, appDir, launcherBin, dataDir, syntheticToken);
    // Wait for the listing, then (while chunks are still to send) for the first `files/` PUT after it, then count
    // PUTs a little longer. A wait that runs out is not thrown here: the assertions on the counts say what is missing.
    const restartUntil = Date.now() + RESTART_WAIT_MAX_MS;
    const resumeExpected = first.putFiles < SCALE_CHUNKS + 1;
    const waitRestart = async (done: () => boolean) => {
      while (!done() && Date.now() < restartUntil) await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS));
    };
    await waitRestart(() => s3.stats.lists > 0);
    if (resumeExpected) await waitRestart(() => s3.stats.putFiles > 0);
    await new Promise((r) => setTimeout(r, RESTART_OBSERVE_MS));
    const restart = { ...s3.stats };
    process.stderr.write(`[scale-gate] ${engine}: after restart s3=${JSON.stringify(restart)}\n`);
    if (engine === "pion") {
      // A config change wakes the backup worker without a store write. The bucket
      // receives the large attachment and withholds the PUT response until shutdown.
      const stalled = s3.holdLargePut("scale-reconfigured/");
      baseConfig.backup.s3[0]!.prefix = stalled.prefix;
      writeFileSync(join(dataDir, "config.json"), JSON.stringify(baseConfig) + "\n");
      await until("S3 receives the large PUT under the updated prefix", () => stalled.bytes >= S3_STOP_FILE_BYTES, 5_000);
      const stoppingAt = performance.now();
      // Let the launcher send its normal stop command. Killing its process group
      // also signals the exporter before the station can close it.
      assert.ok(station.lc.kill("SIGTERM"));
      const closedAt = await until("S3 closes its stalled PUT on stop", () => stalled.closedAt, 1_000);
      const cancelledMs = closedAt - stoppingAt;
      assert.ok(cancelledMs < 100, `stalled S3 PUT took ${cancelledMs.toFixed(1)}ms to cancel`);
      await until("launcher finishes exporter and mesh teardown", () => station.lc.exitCode !== null || station.lc.signalCode !== null, 6_000);
      assert.equal(station.lc.exitCode, 0, station.stderr());
      process.stderr.write(`[scale-gate] pion: S3 PUT of ${stalled.bytes} bytes cancelled after ${cancelledMs.toFixed(1)}ms, launcher exited after ${(performance.now() - stoppingAt).toFixed(0)}ms\n`);
      await stopChild(station.lc, dataDir);
    } else {
      await stopChild(station.lc, dataDir);
    }
    const kept = keptTranscripts(dataDir, ws, replicaFixture.transcripts);

    mcpLatencies.sort((a, b) => a - b);
    hbLatencies.sort((a, b) => a - b);

    const mcpP50 = Number(percentile(mcpLatencies, 50).toFixed(2));
    const mcpP95 = Number(percentile(mcpLatencies, 95).toFixed(2));
    const mcpP99 = Number(percentile(mcpLatencies, 99).toFixed(2));
    const maxTick = Number(Math.max(mcpLatencies.at(-1) ?? 0, hbLatencies.at(-1) ?? 0).toFixed(2));
    const hbMax = Number((hbLatencies.at(-1) ?? 0).toFixed(2));
    const rssDelta =
      rssBaseline !== null && rssPeak !== null ? Number(Math.max(0, rssPeak - rssBaseline).toFixed(2)) : null;
    const budgetPass =
      mcpTimeouts === 0 &&
      mcpErrors === 0 &&
      mcpP99 < BUDGET_MCP_P99_MS &&
      maxTick < BUDGET_MAX_TICK_MS &&
      first.putFiles > 0 &&
      first.putLog > 0 &&
      first.putHead > 0 &&
      first.refused + restart.refused === 0 &&
      kept.files === replicaFixture.transcripts.length &&
      kept.chunks === SCALE_CHUNKS &&
      restart.lists > 0 &&
      (engine !== "pion" ||
        (restart.dupPutFiles === 0 && restart.dupPutLog === 0 && (!resumeExpected || restart.putFiles > 0)));

    return {
      engine,
      chunks: SCALE_CHUNKS,
      host_io_tree_files: SCALE_DIRSYNC_FILES,
      probes_total: probesTotal,
      mcp_ok: mcpOk,
      mcp_errors: mcpErrors,
      mcp_timeouts: mcpTimeouts,
      mcp_p50_ms: mcpP50,
      mcp_p95_ms: mcpP95,
      mcp_p99_ms: mcpP99,
      max_tick_ms: maxTick,
      heartbeat_max_ms: hbMax,
      rss_baseline_mib: rssBaseline !== null ? Number(rssBaseline.toFixed(2)) : null,
      rss_peak_mib: rssPeak !== null ? Number(rssPeak.toFixed(2)) : null,
      rss_delta_mib: rssDelta,
      s3_puts_observed: first.puts,
      s3_put_files_observed: first.putFiles,
      s3_put_log_observed: first.putLog,
      s3_put_head_observed: first.putHead,
      s3_lists_observed: first.lists,
      s3_gets_observed: first.gets,
      s3_refused: first.refused + restart.refused,
      transcript_files_kept: kept.files,
      transcript_chunks_kept: kept.chunks,
      restart_s3_lists: restart.lists,
      restart_s3_put_files: restart.putFiles,
      restart_dup_put_files: restart.dupPutFiles,
      restart_dup_put_log: restart.dupPutLog,
      budget_pass: budgetPass,
    };
  } finally {
    await stopChild(station.lc, dataDir);
    s3.server.closeAllConnections?.();
    s3.server.close();
  }
}

/// What both engines must show of the 20k replica upload, enforced or not.
function assertReplicaUpload(m: ScaleMetrics): void {
  const expectedFiles = Math.ceil(SCALE_CHUNKS / CHUNKS_PER_TRANSCRIPT);
  assert.ok(m.s3_put_files_observed > 0, `${m.engine}: expected s3_put_files_observed > 0, got ${m.s3_put_files_observed}`);
  // The seeded head names no batch: a `log/` PUT comes only from a real `replica-export` pass.
  assert.ok(m.s3_put_log_observed > 0, `${m.engine}: expected s3_put_log_observed > 0, got ${m.s3_put_log_observed}`);
  assert.ok(m.s3_put_head_observed > 0, `${m.engine}: expected s3_put_head_observed > 0, got ${m.s3_put_head_observed}`);
  assert.equal(m.s3_refused, 0, `${m.engine}: ${m.s3_refused} S3 requests lacked SigV4 headers`);
  assert.equal(m.transcript_files_kept, expectedFiles, `${m.engine}: every seeded transcript kept unchanged in export.db`);
  assert.equal(m.transcript_chunks_kept, SCALE_CHUNKS, `${m.engine}: all ${SCALE_CHUNKS} chunks kept in export.db`);
  assert.ok(m.restart_s3_lists > 0, `${m.engine}: a restarted station lists the bucket`);
}

/// A restarted Pion station takes every listed `files/` and `log/` key as held (`s3_known.pion`) and sends none
/// again. Node's `S3Place.held` takes a listed file as held only when a verified head names it, so chunks sent
/// before the first whole head (behind a `partial` one) go again after a restart: reported, not held to this.
function assertRestartSendsNothingHeld(m: ScaleMetrics): void {
  if (m.s3_put_files_observed < SCALE_CHUNKS + 1) {
    assert.ok(m.restart_s3_put_files > 0, `${m.engine}: a restarted station goes on sending what the bucket lacks`);
  }
  assert.equal(m.restart_dup_put_files, 0, `${m.engine}: restart re-PUT ${m.restart_dup_put_files} files/ keys the bucket held`);
  assert.equal(m.restart_dup_put_log, 0, `${m.engine}: restart re-PUT ${m.restart_dup_put_log} log/ keys the bucket held`);
}

test(
  "G4 scale latency budget: 20k transcriptManifest chunks + 5k host-I/O tree (Node baseline vs Pion)",
  { skip: process.platform === "win32" ? "Unix-only scale harness" : false, timeout: 180_000 },
  async () => {
    const pionBin = resolvePionBinary();
    const launcherBin = resolveNativeTool("STILLFAIL_LAUNCHER", "launcher", "stillfail-station");
    const pionReaderBin = resolveNativeTool("STILLFAIL_PION_READER", "pion-reader", "stillfail-pion");
    const runnerBin = resolveNativeTool("STILLFAIL_RUNNER", "runner", "stillfail-runner");

    const workDir = freshDir("work");
    const appDir = join(workDir, "app");
    installReleaseDir(appDir, pionBin, pionReaderBin, runnerBin);

    const only = process.env.STILLFAIL_SCALE_ENGINE;
    const nodeMetrics = only === "pion" ? null : await runEngineScaleBaseline("node", appDir, launcherBin);
    const pionMetrics = only === "node" ? null : await runEngineScaleBaseline("pion", appDir, launcherBin);

    console.log("SCALE_GATE_BASELINE=" + JSON.stringify({ node: nodeMetrics, pion: pionMetrics }, null, 2));

    // Node baseline must stay responsive with 0 timeouts, 0 errors, and real S3 transcript chunk uploads observed.
    if (nodeMetrics) {
      assert.ok(nodeMetrics.probes_total >= 10, `expected >= 10 node probes, got ${nodeMetrics.probes_total}`);
      assert.equal(nodeMetrics.mcp_timeouts, 0, `node mcp_timeouts=${nodeMetrics.mcp_timeouts}`);
      assert.equal(nodeMetrics.mcp_errors, 0, `node mcp_errors=${nodeMetrics.mcp_errors}`);
      assertReplicaUpload(nodeMetrics);
      assert.ok(
        nodeMetrics.max_tick_ms < BUDGET_MAX_TICK_MS,
        `node max_tick_ms=${nodeMetrics.max_tick_ms} exceeded ${BUDGET_MAX_TICK_MS}ms`,
      );
    }

    // Pion measurements are always collected; the replica upload is always checked; the latency budget is
    // hard-enforced when STILLFAIL_SCALE_ENFORCE=1.
    if (pionMetrics) {
      assert.ok(pionMetrics.probes_total >= 1, `expected >= 1 pion probe, got ${pionMetrics.probes_total}`);
      assertReplicaUpload(pionMetrics);
      assertRestartSendsNothingHeld(pionMetrics);
      if (ENFORCE_PION_BUDGET) {
        assert.equal(pionMetrics.mcp_timeouts, 0, `pion mcp_timeouts=${pionMetrics.mcp_timeouts}`);
        assert.equal(pionMetrics.mcp_errors, 0, `pion mcp_errors=${pionMetrics.mcp_errors}`);
        assert.ok(
          pionMetrics.mcp_p99_ms < BUDGET_MCP_P99_MS,
          `pion mcp_p99_ms=${pionMetrics.mcp_p99_ms} exceeded ${BUDGET_MCP_P99_MS}ms`,
        );
        assert.ok(
          pionMetrics.max_tick_ms < BUDGET_MAX_TICK_MS,
          `pion max_tick_ms=${pionMetrics.max_tick_ms} exceeded ${BUDGET_MAX_TICK_MS}ms`,
        );
      }
    }
  },
);
