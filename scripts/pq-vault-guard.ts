#!/usr/bin/env node
// Mechanical guardrail for hybrid X25519 + ML-KEM-768 vault & password-manager boxes:
// 1. Verifies SSOT constants in `shared/box-keys.ts` stay aligned across Pion `pion/rules/`,
//    `pion/station-main`, `pion/station-host`, `pion/client-core`, and Rust `client/shell`.
// 2. Verifies every production `vault_core::{box_public, seal_with, try_seal_with, open_seal}` and
//    `passwords_core::seal_password_secret` call in `pion/client-core/packages/sync/src/cc_*.pion`
//    wires `kem=` (except classical 24-word helper `vault_words_open`).
// 3. Prevents regression to `x25519:`-only prefix filters in key acceptance paths.

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  HYBRID_BOX_KEY_LEN,
  HYBRID_BOX_PREFIX,
  HYBRID_SEAL_INFO_SUFFIX,
  HYBRID_SEAL_OVERHEAD,
  MLKEM768_CT_BYTES,
  MLKEM768_EK_BYTES,
  MLKEM768_SEED_BYTES,
  MLKEM768_SS_BYTES,
  SEALED_WRAPPED_MAX_B64,
} from "../shared/box-keys.ts";

export interface GuardError {
  file: string;
  message: string;
}

const SYNC_CALL_RE = /\b(?:vault_core::(?:box_public|seal_with|try_seal_with|open_seal)|passwords_core::seal_password_secret)\s*\(/g;

function stripPionLineComments(src: string): string {
  return src
    .split("\n")
    .map((line) => {
      let inStr = false;
      let esc = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (inStr) {
          if (esc) esc = false;
          else if (ch === "\\") esc = true;
          else if (ch === "\"") inStr = false;
        } else {
          if (ch === "\"") inStr = true;
          else if (ch === "/" && line[i + 1] === "/") return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

function extractCallExpr(src: string, start: number): string {
  const open = src.indexOf("(", start);
  if (open < 0) return "";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === "\"") inStr = false;
    } else {
      if (ch === "\"") inStr = true;
      else if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
  }
  return src.slice(start);
}

export function checkSyncKemWiring(file: string, content: string): GuardError[] {
  const errors: GuardError[] = [];
  const rawLines = content.split("\n");
  const cleaned = stripPionLineComments(content);
  for (const m of cleaned.matchAll(SYNC_CALL_RE)) {
    const idx = m.index ?? 0;
    const call = extractCallExpr(cleaned, idx);
    if (!/\bkem\s*=/.test(call)) {
      const line = cleaned.slice(0, idx).split("\n").length;
      if (/\/\/\s*pq-vault-exempt:/.test(rawLines[line - 1] ?? "")) continue;
      errors.push({ file: `${file}:${line}`, message: `unwired hybrid KEM call (missing kem=): ${call.slice(0, 80)}` });
    }
  }
  return errors;
}

export function checkRepository(root: string): { checkedFiles: number; errors: GuardError[] } {
  const errors: GuardError[] = [];
  let checkedFiles = 0;

  const mustContain: Array<[string, RegExp, string]> = [
    ["pion/rules/packages/vault/src/vault.pion", new RegExp(`"${HYBRID_BOX_PREFIX}"`), `missing ${HYBRID_BOX_PREFIX} in Pion rules`],
    ["pion/rules/packages/vault/src/vault.pion", new RegExp(`==\\s*${HYBRID_BOX_KEY_LEN}\\b`), `missing length ${HYBRID_BOX_KEY_LEN} in Pion rules`],
    ["pion/rules/packages/vault/src/vault.pion", new RegExp(`b64\\(field\\(v,\\s*"recovery"\\),\\s*${SEALED_WRAPPED_MAX_B64}\\)`), `recovery max b64 must be ${SEALED_WRAPPED_MAX_B64} in Pion rules`],
    ["pion/rules/packages/vault/src/vault.pion", new RegExp(`b64\\(field\\(k,\\s*"wrapped"\\),\\s*${SEALED_WRAPPED_MAX_B64}\\)`), `wrapped max b64 must be ${SEALED_WRAPPED_MAX_B64} in Pion rules`],
    ["pion/station-main/packages/station_vault/src/crypto.pion", new RegExp(`"${HYBRID_BOX_PREFIX}"`), `missing ${HYBRID_BOX_PREFIX} in station_vault`],
    ["pion/station-host/host_vault/src/sealed.pion", new RegExp(`stillfail-vault-seal/1${HYBRID_SEAL_INFO_SUFFIX}`), `missing hybrid vault seal info in host_vault`],
    ["pion/station-host/host_vault/src/sealed.pion", new RegExp(`raw\\.length\\(\\)\\s*<\\s*${HYBRID_SEAL_OVERHEAD}`), `missing hybrid seal min length ${HYBRID_SEAL_OVERHEAD} in host_vault`],
    ["pion/station-host/host_passwords/src/crypto.pion", new RegExp(`"${HYBRID_SEAL_INFO_SUFFIX}"`), `missing hybrid password seal suffix in host_passwords`],
    ["pion/client-core/packages/vault/src/seal.pion", new RegExp(`stillfail-vault-seal/1${HYBRID_SEAL_INFO_SUFFIX}`), `missing hybrid vault seal info in client-core vault`],
    ["pion/client-core/packages/passwords/src/grant_crypto.pion", new RegExp(`"${HYBRID_SEAL_INFO_SUFFIX}"`), `missing hybrid password seal suffix in client-core passwords`],
    ["client/shell/src/crypto.rs", new RegExp(`MLKEM768_EK_BYTES:\\s*usize\\s*=\\s*${MLKEM768_EK_BYTES}`), `MLKEM768_EK_BYTES mismatch in client/shell`],
    ["client/shell/src/crypto.rs", new RegExp(`MLKEM768_SEED_BYTES:\\s*usize\\s*=\\s*${MLKEM768_SEED_BYTES}`), `MLKEM768_SEED_BYTES mismatch in client/shell`],
    ["client/shell/src/crypto.rs", new RegExp(`MLKEM768_CT_BYTES:\\s*usize\\s*=\\s*${MLKEM768_CT_BYTES}`), `MLKEM768_CT_BYTES mismatch in client/shell`],
    ["client/shell/src/crypto.rs", new RegExp(`MLKEM768_SS_BYTES:\\s*usize\\s*=\\s*${MLKEM768_SS_BYTES}`), `MLKEM768_SS_BYTES mismatch in client/shell`],
    ["pion/client-core/packages/core_runtime/src/vault_verify_host.pion", /set_vault_kem\(Some\(vault_host_kem\(/, `core_runtime must wire vault_host_kem`],
    ["pion/client-core/packages/core_runtime/src/account_slots.pion", /set_vault_kem\(Some\(vault_host_kem\(/, `account_slots must wire vault_host_kem`],
  ];

  const seenFiles = new Set<string>();
  for (const [rel, re, msg] of mustContain) {
    seenFiles.add(rel);
    const text = readFileSync(join(root, rel), "utf8");
    if (!re.test(text)) errors.push({ file: rel, message: msg });
  }

  // Ensure legacy x25519-only bypasses cannot return.
  const mustNotContain: Array<[string, RegExp, string]> = [
    ["pion/station-host/host_vault/src/mutations.pion", /!box_key\.starts_with\("x25519:"\)/, "mutations.pion must accept hybrid box keys via usable_box_key"],
    ["shared/tofu-form.ts", /const\s+BOX_KEY\s*=\s*\/\^x25519:/, "tofu-form.ts must use isBoxKeyShape from shared/box-keys.ts"],
    ["station/src/mesh/device-keys.ts", /const\s+BOX_KEY_RE\s*=\s*\/\^x25519:/, "device-keys.ts must use usableBoxKey from secret-run/seal.ts"],
  ];
  for (const [rel, re, msg] of mustNotContain) {
    seenFiles.add(rel);
    const text = readFileSync(join(root, rel), "utf8");
    if (re.test(text)) errors.push({ file: rel, message: msg });
  }
  checkedFiles += seenFiles.size;

  // Check every cc_*.pion in pion/client-core/packages/sync/src/ wires `kem=` on vault/password seal calls.
  const syncDir = join(root, "pion/client-core/packages/sync/src");
  for (const name of readdirSync(syncDir)) {
    if (!name.startsWith("cc_") || !name.endsWith(".pion") || name.endsWith("_test.pion")) continue;
    checkedFiles++;
    const rel = `pion/client-core/packages/sync/src/${name}`;
    const text = readFileSync(join(syncDir, name), "utf8");
    errors.push(...checkSyncKemWiring(rel, text));
  }

  return { checkedFiles, errors };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(process.cwd());
  const { checkedFiles, errors } = checkRepository(root);
  if (errors.length > 0) {
    for (const e of errors) console.error(`pq-vault guard FAIL: ${e.file}: ${e.message}`);
    process.exit(1);
  }
  console.log(`pq-vault guard: ok (${checkedFiles} files checked)`);
}
