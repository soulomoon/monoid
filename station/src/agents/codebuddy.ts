// CodeBuddy Code's ACP transport (the CLI's `--acp`, JSON-RPC over stdio).
// Each profile has its own CODEBUDDY_CONFIG_DIR, shared by login and sessions.
import { access, mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, win32 } from "node:path";
import { peerHttpBase } from "../tools/http.ts";
import { keepLocal } from "../ops/agent-env.ts";
import { AcpDriver, AcpSession, KeptTranscript, type AcpStart } from "./acp.ts";
import type { Events } from "./own-process.ts";
import { expandRoute, profileEnv, profileModel } from "./profiles.ts";
import { cleanEnv, uuid, type OpenOptions, type Profile } from "./runtime.ts";

const INHERITED = new Set([
  "PATH", "PATHEXT", "USER", "LOGNAME", "SHELL", "SYSTEMROOT", "WINDIR", "COMSPEC",
  "TEMP", "TMP", "TMPDIR", "PROGRAMDATA", "LANG", "LANGUAGE", "TZ", "TERM",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "SSH_AUTH_SOCK",
]);
const SESSION_ID = /^[a-zA-Z0-9_-]+$/;
const EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
export const codebuddyHome = (home: string) => join(home, "codebuddy");
export const codebuddyConfig = (home: string) => join(codebuddyHome(home), "config");
export const codebuddyUserHome = (home: string) => join(codebuddyHome(home), "home");
export const codebuddyTranscripts = (home: string) => join(codebuddyHome(home), "sessions");

/// An existing CLI account is borrowed only when its directory is named explicitly in the profile.
function configuredPath(value: string | undefined, fallback: string, name: string): string {
  const picked = value?.trim();
  if (!picked) return fallback;
  const path = picked === "~" ? homedir() : picked.startsWith("~/") || picked.startsWith("~\\") ? join(homedir(), picked.slice(2)) : picked;
  if (!isAbsolute(path)) throw new Error(`${name} must be an absolute path or start with ~/.`);
  return normalize(path);
}

type Directories = { userHome: string; config: string };
const environmentNames = (env: Record<string, string>) => process.platform === "win32"
  ? Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  : env;
const codebuddyProfileEnv = (options: OpenOptions) => environmentNames(expandRoute(profileEnv(options.profile, "codebuddy"), options.route));
const newSessionDirectories = (options: OpenOptions): Directories => {
  const env = codebuddyProfileEnv(options);
  return {
    userHome: configuredPath(env.HOME, codebuddyUserHome(options.profile.home), "HOME"),
    config: configuredPath(env.CODEBUDDY_CONFIG_DIR, codebuddyConfig(options.profile.home), "CODEBUDDY_CONFIG_DIR"),
  };
};

/// A resumed session stays in the CLI configuration where it began, even if the profile changes later.
async function sessionDirectories(options: OpenOptions, configured: Directories): Promise<Directories> {
  if (options.resume === undefined) return configured;
  if (!SESSION_ID.test(options.resume)) throw new Error("invalid CodeBuddy session id");
  const file = await open(join(codebuddyTranscripts(options.profile.home), `${options.resume}.jsonl`), "r");
  try {
    const head = Buffer.alloc(16_384);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const header = JSON.parse(head.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0]!);
    if (header.type !== "session") throw new Error("CodeBuddy transcript has no session header");
    return {
      userHome: configuredPath(header.codebuddyUserHome, codebuddyUserHome(options.profile.home), "HOME"),
      config: configuredPath(header.codebuddyConfig, codebuddyConfig(options.profile.home), "CODEBUDDY_CONFIG_DIR"),
    };
  } finally { await file.close(); }
}

/// Inherit the machine's execution and proxy settings, but not another profile's credentials.
export async function codebuddyEnv(options: OpenOptions): Promise<Record<string, string>> {
  const inherited = environmentNames(Object.fromEntries(Object.entries(cleanEnv([])).filter(([key]) => INHERITED.has(key.toUpperCase()) || /^LC_[A-Z_]+$/i.test(key))));
  const env = environmentNames(keepLocal({ ...inherited, ...codebuddyProfileEnv(options) }));
  const directories = await sessionDirectories(options, newSessionDirectories(options));
  for (const key of Object.keys(env)) {
    if (["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "CODEBUDDY_CONFIG_DIR"].includes(key.toUpperCase())) delete env[key];
  }
  env.HOME = directories.userHome;
  env.USERPROFILE = directories.userHome;
  env.APPDATA = join(directories.userHome, "AppData", "Roaming");
  env.LOCALAPPDATA = join(directories.userHome, "AppData", "Local");
  if (process.platform === "win32") {
    env.HOMEDRIVE = win32.parse(directories.userHome).root.replace(/[\\/]+$/, "");
    env.HOMEPATH = directories.userHome.slice(env.HOMEDRIVE.length);
  }
  env.CODEBUDDY_CONFIG_DIR = directories.config;
  env.STILLFAIL_PEER_HTTP = peerHttpBase(options.mcpUrl);
  return env;
}

export type CodebuddyDriverOptions = { data: string; command?: string };

/// ACP's model inventory, bounded and deduplicated; absent inventory is not a guessed model.
export function codebuddyCatalog(models: any): string[] {
  const result = new Set<string>();
  const take = (value: unknown) => {
    if (typeof value === "string" && value.trim() !== "" && result.size < 50) result.add(value);
  };
  take(models?.currentModelId);
  for (const item of Array.isArray(models?.availableModels) ? models.availableModels : []) take(item?.modelId);
  return [...result];
}

export class CodebuddyDriver extends AcpDriver<CodebuddySession> {
  protected readonly keepsTranscript = true;
  private readonly command: string;

  constructor(options: CodebuddyDriverOptions) {
    super(options.data);
    this.command = options.command ?? "codebuddy";
  }

  runtime(): "codebuddy" { return "codebuddy"; }

  /// Probe only the ACP inventory: it receives no station tools or prompt.
  async models(profile: Profile): Promise<string[]> {
    await mkdir(profile.home, { recursive: true });
    const session = await this.begin({ key: `models-${profile.id}-${uuid()}`, profile, cwd: profile.home, instructions: "", mcpToken: "", mcpUrl: "", route: "model-discovery" }, () => {}, true);
    try { return session.availableModels; }
    finally { await session.dispose(); }
  }

  protected session(options: OpenOptions, events: Events) {
    return new CodebuddySession(this, events, options);
  }

  protected async starting(options: OpenOptions, probe: boolean): Promise<AcpStart> {
    if (options.resume !== undefined && !SESSION_ID.test(options.resume)) throw new Error("invalid CodeBuddy session id");
    const sessions = codebuddyTranscripts(options.profile.home);
    await mkdir(sessions, { recursive: true });
    if (options.resume !== undefined && !(await access(join(sessions, `${options.resume}.jsonl`)).then(() => true, () => false))) {
      throw new Error(`no CodeBuddy session ${options.resume}`);
    }
    const args = ["--acp"];
    const model = probe ? undefined : (options.model ?? profileModel(options.profile));
    if (model !== undefined) args.push("--model", model);
    if (!probe && options.effort !== undefined) {
      if (!EFFORTS.has(options.effort)) throw new Error(`unsupported CodeBuddy reasoning effort: ${options.effort}`);
      args.push("--effort", options.effort);
    }
    const env = await codebuddyEnv(options);
    await mkdir(env.HOME!, { recursive: true });
    if (process.platform === "win32") await Promise.all([mkdir(env.APPDATA!, { recursive: true }), mkdir(env.LOCALAPPDATA!, { recursive: true })]);
    await mkdir(env.CODEBUDDY_CONFIG_DIR!, { recursive: true });
    const entrypoint = env.STILLFAIL_CODEBUDDY_ENTRYPOINT;
    if (entrypoint !== undefined) {
      if (!entrypoint.trim()) throw new Error("STILLFAIL_CODEBUDDY_ENTRYPOINT must be an absolute path or start with ~/.");
      return { command: process.execPath, args: [configuredPath(entrypoint, "", "STILLFAIL_CODEBUDDY_ENTRYPOINT"), ...args], env };
    }
    return { command: this.command, args, env };
  }
}

export class CodebuddySession extends AcpSession {
  private readonly instructions: string;
  private readonly options: OpenOptions;
  availableModels: string[] = [];

  constructor(driver: CodebuddyDriver, events: Events, options: OpenOptions) {
    super(driver, events, new KeptTranscript("codebuddy", codebuddyTranscripts(options.profile.home)));
    this.instructions = options.instructions;
    this.options = options;
    this.model = options.model ?? profileModel(options.profile) ?? null;
  }

  override began(cwd: string) {
    const directories = newSessionDirectories(this.options);
    this.transcript?.keep(this.id(), { type: "session", id: this.id(), cwd, codebuddyConfig: directories.config, codebuddyUserHome: directories.userHome });
  }

  override opened(result: any, resumed = false) {
    super.opened(result, resumed);
    this.availableModels = codebuddyCatalog(result?.models);
  }

  override named(id: string) {
    if (!SESSION_ID.test(id)) throw new Error("invalid CodeBuddy session id");
    super.named(id);
  }

  protected promptText(text: string) {
    return this.instructions
      ? `<stillfail-context>\n${this.instructions}\n\nThe station's tools are on the stillfail MCP server; use chat_post to send messages people can see.\n</stillfail-context>\n\n${text}`
      : text;
  }
}
