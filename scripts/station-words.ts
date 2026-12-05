// The station speaks every language its people do (station/AGENTS.md; client/i18n/catalog): no Chinese string literal
// in station/src beyond scripts/station-words.allow, which only falls. scripts/i18n-words.ts reads it, its target
// `station` (what it finds, how a literal is marked `// non-ui: <reason>`, the list's rules); this is that target alone.
//   node scripts/station-words.ts [<base>..<head> | --base <ref>]   check tree and that allowlist only fell
//   node scripts/station-words.ts --update                          take out of the list what the code no longer says (never adds)
//   node scripts/station-words.ts --init                            write the list from the code (once)
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { root, run as runTargets } from "./i18n-words.ts";

export { decodeUnicodeEscapes, listOf, literalsOf, resolveBase } from "./i18n-words.ts";

export function run(args: string[], repoRoot: string = root): { code: number; stdout: string; stderr: string } {
  return runTargets(["--target", "station", ...args], repoRoot);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = run(process.argv.slice(2), root);
  if (res.stdout !== "") console.log(res.stdout);
  if (res.stderr !== "") console.error(res.stderr);
  process.exit(res.code);
}
