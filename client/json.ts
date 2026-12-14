/// A JSON value (serde_json::Value).
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export function isObject(v: unknown): v is JsonObject {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/// Keys sorted at every level, as serde_json (a BTreeMap) keeps them: what the Rust core writes and sends.
export function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (isObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort(compareKeys)) out[k] = sorted(v[k]);
    return out;
  }
  return v;
}

/// Rust's string order: by UTF-8 bytes (code points), not UTF-16 units.
export function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  for (let i = 0, j = 0; i < la && j < lb; ) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return la < lb ? -1 : la > lb ? 1 : 0;
}

/// JSON text as serde_json writes it: keys sorted.
export function toJson(v: unknown): string {
  return JSON.stringify(sorted(v));
}

export function arr(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}
/// `v.get(k)` on an object (undefined otherwise).
export function get(v: unknown, k: string | number): unknown {
  if (typeof k === "number") return Array.isArray(v) ? v[k] : undefined;
  return isObject(v) ? v[k] : undefined;
}
