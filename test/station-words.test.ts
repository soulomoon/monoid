import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodeUnicodeEscapes, listOf, literalsOf, resolveBase, run } from "../scripts/station-words.ts";

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return {
    ...base,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

function initTempGit(dir: string) {
  const env = isolatedGitEnv();
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  return git;
}

test("literalsOf ignores comments (LF, CRLF, CR) and finds string, template, and regex literals", () => {
  const src = [
    "// 中文注释",
    "/* 多行\n       中文注释 */",
    'const a = "hello";',
    'const b = "中文";',
    "const c = '日本語';",
    "const d = `line one\n    line with 한국어\n    line three`;",
    "const e = /测试/;",
    "// CR-only comment\rconst f = \"行尾\";",
  ].join("\n");
  assert.deepEqual(literalsOf(src), ["中文", "日本語", "    line with 한국어", "/测试/", "行尾"]);
});

test("literalsOf tracks keywords, statement parens, and division accurately", () => {
  const src = `
    export default /默认/;
    export default /a'b/; // 中文注释 must not be swallowed
    async function f(x: string, cond: boolean, obj: { return: number }, xs: AsyncIterable<string>) {
      const n = (1 + 2) / 3; // "除号后注释一"
      const m = obj.return / 2; // "除号后注释二"
      const of = 10;
      const k = of / 2; // "变量of除法"
      if (cond) /foo'bar/.test(x); // 中文注释 must stay a comment
      if (cond) /条件/.test(x);
      for await (const item of xs) /异步/.test(item);
      if (x instanceof /实例/) return /返回/.test(x);
      switch (x) {
        case /分支/: break;
      }
      if (cond) return /返回二/.test(x);
      else /否则/.test(x);
      const val: number | null = 4;
      const arr: number[] = [4];
      const p = val! / 2; const s = "后置断言";
      const q = arr[0]! / 2; const s2 = "数组断言";
      if (!/取反/.test(x)) return !!/双取反/.test(x);
      if (x !== /不等/) return;
      return typeof /类型/ === "object";
    }
  `;
  assert.deepEqual(literalsOf(src), ["/默认/", "/条件/", "/异步/", "/实例/", "/返回/", "/分支/", "/返回二/", "/否则/", "后置断言", "数组断言", "/取反/", "/双取反/", "/不等/", "/类型/"]);
});

test("literalsOf catches Unicode escapes, non-BMP CJK, compat, Jamo, Bopomofo, halfwidth Katakana, and CJK symbols", () => {
  const src = [
    `const a = "\\u4e2d\\u6587";`,
    `const b = "\\u{20000}";`,
    `const c = /\\u4e2d/;`,
    `const d = "\\\\u4e2d";`, // escaped backslash: literal \u4e2d, not CJK
    `const e = "𠮷";`,
    `const f = "\uF900";`,
    `const g = "\u1100";`,
    `const h = "\u3105";`,
    `const i = "ｱ";`,
    `const j = "「」";`,
    `const k = "\u3000";`,
    `const l = "ー";`,
    `const m = "㈱";`,
    `const n = "Ａ";`,
    `const o = "hello … → · — “”";`,
  ].join("\n");
  assert.deepEqual(literalsOf(src), [
    "\\u4e2d\\u6587",
    "\\u{20000}",
    "/\\u4e2d/",
    "𠮷",
    "\uF900",
    "\u1100",
    "\u3105",
    "ｱ",
    "「」",
    "\u3000",
    "ー",
    "㈱",
    "Ａ",
  ]);
  assert.equal(decodeUnicodeEscapes("\\\\u4e2d"), "\\\\u4e2d");
  assert.equal(decodeUnicodeEscapes("\\u4e2d"), "中");
  assert.equal(decodeUnicodeEscapes("\\u{20BB7}"), "𠮷");
});

test("literalsOf honors real // non-ui: <reason> comments without self-exemption, sibling bleed, or template drift", () => {
  const src = `
    const ok1 = "待处理"; // non-ui: agent prompt naming UI button
    // non-ui: input matcher for Chinese command
    const ok2 = /^新对话$/;
    const bad1 = "未标记";
    const bad2 = "空理由"; // non-ui:
    const bad3 = "字符串自豁免 // non-ui: fake";
    const bad4 = "同行前字面量", ok3 = "同行后字面量"; // non-ui: only ok3
    const tpl = \`line1
\${
  // non-ui: inner ok
  "内嵌已标"
}
外层未标\`;
    const tpl2 = \`line1
\${
  "内嵌未标"
}
外层已标\`; // non-ui: outer tpl2 only
  `;
  assert.deepEqual(literalsOf(src), [
    "未标记",
    "空理由",
    "字符串自豁免 // non-ui: fake",
    "同行前字面量",
    "外层未标",
    "内嵌未标",
  ]);
});

test("literalsOf handles CRLF line continuations, nested templates, and CRLF allowlist", () => {
  const src = 'const a = "hello\\\r\n中文";\r\nconst b = `ok ${`内嵌`} done`;\r\n';
  assert.deepEqual(literalsOf(src), ["中文", "内嵌"]);
  assert.deepEqual(listOf("# header\r\nstation/src/a.ts: \"中\"\r\n\r\n"), ['station/src/a.ts: "中"']);
});

test("resolveBase handles --base validation and computes merge-base for diverged ranges", () => {
  assert.equal(resolveBase(["--base", "HEAD"]), "HEAD");
  assert.equal(resolveBase([]), null);
  assert.throws(() => resolveBase(["--base"]), /requires a git ref/);
  assert.throws(() => resolveBase(["--base", "--update"]), /requires a git ref/);

  const dir = mkdtempSync(join(tmpdir(), "station-words-base-"));
  try {
    const git = initTempGit(dir);
    writeFileSync(join(dir, "a.txt"), "base\n");
    git("add", "a.txt");
    git("commit", "-m", "base");
    const baseCommit = git("rev-parse", "HEAD");

    git("checkout", "-b", "feature");
    writeFileSync(join(dir, "b.txt"), "feature\n");
    git("add", "b.txt");
    git("commit", "-m", "feature");

    git("checkout", "main");
    writeFileSync(join(dir, "a.txt"), "main-moved\n");
    git("add", "a.txt");
    git("commit", "-m", "main moved");

    git("checkout", "feature");
    assert.equal(resolveBase(["main..HEAD"], dir), baseCommit);
    assert.equal(resolveBase(["main...HEAD"], dir), baseCommit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run enforces duplicate counts, --update shrinking, shrink-only baseline, and invalid base errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "station-words-run-"));
  try {
    const git = initTempGit(dir);
    mkdirSync(join(dir, "station/src"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "station/src/a.ts"), 'export const x = "甲";\nexport const y = "甲";\n');

    // Missing allowlist fails cleanly instead of throwing.
    assert.equal(run([], dir).code, 1);

    // --init writes both duplicate occurrences.
    assert.equal(run(["--init"], dir).code, 0);
    assert.equal(listOf(readFileSync(join(dir, "scripts/station-words.allow"), "utf8")).length, 2);

    git("add", "-A");
    git("commit", "-m", "init");

    // Clean check against HEAD passes.
    assert.equal(run(["--base", "HEAD"], dir).code, 0);

    // Unreadable baseline commit fails loudly.
    assert.equal(run(["--base", "nonexistent-ref-xyz"], dir).code, 1);

    // Adding a third duplicate fails without allowlist, and adding to allowlist fails against HEAD.
    writeFileSync(join(dir, "station/src/a.ts"), 'export const x = "甲";\nexport const y = "甲";\nexport const z = "甲";\n');
    assert.equal(run(["--base", "HEAD"], dir).code, 1);
    const curAllow = readFileSync(join(dir, "scripts/station-words.allow"), "utf8");
    writeFileSync(join(dir, "scripts/station-words.allow"), curAllow + 'station/src/a.ts: "甲"\n');
    const anew = run(["--base", "HEAD"], dir);
    assert.equal(anew.code, 1);
    assert.match(anew.stderr, /is listed anew/);

    // Removing one occurrence requires --update, which shrinks the list and passes.
    writeFileSync(join(dir, "scripts/station-words.allow"), curAllow);
    writeFileSync(join(dir, "station/src/a.ts"), 'export const x = "甲";\n');
    assert.equal(run(["--base", "HEAD"], dir).code, 1);
    assert.equal(run(["--update"], dir).code, 0);
    assert.equal(listOf(readFileSync(join(dir, "scripts/station-words.allow"), "utf8")).length, 1);
    assert.equal(run(["--base", "HEAD"], dir).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
