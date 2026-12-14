// disk-mark (action.yml): main and post both run this file; main leaves the free space it read in the action's state
// (GITHUB_STATE), which the post reads back as STATE_free_kb. Never fails the job.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";

const gib = (kb) => (kb / 1048576).toFixed(1);
const before = process.env.STATE_free_kb;
const end = before !== undefined;
try {
  // (macOS: the Data volume is what fills; `/` is the sealed system snapshot)
  const vol = existsSync("/System/Volumes/Data") ? "/System/Volumes/Data" : "/";
  const row = execFileSync("df", ["-Pk", vol], { encoding: "utf8", timeout: 10000 }).trim().split("\n")[1].split(/\s+/);
  const size = Number(row[1]);
  const free = Number(row[3]);
  let line = `disk ${end ? "at end" : "at start"} on ${process.env.RUNNER_NAME || "?"}: ${gib(free)} GiB free of ${gib(size)} GiB`;
  if (end && before !== "" && Number.isFinite(Number(before))) {
    const d = gib(Math.abs(free - Number(before)));
    line += ` (${free < Number(before) && d !== "0.0" ? "-" : "+"}${d} GiB since the start)`;
  }
  console.log(line);
  if (!end && process.env.GITHUB_STATE) appendFileSync(process.env.GITHUB_STATE, `free_kb=${free}\n`);
} catch (e) {
  console.log(`disk-mark: no reading (${e && e.message ? e.message.split("\n")[0] : e})`);
  // (so the post still says "at end", with no change since the start to say)
  try {
    if (!end && process.env.GITHUB_STATE) appendFileSync(process.env.GITHUB_STATE, "free_kb=\n");
  } catch {}
}
