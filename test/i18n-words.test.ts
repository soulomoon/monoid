// scripts/i18n-words.ts: .tsx/.jsx read by TypeScript's parser (JSX text, attributes, `{/* non-ui: … */}`, what only
// looks like a comment), the same lines as the hand lexer where both read a file, .pion strings and raw lines, and each
// target's list held apart.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { listOf, literalsOf, literalsOfPion, literalsOfTsx, run, TARGETS } from "../scripts/i18n-words.ts";

function initTempGit(dir: string) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  return git;
}

test("a JSX closing tag's slash is no regular expression: what follows is read as it is (admin/workspace.tsx)", () => {
  const src = [
    "const dd = <dd>{w.creator ? <Link className={css.link} to={`${PATH.users}/${encodeURIComponent(w.creator.id)}`}>{w.creator.title}</Link> : t(\"gone\")} · <Time /></dd>;",
    "",
    "/** Emails as typed. */",
    "const emailsIn = (text: string) => text.split(/[\\s,，;；]+/).filter(Boolean);",
    "const other = \"后面\";",
  ].join("\n");
  assert.deepEqual(literalsOfTsx(src), ["/[\\s,，;；]+/", "后面"]);
});

test("JSX text and attributes are literals: one line each, trimmed", () => {
  assert.deepEqual(literalsOfTsx(`const a = <button>保存</button>;`), ["保存"]);
  assert.deepEqual(literalsOfTsx(`const a = <p title="标题" aria-label='标签'>ok</p>;`), ["标题", "标签"]);
  const multiline = ["const a = (", "  <p>", "    第一行", "    second line", "    第三行 {count} 个", "  </p>", ");"].join("\n");
  // (the text after `{count}` is JSX text of its own, on the same line)
  assert.deepEqual(literalsOfTsx(multiline), ["第一行", "第三行", "个"]);
  // (JSX text is not unescaped: `中` there is six characters people read as they are)
  assert.deepEqual(literalsOfTsx(`const a = <p>\\u4e2d</p>;`), []);
});

test("{/* non-ui: … */} and // non-ui: … exempt as in .ts: standalone the next line, trailing the literal just before", () => {
  const src = [
    "const a = (",
    "  <div>",
    "    {/* non-ui: a sample of what a person typed */}",
    "    <code>示例</code>",
    "    <b title=\"标题\">名字</b>{/* non-ui: the name alone */}",
    "    {/* non-ui: */}",
    "    <i>空理由</i>",
    "  </div>",
    ");",
    "const x = [\"前\", \"后\"]; // non-ui: only the last",
    "// non-ui: an input matcher",
    "const y = /^新对话$/;",
  ].join("\n");
  assert.deepEqual(literalsOfTsx(src), ["标题", "空理由", "前"]);
});

test("what only looks like a comment, in a string or JSX text, marks nothing", () => {
  const src = [
    "const a = \"{/* non-ui: fake */}中\";",
    "const b = \"// non-ui: fake 中\";",
    "const c = <p title=\"标题\">// non-ui: fake</p>;",
    "const d = <p>说明 // non-ui: fake</p>;",
    "const e = `模板 // non-ui: fake`;",
  ].join("\n");
  assert.deepEqual(literalsOfTsx(src), ["{/* non-ui: fake */}中", "// non-ui: fake 中", "标题", "说明 // non-ui: fake", "模板 // non-ui: fake"]);
});

test("templates: escapes kept as written, `${…}` written `${}` on the line it opened on, nested ones on their own", () => {
  const src = ["const a = `\\u4e2d ${x}`;", "const b = `第一 ${", "  cond ? \"内\" : `嵌${y}套`", "} 尾巴", "第二\\", "续`;"].join("\n");
  assert.deepEqual(literalsOfTsx(src).sort(), ["\\u4e2d ${}", "第一 ${} 尾巴", "第二\\", "续", "内", "嵌${}套"].sort());
  assert.deepEqual(literalsOfTsx(src).sort(), literalsOf(src).sort());
});

test("where both read a file (no JSX, no `<T>` casts), the parser finds the lines the hand lexer does", () => {
  const sources = [
    ["// 中文注释", "/* 多行\n中文注释 */", 'const a = "hello";', 'const b = "中文";', "const c = '日本語';", "const d = `line one\n    line with 한국어\n    line three`;", "const e = /测试/g;", '// CR-only comment\rconst f = "行尾";'].join("\n"),
    `export default /默认/;
     async function f(x: string, cond: boolean, obj: { return: number }, xs: AsyncIterable<string>) {
       const n = (1 + 2) / 3; // "除号后注释一"
       const m = obj.return / 2; // "除号后注释二"
       if (cond) /条件/.test(x);
       for await (const item of xs) /异步/.test(item);
       switch (x) { case /分支/ as unknown as string: break; }
       return typeof /类型/ === "object";
     }`,
    [`const a = "\\u4e2d\\u6587";`, `const b = "\\u{20000}";`, `const d = "\\\\u4e2d";`, `const e = "𠮷";`, `const j = "「」";`, `const o = "hello … → · — “”";`].join("\n"),
    `const ok1 = "待处理"; // non-ui: agent prompt
     // non-ui: input matcher
     const ok2 = /^新对话$/;
     const bad1 = "未标记";
     const bad2 = "空理由"; // non-ui:
     const bad4 = "同行前字面量", ok3 = "同行后字面量"; // non-ui: only ok3
     const tpl = \`line1
\${
  // non-ui: inner ok
  "内嵌已标"
}
外层未标\`;`,
    'const a = "hello\\\r\n中文";\r\nconst b = `ok ${`内嵌`} done`;\r\n',
  ];
  for (const src of sources) assert.deepEqual(literalsOfTsx(src).sort(), literalsOf(src).sort(), src);
});

test(".pion: strings, raw lines and char literals are literals; comments and doc comments are not", () => {
  const src = [
    "/// 文档注释 \"引号\"",
    "// 注释",
    'let a = "中文"',
    "let q = '\"' // a char literal opens no string",
    'let b = "说 \\"引用\\" 完"',
    'let e = "\\u{4e2d}"',
    'let f = "\\\\u4e2d"',
    "let r =",
    "  #| 原样一行 \"不闭合",
    "  #|ascii only",
    'let g = "hello // 不是注释"',
    'let c = \'中\'',
    "let d = '\\u{4e2d}'",
    "let k = '\\''",
  ].join("\n");
  assert.deepEqual(literalsOfPion(src), ["中文", '说 \\"引用\\" 完', "\\u{4e2d}", ' 原样一行 "不闭合', "hello // 不是注释", "中", "\\u{4e2d}"]);
});

test(".pion: an interpolation's strings are its own, and // non-ui: marks as in .ts", () => {
  const src = [
    'let a = "外 \\{f("内", \'}\')} 尾"',
    'let b = "\\{g("ok")} 后"',
    'let ok1 = "待处理" // non-ui: an input matcher',
    "// non-ui: data kept on disk",
    'let ok2 = "已存"',
    'let bad1 = "未标记"',
    'let bad2 = "空理由" // non-ui:',
    'let pair = ("同行前", "同行后") // non-ui: only the last',
    "/// non-ui: a doc comment marks too",
    'let ok3 = "文档标"',
    "let ch = '字' // non-ui: a char literal too",
  ].join("\n");
  assert.deepEqual(literalsOfPion(src).sort(), ["外 \\{} 尾", "内", "\\{} 后", "未标记", "空理由", "同行前"].sort());
});

test(".pion: a run of #| lines is one literal a standalone mark covers whole; what follows #| is the string's, // too", () => {
  const src = [
    "// non-ui: an agent's instructions",
    "let told =",
    "  #| 第一行",
    "  #| second",
    "",
    "  #| 隔了空行的另一段",
    "// non-ui: the next line only",
    "let x = 1",
    "let y =",
    "  #| 尾巴 // non-ui: is the string's words",
    "  #| 续行",
    "let z = #| 同行原样",
  ].join("\n");
  // (the mark before `let told =` is two lines above the run: it covers `let told`'s line, not the run)
  assert.deepEqual(literalsOfPion(src), [" 第一行", " 隔了空行的另一段", " 尾巴 // non-ui: is the string's words", " 续行", " 同行原样"]);
  const marked = ["let told =", "  // non-ui: an agent's instructions", "  #| 第一行", "  #| 第二行", "  #| 第三行", "let after = \"之后\""].join("\n");
  assert.deepEqual(literalsOfPion(marked), ["之后"]);
});

test(".pion: CRLF and CR line ends end strings, raw lines and comments where LF does", () => {
  const lf = ['let a = "甲"', "// non-ui: kept", 'let b = "乙"', "let r =", "  #| 丙", "  #| 丁", 'let c = \'戊\'', 'let d = "己" // non-ui: matched'].join("\n");
  const want = literalsOfPion(lf);
  assert.deepEqual(want, ["甲", " 丙", " 丁", "戊"]);
  assert.deepEqual(literalsOfPion(lf.replace(/\n/g, "\r\n")), want);
  assert.deepEqual(literalsOfPion(lf.replace(/\n/g, "\r")), want);
});

test("the Pion targets read what ships: not tests, generated catalogs or the parity harness", () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-words-pion-"));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  try {
    mkdirSync(join(dir, "scripts"));
    write("pion/client-core/packages/views/src/a.pion", 'let a = "甲"\n');
    write("pion/client-core/packages/views/src/a_test.pion", 'let t = "测试"\n');
    write("pion/client-core/packages/i18n/src/catalog_gen.pion", 'let c = "目录"\n');
    // (only the catalog scripts/gen-pion-i18n.mjs writes: a file of that name elsewhere ships)
    write("pion/client-core/packages/views/src/catalog_gen.pion", 'let g = "丙"\n');
    write("pion/client-core/packages/parity_cli/src/main.pion", 'let p = "对拍"\n');
    write("pion/client-core/packages/views/bench/b.pion", 'let b = "基准"\n');
    write("pion/station-main/packages/station_ops/src/i18n_catalog.pion", 'let c = "目录"\n');
    write("pion/station-main/packages/station_ops/src/i18n_catalog_more.pion", 'let c = "目录"\n');
    write("pion/station-main/packages/station_ops/src/ops.pion", 'let s = "乙"\n');
    write("pion/station-main/packages/station_ops/src/ops_test.pion", 'let t = "测试"\n');
    assert.equal(run(["--target", "pion-core", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-station", "--init"], dir).code, 0);
    assert.deepEqual(listOf(readFileSync(join(dir, TARGETS["pion-core"]!.list), "utf8")), [
      'pion/client-core/packages/views/src/a.pion: "甲"',
      'pion/client-core/packages/views/src/catalog_gen.pion: "丙"',
    ]);
    assert.deepEqual(listOf(readFileSync(join(dir, TARGETS["pion-station"]!.list), "utf8")), ['pion/station-main/packages/station_ops/src/ops.pion: "乙"']);
    write("pion/client-core/packages/views/src/a.pion", 'let a = "甲"\nlet n = "新"\n');
    const added = run(["--target", "pion-core"], dir);
    assert.equal(added.code, 1);
    assert.match(added.stderr, /^pion-core words: 1 problem/);
    assert.match(added.stderr, /views\/src\/a\.pion: "新"\n {4}a person's words go through i18n::tr\(/);
    assert.match(added.stderr, /a run of #\| raw lines takes it standalone on the line before the run/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each target reads its own files to its own list: --init, an empty list, --all, --update, --base", () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-words-run-"));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  try {
    const git = initTempGit(dir);
    mkdirSync(join(dir, "scripts"));
    write("station/src/s.ts", 'export const s = "乙";\n');
    write("client/core-ts/src/c.ts", 'export const c = "甲";\nexport const d = "丙";\n');
    write("shared/sh.ts", 'export const sh = "己";\n');
    write("web/src/ok.tsx", 'export const ok = <b title={t("k")}>{t("words")}</b>;\n// non-ui: input matcher\nexport const m = /[，；]/;\n');
    // (built code, a test and a declaration are not read)
    write("web/src/core/iroh-pkg/built.js", 'export const built = "构建";\n');
    write("web/src/page.test.tsx", "export const t = <p>测试</p>;\n");
    write("web/src/types.d.ts", 'declare const d: "声明";\n');
    write("pion/client-core/packages/views/src/v.pion", 'let v = "戊"\n');
    write("pion/station-main/packages/station_ops/src/o.pion", "let o = 1\n");

    // A target's list missing fails cleanly; --init names one list.
    assert.equal(run(["--target", "core"], dir).code, 1);
    assert.equal(run(["--all", "--init"], dir).code, 1);
    assert.equal(run(["--target", "station", "--init"], dir).code, 0);
    assert.equal(run(["--target", "core", "--init"], dir).code, 0);
    assert.equal(run(["--target", "shared", "--init"], dir).code, 0);
    assert.equal(run(["--target", "web", "--init"], dir).code, 0);
    assert.equal(run(["--target", "web", "--init"], dir).code, 1, "the list is there: it only falls");
    assert.equal(run(["--target", "pion-core", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-station", "--init"], dir).code, 0);
    assert.deepEqual(listOf(read("scripts/core-words.allow")), ['client/core-ts/src/c.ts: "丙"', 'client/core-ts/src/c.ts: "甲"']);
    assert.deepEqual(listOf(read("scripts/shared-words.allow")), ['shared/sh.ts: "己"']);
    assert.deepEqual(listOf(read("scripts/station-words.allow")), ['station/src/s.ts: "乙"']);
    // An empty list is its header alone: no line after it.
    assert.equal(read("scripts/web-words.allow"), TARGETS.web!.header);

    git("add", "-A");
    git("commit", "-m", "init");
    assert.equal(run(["--all", "--base", "HEAD"], dir).code, 0);
    assert.equal(run(["--all", "HEAD..HEAD"], dir).code, 0);

    // A new literal on the web fails there, and listing it anew fails against the base.
    write("web/src/page.tsx", "export const p = <p>新的</p>;\n");
    const added = run(["--target", "web", "--base", "HEAD"], dir);
    assert.equal(added.code, 1);
    assert.match(added.stderr, /^web words: 1 problem/);
    assert.match(added.stderr, /web\/src\/page\.tsx: "新的"/);
    assert.equal(run(["--all", "--base", "HEAD"], dir).code, 1);
    assert.equal(run(["--target", "core", "--base", "HEAD"], dir).code, 0, "the core's list is the core's alone");
    write("scripts/web-words.allow", TARGETS.web!.header + 'web/src/page.tsx: "新的"\n');
    const anew = run(["--target", "web", "--base", "HEAD"], dir);
    assert.equal(anew.code, 1);
    assert.match(anew.stderr, /is listed anew in scripts\/web-words\.allow: it only falls/);
    write("scripts/web-words.allow", TARGETS.web!.header);
    rmSync(join(dir, "web/src/page.tsx"));

    // A literal gone from the core fails until --update takes it out of the list, which never adds.
    write("client/core-ts/src/c.ts", 'export const c = "甲";\nexport const e = "丁";\n');
    const gone = run(["--target", "core"], dir);
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /"丙"\n {4}is in scripts\/core-words\.allow and not in the code any more: take it out \(node scripts\/i18n-words\.ts --target core --update\)/);
    assert.match(gone.stderr, /"丁"\n {4}a person's words go through t\(/);
    const updated = run(["--all", "--update"], dir);
    assert.equal(updated.code, 1, "--update takes out, never adds");
    assert.deepEqual(listOf(read("scripts/core-words.allow")), ['client/core-ts/src/c.ts: "甲"']);
    write("client/core-ts/src/c.ts", 'export const c = "甲";\n');
    assert.equal(run(["--all", "--update"], dir).code, 0);
    assert.equal(run(["--all", "--base", "HEAD"], dir).code, 0);

    // The station's stays the default, and an unknown target is refused.
    write("station/src/s.ts", "export const s = 1;\n");
    assert.equal(run([], dir).code, 1);
    assert.equal(run(["--update"], dir).code, 0);
    assert.equal(read("scripts/station-words.allow"), TARGETS.station!.header);
    assert.equal(run(["--target", "nope"], dir).code, 1);
    assert.equal(run(["--target", "toString"], dir).code, 1);
    assert.equal(run(["--target"], dir).code, 1);
    assert.equal(run(["--all", "--target", "web"], dir).code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
