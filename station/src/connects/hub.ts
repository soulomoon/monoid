import { stat } from "node:fs/promises";
import { runtimeKind } from "../agents/runtime.ts";
import { Refused } from "../api/request.ts";
import { withBytes } from "../mesh/bus.ts";
import { fileBytes, oneBytes } from "../mesh/files.ts";
import type { HubClient } from "../mesh/hub-client.ts";
import { CONNECTOR_FILE_MAX } from "../mesh/hub-connector-streams.ts";
import { HUB_PEER } from "../mesh/hub-protocol.ts";
import { mime } from "../read/sessions.ts";
import type { ThreadRef } from "../sessions/chat.ts";
import type { Attachment } from "../store/rows.ts";
import type { NameBook } from "./names.ts";
import { type Described, type Known, RemoteSurface } from "./remote.ts";

type ConnectorConfig = Record<string, any>;

export function hubConfigFromStation(entry: ConnectorConfig, here: string): ConnectorConfig {
  const kind = entry.kind ?? "slack";
  const { appToken, botToken, appId, appSecret, domain, botName, botImage, team, threads, directThreads } = entry[kind] ?? {};
  const settings = kind === "slack" ? { botName, botImage, team } : { threads, directThreads };
  return {
    kind: kind === "feishu" && domain === "lark" ? "lark" : kind,
    enabled: false,
    credentials: kind === "slack" ? { appToken, botToken } : { appId, appSecret },
    settings,
    bind: entry.bind,
    mode: entry.mode ?? "multi-session",
    requireMention: entry.requireMention !== false,
    autoStation: entry.autoStation === true,
    allowlist: entry.stations ?? [entry.station ?? here],
  };
}

export function stationConfigFromHub(raw: ConnectorConfig | null, id: string, workspace: string): ConnectorConfig {
  if (raw == null || !["slack", "feishu", "lark"].includes(raw.kind) || !runtimeKind(raw.bind?.runtime) || raw.enabled !== false) {
    throw new Refused(400, "Export the stopped Hub connector before importing it");
  }
  const kind = raw.kind === "slack" ? "slack" : "feishu";
  const credentials = raw.credentials ?? {};
  const nonempty = (value: unknown) => typeof value === "string" && value.length > 0;
  const settings = raw.settings ?? {};
  const own = kind === "slack"
    ? { appToken: credentials.appToken, botToken: credentials.botToken, botName: settings.botName, botImage: settings.botImage }
    : { appId: credentials.appId, appSecret: credentials.appSecret, domain: raw.kind === "lark" ? "lark" : "feishu", threads: settings.threads === true, directThreads: settings.directThreads === true };
  const required = kind === "slack" ? [credentials.appToken, credentials.botToken] : [credentials.appId, credentials.appSecret];
  if (!required.every(nonempty)) throw new Refused(400, "The Hub connector export is missing its credentials");
  return {
    id, workspace, kind, enabled: true, [kind]: own,
    bind: { runtime: raw.bind.runtime, model: raw.bind.model, effort: raw.bind.effort },
    mode: raw.mode === "single-session" ? "single-session" : "multi-session",
    requireMention: raw.requireMention !== false,
    ...(raw.autoStation === true ? { autoStation: true } : {}),
    ...(Array.isArray(raw.allowlist) && raw.allowlist.every((id: unknown) => typeof id === "string") ? { stations: raw.allowlist } : {}),
  };
}

export class HubConnectSurface extends RemoteSurface {
  readonly #link: () => HubClient;

  constructor(id: string, known: Known, described: Described, link: () => HubClient, names: NameBook | null) {
    super(id, known, HUB_PEER, described, async (_station, request) => {
      const client = link();
      const { workspace, op, args } = request;
      const connectId = known.id;
      if (op === "download" || (op === "api" && described.kind === "feishu")) {
        const { meta, bytes } = await client.connectorStreams.open(workspace, connectId, op, args);
        if (typeof meta.error === "string") throw new Error(meta.error);
        const answer = { result: meta };
        return op === "download" || "feishuFile" in meta ? withBytes(answer, oneBytes(bytes)) : answer;
      }
      const answer = await client.connector({ type: "connect.call", workspace, connectId, method: op, params: args });
      return { result: answer.result };
    }, names);
    this.#link = link;
  }

  protected override async uploadFiles(files: Attachment[], channel: string): Promise<unknown[]> {
    const refs: unknown[] = [];
    for (const file of files) {
      const { size } = await stat(file.path);
      if (size > CONNECTOR_FILE_MAX) throw new Error("The Hub connector file exceeds 50 MB");
      const { meta } = await this.#link().connectorStreams.open(this.described.workspace, this.known.id, "upload",
        [{ name: file.name, mime: mime(file.name), size, channel }], fileBytes(file.path, 0, size));
      if (typeof meta.error === "string") throw new Error(meta.error);
      refs.push(meta);
    }
    return refs;
  }

  override async begin(channel: string, text: string, title?: string, files?: Attachment[], card?: unknown): Promise<{ thread: ThreadRef; ts: string }> {
    const result = await super.begin(channel, text, title, files, card);
    const client = this.#link();
    if (typeof result?.thread?.channel !== "string" || typeof result.thread.threadTs !== "string" || typeof result.ts !== "string") {
      throw new Error("The Hub connector returned no thread after posting");
    }
    const route = { type: "connect.route" as const, workspace: this.described.workspace, connectId: this.known.id,
      channel: result.thread.channel, threadTs: result.thread.threadTs };
    try {
      await client.connector({ ...route, station: client.station, expectedRev: 0 });
    } catch (error) {
      const current = await client.connector({ ...route, read: true });
      if (current.station !== client.station) throw error;
    }
    return result;
  }

  async moveRoute(channel: string, threadTs: string, station: string): Promise<void> {
    const client = this.#link();
    const route = { type: "connect.route" as const, workspace: this.described.workspace, connectId: this.known.id, channel, threadTs };
    const current = await client.connector({ ...route, read: true });
    if (current.found === true && current.station === station) return;
    if (current.found !== true || current.station !== client.station) throw new Error("This station no longer owns the Hub connector thread");
    try {
      await client.connector({ ...route, station, expectedRev: current.revision });
    } catch (error) {
      if ((await client.connector({ ...route, read: true })).station !== station) throw error;
    }
  }
}
