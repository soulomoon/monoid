import { createHash } from "node:crypto";
import { packAttachment, readAttachmentInput, unpackAttachment } from "./attachment.ts";
import { bundleEligible } from "./bundle.ts";
import { sfb1SealStream } from "./crypto.ts";
import type { FileMeta } from "./format.ts";
import { liveKey, type LiveHead, type LiveView } from "./live-roots.ts";
import { readStreamBounded } from "./manifest.ts";
import { verifyDirect } from "./object-proof.ts";
import { type S3Client, S3HttpError } from "./s3.ts";
import { isSkippableSendFileError, openVerifiedFile } from "./verified-file.ts";

export async function* decodeLiveFile(stream: AsyncIterable<Buffer>, meta: FileMeta) {
  if (meta.codec !== "raw") {
    if (meta.storedSize > 16 << 20) throw new Error("Invalid S3 attachment size");
    yield (await unpackAttachment(await readStreamBounded(stream, meta.storedSize), meta)).bytes;
    return;
  }
  let size = 0;
  const hash = createHash("sha256");
  for await (const piece of stream) {
    size += piece.length;
    if (size > meta.storedSize) throw new Error("Invalid S3 attachment size");
    hash.update(piece);
    yield piece;
  }
  if (hash.digest("hex") !== meta.storedSha256 || meta.storedSha256 !== meta.origSha256 ||
      size !== meta.storedSize || size !== meta.origSize) throw new Error("Invalid S3 attachment");
}

async function* one(bytes: Buffer) { yield bytes; }

export async function liveExists(client: S3Client, path: string) {
  const found = await client.headObject(path);
  if (found === null) return false;
  if (!Number.isSafeInteger(found.size) || found.size <= 0) throw new Error("Invalid S3 object size");
  return true;
}

// Check only authenticated names. Bound LIST by the work it can replace.
// A truncated page leaves the other keys unknown until HEAD answers for them.
export async function liveObjects(client: S3Client, prefix: string, paths: Iterable<string>) {
  const wanted = new Set(paths);
  const held = new Set<string>();
  let budget = Math.floor(wanted.size / 16);
  if (budget) {
    const complete = await client.listPrefixPages(prefix, page => {
      for (const path of page) if (wanted.delete(path)) held.add(path);
      return --budget > 0 && wanted.size > 0;
    });
    if (complete) return held;
  }
  for (const path of wanted) if (await liveExists(client, path)) held.add(path);
  return held;
}

type Inventory = { present: Set<string>; broken: Set<string>; written?: Set<string> };

export async function liveInventory(view: LiveView, wanted: Set<string>): Promise<Inventory> {
  const { cat, client } = view;
  const present = new Set<string>();
  const broken = new Set<string>();
  const objects = new Map<string, string>();
  const small = new Map<string, string>();
  const bundled: string[] = [];
  for (const hash of cat.byPage("c:", wanted)) {
    const key = await cat.get("c:" + hash);
    if (key === null) continue;
    if (key === "b:s:" + hash) bundled.push(hash);
    else objects.set(hash, liveKey(cat, "cas", key));
  }
  for (const hash of cat.byPage("b:s:", bundled)) small.set(hash, await packPath(view, "b:s:" + hash));
  const keys = await liveObjects(client, cat.base + "/objects/cas/", objects.values());
  for (const [hash, path] of objects) {
    if (keys.has(path)) present.add(hash);
    else broken.add(hash);
  }
  const packs = await liveObjects(client, cat.base + "/objects/bundle/", small.values());
  const ids: string[] = [];
  for (const [hash, path] of small) {
    const id = "b:s:" + hash;
    if (packs.has(path)) {
      ids.push(id);
      present.add(hash);
    } else broken.add(hash);
  }
  if (ids.length) await cat.verifySmall(ids);
  return { present, broken };
}

async function packPath(view: LiveView, id: string) {
  const locator = await view.cat.get(id);
  if (!locator || !/^[a-f0-9]{64} [a-f0-9]{64} [0-9]+ [0-9]+$/.test(locator)) throw new Error("Invalid S3 bundle reference");
  return view.cat.base + "/objects/bundle/" + locator.slice(0, 64) + ".enc";
}

// Only an error from the local file can make an attachment optional.
export class MissingLocalFile extends Error {}

function localError(error: unknown): never {
  if (isSkippableSendFileError(error)) throw new MissingLocalFile(String(error), { cause: error });
  throw error;
}

function rawMeta(hash: string, size: number): FileMeta {
  return { origSha256: hash, origSize: size, storedSha256: hash, storedSize: size, codec: "raw" };
}

async function writeCas(view: LiveView, stored: string, stream: AsyncIterable<Buffer>, prior?: string | null) {
  const { cat, client, ws, origin } = view;
  const key = cat.allocate("cas");
  await cat.uploaded(key, await client.putStreamTracked(key, sfb1SealStream(view.key, { ws, origin, logicalPath: "cas/" + stored }, stream)));
  if (prior === "b:s:" + stored) await cat.forgetSmall(stored);
  else if (prior) await cat.retire(liveKey(cat, "cas", prior));
  await cat.set("c:" + stored, key);
}

// Check the actual stored bytes before a new head can replace a v1 copy.
// A HEAD or LIST alone cannot detect a replacement of the same size.
export async function verifyLegacyReuse(view: LiveView, legacy: LiveHead[], meta: Record<string, FileMeta>, written: Set<string>) {
  const { cat } = view;
  const small: string[] = [];
  for (const hash in meta) {
    const m = meta[hash]!;
    const stored = m.storedSha256;
    if (written.has(stored) || !legacy.some(h => h.head.files[hash] === m.origSize)) continue;
    const key = await cat.get("c:" + stored);
    if (key === "b:s:" + stored) small.push(key);
    else await verifyDirect(cat, liveKey(cat, "cas", key ?? ""));
  }
  if (small.length) await cat.bundles.verify(small, true);
}

// Only a visible v1 head can supply an attachment that the new head still names.
export async function importLegacyFile(view: LiveView, inventory: Inventory,
    heads: Iterable<LiveHead>, hash: string, size: number): Promise<FileMeta | undefined> {
  const { cat } = view;
  for (const h of heads) {
    if (!h.legacy || h.head.files[hash] !== size) continue;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid S3 attachment size");
    const meta = rawMeta(hash, size);
    const prior = await cat.get("c:" + hash);
    if (prior && !inventory.broken.has(hash)) return meta;
    let stream: AsyncIterable<Buffer>;
    try {
      stream = await view.read(h, null, hash);
    } catch (e) {
      // A failed upload must never count as a missing source.
      if (e instanceof S3HttpError && e.status === 404) continue;
      throw e;
    }
    await writeCas(view, hash, decodeLiveFile(stream, meta), prior);
    inventory.written?.add(hash);
    inventory.present.add(hash);
    return meta;
  }
}

export async function sendLiveFile(view: LiveView, inventory: Inventory,
    path: string, hash: string, size: number, attachment: boolean, packChunks = false): Promise<FileMeta> {
  const { cat, client } = view;
  const compact = attachment && size <= 16 << 20 ? await packAttachment(await readAttachmentInput(path, hash, size).catch(localError)) : null;
  const meta: FileMeta = compact?.meta ?? rawMeta(hash, size);
  const stored = meta.storedSha256;
  if (inventory.present.has(stored)) return meta;
  const prior = await cat.get("c:" + stored);
  if (prior && !inventory.broken.has(stored)) {
    if (prior === "b:s:" + stored) {
      try {
        await cat.verifySmall([prior]);
        inventory.present.add(stored);
        return meta;
      } catch (e) {
        if (!(e instanceof S3HttpError && e.status === 404)) throw e;
      }
    } else if (await liveExists(client, liveKey(cat, "cas", prior))) {
      inventory.present.add(stored);
      return meta;
    }
  }
  // For attachments size is the original length. For transcripts it is the stored chunk length.
  // The raw loader verifies the chunk again without compression or an attachment budget charge.
  if ((attachment || packChunks) && bundleEligible(size)) {
    if (prior === "b:s:" + stored) await cat.forgetSmall(stored);
    else if (prior) {
      await cat.retire(liveKey(cat, "cas", prior));
      await cat.set("c:" + stored, null);
    }
    await cat.stageSmall(stored, size, "", cat.bundles.attachmentLoader(path, meta, compact?.bytes));
  } else {
    const file = compact ? null : await openVerifiedFile(path, hash).catch(attachment ? localError : undefined);
    try {
      await writeCas(view, stored, compact ? one(compact.bytes) : file!.stream(), prior);
    } finally {
      await file?.close();
    }
  }
  inventory.written?.add(stored);
  inventory.present.add(stored);
  return meta;
}
