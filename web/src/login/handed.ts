// The accounts signed in on the web's sign-in page (signin.ts), left in this browser for the next page's core to take
// in (its `migrate`: src/mbui/handover.ts, src/pages/core.ts) and kept here until it says it has.

/** The accounts signed in here, for the next page's core to take. */
const HANDED = "stillfail.signedIn";

/** An account as the core's `migrate` takes it. */
export type Handed = { sub: string; email: string; name: string; picture: string; access: string; refresh: string; accessExpires: number };

/** `account` left for the next core (one of the same person before it replaced). */
export function hand(account: Handed): void {
  const was = taken(localStorage.getItem(HANDED)).filter((a) => a.sub !== account.sub);
  localStorage.setItem(HANDED, JSON.stringify([...was, account]));
}

function taken(raw: string | null): Handed[] {
  try {
    const list = raw ? JSON.parse(raw) as unknown : [];
    return Array.isArray(list) ? list as Handed[] : [];
  } catch { return []; }
}

/**
 * The accounts signed in here that no core has said it keeps yet: for its `migrate`, left here until it does
 * (`kept`), so a core that fails before it answers leaves them for the next one (`migrate` again with an account it
 * already has changes nothing). Null if the browser refuses access to these records.
 */
export function handedOn(): Handed[] | null {
  try {
    return taken(localStorage.getItem(HANDED));
  } catch {
    return null;
  }
}

/**
 * The core kept `list` (its `migrate` answered): gone from here. An account signed in again since (another session)
 * stays for the next core.
 */
export function kept(list: Handed[]): void {
  const now = handedOn();
  if (now === null) return;
  const left = now.filter((a) => !list.some((k) => k.sub === a.sub && k.refresh === a.refresh));
  if (left.length === now.length) return;
  try {
    if (left.length === 0) localStorage.removeItem(HANDED);
    else localStorage.setItem(HANDED, JSON.stringify(left));
  } catch {
    // The core already took these accounts. The same records can be handed over again.
  }
}
