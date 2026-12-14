// Deletes from the releases bucket an app installer's files that no feed names, so that a stable run cut halfway can be
// finished by "Re-run failed jobs". scripts/release-put.sh writes such a name once (a name the cloud serves as never
// changing): a rerun builds the installer again, not byte for byte the same, and is refused it, while its .sig (not
// written once) is put over, so the bucket keeps an installer and a signature that do not match (0.1.13991's Windows
// x64, 2026-12-11). No one was given the file yet: no feed names it, and a name no feed names is fetched by no app.
// Each name must be an installer or its .blockmap, .sig or raw form, and its installer named by no feed, or nothing is
// deleted. Run by hand: .github/workflows/stable-release-drop.yml.
//   node scripts/release-drop.ts [--dry-run] <name>…
// Needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID, else the token's first account).

import { FEEDS, apiWithRetry, encodeObjectKey, type Sleep } from "./release-prune.ts";

const BUCKET = "stillfail-releases";
/** An installer named by its version, then what goes with it. */
const DROPPABLE = /^((?:desktop|android|mac|win|linux)\/[\w-]+?-\d+(?:\.\d+\.\d+)?(?:-[\w-]+\.(?:zip|dmg|exe|tar\.gz)|\.apk))(\.blockmap|\.sig|\.raw\.zst)?$/;

/** Why each name may not be deleted: not an installer's file, or its installer named by a feed. */
export function refusals(names: string[], feeds: Record<string, string>): string[] {
  const refused: string[] = [];
  for (const name of names) {
    const installer = DROPPABLE.exec(name)?.[1];
    if (!installer) {
      refused.push(`${name}: not an installer named by its version or its .blockmap, .sig or raw form`);
      continue;
    }
    const base = installer.slice(installer.lastIndexOf("/") + 1);
    for (const [feed, text] of Object.entries(feeds)) {
      if (text.includes(base)) refused.push(`${name}: ${feed} names ${base}`);
    }
  }
  return refused;
}

if (import.meta.main) {
  const dryRun = process.argv.includes("--dry-run");
  const names = process.argv.slice(2).filter((arg) => arg !== "--dry-run");
  if (names.length === 0) throw new Error("usage: release-drop.ts [--dry-run] <name>…");
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");
  const sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = (path: string, init: RequestInit = {}) => apiWithRetry(fetch, sleep, token, path, init);
  let account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) {
    const response = await api("/accounts");
    if (!response.ok) throw new Error(`/accounts: ${response.status}`);
    account = (await response.json()).result[0].id;
  }
  const objects = `/accounts/${account}/r2/buckets/${BUCKET}/objects`;

  // (every feed read, or nothing deleted: one not read could name the file)
  const feeds: Record<string, string> = {};
  for (const feed of FEEDS) {
    const response = await api(`${objects}/${encodeObjectKey(feed)}`);
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`${feed}: ${response.status}; nothing deleted`);
    feeds[feed] = await response.text();
  }
  const refused = refusals(names, feeds);
  if (refused.length > 0) {
    for (const line of refused) console.error(`release-drop: ${line}`);
    console.error("release-drop: nothing deleted");
    process.exit(1);
  }

  for (const name of names) {
    const response = await api(`${objects}/${encodeObjectKey(name)}`);
    const bytes = response.ok ? (await response.arrayBuffer()).byteLength : null;
    console.log(bytes === null ? `${name}: not there (${response.status})` : `${name}: ${bytes} bytes, named by no feed`);
  }
  if (dryRun) process.exit(0);

  let failed = false;
  for (const name of names) {
    const deleted = await api(`${objects}/${encodeObjectKey(name)}`, { method: "DELETE" });
    const after = await api(`${objects}/${encodeObjectKey(name)}`);
    if (after.status === 404) console.log(`deleted ${name}`);
    else {
      console.error(`release-drop: ${name} still there (delete ${deleted.status}, read ${after.status})`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}
