// Deterministic unit tests for P0 privacy stop-bleeding & live-copies/cloud-archive fixes:
// 1. deleteSession cascades cloud_channel_sessions / cloud_channel_inbound & enqueues cloud_delete_queue
// 2. External Git repo upload routing (<data>/session-uploads/<hash24>/) & 4-gate legacy cleanup + cache cleanup
// 3. Cloud Archive remote delete after cloudEvict with shared-CAS protection and fail-closed RootSet
// 4. Cold-stored .jsonl.zst transcripts are not double-compressed in CloudArchive and restore byte-for-byte
// 5. Live Copies S3Place retires old head/<oldGen>.enc once current gen is synced and reclaims old attachments
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { idOf as thumbIdOf } from "../src/drive/thumbs.ts";
import { hash as remoteHash } from "../src/jobs/remote.ts";
import { ArchiveRead } from "../src/replica/archive-read.ts";
import { readBackupConfig, type NormalizedS3Target } from "../src/replica/backup-config.ts";
import { casKey } from "../src/replica/cas.ts";
import { deleteRoutes } from "../src/replica/catalog-access.ts";
import { CloudArchive, DAY_MS } from "../src/replica/cloud-archive.ts";
import { parseEncryptionKey, sfb1Seal } from "../src/replica/crypto.ts";
import { type Head } from "../src/replica/format.ts";
import { readStreamBounded } from "../src/replica/manifest.ts";
import { level } from "../src/replica/places.ts";
import { S3Place } from "../src/replica/s3.ts";
import { packed } from "../src/sessions/archive.ts";
import { ColdRooms } from "../src/sessions/cold.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { archive, deleteSession, expireArchived, transcriptCopy } from "../src/sessions/lifecycle.ts";
import { sessionUploadsDir, sessionUploadTag } from "../src/sessions/uploads-dir.ts";
import { Store } from "../src/store/store.ts";
import { archiveCatalog, archivedObject, published } from "./cloud-archive-catalog.ts";
import { Bucket, KEY, ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, message, settle } from "./hub-fakes.ts";
import { encodeBatch } from "./reference/replica-format.ts";
import { build as buildReferenceRestore } from "./reference/replica-restore.ts";

function makeRig(opts: Partial<Pick<ConstructorParameters<typeof CloudArchive>[0], "backup" | "client">> = {}) {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucket = new Bucket();
  const backup = opts.backup ?? (() => readBackupConfig(targetConfig()));
  r.store.cloudDeleteRoutes = () => deleteRoutes(backup(), ORIGIN, [], "ws");
  let now = 0;
  const cloud = new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup,
    home: () => "ws",
    origin: () => ORIGIN,
    now: () => now,
    restoring: (k) => r.hub.restoring(k),
    transcriptCopy: (k) => transcriptCopy(r.hub, k),
    client: opts.client ?? ((target) => bucket.client(target)),
  });
  r.hub.cloudArchive = cloud;
  return { r, bucket, cloud, at: (ms: number) => (now = ms) };
}

async function makeArchived(r: Rig, ts: string, opts: { sharedPayload?: string; uniquePayload?: string; zstTranscript?: boolean } = {}) {
  const m = message({ threadTs: ts, ts });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: `reply-${ts}` });
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  const transcript = join(r.config.profiles[0]!.home, "projects", "x", `${r.session(key).runtimeSessionId}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  const rawJsonl = `{"type":"user","message":{"content":"hist-${ts}"}}\n`.repeat(50);
  if (opts.zstTranscript) {
    writeFileSync(packed(transcript), zstdCompressSync(Buffer.from(rawJsonl, "utf8")));
  } else {
    writeFileSync(transcript, rawJsonl);
  }
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  if (opts.sharedPayload !== undefined) writeFileSync(join(workspace, "uploads", "shared.bin"), opts.sharedPayload);
  if (opts.uniquePayload !== undefined) writeFileSync(join(workspace, "uploads", "unique.bin"), opts.uniquePayload);
  await archive(r.hub, key, true);
  const actor = r.hub.actor(r.session(key));
  await actor.evict();
  await actor.cleanArchive();
  await settle();
  await expireArchived(r.hub, r.session(key).archivedAt! + 7 * DAY_MS);
  const thread = r.store.sessionThreads(key)[0]!.thread.id;
  return { key, transcript, workspace, thread, archivedAt: r.session(key).archivedAt! };
}

test("cloudEvict then deleteSession erases remote manifest/chat/exclusive CAS while protecting shared CAS and failing closed", async () => {
  const { r, bucket, cloud, at } = makeRig();
  cloud.kick = () => {};
  try {
    const s1 = await makeArchived(r, "1700000001.000100", { sharedPayload: "SHARED-BYTES", uniquePayload: "UNIQUE-S1" });
    const s2 = await makeArchived(r, "1700000002.000100", { sharedPayload: "SHARED-BYTES", uniquePayload: "UNIQUE-S2" });
    const tSeal = Math.max(s1.archivedAt, s2.archivedAt) + 14 * DAY_MS;

    at(tSeal);
    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 2, evicted: 0 });
    at(tSeal + DAY_MS);
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 2 });

    const r1 = r.store.cloudReceipts(s1.key)[0]!;
    const r2 = r.store.cloudReceipts(s2.key)[0]!;
    assert.ok(r1.evictedAt !== null && r2.evictedAt !== null);

    const { catalog, manifest: m1 } = await published(bucket, r1);
    const { manifest: m2 } = await published(bucket, r2);
    const sharedBlobKey = m1.attachments.find((a) => a.name === "shared.bin")!.key;
    const uniqueS1BlobKey = m1.attachments.find((a) => a.name === "unique.bin")!.key;
    const uniqueS2BlobKey = m2.attachments.find((a) => a.name === "unique.bin")!.key;
    const s1ChunkKey = m1.transcripts[0]!.chunks[0]!.key;
    assert.equal(sharedBlobKey, m2.attachments.find((a) => a.name === "shared.bin")!.key);
    const removed = [m1.chatBlob.key, uniqueS1BlobKey, s1ChunkKey];
    const oldObjects = await Promise.all(removed.map((ref) => archivedObject(catalog, ref)));
    const sharedObject = await archivedObject(catalog, sharedBlobKey);
    const state = await catalog.fence.read(null, async () => {});
    assert.ok(state?.root);
    const rootKey = `${catalog.base}/idx/${state.root}.enc`;
    const savedRoot = bucket.objects.get(rootKey)!;
    assert.ok(savedRoot);
    bucket.objects.set(rootKey, Buffer.from("corrupted-ciphertext"));

    // Delete S1 while S2 is still alive and evicted.
    await deleteSession(r.hub, s1.key);
    assert.equal(r.store.cloudReceipts(s1.key).length, 0);
    assert.equal(await cloud.drainDeleteQueue(), 0);
    assert.equal(r.store.cloudDeletePending(["r2"]), 1, "delete outbox blocks S3 target removal before drain");
    assert.ok(oldObjects.every((key) => bucket.objects.has(key)), "an unreadable root blocks physical deletion");
    assert.ok(bucket.objects.has(sharedObject), "an unreadable root keeps shared data");

    bucket.objects.set(rootKey, savedRoot);
    assert.equal(await cloud.drainDeleteQueue(), 1);
    assert.equal(r.store.cloudDeletePending(["r2"]), 0);
    const after = await archiveCatalog(bucket, r1);
    assert.equal(await after.get(r1.manifestKey), null, "the deleted manifest is no longer published");
    for (const ref of removed) assert.equal(await after.get(ref), null, "the deleted content is no longer reachable");
    await cloud.compact(tSeal + DAY_MS, true, "ws");
    assert.ok(oldObjects.every((key) => !bucket.objects.has(key)), "physical objects are reclaimed after compaction");
    const kept = await archiveCatalog(bucket, r2);
    const remaining = await Promise.all([sharedBlobKey, uniqueS2BlobKey].map((ref) => archivedObject(kept, ref)));
    assert.ok(remaining.every((key) => bucket.objects.has(key)), "shared and surviving data still exists");
    await cloud.bringBack(s2.key);
    assert.equal(readFileSync(join(s2.workspace, "uploads", "shared.bin"), "utf8"), "SHARED-BYTES");
    assert.equal(readFileSync(join(s2.workspace, "uploads", "unique.bin"), "utf8"), "UNIQUE-S2");

    await deleteSession(r.hub, s2.key);
    await cloud.drainDeleteQueue();
    assert.equal(r.store.cloudDeletePending(["r2"]), 0);
    await cloud.compact(tSeal + DAY_MS, true, "ws");
    assert.deepEqual(await (await archiveCatalog(bucket, r2)).entries("a:"), []);
    assert.ok([...bucket.objects.keys()].every((key) => !key.includes("/objects/")), "no archive data objects remain");
  } finally {
    await r.close();
  }
});

test("deleteSession clears both poster keys for agent and member uploads through a data directory alias", async () => {
  const { r } = makeRig();
  const root = mkdtempSync(join(tmpdir(), "data-alias-"));
  try {
    const data = join(root, "named");
    symlinkSync(r.dir, data, "dir");
    r.config = { ...r.config, dataDir: data };
    const ts = "1700000012.000100";
    await r.accept(message({ threadTs: ts, ts }));
    await settle();
    const key = sessionKey("cl", "C1", ts);
    const workspace = join(data, "sessions", "cl", "named", "workspace");
    r.store.db.prepare("UPDATE sessions SET workspace=? WHERE key=?").run(workspace, key);
    const named = join(workspace, "uploads");
    mkdirSync(named, { recursive: true });
    const actual = realpathSync(named);
    assert.notEqual(actual, named);
    const files = [
      { name: "member.mp4", path: join(named, "member.mp4"), size: 5 },
      { name: "agent.mp4", path: join(actual, "agent.mp4"), size: 5 },
    ];
    for (const file of files) writeFileSync(file.path, "video");
    const other = join(data, "sessions", "cl", "other", "workspace", "uploads");
    mkdirSync(other, { recursive: true });
    symlinkSync(other, join(named, "link"), "dir");
    const thread = r.store.sessionThreads(key)[0]!.thread.id;
    r.store.db.prepare("UPDATE entries SET attachments=? WHERE thread=?").run(
      JSON.stringify([...files, { name: "other.mp4", path: join(named, "link", "other.mp4"), size: 5 }]), thread,
    );
    const thumbs = join(data, "thumbs");
    mkdirSync(thumbs, { recursive: true });
    const posters = (path: string) => [16, 32].map((n) => join(thumbs, thumbIdOf(path).slice(0, n) + ".poster.jpg"));
    const removed = files.flatMap(({ name }) => [named, actual].flatMap((dir) => posters(join(dir, name))));
    const keep = [
      ...posters(join(realpathSync(other), "other.mp4")),
      ...posters(join(actual, "link", "other.mp4")),
      join(thumbs, thumbIdOf(join(actual, "member.mp4")) + ".jpg"),
      removed[0] + ".tmp",
    ];
    for (const path of [...removed, ...keep]) writeFileSync(path, "cache");
    await deleteSession(r.hub, key);
    assert.ok(!existsSync(named));
    assert.deepEqual(removed.filter(existsSync), []);
    for (const path of keep) assert.ok(existsSync(path), path);
  } finally {
    await r.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("deleteSession cascades lazy cloud_channel tables and guards external Git repo uploads with 4 gates", async () => {
  const { r } = makeRig();
  const externalRepo = mkdtempSync(join(tmpdir(), "monoid-ext-repo-"));
  const outsideFile = join(tmpdir(), `monoid-outside-${Date.now()}.txt`);
  writeFileSync(outsideFile, "do-not-delete");
  try {
    // Initialize external Git repo with tracked & untracked files under uploads/.
    execFileSync("git", ["init", "-q"], { cwd: externalRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: externalRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: externalRepo });
    const repoUploads = join(externalRepo, "uploads");
    mkdirSync(repoUploads, { recursive: true });
    const trackedFile = join(repoUploads, "2026-12-12T00-00-00-aaaaaa-tracked.png");
    const userNamedFile = join(repoUploads, "logo.png");
    const symlinkFile = join(repoUploads, "2026-12-12T00-00-00-bbbbbb-link.png");
    const sharedLegacyFile = join(repoUploads, "2026-12-12T00-00-00-cccccc-shared.png");
    const exclusiveLegacyFile = join(repoUploads, "2026-12-12T00-00-00-dddddd-exclusive.png");
    writeFileSync(trackedFile, "tracked");
    writeFileSync(userNamedFile, "user-logo");
    symlinkSync(outsideFile, symlinkFile);
    writeFileSync(sharedLegacyFile, "shared");
    writeFileSync(exclusiveLegacyFile, "exclusive");
    execFileSync("git", ["add", "uploads/2026-12-12T00-00-00-aaaaaa-tracked.png"], { cwd: externalRepo });
    execFileSync("git", ["commit", "-q", "-m", "track upload"], { cwd: externalRepo });

    // Create two sessions pointing to the external repo.
    const m1 = message({ threadTs: "1700000010.000100", ts: "1700000010.000100" });
    const m2 = message({ threadTs: "1700000011.000100", ts: "1700000011.000100" });
    await r.accept(m1);
    await r.accept(m2);
    await settle();
    const k1 = sessionKey("cl", "C1", m1.threadTs);
    const k2 = sessionKey("cl", "C1", m2.threadTs);
    r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key IN (?, ?)").run(externalRepo, k1, k2);

    // Verify new external-workspace uploads route into `<data>/session-uploads/<hash24>/`.
    const managedUp = sessionUploadsDir(r.config.dataDir, k1, externalRepo);
    assert.ok(managedUp.endsWith(join("session-uploads", sessionUploadTag(k1))));
    mkdirSync(managedUp, { recursive: true });
    const newUpload = join(managedUp, "2026-12-12T00-00-00-eeeeee-new.png");
    writeFileSync(newUpload, "new-upload");

    // Seed lazy cloud_channel tables for k1.
    r.store.db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_channel_sessions (chat_key TEXT PRIMARY KEY, outbound_mode TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_channel_inbound (id TEXT PRIMARY KEY, chat_key TEXT NOT NULL, thread_key TEXT NOT NULL, metadata_json TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    r.store.db.prepare("INSERT INTO cloud_channel_sessions (chat_key, outbound_mode, updated_at) VALUES (?, 'mcp_only', 1)").run(k1);
    r.store.db.prepare("INSERT INTO cloud_channel_inbound (id, chat_key, thread_key, metadata_json, at) VALUES ('in1', ?, 't1', '{}', 1)").run(k1);

    // Attach all 5 legacy paths to k1's exclusive thread, and sharedLegacyFile also to k2's thread.
    const t1 = r.store.sessionThreads(k1)[0]!.thread.id;
    const t2 = r.store.sessionThreads(k2)[0]!.thread.id;
    const attJson = JSON.stringify([
      { name: "tracked.png", path: trackedFile, size: 7 },
      { name: "logo.png", path: userNamedFile, size: 9 },
      { name: "link.png", path: symlinkFile, size: 13 },
      { name: "shared.png", path: sharedLegacyFile, size: 6 },
      { name: "exclusive.png", path: exclusiveLegacyFile, size: 9 },
    ]);
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run(attJson, t1);
    const setPaths = r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?");
    const surviving = [{ name: "shared.png", path: sharedLegacyFile, size: 6 }, { name: "old.png", path: "", size: 9 }];
    for (const invalid of ["{", JSON.stringify([null]), JSON.stringify([{ path: 4 }]), JSON.stringify([{ path: "a\0b" }])]) {
      setPaths.run(invalid, t2);
      assert.equal(r.store.attachmentPathsForSessions([k2]).truncated, true);
    }
    setPaths.run(JSON.stringify(surviving), t2);
    assert.deepEqual(r.store.attachmentPathsForSessions([k2]), { paths: [sharedLegacyFile], truncated: false });

    // Create derivative caches for exclusiveLegacyFile.
    const thumbsRoot = join(r.config.dataDir, "thumbs");
    const servedRoot = join(r.config.dataDir, "remote", "served");
    mkdirSync(thumbsRoot, { recursive: true });
    mkdirSync(servedRoot, { recursive: true });
    const thumbFile = join(thumbsRoot, `${thumbIdOf(exclusiveLegacyFile)}.jpg`);
    const servedFile = join(servedRoot, remoteHash([exclusiveLegacyFile]));
    const id = thumbIdOf(exclusiveLegacyFile);
    const posters = [id, id.slice(0, 16)].map((key) => join(thumbsRoot, key + ".poster.jpg"));
    const others = [posters[0] + ".bak", posters[1] + ".tmp", join(thumbsRoot, id.slice(0, 16) + ".jpg")];
    for (const path of [...posters, ...others]) writeFileSync(path, "poster");
    writeFileSync(thumbFile, "thumb");
    writeFileSync(servedFile, "served");

    await deleteSession(r.hub, k1);

    // Assert cloud_channel cascade.
    assert.equal(r.store.db.prepare("SELECT COUNT(*) AS n FROM cloud_channel_sessions WHERE chat_key = ?").get(k1)!.n, 0);
    assert.equal(r.store.db.prepare("SELECT COUNT(*) AS n FROM cloud_channel_inbound WHERE chat_key = ?").get(k1)!.n, 0);
    // Assert managed external uploads dir and exclusive legacy file + derivative caches removed.
    assert.ok(!existsSync(managedUp), "managed session-uploads dir removed");
    assert.ok(!existsSync(exclusiveLegacyFile), "exclusive untracked station-named legacy file removed");
    assert.ok(!existsSync(thumbFile), "thumbnail derivative cache removed");
    for (const path of posters) assert.ok(!existsSync(path), "Node and Pion posters removed");
    for (const path of others) assert.ok(existsSync(path), "unrelated files preserved");
    assert.ok(!existsSync(servedFile), "remote/served derivative cache removed");
    // Assert 4-gate protected files remain untouched.
    assert.ok(existsSync(trackedFile), "git-tracked file preserved");
    assert.ok(existsSync(userNamedFile), "non-station-named user file preserved");
    assert.ok(existsSync(symlinkFile) && existsSync(outsideFile), "symlink and target preserved");
    assert.ok(existsSync(sharedLegacyFile), "file still referenced by surviving session k2 preserved");
  } finally {
    await r.close();
    rmSync(externalRepo, { recursive: true, force: true });
    rmSync(outsideFile, { force: true });
  }
});

test("cold-stored .jsonl.zst transcript is not double-compressed in CloudArchive and restores byte-for-byte", async () => {
  const { r, bucket, cloud } = makeRig();
  try {
    const s = await makeArchived(r, "1700000020.000100", { zstTranscript: true });
    const zstPath = packed(s.transcript);
    const origBytes = readFileSync(zstPath);
    const tSeal = s.archivedAt + 14 * DAY_MS;

    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 1, evicted: 0 });
    const [receipt] = r.store.cloudReceipts(s.key);
    assert.ok(receipt !== undefined);
    const { catalog, manifest } = await published(bucket, receipt);
    const zstEntry = manifest.transcripts.find((t) => t.path.endsWith(".jsonl.zst"));
    assert.ok(zstEntry !== undefined, "packed .jsonl.zst transcript recorded in manifest");
    assert.equal(zstEntry.chunks.length, 1);
    const chunk = zstEntry.chunks[0]!;
    assert.equal(chunk.raw, true, "chunk marked raw: true (no double zstd.compress)");
    assert.equal(chunk.compSize, chunk.rawSize, "no re-compression overhead");
    const ref = await catalog.get(chunk.key);
    assert.match(ref ?? "", /^b:s:[0-9a-f]{64}$/);
    const opened = await catalog.readSmall(ref!);
    assert.deepEqual(opened, origBytes, "stored bytes match original .jsonl.zst without double zstd");

    // Evict and bring back: restored .jsonl.zst must match original bytes identically.
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 1 });
    assert.ok(!existsSync(zstPath));
    await cloud.bringBack(s.key);
    assert.deepEqual(readFileSync(zstPath), origBytes, "restored .jsonl.zst matches original byte-for-byte");
  } finally {
    await r.close();
  }
});

test("S3Place retires old head/<oldGen>.enc once current gen syncs and reclaims deleted attachments", async () => {
  const target = readBackupConfig(targetConfig()).s3[0]!;
  const now = () => 1700000000000;
  const bucket = new Bucket();
  const place = new S3Place(target, { now }, bucket.s3Client(target, now));
  const objects = bucket.objectsFor(target.bucket);

  const ws = "ws1";
  const origin = "a".repeat(64);
  const gen1 = "1700000000000-aaaaaaaa";
  const gen2 = "1700000010000-bbbbbbbb";
  const oldFileBytes = Buffer.from("deleted-session-attachment");
  const oldFileHash = createHash("sha256").update(oldFileBytes).digest("hex");
  const newFileBytes = Buffer.from("live-session-attachment");
  const newFileHash = createHash("sha256").update(newFileBytes).digest("hex");
  const encKey = parseEncryptionKey(KEY);
  const ot = place.originTag(origin);
  const base = `${target.prefix}/${place.wsTag(ws)}/${ot}`;
  const oldHead: Head = {
    v: 1, workspace: ws, name: "ws1", origin, gen: gen1, dataDir: "/tmp/d", made: 1, to: 1,
    batches: ["0000000001-0000000001-11111111.ndjson.zst"], runs: [{ run: "r1", from: 1 }],
    files: { [oldFileHash]: oldFileBytes.length }, chats: 1, messages: 1, bytes: 10,
  };
  objects.set(`${base}/head/${gen1}.enc`, sfb1Seal(encKey, { ws, origin: ot, logicalPath: `head/${gen1}` }, Buffer.from(JSON.stringify(oldHead))));
  objects.set(`${base}/log/${gen1}/0000000001-0000000001-11111111.ndjson.zst.enc`, Buffer.from("b1"));
  await place.putFile(ws, origin, oldFileHash, oldFileBytes);

  const newBatch = "0000000001-0000000001-22222222.ndjson.zst";
  const newHead: Head = {
    v: 1, workspace: ws, name: "ws1", origin, gen: gen2, dataDir: "/tmp/d", made: 2, to: 1,
    batches: [newBatch], runs: [{ run: "r2", from: 1 }],
    files: { [newFileHash]: newFileBytes.length }, chats: 1, messages: 1, bytes: 10,
  };
  const tmpFile = join(tmpdir(), `monoid-live-${Date.now()}.bin`);
  writeFileSync(tmpFile, newFileBytes);
  try {
    const res = await level(place, ws, {
      head: newHead,
      batch: async () => Buffer.from("b2"),
      sources: async () => new Map([[newFileHash, tmpFile]]),
    }, null, { retireOlderGens: true });
    assert.equal(res.behind, false);
    assert.ok(!objects.has(`${base}/head/${gen1}.enc`), "old gen1 head retired from S3");
    assert.ok(!objects.has(`${base}/log/${gen1}/0000000001-0000000001-11111111.ndjson.zst.enc`), "old gen1 batch retired from S3");
    assert.ok(!objects.has(`${base}/files/${place.fileTag(oldFileHash)}.enc`), "deleted attachment from gen1 reclaimed after k.others cleared");
    assert.ok(objects.has(`${base}/head/${gen2}.enc`), "current gen2 head present");
    const held = await place.held(ws, origin);
    assert.deepEqual(held.gens.map((item) => item.gen), [gen2]);
    const head = held.gens[0]?.head;
    assert.ok(head, "the current generation has a readable head");
    const storedHash = head.fileMeta?.[newFileHash]?.storedSha256;
    assert.ok(storedHash && objects.has(casKey(target.prefix, encKey, ws, origin, storedHash)), "new attachment is in shared CAS");
    const read = await place.read(ws, origin, null, newFileHash);
    assert.deepEqual(await readStreamBounded(read, newFileBytes.length), newFileBytes, "the new attachment reads byte for byte");
  } finally {
    rmSync(tmpFile, { force: true });
  }
});

test("reference replica-restore restores raw .jsonl.zst transcript chunks byte-for-byte without double decompression", () => {
  const tmp = mkdtempSync(join(tmpdir(), "monoid-ref-zst-"));
  try {
    const srcData = join(tmp, "src-data");
    const dstData = join(tmp, "dst-data");
    const copyDir = join(tmp, "copy");
    const filesDir = join(tmp, "files");
    mkdirSync(join(copyDir, "log"), { recursive: true });
    mkdirSync(filesDir, { recursive: true });
    mkdirSync(dstData, { recursive: true });

    const originalZst = zstdCompressSync(Buffer.from('{"type":"user","text":"raw-zst-identity"}\n'));
    const chunkHash = createHash("sha256").update(originalZst).digest("hex");
    writeFileSync(join(filesDir, chunkHash), originalZst);

    const trPath = join(srcData, "transcripts", "room1", "session.jsonl.zst");
    const batchName = "0000000001-0000000001-33333333.ndjson.zst";
    const batchBytes = encodeBatch(
      { v: 1, gen: "1-aaaaaaaa", from: 1, to: 1, made: 1 },
      [
        {
          tr: trPath,
          room: join(srcData, "transcripts", "room1"),
          size: originalZst.length,
          mtime: 1000,
          mode: 0o644,
          chunks: [chunkHash],
          raw: true,
        },
      ],
    );
    writeFileSync(join(copyDir, "log", batchName), batchBytes);

    const head: Head = {
      v: 1,
      workspace: "ws1",
      name: "ws1",
      origin: "st1",
      gen: "1-aaaaaaaa",
      dataDir: srcData,
      made: 1,
      to: 1,
      batches: [batchName],
      runs: [{ run: "r1", from: 1 }],
      files: { [chunkHash]: originalZst.length },
      chats: 0,
      messages: 0,
      bytes: batchBytes.length,
    };
    writeFileSync(join(copyDir, "head.json"), JSON.stringify(head));

    const dstDb = join(dstData, "stillfail.db");
    Store.open(dstDb, join(dstData, "archive")).close();

    const built = buildReferenceRestore(dstDb, copyDir, filesDir, dstData, 100);
    assert.equal(built.missing, 0);
    assert.equal(built.files, 1);

    const restoredPath = join(dstData, "transcripts", "room1", "session.jsonl.zst");
    assert.ok(existsSync(restoredPath), "restored .jsonl.zst exists");
    assert.deepEqual(readFileSync(restoredPath), originalZst, "restored .jsonl.zst matches original bytes identically");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("external workspace symlink alias protects shared legacy upload when sibling session is deleted", async () => {
  const { r } = makeRig();
  const extRoot = mkdtempSync(join(tmpdir(), "monoid-ext-alias-"));
  const realRepo = join(extRoot, "real-repo");
  const linkRepo = join(extRoot, "link-repo");
  try {
    mkdirSync(join(realRepo, "uploads"), { recursive: true });
    symlinkSync(realRepo, linkRepo);

    const sharedName = "2026-12-11T10-00-00-abcdef-shared.png";
    const sharedRealPath = join(realRepo, "uploads", sharedName);
    const sharedLinkPath = join(linkRepo, "uploads", sharedName);
    writeFileSync(sharedRealPath, Buffer.from("shared-via-symlink"));

    const mReal = message({ threadTs: "1700000020.000100", ts: "1700000020.000100" });
    const mLink = message({ threadTs: "1700000021.000100", ts: "1700000021.000100" });
    await r.accept(mReal);
    await r.accept(mLink);
    await settle();
    const keyReal = sessionKey("cl", "C1", mReal.threadTs);
    const keyLink = sessionKey("cl", "C1", mLink.threadTs);
    r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(realRepo, keyReal);
    r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(linkRepo, keyLink);

    const tReal = r.store.sessionThreads(keyReal)[0]!.thread.id;
    const tLink = r.store.sessionThreads(keyLink)[0]!.thread.id;
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run(JSON.stringify([{ name: "shared.png", path: sharedRealPath, size: 18 }]), tReal);
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run(JSON.stringify([{ name: "shared.png", path: sharedLinkPath, size: 18 }]), tLink);

    // Deleting session on real path must NOT remove the file still referenced via symlink alias workspace.
    await deleteSession(r.hub, keyReal);
    assert.ok(existsSync(sharedRealPath), "shared upload preserved while symlink-alias sibling session survives");

    // Once the symlink-alias sibling session is also deleted, the untracked station upload is removed.
    await deleteSession(r.hub, keyLink);
    assert.ok(!existsSync(sharedRealPath), "shared upload removed after last sibling session is deleted");
  } finally {
    r.close();
    rmSync(extRoot, { recursive: true, force: true });
  }
});

test("multi-target recovery: newly added target Y verifies cleanly without deadlocking GC on target X evicted chats", async () => {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucketX = new Bucket();
  const bucketY = new Bucket();
  let failListY = true;
  const baseCfg = targetConfig();
  const baseTarget = baseCfg.backup.s3[0]!;
  const targetXCfg = {
    backup: {
      ...baseCfg.backup,
      s3: [{ ...baseTarget, id: "r2x", bucket: "archive-x" }],
    },
  };
  const targetYCfg = {
    backup: {
      ...baseCfg.backup,
      s3: [
        { ...baseTarget, id: "r2x", bucket: "archive-x" },
        { ...baseTarget, id: "r2y", bucket: "archive-y" },
      ],
    },
  };
  let useBoth = false;
  let now = 0;
  const backup = () => readBackupConfig(useBoth ? targetYCfg : targetXCfg);
  r.store.cloudDeleteRoutes = () => deleteRoutes(backup(), ORIGIN, [], "ws");
  const clientFor = (t: NormalizedS3Target) => {
    const b = t.id === "r2y" ? bucketY : bucketX;
    const baseClient = b.client(t);
    if (t.id !== "r2y") return baseClient;
    return {
      ...baseClient,
      listPrefixPages: async (...args: Parameters<typeof baseClient.listPrefixPages>) => {
        if (failListY) throw new Error("transient listPrefix failure on target Y");
        return baseClient.listPrefixPages(...args);
      },
    };
  };
  const cloud = new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup,
    home: () => "ws",
    origin: () => ORIGIN,
    now: () => now,
    restoring: (k) => r.hub.restoring(k),
    transcriptCopy: (k) => transcriptCopy(r.hub, k),
    client: (t) => clientFor(t),
  });
  r.hub.cloudArchive = cloud;
  try {
    // s1 is sealed & evicted ONLY on target X.
    const s1 = await makeArchived(r, "1700000030.000100", { uniquePayload: "S1-ON-X" });
    const tSeal = s1.archivedAt + 14 * DAY_MS;
    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 1, evicted: 0 });
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 1 });

    // Now add target Y and seal s2 on both X and Y, then delete s2.
    useBoth = true;
    const s2 = await makeArchived(r, "1700000031.000100", { uniquePayload: "S2-ON-Y" });
    const tSeal2 = s2.archivedAt + 14 * DAY_MS;
    await cloud.upkeep(tSeal2);
    const r2y = r.store.cloudReceipts(s2.key).find((x) => x.targetId === "r2y");
    assert.ok(r2y !== undefined, "s2 sealed on target Y");
    const targetY = backup().s3.find((target) => target.id === "r2y")!;
    const { catalog, manifest } = await published(bucketY, r2y, targetY);
    const s2BlobY = await archivedObject(catalog, manifest.attachments[0]!.key);
    const remoteY = bucketY.objectsFor(targetY.bucket);

    await deleteSession(r.hub, s2.key);
    // While target Y listPrefix fails, target Y GC stays fail-closed (deferred).
    now = tSeal2 + 1000;
    await cloud.upkeep(now);
    assert.ok(remoteY.has(s2BlobY), "target Y blob preserved while target Y recovery fails");

    // Once target Y listPrefix succeeds, target Y scope is verified and GC completes without deadlocking on s1.
    failListY = false;
    now = tSeal2 + 2000;
    await cloud.upkeep(now);
    assert.ok(!remoteY.has(s2BlobY), "target Y blob reclaimed once target Y recovery verifies cleanly");
    assert.equal(r.store.cloudDeletePending(["r2y"]), 0);
    await cloud.bringBack(s1.key);
    assert.equal(readFileSync(join(s1.workspace, "uploads", "unique.bin"), "utf8"), "S1-ON-X");
  } finally {
    r.close();
  }
});

test("64 deferred deletions cannot starve an orphan on another backup target", async () => {
  const remote = new Bucket();
  const base = targetConfig().backup.s3[0]!;
  const backup = () => readBackupConfig({ backup: { s3: [
    { ...base, id: "r2x", bucket: "archive-x" }, { ...base, id: "r2y", bucket: "archive-y" },
  ] } });
  const { r, cloud, at } = makeRig({ backup, client: (target) => remote.client(target) });
  try {
    const s1 = await makeArchived(r, "1700000040.000100", { uniquePayload: "PROTECTED" });
    at(s1.archivedAt + 14 * DAY_MS);
    const receipt = await cloud.seal(s1.key, "r2x");
    const [targetX, targetY] = backup().s3;
    const { catalog, manifest } = await published(remote, receipt, targetX);
    const protectedKey = await archivedObject(catalog, manifest.attachments[0]!.key);
    const protectedObjects = remote.objectsFor(targetX!.bucket);
    const protectedCiphertext = protectedObjects.get(protectedKey);
    assert.ok(protectedCiphertext);
    const state = await catalog.fence.read(null, async () => {});
    assert.ok(state?.root);
    const rootKey = `${catalog.base}/idx/${state.root}.enc`;
    const root = protectedObjects.get(rootKey);
    assert.ok(root);
    protectedObjects.set(rootKey, Buffer.from("unreadable root"));

    const other = await archiveCatalog(remote, receipt, targetY);
    const orphan = `${other.base}/blobs/${"23".repeat(32)}.enc`;
    remote.objectsFor(targetY!.bucket).set(orphan, Buffer.from("orphan"));
    const add = (targetId: string, candidate: string, conversationKey: string) => r.store.cloudDeleteQueueEnqueueOne({
      targetId, ws: "ws", origin: ORIGIN, conversationKey, archiveId: "", manifestKey: "", manifestSha256: "", candidates: [candidate],
    });
    for (let i = 0; i < 64; i++) add("r2x", protectedKey, `pending-${i}`);
    add("r2y", orphan, "orphan");
    assert.equal(await cloud.drainDeleteQueue(), 0);
    assert.ok(r.store.cloudDeleteQueueList().some((item) => item.attempts > 0));
    assert.equal(r.store.cloudDeletePending(["r2x"]), 64);
    assert.equal(await cloud.drainDeleteQueue(), 1);
    assert.equal(r.store.cloudDeletePending(["r2y"]), 0);
    assert.equal(remote.objectsFor(targetY!.bucket).has(orphan), false);
    assert.deepEqual(protectedObjects.get(protectedKey), protectedCiphertext, "the unreadable target's data stays");
    protectedObjects.set(rootKey, root);
    assert.equal(await cloud.evictNow(s1.key), true);
    await cloud.bringBack(s1.key);
    assert.equal(readFileSync(join(s1.workspace, "uploads", "unique.bin"), "utf8"), "PROTECTED");
  } finally {
    await r.close();
  }
});

for (const failure of ["bundle PUT", "final check", "cleanup"] as const) test(`seal discards unpublished objects after ${failure}`, async () => {
  const remote = new Bucket();
  let interrupt = false;
  let failedKey = "";
  let cancel = () => {};
  const uploaded: string[] = [];
  const cleanup: string[][] = [];
  const { r, cloud, at } = makeRig({ client: (target) => {
    const client = remote.client(target);
    return {
      ...client,
      putObject: async (key, body) => {
        await client.putObject(key, body);
        if (!interrupt) return;
        uploaded.push(key);
        if (failure === "final check" && key.includes("/idx/")) cancel();
        if (failure !== "final check" && key.includes("/objects/bundle/")) {
          failedKey = key;
          throw new Error("simulated response loss after bundle PUT");
        }
      },
      deleteObjects: async (keys) => {
        if (!interrupt) return client.deleteObjects(keys);
        cleanup.push(keys);
        if (failure !== "cleanup") return client.deleteObjects(keys);
        const result = await client.deleteObjects(keys.filter((key) => key !== failedKey));
        return { ...result, errors: [{ key: failedKey, code: "AccessDenied", message: "simulated cleanup error" }] };
      },
    };
  } });
  try {
    const first = await makeArchived(r, "1700000050.000100", { sharedPayload: "SHARED-CANCEL", uniquePayload: "FIRST" });
    const firstSeal = first.archivedAt + 14 * DAY_MS;
    at(firstSeal);
    const receipt = await cloud.seal(first.key, "r2");
    const { catalog, manifest } = await published(remote, receipt);
    const shared = manifest.attachments.find((attachment) => attachment.name === "shared.bin")!.key;
    assert.ok(remote.objects.has(await archivedObject(catalog, shared)));
    const before = new Map(remote.objects);

    const second = await makeArchived(r, "1700000051.000100", { sharedPayload: "SHARED-CANCEL", uniquePayload: "EXCLUSIVE-CANCEL" });
    const cancelledAt = second.archivedAt + 14 * DAY_MS;
    at(cancelledAt);
    cancel = () => { void cloud.cancelConversation(second.key); };
    interrupt = true;
    await assert.rejects(cloud.seal(second.key, "r2"), failure === "final check" ? /Archive cancelled/ : /after bundle PUT/);
    interrupt = false;
    cloud.releaseConversation(second.key);
    assert.equal(r.store.cloudReceipts(second.key).length, 0);
    assert.equal(cleanup.length, 1);
    assert.deepEqual([...cleanup[0]!].sort(), [...uploaded].sort());
    assert.ok(uploaded.some((key) => key.includes("/objects/bundle/")));
    if (failure === "final check") assert.equal(uploaded.filter((key) => key.includes("/idx/")).length, 2);
    assert.equal((await (await archiveCatalog(remote, receipt)).entries("a:")).length, 1);

    if (failure === "cleanup") {
      assert.ok(failedKey && remote.objects.has(failedKey));
      assert.ok(uploaded.every((key) => key === failedKey || !remote.objects.has(key)));
      await cloud.compact(cancelledAt, false);
      assert.ok(remote.objects.has(failedKey), "the failed key gets the grace period");
      at(cancelledAt + DAY_MS);
      await cloud.compact(cancelledAt + DAY_MS, false);
      assert.equal(remote.objects.has(failedKey), false, "the sweep reclaims the failed key");
    } else {
      assert.deepEqual(remote.objects, before);
    }
    assert.equal(await cloud.evictNow(first.key), true);
    await cloud.bringBack(first.key);
    assert.equal(readFileSync(join(first.workspace, "uploads", "shared.bin"), "utf8"), "SHARED-CANCEL");
  } finally {
    await r.close();
  }
});

test("re-anchored multi-member archive recovers via manifest.members, protects shared CAS on C delete, and reads back from B", async () => {
  const { r, bucket, cloud, at } = makeRig();
  cloud.kick = () => {};
  try {
    // Create multi-member conversation A + B (B joined to conv=A) and separate conversation C sharing a blob.
    const a = await makeArchived(r, "1700000060.000100", { sharedPayload: "SHARED-REANCHOR", uniquePayload: "A-ONLY" });
    const b = await makeArchived(r, "1700000061.000100", { sharedPayload: "SHARED-REANCHOR", uniquePayload: "B-ONLY" });
    const c = await makeArchived(r, "1700000062.000100", { sharedPayload: "SHARED-REANCHOR", uniquePayload: "C-ONLY" });
    // Bind B into conversation A so A is the original anchor and members = [A, B].
    r.store.db.prepare("UPDATE sessions SET conv = ? WHERE key = ?").run(a.key, b.key);

    const tSeal = Math.max(a.archivedAt, b.archivedAt, c.archivedAt) + 14 * DAY_MS;
    at(tSeal);
    assert.deepEqual(await cloud.upkeep(tSeal), { sealed: 2, evicted: 0 });
    at(tSeal + DAY_MS);
    assert.deepEqual(await cloud.upkeep(tSeal + DAY_MS), { sealed: 0, evicted: 2 });

    const rA = r.store.cloudReceipts(a.key)[0]!;
    const rC = r.store.cloudReceipts(c.key)[0]!;
    const { catalog, manifest: mA } = await published(bucket, rA);
    const sharedKey = mA.attachments.find((x) => x.name === "shared.bin")!.key;
    const aOnly = mA.attachments.find((x) => x.session === a.key && x.name === "unique.bin")!.key;
    const aObject = await archivedObject(catalog, aOnly);
    assert.ok(mA.members.includes(a.key) && mA.members.includes(b.key), "manifest lists both A and B");

    await deleteSession(r.hub, a.key);
    assert.equal(await cloud.drainDeleteQueue(), 1);
    assert.equal(r.store.cloudReceipts(b.key).length, 1, "evicted receipt re-anchored to B");
    const replacement = await published(bucket, r.store.cloudReceipts(b.key)[0]!);
    assert.deepEqual(replacement.manifest.members, [b.key]);
    assert.equal(replacement.manifest.threads.includes(a.thread), false);
    assert.equal(replacement.manifest.attachments.some((item) => item.session === a.key), false);
    assert.equal(await replacement.catalog.get(aOnly), null, "A's attachment is detached");

    // Simulate station restore without cloud_archives receipt for B.
    r.store.db.prepare("DELETE FROM cloud_archives WHERE conversation_key = ?").run(b.key);
    assert.equal(r.store.cloudReceipts(b.key).length, 0);

    await deleteSession(r.hub, c.key);
    at(tSeal + 2 * DAY_MS);
    await cloud.upkeep(tSeal + 2 * DAY_MS);
    assert.equal(r.store.cloudReceipts(b.key).length, 1, "the survivor's receipt is recovered");
    await cloud.compact(tSeal + 2 * DAY_MS, true, "ws");
    const recovered = await archiveCatalog(bucket, rA);
    assert.ok(bucket.objects.has(await archivedObject(recovered, sharedKey)), "B still holds the shared attachment");
    assert.equal(await recovered.get(rC.manifestKey), null, "C's manifest is gone");
    assert.equal(bucket.objects.has(aObject), false, "the bundle that held A's bytes is reclaimed");

    // Read back B from its recovered re-anchored archive.
    await cloud.bringBack(b.key);
    assert.equal(cloud.evicted(b.key), false, "B restored cleanly from re-anchored cloud archive");
    assert.ok(existsSync(join(b.workspace, "uploads", "shared.bin")), "B's shared attachment restored");
    assert.equal(readFileSync(join(b.workspace, "uploads", "shared.bin"), "utf8"), "SHARED-REANCHOR");
    assert.equal(existsSync(join(a.workspace, "uploads", "unique.bin")), false, "restore does not materialize A's data");
    assert.equal(r.store.db.prepare("SELECT 1 FROM threads WHERE id=?").get(a.thread), undefined, "restore does not revive A's thread");
  } finally {
    await r.close();
  }
});

test("a restored hot receipt keeps C when A needs a retry before B", async () => {
  const { r, bucket, cloud, at } = makeRig();
  cloud.kick = () => {};
  try {
    const a = await makeArchived(r, "1700000063.000100");
    const b = await makeArchived(r, "1700000064.000100");
    const c = await makeArchived(r, "1700000065.000100");
    r.store.db.prepare("UPDATE sessions SET conv=? WHERE key IN (?,?)").run(a.key, b.key, c.key);
    at(Math.max(a.archivedAt, b.archivedAt, c.archivedAt) + 15 * DAY_MS);
    const original = await cloud.seal(a.key, "r2");
    assert.equal(await cloud.evictNow(a.key), true);
    await cloud.bringBack(a.key);
    const [hot] = r.store.cloudReceipts(a.key);
    assert.equal(hot?.evictedAt, null);
    assert.ok(hot?.touchedAt);

    await deleteSession(r.hub, a.key);
    assert.equal(r.store.cloudReceipts(b.key)[0]?.archiveId, original.archiveId);
    await deleteSession(r.hub, b.key);
    assert.equal(r.store.cloudReceipts(c.key)[0]?.archiveId, original.archiveId);
    const [first, second] = r.store.cloudDeleteQueueList();
    assert.deepEqual([first?.sessionKey, first?.survivor, second?.sessionKey, second?.survivor],
      [a.key, b.key, b.key, c.key]);
    r.store.db.prepare("UPDATE cloud_delete_queue SET attempts=1 WHERE id=?").run(first!.id);
    assert.equal(await cloud.drainDeleteQueue(1), 1);
    assert.deepEqual(r.store.cloudDeleteQueueList().map(i => i.sessionKey), [b.key]);
    const remote = await archiveCatalog(bucket, original);
    const afterA = JSON.parse((await remote.get(original.manifestKey))!);
    assert.deepEqual(afterA.members, [b.key, c.key]);
    assert.equal(afterA.conversationKey, b.key);

    assert.equal(await cloud.drainDeleteQueue(1), 1);
    const [receipt] = r.store.cloudReceipts(c.key);
    assert.equal(receipt?.evictedAt, null);
    assert.equal(receipt?.touchedAt, hot!.touchedAt);
    const { catalog, manifest } = await published(bucket, receipt!);
    assert.deepEqual(manifest.members, [c.key]);
    assert.equal(manifest.conversationKey, c.key);
    const rows = await buffer(new ArchiveRead(catalog, manifest).chat());
    assert.match(rows.toString(), /reply-1700000065\.000100/);
  } finally {
    await r.close();
  }
});

test("lost PUT responses preserve a committed archive and remove an unpublished chat", async () => {
  const remote = new Bucket();
  let mode: "none" | "chat" | "fence" = "chat";
  let lostChat = "";
  let lostFence = false;
  const { r, cloud, at } = makeRig({ client: (target) => {
    const client = remote.client(target);
    return {
      ...client,
      putStream: async (key, bytes) => {
        await client.putStream(key, bytes);
        if (mode === "chat" && key.includes("/objects/chat/")) {
          lostChat = key;
          throw new Error("simulated response loss after chat PUT");
        }
      },
      putConditional: async (key, bytes, etag) => {
        const tag = await client.putConditional(key, bytes, etag);
        if (mode === "fence" && etag !== null && key.endsWith("/fence.enc")) {
          lostFence = true;
          throw new Error("simulated response loss after fence PUT");
        }
        return tag;
      },
    };
  } });
  try {
    const s1 = await makeArchived(r, "1700000070.000100", { uniquePayload: "TIMEOUT-CHAT" });
    const message = "long chat ".repeat(60_000);
    r.store.db.prepare("UPDATE entries SET text=? WHERE thread=? AND n=1").run(message, s1.thread);
    const tSeal = s1.archivedAt + 14 * DAY_MS;
    at(tSeal);
    await assert.rejects(cloud.seal(s1.key, "r2"), /after chat PUT/);
    assert.ok(lostChat && !remote.objects.has(lostChat), "the unpublished chat is removed before seal returns");
    const domain = { ws: "ws", origin: ORIGIN };
    const during = await archiveCatalog(remote, domain);
    assert.deepEqual(await during.entries("a:"), [], "the unpublished chat has no manifest");
    assert.equal(r.store.cloudReceipts(s1.key).length, 0);

    mode = "fence";
    await assert.rejects(cloud.seal(s1.key, "r2"), /after fence PUT/);
    assert.equal(lostFence, true);
    const publishedAfterTimeout = await archiveCatalog(remote, domain);
    const committed = await publishedAfterTimeout.entries("a:");
    assert.equal(committed.length, 1, "the lost response follows a successful commit");
    for (const path of await Promise.all((await publishedAfterTimeout.entries("q:")).map((entry) => archivedObject(publishedAfterTimeout, entry[0])))) {
      assert.ok(remote.objects.has(path), "the committed archive still has its chat");
      assert.notEqual(path, lostChat, "a retry allocates a fresh key");
    }
    mode = "none";
    await cloud.compact(tSeal, false);
    assert.equal(await (await archiveCatalog(remote, domain)).get(committed[0]![0]), committed[0]![1]);

    r.store.db.prepare("UPDATE sessions SET cloud_evicted_at=1 WHERE key=?").run(s1.key);
    r.store.db.prepare("UPDATE threads SET cloud_evicted_at=1 WHERE id=?").run(s1.thread);
    r.store.db.prepare("DELETE FROM entries WHERE thread=? AND n=1").run(s1.thread);
    rmSync(join(s1.workspace, "uploads", "unique.bin"));
    await cloud.bringBack(s1.key);
    assert.equal(r.store.cloudReceipts(s1.key)[0]?.manifestKey, committed[0]![0]);
    assert.equal(r.store.db.prepare("SELECT text FROM entries WHERE thread=? AND n=1").get(s1.thread)?.text, message);
    assert.equal(readFileSync(join(s1.workspace, "uploads", "unique.bin"), "utf8"), "TIMEOUT-CHAT");
  } finally {
    await r.close();
  }
});

test("deleting one conversation queues all 65 targets before the first page is drained", async () => {
  const { r } = makeRig();
  try {
    const { key } = await makeArchived(r, "1700000071.000100", {});
    const db = r.store.db;
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<65)
INSERT INTO cloud_archives(conversation_key,target_id,ws,archive_id,manifest_key,manifest_sha256,max_archived_at,max_entry_n_json,has_chat,has_transcripts,uploaded_at)
SELECT ?,'target-'||i,'ws','a','manifest-'||i,'sha',1,'{}',1,1,1 FROM n`).run(r.store.conversationOf(key));
    r.store.cloudDeleteRoutes = () => ({ home: "ws", owner: ORIGIN, origins: [], targets: [] });
    r.store.deleteSession(key);
    assert.equal(r.store.getSession(key), null);
    assert.equal(r.store.cloudDeleteQueueList().length, 64);
    assert.equal(r.store.cloudDeleteQueueList(65).length, 65);
    assert.equal(db.prepare("SELECT count(*) AS n FROM cloud_archives").get()!.n, 0);
  } finally { await r.close(); }
});
