import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: the site's build is plain JavaScript (website/build.mjs), untyped
import { SITES, latestRelease, legal, rebrand, withInstallLang, withRelease } from "../website/build.mjs";

// The template is monoid.build's page; each other site is it with its name, its web app and its cloud's downloads.
const page = [
  `<title>monoid · All your devices, as one</title><a href="https://app.monoid.build">Open monoid</a>`,
  `<a href="https://app.monoid.build/releases/latest/mac">Mac</a><a href="https://app.monoid.build/releases/latest/android">Android</a>`,
  `<code>curl -fsSL https://app.monoid.build/<wbr>install.sh</code><button data-copy="curl -fsSL https://app.monoid.build/install.sh">`,
  `<link rel="canonical" href="https://monoid.build/zh/"><meta property="og:image" content="https://monoid.build/assets/og/en.png"><img src="/assets/android-qr.svg"><span>@monoid</span>`,
  `<script>K="monoid.site.locale"</script><a href="mailto:lin@acme.dev">lin@acme.dev</a>`,
].join("");

test("monoid.build's page is the template as it is", () => {
  assert.equal(rebrand(page, "monoid.build"), page);
});

test("still.fail's page is named still.fail and opens and downloads still.fail's", () => {
  assert.equal(rebrand(page, "still.fail"), [
    `<title>still.fail · All your devices, as one</title><a href="https://app.still.fail">Open still.fail</a>`,
    `<a href="https://app.still.fail/releases/latest/mac">Mac</a><a href="https://app.still.fail/releases/latest/android">Android</a>`,
    `<code>curl -fsSL https://app.still.fail/<wbr>install.sh</code><button data-copy="curl -fsSL https://app.still.fail/install.sh">`,
    `<link rel="canonical" href="https://still.fail/zh/"><meta property="og:image" content="https://still.fail/assets/og/still.fail/en.png"><img src="/assets/android-qr-still.fail.svg"><span>@still.fail</span>`,
    `<script>K="monoid.site.locale"</script><a href="mailto:lin@acme.dev">lin@acme.dev</a>`,
  ].join(""));
});

test("a test channel's page opens its own web app and downloads the beta apps from its cloud", () => {
  const zone = rebrand(page, "monoid.zone");
  assert.match(zone, /<title>monoid · /, "monoid.zone is named monoid, as monoid.build");
  assert.match(zone, /href="https:\/\/app\.monoid\.zone">Open monoid</);
  assert.match(zone, /https:\/\/app\.monoid\.build\/releases\/latest\/mac-beta"/);
  assert.match(zone, /https:\/\/app\.monoid\.build\/releases\/latest\/android-beta"/);
  assert.match(zone, /curl -fsSL https:\/\/app\.monoid\.build\/install\.sh/);
  assert.match(zone, /href="https:\/\/monoid\.zone\/zh\/"/);
  const wtf = rebrand(page, "youdid.wtf");
  assert.match(wtf, /href="https:\/\/app\.youdid\.wtf">Open youdid\.wtf</);
  assert.match(wtf, /https:\/\/app\.still\.fail\/releases\/latest\/mac-beta"/);
  assert.ok(!/monoid(?!\.site\.locale)/.test(wtf.replace("mailto:lin@acme.dev", "")), "nothing of monoid's left but its stored key");
});

test("every site has its share cards and Android code", async () => {
  const { existsSync } = await import("node:fs");
  for (const [site, cfg] of Object.entries(SITES) as [string, { style?: string }][]) {
    if (site === "monoid.build") continue;
    assert.ok(existsSync(new URL(`../website/assets/android-qr-${site}.svg`, import.meta.url)), `${site}: Android code`);
    if (cfg.style === "classic") {
      assert.ok(existsSync(new URL(`../website/assets/og/${site}/og.png`, import.meta.url)), `${site}: classic share card`);
    } else {
      for (const code of ["en", "zh-CN", "zh-TW", "ja", "ko"]) {
        assert.ok(existsSync(new URL(`../website/assets/og/${site}/${code}.png`, import.meta.url)), `${site}: share card (${code})`);
      }
    }
  }
});

test("still.fail and youdid.wtf build the classic single-page site with real app shots", async () => {
  const { execFileSync } = await import("node:child_process");
  const { existsSync, mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = new URL("..", import.meta.url).pathname;
  const tmp = mkdtempSync(join(tmpdir(), "classic-site-test-"));
  try {
    for (const [site, app, suf] of [
      ["still.fail", "https://app.still.fail", ""],
      ["youdid.wtf", "https://app.youdid.wtf", "-beta"],
    ] as const) {
      const out = join(tmp, site);
      execFileSync(process.execPath, [join(root, "website/build.mjs"), "--site", site, "--out", out], { stdio: "ignore" });
      const html = readFileSync(join(out, "index.html"), "utf8");
      assert.match(html, new RegExp(`<title>${site.replace(".", "\\.")} · 还是不行！干的什么 JB！</title>`));
      assert.match(html, new RegExp(`href="${app}"`));
      assert.match(html, new RegExp(`https://app\\.still\\.fail/releases/latest/mac${suf}"`));
      assert.match(html, new RegExp(`https://app\\.still\\.fail/releases/latest/win${suf}"`));
      assert.match(html, new RegExp(`https://app\\.still\\.fail/releases/latest/android${suf}"`));
      assert.match(html, new RegExp(`https://${site.replace(".", "\\.")}/assets/og/${site.replace(".", "\\.")}/og\\.png`));
      assert.match(html, new RegExp(`/assets/android-qr-${site.replace(".", "\\.")}\\.svg`));
      const statusUrl = site === "still.fail" ? "/status" : "https://still.fail/status";
      assert.match(html, new RegExp(`href="${statusUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">状态</a>`));
      // The install commands are the site's own cloud's installer (the test channel's on youdid.wtf), copied up to the token.
      const host = app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(html, new RegExp(`data-cmd="curl -fsSL ${host}/install\\.sh \\| sh -s -- "`));
      assert.match(html, new RegExp(`data-cmd="&amp; \\(\\[scriptblock\\]::Create\\(\\(irm ${host}/install\\.ps1\\)\\)\\) "`));
      assert.ok(!/data-copy="[^"]*token/.test(html), `${site}: nothing copies a <token> placeholder`);
      assert.match(html, new RegExp(`下载 ${site.replace(".", "\\.")} station`));
      if (site === "youdid.wtf") assert.ok(!html.includes("app.still.fail/install"), "youdid.wtf's installer is its own");
      assert.match(html, /我来指挥/);
      assert.match(html, /开喷/);
      // Center vertical ruby directly on the 1em-wide vertical-rl box (.dot-words) rather than an auto-width
      // horizontal-tb parent (.dot-say), which WebKit collapses to width: 0 under orthogonal flow.
      assert.match(html, /\.dot-say\{[^}]*width:\s*0;\s*height:\s*0;[^}]*\}/);
      assert.ok(!/\.dot-say\{[^}]*translateX/.test(html), `${site}: .dot-say must not rely on orthogonal shrink-to-fit width for translateX`);
      assert.match(html, /\.dot-words\{[^}]*block-size:\s*1em;[^}]*transform:\s*translateX\(-50%\);[^}]*writing-mode:\s*vertical-rl;/);
      assert.match(html, /\/assets\/shots\/chat-dark\.webp/);
      assert.match(html, /\/assets\/shots\/viz-dark\.webp/);
      assert.match(html, /\/assets\/shots\/station-dark\.webp/);
      assert.match(html, /\/assets\/shots\/crop-terminal-dark\.webp/);
      assert.match(html, /\/assets\/shots\/crop-station-dark\.webp/);
      assert.match(html, /\/assets\/shots\/mobile-dark\.webp/);
      assert.ok(!html.includes("monoid.site.locale"), `${site}: should not contain monoid official site i18n redirect`);
      const referencedShots = new Set(html.match(/\/assets\/shots\/[a-z0-9._-]+\.webp/gi) ?? []);
      assert.ok(referencedShots.size >= 24, `${site}: expected >=24 shot references, got ${referencedShots.size}`);
      for (const shot of referencedShots) {
        assert.ok(existsSync(join(out, shot.slice(1))), `${site}: missing referenced shot ${shot}`);
      }
      assert.ok(existsSync(join(out, "assets/fonts/suisse-intl-regular.woff2")), `${site}: suisse-intl-regular.woff2`);
      assert.ok(existsSync(join(out, `assets/og/${site}/og.png`)), `${site}: og.png`);
      assert.ok(existsSync(join(out, `assets/android-qr-${site}.svg`)), `${site}: android qr`);
      assert.ok(existsSync(join(out, "terms.html")), `${site}: terms.html`);
      assert.ok(existsSync(join(out, "en/terms.html")), `${site}: en/terms.html`);
      assert.ok(existsSync(join(out, "support.html")), `${site}: support.html`);
      assert.ok(existsSync(join(out, "en/support.html")), `${site}: en/support.html`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("monoid.build rebrands support pages with monoid, AFK AI, Inc., and hi@monoid.build", async () => {
  const { readFileSync } = await import("node:fs");
  const zh = legal(readFileSync(new URL("../web/public/support.html", import.meta.url), "utf8"), "monoid.build");
  assert.match(zh, /<title>技术支持 · monoid<\/title>/);
  assert.match(zh, /AFK AI, Inc\./);
  assert.match(zh, /mailto:hi@monoid\.build/);
  assert.ok(!/still\.fail/.test(zh.replace("stillfail.site.theme", "")), "zh support page should not mention still.fail");

  const en = legal(readFileSync(new URL("../web/public/en/support.html", import.meta.url), "utf8"), "monoid.build");
  assert.match(en, /<title>Support · monoid<\/title>/);
  assert.match(en, /AFK AI, Inc\., a Delaware corporation/);
  assert.match(en, /mailto:hi@monoid\.build/);
  assert.ok(!/still\.fail/.test(en.replace("stillfail.site.theme", "")), "en support page should not mention still.fail");
});

// The changelog names the newest stable release (docs/releases), never the one the template was written with.
const post = [
  `<text data-release="version" x="48">0.1.7394</text><span class="tnum" data-release="date">November 6, 2026</span>`,
  `<h3><span>This release: <span data-n="fixed">12</span> fixes and <span data-n="new">5</span> new features</span></h3>`,
  `<span class="bar" style="--n:5;--c:var(--ink)" data-n="new"></span><span class="val" data-n="new">5</span>`,
  `<span class="bar" style="--n:12" data-n="fixed"></span><span class="val" data-n="fixed">12</span>`,
  `<ul class="changes" data-release="lines"><li>old</li></ul>`,
].join("");
const release = { version: 8755, date: "2026-11-14", lines: { new: ["重试按钮", "密钥库可以写说明；agent 存密钥时写清"], improved: ["更快", "更顺"], fixed: ["a", "b", "c"] } };

test("the changelog shows the latest release: its version, date and counts in every language, its lines in Chinese", () => {
  const en = withRelease(post, { code: "en", htmlLang: "en" }, release);
  assert.match(en, />0\.1\.8755</);
  assert.match(en, /data-release="date">November 14, 2026</);
  assert.match(en, /<span data-n="fixed">3<\/span> fixes and <span data-n="new">2<\/span> new/);
  assert.match(en, /style="--n:2;--c:var\(--ink\)" data-n="new"><\/span><span class="val" data-n="new">2</);
  assert.match(en, /style="--n:3" data-n="fixed"><\/span><span class="val" data-n="fixed">3</);
  assert.ok(!en.includes("changes"), "no lines where the notes have no words for them");
  const zh = withRelease(post, { code: "zh-CN", htmlLang: "zh-CN" }, release);
  assert.match(zh, /data-release="date">2026年11月14日</);
  assert.deepEqual([...zh.matchAll(/<span>([^<]*)<\/span><\/li>/g)].map((m) => m[1]), ["重试按钮", "密钥库可以写说明", "更快"]);
});

test("another language's page lists the release's highlights in its words, else in English, never emptied when there are some", () => {
  const said = { ...release, highlights: { en: ["Retry button", "Vault notes", "Faster", "Smoother"], ja: ["再試行ボタン"] } };
  const lines = (html: string) => [...html.matchAll(/<span>([^<]*)<\/span><\/li>/g)].map((m) => m[1]);
  assert.deepEqual(lines(withRelease(post, { code: "en", htmlLang: "en" }, said)), ["Retry button", "Vault notes", "Faster"], "the first three");
  assert.deepEqual(lines(withRelease(post, { code: "ja", htmlLang: "ja" }, said)), ["再試行ボタン"], "its own language's");
  assert.deepEqual(lines(withRelease(post, { code: "ko", htmlLang: "ko" }, said)), ["Retry button", "Vault notes", "Faster"], "English where it has none");
  assert.deepEqual(lines(withRelease(post, { code: "en", htmlLang: "en" }, { ...release, highlights: { en: ["<b>&"] } })), ["&lt;b>&amp;"], "escaped");
});

test("each page's install commands ask the installer for the page's language; the Chinese page's ask for none", () => {
  const cmds = `<code data-cmd="curl -fsSL 'https://app.monoid.build/install.sh?lang=en' | sh -s -- ">curl -fsSL 'https://app.monoid.build/<wbr>install.sh?lang=en'</code>`
    + `<code>irm 'https://app.monoid.build/<wbr>install.ps1?lang=en'</code>`;
  assert.equal(withInstallLang(cmds, { code: "en" }), cmds);
  assert.equal(withInstallLang(cmds, { code: "ja" }), cmds.replaceAll("?lang=en", "?lang=ja"));
  assert.equal(withInstallLang(cmds, { code: "zh-TW" }), cmds.replaceAll("?lang=en", "?lang=zh-TW"));
  assert.equal(withInstallLang(cmds, { code: "zh-CN" }), `<code data-cmd="curl -fsSL https://app.monoid.build/install.sh | sh -s -- ">curl -fsSL https://app.monoid.build/<wbr>install.sh</code>`
    + `<code>irm https://app.monoid.build/<wbr>install.ps1</code>`, "unquoted: no ? for zsh to take");
  assert.equal(rebrand(withInstallLang(cmds, { code: "en" }), "still.fail"), cmds.replaceAll("app.monoid.build", "app.still.fail"), "PowerShell's installer is the site's cloud's too");
});

test("monoid.build's page says its headline in English, and offers the station on Windows, ARM64 too", async () => {
  const { readFileSync } = await import("node:fs");
  const tpl = readFileSync(new URL("../website/index.html", import.meta.url), "utf8");
  assert.ok(!/One devices/.test(tpl), "no 'One devices'");
  assert.match(tpl, /<title[^>]*>monoid · All your devices, as one<\/title>/);
  assert.match(tpl, /Windows \(x64, ARM64\)/);
  assert.match(tpl, /role="tab"[^>]*data-os="windows"/);
  for (const m of tpl.matchAll(/data-cmd="([^"]*)"/g)) assert.ok(!m[1]!.includes("token"), "a copied command never carries a <token> a shell would take for a redirect");
  assert.ok(!/data-copy="[^"]*&lt;token/.test(tpl));
});

test("monoid.build links iPhone downloads to the language-neutral App Store page without data-app", async () => {
  const { readFileSync } = await import("node:fs");
  const tpl = readFileSync(new URL("../website/index.html", import.meta.url), "utf8");
  const appStoreUrl = "https://apps.apple.com/app/monoid/id6832495462";
  const iosLinks = [...tpl.matchAll(/<a\b[^>]*href="https:\/\/apps\.apple\.com\/[^"]*"[^>]*>/g)].map((m) => m[0]);
  assert.equal(iosLinks.length, 3, "devices panel, download card, and footer download list");
  for (const tag of iosLinks) {
    assert.ok(tag.includes(`href="${appStoreUrl}"`), tag);
    assert.ok(!tag.includes("data-app"), "App Store links must not get ?ref= appended by main.js");
    assert.ok(!tag.includes("?l="), "App Store links must not hardcode a language query parameter");
  }
  assert.match(tpl, /<a href="https:\/\/apps\.apple\.com\/app\/monoid\/id6832495462" data-for="ios">/);
  assert.ok(!tpl.includes("App Store soon"), "remove outdated App Store soon badge");
  assert.ok(rebrand(`<a href="${appStoreUrl}">iPhone</a>`, "monoid.zone").includes(appStoreUrl), "rebrand keeps the App Store link on monoid.zone");
});

test("the newest release notes are found, with their version and lines", () => {
  const r = latestRelease();
  assert.ok(r && r.version >= 8755 && /^\d{4}-\d{2}-\d{2}$/.test(r.date));
  assert.ok(r.lines.new.length + r.lines.improved.length + r.lines.fixed.length > 0);
});
