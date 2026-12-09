/// Validates a `window` `message` event carrying `{ stillfailNavigate: string }` (sent by the browser extension
/// `apps/extension/background.js` via `window.postMessage(..., location.origin)`) and returns the navigation target
/// only when the event originates from the same window and same origin.
export function stillfailWindowNavigateTarget(
  event: { source: unknown; origin: string; data: unknown },
  selfWindow: unknown,
  selfOrigin: string,
): string | null {
  if (event.source !== selfWindow || event.origin !== selfOrigin) return null;
  const opens = (event.data as { stillfailNavigate?: unknown } | null)?.stillfailNavigate;
  return typeof opens === "string" && opens !== "" ? opens : null;
}
