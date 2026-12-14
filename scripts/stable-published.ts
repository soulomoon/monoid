// Whether a stable version is out on an app's feed already (still.fail's or monoid's), which a new Publish stable run
// of it would build again (.github/workflows/stable.yml's plan): run before anything is built.
//   node scripts/stable-published.ts <build> [<origin>…]   (default: both clouds)
// Exits 1 naming each feed that has it, 2 when a feed could not be read; 0 when none has it.
//
// A run builds each app anew, so a second run of one version makes other bytes under the names the first published,
// which the cloud serves as never changing (cloud/src/releases.ts isImmutableRelease): Publish stable ran twice for
// 0.1.13817 (2026-12-09), the second over a first whose Windows on ARM64 job had failed, and data centers that kept the
// first's x64 installer served it against the second's feed (FB-138). scripts/release-put.sh refuses such a put; this
// refuses the run before its hours of builds. A release that failed in part is finished by re-running only its failed
// jobs in the run that published the rest (which never builds those again), or by releasing another commit.
import { pathToFileURL } from "node:url";

export const ORIGINS = ["https://app.still.fail", "https://app.monoid.build"];
/** The apps' own updaters' stable feeds (cloud/src/releases.ts FEEDS: mac, android, win, win-arm64). */
export const FEEDS = ["mac/latest.json", "android/latest.json", "win/latest.json", "win-arm64/latest.json"];

export type Found = { published: string[]; unread: string[] };

/** Each feed of each origin naming `build` (its versionCode, or versionName 0.1.<build>), and each not read. */
export async function publishedOn(build: number, origins = ORIGINS, get: typeof fetch = fetch): Promise<Found> {
  const found: Found = { published: [], unread: [] };
  await Promise.all(origins.flatMap((origin) => FEEDS.map(async (feed) => {
    const url = `${origin.replace(/\/+$/, "")}/releases/${feed}`;
    try {
      const answer = await get(url, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(20_000) });
      // (none of that app there: nothing of it to build again)
      if (answer.status === 404) return void (await answer.body?.cancel());
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      const parsed = (await answer.json()) as { versionCode?: unknown; versionName?: unknown };
      if (Number(parsed.versionCode) === build || parsed.versionName === `0.1.${build}`) found.published.push(url);
    } catch (error) {
      found.unread.push(`${url} (${error instanceof Error ? error.message : String(error)})`);
    }
  })));
  found.published.sort();
  found.unread.sort();
  return found;
}

export function verdict(build: number, found: Found): { code: 0 | 1 | 2; said: string } {
  if (found.published.length) {
    return {
      code: 1,
      said: `0.1.${build} is published already on ${found.published.join(", ")}. A new run would build its apps again and ` +
        `put other bytes under the names it published, which are served as never changing. To finish that release, open ` +
        `the run that published it and choose "Re-run failed jobs" (its finished jobs are not built again); else release ` +
        `another commit.`,
    };
  }
  if (found.unread.length) return { code: 2, said: `Could not tell whether 0.1.${build} is published: ${found.unread.join("; ")}` };
  return { code: 0, said: `0.1.${build} is on no app's feed yet` };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const build = Number(process.argv[2]);
  if (!Number.isInteger(build) || build <= 0) {
    console.error("usage: node scripts/stable-published.ts <build> [<origin>…]");
    process.exit(2);
  }
  const origins = process.argv.slice(3);
  const { code, said } = verdict(build, await publishedOn(build, origins.length ? origins : ORIGINS));
  (code ? console.error : console.log)(code ? `::error::${said}` : said);
  process.exit(code);
}
