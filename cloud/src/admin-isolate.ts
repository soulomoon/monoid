// What the API Worker keeps in its isolate for the console's calls (api.ts adminApi), so a call there asks the
// Directory once: the changelog's fixes the reports are marked by (ServiceStatus `changelogFixes`), held FIXES_HELD_S
// at most and forgotten by POST /v1/releases/out on the isolate that took it (who opened the console: admin-noted.ts).
// Times are the cloud's clock (auth.ts `clock`), so the tests' `/__test/later` moves them.
import { clock } from "./auth";
import { changelog, changelogCacheSeconds, changelogFixesOf, type ChangelogFix } from "./changelog";
import type { Env } from "./env";

/** The changelog's fixes held here at most this long: other isolates than the one /v1/releases/out reached see a
 * release's fixes this much later at most (the Directory's ServiceStatus cache stays the one of CHANGELOG_CACHE_SECONDS). */
export const FIXES_HELD_S = 30;

let fixesHeld: { fixes: ChangelogFix[]; expiresAt: number } | null = null;
let fixesAsked: Promise<ChangelogFix[]> | null = null;
/** Moves as what is held is forgotten: an answer asked before it is not kept. */
let fixesGen = 0;

/** What is held of the changelog's fixes forgotten (POST /v1/releases/out, which the Directory is marked by too). */
export function forgetChangelogFixes(): void {
  fixesHeld = null;
  fixesAsked = null;
  fixesGen++;
}

/**
 * The changelog's fixes the reports are marked by: with CHANGELOG_CACHE_SECONDS 0 read from the bucket each time, as
 * before; else ServiceStatus's, held here (one ask for every call meanwhile) up to FIXES_HELD_S, and read from the
 * bucket where ServiceStatus failed (that never held).
 */
export function changelogFixesNow(env: Env): Promise<ChangelogFix[]> {
  const ttl = changelogCacheSeconds(env);
  if (ttl <= 0 || !env.SERVICE_STATUS) return changelog(env.RELEASES).then(changelogFixesOf);
  if (fixesHeld && clock.now() < fixesHeld.expiresAt) return Promise.resolve(fixesHeld.fixes);
  if (fixesAsked) return fixesAsked;
  const gen = fixesGen;
  const asked: Promise<ChangelogFix[]> = env.SERVICE_STATUS.getByName("primary")
    .changelogFixes(ttl)
    .then(
      (fixes) => {
        if (gen === fixesGen) fixesHeld = { fixes, expiresAt: clock.now() + Math.min(ttl, FIXES_HELD_S) * 1000 };
        return fixes;
      },
      async (error) => {
        console.error("changelog cache unavailable:", error);
        return changelogFixesOf(await changelog(env.RELEASES));
      },
    )
    .finally(() => {
      if (fixesAsked === asked) fixesAsked = null;
    });
  fixesAsked = asked;
  return asked;
}
