// One pair of engines, counters and opaque handle map per worker. No test registration here.
import assert from "node:assert/strict";
import * as frozen from "../../../client/core-ts/src/rules-frozen.js";
import * as wasm from "../js/rules-wasm.mjs";

const EXPECTED_EXPORTS = [
  "canonical_of", "entry_text_of", "lower_role",
  "fold_js", "admit_js", "genesis_js", "apply_js", "signer_js", "admit_one_js",
  "copied_js", "stepped_js", "fold_held_js", "person_fold_js", "admit_person_js",
  "cert_ok_js", "vault_ok_js", "item_ok_js", "browser_listing_ok_js", "signer_of_js", "signers_of_js",
  "vault_supersedes_js", "item_supersedes_js",
  "tie_of_js", "fork_before_js", "lock_chain_js", "person_chain_js",
  "roster_js", "carried_js", "roster_carried_js", "roster_moved_js",
  "state4_js", "state4_carried_js", "state4_moved_js", "linear_js",
  "bind_digest_js", "ws_tag_js", "body_hash_js", "body_refusal_js",
];

const counts = Object.fromEntries(EXPECTED_EXPORTS.map((name) => [name, 0]));
// Opaque lock and carried handles differ. Keep each engine's own handle and compare all
// observable fields, including what later calls return when consuming the handles.
const handles = new WeakMap();
function compare(name, args) {
  const expected = frozen[name](...args.map((arg) => handles.has(arg) ? handles.get(arg) : arg));
  const actual = wasm[name](...args);
  counts[name]++;
  if (name === "carried_js") {
    assert.ok(expected && typeof expected === "object");
    handles.set(actual, expected);
  } else if (actual && typeof actual === "object" && "rules" in actual) {
    const { rules, ...fields } = actual;
    const { rules: jsRules, ...jsFields } = expected;
    assert.ok(jsRules && typeof jsRules === "object", name);
    handles.set(rules, jsRules);
    assert.deepEqual(fields, jsFields, name);
  } else {
    assert.deepEqual(actual, expected, name);
  }
  return actual;
}
const paired = Object.fromEntries(EXPECTED_EXPORTS.map((name) => [name, (...args) => compare(name, args)]));

export { EXPECTED_EXPORTS, frozen, paired, counts };
