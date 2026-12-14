import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

// A git hook runs this with the repository's own GIT_DIR and GIT_INDEX_FILE set: the test's git, given those, committed
// into the repository itself (its worktree checked out to the test's commits) though `-C` named the test's own.
const ownGit = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(repo, "scripts", "pion-station-hygiene.mjs");
const RATCHET = "pion/station-main/hygiene-exceptions.json";
const SRC = "pion/station-main/packages/p/src";

function run(root: string | undefined, ...args: string[]) {
  const r = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : []), ...args], { encoding: "utf8", env: root ? ownGit() : process.env });
  return { code: r.status, out: r.stdout + r.stderr };
}

// A tree with `files` (path -> lines, or text) and a ratchet taken of it before `after` changes it.
function tree(t: { after: (fn: () => void) => void }, files: Record<string, number | string>, after: Record<string, number | string | null> = {}) {
  const root = mkdtempSync(join(tmpdir(), "pion-hygiene-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (set: Record<string, number | string | null>) => {
    for (const [path, body] of Object.entries(set)) {
      const abs = join(root, path);
      if (body === null) {
        rmSync(abs);
        continue;
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, typeof body === "number" ? "let x = 1\n".repeat(body) : body);
    }
  };
  put({ [`${SRC}/lib.pion`]: 1, ...files });
  assert.equal(run(root, "--init").code, 0);
  put(after);
  return root;
}
const ratchetOf = (root: string) => JSON.parse(readFileSync(join(root, RATCHET), "utf8"));

test("the repository is within its ratchet", () => {
  const r = run(undefined);
  assert.equal(r.code, 0, r.out);
});

test("production files in either workspace can grow past the former line limits", (t) => {
  const root = tree(t, {}, {
    [`${SRC}/lib.pion`]: 2000,
    "pion/station/packages/q/native/q.c": 2000,
  });
  const result = run(root);
  assert.equal(result.code, 0, result.out);
});

test("no new production file named for a wave or a patch, `dispatch` is not one", (t) => {
  for (const name of ["whole_w17e4d.pion", "w7_ops.pion", "wave_a2.pion", "fix_patch.pion", "store_part2.pion", "drivers_extra.pion", "x_extra2.h", "Wave-b.c"]) {
    assert.match(run(tree(t, {}, { [`${SRC}/${name}`]: 1 })).out, /is named for a wave or a patch/, name);
  }
  assert.equal(run(tree(t, {}, { [`${SRC}/dispatch.pion`]: 1, [`${SRC}/wave_a1_test.pion`]: 1 })).code, 0);
  const kept = tree(t, { [`${SRC}/old_extra.pion`]: 1 }, { [`${SRC}/old_extra.pion`]: 2 });
  assert.deepEqual(ratchetOf(kept).wave_files, [`${SRC}/old_extra.pion`]);
  assert.equal(run(kept).code, 0, "a listed one stays");
});

test("no production selftest, smoke_, ::in_memory or mem_*port fn beyond the file's count", (t) => {
  for (const fn of ["fn run_selftest()", "fn smoke_pool()", "fn Store::in_memory()", "fn in_memory_store()", "fn mem_port()"]) {
    assert.match(run(tree(t, {}, { [`${SRC}/lib.pion`]: `${fn} -> Unit {}\n` })).out, /hooks: .*lib\.pion has 1 production/, fn);
  }
  const grown = tree(t, { [`${SRC}/lib.pion`]: "fn a_selftest() {}\n" }, { [`${SRC}/lib.pion`]: "fn a_selftest() {}\nfn b_selftest() {}\n" });
  assert.match(run(grown).out, /lib\.pion has 2 production .* ratchet 1/);
  assert.equal(run(tree(t, {}, { [`${SRC}/lib_test.pion`]: "fn run_selftest() {}\n", [`${SRC}/c.pion`]: "// fn old_selftest()\n/*\nfn smoke_x()\n*/\n" })).code, 0);
});

test("--update-ratchet removes obsolete exceptions and refuses to restore them", (t) => {
  const root = tree(t, { [`${SRC}/x_extra.pion`]: 1 }, { [`${SRC}/x_extra.pion`]: null });
  assert.equal(run(root, "--update-ratchet").code, 0);
  const lowered = ratchetOf(root);
  assert.deepEqual(lowered.wave_files, []);
  writeFileSync(join(root, SRC, "x_extra.pion"), "let x = 1\n");
  const raised = run(root, "--update-ratchet");
  assert.equal(raised.code, 1);
  assert.match(raised.out, /the ratchet is not raised/);
  assert.deepEqual(ratchetOf(root), lowered);
  assert.equal(run(root, "--init").code, 1, "--init does not overwrite a ratchet");
});

test("a ratchet raised or added to by hand is refused against its base", (t) => {
  const root = tree(t, { [`${SRC}/a_extra.pion`]: 1, [`${SRC}/lib.pion`]: "fn a_selftest() {}" });
  const base = join(root, "base-ratchet.json");
  writeFileSync(base, readFileSync(join(root, RATCHET)));
  assert.equal(run(root, "--base-ratchet", base).code, 0);
  const edits: Array<[string, (r: any) => void, RegExp]> = [
    ["a new wave file", (r) => r.wave_files.push(`${SRC}/w9.pion`), /wave_files .*w9\.pion is new/],
    ["a hook count", (r) => (r.prod_test_hooks[`${SRC}/x.pion`] = 1), /prod_test_hooks .*x\.pion is new/],
  ];
  for (const [what, edit, says] of edits) {
    const r = JSON.parse(readFileSync(base, "utf8"));
    edit(r);
    writeFileSync(join(root, RATCHET), JSON.stringify(r));
    const out = run(root, "--base-ratchet", base);
    assert.equal(out.code, 1, what);
    assert.match(out.out, says, what);
  }
  // --base reads the ratchet of a commit, and holds nothing when that commit has none
  const git = (...a: string[]) => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8", env: ownGit() });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "none");
  assert.equal(run(root, "--base", "HEAD").code, 0, "a base without a ratchet");
  writeFileSync(join(root, RATCHET), readFileSync(base));
  git("add", "-A");
  git("commit", "-q", "-m", "ratchet");
  const r = JSON.parse(readFileSync(base, "utf8"));
  r.prod_test_hooks[`${SRC}/lib.pion`] = 2;
  writeFileSync(join(root, RATCHET), JSON.stringify(r));
  assert.match(run(root, "--base", "HEAD").out, /prod_test_hooks .*lib\.pion raised from 1 to 2/);
  assert.equal(run(root, "--base", "nosuchref").code, 2);
});

test("prod_test_hooks transfers across git-verified file extraction without allowing increases or duplication", (t) => {
  const body = [
    "fn run_smoke_a() -> Unit {",
    ...Array.from({ length: 20 }, (_, i) => `  let a${i} = ${i}`),
    "}",
    "fn run_smoke_b() -> Unit {",
    ...Array.from({ length: 20 }, (_, i) => `  let b${i} = ${i}`),
    "}",
    "",
  ].join("\n");
  const root = tree(t, { "pion/station/packages/smoke/src/main.pion": body });
  const git = (...a: string[]) => {
    const r = spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8", env: ownGit() });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");

  // Extract smoke/src/main.pion into reader_cli/src/reader_cli.pion and leave a small delegating stub.
  const extracted = join(root, "pion/station/packages/reader_cli/src/reader_cli.pion");
  mkdirSync(dirname(extracted), { recursive: true });
  writeFileSync(extracted, body);
  writeFileSync(join(root, "pion/station/packages/smoke/src/main.pion"), "fn main() -> Unit { run_reader_cli() }\n");
  const movedRatchet = ratchetOf(root);
  delete movedRatchet.prod_test_hooks["pion/station/packages/smoke/src/main.pion"];
  movedRatchet.prod_test_hooks["pion/station/packages/reader_cli/src/reader_cli.pion"] = 2;
  writeFileSync(join(root, RATCHET), JSON.stringify(movedRatchet, null, 2) + "\n");
  git("add", "-A");
  git("commit", "-q", "-m", "extract");

  const ok = run(root, "--base", "HEAD~1");
  assert.equal(ok.code, 0, ok.out);

  // Copying/duplicating hooks across both old and new files must be refused (total 3 > base 2).
  writeFileSync(join(root, "pion/station/packages/smoke/src/main.pion"), "fn run_smoke_extra() -> Unit {}\n");
  const dupRatchet = ratchetOf(root);
  dupRatchet.prod_test_hooks["pion/station/packages/smoke/src/main.pion"] = 1;
  writeFileSync(join(root, RATCHET), JSON.stringify(dupRatchet, null, 2) + "\n");
  const dup = run(root, "--base", "HEAD~1");
  assert.equal(dup.code, 1, dup.out);
  assert.match(dup.out, /moved from .*smoke\/src\/main\.pion raised from 2 to 3/);

  // Raising hook count in the extracted file itself must also be refused (3 > base 2).
  writeFileSync(join(root, "pion/station/packages/smoke/src/main.pion"), "fn main() -> Unit { run_reader_cli() }\n");
  writeFileSync(extracted, body + "fn run_smoke_c() -> Unit {}\n");
  const grownRatchet = ratchetOf(root);
  delete grownRatchet.prod_test_hooks["pion/station/packages/smoke/src/main.pion"];
  grownRatchet.prod_test_hooks["pion/station/packages/reader_cli/src/reader_cli.pion"] = 3;
  writeFileSync(join(root, RATCHET), JSON.stringify(grownRatchet, null, 2) + "\n");
  const grown = run(root, "--base", "HEAD~1");
  assert.equal(grown.code, 1, grown.out);
  assert.match(grown.out, /moved from .*smoke\/src\/main\.pion raised from 2 to 3/);
});
