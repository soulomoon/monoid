// Shared S1A conditional-validation ETag helpers matching Pion `readops_core/src/s1a_etag.pion`.
import { createHash } from "node:crypto";

export type ViewerScope = { sub?: string; email?: string; role?: string; workspace?: string; home?: boolean };

export function sortedRuntimesCsv(runtimes: Iterable<string>): string {
  const uniq = new Set<string>();
  for (const r of runtimes) if (r.length > 0) uniq.add(r);
  return [...uniq].sort().join(",");
}

export function viewerScopeOf(viewer: ViewerScope): string {
  return `${viewer.sub ?? ""}\0${viewer.email ?? ""}\0${viewer.role ?? ""}\0${viewer.workspace ?? ""}\0${viewer.home === false ? "0" : "1"}`;
}

export function s1aTag(kind: "overview" | "marks" | "shared", viewer: ViewerScope, extra: string, body: Buffer | string): string {
  const h = createHash("sha256");
  h.update(`s1a:${kind}:v1\0${viewerScopeOf(viewer)}\0${extra}\0`);
  h.update(body);
  return `"${h.digest("hex").slice(0, 32)}"`;
}

export function matchesIfNoneMatch(headers: Record<string, string>, tag: string): boolean {
  const held = Object.entries(headers).find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
  return held !== undefined && held.split(",").some((t) => t.trim() === tag);
}
