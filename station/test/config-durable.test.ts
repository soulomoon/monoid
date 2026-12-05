// ConfigFile.updateDurable (ops/config.ts): an edit in memory and told only once it is on disk; one made by
// `updateSoon` while it was being written kept, both on disk after.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigFile } from "../src/ops/config.ts";

test("an edit by updateSoon while a durable one is written is kept, both in memory and on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ connects: [] }));
  const file = new ConfigFile(dir);
  const seen: string[] = [];
  file.listen((raw) => void seen.push(JSON.stringify((raw.connects ?? []).map((c: { id: string }) => c.id))));
  const durable = file.updateDurable((raw) => void raw.connects.push({ id: "taken" }));
  assert.deepEqual(file.raw().connects, [], "not in memory before it is on disk");
  const soon = file.updateSoon((raw) => void (raw.language = "en"));
  await Promise.all([durable, soon]);
  await file.written();
  assert.deepEqual(file.raw().connects, [{ id: "taken" }]);
  assert.equal(file.raw().language, "en");
  const disk = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.deepEqual([disk.connects, disk.language], [[{ id: "taken" }], "en"], "both on disk");
  assert.deepEqual(seen, ["[]", '["taken"]'], "told once each, the durable one only once written");
});
