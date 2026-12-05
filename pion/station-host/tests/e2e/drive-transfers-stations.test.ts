// Files copied into a station's drive from another station's (station/src/drive/module.ts, transfers.ts, grants.ts;
// station/test/drive-transfers.test.ts "from another station with its grant…"), between two of these hosts over the
// mesh: a grant signed by the station the files are on, read with over the station transport (`drive.walk`,
// `drive.part`, `drive.release`) by the one they go to, in parts, the originals let go (to that machine's trash) once
// moved; a grant of another station's key, or one that copies, moves nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { setupRetireHarness, skip, fresh, given, http, pair } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a station's files copied and moved into another's drive with its grant: in parts, the originals let go once moved, a copy's left", { skip, timeout: 120_000 }, async () => {
  const [rootA, rootB] = [fresh("root-a"), fresh("root-b")];
  const big = randomBytes(700 * 1024);
  mkdirSync(join(rootA, "photos"));
  writeFileSync(join(rootA, "photos", "big.bin"), big);
  writeFileSync(join(rootA, "note.md"), "# hi");
  writeFileSync(join(rootA, "kept.txt"), "copied, not moved");
  const { a, stations } = await pair(["src", "dst"], [{ language: "en", drive: { roots: [rootA] } }, { language: "en", drive: { roots: [rootB] } }]);
  const [src, dst] = stations;
  const both = () => `src: ${src.err()}\ndst: ${dst.err()}`;
  const view = await http(dst.door, "/admin-api/drive");
  assert.equal(view.json.transfers, true, view.text);

  // A move: granted on the station the files are on, asked on the one they go to.
  const granted = await http(src.door, "/admin-api/drive/grant", { body: { root: rootA, names: ["photos", "note.md"], move: true } });
  assert.equal(granted.status, 200, granted.text);
  const moved = await http(dst.door, "/admin-api/drive/transfers", { body: { move: true, from: { station: a.id, grant: granted.json.grant, root: rootA, path: "", names: ["photos", "note.md"] }, to: { root: rootB, path: "" } } });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.transfer.from.station, a.id);
  assert.equal(moved.json.transfer.from.stationName, "src");
  const id = moved.json.transfer.id;
  const done = await given("the move done", async () => {
    const t = (await http(dst.door, "/admin-api/drive/transfers")).json.transfers.find((x: any) => x.id === id);
    return t?.state === "done" || t?.state === "failed" ? t : null;
  }, both, 60_000);
  assert.equal(done.state, "done", done.error);
  assert.equal(done.total, big.length + 4);
  assert.equal(done.copied, big.length + 4);
  assert.deepEqual(readFileSync(join(rootB, "photos", "big.bin")), big, "read in parts, put together whole");
  assert.equal(readFileSync(join(rootB, "note.md"), "utf8"), "# hi");
  assert.equal(existsSync(join(rootA, "photos")), false, "moved: let go where it was");
  assert.equal(existsSync(join(rootA, "note.md")), false);

  // A copy: the original stays; a name already there kept beside.
  writeFileSync(join(rootB, "kept.txt"), "already here");
  const copyGrant = await http(src.door, "/admin-api/drive/grant", { body: { root: rootA, names: ["kept.txt"] } });
  const copied = await http(dst.door, "/admin-api/drive/transfers", { body: { from: { station: a.id, grant: copyGrant.json.grant, root: rootA, names: ["kept.txt"] }, to: { root: rootB, path: "" }, conflicts: { "kept.txt": "keep" } } });
  assert.equal(copied.status, 200, copied.text);
  await given("the copy done", async () => (await http(dst.door, "/admin-api/drive/transfers")).json.transfers.find((x: any) => x.id === copied.json.transfer.id && x.state === "done"), both, 60_000);
  assert.equal(readFileSync(join(rootB, "kept 2.txt"), "utf8"), "copied, not moved");
  assert.equal(readFileSync(join(rootB, "kept.txt"), "utf8"), "already here");
  assert.equal(readFileSync(join(rootA, "kept.txt"), "utf8"), "copied, not moved", "a copy leaves the original");

  // A grant that only copies moves nothing: the transfer fails saying so, the original stays.
  const refused = await http(dst.door, "/admin-api/drive/transfers", { body: { move: true, from: { station: a.id, grant: copyGrant.json.grant, root: rootA, names: ["kept.txt"] }, to: { root: rootB, path: "" }, conflicts: { "kept.txt": "replace" } } });
  const failed = await given("the move refused there", async () => (await http(dst.door, "/admin-api/drive/transfers")).json.transfers.find((x: any) => x.id === refused.json.transfer.id && x.state === "failed"), both, 60_000);
  assert.match(failed.error, /copies, and does not move/);
  assert.equal(readFileSync(join(rootA, "kept.txt"), "utf8"), "copied, not moved");

  // A grant this station never signed reads nothing.
  const forged = `${Buffer.from(JSON.stringify({ v: 1, workspace: "w1", home: true, by: "", anywhere: true, root: rootA, path: "", names: ["kept.txt"], move: true, expires: Date.now() + 60_000 })).toString("base64url")}.${Buffer.alloc(32, 1).toString("base64url")}`;
  const bad = await http(dst.door, "/admin-api/drive/transfers", { body: { from: { station: a.id, grant: forged, root: rootA, names: ["kept.txt"] }, to: { root: rootB, path: "" }, conflicts: { "kept.txt": "keep" } } });
  assert.equal(bad.status, 200, bad.text);
  const t = await given("the forged one refused", async () => (await http(dst.door, "/admin-api/drive/transfers")).json.transfers.find((x: any) => x.id === bad.json.transfer.id && x.state === "failed"), both, 60_000);
  assert.match(t.error, /permission/);
  assert.equal(existsSync(join(rootB, "kept 3.txt")), false);
});
