import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { closure, generationOf, judge, lockBlocks, pionClosure, tomlSection } from "../scripts/front-generation.ts";

// A git hook runs this with the repository's own GIT_DIR and GIT_INDEX_FILE set: a test repository's `git init` then
// made the repository itself bare (every worktree of it refused after), and each git here read it in place of the
// test's. The test's repositories are its own.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];

const SCRIPT = resolve(import.meta.dirname, "..", "scripts", "front-generation.ts");
const REPO = resolve(import.meta.dirname, "..");

const FRONT_RS = (n: number) => `/// The front program's own generation.\npub const GENERATION: u64 = ${n};\n`;

/// A checkout with the closure's shape: front -> builders_core -> host_shim -> base_codec (outside the workspace) ->
/// base64 (git), a package front does not reach, a shell and the locks.
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "front-generation-"));
  const files: { [path: string]: string } = {
    "station/native/launcher/src/front.rs": FRONT_RS(1),
    "pion/station/TOOLCHAIN": "abc\n",
    "pion/station/pion.toml": [
      "[workspace]",
      'members = ["packages/front"]',
      "",
      "[workspace.dependencies]",
      'base64 = { git = "https://example.com/pion-packages.git", tag = "base64-v0.1.0", subdir = "packages/base64" }',
      'effect = { git = "https://example.com/pion-packages.git", tag = "effect-v0.1.0", subdir = "packages/effect" }',
      'base_codec = { path = "../base/packages/base_codec" }',
      'host_shim = { path = "packages/host_shim" }',
      'builders_core = { path = "packages/builders_core" }',
      'front = { path = "packages/front" }',
      'sessions = { path = "packages/sessions" }',
      "",
    ].join("\n"),
    "pion/station/pion.lock": [
      "version = 1",
      "",
      "[[package]]",
      'name = "base64"',
      'rev = "1111"',
      "",
      "[[package]]",
      'name = "effect"',
      'rev = "2222"',
      "",
    ].join("\n"),
    "pion/station/packages/front/pion.toml": '[package]\nname = "front"\n\n[dependencies]\nbuilders_core = { workspace = true }\nhost_shim = { workspace = true }\n',
    "pion/station/packages/front/src/mesh.pion": "fn mesh() {}\n",
    "pion/station/packages/front/src/front_test.pion": "fn t() {}\n",
    "pion/station/packages/front/AGENTS.md": "rules\n",
    "pion/station/packages/builders_core/pion.toml": '[package]\nname = "builders_core"\n\n[dependencies]\nhost_shim = { workspace = true }\n',
    "pion/station/packages/builders_core/src/shell_mux.pion": "fn mux() {}\n",
    "pion/station/packages/host_shim/pion.toml": '[package]\nname = "host_shim"\n\n[dependencies]\nbase_codec = { workspace = true }\n',
    "pion/station/packages/host_shim/native/station_host.c": "int x;\n",
    "pion/base/packages/base_codec/pion.toml": '[package]\nname = "base_codec"\n\n[dependencies]\nbase64 = { workspace = true }\n',
    "pion/base/packages/base_codec/src/codec.pion": "fn codec() {}\n",
    "pion/station/packages/sessions/pion.toml": '[package]\nname = "sessions"\n\n[dependencies]\neffect = { workspace = true }\n',
    "pion/station/packages/sessions/src/actors.pion": "fn actors() {}\n",
    "client/shell/Cargo.toml": "[package]\nname = \"stillfail-shell\"\n",
    "client/shell/src/iroh_ops.rs": "fn bind() {}\n",
    "client/shell/src/sql.rs": "fn sql() {}\n",
    "client/Cargo.lock": [
      "version = 4",
      "",
      "[[package]]",
      'name = "iroh"',
      'version = "1.0.3"',
      'source = "git+https://example.com/iroh?rev=aaaa#aaaa"',
      "",
      "[[package]]",
      'name = "noq-proto"',
      'version = "0.1.0"',
      "",
      "[[package]]",
      'name = "serde"',
      'version = "1.0.0"',
      "",
    ].join("\n"),
  };
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

const run = (root: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
};

const edit = (root: string, p: string, f: (s: string) => string) => writeFileSync(join(root, p), f(readFileSync(join(root, p), "utf8")));

test("generationOf reads front.rs's GENERATION and refuses a file without it", () => {
  assert.equal(generationOf(FRONT_RS(7)), 7);
  assert.equal(generationOf(readFileSync(join(REPO, "station/native/launcher/src/front.rs"), "utf8")) >= 1, true);
  assert.throws(() => generationOf("pub const STREAMS: u64 = 8;\n"), /GENERATION/);
});

test("lockBlocks keeps only the named packages, in an order of their own", () => {
  const lock = '[[package]]\nname = "noq"\nversion = "2"\n\n[[package]]\nname = "serde"\nversion = "1"\n\n[[package]]\nname = "iroh"\nversion = "1"\n';
  const shuffled = '[[package]]\nname = "iroh"\nversion = "1"\n\n[[package]]\nname = "serde"\nversion = "9"\n\n[[package]]\nname = "noq"\nversion = "2"\n';
  const keep = (n: string) => /^(iroh|noq)(-|$)/.test(n);
  assert.equal(lockBlocks(lock, keep), lockBlocks(shuffled, keep));
  assert.equal(lockBlocks(lock.replace(/\n/g, "\r\n"), keep), lockBlocks(lock, keep));
  assert.doesNotMatch(lockBlocks(lock, keep), /serde/);
  assert.notEqual(lockBlocks(lock, keep), lockBlocks(lock.replace('version = "2"', 'version = "3"'), keep));
});

test("tomlSection reads one section's names", () => {
  const toml = '[package]\nname = "x"\n\n[dependencies]\na = { workspace = true }\nb-c = { workspace = true }\n\n[dev]\nz = 1\n';
  assert.deepEqual([...tomlSection(toml, "dependencies").keys()], ["a", "b-c"]);
});

test("pionClosure follows the front's dependencies transitively, across workspaces, and only those", () => {
  const root = fixture();
  try {
    const c = pionClosure((p) => readFileSync(join(root, p), "utf8"));
    assert.deepEqual(c.dirs, ["pion/base/packages/base_codec", "pion/station/packages/builders_core", "pion/station/packages/front", "pion/station/packages/host_shim"]);
    assert.deepEqual(c.external, ["base64"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pionClosure of this checkout reaches the packages the front is built from", () => {
  const c = pionClosure((p) => readFileSync(join(REPO, p), "utf8"));
  for (const p of ["front", "builders_core", "host_shim"]) assert.ok(c.dirs.includes(`pion/station/packages/${p}`), p);
  assert.ok(!c.dirs.includes("pion/station/packages/reader_sessions"));
});

test("closure leaves out tests, docs, unreached packages, unused shell modules and unpinned crates", () => {
  const root = fixture();
  try {
    const keys = Object.keys(closure(root));
    assert.ok(keys.includes("pion/station/packages/front/src/mesh.pion"));
    assert.ok(keys.includes("pion/station/packages/host_shim/native/station_host.c"));
    assert.ok(keys.includes("pion/base/packages/base_codec/src/codec.pion"));
    assert.ok(keys.includes("pion/station/TOOLCHAIN"));
    assert.ok(keys.includes("client/shell/src/iroh_ops.rs"));
    assert.ok(keys.includes("pion/station/pion.lock#base64"));
    assert.ok(keys.includes("client/Cargo.lock#iroh,noq"));
    for (const k of keys) assert.doesNotMatch(k, /front_test|AGENTS\.md|packages\/sessions|sql\.rs/);
    const before = closure(root);
    edit(root, "client/Cargo.lock", (s) => s.replace('"1.0.0"', '"1.0.1"'));
    edit(root, "pion/station/pion.lock", (s) => s.replace("2222", "3333"));
    edit(root, "pion/station/packages/sessions/src/actors.pion", (s) => s + "// more\n");
    assert.deepEqual(closure(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("judge: in step passes; a change needs a raise; a raise needs the record; a fall is refused", () => {
  const files = { a: "1", b: "2" };
  assert.equal(judge({ generation: 1, files }, files, 1), undefined);
  assert.match(judge({ generation: 1, files }, { a: "1", b: "3" }, 1)!, /still 1:\n  changed  b[\s\S]*raise it to 2[\s\S]*--update --same-generation/);
  assert.match(judge({ generation: 1, files }, { ...files, c: "4" }, 1)!, /added    c/);
  assert.match(judge({ generation: 1, files }, { a: "1" }, 1)!, /removed  b/);
  assert.match(judge({ generation: 1, files }, { a: "1", b: "3" }, 2)!, /raised to 2[\s\S]*--update/);
  assert.match(judge({ generation: 1, files }, files, 2)!, /raised to 2/);
  assert.match(judge({ generation: 2, files }, files, 1)!, /never goes back/);
});

test("the CLI: forgetting the raise fails --check and --update; a raise or --same-generation records it", () => {
  const root = fixture();
  try {
    assert.match(run(root).out, /missing/);
    assert.equal(run(root, "--update").status, 0);
    assert.equal(run(root, "--check").status, 0);

    // A fix inside the front, GENERATION forgotten.
    edit(root, "pion/station/packages/builders_core/src/shell_mux.pion", (s) => s + "fn fix() {}\n");
    let r = run(root, "--check");
    assert.equal(r.status, 1);
    assert.match(r.out, /changed  pion\/station\/packages\/builders_core\/src\/shell_mux\.pion/);
    assert.match(r.out, /raise it to 2 in station\/native\/launcher\/src\/front\.rs/);
    assert.equal(run(root, "--update").status, 1);

    // Raised, but the record not refreshed.
    writeFileSync(join(root, "station/native/launcher/src/front.rs"), FRONT_RS(2));
    r = run(root, "--check");
    assert.equal(r.status, 1);
    assert.match(r.out, /raised to 2/);
    assert.equal(run(root, "--update", "--same-generation").status, 2);
    assert.equal(run(root, "--update").status, 0);
    assert.equal(run(root, "--check").status, 0);
    assert.equal(JSON.parse(readFileSync(join(root, "scripts/front-generation.json"), "utf8")).generation, 2);

    // A change that alters nothing a running front does, said so.
    edit(root, "client/shell/src/iroh_ops.rs", (s) => "// a comment\n" + s);
    assert.equal(run(root, "--check").status, 1);
    assert.equal(run(root, "--update", "--same-generation").status, 0);
    assert.equal(run(root, "--check").status, 0);

    // A new file in a package the front reaches counts; one in a package it does not reach never does.
    writeFileSync(join(root, "pion/station/packages/front/src/new.pion"), "fn n() {}\n");
    assert.match(run(root, "--check").out, /added    pion\/station\/packages\/front\/src\/new\.pion/);
    rmSync(join(root, "pion/station/packages/front/src/new.pion"));
    writeFileSync(join(root, "pion/station/packages/sessions/src/new.pion"), "fn n() {}\n");
    assert.equal(run(root, "--check").status, 0);

    // A new dependency of the front pulls its package in.
    edit(root, "pion/station/packages/front/pion.toml", (s) => s + "sessions = { workspace = true }\n");
    r = run(root, "--check");
    assert.equal(r.status, 1);
    assert.match(r.out, /added    pion\/station\/packages\/sessions\/src\/actors\.pion/);
    assert.match(r.out, /changed  pion\/station\/packages\/front\/pion\.toml/);

    // Going back is refused, even by --update.
    edit(root, "pion/station/packages/front/pion.toml", (s) => s.replace("sessions = { workspace = true }\n", ""));
    writeFileSync(join(root, "station/native/launcher/src/front.rs"), FRONT_RS(1));
    assert.match(run(root, "--check").out, /never goes back/);
    assert.equal(run(root, "--update").status, 1);

    // A record checked out with CRLF (core.autocrlf on Windows) is still the record.
    writeFileSync(join(root, "station/native/launcher/src/front.rs"), FRONT_RS(2));
    assert.equal(run(root, "--check").status, 0);
    edit(root, "scripts/front-generation.json", (s) => s.replace(/\n/g, "\r\n"));
    assert.equal(run(root, "--check").status, 0, run(root, "--check").out);

    // A record edited by hand out of --update's form.
    writeFileSync(join(root, "station/native/launcher/src/front.rs"), FRONT_RS(2));
    edit(root, "scripts/front-generation.json", (s) => JSON.stringify(JSON.parse(s)));
    assert.match(run(root, "--check").out, /not as --update writes it/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("this checkout's record matches its front closure and GENERATION", () => {
  const r = run(REPO, "--check");
  assert.equal(r.status, 0, r.out);
});
