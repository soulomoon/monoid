// pion/app/scripts/win.sh refuses a word not among its commands before it fetches anything (WIN_COMMANDS), and
// dispatches each at its end: the two are one list, so no command is refused there and left out here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const text = readFileSync(join(resolve(import.meta.dirname, ".."), "pion/app/scripts/win.sh"), "utf8");
const listed = /^\s*WIN_COMMANDS="([^"]+)"$/m.exec(text)?.[1]?.split(" ") ?? [];
const gate = text.split("\n").find((l) => l.includes('" $WIN_COMMANDS "')) ?? "";
const dispatch = text.slice(text.lastIndexOf("\ncase ${1:-build} in"));
const arms = [...dispatch.matchAll(/^ {2}([a-z][a-z-]*)\)/gm)].map((m) => m[1]);

test("the commands win.sh lets through are the ones it dispatches", () => {
  assert.ok(listed.includes("reports-build"));
  assert.deepEqual([...arms].sort(), [...listed].sort());
});

test("its gate lets each through and refuses any other word", () => {
  const run = (arg: string) =>
    spawnSync("bash", ["-c", `WIN_COMMANDS=${JSON.stringify(listed.join(" "))}; set -- "$0"; ${gate.trim()}; echo through`, arg], { encoding: "utf8" });
  for (const c of listed) assert.equal(run(c).stdout.trim(), "through", c);
  for (const bad of ["reports", "setup-", "bare", "build run", "x"]) {
    const r = run(bad);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /win\.sh: one of build run/);
  }
});
