// The immutable cloud archive of archived conversations (src/replica/cloud-archive.ts): sealed into a transcript-carrying
// S3/R2 target, let go of the disk only past `evictArchivedAfterDays` and only while the archive checks out ("没有在云端
// 归档的，不删"), its chat, history and files brought back as they are read or the conversation is shown again.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { agyConversations } from "../src/agents/agy.ts";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { type ArchiveClient, AGY_DERIVED, CloudArchive, CloudArchiveUnavailable, DAY_MS } from "../src/replica/cloud-archive.ts";
import { packed } from "../src/sessions/archive.ts";
import { ColdRooms } from "../src/sessions/cold.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { archive, archiveBy, expireArchived, transcriptCopy } from "../src/sessions/lifecycle.ts";
import { AUTO } from "../src/store/store.ts";
import { targetsMoved } from "../src/replica/backup-config.ts";
import { Readers } from "../src/read/pool.ts";
import { CLOUD_CHAT_PENDING, CLOUD_TRANSCRIPTS_PENDING } from "../src/read/store.ts";
import { Bucket, KEY, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, message, reply, settle } from "./hub-fakes.ts";


type Opts = { s3?: boolean; includeTranscripts?: boolean; days?: number };

/// A rig whose hub keeps archived sessions cold, with a cloud archive over a bucket in memory. `cloudOf` makes another
/// over the same store (another station's origin, the ones it took the place of, another bucket name).
function rig(o: Opts = {}) {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  const bucket = new Bucket();
  let now = 0;
  const cloudOf = (c: { origin?: string; formerly?: string[]; bucket?: string; most?: { check?: number; seal?: number } } = {}) => new CloudArchive({
    store: r.store,
    config: () => r.config,
    backup: () => readBackupConfig(o.s3 === false ? { backup: { ...(o.days !== undefined ? { evictArchivedAfterDays: o.days } : {}) } } : targetConfig({ includeTranscripts: o.includeTranscripts, days: o.days, bucket: c.bucket })),
    home: () => "ws",
    origin: () => c.origin ?? "st",
    now: () => now,
    restoring: (k) => r.hub.restoring(k),
    transcriptCopy: (k) => transcriptCopy(r.hub, k),
    formerly: () => c.formerly ?? [],
    client: () => bucket.client(),
    ...(c.most !== undefined ? { most: c.most } : {}),
  });
  const cloud = cloudOf();
  r.hub.cloudArchive = cloud;
  return { r, bucket, cloud, cloudOf, at: (ms: number) => (now = ms) };
}

/// An idle session with its history, a file sent in its chat, archived and packed.
async function archivedSession(r: Rig, ts = "1700000000.000100", runtimeId?: string) {
  const m = message({ threadTs: ts, ts });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "an answer" });
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  if (runtimeId !== undefined) r.store.db.prepare("UPDATE sessions SET runtime_session_id = ? WHERE key = ?").run(runtimeId, key);
  const transcript = join(r.config.profiles[0]!.home, "projects", "x", `${r.session(key).runtimeSessionId}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, `${'{"type":"user","message":{"content":"history"}}\n'.repeat(2000)}`);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  writeFileSync(join(workspace, "uploads", "shot.png"), "a picture");
  await archive(r.hub, key, true);
  const actor = r.hub.actor(r.session(key));
  await actor.evict();
  await actor.cleanArchive();
  await settle();
  // A week on, its workspace keeps only the files sent in its chat, on the disk again (expireArchived).
  await expireArchived(r.hub, r.session(key).archivedAt! + 7 * DAY_MS);
  assert.ok(existsSync(join(workspace, "uploads", "shot.png")));
  const thread = r.store.sessionThreads(key)[0]!.thread.id;
  return { m, key, transcript, workspace, thread };
}

const entriesOf = (r: Rig, thread: number) => r.store.db.prepare("SELECT * FROM entries WHERE thread = ? ORDER BY n").all(thread);
const turnsOf = (r: Rig, key: string) => r.store.db.prepare("SELECT * FROM turns WHERE session_key = ? ORDER BY started_at, rowid").all(key);
const evictedAt = (r: Rig, thread: number) => (r.store.db.prepare("SELECT cloud_evicted_at AS at FROM threads WHERE id = ?").get(thread) as { at: number | null }).at;
const receipts = (r: Rig, key: string) => r.store.cloudReceipts(r.store.conversationOf(key));
const onDisk = (transcript: string) => existsSync(transcript) || existsSync(packed(transcript));

test("no S3/R2 target, or none keeping transcripts: nothing is sealed and nothing leaves the disk", async () => {
  for (const o of [{ s3: false }, { includeTranscripts: false }] as Opts[]) {
    const { r, bucket, cloud } = rig(o);
    const { key, transcript, workspace, thread } = await archivedSession(r);
    const archivedAt = r.session(key).archivedAt!;
    assert.deepEqual(await cloud.upkeep(archivedAt + 100 * DAY_MS), { sealed: 0, evicted: 0 });
    assert.equal(bucket.objects.size, 0);
    assert.deepEqual(receipts(r, key), []);
    assert.ok(onDisk(transcript));
    assert.ok(existsSync(join(workspace, "uploads", "shot.png")));
    assert.equal(evictedAt(r, thread), null);
    await r.close();
  }
});

test("archived under 15 days: sealed into its cloud archive, nothing let go; past them, let go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, workspace, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const before = entriesOf(r, thread);
  assert.ok(before.length >= 2, "a person's message and the agent's answer");
  // Not even sealed in its first day: one shown again soon is never sent.
  assert.deepEqual(await cloud.upkeep(archivedAt + DAY_MS / 2), { sealed: 0, evicted: 0 });
  assert.equal(await cloud.upkeep(archivedAt + 14 * DAY_MS).then((d) => d.sealed), 1);
  const [receipt] = receipts(r, key);
  assert.ok(receipt !== undefined && receipt.hasChat && receipt.hasTranscripts && receipt.evictedAt === null);
  assert.ok(bucket.objects.has(receipt.manifestKey), "its manifest is in the bucket");
  assert.ok([...bucket.objects.keys()].every((k) => k.startsWith("stillfail-backup/archive/")), "under the archive's own prefix, apart from the live copies");
  assert.ok(onDisk(transcript) && existsSync(join(workspace, "uploads", "shot.png")) && evictedAt(r, thread) === null, "still on the disk at 14 days");
  // Sealed already: not sent again.
  const puts = bucket.puts;
  assert.deepEqual(await cloud.upkeep(archivedAt + 14.5 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.equal(bucket.puts, puts);
  assert.deepEqual(await cloud.upkeep(archivedAt + 15 * DAY_MS), { sealed: 0, evicted: 1 });
  assert.ok(!onDisk(transcript), "its exclusive transcript left the disk");
  assert.deepEqual(readdirSync(join(workspace, "uploads")), [], "the files sent in its chat left the disk");
  assert.ok(existsSync(workspace), "its session's directory stays");
  assert.ok(evictedAt(r, thread) !== null);
  const kept = entriesOf(r, thread);
  assert.equal(kept.length, 1, "its last entry stays, where its log goes on");
  assert.deepEqual(kept[0], before.at(-1));
  assert.equal(receipts(r, key)[0]!.evictedAt !== null, true);
  await r.close();
});

test("an upload that fails writes no receipt and lets nothing go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  bucket.failPuts = true;
  assert.deepEqual(await cloud.upkeep(archivedAt + 30 * DAY_MS), { sealed: 0, evicted: 0 });
  assert.deepEqual(receipts(r, key), []);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  // Once the target takes it again, it is sealed and, past its days, let go.
  bucket.failPuts = false;
  assert.deepEqual(await cloud.upkeep(archivedAt + 31 * DAY_MS), { sealed: 1, evicted: 1 });
  assert.ok(!onDisk(transcript));
  await r.close();
});

test("a manifest its target no longer answers for (gone, refused, unreachable) lets nothing go", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  await cloud.upkeep(archivedAt + 2 * DAY_MS);
  assert.equal(receipts(r, key).length, 1);
  for (const head of ["missing", "refused", "offline"] as const) {
    bucket.head = head;
    assert.deepEqual(await cloud.upkeep(archivedAt + 30 * DAY_MS), { sealed: 0, evicted: 0 }, head);
    assert.ok(onDisk(transcript), head);
    assert.equal(evictedAt(r, thread), null, head);
  }
  bucket.head = "ok";
  assert.deepEqual(await cloud.upkeep(archivedAt + 30 * DAY_MS), { sealed: 0, evicted: 1 });
  await r.close();
});

test("shown again and gone on with: the old receipt no longer counts; sealed anew before anything goes", async () => {
  const { r, cloud } = rig();
  const { m, key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  await cloud.upkeep(archivedAt + 2 * DAY_MS);
  const first = receipts(r, key)[0]!;
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  await r.accept(reply(m, "1700000000.000200", "<@UBOT> one more thing", { addressed: true }));
  await settle();
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  await archive(r.hub, key, true);
  await settle();
  const later = r.session(key).archivedAt!;
  assert.ok(later >= archivedAt);
  // Its days counted from now: still on the disk 15 days after the first archiving, the old receipt stale.
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false, "the old receipt does not hold what was said since");
  assert.equal(evictedAt(r, thread), null);
  assert.equal((await cloud.upkeep(later + 2 * DAY_MS)).sealed, 1, "sealed again");
  assert.notEqual(receipts(r, key)[0]!.archiveId, first.archiveId);
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), true);
  await r.close();
});

test("a transcript another conversation goes on with is neither archived nor let go", async () => {
  const { r, cloud } = rig();
  const shared = "aaaaaaaa-0000-4000-8000-000000000001";
  const a = await archivedSession(r, "1700000000.000100", shared);
  // Another chat goes on with the same runtime session (shown, not archived).
  const m2 = message({ threadTs: "1700000001.000100", ts: "1700000001.000100", channel: "C2" });
  await r.accept(m2);
  await settle();
  const other = sessionKey("cl", "C2", m2.threadTs);
  r.store.db.prepare("UPDATE sessions SET runtime_session_id = ? WHERE key = ?").run(shared, other);
  const archivedAt = r.session(a.key).archivedAt!;
  assert.equal((await cloud.upkeep(archivedAt + 30 * DAY_MS)).evicted, 1, "the rest of it goes");
  assert.ok(existsSync(a.transcript) || existsSync(packed(a.transcript)), "the shared transcript stays");
  await r.close();
});

test("let go, then read: its chat, history and files come back byte for byte; shown again, all of it", async () => {
  const { r, cloud, at } = rig();
  const { key, transcript, workspace, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const entries = entriesOf(r, thread);
  const turns = turnsOf(r, key);
  const packedFile = existsSync(packed(transcript)) ? packed(transcript) : transcript;
  const history = readFileSync(packedFile);
  at(archivedAt + 16 * DAY_MS);
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  assert.ok(!existsSync(packedFile));
  assert.ok(turnsOf(r, key).length <= 1, "its latest turn stays");
  // A file of it is read from the archive as it is, nothing put on the disk.
  const got = await cloud.attachment(key, "shot.png");
  assert.ok(got !== null);
  const parts: Buffer[] = [];
  for await (const p of got.body) parts.push(p);
  assert.equal(Buffer.concat(parts).toString(), "a picture");
  assert.equal(await cloud.attachment(key, "none.png"), null);
  // Its chat read: back in the store as it was.
  await cloud.chats([thread]);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.equal(evictedAt(r, thread), null);
  // Read again soon: not let go again within a day of it.
  assert.equal((await cloud.upkeep(archivedAt + 16.5 * DAY_MS)).evicted, 0);
  // Its history read: back on the disk byte for byte.
  await cloud.transcripts([key]);
  assert.deepEqual(readFileSync(packedFile), history);
  assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), "a picture");
  assert.equal(r.store.cloudEvictedSession(key), false);
  // Let go again a day after it was read, the same archive (nothing new said).
  assert.equal((await cloud.upkeep(archivedAt + 18 * DAY_MS)).evicted, 1);
  assert.equal(entriesOf(r, thread).length, 1);
  // Shown again by hand: all of it back before it is shown.
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(r.session(key).archivedAt, null);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.deepEqual(turnsOf(r, key), turns);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(r.store.cloudEvictedSession(key), false);
  assert.equal(receipts(r, key)[0]!.evictedAt, null);
  await r.close();
});

test("shown again while its archive cannot be read: refused, it stays archived, nothing lost", async () => {
  const { r, bucket, cloud } = rig();
  const { key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  await cloud.upkeep(archivedAt + 16 * DAY_MS);
  assert.ok(evictedAt(r, thread) !== null);
  bucket.failGets = true;
  await assert.rejects(Promise.resolve(archive(r.hub, key, false)), /fetch failed/);
  assert.ok(r.session(key).archivedAt !== null, "it stays archived");
  assert.ok(evictedAt(r, thread) !== null, "still in its archive, to be brought back later");
  bucket.failGets = false;
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(r.session(key).archivedAt, null);
  assert.equal(evictedAt(r, thread), null);
  await r.close();
});

test("a target no longer configured: reading the chat says what to do", async () => {
  const { r, cloud } = rig();
  const { key, thread } = await archivedSession(r);
  await cloud.upkeep(r.session(key).archivedAt! + 16 * DAY_MS);
  const gone = new CloudArchive({
    store: r.store, config: () => r.config, backup: () => readBackupConfig({}), home: () => "ws", origin: () => "st", now: () => 0,
  });
  await assert.rejects(gone.chats([thread]), (e: Error) => e instanceof CloudArchiveUnavailable && /r2/.test(e.message));
  await r.close();
});

test("an archived Antigravity conversation's derived caches go; what it ran by stays", async () => {
  const { r, cloud } = rig();
  const id = "bbbbbbbb-0000-4000-8000-000000000002";
  const { key } = await archivedSession(r);
  r.store.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, 'cc', 0, 'agy')").run(key, id);
  const brain = join(dirname(agyConversations(r.config.profiles[0]!.home)), "brain", id);
  for (const d of AGY_DERIVED) {
    mkdirSync(join(brain, d), { recursive: true });
    writeFileSync(join(brain, d, "cache.bin"), "derived");
  }
  writeFileSync(join(brain, "plan.md"), "kept");
  assert.equal(await cloud.dropDerivedCaches(r.store.conversationOf(key)), AGY_DERIVED.length);
  for (const d of AGY_DERIVED) assert.ok(!existsSync(join(brain, d)));
  assert.equal(readFileSync(join(brain, "plan.md"), "utf8"), "kept");
  await r.close();
});

test("the reader refuses a chat or history in its cloud archive; the station brings it back and reads the same bytes", async () => {
  const { r, cloud } = rig();
  const { key, thread } = await archivedSession(r);
  // (the reader finds the accounts' homes in config.json, as on a station)
  writeFileSync(join(r.dir, "config.json"), JSON.stringify(r.raw));
  const readers = new Readers(r.dir, 1);
  try {
    const entries = await readers.read("entries", { thread, params: [] }, "en");
    const letters = await readers.read("letters", { thread, params: [] }, "en");
    const timeline = await readers.read("timeline", { key, before: "100000", limit: "50", lang: "en" }, "en");
    assert.ok(JSON.parse(timeline).entries.length > 0, `a history to read: ${timeline.slice(0, 300)}`);
    assert.equal((await cloud.upkeep(r.session(key).archivedAt! + 16 * DAY_MS)).evicted, 1);
    // Without a way to bring it back, the reader's refusal says what to bring.
    await assert.rejects(readers.read("entries", { thread, params: [] }, "en"), (e: Error) => e.message === `${CLOUD_CHAT_PENDING}[${thread}]`);
    await assert.rejects(readers.read("timeline", { key, before: "100000", limit: "50", lang: "en" }, "en"), (e: Error) => e.message === `${CLOUD_TRANSCRIPTS_PENDING}["${key}"]`);
    readers.cloudBack = { chats: (t) => cloud.chats(t), transcripts: (k) => cloud.transcripts(k) };
    assert.equal(await readers.read("entries", { thread, params: [] }, "en"), entries, "the same page, byte for byte");
    assert.equal(await readers.read("letters", { thread, params: [] }, "en"), letters);
    assert.equal(await readers.read("timeline", { key, before: "100000", limit: "50", lang: "en" }, "en"), timeline);
  } finally {
    readers.close();
    await r.close();
  }
});

test("read back, then let go again: the same archive, nothing sent again, once its day of reading is over", async () => {
  const { r, bucket, cloud, at } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  const receipt = receipts(r, key)[0]!;
  const puts = bucket.puts;
  at(archivedAt + 16 * DAY_MS);
  await cloud.chats([thread]);
  await cloud.transcripts([key]);
  assert.ok(onDisk(transcript) && evictedAt(r, thread) === null);
  assert.deepEqual(await cloud.upkeep(archivedAt + 16.9 * DAY_MS), { sealed: 0, evicted: 0 }, "kept the day it was read");
  assert.deepEqual(await cloud.upkeep(archivedAt + 17.1 * DAY_MS), { sealed: 0, evicted: 1 }, "let go again");
  assert.equal(bucket.puts, puts, "nothing sent again");
  assert.equal(receipts(r, key)[0]!.archiveId, receipt.archiveId, "by the same archive");
  assert.ok(!onDisk(transcript));
  assert.equal(entriesOf(r, thread).length, 1);
  await r.close();
});

test("a platform's thread that goes on while it is in its archive: numbered on, never over an archived message; sealed again before it goes again", async () => {
  const { r, cloud } = rig();
  const { m, key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const before = entriesOf(r, thread) as { n: number; text: string | null }[];
  assert.deepEqual(await cloud.upkeep(archivedAt + 16 * DAY_MS), { sealed: 1, evicted: 1 });
  const first = receipts(r, key)[0]!;
  // Said in the thread meanwhile, not to its agent: recorded, the agent left asleep.
  await r.accept(reply(m, "1700000000.000300", "a word while it is away"));
  await settle();
  assert.ok(r.session(key).archivedAt !== null, "still archived");
  const kept = entriesOf(r, thread) as { n: number; text: string | null }[];
  const last = before.at(-1)!.n;
  assert.deepEqual(kept.map((e) => e.n), [last, last + 1], "numbered on after the last one kept");
  assert.equal(kept.at(-1)!.text, "a word while it is away");
  // Read: what the archive holds and what came since, each once, in order.
  await cloud.chats([thread]);
  const read = entriesOf(r, thread) as { n: number; text: string | null }[];
  assert.deepEqual(read.map((e) => e.n), [...before.map((e) => e.n), last + 1]);
  assert.deepEqual(read.slice(0, before.length), before);
  // The old receipt no longer holds it: nothing goes by it.
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false);
  // Due again: brought back whole, sealed anew with what came since, let go again.
  const later = await cloud.upkeep(archivedAt + 30 * DAY_MS);
  assert.equal(later.evicted, 1);
  assert.ok(later.sealed >= 1);
  assert.notEqual(receipts(r, key)[0]!.archiveId, first.archiveId);
  await cloud.chats([thread]);
  assert.deepEqual((entriesOf(r, thread) as { n: number }[]).map((e) => e.n), read.map((e) => e.n), "nothing of it lost");
  await r.close();
});

test("shown again while its upkeep lets it go: one after the other, never both at once", async () => {
  const { r, bucket, cloud } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const entries = entriesOf(r, thread);
  assert.equal((await cloud.upkeep(archivedAt + 2 * DAY_MS)).sealed, 1);
  // Its target answers the eviction's HEAD only when the test says.
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  const client = bucket.client();
  const head = client.headObject.bind(client);
  bucket.client = () => ({ ...client, headObject: async (k: string) => { await held; return head(k); } }) as ArchiveClient;
  const raced = new CloudArchive({
    store: r.store, config: () => r.config, backup: () => readBackupConfig({ backup: { s3: [{ id: "r2", name: "R2", endpoint: "https://s3.example.com", bucket: "kept", accessKeyId: "AK", secretAccessKey: "SK", encryptionKey: KEY }] } }),
    home: () => "ws", origin: () => "st", now: () => archivedAt + 16 * DAY_MS, restoring: (k) => r.hub.restoring(k), transcriptCopy: (k) => transcriptCopy(r.hub, k), client: () => bucket.client(),
  });
  r.hub.cloudArchive = raced;
  const upkeep = raced.upkeep(archivedAt + 16 * DAY_MS);
  await settle();
  // Shown again while the eviction waits on its target.
  const shown = Promise.resolve(archive(r.hub, key, false));
  answer();
  const done = await upkeep;
  await shown;
  await r.hub.waitRestore(key);
  // (one lock a conversation: either the showing came first and nothing went, or it went and came back whole after)
  assert.ok(done.evicted === 0 || done.evicted === 1);
  assert.equal(r.session(key).archivedAt, null);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(r.store.cloudEvictedSession(key), false);
  await r.close();
});

test("let go, then shown again while it is still letting go: brought back after, all of it", async () => {
  const { r, cloud } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  const entries = entriesOf(r, thread);
  // Both asked at once: the upkeep lets it go, the showing brings it back after it (one lock a conversation).
  const upkeep = cloud.upkeep(archivedAt + 16 * DAY_MS);
  await settle(5);
  const shown = Promise.resolve(archive(r.hub, key, false));
  await upkeep;
  await shown;
  await r.hub.waitRestore(key);
  assert.equal(r.session(key).archivedAt, null);
  assert.deepEqual(entriesOf(r, thread), entries);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(r.store.cloudEvictedSession(key), false);
  await r.close();
});

test("archived by the station, let go, then said to again (no mention): all of it back before its runtime goes on; not reached, it does not start", async () => {
  for (const reachable of [true, false]) {
    const { r, bucket, cloud, at } = rig();
    const { m, key, transcript, thread } = await archivedSession(r);
    // (as the station archives it: a word in its thread brings it back by itself, store `#bringBack`)
    r.store.db.prepare("UPDATE sessions SET archived_by = ? WHERE key = ?").run(AUTO, key);
    const archivedAt = r.session(key).archivedAt!;
    at(archivedAt + 16 * DAY_MS);
    assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
    const opened = r.claude.count();
    let onDiskAtOpen: boolean | null = null;
    r.claude.openGate = async () => { onDiskAtOpen = onDisk(transcript); };
    bucket.failGets = !reachable;
    await r.accept(reply(m, "1700000000.000400", "and one more thing"));
    await settle();
    if (reachable) {
      assert.equal(r.claude.count(), opened + 1, "its runtime went on");
      assert.equal(onDiskAtOpen, true, "with its transcript back before it opened");
      assert.equal(evictedAt(r, thread), null);
      assert.equal(r.store.cloudEvictedSession(key), false);
    } else {
      assert.equal(r.claude.count(), opened, "no runtime started without what it ran by");
      assert.equal(onDisk(transcript), false);
      assert.ok(r.store.cloudEvictedSession(key), "still in its archive, nothing lost");
    }
    await r.close();
  }
});

test("a station restored from a copy, with no receipts, finds the archives of the station it replaced and reads them", async () => {
  const { r, cloud, cloudOf, at } = rig();
  const { key, thread } = await archivedSession(r);
  const entries = entriesOf(r, thread);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
  // (the rows came with the copy; the receipts did not)
  r.store.db.exec("DELETE FROM cloud_archives");
  const restored = cloudOf({ origin: "st-new", formerly: ["st"] });
  r.hub.cloudArchive = restored;
  await restored.chats([thread]);
  assert.deepEqual(entriesOf(r, thread), entries);
  const [found] = receipts(r, key);
  assert.equal(found!.origin, "st", "by the station that sealed it");
  await r.close();
});

test("its history read back before its chat: every turn comes back with the chat; wholly back once both are", async () => {
  const { r, cloud, at } = rig();
  const { key, thread } = await archivedSession(r);
  const turns = turnsOf(r, key);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  await cloud.upkeep(archivedAt + 16 * DAY_MS);
  await cloud.transcripts([key]);
  assert.notEqual(receipts(r, key)[0]!.evictedAt, null, "not wholly back yet");
  await cloud.chats([thread]);
  assert.deepEqual(turnsOf(r, key), turns);
  const back = receipts(r, key)[0]!;
  assert.equal(back.evictedAt, null, "wholly back");
  assert.equal(back.touchedAt, archivedAt + 16 * DAY_MS, "read now: its eviction waits");
  await r.close();
});

test("a chat in the archive cut short or another: refused, not a row of it written", async () => {
  const { r, bucket, cloud, at } = rig();
  const { key, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  await cloud.upkeep(archivedAt + 16 * DAY_MS);
  const chatKey = [...bucket.objects.keys()].find((k) => k.endsWith("/chat.jsonl.zst.enc"))!;
  const whole = bucket.objects.get(chatKey)!;
  for (const broken of [whole.subarray(0, whole.length - 40), Buffer.concat([whole.subarray(0, 30), Buffer.alloc(whole.length - 30)])]) {
    bucket.objects.set(chatKey, broken);
    await assert.rejects(cloud.chats([thread]));
    assert.equal(entriesOf(r, thread).length, 1, "only the entry kept");
    assert.notEqual(evictedAt(r, thread), null);
  }
  bucket.objects.set(chatKey, whole);
  await cloud.chats([thread]);
  assert.equal(evictedAt(r, thread), null);
  await r.close();
});

test("a piece of its archive gone from the bucket: nothing let go, never taken for held again; another bucket under the same id is sent everything", async () => {
  const { r, bucket, cloud, cloudOf, at } = rig();
  const { key, transcript, thread } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 2 * DAY_MS)).sealed, 1);
  const chunk = [...bucket.objects.keys()].find((k) => k.includes("/chunks/"))!;
  bucket.missing.add(chunk);
  assert.equal(await cloud.evictNow(r.store.conversationOf(key)), false);
  assert.ok(onDisk(transcript));
  assert.equal(evictedAt(r, thread), null);
  assert.equal(receipts(r, key)[0]!.hasTranscripts, false, "sealed again next round");
  bucket.missing.delete(chunk);
  bucket.objects.delete(chunk);
  const puts = bucket.puts;
  assert.equal((await cloud.upkeep(archivedAt + 3 * DAY_MS)).sealed, 1);
  assert.ok(bucket.objects.has(chunk), "the missing piece sent again");
  assert.ok(bucket.puts > puts);
  // The same id at another bucket: nothing it holds is taken for held there.
  r.store.db.prepare("UPDATE cloud_archives SET has_transcripts = 0").run();
  const moved = cloudOf({ bucket: "elsewhere" });
  const before = bucket.puts;
  await moved.seal(r.store.conversationOf(key), "r2");
  assert.ok(bucket.puts - before >= 3, "chunks, chat and manifest sent again for the other bucket");
  await r.close();
});

test("a target holding the only archive of a conversation let go cannot be removed or pointed elsewhere", async () => {
  const { r, cloud, at } = rig();
  const { key } = await archivedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  await cloud.upkeep(archivedAt + 16 * DAY_MS);
  const before = readBackupConfig(targetConfig());
  assert.deepEqual(targetsMoved(before, targetConfig().backup), []);
  assert.deepEqual(targetsMoved(before, targetConfig({ bucket: "elsewhere" }).backup), ["r2"]);
  assert.deepEqual(targetsMoved(before, { s3: [] }), ["r2"]);
  assert.equal(r.store.cloudStranded(["r2"]), 1);
  assert.equal(r.store.cloudStranded([]), 0);
  await archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(r.store.cloudStranded(["r2"]), 0, "shown again: nothing holds it to that target");
  await r.close();
});

test("a chat its connect keeps out of the lists stays out as its old cards come back", async () => {
  const { r, cloud, at } = rig();
  const { key, thread } = await archivedSession(r);
  // (an old options card of its agent among what went, answered since)
  r.store.db.prepare(`INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at, options) VALUES (?, 0, 'message', 'old-card', 'agent', ?, 'pick', 1, '[{"label":"a"}]')`).run(thread, key);
  r.store.db.prepare("DELETE FROM pending_cards WHERE thread = ?").run(thread);
  r.store.db.prepare("UPDATE threads SET default_hidden = 1 WHERE id = ?").run(thread);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1, JSON.stringify(r.store.cloudConversation(r.store.conversationOf(key)).blocked));
  await cloud.chats([thread]);
  assert.equal((r.store.db.prepare("SELECT default_hidden AS h FROM threads WHERE id = ?").get(thread) as { h: number }).h, 1);
  assert.equal(r.store.db.prepare("SELECT 1 FROM pending_cards WHERE thread = ?").get(thread), undefined, "no card asks again");
  await r.close();
});

test("the files sent in a chat working in a person's own directory are neither archived nor let go", async () => {
  const { r, cloud, at } = rig();
  const { key } = await archivedSession(r);
  const own = mkdtempSync(join(tmpdir(), "own-repo-"));
  mkdirSync(join(own, "uploads"));
  writeFileSync(join(own, "uploads", "theirs.txt"), "the person's own");
  r.store.db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(own, key);
  const archivedAt = r.session(key).archivedAt!;
  at(archivedAt + 16 * DAY_MS);
  assert.equal((await cloud.upkeep(archivedAt + 16 * DAY_MS)).evicted, 1);
  assert.equal(readFileSync(join(own, "uploads", "theirs.txt"), "utf8"), "the person's own");
  rmSync(own, { recursive: true, force: true });
  await r.close();
});

test("its upkeep is started on the archive's beat, never waited on there, and stopped with the station", async () => {
  const { r, bucket, cloud } = rig();
  const { key } = await archivedSession(r);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  const client = bucket.client();
  bucket.client = () => ({ ...client, putObject: async (k: string, b: Buffer) => { await held; return client.putObject(k, b); } }) as ArchiveClient;
  cloud.kick(r.session(key).archivedAt! + 2 * DAY_MS);
  cloud.kick(r.session(key).archivedAt! + 2 * DAY_MS);
  // (returned at once; the round waits on its target)
  const stopped = cloud.stop();
  answer();
  await stopped;
  assert.ok(true);
  await r.close();
});

test("a round that stops at its bound goes on next round from the first conversation it did not look at", async () => {
  const { r, cloudOf } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const cloud = cloudOf({ most: { check: 1 } });
  const later = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 2 * DAY_MS;
  assert.equal((await cloud.upkeep(later)).sealed, 1);
  assert.equal((await cloud.upkeep(later)).sealed, 1, "the other one, not skipped");
  assert.equal(receipts(r, one.key).length + receipts(r, two.key).length, 2);
  await r.close();
});

test("a restored station with many conversations away and some archives nowhere: every one found in one search, a bucket not searched again soon", async () => {
  const { r, bucket, cloud, cloudOf, at } = rig();
  const one = await archivedSession(r, "1700000000.000100");
  const two = await archivedSession(r, "1700000002.000100");
  const later = Math.max(r.session(one.key).archivedAt!, r.session(two.key).archivedAt!) + 16 * DAY_MS;
  at(later);
  assert.equal((await cloud.upkeep(later)).evicted, 2);
  // (seventy more away whose archives are nowhere, ahead of them in any order)
  const fake = r.store.db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, archived_at, cloud_evicted_at) VALUES (?, 'cl', 'thread', 'claude', 'cc', '/nowhere', ?, 1, 1, 1, 1)");
  for (let i = 0; i < 70; i++) fake.run(`aaa-${i}`, `tok-gone-${i}`);
  r.store.db.exec("DELETE FROM cloud_archives");
  const restored = cloudOf({ origin: "st-new", formerly: ["st"] });
  r.hub.cloudArchive = restored;
  await restored.chats([one.thread]);
  assert.equal(receipts(r, two.key).length, 1, "the other found in the same search");
  const lists = bucket.lists;
  await restored.chats([two.thread]);
  assert.equal(bucket.lists, lists, "found already: nothing listed");
  // A receipt lost again within the while: the bucket is not listed again, the read refused.
  r.store.db.exec("DELETE FROM cloud_archives");
  r.store.db.prepare("UPDATE threads SET cloud_evicted_at = 1 WHERE id = ?").run(two.thread);
  await assert.rejects(restored.chats([two.thread]));
  assert.equal(bucket.lists, lists, "not searched again so soon");
  at(later + 11 * 60_000);
  await restored.chats([two.thread]);
  assert.ok(bucket.lists > lists, "searched again after the while");
  await r.close();
});

test("a round that sealed all it may leaves the next conversation to be sealed for the next round, not passed over", async () => {
  const { r, cloudOf } = rig();
  const sessions = [await archivedSession(r, "1700000000.000100"), await archivedSession(r, "1700000002.000100"), await archivedSession(r, "1700000004.000100")];
  const cloud = cloudOf({ most: { seal: 1 } });
  const later = Math.max(...sessions.map((x) => r.session(x.key).archivedAt!)) + 2 * DAY_MS;
  for (let round = 1; round <= 3; round++) {
    assert.equal((await cloud.upkeep(later)).sealed, 1, `round ${round}`);
    assert.equal(sessions.filter((x) => receipts(r, x.key).length === 1).length, round);
  }
  await r.close();
});
