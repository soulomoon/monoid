import { createServer } from "node:http";
import { liveObject } from "./live-s3-fixture.ts";
import { verifyDirect } from "../src/replica/object-proof.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Catalog } from "../src/replica/catalog.ts";
import { S3Client, S3HttpError } from "../src/replica/s3.ts";
import type { FencePin, S3Tombstone } from "../src/replica/s3-fence.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const origin = "a".repeat(64);
const hour = 3600_000;
class Bucket extends S3Client {
  objects = new Map<string, Buffer>();
  ranges = 0;
  reads = 0;
  writes = 0;
  fail = "";
  constructor() {
    super({ id: "target", name: "archive", bucket: "examples", endpoint: "https://s3.example.com",
      region: "auto", prefix: "b:team A/中文", includeTranscripts: true, encryptionKey: "33".repeat(32),
      accessKeyId: "example", secretAccessKey: "example", forcePathStyle: true });
  }
  override async getObject(k: string) {
    this.reads++;
    const o = this.objects.get(k);
    if (!o) throw new S3HttpError(404, "missing");
    return o;
  }
  override async getVersioned(k: string) {
    const body = await this.getObject(k);
    return { body, etag: sha(body) };
  }
  override async getRange(k: string, offset: number | null, n: number) {
    this.ranges++;
    const b = await this.getObject(k);
    const start = offset ?? b.length - n;
    return { body: b.subarray(start, start + n), total: b.length, etag: sha(b) };
  }
  override async putObject(k: string, b: Buffer) { this.writes++; this.objects.set(k, b); }
  override async putConditional(k: string, b: Buffer, etag: string | null) {
    const old = this.objects.get(k);
    if ((old ? sha(old) : null) !== etag) throw new S3HttpError(412, "conflict");
    await this.putObject(k, b);
    return sha(b);
  }
  override async listPrefix(p: string) { return [...this.objects.keys()].filter((k) => k.startsWith(p)); }
  override async deleteObjects(keys: string[]) {
    if (this.fail && keys.some((k) => k.includes(this.fail))) throw new Error("offline");
    for (const k of keys) this.objects.delete(k);
    return { deleted: keys, errors: [] };
  }
}

function rig() {
  const bucket = new Bucket();
  let pin: FencePin | null = null;
  const events: S3Tombstone[] = [];
  const open = (owner = origin) => Catalog.open(bucket, "workspace", origin, {
    owner, formerly: owner !== origin, pin, check() {},
    replay() { return { async observe(page) { events.push(...page); }, submit() {} }; }, async save(next) { pin = next; },
  });
  return { bucket, open, events, rollback: () => { pin = null; } };
}

test("150 attachments share one publication and a cold read fetches two ranges", async () => {
  const { bucket, open } = rig();
  const cat = await open();
  const items = Array.from({ length: 150 }, (_, i) => Buffer.from("stored " + i));
  const before = bucket.writes;
  for (const b of items) await cat.stageSmall(sha(b), b.length, "conversation", async () => b);
  await cat.commit([]);
  assert.equal(bucket.writes - before, 4);
  const cold = await open();
  const ref = await cold.get("c:" + sha(items[14]));
  assert.deepEqual(await cold.readSmall(ref!), items[14]);
  assert.equal(bucket.ranges, 2);
  const stale = await open();
  const held = await cold.get(ref!);
  await cold.set("f:" + sha(items[14]), "1");
  for (const b of items) await cold.releaseCas(sha(b));
  await cold.commit([], hour);
  await assert.rejects(stale.commit([]), /conflict/);
  const rewrite = await open();
  assert.equal(await rewrite.get("c:" + sha(items[15])), null);
  await rewrite.bundles.compact(hour, false);
  await rewrite.commit([]);
  const fresh = await open();
  assert.notEqual(await fresh.get(ref!), held);
  const oldPath = cat.base + "/objects/bundle/" + held!.split(" ")[0] + ".enc";
  assert.equal(await fresh.get("p:" + oldPath), null);
  await fresh.bundles.verify([ref!], true);
  assert.deepEqual(await fresh.readSmall(ref!), items[14]);
  assert.equal((await bucket.listPrefix(fresh.base + "/objects/bundle/")).length, 1);
});

test("one deleted item triggers compaction at 20 hours and a crash cannot lose the retirement", async () => {
  const { bucket, open, rollback, events } = rig();
  const cat = await open();
  const small = Buffer.from("x");
  const keep = Buffer.alloc(10_000, 45);
  for (const b of [small, keep]) await cat.stageSmall(sha(b), b.length, "s", async () => b);
  await cat.commit([]);
  const drop = await open();
  await drop.releaseCas(sha(small));
  await drop.commit([{ sessionTag: drop.fence.sessionTag("old", 0), archiveId: null, deletedAt: hour }]);
  rollback();
  const clean = await open();
  assert.ok(clean.replayed);
  assert.equal(events.length, 1);
  await clean.bundles.compact(21 * hour - 1, false);
  assert.equal(clean.changed, false);
  await clean.bundles.compact(21 * hour, false);
  bucket.fail = "/objects/bundle/";
  await assert.rejects(clean.commit([]), /offline/);
  bucket.fail = "";
  const next = await open();
  assert.deepEqual(await next.readSmall((await next.get("c:" + sha(keep)))!), keep);
  await next.commit([]);
  assert.equal((await bucket.listPrefix(cat.base + "/objects/bundle/")).length, 1);
});

test("paused owner loses to takeover, ordinary orphans wait a day, missing shards stop GC", async () => {
  const { bucket, open } = rig();
  const old = await open();
  const path = old.allocate("cas");
  await old.uploaded(path, await bucket.putTracked(path, Buffer.from("orphan")));
  const owner = "b".repeat(64);
  const next = await open(owner);
  await next.sweep(hour);
  await next.commit([]);
  await assert.rejects(old.commit([]), /conflict/);
  await assert.rejects(open(), /owner changed/);
  assert.ok(bucket.objects.has(path));
  const later = await open(owner);
  await later.sweep(25 * hour);
  await later.set("f:" + "1".repeat(64), "1");
  await later.commit([]);
  assert.ok(!bucket.objects.has(path));
  const read = await open(owner);
  for (const k of await bucket.listPrefix(read.base + "/idx/")) bucket.objects.delete(k);
  await assert.rejects(read.sweep(26 * hour), /missing/);
});

test("eviction refuses missing, draft or malformed proofs and never learns the tag from a cached TOC", async () => {
  const { open, bucket } = rig();
  const cat = await open();
  const b = Buffer.from("test");
  await cat.stageSmall(sha(b), b.length, "test", async () => b);
  await cat.commit([]);
  const cold = await open();
  const id = (await cold.get("c:" + sha(b)))!;
  const [path] = await bucket.listPrefix(cat.base + "/objects/bundle/");
  const name = "p:" + path;
  const row = (await cold.get(name))!;
  assert.equal(row, [bucket.objects.get(path)!.length, sha(bucket.objects.get(path)!), "-"].join(" "));
  await cold.verifySmall([id]);
  for (const bad of [null, "1", "0" + row, row + " extra", row.slice(0, -1) + 'W/"abc"']) {
    await cold.set(name, bad);
    await assert.rejects(cold.bundles.verify([id], true));
  }
  await cold.set(name, row);
  const original = bucket.objects.get(path)!;
  const changed = Buffer.from(original);
  changed[32] ^= 1;
  bucket.objects.set(path, changed);
  await assert.rejects(cold.bundles.verify([id], true));
  bucket.objects.set(path, original);
  await cold.bundles.verify([id], true);
});

test("HTTP eviction checks upload tags on HEAD and Range and falls back only on absent tags", async t => {
  const data = new Map<string, Buffer>();
  const reads: string[] = [];
  let omit = false;
  let refuse = 0;
  const server = createServer(async (req, res) => {
    const key = decodeURIComponent(req.url!.slice("/examples/".length));
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    if (key.includes("/objects/") && req.method !== "PUT") {
      reads.push(req.method + (req.headers["if-match"] ? " conditional" : ""));
      if (refuse) { res.writeHead(refuse).end(); return; }
      if (omit) {
        const b = data.get(key)!;
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
        const from = range ? Number(range[1]) : 0;
        const end = range ? Number(range[2]) + 1 : b.length;
        if (range) res.setHeader("content-range", `bytes ${from}-${end - 1}/${b.length}`);
        res.writeHead(range ? 206 : 200, { "content-length": end - from }).end(req.method === "HEAD" ? undefined : b.subarray(from, end));
        return;
      }
    }
    // The fixture deliberately ignores If-Match on reads. The client must check the response.
    liveObject(req, res, data, key, Buffer.concat(parts));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const client = new S3Client({ ...new Bucket().target, prefix: "o", endpoint: `http://127.0.0.1:${addr.port}` });
  const cat = await Catalog.open(client, "workspace", origin, {
    owner: origin, formerly: false, pin: null, check() {}, async save() {},
    replay() { return { async observe() {}, submit() {} }; },
  });
  const bytes = Buffer.from("stored");
  const cas = cat.allocate("cas");
  await cat.uploaded(cas, await client.putTracked(cas, bytes));
  await cat.stageSmall(sha(bytes), bytes.length, "test", async () => bytes);
  await cat.commit([]);
  const reader = await Catalog.open(client, "workspace", origin, null);
  const id = (await reader.get("c:" + sha(bytes)))!;
  const pack = [...data.keys()].find(k => k.includes("/objects/bundle/"))!;
  const verify = () => reader.bundles.verify([id], true);
  await verifyDirect(reader, cas);
  await verify();
  assert.deepEqual(reads.splice(0), ["HEAD conditional", "GET conditional"]);
  for (const [path, check] of [[pack, verify], [cas, () => verifyDirect(reader, cas)]] as const) {
    const before = data.get(path)!;
    const damaged = Buffer.from(before);
    damaged[0] ^= 1;
    data.set(path, damaged);
    await assert.rejects(check());
    assert.equal(reads.splice(0).length, 1);
    omit = true;
    await assert.rejects(check());
    assert.equal(reads.splice(0).length, 2);
    data.set(path, before);
    await check();
    assert.equal(reads.splice(0).length, 2);
    omit = false;
    for (refuse of [403, 412, 503]) {
      await assert.rejects(check());
      assert.equal(reads.splice(0).length, 1);
    }
    refuse = 0;
  }
});
