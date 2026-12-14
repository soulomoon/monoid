import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { marVersion, probeMar } from "../src/agents/mar-bin.ts";

test("MAR accepts both binary names only with a version and protocol 1", () => {
  for (const name of ["agent-runtime", "mar"]) {
    assert.equal(marVersion(name + " 0.1.0 (protocol=monoid-rpc/1)\n"), "0.1.0");
    assert.equal(marVersion(name + " 1.2.3-rc.1+build (protocol=monoid-rpc/1)"), "1.2.3-rc.1+build");
  }
  for (const bad of ["mar 0.1.0 (protocol=monoid-rpc/2)", "other 0.1.0 (protocol=monoid-rpc/1)",
    "mar 0.1 (protocol=monoid-rpc/1)", "mar 0.1.0x (protocol=monoid-rpc/1)", "mar 0.1.0 (protocol=monoid-rpc/1) extra"]) {
    assert.equal(marVersion(bad), null, bad);
  }
});

test("MAR tries agent-runtime then mar on PATH and never replaces an override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mar-bin-"));
  const env = { PATH: dir };
  const put = (name: string, protocol: number) => writeFile(join(dir, name),
    "#!/bin/sh\n[ \"$1\" = --version ] || exit 1\necho '" + name + " 0.1.0 (protocol=monoid-rpc/" + protocol + ")'\n", { mode: 0o700 });
  try {
    await put("mar", 1);
    await put("agent-runtime", 1);
    assert.deepEqual(await probeMar(env), { program: "agent-runtime", version: "0.1.0" });
    await put("agent-runtime", 2);
    assert.deepEqual(await probeMar(env), { program: "mar", version: "0.1.0" });
    const bad = join(dir, "agent-runtime");
    assert.equal(await probeMar({ ...env, STILLFAIL_AGENT_RUNTIME_BIN: bad }), null);
    assert.equal(await probeMar({ ...env, STILLFAIL_MAR_BIN: bad, STILLFAIL_AGENT_RUNTIME_BIN: join(dir, "mar") }), null);
    await rm(bad);
    assert.deepEqual(await probeMar(env), { program: "mar", version: "0.1.0" });
    assert.equal(await probeMar({ ...env, STILLFAIL_MAR_BIN: bad }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
