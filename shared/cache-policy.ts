// A cold prompt cache: the same decision in the station that starts the agent and the core that shows its choice.
// Costs are estimates in USD at the model's API list price; zero means every expired cache, priced or not.

export const DEFAULT_AFRESH_ABOVE = 1;
const COLD_FROM = 50_000;

/** Is the cold context worth offering a choice for? An explicit or unconditional fresh choice is always worth showing. */
export function coldWorth(context: number, cost: number | undefined, threshold: number | undefined, chosen?: unknown, enabled = false): boolean {
  return chosen === true || (enabled && threshold === 0) || context >= COLD_FROM || (threshold !== undefined && cost !== undefined && cost >= threshold);
}

/** The chat's explicit choice wins; an old station with no threshold keeps its former on/off behaviour. */
export function coldAfresh(chosen: unknown, enabled: boolean, threshold: number | undefined, cost: number | undefined): boolean {
  if (typeof chosen === "boolean") return chosen;
  if (!enabled) return false;
  return threshold === undefined || threshold === 0 || (cost !== undefined && cost >= threshold);
}

/** A threshold from config, falling back to the default when it is absent or invalid. */
export function afreshThreshold(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : DEFAULT_AFRESH_ABOVE;
}

/// How long the Antigravity CLI's Gemini prompt cache is taken to keep a conversation (station read/usage.ts `usageNow`:
/// it tells no writes, and keeps what it holds from minutes to about an hour).
export const AGY_CACHE_MS = 60 * 60_000;

/** The threshold a cold context of `runtime` goes by: an Antigravity CLI one past its hour goes afresh whatever reading it
 *  again would cost (its cost is its account's quota, which a cold Gemini context eats whole), where a threshold applies. */
export function thresholdFor(runtime: unknown, cacheMs: unknown, threshold: number | undefined): number | undefined {
  return threshold !== undefined && runtime === "agy" && cacheMs === AGY_CACHE_MS ? 0 : threshold;
}

/** Whether a cache of `runtime` that `cacheMs` says is over counts as over: an Antigravity CLI one's hour only where its
 *  station is set to (`agyColdAfterHour`, off by default); every other's always. */
export function agyCacheOver(runtime: unknown, cacheMs: unknown, agyColdAfterHour: boolean): boolean {
  return agyColdAfterHour || runtime !== "agy" || cacheMs !== AGY_CACHE_MS;
}

/** The station's switch a cold cache of `runtime` goes by: an Antigravity CLI one's hour by its own
 *  (`agyColdAfterHour`), every other by `afreshWhenCold`. */
export function stationAfresh(runtime: unknown, cacheMs: unknown, afreshWhenCold: boolean, agyColdAfterHour: boolean): boolean {
  return runtime === "agy" && cacheMs === AGY_CACHE_MS ? agyColdAfterHour : afreshWhenCold;
}
