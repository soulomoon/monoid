import { createHmac } from "node:crypto";

const tag = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest("hex");

export function casPrefix(prefix: string, key: Buffer, ws: string, origin: string): string {
  return (prefix ? prefix + "/" : "") + "cas/" + tag(key, "ws:" + ws).slice(0, 32) + "/" + tag(key, "origin:" + origin).slice(0, 32) + "/";
}

export function casKey(prefix: string, key: Buffer, ws: string, origin: string, storedSha256: string): string {
  return casPrefix(prefix, key, ws, origin) + tag(key, "cas:" + storedSha256) + ".enc";
}

/// Serialize each target's publications with its root snapshot and deletion. The queue
/// holds no credentials and drops the last entry on success and failure alike.
const writes = new Map<string, Promise<void>>();
export async function withCas<T>(scope: string, work: () => Promise<T>): Promise<T> {
  const before = writes.get(scope);
  let unlock!: () => void;
  const next = new Promise<void>((resolve) => { unlock = resolve; });
  writes.set(scope, next);
  try {
    await before;
    return await work();
  } finally {
    if (writes.get(scope) === next) writes.delete(scope);
    unlock();
  }
}
