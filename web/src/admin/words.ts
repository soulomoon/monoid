// The console's words: only those it says (the build finds them in what it bundles, web/admin-build.ts), each
// language's a file of its own with what that language lacks said as the catalog falls back (Japanese and Korean to
// English, then Chinese; the others to Chinese), so a page loads one: the language it is in. Given to the pages' one
// table (@stillfail/ui/i18n.ts), shared by the pages and their views.
import { addWords, type Lang } from "@stillfail/ui/i18n.ts";

const LOAD: Record<Lang, () => Promise<{ default: Record<string, string | { one?: string; other: string }> }>> = {
  zh: () => import("virtual:admin-words/zh"),
  "zh-TW": () => import("virtual:admin-words/zh-TW"),
  en: () => import("virtual:admin-words/en"),
  ja: () => import("virtual:admin-words/ja"),
  ko: () => import("virtual:admin-words/ko"),
};

const loaded = new Map<Lang, Promise<void>>();
const had = new Set<Lang>();

/** Whether `lang`'s words are here. */
export const hasWords = (lang: Lang): boolean => had.has(lang);

/** `lang`'s words, loaded once (a failed load asked again next time). */
export function loadWords(lang: Lang): Promise<void> {
  let pending = loaded.get(lang);
  if (!pending) {
    pending = LOAD[lang]().then(({ default: words }) => {
      addWords({ [lang]: words });
      had.add(lang);
    });
    pending.catch(() => loaded.delete(lang));
    loaded.set(lang, pending);
  }
  return pending;
}
