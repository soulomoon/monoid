// Shared S1A conditional-validation ETag helpers matching Pion `readops_core/src/s1a_etag.pion`
// and `pion/station-host/host_mesh/src/s1a_get_etag.pion`.
import { createHash } from "node:crypto";
import type { Answer } from "./request.ts";

export type ViewerScope = { sub?: string; email?: string; role?: string; workspace?: string; home?: boolean };

const NOT_MODIFIED_EMPTY = Buffer.alloc(0);

export function sortedRuntimesCsv(runtimes: Iterable<string>): string {
  const uniq = new Set<string>();
  for (const r of runtimes) if (r.length > 0) uniq.add(r);
  return [...uniq].sort().join(",");
}

export function viewerScopeOf(viewer: ViewerScope): string {
  return `${viewer.sub ?? ""}\0${viewer.email ?? ""}\0${viewer.role ?? ""}\0${viewer.workspace ?? ""}\0${viewer.home === false ? "0" : "1"}`;
}

export function s1aTag(kind: "overview" | "marks" | "shared" | "usage" | "workload" | "pace" | "get", viewer: ViewerScope, extra: string, body: Buffer | string): string {
  const h = createHash("sha256");
  h.update(`s1a:${kind}:v1\0${viewerScopeOf(viewer)}\0${extra}\0`);
  h.update(body);
  return `"${h.digest("hex").slice(0, 32)}"`;
}

export function canonicalApiPath(path: string, search?: string, query?: readonly [string, string][]): string {
  const stripped = path.startsWith("/admin/api/")
    ? path.slice("/admin/api".length)
    : path === "/admin/api"
      ? "/"
      : path.startsWith("/admin/api?")
        ? `/${path.slice("/admin/api".length)}`
        : path;
  if (search !== undefined && search.length > 0) {
    const q = stripped.indexOf("?");
    const base = q >= 0 ? stripped.slice(0, q) : stripped;
    return `${base}${search.startsWith("?") ? search : `?${search}`}`;
  }
  if (stripped.includes("?")) return stripped;
  if (query !== undefined && query.length > 0) {
    return `${stripped}?${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
  }
  return stripped;
}

export function s1aGetTag(viewer: ViewerScope, canonicalPathAndQuery: string, lang: string, body: Buffer | string): string {
  return s1aTag("get", viewer, `${canonicalPathAndQuery}\0${lang}`, body);
}

export function matchesIfNoneMatch(headers: Record<string, string>, tag: string): boolean {
  const held = Object.entries(headers).find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
  return held !== undefined && held.split(",").some((t) => t.trim() === tag);
}

export function applyUniversalS1aGetTag(
  method: string,
  canonicalPathAndQuery: string,
  reqHeaders: Record<string, string>,
  viewer: ViewerScope,
  lang: string,
  answer: Answer,
  preserveHeaders: readonly string[] = [],
): Answer {
  if (method !== "GET" || answer.status !== 200 || !Buffer.isBuffer(answer.body)) return answer;
  if (canonicalPathAndQuery.length === 0) return answer;
  const qAt = canonicalPathAndQuery.indexOf("?");
  const pathname = qAt >= 0 ? canonicalPathAndQuery.slice(0, qAt) : canonicalPathAndQuery;
  if (pathname === "/events") return answer;
  let contentType = "";
  for (const [k, v] of Object.entries(answer.headers)) {
    const low = k.toLowerCase();
    if (
      low === "etag" ||
      low === "stillfail-total" ||
      low === "stillfail-mtime" ||
      low === "stillfail-name" ||
      low === "stillfail-path" ||
      low === "content-disposition"
    ) return answer;
    if (low === "content-type") contentType = v;
  }
  if (!contentType.trim().toLowerCase().startsWith("application/json")) return answer;
  const tag = s1aGetTag(viewer, canonicalPathAndQuery, lang, answer.body);
  if (matchesIfNoneMatch(reqHeaders, tag)) {
    const headers: Record<string, string> = {};
    if (preserveHeaders.length > 0) {
      const keep = new Set(preserveHeaders.map((h) => h.toLowerCase()));
      for (const [k, v] of Object.entries(answer.headers)) {
        if (keep.has(k.toLowerCase())) headers[k] = v;
      }
    }
    headers.etag = tag;
    return { status: 304, headers, body: NOT_MODIFIED_EMPTY };
  }
  return { ...answer, headers: { ...answer.headers, etag: tag } };
}
