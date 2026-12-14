import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { MD_READING, type MdStore, forgetMarkdownHere, isProvisionalMarkdown, lineOf, markdown, mdForOrigin, mdKey, parse, plainOf, refreshMarkdown } from "../src/markdown.ts";
import { wordsIn } from "./md-words.ts";

/// The tree of `text` with its runs read out of it, as a client draws it.
// Syntax/source contracts are independent of the derived drawing, checked below and in math.test.ts.
const withoutDrawing = <T,>(value: T): T => JSON.parse(JSON.stringify(value, (key, v: unknown) => key === "drawing" ? undefined : v)) as T;
const read = (text: string) => withoutDrawing(wordsIn(parse(text), text));

test("markdown_reads_blocks_as_html_names_them", () => {
  assert.deepEqual(read("# 标题\n\n一段 **粗** *斜* ~~删~~ `code`\n\n---\n\n> 引用"), [
    ["h", ["标题"], { depth: 1 }],
    ["p", ["一段 ", ["b", ["粗"]], " ", ["i", ["斜"]], " ", ["s", ["删"]], " ", ["code", { content: "code" }]]],
    ["hr"],
    ["quote", [["p", ["引用"]]]],
  ]);
  assert.deepEqual(read("```ts\nconst a = 1;\n```\n\n```\nplain\n```"), [["pre", { code: "const a = 1;", lang: "ts", ink: "h6j2c2fc" }], ["pre", { code: "plain" }]]);
});

test("markdown_reads_emphasis_next_to_cjk_punctuation_and_words", () => {
  // The two bold spans from an agent's reply must not merge when the first ends with a Chinese full stop.
  assert.deepEqual(read("- **原因还没有官方定论。**有实验显示，**额度扣得更快**，但样本有限。"), [
    ["list", [["li", [["b", ["原因还没有官方定论。"]], "有实验显示，", ["b", ["额度扣得更快"]], "，但样本有限。"]]]],
  ]);
  assert.deepEqual(read("前面**“强调。”**后面"), [["p", ["前面", ["b", ["“强调。”"]], "后面"]]]);
  assert.deepEqual(read("前面*「斜体。」*后面"), [["p", ["前面", ["i", ["「斜体。」"]], "后面"]]]);
  assert.deepEqual(read("前面~~「删除。」~~后面"), [["p", ["前面", ["s", ["「删除。」"]], "后面"]]]);
  assert.deepEqual(read("前面**`代码`**后面"), [["p", ["前面", ["b", [["code", { content: "代码" }]]], "后面"]]]);
  assert.deepEqual(read("**この文です。**次の文。"), [["p", [["b", ["この文です。"]], "次の文。"]]]);
  assert.deepEqual(read("**이 용어(term)**를 강조"), [["p", [["b", ["이 용어(term)"]], "를 강조"]]]);
  // The same marks in code stay literal, as does an English-only case under CommonMark's usual rules.
  assert.deepEqual(read("`**原文。**继续`"), [["p", [["code", { content: "**原文。**继续" }]]]]);
  assert.deepEqual(read("**words.**next"), [["p", ["**words.**next"]]]);
});

test("markdown_an_inline_code_or_a_link_naming_a_file_says_its_path_its_line_and_a_chips_words", () => {
  assert.deepEqual(read("见 `src/a.ts:12`，`npm test` 不是，[说明](docs/notes.md#L3)"), [
    ["p", [
      "见 ",
      ["code", { content: "src/a.ts:12", path: "src/a.ts", line: 12 }],
      "，",
      ["code", { content: "npm test" }],
      " 不是，",
      ["a", ["说明"], { href: "docs/notes.md#L3", path: "docs/notes.md", line: 3 }],
    ]],
  ]);
  // a home directory as ~, a long one cut in its middle
  const [[, [code]]] = read("`/Users/lin/projects/shop/apps/web/src/components/list/Row.tsx`") as [[string, [[string, Record<string, unknown>]]]];
  assert.equal(code[1].shown, "~/projects/…/list/Row.tsx");
});

test("markdown_windows_drive_paths_in_code_name_files_without_changing_their_separators", () => {
  for (const path of ["C:/work/report.md", "C:\\work\\report.md", "d:\\工作\\报告.md", "D:\\work/notes.txt", "C:\\work\\README"]) {
    for (const [suffix, line] of [["", null], [":12:4", 12], ["#L7-L9", 7]] as const) {
      const content = path + suffix;
      assert.deepEqual(read("`" + content + "`"), [["p", [["code", { content, path, ...(line === null ? {} : { line }) }]]]], content);
    }
  }
  // A drive-relative path depends on that drive's current directory; schemes, streams and elided paths stay code.
  for (const content of ["C:report.md", "C:\\work\\report.md:stream", "C:\\work\\...", "C:\\work\\…", "https://example.com/a.md", "mailto:user@example.com"]) {
    assert.deepEqual(read("`" + content + "`"), [["p", [["code", { content }]]]], content);
  }
});

test("markdown_fb35_windows_paths_bare_extensions_and_negatives", () => {
  // Long Windows backslash path elides in the middle keeping backslashes; trailing backslash directory kept.
  const longWin = "D:\\work\\projects\\monoid\\apps\\web\\src\\components\\FileChipRow.tsx";
  assert.deepEqual(read("`" + longWin + ":108`"), [
    ["p", [["code", { content: longWin + ":108", path: longWin, line: 108, shown: "D:\\work\\…\\components\\FileChipRow.tsx" }]]],
  ]);
  assert.deepEqual(read("`D:\\work\\proj\\`"), [["p", [["code", { content: "D:\\work\\proj\\", path: "D:\\work\\proj\\" }]]]]);
  assert.deepEqual(read("`E:\\data\\cases.xlsx`"), [["p", [["code", { content: "E:\\data\\cases.xlsx", path: "E:\\data\\cases.xlsx" }]]]]);
  // Windows drive Markdown link gets pathAttrs.
  assert.deepEqual(read("[report.md](D:/work/proj/report.md:12)"), [
    ["p", [["a", ["report.md"], { href: "D:/work/proj/report.md:12", path: "D:/work/proj/report.md", line: 12 }]]],
  ]);
  // Windows backslash relative paths.
  for (const [content, path, line] of [
    [".\\scripts\\deploy.ps1", ".\\scripts\\deploy.ps1", null],
    ["..\\config\\app.json", "..\\config\\app.json", null],
    ["src\\main.dart:24", "src\\main.dart", 24],
    [".\\build.bat", ".\\build.bat", null],
    [".\\out\\", ".\\out\\", null],
    [".\\README", ".\\README", null],
    [".\\.env", ".\\.env", null],
    ["packages\\core\\", "packages\\core\\", null],
  ] as const) {
    assert.deepEqual(read("`" + content + "`"), [["p", [["code", { content, path, ...(line === null ? {} : { line }) }]]]], content);
  }
  // Common bare filenames without directory prefix.
  for (const name of [
    "main.dart", "analysis.ipynb", "deploy.ps1", "build.bat", "hotfix.patch", "changes.diff",
    "firmware.bin", "boot.hex", "cases.xlsx", "ViewController.m", "App.mm", "toolchain.cmake",
    "view.mbt", "pkg.generated.mbti",
  ]) {
    assert.deepEqual(read("`" + name + "`"), [["p", [["code", { content: name, path: name }]]]], name);
  }
  // Negatives: regexes, escapes, drive-relative paths, and common object.property expressions stay plain code.
  for (const content of [
    "foo\\.ts", ".\\d+", ".\\n", "a\\nb", "\\w+\\.js", "C:report.md",
    "System.out", "this.db", "color.r", "iter.zip", ".\\w", ".\\.ts", "1.2\\3",
  ]) {
    assert.deepEqual(read("`" + content + "`"), [["p", [["code", { content }]]]], content);
  }
});

test("markdown_a_tight_list_holds_its_words_a_loose_one_its_paragraphs", () => {
  assert.deepEqual(read("- 一\n- 二"), [["list", [["li", ["一"]], ["li", ["二"]]]]]);
  assert.deepEqual(read("1. 一\n\n2. 二"), [["list", [["li", [["p", ["一"]]]], ["li", [["p", ["二"]]]]], { ordered: true }]]);
  assert.deepEqual(read("3. 三\n4. 四"), [["list", [["li", ["三"]], ["li", ["四"]]], { ordered: true, start: 3 }]]);
  assert.deepEqual(read("- [x] 好了\n- [ ] 没好"), [["list", [["li", ["好了"], { checked: true }], ["li", ["没好"], { checked: false }]]]]);
  assert.deepEqual(read("- 外\n  - 内"), [["list", [["li", ["外", ["list", [["li", ["内"]]]]]]]]]);
});

test("markdown_strikes_through_with_two_tildes_and_not_one_or_three", () => {
  assert.deepEqual(read("~一~ 和 ~~二~~ 和 ~~~三~~~"), [["p", ["~一~ 和 ", ["s", ["二"]], " 和 ~~~三~~~"]]]);
  // ranges written with one tilde stay as written
  assert.deepEqual(read("有 12~20 个，每天 $100~$300"), [["p", ["有 12~20 个，每天 $100~$300"]]]);
  // a run closes one of as many
  assert.deepEqual(read("~~不~ 配"), [["p", ["~~不~ 配"]]]);
  assert.deepEqual(read("3~5 天"), [["p", ["3~5 天"]]]);
});

test("markdown_a_task_is_a_list_item_whose_words_begin_with_its_box", () => {
  assert.deepEqual(read("- [x] 好了\n- [ ]\n  下一行\n- [ ]\n- [x]没空格"), [
    ["list", [["li", ["好了"], { checked: true }], ["li", ["下一行"], { checked: false }], ["li", ["[ ]"]], ["li", ["[x]没空格"]]]],
  ]);
});

test("markdown_a_table_its_header_cells_then_its_rows", () => {
  assert.deepEqual(read("| 项 | 数 |\n|:--|--:|\n| 打开 | 1ms |"), [
    ["table", [["tr", [["th", ["项"]], ["th", ["数"]]]], ["tr", [["td", ["打开"]], ["td", ["1ms"]]]]], {
      align: ["left", "right"], md: "| 项 | 数 |\n| :-- | --: |\n| 打开 | 1ms |", csv: "项,数\n打开,1ms",
    }],
  ]);
});

test("markdown_a_table_says_itself_as_markdown_and_as_csv_to_copy", () => {
  // In a quote, its cells as written (a bar in one escaped, in code too, as GitHub reads it); its words as CSV, an image
  // by its words or else its address.
  const text = "> | 名 | 说明 | 数 |\n> |:-:|---|--:|\n> | **粗** | a, \"b\" | \\| 竖线 |\n> | [链接](https://x.dev) | ![图](a.png) ![](b.png) | `x\\|y` |\n> | 少一格 |";
  const [[, [table]]] = read(text) as [[string, [[string, unknown[], { md: string; csv: string }]]]];
  assert.equal(table[2].md, [
    "| 名 | 说明 | 数 |",
    "| :-: | --- | --: |",
    "| **粗** | a, \"b\" | \\| 竖线 |",
    "| [链接](https://x.dev) | ![图](a.png) ![](b.png) | `x\\|y` |",
    "| 少一格 |  |  |",
  ].join("\n"));
  assert.equal(table[2].csv, ["名,说明,数", "粗,\"a, \"\"b\"\"\",| 竖线", "链接,图 b.png,x|y", "少一格,,"].join("\n"));
});

test("markdown_links_as_written_and_bare_addresses_where_a_reader_sees_them_end", () => {
  assert.deepEqual(read("[PR](https://x.dev/1 \"它\") 和 <https://y.dev>"), [
    ["p", [["a", ["PR"], { href: "https://x.dev/1", title: "它" }], " 和 ", ["a", ["https://y.dev"], { href: "https://y.dev", bare: true }]]],
  ]);
  // GFM's own finding would take `）已改到` with it.
  assert.deepEqual(read("（https://github.com/a/b/pull/2854）已改到"), [
    ["p", ["（", ["a", ["https://github.com/a/b/pull/2854"], { href: "https://github.com/a/b/pull/2854", bare: true, to: { peek: "pull" } }], "）已改到"]],
  ]);
  assert.deepEqual(read("www.x.dev 和 a@b.dev"), [["p", ["www.x.dev 和 a@b.dev"]]]);
  // What a link is to, the same written bare as in brackets.
  const screen = "https://still.fail/w/ws1/s/st1/screen/browser%3AT0";
  const to = { card: "screen", station: "ws1/st1", screen: "browser:T0" };
  assert.deepEqual(read(`${screen}\n\n[标签页](${screen})`), [
    ["p", [["a", [screen], { href: screen, bare: true, to }]]],
    ["p", [["a", ["标签页"], { href: screen, to }]]],
  ]);
  // Within a link's words an address is words.
  assert.deepEqual(read("[https://a.dev](https://b.dev)"), [["p", [["a", ["https://a.dev"], { href: "https://b.dev" }]]]]);
  assert.deepEqual(read("看 [这里][1]，图 ![图][2]，[没有][3]\n\n[1]: https://a.dev\n[2]: shot.png \"截图\""), [
    ["p", ["看 ", ["a", ["这里"], { href: "https://a.dev" }], "，图 ", ["img", { src: "shot.png", alt: "图", title: "截图" }], "，[没有][3]"]],
  ]);
});

test("markdown_leaves_raw_html_out_and_breaks_lines_where_written", () => {
  assert.deepEqual(read("a <b>x</b> c\n\n<div>块</div>"), [["p", ["a ", "x", " c"]]]);
  assert.deepEqual(read("一行  \n二行"), [["p", ["一行", ["br"], "二行"]]]);
});

test("markdown_is_read_once_while_it_is_kept", () => {
  const text = `只读一次 ${Math.random()}`;
  assert.equal(markdown(text), markdown(text));
  assert.deepEqual(markdown(text), parse(text));
});

test("markdown_is_read_once_on_the_device_where_its_tree_is_kept", () => {
  const kept = new Map<string, string>();
  const puts: string[] = [];
  const store: MdStore = { has: (k) => kept.has(k), get: (k) => kept.get(k) ?? null, put: (k, json) => (puts.push(k), kept.set(k, json)) };
  // Read the first time: kept.
  const text = `第一次 **读** ${Math.random()}`;
  assert.deepEqual(markdown(text, store), parse(text));
  assert.deepEqual(puts, [mdKey(text)]);
  assert.equal(kept.get(mdKey(text)), JSON.stringify(parse(text)));
  // One kept on the device (read by a core before) is what it shows, not read again; nothing kept again.
  const other = `读过了 ${Math.random()}`;
  kept.set(mdKey(other), JSON.stringify([["p", ["已读的树"]]]));
  assert.deepEqual(markdown(other, store), [["p", ["已读的树"]]]);
  assert.equal(puts.length, 1);
  // One that is no tree: read afresh, kept again.
  const broken = `坏的 ${Math.random()}`;
  kept.set(mdKey(broken), "{");
  assert.deepEqual(markdown(broken, store), parse(broken));
  assert.equal(kept.get(mdKey(broken)), JSON.stringify(parse(broken)));
  // A reply kept by the previous reader is read again, so corrections apply to messages already on the device.
  const old = `**旧消息。**后面 ${Math.random()}`;
  const oldKey = mdKey(old).replace(/^\d+\./, `${MD_READING - 1}.`);
  kept.set(oldKey, JSON.stringify([["p", ["old reading"]]]));
  assert.deepEqual(markdown(old, store), parse(old));
  assert.equal(kept.get(mdKey(old)), JSON.stringify(parse(old)));
  // The key: the reading, the length, then the text's hashes.
  assert.ok(mdKey("ab").startsWith(`${MD_READING}.2.`));
  assert.notEqual(mdKey("ab"), mdKey("ba"));
});

test("a boxed formula kept by reading 9 is refreshed with its hollow frame", () => {
  const text = "$$\n\\boxed{\\Pr(U\\perp V)=0}\n$$";
  const old = structuredClone(parse(text));
  const drawing = (old[0] as [string, { drawing: { width: number; height: number; rects: number[][] } }])[1].drawing;
  drawing.rects = [[33.5, 33.5, drawing.width - 67, drawing.height - 67]];
  const oldKey = mdKey(text).replace(/^\d+\./, "9.");
  const kept = new Map([[oldKey, JSON.stringify(old)]]);
  const requested: string[] = [];
  const store: MdStore = {
    has: (key) => kept.has(key), get: (key) => kept.get(key) ?? null,
    put: (key, json, replaces) => { kept.set(key, json); if (replaces) kept.delete(replaces); },
    refresh: (value) => requested.push(value),
  };
  assert.deepEqual(markdown(text, store), old, "the older tree can be shown while it is refreshed");
  assert.deepEqual(requested, [text]);
  refreshMarkdown(text, store, oldKey);
  const current = (markdown(text, store)[0] as [string, { drawing: { rects: number[][] } }])[1].drawing;
  assert.equal(current.rects.length, 4, "the cached black rectangle is replaced by four frame edges");
  assert(kept.has(mdKey(text)) && !kept.has(oldKey));
});

test("markdown_kept_on_the_device_is_read_as_this_reading_reads_it_or_its_reading_says_otherwise", () => {
  // What these are read as, as a digest: changed, the trees kept on devices by cores before are not this reading's
  // (MD_READING one more in markdown.ts, so they are read afresh), and this with it.
  const texts = [
    "# 标题\n\n一段 **粗** *斜* ~~删~~ `code`，[链接](https://x.dev \"它\") 和 https://y.dev/a?b=1。\n\n---\n\n> 引用\n> - 列表",
    "- 一\n- 二\n  - 内\n\n1. 一\n\n2. 二\n\n- [x] 好了\n- [ ] 没好",
    "| 项 | 数 |\n|:--|--:|\n| 打开 | 1ms |\n| 读 | \\| 竖线 |",
    "```ts\nconst a: number = 1; // 注释\nexport function f() { return `x${a}`; }\n```\n\n```sh\necho \"$HOME\" && ls -la\n```\n\n```\nplain\n```",
    "行内 $x^2 + y_1$ 和 \\(\\frac{a}{b}\\)，\n\n$$\n\\sum_{i=0}^{n} i = \\frac{n(n+1)}{2}\n$$\n\n\\[ e^{i\\pi} + 1 = 0 \\]\n\n$$\\boxed{\\Pr(U\\perp V)=0}$$\n\n价格 $5 和 $10",
    "<b>不要</b> 原样\n第二行  \n硬换行 &amp; &lt; &#x4e2d;\n\n![图](a.png \"标题\") [引用][r]\n\n[r]: https://r.dev",
    "前面**“强调。”**后面，*斜体。*继续，~~删除。~~继续。",
    "[对话](https://still.fail/o/ws1/st1/c-1) https://still.fail/w/ws1/s/st1/screen/desktop [https://github.com/a/b/pull/1](https://github.com/a/b/pull/1)",
    "See `C:\\work\\report.md:12` and `D:/work/notes.txt#L3`.",
    "| 类型 | 文件 |\n|---|---|\n| `\"whole\" | \"tasks\"` ``a || b`` `\\|x\\|` | `libs/a/b.ts:3` `b.ts` |",
    "- 目标：\\[J=\\sum_t r_t + \\alpha\\,\\mathcal{H}\\]，数组 a\\[0\\] 和引用 \\[1\\]",
    "```math\nx^2 + y^2 = z^2\n```",
  ];
  const digest = createHash("sha256").update(JSON.stringify(texts.map((t) => parse(t)))).digest("hex").slice(0, 16);
  assert.equal(`${MD_READING}:${digest}`, "17:d33529a68dbc58d9", "what Markdown is read as changed: MD_READING one more (markdown.ts) and this digest with it");
});

test("a_link_or_picture_alone_on_its_line_is_a_paragraph_of_its_own_with_no_blank_line_round_it", () => {
  // a file's link written on a line of its own, its words on the next: placed, not a link within a sentence
  assert.deepEqual(read("**看图**\n[cmp.mp4](https://x.dev/cmp.mp4)\n图离放大后的位置有多远就走多久。"), [
    ["p", [["b", ["看图"]]]],
    ["p", [["a", ["cmp.mp4"], { href: "https://x.dev/cmp.mp4" }]]],
    ["p", ["图离放大后的位置有多远就走多久。"]],
  ]);
  assert.deepEqual(read("前一行\n![](shot.png)"), [["p", ["前一行"]], ["p", [["img", { src: "shot.png" }]]]]);
  // within a line, or lines of words alone: as Markdown has them
  assert.deepEqual(read("看 [这里](https://x.dev) 吧\n第二行"), [["p", ["看 ", ["a", ["这里"], { href: "https://x.dev" }], " 吧\n第二行"]]]);
  assert.deepEqual(read("一\n二"), [["p", ["一\n二"]]]);
});

test("math_is_code_with_a_rendering_hint_and_keeps_its_source_runs", () => {
  const text = "预测 \\(p_7 = p_1 + r\\)。\n\n$$\n\\frac{y_7-y_1}{y_1}\n$$";
  assert.deepEqual(read(text), [
    ["p", ["预测 ", ["code", { content: "p_7 = p_1 + r", math: true }], "。"]],
    ["pre", { code: "\\frac{y_7-y_1}{y_1}", math: true }],
  ]);
  assert.equal(plainOf(parse(text), text), "预测 p_7 = p_1 + r。\n\n\\frac{y_7-y_1}{y_1}");
  assert.deepEqual(withoutDrawing(parse("中 \\(x\\)")), [["p", [[0, 2], ["code", { content: [4, 5], math: true }]]]]);
  // A dollar inside TeX must not be mistaken for the opening delimiter.
  assert.deepEqual(read("值 \\(\\$\\)"), [["p", ["值 ", ["code", { content: "\\$", math: true }]]]]);
  assert.deepEqual(read("$$\n\\sum_{i=1}^n x_i\n$$"), [["pre", { code: "\\sum_{i=1}^n x_i", math: true }]]);
});

test("math_leaves_escaped_dollars_code_and_unmatched_inline_delimiters_alone", () => {
  assert.deepEqual(read("费用 \\$5 和 \\$10；未完 $x"), [["p", ["费用 $5 和 $10；未完 $x"]]]);
  assert.deepEqual(read("`$x$`\n\n```tex\n$$x$$\n```"), [
    ["p", [["code", { content: "$x$" }]]],
    ["pre", { code: "$$x$$", lang: "tex" }],
  ]);
  assert.deepEqual(read("| 预测 |\n|---|\n| \\(x^2\\) |"), [
    ["table", [["tr", [["th", ["预测"]]]], ["tr", [["td", [["code", { content: "x^2", math: true }]]]]]], { align: [null], md: "| 预测 |\n| --- |\n| \\(x^2\\) |", csv: "预测\nx^2" }],
  ]);
});

test("dollar_math_in_a_line_is_a_formula_where_neither_dollar_can_be_money", () => {
  const m = (content: string) => ["code", { content, math: true }];
  // as an agent wrote it: formulas mid-line among CJK words, one before a hyphen
  const text = String.raw`离线预处理将 $B$-bit 整数 $q$ 无损切分为高 $B_{\text{hi}}$ 位常驻基座 + 低 $k = B - B_{\text{hi}}$ 位冷残差：`;
  assert.deepEqual(read(text), [["p", ["离线预处理将 ", m("B"), "-bit 整数 ", m("q"), " 无损切分为高 ", m(String.raw`B_{\text{hi}}`), " 位常驻基座 + 低 ", m(String.raw`k = B - B_{\text{hi}}`), " 位冷残差："]]]);
  // each formula's words a run of the text, found after the one before it on the line
  assert.deepEqual(withoutDrawing(parse("$B$-bit 整数 $q$ 无损")), [["p", [["code", { content: [1, 2], math: true }], [3, 11], ["code", { content: [12, 13], math: true }], [14, 17]]]]);
  assert.deepEqual(withoutDrawing(parse("中 $x$ 与 $y$")), [["p", [[0, 2], ["code", { content: [3, 4], math: true }], [5, 8], ["code", { content: [9, 10], math: true }]]]]);
  const mu = String.raw`\mu_{\text{lo}} = \frac{2^k - 1}{2}`;
  assert.deepEqual(read(`$${mu}$`), [["p", [m(mu)]]]);
  assert.deepEqual(read("$x^2$"), [["p", [m("x^2")]]]);
  assert.deepEqual(read(String.raw`$\$5 + x$`), [["p", [m(String.raw`\$5 + x`)]]]);
  assert.deepEqual(read("将$B$位切分"), [["p", ["将", m("B"), "位切分"]]]);
  assert.deepEqual(read("**$O(n)$**"), [["p", [["b", [m("O(n)")]]]]]);
  assert.deepEqual(read("行 $a +\n  b$ 末"), [["p", ["行 ", m("a +\nb"), " 末"]]]);
  assert.deepEqual(read("| 式 | 值 |\n|---|---|\n| $|x| \\le 1$ | 2 |"), [
    ["table", [["tr", [["th", ["式"]], ["th", ["值"]]]], ["tr", [["td", [m("|x| \\le 1")]], ["td", ["2"]]]]], { align: [null, null], md: "| 式 | 值 |\n| --- | --- |\n| $\\|x\\| \\le 1$ | 2 |", csv: "式,值\n|x| \\le 1,2" }],
  ]);
  // money, variables, code and what is no formula stay words as written
  for (const words of ["$5 and $10", "$5/月，$10/月", "$100–$200", "$HOME and $PATH", "$HOME/$PATH", "$FOO:$BAR", "$5/$10", "foo$bar$baz", "inline $$x^2$$", "$ a $", "$a$2"]) {
    assert.deepEqual(read(words), [["p", [words]]], words);
  }
  assert.deepEqual(read("costs $5, run `echo x$`"), [["p", ["costs $5, run ", ["code", { content: "echo x$" }]]]]);
  assert.deepEqual(read(String.raw`\$x\$`), [["p", ["$x$"]]]);
  assert.deepEqual(read("| a | b |\n|---|---|\n| $5 | $10 |"), [
    ["table", [["tr", [["th", ["a"]], ["th", ["b"]]]], ["tr", [["td", ["$5"]], ["td", ["$10"]]]]], { align: [null, null], md: "| a | b |\n| --- | --- |\n| $5 | $10 |", csv: "a,b\n$5,$10" }],
  ]);
});

test("a_table_splits_its_cells_at_bars_outside_formulas", () => {
  // as an agent wrote it: an absolute value in a formula, in the head and in a row
  const text = String.raw`| \(|a|\) | 弹性 |
|---|---|
| 全部 | 4.3 |
| \(|\Delta| \le 0.5\) | 4.1 |`;
  const cell = (content: string) => ["code", { content, math: true }];
  assert.deepEqual(read(text), [
    ["table", [["tr", [["th", [cell("|a|")]], ["th", ["弹性"]]]], ["tr", [["td", ["全部"]], ["td", ["4.3"]]]], ["tr", [["td", [cell(String.raw`|\Delta| \le 0.5`)]], ["td", ["4.1"]]]]], {
      align: [null, null],
      md: String.raw`| \(\|a\|\) | 弹性 |
| --- | --- |
| 全部 | 4.3 |
| \(\|\Delta\| \le 0.5\) | 4.1 |`,
      csv: "|a|,弹性\n全部,4.3\n" + String.raw`|\Delta| \le 0.5,4.1`,
    }],
  ]);
  // a bar outside one, or in one left open, still splits
  assert.deepEqual(read("| a | b |\n|---|---|\n| \\(x | y |"), [
    ["table", [["tr", [["th", ["a"]], ["th", ["b"]]]], ["tr", [["td", ["(x"]], ["td", ["y"]]]]], { align: [null, null], md: "| a | b |\n| --- | --- |\n| \\(x | y |", csv: "a,b\n(x,y" }],
  ]);
});

test("a_table_splits_its_cells_at_bars_outside_code", () => {
  // as agents write them: a union type, a logical or, a command's pipe, a tool's actions
  const text = '| 类型 | 条件 | 命令 | 动作 |\n|---|---|---|---|\n| `"whole" | "tasks"` | ``a || b`` | `curl -s x | sh` | `list|add|remove` |';
  const [[, rows, attrs]] = read(text) as [[string, [string, [string, unknown[]][]][], { md: string; csv: string }]];
  assert.deepEqual(rows[1], ["tr", [
    ["td", [["code", { content: '"whole" | "tasks"' }]]],
    ["td", [["code", { content: "a || b" }]]],
    ["td", [["code", { content: "curl -s x | sh" }]]],
    ["td", [["code", { content: "list|add|remove" }]]],
  ]]);
  // to copy: as Markdown each bar escaped, as GitHub reads it back; as CSV the code's words as they are
  assert.equal(attrs.md.split("\n")[2], '| `"whole" \\| "tasks"` | ``a \\|\\| b`` | `curl -s x \\| sh` | `list\\|add\\|remove` |');
  assert.equal(attrs.csv.split("\n")[1], '"""whole"" | ""tasks""",a || b,curl -s x | sh,list|add|remove');
});

test("a_table_reads_an_escaped_bar_in_code_as_a_bar_and_finds_each_cells_words_in_its_own_cell", () => {
  // `\|` in code is GFM's escape: a bar, no backslash left
  const text = "| 键 | 组件 |\n|---|---|\n| `\\|win, cx\\|` | `App` |";
  assert.deepEqual((read(text) as [[string, [string, unknown[]][]]])[0][1][1], ["tr", [["td", [["code", { content: "|win, cx|" }]]], ["td", [["code", { content: "App" }]]]]]);
  const cellOf = (tree: unknown, r: number, k: number) => (tree as [[string, [string, [string, [[string, Record<string, unknown>]]][]][]]])[0][1][r][1][k][1][0][1];
  const second = text.lastIndexOf("App");
  assert.deepEqual(cellOf(parse(text), 1, 1).content, [second, second + 3]);
  // a path's file name in the cell after it is that cell's, not the path's end
  const paths = "| 文件 | 名 |\n|---|---|\n| `client/core-ts/src/mdRead.ts:195` | `mdRead.ts` |";
  const name = paths.lastIndexOf("mdRead.ts");
  const code = cellOf(parse(paths), 1, 1);
  assert.deepEqual(code.content, [name, name + "mdRead.ts".length]);
  assert.deepEqual(code.path, [name, name + "mdRead.ts".length]);
  const path = cellOf(parse(paths), 1, 0);
  assert.deepEqual([path.path, path.line], [[paths.indexOf("client/"), paths.indexOf(":195")], 195]);
  // two codes in one cell, the first's words not the text's: the second found after it
  const two = "| a |\n|---|\n| `\\|x\\|` and `y` |";
  const cell = (parse(two) as [[string, [string, [string, unknown[]][]][]]])[0][1][1][1][0][1];
  assert.deepEqual(cell[2], ["code", { content: [two.lastIndexOf("y"), two.lastIndexOf("y") + 1] }]);
});

test("a_table_splits_at_a_bar_after_code_left_open_and_keeps_formulas_and_code_in_one_row", () => {
  assert.deepEqual(read("| a | b |\n|---|---|\n| `a | b |"), [
    ["table", [["tr", [["th", ["a"]], ["th", ["b"]]]], ["tr", [["td", ["`a"]], ["td", ["b"]]]]], { align: [null, null], md: "| a | b |\n| --- | --- |\n| `a | b |", csv: "a,b\n`a,b" }],
  ]);
  const [[, rows]] = read("| 式 | 码 |\n|---|---|\n| \\( |x| \\le 1 \\) | `a | b` |") as [[string, [string, unknown[]][]]];
  assert.deepEqual(rows[1], ["tr", [["td", [["code", { content: " |x| \\le 1 ", math: true }]]], ["td", [["code", { content: "a | b" }]]]]]);
  // in a quote, its lines' marks before the row
  const [[, [[, quoted]]]] = read("> | a | b |\n> |---|---|\n> | `x | y` | z |") as [[string, [[string, [string, unknown[]][]]]]];
  assert.deepEqual(quoted[1], ["tr", [["td", [["code", { content: "x | y" }]]], ["td", ["z"]]]]);
});

test("markdown_words_without_marks", () => {
  const text = "# 题\n\n**一** `二`\n\n```\n三\n```";
  assert.equal(plainOf(parse(text), text), "题\n\n一 二\n\n三");
});

test("markdown_line_is_its_first_words_without_marks", () => {
  const line = (text: string) => lineOf(parse(text), text);
  assert.equal(line("**Planning the fix**\n\nI will read [the list](https://a.b/c) first."), "Planning the fix");
  assert.equal(line("## 总结\n\n改好了"), "总结");
  assert.equal(line("- **一** 改了 `list.mbt`\n- 二"), "一 改了 list.mbt");
  assert.equal(line("1. 第一\n\n   第二段\n2. 二"), "第一");
  assert.equal(line("> 引用的 *话*\n\n后面"), "引用的 话");
  assert.equal(line("```\n\nerror: no display\nmore\n```"), "error: no display");
  assert.equal(line("| 名 | 值 |\n|---|---|\n| a | 1 |"), "名 | 值");
  assert.equal(line("---\n\n第二块"), "第二块");
  assert.equal(line(""), "");
});

test("markdown_words_are_runs_of_the_text_so_they_go_once", () => {
  assert.deepEqual(parse("一段 **粗** `c`\n\n```ts\nx = 1\n```"), [
    ["p", [[0, 3], ["b", [[5, 6]]], [8, 9], ["code", { content: [10, 11] }]]],
    ["pre", { code: [20, 25], lang: "ts", ink: "j2c2f" }],
  ]);
  // what reading changed: its own words
  assert.deepEqual(parse("a\\*b &amp; c"), [["p", ["a*b & c"]]]);
  assert.deepEqual(parse("    indented\n    code"), [["pre", { code: "indented\ncode" }]]);
  // a fence's language that its code starts with is not taken for its code
  assert.deepEqual(parse("```x\nx\n```"), [["pre", { code: [5, 6], lang: "x" }]]);
  // an agent's words: the tree carries none of them, only where they are (a file's path too: a run), so it is less
  // than they are with it, and about as big as they are (each path it marks a few bytes more: where it is)
  const words = Array.from({ length: 12 }, (_, i) => `第 ${i} 段：station 上的任务已经跑完，测试全部通过，结果在 \`out/report-${i}.md\`，见 https://still.fail/c/${i}。`).join("\n\n");
  const json = JSON.stringify(parse(words));
  const tree = Buffer.byteLength(json);
  const read = Buffer.byteLength(JSON.stringify(wordsIn(parse(words), words)));
  assert.ok(!json.includes("report-") && !json.includes("任务"), json);
  assert.ok(tree < read && tree < Buffer.byteLength(words) * 1.2, `${tree} bytes beside ${Buffer.byteLength(words)} of words; ${read} with them`);
});


test("core markdown includes the formula layout while copying keeps the TeX source", () => {
  const text = "中 \\(x^2\\)\n\n$$\n\\frac{1}{2}\n$$";
  const trees = markdown(text);
  const seen: Record<string, unknown>[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      const attrs = value as Record<string, unknown>;
      if (attrs.math === true) seen.push(attrs);
    }
  };
  walk(trees);
  assert.equal(seen.length, 2);
  for (const attrs of seen) {
    const d = attrs.drawing as { font: string; draw: unknown[]; width: number };
    assert.equal(d.font, "tex-4.1.3");
    assert(d.draw.length > 0 && d.width > 0);
    assert(!("paths" in d));
  }
  assert.equal(plainOf(trees, text), "中 x^2\n\n\\frac{1}{2}");
});

test("formula delimiters leave dollar amounts and shell variables as prose", () => {
  for (const text of ["$5 and $10", "$5/月，$10/月", "$100–$200", "$HOME and $PATH", "inline $$x^2$$"])
    assert.deepEqual(read(text), [["p", [text]]]);
});

test("bracket display math uses the same block as dollar fences, including containers", () => {
  const code = "\\frac{1}{2}";
  const want = [["pre", { code, math: true }]];
  for (const text of [`\\[${code}\\]`, `\\[\n${code}\n\\]`, `\\[\r\n${code}\r\n\\]`, `$$\n${code}\n$$`])
    assert.deepEqual(read(text), want);
  assert.deepEqual(read(`> \\[\n> ${code}\n> \\]`), [["quote", want]]);
  assert.deepEqual(read(`- \\[\n  ${code}\n  \\]`), [["list", [["li", want]]]]);
  assert.deepEqual(read(`before\n\\[${code}\\]\nafter`), [["p", ["before"]], ...want, ["p", ["after"]]]);
  assert.deepEqual(withoutDrawing(parse("\\[x\\]")), [["pre", { code: [2, 3], math: true }]]);
});

test("dollar display math may start and end on its delimiters' lines, as agents write it", () => {
  // an agent's formula on one line: TeX's own escapes (`\\,`) stay the formula's, not Markdown's
  const one = String.raw`$$\ln\frac{a}{b} = k\,a_{sp/fp}\cdot s,\quad k\approx 0.75,\ s\approx 0.27$$`;
  assert.deepEqual(read(`**建议的形式**\n${one}\n- 后面`), [
    ["p", [["b", ["建议的形式"]]]],
    ["pre", { code: one.slice(2, -2), math: true }],
    ["list", [["li", ["后面"]]]],
  ]);
  assert.deepEqual(read("$$\\frac{1}{2}\n+ x$$"), [["pre", { code: "\\frac{1}{2}\n+ x", math: true }]]);
  assert.deepEqual(read("$$x\n$$"), [["pre", { code: "x", math: true }]]);
  assert.deepEqual(withoutDrawing(parse("$$x$$")), [["pre", { code: [2, 3], math: true }]]);
  // an escaped dollar closes nothing; open, or words after its close, it is words
  assert.deepEqual(read(String.raw`$$\$5$$`), [["pre", { code: String.raw`\$5`, math: true }]]);
  assert.deepEqual(read("$$x\ny"), [["p", ["$$x\ny"]]]);
  assert.deepEqual(read("$$x$$ 和 y"), [["p", ["$$x$$ 和 y"]]]);
  assert.deepEqual(read("价格\n$$5 和 $10"), [["p", ["价格\n$$5 和 $10"]]]);
});

test("bracket math respects code, escaped delimiters, TeX escapes and missing closers", () => {
  assert.deepEqual(read("`\\(x\\)` and `\\[x\\]`"), [["p", [["code", { content: "\\(x\\)" }], " and ", ["code", { content: "\\[x\\]" }]]]]);
  assert.deepEqual(read("```\n\\[x\\]\n```"), [["pre", { code: "\\[x\\]" }]]);
  assert.deepEqual(read(String.raw`\\(x\\)`), [["p", [String.raw`\(x\)`]]]);
  assert.deepEqual(read(String.raw`\(x\\) + y\)`), [["p", [["code", { content: String.raw`x\\) + y`, math: true }]]]]);
  assert.deepEqual(read(String.raw`未完成 \(x`), [["p", ["未完成 (x"]]]);
  assert.deepEqual(read("\\[\nx"), [["p", ["[\nx"]]]);
  assert.deepEqual(read(String.raw`\(x\]`), [["p", ["(x]"]]]);
  assert.deepEqual(read("\\(x\\) 与 \\(y\\)"), [["p", [["code", { content: "x", math: true }], " 与 ", ["code", { content: "y", math: true }]]]]);
});

test("bracket math written mid-line is a formula where it holds TeX, else escaped brackets", () => {
  // an agent's display formula after words on its line: TeX's own escapes (`\\,`, `\\Big[`) stay the formula's
  const tex = String.raw`J(\pi)=\mathbb{E}\Big[\sum_t r_t + \alpha\,\mathcal{H}(\pi(\cdot|s_t))\Big]`;
  assert.deepEqual(read(`- 目标：\\[${tex}\\]`), [["list", [["li", ["目标：", ["code", { content: tex, math: true }]]]]]]);
  assert.deepEqual(read(String.raw`其中 \[x^2\] 与 \(y\)`), [["p", ["其中 ", ["code", { content: "x^2", math: true }], " 与 ", ["code", { content: "y", math: true }]]]]);
  assert.deepEqual(withoutDrawing(parse(String.raw`a \[x_1\]`)), [["p", [[0, 2], ["code", { content: [4, 7], math: true }]]]]);
  assert.ok((parse(String.raw`a \[x_1\]`)[0] as any)[1][1][1].drawing, "drawn");
  // Markdown's escaped brackets, and an open one, stay words
  for (const [text, words] of [[String.raw`数组 a\[0\] 和 \[1\]`, "数组 a[0] 和 [1]"], [String.raw`见 \[x^2`, "见 [x^2"]])
    assert.deepEqual(read(text), [["p", [words]]]);
});

test("unclosed display math cannot consume text outside its quote or list", () => {
  assert.deepEqual(read("> \\[\n> x\n\n# 正文标题\n\\]"), [
    ["quote", [["p", ["[\nx"]]]], ["h", ["正文标题"], { depth: 1 }], ["p", ["]"]],
  ]);
  assert.deepEqual(read("- \\[\n  x\n\n正文\n\\]"), [
    ["list", [["li", ["[\nx"]]]], ["p", ["正文\n]"]],
  ]);
  // Without a blank line, ordinary Markdown may continue the paragraph lazily,
  // but a closing delimiter outside the container must not complete a formula.
  assert.deepEqual(read("> \\[\n> x\n\\]"), [["quote", [["p", ["[\nx\n]"]]]]]);
  assert.deepEqual(read("- \\[\n  x\n\\]"), [["list", [["li", ["[\nx\n]"]]]]]);
});

test("fenced math code blocks render as math when valid TeX and fall back to code otherwise", () => {
  assert.deepEqual(read("```math\nx^2\n```"), [["pre", { code: "x^2", math: true }]]);
  assert.deepEqual(read("```MATH\nx^2\n```"), [["pre", { code: "x^2", math: true }]]);
  assert.deepEqual(read("~~~math\nx^2\n~~~"), [["pre", { code: "x^2", math: true }]]);
  assert.deepEqual(read("```math title\nx^2\n```"), [["pre", { code: "x^2", math: true }]]);
  assert.deepEqual(read("> ```math\n> x^2\n> ```"), [["quote", [["pre", { code: "x^2", math: true }]]]]);
  assert.ok((parse("```math\nx^2\n```")[0] as any)[1].drawing, "fenced math carries drawing");
  assert.deepEqual(read("```math\n\n```"), [["pre", { code: "", lang: "math" }]]);
  assert.deepEqual(read("```math\n   \n```"), [["pre", { code: "   ", lang: "math" }]]);
  assert.deepEqual(read("```math\n\u3000\n```"), [["pre", { code: "\u3000", lang: "math" }]]);
  assert.deepEqual(read("```math\n\\documentclass{article}\n```"), [["pre", { code: "\\documentclass{article}", lang: "math", ink: "a14ca7c" }]]);
});

test("mdForOrigin preserves provisional status for upgrade reuse", () => {
  forgetMarkdownHere();
  const prev = JSON.stringify([["p", [["a", [[1, 2]], { href: "https://cloud.example.com/o/w/s/k" }]]]]);
  const text = "[x](https://cloud.example.com/o/w/s/k)";
  const prevKey = mdKey(text).replace(/^\d+\./, `${MD_READING - 1}.`);
  const store: MdStore = {
    get: (k) => (k === prevKey ? prev : null),
    has: (k) => k === prevKey,
    put: () => {},
    refresh: () => {},
  };
  const raw = markdown(text, store);
  assert.equal(isProvisionalMarkdown(raw), true);
  const projected = mdForOrigin(raw, "https://cloud.example.com");
  assert.notEqual(projected, raw);
  assert.equal(isProvisionalMarkdown(projected), true);
});
