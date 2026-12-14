#!/usr/bin/env node
// Mechanical guardrail for post-quantum FIPS 204 ML-DSA-87 offline member credentials,
// workspace/personal lock chains, and vault record signatures:
// 1. Verifies SSOT constants in `shared/pq-sig.ts` stay aligned across
//    Pion `pion/rules/`, `pion/client-core`, `pion/station-main`, `pion/station-host`, and `cloud/`.
// 2. Prevents regression to `<= 200` key caps, `< 16384` personal-lock entry caps, or Ed25519/ES256-only whitelists.
// 3. Ensures cloud lock/personal-lock wire `verifyMlDsa87With` for workerd and Pion `shell_verifier` routes `"ML-DSA-87"` to `crypto.mldsa87Verify`.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  GRANT_MLDSA87_ALG,
  GRANT_MLDSA87_KTY,
  MLDSA87_ALG,
  MLDSA87_KEY_ID_LEN,
  MLDSA87_KEY_PREFIX,
  MLDSA87_PUB_B64URL_LEN,
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SIG_B64URL_LEN,
  MLDSA87_SIGNATURE_BYTES,
  SIGN_KEY_ID_MAX_LEN,
} from "../shared/pq-sig.ts";

export interface GuardError {
  file: string;
  message: string;
}

export function checkRepository(root: string): { checkedFiles: number; errors: GuardError[] } {
  const errors: GuardError[] = [];

  const mustContain: Array<[string, RegExp, string]> = [
    ["pion/rules/packages/lock/src/lock.pion", new RegExp(`utf16_len\\(k\\)\\s*<=\\s*${SIGN_KEY_ID_MAX_LEN}\\b`), `pion lock.pion app sign_key cap must be ${SIGN_KEY_ID_MAX_LEN}`],
    ["pion/rules/packages/lock/src/person.pion", new RegExp(`k\\.starts_with\\("${MLDSA87_KEY_PREFIX}"\\)\\s*&&\\s*form::utf16_len\\(k\\)\\s*<=\\s*${SIGN_KEY_ID_MAX_LEN}\\b`), `pion person.pion must allow ${MLDSA87_KEY_PREFIX} personal-lock device keys up to ${SIGN_KEY_ID_MAX_LEN}`],
    ["pion/rules/packages/vault/src/vault.pion", new RegExp(`opt_str_eq\\(alg,\\s*"${MLDSA87_ALG}"\\)`), `pion vault.pion sig_shape must allow ${MLDSA87_ALG}`],
    ["cloud/src/grants.ts", /GRANT_MLDSA87_SEED/, `cloud/src/grants.ts must support optional GRANT_MLDSA87_SEED`],
    ["cloud/src/index.ts", /verifyMlDsa87With\(/, `cloud/src/index.ts must register verifyMlDsa87With for workerd`],
    ["station/src/mesh/credential.ts", /GRANT_MLDSA87_ALG/, `station/src/mesh/credential.ts must verify ${GRANT_MLDSA87_ALG} member credentials`],
    ["pion/station-host/host_mesh/src/member.pion", new RegExp(`kty"\\)\\s*!=\\s*Some\\("${GRANT_MLDSA87_KTY}"\\)`), `host_mesh/member.pion must verify ${GRANT_MLDSA87_KTY}/${GRANT_MLDSA87_ALG} member credentials`],
    ["pion/station-host/host_mesh/src/member.pion", new RegExp(`verify_release_signature\\("${MLDSA87_ALG}"`), `host_mesh/member.pion must route ${MLDSA87_ALG} credential verification to verify_release_signature`],
    ["shared/lock.ts", /export function verifyMlDsa87With\(/, `shared/lock.ts must export verifyMlDsa87With for non-OpenSSL-3.5 runtimes`],
    ["shared/lock.ts", /MLDSA87_ALG/, `shared/lock.ts must support ${MLDSA87_ALG}`],
    ["station/src/secret-run/seal.ts", /isMlDsa87KeyId/, `station/src/secret-run/seal.ts must validate ${MLDSA87_KEY_PREFIX} keys`],
    ["client/core-ts/src/vault/verified.ts", /export function mldsa87Ok\(/, `client/core-ts/src/vault/verified.ts must export mldsa87Ok`],
    ["client/core-ts/src/vault/lock-check.ts", /mldsa87Ok/, `client/core-ts/src/vault/lock-check.ts must verify ${MLDSA87_ALG}`],
    ["client/core-ts/src/vault/crypto.ts", /mldsa87Ok/, `client/core-ts/src/vault/crypto.ts must verify ${MLDSA87_ALG}`],
    ["pion/client-core/packages/vault/src/verified.pion", /pub fn VerifiedCache::mldsa87_ok\(/, `pion vault_core verified.pion must expose mldsa87_ok`],
    ["pion/client-core/packages/vault/src/sig.pion", new RegExp(`id\\.length\\(\\)\\s*!=\\s*${MLDSA87_KEY_ID_LEN}\\b`), `pion vault_core sig.pion must enforce exact ${MLDSA87_KEY_ID_LEN}-char ${MLDSA87_KEY_PREFIX} key id`],
    ["pion/client-core/packages/vault/src/sig.pion", new RegExp(`s\\.length\\(\\)\\s*!=\\s*${MLDSA87_SIG_B64URL_LEN}\\b`), `pion vault_core sig.pion must enforce exact ${MLDSA87_SIG_B64URL_LEN}-char ML-DSA-87 signature`],
    ["pion/client-core/packages/vault/src/records.pion", new RegExp(`alg == Some\\("${MLDSA87_ALG}"\\)`), `pion vault_core records.pion must accept ${MLDSA87_ALG}`],
    ["pion/station-main/packages/station_vault/src/crypto.pion", new RegExp(`key\\.length\\(\\)\\s*!=\\s*${MLDSA87_KEY_ID_LEN}\\b`), `pion station_vault crypto.pion must accept ${MLDSA87_KEY_PREFIX} key id`],
    ["pion/station-main/packages/station_rules_bridge/src/crypto_bridge.pion", new RegExp(`b\\.length\\(\\)\\s*==\\s*${MLDSA87_PUBLIC_KEY_BYTES}\\b`), `crypto_bridge.pion must check ${MLDSA87_PUBLIC_KEY_BYTES}-byte ML-DSA-87 pubkey`],
    ["pion/station-main/packages/station_rules_bridge/src/crypto_bridge.pion", new RegExp(`b\\.length\\(\\)\\s*==\\s*${MLDSA87_SIGNATURE_BYTES}\\b`), `crypto_bridge.pion must check ${MLDSA87_SIGNATURE_BYTES}-byte ML-DSA-87 signature`],
    ["pion/station-main/packages/station_rules_bridge/src/crypto_bridge.pion", /crypto\.mldsa87Verify/, `crypto_bridge.pion shell_verifier must route ML-DSA-87 to crypto.mldsa87Verify`],
    ["pion/station-host/host_mesh/src/member.pion", new RegExp(`pub_b64\\.length\\(\\)\\s*!=\\s*${MLDSA87_PUB_B64URL_LEN}\\b`), `host_mesh/member.pion must check ${MLDSA87_PUB_B64URL_LEN}-char ML-DSA-87 pub`],
    ["pion/station-host/host_mesh/src/lock_crypto.pion", /verify_release_signature\("ML-DSA-87"/, `host_mesh/lock_crypto.pion must wire ML-DSA-87 verification`],
    ["pion/station-host/host_main/src/main.pion", /station_rules_bridge::set_mldsa87_verifier\(/, `host_main/main.pion must register process-wide ML-DSA-87 verifier`],
  ];

  const seen = new Set<string>();
  for (const [rel, re, msg] of mustContain) {
    seen.add(rel);
    const text = readFileSync(join(root, rel), "utf8");
    if (!re.test(text)) errors.push({ file: rel, message: msg });
  }

  // Structural size bound: an ML-DSA-87 personal-lock genesis/device entry carries a 3466-char sign_key + 6170-char sig (~13.4 KB).
  const personalLockRel = "cloud/src/personal-lock.ts";
  seen.add(personalLockRel);
  const personalLockText = readFileSync(join(root, personalLockRel), "utf8");
  const maxEntryMatch = /\bconst\s+MAX_ENTRY\s*=\s*(\d+)\b/.exec(personalLockText);
  const minPersonalEntryBytes = MLDSA87_KEY_ID_LEN * 2 + MLDSA87_SIG_B64URL_LEN + 1024;
  if (!maxEntryMatch || Number(maxEntryMatch[1]) < minPersonalEntryBytes) {
    errors.push({
      file: personalLockRel,
      message: `MAX_ENTRY must be >= ${minPersonalEntryBytes} to fit ML-DSA-87 entries (found ${maxEntryMatch?.[1] ?? "missing"})`,
    });
  }

  return { checkedFiles: seen.size, errors };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(process.cwd());
  const { checkedFiles, errors } = checkRepository(root);
  if (errors.length > 0) {
    for (const e of errors) console.error(`pq-identity guard FAIL: ${e.file}: ${e.message}`);
    process.exit(1);
  }
  console.log(`pq-identity guard: ok (${checkedFiles} files checked)`);
}
