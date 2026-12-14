import { createElement, Fragment, type ReactNode } from "preact/compat";
import { useLang } from "./words.ts";
export * from "./words.ts";

/** Draws the page again, whole, when the language changes (its words are read as it is drawn). */
export function I18nRoot({ children }: { children: ReactNode }) {
  const language = useLang();
  // Writing `lang` again, even the same, has every element styled anew (`:lang`): only when it differs.
  const tag = language === "zh" ? "zh-CN" : language;
  if (typeof document !== "undefined" && document.documentElement.lang !== tag) document.documentElement.lang = tag;
  return createElement(Fragment, { key: language }, children);
}
