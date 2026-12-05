// Agent MCP tools for the person's password managers (1Password, Bitwarden, or typed in on the card):
// `password_use`, `password_run`, `password_cancel`. Kept separate from the built-in vault tools.
import type { Tool } from "../tools/mcp.ts";
import type { Passwords } from "./passwords.ts";

const text = (args: Record<string, unknown>, key: string): string => (typeof args[key] === "string" ? (args[key] as string) : "");

export const PASSWORD_USE_DESCRIPTION =
  "Request approval via card to use an item from the person's password manager (1Password, Bitwarden, or typed on the card). Give name and/or uri and reason. Non-blocking: approval notifies you with a grant id for password_run. For ssh RSA keys on Pion stations, use -o PubkeyAcceptedAlgorithms=rsa-sha2-256 (or Ed25519).";

export const PASSWORD_RUN_DESCRIPTION =
  "Run a shell command (sh -c, in your workspace) with a password_use grant. Proxy swaps placeholder on granted HTTPS hosts; ssh sets SSH_AUTH_SOCK (Pion RSA keys need -o PubkeyAcceptedAlgorithms=rsa-sha2-256, or Ed25519); env sets the variable; logins set STILLFAIL_USERNAME; custom fields set STILLFAIL_FIELD_<NAME> (hidden only in env, >=4B). Redacts secrets.";

export const PASSWORD_CANCEL_DESCRIPTION =
  "Withdraw an undecided password_use request of this chat when no longer needed, closing its card.";

export function passwordTools(passwords: Passwords, workspace: (session: string) => string | null): Tool[] {
  return [
    {
      name: "password_use",
      description: PASSWORD_USE_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Item name to look up in the person's password manager." },
          uri: { type: "string", description: "URL or hostname to match in the password manager." },
          kind: { type: "string", enum: ["token", "login", "ssh_key"], description: "Optional credential kind expected from the matched item." },
          reason: { type: "string", description: "Why you need it, for the person deciding, in their language." },
          command: { type: "string", description: "The exact command you will run with it, shown on the card." },
          mode: { type: "string", enum: ["proxy", "ssh", "env", "file"], description: "Delivery mode; prefer proxy when hosts are known." },
          hosts: { type: "array", items: { type: "string" }, description: "For proxy: allowed HTTPS hosts." },
          env: { type: "string", description: "Optional env var name for the secret or placeholder." },
          timeout: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["idle", "fixed"] },
              seconds: { type: "integer", minimum: 60, maximum: 2592000, multipleOf: 60 },
            },
            required: ["kind", "seconds"],
            additionalProperties: false,
            description: "Requested grant timeout (default idle 1 hour, max 30 days).",
          },
          person: { type: "string", description: "Approver email in this chat. Default: chat starter." },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      run: (key, args) =>
        passwords.ask(key, {
          ...(text(args, "name").trim() ? { name: text(args, "name").trim() } : {}),
          ...(text(args, "uri").trim() ? { uri: text(args, "uri").trim() } : {}),
          ...(text(args, "kind").trim() ? { kind: text(args, "kind").trim() } : {}),
          reason: text(args, "reason"),
          ...(text(args, "command") ? { command: text(args, "command") } : {}),
          ...(text(args, "mode") ? { mode: text(args, "mode") } : {}),
          ...(Array.isArray(args.hosts) ? { hosts: args.hosts.filter((h): h is string => typeof h === "string").map((h) => h.trim().toLowerCase()) } : {}),
          ...(text(args, "env").trim() ? { env: text(args, "env").trim() } : {}),
          ...(args.timeout && typeof args.timeout === "object" ? { timeout: args.timeout as { kind: "idle" | "fixed"; seconds: number } } : {}),
          ...(text(args, "person").trim() ? { person: text(args, "person").trim() } : {}),
        }),
    },
    {
      name: "password_run",
      description: PASSWORD_RUN_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          grant: { type: "string", description: "The grant id (p_…) from password_use approval." },
          command: { type: "string", description: "Shell command to run (sh -c)." },
          env: { type: "string", description: "Optional env var name for the secret or placeholder." },
          cwd: { type: "string", description: "Working directory inside your workspace (default workspace root)." },
          timeout: { type: "integer", minimum: 1, maximum: 3600, description: "Command timeout in seconds (default 600)." },
        },
        required: ["grant", "command"],
        additionalProperties: false,
      },
      run: (key, args) => {
        const home = workspace(key);
        if (home === null) throw new Error("unknown session");
        return passwords.run(key, {
          grant: text(args, "grant"),
          command: text(args, "command"),
          ...(text(args, "env").trim() ? { env: text(args, "env").trim() } : {}),
          ...(text(args, "cwd").trim() ? { cwd: text(args, "cwd").trim() } : {}),
          ...(typeof args.timeout === "number" ? { timeout: args.timeout } : {}),
          workspace: home,
        });
      },
    },
    {
      name: "password_cancel",
      description: PASSWORD_CANCEL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          request: { type: "string", description: "The pending request id (p_…) from password_use." },
        },
        required: ["request"],
        additionalProperties: false,
      },
      run: async (key, args) => passwords.cancel(key, text(args, "request")),
    },
  ];
}
