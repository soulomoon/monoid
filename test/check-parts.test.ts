// The cloud's tests run in exactly one of the pipeline's jobs that run scripts/check.sh: with no part named they are
// part ts's (a local run), with parts named only part cloud-tests' (CI's check-base). Each job that runs the check names
// its parts, so none runs everything, and one names cloud-tests, so an `all` run (a change to CI) runs them once,
// neither skipped nor twice. A change to the parts or to check.sh's two gates fails here first.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A git hook runs this with the repository's own GIT_DIR and GIT_INDEX_FILE set (as test/front-generation.test.ts
// says): each git of the throwaway repository below would read and write the repository itself. Its git is its own.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];

const pipeline = readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8");
const check = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");

const jobs = [...pipeline.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|(?![\s\S]))/gm)].map((m) => ({ name: m[1]!, body: m[2]! }));
const checking = jobs.filter((j) => /scripts\/check\.sh (all|full)/.test(j.body));

// part() as check.sh has it: any part when none is named.
const part = (parts: string, p: string) => parts.trim() === "" || ` ${parts} `.includes(` ${p} `);
const runsCloud = (parts: string) =>
  (parts.trim() === "" && part(parts, "ts")) || (parts.trim() !== "" && part(parts, "cloud-tests"));

test("every job that runs check.sh names its parts", () => {
  assert.ok(checking.length >= 5, `found ${checking.map((j) => j.name)}`);
  for (const j of checking) assert.match(j.body, /^      STILLFAIL_CHECK_PART: \S/m, `${j.name} names STILLFAIL_CHECK_PART`);
});

test("the cloud's tests run in exactly one of them", () => {
  const cloud = checking.filter((j) => runsCloud(j.body.match(/^      STILLFAIL_CHECK_PART: (.+)$/m)![1]!));
  assert.deepEqual(cloud.map((j) => j.name), ["check-base"]);
});

test("check.sh gates them so: part ts only with no part named, part cloud-tests only with parts named", () => {
  assert.equal((check.match(/remembered "tests: cloud"/g) ?? []).length, 2, "two places name the step");
  assert.match(check, /if \[ \$full = 1 \] && \[ -z "\$\{STILLFAIL_CHECK_PART:-\}" \]; then\n(?:\s*#.*\n)*\s*remembered "tests: cloud"/,
    "part ts runs them only when no part is named");
  assert.match(check, /if \[ -n "\$\{STILLFAIL_CHECK_PART:-\}" \] && part cloud-tests && \[ \$full = 1 \] && touches "\$ts_cloud"; then\n(?:.*\n){0,3}\s*remembered "tests: cloud"/,
    "part cloud-tests runs them only when parts are named");
});

// --- what the cloud's tests read, said once in check.sh (cloud_inputs: the selection and the markers' key) -----------

const root = fileURLToPath(new URL("..", import.meta.url));
const cloudInputs = check.match(/^cloud_inputs="([^"]+)"$/m)![1]!.split(/\s+/);
const covered = (file: string) => cloudInputs.some((p) => file === p || file.startsWith(p + "/"));

// Every file cloud/src and cloud/test reach by a relative import or `new URL(…, import.meta.url)`, outside cloud/.
function outsideCloud() {
  const seen = new Set<string>(), outside = new Set<string>();
  const exts = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", "/index.ts", "/index.js"];
  const resolveFrom = (from: string, spec: string) => {
    if (!spec.startsWith(".")) return null;
    const base = resolve(dirname(from), spec);
    for (const e of exts) if (existsSync(base + e) && statSync(base + e).isFile()) return base + e;
    return null;
  };
  const walk = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    const rel = relative(root, f).replaceAll("\\", "/");
    if (!rel.startsWith("cloud/")) outside.add(rel);
    if (!/\.m?[jt]sx?$/.test(f)) return;
    const src = readFileSync(f, "utf8");
    const re = /(?:import|export)\s[^"']*?from\s*["']([^"']+)["']|(?:import|untyped)\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']|new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url/g;
    for (const m of src.matchAll(re)) {
      const next = resolveFrom(f, (m[1] ?? m[2] ?? m[3] ?? m[4])!);
      if (next) walk(next);
    }
  };
  const list = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "node_modules" ? [] : list(join(d, e.name))) : [join(d, e.name)]));
  for (const d of ["cloud/src", "cloud/test"]) for (const f of list(join(root, d))) if (/\.m?[jt]sx?$/.test(f)) walk(f);
  return [...outside].sort();
}

test("every file the cloud's code and tests import from outside cloud/ is in cloud_inputs", () => {
  const out = outsideCloud();
  assert.ok(out.includes("shared/release-keys.ts"), `the walk reaches shared/release-keys.ts: ${out}`);
  // admin-scale loads the same projections as the console through its untyped import helper.
  for (const f of ["web/src/admin/views/admin.ts", "web/src/admin/pages.ts", "client/format.ts"]) assert.ok(out.includes(f), f);
  const missing = out.filter((f) => !covered(f));
  assert.deepEqual(missing, [], "add these to cloud_inputs in scripts/check.sh");
});

test("the cloud's selection is made from cloud_inputs, not written apart", () => {
  assert.match(check, /^ts_cloud=\$\(paths_re "\$cloud_inputs"\)$/m);
  assert.doesNotMatch(check, /^\s*ts_cloud='/m, "no hand-written ts_cloud");
});

// check.sh's inputs_key is `git ls-tree HEAD -- <inputs> scripts/check.sh` (and the tools' versions), cksummed: in a
// throwaway repository holding only `file`, a commit changing it must change that listing.
function keyChanges(inputs: string[], file: string) {
  const dir = mkdtempSync(join(tmpdir(), "check-parts-"));
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    git("init", "-q");
    git("config", "user.email", "lin@example.com");
    git("config", "user.name", "lin");
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "1\n");
    git("add", "-A");
    git("commit", "-qm", "1");
    const key = () => git("ls-tree", "HEAD", "--", ...inputs);
    const before = key();
    writeFileSync(join(dir, file), "2\n");
    git("commit", "-qam", "2");
    return key() !== before;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The ERE check.sh's paths_re makes of cloud_inputs (ts_cloud), run as check.sh runs it, in the given tree (the
// repository's root: the change's tree).
function tsCloud(cwd = root) {
  const fn = check.match(/^paths_re\(\) \{\n[\s\S]*?^\}\n/m)![0];
  return execFileSync("sh", ["-c", `${fn}paths_re "$1"`, "sh", cloudInputs.join(" ")], { cwd, encoding: "utf8" }).trim();
}
const selects = (file: string, cwd = root) => new RegExp(tsCloud(cwd)).test(file);

test("a change to one file outside cloud/ that the tests read changes their markers' key", () => {
  assert.equal(keyChanges([...cloudInputs, "scripts/check.sh"], "shared/release-keys.ts"), true);
});

test("a change to the Pion rules' Wasm build alone selects the cloud's tests and changes their key", () => {
  const imports = outsideCloud();
  for (const f of ["pion/rules/js/rules.wasm", "pion/rules/js/rules-wasm.mjs", "pion/rules/js/pion_wasm_rt.mjs"]) {
    assert.ok(imports.includes(f), f);
    assert.equal(selects(f), true, `${f} selects the cloud's tests`);
  }
  assert.equal(selects("pion/rules/packages/lock/src/a.pion"), false, "the rules' sources reach the cloud only as the build");
  assert.equal(keyChanges([...cloudInputs, "scripts/check.sh"], "pion/rules/js/rules.wasm"), true);
});

test("a change deleting a listed directory whole still selects the cloud's tests by the files git names", () => {
  // The tree after such a change has no such directory: in an empty one, none of the listed paths is there.
  const empty = mkdtempSync(join(tmpdir(), "check-parts-empty-"));
  try {
    for (const f of ["pion/rules/js/rules.wasm", "shared/release-keys.ts", "bin/stillfail"]) {
      assert.equal(selects(f, empty), true, `${f} selects the cloud's tests with its directory gone`);
    }
    assert.equal(selects("bin/stillfail.cmd", empty), false, "a listed file selects only itself and what is under it");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

// Exercise the actual selection, with dependencies and commands recorded instead of launched.
test("a console input runs the admin tests once in full ts checks, including when the root suite runs", () => {
  const parts = checking.filter((j) => part(j.body.match(/^      STILLFAIL_CHECK_PART: (.+)$/m)![1]!, "ts"));
  assert.deepEqual(parts.map((j) => j.name), ["check-linux"]);
  const start = check.indexOf("if part ts; then");
  const end = check.indexOf("  # The clients' types", start);
  assert.ok(start >= 0 && end > start);
  const selection = `
    ${check.match(/^part\(\).*$/m)![0]}
    ${check.match(/^touches\(\).*$/m)![0]}
    ${check.match(/^touches_but\(\).*$/m)![0]}
    prep() { case "$1" in root) root=1;; core) core=1;; esac; }
    step() { echo "$root$core $*"; }
    wasm_pkg() { :; }
    remembered() { :; }
    later() { :; }
    changed=$1 full=$2 STILLFAIL_CHECK_PART=$3 tests_ran=0 root=0 core=0 ts_cloud='^cloud/'
    ${check.slice(start, end)}
    fi`;
  const dir = mkdtempSync(join(tmpdir(), "admin-check-"));
  try {
    const run = (file: string, full = 1, parts = "ts") =>
      execFileSync("sh", ["-ec", selection, "sh", file, String(full), parts], { cwd: dir, encoding: "utf8" }).trim();
    const admin = "11 tests: admin after root after core node --test --test-concurrency=1 test/admin-*.test.ts";
    for (const file of [
      "web/admin/index.html", "web/src/admin/views/admin.ts", "web/src/login/signin.ts", "web/src/channel.ts",
      "web/src/ui.tsx", "web/src/styles.css.ts", "web/ui/src/words.ts", "web/ui/package.json", "web/public/_headers",
      "web/vite.config.ts", "web/build-assets.ts", "web/admin-build.ts", "web/tsconfig.json", "pnpm-lock.yaml",
      "client/base64.ts", "client/i18n/brand.ts", "test/admin-runtime.test.ts",
    ]) assert.equal(run(file), admin, file);
    const view = "web/src/admin/store.ts";
    assert.equal(run(view, 1, ""), admin);
    assert.equal(run(view, 0), "");
    assert.equal(run(view, 1, "cloud-tests"), "");
    for (const file of ["web/AGENTS.md", "web/ui/README.md", "web/src/admin/notes.md", "web/public/privacy.html"]) assert.equal(run(file), "", file);
    const both = view + "\ntest/admin-views.test.ts";
    assert.equal(run(both), admin, "root suite deferred without wasm");
    mkdirSync(join(dir, "web/src/core/iroh-pkg"), { recursive: true });
    writeFileSync(join(dir, "web/src/core/iroh-pkg/built.js"), "");
    assert.equal(run(both), "11 tests after root after core after station pnpm test");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
