// The reader's and builders' modes (`stillfail-pion --data`, `--serve`, `--sessions`, `--builder <mode>`), each run by
// the station's one reader program (src/read/mb-reader.ts `readerBinary`), with what each does to the station's state:
// the tests' record of them (reader-program.test.ts checks it against what `stillfail-pion --version` says), the
// station choosing nothing by mode.

export type ReaderSideEffect = "read-only" | "read-with-side-effects" | "write-db" | "write-fs" | "network";

export type ReaderModeMeta = {
  readonly sideEffect: ReaderSideEffect;
  readonly note: string;
};

export const READER_MODES = {
  footprint: {
    sideEffect: "read-only",
    note: "Read-only disk footprint walk (--builder footprint)",
  },
  data: {
    sideEffect: "write-db",
    note: "Query pool process with WAL checkpoints and timeline marks cache writes (--data)",
  },
  search: {
    sideEffect: "read-with-side-effects",
    note: "Transcript and history search: attaches SQLite/shell_dir and shares transcript hints (--builder search)",
  },
  "live-locator": {
    sideEffect: "read-with-side-effects",
    note: "Live transcript locator: attaches SQLite/shell_dir (--builder live-locator)",
  },
  "usage-check": {
    sideEffect: "read-with-side-effects",
    note: "Historical usage coverage checker: attaches SQLite/shell_dir (--builder usage-check)",
  },
  serve: {
    sideEffect: "network",
    note: "Device request server over Unix socket (--serve)",
  },
  sessions: {
    sideEffect: "write-db",
    note: "Session actors, #jobs, #remote, #live with SQLite writes (--sessions)",
  },
  memory: {
    sideEffect: "write-fs",
    note: "Agent memory file 3-way merges and writes (--builder memory)",
  },
  packed: {
    sideEffect: "write-fs",
    note: "Cold-storage zstd/tar packing and unpacking (--builder packed)",
  },
  "replica-export": {
    sideEffect: "write-fs",
    note: "Replica chunk export and state mutation (--builder replica-export)",
  },
  "replica-restore": {
    sideEffect: "write-db",
    note: "Replica restore into SQLite and data dir (--builder replica-restore)",
  },
  "replica-carry": {
    sideEffect: "write-fs",
    note: "Migration file gather/place operations (--builder replica-carry)",
  },
  "replica-chat": {
    sideEffect: "write-fs",
    note: "One chat read from a kept copy, folded in a scratch database (--builder replica-chat)",
  },
  "vault-uses": {
    sideEffect: "write-db",
    note: "Vault use-index writes (--builder vault-uses)",
  },
  "usage-counter": {
    sideEffect: "write-db",
    note: "Usage transcript scan and SQLite writes (--builder usage-counter)",
  },
  "usage-cache": {
    sideEffect: "write-db",
    note: "Prompt cache statistic: the noted sessions' quarters made again (--builder usage-cache)",
  },
  "usage-retire": {
    sideEffect: "write-db",
    note: "Legacy usage table fill and drop (--builder usage-retire)",
  },
  "archive-marks": {
    sideEffect: "write-db",
    note: "Archive mark index builder (--builder archive-marks)",
  },
  "archive-last": {
    sideEffect: "write-db",
    note: "Archive last-message index builder (--builder archive-last)",
  },
  "session-bindings": {
    sideEffect: "write-db",
    note: "Session bindings index builder (--builder session-bindings)",
  },
  "session-up-jobs": {
    sideEffect: "write-db",
    note: "Session up-jobs index builder (--builder session-up-jobs)",
  },
  "workspace-up-jobs": {
    sideEffect: "write-db",
    note: "Workspace up-jobs index builder (--builder workspace-up-jobs)",
  },
  "widget-sources": {
    sideEffect: "write-db",
    note: "Widget sources index builder (--builder widget-sources)",
  },
  "card-posts": {
    sideEffect: "write-db",
    note: "Card posts index builder (--builder card-posts)",
  },
  "closed-cards": {
    sideEffect: "write-db",
    note: "Closed cards index builder (--builder closed-cards)",
  },
  "people-since": {
    sideEffect: "write-db",
    note: "People-since index builder (--builder people-since)",
  },
  "legacy-edits": {
    sideEffect: "write-db",
    note: "Legacy edits migration builder (--builder legacy-edits)",
  },
  "legacy-said": {
    sideEffect: "write-db",
    note: "Legacy said migration builder (--builder legacy-said)",
  },
  "session-counts": {
    sideEffect: "write-db",
    note: "Session counts backfill builder (--builder session-counts)",
  },
  "session-backfill": {
    sideEffect: "write-db",
    note: "Session activity/recovery backfill builder (--builder session-backfill)",
  },
  "post-blocks": {
    sideEffect: "write-db",
    note: "Post blocks index builder (--builder post-blocks)",
  },
  "signin-save": {
    sideEffect: "write-db",
    note: "Sign-in index builder (--builder signin-save)",
  },
  "search-scope": {
    sideEffect: "write-db",
    note: "Search scope preparation builder (--builder search-scope)",
  },
  "outflow-chats": {
    sideEffect: "write-db",
    note: "Outflow chats index builder (--builder outflow-chats)",
  },
  said: {
    sideEffect: "write-db",
    note: "Sidebar said-state builder (--builder said)",
  },
  "page-letters": {
    sideEffect: "write-db",
    note: "Old page letters builder (--builder page-letters)",
  },
  "recent-chat": {
    sideEffect: "write-db",
    note: "Recent chat preparation builder (--builder recent-chat)",
  },
  "cc-index": {
    sideEffect: "write-db",
    note: "Copy destinations and chat order builder (--builder cc-index)",
  },
  "turn-counts": {
    sideEffect: "write-db",
    note: "Session turn-counts builder (--builder turn-counts)",
  },
  "session-list": {
    sideEffect: "write-db",
    note: "Session list index builder (--builder session-list)",
  },
  mesh: {
    sideEffect: "network",
    note: "Iroh mesh front endpoint (--builder mesh)",
  },
} as const satisfies Record<string, ReaderModeMeta>;

export type ReaderMode = keyof typeof READER_MODES;

/** Type guard for known reader modes. */
export function isReaderMode(value: string): value is ReaderMode {
  return Object.hasOwn(READER_MODES, value);
}
