// The paths the agents' rules name (every AGENTS.md: the root AGENTS.md, These files are kept true) are there: a word in
// backticks that reads as a path (a slash in it; no space, pattern, placeholder or `…`; its first part a directory
// there, or its last a file's name) names a file or directory the repository tracks, from the AGENTS.md's own
// directory or from the root. (`origin/main`, `thread/start` read as none.) A change that moves or removes one corrects
// the rule in the same change. Prints each one that is not, and fails then.
// Each AGENTS.md also stays within AGENTS_MOST bytes: the session hooks hand an agent every rules file its tools touch,
// a piece at a time beside its tool results, so a file grown into an inventory of sources, a changelog or a wave's
// progress buries the rules and fills the agent's context (pion/client-core's reached 267 KB). What a source does is
// said in its own comments; an AGENTS.md says only the rules. OVER holds the files from before at the most they may
// have, which may only fall.
//   node scripts/agents-paths.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "");
const there = new Set<string>();
for (const file of tracked) {
  there.add(file);
  for (let d = dirname(file); d !== "."; d = dirname(d)) there.add(d);
}

const AGENTS_MOST = 16_384;
const OVER: Record<string, number> = {
  ".github/AGENTS.md": 17_383,
  "pion/station/AGENTS.md": 26_741,
  "pion/station-host/host_mesh/AGENTS.md": 16_392,
  "pion/station-main/AGENTS.md": 18_452,
  "station/src/agents/AGENTS.md": 19_664,
  "station/src/move/AGENTS.md": 17_133,
  "station/src/replica/AGENTS.md": 20_019,
  "station/src/sessions/AGENTS.md": 18_868,
};

const PATH = /^[\w.@+-]+(\/[\w.@+-]+)*\/?$/;
const missing: string[] = [];
for (const file of tracked.filter((f) => f === "AGENTS.md" || f.endsWith("/AGENTS.md"))) {
  const dir = dirname(file);
  const text = readFileSync(join(root, file), "utf8");
  const listed = Object.hasOwn(OVER, file);
  const most = listed ? OVER[file]! : AGENTS_MOST;
  const bytes = Buffer.byteLength(text);
  if (bytes > most) missing.push(`${file}: ${bytes} bytes, over its ${most}: keep only the rules (what a source does is said in its own comments)`);
  else if (listed && bytes <= AGENTS_MOST) missing.push(`${file}: ${bytes} bytes, within ${AGENTS_MOST}: take it out of OVER in scripts/agents-paths.ts`);
  else if (listed && bytes < most) missing.push(`${file}: ${bytes} bytes: lower its OVER in scripts/agents-paths.ts to ${bytes}`);
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const word = match[1] ?? "";
      if (!word.includes("/") || !PATH.test(word) || word.startsWith("@")) continue;
      const path = word.replace(/\/$/, "");
      const from = [normalize(join(dir, path)), normalize(path)];
      const first = path.split("/")[0] ?? "";
      const named = /\.\w+$/.test(path);
      if (!named && !there.has(normalize(join(dir, first))) && !there.has(first)) continue;
      if (!from.some((p) => there.has(p))) missing.push(`${file}:${i + 1}: \`${word}\` is not in the repository`);
    }
  });
}
for (const file of Object.keys(OVER)) {
  if (!tracked.includes(file)) missing.push(`${file}: not in the repository: take it out of OVER in scripts/agents-paths.ts`);
}
if (missing.length > 0) {
  console.log(missing.join("\n"));
  console.log("(an AGENTS.md names a path that is not there, or has grown past its size: say where it went, or take it out)");
  process.exit(1);
}
