// A process lookup that fails is never read as "no such process" or "no children" (child-processes.ts).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pgrepChildren, psField } from "./child-processes.ts";

/// `ps` and `pgrep` as fakes that end as told, first on PATH for the test.
function withFakes(t: { after(f: () => unknown): void }, status: number, out: string, err: string) {
  const dir = mkdtempSync(join(tmpdir(), "child-processes-"));
  for (const name of ["ps", "pgrep"]) {
    writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s' '${out}'\nprintf '%s' '${err}' >&2\nexit ${status}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
}

test("a ps or pgrep that failed (exit 2, its words on stderr) throws, never answers none", { skip: process.platform === "win32" }, (t) => {
  withFakes(t, 2, "", "ps: something went wrong");
  assert.throws(() => psField(4242, "args"), /failed \(2\)/);
  assert.throws(() => pgrepChildren(4242), /failed \(2\)/);
});

test("exit 1 with nothing said is none", { skip: process.platform === "win32" }, (t) => {
  withFakes(t, 1, "", "");
  assert.equal(psField(4242, "args"), "");
  assert.deepEqual(pgrepChildren(4242), []);
});

test("exit 1 with words on stderr is a failure", { skip: process.platform === "win32" }, (t) => {
  withFakes(t, 1, "", "ps: unknown option");
  assert.throws(() => psField(4242, "args"), /failed \(1\)/);
  assert.throws(() => pgrepChildren(4242), /failed \(1\)/);
});
