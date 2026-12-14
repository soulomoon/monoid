// Both cores' real frames, before applying a delta. Only parity_cli's line protocol needs base64.
// Keep the original frame for accounting and replay, independent of applyOps' in-place writes.
import assert from "node:assert/strict";
import { isObject } from "../src/util.ts";

type Frame = {
  bytes?: Uint8Array;
  previewBytes64?: string;
  previewJson?: string;
  previewJsonBytes?: number;
};

/// The JSON the host hands over plus its bytes, never the decimal object keys of a stringified Uint8Array.
export function frameBytes(m: unknown): number {
  if (!isObject(m) || !(m.bytes instanceof Uint8Array)) return Buffer.byteLength(JSON.stringify(m));
  const { bytes, ...head } = m;
  return Buffer.byteLength(JSON.stringify(head)) + bytes.byteLength;
}

export function unpackChatFrame<T extends Frame>(frame: T): { message: T; jsonBytes: number; sideBytes: number } {
  if (!frame.bytes && frame.previewBytes64 === undefined) return { message: frame, jsonBytes: frameBytes(frame), sideBytes: 0 };
  const { bytes, previewBytes64, previewJson, previewJsonBytes, ...head } = frame;
  const json = previewJson ?? JSON.stringify(head);
  const jsonBytes = Buffer.byteLength(json);
  if (previewJsonBytes !== undefined) assert.equal(previewJsonBytes, jsonBytes);
  const side = previewBytes64 === undefined ? bytes : Buffer.from(previewBytes64, "base64");
  assert.ok(side);
  const sideBytes = side.byteLength;
  const message = JSON.parse(json);
  if (json.includes('"inlinePreviews"')) {
    assert.ok(sideBytes <= 16384);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let count = 0, at = 0, paths = 0;
    function text(path: string, span: unknown): string {
      assert.ok(Array.isArray(span) && span.length === 2);
      const [start, length] = span;
      assert.equal(start, at);
      assert.ok(Number.isInteger(length) && length > 0 && start + length <= sideBytes);
      paths += Buffer.byteLength(JSON.stringify(path));
      assert.ok(++count <= 4 && paths <= 1024);
      at += length;
      return decoder.decode(side!.subarray(start, at));
    }
    function map(spans?: Record<string, unknown>): void {
      if (spans) for (const path of Object.keys(spans)) spans[path] = text(path, spans[path]);
    }
    map(message.value?.inlinePreviews);
    for (const op of message.delta ?? []) {
      if (!("set" in op)) continue;
      if (!op.path.length) map(op.set?.inlinePreviews);
      else if (op.path[0] === "inlinePreviews") {
        if (op.path.length === 1) map(op.set);
        else op.set = text(op.path[1], op.set);
      }
    }
    assert.equal(at, sideBytes);
  }
  return { message, jsonBytes, sideBytes };
}

/// App replays hold the logical value. Leave the ordinary chat and other topics alone.
export function logicalFrame<T extends Frame>(frame: T): T {
  return frame.bytes ? unpackChatFrame(frame).message : frame;
}
