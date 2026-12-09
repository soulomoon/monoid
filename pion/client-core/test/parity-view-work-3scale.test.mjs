// Run the 3-scale view-work & ranked-search scaling suite independently so it runs in parallel with
// `parity-real-size.test.mjs` and `parity-b6d2-budgets.test.mjs` under `node --test`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildPion } from "./parity-b6d2-budgets-support.mjs";
import { runViewWork3Scale } from "./view-work-3scale.mjs";

let dir;
let bin;

before(() => {
  bin = process.env.PION_PARITY_BIN;
  if (!bin) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-view-work-3scale-"));
    const p = buildPion(dir);
    p.close();
    bin = path.join(dir, "parity_cli");
  }
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("view-work [1] 3-scale 48/48 causes stay O(1)-in-held on ranked search and emit verified frames", { timeout: 180_000 }, async () => {
  await runViewWork3Scale(bin);
});
