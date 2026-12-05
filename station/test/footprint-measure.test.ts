// `sessions/footprint.ts` `measureRoom`, as the station runs it (`stillfail-pion --builder footprint`), against the
// TypeScript oracle (`footprint-reference.ts`).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { measureRoom } from "../src/sessions/footprint.ts";
import { measureRoomReference } from "./footprint-reference.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test("measureRoom by stillfail-pion matches the TS oracle 0-diff", { skip: pionBinary() === null ? "stillfail-pion not given here (native.ts run pion-reader)" : false }, async () => {
  const tree = freshDir("footprint-real-pion-");
  mkdirSync(join(tree, "app/node_modules/pkg"), { recursive: true });
  writeFileSync(join(tree, "app/node_modules/pkg/index.js"), Buffer.alloc(8192, 0x61));
  writeFileSync(join(tree, "readme.md"), Buffer.alloc(1024, 0x62));

  const ref = await measureRoomReference(tree);
  const got = await measureRoom(tree);
  assert.deepEqual(got, ref);
});
