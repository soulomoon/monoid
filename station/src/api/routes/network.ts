// An operator's network choice (the congestion controller). Saved, and taken by the running mesh as saved (mesh.ts
// applyNetwork); a station started again (below) has it from its start.
import { error, genericError, json } from "../request.ts";
import type { Route } from "../admin.ts";
import type { Cloud } from "../../cloud/state.ts";
import type { ConfigFile } from "../../ops/config.ts";
import { managesStation } from "../../mesh/credential.ts";
import { networkView } from "../../mesh/settings.ts";
import { tr } from "../../ops/i18n.ts";
import { log } from "../../ops/log.ts";

export const MONOID_ORIGIN = "https://app.monoid.build";
const LEGACY_STILLFAIL_ORIGINS = new Set([
  "https://app.still.fail",
  "https://app.youdid.wtf",
  "https://ember.3720.org",
]);

export const routes = ({ config, cloud, changed, restart }: { config: ConfigFile; cloud?: Cloud; changed?: () => void; restart?: () => (() => Promise<void>) | null | Promise<(() => Promise<void>) | null> }): Route[] => [{
  method: "PUT",
  pattern: /^\/network\/settings$/,
  handle: async (r) => {
    if (!managesStation(r.viewer)) return error(403, tr(r.lang, "station.network.managersOnly"));
    let body: any;
    try { body = JSON.parse(r.body.toString("utf8")); }
    catch { return genericError(400, "invalid JSON"); }
    const set: { congestion?: "cubic" | "bbr" } = {};
    if (body !== null && typeof body === "object" && "congestion" in body) {
      if (body.congestion !== "cubic" && body.congestion !== "bbr") return error(400, "congestion: expected cubic or bbr");
      set.congestion = body.congestion;
    }
    if (Object.keys(set).length === 0) return error(400, "expected congestion");
    await config.updateSoon((raw) => { raw.network = { ...raw.network, ...set }; });
    changed?.();
    return json(200, JSON.stringify(networkView(config.raw())));
  },
}, {
  // The station started again (ops/restart.ts): its launcher hands over to a new process.
  method: "POST",
  pattern: /^\/station\/restart$/,
  handle: async (r) => {
    if (!managesStation(r.viewer)) return error(403, tr(r.lang, "station.restart.managersOnly"));
    const go = (await restart?.()) ?? null;
    if (go === null) return error(409, tr(r.lang, "station.restart.cannot"));
    log.info("restart", "asked from the station's page", { by: r.viewer.email });
    // The old process serves on (this answer too) until the new one has taken over.
    await go();
    return json(202, JSON.stringify({ restarting: true }));
  },
}, {
  // Switch a legacy still.fail station's cloud origin to monoid (`app.monoid.build`), persisting cloud.json
  // and letting presence reconnect immediately without re-enrolling or restarting.
  method: "POST",
  pattern: /^\/station\/cloud-origin$/,
  handle: async (r) => {
    if (!managesStation(r.viewer) || r.viewer.home === false) return error(403, tr(r.lang, "station.cloudOrigin.managersOnly"));
    let body: any;
    try { body = JSON.parse(r.body.toString("utf8")); }
    catch { return genericError(400, "invalid JSON"); }
    if (body === null || typeof body !== "object" || body.origin !== MONOID_ORIGIN) {
      return error(400, `origin: expected ${MONOID_ORIGIN}`);
    }
    if (!cloud || !cloud.state || cloud.removed() || cloud.provider() !== "stillfail") {
      return error(409, tr(r.lang, "station.cloudOrigin.cannot"));
    }
    const current = cloud.state.origin.replace(/\/+$/, "");
    if (current === MONOID_ORIGIN) {
      return json(200, JSON.stringify({ origin: MONOID_ORIGIN }));
    }
    if (!LEGACY_STILLFAIL_ORIGINS.has(current)) {
      return error(409, tr(r.lang, "station.cloudOrigin.cannot"));
    }
    cloud.update((s) => { s.origin = MONOID_ORIGIN; });
    changed?.();
    log.info("cloud", "switched station cloud origin to monoid", { from: current, to: MONOID_ORIGIN, by: r.viewer.email });
    return json(200, JSON.stringify({ origin: MONOID_ORIGIN }));
  },
}];
