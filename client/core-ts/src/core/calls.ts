// Named calls and their input validation; execution stays in the core (execute.ts).
import { parseAdb, type AdbCall } from "../adb-parse.ts";
import { parseRig, type RigCall } from "../rigs.ts";
import { parsePlugin, type PluginCall } from "../plugin-parse.ts";
import { parseDevice, type DeviceCall } from "../devices.ts";
import { parseAsk, type Ask } from "../asks-parse.ts";
import { parseAttend, type AttendCall } from "../attend-parse.ts";
import { parseScreen, type ScreenCall } from "../screens.ts";
import { parseTerminal, type TerminalCall } from "../terminals.ts";
import { parseFarview, type FarviewCall } from "../farview.ts";
import { parseScheduling, type SchedulingCall } from "../scheduling.ts";
import { parseSessionDelete, type SessionDeleteCall } from "../session-delete.ts";
import type { FontsCall } from "../font-files.ts";
import { parseComposer, type ComposerAct } from "../composer.ts";
import { FileSource, isBlob } from "../file-source.ts";
import { conform } from "../conform.ts";
import type { KeepKind } from "../drive-kept.ts";
import { CALLS as BROWSE_CALLS } from "../drive-browse.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import * as keymap from "../keymap.ts";
import * as ops from "../ops.ts";
import { MODEL_EDIT_FIELDS, modelDeltaValid } from "../profile-model-edits.ts";
import { parseTopic, type Topic } from "../protocol.ts";
import { LOOK_COLOURS, type MermaidLook } from "../mermaid.ts";
import { draftAt } from "../refs.ts";
import { OUTLINE_ROWS } from "../things.ts";
import { LINK_PICTURES, type LinkPicture } from "../peek-pictures.ts";
import { StationAddr } from "../station/addr.ts";
import type { FindAt, FindHit } from "../chat-find.ts";
import { readConnects, readPeople, type RelayConnect, type RelayPerson } from "../relay-pick.ts";
import { fromBase64, get, isObject } from "../util.ts";
import { parseUsageCsvParams } from "../views/usage-csv.ts";
import { ofAddress } from "../workspace.ts";
import { orEmpty, read } from "./params.ts";

/// A message of a preview socket (station/wire.rs `SocketFrame`).
export type SocketFrame = { text: string } | { binary: Uint8Array } | { close: [number, string] };

export type Call =
  | { kind: "connectFlow"; topic: Topic; action: string; patch: unknown }
  | { kind: "decisionForm"; topic: Topic; action: string; patch: unknown }
  | { kind: "policyForm"; topic: Topic; action: string; patch: unknown }
  | { kind: "agentEnvForm"; topic: Topic; action: string; patch: unknown }
  | { kind: "profileFlow"; topic: Topic; action: string; patch: unknown }
  | { kind: "slackTokens"; topic: Topic; action: string; patch: unknown }
  | { kind: "clientError"; source: string; message: string }
  | { kind: "clientMetric"; metricKind: MetricKind; durationMs: number; attrs: Record<string, string | number | boolean> }
  | { kind: "clientReports"; on: boolean }
  | { kind: "clientShown"; page: string }
  | { kind: "clientNetwork"; cellular: boolean }
  | { kind: "clientSyncAuth" }
  | { kind: "wake"; away: number; network: boolean; retry: boolean; station: string | null }
  | { kind: "authBegin"; redirectUri: string; returnTo: string; deviceName: string | null }
  | { kind: "authComplete"; query: string }
  | { kind: "authPassword"; email: string; password: string; deviceName: string | null }
  | { kind: "signOut"; account: string }
  | { kind: "deleteAccount"; account: string }
  | { kind: "op"; op: ops.Request }
  | { kind: "hubConnect"; op: ops.HubConnectOperation }
  | { kind: "profileModels"; op: ops.Request; id: string }
  | { kind: "profilesReorder"; scope: string; station: string | null; keys: string[] }
  | { kind: "chatArchive"; op: ops.Request; thread: number | null; session: string; archived: boolean }
  | { kind: "chatChange"; op: ops.Request; thread: number | null; session: string; title: string | null; pinned: boolean | null; keep: boolean | null; hidden: boolean | null; muted: boolean | null }
  | { kind: "widgetState"; op: ops.Request; key: string; path: string; state: unknown | undefined }
  | { kind: "chatXshare"; station: string; workspace: string | null; session: string; thread: number | null; to: string[]; write: boolean; idleMs?: number | null }
  | { kind: "stationJoin"; workspace: string; station: string; name: string | null; mode?: "full" | "tasks" }
  | { kind: "chatSend"; station: string; thread: number; text: string; attachments: unknown; uploads?: { id: string; name: string; size: number; width?: number; height?: number }[]; quotes: unknown; client: string | null; serialized?: boolean }
  | { kind: "chatCreate"; station: string; ask: Record<string, unknown>; key?: string }
  | { kind: "shareIn"; scope: string; source: string; title: string | null; target: { station: string; id?: string }; key: string | null }
  | { kind: "chatSendTo"; station: string; session: string; text: string; attachments: unknown; uploads?: { id: string; name: string; size: number; width?: number; height?: number }[]; quotes: unknown; client: string | null; serialized?: boolean }
  | { kind: "decisionAnswer"; station: string; thread: number; seq: number; option?: string; options?: string[]; serialized?: boolean }
  | { kind: "decisionReply"; station: string; thread: number; seq: number; text: string; attachments: unknown; uploads?: { id: string; name: string; size: number; width?: number; height?: number }[]; quotes: unknown; serialized?: boolean }
  | { kind: "decisionDismiss"; op: ops.Request; station: string; thread: number; seq: number }
  /// A chat's side-panel tabs changed (chat-tabs.ts): by the key they are kept under, the tab.
  | { kind: "chatTabs"; chat: string; action: "open" | "close" | "closeOthers" | "closeRight" | "move" | "reopen" | "front" | "clear" | "replace"; tab: string | null; auto: boolean; was?: string; to?: number }
  /// Dismisses a chat's failed migration notice locally until a newer failure arrives.
  | { kind: "chatDismissMoveFailed"; station: string; session: string; at: number }
  | { kind: "chatRetryIn"; station: string; session: string; id: string }
  | { kind: "chatDiscardIn"; station: string; session: string; id: string }
  | { kind: "chatRetry"; station: string; thread: number; id: string }
  | { kind: "chatDiscard"; station: string; thread: number; id: string }
  /// The page before a chat's window (`rows`: as many of its messages more, else the page whole).
  | { kind: "chatOlder"; station: string; thread: number; rows: number | null }
  | { kind: "chatNewer"; station: string; thread: number }
  | { kind: "chatLatest"; station: string; thread: number }
  | { kind: "chatPlace"; station: string; thread: number; seq: number | null; offset: number | null }
  | { kind: "chatCc"; station: string; thread: number; to: number; on: boolean }
  /// How many of a chat list's rows go out (views.ts `chatsWindow`): the list as its topic `chats` names it, its rows;
  /// and, grouped by project, how many rows one of its groups shows (`group`, `groupRows`: said together or not at all).
  | { kind: "chatsWindow"; list: Topic; rows: number; group?: string; groupRows?: number }
  /// How many of a chat's messages its page opens on at its end (views.ts `chatFirstRows`): the chat as its topic
  /// `chat` names it (its thread, or its agent's session), its rows.
  | { kind: "chatWindow"; station: string; thread: number | null; session: string | null; rows: number }
  | { kind: "chatAround"; station: string; thread: number; seq: number | null; ts: string | null }
  | { kind: "chatFind"; station: string; thread: number; query: string; bring: boolean }
  /// A chat's outline: the rest of the chat read onto the device; what it lists for words looked for.
  | { kind: "chatBring"; station: string; thread: number }
  | { kind: "chatOutlineFind"; station: string; thread: number; query: string; bring: boolean }
  | { kind: "chatOutlineRows"; station: string; thread: number; seqs: number[]; keys?: string[] }
  | { kind: "archiveFilters"; scope: string; q: string; limit: number; offset: number; version: string }
  /// What the viewer said in a chat, for its composer's history (views.ts `saidMine`): before `before`, up to `ceiling`.
  | { kind: "chatSaidMine"; station: string; thread: number; before: number | null; ceiling: number | null }
  | { kind: "historyOlder"; station: string; key: string }
  | { kind: "historyDetail"; station: string; key: string; from: number; to: number }
  | { kind: "stationMeasure"; station: string }
  | { kind: "stationUpdateNotice"; station: string; action: string; version: string | null }
  | { kind: "chatRead"; station: string; thread: number; seq: number }
  | { kind: "stationUpload"; station: string; name: string; bytes: Uint8Array }
  | { kind: "stationUploadPart"; station: string; id: string; name: string; size: number; offset: number; bytes: Uint8Array; progress: boolean }
  /// `keep` with the file's `size` as its message says: what is read kept on the device, with its chat, and what is
  /// kept answered (drive-kept.ts `chat`); without a size, nothing kept.
  /// `from`: where it was opened (KeptFrom: its chat, the file as its message has it), kept with it while it is kept, so
  /// what lists it (`downloads`' `keeping`, a download) leads back there.
  /// `preview` (with `keep`): an image over PREVIEW_SMALL answered first as its station's preview for the whole-window
  /// viewer, `{ type, preview: true }`, where the image itself is not kept whole (station/calls.ts `preview`).
  /// `previewOnly` (with `preview`): the preview alone; where its station makes none, refused `no_preview` rather than
  /// the image itself read (one too big to read unasked, the viewer's 查看原图).
  | { kind: "stationFile"; station: string; key: string; name: string; thumb: boolean; progress: boolean; keep: number | null; preview?: true; previewOnly?: true; from?: unknown }
  /// `quiet`: the core's own (fill.ts), in the background: not waited on, and nothing a viewer let go; `noHedge`: brought
  /// after all else, never asked twice at once (requests.ts NO_HEDGE).
  | { kind: "stationFilePart"; station: string; key: string; name: string; offset: number; length: number; progress: boolean; stream: boolean; keep: number | null; quiet?: boolean; noHedge?: boolean; lane?: number; from?: unknown }
  | { kind: "stationPoster"; station: string; key: string; name: string; refresh: boolean }
  /// A link's card's picture, or a file's peek's, its bytes beside: out of what the topic's read brought (peek-pictures.ts).
  | { kind: "linkPicture"; station: string; url: string; which: LinkPicture }
  | { kind: "peekPicture"; station: string; key: string; path: string; line: number | null }
  | { kind: "fileOpen"; station: string; key: string; path: string; range: { offset: number; length: number } | null; kept: boolean; played: boolean }
  /// `keep`: what is read kept on the device and what is kept answered (drive-kept.ts), the file as its folder said it
  /// is (`mtime`, `size`; neither said, nothing kept).
  /// `quiet`: as a chat's file's part's.
  | { kind: "driveRead"; station: string; root: string; path: string; offset: number; length: number; progress: boolean; stream: boolean; keep: KeepKind | null; mtime: number | null; size: number | null; quiet?: boolean; noHedge?: boolean; lane?: number; from?: unknown }
  | { kind: "driveUploadPart"; station: string; root: string; path: string; id: string; offset: number; total: number; replace: boolean; bytes: Uint8Array | { from: Blob | FileSource; length: number } }
  | { kind: "driveUploadRelease"; held: FileSource | null }
  | { kind: "driveRefresh"; station: string; root: string; path: string }
  /// A login's page to open: a loopback login's callback listened for here first, unless the
  /// station is this machine (`here`).
  | { kind: "machineLoginOpen"; station: string; id: string; here: boolean }
  | { kind: "drivePlace"; station: string; root: string; path: string; at: number; of: number | null }
  | { kind: "cacheUsage"; first: number | null }
  /// Local read-only untruncated CSV export of usage data matching the current usage filter.
  | { kind: "usageCsv"; scope: string; days: number; day?: string; only?: unknown; autoToOwner: boolean }
  /// The colours of code a client holds itself (highlight.ts): code in Markdown it read, a tool's, a file's.
  | { kind: "codeInk"; code: string; lang: string }
  /// Markdown a client holds itself read by the core (markdown.ts): a file's, a memory's.
  | { kind: "markdown"; text: string }
  /// A text file as a reader shows it (reader.ts): the text, decoded by the client (in `text`, or its UTF-8 beside the
  /// call); `withText`: the text as joined in the answer too (else `reader.text` gives it).
  | { kind: "readerBook"; text: string; markdown: boolean; withText: boolean; tree: boolean }
  /// A kept book's text as joined, its UTF-8 beside the answer.
  | { kind: "readerText"; id: number }
  /// Where words are in a kept book.
  | { kind: "readerSearch"; id: number; query: string; limit: number }
  | { kind: "cacheClear"; station: string; thread: number }
  | { kind: "cacheClearAll" }
  /// What the device keeps of the drives' files let go (drive-kept.ts).
  | { kind: "driveKeptClear" }
  /// A chat's file kept on the device let go (drive-kept.ts `chat`).
  | { kind: "cacheFileClear"; station: string; key: string; name: string }
  | { kind: "stationPreview"; station: string; port: number; method: string; path: string; headers: [string, string][]; body: Uint8Array; stream: boolean }
  | { kind: "previewSocket"; station: string; port: number; path: string; headers: [string, string][]; socket: string }
  | { kind: "previewSocketSend"; socket: string; frame: SocketFrame }
  | { kind: "migrate"; accounts: unknown | null; device: Uint8Array | null }
  | { kind: "pushKey" }
  | { kind: "pushRegister"; registration: unknown }
  | { kind: "pushUnregister" }
  | { kind: "draftPut"; station: string; chat: string; draft: unknown }
  | { kind: "attend"; call: AttendCall }
  | { kind: "draftGet"; station: string; chat: string }
  | { kind: "composer"; key: string; act: ComposerAct }
  | { kind: "chatRef"; station: string; id: string; title: string; base: string | null; into: string | null }
  | { kind: "chatOutsideRefs"; station: string; text: string; serialized?: boolean }
  | { kind: "chatOutsideShare"; station: string; text: string; serialized?: boolean; draftKey?: string | null; draftId?: string | null; contentRev?: number | null }
  | { kind: "chatXshareAdd"; station: string; id: string; workspace: string; prefer: string | null }
  /// A chat made public (views/publish.ts): what a snapshot would hold, one kept, one revoked.
  | { kind: "chatPublishPreview"; station: string; thread: number; turn: number | null }
  | { kind: "chatRefsKeep"; links: [string, string][] }
  | { kind: "choose"; name: string; params: Record<string, unknown> }
  | { kind: "prefsSet"; patch: unknown; fill: boolean }
  /// An action's keys changed on this device (keymap.ts): bindings as the keymap has them; null its own again; no
  /// action, every one's.
  | { kind: "keysSet"; action: string | null; keys: string[] | null }
  | { kind: "clientDevice"; facts: unknown }
  | { kind: "changelogSeen" }
  | { kind: "feedbackDismiss"; workspace: string; id: string; reply: string }
  | { kind: "commandsFind"; query: string; offered: unknown[] }
  /// What a chat's relay picker shows (relay-pick.ts): the connects read, what was typed, all asked for, the bot picked.
  | { kind: "relayView"; connects: RelayConnect[]; query: string; all: boolean; bot: string | null; place: string | null }
  /// Who its note can mention now (relay-pick.ts): the people of the place picked, the note as written.
  | { kind: "relayMentions"; people: RelayPerson[]; note: string }
  /// A history step's call and what came back, read by what they are (tool-step.ts).
  | { kind: "historyTool"; name: string; call: string; result: string | null; failed: boolean; said: boolean }
  /// Where a chat's find goes (chat-find.ts): what was found, where the reader is, which way, what the view shows.
  | { kind: "chatFindGo"; hits: FindHit[]; at: FindAt | null; by: -1 | 0 | 1; from: number | null; to: number | null; drawn: Record<string, number> }
  | { kind: "words"; what: "ref.at" | "skill.at" | "ref.before" | "ref.marks" | "ref.words" | "ref.styles" | "ref.enter" | "ref.pasted" | "paste.info" | "drive.check"; text: string; caret: number; here: string }
  /// A face's files on a device that keeps none of its own (font-files.ts): fetched, kept, given back.
  | { kind: "fonts"; call: FontsCall }
  /// A ```mermaid block's chart as SVG (mermaid.ts), in the app's colours, `width` wide where it fills its width.
  | { kind: "mermaidChart"; code: string; look: MermaidLook; width: number }
  /// mermaid's script, beside the call (a core whose own has none: the app gives it the one it carries)
  | { kind: "mermaidLoad"; bytes: Uint8Array }
  | { kind: "ask"; ask: Ask }
  | { kind: "adb"; call: AdbCall }
  /// A workspace's rigs (rigs.ts): `rig.<name>`.
  | { kind: "rig"; call: RigCall }
  /// A workspace's plugins on one station (views/plugins.ts): `plugin.<name>`.
  | { kind: "plugin"; call: PluginCall }
  /// A workspace's devices (devices.ts): `device.<name>`.
  | { kind: "device"; call: DeviceCall }
  /// A station's screen seen and driven (screens.ts): `screen.view` and what goes on it.
  | { kind: "screen"; call: ScreenCall }
  /// A station's terminal viewed and typed into (terminals.ts): `terminal.view` and what goes on it.
  | { kind: "terminal"; call: TerminalCall }
  /// A chat's Farview tab in its own protocol (farview.ts): `farview.view` and what the app says on it.
  | { kind: "farview"; call: FarviewCall }
  /// The workspace's scheduling policy read, and what it would decide asked, of its stations up (scheduling.ts).
  | { kind: "scheduling"; call: SchedulingCall }
  /// What deleting a chat would take with it, and it deleted with the sub-chats it leads (session-delete.ts).
  | { kind: "sessionDelete"; call: SessionDeleteCall }
  /// The workspace lock (views/lock.ts): `lock.<name>` on a workspace, with what it takes.
  | { kind: "lock"; name: string; workspace: string; params: Record<string, unknown> }
  | { kind: "lockPrompt"; name: string; params: Record<string, unknown> }
  /// The vault (views/vault.ts): `vault.<name>` on a workspace, with what it takes.
  | { kind: "vault"; name: string; workspace: string; params: Record<string, unknown> }
  /// Third-party password manager (views/passwords.ts): `password.<name>` on a workspace.
  | { kind: "password"; name: string; workspace: string; params: Record<string, unknown> }
  /// A workspace's ways changed from the app (views/ways-stations.ts): on its stations, else on still.fail cloud.
  | { kind: "ways"; name: "setRelays" | "setWay"; workspace: string; params: Record<string, unknown> }
  /// A station's name and mark changed from the app (views/station-marks.ts): on the station, else on still.fail cloud.
  | { kind: "stationMark"; workspace: string; station: string; params: Record<string, unknown> }
  /// A person's own preset made, changed, deleted, someone else's copied into theirs, or its default project preference set
  /// (views/presets.ts): on this device at once, carried to the workspace's stations after.
  | { kind: "presets"; name: "add" | "put" | "delete" | "copy" | "setProject"; station: string; scope?: string; params: Record<string, unknown> }
  /// Workspace project & tag classification and management calls (views/projects.ts).
  | { kind: "projects"; name: "classify" | "resolveProposal" | "updateInfo" | "rename" | "merge" | "renameTag" | "deleteTag"; scope: string; params: Record<string, unknown> }
  /// The board's drafts of 待派发 in a workspace as it has them now (views/board-drafts.ts): kept on this device at once,
  /// carried to the workspace's stations after.
  | { kind: "boardDrafts"; workspace: string; drafts: unknown; merge?: boolean; remove?: unknown }
  /// How the person's agents are asked for progress, changed (views/progress.ts): `minutes`, `strength`, one or both.
  | { kind: "progress"; workspace: string; params: Record<string, unknown> }
  /// Per-person inbox triage state (views/inbox-state.ts): dismiss/undo or snooze/unsnooze a key.
  | { kind: "inboxState"; action: "dismiss" | "snooze"; workspace: string; params: Record<string, unknown> }
  /// Workspace-wide shared settings changed by an owner/admin (views/workspace-settings.ts).
  | { kind: "workspaceSettings"; workspace: string; params: Record<string, unknown> }
  /// The person's own Git commit identity carried across all workspaces' stations (views/git-identity.ts).
  | { kind: "gitIdentity"; action: "setMine" | "clearMine" | "retry"; workspace: string; params: Record<string, unknown> }
  | { kind: "driveTransfer"; action: "start" | "cancel" | "retry"; params: Record<string, unknown> }
  /// A station's files as they are browsed (views/browse.ts): `drive.browse` and the rest of drive-browse.ts's CALLS,
  /// with what each takes.
  | { kind: "browse"; name: string; params: Record<string, unknown> }
  /// A chat's file downloaded to this device (views/downloads.ts): its params read there.
  | { kind: "download"; action: "start" | "retry" | "take" | "read" | "done" | "cancel" | "saved"; params: Record<string, unknown> }
  /// What was opened and let go, brought after everything else, and what a person asked to load, before it (fill.ts): a
  /// chat's file to load (`fill.want {station, key, name, size, from?}`), one listed as given way or after the others
  /// started now (`fill.start {id}`), one no longer brought (`fill.stop {id}`), or all (`fill.stopAll`), what was kept
  /// of each kept.
  | { kind: "fill"; action: "want" | "start" | "stop" | "stopAll"; params: Record<string, unknown> }

/// Where a file read was opened (`from`, as KeptFrom has it), as a call has it; none where it says none, or one that
/// is not that.
function fromOf(params: unknown): { from?: unknown } {
  const from = isObject(params) ? (params as Record<string, unknown>).from : undefined;
  if (from === undefined || from === null) return {};
  const shaped = conform("KeptFrom", from);
  return "ok" in shaped ? { from: shaped.ok } : {};
}

/// Whether a UI can cancel it (`{id, cancel}`), and one gone does: the calls that hold something open for a page, and
/// those that hand it what they read as it comes (`stream`: a player's part of a file, let go of as it seeks elsewhere
/// or closes), so that nothing no page waits for any more goes on coming over the network.
export function cancellable(call: Call): boolean {
  if (call.kind === "chatAround") return call.seq === null;
  return ((call.kind === "stationPreview" || call.kind === "stationFilePart" || call.kind === "driveRead") && call.stream) || call.kind === "previewSocket" || (call.kind === "screen" && call.call.kind === "view") || (call.kind === "terminal" && call.call.kind === "view") || (call.kind === "farview" && call.call.kind === "view");
}

function opStation(op: ops.Request): string | null {
  return "station" in op.target ? op.target.station : null;
}

/// The station a call is about, if any.
export function callStation(call: Call): string | null {
  switch (call.kind) {
    case "op":
    case "profileModels":
    case "chatArchive":
    case "chatChange":
    case "widgetState":
      return opStation(call.op);
    case "profilesReorder":
      return call.station;
    case "choose": {
      const s = call.params.station;
      return typeof s === "string" ? s : null;
    }
    case "adb":
      return call.call.kind === "share" ? call.call.offer.station : null;
    case "plugin":
      return `${call.call.workspace}/${call.call.station}`;
    case "rig":
      return call.call.kind === "setMode" ? `${call.call.workspace}/${call.call.station}` : call.call.kind === "decide" ? call.call.station : null;
    case "screen":
      return call.call.kind === "view" ? call.call.station : null;
    case "terminal":
    case "farview":
      return call.call.kind === "view" ? call.call.station : null;
    case "scheduling":
      return call.call.stations[0] ?? null;
    case "sessionDelete":
      return call.call.station;
    case "decisionForm":
    case "policyForm":
    case "agentEnvForm":
    case "profileFlow":
    case "connectFlow":
    case "slackTokens":
      return call.topic.station as string;
    default:
      return "station" in call && typeof call.station === "string" ? call.station : null;
  }
}

/// Whether a call is one a person does and waits on.
export function counts(call: Call, name: string): boolean {
  switch (call.kind) {
    case "hubConnect":
      return call.op.action !== "admin";
    case "decisionForm":
    case "policyForm":
    case "agentEnvForm":
      return call.action === "save";
    case "profileFlow":
      return call.action === "submit";
    case "connectFlow":
      return ["config", "make", "verify", "register", "create", "pair"].includes(call.action);
    case "slackTokens":
      return call.action === "verify";
    case "profileModels":
    case "profilesReorder":
      return true;
    case "op":
      return call.op.method !== "GET" && !ops.QUIET_WRITES.includes(name);
    // (deleting with its sub-chats shown under way as deleting alone is; what would go with it read quietly)
    case "sessionDelete":
      return call.call.kind === "cascade";
    case "chatArchive":
    case "chatChange":
    case "chatXshare":
    case "chatXshareAdd":
    case "stationJoin":
    case "chatRetry":
    case "chatRetryIn":
    case "chatDiscard":
    case "chatDiscardIn":
      return true;
    case "machineLoginOpen":
    case "chatLatest":
    case "signOut":
    case "deleteAccount":
    case "authBegin":
    case "authPassword":
    case "stationMeasure":
      return true;
    case "decisionAnswer":
    case "decisionReply":
    case "decisionDismiss":
      return true;
    case "wake":
      return call.retry;
    case "choose":
      return call.name === "pick.save" || call.name === "pick.borrow" || call.name === "pick.repick";
    case "attend":
      return name === "notify.set";
    case "ask":
      return name === "dev.signIn";
    case "adb":
      return call.call.kind === "pair" || call.call.kind === "grant";
    case "rig":
      return call.call.kind !== "log";
    case "plugin":
      return call.call.kind !== "sttAudio";
    case "lock":
      return call.name !== "state" && call.name !== "toggle" && call.name !== "dismiss" && call.name !== "pair" && call.name !== "pairCode" && call.name !== "pairCancel";
    case "lockPrompt":
      return call.name === "approvePending";
    case "vault":
      return call.name !== "state" && call.name !== "lock" && call.name !== "open" && call.name !== "browseCandidates";
    case "password":
      return call.name !== "state" && call.name !== "lock" && call.name !== "signinFill";
    case "ways":
    case "stationMark":
    case "presets":
      return true;
    default:
      return false;
  }
}

const S = "string" as const;
/// How long a project group's key may be (`prefs.ts` `groupCollapsedOf`): what `chats.window`'s `group` is held to.
const GROUP_KEY_MOST = 120;
/// What a part of a file a message names (`file.open` with `offset`) is when no `length` is asked.
const FILE_OPEN_PART = 4 * 1024 * 1024;

/// The vault's calls (views/vault.ts).
export const VAULT_CALLS = ["state", "lock", "setup", "setupPreview", "acceptTofu", "rejectTofu", "revealPendingRecovery", "confirmRecovery", "create", "delete", "addDevice", "setMembers", "addMember", "removeMember", "requestJoin", "cancelJoin", "dismissJoin", "ask", "hidePrompt", "prompts", "putItem", "deleteItem", "open", "recover", "approve", "deny", "setLasts", "migrate", "oauthBegin", "oauthComplete", "browseCandidates"];

/// Built-in password manager plugin calls (views/passwords.ts).
export const PASSWORD_CALLS = ["state", "setEnabled", "connect", "unlock", "lock", "sync", "setSettings", "disconnect", "approve", "deny", "signinFill", "saveFromVault"];

/// The workspace lock's calls (views/lock.ts).
export const LOCK_CALLS = ["state", "open", "toggle", "dismiss", "pendingDismiss", "addStation", "joinStation", "renew", "removeDevice", "disable", "switchToMonoid", "pair", "pairCode", "pairCancel", "handOver", "confirmSigner", "restartOwn", "forgetOwn", "adoptNewRoot", "readyNewcomer"];

/// The calls on a new device showing this one's code (views/pair.ts, `lockPrompts`).
export const LOCK_PROMPT_CALLS = ["deny", "hide", "state", "approvePending", "dismissPending"];

/// What `client.metric` reports: a switch of the bar's place, the UI's hangs, the app's first page shown (and, where it
/// was shown before what it shows was there, when that came: `first_page_ready`), a chat opened till its words show, an
/// interaction that waited for the core till every wait it began was over (`interaction`).
const METRIC_KINDS = ["bar_switch", "ui_hang_summary", "first_page", "first_page_ready", "chat_open", "interaction"] as const;
export type MetricKind = (typeof METRIC_KINDS)[number];

/// Strict allowlist of flat attributes accepted by `client.metric` (never user text, paths, or session IDs).
const METRIC_ATTR_ALLOWLIST = new Set([
  "from",
  "to",
  "first",
  "cut",
  "topics_count",
  "composed_ms",
  "bytes",
  "failed",
  "hangs",
  "stalls",
  "shown_s",
  "max_ms",
  "frames",
  "late",
  "blocking",
  "moved_over_8",
  "moved_laid_over_8",
  "gpu_frames",
  "gpu_over_8",
  "gpu_over_16",
  "gpu_over_24",
  "gpu_dropped",
  "gpu_max_ms",
  "layout",
  "win_w",
  "win_h",
  "display_hz",
  "worst_page",
  "in_view_ms",
  "waited",
  "expired",
  "cold_start",
  "wait_core_ms",
  "wait_ws_ms",
  "waiting_seen",
  "cancelled",
  "core_kind",
  "core_decode_ms",
  "worst_frame_ms",
  "worst_tree_ms",
  "worst_msgs_ms",
  "worst_paint_ms",
  "moved_frames",
  "moved_laid_frames",
  "late_vsync",
  "late_vsync_max_ms",
  "present_frames",
  "present_jank",
  "present_missed_beats",
  "active_frames",
  "active_jank",
  "active_low_hz",
  "true_gpu_frames",
  "true_gpu_over_8",
  "true_gpu_over_16",
  "true_gpu_max_ms",
  "present_miss_max_ms",
  "top_hz",
  "core_msgs",
  "core_bytes",
  "moved_core_msgs",
  "moved_core_bytes",
  "moved_core_top",
  "moved_core_max_bytes",
  "sampled",
  "stations_bucket",
  "chats_bucket",
  "stage_frames",
  "queue_over",
  "queue_max_ms",
  "ring_over",
  "ring_max_ms",
  "drawable_over",
  "drawable_max_ms",
  "encode_over",
  "encode_max_ms",
  "job_over",
  "job_max_ms",
  "link_ms_min",
  "link_ms_max",
  "fallback_link",
  "windows",
  "screens",
  "os_major",
  "low_power",
  "thermal_status",
  "gpu_stage_frames",
  "gpu_stage_every",
  "gpu_main_ms",
  "gpu_main_max_ms",
  "gpu_capture_ms",
  "gpu_capture_max_ms",
  "gpu_blur_ms",
  "gpu_blur_max_ms",
  "gpu_adaptive_ms",
  "gpu_adaptive_max_ms",
  "gpu_layer_ms",
  "gpu_layer_max_ms",
  "gpu_other_ms",
  "gpu_other_max_ms",
  "gpu_swap_ms",
  "gpu_swap_max_ms",
  "gpu_stage_total_ms",
  "gpu_stage_total_max_ms",
  "gpu_passes",
  "gpu_passes_max",
  "gpu_glass_mpx",
  "gpu_other_mpx",
  "worst_cpu_ms",
  "worst_note",
  "worst_note_ms",
  "worst_glyph_ms",
  "true_gpu_ms",
  "timed_true_gpu_ms",
  "timed_true_gpu_frames",
  "worst_vol_switches",
  "worst_invol_switches",
  "worst_major_faults",
  "page",
  "via",
  "untold",
]);

function form(name: string, params: unknown, prefix: string, actions: string[]): { topic: Topic; action: string; patch: unknown } | null {
  if (!name.startsWith(prefix)) return null;
  const action = name.slice(prefix.length);
  if (!actions.includes(action)) return null;
  const f = read(params, [
    ["station", S, "req"],
    ["form", S, "req"],
  ]);
  StationAddr.parse(f.station as string);
  if (f.form === "") throw CoreError.invalid(t("core-misc.params.missing_form"));
  const patch = get(params, "input");
  return { topic: { topic: "", station: f.station, form: f.form }, action, patch: patch === undefined ? {} : patch };
}

function b64(text: string, what: string): Uint8Array {
  const bytes = fromBase64(text);
  if (!bytes) throw CoreError.invalid(t(what));
  return bytes;
}

/// The bytes a call carries beside its JSON (a file's part going up), which it must.
function beside(bytes: Uint8Array | undefined): Uint8Array {
  if (bytes === undefined) throw CoreError.invalid(t("core-misc.params.missing", { field: "bytes" }));
  return bytes;
}

/// `bytes`: what the call carries beside its JSON, if anything.
export function parseCall(name: string, params: unknown, bytes?: Uint8Array): Call {
  const flows: [string, string[], "decisionForm" | "policyForm" | "agentEnvForm" | "profileFlow" | "connectFlow" | "slackTokens", string][] = [
    ["automaticDecisions.form.", ["open", "edit", "save", "drop"], "decisionForm", "decisionForm"],
    ["automaticDecisions.policy.", ["open", "edit", "save", "drop"], "policyForm", "policyForm"],
    ["agentEnv.form.", ["open", "edit", "save", "drop"], "agentEnvForm", "agentEnvForm"],
    ["profile.flow.", ["open", "edit", "submit", "drop"], "profileFlow", "profileFlow"],
    ["connect.flow.", ["open", "edit", "go", "config", "make", "verify", "register", "create", "pair", "drop"], "connectFlow", "connectFlow"],
    ["slack.tokens.", ["edit", "verify", "drop"], "slackTokens", "slackTokens"],
  ];
  for (const [prefix, actions, kind, topicName] of flows) {
    const f = form(name, params, prefix, actions);
    if (f) {
      f.topic.topic = topicName;
      return { kind, ...f };
    }
  }
  const attend = parseAttend(name, params);
  if (attend) return { kind: "attend", call: attend };
  const composer = parseComposer(name, params);
  if (composer) return composer;
  const send = (p: unknown) =>
    read(p, [
      ["station", S, "req"],
      ["thread", "u64", "req"],
      ["text", S, "default"],
      ["attachments", "value", "opt"],
      ["quotes", "value", "opt"],
      ["client", S, "opt"],
    ]);
  // `#[serde(default = "empty_list")]`: [] when absent; given (null too), as given.
  const listOf = (field: string) => (isObject(params) && field in params ? (params as Record<string, unknown>)[field] : []);
  const uploads = () => {
    const files = listOf("uploads");
    if (!Array.isArray(files) || files.some((f) => !isObject(f) || typeof f.id !== "string" || !f.id || typeof f.name !== "string" || typeof f.size !== "number" || !Number.isFinite(f.size) || f.size < 0
      || [f.width, f.height].some((n) => n !== undefined && (!Number.isSafeInteger(n) || (n as number) <= 0)))) throw CoreError.invalid("invalid uploads");
    return files as { id: string; name: string; size: number; width?: number; height?: number }[];
  };
  const isEmptySend = (text: string, attachments: unknown, files: unknown[], quotes: unknown) =>
    text.trim() === "" && (!Array.isArray(attachments) || attachments.length === 0) && files.length === 0 && (!Array.isArray(quotes) || quotes.length === 0);
  // Copies into a station's drive (views/transfers.ts): its params read there.
  if (name === "drive.transfer" || name === "drive.transfer.cancel" || name === "drive.transfer.retry") {
    return { kind: "driveTransfer", action: name === "drive.transfer" ? "start" : name === "drive.transfer.cancel" ? "cancel" : "retry", params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  // A station's files as they are browsed (views/browse.ts): their params read there.
  if (BROWSE_CALLS.includes(name)) return { kind: "browse", name, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  // A chat's file downloaded to this device (views/downloads.ts): its params read there.
  if (name === "download.start" || name === "download.retry" || name === "download.take" || name === "download.read" || name === "download.done" || name === "download.cancel" || name === "download.saved") {
    return { kind: "download", action: name.slice(9) as "start" | "retry" | "take" | "read" | "done" | "cancel" | "saved", params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "fill.want" || name === "fill.start" || name === "fill.stop" || name === "fill.stopAll") return { kind: "fill", action: name.slice(5) as "want" | "start" | "stop" | "stopAll", params: isObject(params) ? (params as Record<string, unknown>) : {} };
  if (name === "workspace.renameStation") {
    const p = read(params, [["workspace", S, "req"], ["station", S, "req"]]);
    return { kind: "stationMark", workspace: p.workspace as string, station: p.station as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "progress.set") {
    const p = read(params, [["workspace", S, "req"]]);
    return { kind: "progress", workspace: p.workspace as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "inbox.dismiss" || name === "inbox.snooze") {
    const p = read(params, [["workspace", S, "req"], ["key", S, "req"]]);
    return { kind: "inboxState", action: name === "inbox.dismiss" ? "dismiss" : "snooze", workspace: p.workspace as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "workspaceSettings.set") {
    const p = read(params, [["workspace", S, "req"]]);
    return { kind: "workspaceSettings", workspace: p.workspace as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "gitIdentity.setMine" || name === "gitIdentity.clearMine" || name === "gitIdentity.retry") {
    const p = read(params, [["workspace", S, "req"]]);
    return {
      kind: "gitIdentity",
      action: name.slice("gitIdentity.".length) as "setMine" | "clearMine" | "retry",
      workspace: p.workspace as string,
      params: isObject(params) ? (params as Record<string, unknown>) : {},
    };
  }
  if (name === "board.drafts") {
    const p = read(params, [["workspace", S, "req"]]);
    const rawMerge = get(params, "merge");
    if (rawMerge !== undefined && typeof rawMerge !== "boolean") {
      throw CoreError.invalid(t("core-misc.params.invalid", { error: "merge" }));
    }
    const merge = rawMerge === true;
    const remove = get(params, "remove");
    return { kind: "boardDrafts", workspace: p.workspace as string, drafts: get(params, "drafts"), ...(merge ? { merge: true } : {}), ...(remove !== undefined ? { remove } : {}) };
  }
  if (name === "preset.add" || name === "preset.put" || name === "preset.delete" || name === "preset.copy") {
    const p = read(params, [["station", S, "req"]]);
    StationAddr.parse(p.station as string);
    return { kind: "presets", name: name.slice(7) as "add" | "put" | "delete" | "copy", station: p.station as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "preset.setProject") {
    const p = read(params, [["scope", S, "req"], ["presetId", S, "req"]]);
    const proj = get(params, "project");
    if (proj !== undefined && proj !== null && typeof proj !== "string") {
      throw CoreError.invalid(t("core-misc.params.missing", { field: "project" }));
    }
    return { kind: "presets", name: "setProject", station: "", scope: p.scope as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "chat.classify") {
    const p = read(params, [["station", S, "req"], ["thread", "u64", "req"]]);
    StationAddr.parse(p.station as string);
    return { kind: "projects", name: "classify", scope: ofAddress(p.station as string), params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "proposal.resolve") {
    const p = read(params, [["station", S, "req"], ["thread", "u64", "req"], ["entryN", "u64", "req"], ["action", S, "req"]]);
    StationAddr.parse(p.station as string);
    return { kind: "projects", name: "resolveProposal", scope: ofAddress(p.station as string), params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "project.updateInfo") {
    const p = read(params, [["scope", S, "req"], ["name", S, "req"]]);
    return { kind: "projects", name: "updateInfo", scope: p.scope as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "project.rename" || name === "project.merge") {
    const p = read(params, [["scope", S, "req"], ["from", S, "req"]]);
    const toVal = get(params, "to");
    if (typeof toVal !== "string" || (name === "project.rename" && toVal.trim() === "")) {
      throw CoreError.invalid(t("core-misc.params.missing", { field: "to" }));
    }
    return { kind: "projects", name: name === "project.rename" ? "rename" : "merge", scope: p.scope as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "tag.rename" || name === "tag.delete") {
    const p = read(params, [["scope", S, "req"], ["from", S, "req"]]);
    const toVal = get(params, "to");
    if (name === "tag.rename" && (typeof toVal !== "string" || toVal.trim() === "")) {
      throw CoreError.invalid(t("core-misc.params.missing", { field: "to" }));
    }
    return { kind: "projects", name: name === "tag.rename" ? "renameTag" : "deleteTag", scope: p.scope as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name === "workspace.setRelays" || name === "workspace.setWay") {
    const p = read(params, [["workspace", S, "req"]]);
    return { kind: "ways", name: name === "workspace.setRelays" ? "setRelays" : "setWay", workspace: p.workspace as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name.startsWith("vault.") && VAULT_CALLS.includes(name.slice(6))) {
    const p = read(params, [["workspace", S, "req"]]);
    return { kind: "vault", name: name.slice(6), workspace: p.workspace as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name.startsWith("password.") && PASSWORD_CALLS.includes(name.slice(9))) {
    const p = read(params, [["workspace", S, "req"]]);
    return { kind: "password", name: name.slice(9), workspace: p.workspace as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name.startsWith("lockPrompt.") && LOCK_PROMPT_CALLS.includes(name.slice(11))) {
    const pending = name === "lockPrompt.approvePending" || name === "lockPrompt.dismissPending";
    read(params, pending ? [["id", S, "req"]] : [["device", S, name === "lockPrompt.state" ? "opt" : "req"]]);
    return { kind: "lockPrompt", name: name.slice(11), params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  if (name.startsWith("lock.") && LOCK_CALLS.includes(name.slice(5))) {
    const p = read(params, [["workspace", S, "req"]]);
    return { kind: "lock", name: name.slice(5), workspace: p.workspace as string, params: isObject(params) ? (params as Record<string, unknown>) : {} };
  }
  switch (name) {
    case "auth.begin": {
      const p = read(params, [
        ["redirect_uri", S, "req"],
        ["return_to", S, "req"],
        ["device_name", S, "opt"],
      ]);
      return { kind: "authBegin", redirectUri: p.redirect_uri as string, returnTo: p.return_to as string, deviceName: p.device_name as string | null };
    }
    case "auth.complete":
      return { kind: "authComplete", query: read(params, [["query", S, "req"]]).query as string };
    case "auth.password": {
      const p = read(params, [
        ["email", S, "req"],
        ["password", S, "req"],
        ["device_name", S, "opt"],
      ]);
      return { kind: "authPassword", email: p.email as string, password: p.password as string, deviceName: p.device_name as string | null };
    }
    case "auth.signOut":
      return { kind: "signOut", account: read(params, [["account", S, "req"]]).account as string };
    case "auth.deleteAccount":
      return { kind: "deleteAccount", account: read(params, [["account", S, "req"]]).account as string };
    case "client.error": {
      const p = read(params, [
        ["source", S, "req"],
        ["message", S, "req"],
      ]);
      return { kind: "clientError", source: p.source as string, message: p.message as string };
    }
    case "client.metric": {
      const p = read(params, [
        ["kind", S, "req"],
        ["duration_ms", "f64", "default"],
        ["attrs", "value", "opt"],
      ]);
      const metricKind = p.kind as string;
      if (!(METRIC_KINDS as readonly string[]).includes(metricKind)) {
        throw CoreError.invalid(t("core-misc.params.invalid", { error: `invalid metric kind: ${metricKind}` }));
      }
      const durationMs = Number.isFinite(p.duration_ms as number) && (p.duration_ms as number) >= 0 ? (p.duration_ms as number) : 0;
      const attrs: Record<string, string | number | boolean> = {};
      if (isObject(p.attrs)) {
        for (const [k, v] of Object.entries(p.attrs)) {
          if (!METRIC_ATTR_ALLOWLIST.has(k)) continue;
          if (typeof v === "boolean") attrs[k] = v;
          else if (typeof v === "number" && Number.isFinite(v)) attrs[k] = v;
          else if (typeof v === "string") attrs[k] = [...v].slice(0, 64).join("");
        }
      }
      return { kind: "clientMetric", metricKind: metricKind as MetricKind, durationMs, attrs };
    }
    // Whether the device sends traces, as the app settings say.
    case "client.reports":
      return { kind: "clientReports", on: read(params, [["on", "bool", "req"]]).on as boolean };
    // Accept the page kind from older apps without recording it.
    case "client.shown":
      return { kind: "clientShown", page: read(params, [["page", S, "req"]]).page as string };
    // whether the device's default network is cellular (taken and let be: no transcript is read but those shown on any)
    case "client.network":
      return { kind: "clientNetwork", cellular: read(params, [["cellular", "bool", "req"]]).cellular as boolean };
    case "client.syncAuth":
      return { kind: "clientSyncAuth" };
    case "client.wake": {
      const p = read(params, [
        ["away", "f64", "default"],
        ["network", "bool", "default"],
        ["retry", "bool", "default"],
        ["station", S, "opt"],
      ]);
      return { kind: "wake", away: p.away as number, network: p.network as boolean, retry: p.retry as boolean, station: (p.station as string | undefined) ?? null };
    }
    case "push.key":
      return { kind: "pushKey" };
    case "push.register": {
      const registration = orEmpty(params);
      const kind = get(registration, "kind");
      const text = (k: string) => {
        const v = get(registration, k);
        return typeof v === "string" && v !== "";
      };
      const keys = (k: string) => {
        const v = get(get(registration, "keys"), k);
        return typeof v === "string" && v !== "";
      };
      const ok = kind === "web" ? text("endpoint") && keys("p256dh") && keys("auth") : kind === "fcm" || kind === "apns" ? text("token") : false;
      if (!ok) throw CoreError.invalid(t("core-misc.params.push_registration"));
      return { kind: "pushRegister", registration };
    }
    case "push.unregister":
      return { kind: "pushUnregister" };
    case "chat.create": {
      const p = read(params, [
        ["station", S, "req"],
        ["runtime", S, "req"],
        ["model", S, "opt"],
        ["effort", S, "opt"],
        ["profile", S, "opt"],
        ["profiles", "value", "opt"],
      ]);
      const ask: Record<string, unknown> = { runtime: p.runtime };
      for (const k of ["model", "effort", "profile"]) if (typeof p[k] === "string" && p[k] !== "") ask[k] = p[k];
      if (Array.isArray(p.profiles)) {
        const ids = [...new Set(p.profiles.filter((x): x is string => typeof x === "string" && x !== ""))];
        if (ids.length > 0) ask.profiles = ids;
      }
      return { kind: "chatCreate", station: p.station as string, ask };
    }
  }
  const bySession = get(params, "session") !== undefined && get(params, "thread") === undefined;
  if (bySession && name === "chat.send") {
    const p = read(params, [
      ["station", S, "req"],
      ["session", S, "req"],
      ["text", S, "default"],
      ["attachments", "value", "opt"],
      ["quotes", "value", "opt"],
      ["client", S, "opt"],
      ["serialized", "bool", "opt"],
    ]);
    const attachments = listOf("attachments");
    const quotes = listOf("quotes");
    const files = uploads();
    if (isEmptySend(p.text as string, attachments, files, quotes)) throw CoreError.invalid(t("station.admin.emptyMessage"));
    return { kind: "chatSendTo", station: p.station as string, session: p.session as string, text: p.text as string, attachments, ...(files.length ? { uploads: files } : {}), quotes, client: p.client as string | null, ...(p.serialized === true ? { serialized: true } : {}) };
  }
  if (bySession && (name === "chat.retry" || name === "chat.discard")) {
    const p = read(params, [
      ["station", S, "req"],
      ["session", S, "req"],
      ["id", S, "req"],
    ]);
    return { kind: name === "chat.retry" ? "chatRetryIn" : "chatDiscardIn", station: p.station as string, session: p.session as string, id: p.id as string };
  }
  switch (name) {
    case "chat.send": {
      const p = send(params);
      const serialized = get(params, "serialized") === true;
      const attachments = listOf("attachments");
      const quotes = listOf("quotes");
      const files = uploads();
      if (isEmptySend(p.text as string, attachments, files, quotes)) throw CoreError.invalid(t("station.admin.emptyMessage"));
      return { kind: "chatSend", station: p.station as string, thread: p.thread as number, text: p.text as string, attachments, ...(files.length ? { uploads: files } : {}), quotes, client: p.client as string | null, ...(serialized ? { serialized: true } : {}) };
    }
    case "decision.answer": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["seq", "u64", "req"],
        ["option", S, "opt"],
        ["options", "values", "opt"],
        ["serialized", "bool", "opt"],
      ]);
      const hasOption = p.option !== null;
      const hasOptions = p.options !== null;
      if (hasOption === hasOptions) throw CoreError.invalid(t("core-misc.params.empty_option"));
      let options: string[];
      if (hasOption) {
        const option = (p.option as string).trim();
        if (option === "") throw CoreError.invalid(t("core-misc.params.empty_option"));
        options = [option];
      } else {
        const rawList = p.options as unknown[];
        if (rawList.length === 0) throw CoreError.invalid(t("core-misc.params.empty_option"));
        options = [];
        for (const item of rawList) {
          if (typeof item !== "string" || item.trim() === "") throw CoreError.invalid(t("core-misc.params.empty_option"));
          options.push(item.trim());
        }
      }
      return {
        kind: "decisionAnswer",
        station: p.station as string,
        thread: p.thread as number,
        seq: p.seq as number,
        ...(hasOption ? { option: options[0]! } : { options }),
        ...(p.serialized === true ? { serialized: true } : {}),
      };
    }
    case "decision.reply": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["seq", "u64", "req"],
        ["text", S, "req"],
        ["attachments", "values", "default"],
        ["quotes", "values", "default"],
        ["serialized", "bool", "opt"],
      ]);
      const text = (p.text as string).trim();
      const attachments = p.attachments as unknown[];
      const quotes = p.quotes as unknown[];
      const files = uploads();
      if (text === "" && attachments.length === 0 && files.length === 0 && quotes.length === 0) throw CoreError.invalid(t("core-misc.params.empty_reply"));
      return { kind: "decisionReply", station: p.station as string, thread: p.thread as number, seq: p.seq as number, text, attachments, ...(files.length ? { uploads: files } : {}), quotes, ...(p.serialized === true ? { serialized: true } : {}) };
    }
    case "station.updateNotice": {
      const p = read(params, [
        ["station", S, "req"],
        ["action", S, "req"],
        ["version", S, "opt"],
      ]);
      StationAddr.parse(p.station as string);
      const version = p.version as string | null;
      const action = p.action as string;
      if (!["open", "close", "dismiss"].includes(action) || (action === "dismiss" && (version === null || version === "" || new TextEncoder().encode(version).length > 200))) {
        throw CoreError.invalid(t("core-misc.call.bad_update_notice"));
      }
      return { kind: "stationUpdateNotice", station: p.station as string, action, version };
    }
    case "chat.tabs.open":
    case "chat.tabs.close":
    case "chat.tabs.closeOthers":
    case "chat.tabs.closeRight":
    case "chat.tabs.move":
    case "chat.tabs.reopen":
    case "chat.tabs.front":
    case "chat.tabs.clear":
    case "chat.tabs.replace": {
      const action = name.slice("chat.tabs.".length) as "open" | "close" | "closeOthers" | "closeRight" | "move" | "reopen" | "front" | "clear" | "replace";
      const needsTab = action !== "clear" && action !== "reopen";
      const p = read(params, [
        ["chat", S, "req"],
        ["tab", S, needsTab ? "req" : "opt"],
        ["was", S, action === "replace" ? "req" : "opt"],
        ["to", "u32", action === "move" ? "req" : "opt"],
        ["auto", "bool", "opt"],
      ]);
      if (p.chat === "") throw CoreError.invalid(t("core-misc.params.missing", { field: "chat" }));
      if (needsTab && p.tab === "") throw CoreError.invalid(t("core-misc.params.missing", { field: "tab" }));
      if (action === "replace" && p.was === "") throw CoreError.invalid(t("core-misc.params.missing", { field: "was" }));
      return {
        kind: "chatTabs",
        chat: p.chat as string,
        action,
        tab: needsTab ? (p.tab as string) : null,
        auto: p.auto !== false,
        ...(action === "replace" ? { was: p.was as string } : {}),
        ...(action === "move" ? { to: p.to as number } : {}),
      };
    }
    case "chat.dismissMoveFailed": {
      const p = read(params, [
        ["station", S, "req"],
        ["session", S, "req"],
        ["at", "u64", "req"],
      ]);
      if (p.station === "") throw CoreError.invalid(t("core-misc.params.missing", { field: "station" }));
      if (p.session === "") throw CoreError.invalid(t("core-misc.params.missing", { field: "session" }));
      return { kind: "chatDismissMoveFailed", station: p.station as string, session: p.session as string, at: p.at as number };
    }
    case "chat.retry":
    case "chat.discard": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["id", S, "req"],
      ]);
      return { kind: name === "chat.retry" ? "chatRetry" : "chatDiscard", station: p.station as string, thread: p.thread as number, id: p.id as string };
    }
    case "chat.older": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["rows", "u32", "opt"],
      ]);
      return { kind: "chatOlder", station: p.station as string, thread: p.thread as number, rows: p.rows as number | null };
    }
    case "chat.newer":
    case "chat.latest": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
      ]);
      const kind = name === "chat.newer" ? "chatNewer" : "chatLatest";
      return { kind, station: p.station as string, thread: p.thread as number };
    }
    case "chat.place": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["seq", "u64", "opt"],
        ["offset", "f64", "opt"],
      ]);
      return { kind: "chatPlace", station: p.station as string, thread: p.thread as number, seq: p.seq as number | null, offset: p.offset as number | null };
    }
    case "chat.cc": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["to", "u64", "req"],
        ["on", "bool", "req"],
      ]);
      return { kind: "chatCc", station: p.station as string, thread: p.thread as number, to: p.to as number, on: p.on as boolean };
    }
    case "chats.window": {
      const p = read(params, [
        ["scope", S, "req"],
        ["mine", "bool", "default"],
        ["watching", "bool", "default"],
        ["hidden", "bool", "default"],
        ["unread", "bool", "default"],
        ["project", S, "opt"],
        ["unclassified", "bool", "default"],
        ["tag", S, "opt"],
        ["groupBy", S, "opt"],
        ["rows", "u32", "req"],
        ["group", S, "opt"],
        ["groupRows", "u32", "opt"],
      ]);
      const list = parseTopic({
        topic: "chats",
        scope: p.scope,
        mine: p.mine,
        watching: p.watching,
        hidden: p.hidden,
        ...(p.unread === true ? { unread: true } : {}),
        ...(p.project !== null ? { project: p.project } : {}),
        ...(p.unclassified === true ? { unclassified: true } : {}),
        ...(p.tag !== null ? { tag: p.tag } : {}),
        ...(p.groupBy !== null ? { groupBy: p.groupBy } : {}),
      });
      if (list === null || p.scope === "") throw CoreError.invalid(t("core-misc.params.missing", { field: "scope" }));
      // (a group's rows go with the group they are of: one without the other, an empty group or one longer than a group
      // key may be, `prefs.ts` `groupCollapsedOf`, is refused)
      if ((p.group === null) !== (p.groupRows === null)) throw CoreError.invalid(t("core-misc.params.missing", { field: p.group === null ? "group" : "groupRows" }));
      if (p.group !== null && ((p.group as string) === "" || (p.group as string).length > GROUP_KEY_MOST)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "group" }));
      return { kind: "chatsWindow", list, rows: p.rows as number, ...(p.group !== null ? { group: p.group as string, groupRows: p.groupRows as number } : {}) };
    }
    case "chat.window": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "opt"],
        ["session", S, "opt"],
        ["rows", "u32", "req"],
      ]);
      if (p.thread === null && p.session === null) throw CoreError.invalid(t("core-misc.params.missing", { field: "thread" }));
      return { kind: "chatWindow", station: p.station as string, thread: p.thread as number | null, session: p.session as string | null, rows: p.rows as number };
    }
    case "chat.around": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["seq", "u64", "opt"],
        ["ts", S, "opt"],
      ]);
      // An entry by its number, or a message by its time (a quote's: it names the message it quotes so).
      if (p.seq === null && (p.ts === null || p.ts === "")) throw CoreError.invalid(t("core-misc.params.missing", { field: "seq" }));
      return { kind: "chatAround", station: p.station as string, thread: p.thread as number, seq: p.seq as number | null, ts: p.ts as string | null };
    }
    case "chat.find": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["query", S, "req"],
        ["bring", "bool", "opt"],
      ]);
      return { kind: "chatFind", station: p.station as string, thread: p.thread as number, query: p.query as string, bring: p.bring === true };
    }
    case "chat.outline.find": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["query", S, "req"],
        ["bring", "bool", "opt"],
      ]);
      return { kind: "chatOutlineFind", station: p.station as string, thread: p.thread as number, query: p.query as string, bring: p.bring === true };
    }
    case "chat.outline.rows": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["seqs", "u64s", "opt"],
        ["keys", "strings", "opt"],
      ]);
      if (p.seqs === null && p.keys === null) throw CoreError.invalid(t("core-misc.params.invalid", { error: "missing field `seqs` or `keys`" }));
      const seqs = (p.seqs as number[] | null) ?? [];
      const keys = (p.keys as string[] | null) ?? [];
      if (seqs.length + keys.length > OUTLINE_ROWS) throw CoreError.invalid(t("core-misc.params.invalid", { error: `invalid length ${seqs.length + keys.length}, expected at most ${OUTLINE_ROWS} seqs` }));
      return { kind: "chatOutlineRows", station: p.station as string, thread: p.thread as number, seqs, ...(keys.length > 0 ? { keys } : {}) };
    }
    case "archive.filters": {
      const p = read(params, [
        ["scope", S, "req"],
        ["q", S, "opt"],
        ["limit", "u64", "opt"],
        ["offset", "u64", "opt"],
        ["version", S, "opt"],
      ]);
      return {
        kind: "archiveFilters",
        scope: p.scope as string,
        q: (p.q as string | null) ?? "",
        limit: (p.limit as number | null) ?? 50,
        offset: (p.offset as number | null) ?? 0,
        version: (p.version as string | null) ?? "",
      };
    }
    case "chat.said.mine": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["before", "u64", "opt"],
        ["ceiling", "u64", "opt"],
      ]);
      return { kind: "chatSaidMine", station: p.station as string, thread: p.thread as number, before: p.before as number | null, ceiling: p.ceiling as number | null };
    }
    case "chat.bring": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
      ]);
      return { kind: "chatBring", station: p.station as string, thread: p.thread as number };
    }
    case "history.older": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
      ]);
      return { kind: "historyOlder", station: p.station as string, key: p.key as string };
    }
    case "history.detail": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
        ["from", "u64", "req"],
        ["to", "u64", "req"],
      ]);
      return { kind: "historyDetail", station: p.station as string, key: p.key as string, from: p.from as number, to: p.to as number };
    }
    case "station.measure":
      return { kind: "stationMeasure", station: read(params, [["station", S, "req"]]).station as string };
    case "chat.read": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["seq", "u64", "req"],
      ]);
      return { kind: "chatRead", station: p.station as string, thread: p.thread as number, seq: p.seq as number };
    }
    case "shareIn.open": {
      const p = read(params, [
        ["scope", S, "req"],
        ["source", S, "req"],
        ["station", S, "req"],
        ["id", S, "opt"],
        ["title", S, "opt"],
        ["key", S, "opt"],
      ]);
      const id = typeof p.id === "string" && p.id !== "" ? p.id : null;
      return { kind: "shareIn", scope: p.scope as string, source: p.source as string, title: p.title as string | null, target: { station: p.station as string, ...(id !== null ? { id } : {}) }, key: typeof p.key === "string" && p.key.startsWith("new:") ? p.key : null };
    }
    case "pick.defaultTui":
      return { kind: "choose", name, params: read(params, [["tui", "bool", "req"]]) };
    case "newChat.pick":
    case "newChat.create":
    case "newChat.place":
    case "newChat.migrate":
    case "pick.set":
    case "pick.like":
    case "pick.forget":
    case "pick.save":
    case "pick.repick":
    case "pick.borrow": {
      const p = orEmpty(params);
      const needs = name === "newChat.pick" ? ["scope"] : name === "newChat.create" ? ["station"] : name === "newChat.place" ? ["scope", "key"] : name.startsWith("pick.") ? ["station", "of"] : [];
      const missing = needs.find((f) => {
        const v = get(p, f);
        return typeof v !== "string" || v === "";
      });
      if (missing !== undefined) throw CoreError.invalid(t("core-misc.params.missing", { field: missing }));
      return { kind: "choose", name, params: (isObject(p) ? p : {}) as Record<string, unknown> };
    }
    case "draft.put":
    case "draft.get": {
      const p = orEmpty(params);
      const at = (field: string) => {
        const v = get(p, field);
        return typeof v === "string" && v !== "" ? v : null;
      };
      const key = at("key");
      const byKey = key !== null ? draftAt(key) : null;
      const station = byKey ? byKey[0] : at("station");
      const chat = byKey ? byKey[1] : at("chat");
      if (station === null || chat === null) throw CoreError.invalid(t("core-misc.params.key_or_chat"));
      if (name === "draft.get") return { kind: "draftGet", station, chat };
      const rest: Record<string, unknown> = isObject(p) ? { ...p } : {};
      delete rest.station;
      delete rest.chat;
      delete rest.key;
      const shaped = conform("DraftView", rest);
      if ("error" in shaped) throw CoreError.invalid(t("core-misc.params.invalid", { error: shaped.error }));
      return { kind: "draftPut", station, chat, draft: shaped.ok };
    }
    case "chat.xshare": {
      const p = read(params, [
        ["station", S, "req"],
        ["workspace", S, "opt"],
        ["session", S, "req"],
        ["thread", "u64", "opt"],
        ["to", "strings", "req"],
        ["write", "bool", "default"],
        ["idleMs", "u64", "opt"],
      ]);
      return {
        kind: "chatXshare",
        station: p.station as string,
        workspace: p.workspace as string | null,
        session: p.session as string,
        thread: p.thread as number | null,
        to: [...new Set(p.to as string[])],
        write: p.write as boolean,
        ...(p.idleMs !== null ? { idleMs: p.idleMs as number } : {}),
      };
    }
    case "station.join": {
      const p = read(params, [
        ["workspace", S, "req"],
        ["station", S, "req"],
        ["name", S, "opt"],
        ["mode", S, "opt"],
      ]);
      const mode = p.mode as string | null;
      if (mode !== null && mode !== "full" && mode !== "tasks") {
        throw CoreError.invalid(t("core-misc.params.invalid", { error: `mode: ${mode}` }));
      }
      return { kind: "stationJoin", workspace: p.workspace as string, station: p.station as string, name: p.name as string | null, mode: mode ?? "full" };
    }
    case "chat.ref": {
      const p = read(params, [
        ["station", S, "req"],
        ["id", S, "req"],
        ["title", S, "req"],
        ["base", S, "opt"],
        ["into", S, "opt"],
      ]);
      return { kind: "chatRef", station: p.station as string, id: p.id as string, title: p.title as string, base: p.base as string | null, into: p.into as string | null };
    }
    case "chat.outsideRefs": {
      const p = read(params, [
        ["station", S, "req"],
        ["text", S, "req"],
        ["serialized", "bool", "opt"],
      ]);
      return { kind: "chatOutsideRefs", station: p.station as string, text: p.text as string, ...(p.serialized === true ? { serialized: true } : {}) };
    }
    case "chat.outsideShare": {
      const p = read(params, [
        ["station", S, "req"],
        ["text", S, "req"],
        ["serialized", "bool", "opt"],
        ["draftKey", S, "opt"],
        ["draftId", S, "opt"],
        ["contentRev", "u32", "opt"],
      ]);
      return {
        kind: "chatOutsideShare",
        station: p.station as string,
        text: p.text as string,
        ...(p.serialized === true ? { serialized: true } : {}),
        ...(p.draftKey !== null ? { draftKey: p.draftKey as string } : {}),
        ...(p.draftId !== null ? { draftId: p.draftId as string } : {}),
        ...(p.contentRev !== null ? { contentRev: p.contentRev as number } : {}),
      };
    }
    case "chat.xshareAdd": {
      const p = read(params, [
        ["station", S, "req"],
        ["id", S, "req"],
        ["workspace", S, "req"],
        ["prefer", S, "opt"],
      ]);
      return { kind: "chatXshareAdd", station: p.station as string, id: p.id as string, workspace: p.workspace as string, prefer: p.prefer as string | null };
    }
    case "chat.publishPreview": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
        ["turn", "u64", "opt"],
      ]);
      return { kind: "chatPublishPreview", station: p.station as string, thread: p.thread as number, turn: p.turn as number | null };
    }
    case "chat.refs":
      return { kind: "chatRefsKeep", links: read(params, [["links", "pairs", "req"]]).links as [string, string][] };
    case "prefs.set": {
      const p = orEmpty(params);
      let fill = false;
      let patch = p;
      if (isObject(p)) {
        const rest = { ...p };
        fill = rest.fill === true;
        delete rest.fill;
        patch = rest;
      }
      return { kind: "prefsSet", patch, fill };
    }
    case "keys.set": {
      const p = read(params, [
        ["action", S, "opt"],
        ["keys", "strings", "opt"],
      ]);
      const action = p.action as string | null;
      if (action !== null && !(action in keymap.ACTIONS)) throw CoreError.invalid(t("core-misc.params.invalid", { error: `action: ${action}` }));
      if (action === null && p.keys !== null) throw CoreError.invalid(t("core-misc.params.invalid", { error: "action" }));
      const keys = p.keys === null ? null : (p.keys as string[]).map((said) => {
        const b = keymap.binding(said);
        if (b === null) throw CoreError.invalid(t("core-misc.params.invalid", { error: `keys: ${said}` }));
        return b;
      });
      return { kind: "keysSet", action, keys: keys && [...new Set(keys)] };
    }
    case "client.device":
      return { kind: "clientDevice", facts: orEmpty(params) };
    case "changelog.seen":
      return { kind: "changelogSeen" };
    case "feedback.dismiss": {
      const p = read(params, [
        ["workspace", S, "req"],
        ["id", S, "req"],
        ["reply", S, "req"],
      ]);
      return { kind: "feedbackDismiss", workspace: p.workspace as string, id: p.id as string, reply: p.reply as string };
    }
    case "history.tool": {
      const p = read(params, [
        ["name", S, "req"],
        ["call", S, "req"],
        ["result", S, "opt"],
        ["failed", "bool", "default"],
        ["said", "bool", "default"],
      ]);
      return { kind: "historyTool", name: p.name as string, call: p.call as string, result: p.result as string | null, failed: p.failed as boolean, said: p.said as boolean };
    }
    // What is written, read as every client reads it (refLinks.ts refAt, skillAt, markBefore, marksIn, pastedRefs;
    // pasted.ts; drive.ts nameProblem: a name typed for a file or folder, `text`).
    case "ref.at":
    case "skill.at":
    case "ref.before":
    case "ref.marks":
    case "ref.words":
    case "ref.styles":
    case "ref.enter":
    case "ref.pasted":
    case "paste.info":
    case "drive.check": {
      const p = read(params, [
        ["text", S, "default"],
        ["caret", "f64", "opt"],
        ["here", S, "default"],
      ]);
      const text = p.text as string;
      const caret = p.caret === null ? text.length : Math.max(0, Math.min(text.length, Math.floor(p.caret as number)));
      return { kind: "words", what: name as Extract<Call, { kind: "words" }>["what"], text, caret, here: p.here as string };
    }
    case "chat.find.go": {
      const p = read(params, [
        ["hits", "values", "default"],
        ["at", "value", "opt"],
        ["by", "value", "req"],
        ["from", "f64", "opt"],
        ["to", "f64", "opt"],
        ["drawn", "value", "opt"],
      ]);
      const bad = (what: string) => CoreError.invalid(t("core-misc.params.invalid", { error: what }));
      const num = (v: unknown, what: string) => {
        if (typeof v !== "number" || !Number.isFinite(v)) throw bad(what);
        return v;
      };
      const by = p.by;
      if (by !== -1 && by !== 0 && by !== 1) throw bad("by");
      const hits = (p.hits as unknown[]).map((h) => (isObject(h) ? { seq: num(h.seq, "hits"), count: num(h.count, "hits") } : (() => { throw bad("hits"); })()));
      const at = p.at === null ? null : isObject(p.at) ? { seq: num(p.at.seq, "at"), k: num(p.at.k, "at") } : (() => { throw bad("at"); })();
      const drawn: Record<string, number> = {};
      if (p.drawn !== null) {
        if (!isObject(p.drawn)) throw bad("drawn");
        for (const [seq, n] of Object.entries(p.drawn)) drawn[seq] = num(n, "drawn");
      }
      return { kind: "chatFindGo", hits, at, by, from: p.from as number | null, to: p.to as number | null, drawn };
    }
    case "chat.relayView": {
      const p = read(params, [
        ["connects", "values", "default"],
        ["query", S, "default"],
        ["all", "bool", "opt"],
        ["bot", S, "opt"],
        ["place", S, "opt"],
      ]);
      return { kind: "relayView", connects: readConnects(p.connects), query: p.query as string, all: p.all === true, bot: p.bot as string | null, place: p.place as string | null };
    }
    case "chat.relayMentions": {
      const p = read(params, [
        ["people", "values", "default"],
        ["note", S, "default"],
      ]);
      return { kind: "relayMentions", people: readPeople(p.people), note: p.note as string };
    }
    case "commands.find": {
      const p = read(params, [
        ["query", S, "default"],
        ["offered", "values", "default"],
      ]);
      return { kind: "commandsFind", query: p.query as string, offered: p.offered as unknown[] };
    }
    case "fonts.share":
      return { kind: "fonts", call: { kind: "share", file: read(params, [["file", S, "req"]]).file as string } };
    case "fonts.fetch":
    case "fonts.preview": {
      const id = read(params, [["id", S, "req"]]).id as string;
      return { kind: "fonts", call: name === "fonts.fetch" ? { kind: "fetch", id } : { kind: "preview", id } };
    }
    case "mermaid.load":
      return { kind: "mermaidLoad", bytes: beside(bytes) };
    case "mermaid.chart": {
      const p = read(params, [
        ["code", S, "req"],
        ["dark", "bool", "default"],
        ["colours", "value", "req"],
        ["width", "u32", "req"],
      ]);
      // each colour as `#rrggbb`: what goes into the chart's styles is a colour and nothing else
      const colours = isObject(p.colours) ? p.colours : {};
      const look = { dark: p.dark as boolean } as MermaidLook;
      for (const name of LOOK_COLOURS) {
        const c = colours[name];
        if (typeof c !== "string" || !/^#[0-9a-fA-F]{6}$/.test(c)) throw CoreError.invalid(t("core-misc.params.invalid", { error: `colours.${name}: expected #rrggbb` }));
        look[name] = c;
      }
      return { kind: "mermaidChart", code: p.code as string, look, width: Math.max(200, Math.min(4000, p.width as number)) };
    }
    // The file the app unzipped comes beside the call.
    case "fonts.file":
    case "fonts.keep": {
      const sha256 = read(params, [["sha256", S, "req"]]).sha256 as string;
      return { kind: "fonts", call: name === "fonts.file" ? { kind: "file", sha256 } : { kind: "keep", sha256, bytes: beside(bytes) } };
    }
    // A file going up comes beside the call, not in it.
    case "station.upload": {
      const p = read(params, [
        ["station", S, "req"],
        ["name", S, "req"],
      ]);
      return { kind: "stationUpload", bytes: beside(bytes), station: p.station as string, name: p.name as string };
    }
    case "station.upload.part": {
      const p = read(params, [
        ["station", S, "req"],
        ["id", S, "req"],
        ["name", S, "req"],
        ["size", "u64", "req"],
        ["offset", "u64", "req"],
        ["progress", "bool", "default"],
      ]);
      return { kind: "stationUploadPart", station: p.station as string, id: p.id as string, name: p.name as string, size: p.size as number, offset: p.offset as number, bytes: beside(bytes), progress: p.progress as boolean };
    }
    case "station.file": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
        ["name", S, "req"],
        ["thumb", "bool", "default"],
        ["progress", "bool", "default"],
        ["keep", "bool", "default"],
        ["size", "f64", "opt"],
        ["preview", "bool", "default"],
        ["previewOnly", "bool", "default"],
      ]);
      const keep = p.keep && !p.thumb && p.size !== null ? (p.size as number) : null;
      return {
        kind: "stationFile", station: p.station as string, key: p.key as string, name: p.name as string, thumb: p.thumb as boolean, progress: p.progress as boolean,
        keep, ...(p.preview && keep !== null ? { preview: true as const } : {}), ...(p.preview && p.previewOnly && keep !== null ? { previewOnly: true as const } : {}), ...fromOf(params),
      };
    }
    case "station.file.part": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
        ["name", S, "req"],
        ["offset", "u64", "req"],
        ["length", "u64", "req"],
        ["progress", "bool", "default"],
        ["stream", "bool", "default"],
        ["keep", "bool", "default"],
        ["size", "f64", "opt"],
      ]);
      return {
        kind: "stationFilePart", station: p.station as string, key: p.key as string, name: p.name as string, offset: p.offset as number, length: p.length as number, progress: p.progress as boolean, stream: p.stream as boolean,
        keep: p.keep && p.size !== null ? (p.size as number) : null, ...fromOf(params),
      };
    }
    // The station's drive: a part of a file read, a part of one written, a folder read again.
    case "drive.read": {
      const p = read(params, [
        ["station", S, "req"],
        ["root", S, "req"],
        ["path", S, "req"],
        ["offset", "u64", "req"],
        ["length", "u64", "req"],
        ["progress", "bool", "default"],
        ["stream", "bool", "default"],
        ["keep", S, "opt"],
        ["mtime", "f64", "opt"],
        ["size", "f64", "opt"],
      ]);
      if (p.keep !== null && p.keep !== "file" && p.keep !== "played") throw CoreError.invalid(`keep: ${String(p.keep)}`);
      const said = p.keep !== null && p.mtime !== null && p.size !== null;
      return {
        kind: "driveRead", station: p.station as string, root: p.root as string, path: p.path as string, offset: p.offset as number, length: p.length as number, progress: p.progress as boolean, stream: p.stream as boolean,
        keep: said ? (p.keep as KeepKind) : null, mtime: said ? (p.mtime as number) : null, size: said ? (p.size as number) : null, ...fromOf(params),
      };
    }
    case "drive.upload.part": {
      const p = read(params, [
        ["station", S, "req"],
        ["root", S, "req"],
        ["path", S, "req"],
        ["id", S, "req"],
        ["offset", "u64", "req"],
        ["total", "u64", "req"],
        ["replace", "bool", "default"],
        ["length", "u64", "opt"],
      ]);
      // A file the app's host holds (`blob: {hostFile, size, type}`, made a FileSource or the page's File by the host's
      // bridge as `composer.add`'s are: hosts/bridge.ts, web/src/mbui/core.ts): the part read of it here, `length` of
      // it from `offset`; else the part's bytes beside the call.
      const from = (params as { blob?: unknown } | null)?.blob;
      const held = from instanceof FileSource || isBlob(from) ? from : null;
      if (held !== null && p.length === null) throw CoreError.invalid(t("core-misc.params.missing", { field: "length" }));
      return {
        kind: "driveUploadPart", station: p.station as string, root: p.root as string, path: p.path as string, id: p.id as string, offset: p.offset as number, total: p.total as number,
        replace: p.replace as boolean, bytes: held !== null ? { from: held, length: p.length as number } : beside(bytes),
      };
    }
    // A file the app's host holds let go of there, its upload over (drive.upload.part's `blob`).
    case "drive.upload.release": {
      const from = (params as { blob?: unknown } | null)?.blob;
      return { kind: "driveUploadRelease", held: from instanceof FileSource ? from : null };
    }
    // Where a file of a drive was left (a book's place, a video's time): kept on this device, its `drivePlace`.
    case "drive.place": {
      const p = read(params, [
        ["station", S, "req"],
        ["root", S, "req"],
        ["path", S, "req"],
        ["at", "f64", "req"],
        ["of", "f64", "opt"],
      ]);
      return { kind: "drivePlace", station: p.station as string, root: p.root as string, path: p.path as string, at: p.at as number, of: (p.of as number | null) ?? null };
    }
    case "machineLogin.open": {
      const p = read(params, [
        ["station", S, "req"],
        ["id", S, "req"],
        ["here", "bool", "default"],
      ]);
      return { kind: "machineLoginOpen", station: p.station as string, id: p.id as string, here: p.here === true };
    }
    case "drive.refresh": {
      const p = read(params, [
        ["station", S, "req"],
        ["root", S, "req"],
        ["path", S, "default"],
      ]);
      return { kind: "driveRefresh", station: p.station as string, root: p.root as string, path: p.path as string };
    }
    // A file a message names, whole, its bytes beside the answer (as the station's op, from before, put them in it);
    // with `offset` and `length`, a part of it. With `kept`, only what this device kept of it, asking no station
    // (`not_kept` where it keeps none): shown at once, while it is asked again without. With `played`, a video's or
    // song's parts as played, kept as a drive's are (drive-kept.ts `played`), not with the files read whole.
    case "file.open": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
        ["path", S, "req"],
        ["offset", "u64", "opt"],
        ["length", "u64", "opt"],
        ["kept", "bool", "opt"],
        ["played", "bool", "opt"],
      ]);
      const range = p.offset === null && p.length === null ? null : { offset: (p.offset as number | null) ?? 0, length: (p.length as number | null) ?? FILE_OPEN_PART };
      return { kind: "fileOpen", station: p.station as string, key: p.key as string, path: p.path as string, range, kept: p.kept === true, played: p.played === true };
    }
    // A link's card's picture (`which`: icon, image, avatar) and a file's peek's, as their topics (`linkPreview`,
    // `filePeek`) read them last, their bytes beside `{ type }`: what those topics say of them is a token alone.
    case "link.preview.picture": {
      const p = read(params, [
        ["station", S, "req"],
        ["url", S, "req"],
        ["which", S, "req"],
      ]);
      if (!(LINK_PICTURES as readonly string[]).includes(p.which as string)) throw CoreError.invalid(`which: ${String(p.which)}`);
      return { kind: "linkPicture", station: p.station as string, url: p.url as string, which: p.which as LinkPicture };
    }
    case "file.peek.picture": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
        ["path", S, "req"],
        ["line", "u32", "opt"],
      ]);
      return { kind: "peekPicture", station: p.station as string, key: p.key as string, path: p.path as string, line: (p.line as number | null) ?? null };
    }
    case "station.poster": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
        ["name", S, "req"],
        ["refresh", "bool", "default"],
      ]);
      return { kind: "stationPoster", station: p.station as string, key: p.key as string, name: p.name as string, refresh: p.refresh as boolean };
    }
    case "cache.usage": {
      const p = read(params, [["first", "u32", "opt"]]);
      return { kind: "cacheUsage", first: (p.first as number | null) ?? null };
    }
    case "usage.csv": {
      const p = parseUsageCsvParams(params);
      return { kind: "usageCsv", ...p };
    }
    case "code.ink": {
      const p = read(params, [
        ["code", S, "req"],
        ["lang", S, "req"],
      ]);
      return { kind: "codeInk", code: p.code as string, lang: p.lang as string };
    }
    case "markdown":
      return { kind: "markdown", text: read(params, [["text", S, "req"]]).text as string };
    case "reader.book": {
      const p = read(params, [
        ["markdown", "bool", "default"],
        ["text", S, "opt"],
        ["withText", "bool", "default"],
        ["tree", "bool", "default"],
      ]);
      const text = (p.text as string | undefined) ?? new TextDecoder().decode(beside(bytes));
      return { kind: "readerBook", text, markdown: p.markdown as boolean, withText: p.withText as boolean, tree: p.tree as boolean };
    }
    case "reader.text":
      return { kind: "readerText", id: read(params, [["id", "u64", "req"]]).id as number };
    case "reader.search": {
      const p = read(params, [
        ["id", "u64", "req"],
        ["query", S, "req"],
        ["limit", "u64", "opt"],
      ]);
      return { kind: "readerSearch", id: p.id as number, query: p.query as string, limit: (p.limit as number | undefined) ?? 500 };
    }
    case "drive.kept.clear":
      return { kind: "driveKeptClear" };
    case "cache.file.clear": {
      const p = read(params, [
        ["station", S, "req"],
        ["key", S, "req"],
        ["name", S, "req"],
      ]);
      return { kind: "cacheFileClear", station: p.station as string, key: p.key as string, name: p.name as string };
    }
    case "cache.clear": {
      const p = read(params, [
        ["station", S, "req"],
        ["thread", "u64", "req"],
      ]);
      return { kind: "cacheClear", station: p.station as string, thread: p.thread as number };
    }
    case "cache.clearAll":
      return { kind: "cacheClearAll" };
    case "station.preview": {
      const p = read(params, [
        ["station", S, "req"],
        ["port", "u16", "req"],
        ["method", S, "req"],
        ["path", S, "req"],
        ["headers", "pairs", "default"],
        ["stream", "bool", "default"],
      ]);
      // Its body, if it has one, beside the call.
      return {
        kind: "stationPreview",
        body: bytes ?? new Uint8Array(),
        station: p.station as string,
        port: p.port as number,
        method: p.method as string,
        path: p.path as string,
        headers: p.headers as [string, string][],
        stream: p.stream as boolean,
      };
    }
    case "preview.socket": {
      const p = read(params, [
        ["station", S, "req"],
        ["port", "u16", "req"],
        ["path", S, "req"],
        ["headers", "pairs", "default"],
        ["socket", S, "req"],
      ]);
      return { kind: "previewSocket", station: p.station as string, port: p.port as number, path: p.path as string, headers: p.headers as [string, string][], socket: p.socket as string };
    }
    case "preview.socket.send": {
      const p = read(params, [
        ["socket", S, "req"],
        ["text", S, "opt"],
        ["binary", "bool", "default"],
        ["close", "close", "opt"],
      ]);
      // A binary frame's bytes beside the call (`binary: true`).
      const given = [p.text !== null, p.binary === true, p.close !== null].filter(Boolean).length;
      if (given !== 1) throw CoreError.invalid(t("core-misc.params.one_frame"));
      const frame: SocketFrame = p.text !== null ? { text: p.text as string } : p.binary === true ? { binary: beside(bytes) } : { close: p.close as [number, string] };
      return { kind: "previewSocketSend", socket: p.socket as string, frame };
    }
    case "migrate": {
      const p = read(params, [
        ["accounts", "value", "opt"],
        ["device", S, "opt"],
      ]);
      let device: Uint8Array | null = null;
      if (p.device !== null) {
        device = b64(p.device as string, "core-misc.call.base64.device_key");
        if (device.length !== 32) throw CoreError.invalid(t("core-misc.params.device_key_size"));
      }
      return { kind: "migrate", accounts: p.accounts === null ? null : p.accounts, device };
    }
  }
  if (name === "profiles.reorder") {
    const p = read(params, [
      ["scope", S, "opt"],
      ["station", S, "opt"],
      ["keys", "strings", "req"],
    ]);
    const scope = p.scope as string | null;
    const station = p.station as string | null;
    if ((scope === null || scope === "") && (station === null || station === "")) {
      throw CoreError.invalid(t("core-misc.params.missing_station"));
    }
    return { kind: "profilesReorder", scope: scope ?? "", station: station === "" ? null : station, keys: p.keys as string[] };
  }
  if (name === "profile.put" && MODEL_EDIT_FIELDS.some((field) => get(get(params, "input"), field) !== undefined)) {
    const op = ops.request(name, params)!;
    const input = get(params, "input");
    const models = get(input, "models");
    const disabledModels = get(input, "disabledModels");
    if (!modelDeltaValid(input)) throw CoreError.invalid(t("core-misc.params.bad_models"));
    if (models !== undefined && (!Array.isArray(models) || !models.every((m) => typeof m === "string"))) throw CoreError.invalid(t("core-misc.params.bad_models"));
    if (disabledModels !== undefined && disabledModels !== null && (!Array.isArray(disabledModels) || !disabledModels.every((m) => typeof m === "string"))) {
      throw CoreError.invalid(t("core-misc.params.bad_models"));
    }
    const id = get(params, "id");
    return { kind: "profileModels", op, id: typeof id === "string" ? id : "" };
  }
  // What a visualization's widget kept, read (`state` undefined) or kept: kept on the device as well (station/calls.ts
  // widgetState).
  if (name === "widget.state" || name === "widget.setState") {
    const p = orEmpty(params);
    const op = ops.request(name, p)!;
    const [key, path] = [get(p, "key"), get(p, "path")];
    return { kind: "widgetState", op, key: typeof key === "string" ? key : "", path: typeof path === "string" ? path : "", state: name === "widget.state" ? undefined : (get(p, "state") ?? null) };
  }
  if (name === "chat.archive") {
    const p = orEmpty(params);
    const op = ops.request(name, p)!;
    const session = get(p, "session");
    const thread = get(p, "thread");
    return { kind: "chatArchive", op, thread: typeof thread === "number" && Number.isInteger(thread) && thread >= 0 ? thread : null, session: typeof session === "string" ? session : "", archived: get(p, "archived") === true };
  }
  if (name === "decision.dismiss") {
    const p = orEmpty(params);
    const op = ops.request(name, p)!;
    return { kind: "decisionDismiss", op, station: "station" in op.target ? op.target.station : "", thread: get(p, "thread") as number, seq: get(p, "seq") as number };
  }
  if (name === "chat.rename" || name === "chat.pin" || name === "chat.keep" || name === "chat.hide" || name === "chat.mute") {
    const p = orEmpty(params);
    const op = ops.request(name, p)!;
    const session = get(p, "session");
    const thread = get(p, "thread");
    const rawTitle = get(p, "title");
    const title = name === "chat.rename" ? (typeof rawTitle === "string" ? rawTitle : "").trim() : "";
    return {
      kind: "chatChange",
      op,
      thread: typeof thread === "number" && Number.isInteger(thread) && thread >= 0 ? thread : null,
      session: typeof session === "string" ? session : "",
      title: name === "chat.rename" && title !== "" ? title : null,
      pinned: name === "chat.pin" ? get(p, "pinned") === true : null,
      keep: name === "chat.keep" ? get(p, "kept") !== false : null,
      hidden: name === "chat.hide" ? get(p, "hidden") === true : null,
      muted: name === "chat.mute" ? get(p, "muted") === true : null,
    };
  }
  const p = orEmpty(params);
  const hub = ops.hubOperation(name, p);
  if (hub !== null) return { kind: "hubConnect", op: hub };
  const adb = parseAdb(name, p);
  if (adb) return { kind: "adb", call: adb };
  const rig = parseRig(name, p);
  if (rig) return { kind: "rig", call: rig };
  const plugin = parsePlugin(name, p);
  if (plugin) return { kind: "plugin", call: plugin };
  const device = parseDevice(name, p);
  if (device) return { kind: "device", call: device };
  const screen = parseScreen(name, p, bytes);
  if (screen) return { kind: "screen", call: screen };
  const terminal = parseTerminal(name, p, bytes);
  if (terminal) return { kind: "terminal", call: terminal };
  const farview = parseFarview(name, p, bytes);
  if (farview) return { kind: "farview", call: farview };
  const scheduling = parseScheduling(name, p);
  if (scheduling) return { kind: "scheduling", call: scheduling };
  const sessionDelete = parseSessionDelete(name, p);
  if (sessionDelete) return { kind: "sessionDelete", call: sessionDelete };
  const ask = parseAsk(name, p);
  if (ask) return { kind: "ask", ask };
  const op = ops.request(name, p);
  if (op) return { kind: "op", op };
  throw new CoreError("unknown_call", t("core-misc.call.unknown", { name }));
}
