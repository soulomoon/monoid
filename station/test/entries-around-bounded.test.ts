import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readerBinary } from "../src/read/mb-reader.ts";
import type { Readers } from "../src/read/pool.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";

type Statement = { text: string; calls: number; steps: number; fullscan: number; sorts: number; autoindex: number };
const last = "SELECT MAX(n) AS n FROM entries WHERE thread = ?";
const lookup = "SELECT n FROM entries WHERE thread = ? AND ts = ? AND kind <> ? LIMIT ?";
const range = "SELECT * FROM entries WHERE thread = ? AND n >= CAST(? AS INTEGER) AND n <= CAST(? AS INTEGER) ORDER BY n";

// Keep the target in the middle as the thread grows. An index walk from either end would visit more rows.
async function measured(readers: Readers, thread: number, depth: number, hit: boolean) {
  const n = depth / 2;
  const params = [["from", "1"], ["to", "50"], ["aroundTs", hit ? `t${n}` : "missing"]];
  await readers.meterAll({ take: true, cold: true });
  const answer = JSON.parse(await readers.read("entries", { thread: String(thread), params, viewer: { email: "pat@example.com" } }, "en"));
  const meters = await readers.meterAll({ take: true }) as { entries: Statement[]; other: { calls: number } }[];
  assert.equal(answer.last, depth);
  assert.equal(answer.seq, hit ? n : null);
  assert.deepEqual(answer.entries.map((e: { n: number; ts: string }) => [e.n, e.ts]),
    Array.from({ length: hit ? 100 : 0 }, (_, i) => [n - 50 + i, `t${n - 50 + i}`]));

  const steps = new Map<string, number>();
  for (const meter of meters) {
    assert.equal(meter.other.calls, 0);
    for (const s of meter.entries) {
      if (!/\bentries\b/i.test(s.text)) continue;
      assert.equal(s.calls, 1, s.text);
      assert.ok(s.steps > 0, s.text);
      assert.equal(steps.has(s.text), false, s.text);
      assert.deepEqual([s.fullscan, s.sorts, s.autoindex], [0, 0, 0], s.text);
      steps.set(s.text, s.steps);
    }
  }
  assert.deepEqual([...steps.keys()].sort(), (hit ? [last, lookup, range] : [last, lookup]).sort());
  if (process.env.SCALE_READS_PRINT === "1") console.log({ depth, hit, steps: Object.fromEntries(steps) });
  return steps;
}

test("entries around a timestamp take one lookup and at most one window regardless of thread depth", async (t) => {
  const binary = readerBinary();
  const data = mkdtempSync(join(tmpdir(), "entries-around-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await checkDepths(binary, data);
});

async function checkDepths(binary: string, data: string) {
  const store = Store.open(join(data, "stillfail.db"));
  const seed = (depth: number) => {
    const thread = store.openThread("ember", "CHAT", String(depth), null, null).id;
    const put = store.db.prepare("INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at) VALUES (?,?,?,'message','person','pat@example.com','hello',?)");
    store.db.exec("BEGIN IMMEDIATE");
    for (let n = 1; n <= depth; n++) put.run(thread, n, `t${n}`, n);
    store.db.exec("COMMIT");
    return { thread, depth };
  };
  const readers = readersOf(data, binary, 1);
  try {
    const shallow = seed(200);
    const deep = seed(5_000);
    await readers.read("threadList", {}, "en");
    for (const hit of [true, false]) {
      const small = await measured(readers, shallow.thread, shallow.depth, hit);
      const large = await measured(readers, deep.thread, deep.depth, hit);
      for (const [sql, steps] of large) assert.ok(steps <= small.get(sql)!, `${sql}: ${small.get(sql)} → ${steps} steps`);
    }
  } finally {
    readers.close();
    store.close();
  }
}
