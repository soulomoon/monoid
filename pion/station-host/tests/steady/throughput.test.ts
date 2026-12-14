import assert from "node:assert/strict";
import { test } from "node:test";
import { measure } from "./throughput.ts";

test("steady: count only replies inside the six half-open windows", () => {
  const meter = measure(5000);
  for (const t of [4999, 5000, 14999.9, 15000, 64999.9, 65000]) meter.completed("http", t);
  assert.deepEqual(meter.windows.map(w => w.http), [2, 1, 0, 0, 0, 1]);
});

test("steady: a busy window cannot pay for slow HTTP, missing mixed traffic or a stalled device", () => {
  const meter = measure(0);
  for (const w of meter.windows) {
    Object.assign(w, { http: 500, reads: 288, writes: 36, calls: 72, tcp: 72 });
    w.delivered.fill(1);
  }
  meter.verify();
  for (const key of ["http", "reads", "writes", "calls", "tcp"] as const) {
    const a = meter.windows[0]!, b = meter.windows[5]!;
    a[key]++;
    b[key]--;
    assert.throws(() => meter.verify(), /window 6/);
    a[key]--;
    b[key]++;
  }
  meter.windows[2]!.delivered[3] = 0;
  assert.throws(() => meter.verify(), /stalled overview stream in window 3/);
});
