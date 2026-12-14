import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Catalog } from "../src/replica/catalog.ts";
import { catalogLeafFits, packCatalogPage, unpackCatalogPage } from "../src/replica/catalog-page.ts";
import { sfb1Open, sfb1Seal } from "../src/replica/crypto.ts";
import { S3Client, S3HttpError } from "../src/replica/s3.ts";

const MAX = 72 << 20;
const PAGE = 512 << 10;
const origin = "1".repeat(64);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const unpack = (b: Buffer) => unpackCatalogPage("P1", b, MAX, PAGE);

test("catalog pages read Pion and legacy bytes and reject malformed frames", async () => {
  const plain = Buffer.from('P1\n["k","' + "a".repeat(200) + '"]');
  const pion = Buffer.from("5a43310a000000d328b52ffd20d39d00006050310a5b226b222c2261225d0100440a2001", "hex");
  const wire = await packCatalogPage(plain, MAX);
  assert.ok(wire.length < plain.length);
  for (const b of [pion, wire, plain]) {
    assert.deepEqual(await unpack(b), plain);
    await assert.rejects(unpackCatalogPage("C1", b, MAX, PAGE));
  }
  const tiny = Buffer.from("C1");
  assert.deepEqual(await packCatalogPage(tiny, MAX), tiny);
  await assert.rejects(packCatalogPage(plain, plain.length - 1));
  for (const n of [0, plain.length - 1, plain.length + 1, MAX + 1, 0xffffffff]) {
    const bad = Buffer.from(wire);
    bad.writeUInt32BE(n, 4);
    await assert.rejects(unpack(bad));
  }
  const oversized = Buffer.from("5a43310a000000d328b52ffd00519d00006050310a5b226b222c2261225d0100440a2001", "hex");
  for (const bad of [oversized, wire.subarray(0, -1), wire.subarray(0, 7), Buffer.concat([wire, wire.subarray(8)]),
    Buffer.from("P2"), Buffer.from("P1x"), Buffer.from("ZC2\n")]) await assert.rejects(unpack(bad));
});

class PageBucket extends S3Client {
  objects = new Map<string, Buffer>();
  constructor() {
    super({ id: "t", name: "t", bucket: "catalog", prefix: "", endpoint: "https://s3.example.com",
      region: "auto", encryptionKey: origin, accessKeyId: "example", secretAccessKey: "example",
      forcePathStyle: true, includeTranscripts: true });
  }
  override async getObject(k: string) {
    const body = this.objects.get(k);
    if (!body) throw new S3HttpError(404, "missing");
    return body;
  }
  override async getVersioned(k: string) {
    const body = await this.getObject(k);
    return { body, etag: sha(body) };
  }
  override async getRange(k: string, offset: number | null, n: number) {
    const { body, etag } = await this.getVersioned(k);
    const start = offset ?? body.length - n;
    return { body: body.subarray(start, start + n), total: body.length, etag };
  }
  override async putObject(k: string, b: Buffer) { this.objects.set(k, b); }
  override async putConditional(k: string, b: Buffer, tag: string | null) {
    const old = this.objects.get(k);
    if ((old ? sha(old) : null) !== tag) throw new S3HttpError(412, "conflict");
    this.objects.set(k, b);
    return sha(b);
  }
  async save(cat: Catalog, magic: string, text: string) {
    const key = Buffer.from(origin, "hex");
    const ctx = { ws: "w1", origin, logicalPath: "catalog/" + magic };
    const wire = await packCatalogPage(Buffer.from(text), MAX);
    const body = sfb1Seal(key, ctx, wire);
    assert.deepEqual(sfb1Open(key, ctx, body), wire);
    const id = sha(body);
    await this.putObject(cat.base + "/idx/" + id + ".enc", body);
    return id;
  }
  open() {
    return Catalog.open(this, "w1", origin, { owner: origin, formerly: false, pin: null,
      replay() { return { async observe() {}, submit() {} }; }, async save() {}, check() {} });
  }
}

test("catalog page routes only stored references by the chunk prefix", async () => {
  const store = new PageBucket();
  const cat = await store.open();
  const h = sha(Buffer.from("abc"));
  const rows = new Map([
    ["c:" + h, "B389f03b8992bba2a42f901ae3f77343df26accbe5a138782f5820d9387730016"],
    ["f:" + h, "B389f03b8d1d0a7663bee3ac283c28cb7819a525b5ef3cd55685fd866f2761400"],
    ["b:s:" + h, "B389f03b8a7d60c43ec5beba0097b8634ed7a9a8bd3564b3d16dae64ccf44f20d"],
  ]);
  for (const key of ["b:r:" + h, "p:" + h, "f:" + h.slice(1), "b:s:" + h + "0", "f:A" + h.slice(1), "b:s:" + h + "\n"]) {
    rows.set(key, "B" + sha(Buffer.from(key)));
  }
  // Use full-depth leaves to check every digit without exposing the private router.
  const root = ["C1"];
  for (const [key, prefix] of rows) {
    const leaf = await store.save(cat, "P1", "P1\n" + JSON.stringify([key, prefix]));
    root.push(JSON.stringify([prefix, leaf]));
  }
  const state = await cat.fence.read(null, async () => {});
  await cat.fence.commit(state!, origin, await store.save(cat, "C1", root.join("\n")), []);
  const cold = await store.open();
  for (const [key, prefix] of rows) assert.equal(await cold.get(key), prefix);
});

test("catalog page reads both bundle members after a split beyond eight digits", async () => {
  const store = new PageBucket();
  const cat = await store.open();
  const a = Buffer.from("abc"), b = Buffer.from("def");
  for (const data of [a, b]) await cat.stageSmall(sha(data), data.length, "s", async () => data);
  const large = "a".repeat(4 << 20);
  await cat.set("f:" + sha(a), large);
  await cat.commit([], 1700000000000);
  const cold = await store.open();
  const state = await cold.fence.read(null, async () => {});
  const root = await store.getObject(cold.base + "/idx/" + state!.root + ".enc");
  const wire = sfb1Open(cold.key, { ws: "w1", origin, logicalPath: "catalog/C1" }, root);
  const text = (await unpackCatalogPage("C1", wire, MAX, PAGE)).toString();
  for (const digit of ["9", "d", "a"]) assert.ok(text.includes('\n["B389f03b8' + digit));
  assert.equal(await cold.get("f:" + sha(a)), large);
  for (const data of [a, b]) {
    const id = await cold.get("c:" + sha(data));
    assert.equal(id, "b:s:" + sha(data));
    assert.deepEqual(await cold.readSmall(id!), data);
  }
  assert.equal(await cold.get("b:s:" + sha(a)), await cold.get("b:s:" + sha(b)));
});

test("catalog leaves split on either byte limit and keep a single large row", async () => {
  const noise = createHash("shake256", { outputLength: 600_000 }).update("catalog").digest("base64");
  const big = "a".repeat(4 << 20);
  for (const [value, count, split] of [
    ["a".repeat(400_000), 2, false], [noise, 2, true], [big, 2, true], [big, 1, false],
  ] as const) {
    const store = new PageBucket();
    const cat = await store.open();
    for (let i = 0; i < count; i++) await cat.set("k" + i, value + i);
    await cat.commit([], 1700000000000);
    const keys = [...store.objects.keys()].filter((k) => k.includes("/idx/"));
    assert.equal(keys.length, split ? 3 : 2);
    const cold = await store.open();
    for (let i = 0; i < count; i++) assert.equal(await cold.get("k" + i), value + i);
    store.objects.get(keys[0]!)![30] ^= 1;
    await assert.rejects((await store.open()).get("k0"));
  }
  const rows = new Map([["k", "\n\u0000中\\\""]]);
  const size = Buffer.byteLength("P1\n" + JSON.stringify([...rows][0]));
  assert.equal(catalogLeafFits(rows, size), true);
  assert.equal(catalogLeafFits(rows, size - 1), false);
});

test("catalog rejects duplicate rows in an authenticated compressed leaf", async () => {
  const store = new PageBucket();
  const cat = await store.open();
  const leaf = await store.save(cat, "P1", "P1" + ('\n["k","' + "a".repeat(200) + '"]').repeat(2));
  const root = await store.save(cat, "C1", 'C1\n["","' + leaf + '"]');
  const state = await cat.fence.read(null, async () => {});
  await cat.fence.commit(state!, origin, root, []);
  await assert.rejects((await store.open()).get("k"));
});
