// mermaid as the core is given it: one script that sets globalThis.mermaid, made
// to run in Hermes as the core is (esbuild to ES2020, async functions as generators, Babel's class transform: Hermes
// 0.81 has neither), as the Hermes bytecode the core runs (the engine's: hermesc of React Native 0.81.4, as the core's
// own is: given as HERMESC). Not in the core's bundle: the app gives it to the core the first time a chart is drawn
// (`mermaid.load`, src/mermaid.ts). Its version is the core's (package.json). pion/app/scripts/core.sh mermaid-smoke runs
// it: node scripts/mermaid-bundle.ts --hbc <file>
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transformSync } from "@babel/core";
import { build } from "esbuild";

const version = JSON.parse(readFileSync(new URL("../node_modules/mermaid/package.json", import.meta.url), "utf8")).version as string;
const built = await build({
  stdin: { contents: 'import mermaid from "mermaid";\nglobalThis.mermaid = mermaid;\n', resolveDir: new URL("..", import.meta.url).pathname },
  bundle: true,
  format: "iife",
  platform: "neutral",
  mainFields: ["module", "main"],
  target: "es2020",
  supported: { "async-await": false, "async-generator": false },
  minify: true,
  legalComments: "none",
  write: false,
  logLevel: "warning",
});
const lowered = transformSync(built.outputFiles[0]!.text, { babelrc: false, configFile: false, compact: true, plugins: ["@babel/plugin-transform-classes"] });
if (!lowered?.code) throw new Error("babel made nothing");
const hermesc = process.env.HERMESC;
if (!hermesc) throw new Error("HERMESC: where the engine's hermesc is");
const dir = mkdtempSync(join(tmpdir(), "mermaid-"));
writeFileSync(join(dir, "mermaid.js"), lowered.code);
execFileSync(hermesc, ["-emit-binary", "-O", "-block-scoping", "-out", join(dir, "mermaid.hbc"), join(dir, "mermaid.js")], { stdio: "pipe", maxBuffer: 1 << 30 }); // (its warnings quote mermaid's lines: not shown)
const hbc = readFileSync(join(dir, "mermaid.hbc"));
const raw = process.argv.indexOf("--hbc");
if (raw < 0 || !process.argv[raw + 1]) throw new Error("--hbc <file>: where the bytecode goes");
writeFileSync(process.argv[raw + 1]!, hbc);
console.log(`mermaid ${version}: ${lowered.code.length} bytes of script, ${hbc.length} of bytecode`);
