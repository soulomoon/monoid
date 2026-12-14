import assert from "node:assert/strict";
import { parentPort } from "node:worker_threads";
import { rules, runJob } from "../../../station/test/rules-fork-check.ts";
import { EXPECTED_EXPORTS, counts, paired } from "./paired.mjs";

Object.assign(rules, paired);
parentPort.on("message", ({ id, job }) => {
  for (const name of EXPECTED_EXPORTS) counts[name] = 0;
  const start = performance.now();
  const result = runJob(job);
  assert.equal(result.differ.length, 0, result.differ.slice(0, 5).join("\n"));
  parentPort.postMessage({ id, out: { result, counts, ms: performance.now() - start } });
});
