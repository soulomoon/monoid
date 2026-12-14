/// The rate of bytes received (`Status.received`, `gather`): samples out of the window are stepped over, never shifted
/// off one by one, and given back in a bounded array.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Runner } from "../src/runtime.ts";
import { type Gathered, Status } from "../src/status.ts";
import { FakeHost } from "../src/testing.ts";

function rig() {
  const host = new FakeHost();
  const status = new Status(host, new Runner(host.time.clock));
  const gather = () => {
    const into: Gathered = { downs: [], slow: [], recent: 0, window: 0, db: [] };
    status.gather("all", into);
    return { recent: into.recent, window: into.window };
  };
  return { status, gather };
}

test("received: hundreds of samples keep the window's sum and a bounded array", () => {
  const { status, gather } = rig();
  let most = 0;
  for (let i = 0; i < 400; i++) {
    status.received(null, 10);
    most = Math.max(most, status.receivedHeld());
    // (samples every 100 ms: those of the last 3 s, both ends in)
    const within = Math.min(i, 30) + 1;
    assert.deepEqual(gather(), { recent: within * 10, window: Math.min(Math.max(i * 100, 1_000), 3_000) }, `sample ${i}`);
    status.skew += 100;
  }
  // 31 in the window, and fewer than 64 stepped over or less than half the array.
  assert.ok(most <= 31 + 64, `held at most ${most}`);
  assert.ok(status.receivedHeld() <= 31 + 64, `held ${status.receivedHeld()}`);
});

test("received: a burst then quiet gives the array back whole", () => {
  const { status, gather } = rig();
  for (let i = 0; i < 300; i++) status.received(null, 1);
  assert.equal(status.receivedHeld(), 300);
  assert.deepEqual(gather(), { recent: 300, window: 1_000 });
  status.skew += 3_001;
  status.received(null, 7);
  assert.equal(status.receivedHeld(), 1);
  assert.deepEqual(gather(), { recent: 7, window: 1_000 });
});

test("received: window and recent as the first sample goes out of the window", () => {
  const { status, gather } = rig();
  status.received(null, 5);
  status.skew += 500;
  assert.deepEqual(gather(), { recent: 5, window: 1_000 });
  status.skew += 1_500;
  status.received(null, 3);
  assert.deepEqual(gather(), { recent: 8, window: 2_000 });
  status.skew += 1_000;
  // (3 s after the first, it is still counted)
  assert.deepEqual(gather(), { recent: 8, window: 3_000 });
  status.skew += 1;
  // Past it, it is counted no more, but still held until bytes come, so the window stays whole.
  assert.deepEqual(gather(), { recent: 3, window: 3_000 });
  assert.equal(status.receivedHeld(), 2);
  status.received(null, 4);
  assert.equal(status.receivedHeld(), 3);
  // The next bytes step over it: the window now runs from the second.
  assert.deepEqual(gather(), { recent: 7, window: 1_001 });
});
