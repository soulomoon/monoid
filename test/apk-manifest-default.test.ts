// What the APK packer (pion/tools/apptools' apk) finds by APK_HOME, which pion/app/scripts/platform/apk gives it: its default
// ProGuard rules (APK_HOME/apk-proguard-android-optimize.txt) and the default manifest an apk.json naming none (or
// "@mbui") takes, for build and repack alike (APK_HOME/../../android/app/src/main/AndroidManifest.xml: pion/app's).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");

test("the APK packer's default rules and manifest are found where APK_HOME says", () => {
  const src = join(root, "pion/tools/apptools/packages/apk/src");
  const main = ["build.pion", "manifest.pion", "repack.pion"].map((f) => readFileSync(join(src, f), "utf8")).join("\n");
  const relRules = /join\(getenv\(w, "APK_HOME"\)\.unwrap_or\("\."\), "([^"]+)"\)/.exec(main.slice(main.indexOf("let default_rules")))?.[1];
  assert.equal(relRules, "apk-proguard-android-optimize.txt");
  if (relRules === undefined) return;
  const manifests = [...main.matchAll(/"([^"]*\/AndroidManifest\.xml)"/g)].map((m) => m[1]);
  assert.deepEqual(manifests, ["../../android/app/src/main/AndroidManifest.xml", "../../android/app/src/main/AndroidManifest.xml"], "build's and repack's default manifest");
  const line = readFileSync(join(root, "pion/app/scripts/platform/apk"), "utf8").split("\n").find((l) => l.startsWith("APK_HOME="));
  assert.ok(line, "platform/apk sets APK_HOME");
  const home = execFileSync("bash", ["-c", `D=${JSON.stringify(join(root, "pion/app/scripts/platform"))}; ${line.replace(/ exec .*$/, "")}; echo "$APK_HOME"`], { encoding: "utf8" }).trim();
  // (both read: there and not empty)
  const rules = readFileSync(join(home, relRules), "utf8");
  assert.ok(rules.length > 0, `${join(home, relRules)} is empty`);
  const manifest = resolve(home, manifests[0]!);
  assert.equal(manifest, join(root, "pion/app/android/app/src/main/AndroidManifest.xml"));
  assert.match(readFileSync(manifest, "utf8"), /<manifest/);
});
