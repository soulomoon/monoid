// The account's socket begun as the page starts (app.tsx `show`), so it is open before the console's lists are read
// where it can be: let go of once the console follows its own, or wherever none will (no words, no accounts, another
// build's tab, nobody to show, the page gone).
import { follow } from "./store.ts";

let early: (() => void) | null = null;

/** Begins following `sub` now (one account signed in). */
export function followEarly(sub: string): void {
  early ??= follow(sub);
}

/** The socket begun as the page started, let go of (a console's own follows on). */
export function letEarlyGo(): void {
  early?.();
  early = null;
}

/** Whether a console will follow the account (else the early socket goes). */
export const consoleFollows = (page: { words: boolean; retired: boolean; unreadable: boolean; account: unknown }): boolean =>
  page.words && !page.retired && !page.unreadable && Boolean(page.account);
