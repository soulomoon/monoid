// Validation shared by the profile routes, config loader and the launch path.
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { cleanEnv, type OpenOptions, type Profile } from "./runtime.ts";
import { keepLocal } from "../ops/agent-env.ts";
import { applyGitIdentityEnv } from "../ops/git-identity.ts";
import { peerHttpBase } from "../tools/http.ts";
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

type AcpSpec = NonNullable<Profile["acp"]>;

const INHERITED = new Set([
  "PATH", "PATHEXT", "HOME", "USERPROFILE", "USER", "LOGNAME", "SHELL", "SYSTEMROOT", "WINDIR", "COMSPEC",
  "TEMP", "TMP", "TMPDIR", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "LANG", "LANGUAGE", "TZ", "TERM",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "SSH_AUTH_SOCK",
]);

export function validAcpEnvKey(key: string): boolean {
  return /^[a-z_][a-z0-9_]*$/i.test(key) &&
    !/^(?:LD_PRELOAD$|LD_LIBRARY_PATH$|NODE_OPTIONS$|NODE_DEBUG$|BASH_ENV$|ENV$|IFS$|DYLD_|STILLFAIL_)/i.test(key);
}

export function acpEnvValid(given: unknown, allowRemoval = false): boolean {
  return given === undefined || (isObject(given) && Object.entries(given).every(([k, v]) =>
    validAcpEnvKey(k) && ((typeof v === "string" && !v.includes("\0")) || (allowRemoval && v === null))));
}

export function acpSpec(given: unknown): AcpSpec | null {
  if (!isObject(given) || typeof given.command !== "string" || /[\0\r\n]/.test(given.command)) return null;
  const command = given.command.trim();
  const commandBytes = Buffer.byteLength(command);
  if (commandBytes === 0 || commandBytes > 1024) return null;
  if (!isAbsolute(command) && !/^(?:[A-Za-z]:[/\\]|\\\\)/.test(command) && !/^~[/\\]/.test(command) && /[/\\]/.test(command)) return null;
  const args = given.args === undefined ? [] : given.args;
  if (!Array.isArray(args) || args.length > 32) return null;
  let bytes = commandBytes;
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\0")) return null;
    const size = Buffer.byteLength(arg);
    bytes += size;
    if (size > 1024 || bytes > 4096) return null;
  }
  const spec = { command, args: [...args] };
  if (Buffer.byteLength(JSON.stringify(spec)) > 2048) return null;
  return spec;
}

export function acpLocal(profile: Record<string, unknown>): boolean {
  return profile.runtime === "acp" && profile.machine !== true && profile.borrowed !== true && profile.origin !== "pool" &&
    profile.share === undefined && isObject(profile.access) && profile.access.kind === "env" &&
    acpSpec(profile.acp) !== null && acpEnvValid(profile.env);
}

export function acpProgram(spec: AcpSpec): string {
  return /^~[/\\]/.test(spec.command) ? join(homedir(), spec.command.slice(2)) : spec.command;
}

export function acpEnv(options: Pick<OpenOptions, "profile" | "mcpUrl" | "gitIdentity">): Record<string, string> {
  const inherited = Object.fromEntries(Object.entries(cleanEnv([])).filter(([key]) => INHERITED.has(key.toUpperCase()) || /^LC_[A-Z_]+$/i.test(key)));
  const custom = isObject(options.profile.env) ? options.profile.env : {};
  const env = keepLocal({ ...inherited, ...Object.fromEntries(Object.entries(custom).filter(([k, v]) => validAcpEnvKey(k) && typeof v === "string") as [string, string][]) });
  env.STILLFAIL_ACP_HOME = join(options.profile.home, "acp");
  if (options.mcpUrl !== "") env.STILLFAIL_PEER_HTTP = peerHttpBase(options.mcpUrl);
  applyGitIdentityEnv(env, options.gitIdentity);
  return env;
}
