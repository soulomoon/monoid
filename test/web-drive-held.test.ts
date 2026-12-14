import assert from "node:assert/strict";
import test from "node:test";
import { DriveHeld, prepareCoreMessage } from "../web/src/mbui/drive-held.ts";

const part = (id: number) => ({ call: "drive.upload.part", params: { offset: 0, length: 1, blob: { hostFile: id, size: 3, type: "" } } });
const release = (id: number) => ({ call: "drive.upload.release", params: { blob: { hostFile: id, size: 3, type: "" } } });

test("a drive upload's file the page holds: taken of the host once, kept for every part, let go of as released", () => {
  const host = new Map<number, Blob>([[7, new Blob(["abc"])], [8, new Blob(["xyz"])]]);
  const asked: number[] = [];
  const heldFile = (id: number) => { asked.push(id); const f = host.get(id) ?? null; host.delete(id); return f; };
  const d = new DriveHeld();
  const first = d.take(part(7), heldFile);
  const firstMsg = first.message as { params: { blob: { hostFile: number; size: number }; offset: number } };
  assert.deepEqual(firstMsg.params.blob, { hostFile: 7, size: 3, type: "" });
  assert.equal(firstMsg.params.offset, 0, "the rest of the call as it was");
  assert.equal(first.pickedFiles.length, 1);
  assert.equal(first.pickedFiles[0]![0], 7);
  assert.ok(first.pickedFiles[0]![1] instanceof Blob);
  const second = d.take(part(7), heldFile);
  assert.equal(second.pickedFiles[0]![1], first.pickedFiles[0]![1], "the same File for the next part");
  assert.deepEqual(asked, [7], "taken of the host once");
  const rel = d.take(release(7), heldFile);
  assert.deepEqual((rel.message as { params: { blob: { hostFile: number } } }).params.blob.hostFile, 7);
  assert.deepEqual(rel.pickedFiles, []);
  assert.equal(d.has(7), false, "let go of as released");
  // Released before any part went: the host's File taken off it all the same, never left there.
  d.take(release(8), heldFile);
  assert.equal(host.has(8), false);
  assert.equal(d.has(8), false);
  // A file the host has no more: the part goes with no blob (the core refuses it as one with nothing beside it).
  const gone = d.take(part(9), heldFile);
  assert.equal("blob" in (gone.message as { params: Record<string, unknown> }).params, false);
  assert.deepEqual(gone.pickedFiles, []);
  // The core stopped: nothing kept.
  d.take(part(10), () => new Blob(["q"]));
  d.clear();
  assert.equal(d.has(10), false);
});

test("prepareCoreMessage preserves hostBytes and raw bytes for pasted screenshots and stages hostFile Blobs separately", () => {
  const d = new DriveHeld();
  const png = new Uint8Array([137, 80, 78, 71]);
  const pasteMsg = {
    id: 1,
    call: "composer.add",
    params: {
      key: "ws/st:s1",
      station: "ws/st",
      files: [{ id: "f1", name: "image.png", size: 4, blob: { hostBytes: [0, 4], type: "image/png" } }],
    },
  };
  const preparedPaste = prepareCoreMessage(pasteMsg, png, d, () => null) as {
    withBytes: typeof pasteMsg;
    bytes: Uint8Array;
    pickedFiles?: unknown;
  };
  assert.equal(preparedPaste.withBytes, pasteMsg, "hostBytes JSON stays untouched without cloning");
  assert.equal(preparedPaste.bytes, png, "pasted bytes stay beside composer.add");
  assert.equal("pickedFiles" in preparedPaste, false);

  // Empty file keeps its 0-length Uint8Array beside the call so Pion core sees Some(empty), not None.
  const emptyBytes = new Uint8Array(0);
  const emptyMsg = {
    id: 2,
    call: "composer.add",
    params: { files: [{ id: "f2", name: "empty.txt", size: 0, blob: { hostBytes: [0, 0], type: "text/plain" } }] },
  };
  const preparedEmpty = prepareCoreMessage(emptyMsg, emptyBytes, d, () => null) as { withBytes: unknown; bytes: Uint8Array };
  assert.equal(preparedEmpty.withBytes, emptyMsg);
  assert.equal(preparedEmpty.bytes, emptyBytes);

  // Large picked files (hostFile) keep blob.hostFile intact and pass Blobs in pickedFiles; missing hostFile drops blob.
  const video = new Blob(["mp4data"], { type: "video/mp4" });
  const host = new Map<number, Blob>([[3, video]]);
  const heldFile = (id: number) => { const f = host.get(id) ?? null; host.delete(id); return f; };
  const pickedMsg = {
    id: 3,
    call: "composer.add",
    params: {
      files: [
        { id: "v1", name: "clip.mp4", size: 7, blob: { hostFile: 3, size: 7, type: "video/mp4" } },
        { id: "v2", name: "gone.mp4", size: 7, blob: { hostFile: 4, size: 7, type: "video/mp4" } },
      ],
    },
  };
  const preparedPicked = prepareCoreMessage(pickedMsg, null, d, heldFile) as {
    withBytes: { params: { files: { blob?: unknown }[] } };
    bytes?: Uint8Array;
    pickedFiles: [number, Blob][];
  };
  assert.deepEqual(preparedPicked.withBytes.params.files[0]!.blob, { hostFile: 3, size: 7, type: "video/mp4" });
  assert.equal("blob" in preparedPicked.withBytes.params.files[1]!, false);
  assert.equal("bytes" in preparedPicked, false);
  assert.deepEqual(preparedPicked.pickedFiles, [[3, video]]);
  assert.equal(host.size, 0, "taken once from host");
});
