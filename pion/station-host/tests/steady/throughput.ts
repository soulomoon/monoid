import assert from "node:assert/strict";

export const duration = 60_000;
const windowMs = 10_000;

export function measure(start: number) {
  const windows = Array.from({ length: duration / windowMs }, () => ({
    http: 0, reads: 0, writes: 0, calls: 0, tcp: 0, delivered: [0, 0, 0, 0],
  }));
  const at = (ms: number) => windows[Math.floor((ms - start) / windowMs)];
  return {
    windows,
    completed(kind: "http" | "reads" | "writes" | "calls" | "tcp", ms = performance.now()) {
      const w = at(ms);
      if (w) w[kind]++;
    },
    delivered(device: number, ms = performance.now()) {
      const w = at(ms);
      if (w) w.delivered[device] = w.delivered[device]! + 1;
    },
    verify() {
      for (const [i, w] of windows.entries()) {
        const detail = "window " + (i + 1) + " " + JSON.stringify(w);
        assert.ok(w.http >= 500, "HTTP throughput below 50/s in " + detail);
        // 36 of the 40 scheduled batches of 8 + 1 + 2 + 2 in each window.
        assert.ok(w.reads >= 288 && w.writes >= 36 && w.calls >= 72 && w.tcp >= 72,
          "mixed load below 90% in " + detail);
        assert.ok(w.delivered.every(n => n > 0), "stalled overview stream in " + detail);
      }
      assert.ok(windows.reduce((sum, w) => sum + w.http, 0) >= 3000);
    },
  };
}
