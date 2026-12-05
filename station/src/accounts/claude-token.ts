// A Claude subscription signed in by a token `claude setup-token` made (about a year long, `user:inference` alone)
// rather than by `claude auth login`: given to a profile, it is kept as its login in Claude Code's own form, with no
// refresh token (oauth.ts `saveClaudeToken`), so everything a signed-in login goes through takes it as it is: handed
// to its processes (agents/claude.ts), lent to other stations (share/index.ts), refused at its end like a login whose
// renewal is refused. What it may not do, read the account, is said where that is asked (quota.ts).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateSoon } from "../ops/files.ts";
import { type Lang, Said, stationLang } from "../ops/i18n.ts";
import { code, type NoticeCode } from "../ops/notice-code.ts";
import { saveClaudeToken } from "./oauth.ts";
import { claudeAuthStatus, claudeModels, type Urls } from "./profiles.ts";

/// A pasted token as `claude setup-token` printed it: whitespace a terminal wrapped it with taken out. Null when what was
/// pasted is not one (a code of `claude auth login`, a key of the API).
export function claudeTokenOf(pasted: string): string | null {
  const token = pasted.replace(/\s+/g, "");
  return /^sk-ant-oat\d*-[A-Za-z0-9_-]{16,}$/.test(token) ? token : null;
}

/// Why a token is not taken: not one, refused by Anthropic, or not asked (Anthropic not reached: nothing was changed).
export class ClaudeTokenRefused extends Said {
  readonly status: 400 | 502;
  constructor(code: NoticeCode, status: 400 | 502, lang?: Lang) {
    super(code, lang);
    this.status = status;
  }
}

/// A pasted token checked with Anthropic (its model list, which it may read and which costs nothing) before it is
/// kept: the token, else ClaudeTokenRefused.
export async function checkedClaudeToken(pasted: string, urls: Urls, version: string | null, lang: Lang = stationLang()): Promise<string> {
  const token = claudeTokenOf(pasted);
  if (token === null) throw new ClaudeTokenRefused(code("station.claudeToken.notToken"), 400, lang);
  const { status } = await claudeModels(urls, token, version);
  if (status !== null && claudeAuthStatus(status)) throw new ClaudeTokenRefused(code("station.claudeToken.refused", { status }), 400, lang);
  if (status !== 200) throw new ClaudeTokenRefused(code("station.claudeToken.unchecked", { status: status ?? "-" }), 502, lang);
  return token;
}

/// Token `token` (checked) kept as config directory `home`'s login, from `now`. Whose account the login before was
/// (`oauthAccount`, which `claude auth login` writes and this token never would) is forgotten with it: the token says
/// no account (it may not read it), and one left would name the account signed in before on its page.
export async function giveClaudeToken(home: string, token: string, now: number, lang: Lang = stationLang()): Promise<void> {
  await saveClaudeToken(home, token, now, lang);
  for (const name of [".claude.json", "claude.json"]) {
    const file = join(home, name);
    let config: Record<string, unknown>;
    try {
      config = JSON.parse(await readFile(file, "utf8"));
    } catch {
      continue;
    }
    if (config === null || typeof config !== "object" || Array.isArray(config) || !("oauthAccount" in config)) continue;
    delete config.oauthAccount;
    await writePrivateSoon(file, JSON.stringify(config, null, 2));
  }
}
