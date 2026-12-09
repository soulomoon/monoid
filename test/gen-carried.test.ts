// pion/app/scripts/gen-carried.mjs on a copy of what it reads and writes: current as checked in; a word changed in the
// catalog written again; a key the tables say that one language's catalog lacks fails it, the tables left byte for byte
// as they were (never written without that key); a catalog's key a source names that the tables lack fails it too.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const script = join(root, "pion/app/scripts/gen-carried.mjs");
const TABLES: string[] = ["pion/app/packages/sfbase/src/00_init_order.pion", "pion/app/packages/settings/src/00_init_order.pion"];
const SOURCE = "pion/app/packages/sfpages/src/connect.pion";
const SETTINGS_SOURCE = "pion/app/packages/settings/src/adb_node.pion";
const UI_SOURCE = "pion/ui/packages/sf/src/button_node.pion";
const READ = ["client/i18n/catalog", "web/src/viz", "design/icons", "pion/app/assets/preview/page.js", "pion/app/ios/share", SOURCE, SETTINGS_SOURCE, UI_SOURCE, ...TABLES];
const KEY = "android-misc.invite.otherLink";

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "gen-carried-"));
  for (const rel of READ) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(root, rel), join(dir, rel), { recursive: true });
  }
  return dir;
}
const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [script, "--root", dir, ...args], { encoding: "utf8", timeout: 30_000 });
const tables = (dir: string) => TABLES.map((rel) => readFileSync(join(dir, rel)));

test("current as checked in", () => {
  const dir = copy();
  try {
    const r = run(dir, "--check");
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a word changed in the catalog: --check fails, writing puts it in", () => {
  const dir = copy();
  try {
    const f = join(dir, "client/i18n/catalog/ja/android-misc.json");
    const words = JSON.parse(readFileSync(f, "utf8"));
    assert.ok(typeof words[KEY] === "string", `${KEY} is ja's`);
    words[KEY] = words[KEY] + "（改）";
    writeFileSync(f, JSON.stringify(words, null, 2) + "\n");
    assert.equal(run(dir, "--check").status, 1);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    assert.ok(readFileSync(join(dir, TABLES[0]!), "utf8").includes("（改）"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key one language lacks: fails, nothing written", () => {
  const dir = copy();
  try {
    const before = tables(dir);
    const sfbase = before[0]!.toString();
    assert.ok(sfbase.split("\n").some((l) => l.startsWith("let words_keys : String = ") && l.includes(`${KEY}\\u{1e}`)), `sfbase's tables say ${KEY}`);
    const f = join(dir, "client/i18n/catalog/ko/android-misc.json");
    const words = JSON.parse(readFileSync(f, "utf8"));
    delete words[KEY];
    writeFileSync(f, JSON.stringify(words, null, 2) + "\n");
    for (const args of [[], ["--check"]]) {
      const r = run(dir, ...args);
      assert.equal(r.status, 1, `${args.join(" ") || "write"}: ${r.stdout}`);
      assert.match(r.stderr, new RegExp(`catalog/ko has no words for ${KEY.replace(/\./g, "\\.")}`));
      assert.match(r.stderr, /nothing written/);
      tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expression after a table's string: --check fails, writing makes the line the string alone", () => {
  const dir = copy();
  try {
    const f = join(dir, TABLES[0]!);
    const lines = readFileSync(f, "utf8").split("\n");
    const at = lines.findIndex((l) => l.startsWith("let en_packed : String = "));
    assert.ok(at >= 0, "sfbase says en_packed");
    const line = lines[at]!;
    lines[at] = line + ' + "!"';
    writeFileSync(f, lines.join("\n"));
    assert.equal(run(dir, "--check").status, 1);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    assert.equal(readFileSync(f, "utf8").split("\n")[at], line);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expression after the keys' string: fails, nothing written", () => {
  const dir = copy();
  try {
    const f = join(dir, TABLES[0]!);
    const lines = readFileSync(f, "utf8").split("\n");
    const at = lines.findIndex((l) => l.startsWith("let words_keys : String = "));
    assert.ok(at >= 0, "sfbase says words_keys");
    lines[at] = lines[at] + ' + "\\u{1e}x"';
    writeFileSync(f, lines.join("\n"));
    const before = tables(dir);
    for (const args of [[], ["--check"]]) {
      const r = run(dir, ...args);
      assert.equal(r.status, 1, `${args.join(" ") || "write"}: ${r.stdout}`);
      assert.match(r.stderr, /words_keys is more than one string literal/);
      tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expression on the line after a words string: fails, nothing written", () => {
  for (const [ident, more] of [["en_packed", '  + "!"'], ["words_keys", '  + "\\u{1e}x"']] as const) {
    const dir = copy();
    try {
      const f = join(dir, TABLES[0]!);
      const lines = readFileSync(f, "utf8").split("\n");
      const at = lines.findIndex((l) => l.startsWith(`let ${ident} : String = `));
      assert.ok(at >= 0, `sfbase says ${ident}`);
      lines.splice(at + 1, 0, "", "// (more words)", more);
      writeFileSync(f, lines.join("\n"));
      const before = tables(dir);
      for (const args of [[], ["--check"]]) {
        const r = run(dir, ...args);
        assert.equal(r.status, 1, `${ident} ${args.join(" ") || "write"}: ${r.stdout}`);
        assert.match(r.stderr, new RegExp(`${ident} continues on the next line`));
        tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// (`gone` taken out of a package's words_keys: sfbase's, or `table`'s; all of them where none is said)
function without(dir: string, gone: string[], table = TABLES[0]!): void {
  const f = join(dir, table);
  const lines = readFileSync(f, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("let words_keys : String = "));
  const [open, end] = [lines[at]!.indexOf('"') + 1, lines[at]!.lastIndexOf('"')];
  const keys = lines[at]!.slice(open, end).split("\\u{1e}");
  for (const k of gone) assert.ok(keys.includes(k), `${table} says ${k}`);
  const left = gone.length ? keys.filter((k) => !gone.includes(k)) : [];
  lines[at] = lines[at]!.slice(0, open) + left.join("\\u{1e}") + lines[at]!.slice(end);
  writeFileSync(f, lines.join("\n"));
}
// (both ways of running it fail, each of `said` in what they say, the tables byte for byte as they were)
function refused(dir: string, what: string, ...said: string[]): void {
  const before = tables(dir);
  for (const args of [[], ["--check"]]) {
    const r = run(dir, ...args);
    assert.equal(r.status, 1, `${what} ${args.join(" ") || "write"}: ${r.stdout}`);
    for (const s of said) assert.ok(r.stderr.includes(s), `${what}: ${s} in ${r.stderr}`);
    assert.match(r.stderr, /nothing written/);
    tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${what}: ${TABLES[i]} changed`));
  }
}

test("keys a source names that the tables lack: fails, nothing written", () => {
  const [A, B] = [KEY, "android-chat.agent.account"];
  const [app, ui] = ["pion/app/packages/sfpages/src/made_up.pion", "pion/ui/packages/sf/src/made_up.pion"];
  const cases: [string, string, string, string[]][] = [
    [app, "two on one line", `fn made_up(on : Bool) -> String { sf::t(if on { "${A}" } else { "${B}" }) }`, [`${A}@1`, `${B}@1`]],
    [app, "on the lines after the call", `fn made_up() -> String {\n  sf::t(\n    "${A}",\n  )\n}`, [`${A}@3`]],
    [app, "a raw string's one line", `let made_up : String =\n#|${A}\n`, [`${A}@2`]],
    [app, "a raw string's one line, its file's lines ended by \\r\\n", `let made_up : String =\r\n#|${A}\r\n`, [`${A}@2`]],
    [app, "after raw lines with U+2028 and \\r in them", `let a : String =\n#|a\u2028b\n#|c\rd\n\nlet b : String =\n#|\u2028\nlet c : String = "${A}"`, [`${A}@7`]],
    [app, "after a string with // and quotes in it", `let made_up : Array[String] = ["https://a \\" // \\\\", "${A}"]`, [`${A}@1`]],
    [ui, "in a string's own expression", `fn made_up() -> String { "a \\{sf::t("${A}")} b" }`, [`${A}@1`]],
  ];
  for (const [source, what, text, said] of cases) {
    const dir = copy();
    try {
      without(dir, [A, B]);
      assert.equal(run(dir).status, 0, "no source names them yet");
      writeFileSync(join(dir, source), text + "\n");
      refused(dir, what, ...said.map((s) => `${source}:${s.split("@")[1]} says ${s.split("@")[0]}, which no words_keys has`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a key the tables lack in a comment, some lines of a raw string, a test's source or no catalog: passes", () => {
  const dir = copy();
  try {
    without(dir, [KEY]);
    assert.equal(run(dir).status, 0);
    const src = join(dir, "pion/app/packages/sfpages/src");
    writeFileSync(join(src, "made_up.pion"), `// sf::t("${KEY}")\nlet made_up : String = "no.catalog.says-this"\nlet probe : Int = 1 // "${KEY}"\nlet lines : String =\n#|${KEY}\n#|and more\n`);
    writeFileSync(join(src, "made_up_test.pion"), `test "x" { sf::t("${KEY}") |> ignore }\n`);
    const r = run(dir, "--check");
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the keys connect.pion names, dropped from the tables as a merge once did: fails", () => {
  const dir = copy();
  try {
    without(dir, ["web-pages.connect.auto", "web-pages.connect.visibility"]);
    refused(dir, "connect", "says web-pages.connect.auto, which no words_keys has", "says web-pages.connect.visibility, which no words_keys has");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both packages' words_keys empty: fails, nothing written", () => {
  const dir = copy();
  try {
    for (const table of TABLES) without(dir, [], table);
    refused(dir, "empty", "which no words_keys has", "which settings' words_keys lacks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings' own tr looks in settings' table alone, sf::t in both", () => {
  const key = "android-misc.adb.title";
  const dir = copy();
  try {
    without(dir, [key], TABLES[1]);
    // (sfbase's has it: what settings says by tr is still not found)
    const f = join(dir, TABLES[0]!);
    const sfbase = readFileSync(f, "utf8");
    if (!sfbase.includes(`\\u{1e}${key}\\u{1e}`)) writeFileSync(f, sfbase.replace('let words_keys : String = "', `let words_keys : String = "${key}\\u{1e}`));
    refused(dir, "tr", `${SETTINGS_SOURCE}:`, `says ${key}, which settings' words_keys lacks: add it to packages/settings/src/00_init_order.pion's`);
    const source = join(dir, SETTINGS_SOURCE);
    writeFileSync(source, `fn made_up() -> String { sf::t("${key}") }\n`);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    // (said by a name: held to both tables)
    writeFileSync(source, `fn made_up() -> String { let k = "web-pages.connect.auto"; sf::t(k) }\n`);
    assert.equal(run(dir, "--check").status, 0);
    for (const call of ["tr(KEY)", "fill(KEY, [])", "fill_named(KEY, [], named, words)", "said(KEY, [])", "said_in(lang, KEY, [])", "localized(KEY)", "localized_in(\"en\", KEY, [])"]) {
      writeFileSync(source, `fn made_up() -> Unit { ${call.replace("KEY", `"${key}"`)} |> ignore }\n`);
      refused(dir, call, `${SETTINGS_SOURCE}:1 says ${key}, which settings' words_keys lacks`);
    }
    writeFileSync(source, `fn made_up() -> String { sf::t("${key}") + tr(\n  "${key}") }\n`);
    refused(dir, "both", `${SETTINGS_SOURCE}:2 says ${key}, which settings' words_keys lacks`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keys out of their bytes' order: --check fails, writing puts them and every table's words back in it", () => {
  const dir = copy();
  try {
    const f = join(dir, TABLES[0]!);
    const before = readFileSync(f, "utf8");
    const lines = before.split("\n");
    const at = lines.findIndex((l) => l.startsWith("let words_keys : String = "));
    const [open, end] = [lines[at]!.indexOf('"') + 1, lines[at]!.lastIndexOf('"')];
    const keys = lines[at]!.slice(open, end).split("\\u{1e}");
    const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
    for (let i = 1; i < keys.length; i++) assert.ok(bytes(keys[i - 1]!, keys[i]!) < 0, `${keys[i - 1]} before ${keys[i]}`);
    // (the first and last swapped: their words in the five tables left where they were, as a hand would)
    [keys[0], keys[keys.length - 1]] = [keys[keys.length - 1]!, keys[0]!];
    lines[at] = lines[at]!.slice(0, open) + keys.join("\\u{1e}") + lines[at]!.slice(end);
    writeFileSync(f, lines.join("\n"));
    const r = run(dir, "--check");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /words_keys is not in its keys' byte order/);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
    assert.equal(readFileSync(f, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key under a catalog's part that no catalog has fails (the app would show the key); a station call's name or a count's .one does not", () => {
  const dir = copy();
  try {
    const f = join(dir, SOURCE);
    const src = readFileSync(f, "utf8");
    writeFileSync(f, src + '\nfn zz_missing() -> String { sf::t("web-pages.chat.noSuchWords") }\n');
    const before = tables(dir);
    for (const args of [[], ["--check"]]) {
      const r = run(dir, ...args);
      assert.equal(r.status, 1, `${args.join(" ") || "write"}: ${r.stdout}`);
      assert.match(r.stderr, /says web-pages\.chat\.noSuchWords, which client\/i18n\/catalog has no words for/);
      tables(dir).forEach((t, i) => assert.ok(t.equals(before[i]!), `${TABLES[i]} changed`));
    }
    writeFileSync(f, src + '\nfn zz_named() -> Array[String] { ["station.restart", "station.file.part", "web-pages.drive.deleteMany.one", "web-pages.vault.addKind."] }\n');
    const r = run(dir, "--check");
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the iOS share extension's words: the catalog's, --check fails where they differ or are gone, writing puts them back", () => {
  const dir = copy();
  try {
    const strings = join(dir, "pion/app/ios/share/ja.lproj/Share.strings");
    assert.match(readFileSync(strings, "utf8"), /^"extTaken" = ".+";$/m);
    const f = join(dir, "client/i18n/catalog/ja/android-misc.json");
    const words = JSON.parse(readFileSync(f, "utf8"));
    words["android-misc.shareIn.extTaken"] = "受け取りました（改）";
    writeFileSync(f, JSON.stringify(words, null, 2) + "\n");
    let r = run(dir, "--check");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ios\/share\/ja\.lproj\/Share\.strings is not what client\/i18n\/catalog\/ja says/);
    assert.equal(run(dir).status, 0);
    assert.match(readFileSync(strings, "utf8"), /^"extTaken" = "受け取りました（改）";$/m);
    rmSync(join(dir, "pion/app/ios/share/ko.lproj"), { recursive: true });
    r = run(dir, "--check");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ko\.lproj\/Share\.strings/);
    assert.equal(run(dir).status, 0);
    assert.equal(run(dir, "--check").status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
