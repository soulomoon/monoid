// How the station goes on with a session whose prompt cache is over (config.json `afreshWhenCold` and `afreshAbove`;
// `agyColdAfterHour`: whether an Antigravity CLI chat's cache is taken to be over an hour after its last call), and
// whether a turn a crash cut off is taken up again by itself, once (`resumeAfterCrash`, hub.ts `recover`),
// unless its chat chose otherwise (sessions `afresh`, session.settings): at the estimated USD threshold a message or
// notice starts it afresh, told to read back what it needs. An unknown price does not trigger a positive threshold;
// zero instead means every expired cache, even when its price is unknown.
// The overview says the settings to members; owners and admins may PUT any of them to /context/settings.
import { type Answer, type Request, error, genericError, json, saidError } from "../request.ts";
import { afreshThreshold, DEFAULT_AFRESH_ABOVE } from "../../../../shared/cache-policy.ts";
import type { Route } from "../admin.ts";
import { managesStation } from "../../mesh/credential.ts";
import type { ConfigFile } from "../../ops/config.ts";
import { log } from "../../ops/log.ts";

export type ContextDeps = { config: ConfigFile; changed?: () => void };

export const afreshAfterCompactions = (raw: unknown): number =>
  typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 2147483647 ? raw : 0;

/// The setting as the overview says it.
export const contextView = (raw: unknown): { afreshWhenCold: boolean; afreshAbove: number; agyColdAfterHour: boolean; resumeAfterCrash: boolean; afreshAfterCompactions: number } => {
  const settings = raw as { afreshWhenCold?: unknown; afreshAbove?: unknown; agyColdAfterHour?: unknown; resumeAfterCrash?: unknown; afreshAfterCompactions?: unknown } | null;
  return {
    afreshWhenCold: settings?.afreshWhenCold === true, afreshAbove: afreshThreshold(settings?.afreshAbove), agyColdAfterHour: settings?.agyColdAfterHour === true,
    resumeAfterCrash: settings?.resumeAfterCrash === true, afreshAfterCompactions: afreshAfterCompactions(settings?.afreshAfterCompactions),
  };
};

export const routes = ({ config, changed }: ContextDeps): Route[] => [
  {
    method: "PUT",
    pattern: /^\/context\/settings$/,
    handle: async (r: Request): Promise<Answer> => {
      if (!managesStation(r.viewer)) return saidError(r.lang, 403, "station.context.managersOnly");
      let settings: { afreshWhenCold?: unknown; afreshAbove?: unknown; agyColdAfterHour?: unknown; resumeAfterCrash?: unknown; afreshAfterCompactions?: unknown };
      try {
        const parsed: unknown = JSON.parse(r.body.toString("utf8") || "{}");
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return error(400, "expected an object");
        settings = parsed as typeof settings;
      } catch {
        return genericError(400, "invalid JSON");
      }
      const { afreshWhenCold: on, afreshAbove: above, agyColdAfterHour: agy, resumeAfterCrash: resume, afreshAfterCompactions: afterCompactions } = settings;
      if (on === undefined && above === undefined && agy === undefined && resume === undefined && afterCompactions === undefined) return error(400, "no context setting given");
      // (in host_sessions `context_settings`' order, so both say the same of a request wrong twice)
      if (on !== undefined && typeof on !== "boolean") return error(400, "afreshWhenCold is true or false");
      if (agy !== undefined && typeof agy !== "boolean") return error(400, "agyColdAfterHour is true or false");
      if (resume !== undefined && typeof resume !== "boolean") return error(400, "resumeAfterCrash is true or false");
      if (above !== undefined && (typeof above !== "number" || !Number.isFinite(above) || above < 0)) return error(400, "afreshAbove is a nonnegative amount in USD");
      if (afterCompactions !== undefined && (typeof afterCompactions !== "number" || !Number.isInteger(afterCompactions) || afterCompactions < 0 || afterCompactions > 2147483647)) return error(400, "afreshAfterCompactions is a nonnegative integer");
      await config.updateSoon((raw) => {
        if (on !== undefined) {
          if (on) raw.afreshWhenCold = true;
          else delete raw.afreshWhenCold;
        }
        if (above !== undefined) {
          if (above === DEFAULT_AFRESH_ABOVE) delete raw.afreshAbove;
          else raw.afreshAbove = above;
        }
        if (agy !== undefined) {
          if (agy) raw.agyColdAfterHour = true;
          else delete raw.agyColdAfterHour;
        }
        if (resume !== undefined) {
          if (resume) raw.resumeAfterCrash = true;
          else delete raw.resumeAfterCrash;
        }
        if (afterCompactions !== undefined) {
          if (afterCompactions === 0) delete raw.afreshAfterCompactions;
          else raw.afreshAfterCompactions = afterCompactions;
        }
      });
      log.info("context", "going on afresh once a cache is over set", { on, above, agy, resume, afterCompactions, by: r.viewer.email });
      changed?.();
      return json(200, JSON.stringify(contextView(config.raw())));
    },
  },
];
