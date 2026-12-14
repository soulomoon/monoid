import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Catalog } from "../src/replica/catalog.ts";
import { S3Client, S3HttpError } from "../src/replica/s3.ts";

const origin = "1".repeat(64);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

class MarkBucket extends S3Client {
  objects = new Map<string, Buffer>();
  leaves: string[] = [];
  marking = false;
  fail = false;
  constructor() {
    super({ id: "t", name: "t", bucket: "catalog", prefix: "", endpoint: "https://s3.example.com",
      region: "auto", encryptionKey: origin, accessKeyId: "example", secretAccessKey: "example",
      forcePathStyle: true, includeTranscripts: true });
  }
  override async getObject(k: string) {
    if (this.marking && k.includes("/idx/")) {
      this.leaves.push(k);
      if (this.fail) throw new S3HttpError(404, "missing leaf");
    }
    const b = this.objects.get(k);
    if (!b) throw new S3HttpError(404, "missing");
    return b;
  }
  override async getRange(k: string, offset: number | null, n: number) {
    this.marking = true;
    const b = await this.getObject(k);
    const start = offset ?? b.length - n;
    return { body: b.subarray(start, start + n), total: b.length, etag: sha(b) };
  }
  override async getVersioned(k: string) {
    const body = await this.getObject(k);
    return { body, etag: sha(body) };
  }
  override async putObject(k: string, b: Buffer) { this.objects.set(k, b); }
  override async putConditional(k: string, b: Buffer, tag: string | null) {
    const old = this.objects.get(k);
    if ((old ? sha(old) : null) !== tag) throw new S3HttpError(412, "conflict");
    this.objects.set(k, b);
    return sha(b);
  }
  override async deleteObjects(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
    return { deleted: keys, errors: [] };
  }
  open() {
    this.marking = false;
    return Catalog.open(this, "w1", origin, { owner: origin, formerly: false, pin: null,
      replay() { return { async observe() {}, submit() {} }; }, async save() {}, check() {} });
  }
}

test("mark reads a bundle across sixteen leaves and stops publication on a missing leaf", async () => {
  const store = new MarkBucket();
  const cat = await store.open();
  const keys: string[] = [];
  const now = 1700000000000;
  for (let i = 0; i < 256; i++) {
    const b = Buffer.from(String(i).padStart(4, "0"));
    keys.push(await cat.bundles.stage({ hash: sha(b), stored: false, rawSize: b.length,
      tier: "T1", expiry: "", session: "", load: async () => b }));
  }
  for (let i = 0; i < 32; i++) await cat.set("pad:" + i, "x".repeat(132000));
  await cat.commit([], now);
  const initial = new Map(store.objects);
  assert.equal([...initial.keys()].filter(k => k.includes("/idx/")).length, 17);
  for (const fail of [true, false]) {
    const writer = await store.open();
    store.fail = fail;
    store.leaves = [];
    await writer.release(keys[0]);
    if (fail) {
      await assert.rejects(writer.commit([], now), /missing leaf/);
      assert.equal(store.leaves.length, 1);
      assert.deepEqual(store.objects, initial);
    } else {
      await writer.commit([], now);
      assert.ok(store.leaves.length >= 8 && store.leaves.length <= 16);
      const cold = await store.open();
      assert.equal(await cold.get(keys[0]), null);
      assert.equal((await cold.readSmall(keys[1])).toString(), "0001");
      const dirty = await cold.entries("d:");
      assert.equal(dirty.length, 1);
      assert.equal(dirty[0][1].split(" ")[1], "0");
      const compact = await store.open();
      store.leaves = [];
      store.marking = true;
      assert.equal(await compact.bundles.due(now, false), false);
      assert.equal(await compact.bundles.due(now + 72000000, false), true);
      assert.equal(store.leaves.length, 0);
      await compact.bundles.compact(now, true);
      // Match each leaf once. Updating the locator can load it once more.
      assert.ok(store.leaves.length <= 32);
      await compact.commit([], now);
      const next = await store.open();
      assert.deepEqual(await next.entries("d:"), []);
      assert.equal((await next.readSmall(keys[255])).toString(), "0255");
    }
  }
});

test("the root holds generations and compactions, and scans skip unrelated leaves", async () => {
  const store = new MarkBucket();
  const cat = await store.open();
  const gen = "ab-12345678";
  const head = cat.allocate("head");
  const coldObject = cat.allocate("cas");
  const body = Buffer.from("cold");
  await cat.uploaded(coldObject, await store.putTracked(coldObject, body));
  const id = "9".repeat(64);
  const value = "10 0 " + origin + " " + id + " 900 240";
  await cat.set("h:" + gen, head);
  await cat.set("g:" + gen, origin);
  await cat.set("d:" + id, value);
  for (const [key, v] of [["d:" + gen, value], ["d:" + origin, value], ["h:" + gen, origin],
    ["g:" + gen, "-"], ["d:" + id, value.replace("10 0", "10 2")], ["d:" + id, value + "0"],
    ["d:" + id, value.replace("240", "1")]]) {
    await assert.rejects(cat.set(key, v));
  }
  const a = "a:" + id;
  const m = "m:" + id;
  await cat.set(a, "a".repeat(2300000));
  await cat.set(m, "member");
  await cat.set("b:1", "x".repeat(2200000));
  await cat.commit([], 10);
  const cold = await store.open();
  store.marking = true;
  assert.deepEqual(await cold.entries("g:"), [["g:" + gen, origin]]);
  assert.deepEqual(await cold.entries("h:"), [["h:" + gen, head]]);
  assert.equal(await cold.bundles.due(11, false), false);
  assert.equal(store.leaves.length, 0);
  assert.equal((await cold.entries("a:")).length, 1);
  assert.equal(await cold.get(m), "member");
  assert.equal(store.leaves.length, 1);
  const other = await store.open();
  store.marking = true;
  assert.deepEqual(await other.entries("p:"), [["p:" + coldObject, [body.length, sha(body), "-"].join(" ")]]);
  assert.equal(store.leaves.length, 2);
  assert.notEqual(store.leaves[0], store.leaves[1]);
  await other.set("d:" + id, null);
  await other.set("h:" + gen, "-");
  await other.set("g:" + gen, null);
  assert.ok(other.changed);
  await other.commit([], 12);
  assert.equal(store.leaves.length, 2);
  const last = await store.open();
  assert.deepEqual(await last.entries("d:"), []);
  assert.equal(await last.get("h:" + gen), "-");
  assert.equal(await last.get("g:" + gen), null);
  assert.equal((await last.entries("")).length, 5);
});

test("a large manifest and its tags split on the plain or compressed limit", async () => {
  const noise = (seed: string) => createHash("shake256", { outputLength: 310000 }).update(seed).digest("base64");
  for (const [a, m] of [["x".repeat(4 << 20), "tag"], [noise("a"), noise("m")]]) {
    const store = new MarkBucket();
    const cat = await store.open();
    await cat.set("a:one", a);
    await cat.set("m:one", m);
    await cat.commit([], 1);
    const reader = await store.open();
    store.marking = true;
    assert.equal(await reader.get("a:one"), a);
    assert.equal(await reader.get("m:one"), m);
    assert.equal(store.leaves.length, 2);
  }
});

test("a Live head changes only the root even when the shared leaf exceeds 32 KiB", async () => {
  const store = new MarkBucket();
  const pages = () => [...store.objects.keys()].filter(k => k.includes("/idx/")).length;
  const noise = createHash("shake256", { outputLength: 48_000 }).update("catalog").digest("base64");
  const first = await store.open();
  await first.set("k", noise);
  await first.set("a:one", "manifest");
  await first.commit([]);
  assert.equal(pages(), 2);
  const second = await store.open();
  const key = second.allocate("head");
  await second.set("h:ab-12345678", key);
  await second.commit([]);
  assert.equal(pages(), 2);
  const reader = await store.open();
  assert.equal(await reader.get("k"), noise);
  assert.equal(await reader.get("a:one"), "manifest");
  assert.equal(await reader.get("h:ab-12345678"), key);
});
