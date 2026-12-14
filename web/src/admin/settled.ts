// What is typed in a search, asked of the cloud once typed, and how many rows of a list are shown (store.ts reads a
// list's pages by them).
import { useEffect, useState } from "preact/hooks";

/** `value` once it has not changed for `ms` (what is typed in a search, asked of the cloud once typed); at once where
 * it is emptied or `of` changes (another list: what was typed for the one before is never asked of this). */
export function useSettled<T>(value: T, of: unknown, ms = 200): T {
  const [settled, settle] = useState({ value, of });
  const now = value === "" || !Object.is(settled.of, of);
  useEffect(() => {
    if (Object.is(settled.value, value) && Object.is(settled.of, of)) return;
    if (now) return void settle({ value, of });
    const timer = setTimeout(() => settle({ value, of }), ms); // timer: burst debouncing (a search being typed)
    return () => clearTimeout(timer);
  }, [value, of, settled, ms]);
  return now ? value : settled.value;
}

/**
 * How many rows of a list are shown (`step` more at each ask): `step` again as `of` changes (another list, search, filter
 * or sort), in the same draw, so a list asked anew is never asked as deep as the one before.
 */
export function useRows(of: string, step: number): [number, () => void] {
  const [shown, setShown] = useState({ of, n: step });
  const n = shown.of === of ? shown.n : step;
  // (and kept so: the list asked before, asked again, from its first rows too)
  useEffect(() => {
    if (shown.of !== of) setShown({ of, n: step });
  }, [of, shown.of, step]);
  return [n, () => setShown({ of, n: n + step })];
}
