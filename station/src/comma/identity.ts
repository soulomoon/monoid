// What kind of Comma a connect talks to (Comma for Teams vs personal Comma) and its target place (organization/swarm or
// workspace), learned from Salix's `connected` handshake frame and kept in config.json.
type Json = any;

export type CommaProduct = "cft" | "personal";

export type CommaPeerInfo = {
  product: CommaProduct | null;
  tenantName: string | null;
  groupName: string | null;
};

const nonEmpty = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed === "" ? null : trimmed;
};

export function commaProductOf(v: unknown): CommaProduct | null {
  if (v === "cft") return "cft";
  if (v === "personal" || v === "comma") return "personal";
  return null;
}

/// Infers whether a Comma connect targets Comma for Teams or personal Comma from the `connected` handshake frame.
/// Prefers the explicit `product` field (`"cft"` | `"comma"`), falling back to `owner_user_id` for older Salix servers
/// where personal Comma installs always set `owner_user_id` and CFT connects leave it null.
export function commaProductFromFrame(frame: Json): CommaProduct | null {
  if (frame === null || typeof frame !== "object") return null;
  const explicit = commaProductOf(frame.product);
  if (explicit !== null) return explicit;
  if (typeof frame.owner_user_id === "string" && frame.owner_user_id.trim() !== "") return "personal";
  if ("owner_user_id" in frame && frame.owner_user_id === null) return "cft";
  return null;
}

export function commaPeerFromFrame(frame: Json): CommaPeerInfo {
  return {
    product: commaProductFromFrame(frame),
    tenantName: nonEmpty(frame?.tenant_name),
    groupName: nonEmpty(frame?.group_name),
  };
}

export function commaPeerFromConfig(comma: Json): CommaPeerInfo {
  return {
    product: commaProductOf(comma?.product),
    tenantName: nonEmpty(comma?.tenantName),
    groupName: nonEmpty(comma?.groupName),
  };
}

const isGenericPersonalGroup = (s: string): boolean => {
  const lower = s.toLowerCase();
  return lower === "default" || lower === "comma";
};

const isGenericPersonalTenant = (s: string): boolean => s.toLowerCase() === "comma";

/// Formats the secondary place label (`team`) shown beside a Comma connect's name:
/// - CFT: `<org> / <swarm>` when both are present and distinct, else whichever is non-empty.
/// - Personal Comma: workspace/tenant name (skipping generic placeholders like "Default" / "Comma").
export function commaTeamLabel(
  product: CommaProduct | null,
  tenantName: string | null,
  groupName: string | null,
): string | null {
  const t = nonEmpty(tenantName);
  const g = nonEmpty(groupName);
  if (product === "cft") {
    if (t !== null && g !== null && t.toLowerCase() !== g.toLowerCase()) return `${t} / ${g}`;
    return g ?? t;
  }
  if (product === "personal") {
    const cleanT = t !== null && !isGenericPersonalTenant(t) ? t : null;
    const cleanG = g !== null && !isGenericPersonalGroup(g) ? g : null;
    if (cleanT !== null && cleanG !== null && cleanT.toLowerCase() !== cleanG.toLowerCase()) return `${cleanT} / ${cleanG}`;
    return cleanT ?? cleanG;
  }
  if (t !== null && g !== null && t.toLowerCase() !== g.toLowerCase()) return `${t} / ${g}`;
  return t ?? g;
}

/// Fallback connect display name when a client does not localize `comma.product` itself.
export function commaDisplayName(product: CommaProduct | null): string {
  if (product === "cft") return "Comma for Teams";
  if (product === "personal") return "Personal Comma";
  return "Comma";
}
