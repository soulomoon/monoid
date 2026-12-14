// Workspace-wide settings shared across a workspace's stations and members (api/routes/workspace-settings.ts and
// views/workspace-settings.ts): each device carries the newest record for a workspace to that workspace's stations,
// as progress-prefs.ts does per person. Pure.
import { RecordRefusal, canonical } from "./preset-records.ts";

/// Workspace-wide switches carried across a workspace's stations and devices.
export type WorkspaceSettingsChoice = {
  /// Experimental: send Antigravity (`agy`) chat messages as temporary pasted-text files read by the agent.
  agyFileInput: boolean;
};

/// A workspace's settings as kept: `at` when changed, `rev` strictly above what it replaced so the latest change wins.
export type WorkspaceSettings = WorkspaceSettingsChoice & { rev: number; at: number };

export const WORKSPACE_SETTINGS_DEFAULT: WorkspaceSettingsChoice = Object.freeze({ agyFileInput: false });

const count = (v: unknown, least: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= least;

/// A record as a device or station sends it, checked: throws a RecordRefusal saying what is wrong.
export function workspaceSettingsOf(raw: unknown): WorkspaceSettings {
  const v = raw as Partial<WorkspaceSettings> | null | undefined;
  if (v === null || typeof v !== "object") throw new RecordRefusal("workspaceSettings: {agyFileInput, rev, at}");
  if (typeof v.agyFileInput !== "boolean") throw new RecordRefusal("workspaceSettings: agyFileInput is a boolean");
  if (!count(v.rev, 1) || !count(v.at, 0)) throw new RecordRefusal("workspaceSettings: rev and at are whole numbers");
  return { agyFileInput: v.agyFileInput, rev: v.rev, at: v.at };
}

/// The newer of two records: higher `rev`, then later `at`, then one order for all.
export function newerWorkspaceSettings(a: WorkspaceSettings, b: WorkspaceSettings): WorkspaceSettings {
  if (a.rev !== b.rev) return a.rev > b.rev ? a : b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}
