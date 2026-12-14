// Zero-dependency AWS SigV4 S3/R2 client and end-to-end encrypted `S3Place` implementing `Place` + restore.
// Compatible with Cloudflare R2, AWS S3, MinIO, Backblaze B2 (path-style and virtual-hosted URLs).
import { createHash, createHmac, randomBytes } from "node:crypto";
import { casKey, casPrefix, withCas } from "./cas.ts";
import { packAttachment, unpackAttachment, digest } from "./attachment.ts";
import type { FileMeta } from "./format.ts";
import { wall } from "../ops/fibers.ts";
import { openVerifiedFile } from "./verified-file.ts";
import { oneBytes } from "../mesh/files.ts";
import { type Pace, SLICE } from "./pace.ts";
import type { NormalizedS3Target } from "./backup-config.ts";
import {
  FRAME_PLAIN_MAX,
  SFB1_FRAME_HEADER_LEN,
  SFB1_HEADER_LEN,
  SFB1_TAG_LEN,
  parseEncryptionKey,
  sfb1Open,
  sfb1OpenStream,
  sfb1Seal,
  sfb1SealStream,
} from "./crypto.ts";
import { BATCH, GEN, HASH, STATION, WORKSPACE, type Head, asHead, genMade } from "./format.ts";
import { MANIFEST_MAX_BYTES, loadTranscriptManifest, manifestAllRefs } from "./manifest.ts";
import type { Held, Holding, Place } from "./places.ts";

export const MULTIPART_THRESHOLD = 16 * 1024 * 1024;
export const MULTIPART_PART_SIZE = 8 * 1024 * 1024;
export const DELETE_OBJECTS_BATCH = 1000;
const FILE_READ_PIECE = 1 << 20;

const sha256Hex = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const hmacBuf = (key: Buffer | string, data: Buffer | string): Buffer => createHmac("sha256", key).update(data).digest();
const hmacHex = (key: Buffer | string, data: Buffer | string): string => createHmac("sha256", key).update(data).digest("hex");

/// RFC 3986 percent-encoding (preserves unreserved chars `A-Z a-z 0-9 - _ . ~`).
export function rfc3986Encode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function encodeS3Path(key: string): string {
  return key.split("/").map(rfc3986Encode).join("/");
}

/// Converts epoch ms to AWS SigV4 `{ amzDate: YYYYMMDDTHHMMSSZ, dateStamp: YYYYMMDD }` using pure UTC calendar math.
export function formatAmzDate(ms: number): { amzDate: string; dateStamp: string } {
  const totalSec = Math.floor(ms / 1000);
  const secOfDay = ((totalSec % 86400) + 86400) % 86400;
  const z = Math.floor(totalSec / 86400) + 719468;
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const year = y + (m <= 2 ? 1 : 0);
  const hh = Math.floor(secOfDay / 3600);
  const mm = Math.floor((secOfDay % 3600) / 60);
  const ss = secOfDay % 60;
  const p2 = (n: number) => String(n).padStart(2, "0");
  const p4 = (n: number) => String(n).padStart(4, "0");
  const dateStamp = `${p4(year)}${p2(m)}${p2(d)}`;
  return { dateStamp, amzDate: `${dateStamp}T${p2(hh)}${p2(mm)}${p2(ss)}Z` };
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/\r/g, "&#13;");
}

export function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, ent: string) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent.startsWith("#x")) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    return `&${ent};`;
  });
}

export function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${tag}>`);
  const m = re.exec(xml);
  return m === null ? null : unescapeXml(m[1]!);
}

export function extractAllXmlTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${tag}>`, "g");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(unescapeXml(m[1]!));
  return out;
}

export type S3ClientOptions = {
  signal?: AbortSignal;
  collectCas?: (target: NormalizedS3Target, ws: string, origin: string, candidates: string[]) => Promise<void>;
  now?: () => number;
  multipartThreshold?: number;
  multipartPartSize?: number;
  /// The rate uploads share with the station's other backups (pace.ts); none: sent as fast as the line takes them.
  pace?: Pace;
};

export type SignedS3Request = {
  url: string;
  headers: Record<string, string>;
};

export class S3ConnectionError extends Error {}

export async function verifyS3Conditions(client: S3Client, key: string, body: Buffer, changed: Buffer, etag: string) {
  // Only 412 proves the target checked the precondition. A race (409) proves nothing.
  const refused = async (tag: string | null) => {
    try {
      await client.putConditional(key, body, tag);
      return false;
    } catch (e) {
      if (e instanceof S3HttpError && e.status === 412) return true;
      throw e;
    }
  };
  if (!(await refused(null))) throw new Error("S3 ignored If-None-Match");
  // Replace the marker and try the old tag. A constant ETag cannot fence a stale writer.
  const current = await client.putConditional(key, changed, etag);
  if (current === etag || !(await refused(etag))) throw new Error("S3 ignored If-Match");
  return current;
}

export class S3HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type S3Version = { size: number; etag: string | null };
export type S3Write = S3Version & { sha256: string };

/// Only a valid conditional range without a response tag permits a full digest check.
export class S3MissingETag extends Error {}

export const S3_RANGE_MAX = 16 * 1024 * 1024;

function checkS3Limit(n: number) {
  if (!Number.isSafeInteger(n) || n <= 0 || n > S3_RANGE_MAX) throw new Error("Invalid S3 read limit");
}

function writeTag(tag: string | null): string | null {
  return tag && /^"[!#-~]+"$/.test(tag) ? tag : null;
}

// Fetch combines repeated field lines. A comma inside one opaque quoted tag is data.
function checkVersionHeaders(headers: Headers) {
  const tag = headers.get("etag");
  if (tag?.includes(",") && !writeTag(tag) ||
      headers.get("content-length")?.includes(",") || headers.get("content-range")?.includes(",")) {
    throw new Error("Ambiguous S3 response headers");
  }
}

function strongTag(tag: string | null): string {
  if (!tag || !writeTag(tag)) throw new Error("S3 requires a strong ETag");
  return tag;
}

// Complete can start with 200 and whitespace, then finish with an error. Accept only the
// flat result document, including the empty result used by stores without version tags.
function completedTag(xml: string, key: string, bucket: string): string | null {
  const invalid = new Error("Invalid S3 CompleteMultipartUpload response");
  const doc = xml.trim().replace(/^<\?xml\s+[^<>?]*\?>\s*/, "");
  const root = /^<((?:[a-zA-Z_][\w.-]*:)?CompleteMultipartUploadResult)(?:\s+xmlns(?::[\w.-]+)?\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*\s*(\/?)>/.exec(doc);
  if (!root) throw invalid;
  let rest = doc.slice(root[0].length).trimStart();
  if (root[2]) {
    if (rest) throw invalid;
    return null;
  }
  const fields = new Map<string, string>();
  while (rest !== "</" + root[1] + ">") {
    const field = /^<((?:[a-zA-Z_][\w.-]*:)?([a-zA-Z_][\w.-]*))\s*>([^<]*)<\/\1>\s*/.exec(rest);
    if (!field) throw invalid;
    const name = field[2]!, value = field[3]!;
    if (name === "Error" || name === "Code" || name === "Message" || fields.has(name) || /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(value)) throw invalid;
    fields.set(name, unescapeXml(value));
    rest = rest.slice(field[0].length);
  }
  if ((fields.has("Key") && fields.get("Key") !== key) || (fields.has("Bucket") && fields.get("Bucket") !== bucket)) throw invalid;
  return writeTag(fields.get("ETag") ?? null);
}

export function isS3Conflict(error: unknown): boolean {
  return error instanceof S3HttpError && (error.status === 409 || error.status === 412);
}

export class S3Client {
  readonly target: NormalizedS3Target;
  readonly #signal: AbortSignal | undefined;
  readonly #now: () => number;
  readonly #multipartThreshold: number;
  readonly #multipartPartSize: number;
  readonly #pace: Pace | null;

  constructor(target: NormalizedS3Target, opts: S3ClientOptions = {}) {
    this.target = target;
    this.#signal = opts.signal;
    this.#now = opts.now ?? (() => wall.now());
    this.#multipartThreshold = opts.multipartThreshold ?? MULTIPART_THRESHOLD;
    this.#multipartPartSize = opts.multipartPartSize ?? MULTIPART_PART_SIZE;
    this.#pace = opts.pace ?? null;
  }

  /// Computes URL and SigV4 headers for an S3 request.
  signRequest(
    method: string,
    key: string,
    query: Record<string, string>,
    body: Buffer,
    extraHeaders: Record<string, string> = {},
  ): SignedS3Request {
    const base = new URL(this.target.endpoint);
    const basePath = base.pathname.replace(/\/+$/, "");
    let hostHeader: string;
    let urlOrigin: string;
    let canonicalPath: string;
    const cleanKey = key.replace(/^\/+/, "");

    if (this.target.forcePathStyle) {
      hostHeader = base.host;
      urlOrigin = `${base.protocol}//${base.host}`;
      canonicalPath = cleanKey === ""
        ? `${basePath}/${rfc3986Encode(this.target.bucket)}`
        : `${basePath}/${rfc3986Encode(this.target.bucket)}/${encodeS3Path(cleanKey)}`;
    } else {
      const vhost = `${this.target.bucket}.${base.hostname}`;
      hostHeader = base.port !== "" ? `${vhost}:${base.port}` : vhost;
      urlOrigin = `${base.protocol}//${hostHeader}`;
      canonicalPath = cleanKey === "" ? `${basePath}/` : `${basePath}/${encodeS3Path(cleanKey)}`;
    }
    if (!canonicalPath.startsWith("/")) canonicalPath = `/${canonicalPath}`;

    const queryPairs = Object.entries(query)
      .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

    const { amzDate, dateStamp } = formatAmzDate(this.#now());
    const payloadHash = sha256Hex(body);

    const lowerHeaders: Record<string, string> = {
      host: hostHeader,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      lowerHeaders[k.toLowerCase()] = v.trim();
    }

    const headerKeys = Object.keys(lowerHeaders).sort();
    const canonicalHeaders = headerKeys.map((k) => `${k}:${lowerHeaders[k]}\n`).join("");
    const signedHeaders = headerKeys.join(";");
    const canonicalRequest = `${method}\n${canonicalPath}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;

    const scope = `${dateStamp}/${this.target.region}/s3/aws4_request`;
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
    const kDate = hmacBuf(`AWS4${this.target.secretAccessKey}`, dateStamp);
    const kRegion = hmacBuf(kDate, this.target.region);
    const kService = hmacBuf(kRegion, "s3");
    const kSigning = hmacBuf(kService, "aws4_request");
    const signature = hmacHex(kSigning, stringToSign);

    const headers: Record<string, string> = {
      ...extraHeaders,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.target.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    const url = canonicalQuery === "" ? `${urlOrigin}${canonicalPath}` : `${urlOrigin}${canonicalPath}?${canonicalQuery}`;
    return { url, headers };
  }

  async #fetch(
    method: string,
    key: string,
    query: Record<string, string>,
    body: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    this.#signal?.throwIfAborted();
    const { url, headers } = this.signRequest(method, key, query, body, extraHeaders);
    const sends = method !== "GET" && method !== "HEAD" && method !== "DELETE";
    const pace = this.#pace;
    if (!sends || pace === null || !pace.on || body.length === 0) {
      return await fetch(url, { method, headers, signal: this.#signal ?? null, body: sends ? new Uint8Array(body) : undefined });
    }
    if (body.length <= SLICE) {
      await pace.take(body.length);
      return await fetch(url, { method, headers, signal: this.#signal ?? null, body: new Uint8Array(body) });
    }
    // Streamed at the pace, its length said so the request is not chunked (S3 refuses a chunked PUT unsigned so).
    return await fetch(url, {
      signal: this.#signal ?? null,
      method,
      headers: { ...headers, "content-length": String(body.length) },
      // (Node's fetch takes an async iterable as a body)
      body: pace.paced(oneBytes(body)) as unknown as BodyInit,
      duplex: "half",
    } as RequestInit);
  }

  async testConnection(): Promise<void> {
    const prefix = this.target.prefix === "" ? "" : `${this.target.prefix}/`;
    const query: Record<string, string> = { "list-type": "2", "max-keys": "1" };
    if (prefix !== "") query.prefix = prefix;
    const res = await this.#fetch("GET", "", query, Buffer.alloc(0));
    const text = await res.text();
    if (!res.ok) {
      const code = extractXmlTag(text, "Code");
      const msg = extractXmlTag(text, "Message");
      throw new S3HttpError(res.status, code || msg ? `S3 ${res.status}: ${code ?? ""} ${msg ?? ""}`.trim() : `S3 ${res.status}`);
    }
    try {
      await this.#testWrites(prefix + ".stillfail-test/" + randomBytes(16).toString("hex") + ".probe");
    } catch (e) {
      if (e instanceof S3ConnectionError) throw e;
      throw new S3ConnectionError("Check read, write and delete permissions. Inspect .stillfail-test/ for leftover objects. Use a bucket that supports conditional writes and strong ETags.");
    }
  }

  async #testMarker(key: string) {
    try {
      return await this.getVersioned(key, 4096);
    } catch (e) {
      if (e instanceof S3HttpError && e.status === 404) return null;
      throw e;
    }
  }

  async #testWrites(key: string) {
    if (await this.#testMarker(key)) throw new Error("Existing S3 test object");
    const body = randomBytes(32), changed = randomBytes(32);
    // Only a confirmed creation permits cleanup, even if its response lacks a usable tag.
    const tag = await this.#putConditionalTag(key, body, null);
    let current, found;
    try {
      current = await verifyS3Conditions(this, key, body, changed, strongTag(tag));
    } finally {
      try {
        found = await this.#testMarker(key);
        if (!found || (!found.body.equals(body) && !found.body.equals(changed))) throw new Error("S3 test object changed");
        const result = await this.deleteObjects([key]);
        if (result.errors.length || result.deleted.length !== 1 || result.deleted[0] !== key || await this.#testMarker(key)) {
          throw new Error("Unconfirmed S3 test deletion");
        }
      } catch {
        throw new S3ConnectionError("Check read and delete permissions and inspect the .stillfail-test/ folder before trying again.");
      }
    }
    if (!found.body.equals(changed) || found.etag !== current) throw new Error("S3 test write did not persist");
  }

  async listPrefix(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const complete = await this.listPrefixPages(prefix, (page) => {
      keys.push(...page);
      return true;
    });
    if (!complete) throw new Error("incomplete S3 listing");
    return keys;
  }

  async listPrefixPages(prefix: string, take: (keys: string[]) => boolean | Promise<boolean>, startAfter?: string): Promise<boolean> {
    let token: string | null = null;
    const seen = new Set<string>();
    for (let n = 0; n < 1000; n++) {
      const query: Record<string, string> = { "list-type": "2", prefix };
      if (token !== null) query["continuation-token"] = token;
      else if (startAfter) query["start-after"] = startAfter;
      const res = await this.#fetch("GET", "", query, Buffer.alloc(0));
      const xml = await res.text();
      if (!res.ok) throw new S3HttpError(res.status, `S3 ListObjectsV2 failed (${res.status}): ${extractXmlTag(xml, "Message") ?? xml.slice(0, 200)}`);
      const truncated = extractXmlTag(xml, "IsTruncated");
      if (truncated !== "true" && truncated !== "false") throw new Error("invalid S3 listing");
      const more = await take(extractAllXmlTags(xml, "Key"));
      if (truncated === "false") return true;
      const next = extractXmlTag(xml, "NextContinuationToken");
      if (!next || seen.has(next) || !more) return false;
      seen.add(next);
      token = next;
    }
    return false;
  }

  async getObject(key: string, maxBytes?: number): Promise<Buffer> {
    const res = await this.#fetch("GET", key, {}, Buffer.alloc(0));
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new S3HttpError(res.status, `S3 GET ${key} failed (${res.status}): ${extractXmlTag(text, "Message") ?? text.slice(0, 200)}`);
    }
    if (maxBytes === undefined) {
      return Buffer.from(await res.arrayBuffer());
    }
    return this.#bounded(res, maxBytes, `transcript manifest exceeds max bytes (${MANIFEST_MAX_BYTES})`);
  }

  async #bounded(res: Response, maxBytes: number, message: string): Promise<Buffer> {
    const cl = res.headers.get("content-length");
    if (cl !== null && cl !== "") {
      const n = Number(cl);
      if (Number.isFinite(n) && n > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new Error(message);
      }
    }
    if (res.body !== null) {
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(message);
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        reader.releaseLock();
      }
      return chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(message);
    }
    return buf;
  }

  /// A suffix longer than the object returns the whole object. An absolute range must fit in full.
  async getRange(key: string, offset: number | null, length: number, etag?: string) {
    checkS3Limit(length);
    if (offset !== null && (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + length))) {
      throw new Error("Invalid S3 range");
    }
    const range = offset === null ? `bytes=-${length}` : `bytes=${offset}-${offset + length - 1}`;
    // Node appends Accept-Encoding: identity for Range. Signing a second copy breaks SigV4.
    const headers: Record<string, string> = { range };
    if (etag !== undefined) headers["if-match"] = strongTag(etag);
    const res = await this.#fetch("GET", key, {}, Buffer.alloc(0), headers);
    try {
      if (res.status !== 206) throw new S3HttpError(res.status, `S3 range failed (${res.status})`);
      const match = /^bytes ([0-9]{1,16})-([0-9]{1,16})\/([0-9]{1,16})$/.exec(res.headers.get("content-range") ?? "");
      const total = Number(match?.[3]);
      const start = offset ?? Math.max(0, total - length);
      const end = offset === null ? total - 1 : start + length - 1;
      if (!Number.isSafeInteger(total) || total <= 0 || end >= total || Number(match?.[1]) !== start || Number(match?.[2]) !== end) {
        throw new Error("Invalid S3 Content-Range");
      }
      const answer = await this.#version(res, end - start + 1);
      if (answer.body.length !== end - start + 1) throw new Error("S3 range length changed");
      if (etag !== undefined && answer.etag === null) throw new S3MissingETag("Missing S3 range ETag");
      if (etag !== undefined && etag !== answer.etag) throw new Error("S3 range ETag changed");
      return { ...answer, total };
    } finally {
      await res.body?.cancel().catch(() => {});
    }
  }

  async getVersioned(key: string, maxBytes: number) {
    checkS3Limit(maxBytes);
    const res = await this.#fetch("GET", key, {}, Buffer.alloc(0), { "accept-encoding": "identity" });
    try {
      if (res.status !== 200) throw new S3HttpError(res.status, `S3 GET failed (${res.status})`);
      return await this.#version(res, maxBytes);
    } finally {
      await res.body?.cancel().catch(() => {});
    }
  }

  async #version(res: Response, limit: number) {
    checkVersionHeaders(res.headers);
    const size = res.headers.get("content-length");
    if ((res.headers.get("content-encoding") ?? "identity") !== "identity" ||
        (size !== null && (!/^[0-9]{1,16}$/.test(size) || Number(size) > limit))) {
      throw new Error("Invalid S3 encoding or length");
    }
    const body = await this.#bounded(res, limit, "S3 response exceeds the byte limit");
    if (size !== null && Number(size) !== body.length) throw new Error("S3 response length changed");
    return { body, etag: res.headers.get("etag") };
  }

  /// One PUT only. A multipart completion must never bypass the precondition.
  async putConditional(key: string, body: Buffer, etag: string | null): Promise<string> {
    return strongTag(await this.#putConditionalTag(key, body, etag));
  }

  async #putConditionalTag(key: string, body: Buffer, etag: string | null) {
    if (body.length > S3_RANGE_MAX) throw new Error("S3 conditional PUT exceeds the byte limit");
    const headers: Record<string, string> = { "content-type": "application/octet-stream" };
    if (etag === null) headers["if-none-match"] = "*";
    else headers["if-match"] = strongTag(etag);
    const res = await this.#fetch("PUT", key, {}, body, headers);
    await res.body?.cancel().catch(() => {});
    if (res.status !== 200) throw new S3HttpError(res.status, `S3 conditional PUT failed (${res.status})`);
    return res.headers.get("etag");
  }

  async headVersion(key: string, etag: string): Promise<S3Version | null> {
    const answer = await this.headObject(key, strongTag(etag));
    if (answer === null) return null;
    if (!Number.isSafeInteger(answer.size) || answer.size < 0) throw new Error("Invalid S3 HEAD length");
    if (answer.etag != null && answer.etag !== etag) throw new Error("S3 HEAD ETag changed");
    return { size: answer.size, etag: answer.etag ?? null };
  }

  /// Only a 404 means absence. Conditional reads also require a full, unencoded object length.
  async headObject(key: string, etag?: string): Promise<{ size: number; etag?: string | null } | null> {
    const headers: Record<string, string> = etag === undefined ? {} : { "if-match": strongTag(etag), "accept-encoding": "identity" };
    const res = await this.#fetch("HEAD", key, {}, Buffer.alloc(0), headers);
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) return null;
    if (etag === undefined ? !res.ok : res.status !== 200) throw new S3HttpError(res.status, "S3 HEAD failed (" + res.status + ")");
    checkVersionHeaders(res.headers);
    const length = res.headers.get("content-length") ?? "";
    const size = Number(length);
    if (etag === undefined) return { size: Number.isFinite(size) ? size : -1 };
    if (res.body !== null || res.headers.has("content-range") || (res.headers.get("content-encoding") ?? "identity") !== "identity" ||
        !/^[0-9]{1,16}$/.test(length)) throw new Error("Invalid S3 HEAD response");
    return { size, etag: res.headers.get("etag") };
  }

  async getObjectStream(key: string): Promise<AsyncIterable<Buffer>> {
    const res = await this.#fetch("GET", key, {}, Buffer.alloc(0));
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new S3HttpError(res.status, `S3 GET ${key} failed (${res.status}): ${extractXmlTag(text, "Message") ?? text.slice(0, 200)}`);
    }
    if (res.body === null) {
      return (async function* () {})();
    }
    const reader = res.body.getReader();
    return (async function* () {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          if (value !== undefined && value.byteLength > 0) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
      } finally {
        reader.releaseLock();
      }
    })();
  }

  async putObject(key: string, bytes: Buffer, onTag?: (tag: string | null) => void): Promise<void> {
    const res = await this.#fetch("PUT", key, {}, bytes, { "content-type": "application/octet-stream", "accept-encoding": "identity" });
    const { etag } = await this.#uploadResponse(res, "PUT", 0);
    onTag?.(writeTag(etag));
  }

  async putTracked(key: string, bytes: Buffer): Promise<S3Write> {
    const write: S3Write = { size: bytes.length, sha256: sha256Hex(bytes), etag: null };
    await this.putObject(key, bytes, tag => { write.etag = tag; });
    return write;
  }

  // fetch asks for gzip unless told otherwise and keeps content-encoding after decoding, which #version refuses:
  // every request read through it asks for identity (R2 compresses its XML answers).
  async #uploadResponse(res: Response, operation: string, limit: number) {
    try {
      if (res.status !== 200) throw new S3HttpError(res.status, "S3 " + operation + " failed (" + res.status + ")");
      if (res.headers.has("content-range")) throw new Error("Unexpected S3 upload range");
      return await this.#version(res, limit);
    } finally {
      await res.body?.cancel().catch(() => {});
    }
  }

  // Count the original stream once, outside the request and its transport retries.
  async putStreamTracked(key: string, stream: AsyncIterable<Buffer>): Promise<S3Write> {
    const hash = createHash("sha256");
    let size = 0, complete = false;
    let etag: string | null = null;
    async function* tracked() {
      for await (const bytes of stream) {
        hash.update(bytes);
        size += bytes.length;
        // A producer may reuse its buffer while the multipart uploader still holds this piece.
        yield Buffer.from(bytes);
      }
      complete = true;
    }
    await this.putStream(key, tracked(), tag => { etag = tag; });
    if (!complete) throw new Error("Incomplete S3 upload");
    return { size, sha256: hash.digest("hex"), etag };
  }

  /// Buffer up to the single PUT threshold, then upload parts and abort on any failure.
  async putStream(key: string, stream: AsyncIterable<Buffer>, onTag?: (tag: string | null) => void): Promise<void> {
    const threshold = this.#multipartThreshold;
    const partSize = this.#multipartPartSize;

    let buf: Buffer[] = [];
    let bufLen = 0;
    let uploadId: string | null = null;
    const parts: { partNumber: number; etag: string }[] = [];

    const flushPart = async (data: Buffer): Promise<void> => {
      const partNumber = parts.length + 1;
      const res = await this.#fetch("PUT", key, { partNumber: String(partNumber), uploadId: uploadId! }, data, { "accept-encoding": "identity" });
      const { etag } = await this.#uploadResponse(res, "UploadPart", 0);
      if (!etag) throw new Error("Missing S3 part ETag");
      parts.push({ partNumber, etag: /[<&>]/.test(etag) ? escapeXml(etag) : etag });
    };

    const startMultipart = async (): Promise<void> => {
      const res = await this.#fetch("POST", key, { uploads: "" }, Buffer.alloc(0), { "content-type": "application/octet-stream", "accept-encoding": "identity" });
      const xml = (await this.#uploadResponse(res, "CreateMultipartUpload", 65536)).body.toString("utf8");
      const id = extractXmlTag(xml, "UploadId");
      if (id === null || id === "") throw new Error("S3 CreateMultipartUpload returned no UploadId");
      uploadId = id;
    };

    const takeChunk = (n: number): Buffer => {
      const all = Buffer.concat(buf, bufLen);
      const head = all.subarray(0, n);
      const rest = all.subarray(n);
      buf = rest.length > 0 ? [rest] : [];
      bufLen = rest.length;
      return head;
    };

    try {
      for await (const piece of stream) {
        if (piece.length === 0) continue;
        buf.push(piece);
        bufLen += piece.length;
        if (uploadId === null && bufLen > threshold) {
          await startMultipart();
        }
        if (uploadId !== null) {
          while (bufLen >= partSize) {
            await flushPart(takeChunk(partSize));
          }
        }
      }
      if (uploadId === null) {
        const body = Buffer.concat(buf, bufLen);
        await this.putObject(key, body, onTag);
        return;
      }
      if (bufLen > 0) {
        await flushPart(Buffer.concat(buf, bufLen));
      }
      const completeXml = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
      const res = await this.#fetch("POST", key, { uploadId }, Buffer.from(completeXml, "utf8"), { "content-type": "application/xml", "accept-encoding": "identity" });
      const { body, etag: header } = await this.#uploadResponse(res, "CompleteMultipartUpload", 65536);
      const tag = completedTag(new TextDecoder("utf-8", { fatal: true }).decode(body), key, this.target.bucket);
      if (tag && header !== null && tag !== header) throw new Error("Conflicting S3 CompleteMultipartUpload ETags");
      onTag?.(tag);
    } catch (e) {
      if (uploadId !== null) {
        await this.#fetch("DELETE", key, { uploadId }, Buffer.alloc(0)).catch(() => {});
      }
      throw e;
    }
  }

  async deleteObject(key: string): Promise<void> {
    const res = await this.#fetch("DELETE", key, {}, Buffer.alloc(0));
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new S3HttpError(res.status, `S3 DELETE ${key} failed (${res.status}): ${extractXmlTag(text, "Message") ?? text.slice(0, 200)}`);
    }
  }

  async deleteObjects(keys: string[]): Promise<{ deleted: string[]; errors: { key: string; code: string; message: string }[] }> {
    const deleted: string[] = [];
    const errors: { key: string; code: string; message: string }[] = [];
    if (keys.length === 0) return { deleted, errors };
    for (let i = 0; i < keys.length; i += DELETE_OBJECTS_BATCH) {
      const batch = keys.slice(i, i + DELETE_OBJECTS_BATCH);
      const xml = `<Delete><Quiet>false</Quiet>${batch.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join("")}</Delete>`;
      const body = Buffer.from(xml, "utf8");
      const contentMd5 = createHash("md5").update(body).digest("base64");
      const res = await this.#fetch("POST", "", { delete: "" }, body, {
        "content-md5": contentMd5,
        "content-type": "application/xml",
      });
      const text = await res.text();
      if (!res.ok) {
        throw new S3HttpError(res.status, `S3 DeleteObjects failed (${res.status}): ${extractXmlTag(text, "Message") ?? text.slice(0, 200)}`);
      }
      const batchAccounted = new Set<string>();
      const deletedRe = /<(?:[A-Za-z0-9_.-]+:)?Deleted(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?Deleted>/g;
      let m: RegExpExecArray | null;
      while ((m = deletedRe.exec(text)) !== null) {
        const k = extractXmlTag(m[1]!, "Key");
        if (k !== null) {
          deleted.push(k);
          batchAccounted.add(k);
        }
      }
      const errorRe = /<(?:[A-Za-z0-9_.-]+:)?Error(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?Error>/g;
      while ((m = errorRe.exec(text)) !== null) {
        const block = m[1]!;
        const k = extractXmlTag(block, "Key") ?? "";
        errors.push({
          key: k,
          code: extractXmlTag(block, "Code") ?? "UnknownError",
          message: extractXmlTag(block, "Message") ?? "",
        });
        if (k !== "") batchAccounted.add(k);
      }
      for (const k of batch) {
        if (!batchAccounted.has(k)) {
          errors.push({ key: k, code: "MissingFromResponse", message: "key omitted from S3 DeleteObjects response" });
        }
      }
    }
    return { deleted, errors };
  }
}

async function* oneChunk(bytes: Buffer): AsyncIterable<Buffer> {
  yield bytes;
}

/// End-to-end encrypted S3/R2 place implementing `Place` + discovery (`origins`) and streaming restore (`read`).
export class S3Place implements Place {
  readonly target: NormalizedS3Target;
  readonly client: S3Client;
  readonly #key: Buffer;
  /// Cached present `fileTag`s per `${ws}\n${origin}` from the last `held()` listing.
  readonly #presentFileTags = new Map<string, Set<string>>();
  /// Orphan `fileTag`s (`fileTags \ referencedTags`) discovered by `held()` ONLY when every listed head was verified.
  readonly #orphanFileTags = new Map<string, Set<string>>();
  /// Per `${ws}\n${origin}` set of `gen`s whose `head/<gen>.enc` failed verification in `held()`.
  readonly #unverifiedGens = new Map<string, Set<string>>();
  /// Per `${ws}\n${origin}` -> `gen` -> referenced `files`, (for older gens) `transcriptFiles`, verified `manifestRefs` (root + leaves + chunks), and `manifestMeta` (root + leaves).
  readonly #genRefHashes = new Map<
    string,
    Map<string, { files: Record<string, number>; transcriptFiles?: Record<string, number>; manifestRefs?: Set<string>; manifestMeta?: Set<string> }>
  >();
  /// Last head reconciled against `#orphanFileTags` per `${ws}\n${origin}` (present ONLY while orphans are non-empty, for O(delta) incremental checks).
  readonly #lastOrphanHead = new Map<string, Head>();
  /// Per `${ws}\n${origin}` -> `gen` -> listed batch names (so `retireOldGens` can delete old gens' batches too).
  readonly #genBatches = new Map<string, Map<string, string[]>>();

  readonly #meta = new Map<string, FileMeta>();
  readonly #casFiles = new Set<string>();
  readonly #candidates = new Map<string, Set<string>>();
  readonly #collect: S3ClientOptions["collectCas"];

  withPublication<T>(ws: string, origin: string, run: () => Promise<T>): Promise<T> {
    return withCas(casPrefix(this.target.prefix,this.#key,ws,origin),run);
  }

  #cas(ws: string, origin: string, hash: string): string {
    return casKey(this.target.prefix,this.#key,ws,origin,hash);
  }

  #remember(head: Head): void {
    for (const [hash,meta] of Object.entries(head.fileMeta ?? {})) this.#meta.set(this.#cas(head.workspace,head.origin,hash),meta);
    for (const hash of Object.keys(head.transcriptFiles ?? {})) this.#casFiles.add(this.#cas(head.workspace,head.origin,hash));
  }

  async liveRoots(ws: string, origin: string): Promise<Set<string>> {
    const held = await this.held(ws,origin);
    if (held.hasUnverifiedHead || held.unverifiedGens?.length) throw new Error("cannot verify every S3 generation");
    const roots = new Set<string>();
    for (const {head} of held.gens) {
      if (!head) continue;
      for (const m of Object.values(head.fileMeta ?? {})) roots.add(this.#cas(ws,origin,m.storedSha256));
      for (const hash of Object.keys(head.transcriptFiles ?? {})) roots.add(this.#cas(ws,origin,hash));
    }
    for (const refs of this.#genRefHashes.get(ws+"\n"+origin)?.values() ?? []) {
      for (const hash of refs.manifestRefs ?? []) if (!refs.manifestMeta?.has(hash)) roots.add(this.#cas(ws,origin,hash));
    }
    return roots;
  }

  constructor(target: NormalizedS3Target, opts: S3ClientOptions = {}, client?: S3Client) {
    this.target = target;
    this.#collect = opts.collectCas;
    this.client = client ?? new S3Client(target, opts);
    this.#key = parseEncryptionKey(target.encryptionKey);
  }

  wsTag(ws: string): string {
    return hmacHex(this.#key, `ws:${ws}`).slice(0, 32);
  }

  originTag(origin: string): string {
    return hmacHex(this.#key, `origin:${origin}`).slice(0, 32);
  }

  fileTag(hash: string): string {
    return hmacHex(this.#key, `file:${hash}`);
  }

  #prefixed(rel: string): string {
    return this.target.prefix === "" ? rel : `${this.target.prefix}/${rel}`;
  }

  #headKey(ws: string, origin: string, gen: string): string {
    return this.#prefixed(`${this.wsTag(ws)}/${this.originTag(origin)}/head/${gen}.enc`);
  }

  #batchKey(ws: string, origin: string, gen: string, name: string): string {
    return this.#prefixed(`${this.wsTag(ws)}/${this.originTag(origin)}/log/${gen}/${name}.enc`);
  }

  #fileKey(ws: string, origin: string, hash: string): string {
    return this.#prefixed(`${this.wsTag(ws)}/${this.originTag(origin)}/files/${this.fileTag(hash)}.enc`);
  }

  async #readManifestObject(ws: string, origin: string, hash: string, maxBytes: number): Promise<Buffer | null> {
    const frames = Math.max(1, Math.ceil(maxBytes / FRAME_PLAIN_MAX) + 1);
    const maxEncoded = maxBytes + SFB1_HEADER_LEN + frames * (SFB1_FRAME_HEADER_LEN + SFB1_TAG_LEN);
    try {
      const enc = await this.client.getObject(this.#fileKey(ws, origin, hash), maxEncoded);
      const plain = sfb1Open(this.#key, { ws, origin, logicalPath: `files/${hash}` }, enc);
      if (plain.length > maxBytes) {
        throw new Error(`transcript manifest exceeds max bytes (${MANIFEST_MAX_BYTES})`);
      }
      return plain;
    } catch (e) {
      if (e instanceof S3HttpError && e.status === 404) return null;
      throw e;
    }
  }

  async held(ws: string, origin: string): Promise<Held> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin)) throw new Error("not a copy's name");
    const wt = this.wsTag(ws);
    const ot = this.originTag(origin);
    const base = this.#prefixed(`${wt}/${ot}/`);
    const keys = await this.client.listPrefix(base);

    const cas = new Set(await this.client.listPrefix(casPrefix(this.target.prefix,this.#key,ws,origin)));
    const headGens: string[] = [];
    const batchesByGen = new Map<string, string[]>();
    const fileTags = new Set<string>();

    for (const fullKey of keys) {
      if (!fullKey.startsWith(base)) continue;
      const rel = fullKey.slice(base.length);
      if (rel.startsWith("head/") && rel.endsWith(".enc")) {
        const gen = rel.slice("head/".length, -".enc".length);
        if (GEN.test(gen)) headGens.push(gen);
      } else if (rel.startsWith("log/") && rel.endsWith(".enc")) {
        const rest = rel.slice("log/".length, -".enc".length);
        const slash = rest.indexOf("/");
        if (slash > 0) {
          const gen = rest.slice(0, slash);
          const batch = rest.slice(slash + 1);
          if (GEN.test(gen) && BATCH.test(batch)) {
            let list = batchesByGen.get(gen);
            if (list === undefined) batchesByGen.set(gen, (list = []));
            list.push(batch);
          }
        }
      } else if (rel.startsWith("files/") && rel.endsWith(".enc")) {
        const tag = rel.slice("files/".length, -".enc".length);
        if (HASH.test(tag)) fileTags.add(tag);
      }
    }

    this.#presentFileTags.set(`${ws}\n${origin}`, fileTags);

    const allGens = new Set<string>([...headGens, ...batchesByGen.keys()]);
    const headMap = new Map<string, Head | null>();
    await Promise.all(
      headGens.map(async (gen) => {
        try {
          const enc = await this.client.getObject(this.#headKey(ws, origin, gen));
          const plain = sfb1Open(this.#key, { ws, origin: ot, logicalPath: `head/${gen}` }, enc);
          const parsed = asHead(JSON.parse(plain.toString("utf8")));
          if (parsed !== null && parsed.origin === origin && parsed.workspace === ws && parsed.gen === gen) {
            this.#remember(parsed);
            headMap.set(gen, parsed);
          } else {
            headMap.set(gen, null);
          }
        } catch {
          headMap.set(gen, null);
        }
      }),
    );

    const gens: Holding[] = [];
    const presentHashes = new Set<string>();
    const referencedTags = new Set<string>();
    const unverified = new Set<string>();
    const manifestRefsByGen = new Map<string, Set<string>>();
    const manifestMetaByGen = new Map<string, Set<string>>();
    await Promise.all(
      headGens.map(async (gen) => {
        const head = headMap.get(gen) ?? null;
        if (head === null) {
          unverified.add(gen);
          return;
        }
        if (head.transcriptManifest !== undefined) {
          try {
            const resolved = await loadTranscriptManifest(head.transcriptManifest, (h, maxBytes) => this.#readManifestObject(ws, origin, h, maxBytes));
            const refs = manifestAllRefs(resolved);
            if (head.transcriptFiles !== undefined) {
              for (const h in head.transcriptFiles) {
                if (Object.hasOwn(head.transcriptFiles, h)) refs.add(h);
              }
            }
            manifestRefsByGen.set(gen, refs);
            manifestMetaByGen.set(gen, new Set([resolved.rootHash, ...resolved.leafHashes]));
          } catch {
            unverified.add(gen);
          }
        }
      }),
    );
    const allHeadsVerified = unverified.size === 0;
    const byGen = new Map<string, { files: Record<string, number>; transcriptFiles?: Record<string, number>; manifestRefs?: Set<string>; manifestMeta?: Set<string> }>();
    for (const gen of allGens) {
      const head = headMap.get(gen) ?? null;
      const batches = (batchesByGen.get(gen) ?? []).sort();
      gens.push({ gen, head, batches });
      if (head !== null) {
        const manifestRefs = manifestRefsByGen.get(gen);
        const manifestMeta = manifestMetaByGen.get(gen);
        for (const h of Object.keys(head.files)) {
          const tag = this.fileTag(h);
          referencedTags.add(tag);
          const meta = head.fileMeta?.[h];
          if (meta ? cas.has(this.#cas(ws,origin,meta.storedSha256)) : fileTags.has(tag)) presentHashes.add(h);
        }
        for (const h of Object.keys(head.transcriptFiles ?? {})) {
          const tag = this.fileTag(h);
          referencedTags.add(tag);
          if (fileTags.has(tag) || cas.has(this.#cas(ws,origin,h))) presentHashes.add(h);
        }
        if (manifestRefs !== undefined) {
          for (const h of manifestRefs) {
            const tag = this.fileTag(h);
            referencedTags.add(tag);
            if (fileTags.has(tag) || cas.has(this.#cas(ws,origin,h))) presentHashes.add(h);
          }
        }
        byGen.set(gen, {
          files: head.files,
          transcriptFiles: head.transcriptFiles,
          ...(manifestRefs !== undefined ? { manifestRefs } : {}),
          ...(manifestMeta !== undefined ? { manifestMeta } : {}),
        });
      }
    }
    const scopeKey = `${ws}\n${origin}`;
    if (unverified.size > 0) this.#unverifiedGens.set(scopeKey, unverified);
    else this.#unverifiedGens.delete(scopeKey);
    this.#genRefHashes.set(scopeKey, byGen);
    if (allHeadsVerified) {
      for (const head of headMap.values()) if (head) {
        for (const m of Object.values(head.fileMeta ?? {})) cas.delete(this.#cas(ws,origin,m.storedSha256));
        for (const h of Object.keys(head.transcriptFiles ?? {})) cas.delete(this.#cas(ws,origin,h));
      }
      for (const refs of manifestRefsByGen.values()) for (const h of refs) {
        const path = this.#cas(ws,origin,h);
        if (cas.delete(path)) this.#casFiles.add(path);
      }
      this.#candidates.set(scopeKey,cas);
    } else this.#candidates.delete(scopeKey);
    this.#genBatches.set(scopeKey, batchesByGen);
    if (allHeadsVerified) {
      const orphans = new Set<string>();
      for (const tag of fileTags) {
        if (!referencedTags.has(tag)) orphans.add(tag);
      }
      if (orphans.size > 0) {
        this.#orphanFileTags.set(scopeKey, orphans);
        const single = headMap.size === 1 ? ([...headMap.values()][0] ?? null) : null;
        if (single !== null) this.#lastOrphanHead.set(scopeKey, single);
        else this.#lastOrphanHead.delete(scopeKey);
      } else {
        this.#orphanFileTags.delete(scopeKey);
        this.#lastOrphanHead.delete(scopeKey);
      }
    } else {
      this.#orphanFileTags.delete(scopeKey);
      this.#lastOrphanHead.delete(scopeKey);
    }
    gens.sort((a, b) => genMade(a.gen) - genMade(b.gen) || (a.gen < b.gen ? -1 : 1));
    return {
      gens,
      files: [...presentHashes],
      ...(unverified.size > 0 ? { hasUnverifiedHead: true, unverifiedGens: [...unverified] } : {}),
    };
  }

  #reconcileOrphans(scopeKey: string, head: Head, manifestRefs?: Set<string>): void {
    const orphans = this.#orphanFileTags.get(scopeKey);
    if (orphans === undefined || orphans.size === 0) {
      this.#lastOrphanHead.delete(scopeKey);
      return;
    }
    const prev = this.#lastOrphanHead.get(scopeKey);
    const incremental = prev !== undefined && prev.gen === head.gen && prev.transcriptManifest === head.transcriptManifest;
    for (const h in head.files) {
      if (!Object.hasOwn(head.files, h)) continue;
      if (incremental && Object.hasOwn(prev.files, h)) continue;
      orphans.delete(this.fileTag(h));
      if (orphans.size === 0) break;
    }
    if (orphans.size > 0 && head.transcriptFiles !== undefined) {
      const prevTf = incremental ? prev.transcriptFiles : undefined;
      for (const h in head.transcriptFiles) {
        if (!Object.hasOwn(head.transcriptFiles, h)) continue;
        if (prevTf !== undefined && Object.hasOwn(prevTf, h)) continue;
        orphans.delete(this.fileTag(h));
        if (orphans.size === 0) break;
      }
    }
    if (orphans.size > 0 && manifestRefs !== undefined) {
      for (const h of manifestRefs) {
        orphans.delete(this.fileTag(h));
        if (orphans.size === 0) break;
      }
    } else if (orphans.size > 0 && head.transcriptManifest !== undefined) {
      orphans.delete(this.fileTag(head.transcriptManifest));
    }
    if (orphans.size === 0) {
      this.#orphanFileTags.delete(scopeKey);
      this.#lastOrphanHead.delete(scopeKey);
    } else {
      this.#lastOrphanHead.set(scopeKey, head);
    }
  }

  async put(ws: string, origin: string, gen: string, kind: "batch" | "head", name: string, bytes: Buffer, head?: Head): Promise<void> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin) || !GEN.test(gen)) throw new Error("not a copy's name");
    if (kind === "batch") {
      if (!BATCH.test(name)) throw new Error("not a batch's name");
      const enc = sfb1Seal(this.#key, { ws, origin, logicalPath: `log/${gen}/${name}` }, bytes);
      await this.client.putObject(this.#batchKey(ws, origin, gen, name), enc);
    } else {
      let parsed: Head | null = head ?? null;
      if (parsed === null) {
        try {
          parsed = asHead(JSON.parse(bytes.toString("utf8")));
        } catch {
          parsed = null;
        }
      }
      let manifestRefs: Set<string> | undefined;
      let manifestMeta: Set<string> | undefined;
      if (parsed !== null && parsed.transcriptManifest !== undefined) {
        // Verify the full 2-level manifest BEFORE overwriting the remote head object so a broken manifest
        // can never clobber a previously valid head/<gen>.enc.
        const resolved = await loadTranscriptManifest(parsed.transcriptManifest, (h, maxBytes) => this.#readManifestObject(ws, origin, h, maxBytes));
        manifestRefs = manifestAllRefs(resolved);
        manifestMeta = new Set([resolved.rootHash, ...resolved.leafHashes]);
        // Dual-field head (transcriptManifest + inline transcriptFiles): union inline keys into manifestRefs
        // so current-gen inline-only chunks are never deleted by drop().
        if (parsed.transcriptFiles !== undefined) {
          for (const h in parsed.transcriptFiles) {
            if (Object.hasOwn(parsed.transcriptFiles, h)) manifestRefs.add(h);
          }
        }
      }
      if (parsed) {
        const fileMeta: Record<string, FileMeta> = {};
        for (const h of Object.keys(parsed.files)) {
          const m = this.#meta.get(this.#cas(ws,origin,h));
          if (m) fileMeta[h] = m;
        }
        if (Object.keys(fileMeta).length) bytes = Buffer.from(JSON.stringify({ ...parsed,fileMeta }));
      }
      const ot = this.originTag(origin);
      const enc = sfb1Seal(this.#key, { ws, origin: ot, logicalPath: `head/${gen}` }, bytes);
      await this.client.putObject(this.#headKey(ws, origin, gen), enc);
      const scopeKey = `${ws}\n${origin}`;
      const unverified = this.#unverifiedGens.get(scopeKey);
      const wasUnverified = unverified !== undefined && unverified.size > 0;
      if (unverified !== undefined) {
        unverified.delete(gen);
        if (unverified.size === 0) this.#unverifiedGens.delete(scopeKey);
      }
      if (parsed !== null) {
        let byGen = this.#genRefHashes.get(scopeKey);
        if (byGen === undefined) this.#genRefHashes.set(scopeKey, (byGen = new Map()));
        // Current gen only needs `files` (and verified `manifestRefs`/`manifestMeta`, which already unions any dual-field `transcriptFiles`)
        // protected in `drop()` (never retains 246k inline `transcriptFiles` on inline-only heads).
        byGen.set(gen, {
          files: parsed.files,
          ...(manifestRefs !== undefined ? { manifestRefs } : {}),
          ...(manifestMeta !== undefined ? { manifestMeta } : {}),
        });
        if (wasUnverified && !this.#unverifiedGens.has(scopeKey)) {
          // Last unverified gen just self-healed: rebuild orphan set from presentFileTags minus all verified gen refs
          // so pruneOrphans() can resume reclamation immediately without waiting for another held() roundtrip.
          const present = this.#presentFileTags.get(scopeKey);
          if (present !== undefined && present.size > 0) {
            const referenced = new Set<string>();
            for (const refs of byGen.values()) {
              for (const h in refs.files) if (Object.hasOwn(refs.files, h)) referenced.add(this.fileTag(h));
              if (refs.transcriptFiles !== undefined) {
                for (const h in refs.transcriptFiles) if (Object.hasOwn(refs.transcriptFiles, h)) referenced.add(this.fileTag(h));
              }
              if (refs.manifestRefs !== undefined) {
                for (const h of refs.manifestRefs) referenced.add(this.fileTag(h));
              }
            }
            if (parsed.transcriptFiles !== undefined) {
              for (const h in parsed.transcriptFiles) if (Object.hasOwn(parsed.transcriptFiles, h)) referenced.add(this.fileTag(h));
            }
            const orphans = new Set<string>();
            for (const tag of present) if (!referenced.has(tag)) orphans.add(tag);
            if (orphans.size > 0) {
              this.#orphanFileTags.set(scopeKey, orphans);
              this.#lastOrphanHead.set(scopeKey, parsed);
            } else {
              this.#orphanFileTags.delete(scopeKey);
              this.#lastOrphanHead.delete(scopeKey);
            }
          }
        } else {
          this.#reconcileOrphans(scopeKey, parsed, manifestRefs);
        }
      }
    }
  }

  async putFile(ws: string, origin: string, hash: string, source: string | Buffer, role?: "attachment" | "chunk", size?: number): Promise<void> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin) || !HASH.test(hash)) throw new Error("not a file's hash");
    if (role) {
      const vf = typeof source === "string" ? await openVerifiedFile(source, hash) : null;
      try {
        let stream = vf ? vf.stream() : oneChunk(source as Buffer);
        let stored = hash;
        const original = this.#cas(ws,origin,hash);
        let meta: FileMeta | undefined;
        if (role === "attachment") {
          if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw new Error("invalid attachment size");
          meta = { origSha256:hash, origSize:size, storedSha256:hash, storedSize:size, codec:"raw" };
          if (size >= 16384 && size <= 16777216) {
            const parts: Buffer[] = [];
            let total = 0;
            for await (const b of stream) {
              total += b.length;
              if (total > size) throw new Error("attachment grew during export");
              parts.push(b);
            }
            const packed = await packAttachment(Buffer.concat(parts));
            if (packed.meta.origSha256 !== hash || total !== size) throw new Error("attachment changed during export");
            meta = packed.meta;
            stored = meta.storedSha256;
            stream = oneChunk(packed.bytes);
          }
        }
        const path = this.#cas(ws,origin,stored);
        if (Buffer.isBuffer(source) && digest(source) !== hash) throw new Error("wrong CAS source");
        if (await this.client.headObject(path) === null) {
          await this.client.putStream(path,sfb1SealStream(this.#key,{ ws,origin,logicalPath:"cas/"+stored },stream));
        }
        if (meta) this.#meta.set(original,meta);
        this.#casFiles.add(path);
        return;
      } finally { await vf?.close(); }
    }
    if (Buffer.isBuffer(source)) {
      const encStream = sfb1SealStream(this.#key, { ws, origin, logicalPath: `files/${hash}` }, oneChunk(source));
      await this.client.putStream(this.#fileKey(ws, origin, hash), encStream);
    } else {
      const vf = await openVerifiedFile(source, hash);
      try {
        const encStream = sfb1SealStream(this.#key, { ws, origin, logicalPath: `files/${hash}` }, vf.stream());
        await this.client.putStream(this.#fileKey(ws, origin, hash), encStream);
      } finally {
        await vf.close();
      }
    }
    const tag = this.fileTag(hash);
    const scopeKey = `${ws}\n${origin}`;
    this.#presentFileTags.get(scopeKey)?.add(tag);
    this.#orphanFileTags.get(scopeKey)?.delete(tag);
  }

  async drop(
    ws: string,
    origin: string,
    gen: string,
    batches: string[],
    files: string[],
    opts?: { allowCurrentGenTranscripts?: boolean },
  ): Promise<void> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin) || !GEN.test(gen)) throw new Error("not a copy's name");
    const scopeKey = `${ws}\n${origin}`;
    const unverified = this.#unverifiedGens.get(scopeKey);
    const allVerified = unverified === undefined || unverified.size === 0;
    const byGen = this.#genRefHashes.get(scopeKey);
    const allowCurrentGenTranscripts = opts?.allowCurrentGenTranscripts === true;
    const isProtectedHash = (hash: string): boolean => {
      if (byGen === undefined) return false;
      for (const [otherGen, refs] of byGen) {
        if (Object.hasOwn(refs.files, hash)) return true;
        if (otherGen !== gen) {
          if (refs.transcriptFiles !== undefined && Object.hasOwn(refs.transcriptFiles, hash)) return true;
          if (refs.manifestRefs !== undefined && refs.manifestRefs.has(hash)) return true;
        } else {
          if (refs.manifestMeta !== undefined && refs.manifestMeta.has(hash)) return true;
          if (!allowCurrentGenTranscripts && refs.manifestRefs !== undefined && refs.manifestRefs.has(hash)) return true;
        }
      }
      return false;
    };
    const keys: string[] = [];
    const fileKeyToTag = new Map<string, string>();
    for (const b of batches) {
      if (BATCH.test(b)) keys.push(this.#batchKey(ws, origin, gen, b));
    }
    if (allVerified) {
      for (const f of files) {
        if (!HASH.test(f)) continue;
        if (isProtectedHash(f)) continue;
        const meta = this.#meta.get(this.#cas(ws,origin,f));
        const path = this.#cas(ws,origin,meta?.storedSha256 ?? f);
        if (meta || this.#casFiles.has(path)) {
          let pending = this.#candidates.get(scopeKey);
          if (!pending) this.#candidates.set(scopeKey,pending = new Set());
          pending.add(path);
        }
        const tag = this.fileTag(f);
        const k = this.#fileKey(ws, origin, f);
        keys.push(k);
        fileKeyToTag.set(k, tag);
      }
    }
    if (keys.length === 0) return;
    const { deleted, errors } = await this.client.deleteObjects(keys);
    const tags = this.#presentFileTags.get(scopeKey);
    const orphans = this.#orphanFileTags.get(scopeKey);
    for (const k of deleted) {
      const tag = fileKeyToTag.get(k);
      if (tag !== undefined) {
        tags?.delete(tag);
        orphans?.delete(tag);
      }
    }
    const realErrors: { key: string; code: string; message: string }[] = [];
    for (const err of errors) {
      if (err.code === "NoSuchKey") {
        const tag = fileKeyToTag.get(err.key);
        if (tag !== undefined) {
          tags?.delete(tag);
          orphans?.delete(tag);
        }
      } else {
        realErrors.push(err);
      }
    }
    if (realErrors.length > 0) {
      const sample = realErrors[0]!;
      throw new Error(`S3 DeleteObjects failed for ${realErrors.length} key(s): ${sample.key} (${sample.code}: ${sample.message})`);
    }
  }

  async pruneOrphans(ws: string, origin: string, liveHead?: Head): Promise<void> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin)) throw new Error("not a copy's name");
    const scopeKey = `${ws}\n${origin}`;
    const unverified = this.#unverifiedGens.get(scopeKey);
    if (unverified !== undefined && unverified.size > 0) return;
    if (liveHead !== undefined) {
      let manifestRefs: Set<string> | undefined;
      if (liveHead.transcriptManifest !== undefined) {
        try {
          const resolved = await loadTranscriptManifest(liveHead.transcriptManifest, (h, maxBytes) => this.#readManifestObject(ws, origin, h, maxBytes));
          manifestRefs = manifestAllRefs(resolved);
        } catch {
          let u = this.#unverifiedGens.get(scopeKey);
          if (u === undefined) this.#unverifiedGens.set(scopeKey, (u = new Set()));
          u.add(liveHead.gen);
          this.#orphanFileTags.delete(scopeKey);
          this.#lastOrphanHead.delete(scopeKey);
          return;
        }
      }
      this.#reconcileOrphans(scopeKey, liveHead, manifestRefs);
    }
    const pending = this.#candidates.get(scopeKey);
    if (pending?.size && this.#collect) {
      await this.#collect(this.target,ws,origin,[...pending]);
      pending.clear();
    }
    const orphans = this.#orphanFileTags.get(scopeKey);
    if (orphans === undefined || orphans.size === 0) {
      this.#lastOrphanHead.delete(scopeKey);
      return;
    }
    const wt = this.wsTag(ws);
    const ot = this.originTag(origin);
    const keys: string[] = [];
    const keyToTag = new Map<string, string>();
    for (const tag of orphans) {
      const k = this.#prefixed(`${wt}/${ot}/files/${tag}.enc`);
      keys.push(k);
      keyToTag.set(k, tag);
    }
    const { deleted, errors } = await this.client.deleteObjects(keys);
    const tags = this.#presentFileTags.get(scopeKey);
    for (const k of deleted) {
      const tag = keyToTag.get(k);
      if (tag !== undefined) {
        orphans.delete(tag);
        tags?.delete(tag);
      }
    }
    const realErrors: { key: string; code: string; message: string }[] = [];
    for (const err of errors) {
      if (err.code === "NoSuchKey") {
        const tag = keyToTag.get(err.key);
        if (tag !== undefined) {
          orphans.delete(tag);
          tags?.delete(tag);
        }
      } else {
        realErrors.push(err);
      }
    }
    if (orphans.size === 0) {
      this.#orphanFileTags.delete(scopeKey);
      this.#lastOrphanHead.delete(scopeKey);
    }
    if (realErrors.length > 0) {
      const sample = realErrors[0]!;
      throw new Error(`S3 pruneOrphans failed for ${realErrors.length} key(s): ${sample.key} (${sample.code}: ${sample.message})`);
    }
  }

  /// Retires older generations' `head/<oldGen>.enc` and `log/<oldGen>/<batch>.enc` once `currentGen` is fully
  /// synced, releasing `k.others` / `#genRefHashes` protection on deleted sessions' attachments.
  async retireOldGens(ws: string, origin: string, currentGen: string): Promise<string[]> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin) || !GEN.test(currentGen)) throw new Error("not a copy's name");
    const scopeKey = `${ws}\n${origin}`;
    const unverified = this.#unverifiedGens.get(scopeKey);
    if (unverified !== undefined && unverified.size > 0) return [];
    const byGen = this.#genRefHashes.get(scopeKey);
    const batchesByGen = this.#genBatches.get(scopeKey);
    const curMade = genMade(currentGen);
    const oldGens = new Set<string>();
    if (byGen !== undefined) {
      for (const g of byGen.keys()) if (g !== currentGen && genMade(g) <= curMade) oldGens.add(g);
    }
    if (batchesByGen !== undefined) {
      for (const g of batchesByGen.keys()) if (g !== currentGen && genMade(g) <= curMade) oldGens.add(g);
    }
    if (oldGens.size === 0) return [];
    const keys: string[] = [];
    for (const g of oldGens) {
      keys.push(this.#headKey(ws, origin, g));
      for (const b of batchesByGen?.get(g) ?? []) {
        if (BATCH.test(b)) keys.push(this.#batchKey(ws, origin, g, b));
      }
    }
    if (keys.length > 0) {
      const { errors } = await this.client.deleteObjects(keys);
      const realErrors = errors.filter((e) => e.code !== "NoSuchKey");
      if (realErrors.length > 0) {
        const sample = realErrors[0]!;
        throw new Error(`S3 retireOldGens failed for ${realErrors.length} key(s): ${sample.key} (${sample.code}: ${sample.message})`);
      }
    }
    for (const g of oldGens) {
      byGen?.delete(g);
      batchesByGen?.delete(g);
    }
    // Recompute orphan file tags now that old generations no longer protect their exclusive files.
    const present = this.#presentFileTags.get(scopeKey);
    if (present !== undefined && present.size > 0 && byGen !== undefined) {
      const referenced = new Set<string>();
      for (const refs of byGen.values()) {
        for (const h in refs.files) if (Object.hasOwn(refs.files, h)) referenced.add(this.fileTag(h));
        if (refs.transcriptFiles !== undefined) {
          for (const h in refs.transcriptFiles) if (Object.hasOwn(refs.transcriptFiles, h)) referenced.add(this.fileTag(h));
        }
        if (refs.manifestRefs !== undefined) {
          for (const h of refs.manifestRefs) referenced.add(this.fileTag(h));
        }
      }
      const orphans = new Set<string>();
      for (const tag of present) if (!referenced.has(tag)) orphans.add(tag);
      if (orphans.size > 0) this.#orphanFileTags.set(scopeKey, orphans);
      else this.#orphanFileTags.delete(scopeKey);
      this.#lastOrphanHead.delete(scopeKey);
    }
    return [...oldGens];
  }

  /// Discovers all backed-up stations for `ws` in this S3 bucket using only `ws` and `encryptionKey`.
  async origins(ws: string): Promise<{ origin: string; heads: Head[] }[]> {
    if (!WORKSPACE.test(ws)) return [];
    const base = this.#prefixed(`${this.wsTag(ws)}/`);
    const keys = await this.client.listPrefix(base);
    const headEntries: { originTag: string; gen: string; key: string }[] = [];
    for (const fullKey of keys) {
      if (!fullKey.startsWith(base)) continue;
      const rel = fullKey.slice(base.length);
      const parts = rel.split("/");
      if (parts.length === 3 && parts[1] === "head" && parts[2]!.endsWith(".enc")) {
        const originTag = parts[0]!;
        const gen = parts[2]!.slice(0, -".enc".length);
        if (/^[0-9a-f]{32}$/.test(originTag) && GEN.test(gen)) {
          headEntries.push({ originTag, gen, key: fullKey });
        }
      }
    }

    const byOrigin = new Map<string, Head[]>();
    await Promise.all(
      headEntries.map(async ({ originTag, gen, key }) => {
        try {
          const enc = await this.client.getObject(key);
          const plain = sfb1Open(this.#key, { ws, origin: originTag, logicalPath: `head/${gen}` }, enc);
          const head = asHead(JSON.parse(plain.toString("utf8")));
          if (head === null || head.workspace !== ws || head.gen !== gen) return;
          if (this.originTag(head.origin) !== originTag) return;
          this.#remember(head);
          let list = byOrigin.get(head.origin);
          if (list === undefined) byOrigin.set(head.origin, (list = []));
          list.push(head);
        } catch {
          // skip unreadable or foreign-keyed heads
        }
      }),
    );

    return [...byOrigin.entries()].map(([origin, heads]) => ({
      origin,
      heads: heads.sort((a, b) => genMade(a.gen) - genMade(b.gen) || (a.gen < b.gen ? -1 : 1)),
    }));
  }

  /// Streaming read and decrypt of a `head`, `batch`, or `file` for restore.
  async read(ws: string, origin: string, gen: string | null, name: string): Promise<AsyncIterable<Buffer>> {
    if (!WORKSPACE.test(ws) || !STATION.test(origin) || (gen !== null && !GEN.test(gen))) {
      throw new Error("not a copy's name");
    }
    if (gen === null) {
      if (!HASH.test(name)) throw new Error("not a file's hash");
      const original = this.#cas(ws,origin,name);
      const m = this.#meta.get(original);
      const hash = m?.storedSha256 ?? name;
      const path = this.#cas(ws,origin,hash);
      const ctx = { ws, origin, logicalPath:"cas/"+hash };
      if (m && m.codec !== "raw") {
        const stored = sfb1Open(this.#key,ctx,await this.client.getObject(path,18*1024*1024));
        return oneChunk((await unpackAttachment(stored,m)).bytes);
      }
      if (m || this.#casFiles.has(path) || await this.client.headObject(path) !== null) {
        try {
          return sfb1OpenStream(this.#key,ctx,await this.client.getObjectStream(path));
        } catch (e) {
          if (m || !(e instanceof S3HttpError && e.status === 404)) throw e;
        }
      }
      const encStream = await this.client.getObjectStream(this.#fileKey(ws, origin, name));
      return sfb1OpenStream(this.#key, { ws, origin, logicalPath: `files/${name}` }, encStream);
    }
    if (name === "head.json") {
      const encStream = await this.client.getObjectStream(this.#headKey(ws, origin, gen));
      return sfb1OpenStream(this.#key, { ws, origin: this.originTag(origin), logicalPath: `head/${gen}` }, encStream);
    }
    if (!BATCH.test(name)) throw new Error("not a batch's name");
    const encStream = await this.client.getObjectStream(this.#batchKey(ws, origin, gen, name));
    return sfb1OpenStream(this.#key, { ws, origin, logicalPath: `log/${gen}/${name}` }, encStream);
  }
}
