// What a Claude subscription signed in with a `claude setup-token` token is told of its allowance before any chat runs on
// it: such a token cannot read /api/oauth/usage (claude-token.ts), but Claude Code itself says the account's windows
// in a `rate_limit_event` as a turn runs. So a turn as short as one can be (a few hundred tokens of Haiku, no tools, no
// settings, nothing of any workspace) is run with the token by Claude Code's own `claude -p`, and that event is what
// it tells (accounts/index.ts `#tokenQuota` decides when).
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../agents/machine-logins.ts";
import { platform } from "../platform/index.ts";
import { withShellCommand } from "../ops/shell-path.ts";

type Json = any;

/// What one probe came to: the frame's `rate_limit_info`; Claude Code ran and said none (`silent`); it did not end in
/// time (`timeout`); or it failed (`failed`: not started, or ended in an error, which may be its login refused).
export type ClaudeProbe = { told: Json } | { silent: true } | { timeout: true } | { failed: true };

/// The model it asks: the cheapest one every Claude subscription runs.
export const PROBE_MODEL = "claude-haiku-4-5-20251001";

const PROBE_TIMEOUT_MS = 60_000;

/// Inherited variables that would let it authenticate as something other than the token it is given (as the Claude
/// driver's own `SCRUBBED`, agents/claude.ts), and ones that would make it ask more than the probe.
const DROPPED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"];

/// Its arguments: one turn, its own short system prompt, no tools, MCP servers, settings, slash commands or session kept.
export const PROBE_ARGS = [
  "-p",
  "ok",
  "--model",
  PROBE_MODEL,
  "--effort",
  "low",
  "--system-prompt",
  "Reply only with ok.",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--tools",
  "",
  "--setting-sources",
  "",
  "--no-session-persistence",
  "--disable-slash-commands",
  "--no-chrome",
  "--max-turns",
  "1",
];

/// The first `rate_limit_event`'s `rate_limit_info` of a run's stream-json lines; null where none says one.
export function probeTold(stdout: string): Json | null {
  for (const line of stdout.split("\n")) {
    if (!line.includes("rate_limit_event")) continue;
    try {
      const frame = JSON.parse(line);
      if (frame?.type === "rate_limit_event" && frame.rate_limit_info !== null && typeof frame.rate_limit_info === "object") return frame.rate_limit_info;
    } catch {
      // (a line cut short, or not a frame)
    }
  }
  return null;
}

/// Runs the probe for the login in config directory `home` with its `token`, in `env` less what `DROPPED` names, in an
/// empty directory of its own (Claude Code reads a workspace's CLAUDE.md and git state into the turn otherwise). The
/// token is never in its arguments or what it logs.
export async function claudeProbe(env: Env, home: string, token: string): Promise<ClaudeProbe> {
  const base: Env = {};
  for (const [k, v] of Object.entries(env)) if (!DROPPED.includes(k) && v !== undefined) base[k] = v;
  let run: Env = { ...base, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_OAUTH_TOKEN: token, MAX_THINKING_TOKENS: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  run = await withShellCommand("claude", run);
  const dir = await mkdtemp(join(tmpdir(), "stillfail-claude-probe-"));
  try {
    const r = await platform.runnableSoon("claude", PROBE_ARGS, run as NodeJS.ProcessEnv);
    return await new Promise<ClaudeProbe>((resolve) => {
      try {
        const child = execFile(
          r.file,
          r.args,
          { cwd: dir, env: run as NodeJS.ProcessEnv, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, windowsVerbatimArguments: r.windowsVerbatimArguments },
          (error, stdout) => {
            const told = probeTold(String(stdout));
            if (told !== null) return resolve({ told });
            if (error && error.killed) return resolve({ timeout: true });
            resolve(error ? { failed: true } : { silent: true });
          },
        );
        // (it reads a prompt from its stdin too while that is open)
        child.stdin?.end();
      } catch {
        // (Node throws at once where the file cannot be run at all, ENOEXEC say)
        resolve({ failed: true });
      }
    });
  } catch {
    return { failed: true };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
