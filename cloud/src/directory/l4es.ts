import { nowSeconds } from "../auth";
import type { WorkspaceL4es } from "../types";
import type { DirectoryDb } from "./db";
import type { Row } from "./types";

export const L4ES_SUMMARY_COLUMNS = "l4es_url AS url, l4es_org_id AS org_id, l4es_org_name AS org_name, token_prefix, updated_at";

export function workspaceL4es(row: Row | null | undefined): WorkspaceL4es | null {
  return row ? {
    url: row.url as string,
    org_id: row.org_id as number,
    org_name: row.org_name as string,
    token_prefix: row.token_prefix as string,
    updated_at: row.updated_at as number,
  } : null;
}

export function readWorkspaceL4es(db: DirectoryDb, workspace: string): WorkspaceL4es | null {
  return workspaceL4es(db.one(`SELECT ${L4ES_SUMMARY_COLUMNS} FROM workspace_l4es WHERE workspace = ?`, workspace));
}

export function putWorkspaceL4es(db: DirectoryDb, workspace: string, sub: string, verified: {
  url: string; org_id: number; org_name: string; wake_token: string;
}): WorkspaceL4es {
  const { wake_token, ...organization } = verified;
  const summary = { ...organization, token_prefix: wake_token.slice(0, Math.min(14, wake_token.length - 1)), updated_at: nowSeconds() };
  db.run(`INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, wake_token, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace) DO UPDATE SET l4es_url = excluded.l4es_url, l4es_org_id = excluded.l4es_org_id,
    l4es_org_name = excluded.l4es_org_name, token_prefix = excluded.token_prefix, wake_token = excluded.wake_token,
    updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    workspace, summary.url, summary.org_id, summary.org_name, summary.token_prefix, wake_token, summary.updated_at, sub);
  return summary;
}
