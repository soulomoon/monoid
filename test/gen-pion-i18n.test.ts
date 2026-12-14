// The Pion catalogs' generator (scripts/gen-pion-i18n.mjs): which keys the client core's sources say, what it refuses,
// and that what it writes is the same however often it runs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
  CLIENT_CORE_MAX_LINES,
  CLIENT_CORE_OUT,
  CLIENT_CORE_SPLITS,
  CLIENT_CORE_STATION_CODES_OUT,
  clientCoreFileOf,
  clientCorePartOut,
  clientCoreSources,
  generateClientCore,
  generateClientCoreFiles,
  loadCatalog,
  parseBrand,
  ROOT,
  run,
  scanSource,
  STATION_OUT,
  type Target,
  type Words,
} from "../scripts/gen-pion-i18n.mjs";

const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

type Parts = Record<string, Record<string, Words>>;

/// One part of `p`'s words, there or failing the test.
function part(p: Parts, name: string): Record<string, Words> {
  const words = p[name];
  assert.ok(words, `no part ${name}`);
  return words;
}

const PARTS: Parts = {
  "core-views": {
    "core-views.offline": "{name} 离线",
    "core-views.new_chat": "新对话",
    "core-views.in_table": "表里的",
    "core-views.unused": "没人说",
    "core-views.count": { other: "{n} 个" },
    "core-views.reset": "运行 stillfail lock reset",
    "core-views.site": { one: "1 个", other: "{n} 个 still.fail 站点" },
  },
  "core-views.plain": { "core-views.plain.link": "[链接]" },
  station: { "station.ok": "好" },
};

/// A repository holding `parts` in all five languages (`edit` changes one language's), brand.ts, and `sources`.
function repo(sources: Record<string, string>, edit: (lang: string, parts: Parts) => void = () => {}): string {
  const root = mkdtempSync(join(tmpdir(), "gen-pion-i18n-"));
  roots.push(root);
  for (const lang of LANGS) {
    const parts: Parts = structuredClone(PARTS);
    edit(lang, parts);
    mkdirSync(join(root, "client/i18n/catalog", lang), { recursive: true });
    for (const [part, words] of Object.entries(parts)) {
      writeFileSync(join(root, "client/i18n/catalog", lang, `${part}.json`), JSON.stringify(words, null, 2));
    }
  }
  copyFileSync(join(ROOT, "client/i18n/brand.ts"), join(root, "client/i18n/brand.ts"));
  for (const [path, src] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), src);
  }
  mkdirSync(dirname(join(root, STATION_OUT)), { recursive: true });
  mkdirSync(dirname(join(root, CLIENT_CORE_OUT)), { recursive: true });
  return root;
}

const VIEW = "pion/client-core/packages/views/src/view.pion";

const SAYS = `// "core-views.unused" in a comment says nothing
/// nor "core-views.unused" in a doc comment
fn word(kind : String) -> String {
  let key = match kind {
    "table" => "core-views.in_table"
    _ => "core-views.plain.link"
  }
  let quote = '"'
  let escaped = "a \\"core-views.unused\\" inside"
  i18n::tr(lang, key) + i18n::tr(lang, "core-views.offline", [("name", "x")]) + escaped
}
`;

test("the keys said are the literals under a part's name in production sources, comments and tests left out, and every station key", () => {
  const root = repo({
    [VIEW]: SAYS,
    "pion/client-core/packages/views/src/view_test.pion": `test "t" { i18n::tr("zh", "core-views.offline") + "core-views.new_chat" }\n`,
  });
  const out = generateClientCore(root);
  const keys = [...out.matchAll(/^ {4}"([^"]+)" => Some/gm)].map((m) => m[1]);
  // (a station's notice code may be of any station key: `client/i18n/notice-code.ts`)
  assert.deepEqual(keys.sort(), ["core-views.in_table", "core-views.offline", "core-views.plain.link", "station.ok"]);
  assert.doesNotMatch(out, /CATALOG_COUNT/);
  assert.match(out, /"core-views.offline" => Some\(LangEntries::\{ zh: CatalogEntry::Plain\("\{name\} 离线"\), zh_tw: /);
  assert.match(out, /pub fn stillfail_product\(\) -> Product \{/);
});

test("scanning reads escapes, char literals and #| lines as Pion does", () => {
  const parts = ["core-views"];
  const { literals, calls } = scanSource(
    `let a = '"'\nlet b = "x\\\\"\nlet c = "core-views.a"\n#| "core-views.raw\nlet d = i18n::tr(l, "core-views.b", [])\nlet e = tr(l, k)\n`,
    "f.pion",
    parts,
  );
  assert.deepEqual(literals.map((l: { key: string }) => l.key), ["core-views.a", "core-views.b"]);
  assert.deepEqual(calls, [
    { key: "core-views.b", line: 5, fn: "tr" },
    { key: null, line: 6, fn: "tr" },
  ]);
  const escaped = scanSource(`let a = "core-views.\\u{61}\\x62\\u0063\\o144"\n`, "f.pion", parts).literals;
  assert.deepEqual(escaped.map((l: { key: string }) => l.key), ["core-views.abcd"]);
});

test("a string escape left unfinished is refused rather than read as other words", () => {
  for (const bad of ["\\u{61", "\\u{}", "\\u{zz}", "\\u12", "\\x6", "\\o12", "\\u{110000}"]) {
    assert.throws(() => scanSource(`let a = "core-views.${bad}"\n`, "f.pion", ["core-views"]), /f\.pion:1: (malformed \\[uxo] escape|escape .* is past U\+10FFFF)/, bad);
  }
});

test("a key whose words name still.fail is said only with tr_branded in production", () => {
  const plain = repo({ [VIEW]: `fn f() -> String {\n  i18n::tr(lang, "core-views.reset")\n}\n` });
  assert.throws(() => generateClientCore(plain), /view\.pion:2: key core-views\.reset names still\.fail; say it with tr_branded/);
  const plural = repo({ [VIEW]: `fn f() -> String { tr(lang, "core-views.site", [("n", "2")]) }\n` });
  assert.throws(() => generateClientCore(plural), /view\.pion:1: key core-views\.site names still\.fail/);
  // Named in one language only, it is still refused.
  const enOnly = repo(
    { [VIEW]: `fn f() -> String { i18n::tr(lang, "core-views.offline", [("name", "x")]) }\n` },
    (lang, p) => lang === "en" && (part(p, "core-views")["core-views.offline"] = "{name} is off STILL.FAIL"),
  );
  assert.throws(() => generateClientCore(enOnly), /key core-views\.offline names still\.fail/);
  const branded = repo({
    [VIEW]: `fn f() -> String {\n  i18n::tr_branded(lang, "core-views.reset", origin) + i18n::tr_branded(lang, "core-views.site", origin)\n}\n`,
    "pion/client-core/packages/views/src/view_test.pion": `test "t" {\n  same(tr_branded("zh", "core-views.reset", ""), tr("zh", "core-views.reset"))\n}\n`,
  });
  assert.equal([...generateClientCore(branded).matchAll(/^ {4}"[^"]+" => Some\(LangEntries/gm)].length, 3);
});

test("the client core says every station key, and the pills' words and classes of notice-codes.json", () => {
  const codes = "client/i18n/notice-codes.json";
  const root = repo({ [VIEW]: SAYS }, (_lang, p) => {
    part(p, "station")["station.notice.x"] = "出错了：{why}";
    part(p, "core-views")["core-views.notice.pill"] = "坏了";
  });
  writeFileSync(join(root, codes), JSON.stringify({ "station.notice.x": { external: "startReason", software: { runtime: "codex", preferRepair: true }, pill: "core-views.notice.pill" } }));
  const core = generateClientCore(root);
  const keys = [...core.matchAll(/^ {4}"([^"]+)" => Some\(LangEntries/gm)].map((m) => m[1]).sort();
  assert.deepEqual(keys, ["core-views.in_table", "core-views.notice.pill", "core-views.offline", "core-views.plain.link", "station.notice.x", "station.ok"]);
  assert.match(
    core,
    /"station\.notice\.x" => Some\(NoticeCodeClass::\{ external: "startReason", profile_action: "", software: "codex", prefer_repair: true, pill: "core-views\.notice\.pill", short: "", mark: "", opened_chat: false \}\)/,
  );
  writeFileSync(join(root, codes), JSON.stringify({ "station.notice.gone": {} }));
  assert.throws(() => generateClientCore(root), /station\.notice\.gone is not a key of station\.json/);
  writeFileSync(join(root, codes), JSON.stringify({ "station.notice.x": { pill: "core-views.nope" } }));
  assert.throws(() => generateClientCore(root), /its pill core-views\.nope is not in/);
  writeFileSync(join(root, codes), JSON.stringify({ "station.notice.x": { colour: "red" } }));
  assert.throws(() => generateClientCore(root), /colour is read by no client/);
});

test("a station.refused.json key reaches the station catalog and the client core, and the notice classes stay as they were", () => {
  const base = repo({ [VIEW]: SAYS });
  const root = repo({ [VIEW]: SAYS }, (_lang, p) => {
    p["station.refused"] = { "station.refused.thing": "拒绝了 {what}" };
  });
  const station = run({ targets: ["station"], check: false, root });
  assert.deepEqual(station, []);
  assert.match(readFileSync(join(root, STATION_OUT), "utf8"), /"station\.refused\.thing" => Some/);
  assert.match(generateClientCore(root), /"station\.refused\.thing" => Some\(LangEntries/);
  // notice-codes.json is untouched, so what the notice classes say does not change
  const codes = (r: string) => {
    run({ targets: ["client-core"], check: false, root: r });
    return readFileSync(join(r, CLIENT_CORE_STATION_CODES_OUT), "utf8");
  };
  assert.equal(codes(root), codes(base));
});

test("the client core's sources are its own files, not the catalog's or the notice classes the generator writes", () => {
  const root = repo({ [VIEW]: SAYS, "client/i18n/notice-codes.json": JSON.stringify({ "station.ok": {} }) });
  assert.deepEqual(run({ targets: ["client-core"], check: false, root }), []);
  assert.match(readFileSync(join(root, CLIENT_CORE_STATION_CODES_OUT), "utf8"), /"station\.ok" => Some\(NoticeCodeClass/);
  assert.deepEqual(clientCoreSources(root).map((s: { path: string }) => s.path), [VIEW]);
});

test("the parity harness names no keys", () => {
  const root = repo({
    [VIEW]: SAYS,
    "pion/client-core/packages/parity_cli/src/main.pion": `fn f() -> String { "core-views.new_chat" }\n`,
  });
  assert.doesNotMatch(generateClientCore(root), /core-views\.new_chat/);
});

test("brand.ts products are read whole or refused", () => {
  const brand = readFileSync(join(ROOT, "client/i18n/brand.ts"), "utf8");
  const read = parseBrand(brand);
  assert.ok(read.products.length > 0);
  const drifted = brand.replace(/(product: \{ name: "[^"]+",) (test:)/, "$1 extra: 1, $2");
  assert.notEqual(drifted, brand);
  assert.throws(() => parseBrand(drifted), /PRODUCTS holds 1 products, 0 read/);
});

test("a tr key not in the catalog fails with where it is said", () => {
  const root = repo({ [VIEW]: `fn f() -> String {\n  i18n::tr(lang, "core-views.missing")\n}\n` });
  assert.throws(() => generateClientCore(root), /view\.pion:2: key core-views\.missing is not in client\/i18n\/catalog/);
});

test("a tr key built by concatenation is refused", () => {
  const root = repo({ [VIEW]: `fn f() -> String { i18n::tr(lang, "core-views." + kind) }\n` });
  assert.throws(() => generateClientCore(root), /view\.pion:1: tr\(\) builds its key/);
});

test("a test may only say keys production says", () => {
  const root = repo({
    [VIEW]: SAYS,
    "pion/client-core/packages/views/src/view_test.pion": `test "t" {\n  i18n::tr("ja", "core-views.new_chat")\n}\n`,
  });
  assert.throws(() => generateClientCore(root), /view_test\.pion:2: key core-views\.new_chat is said by no production file/);
});

test("the five languages hold the same parts, keys and names", () => {
  assert.throws(() => loadCatalog(repo({}, (lang, p) => lang === "ja" && delete part(p, "core-views")["core-views.unused"])), /ja\/core-views\.json differs from zh \(missing: core-views\.unused/);
  assert.throws(() => loadCatalog(repo({}, (lang, p) => lang === "ko" && (part(p, "core-views")["core-views.extra"] = "x"))), /ko\/core-views\.json differs from zh \(missing: none; extra: core-views\.extra\)/);
  assert.throws(() => loadCatalog(repo({}, (lang, p) => lang === "en" && (part(p, "core-views")["core-views.offline"] = "{who} offline"))), /en\/core-views\.json: core-views\.offline fills \{who\}, zh fills \{name\}/);
  assert.throws(() => loadCatalog(repo({}, (lang, p) => lang === "zh-TW" && delete p.station)), /zh-TW holds \[core-views\.json,core-views\.plain\.json\]/);
  assert.throws(() => loadCatalog(repo({}, (_lang, p) => (part(p, "core-views")["core-views.plain.link"] = "x"))), /core-views\.plain\.link is in both/);
  assert.throws(() => loadCatalog(repo({}, (_lang, p) => (part(p, "station")["other.key"] = "x"))), /key other\.key is not under station\./);
});

test("what is written is the same whatever order the catalog and sources come in", () => {
  const a = generateClientCore(repo({ [VIEW]: SAYS }));
  const b = generateClientCore(
    repo({ [VIEW]: SAYS }, (_lang, p) => {
      p["core-views"] = Object.fromEntries(Object.entries(part(p, "core-views")).reverse());
    }),
  );
  assert.equal(a, b);
});

test("--check finds a missing or changed target and passes once written", () => {
  const root = repo({ [VIEW]: SAYS });
  const targets: Target[] = ["station", "client-core"];
  assert.deepEqual(run({ targets, check: true, root }), [
    `${STATION_OUT} is missing; run \`node scripts/gen-pion-i18n.mjs --station\``,
    ...Array.from({ length: CLIENT_CORE_SPLITS.length + 1 }, (_, i) => `${clientCorePartOut(i + 1)} is missing; run \`node scripts/gen-pion-i18n.mjs --client-core\``),
    `${CLIENT_CORE_STATION_CODES_OUT} is missing; run \`node scripts/gen-pion-i18n.mjs --client-core\``,
  ]);
  assert.deepEqual(run({ targets, check: false, root }), []);
  assert.deepEqual(run({ targets, check: true, root }), []);
  assert.match(readFileSync(join(root, STATION_OUT), "utf8"), /"station\.ok" => Some/);
  writeFileSync(join(root, VIEW), SAYS + `fn g() -> String { "core-views.new_chat" }\n`);
  assert.deepEqual(run({ targets: ["client-core"], check: true, root }), [
    `${clientCorePartOut(clientCoreFileOf("core-views.new_chat"))} is out of date; run \`node scripts/gen-pion-i18n.mjs --client-core\``,
  ]);
});

test("the repository's catalogs are up to date, and the station's old entry point agrees", () => {
  execFileSync(process.execPath, [join(ROOT, "scripts/gen-pion-i18n.mjs"), "--check"], { stdio: "pipe" });
  execFileSync(process.execPath, [join(ROOT, "pion/station-main/scripts/gen-i18n.mjs"), "--check"], { stdio: "pipe" });
});

// A catalog of `n` made-up keys (`core-views.k<i>`, zero-padded) and `more`, each said by the view's source, as files
// parted at `splits` (by default before k00010 and k00020).
const SPLITS = ["core-views.k00010", "core-views.k00020"];
function many(n: number, more: string[] = [], splits = SPLITS): { out: string; text: string }[] {
  const made = Array.from({ length: n }, (_, i) => `core-views.k${String(i).padStart(5, "0")}`);
  const keys = [...made, ...more];
  const root = repo({ [VIEW]: `fn said() -> Array[String] {\n  [\n${keys.map((k) => `    "${k}",`).join("\n")}\n  ]\n}\n` }, (_lang, p) => {
    for (const k of keys) part(p, "core-views")[k] = `words of ${k}`;
  });
  return generateClientCoreFiles(root, undefined, splits);
}

// (git's three-way merge of one file: [its text, whether it conflicted])
function merge3(ours: string, base: string, theirs: string): [string, boolean] {
  const dir = mkdtempSync(join(tmpdir(), "gen-pion-i18n-merge-"));
  roots.push(dir);
  const [o, b, t] = ["ours", "base", "theirs"].map((n) => join(dir, n));
  writeFileSync(o!, ours);
  writeFileSync(b!, base);
  writeFileSync(t!, theirs);
  const r = spawnSync("git", ["merge-file", "-p", o!, b!, t!], { encoding: "utf8" });
  assert.ok(r.status !== null && r.status >= 0 && r.status < 128, r.stderr);
  return [r.stdout, r.status !== 0];
}

test("a key's file is chosen by the key alone: adding one adds its line to its file and changes no other line", () => {
  const before = many(30);
  const after = many(30, ["core-views.k00007a"]);
  const file = clientCorePartOut(clientCoreFileOf("core-views.k00007a", SPLITS));
  assert.deepEqual(after.map((f) => f.out), before.map((f) => f.out));
  for (const [i, f] of after.entries()) {
    const was = before[i]!.text.split("\n");
    const now = f.text.split("\n");
    if (f.out !== file) {
      assert.equal(f.text, before[i]!.text, `${f.out} changed`);
      continue;
    }
    assert.equal(now.length, was.length + 1);
    const at = now.findIndex((l) => l.startsWith('    "core-views.k00007a" => Some'));
    assert.ok(at > 0);
    assert.deepEqual([...now.slice(0, at), ...now.slice(at + 1)], was);
  }
});

test("a split is a key's range: a file holds the keys from its split, in order, and none of the next file's", () => {
  assert.deepEqual(["core-views.k00009", "core-views.k00010", "core-views.k00010a", "core-views.k00020"].map((k) => clientCoreFileOf(k, SPLITS)), [1, 2, 2, 3]);
  const keysOf = (f: { text: string }) => [...f.text.matchAll(/^ {4}"([^"]+)" => Some/gm)].map((m) => m[1]!);
  const files = many(30).slice(0, SPLITS.length + 1);
  assert.deepEqual(keysOf(files[1]!), Array.from({ length: 10 }, (_, i) => `core-views.k${String(10 + i).padStart(5, "0")}`));
  for (const f of files) assert.deepEqual(keysOf(f), [...keysOf(f)].sort());
});

test("two changes that each add a key, either side of a split or in one file, merge into what the merged catalog writes", () => {
  const pairs: [string, string][] = [
    ["core-views.k00000a", "core-views.k00018a"],
    ["core-views.k00009a", "core-views.k00010a"],
    ["core-views.k00015a", "core-views.k00017a"],
  ];
  const base = many(30);
  for (const [a, b] of pairs) {
    const ours = many(30, [a]);
    const theirs = many(30, [b]);
    const both = many(30, [a, b]);
    for (const [i, f] of both.entries()) {
      const [text, conflicted] = merge3(ours[i]!.text, base[i]!.text, theirs[i]!.text);
      assert.ok(!conflicted, `${a} + ${b}: ${f.out} conflicts`);
      assert.equal(text, f.text, `${a} + ${b}: ${f.out} merged is not what the merged catalog writes`);
    }
  }
});

test("two changes that add keys next to each other (one gap of the base) conflict where they meet, and --check fails on it", () => {
  // Each file is its keys in order, one a line, so two keys in one gap are two lines at one place: git cannot tell their
  // order and conflicts (the catalog's JSON does too where both are added beside the same key). The merge stops rather
  // than writing a file the generator would not.
  const base = many(30);
  const [a, b] = ["core-views.k00015a", "core-views.k00015b"];
  const [ours, theirs, both] = [many(30, [a]), many(30, [b]), many(30, [a, b])];
  const at = clientCorePartOut(clientCoreFileOf(a, SPLITS));
  for (const [i, f] of both.entries()) {
    const [text, conflicted] = merge3(ours[i]!.text, base[i]!.text, theirs[i]!.text);
    assert.equal(conflicted, f.out === at, `${f.out}: ${conflicted ? "conflicts" : "merges"}`);
    if (!conflicted) assert.equal(text, f.text);
    else assert.notEqual(text, f.text, "--check compares the file with what the generator writes, so it fails on this");
  }
});

test("a file is held to check-structure.mjs's line limit as written, its brand's lines counted, naming the splits to add to", () => {
  const structure = readFileSync(join(ROOT, "pion/client-core/scripts/check-structure.mjs"), "utf8");
  assert.equal(CLIENT_CORE_MAX_LINES, Number(/^const MAX_LINES = (\d+);$/m.exec(structure)?.[1]));
  // file 1 also says the brand (one more product in brand.ts is more lines): count what it has besides its keys
  const lines = (text: string) => text.split("\n").length - 1;
  const besides = lines(many(1, [], [])[0]!.text) - 1;
  const most = CLIENT_CORE_MAX_LINES - besides;
  assert.equal(lines(many(most, [], [])[0]!.text), CLIENT_CORE_MAX_LINES);
  assert.throws(() => many(most + 1, [], []), /catalog_gen\.pion would have 1501 lines, more than 1500: add a split inside its keys to CLIENT_CORE_SPLITS/);
});

test("splits out of order or said twice fail rather than write files under the wrong headings", () => {
  for (const splits of [["core-views.k02000", "core-views.k01000"], ["core-views.k01000", "core-views.k01000"]]) {
    assert.throws(() => many(10, [], splits), /CLIENT_CORE_SPLITS is not strictly increasing/);
  }
  for (const [i, s] of CLIENT_CORE_SPLITS.entries()) if (i > 0) assert.ok(CLIENT_CORE_SPLITS[i - 1]! < s, "the repository's splits are in order");
});
