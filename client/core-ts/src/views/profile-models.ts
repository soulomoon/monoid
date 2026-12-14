// The account's model panel reads one catalog page at a time. Model IDs stay the same as their enabled state changes.
import * as present from "../present.ts";
import { exactModelKey, modelNames } from "../profile-model-edits.ts";
import * as model from "../shapes/model.ts";
import { get, isObject, toJsonBytes, utf8 } from "../util.ts";

const PAGE_ITEMS_BYTES = 23 * 1024;
type Row = { id: string; name: string; maker: string; series: string; named: boolean; added: boolean; disabled: boolean; saving: boolean };

export function profileModelsPage(raw: unknown, overview: unknown, cursor: number) {
  const profile = present.profile(raw);
  const makers = get(overview, "modelMakers");
  const allowlist = profile.modelPolicy === "allowlist";
  const keyOf = allowlist ? exactModelKey : model.key;
  const from = (v: unknown) => new Set(modelNames(v).map(keyOf));
  const named = from(profile.named);
  const added = from(profile.added);
  const disabled = from(profile.disabledModels);
  const saving = from(profile.modelsSaving);
  const catalog = new Map<string, string>();
  const available = from(profile.available);
  let enabledCount = 0;
  // Prefer the spelling reported by discovery so a toggle cannot change a row's ID or move it to another page.
  for (const id of [...modelNames(get(profile.check, "models")), ...modelNames(profile.named), ...modelNames(profile.available)]) {
    const key = keyOf(id);
    if (!catalog.has(key) && (available.has(key) || named.has(key))) {
      catalog.set(key, id);
      if (cursor === 0 && !disabled.has(key)) enabledCount++;
    }
  }
  const series: { name: string; models: string[] }[] = present.series([...catalog.values()].sort());
  const items: Row[] = [];
  let index = 0;
  let bytes = 0;
  let nextCursor: string | undefined;
  page:
  for (const group of series) {
    for (const id of group.models) {
      if (index < cursor) {
        index++;
        continue;
      }
      const key = keyOf(id);
      const said = get(makers, id) ?? get(makers, model.devinFusionLead(id) ?? id);
      const row: Row = {
        id, name: model.name(id), maker: String(get(present.maker(id, said), "id") ?? ""), series: group.name,
        named: named.has(key), added: added.has(key), disabled: disabled.has(key), saving: saving.has(key),
      };
      // Reserve all four boolean values at their largest size. Saving or toggling never moves a page boundary.
      const size = toJsonBytes({ ...row, named: false, added: false, disabled: false, saving: false }).length + 1;
      if (items.length > 0 && bytes + size > PAGE_ITEMS_BYTES) {
        nextCursor = String(index);
        break page;
      }
      items.push(row);
      bytes += size;
      index++;
    }
  }
  return {
    state: "fresh",
    items,
    ...(cursor === 0 ? { enabledCount, totalCount: catalog.size } : {}),
    ...(nextCursor === undefined ? {} : { nextCursor }),
    hasMore: nextCursor !== undefined,
    ...(get(overview, "profileModelPolicy") === true ? { profileModelPolicy: true } : {}),
    ...(allowlist ? { modelPolicy: "allowlist" } : {}),
    profileModelDelta: get(overview, "profileModelDelta") === true,
    profileDisabledModels: get(overview, "profileDisabledModels") === true,
    modelsReading: profile.modelsReading === true,
    modelsSaving: Array.isArray(profile.modelsSaving),
  };
}

const DETAIL_BYTES = 8192;
const DETAIL_IDS = new Set([
  "v", "state", "key", "cursor", "station", "stationId", "id", "profileId", "group", "role", "cut", "host", "users", "allow",
  "usedBy", "workspaces", "withheld", "runtime", "kind", "url", "session",
]);

function detailText(value: unknown, budget: number): unknown {
  if (typeof value === "string") {
    if (utf8(value).length <= budget) return value;
    let text = "";
    let used = 0;
    for (const ch of value) {
      used += utf8(ch).length;
      if (used > budget) break;
      text += ch;
    }
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => detailText(item, budget));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, DETAIL_IDS.has(k) && !isObject(v) ? v : detailText(v, budget)]));
}

/// After shaping out the catalog, retain the account identity even when other account details exceed the frame budget.
export function boundedProfileDetail(value: Record<string, unknown>, memberStart: number): Record<string, unknown> {
  const over = (v: unknown) => toJsonBytes(v).length > DETAIL_BYTES;
  if (!over(value)) return value;
  const next = { ...value };
  if (isObject(next.account) && Array.isArray(next.account.items)) {
    const account = { ...next.account, items: [...next.account.items] };
    next.account = account;
    while (account.items.length > 1 && over(next)) {
      account.items = account.items.slice(0, Math.floor(account.items.length / 2));
      Object.assign(account, { cursor: String(memberStart + account.items.length - 1), cut: true });
    }
  }
  if (!over(next)) return next;
  if (isObject(next.acp)) {
    delete next.acp;
    next.cut = [...modelNames(next.cut), "acp"];
    if (!over(next)) return next;
  }
  let shaped: Record<string, unknown> & { cut: string[] } = { ...detailText(next, 256) as Record<string, unknown>, cut: [...modelNames(next.cut), "text"] };
  if (!over(shaped)) return shaped;
  shaped = detailText(shaped, 32) as typeof shaped;
  if (!over(shaped) || !isObject(shaped.profile)) return shaped;
  const profile = { ...shaped.profile };
  shaped.profile = profile;
  for (const field of ["quota", "env", "usedBy", "decisionModels", "workspaces", "withheld", "login"]) {
    if (!over(shaped)) break;
    if (profile[field] === undefined) continue;
    if (Array.isArray(profile[field])) profile[field] = [];
    else delete profile[field];
    shaped.cut.push(field);
  }
  if (over(shaped) && isObject(shaped.station)) {
    shaped.station = { ...shaped.station, overview: { ...(get(shaped.station, "overview") as object), connects: [] } };
    shaped.cut.push("connects");
  }
  return shaped;
}
