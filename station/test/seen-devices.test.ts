// The devices that came to a station (src/mesh/seen-devices.ts): kept on disk off the station's thread, so a device's
// connection waits on no file, and read back after a restart once written.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SeenDevices } from "../src/mesh/seen-devices.ts";
import { timeFiles } from "../src/ops/file-waits.ts";

test("a device seen is kept without the station's thread waiting on the disk, and read back after a restart", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "seen-devices-")), "mesh", "seen.json");
  const seen = new SeenDevices(path);
  const timed = timeFiles();
  try {
    for (let i = 0; i < 50; i++) seen.saw(1000 + i, { workspace: "w1", sub: `s${i % 5}`, email: `${i % 5}@x` }, `d${i}`, null, { kind: "app", label: `#${i}` });
    await seen.written();
    assert.equal(timed.take().calls, 0);
  } finally {
    timed.stop();
  }
  const again = new SeenDevices(path);
  assert.deepEqual(again.of("w1", 2000, "s0", true), seen.of("w1", 2000, "s0", true));
  assert.equal(again.of("w1", 2000, "s0", true).length, 50);
});

// A device comes from a new endpoint each time its app starts (its iroh endpoint is not its base key): kept as one row
// by its base key, or a station that a team used for a month listed hundreds of rows of a few dozen devices, and every
// read of GET /lock/devices carried them all.
test("a device that comes from many endpoints is one row, by its base key; a file of before is made one row a device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seen-devices-"));
  const path = join(dir, "seen.json");
  // (as a file of before kept them: 803 rows, 80 devices by their base keys, one older client with no base key)
  const rows: unknown[] = [];
  for (let i = 0; i < 800; i++) {
    const b = i % 80;
    rows.push({ workspace: "w1", sub: `s${b % 8}`, email: `${b % 8}@x`, role: "member", device: `e${i}`, base: `b${b}`, kind: "app", label: i < 80 ? null : `Mac ${b}`, first_seen: 1000 + i, last_seen: 2000 + i });
  }
  for (let i = 0; i < 3; i++) rows.push({ workspace: "w1", sub: "old", email: "old@x", device: `o${i}`, base: null, kind: null, label: null, first_seen: 500 + i, last_seen: 600 + i });
  writeFileSync(path, JSON.stringify(rows));
  const seen = new SeenDevices(path);
  const listed = seen.of("w1", 3000, "s0", true);
  assert.equal(listed.length, 80 + 3);
  const b5 = listed.find((r) => r.base === "b5")!;
  // (its latest endpoint and what that said; when it first came)
  assert.deepEqual(b5, { workspace: "w1", sub: "s5", email: "5@x", role: "member", device: "e725", base: "b5", kind: "app", label: "Mac 5", first_seen: 1005, last_seen: 2725 });
  await seen.written();
  assert.equal((JSON.parse(readFileSync(path, "utf8")) as unknown[]).length, 83, "the file written again as one row a device");
  // Again from a new endpoint: the same row, its latest endpoint.
  seen.saw(4000, { workspace: "w1", sub: "s5", email: "5@x" }, "e-new", "b5", { kind: "app", label: "Mac 5" });
  const again = seen.of("w1", 4000, "s5", false).filter((r) => r.base === "b5");
  assert.equal(seen.of("w1", 4000, "s5", false).length, 10, "s5's ten devices, each once");
  assert.deepEqual(again.map((r) => [r.device, r.base, r.first_seen, r.last_seen]), [["e-new", "b5", 1005, 4000]]);
  // Its endpoint come once without its lock proof: still that row.
  seen.saw(7700, { workspace: "w1", sub: "s5", email: "5@x" }, "e-new", null, null);
  assert.deepEqual(seen.of("w1", 7700, "s5", false).filter((r) => r.device === "e-new").map((r) => [r.device, r.base, r.last_seen]), [["e-new", "b5", 7700]]);
  // One that came first without its base key, then with it: one row.
  seen.saw(7800, { workspace: "w1", sub: "s9", email: "9@x" }, "f1", null, { kind: "web" });
  seen.saw(7900, { workspace: "w1", sub: "s9", email: "9@x" }, "f1", "b9", null);
  assert.deepEqual(seen.of("w1", 7900, "s9", false).map((r) => [r.device, r.base, r.kind, r.first_seen]), [["f1", "b9", "web", 7800]]);
  // Older clients, with no base key, stay one row an endpoint.
  assert.equal(seen.of("w1", 7900, "old", false).length, 3);
  // Members and roles read as before.
  assert.equal(seen.members("w1").get("s5"), "5@x");
  assert.equal(seen.roles("w1").get("s5"), "member");
});
