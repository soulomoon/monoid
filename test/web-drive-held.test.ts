import assert from "node:assert/strict";
import test from "node:test";
import { DriveHeld } from "../web/src/mbui/drive-held.ts";

const part = (id: number) => ({ call: "drive.upload.part", params: { offset: 0, length: 1, blob: { hostFile: id, size: 3, type: "" } } });
const release = (id: number) => ({ call: "drive.upload.release", params: { blob: { hostFile: id, size: 3, type: "" } } });

test("a drive upload's file the page holds: taken of the host once, kept for every part, let go of as released", () => {
  const host = new Map<number, Blob>([[7, new Blob(["abc"])], [8, new Blob(["xyz"])]]);
  const asked: number[] = [];
  const heldFile = (id: number) => { asked.push(id); const f = host.get(id) ?? null; host.delete(id); return f; };
  const d = new DriveHeld();
  const first = d.take(part(7), heldFile) as { params: { blob: unknown; offset: number } };
  assert.ok(first.params.blob instanceof Blob);
  assert.equal(first.params.offset, 0, "the rest of the call as it was");
  const second = d.take(part(7), heldFile) as { params: { blob: unknown } };
  assert.equal(second.params.blob, first.params.blob, "the same File for the next part");
  assert.deepEqual(asked, [7], "taken of the host once");
  d.take(release(7), heldFile);
  assert.equal(d.has(7), false, "let go of as released");
  // Released before any part went: the host's File taken off it all the same, never left there.
  d.take(release(8), heldFile);
  assert.equal(host.has(8), false);
  assert.equal(d.has(8), false);
  // A file the host has no more: the part goes with no blob (the core refuses it as one with nothing beside it).
  const gone = d.take(part(9), heldFile) as { params: { blob?: unknown } };
  assert.equal("blob" in gone.params, false);
  // The core stopped: nothing kept.
  d.take(part(10), () => new Blob(["q"]));
  d.clear();
  assert.equal(d.has(10), false);
});
