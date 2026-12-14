// What console.tsx's PageFailed keeps: a page whose file did not come said as failed only while that page is open;
// another opened is drawn, whatever failed on the one before.

export type Failed = { error: Error | null; at: string };

/** `state` as it is once the page open is `path`. */
export function failedAt(path: string, state: Failed): Failed | null {
  return path === state.at ? null : { error: null, at: path };
}
