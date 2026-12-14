// The operator's console as it is built (web/vite.config.ts --mode cloud-admin): no core in it (no worker, no wasm,
// nothing of the chats' renderers), what its first screen waits on under 400 KB in every language, its words only
// its own (every one of the cloud's codes it says among them), and nothing kept for good by its _headers: what is kept
// for good is its Worker's to say (cloud/src/web.ts serveAdmin), which never keeps a page under a file's name.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "vite";

const root = new URL("..", import.meta.url).pathname;
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];

test("the console's build carries no core, and its first screen is small in every language", { timeout: 180_000 }, async (t) => {
  const out = mkdtempSync(join(tmpdir(), "cloud-admin-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  // Inspect every resolved module, including lazy pages and imports later removed by tree shaking.
  const modules = new Set<string>();
  await build({
    configFile: join(root, "web/vite.config.ts"), mode: "cloud-admin", logLevel: "error",
    build: { outDir: out, emptyOutDir: true },
    plugins: [{
      name: "console-inputs",
      generateBundle() {
        for (const id of this.getModuleIds()) modules.add(id.replaceAll("\\", "/"));
      },
    }],
  });
  assert.ok([...modules].some((id) => id.endsWith("/web/src/admin/store.ts")), "the console's actual graph");
  // The shared sign-in page imports just its own table for each language.
  const catalogs = [...modules].filter((id) => id.includes("/client/i18n/catalog/")).map((id) => id.slice(id.indexOf("client/i18n/catalog/")));
  assert.deepEqual(catalogs.sort(), LANGS.map((lang) => `client/i18n/catalog/${lang}/web-login.json`).sort());
  const forbidden = /\/(?:client\/(?:core-ts|iroh-wasm)|web\/src\/core|@sqlite\.org|sqlite-wasm|iroh-pkg)\/|\.wasm(?:\?|$)/;
  assert.deepEqual([...modules].filter((id) => forbidden.test(id)).sort(), [], "no core, worker, SQLite, or iroh in the console's build graph");
  const assets = readdirSync(join(out, "assets"));

  assert.deepEqual(assets.filter((f) => /^worker-/.test(f)), [], "no core worker");
  assert.deepEqual(assets.filter((f) => f.endsWith(".wasm")), [], "no wasm (SQLite's, iroh's)");
  assert.deepEqual(assets.filter((f) => /mermaid|cytoscape|katex|sqlite|iroh|dagre|elk/i.test(f)), [], "none of the chats' renderers, SQLite or iroh");

  // What the first screen waits on: the page's script, what it imports at once, and one language's words.
  const html = readFileSync(join(out, "index.html"), "utf8");
  const entry = /<script type="module"[^>]*src="\/assets\/([^"]+\.js)"/.exec(html)?.[1];
  assert.ok(entry, "the page's script");
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const code = readFileSync(join(out, "assets", file), "utf8");
    // (static imports only: `import … from"./x.js"` and bare `import"./x.js"`)
    for (const m of code.matchAll(/\bimport\s*(?:[\w${},*\s]+from\s*)?["']\.\/([\w.-]+\.js)["']/g)) walk(m[1]!);
  };
  walk(entry);
  for (const m of html.matchAll(/<link rel="modulepreload"[^>]*href="\/assets\/([^"]+\.js)"/g)) walk(m[1]!);
  const size = (f: string) => readFileSync(join(out, "assets", f)).length;
  const first = [...seen].reduce((n, f) => n + size(f), 0);
  for (const lang of LANGS) {
    const words = assets.filter((f) => new RegExp(`^${lang}-[\\w-]{8}\\.js$`).test(f));
    assert.equal(words.length, 1, `${lang}'s words, a file of their own`);
    const code = readFileSync(join(out, "assets", words[0]!), "utf8");
    assert.match(code, /"web-pages\.admin\.title":/, `${lang} says the console's words`);
    for (const key of ["core-misc.cloud.invalid_email", "core-misc.cloud.too_many_members", "core-logic.accounts.session_expired", "web-pages.settings.l4es.prefix"]) assert.ok(code.includes(`"${key}":`), `${lang}: ${key}`);
    assert.doesNotMatch(code, /"android-settings\.|"station\.refused\.|"web-main\.chat\./, `${lang} says only the console's`);
    const total = first + size(words[0]!);
    assert.ok(total < 400 * 1024, `${lang}: ${(total / 1024).toFixed(1)} KB on the first screen's way`);
  }
  // (no language's words in the page's own script)
  for (const f of seen) assert.doesNotMatch(readFileSync(join(out, "assets", f), "utf8"), /"web-pages\.admin\.title":/, f);

  const headers = readFileSync(join(out, "_headers"), "utf8");
  assert.doesNotMatch(headers, /immutable/, "a missing file answered with the page would be kept for good");
  assert.match(headers, /^\/build\.json\n {2}Cache-Control: no-store$/m);
});
