import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readBackupConfig, type NormalizedS3Target } from "../src/replica/backup-config.ts";
import { Catalog } from "../src/replica/catalog.ts";
import type { Manifest } from "../src/replica/cloud-archive.ts";
import type { CloudReceipt } from "../src/store/cloud-archive.ts";
import { type Bucket, targetConfig } from "./cloud-archive-fakes.ts";

export function archiveCatalog(bucket: Bucket, receipt: Pick<CloudReceipt, "ws" | "origin">,
  target: NormalizedS3Target = readBackupConfig(targetConfig()).s3[0]!) {
  return Catalog.open(bucket.s3Client(target), receipt.ws, receipt.origin, null);
}

export async function published(bucket: Bucket, receipt: CloudReceipt, target?: NormalizedS3Target) {
  assert.equal(receipt.manifestKey, "a:" + receipt.archiveId);
  const catalog = await archiveCatalog(bucket, receipt, target);
  assert.equal(catalog.present, true);
  const text = await catalog.get(receipt.manifestKey);
  assert.ok(text, "the fence publishes the manifest");
  assert.equal(createHash("sha256").update(text).digest("hex"), receipt.manifestSha256);
  return { catalog, manifest: JSON.parse(text) as Manifest };
}

export async function archivedObject(catalog: Catalog, key: string): Promise<string> {
  const value = await catalog.get(key);
  assert.ok(value, `the manifest refers to ${key} in the catalog`);
  if (!key.startsWith("b:") && !/^b:s:[0-9a-f]{64}$/.test(value)) return value;
  const locator = key.startsWith("b:") ? value : await catalog.get(value);
  assert.ok(locator, "the bundle item has a locator");
  const [id] = locator.split(" ");
  assert.match(id!, /^[0-9a-f]{64}$/);
  return `${catalog.base}/objects/bundle/${id}.enc`;
}
