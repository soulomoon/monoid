// The store diffs and keeps strings. Give each subscriber its own buffer: the worker transfers its ownership.
import type { AnyOp } from "./collections.ts";
import type { CoreMessage, Topic } from "./protocol.ts";
import { isObject, utf8 } from "./util.ts";

export function subscriptionWire(topic: Topic, msg: CoreMessage): CoreMessage {
  if (topic.topic !== "chat" || !("value" in msg || "delta" in msg) || msg.bytes !== undefined) return msg;
  const parts: Uint8Array[] = [];
  let size = 0;
  let paths = 0;
  function part(path: string, text: unknown): number[] | undefined {
    if (parts.length >= 4 || path.length > 1024 || typeof text !== "string" || !text || text.length > 16384 - size) return;
    if (/[\0\uD800-\uDFFF]/u.test(text)) return;
    const cost = utf8(JSON.stringify(path)).length;
    if (paths + cost > 1024) return;
    const bytes = utf8(text);
    if (size + bytes.length > 16384) return;
    const at = size;
    parts.push(bytes);
    size += bytes.length;
    paths += cost;
    return [at, bytes.length];
  }
  function map(value: unknown): Record<string, number[]> | undefined {
    if (!isObject(value)) return;
    const spans: Record<string, number[]> = Object.create(null);
    const before = parts.length;
    for (const path of Object.keys(value)) {
      const span = part(path, value[path]);
      if (span) spans[path] = span;
    }
    return parts.length > before ? spans : undefined;
  }
  function whole(value: unknown): unknown {
    if (!isObject(value) || !("inlinePreviews" in value)) return value;
    const { inlinePreviews, ...rest } = value;
    const spans = map(inlinePreviews);
    return spans ? { ...rest, inlinePreviews: spans } : rest;
  }
  function change(op: AnyOp): AnyOp {
    if (!("set" in op)) return op;
    const { path, set } = op;
    if (!path.length) {
      const value = whole(set);
      return value === set ? op : { path, set: value };
    }
    if (path[0] !== "inlinePreviews" || path.length > 2) return op;
    const value = path.length === 1 ? map(set) : typeof path[1] === "string" ? part(path[1], set) : undefined;
    return value ? { path, set: value } : { path, remove: true };
  }
  let out: CoreMessage;
  if ("value" in msg) {
    const value = whole(msg.value);
    if (value === msg.value) return msg;
    out = { ...msg, value };
  } else {
    let delta: AnyOp[] | undefined;
    for (const [i, op] of msg.delta.entries()) {
      const next = change(op);
      if (next !== op) (delta ??= msg.delta.slice())[i] = next;
    }
    if (!delta) return msg;
    out = { ...msg, delta };
  }
  if (!size) return out;
  if (parts.length === 1) return { ...out, bytes: parts[0]! };
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return { ...out, bytes };
}
