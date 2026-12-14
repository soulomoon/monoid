// A station compiles the module at startup. A Worker supplies its compiled module
// from the API entry point. Both instantiate it on the first call.
// @ts-ignore: the Pion Wasm wrapper has no type declarations
import * as rules from "../pion/rules/js/rules-wasm.mjs";

if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function" &&
    import.meta.url?.startsWith("file:") && !("WebSocketPair" in globalThis)) {
  try {
    rules.preloadWasm();
  } catch (error) {
    // Node prints the entire minified source line before an uncaught error. Put the reason first for piped logs.
    console.error(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export const RULES_FUNCTIONS = [
  "canonical_of", "entry_text_of", "lower_role", "fold_js", "admit_js", "genesis_js", "apply_js", "signer_js",
  "admit_one_js", "copied_js", "stepped_js", "fold_held_js", "person_fold_js", "admit_person_js", "cert_ok_js",
  "vault_ok_js", "item_ok_js", "browser_listing_ok_js", "signer_of_js", "signers_of_js", "vault_supersedes_js", "item_supersedes_js",
  "tie_of_js", "fork_before_js", "lock_chain_js", "person_chain_js", "roster_js", "carried_js", "roster_carried_js",
  "roster_moved_js", "state4_js", "state4_carried_js", "state4_moved_js", "linear_js", "bind_digest_js", "ws_tag_js",
  "body_hash_js", "body_refusal_js",
] as const;

export const {
  initWasm, preloadWasm, wasmMemoryStats, releaseLockHandle,
  canonical_of, entry_text_of, lower_role, fold_js, admit_js, genesis_js,
  apply_js, signer_js, admit_one_js, copied_js, stepped_js, fold_held_js,
  person_fold_js, admit_person_js, cert_ok_js, vault_ok_js, item_ok_js, browser_listing_ok_js,
  signer_of_js, signers_of_js, vault_supersedes_js, item_supersedes_js, tie_of_js, fork_before_js,
  lock_chain_js, person_chain_js, roster_js, carried_js, roster_carried_js, roster_moved_js,
  state4_js, state4_carried_js, state4_moved_js, linear_js, bind_digest_js, ws_tag_js,
  body_hash_js, body_refusal_js,
} = rules;
