/** What a call failed with: the cloud's error code (`http_<status>` where it said none), its status; a network's has none. */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  data?: unknown;
  /** How long the cloud said to wait (a 429's `Retry-After`), in ms. */
  retryAfterMs?: number;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}
