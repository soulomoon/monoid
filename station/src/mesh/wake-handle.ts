import { readFile } from "node:fs/promises";

function id(input: string | undefined): string | undefined {
  const value = input?.trim().replace(/^'([^']*)'$/, "$1");
  return value && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value)) ? value : undefined;
}

export function sbxWakeHandle(metadata: string, workspaceEnv?: string, sandboxEnv?: string): string | undefined {
  const values = new Map<string, string>();
  for (const line of metadata.split("\n")) {
    const field = /^\s*(SBX_WORKSPACE_ID|SBX_SANDBOX_ID)\s*=\s*(.*?)\s*$/.exec(line);
    if (field) values.set(field[1]!, field[2]!);
  }
  const workspace = id(workspaceEnv || values.get("SBX_WORKSPACE_ID"));
  const sandbox = id(sandboxEnv || values.get("SBX_SANDBOX_ID"));
  return workspace && sandbox ? `${workspace}:${sandbox}` : undefined;
}

function explicitHandle(raw: string): string | undefined {
  const handle = raw.trim();
  return /^[A-Za-z0-9.:_-]{1,256}$/.test(handle) ? handle : undefined;
}

export function stationWakeHandle(file: string | undefined, serverless: boolean): string | undefined | Promise<string | undefined> {
  const env = process.env;
  if (env.STILLFAIL_HUB_WAKE_HANDLE) return explicitHandle(env.STILLFAIL_HUB_WAKE_HANDLE);
  if (file) return readFile(file, "utf8").then(explicitHandle, () => undefined);
  if (!serverless) return undefined;
  const { SBX_WORKSPACE_ID: workspace, SBX_SANDBOX_ID: sandbox } = env;
  if (workspace && sandbox) return sbxWakeHandle("", workspace, sandbox);
  return readFile("/etc/sbx/env", "utf8").then(
    (metadata) => sbxWakeHandle(metadata, workspace, sandbox),
    () => sbxWakeHandle("", workspace, sandbox),
  );
}
