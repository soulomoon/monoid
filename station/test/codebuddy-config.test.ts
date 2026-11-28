import assert from "node:assert/strict";
import { test } from "node:test";
import { accessKinds, checkProfile } from "../src/accounts/profiles.ts";
import { profileRuntimes } from "../src/agents/profiles.ts";
import { runtimeKind, runtimeLabel } from "../src/agents/runtime.ts";
import { transcriptDir } from "../src/read/transcript.ts";
import { howToInstallSoon, howToUninstallSoon, howToUpdateSoon, Unable } from "../src/updates/runtimes.ts";

test("CodeBuddy profiles use their own runtime and do not claim an unchecked login works", async () => {
  assert.equal(runtimeKind("codebuddy"), "codebuddy");
  assert.equal(runtimeLabel("codebuddy"), "CodeBuddy");
  assert.deepEqual(accessKinds("codebuddy"), ["env"]);
  assert.deepEqual(profileRuntimes({ id: "p", home: "/profile", runtime: "codebuddy", access: { kind: "env" } }), ["codebuddy"]);
  const result = await checkProfile({ runtime: "codebuddy", kind: "env", key: "", via: {}, home: "/profile", env: {}, machine: false, lang: "en" });
  assert.equal(result.state, "unknown");
  assert.equal(transcriptDir("codebuddy"), "codebuddy/sessions");
});

test("the station does not install, update or remove the owner's CodeBuddy", async () => {
  const found = { onPath: "/usr/local/bin/codebuddy", real: "/usr/local/bin/codebuddy" };
  const env = { PATH: "/usr/local/bin" };
  const install = await howToInstallSoon("codebuddy", env);
  const update = await howToUpdateSoon("codebuddy", found, env);
  const remove = await howToUninstallSoon("codebuddy", found, env);
  assert.ok(install instanceof Unable);
  assert.equal(install.key, "station.updates.codebuddyExternal");
  assert.ok(update instanceof Unable);
  assert.equal(update.key, "station.updates.codebuddyExternal");
  assert.ok(remove instanceof Unable);
  assert.equal(remove.key, "station.updates.uninstallElsewhere");
});
