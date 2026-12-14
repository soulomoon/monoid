// Malformed asks and unknown operations cannot open a database or run a statement.
// A slow refusal can still report the reader's elapsed time and its thread's CPU time.
import assert from "node:assert/strict";

export function assertErrorFrame(frame: Record<string, unknown>, expected: Record<string, unknown>) {
  const { readerUs, readerCpuUs, ...error } = frame;
  if ("readerUs" in frame) {
    assert.ok(typeof readerUs === "number" && Number.isSafeInteger(readerUs) && readerUs >= 200_000);
  }
  if ("readerCpuUs" in frame) {
    assert.ok("readerUs" in frame);
    assert.ok(typeof readerCpuUs === "number" && Number.isSafeInteger(readerCpuUs) && readerCpuUs >= 0);
  }
  assert.deepEqual(error, expected);
}
