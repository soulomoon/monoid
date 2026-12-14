// Construct each binding from the admitted profile. Only the runtime's
// non-secret acknowledgement can cross a handover.
import { join } from "node:path";
import { wall } from "../ops/fibers.ts";
import { facts } from "../accounts/catalog.ts";
import { mcpSocket } from "../tools/http.ts";
import { isUnixSocketListening } from "./agy.ts";
import { accessKind, apiSource, expandRoute, keyFile, piRoute, profileModel, profileVia, type ProfileAccess } from "./profiles.ts";
import { externalCredentialLease, hotReloadableCredentialLease, uuid, type OpenOptions, type Profile } from "./runtime.ts";

export type MarSubscription = (profile: Profile) => Promise<{ expiresAt: number; account?: string }>;

async function provider(p: Profile, route: string, subscription?: MarSubscription) {
  const access = p.access as ProfileAccess | undefined;
  const kind = accessKind(p);
  if (kind === "subscription") {
    if (p.runtime !== "codex" || !subscription) throw new Error("MAR requires a Codex subscription");
    const grant = await subscription(p).catch(() => { throw new Error("MAR sign-in unavailable"); });
    if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= wall.now()) throw new Error("MAR sign-in expired");
    const headers: Record<string, string> = {};
    if (grant.account) headers["ChatGPT-Account-Id"] = grant.account;
    return {
      protocol: "openai_codex_responses", base_url: "https://chatgpt.com/backend-api/codex",
      auth: { kind: "key_file", path: join(p.home, "mar-codex.token") }, headers, grantExpiresAt: grant.expiresAt,
    };
  }
  const source = kind === "api-provider" ? apiSource(profileVia(p)) : undefined;
  if (source?.[0].id === "google-vertex") throw new Error("MAR requires a compatible inference endpoint");
  const file = keyFile(p);
  if (file) {
    const url = source?.[1].anthropic;
    if (!url) throw new Error("MAR requires the Kimi Code endpoint");
    return { protocol: "anthropic_messages", base_url: url, auth: { kind: "key_file", path: file } };
  }
  const endpoint = piRoute(p);
  if (!endpoint) throw new Error("MAR requires a supported profile");
  const protocol = { "anthropic-messages": "anthropic_messages", "openai-completions": "openai_chat_completions", "openai-responses": "openai_responses" }[endpoint.api];
  const base_url = endpoint.baseURL;
  const key = access?.key;
  if (source?.[0].served && (!access?.endpoint || !/^http:\/\/127\.0\.0\.1:[1-9]\d*(?:\/|$)/.test(base_url))) throw new Error("MAR model server is not ready");
  if (!key && !source?.[0].keyOptional) throw new Error("MAR requires a profile key");
  const api = protocol === "anthropic_messages" && (kind === "anthropic-api" || source?.[0].auth === "apiKey");
  return {
    protocol, base_url,
    auth: key ? { kind: api ? "api_key" : "bearer", value: key } : { kind: "none" },
    headers: endpoint.headers ? expandRoute(endpoint.headers, route) : {},
  };
}

export async function marBinding(data: string, o: OpenOptions, subscription?: MarSubscription) {
  const model = o.model ?? profileModel(o.profile);
  const entry = model ? facts(model) : null;
  const context = entry?.context ?? o.context ?? 128000;
  const cap = Math.min(o.context ?? context, context);
  const output = entry?.output ?? (cap <= 8192 ? Math.floor(cap / 2) : 8192);
  if (!model || !context || !output || !Number.isSafeInteger(context) || !Number.isSafeInteger(output) || output <= 0 || output >= context) {
    throw new Error("MAR requires a model with known context and output limits");
  }
  if (!Number.isSafeInteger(cap) || cap <= output) throw new Error("MAR context cap must exceed the output limit");
  // Only the station schedules renewals. MAR reads the current file on each request.
  const { grantExpiresAt, ...p } = await provider(o.profile, o.route, subscription);
  const lease = p.auth.kind === "key_file"
    ? hotReloadableCredentialLease(o.profile.id, null)
    : externalCredentialLease(o.profile.id);
  const execution = {
    ...p, profile_id: o.profile.id, model, execution_revision: uuid(),
    limits: { context_window: context, max_output_tokens: output },
    thinking: !o.effort || o.effort === "off" ? { mode: "off" } : { mode: "effort", value: o.effort },
    capabilities: { image: entry?.input?.includes("image") === true, streaming: true },
  };
  const mcp_servers = [];
  if (!o.textOnly) {
    if (!o.mcpToken) throw new Error("MAR requires the station tools");
    const unix_sock = mcpSocket(data);
    const local = await isUnixSocketListening(unix_sock);
    if (!local && !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(o.mcpUrl)) throw new Error("MAR requires local station tools");
    mcp_servers.push({ name: "stillfail", token: o.mcpToken, ...(local ? { unix_sock, path: "/mcp" } : { url: o.mcpUrl }) });
  }
  return {
    lease, grantExpiresAt,
    params: {
      execution, context_cap: cap, system_prompt: o.instructions, end_confirmation: false, mcp_servers,
      text_only: !!o.textOnly, no_local_tools: !!o.noLocalTools, host_isolated: !!o.hostIsolated,
      subtask: false, deny_speaks: false,
    },
  };
}
