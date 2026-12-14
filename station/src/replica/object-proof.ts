// Only an upload can create evidence. A version first seen by a reader could
// already belong to a damaged replacement of the same length.
import { createHash } from "node:crypto";
import type { Catalog } from "./catalog.ts";
import { HASH } from "./format.ts";
import { S3HttpError, S3MissingETag, type S3Write } from "./s3.ts";

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid archive object proof");
}

export function encodeProof({ size, sha256, etag }: S3Write) {
  requireProof(Number.isSafeInteger(size) && size > 0 && HASH.test(sha256) &&
    (etag === null || /^"[!#-~]+"$/.test(etag)));
  return [size, sha256, etag ?? "-"].join(" ");
}

export function decodeProof(row: string) {
  const at = row.indexOf(" ");
  requireProof(at > 0 && at <= 16 && row[at + 65] === " ");
  const size = Number(row.slice(0, at));
  const sha256 = row.slice(at + 1, at + 65);
  const tag = row.slice(at + 66);
  const p = { size, sha256, etag: tag === "-" ? null : tag };
  requireProof(tag && encodeProof(p) === row);
  return p;
}

async function piece(cat: Catalog, path: string, p: S3Write, at: number, n: number) {
  cat.read?.check();
  const r = await cat.client.getRange(path, at, n);
  requireProof(r.total === p.size && r.body.length === n && (!p.etag || !r.etag || p.etag === r.etag));
  return r.body;
}

// An unversioned pack fits one bounded request. Parse its directory from
// those same bytes so a separate read cannot switch objects.
export async function verifiedTail(cat: Catalog, path: string, size: number, at: number, n: number) {
  const p = decodeProof(await cat.get("p:" + path) ?? "");
  requireProof(p.size === size && size < 16 << 20 && at + n === size);
  if (p.etag) {
    try {
      const r = await cat.client.getRange(path, at, n, p.etag);
      requireProof(r.total === size && r.etag === p.etag && r.body.length === n);
      return r.body;
    } catch (e) {
      if (!(e instanceof S3MissingETag)) throw e;
    }
  }
  const body = await piece(cat, path, p, 0, size);
  requireProof(createHash("sha256").update(body).digest("hex") === p.sha256);
  return body.subarray(at);
}

export async function verifyDirect(cat: Catalog, path: string) {
  const p = decodeProof(await cat.get("p:" + path) ?? "");
  if (p.etag) {
    const head = await cat.client.headVersion(path, p.etag);
    if (!head) throw new S3HttpError(404, "Missing archive object");
    requireProof(head.size === p.size);
    if (head.etag !== null) {
      requireProof(head.etag === p.etag);
      return;
    }
  }
  const hash = createHash("sha256");
  for (let at = 0; at < p.size;) {
    const body = await piece(cat, path, p, at, Math.min(8 << 20, p.size - at));
    hash.update(body);
    at += body.length;
  }
  requireProof(hash.digest("hex") === p.sha256);
}
