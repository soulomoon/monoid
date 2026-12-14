import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { ArchiveWriter } from "../src/replica/archive-write.ts";
import { digest, packAttachment, unpackAttachment } from "../src/replica/attachment.ts";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { CatalogBundles } from "../src/replica/catalog-bundles.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { sendLiveFile } from "../src/replica/live-files.ts";
import { LiveView } from "../src/replica/live-roots.ts";
import type { FencePin } from "../src/replica/s3-fence.ts";
import { Store } from "../src/store/store.ts";
import { Bucket, ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";

async function fixture(t: TestContext, budget?: number) {
  const root = await mkdtemp(join(tmpdir(), "attachment-reuse-"));
  const store = Store.open(":memory:");
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const bucket = new Bucket();
  const client = bucket.s3Client(readBackupConfig(targetConfig()).s3[0]!);
  let pin: FencePin | null = null;
  const open = () => Catalog.open(client, "ws", ORIGIN, {
    owner: ORIGIN, formerly: false, pin, check() {}, async save(next) { pin = next; },
    replay() { return { async observe() {}, submit() {} }; },
  });
  const cat = await open();
  if (budget !== undefined) Object.defineProperty(cat, "bundles", { value: new CatalogBundles(cat, budget) });
  const writer = new ArchiveWriter(cat, store, () => {});
  const view = new LiveView(client, "ws", ORIGIN, cat);
  const inventory = { present: new Set<string>(), broken: new Set<string>() };
  const stage = async (mode: "archive" | "live", path: string, plain: Buffer) => mode === "archive"
    ? writer.attachment("example", path, async (file) => digest(await readFile(file)))
    : sendLiveFile(view, inventory, path, digest(plain), plain.length, true);
  return { root, bucket, cat, open, stage };
}

function sample(fill: number) {
  const bytes = Buffer.alloc(32 << 10, fill);
  // The reader can compress this synthetic input after it sees the PNG header.
  Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000", "hex").copy(bytes);
  return bytes;
}

test("Archive and Live keep the same small attachment bytes with either budget", { skip: !pionBinary() }, async t => {
  for (const budget of [undefined, 1]) {
    const { cat, root, open, stage } = await fixture(t, budget);
    const originals = [sample(0), sample(1)];
    const paths = [join(root, "archive.png"), join(root, "live.png")];
    await Promise.all(paths.map((path, i) => writeFile(path, originals[i]!)));
    const archive = await stage("archive", paths[0]!, originals[0]!);
    const live = await stage("live", paths[1]!, originals[1]!);
    await cat.commit([]);
    const reader = await open();
    for (const [i, meta] of [archive, live].entries()) {
      assert.notEqual(meta.codec, "raw");
      const original = originals[i]!;
      const exact = await packAttachment(original);
      const { codec, origSha256, origSize, storedSha256, storedSize } = meta;
      assert.deepEqual({ codec, origSha256, origSize, storedSha256, storedSize }, exact.meta);
      const body = await reader.readSmall("b:s:" + meta.storedSha256);
      assert.deepEqual(body, exact.bytes);
      assert.deepEqual((await unpackAttachment(body, exact.meta)).bytes, original);
    }
  }
});

test("A changed attachment cannot publish a bundle or a root", { skip: !pionBinary() }, async t => {
  for (const mode of ["archive", "live"] as const) {
    for (const fault of ["changed", "grown", "missing", "damaged copy"] as const) {
      const { cat, root, bucket, stage } = await fixture(t);
      if (fault === "damaged copy") {
        const getLoad = cat.bundles.attachmentLoader.bind(cat.bundles);
        cat.bundles.attachmentLoader = (...args) => {
          const load = getLoad(...args);
          return async () => {
            const kept = await load();
            kept[0] = kept[0]! ^ 1;
            return kept;
          };
        };
      }
      const path = join(root, "sample.png");
      const plain = sample(0);
      await writeFile(path, plain);
      assert.notEqual((await stage(mode, path, plain)).codec, "raw");
      const puts = bucket.puts;
      if (fault === "changed") await writeFile(path, sample(1));
      else if (fault === "grown") await writeFile(path, Buffer.concat([plain, Buffer.of(1)]));
      else if (fault === "missing") await unlink(path);
      await assert.rejects(cat.commit([]), fault === "damaged copy" ? /changed before packing/ : /sha256 changed|ENOENT/);
      assert.equal(bucket.puts, puts, `${mode}: ${fault}`);
    }
  }
});
