// Persistent state per WeChat iLink binding, kept in <data>/weixin-state.json:
// - `cursor`: the `get_updates_buf` sync cursor persisted across restarts
// - `contextTokens`: latest `context_token` per `from_user_id` (required verbatim on outbound replies)
// - `threads`: active conversation threadTs per `from_user_id` (defaults to `from_user_id` so `<user>/<user>` works)
// - `seenIds`: bounded list of durably accepted inbound message IDs for replay deduplication across restarts
import { readFileSync } from "node:fs";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";

const MAX_SEEN_IDS = 1_000;

type ConnectState = {
  cursor?: string;
  contextTokens?: Record<string, string>;
  threads?: Record<string, string>;
  seenIds?: string[];
};

type Kept = Record<string, ConnectState>;

export class WeixinState {
  readonly path: string;
  private readonly file: PrivateFile;
  private kept: Kept = {};

  constructor(path: string) {
    this.path = path;
    this.file = new PrivateFile(path);
    try {
      const v = JSON.parse(readFileSync(path, "utf8")); // sync: read once, before the station serves
      if (v !== null && typeof v === "object" && !Array.isArray(v)) this.kept = v;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn("weixin", "weixin state file unreadable; starting empty", { error: (error as Error).message });
      }
    }
  }

  private of(scope: string): Required<ConnectState> {
    const at = (this.kept[scope] ??= {});
    at.cursor ??= "";
    at.contextTokens ??= {};
    at.threads ??= {};
    at.seenIds ??= [];
    return at as Required<ConnectState>;
  }

  private save() {
    this.file.write(JSON.stringify(this.kept)).catch((error) => {
      log.warn("weixin", "weixin state not kept", { error: (error as Error).message });
    });
  }

  /// Resolves once all pending writes have completed.
  written(): Promise<void> {
    return this.file.written();
  }

  cursor(scope: string): string {
    return this.kept[scope]?.cursor ?? "";
  }

  setCursor(scope: string, cursor: string) {
    if (cursor === "") return;
    const at = this.of(scope);
    if (at.cursor === cursor) return;
    at.cursor = cursor;
    this.save();
  }

  contextToken(scope: string, userId: string): string | undefined {
    return this.kept[scope]?.contextTokens?.[userId];
  }

  setContextToken(scope: string, userId: string, token: string) {
    if (userId === "" || token === "") return;
    const at = this.of(scope);
    if (at.contextTokens[userId] === token) return;
    at.contextTokens[userId] = token;
    this.save();
  }

  threadOf(scope: string, userId: string, fallback = userId): string {
    return this.kept[scope]?.threads?.[userId] ?? fallback;
  }

  setThread(scope: string, userId: string, threadTs: string) {
    if (userId === "" || threadTs === "") return;
    const at = this.of(scope);
    if (at.threads[userId] === threadTs) return;
    at.threads[userId] = threadTs;
    this.save();
  }

  hasSeen(scope: string, messageId: string): boolean {
    if (messageId === "") return false;
    return this.kept[scope]?.seenIds?.includes(messageId) ?? false;
  }

  markSeen(scope: string, messageId: string) {
    if (messageId === "") return;
    const at = this.of(scope);
    if (at.seenIds.includes(messageId)) return;
    at.seenIds.push(messageId);
    if (at.seenIds.length > MAX_SEEN_IDS) {
      at.seenIds.splice(0, at.seenIds.length - MAX_SEEN_IDS);
    }
    this.save();
  }

  /// Drop state when a connect is removed or rebound to a different WeChat bot account.
  drop(scope: string) {
    if (!(scope in this.kept)) return;
    delete this.kept[scope];
    this.save();
  }

  /// Remove state entries that no longer correspond to any active binding.
  prune(activeScopes: ReadonlySet<string>) {
    let changed = false;
    for (const key of Object.keys(this.kept)) {
      if (!activeScopes.has(key)) {
        delete this.kept[key];
        changed = true;
      }
    }
    if (changed) this.save();
  }
}
