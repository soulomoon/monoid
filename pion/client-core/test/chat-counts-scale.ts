import assert from "node:assert/strict";
import type { Run } from "../../../scripts/scale-gate.ts";
import { printOf } from "../../../web/src/core/sql-meter.ts";

// Only the three plain batches in each core. The fixture gains nonempty projects as well as
// chats. Count the actual PK ranges the SQL visits, including buckets rejected by its filters.
// List counts cost O(nonempty buckets per station), at most 16 per distinct project (including NULL).
// Cap each bucket at 64 steps and growth at ceil(1.1 × base) + 8. With 64 fixed buckets,
// pion-scale-gate also requires ≤1.05× the steps for 10× the chats in both cores.
const perBucket: Record<string, number> = {
  "0edc647cf3c124a6": 64, "c61c5cea607498d5": 112, "57f2775884008c2f": 144,
  "785b2b2abca5b0e0": 64, "ef2ac674f59d1911": 160, "09d28254d0beb999": 144,
  "0c54ce0b6232b6b1": 144, "49679e04c6bc9c9b": 144,
};
export type Buckets = Record<string, number>;

export function countBuckets(buckets: Buckets, statement: string, stations: unknown, select: (sql: string, ids: string) => unknown) {
  if (!statement.includes("FROM chat_counts")) return;
  const { fp } = printOf(statement);
  if (!perBucket[fp]) return;
  assert.equal(typeof stations, "string");
  // The raw fixture connection keeps this probe out of both the statement meter and the byte counters.
  buckets[fp] = Number(select("SELECT count(*) FROM chat_counts WHERE station IN (SELECT value FROM json_each(?))", String(stations)));
}

// Keep calls, fullscan, autoindex and every other fingerprint intact. Scale only the two
// step fields, after checking both absolute cost and growth per nonempty bucket.
export function byChatBuckets(name: string, small: Run, big: Run, one: Buckets, many: Buckets): Run {
  const sql = { ...big.sql };
  for (const [fp, limit] of Object.entries(perBucket)) {
    const a = small.sql[fp], b = big.sql[fp];
    if (!a && !b) continue;
    const label = `${name} ${fp}`;
    assert.equal(a?.[0], 1, `${label}: expected one batch at base size`);
    assert.equal(b?.[0], 1, `${label}: expected one batch at larger size`);
    // An empty range still costs one seek.
    const n = Math.max(1, one[fp]), m = Math.max(1, many[fp]);
    const x = a[1] / n, y = b[1] / m;
    assert.ok(x <= limit && y <= limit && y <= Math.ceil(x * 1.1) + 8,
      `${label}: steps/bucket ${a[1]}/${n} → ${b[1]}/${m}, limit ${limit}`);
    if (m > n) sql[fp] = [b[0], Math.ceil(b[1] * n / m), b[2], b[3], b[4], Math.ceil(b[5] * n / m)];
  }
  return { ...big, sql };
}
