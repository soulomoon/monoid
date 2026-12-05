// Words of the station module others match by.

/// What a write waits on while its station is asked again whether it was done (a status wait's `what`). It is a
/// matching token, never shown: the wait is a connecting one, which status.ts says as "connecting" words, so waits()
/// can compare it by value across a language change.
export function RECHECKING(): string {
  return "等它回来确认";
}
