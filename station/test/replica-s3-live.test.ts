import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Fibers } from "../src/ops/fibers.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { ArchiveRead } from "../src/replica/archive-read.ts";
import { ArchiveWriter } from "../src/replica/archive-write.ts";
import { compressChunk } from "../src/replica/attachment.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { catalogAccess, type CatalogAccess } from "../src/replica/catalog-access.ts";
import { archiveManifest } from "../src/replica/catalog-bundles.ts";
import type { Manifest } from "../src/replica/cloud-archive.ts";
import { Copies } from "../src/replica/copies.ts";
import { sfb1Open, sfb1Seal } from "../src/replica/crypto.ts";
import type { Head } from "../src/replica/format.ts";
import { liveInventory, liveObjects } from "../src/replica/live-files.ts";
import { levelLive } from "../src/replica/live-publish.ts";
import { liveRoots, LiveView } from "../src/replica/live-roots.ts";
import { retireFormerLive } from "../src/replica/live-retire-former.ts";
import { liveOrigins, liveRestore } from "../src/replica/live-restore.ts";
import { readStreamBounded } from "../src/replica/manifest.ts";
import type { WorkPassed } from "../src/replica/runner.ts";
import { S3HttpError, S3Place } from "../src/replica/s3.ts";
import type { FencePin } from "../src/replica/s3-fence.ts";
import { Store } from "../src/store/store.ts";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const origin = "a".repeat(64);
const ws = "workspace";
const gen = "abc-01234567";
const batch = "0000000001-0000000002-8da28525.ndjson.zst";
const chat = Buffer.from("file");
const chunk = Buffer.from("chunk");
const head: Head = {
  v: 1, workspace: ws, gen, origin, name: "source", made: 123, to: 2, dataDir: "/example", runs: [{ from: 1, run: "run" }],
  files: { [digest(chat)]: chat.length }, transcriptFiles: { [digest(chunk)]: chunk.length },
  batches: [batch], chats: 1, messages: 2, bytes: 50,
};

function bucket(prefix = "b: backup", encryptionKey = "12".repeat(32)) {
  const place = new S3Place({
    id: "backup", name: "backup", endpoint: "https://example.com", region: "test", bucket: "example",
    prefix, forcePathStyle: true, accessKeyId: "test", secretAccessKey: "test",
    encryptionKey, includeTranscripts: true,
  });
  const { client } = place;
  const objects = new Map<string, Buffer>();
  const puts: string[] = [];
  let pin: FencePin | null = null;
  const access = (owner = origin): CatalogAccess => ({
    owner, formerly: owner !== origin, pin, check() {}, async save(p) { pin = p; }, replay() { return { async observe() {}, submit() {} }; },
  });
  const open = () => Catalog.open(client, ws, origin, access());
  const get = (key: string) => {
    const bytes = objects.get(key);
    if (!bytes) throw new S3HttpError(404, "missing");
    return bytes;
  };
  client.headObject = async key => objects.has(key) ? { size: get(key).length } : null;
  client.listPrefix = async (prefix) => [...objects.keys()].filter((k) => k.startsWith(prefix));
  client.putObject = async (key, bytes) => { objects.set(key, bytes); puts.push(key); };
  client.putStream = async (key, stream) => client.putObject(key, await readStreamBounded(stream, 4 << 20));
  client.getObject = async (key) => get(key);
  client.getObjectStream = async (key) => {
    const bytes = get(key);
    return (async function* () { yield bytes; })();
  };
  client.getVersioned = async (key) => ({ body: get(key), etag: digest(get(key)) });
  client.putConditional = async (key, bytes, tag) => {
    if ((objects.has(key) ? digest(get(key)) : null) !== tag) throw new S3HttpError(412, "conflict");
    await client.putObject(key, bytes);
    return digest(bytes);
  };
  client.getRange = async (key, offset, length) => {
    const bytes = get(key);
    const at = offset ?? bytes.length - length;
    return { body: bytes.subarray(at, at + length), total: bytes.length, etag: digest(bytes) };
  };
  client.deleteObjects = async (keys) => {
    for (const k of keys) objects.delete(k);
    return { deleted: [...keys], errors: [] };
  };
  return { open, place, objects, puts, access, client };
}

test("Live publishes partial and full heads, repairs a missing pack and retires only complete generations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, objects, puts, place, open } = bucket();
  for (const b of [chat, chunk]) await writeFile(join(dir, digest(b)), b);
  const own = {
    head,
    batch: async () => Buffer.from("zstd batch fixture"),
    sources: async (hashes: string[]) => new Map(hashes.map(h => [h, join(dir, h)])),
  };
  const partial: (boolean | undefined)[] = [];
  const publish = (h: Head, retire = false) => levelLive(client, { ...own, head: h }, open, retire, async () => {
    partial.push((await liveRestore(place, ws, origin, h.gen)).held.gens[0].head.partial);
  });
  assert.equal((await publish(head)).behind, false);
  assert.deepEqual(partial, [true]);
  assert.equal((await liveOrigins(place, ws))[0].heads[0].partial, undefined);
  const restore = await liveRestore(place, ws, origin, gen);
  for (const b of [chat, chunk]) assert.deepEqual(await readStreamBounded(await restore.stream(null, digest(b)), 100), b);
  const bundles = () => puts.filter(k => k.includes("/objects/bundle/"));
  assert.equal(bundles().length, 1);
  await publish(head);
  assert.equal(bundles().length, 1);
  // A positive HEAD does not prove that the bundle directory is authentic.
  const pack = objects.get(bundles()[0])!;
  const before = puts.length;
  objects.set(bundles()[0], Buffer.alloc(pack.length));
  await assert.rejects(publish(head));
  assert.equal(puts.length, before);
  objects.delete(bundles()[0]);
  await publish(head);
  assert.equal(bundles().length, 2);
  const catalog = await open();
  const key = (await catalog.get("c:" + digest(chunk)))!;
  assert.ok(objects.delete(key));
  await publish(head);
  const repaired = await liveRestore(place, ws, origin, gen);
  assert.deepEqual(await readStreamBounded(await repaired.stream(null, digest(chunk)), 100), chunk);
  const next = { ...head, gen: "abd-01234567" };
  await publish(next);
  assert.equal((await liveOrigins(place, ws))[0].heads.length, 2);
  await publish(next, true);
  assert.equal((await liveOrigins(place, ws))[0].heads.length, 1);
  await assert.rejects(liveRestore(place, ws, origin, gen));
  await assert.rejects(restore.check());
  const latest = await liveRestore(place, ws, origin, next.gen);
  assert.deepEqual(await readStreamBounded(await latest.stream(null, digest(chat)), 100), chat);
});

test("Live rejects a paused owner after takeover and never trusts a retired legacy head", async () => {
  const { open, client, objects, place, access } = bucket();
  const stale = await open();
  const view = new LiveView(client, ws, origin, stale);
  const old = view.base + "head/" + gen + ".enc";
  const seal = (v: number) => sfb1Seal(view.key, { ws, origin: view.tag, logicalPath: "head/" + gen }, Buffer.from(JSON.stringify({ ...head, v })));
  objects.set(old, seal(2));
  await assert.rejects(liveRoots(client, ws, origin, stale));
  objects.set(old, sfb1Seal(view.key, { ws, origin: view.tag, logicalPath: "head/" + gen },
    Buffer.from(JSON.stringify({ ...head, s3Logs: ["a".repeat(64)] }))));
  await assert.rejects(liveRestore(place, ws, origin, gen), /Unexpected v1/);
  objects.set(old, seal(1));
  const roots = await liveRoots(client, ws, origin, stale);
  assert.ok(roots.has(view.oldCas(digest(chunk))) && roots.has(view.oldFile(digest(chunk))) && roots.has(view.oldFile(digest(chat))));
  await stale.retireLegacy(old);
  const next = await Catalog.open(client, ws, origin, access("b".repeat(64)));
  await next.set("h:" + gen, "-");
  await next.commit([]);
  await assert.rejects(stale.commit([]));
  assert.ok(objects.has(old));
  assert.deepEqual(await liveOrigins(place, ws), []);
  await assert.rejects(liveRestore(place, ws, origin, gen));
});

test("Live stages the full authenticated ledger for an old head and refuses a concurrent change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, place, open } = bucket();
  await levelLive(client, {
    head: { ...head, files: {}, transcriptFiles: {} },
    batch: async () => Buffer.from("two chats"),
    sources: async () => new Map(),
  }, open, false, () => {});
  const old = await liveRestore(place, ws, origin, gen);
  assert.equal(await old.filter(dir), undefined);
  const writer = await open();
  const sessionTag = writer.fence.sessionTag("chat:deleted", 1);
  await writer.commit([{ sessionTag, deletedAt: 2, archiveId: null }]);
  await assert.rejects(old.check(), /changed/);
  assert.equal(await old.changed(), true);
  const fresh = await liveRestore(place, ws, origin, gen);
  const filter = await fresh.filter(dir);
  await fresh.check();
  assert.ok(filter);
  assert.equal(filter.pages, 1);
  assert.equal(filter.target, client.target.id);
  assert.equal(filter.digest, digest(Buffer.from(filter.ledger + "\n" + sessionTag)));
  assert.equal(await readFile(join(dir, "live-0"), "utf8"), sessionTag);
  assert.notEqual(writer.fence.sessionTag("chat:deleted", 3), sessionTag);
  assert.deepEqual(await readStreamBounded(await fresh.stream(gen, batch), 100), Buffer.from("two chats"));
});

test("Live keeps the deletion ledger when the archive compacts bundles after a new publication", async () => {
  const { client, open, place } = bucket();
  const writer = await open();
  await writer.commit([{ sessionTag: writer.fence.sessionTag("chat:deleted", 1), deletedAt: 2, archiveId: null }]);
  await levelLive(client, {
    head: { ...head, files: {}, transcriptFiles: {} },
    batch: async () => Buffer.from("survivor"),
    sources: async () => new Map(),
  }, open, true, () => {});
  const cat = await open();
  await cat.bundles.compact(3, true);
  assert.ok(cat.ledger);
  assert.equal(await cat.get("g:" + gen), cat.ledger);
  assert.equal((await cat.entries("d:")).length, 0);
  const fresh = await liveRestore(place, ws, origin, gen);
  assert.deepEqual(await readStreamBounded(await fresh.stream(gen, batch), 100), Buffer.from("survivor"));
});

test("Live limits listings and checks all unresolved names after a truncated page", async () => {
  const { client, objects } = bucket();
  const names = Array.from({ length: 32 }, (_, i) => "cas/" + i);
  for (const key of names.slice(0, -1)) objects.set(key, chunk);
  let pages = 0, heads = 0;
  const headObject = client.headObject.bind(client);
  client.headObject = async key => { heads++; return headObject(key); };
  client.listPrefixPages = async (prefix, take) => {
    assert.equal(prefix, "cas/");
    while (pages < 3) if (!take(["cas/unrelated", names[pages++]!])) return false;
    throw new Error("too many pages");
  };
  const held = await liveObjects(client, "cas/", [...names, names[3]!]);
  assert.deepEqual(held, new Set(names.slice(0, -1)));
  assert.deepEqual([pages, heads], [2, 30]);
  client.headObject = async () => ({ size: 0 });
  await assert.rejects(liveObjects(client, "cas/", [names[0]!]), /size/);
  client.headObject = async () => { throw new Error("offline"); };
  await assert.rejects(liveObjects(client, "cas/", [names[0]!]), /offline/);
});

test("Live skips empty inventories and rejects a damaged catalog leaf before publication", async () => {
  const { client, open, objects, puts } = bucket();
  const cat = await open();
  const hash = digest(chunk);
  const key = cat.allocate("cas");
  await cat.uploaded(key, await client.putTracked(key, chunk));
  await cat.set("c:" + hash, key);
  await cat.commit([]);
  const current = await open();
  const view = new LiveView(client, ws, origin, current);
  const before = puts.length;
  let reads = 0;
  const get = client.getObject.bind(client);
  client.getObject = async (key, max) => { reads++; return get(key, max); };
  client.headObject = async () => { throw new Error("unexpected HEAD"); };
  client.listPrefix = async () => { throw new Error("unexpected LIST"); };
  client.listPrefixPages = async () => { throw new Error("unexpected page"); };
  for (const [key, bytes] of objects) if (key.includes("/idx/")) objects.set(key, Buffer.alloc(bytes.length));
  assert.equal((await liveInventory(view, new Set())).present.size, 0);
  assert.equal(reads, 0);
  await assert.rejects(liveInventory(view, new Set([hash])), /Invalid backup catalog/);
  assert.equal(reads, 1);
  assert.equal(puts.length, before);
});

async function v1Attachment(withMeta = false) {
  const b = bucket();
  const { client, objects, open, place } = b;
  const view = new LiveView(client, ws, origin, await Catalog.open(client, ws, origin, null));
  const hash = digest(chat);
  const file = withMeta ? view.oldCas(hash) : view.oldFile(hash);
  const old = view.base + "head/" + gen + ".enc";
  const seal = (data: Buffer) => sfb1Seal(view.key, { ws, origin, logicalPath: (withMeta ? "cas/" : "files/") + hash }, data);
  const original: Head = { ...head, transcriptFiles: {} };
  if (withMeta) original.fileMeta = { [hash]: {
    codec: "raw", origSha256: hash, storedSha256: hash, origSize: chat.length, storedSize: chat.length,
  } };
  objects.set(file, seal(chat));
  objects.set(old, sfb1Seal(view.key, { ws, origin: view.tag, logicalPath: "head/" + gen }, Buffer.from(JSON.stringify(original))));
  const next = { ...original, to: 3, batches: [batch, "0000000003-0000000003-8da28525.ndjson.zst"] };
  const gets: string[] = [];
  const get = client.getObjectStream;
  client.getObjectStream = async key => { gets.push(key); return get(key); };
  const publish = async (h: Head, retire = false, known?: import("../src/replica/places.ts").Known) => {
    const result = await levelLive(client, {
      head: h, batch: async () => Buffer.from("log"), sources: async () => new Map(),
    }, open, retire, () => {}, known);
    assert.equal(result.behind, false);
    return result;
  };
  const read = async (g: string) => readStreamBounded(await (await liveRestore(place, ws, origin, g)).stream(null, hash), 100);
  return { ...b, hash, file, old, seal, original, next, gets, publish, read };
}

test("Live imports a missing local v1 attachment once and reuses it on append", async () => {
  const { publish, next, read, open, file, old, hash, gets, objects, puts, place } = await v1Attachment();
  const first = await publish(next);
  assert.equal(first.missing, 0);
  assert.deepEqual(gets, [file]);
  assert.ok(!objects.has(file) && !objects.has(old));
  const cat = await open();
  const key = await cat.get("c:" + hash);
  assert.ok(key?.includes("/objects/cas/") && await cat.get("p:" + key));
  const restored = await liveRestore(place, ws, origin, gen);
  assert.deepEqual(restored.held.gens[0].head.fileMeta?.[hash], {
    codec: "raw", origSha256: hash, storedSha256: hash, origSize: chat.length, storedSize: chat.length,
  });
  assert.deepEqual(await read(gen), chat);
  gets.length = 0;
  const more = { ...next, to: 4, batches: [...next.batches, "0000000004-0000000004-8da28525.ndjson.zst"] };
  const second = await publish(more, false, first.known);
  assert.equal(second.missing, 0);
  const last = { ...more, to: 5, batches: [...more.batches, "0000000005-0000000005-8da28525.ndjson.zst"] };
  assert.equal((await publish(last, false, second.known)).missing, 0);
  assert.deepEqual(gets, []);
  assert.deepEqual(puts.filter(k => k.includes("/objects/cas/")), [key]);
  assert.deepEqual(await read(gen), chat);
});

test("Live shares an attachment from another visible v1 generation until the last reference goes", async () => {
  const { publish, next, read, open, file, hash, gets, objects, puts } = await v1Attachment();
  const a = { ...next, gen: "abd-01234567" };
  const b = { ...next, gen: "abe-01234567" };
  assert.equal((await publish(a)).missing, 0);
  const key = await (await open()).get("c:" + hash);
  assert.ok(key && objects.has(key));
  assert.equal((await publish(b)).missing, 0);
  assert.deepEqual(gets, [file]);
  assert.deepEqual(puts.filter(k => k.includes("/objects/cas/")), [key]);
  for (const g of [gen, a.gen, b.gen]) assert.deepEqual(await read(g), chat);
  await publish(b, true);
  assert.ok(!objects.has(file) && objects.has(key));
  await assert.rejects(read(gen), /retired/);
  await assert.rejects(read(a.gen), /retired/);
  assert.deepEqual(await read(b.gen), chat);
  await publish({ ...b, to: 4, files: {} });
  assert.ok(!objects.has(key));
  assert.equal(await (await open()).get("c:" + hash), null);
});

test("Live limits v1 imports to matching attachment references in visible heads", async () => {
  for (const mode of ["missing", "retired", "size", "removed", "transcript"]) {
    const { publish, next, file, old, hash, gets, objects, open } = await v1Attachment();
    if (mode === "missing") objects.delete(file);
    if (mode === "retired") {
      const cat = await open();
      await cat.set("h:" + gen, "-");
      await cat.commit([]);
      next.gen = "abd-01234567";
    }
    if (mode === "transcript") {
      await assert.rejects(publish({ ...next, transcriptFiles: next.files }), /Missing local transcript/);
      assert.ok(objects.has(old));
    } else {
      if (mode === "size") next.files = { [hash]: chat.length + 1 };
      if (mode === "removed") next.files = {};
      assert.equal((await publish(next)).missing, mode === "removed" ? 0 : 1, mode);
    }
    assert.deepEqual(gets, mode === "missing" ? [file] : [], mode);
  }
});

test("Live rejects a changed CAS object before it replaces a v1 attachment", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "local");
  await writeFile(path, chat);
  for (const mode of ["local", "missing", "metadata", "bundle"]) {
    const { client, open, objects, next, hash, file, old, gets, read } = await v1Attachment(mode === "metadata");
    const cat = await open();
    if (mode === "bundle") {
      await cat.stageSmall(hash, chat.length, "", async () => chat);
    } else {
      const key = cat.allocate("cas");
      const bytes = sfb1Seal(cat.key, { ws, origin, logicalPath: "cas/" + hash }, chat);
      await cat.uploaded(key, await client.putTracked(key, bytes));
      await cat.set("c:" + hash, key);
    }
    await cat.commit([]);
    const key = [...objects.keys()].find(k => k.includes(mode === "bundle" ? "/objects/bundle/" : "/objects/cas/"))!;
    // Leave the size and the bundle directory intact.
    const changed = Buffer.from(objects.get(key)!);
    changed[0] ^= 1;
    objects.set(key, changed);
    const before = objects.get(old);
    await assert.rejects(levelLive(client, {
      head: next, batch: async () => chat,
      sources: async () => mode === "local" ? new Map([[hash, path]]) : new Map(),
    }, open, false, () => {}), /Invalid archive object proof/, mode);
    assert.deepEqual(gets, []);
    assert.deepEqual(objects.get(old), before);
    assert.ok(objects.has(file));
    assert.deepEqual(await read(gen), chat);
  }
});

test("Live keeps the v1 head on read, integrity and upload errors", async () => {
  for (const fault of ["403", "503", "seal", "hash", "long", "short", "PUT 404", "PUT ENOENT"]) {
    const { client, place, next, original, old, file, seal, objects, publish, read } = await v1Attachment();
    const before = objects.get(old)!;
    const bytes = objects.get(file)!;
    const get = client.getObjectStream;
    if (fault === "403" || fault === "503") client.getObjectStream = async () => { throw new S3HttpError(Number(fault), fault); };
    if (fault === "seal") objects.set(file, Buffer.alloc(bytes.length));
    if (fault === "hash") objects.set(file, seal(Buffer.from("fail")));
    if (fault === "long") objects.set(file, seal(chunk));
    if (fault === "short") objects.set(file, seal(chat.subarray(1)));
    if (fault === "PUT 404") client.putStream = async () => { throw new S3HttpError(404, fault); };
    if (fault === "PUT ENOENT") client.putStream = async () => { throw Object.assign(new Error(fault), { code: "ENOENT" }); };
    const expected = fault === "seal" ? /SFB1/ : ["long", "short", "hash"].includes(fault) ? /Invalid S3 attachment/ : new RegExp(fault);
    await assert.rejects(publish(next), expected, fault);
    assert.deepEqual(objects.get(old), before);
    assert.ok(objects.has(file));
    assert.deepEqual((await liveRestore(place, ws, origin, gen)).held.gens[0].head, original);
    client.getObjectStream = get;
    objects.set(file, bytes);
    assert.deepEqual(await read(gen), chat);
  }
});

// From level and S3Place at 261e9871c9. Only the object transport was in memory.
test("Live restores a v1 transcript with one GET per chunk and retires the old objects", async () => {
  const { open, client, objects, place } = bucket("stillfail-backup", "11".repeat(32));
  const fixture = JSON.parse(await readFile(new URL("fixtures/live-v1.json", import.meta.url), "utf8")) as Record<string, string>;
  for (const [k, b] of Object.entries(fixture)) objects.set(k, Buffer.from(b, "base64"));
  const restored = await liveRestore(place, ws, origin, gen);
  const cat = await Catalog.open(client, ws, origin, null);
  const view = new LiveView(client, ws, origin, cat);
  const gets: string[] = [];
  const get = client.getObjectStream;
  client.getObjectStream = async key => { gets.push(key); return get(key); };
  const read = async (name: string) => readStreamBounded(await restored.stream(null, name), 100);
  for (const hash of restored.held.files) assert.equal(digest(await read(hash)), hash);
  assert.equal(restored.held.files.length, 3);
  const chunks = [...gets];
  assert.deepEqual(await read(digest(chat)), chat);
  assert.equal((await readStreamBounded(await restored.stream(gen, batch), 100)).toString(), "log");
  await restored.check();

  const hash = restored.held.files[0]!;
  const data = await read(hash);
  const old = view.oldFile(hash);
  const stored = view.oldCas(hash);
  objects.set(stored, sfb1Seal(view.key, { ws, origin, logicalPath: "cas/" + hash }, data));
  const saved = objects.get(old)!;
  objects.delete(old);
  gets.length = 0;
  assert.deepEqual(await read(hash), data);
  const fallback = [...gets];
  objects.set(old, Buffer.alloc(20));
  gets.length = 0;
  await assert.rejects(read(hash));
  assert.deepEqual(gets, [old]);
  objects.set(old, saved);
  objects.delete(stored);

  for (const at of [1, 86_400_002]) {
    const c = await open();
    const keep = await c.sweep(at);
    assert.ok(keep.has(view.base + "log/" + gen + "/" + batch + ".enc"));
    await c.commit([]);
    for (const key of Object.keys(fixture)) assert.ok(objects.has(key), key);
  }
  const next = { ...head, gen: "abd-01234567", made: 124, to: 3, files: {}, transcriptFiles: {}, batches: [] };
  const result = await levelLive(client, { head: next, batch: async () => assert.fail(), sources: async () => new Map() },
    open, true, () => {});
  assert.equal(result.behind, false);
  for (const k of Object.keys(fixture)) assert.ok(!objects.has(k), k);
  await assert.rejects(liveRestore(place, ws, origin, gen));
  assert.deepEqual(chunks, restored.held.files.map(h => view.oldFile(h)));
  assert.deepEqual(fallback, [old, stored]);
});

test("Live checks only log objects that the catalog can reuse", async () => {
  const { client, objects, place, open, puts } = bucket();
  const list = client.listPrefix, check = client.headObject;
  let lists = 0, checks = 0;
  client.listPrefix = async prefix => {
    if (prefix.endsWith("/objects/log/")) lists++;
    return list(prefix);
  };
  client.headObject = async key => {
    if (key.includes("/objects/log/")) checks++;
    return check(key);
  };
  const run = async (to: number, batches: string[], expectedLists: number, expectedChecks: number) => {
    lists = checks = 0;
    const result = await levelLive(client, {
      head: { ...head, to, batches, files: {}, transcriptFiles: {}, chats: batches.length ? 1 : 0, messages: batches.length },
      batch: async name => Buffer.from(name), sources: async () => new Map(),
    }, open, false, () => {});
    assert.ok(!result.behind);
    assert.deepEqual([lists, checks], [expectedLists, expectedChecks]);
    const restored = await liveRestore(place, ws, origin, gen);
    assert.equal(restored.held.gens[0]!.head.to, to);
    assert.deepEqual(restored.held.gens[0]!.batches, batches);
    for (const name of batches) assert.deepEqual(await readStreamBounded(await restored.stream(gen, name), 100), Buffer.from(name));
  };
  const second = "0000000003-0000000003-8da28525.ndjson.zst";
  const third = "0000000004-0000000004-8da28525.ndjson.zst";
  const tail = "0000000003-0000000005-8da28525.ndjson.zst";
  const fold = "0000000001-0000000006-8da28525.ndjson.zst";
  const last = "0000000007-0000000007-8da28525.ndjson.zst";
  const all = "0000000001-0000000008-8da28525.ndjson.zst";
  const next = "0000000009-0000000009-8da28525.ndjson.zst";
  await run(2, [batch], 0, 0);
  await run(2, [batch], 0, 1);
  const firstLog = async () => (await new LiveView(client, ws, origin, await open()).all()).get(gen)!.logs.get(batch)!;
  const first = await firstLog();
  const before = puts.length;
  const counted = client.headObject;
  client.headObject = async () => { throw new S3HttpError(403, "refused"); };
  await assert.rejects(run(2, [batch], 0, 1), /refused/);
  client.headObject = counted;
  objects.set(first, Buffer.alloc(0));
  await assert.rejects(run(2, [batch], 0, 1), /Invalid S3 object size/);
  assert.equal(puts.length, before);
  assert.ok(objects.delete(first));
  await run(2, [batch], 0, 1);
  await run(3, [batch, second], 0, 1);
  await run(4, [batch, second, third], 1, 0);
  assert.ok(objects.delete(await firstLog()));
  await run(4, [batch, second, third], 1, 0);
  await run(5, [batch, tail], 0, 1);
  await run(6, [fold], 0, 0);
  await run(7, [fold, last], 0, 1);
  await run(9, [all, next], 0, 0);
  await run(10, [], 0, 0);
});

test("Live reuses only the common prefix when a hot tail shrinks or changes in place", async () => {
  const { client, objects, open, place, puts } = bucket();
  const second = "0000000003-0000000003-8da28525.ndjson.zst";
  const third = "0000000004-0000000004-8da28525.ndjson.zst";
  const fold = "0000000003-0000000005-8da28525.ndjson.zst";
  const tail = "0000000003-0000000006-8da28525.ndjson.zst";
  let known: import("../src/replica/places.ts").Known | null = null;
  const list = client.listPrefix, check = client.headObject;
  let probes = 0;
  client.listPrefix = async p => { probes++; return list(p); };
  client.headObject = async p => { probes++; return check(p); };
  const run = async (to: number, batches: string[], bytes: number, warm: boolean) => {
    probes = 0;
    const before = puts.length;
    const result = await levelLive(client, {
      head: { ...head, to, batches, bytes, files: {}, transcriptFiles: {} },
      sources: async () => new Map(), batch: async name => Buffer.from(name),
    }, open, false, () => {}, known);
    assert.ok(!result.behind);
    known = result.known;
    assert.equal(probes === 0, warm);
    const sent = puts.slice(before);
    assert.equal(sent.filter(p => p.includes("/idx/")).length, 1);
    const reader = await liveRestore(place, ws, origin, gen);
    assert.ok(!Object.hasOwn(reader.held.gens[0].head, "s3Logs"));
    assert.deepEqual(reader.held.gens[0].batches, batches);
    for (const name of batches) assert.equal((await readStreamBounded(await reader.stream(gen, name), 100)).toString(), name);
    await reader.check();
    return sent.filter(p => p.includes("/objects/log/"));
  };
  const first = await run(4, [batch, second, third], 500, false);
  assert.equal(first.length, 3);
  const next = await run(5, [batch, fold], 100, true);
  assert.equal(next.length, 1);
  assert.ok(objects.has(first[0]) && !objects.has(first[1]) && !objects.has(first[2]));
  const last = await run(6, [batch, tail], 90, true);
  assert.equal(last.length, 1);
  assert.ok(objects.has(first[0]) && !objects.has(next[0]) && objects.has(last[0]));
  assert.equal(puts.filter(k => k.endsWith("/origin.enc")).length, 1);
  await assert.rejects(run(6, [batch, fold], 90, false), /Conflicting S3 copy head/);
  assert.ok(objects.delete(first[0]));
  assert.equal((await run(6, [batch, tail], 90, false)).length, 1);
  await assert.rejects(run(7, [batch, batch], 90, false), /Invalid S3 copy batches/);
});

test("Live repairs a lost prefix when a new attachment is missing", async () => {
  const { client, objects, open, place, puts } = bucket();
  const own = { batch: async (name: string) => Buffer.from(name), sources: async () => new Map<string, string>() };
  const first = await levelLive(client, { ...own, head: { ...head, files: {}, transcriptFiles: {} } }, open, false, () => {});
  assert.ok(!first.behind);
  assert.ok(objects.delete(puts.find(k => k.includes("/objects/log/"))!));
  const second = "0000000003-0000000003-8da28525.ndjson.zst";
  const next = await levelLive(client, {
    ...own, head: { ...head, to: 3, messages: 3, batches: [batch, second], transcriptFiles: {} },
  }, open, false, () => {}, first.known);
  assert.ok(!next.behind);
  assert.equal(next.missing, 1);
  const reader = await liveRestore(place, ws, origin, gen);
  for (const name of [batch, second]) {
    assert.equal((await readStreamBounded(await reader.stream(gen, name), 100)).toString(), name);
  }
  await reader.check();
});

test("Live checks retained generations and never guesses the logs of an unreadable head", async () => {
  const newer = "abd-01234567";
  for (const fault of ["shared", "gone", "unreadable"]) {
    const { client, objects, open, place } = bucket();
    const run = (g: string, retire = false) => levelLive(client, {
      head: { ...head, gen: g, files: {}, transcriptFiles: {} },
      batch: async () => Buffer.from(g), sources: async () => new Map(),
    }, open, retire, () => {});
    await run(gen);
    await run(newer);
    const view = new LiveView(client, ws, origin, await open());
    const heads = await view.all();
    const a = heads.get(gen)!;
    const b = heads.get(newer)!;
    const path = a.logs.get(batch)!;
    assert.notEqual(path, b.logs.get(batch));
    if (fault === "gone") objects.delete(path);
    if (fault === "unreadable") objects.set(a.key, chunk);
    if (fault === "shared") {
      const s3Logs = [b.logs.get(batch)!.slice(-68, -4)];
      objects.set(a.key, sfb1Seal(view.key, { ws, origin: view.tag, logicalPath: "head/" + gen },
        Buffer.from(JSON.stringify({ ...a.head, s3Logs }))));
    }
    const before = [...objects.keys()];
    if (fault === "shared") await assert.rejects(liveOrigins(place, ws), /Duplicate S3 copy log/);
    await assert.rejects(run(newer), fault);
    await assert.rejects((await open()).sweep(1), fault);
    assert.deepEqual([...objects.keys()], before);
    const restored = await liveRestore(place, ws, origin, newer);
    assert.equal((await readStreamBounded(await restored.stream(newer, batch), 100)).toString(), newer);
    if (fault === "gone") {
      assert.equal((await run(newer, true)).behind, false);
      await assert.rejects(liveRestore(place, ws, origin, gen), /retired/);
      assert.ok(objects.has(b.logs.get(batch)!));
    } else {
      await assert.rejects(run(newer, true), fault);
      assert.deepEqual([...objects.keys()], before);
    }
  }
});

test("Live checks the inventory after a failed append, repeat, deletion or changed fence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-append-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, objects, puts, open, place } = bucket();
  for (const b of [chat, chunk]) await writeFile(join(dir, digest(b)), b);
  let lists = 0, checks = 0;
  const list = client.listPrefix, check = client.headObject;
  client.listPrefix = async (prefix) => { lists++; return list(prefix); };
  client.headObject = async (key) => { checks++; return check(key); };
  let known: import("../src/replica/places.ts").Known | null = null;
  let h = head;
  const append = () => {
    const to = h.to + 1;
    const id = String(to).padStart(10, "0");
    h = { ...h, to, messages: to, batches: [...h.batches, id + "-" + id + "-8da28525.ndjson.zst"] };
  };
  const sync = async (warm: boolean, watermark: number | null = 0, retire = false) => {
    lists = checks = 0;
    const result = await levelLive(client, {
      head: h, batch: async (name) => Buffer.from(name),
      sources: async hashes => new Map(hashes.map(hash => [hash, join(dir, hash)])),
    }, open, retire, () => {}, known, watermark);
    assert.ok(!result.behind);
    known = result.known;
    assert.equal(lists === 0, warm);
    if (warm) assert.equal(checks, 0);
  };
  await sync(false);
  append();
  await sync(true);
  append();
  const put = client.putObject;
  client.putObject = async () => { throw new Error("lost reply"); };
  await assert.rejects(sync(true), /lost reply/);
  client.putObject = put;
  const first = puts.find(k => k.includes("/objects/log/"))!;
  assert.ok(objects.delete(first));
  await sync(false);
  const restored = await liveRestore(place, ws, origin, gen);
  assert.equal((await readStreamBounded(await restored.stream(gen, batch), 100)).toString(), batch);
  await sync(false);
  append();
  const gc = await open();
  await gc.commit([]);
  await sync(false);
  append();
  await sync(false, null);
  append();
  await sync(false);
  append();
  await sync(false, 1);
  append();
  await sync(true, 1);
  append();
  h = { ...h, transcriptFiles: {} };
  await sync(false, 1);
  append();
  await sync(false, 1, true);
  append();
  await sync(false, 1);
  append();
  const key = (await (await open()).get("h:" + gen))!;
  objects.set(key, Buffer.from("invalid head"));
  const before = puts.length;
  await assert.rejects(sync(true, 1));
  assert.equal(puts.length, before);
});

test("Live packs only new small transcript chunks and repairs both members of a lost bundle", async t => {
  const dir = await mkdtemp(join(tmpdir(), "live-chunks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, objects, open, place } = bucket();
  const first = digest(chunk);
  const other = Buffer.from("a longer transcript chunk");
  const boundary = Buffer.alloc(512 << 10);
  const last = Buffer.from("only one more");
  for (const b of [chunk, other, boundary, last]) await writeFile(join(dir, digest(b)), b);
  const publish = async (parts: Buffer[], to = 2, known?: import("../src/replica/places.ts").Known) => {
    const transcriptFiles = Object.fromEntries(parts.map(b => [digest(b), b.length]));
    const batches = to === 3 ? [batch, "0000000003-0000000003-8da28525.ndjson.zst"] : [batch];
    const result = await levelLive(client, {
      head: { ...head, files: {}, transcriptFiles, batches, to },
      batch: async name => Buffer.from(name),
      sources: async hashes => new Map(hashes.map(hash => [hash, join(dir, hash)])),
    }, open, false, () => {}, known);
    assert.ok(!result.behind);
    return result.known;
  };
  const pack = async () => {
    const cat = await open();
    const locator = await cat.get("b:s:" + first);
    assert.ok(locator);
    assert.equal(await cat.get("b:s:" + digest(other)), locator);
    for (const b of [chunk, other]) {
      assert.equal(await cat.get("c:" + digest(b)), "b:s:" + digest(b));
      assert.deepEqual(await cat.readSmall("b:s:" + digest(b)), b);
    }
    return cat.base + "/objects/bundle/" + locator.slice(0, 64) + ".enc";
  };
  await publish([chunk, boundary]);
  const initial = await open();
  for (const b of [chunk, boundary]) assert.match((await initial.get("c:" + digest(b)))!, /\/objects\/cas\//);
  // Request two missing chunks, one of which used to have its own object.
  assert.ok(objects.delete((await initial.get("c:" + first))!));
  const parts = [chunk, other, boundary];
  await publish(parts);
  const lost = await pack();
  assert.ok(objects.delete(lost));
  const known = await publish(parts);
  const repaired = await pack();
  assert.notEqual(repaired, lost);
  await publish([...parts, last], 3, known);
  assert.match((await (await open()).get("c:" + digest(last)))!, /\/objects\/cas\//);
  assert.equal(await pack(), repaired);

  // Drop only the smaller member. The surviving chunk moves when the bundle expires.
  await publish([other, boundary, last], 3);
  const cat = await open();
  assert.equal(await cat.get("c:" + first), null);
  const dirty = await cat.entries("d:");
  assert.equal(dirty.length, 1);
  const due = Number(dirty[0]![1].split(" ")[0]) + 20 * 3600_000;
  assert.equal(await cat.bundles.due(due - 1, false), false);
  assert.equal(await cat.bundles.due(due, false), true);
  await cat.bundles.compact(due, false);
  await cat.commit([], due);
  assert.ok(!objects.has(repaired));
  const restored = await liveRestore(place, ws, origin, gen);
  assert.deepEqual(await readStreamBounded(await restored.stream(null, digest(other)), 100), other);
  await restored.check();
});

test("Archive reuses a Live bundle when full transcript chunks compress below the limit", { skip: !pionBinary() }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "live-stored-"));
  const store = Store.open(":memory:");
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const { client, open, puts } = bucket();
  const raw = [Buffer.alloc(4 << 20, 1), Buffer.alloc(4 << 20, 2)];
  const stored = await Promise.all(raw.map(compressChunk));
  const transcriptFiles: Record<string, number> = {};
  for (const b of stored) {
    assert.ok(b.length < 512 << 10);
    transcriptFiles[digest(b)] = b.length;
    await writeFile(join(dir, digest(b)), b);
  }
  const result = await levelLive(client, {
    head: { ...head, files: {}, transcriptFiles }, batch: async name => Buffer.from(name),
    sources: async hashes => new Map(hashes.map(hash => [hash, join(dir, hash)])),
  }, open, false, () => {});
  assert.ok(!result.behind);
  const path = join(dir, "session.jsonl");
  await writeFile(path, Buffer.concat(raw));
  const cat = await open();
  const writer = new ArchiveWriter(cat, store, () => {});
  const file = await writer.transcript(dir, "session", path);
  assert.deepEqual(file.chunks.map(c => c.key), stored.map(b => "c:" + digest(b)));
  for (const b of stored) assert.equal(await cat.get("c:" + digest(b)), "b:s:" + digest(b));
  assert.equal(puts.filter(k => k.includes("/objects/bundle/")).length, 1);
  assert.equal(puts.filter(k => k.includes("/objects/cas/")).length, 0);
});

test("Live sweep keeps every generation and cold object, and retries a missing deletion acknowledgement", async () => {
  const { client, open, objects, place } = bucket();
  const gens = [gen, "abd-01234567"];
  for (const g of gens) {
    await levelLive(client, {
      head: { ...head, gen: g, files: {}, transcriptFiles: {} },
      batch: async () => Buffer.from(g), sources: async () => new Map(),
    }, open, false, () => {});
  }
  const cat = await open();
  const pageCount = () => [...objects.keys()].filter(k => k.includes("/idx/")).length;
  assert.equal(pageCount(), 1); // Only the root.
  const cold = cat.allocate("cas");
  await cat.uploaded(cold, await client.putTracked(cold, chunk));
  await cat.set("a:one", "manifest");
  const noise = createHash("shake256", { outputLength: 48_000 }).update("catalog").digest("base64");
  await cat.set("k", noise);
  await cat.set("c:" + digest(chunk), cold);
  await cat.commit([]);
  assert.equal(pageCount(), 2); // One root and a shared leaf.
  const shrink = await open();
  assert.equal(await shrink.get("k"), noise);
  await shrink.set("k", null);
  await shrink.commit([]);
  assert.equal(pageCount(), 2);
  const orphan = cat.base + "/objects/log/" + "9".repeat(64) + ".enc";
  objects.set(orphan, chat);
  const first = await open();
  assert.deepEqual(await first.entries("p:"), [["p:" + cold, [chunk.length, digest(chunk), "-"].join(" ")]]);
  await first.sweep(1);
  await first.commit([]);
  assert.ok(objects.has(orphan));
  const later = await open();
  await later.sweep(86_400_002);
  const erase = client.deleteObjects;
  client.deleteObjects = keys => erase(keys.filter(k => k !== orphan));
  await assert.rejects(later.commit([]), /Invalid backup catalog/);
  assert.equal(later.committedHash, null);
  assert.ok(objects.has(orphan));
  client.deleteObjects = erase;
  await (await open()).commit([]);
  assert.ok(!objects.has(orphan));
  assert.deepEqual(objects.get(cold), chunk);
  for (const g of gens) {
    const r = await liveRestore(place, ws, origin, g);
    assert.equal((await readStreamBounded(await r.stream(g, batch), 100)).toString(), g);
  }
});

test("Live sweep refuses an incomplete or unknown log set before garbage collection", async () => {
  for (const fault of ["unlisted", "absent", "missing", "extra", "wrong path", "head", "unknown", "old head",
    "uppercase", "duplicate batch", "duplicate log", "non-string", "non-array", "gone"]) {
    const { client, open, objects } = bucket();
    await levelLive(client, {
      head: { ...head, files: {}, transcriptFiles: {} },
      batch: async () => chat, sources: async () => new Map(),
    }, open, false, () => {});
    const first = await open();
    const orphan = first.base + "/objects/log/" + "9".repeat(64) + ".enc";
    objects.set(orphan, chat);
    await first.sweep(1);
    await first.commit([]);
    const c = await open();
    const view = new LiveView(client, ws, origin, c);
    const key = (await c.get("h:" + gen))!;
    const ctx = { ws, origin: view.tag, logicalPath: "head/" + gen };
    const wire = JSON.parse(sfb1Open(view.key, ctx, objects.get(key)!).toString());
    const path = c.base + "/objects/log/" + wire.s3Logs[0] + ".enc";
    assert.ok(objects.has(path));
    if (fault === "unlisted") {
      const list = client.listPrefix;
      client.listPrefix = async prefix => (await list(prefix)).filter(k => k !== path);
    }
    if (fault === "absent") delete wire.s3Logs;
    if (fault === "missing") wire.s3Logs.pop();
    if (fault === "extra") wire.s3Logs.push("9".repeat(64));
    if (fault === "wrong path") wire.s3Logs[0] = key;
    if (fault === "uppercase") wire.s3Logs[0] = "A".repeat(64);
    if (fault === "non-string") wire.s3Logs[0] = [wire.s3Logs[0]];
    if (fault === "non-array") wire.s3Logs = wire.s3Logs[0];
    if (fault.startsWith("duplicate")) {
      wire.batches.push(fault === "duplicate batch" ? batch : "0000000003-0000000003-8da28525.ndjson.zst");
      wire.s3Logs.push(fault === "duplicate log" ? wire.s3Logs[0] : "9".repeat(64));
    }
    objects.set(key, sfb1Seal(view.key, ctx, Buffer.from(JSON.stringify(wire))));
    if (fault === "gone") objects.delete(path);
    if (fault === "head") objects.set(key, chunk);
    if (fault === "unknown") objects.set(c.base + "/objects/log/unknown", chunk);
    if (fault === "old head") objects.set(new LiveView(client, ws, origin, c).base + "head/unknown", chunk);
    const before = [...objects.keys()];
    await assert.rejects((await open()).sweep(86_400_002), fault);
    assert.deepEqual([...objects.keys()], before);
  }
});

test("former Live root retires only after a full successor backup and keeps cold archive bytes", async t => {
  for (const mode of ["exclusive", "shared", "legacy", "partial", "missing", "unclaimed", "other workspace", "newer", "same generation", "legacy update"]) {
    await t.test(mode, async () => {
      const dir = await mkdtemp(join(tmpdir(), "former-live-"));
      const store = Store.open(join(dir, "stillfail.db"));
      try {
        await mkdir(join(dir, "replica"));
        const { client, place, objects } = bucket();
        const owner = "b".repeat(64);
        client.target.includeTranscripts = false;
        const backup = () => ({ mode: "manual" as const, s3: [client.target], stations: [], acceptOthers: true,
          uploadMbps: 8, evictArchivedAfterDays: 15 });
        const open = (w: string, o: string, holder = o) =>
          Catalog.open(client, w, o, catalogAccess(store, client.target, w, o, holder, holder === o ? [] : [o], backup));
        const payload = Buffer.alloc(588 * 1024, 29);
        const hash = digest(payload);
        const path = join(dir, "attachment");
        await writeFile(path, payload);
        const original = { ...head, files: { [hash]: payload.length }, transcriptFiles: {} };
        const own = { batch: async () => Buffer.from("synthetic batch"), sources: async () => new Map([[hash, path]]) };
        const publishA = (h: Head) => levelLive(client, { ...own, head: h }, () => open(ws, origin), false, () => {});
        if (mode === "legacy" || mode === "legacy update") {
          const legacy = new LiveView(client, ws, origin, await Catalog.open(client, ws, origin, null));
          objects.set(legacy.base + "head/" + gen + ".enc",
            sfb1Seal(legacy.key, { ws, origin: legacy.tag, logicalPath: "head/" + gen }, Buffer.from(JSON.stringify(original))));
          objects.set(legacy.base + "log/" + gen + "/" + batch + ".enc",
            sfb1Seal(legacy.key, { ws, origin, logicalPath: "log/" + gen + "/" + batch }, await own.batch()));
          objects.set(legacy.oldFile(hash), sfb1Seal(legacy.key, { ws, origin, logicalPath: "files/" + hash }, payload));
        } else {
          const saved = await publishA(original);
          assert.equal(saved.behind, false);
          assert.equal(saved.missing, 0);
        }
        const catalog = await Catalog.open(client, ws, origin, null);
        const view = new LiveView(client, ws, origin, catalog);
        const old = (await view.all()).get(gen)!;
        const logs = old.legacy ? [view.base + "log/" + gen + "/" + batch + ".enc"] : [...old.logs.values()];
        const stored = old.head.fileMeta?.[hash]?.storedSha256 ?? hash;
        const object = old.legacy ? view.oldFile(hash) : (await catalog.get("c:" + stored))!;
        const read = await liveRestore(place, ws, origin, gen);
        assert.deepEqual(await readStreamBounded(await read.stream(null, hash), payload.length), payload);
        const source = read.source(owner)!;

        let manifest: Manifest | undefined;
        if (mode === "shared") {
          const writer = await open(ws, origin);
          const archiveId = "1".repeat(32);
          const chatBlob = await new ArchiveWriter(writer, store, () => {}).chat("chat:cold", archiveId, async function* () {
            yield Buffer.from("{}\n");
          });
          manifest = {
            v: 1, origin, ws, archiveId, conversationKey: "chat:cold", sealedAt: 1, maxArchivedAt: 1,
            maxEntryNByThread: {}, members: ["chat:cold"], threads: [], chatBlob, transcriptsComplete: true,
            attachments: [{ ...old.head.fileMeta![hash], session: "chat:cold", name: "attachment.bin",
              size: payload.length, sha256: hash, key: "c:" + stored }], transcripts: [],
          };
          await writer.set("a:" + archiveId, JSON.stringify(manifest));
          await writer.commit([]);
        }
        if (mode === "legacy update") {
          objects.set(old.key, sfb1Seal(view.key, { ws, origin: view.tag, logicalPath: "head/" + gen },
            Buffer.from(JSON.stringify({ ...original, to: 3, name: "later" }))));
        }
        if (mode === "newer") await publishA({ ...original, gen: "abd-01234567" });
        if (mode === "same generation") await publishA({ ...original, to: 3, name: "later" });
        if (mode !== "unclaimed") assert.equal((await open(ws, origin, owner)).owner, owner);

        const workspace = mode === "other workspace" ? "different" : ws;
        const successor: Head = { ...head, workspace, origin: owner, partial: mode === "partial" ? true : undefined, chats: 0, messages: 0,
          batches: [], files: mode === "missing" ? original.files : {}, transcriptFiles: {} };
        const result = await levelLive(client, { head: successor, batch: own.batch, sources: async () => new Map() },
          () => open(workspace, owner), false, () => {}, null, 0,
          () => retireFormerLive(client, store, dir, workspace, owner, [origin], backup, source));
        assert.equal(result.behind, false);
        assert.equal(result.missing, mode === "missing" ? 1 : 0);
        const restored = await liveRestore(place, workspace, owner, gen);
        assert.deepEqual(restored.held.gens[0].batches, []);
        const after = await Catalog.open(client, ws, origin, null);
        if (mode === "exclusive" || mode === "shared" || mode === "legacy") {
          await assert.rejects(liveRestore(place, ws, origin, gen), /retired/);
          for (const key of [old.key, ...logs]) assert.equal(objects.has(key), false, key);
          assert.equal(await after.get("f:" + stored), null);
          assert.equal(objects.has(object), mode === "shared", object);
          if (manifest) {
            const key = "a:" + manifest.archiveId;
            const text = (await after.get(key))!;
            assert.equal(text, JSON.stringify(manifest));
            const archived = new ArchiveRead(after, archiveManifest(after, key, text));
            assert.deepEqual(await readStreamBounded(archived.blob(manifest.attachments[0]), payload.length), payload);
          }
        } else {
          assert.ok(objects.has(object));
          const kept = await liveRestore(place, ws, origin, gen);
          assert.deepEqual(await readStreamBounded(await kept.stream(null, hash), payload.length), payload);
        }
      } finally {
        store.close();
        await rm(dir, { force: true, recursive: true });
      }
    });
  }
});

test("former Live root waits for the first transcript sweep before publishing", async () => {
  const data = await mkdtemp(join(tmpdir(), "former-sweep-"));
  const store = Store.open(join(data, "stillfail.db"));
  const fibers = new Fibers("transcript sweep fixture");
  const pending = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<WorkPassed>();
  let requests = 0;
  const s3 = createServer((_req, res) => {
    requests++;
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => s3.listen(0, "127.0.0.1", resolve));
  const address = s3.address();
  assert.ok(address && typeof address === "object");
  const fake = bucket().client.target;
  const target = { ...fake, endpoint: `http://127.0.0.1:${address.port}`, includeTranscripts: true };
  let first = true;
  const copies = new Copies({
    data, store, here: () => origin, fibers,
    places: () => ({ home: ws, workspaces: [{ workspace: ws, name: "Synthetic" }] }),
    roster: () => [{ id: origin, name: "Synthetic" }],
    ask: async () => { throw new Error("No peer in this fixture"); },
    backup: () => ({ mode: "manual", stations: [], acceptOthers: true, s3: [target], uploadMbps: 8, evictArchivedAfterDays: 15 }),
    runner: {
      async places() {}, async close() {}, async newGenerations() {}, async sources() { return {}; },
      pass(told) {
        if (first) {
          first = false;
          assert.equal(told.noTranscripts, false);
          return Promise.resolve({ heads: { [ws]: head }, more: true, empty: false, wrote: 1, read: 1 });
        }
        pending.resolve();
        return finish.promise;
      },
    },
    changed: () => {}, restart: async () => null,
  });
  try {
    await copies.start();
    await pending.promise;
    await copies.levelsSettled();
    assert.equal(requests, 0, "A pending sweep cannot publish a successor head");
  } finally {
    const closed = copies.close();
    finish.resolve({ heads: {}, more: false, empty: false, wrote: 0, read: 0 });
    await closed;
    await fibers.close();
    await new Promise<void>(resolve => { s3.close(() => resolve()); s3.closeAllConnections(); });
    store.close();
    await rm(data, { force: true, recursive: true });
  }
});
