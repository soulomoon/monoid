// The cloud archive across the two stations (src/replica/cloud-archive.ts, pion/station-host/host_upkeep
// `cloud_archive.pion`): either may seal a conversation and let it go, and the other reads it back byte for byte. The
// Pion station sealed and let go `fixtures/cloud-archive-pion.json` (its `cloud_archive_interop_test.pion` makes it,
// with the store's rows as that station left them); this station sealed `fixtures/cloud-archive-node.json`
// (`CloudArchive.upkeep`, sealed then let go past 15 days, its transcript a 5 MiB copy in two pieces), whose objects
// the Pion test reads back.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { type ArchiveClient, CloudArchive } from "../src/replica/cloud-archive.ts";
import { Store } from "../src/store/store.ts";
import { Bucket } from "./cloud-archive-fakes.ts";

/// The digest of the objects in `fixtures/cloud-archive-node.json` (`CLOUD_NODE_GOLDEN` in the Pion test).
const NODE_GOLDEN = "e37b1676ea55df1b080def0d137f912856024043062362d71742569656a5fda4";

type Fixture = {
  digest: string;
  key: string;
  prefix?: string;
  receipt?: Record<string, unknown>;
  tables?: Record<string, Record<string, unknown>[]>;
  transcript: { path: string; sha256: string; size: number };
  upload: string;
  objects: Record<string, string>;
};

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as Fixture;

/// The sorted keys of a bucket with each object's SHA-256, hashed (the Pion test's `ci_digest`).
const digestOf = (objects: Map<string, Buffer>) => createHash("sha256")
  .update([...objects.keys()].sort().map((k) => `${k}\n${createHash("sha256").update(objects.get(k)!).digest("hex")}\n`).join(""))
  .digest("hex");

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function station(f: Fixture) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-interop-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const workspace = join(dir, "sessions", "thread", "s1", "workspace");
  mkdirSync(workspace, { recursive: true });
  const bucket = new Bucket();
  for (const [k, v] of Object.entries(f.objects)) bucket.objects.set(k, Buffer.from(v, "base64"));
  const cloud = new CloudArchive({
    store,
    config: () => ({ dataDir: dir, profiles: [] }),
    backup: () => readBackupConfig({ backup: { s3: [{ id: "r2", name: "R2", endpoint: "http://127.0.0.1:9000", bucket: "kept", prefix: f.prefix ?? "p", accessKeyId: "ak", secretAccessKey: "sk", encryptionKey: f.key, includeTranscripts: true }] } }),
    home: () => "ws",
    // (another station reads it: what binds its objects is the receipt's origin, the station that sealed it)
    origin: () => "station-reader",
    now: () => 2_000_000_000,
    client: () => bucket.client() as ArchiveClient,
  });
  return { dir, store, cloud, bucket, workspace };
}

/// Rows as a station left them, each in its own table (the session's working directory is this station's).
function insert(store: Store, table: string, rows: Record<string, unknown>[], workspace: string) {
  for (const row of rows) {
    const r = table === "sessions" ? { ...row, workspace } : row;
    const cols = Object.keys(r);
    store.db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c] as string | number | null));
  }
}

test("an archive the Pion station sealed and let go is read back by this station byte for byte", async () => {
  const f = fixture("cloud-archive-pion.json");
  const { dir, store, cloud, bucket, workspace } = station(f);
  try {
    assert.equal(digestOf(bucket.objects), f.digest);
    for (const [table, rows] of Object.entries(f.tables!)) insert(store, table, rows, workspace);
    assert.equal(cloud.evicted("s1"), true);
    await cloud.bringBack("s1");
    const back = readFileSync(join(dir, f.transcript.path));
    assert.equal(back.length, f.transcript.size);
    assert.equal(sha(back), f.transcript.sha256, "its transcript, byte for byte");
    assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), f.upload);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = 1").get()!.c, 2, "every entry back");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM turns WHERE session_key = 's1'").get()!.c, 2, "both turns back");
    assert.equal(cloud.evicted("s1"), false, "wholly back");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an archive this station sealed, which the Pion station reads back, is still this station's to read", async () => {
  const f = fixture("cloud-archive-node.json");
  const { dir, store, cloud, bucket, workspace } = station(f);
  try {
    assert.equal(digestOf(bucket.objects), NODE_GOLDEN, "the objects cloud_archive_interop_test.pion reads back");
    insert(store, "sessions", [{ key: "s1", connect: "stillfail", scope: "thread", runtime: "claude", profile: "p1", token: "tok-s1", created_at: 1, last_active_at: 1, archived_at: 1000000, cloud_evicted_at: 1383400000 }], workspace);
    insert(store, "threads", [{ id: 1, surface: "stillfail", channel: "CHAT", thread_ts: "t1", created_at: 1, cloud_evicted_at: 1383400000 }], workspace);
    insert(store, "thread_sessions", [{ thread: 1, session: "s1", connect: "stillfail", joined_at: 1 }], workspace);
    insert(store, "entries", [{ thread: 1, n: 3, kind: "message", ts: "s1-m3", author_kind: "person", author: "lin@example.com", text: "said 3", at: 3 }], workspace);
    insert(store, "letters", [{ thread: 1, n: 1, ts: "s1-l1", author_kind: "agent", author: "s1", text: "a letter", at: 1, letter: "l1" }], workspace);
    insert(store, "turns", [{ id: "s1-t2", session_key: "s1", kind: "prompt", started_at: 3, ended_at: 4, outcome: "completed" }], workspace);
    insert(store, "cloud_archives", [f.receipt!], workspace);
    await cloud.bringBack("s1");
    const back = readFileSync(join(dir, f.transcript.path));
    assert.equal(back.length, f.transcript.size);
    assert.equal(sha(back), f.transcript.sha256, "its two pieces, byte for byte");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = 1").get()!.c, 3);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

