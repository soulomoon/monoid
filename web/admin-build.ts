// The console keeps its own preferences and loads only the words it uses. Find each key or prefix
// in the modules in its build, and emit one table per language with catalog fallback applied.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
export type Lang = (typeof LANGS)[number];
type Words = Record<string, unknown>;

/** Every word of the catalog in `lang` (client/i18n/catalog/<lang>/*.json, one file a part). */
export function catalog(lang: Lang, dir = here("../client/i18n/catalog")): Words {
  const out: Words = {};
  for (const file of readdirSync(join(dir, lang)).filter((f) => f.endsWith(".json")).sort()) {
    Object.assign(out, JSON.parse(readFileSync(join(dir, lang, file), "utf8")) as Words);
  }
  return out;
}

/** What `lang` says for `key`, as @stillfail/ui/i18n.ts and the core's lang.ts fall back: Japanese and Korean to
 * English, then Chinese; the others to Chinese. */
export function said(all: Record<Lang, Words>, lang: Lang, key: string): unknown {
  return all[lang][key] ?? (lang === "ja" || lang === "ko" ? (all.en[key] ?? all.zh[key]) : all.zh[key]);
}

/** A catalog key, or a key's start (ending in "."), as a string in code: after a quote or a backtick. */
const TOKEN = /["'`]([a-z][a-z0-9-]*(?:\.[A-Za-z0-9_-]+)+\.?)/g;

/** The keys of `keys` that `code` says, by name or by a start of theirs of two parts or more (`a.b.`). */
export function keysIn(codes: Iterable<string>, keys: readonly string[]): Set<string> {
  const known = new Set(keys);
  const found = new Set<string>();
  const prefixes = new Set<string>();
  for (const code of codes) {
    for (const match of code.matchAll(TOKEN)) {
      const token = match[1]!;
      if (token.endsWith(".")) {
        if (token.split(".").length > 2) prefixes.add(token);
      } else if (known.has(token)) found.add(token);
    }
  }
  if (prefixes.size) for (const key of keys) for (const p of prefixes) if (key.startsWith(p)) { found.add(key); break; }
  return found;
}

const VIRTUAL = "virtual:admin-words/";

const MARK = "__STILLFAIL_ADMIN_WORDS__";

/** The console's words, and its stand-ins for what would start a core. */
export function adminPlugins(): Plugin[] {
  const prefs = here("src/prefs.ts");
  const adminPrefs = here("src/admin/prefs.ts");
  const codes = new Map<string, string>();
  let all: Record<Lang, Words> | null = null;
  const catalogs = () => (all ??= Object.fromEntries(LANGS.map((l) => [l, catalog(l)])) as Record<Lang, Words>);
  const everyKey = () => [...new Set(LANGS.flatMap((l) => Object.keys(catalogs()[l])))];
  let serving = false;
  return [
    {
      name: "stillfail-admin-prefs",
      enforce: "pre",
      async resolveId(source, importer, options) {
        if (!importer || importer === adminPrefs) return null;
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        const id = resolved?.id.split("?")[0];
        return id === prefs ? adminPrefs : null;
      },
    },
    {
      name: "stillfail-admin-words",
      configResolved(config) {
        serving = config.command === "serve";
      },
      resolveId(source) {
        return source.startsWith(VIRTUAL) ? `\0${source}` : null;
      },
      load(id) {
        if (!id.startsWith(`\0${VIRTUAL}`)) return null;
        const lang = id.slice(VIRTUAL.length + 1) as Lang;
        if (!(LANGS as readonly string[]).includes(lang)) throw new Error(`no such language: ${lang}`);
        // (served for development: every word, as nothing is bundled to look in)
        if (serving) {
          const words = catalogs();
          return `export default ${JSON.stringify(Object.fromEntries(everyKey().map((k) => [k, said(words, lang, k)])))};`;
        }
        return `export default "${MARK}:${lang}";`;
      },
      transform: {
        order: "post",
        handler(code, id) {
          if (!id.startsWith("\0") && !id.endsWith(".json") && !id.includes(".css")) codes.set(id, code);
          return null;
        },
      },
      renderChunk(code) {
        if (!code.includes(MARK)) return null;
        const words = catalogs();
        const keys = [...keysIn(codes.values(), everyKey())].sort();
        return code.replace(new RegExp(`(["'\`])${MARK}:([A-Za-z-]+)\\1`, "g"), (_all, _q, lang: Lang) => {
          const out: Words = {};
          for (const k of keys) {
            const v = said(words, lang, k);
            if (v !== undefined) out[k] = v;
          }
          return `JSON.parse(${JSON.stringify(JSON.stringify(out))})`;
        });
      },
    },
  ];
}
