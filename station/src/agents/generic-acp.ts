import { constants } from "node:fs";
import { link, lstat, mkdir, open, rm, symlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findStationPionBinary } from "../read/mb-reader.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { AcpDriver, AcpRpcError, AcpSession, KeptTranscript, OPEN, mcpServers, type AcpSnapshot, type AcpStart } from "./acp.ts";
import { readBoundedRegularFile } from "./agy.ts";
import { fxContext, hashIn, instructionsHash } from "./fx.ts";
import { acpEnv, acpLocal, acpProgram, acpSpec } from "./generic-acp-profile.ts";
import { acpSessionId, acpSessions, acpSpecDigest, parseAcpSessionId, rawAcpSessionId } from "./generic-acp-id.ts";
import { kiroChoices, kiroOption } from "./kiro.ts";
import type { Events, Replayed } from "./own-process.ts";
import { runnersDir, type RunnerInfo } from "./runner.ts";
import { findRunner, runnerId } from "./process.ts";
import { uuid, type OpenOptions, type Profile } from "./runtime.ts";

type Json = any;
const PROBE_MS = 20_000;
const INSTRUCTIONS_MOST = 65_536;

const digestOf = (options: OpenOptions, program: string, args: string[], env: Record<string, string>) =>
  instructionsHash(JSON.stringify([options.profile.id, program, args, Object.keys(env).sort().map((key) => [key, env[key]]), options.cwd]));
const TUI_BRIDGE = fileURLToPath(import.meta.url.endsWith(".ts") ? new URL("../../assets/agents/claude-tui.mjs", import.meta.url) : new URL("./claude-tui.mjs", import.meta.url));

const nonempty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const n = (v: unknown): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
const thoughtOption = (options: Json) => kiroOption(options, "thought_level") ?? kiroOption(options, "reasoning_effort");

export function acpCatalog(result: Json): { models: string[]; efforts: Record<string, string[]>; current: string | null } {
  const picker = kiroOption(result?.configOptions, "model");
  const current = picker?.currentValue ?? result?.models?.currentModelId;
  const described = Array.isArray(result?.models?.availableModels) ? result.models.availableModels.map((m: Json) => m?.modelId) : [];
  const ids = Array.isArray(result?.models?.availableModelIds) ? result.models.availableModelIds : [];
  const models = [...new Set<unknown>([current, ...(picker === null ? [...described, ...ids] : kiroChoices(picker).map((o) => o.value))])].filter(nonempty);
  const effort = thoughtOption(result?.configOptions);
  return { models, efforts: nonempty(current) && effort !== null ? { [current]: kiroChoices(effort).map((o) => o.value) } : {}, current: nonempty(current) ? current : null };
}

export function acpUsage(answer: Json) {
  const u = answer?.result?.usage;
  if (u === null || typeof u !== "object") return null;
  const usage = {
    inputTokens: n(u.inputTokens),
    outputTokens: n(u.outputTokens),
    cacheReadTokens: n(u.cachedReadTokens ?? u.cacheReadTokens),
    cacheWriteTokens: n(u.cachedWriteTokens ?? u.cacheWriteTokens),
  };
  return Object.values(usage).some((v) => v > 0) ? usage : null;
}

const refused = (error: AcpRpcError) => /mcp|unauthori[sz]ed|forbidden|authenticat|permission|access denied|credential|api[ -]?key|sign[ -]?in|log[ -]?in/i.test(error.message.replace(/^acp session\/[^:]+: /, ""));

function mayTryAnotherMethod(error: unknown): boolean {
  return error instanceof AcpRpcError && !refused(error) &&
    (error.rpcError.code === -32601 || /(?:session.*(?:not found|unknown|expired|unsupported)|(?:unknown|missing) session)/i.test(error.message));
}

async function toolServers(url: string, token: string, http: boolean) {
  if (http) return mcpServers(url, token);
  const bridge = await findStationPionBinary();
  const command = bridge ?? process.execPath;
  const args = bridge !== null ? ["mcp-stdio", url] : [TUI_BRIDGE, "mcp", url];
  return [{ name: "stillfail", command, args, env: [{ name: "STILLFAIL_MCP_TOKEN", value: token }] }];
}

async function privateDir(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error("ACP transcript directory is not a directory");
}

export type AcpProbe = ReturnType<typeof acpCatalog> & { name: string };

export class GenericAcpDriver extends AcpDriver<GenericAcpSession> {
  protected readonly keepsTranscript = true;

  runtime(): "acp" { return "acp"; }

  protected override async start(session: GenericAcpSession, options: OpenOptions, program: string, args: string[], env: Record<string, string>) {
    await super.start(session, options, program, args, env);
    const id = session.runner();
    if (id === undefined) throw new Error("ACP runner did not start");
    try {
      const info = await findRunner(this.data, id);
      if (info === undefined) throw new Error("ACP runner did not publish its identity");
      await writePrivateSoon(join(runnersDir(this.data), `${id}.who`), JSON.stringify({ runner: info.runner, digest: digestOf(options, program, args, env) }));
    } catch (error) {
      await session.dispose();
      throw error;
    }
  }

  override async adopt(options: OpenOptions, snapshot: unknown | null, events: Events) {
    if (options.textOnly || options.noLocalTools || !acpLocal(options.profile)) throw new Error("ACP profile cannot be adopted");
    const handed = snapshot as AcpSnapshot | null;
    // Takeover precedes opening the new MCP door. Its launcher rebinds the old address, and toolsAt checks it afterward.
    if (options.mcpUrl === "" && typeof handed?.tools === "string") options = { ...options, mcpUrl: handed.tools };
    const id = handed?.runner ?? runnerId("acp", options.key);
    const info = await findRunner(this.data, id);
    let who: { runner: number; digest: string } | null = null;
    try {
      const text = await readBoundedRegularFile(join(runnersDir(this.data), `${id}.who`), 4096);
      if (text !== null) who = JSON.parse(text);
    } catch {}
    const spec = acpSpec(options.profile.acp)!;
    if (info === undefined || who?.runner !== info.runner || who.digest !== digestOf(options, acpProgram(spec), spec.args, acpEnv(options))) {
      throw new Error("ACP runner no longer matches the profile command or environment");
    }
    return super.adopt(options, snapshot, events);
  }

  async probe(profile: Profile): Promise<AcpProbe> {
    const session = await this.begin({
      key: `probe-${profile.id}-${uuid()}`, profile, cwd: profile.home, instructions: "",
      mcpToken: "", mcpUrl: "", route: "check", signal: AbortSignal.timeout(PROBE_MS),
    }, () => {}, true);
    try {
      return { ...session.catalog, name: session.agentName ?? basename(profile.acp!.command.replaceAll("\\", "/")) };
    } finally {
      await session.dispose();
    }
  }

  protected session(options: OpenOptions, events: Events) { return new GenericAcpSession(this, events, options); }

  protected async starting(options: OpenOptions, probe: boolean): Promise<AcpStart> {
    if (options.textOnly || options.noLocalTools) throw new Error(tr(stationLang(), "station.profile.acpRestrictedRefused"));
    if (!acpLocal(options.profile)) throw new Error(tr(stationLang(), "station.profile.acpInvalidCommand"));
    const spec = acpSpec(options.profile.acp)!;
    await privateDir(join(options.profile.home, "acp"));
    if (!probe) {
      await privateDir(acpSessions(options.profile.home));
      await privateDir(join(this.data, "transcripts", "acp"));
    }
    return { command: acpProgram(spec), args: spec.args, env: acpEnv(options), ...(probe ? { initializeTimeoutMs: PROBE_MS } : {}) };
  }

  protected async initialized(session: GenericAcpSession, answer: Json) {
    const result = answer?.result;
    if (result?.protocolVersion !== 1) throw new Error("ACP harness did not negotiate protocol version 1");
    const agent = result.agentInfo;
    session.agentName = nonempty(agent?.title) ? agent.title : nonempty(agent?.name) ? agent.name : null;
    session.agentVersion = nonempty(agent?.version) ? agent.version : null;
    session.capabilities = result.agentCapabilities;
  }

  protected async openSession(session: GenericAcpSession, options: OpenOptions, _start: AcpStart, probe: boolean) {
    const caps = session.capabilities;
    const transport = probe || options.mcpUrl === "" ? [] : await toolServers(options.mcpUrl, options.mcpToken, caps?.mcpCapabilities?.http === true);
    const opening = { cwd: options.cwd, mcpServers: transport };
    const spec = acpSpecDigest(acpSpec(options.profile.acp)!, options.profile.env);
    const resume = options.resume;
    const raw = resume === undefined ? null : await rawAcpSessionId(resume, options.profile.id, options.profile.home, spec);
    if (resume !== undefined && raw !== null) {
      session.restoreId(resume, raw);
      const methods = [
        ...(caps?.sessionCapabilities?.resume != null && caps.sessionCapabilities.resume !== false ? ["session/resume"] : []),
        ...(caps?.loadSession === true ? ["session/load"] : []),
      ];
      for (const method of methods) {
        try {
          const reply = await session.request(OPEN, method, { sessionId: raw, ...opening });
          await session.loadInstructionsNote();
          session.opened(reply.result);
          return;
        } catch (error) {
          if (!mayTryAnotherMethod(error)) throw error;
        }
      }
    }
    const append = !probe && options.instructions !== "" && Buffer.byteLength(options.instructions) <= INSTRUCTIONS_MOST &&
      caps?.sessionCapabilities?.systemPrompt != null && caps.sessionCapabilities.systemPrompt !== false;
    let reply: Json;
    let appended = append;
    if (append) {
      try {
        reply = await session.request(OPEN, "session/new", {
          ...opening, systemPrompt: { mode: "append", content: [{ type: "text", text: options.instructions }] },
        });
      } catch (error) {
        if (!(error instanceof AcpRpcError) || error.rpcError.code !== -32602 || refused(error)) throw error;
        appended = false;
        reply = await session.request(OPEN, "session/new", opening);
      }
    } else reply = await session.request(OPEN, "session/new", opening);
    const id = reply?.result?.sessionId;
    if (typeof id !== "string" || id === "") throw new Error("ACP harness did not name a session");
    await session.create(id, options.cwd, probe ? null : join(this.data, "transcripts", "acp"), appended, spec);
    session.opened(reply.result);
  }

  protected async ready(session: GenericAcpSession, options: OpenOptions, probe: boolean) {
    if (!probe && options.model) await session.selectModel(options.model, options.effort);
  }

  protected handedOver(options: OpenOptions, snapshot: Json, _info: RunnerInfo, events: Events) {
    const session = this.session(options, events);
    const id = parseAcpSessionId(snapshot.id);
    if (id === null || id.profile !== options.profile.id || typeof snapshot.acpSessionId !== "string" ||
        acpSessionId(id.uuid, id.profile, snapshot.acpSessionId) !== snapshot.id) throw new Error("ACP handover identity does not match the profile");
    session.restoreId(snapshot.id, snapshot.acpSessionId);
    session.handed({ ...snapshot, id: snapshot.acpSessionId } as AcpSnapshot);
    return session;
  }

  protected async crashed(options: OpenOptions, replayed: Replayed, _info: RunnerInfo, events: Events) {
    if (options.resume === undefined) throw new Error("ACP runner has no persisted session identity");
    const raw = await rawAcpSessionId(options.resume, options.profile.id, options.profile.home);
    if (replayed.session && replayed.session !== raw) throw new Error("ACP runner belongs to a different session");
    const session = this.session(options, events);
    session.restoreId(options.resume, raw);
    await session.loadInstructionsNote();
    session.replayed(replayed, raw);
    session.toolsUrl = options.mcpUrl || null;
    return session;
  }

  protected override replaying() { return {}; }
}

class GenericAcpSession extends AcpSession {
  agentName: string | null = null;
  agentVersion: string | null = null;
  capabilities: Json;
  configOptions: Json[] | null = null;
  models: Json;
  catalog = acpCatalog(null);
  private composite = "";
  private fileId = "";
  private instructionsDue: boolean;
  private readonly hash: string;
  private context = { used: 0, size: 0 };

  private readonly options: OpenOptions;

  constructor(driver: GenericAcpDriver, events: Events, options: OpenOptions) {
    super(driver, events, new KeptTranscript("acp", acpSessions(options.profile.home), () => this.fileId));
    this.options = options;
    this.model = options.model ?? null;
    this.instructionsDue = options.instructions !== "";
    this.hash = instructionsHash(options.instructions);
  }

  override id() { return this.composite; }
  runtimeVersion() { return this.agentVersion; }

  restoreId(id: string, raw: string) {
    this.composite = id;
    this.fileId = parseAcpSessionId(id)!.uuid;
    this.named(raw);
  }

  async create(raw: string, cwd: string, shared: string | null, appended: boolean, spec: string) {
    const local = uuid();
    const id = acpSessionId(local, this.options.profile.id, raw);
    if (shared !== null) {
      const dir = acpSessions(this.options.profile.home);
      const path = join(dir, `${local}.jsonl`);
      const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      const alias = join(shared, `${local}.jsonl`);
      try {
        try {
          await file.writeFile(JSON.stringify({ type: "session", id, cwd, acpSpec: spec, ...(Buffer.byteLength(raw) > 256 ? { acpSessionId: raw } : {}) }) + "\n");
        } finally {
          await file.close();
        }
        await link(path, alias).catch(async (e: NodeJS.ErrnoException) => {
          if (e.code !== "EXDEV") throw e;
          await symlink(resolve(path), alias, "file");
        });
      } catch (error) {
        await rm(path, { force: true });
        throw error;
      }
    }
    this.restoreId(id, raw);
    if (appended) await this.noteInstructions();
  }

  private instructionPath() { return join(acpSessions(this.options.profile.home), `${this.fileId}.instructions`); }

  async loadInstructionsNote() {
    const note = await readBoundedRegularFile(this.instructionPath(), 128);
    const noted = note === null ? null : hashIn(note);
    this.instructionsDue = this.options.instructions !== "" && noted !== this.hash;
  }

  private async noteInstructions() {
    this.instructionsDue = false;
    await writePrivateSoon(this.instructionPath(), this.hash + "\n").catch(() => {});
  }

  private absorb(result: Json) {
    if (Array.isArray(result?.configOptions)) this.configOptions = result.configOptions;
    if (result?.models && typeof result.models === "object") this.models = result.models;
    this.catalog = acpCatalog({ configOptions: this.configOptions, models: this.models });
    if (this.catalog.current !== null) this.model = this.catalog.current;
  }

  override opened(result: Json, resumed = false) {
    this.absorb(result);
    super.opened(result, resumed);
  }

  protected override heard(line: string) {
    try {
      const msg = JSON.parse(line);
      if (msg?.method === undefined) this.absorb(msg?.result);
      else if (msg.method === "session/update" && msg.params?.sessionId === this.sessionId && msg.params.update?.sessionUpdate === "config_option_update") {
        this.absorb(msg.params.update);
      }
    } catch {}
    super.heard(line);
  }

  async selectModel(model: string, effort: string | undefined) {
    const sessionId = this.sessionId;
    const picker = kiroOption(this.configOptions, "model");
    if (model !== this.catalog.current) {
      if (picker === null) await this.request(`model:${uuid()}`, "session/set_model", { sessionId, modelId: model });
      else this.absorb((await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: picker.id, value: model })).result);
    }
    this.model = model;
    const thought = thoughtOption(this.configOptions);
    if (effort && thought !== null && effort !== thought.currentValue && kiroChoices(thought).some((o) => o.value === effort)) {
      await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: thought.id, value: effort });
    }
  }

  protected override updated(update: Json) {
    if (update?.sessionUpdate !== "usage_update") return;
    this.context = { used: n(update.used) || this.context.used, size: n(update.size) || this.context.size };
  }

  protected override ending(id: string, answer: Json) {
    const usage = acpUsage(answer);
    if (usage === null) return;
    this.transcript?.keep(this.sessionId, {
      type: "usage", run: id.slice(id.indexOf(":") + 1), model: this.model, usage, calls: 1,
      context: this.context.used, window: this.context.size,
    });
  }

  override async prompt(text: string, options?: { resend?: boolean }) {
    const pending = this.instructionsDue;
    await super.prompt(pending ? fxContext(this.options.instructions, text) : text, options);
    if (pending) await this.noteInstructions();
  }

  override snapshot(): AcpSnapshot {
    return { ...super.snapshot(), id: this.composite };
  }

  protected override kept() {
    return {
      acpSessionId: this.sessionId, availableModels: this.catalog.models, currentModelId: this.catalog.current,
      configOptions: this.configOptions, context: this.context, instructionsDue: this.instructionsDue,
      agentVersion: this.agentVersion, agentCapabilities: this.capabilities, instructionsHash: this.hash,
    };
  }

  protected override taken(snapshot: Json) {
    this.context = { used: n(snapshot.context?.used), size: n(snapshot.context?.size) };
    this.agentVersion = nonempty(snapshot.agentVersion) ? snapshot.agentVersion : null;
    this.capabilities = snapshot.agentCapabilities;
    this.instructionsDue = this.options.instructions !== "" && (snapshot.instructionsHash !== this.hash || snapshot.instructionsDue !== false);
    this.absorb({ configOptions: snapshot.configOptions, models: { availableModelIds: snapshot.availableModels, currentModelId: snapshot.currentModelId } });
  }
}
