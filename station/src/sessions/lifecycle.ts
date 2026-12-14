import { modelSpeed, type ModelSpeed } from "../../../shared/model-speed.ts";
// Sessions and chats as people make, change, archive and delete them (the Rust station's hub.rs: new_session, open_chat,
// add_to_thread, say, bind_single, configure, archive, archive_chat, auto_archive, delete_session,
// continue_machine_session). Archiving here is the record (archived, hidden) and what goes with it (the process ends,
// other stations are told); packing an archived session's files is the hub's ColdStorage.
import { latest as latestNote } from "../agents/migrations.ts";
import { COPY as PRESET_COPY_FILE, NoPreset, type PresetCopy, keepCopy, presetRefusal } from "./presets.ts";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { AGY_ID, agyHomes, agyKept, agyLetGo, withAgyLock } from "../agents/agy-kept.ts";
import { acpSessions, parseAcpSessionId } from "../agents/generic-acp-id.ts";
import { fxForget, fxSessionStore } from "../agents/fx.ts";
import { withAgyMachineFiles } from "./agy-machine.ts";
import { cloneFile } from "../ops/clone.ts";
import { DISK_LOW_BYTES } from "../ops/disk.ts";
import { PlaceRefused } from "../ops/places.ts";
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { Said, type Lang, stationLang } from "../ops/i18n.ts";
import { CodedRefusal, type NoticeCode, code, render } from "../ops/notice-code.ts";
import { clean, inside, samePath, within } from "../ops/paths.ts";
import { RELIEVE_FULL_EVERY_MS, pruneRepoWorktrees, relieveAgyOrphans, relieveOrphanTranscripts, treeBytes } from "../ops/storage.ts";
import { IDLE_MEASURED_MAX, emptyUpkeepState, patchUpkeepState } from "../ops/upkeep-state.ts";
import { REPO_GIT_TIMEOUT_MS, type RepoGitRun, isProcessFile, listSharedClones, pruneRepoBranchesIn, runRepoGit, runUploadGit } from "../ops/repo-branches.ts";
import { checkContext } from "./context-cap.ts";
import { type MachineSession, type Roots, ROLLOUT_DEPTH, ROLLOUT_ENTRIES, extension, rolloutOf } from "../read/machine.ts";
import { usageNow } from "../read/usage.ts";
import { homesFirst, sessionPlaces, sharedTranscripts } from "../read/transcript.ts";
import { removeMarSession } from "../read/mar-files.ts";
import { transcriptPathsSoon, transcriptSourcesSoon } from "../read/transcript-soon.ts";
import { forgetMarksSoon, marksDir } from "../read/transcripts.ts";
import { walkBounded, yieldLoop } from "../ops/walk.ts";
import { ARCHIVED_WORKSPACE_BATCH, AUTO, type ArchivedWorkspace, type Attachment, IDLE_UNARCHIVED_BATCH, MANUAL, RUNTIME_SESSIONS_BATCH, type Quote, STILLFAIL_SURFACE, type ThreadRow, type WorkOf, type ArchiveLook, type SessionRow, recentConversations } from "../store/store.ts";
import { CMFT_READY, shortLivedChats } from "../store/cmft-retention.ts";
import { sessionBindingsReady } from "../store/session-bindings-index.ts";
import { archiveMarksReady } from "../store/archive-mark-index.ts";
import type { SessionChange } from "./accounts.ts";
import { runChanged, runShown } from "./run-change.ts";
import { legacyClaudeTmp } from "./cold.ts";
import { collectWorktreeRegistrations, jsonlFilesSoon, packed, removeWorktreeRegistrations, unlockWorktrees, withLock } from "./archive.ts";
import { agentHomes } from "./agent-home.ts";
import { safeUrl } from "./clones.ts";
import { roomOfSoon } from "./footprint.ts";
import { needsSharedRestore, withPreparedUploads } from "./shared-uploads.ts";
import type { UploadTransfer } from "../store/attachment-paths.ts";
import { isExternalWorkspace, isStationUploadName, sessionUploadSearchDirs, sessionUploadsDir } from "./uploads-dir.ts";
import { dir as thumbsDir, idOf as thumbIdOf } from "../drive/thumbs.ts";
import { hash as remoteHash } from "../jobs/remote.ts";
import { noProfileHereCode, type Profile, type Runtime, runtimeNamed, runtimeTitle } from "./config.ts";
import { NO_MODEL_ENABLED, serves } from "./pool.ts";
import { billedPerUse, FAST_RUNTIMES } from "../agents/profiles.ts";
import { migratePresetProjectsByRenames, parsePresetProjectsMeta } from "../api/routes/preset-projects.ts";
import { ensureProjectRegistered } from "../projects/info.ts";
import { CLIENT_KEY_KEPT_MS, type Hub, connectOf, newChatKey, newSingleSessionKey, newToken } from "./hub.ts";
import { peersOf } from "./others.ts";
import { CONFIGURE } from "./chat-configure.ts";
import { INTERNAL_CHANNEL, INTERNAL_CONNECT, chatKey, chatWorkspace } from "./internal.ts";
import { STATION_AUTHOR, normalizeProject } from "../store/rows.ts";
import { presetProjectsOf } from "../../../shared/preset-records.ts";

/// A session of its own, talked to in the station's chat.
export type NewChat = {
  runtime: Runtime;
  profile?: string | null;
  profiles?: string[] | null;
  model?: string | null;
  effort?: string | null;
  fast?: boolean | null;
  speed?: ModelSpeed | null;
  tui?: boolean;
  /// The most context it runs with, in tokens (sessions/context-cap.ts); none: the model's whole window.
  context?: number | null;
  title?: string | null;
  createdBy: string;
  /// The creator's account `sub` (for reading per-person carried preset project preferences).
  createdBySub?: string | null;
  /// Explicit project override (`""` or `null` unclassified, non-empty project name); undefined defers to preset preference / agent.
  project?: string | null;
  /// The key the asking client knows it by until it is made (`clientKey`): the sidebar's rows say it for a while.
  clientKey?: string | null;
  /// The workspace its chat is in (the asker's, or the opening session's); absent: the station's home one.
  ws?: string | null;
  /// The preset it is opened with (presets.ts), its copy kept with it; or the copy itself, another station's preset as
  /// the app read it there (`presetCopy`).
  preset?: string | null;
  presetCopy?: PresetCopy | null;
};

/// Main's English text of a refusal here, its code beside it; the status is the route's (`as(400, …)` of routes/hub.ts).
const withCode = (text: string, errorCode: NoticeCode) => new CodedRefusal(text, { errorCode });

function checkSpeed(runtime: string, speed: ModelSpeed | null | undefined, supportsUltrafast: boolean, lang: Lang): void {
  if (speed == null) return;
  if (modelSpeed(speed) === null || !FAST_RUNTIMES.includes(runtime as Runtime)) throw new Said(code("station.speed.invalid"), lang);
  if (speed === "ultrafast" && (runtime !== "codex" || !supportsUltrafast)) {
    throw new Said(code("station.speed.ultrafast_unavailable"), lang);
  }
}

const trimmed = (v: string | null | undefined) => {
  const t = v?.trim();
  return t ? t : null;
};

/// Points a single-session connect at a session: an existing one (any session on the same runtime, whichever connect
/// started it) or, with null, a new empty one. The bound session's key.
export async function bindSingle(hub: Hub, connectId: string, target: string | null, title: string | null, createdBy: string | null): Promise<string> {
  return hub.oneSingle(connectId, () => bindSingleInTurn(hub, connectId, target, title, createdBy));
}

async function bindSingleInTurn(hub: Hub, connectId: string, target: string | null, title: string | null, createdBy: string | null): Promise<string> {
  const config = hub.config();
  const connect = connectOf(config, connectId);
  if (connect.mode !== "single-session") throw new Error(`connect ${connectId} is not single-session`);
  if (target === null) {
    const key = newSingleSessionKey(connect.id);
    await hub.createSession(config, key, connect, "all", null, trimmed(title), createdBy);
    hub.store.setBinding(connect.id, key);
    return key;
  }
  const row = hub.store.getSession(target);
  if (!row) throw withCode(`unknown session ${target}`, code("station.refused.chat.gone"));
  if (row.runtime !== connect.bind.runtime) throw new Error(`session ${target} runs ${row.runtime}, the connect runs ${connect.bind.runtime}`);
  // A connect's sessions are its workspace's chats: none of another workspace.
  const home = hub.workspaces()[0] ?? null;
  if (home !== null && hub.wsOf(row) !== (connect.workspace ?? home)) throw new Error(`session ${target} is in another workspace than the connect`);
  hub.store.setBinding(connect.id, target);
  log.info("hub", "single-session connect rebound", { connect: connect.id, session: target });
  return target;
}

/// Ensures the conversation's home chat exists (idempotent, §3.3): returns the existing home chat if present,
/// otherwise creates it with `home = conversationOf(session)`, title from the anchor's session title, and all
/// conversation members that have not left their birth thread (or `[session]` if all have left).
export function ensureConversationChat(hub: Hub, session: string, createdBy: string, title: string | null): ThreadRow {
  if (!hub.internal) throw new Error("still.fail chat is not available");
  const row = hub.store.getSession(session);
  if (!row) throw new Error(`unknown session ${session}`);
  const existing = hub.store.homeChat(session);
  if (existing !== null) return existing;
  const anchor = hub.store.conversationOf(session);
  const anchorRow = hub.store.getSession(anchor) ?? row;
  const name = title ?? anchorRow.title;
  const thread = hub.store.openThreadOf(STILLFAIL_SURFACE, INTERNAL_CHANNEL, hub.nextTs(), name, createdBy, anchor);
  hub.store.carryHiddenFromOrigin(thread.id, anchor);
  const active = hub.store.activeConversationMembers(anchor, session);
  const ordered = active.includes(anchor) ? [anchor, ...active.filter((m) => m !== anchor)] : active;
  for (const member of ordered) {
    hub.store.joinThread(thread.id, member, INTERNAL_CONNECT);
  }
  return thread;
}

/// Opens a chat on the station's pages with a session in it. More sessions can join it later (addToThread).
export function openChat(hub: Hub, session: string, createdBy: string, title: string | null, initialProject?: string | null): ThreadRow {
  if (!hub.internal) throw new Error("still.fail chat is not available");
  const row = hub.store.getSession(session);
  if (!row) throw new Error(`unknown session ${session}`);
  // The first chat made with a session is its own; later ones are chats of their own (ThreadRow.home).
  const home = hub.store.homeChat(session) !== null ? null : session;
  // Its own chat keeps the name the session was given before it had one.
  const name = title ?? (home !== null ? row.title : null);
  return hub.store.openChatAtomic(STILLFAIL_SURFACE, INTERNAL_CHANNEL, hub.nextTs(), name, createdBy, home, session, INTERNAL_CONNECT, initialProject);
}

function stillfailChat(hub: Hub, thread: number): ThreadRow {
  const row = hub.store.getThread(thread);
  if (!row || row.surface !== STILLFAIL_SURFACE) throw new Error(`no still.fail chat ${thread}`);
  return row;
}

/// Brings another session into a chat on the station's pages; it hears what is said from then on.
export function addToThread(hub: Hub, thread: number, session: string) {
  stillfailChat(hub, thread);
  const row = hub.store.getSession(session);
  if (row === null) throw new Error(`unknown session ${session}`);
  // A chat is one workspace's: no session of another joins it. Outside any workspace, all are
  // the same one's.
  const there = hub.store.threadSessions(thread)[0];
  if (hub.workspaces().length > 0 && there !== undefined && hub.wsOf(there.session) !== hub.wsOf(row)) throw new Error(`session ${session} is in another workspace than the chat`);
  hub.store.joinThread(thread, session, INTERNAL_CONNECT);
}

/// A person's message in a chat on the station's pages: recorded with its quotes and files and delivered to every
/// session in the chat, like a Slack message. `client`: the app it was sent from, as it said. Its entry number.
export function say(hub: Hub, thread: number, user: string, text: string, attachments: Attachment[] = [], quotes: Quote[] = [], client: string | null = null,
  once?: { before: () => void; inserted: (n: number) => void; targets: () => string[]; workspace: string | null }): number {
  const checkChat = () => {
    stillfailChat(hub, thread);
    if (hub.store.manuallyArchived(thread)) throw new Said(code("station.chat.archived"), stationLang());
  };
  checkChat();
  const before = once === undefined ? undefined : () => { once.before(); checkChat(); };
  const [n, fresh] = hub.store.insertMessage({ thread, ts: hub.nextTs(), authorKind: "person", author: user, text, attachments, quotes, client }, before, once?.inserted);
  // A different process may have used the same timestamp. It is not this keyed write and must not be delivered as it.
  if (once !== undefined && !fresh) throw new Error("message timestamp already used; retry the write");
  const sessions = once?.targets() ?? hub.store.threadSessions(thread).map((m) => m.session);
  hub.deliver(thread, n, sessions, text, once === undefined ? undefined : { workspace: once.workspace });
  return n;
}

/// A session of its own, talked to in the station's chat: the runtime, model and effort chosen by whoever starts it
/// rather than a connect's, and the profile: one given keeps it there; else the pool picks one with the model on. Only
/// the profiles allowed in its workspace.
export async function newSession(hub: Hub, options: NewChat, lang: Lang = stationLang()): Promise<[string, ThreadRow]> {
  // Validate explicit project BEFORE any DB/disk/clientKey side effects so invalid names never leave orphan sessions.
  const validatedProject =
    options.project === undefined
      ? undefined
      : options.project === null
        ? null
        : normalizeProject(options.project);
  const checkedOptions = validatedProject === options.project ? options : { ...options, project: validatedProject };
  const client = trimmed(checkedOptions.clientKey);
  // A reply can be lost when the station restarts. The same request must find the rows already made, including when
  // the process stopped between inserting the session, the thread and its membership.
  const key = client === null ? newChatKey() : chatKey(`c-${createHash("sha256").update(JSON.stringify([checkedOptions.ws ?? null, checkedOptions.createdBy, client])).digest("hex").slice(0, 32)}`, (k) => hub.store.getSession(k) !== null);
  // The same request again while this one waits on the disk (a retry): it waits for this one, then finds what it made,
  // picking no account and writing nothing.
  return client === null ? sessionMade(hub, key, client, checkedOptions, lang) : oneByKey(hub, key, () => sessionMade(hub, key, client, checkedOptions, lang));
}

/// The new sessions being made by their keys, of each hub (`newSession`).
const making = new WeakMap<Hub, Map<string, Promise<unknown>>>();
function oneByKey<T>(hub: Hub, key: string, f: () => Promise<T>): Promise<T> {
  let mine = making.get(hub);
  if (mine === undefined) making.set(hub, (mine = new Map()));
  const run = (mine.get(key) ?? Promise.resolve()).then(f, f);
  const done = run.then(() => {}, () => {});
  mine.set(key, done);
  void done.then(() => {
    if (mine.get(key) === done) mine.delete(key);
  });
  return run;
}

function resolveInitialProject(hub: Hub, options: NewChat, preset: string | null): string | null | undefined {
  if (!hub.projectsOn()) return undefined;
  if (options.project !== undefined) {
    return options.project === null ? null : normalizeProject(options.project);
  }
  const presetId = preset ?? trimmed(options.presetCopy?.id);
  const sub = trimmed(options.createdBySub);
  if (presetId !== null && sub !== null) {
    const wsKey = options.ws ?? hub.homeWorkspace() ?? "";
    let row = hub.store.presetProjectsWithMeta(wsKey, sub);
    if (row === null && options.ws === null && wsKey !== "") {
      row = hub.store.presetProjectsWithMeta("", sub);
    }
    if (row !== null) {
      try {
        const parsed = presetProjectsOf(JSON.parse(row.json));
        const meta = parsePresetProjectsMeta(row.meta);
        const { map } = migratePresetProjectsByRenames(parsed, hub.store.listProjectRenameEvents(wsKey), meta, {
          isActiveProject: (name) => hub.store.hasLocalProject(wsKey, name, hub.homeWorkspace()),
        });
        const pref = map[presetId];
        if (pref !== undefined && pref.project !== null) return pref.project;
      } catch {
        // Corrupt preset_projects JSON: leave thread unclassified.
      }
    }
  }
  return undefined;
}

function registerInitialProjectSoon(hub: Hub, ws: string | null, project: string | null | undefined): void {
  if (typeof project !== "string" || project === "") return;
  const agentHome = hub.config().agentHome;
  if (!agentHome) return;
  void ensureProjectRegistered(agentHome, ws, hub.homeWorkspace(), {
    name: project,
    now: hub.store.now(),
    keepOpIds: hub.store.listPendingRenameInfoOpIds(ws ?? hub.homeWorkspace() ?? ""),
  })
    .then((reg) => {
      if (reg.changed) hub.notifyProjectsChanged(ws);
    })
    .catch(() => {});
}

async function sessionMade(hub: Hub, key: string, client: string | null, options: NewChat, lang: Lang): Promise<[string, ThreadRow]> {
  const config = hub.config();
  const preset = trimmed(options.preset);
  const initialProject = resolveInitialProject(hub, options, preset);
  const made = (): [string, ThreadRow] | null => {
    const existing = hub.store.getSession(key);
    if (existing === null) return null;
    if (client !== null) hub.clientKeysMade.set(key, [client, hub.now()]);
    let thread = hub.store.homeChat(key);
    if (thread === null) {
      thread = openChat(hub, key, options.createdBy, existing.title, initialProject);
      registerInitialProjectSoon(hub, options.ws ?? null, initialProject);
    } else if (thread.project !== undefined && thread.project !== "") {
      // Strictly idempotent retry: never mutate an already-created thread's classification; only ensure PROJECTS.jsonl registration.
      registerInitialProjectSoon(hub, options.ws ?? null, thread.project);
    }
    hub.store.joinThread(thread.id, key, INTERNAL_CONNECT);
    return [key, thread];
  };
  const before = made();
  if (before !== null) return before;
  const runtime = options.runtime;
  if (config.disabledRuntimes.includes(runtime)) throw new Said(code("station.runtime.disabled", { runtime: runtimeTitle(runtime) }), lang);
  const all = config.profiles.filter((p) => p.runtimes.includes(runtime));
  if (all.length === 0) throw withCode(`no ${runtime} profile configured`, code("station.refused.profile.noneForRuntime", { runtime: runtimeTitle(runtime) }));
  const rawList = Array.isArray(options.profiles) ? [...new Set(options.profiles.map((x) => x.trim()).filter((x) => x !== ""))] : [];
  let wantedProfiles = rawList.length > 0 ? rawList : options.profile ? [options.profile] : null;
  if (wantedProfiles !== null) {
    for (const id of wantedProfiles) {
      const requested = all.find((p) => p.id === id);
      if (requested?.enabled === false) throw new Said(code("station.profile.disabled", { profile: requested.name }), lang);
    }
  }
  const here = new Set(hub.profilesIn(options.ws ?? null).map((p) => p.id));
  const profiles = all.filter((p) => here.has(p.id));
  if (profiles.length === 0) throw new Said(noProfileHereCode(runtime, all), lang);
  const model = trimmed(options.model);
  if (runtime === "acp") {
    const choices = profiles.filter((p) => p.enabled !== false && serves(p, model));
    if (wantedProfiles === null && choices.length === 1) wantedProfiles = [choices[0]!.id];
    if (wantedProfiles?.length !== 1 || (options.profile && options.profile !== wantedProfiles[0])) {
      throw new Said(code("station.profile.acpProfileRequired", { profiles: choices.map((p) => `${p.name} (${p.id})`).join(", ") }), lang);
    }
  }
  // (what its preset binds it to, held here too: an app from before or another way in changes none of it)
  const bound = options.presetCopy ?? (preset !== null ? await hub.presets.get(options.ws ?? hub.workspaces()[0] ?? null, preset) : null);
  const refused = bound === null ? null : presetRefusal(bound, hub.station(), { runtime, model }, lang);
  if (refused !== null) throw new Error(refused);
  // (one that names no preset of its workspace makes no chat, nor its directory)
  if (!options.presetCopy && preset !== null && bound === null) throw new NoPreset(preset);
  const pick = (pool: Profile[]) => {
    try {
      return hub.accounts.pick(pool, model, true, { newChat: runtime });
    } catch (e) {
      if ((e as Error)?.message === NO_MODEL_ENABLED) throw withCode(NO_MODEL_ENABLED, code("station.refused.profile.noModelEnabled", { runtime: runtimeTitle(runtime) }));
      throw e;
    }
  };
  const pickAccount = (candidates: Profile[]) => {
    if (options.speed !== "ultrafast") return pick(candidates);
    const eligible = candidates.filter((p) => hub.accounts.supportsUltrafast(p, model));
    checkSpeed(runtime, options.speed, eligible.length > 0, lang);
    return pick(eligible);
  };
  let profile;
  let candidatePool: Profile[] = profiles;
  if (wantedProfiles !== null) {
    const subset = [];
    for (const id of wantedProfiles) {
      const found = profiles.find((p) => p.id === id);
      if (!found) {
        const there = all.find((p) => p.id === id);
        throw there ? new Said(code("station.profile.notHere", { profile: there.name }), lang) : new Error(`no ${runtime} profile ${id}`);
      }
      if (!serves(found, model)) {
        throw model !== null ? new Said(code("station.profile.modelOff", { profile: found.name, model }), lang) : withCode(`profile "${found.name}" has all models disabled`, code("station.refused.profile.allModelsOff", { name: found.name }));
      }
      subset.push(found);
    }
    candidatePool = subset;
    profile = subset.length === 1 ? subset[0]! : pickAccount(subset);
  } else profile = pickAccount(profiles);
  const effort = options.effort ? options.effort : null;
  checkSpeed(runtime, options.speed, options.speed === "ultrafast" && hub.accounts.supportsUltrafast(profile, model), lang);
  checkContext(runtime, options.context, lang);
  if (effort !== null) {
    const allowed = hub.accounts.modelEfforts(runtime, model, wantedProfiles, (p) => here.has(p.id));
    if (!allowed.includes(effort)) throw new Error(`effort must be one of ${allowed.join(", ")}`);
  }
  const workspace = chatWorkspace(config.dataDir, key);
  await mkdir(workspace, { recursive: true });
  // (before its rows: one that names no preset of its workspace makes no chat)
  if (options.presetCopy) await keepCopy(workspace, options.presetCopy);
  else if (preset !== null) await hub.presets.keepFor(workspace, options.ws ?? hub.workspaces()[0] ?? null, preset);
  await mkdir(join(config.dataDir, "repos"), { recursive: true });
  const now = hub.now();
  // Known before its rows are (their events can reach the client before this answers), and for a while after.
  if (client !== null) {
    for (const [k, [, at]] of hub.clientKeysMade) if (now - at >= CLIENT_KEY_KEPT_MS) hub.clientKeysMade.delete(k);
    hub.clientKeysMade.set(key, [Array.from(client).slice(0, 120).join(""), now]);
  }
  const title = trimmed(options.title);
  hub.store.insertSession({
    key,
    connect: INTERNAL_CONNECT,
    scope: "all",
    title,
    createdBy: options.createdBy,
    createdBySub: trimmed(options.createdBySub),
    runtime,
    profile: profile.id,
    profilePinned: wantedProfiles?.length === 1,
    profiles: wantedProfiles,
    model: runtime === "acp" ? model : model ?? profile.model ?? null,
    effort,
    fast: FAST_RUNTIMES.includes(runtime) ? (options.speed ? options.speed !== "standard" : options.fast ?? null) : null,
    tui: runtime === "claude" && options.tui === true,
    speed: options.speed ?? null,
    context: options.context ?? null,
    workspace,
    cwd: null,
    runtimeSessionId: null,
    token: newToken(),
    createdAt: now,
    toldNotes: latestNote({ projectsOn: hub.deps.projectsOn?.() ?? true }),
    lastActiveAt: now,
    ws: options.ws ?? null,
  });
  log.info("hub", "session created", { session: key, connect: INTERNAL_CONNECT, runtime, profile: profile.id, model, preset });
  if (wantedProfiles?.length !== 1 && billedPerUse(profile) && candidatePool.some((p) => !billedPerUse(p))) {
    hub.noteBilledFallback({ session: key, workspace: options.ws ?? null, runtime, profile });
  }
  const thread = openChat(hub, key, options.createdBy, title, initialProject);
  registerInitialProjectSoon(hub, options.ws ?? null, initialProject);
  return [key, thread];
}

/// Changes how a session runs from its next turn on: another profile of its runtime (another account, say), another
/// model it can run, another effort. Its transcript is shared by the runtime's profiles, so the next message resumes it
/// with all it had; its process ends so the change takes: at once when idle, else when the running turn is over, before
/// the next one starts (nobody waits for the turn to end to change it). Another model starts over
/// what went with the old one: its effort back to the runtime's default, its profile back to the station's choice
/// (picked here, among those that run the model), unless given with it. Given back to the station to pick again
/// (`repick`), its account is picked now as a new session's would be. Whether it goes on afresh once its prompt cache is
/// over (`afresh`, null: as the station is set) is read as its next turn starts: its process goes on.
/// `now` (a person's change from the app): a turn under way when its runtime, model, effort or speed changed is
/// stopped and taken up again on the new run at once (GO_ON_AFTER_SWITCH), as the person who changed it waits on it.
export async function configure(hub: Hub, key: string, change: SessionChange, lang: Lang = stationLang(), now = false) {
  const { afresh, ...rest } = change;
  if (afresh !== undefined) {
    if (!hub.store.getSession(key)) throw new Error(`unknown session ${key}`);
    hub.store.setSessionAfresh(key, afresh);
    log.info("hub", "going on afresh once its cache is over set", { session: key, afresh: afresh ?? "station's" });
    if (Object.keys(rest).length === 0) return;
  }
  const { row, runtime, model, effort, profile, profiles, pinned, repick } = hub.accounts.change(key, change, lang);
  const account = hub.accounts.profile(profile ?? row.profile);
  const kept = profiles === undefined ? row.profiles : profiles;
  const fixed = typeof profile === "string" || (profiles === undefined && row.profilePinned);
  const wantsUltrafast = change.speed === "ultrafast" || row.speed === "ultrafast";
  const supportsUltrafast = wantsUltrafast && runtime === "codex" && (fixed
    ? account !== null && hub.accounts.supportsUltrafast(account, model)
    : hub.profilesIn(row.ws ?? null).some((p) => p.runtimes.includes("codex") && (!kept?.length || kept.includes(p.id))
      && serves(p, model) && hub.accounts.supportsUltrafast(p, model)));
  const speed = change.speed !== undefined ? change.speed : change.fast !== undefined || runtime !== row.runtime || (row.speed === "ultrafast" && !supportsUltrafast) ? null : row.speed ?? null;
  checkSpeed(runtime, speed, supportsUltrafast, lang);
  const switchedAcp = runtime === "acp" && row.runtime === "acp" && typeof profile === "string" && profile !== row.profile;
  const movedRuntime = typeof profile === "string" && (runtime !== row.runtime || switchedAcp);
  const recapped = change.context !== undefined && change.context !== row.context;
  // Its runtime compacts on its own only some calls into a new process: what it holds over a lower most is compacted
  // once this turn is over, not sent whole again first.
  const over = !movedRuntime && typeof change.context === "number" && (usageNow(hub.store, key)?.contextTokens ?? 0) > change.context;
  if (movedRuntime) {
    if (row.runtimeSessionId) hub.store.ranIn(key, row.runtimeSessionId, row.profile);
    hub.store.setSessionRuntime(key, runtime, profile, pinned === true, model, effort, change.fast ?? null, change.context ?? null, profiles ?? null, switchedAcp);
    if (!switchedAcp) hub.store.setSessionContextBefore(key, null);
  } else {
    const leftPool = profiles !== undefined && profiles !== null && profiles.length > 1 && !profiles.includes(row.profile);
    if (profiles !== undefined) hub.store.setSessionProfile(key, profile ?? row.profile, profile !== null, profiles);
    if (model !== row.model || effort !== row.effort) hub.store.setSessionModel(key, model, effort);
    if (change.fast !== undefined) hub.store.setSessionFast(key, change.fast);
    if (recapped) {
      hub.store.setSessionContext(key, change.context ?? null);
      hub.store.setSessionContextBefore(key, over ? (row.contextBefore ?? row.context ?? 0) : null);
    }
    if (change.speed !== undefined || (change.fast === undefined && (row.speed ?? null) !== speed)) hub.store.setSessionSpeed(key, speed);
    if (repick || leftPool) hub.accounts.repick(key);
    else if (profile === null || (!fixed && speed === "ultrafast" && change.speed !== undefined)) hub.accounts.runOn(key, false, true);
  }
  const tui = runtime === "claude" && (change.tui ?? row.tui ?? false);
  const modeChanged = tui !== (row.tui ?? false);
  if (modeChanged) hub.store.setSessionTui(key, tui);
  if (movedRuntime && speed !== null) hub.store.setSessionSpeed(key, speed);
  // Another runtime, model, effort or speed: said in its chat, before and after.
  const after = hub.store.getSession(key);
  const named = (id: string) => {
    const name = hub.accounts.profile(id)?.name;
    return typeof name === "string" ? name : null;
  };
  const shown = after ? { was: runShown(row, named), now: runShown(after, named) } : null;
  const ranAnew = shown !== null && runChanged(shown);
  // Another most context is what its process starts with (Claude Code's settings, a Codex thread's config): only a new
  // one takes it.
  // (a turn stopped for the change is said changed first, before the turn that goes on after it can start)
  const switching = now && (ranAnew || switchedAcp) && hub.processState(key) === "running";
  if (switching && ranAnew && after && shown) await hub.actor(after).runChanged(shown);
  await hub.changed(key, movedRuntime || recapped || modeChanged, switching);
  if (!switching && after && shown && ranAnew) await hub.actor(after).runChanged(shown);
  if (recapped && over) await hub.actor(hub.store.getSession(key) ?? row).compactToCap();
  log.info("hub", "session changed", { session: key, profile: hub.store.getSession(key)?.profile ?? "", model, effort, context: hub.store.getSession(key)?.context ?? "" });
  // Its last turn stopped at the allowance, or waits to be tried again on a model at capacity or one it could not reach:
  // changed, it goes on by itself (at once).
  const last = hub.store.lastTurn(key);
  const detail = last?.outcome === "failed" ? (last.detail ?? "") : "";
  const retrying = (detail.startsWith("overloaded") || detail.startsWith("network:")) && last?.declared === "waiting";
  if (detail.startsWith("rate_limit") || retrying) void hub.actor(hub.store.getSession(key) ?? row).goOn();
}

/// Where an archived session's transcript copy is.
export const transcriptCopy = (hub: Hub, key: string) => join(hub.store.archiveDir(), "transcripts", `${key}.jsonl.zst`);

/// Hides a session from lists, or shows it again; `by` is MANUAL or AUTO. Archiving also ends its idle process and
/// hands its files to cold storage once it is idle; unarchiving shows the session immediately, cancels any in-flight
/// workspace pack, and restores its files in the background (with `openAgent` waiting on restore if a turn starts first).
export function archiveBy(hub: Hub, key: string, archived: boolean, by: string, known?: SessionRow, knownMembers?: string[]): void {
  const row = known ?? hub.store.getSession(key);
  if (!row) throw new Error(`unknown session ${key}`);
  const members = knownMembers !== undefined && knownMembers.length > 0
    ? knownMembers
    : (() => {
        const anchor = hub.store.conversationOf(key);
        const found = hub.store.membersOf(anchor);
        return found.length > 0 ? found : [key];
      })();
  if (!archived) {
    hub.store.setArchived(key, false, by);
    // What went to its cloud archive comes back first (its chat, transcripts and files sent), as its cold storage does:
    // a turn waits for both (`openAgent`). Not reached, it stays in the archive and is brought back as it is read.
    const anchor = hub.store.conversationOf(key);
    const cloud = hub.cloudArchive;
    const fromCloud = cloud !== null && cloud.evicted(anchor) ? cloud.bringBack(anchor) : null;
    fromCloud?.catch((error) => log.warn("hub", "an archived conversation not brought back from its cloud archive", { session: key, error: (error as Error).message }));
    for (const m of members) {
      hub.cold.cancelPack?.(m);
      const work = (async () => {
        try {
          if (fromCloud !== null) await fromCloud.catch(() => undefined);
          await hub.cold.restore(m, { onlyIfUnarchived: true });
          if (hub.store.getSession(m)?.archivedAt === null) {
            await rm(transcriptCopy(hub, m), { force: true });
          }
        } catch (error) {
          log.warn("hub", "an archived session's files not restored in background", { session: m, error: (error as Error).message });
        }
      })();
      hub.trackRestore(m, work);
    }
    return;
  }
  hub.store.setArchived(key, archived, by);
  for (const m of members) {
    hub.forgetIdleMeasured(m);
    hub.closed(m);
    const mRow = m === key ? row : hub.store.getSession(m);
    if (!mRow) continue;
    const actor = hub.actor(mRow);
    void actor
      .putAway()
      // (what it left in the background ends with it: an archived session keeps nothing running; a turn under way runs
      // to its end, which ends it then: hub.ts `idleNow`)
      .then(() => actor.evict(true))
      .then(() => actor.cleanArchive());
  }
}

/// Hides a session from lists, or shows it again, by hand.
/// Shown again by hand, a conversation let go to its cloud archive is brought back before it is shown: when its archive
/// cannot be read the person is told why and it stays archived, nothing lost.
export const archive = (hub: Hub, key: string, archived: boolean): void | Promise<void> => {
  const cloud = hub.cloudArchive;
  if (!archived && cloud !== null) {
    const anchor = hub.store.conversationOf(key);
    if (cloud.evicted(anchor)) return cloud.bringBack(anchor, () => archiveBy(hub, key, archived, MANUAL));
  }
  return archiveBy(hub, key, archived, MANUAL);
};

/// Archives a chat on the pages, or shows it again: a session's own chat goes with its session; a chat of its own goes
/// alone, its sessions staying as they are. Lists show a chat through a session that is shown, so one shown again with
/// none brings its sessions back first.
export function archiveChat(hub: Hub, thread: number, archived: boolean): void | Promise<void> {
  const chat = stillfailChat(hub, thread);
  if (chat.home !== null) return archive(hub, chat.home, archived);
  const show = () => hub.store.setThreadHidden(thread, archived, MANUAL);
  if (archived) return show();
  const sessions = hub.store.threadSessions(thread).map((m) => m.session);
  if (sessions.length === 0 || sessions.some((s) => hub.store.getSession(s)?.archivedAt == null)) return show();
  return Promise.all(sessions.map((s) => archive(hub, s, false))).then(show);
}

/// A snapshot-bounded walk of archived workspaces; no main-thread query returns more than a page.
async function* archivedWorkspaces(
  hub: Hub,
  through: number | ArchivedWorkspace,
  needed: () => boolean | Promise<boolean> = () => true,
  start: ArchivedWorkspace | null = null,
): AsyncGenerator<ArchivedWorkspace> {
  let after: ArchivedWorkspace | null = start;
  for (;;) {
    if (!(await needed())) return;
    const page = hub.store.archivedSessions(after, through);
    for (const s of page) yield s;
    if (page.length < ARCHIVED_WORKSPACE_BATCH) return;
    after = page[page.length - 1]!;
    // Even if every file check completes immediately, other station work gets a turn before the next database page.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/// Minimum interval between periodic archive backfill (`packUnfinishedArchived`) and idle rebuildable cleanup
/// (`cleanIdleRebuildable`) rounds (10 minutes): packing up to 16 sessions per round clears a backlog of several
/// hundred sessions within a few hours without contending with the main lifecycle loop.
export const ARCHIVE_UPKEEP_EVERY_MS = 10 * 60_000;

/// Short startup grace (60 seconds) before `runArchiveUpkeepIfDue` may run after a hub starts: prevents a burst
/// at the exact moment of startup while allowing persisted `lastArchiveUpkeepAt` to run promptly after a restart
/// instead of waiting another full 10 minutes.
export const ARCHIVE_UPKEEP_STARTUP_GRACE_MS = 60_000;

/// Max unfinished archived sessions packed per periodic round to prevent a startup/timer storm.
export const PACK_BACKFILL_MAX_PER_ROUND = 16;

/// Max archived sessions checked per periodic backfill round before advancing the cross-round cursor.
export const PACK_BACKFILL_CHECK_MAX_PER_ROUND = 256;

/// Unarchived sessions idle this long have their rebuildable directories (node_modules, target, ...) cleaned:
/// 24 hours makes returning the next day and reinstalling dependencies acceptable.
export const IDLE_REBUILD_MS = 24 * 3_600_000;

/// Aggressive idle threshold for cleaning rebuildable directories of unarchived sessions when disk is below `diskLow`.
export const IDLE_REBUILD_LOW_MS = 3_600_000;

/// Max idle unarchived sessions measured per periodic round.
export const IDLE_REBUILD_MAX_PER_ROUND = 16;

function recordIdleMeasured(hub: Hub, key: string, lastActiveAt: number): void {
  const map = hub.idleMeasured;
  map.delete(key);
  map.set(key, lastActiveAt);
  if (map.size > IDLE_MEASURED_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  hub.idleMeasuredDirty = true;
}

function idleMeasuredRecord(hub: Hub): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of hub.idleMeasured) out[k] = v;
  return out;
}

function ensureUpkeepStateLoaded(hub: Hub): Promise<void> {
  hub.upkeepStateLoad ??= (async () => {
    let saved;
    try {
      saved = await hub.readUpkeepState(hub.config().dataDir);
    } catch {
      saved = emptyUpkeepState();
    }
    // Preserve any entries already recorded in memory in this process (newer than disk), while restoring prior entries.
    const existing = [...hub.idleMeasured.entries()];
    hub.idleMeasured.clear();
    for (const [k, v] of Object.entries(saved.idleMeasured)) {
      hub.idleMeasured.set(k, v);
    }
    for (const [k, v] of existing) {
      hub.idleMeasured.delete(k);
      hub.idleMeasured.set(k, v);
    }
    while (hub.idleMeasured.size > IDLE_MEASURED_MAX) {
      const oldest = hub.idleMeasured.keys().next().value;
      if (oldest === undefined) break;
      hub.idleMeasured.delete(oldest);
    }
    if (hub.lastArchiveUpkeepAt === null) hub.lastArchiveUpkeepAt = saved.lastArchiveUpkeepAt;
    if (hub.lastFullRelieveAt === null) hub.lastFullRelieveAt = saved.lastFullRelieveAt;
  })();
  return hub.upkeepStateLoad;
}

async function persistHubUpkeepState(
  hub: Hub,
  opts: { idleMeasured?: boolean; lastArchiveUpkeepAt?: boolean; lastFullRelieveAt?: boolean },
): Promise<void> {
  const patch: {
    idleMeasured?: Record<string, number>;
    lastArchiveUpkeepAt?: number | null;
    lastFullRelieveAt?: number | null;
  } = {};
  let any = false;
  if (opts.idleMeasured && hub.idleMeasuredDirty) {
    patch.idleMeasured = idleMeasuredRecord(hub);
    any = true;
  }
  if (opts.lastArchiveUpkeepAt) {
    patch.lastArchiveUpkeepAt = hub.lastArchiveUpkeepAt;
    any = true;
  }
  if (opts.lastFullRelieveAt) {
    patch.lastFullRelieveAt = hub.lastFullRelieveAt;
    any = true;
  }
  if (!any) return;
  await patchUpkeepState(hub.config().dataDir, patch);
  if (opts.idleMeasured) hub.idleMeasuredDirty = false;
}

/// Earliest timestamp when `runArchiveUpkeepIfDue` will next be eligible to run (respecting both the startup grace
/// and the persisted `lastArchiveUpkeepAt` cadence).
export function nextArchiveUpkeepAt(hub: Hub, everyMs = ARCHIVE_UPKEEP_EVERY_MS): number {
  const grace = hub.startedAt + ARCHIVE_UPKEEP_STARTUP_GRACE_MS;
  if (hub.lastArchiveUpkeepAt === null) return grace;
  return Math.max(grace, hub.lastArchiveUpkeepAt + everyMs);
}

/// Empties the workspaces of sessions archived past archivedWorkspaceMs, one after another: each keeps the files sent in
/// its chat, its history and its transcripts (cold.ts `expire`). Returns when the next one archived comes due (null:
/// none, or off).
const retentionCursors = new WeakMap<Hub, { due: number; key: string }>();

export async function expireArchived(hub: Hub, now: number): Promise<number | null> {
  const cursor = retentionCursors.get(hub) ?? { due: 0, key: "" };
  retentionCursors.set(hub, cursor);
  for (const key of shortLivedChats(hub.store.db, now, cursor)) {
    try {
      await deleteSession(hub, key, () => hub.store.db.prepare(CMFT_READY).get(key, now) !== undefined);
    } catch (error) {
      log.warn("hub", "kept a short-lived Comma chat", { session: key, error: (error as Error).message });
    }
  }
  const after = hub.config().archivedWorkspaceMs;
  const { cold } = hub;
  if (after <= 0 || !cold.expire || !cold.holdsMore) return null;
  for await (const s of archivedWorkspaces(hub, now - after)) {
    try {
      if (await cold.holdsMore(s.key)) await cold.expire(s.key, now - after);
    } catch (error) {
      log.warn("hub", "the workspace of a long-archived session was not emptied", { session: s.key, error: (error as Error).message });
    }
  }
  const next = hub.store.nextArchivedAt(now - after);
  return next === null ? null : next + after;
}

/// Periodically finishes packing archived sessions that are not yet past `archivedWorkspaceMs` and still lack a `cold`
/// mark (e.g. after a transient archive failure). Uses a cross-round cursor so persistent failures at the head do not
/// starve later sessions, caps both checked (`checkLimit`) and packed (`limit`) sessions per round, and yields between
/// sessions.
export async function packUnfinishedArchived(
  hub: Hub,
  now: number,
  limit = PACK_BACKFILL_MAX_PER_ROUND,
  checkLimit = PACK_BACKFILL_CHECK_MAX_PER_ROUND,
): Promise<number> {
  const { cold } = hub;
  if (!cold.needsPack || limit <= 0 || checkLimit <= 0) return 0;
  const through = hub.store.lastArchivedSession();
  if (through === null) {
    hub.packBackfillCursor = null;
    return 0;
  }
  const afterMs = hub.config().archivedWorkspaceMs;
  const windowFloor = afterMs > 0 ? now - afterMs : -Infinity;
  const windowStart: ArchivedWorkspace | null = afterMs > 0 ? { archivedAt: now - afterMs, key: "" } : null;
  const saved = hub.packBackfillCursor;
  const savedInWindow =
    saved !== null &&
    saved.archivedAt >= windowFloor &&
    (saved.archivedAt < through.archivedAt || (saved.archivedAt === through.archivedAt && saved.key < through.key));
  const start = savedInWindow ? saved : windowStart;

  let checked = 0;
  let attempted = 0;
  let packedCount = 0;
  let lastSeen: ArchivedWorkspace | null = null;
  let stoppedEarly = false;
  for await (const s of archivedWorkspaces(hub, through, () => checked < checkLimit && attempted < limit, start)) {
    if (checked >= checkLimit || attempted >= limit) {
      stoppedEarly = true;
      break;
    }
    checked++;
    lastSeen = s;
    try {
      if (!(await cold.needsPack(s.key))) continue;
      const row = hub.store.getSession(s.key);
      if (!row || row.archivedAt === null) continue;
      attempted++;
      await hub.actor(row).cleanArchive();
      packedCount++;
    } catch (error) {
      log.warn("hub", "an archived session's files not put away on backfill", { session: s.key, error: (error as Error).message });
    }
    await yieldLoop();
    if (checked >= checkLimit || attempted >= limit) {
      stoppedEarly = true;
      break;
    }
  }
  hub.packBackfillCursor = stoppedEarly && lastSeen !== null ? lastSeen : null;
  return packedCount;
}

/// Cleans rebuildable build/install directories from idle unarchived sessions (`last_active_at <= now - idleMs`),
/// oldest activity first, one at a time, capped at `limit` measured sessions per round. Memoizes `key -> lastActiveAt`
/// so already-measured sessions are skipped until new activity updates `last_active_at`. Never packs, writes `cold`,
/// or touches transcripts.
export async function cleanIdleRebuildable(
  hub: Hub,
  now: number,
  options?: { idleMs?: number; limit?: number; persist?: boolean },
): Promise<number> {
  const { cold } = hub;
  if (!cold.cleanIdleRebuildable) return 0;
  const idleMs = options?.idleMs ?? IDLE_REBUILD_MS;
  const limit = options?.limit ?? IDLE_REBUILD_MAX_PER_ROUND;
  if (limit <= 0) return 0;
  await ensureUpkeepStateLoaded(hub);
  const measuredMap = hub.idleMeasured;
  const through = now - idleMs;
  let after: { lastActiveAt: number; key: string } | null = null;
  let measured = 0;
  for (;;) {
    if (measured >= limit) break;
    const page = hub.store.idleUnarchivedSessions(after, through, IDLE_UNARCHIVED_BATCH);
    for (const s of page) {
      if (measured >= limit) break;
      if (measuredMap.get(s.key) === s.lastActiveAt) continue;
      try {
        const freed = await cold.cleanIdleRebuildable(s.key);
        if (freed !== null) {
          recordIdleMeasured(hub, s.key, s.lastActiveAt);
          measured++;
        }
      } catch (error) {
        log.warn("hub", "rebuildable files of an idle session not cleaned", { session: s.key, error: (error as Error).message });
      }
      await yieldLoop();
    }
    if (page.length < IDLE_UNARCHIVED_BATCH) break;
    const last = page[page.length - 1]!;
    after = { lastActiveAt: last.lastActiveAt, key: last.key };
  }
  if (options?.persist !== false) {
    await persistHubUpkeepState(hub, { idleMeasured: true });
  }
  return measured;
}

/// Pages of runtime sessions looked through, and runtime sessions packed, per round of `packLeftSegments`.
export const LEFT_PACK_PAGES_PER_ROUND = 8;
export const LEFT_PACK_MAX_PER_ROUND = 16;

/// Packs the transcripts of runtime sessions that unarchived sessions went on from (another account: afresh.ts), and lets
/// go of the Antigravity conversations any session went on from (cold.ts `dropLeftAgy`), a few
/// pages of every session's runtime sessions a round, going on from where the last round stopped (`leftPackCursor`).
/// Each is packed once nothing of it was written for a while (cold.ts `packLeft`), and its temporary files let go a while
/// after it was left (`dropLeftTmp`). Returns the bytes let go.
export async function packLeftSegments(
  hub: Hub,
  now: number,
  pages = LEFT_PACK_PAGES_PER_ROUND,
  limit = LEFT_PACK_MAX_PER_ROUND,
): Promise<number> {
  const { cold } = hub;
  if (!cold.packLeft || pages <= 0 || limit <= 0) return 0;
  let freed = 0;
  let packed = 0;
  for (let page = 0; page < pages && packed < limit; page++) {
    const rows = hub.store.runtimeSessionsPage(hub.leftPackCursor);
    if (rows.length === 0) {
      hub.leftPackCursor = null;
      break;
    }
    for (const r of rows) {
      hub.leftPackCursor = { key: r.key, id: r.id };
      if (r.current === null || r.current === r.id) continue;
      // (an Antigravity conversation left goes whether the session is archived or not: cold.ts `dropLeftAgy`)
      if (r.archivedAt !== null && r.runtime !== "agy") continue;
      try {
        const bytes = r.runtime === "agy" ? ((await cold.dropLeftAgy?.(r.key, r.id, now)) ?? 0) : (await cold.packLeft(r.key, r.id, now)) + ((await cold.dropLeftTmp?.(r.key, r.id, now)) ?? 0);
        if (bytes > 0) {
          packed++;
          freed += bytes;
        }
      } catch (error) {
        log.warn("hub", "a runtime session a session went on from not packed", { session: r.key, id: r.id, error: (error as Error).message });
      }
      await yieldLoop();
      if (packed >= limit) break;
    }
    if (rows.length < RUNTIME_SESSIONS_BATCH && packed < limit) {
      hub.leftPackCursor = null;
      break;
    }
  }
  if (packed > 0) log.info("hub", "runtime sessions sessions went on from packed", { n: packed, freed });
  return freed;
}

/// Runs `packUnfinishedArchived` and `cleanIdleRebuildable` on their own cadence (`ARCHIVE_UPKEEP_EVERY_MS`),
/// independent of how frequently `expireArchived` wakes. Respects a short startup grace (`ARCHIVE_UPKEEP_STARTUP_GRACE_MS`)
/// so startup never runs an immediate burst, then uses the persisted `lastArchiveUpkeepAt` so frequent restarts do not
/// starve upkeep. Returns whether a round ran.
export async function runArchiveUpkeepIfDue(
  hub: Hub,
  now: number,
  everyMs = ARCHIVE_UPKEEP_EVERY_MS,
): Promise<boolean> {
  await ensureUpkeepStateLoaded(hub);
  if (now - hub.startedAt < ARCHIVE_UPKEEP_STARTUP_GRACE_MS) return false;
  if (hub.lastArchiveUpkeepAt !== null && now - hub.lastArchiveUpkeepAt < everyMs) return false;
  hub.lastArchiveUpkeepAt = now;
  try {
    await packUnfinishedArchived(hub, now);
  } catch (error) {
    log.warn("hub", "backfilling unfinished archived workspaces failed", { error: (error as Error).message });
  }
  try {
    await packLeftSegments(hub, now);
  } catch (error) {
    log.warn("hub", "packing runtime sessions sessions went on from failed", { error: (error as Error).message });
  }
  try {
    await cleanIdleRebuildable(hub, now, { persist: false });
  } catch (error) {
    log.warn("hub", "cleaning rebuildable files of idle sessions failed", { error: (error as Error).message });
  }
  // Antigravity conversations no session names, a few a round (a text-only run's killed before it let go; one a
  // deletion left as the lock was held): ops/storage.ts `relieveAgyOrphans`.
  try {
    await relieveAgyOrphans(hub.config().dataDir, now, hub.store);
  } catch (error) {
    log.warn("hub", "letting go of Antigravity conversations no session names failed", { error: (error as Error).message });
  }
  // Members' keyed messages a Pion station kept in the store past their ten minutes (store.ts \`dropKeptSendsPast\`).
  try {
    hub.store.dropKeptSendsPast(now);
  } catch (error) {
    log.warn("hub", "letting go of kept sends past their time failed", { error: (error as Error).message });
  }
  // Archived conversations sealed into their cloud archive, and those archived long enough let go of the disk
  // (replica/cloud-archive.ts), each round bounded.
  // (started, never waited on: a first upload of gigabytes at the backup's pace holds up no other upkeep)
  hub.cloudArchive?.kick(now);
  await persistHubUpkeepState(hub, { idleMeasured: true, lastArchiveUpkeepAt: true });
  return true;
}

/// Low-disk reclamation of rebuildable directories from idle unarchived sessions (threshold `IDLE_REBUILD_LOW_MS`,
/// oldest activity first). When `full` is true, cleans all eligible sessions without stopping early when `free() >= low`;
/// otherwise stops as soon as `free()` reaches `low`. Shares the `last_active_at` measurement cache with
/// `cleanIdleRebuildable`. Runs before `relieveArchived`.
export async function relieveIdleRebuildable(
  hub: Hub,
  free: () => number | Promise<number>,
  low = DISK_LOW_BYTES,
  idleMs = IDLE_REBUILD_LOW_MS,
  options?: { full?: boolean; persist?: boolean },
): Promise<number> {
  const { cold } = hub;
  const full = options?.full === true;
  if (!cold.cleanIdleRebuildable) return 0;
  if (!full && (await free()) >= low) return 0;
  await ensureUpkeepStateLoaded(hub);
  const measuredMap = hub.idleMeasured;
  const through = hub.now() - idleMs;
  let after: { lastActiveAt: number; key: string } | null = null;
  let measured = 0;
  try {
    for (;;) {
      if (!full && (await free()) >= low) break;
      const page = hub.store.idleUnarchivedSessions(after, through, IDLE_UNARCHIVED_BATCH);
      for (const s of page) {
        if (!full && (await free()) >= low) return measured;
        if (measuredMap.get(s.key) === s.lastActiveAt) continue;
        try {
          const freed = await cold.cleanIdleRebuildable(s.key);
          if (freed !== null) {
            recordIdleMeasured(hub, s.key, s.lastActiveAt);
            measured++;
          }
        } catch (error) {
          log.warn("hub", "rebuildable files of an idle session not cleaned", { session: s.key, error: (error as Error).message });
        }
        await yieldLoop();
      }
      if (page.length < IDLE_UNARCHIVED_BATCH) break;
      const last = page[page.length - 1]!;
      after = { lastActiveAt: last.lastActiveAt, key: last.key };
    }
    return measured;
  } finally {
    if (options?.persist !== false) {
      await persistHubUpkeepState(hub, { idleMeasured: true });
    }
  }
}

/// The disk of the station's data is low (ops/disk.ts): archived workspaces are emptied before archivedWorkspaceMs, the
/// longest archived first. When `full` is true, empties all eligible archived workspaces without stopping early when
/// `free() >= low`; otherwise stops once `free() >= low`. None with archivedWorkspaceDays 0 (kept on purpose).
export async function relieveArchived(
  hub: Hub,
  free: () => number | Promise<number>,
  low = DISK_LOW_BYTES,
  options?: { full?: boolean },
): Promise<void> {
  const { cold } = hub;
  const full = options?.full === true;
  if (hub.config().archivedWorkspaceMs <= 0 || !cold.expire || !cold.holdsMore) return;
  if (!full && (await free()) >= low) return;
  const through = hub.store.lastArchivedSession();
  if (through === null) return;
  for await (const s of archivedWorkspaces(hub, through, full ? () => true : async () => (await free()) < low)) {
    if (!full && (await free()) >= low) return;
    try {
      // Shown and archived again since, it is not the one looked at: `expire` leaves it.
      if (!(await cold.holdsMore(s.key))) continue;
      if (!full && (await free()) >= low) return;
      await cold.expire(s.key, s.archivedAt);
    } catch (error) {
      log.warn("hub", "the workspace of an archived session was not emptied", { session: s.key, error: (error as Error).message });
    }
  }
}

/// Runs a full low-disk reclamation pass across all four steps (idle rebuildables, archived workspaces,
/// orphan UUID transcripts, and unreferenced shared clones) without stopping early between steps when
/// `free() < low`, throttled to at most once per `RELIEVE_FULL_EVERY_MS` (30 minutes). Each step is isolated
/// so a failure in one step never skips the remaining steps or the cooldown timestamp. Returns whether a pass ran.
export async function relieveLowDiskFull(
  hub: Hub,
  free: () => number | Promise<number>,
  low = DISK_LOW_BYTES,
  options?: { git?: RepoGitRun; cooldownMs?: number },
): Promise<boolean> {
  if ((await free()) >= low) return false;
  await ensureUpkeepStateLoaded(hub);
  const now = hub.now();
  const cooldownMs = options?.cooldownMs ?? RELIEVE_FULL_EVERY_MS;
  const prev = hub.lastFullRelieveAt;
  if (prev !== null && now - prev < cooldownMs) return false;
  try {
    await relieveIdleRebuildable(hub, free, low, IDLE_REBUILD_LOW_MS, { full: true, persist: false });
  } catch (error) {
    log.warn("hub", "cleaning rebuildable files of idle sessions failed", { error: (error as Error).message });
  }
  try {
    await relieveArchived(hub, free, low, { full: true });
  } catch (error) {
    log.warn("hub", "making room on the disk failed", { error: (error as Error).message });
  }
  try {
    await relieveOrphanTranscripts(hub.config().dataDir, now, hub.store, free, low, { full: true });
  } catch (error) {
    log.warn("hub", "reclaiming orphan transcripts failed", { error: (error as Error).message });
  }
  try {
    await relieveRepos(hub, free, low, { full: true, git: options?.git });
  } catch (error) {
    log.warn("hub", "reclaiming unused shared clones failed", { error: (error as Error).message });
  }
  hub.lastFullRelieveAt = hub.now();
  await persistHubUpkeepState(hub, { idleMeasured: true, lastFullRelieveAt: true });
  return true;
}

/// A shared clone in `<data>/repos` untouched for this long may be reclaimed when disk space is below the low mark:
/// 3 days protects active work across a weekend while letting low-disk reclamation free unused shared clones promptly.
export const REPO_IDLE_MS = 3 * 24 * 3_600_000;
export { REPO_GIT_TIMEOUT_MS, type RepoGitRun };

async function repoLastTouchedMs(repoPath: string): Promise<number | null> {
  let latest: number | null = null;
  for (const rel of [".git/HEAD", ".git/FETCH_HEAD", ".git/index", ".git/logs/HEAD"]) {
    const st = await stat(join(repoPath, rel)).catch(() => null);
    if (st !== null && (latest === null || st.mtimeMs > latest)) latest = st.mtimeMs;
  }
  return latest;
}

function isRecoverableRemoteUrl(raw: string): boolean {
  const url = raw.trim();
  if (url === "" || /^file:/i.test(url)) return false;
  if (url.startsWith("/") || url.startsWith("./") || url.startsWith("../") || url === "." || url === ".." || /^[A-Za-z]:[\\/]/.test(url) || url.startsWith("\\\\")) {
    return false;
  }
  if (/^(https?|ssh|git):\/\/[^/?#]+\/.+/i.test(url)) return true;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:(?!:)\S+$/.test(url)) return true;
  return false;
}

/// Reads a JSON file strictly: returns `{ kind: "missing" }` only on ENOENT, `{ kind: "ok", value }` on valid object,
/// or `{ kind: "error" }` on any other read/parse error so callers can fail closed.
async function readJsonObjectStrict(path: string): Promise<{ kind: "missing" } | { kind: "error" } | { kind: "ok"; value: Record<string, unknown> }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "error" };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "error" };
    return { kind: "ok", value: parsed as Record<string, unknown> };
  } catch {
    return { kind: "error" };
  }
}

/// Reclaims unreferenced shared clones in `<data>/repos` when disk space remains below `low` after `relieveArchived`:
/// least recently used first, stopping as soon as free space reaches `low`. Only clones that are real directories under
/// `<data>/repos`, clean, pushed to a non-local remote, have no stash or worktree registrations, are unreferenced by
/// presets, sessions (including unarchived sessions' preset copies), active jobs, or `move/repos.json`, and have not
/// been touched for REPO_IDLE_MS are removed.
export async function relieveRepos(
  hub: Hub,
  free: () => number | Promise<number>,
  low = DISK_LOW_BYTES,
  options?: { git?: RepoGitRun; full?: boolean },
): Promise<string[]> {
  const full = options?.full === true;
  if (!full && (await free()) >= low) return [];
  if (hub.clones.hasActive()) return [];
  const { dataDir, agentHome } = hub.config();
  await pruneRepoWorktrees(dataDir);
  const rawRepos = clean(join(dataDir, "repos"));
  const realRepos = await realpath(rawRepos).catch(() => null);
  if (realRepos === null) return [];

  // Collect all referenced paths once: presets across all workspaces, all session rows (plus preset copies of
  // unarchived sessions), active jobs, and move/repos.json. Fail closed if any reference file exists but is unreadable.
  const refs = new Set<string>();
  const addRef = async (p: string | null | undefined) => {
    if (!p) return;
    refs.add(clean(p));
    const r = await realpath(p).catch(() => null);
    if (r !== null) refs.add(r);
  };
  for (const home of await agentHomes(agentHome)) {
    const res = await readJsonObjectStrict(join(home, "presets.json"));
    if (res.kind === "error") return [];
    if (res.kind === "missing") continue;
    const presets = res.value.presets;
    if (presets !== undefined && !Array.isArray(presets)) return [];
    for (const preset of (presets as any[]) ?? []) {
      if (!Array.isArray(preset?.dirs)) continue;
      for (const dir of preset.dirs) {
        if (typeof dir?.path === "string") await addRef(dir.path);
      }
    }
  }
  let afterKey = "";
  for (;;) {
    const page = hub.store.sessionPathsPage(afterKey);
    for (const s of page) {
      await addRef(s.workspace);
      await addRef(s.cwd);
      if (s.archivedAt === null) {
        const copyRes = await readJsonObjectStrict(join(s.workspace, PRESET_COPY_FILE));
        if (copyRes.kind === "error") return [];
        if (copyRes.kind === "ok" && Array.isArray(copyRes.value.dirs)) {
          for (const dir of copyRes.value.dirs as any[]) {
            if (typeof dir?.path === "string" && (typeof dir?.elsewhere !== "string" || dir.elsewhere === "")) {
              await addRef(dir.path);
            }
          }
        }
      }
    }
    if (page.length === 0) break;
    afterKey = page[page.length - 1]!.key;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  try {
    for (const job of hub.store.jobsUp()) await addRef(job.cwd);
  } catch {
    return [];
  }
  const moveReposRes = await readJsonObjectStrict(join(dataDir, "move", "repos.json"));
  if (moveReposRes.kind === "error") return [];
  if (moveReposRes.kind === "ok") {
    for (const entry of Object.values(moveReposRes.value)) {
      if (typeof (entry as any)?.dir === "string") await addRef((entry as any).dir);
    }
  }

  const now = hub.now();
  const discovered = await listSharedClones(dataDir);
  const candidates: { name: string; path: string; rawPath: string; mtime: number }[] = [];
  for (const { name, path: repoPath, rawPath } of discovered) {
    // Condition 4: no worktree registrations remaining (including locked ones).
    const worktrees = await readdir(join(repoPath, ".git", "worktrees")).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : null));
    if (worktrees === null || worktrees.length > 0) continue;
    // Condition 5: no preset, session, active job, or move/repos.json references this clone or a subdir.
    let referenced = false;
    for (const ref of refs) {
      if (within(ref, repoPath) || within(ref, rawPath)) {
        referenced = true;
        break;
      }
    }
    if (referenced) continue;
    // Condition 6: untouched for at least REPO_IDLE_MS.
    const mtime = await repoLastTouchedMs(repoPath);
    if (mtime === null || now - mtime < REPO_IDLE_MS) continue;
    candidates.push({ name, path: repoPath, rawPath, mtime });
  }

  candidates.sort((a, b) => a.mtime - b.mtime);
  const git = options?.git ?? runRepoGit;
  const removed: string[] = [];
  for (const cand of candidates) {
    if (!full && (await free()) >= low) break;
    if (hub.clones.hasActive()) break;
    // Condition 2: has a non-local remote, no unpushed commits (including detached HEAD / all refs), no refs/stash.
    const remotesRes = await git(cand.path, ["remote"]);
    if (!remotesRes.ok) continue;
    const remotes = remotesRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (remotes.length === 0) continue;
    const primary = remotes.includes("origin") ? "origin" : remotes[0]!;
    const urlRes = await git(cand.path, ["remote", "get-url", primary]);
    const remoteUrl = urlRes.stdout.trim();
    if (!urlRes.ok || !isRecoverableRemoteUrl(remoteUrl)) continue;
    // Run local branch cleanup (unthrottled by daily cadence) so merged/applied/process-only branches are dropped
    // and stale (>14d) unpushed branches are archived into a verified bundle before checking remaining unpushed tips.
    await pruneRepoBranchesIn(dataDir, cand.name, cand.path, now, { git });
    const revRes = await git(cand.path, ["rev-list", "--count", "--all", "HEAD", "--not", "--remotes"]);
    if (!revRes.ok || revRes.stdout.trim() !== "0") continue;
    const stashRes = await git(cand.path, ["for-each-ref", "refs/stash"]);
    if (!stashRes.ok || stashRes.stdout.trim() !== "") continue;
    // Condition 3: main working tree has no tracked changes; untracked files are allowed only if all are process files.
    const statusRes = await git(cand.path, ["-c", "core.quotepath=false", "--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]);
    if (!statusRes.ok) continue;
    let dirty = false;
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (line === "") continue;
      if (!line.startsWith("?? ")) {
        dirty = true;
        break;
      }
      const rel = line.slice(3).trim();
      if (!isProcessFile(rel)) {
        dirty = true;
        break;
      }
    }
    if (dirty) continue;
    // Re-check before rm: a session may have added a worktree or touched the repo during the git checks.
    const recheckWt = await readdir(join(cand.path, ".git", "worktrees")).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : null));
    if (recheckWt === null || recheckWt.length > 0) continue;
    const recheckMtime = await repoLastTouchedMs(cand.path);
    if (recheckMtime === null || recheckMtime !== cand.mtime) continue;
    if (hub.clones.hasActive() || (!full && (await free()) >= low)) break;
    const { bytes } = await treeBytes(cand.path);
    await rm(cand.path, { recursive: true, force: true });
    // Tidy empty intermediate namespace directories up to `<data>/repos` via non-recursive `rmdir`.
    for (let cur = dirname(cand.path); inside(cur, realRepos); cur = dirname(cur)) {
      const ok = await rmdir(cur).then(() => true, () => false);
      if (!ok) break;
    }
    log.info("hub", "reclaimed unused shared clone", { path: cand.path, remote: safeUrl(remoteUrl), freed: bytes });
    removed.push(cand.name);
  }
  return removed;
}

/// How long a reply its chat's starter has not read keeps an idle chat out of the archive. Past it the chat is put away
/// all the same: shown again, it comes back. Why: chats a person never came back to read held 90 GB on one station.
export const UNREAD_HOLDS_MS = 7 * 86_400_000;

/// Whether a chat's starter reads it in still.fail (an account's email), so their read position can ever move. A Slack
/// or Feishu starter (`slack:…`, `<station>:ou_…`) never reads here, and what they have not read keeps nothing.
export const readsHere = (starter: string): boolean => !starter.includes(":");

/// Maximum idle conversations/chats auto-archived in a single timer pass (`startAutoArchiveTimer`). Keeps large
/// backlogs (e.g. after a rule change or turning auto-archive on) from flooding the main thread with thousands of
/// synchronous SQLite writes in one tick; remaining eligible items follow after `AUTO_ARCHIVE_CONTINUE_MS`.
export const AUTO_ARCHIVE_PER_PASS = 8;
export const AUTO_ARCHIVE_CONTINUE_MS = 5_000;

/// Archives what has idled past autoArchiveMs (counted from its last activity, or from being shown again by hand) and is
/// done: nothing running or waiting to be heard, no background job or service of its own still up (a watch above all),
/// not stopped at a block for someone, nothing its chat's starter has not read (`readsHere`, for `UNREAD_HOLDS_MS`), and no single-session connect feeding
/// it. Anything new said brings it back. Returns when the next one not idle long enough yet will have (null: none, or
/// auto-archiving off): what is idle but not done by now is not on a clock, so it is looked at again after a while.
/// A session heard only in Slack goes after slackArchiveMs even when stopped at a block: nobody answers it from here.
/// The autoArchiveKeep most lately active conversations of each workspace never go this way
/// (`recentConversations`). With autoArchiveReviewed, the rest goes only once the archive review recommended each of its
/// chats. Of a session, its recent chats (store `recentSessionThreads`) are what is looked at, as the review looks at them,
/// however many it joined.
export function autoArchive(hub: Hub, now: number, prepareUnread?: (thread: number) => void, prepareBindings?: () => void,
  prepareJobs?: (session: string) => void, prepareMarks?: () => void, prepareLast?: (thread: number) => void,
  look?: ArchiveLook, limit = Infinity): number | null {
  const { store } = hub;
  const { autoArchiveMs: after, slackArchiveMs, autoArchiveReviewed, autoArchiveKeep, automaticDecisions } = hub.config();
  if (after <= 0 && slackArchiveMs <= 0) return null;
  let next: number | null = null;
  const idle = (at: (number | null | undefined)[], wait = after) => {
    if (wait <= 0) return false;
    const due = Math.max(0, ...at.filter((x): x is number => typeof x === "number")) + wait;
    if (due > now && (next === null || due < next)) next = due;
    return due <= now;
  };
  // What its starter has not read keeps a chat here (`unreadHolds`); `quietSince` is read only for one with something
  // unread (null: not known yet, which holds it).
  const unread = (t: ThreadRow, quietSince: () => (number | null | undefined)[] | null) => {
    if (t.createdBy === null || t.surface !== STILLFAIL_SURFACE || !readsHere(t.createdBy)) return false;
    const answer = store.unreadForArchive(t.createdBy, t.id);
    if (answer === null) { prepareUnread?.(t.id); return true; }
    if (!answer) return false;
    const at = quietSince();
    return at === null || !idle(at, UNREAD_HOLDS_MS);
  };
  // A reader's look (`look`): what it read of every session shown and chat of its own, and of those idle long enough
  // what the rest needs; nothing of them is read here but of those archived.
  if (look !== undefined) {
    if (!look.marksReady) { prepareMarks?.(); return null; }
    for (const thread of look.ownUnknown) prepareLast?.(thread);
    next = look.next;
  }
  // Over the sessions shown and the chats of their own (and those chats' sessions), never every one ever archived.
  const live = look !== undefined ? [] : store.liveSessions();
  const own = look !== undefined ? look.own : store.chatsOfTheirOwn();
  if (look === undefined && live.length === 0 && own.length === 0) return null;
  // An old station's reverse mark lookup may be incomplete. Never guess that a chat is unpinned or not kept.
  if (look === undefined && !archiveMarksReady(store.db)) { prepareMarks?.(); return null; }
  const bindingsReady = look !== undefined || live.length === 0 || sessionBindingsReady(store.db);
  const waitingForBindings = !bindingsReady && prepareBindings !== undefined;
  if (waitingForBindings) prepareBindings?.();
  const oldBindings = !bindingsReady && !waitingForBindings ? store.listBindings() : null;
  // Each session's undelivered messages and last turn, read for those idle long enough alone, once each: read for every
  // session shown and every member of their chats at each look, the station's thread was held 17 s on a station short of
  // memory (2026-11-03), what was said meanwhile waiting.
  const statsRead = new Map<string, WorkOf | undefined>();
  const statOf = (key: string): WorkOf | undefined => {
    if (!statsRead.has(key)) statsRead.set(key, store.workOf(key));
    return statsRead.get(key);
  };
  let oldJobs: Set<string> | null = null;
  const jobsRead = new Map<string, boolean>();
  const hasUpJob = (key: string) => {
    if (jobsRead.has(key)) return jobsRead.get(key)!;
    const found = store.sessionHasUpJob(key);
    let answer = found;
    if (answer === null && prepareJobs !== undefined) { prepareJobs(key); answer = true; }
    if (answer === null) { oldJobs ??= new Set(store.jobsUp().map((j) => j.sessionKey)); answer = oldJobs.has(key); }
    jobsRead.set(key, answer);
    return answer;
  };
  const working = (key: string) => {
    const row = store.getSession(key);
    if (!row) return true;
    const stat = statOf(key);
    const last = stat?.lastTurn ?? null;
    return row.running || hub.processState(key) === "running" || stat?.pending === true || (last !== null && last.endedAt === null) || hasUpJob(key);
  };
  const busy = (key: string) => working(key) || statOf(key)?.lastTurn?.declared === "block";
  // A chat someone pinned stays in the lists until put away by hand. (Read as a chat of its own needs it, where a reader
  // says it of the sessions.)
  let marks: ReturnType<typeof store.archiveMarks> | null = null;
  const pinned = (key: string) => (marks ??= store.archiveMarks()).pinned(key);
  const kept = (thread: number) => (marks ??= store.archiveMarks()).kept(thread);
  // Where only what the archive review recommended goes (`autoArchiveReviewed`): none while the review is off.
  const recommended = (thread: number) => !autoArchiveReviewed || (automaticDecisions.completion.enabled && store.archiveSuggested(thread));
  // Those the look found idle long enough, with what the reader read of each (null: its index not built yet).
  const lookPassed = new Map<string, { row: SessionRow; convMembers?: string[] }>();
  for (const { row: s, quiet, quietLong, facts: f } of look?.sessions ?? []) {
    if (f.work === null) continue;
    if (f.bound === null) { prepareBindings?.(); continue; }
    if (f.pinned === null || f.kept === null) { prepareMarks?.(); continue; }
    if (f.bound || f.pinned) continue;
    if (f.upJob === null) prepareJobs?.(s.key);
    const last = f.work.lastTurn;
    const workingNow = s.running || hub.processState(s.key) === "running" || f.work.pending || (last !== null && last.endedAt === null) || f.upJob !== false;
    const busyNow = workingNow || last?.declared === "block";
    const threads = f.threads;
    const slack = threads.length > 0 && threads.every((t) => t.thread.surface !== STILLFAIL_SURFACE);
    const done = quiet && !busyNow;
    const lingering = slack && quietLong && !workingNow;
    if (!done && !lingering) continue;
    if (!lingering && !threads.every((t) => recommended(t.thread.id))) continue;
    if (threads.some((t) => f.kept!.includes(t.thread.id) || unread(t.thread, () => [s.lastActiveAt, s.shownAt]))) continue;
    lookPassed.set(s.key, { row: s, convMembers: f.convMembers });
  }
  let archived = 0;
  let more = false;
  const archivedLook = new Set<string>();
  for (const [k, item] of lookPassed) {
    const anchor = item.row.conv ?? k;
    if (archivedLook.has(anchor)) continue;
    archivedLook.add(anchor);
    const members = item.convMembers ?? store.membersOf(anchor);
    if (members.length > 0 && members.every((m) => lookPassed.has(m))) {
      if (archived >= limit) { more = true; break; }
      log.info("hub", "archiving an idle session", { session: anchor });
      archiveBy(hub, anchor, true, AUTO, lookPassed.get(anchor)?.row, members);
      archived++;
    }
  }
  const livePassed = new Map<string, SessionRow>();
  // The latest conversations of each workspace stay in the lists (a reader's look leaves them out already).
  const recent = live.length > 0 ? recentConversations(store.db, hub.workspaces()[0] ?? null, autoArchiveKeep) : new Set<string>();
  for (const s of live) {
    if (recent.has(s.conv ?? s.key)) continue;
    if (waitingForBindings || (bindingsReady ? store.preparedSessionBound(s.key) : oldBindings!.has(s.key)) || pinned(s.key)) continue;
    // Idle long enough by its times alone, before anything else of it is read.
    const quiet = idle([s.lastActiveAt, s.shownAt]);
    const quietLong = idle([s.lastActiveAt, s.shownAt], slackArchiveMs);
    if (!quiet && !quietLong) continue;
    const threads = store.recentSessionThreads(s.key).threads;
    const slack = threads.length > 0 && threads.every((t) => t.thread.surface !== STILLFAIL_SURFACE);
    const done = quiet && !busy(s.key);
    const lingering = slack && quietLong && !working(s.key);
    if (!done && !lingering) continue;
    if (!lingering && !threads.every((t) => recommended(t.thread.id))) continue;
    if (threads.some((t) => kept(t.thread.id) || unread(t.thread, () => [s.lastActiveAt, s.shownAt]))) continue;
    livePassed.set(s.key, s);
  }
  const archivedLive = new Set<string>();
  for (const k of livePassed.keys()) {
    const anchor = store.conversationOf(k);
    if (archivedLive.has(anchor)) continue;
    archivedLive.add(anchor);
    const members = store.membersOf(anchor);
    if (members.length > 0 && members.every((m) => livePassed.has(m))) {
      if (archived >= limit) { more = true; break; }
      log.info("hub", "archiving an idle session", { session: anchor });
      archiveBy(hub, anchor, true, AUTO, livePassed.get(anchor));
      archived++;
    }
  }
  if (!more) {
    for (const t of own) {
      // (A reader's look gives those idle long enough and not kept alone.)
      let said: { known: boolean; at: number | null } | null = null;
      if (look === undefined) {
        if (kept(t.id)) continue;
        said = store.lastMessageAtForArchive(t.id);
        if (!said.known) { prepareLast?.(t.id); continue; }
        if (!idle([t.createdAt, said.at, t.shownAt])) continue;
      }
      const quietSince = () => {
        said ??= store.lastMessageAtForArchive(t.id);
        return said.known ? [t.createdAt, said.at, t.shownAt] : null;
      };
      if (unread(t, quietSince) || !recommended(t.id)) continue;
      if (store.threadSessions(t.id).some((m) => pinned(m.session) || busy(m.session))) continue;
      if (archived >= limit) { more = true; break; }
      log.info("hub", "archiving an idle chat", { thread: t.id });
      store.setThreadHidden(t.id, true, AUTO);
      archived++;
    }
  }
  if (more) {
    const soon = now + AUTO_ARCHIVE_CONTINUE_MS;
    next = next === null || soon < next ? soon : next;
  }
  return next;
}

/// Check on the usual schedule, and try again when an old chat's missing unread boundary is ready.
export function startAutoArchiveTimer(hub: Hub, time: { after(ms: number, run: () => void): () => void },
  readers: { prepareSaid(threads: readonly number[], signal?: AbortSignal): Promise<void>; prepareSessionBindings(signal?: AbortSignal): Promise<void>;
    prepareSessionUpJobs(sessions: readonly string[], signal?: AbortSignal): Promise<void>; prepareArchiveMarks?(signal?: AbortSignal): Promise<void>;
    prepareArchiveLast?(threads: readonly number[], signal?: AbortSignal): Promise<void>;
    read?(op: string, args: Record<string, unknown>, lang: string): Promise<string> }): () => void {
  const cancel = new AbortController();
  let timer: (() => void) | null = null;
  let preparing = false;
  let preparingBindings = false;
  let preparingJobs = false;
  let preparingMarks = false;
  let preparingLast = false;
  let reading = false;
  const schedule = (ms: number) => {
    timer?.();
    timer = time.after(ms, check);
  };
  // A look: what to look at read by a reader where there is one (`archiveLook`), the archiving done here.
  const check = () => {
    timer = null;
    const read = readers.read;
    if (read === undefined) return pass(undefined);
    if (reading) return;
    reading = true;
    const { autoArchiveMs, slackArchiveMs, autoArchiveKeep } = hub.config();
    void read.call(readers, "archiveLook", { now: hub.now(), after: autoArchiveMs, slackAfter: slackArchiveMs, home: hub.workspaces()[0] ?? null, keep: autoArchiveKeep }, "zh").then((answer) => {
      reading = false;
      if (!cancel.signal.aborted) pass(JSON.parse(answer) as ArchiveLook);
    }, (error) => {
      reading = false;
      if (cancel.signal.aborted) return;
      log.warn("hub", "reading what to auto-archive failed", { error: (error as Error).message });
      schedule(600_000);
    });
  };
  const pass = (look: ArchiveLook | undefined) => {
    let next: number | null = null;
    const missing = new Set<number>();
    const missingJobs = new Set<string>();
    const missingLast = new Set<number>();
    let missingBindings = false;
    let missingMarks = false;
    try {
      next = autoArchive(hub, hub.now(), (thread) => missing.add(thread), () => { missingBindings = true; }, (session) => missingJobs.add(session),
        () => { missingMarks = true; }, (thread) => missingLast.add(thread), look, AUTO_ARCHIVE_PER_PASS);
    } catch (error) {
      log.warn("hub", "auto-archiving failed", { error: (error as Error).message });
    }
    schedule(Math.min(600_000, next === null ? Infinity : Math.max(0, next - hub.now())));
    if (!preparingLast && missingLast.size && readers.prepareArchiveLast) {
      preparingLast = true;
      void readers.prepareArchiveLast([...missingLast], cancel.signal).then(() => {
        preparingLast = false;
        if (!cancel.signal.aborted) schedule(0);
      }, (error) => {
        preparingLast = false;
        if (!cancel.signal.aborted) log.warn("hub", "preparing last messages for auto-archiving failed", { error: (error as Error).message });
      });
    }
    if (!preparingMarks && missingMarks && readers.prepareArchiveMarks) {
      preparingMarks = true;
      void readers.prepareArchiveMarks(cancel.signal).then(() => {
        preparingMarks = false;
        if (!cancel.signal.aborted) schedule(0);
      }, (error) => {
        preparingMarks = false;
        if (!cancel.signal.aborted) log.warn("hub", "preparing archive marks failed", { error: (error as Error).message });
      });
    }
    if (!preparing && missing.size) {
      preparing = true;
      void readers.prepareSaid([...missing], cancel.signal).then(() => {
        preparing = false;
        if (!cancel.signal.aborted) schedule(0);
      }, (error) => {
        preparing = false;
        if (!cancel.signal.aborted) log.warn("hub", "preparing unread state for auto-archiving failed", { error: (error as Error).message });
      });
    }
    if (!preparingBindings && missingBindings) {
      preparingBindings = true;
      void readers.prepareSessionBindings(cancel.signal).then(() => {
        preparingBindings = false;
        if (!cancel.signal.aborted) schedule(0);
      }, (error) => {
        preparingBindings = false;
        if (!cancel.signal.aborted) log.warn("hub", "preparing bindings for auto-archiving failed", { error: (error as Error).message });
      });
    }
    if (!preparingJobs && missingJobs.size) {
      // Retry one archive pass when the requested batch is done, not one full pass per session. The regular timer
      // still checks sessions whose preparation finished while another has a longer old history.
      preparingJobs = true;
      void readers.prepareSessionUpJobs([...missingJobs], cancel.signal).then(() => {
        preparingJobs = false;
        if (!cancel.signal.aborted) schedule(0);
      }, (error) => {
        preparingJobs = false;
        if (!cancel.signal.aborted) log.warn("hub", "preparing jobs for auto-archiving failed", { error: (error as Error).message });
      });
    }
  };
  schedule(60_000);
  return () => { cancel.abort(); timer?.(); timer = null; };
}

// An imported Codex session can have a rollout on several days. Walk once for all its ids,
// including homes left by removed profiles. A home can link to the shared directory.
async function codexRollouts(realData: string, homes: string[], ids: Set<string>) {
  const roots = new Set<string>();
  const add = async (dir: string) => {
    const root = await realpath(dir).catch(() => null);
    if (root && inside(root, realData)) roots.add(root);
  };
  await add(sharedTranscripts(realData, "codex"));
  for (const home of homes) await add(join(home, "sessions"));
  await walkBounded(join(realData, "homes"), async e => {
    if (e.depth === 1 && e.directory) await add(join(e.path, "sessions"));
  }, { maxDepth: 1, maxEntries: ROLLOUT_ENTRIES });
  const files = new Map<string, string>();
  await walkBounded([...roots], e => {
    if (!e.file || !e.depth) return;
    const name = basename(e.name, ".zst");
    if (!name.endsWith(".jsonl")) return;
    const id = name.startsWith("rollout-")
      ? /-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=_|\.jsonl$)/i.exec(name)?.[1]
      : basename(name, ".jsonl");
    if (id && ids.has(id)) files.set(join(dirname(e.path), name), id);
  }, { maxDepth: ROLLOUT_DEPTH, maxEntries: ROLLOUT_ENTRIES });
  return files;
}

export const INLINE_FS_BUDGET_MS = 15_000;

export type SessionFsCleanup = {
  key: string;
  row: SessionRow;
  dataDir: string;
  profiles: Profile[];
  realData: string | null;
  transcripts: string[];
  exclusiveFiles: string[];
  codexIds: Set<string>;
  mar: Set<string>;
  acpAliases: Set<string>;
  exclusiveDirs: string[];
  fxStores: { home: string; id: string }[];
  exclusiveAgy: Map<string, string[]>;
  removedAttachments: string[];
};

/// Performs the DB-side deletion of a single session (stopping its actor/jobs, flushing usage, running
/// `store.deleteSession` in its own transaction) and returns the collected filesystem cleanup plan.
export async function deleteSessionDbAndCollect(
  hub: Hub,
  key: string,
  mayDelete?: () => boolean,
  replay?: import("../store/cloud-archive.ts").CloudReplay,
  opts?: { wakeCloud?: boolean; collectAgyHomes?: boolean },
): Promise<{ cleanup: SessionFsCleanup; agyHomesOf: Map<string, string[]> } | null> {
  if (mayDelete && !mayDelete()) return null;
  const row = hub.store.getSession(key);
  if (!row) throw new Error(`unknown session ${key}`);
  const home = hub.homeWorkspace();
  const ws = row.ws ?? home;
  let allDeleted: (() => void) | void = undefined;
  if (needsSharedRestore(hub.store, hub.config().dataDir, key, home)) {
    const anchor = hub.store.conversationOf(key);
    if (replay) allDeleted = await hub.cloudArchive?.restoreForDeletion(anchor, key);
    else await hub.cloudArchive?.bringBack(anchor);
    if (!allDeleted && needsSharedRestore(hub.store, hub.config().dataDir, key, home)) {
      throw new Error("Restore the shared chat from its backup before you delete this session.");
    }
  }
  hub.cold.cancelPack?.(key);
  const actor = hub.dropActor(key);
  await actor?.dispose();
  await hub.endJobs?.(key);
  await hub.waitRestore(key);
  // Flush any unread transcript tail into usage statistics before removing the session row and its transcripts.
  await hub.live.flushUsage(key).catch((error) => log.warn("hub", "flushing usage before session delete failed", { session: key, error: (error as Error).message }));
  hub.live.forget(key);
  hub.forgetIdleMeasured(key);
  const { dataDir, profiles } = hub.config();
  const sources = hub.store.runtimeSessionSources(key);
  const places = sessionPlaces(row);
  const transcripts = (await transcriptSourcesSoon(dataDir, profiles, sources, places)).paths.map((p) => p.path);
  // Collect exclusive transcript files and Claude session directories under `<data>` before removing the session row.
  const realData = await realpath(dataDir).catch(() => null);
  const exclusiveFiles: string[] = [];
  const codexIds = new Set<string>();
  const mar = new Set<string>();
  const acpAliases = new Set<string>();
  const exclusiveDirs: string[] = [];
  const fxStores: { home: string; id: string }[] = [];
  const exclusiveAgy = new Map<string, string[]>();
  const agyHomesOf = new Map<string, string[]>();
  const addAgyExclusive = (id: string, path: string) => {
    const list = exclusiveAgy.get(id);
    if (list) list.push(path);
    else exclusiveAgy.set(id, [path]);
  };
  if (realData !== null) {
    for (const source of sources) {
      if (hub.store.transcriptReferenced(source.runtime, source.id, key)) continue;
      const runtime = runtimeNamed(source.runtime);
      if (!runtime) continue;
      if (runtime === "mar") { mar.add(source.id); continue; }
      if (runtime === "acp") {
        const parsed = parseAcpSessionId(source.id);
        if (parsed === null) continue;
        const profile = profiles.find((p) => p.id === parsed.profile);
        const home = profile?.home ?? join(dataDir, "homes", parsed.profile);
        for (const dir of [acpSessions(home), sharedTranscripts(dataDir, "acp")]) {
          const parent = await realpath(dir).catch(() => null);
          if (parent !== null && within(parent, realData)) {
            const file = join(parent, `${parsed.uuid}.jsonl`);
            exclusiveFiles.push(file, join(parent, `${parsed.uuid}.instructions`));
            if (dir === sharedTranscripts(dataDir, "acp")) acpAliases.add(file);
          }
        }
        continue;
      }
      if (runtime === "codex") {
        codexIds.add(source.id);
        continue;
      }
      const found = (await transcriptPathsSoon(runtime, dataDir, homesFirst(profiles, source.profile), [source.id], places)).paths[0];
      if (found !== undefined) {
        const parent = await realpath(dirname(found)).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));
        if (parent !== null && within(parent, realData)) {
          const logical = join(parent, basename(found));
          if (runtime === "agy") addAgyExclusive(source.id, logical);
          else exclusiveFiles.push(logical);
          if (runtime === "fx") exclusiveFiles.push(join(parent, `${source.id}.instructions`));
          if (runtime === "claude") {
            const subDir = join(parent, basename(found, ".jsonl"));
            await jsonlFilesSoon(subDir, exclusiveFiles);
            exclusiveDirs.push(subDir);
          }
        }
      }
      if (runtime === "fx") {
        for (const home of homesFirst(profiles, source.profile)) {
          const store = await realpath(fxSessionStore(home, source.id)).catch(() => null);
          if (store !== null && within(store, realData)) fxStores.push({ home, id: source.id });
        }
      }
      if (runtime === "agy" && AGY_ID.test(source.id)) {
        if (!exclusiveAgy.has(source.id)) exclusiveAgy.set(source.id, []);
        if (opts?.collectAgyHomes !== false) {
          for (const home of await agyHomes(dataDir, homesFirst(profiles, source.profile))) agyHomesOf.set(source.id, [...(agyHomesOf.get(source.id) ?? []), home]);
        }
      }
    }
  }
  // Collect remote surviving led!=0 children (both remote child_station and handed-over local sessions)
  // and capture the workspace peer caller BEFORE deleting the session row.
  const remoteUnbind: { station: string; child: string }[] = [];
  const remoteSeen = new Set<string>();
  const addRemoteUnbind = (station: string, child: string) => {
    if (station === "" || child === "") return;
    const id = `${station}\0${child}`;
    if (remoteSeen.has(id)) return;
    remoteSeen.add(id);
    remoteUnbind.push({ station, child });
  };
  for (const o of hub.store.openedBy(key)) {
    if (o.led === false) continue;
    if (o.childStation !== "") {
      addRemoteUnbind(o.childStation, o.child);
    } else {
      const h = hub.store.handedTo(o.child);
      if (h !== null && hub.store.sessionWs(o.child)?.startsWith("handed:") === true) {
        addRemoteUnbind(h.station, o.child);
      }
    }
  }
  const peerCall = remoteUnbind.length > 0 ? peersOf(hub, key) : null;
  hub.clearProjectsTold(key);
  const anchor = hub.store.conversationOf(key);
  let removedAttachments: string[];
  await hub.cloudArchive?.cancelConversation(anchor);
  try {
    const remove = (transfers: UploadTransfer[], apply: () => void, detached: string[] = []) => {
      const paths = hub.store.deleteSession(key, true, () => {
        const current = hub.store.getSession(key);
        return current?.createdAt === row.createdAt && current.workspace === row.workspace && (current.ws ?? home) === ws
          && hub.store.conversationOf(key) === anchor && (!mayDelete || mayDelete()) && hub.homeWorkspace() === home;
      }, replay, transfers, apply);
      for (const transfer of transfers) paths.push(transfer.from);
      for (const path of detached) paths.push(path);
      return paths;
    };
    removedAttachments = allDeleted ? remove([], allDeleted) : await withPreparedUploads(hub.store, dataDir, key, home, remove);
  } finally {
    hub.cloudArchive?.releaseConversation(anchor);
  }
  if (opts?.wakeCloud !== false) hub.cloudArchive?.kick(hub.now());
  hub.closed(key);
  // Best-effort async cross-station unbind for surviving remote/handed-over children (never blocks delete).
  if (peerCall !== null) {
    for (const { station, child } of remoteUnbind) {
      void peerCall(station, { method: CONFIGURE, session: key, parentUnbind: { parent: key, child } }).catch((error) =>
        log.warn("hub", "could not unbind remote child after parent delete", { session: key, station, child, error: (error as Error).message }),
      );
    }
  }
  return {
    cleanup: {
      key,
      row,
      dataDir,
      profiles,
      realData,
      transcripts,
      exclusiveFiles,
      codexIds,
      mar,
      acpAliases,
      exclusiveDirs,
      fxStores,
      exclusiveAgy,
      removedAttachments,
    },
    agyHomesOf,
  };
}

/// Runs aggregated filesystem cleanup for a batch of deleted sessions: scans `codexRollouts` and `agyHomes`
/// at most once for the whole batch, and enforces `budgetMs` (default `INLINE_FS_BUDGET_MS` = 15s) by atomically
/// renaming remaining directories into `<data>/.retiring` for background removal inside the hub's shutdown lease.
export async function runBatchFsCleanup(
  hub: Hub,
  cleanups: SessionFsCleanup[],
  opts?: { budgetMs?: number },
): Promise<{ deferred: string[]; codexScans: number; agyScans: number }> {
  if (cleanups.length === 0) return { deferred: [], codexScans: 0, agyScans: 0 };
  const budgetMs = opts?.budgetMs ?? INLINE_FS_BUDGET_MS;
  const deadline = wall.now() + budgetMs;
  const first = cleanups[0]!;
  const dataDir = first.dataDir;
  const realData = first.realData;
  const profiles = first.profiles;
  let codexScans = 0;
  let agyScans = 0;
  const deferred: string[] = [];
  let retiringReady = false;
  let retireSeq = 0;

  const retireDir = async (dirPath: string): Promise<boolean> => {
    if (realData === null) return false;
    const retiringRoot = join(realData, ".retiring");
    if (!retiringReady) {
      await mkdir(retiringRoot, { recursive: true }).catch(() => undefined);
      retiringReady = true;
    }
    const target = join(retiringRoot, `${wall.now()}-${++retireSeq}-${basename(dirPath)}`);
    try {
      await rename(dirPath, target);
      deferred.push(target);
      return true;
    } catch {
      return false;
    }
  };

  const removeDirWithBudget = async (dirPath: string, key: string, label: string): Promise<void> => {
    if (wall.now() >= deadline && (await retireDir(dirPath))) return;
    await rm(dirPath, { recursive: true, force: true }).catch((error) =>
      log.warn("hub", label, { session: key, path: dirPath, error: (error as Error).message }),
    );
  };

  const removeExclusive = async (logical: string, acpAliases: Set<string>, key: string, codexId?: string) => {
    if (realData === null) return;
    for (const candidate of [logical, packed(logical)]) {
      const st = await lstat(candidate).catch(() => null);
      if (st === null) continue;
      if (st.isSymbolicLink()) {
        if (!acpAliases.has(logical)) continue;
      } else {
        const realPath = await realpath(candidate).catch(() => null);
        if (realPath === null || !within(realPath, realData)) continue;
      }
      if (codexId && (!st.isFile() || hub.store.sessionOfRuntime("codex", codexId))) continue;
      await rm(candidate, { force: true }).catch((error) => log.warn("hub", "exclusive transcript not removed", { session: key, path: candidate, error: (error as Error).message }));
    }
  };

  // 1. Aggregate codex rollouts and agy homes once across the entire batch.
  const allCodexIds = new Set<string>();
  const allAgy = new Map<string, Set<string>>();
  for (const c of cleanups) {
    for (const id of c.codexIds) allCodexIds.add(id);
    for (const [id, paths] of c.exclusiveAgy) {
      let set = allAgy.get(id);
      if (!set) { set = new Set(); allAgy.set(id, set); }
      for (const p of paths) set.add(p);
    }
  }
  if (realData !== null && allCodexIds.size > 0) {
    codexScans = 1;
    const rollouts = await codexRollouts(realData, homesFirst(profiles, null), allCodexIds);
    const emptyAliases = new Set<string>();
    for (const [logical, id] of rollouts) await removeExclusive(logical, emptyAliases, first.key, id);
  }
  if (realData !== null && allAgy.size > 0) {
    agyScans = 1;
    const homes = await agyHomes(dataDir, homesFirst(profiles, null));
    const emptyAliases = new Set<string>();
    await withAgyLock(dataDir, async () => {
      for (const [agyId, paths] of allAgy) {
        if (hub.store.sessionOfRuntime("agy", agyId) !== null) continue;
        for (const logical of paths) await removeExclusive(logical, emptyAliases, first.key);
        for (const home of homes) {
          const kept = agyKept(home, agyId);
          if (kept !== null) await agyLetGo(kept, realData).catch((error) => log.warn("hub", "an Antigravity conversation not let go with its session", { id: agyId, error: (error as Error).message }));
        }
      }
    });
  }

  // 2. Per-session lightweight files, marks, rooms, and external uploads.
  const allTranscripts: string[] = [];
  for (const c of cleanups) {
    await rm(transcriptCopy(hub, c.key), { force: true });
    for (const t of c.transcripts) allTranscripts.push(t);
    if (realData !== null) {
      for (const id of c.mar) {
        await removeMarSession(realData, id, () => hub.store.transcriptReferenced("mar", id, c.key));
      }
      for (const logical of new Set(c.exclusiveFiles)) {
        await removeExclusive(logical, c.acpAliases, c.key);
      }
      for (const { home, id } of c.fxStores) {
        await fxForget(home, id).catch((error) => log.warn("hub", "fx's own session not removed", { session: c.key, error: (error as Error).message }));
      }
      for (const dir of new Set(c.exclusiveDirs)) {
        const st = await lstat(dir).catch(() => null);
        if (st === null || !st.isDirectory() || st.isSymbolicLink()) continue;
        const realDir = await realpath(dir).catch(() => null);
        if (realDir === null || !within(realDir, realData) || samePath(realDir, realData)) continue;
        await removeDirWithBudget(dir, c.key, "exclusive transcript directory not removed");
      }
    }
    const posterAliases = new Map<string, string>();
    if (realData !== null && c.removedAttachments.length > 0 && c.row.workspace !== "") {
      const workspaceUploads = clean(join(c.row.workspace, "uploads"));
      for (const named of sessionUploadSearchDirs(dataDir, c.key, c.row.workspace)) {
        if (!(await lstat(named).catch(() => null))?.isDirectory()) continue;
        const actual = await realpath(named).catch(() => null);
        if (actual === null || actual === named) continue;
        if (named !== workspaceUploads && !samePath(actual, join(realData, "session-uploads", basename(named)))) continue;
        posterAliases.set(named, actual);
        posterAliases.set(actual, named);
      }
    }
    const room = await roomOfSoon(dataDir, c.row.workspace);
    if (room !== null) {
      await withLock(room, async () => {
        const worktrees = await collectWorktreeRegistrations(room);
        await unlockWorktrees(room);
        await removeDirWithBudget(room, c.key, "session room not removed");
        const legacy = c.row.cwd ? null : legacyClaudeTmp(c.row.workspace);
        if (legacy !== null) await rm(legacy, { recursive: true, force: true }).catch(() => undefined);
        const rawRoom = clean(dirname(c.row.workspace));
        await removeWorktreeRegistrations(worktrees, rawRoom === room ? [room] : [room, rawRoom]);
      });
    } else {
      const realSessions = await realpath(join(dataDir, "sessions")).catch(() => null);
      const realWs = await realpath(c.row.workspace).catch(() => null);
      if (realSessions !== null && realWs !== null && inside(realWs, realSessions)) {
        await removeDirWithBudget(realWs, c.key, "session workspace not removed");
      } else if (realWs !== null) {
        log.warn("hub", "not removing session workspace outside station sessions directory", { session: c.key, workspace: c.row.workspace });
      }
    }
    if (realData !== null) {
      if (await isExternalWorkspace(dataDir, c.row.workspace)) {
        const managedDir = sessionUploadsDir(dataDir, c.key, c.row.workspace);
        const st = await lstat(managedDir).catch(() => null);
        if (st !== null && st.isDirectory() && !st.isSymbolicLink()) {
          const realManaged = await realpath(managedDir).catch(() => null);
          if (realManaged !== null && within(realManaged, realData) && !samePath(realManaged, realData)) {
            await removeDirWithBudget(realManaged, c.key, "external session uploads dir not removed");
          }
        }
        await cleanLegacyExternalUploads(hub, dataDir, c.key, c.row.workspace, c.removedAttachments);
      }
      await cleanAttachmentDerivativeCaches(realData, c.removedAttachments, posterAliases);
    }
    log.info("hub", "session deleted", { session: c.key });
  }
  if (allTranscripts.length > 0) {
    await forgetMarksSoon(marksDir(dataDir), allTranscripts);
  }
  if (deferred.length > 0) {
    const toRemove = [...deferred];
    hub.trackRetiringCleanup(
      (async () => {
        for (const p of toRemove) {
          await rm(p, { recursive: true, force: true }).catch((error) =>
            log.warn("hub", "retiring directory not removed", { path: p, error: (error as Error).message }),
          );
        }
      })(),
    );
  }
  return { deferred, codexScans, agyScans };
}

/// Deletes a session: its process ends, its rows go (with the threads only it was in) and its workspace directory,
/// transcript copy, exclusive transcripts under `<data>`, and what the readers kept of its transcripts' reading with
/// them. Runtime transcripts in a person's own profile home outside `<data>`, or referenced by any other session row
/// (including archived ones), are never deleted.
export async function deleteSession(hub: Hub, key: string, mayDelete?: () => boolean, replay?: import("../store/cloud-archive.ts").CloudReplay) {
  const collected = await deleteSessionDbAndCollect(hub, key, mayDelete, replay, { wakeCloud: true, collectAgyHomes: false });
  if (collected === null) return;
  await runBatchFsCleanup(hub, [collected.cleanup], { budgetMs: Infinity });
}

/// Checks every enclosing worktree index. Both an inner and an outer repository may track the same path.
async function isGitTrackedOrUnsafe(realWs: string, realPath: string): Promise<boolean> {
  const rel = relative(realWs, realPath);
  if (!inside(realPath, realWs)) return true;
  const deadline = wall.mono() + REPO_GIT_TIMEOUT_MS;
  let found = false;
  for (let dir = dirname(realPath); ; dir = dirname(dir)) {
    let marker: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      marker = await lstat(join(dir, ".git"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
    if (marker) {
      found = true;
      const left = deadline - wall.mono();
      if (left <= 0) return true;
      const pathspec = ":(icase,literal)" + relative(dir, realPath).split(sep).join("/");
      // Pin this marker so damaged metadata cannot fall through to a parent.
      const result = await runUploadGit(dir, ["--git-dir=.git", "--work-tree=.", "-c", "core.fsmonitor=false", "ls-files", "-z", "--", pathspec], left);
      if (!result.ok || result.stdoutTruncated || result.stdout !== "" || result.stderr !== "") return true;
    }
    if (dir === dirname(dir)) break;
  }
  if (found) return false;
  const left = deadline - wall.mono();
  if (left <= 0) return true;
  const result = await runUploadGit(realWs, ["--literal-pathspecs", "-c", "core.fsmonitor=false", "ls-files", "-z", "--", rel.split(sep).join("/")], left);
  return result.code !== 128 || result.stdout !== "" || result.stderr?.trim() !== "fatal: not a git repository (or any of the parent directories): .git";
}

async function workspaceAttachmentReferencedAsync(
  hub: Hub,
  dataDir: string,
  realData: string,
  realWs: string,
  realFile: string,
  exceptKey: string,
): Promise<boolean> {
  const { sessions, truncated } = hub.store.externalSiblingSessions(dataDir, exceptKey, realData);
  if (truncated) return true;
  if (sessions.length === 0) return false;
  const wsRealCache = new Map<string, string | null>();
  const matchingKeys: string[] = [];
  for (const s of sessions) {
    let candReal = wsRealCache.get(s.workspace);
    if (candReal === undefined) {
      candReal = await realpath(s.workspace).catch(() => null);
      wsRealCache.set(s.workspace, candReal);
    }
    if (candReal === null) return true;
    if (samePath(candReal, realWs)) {
      if (s.cloudEvictedAt !== null) return true;
      matchingKeys.push(s.key);
      if (matchingKeys.length > 64) return true;
    }
  }
  if (matchingKeys.length === 0) return false;
  const { paths, truncated: threadsTruncated } = hub.store.attachmentPathsForSessions(matchingKeys);
  if (threadsTruncated) return true;
  for (const p of paths) {
    const resolved = await realpath(p).catch(() => null);
    if (resolved === null || samePath(resolved, realFile)) return true;
  }
  return false;
}

/// Removes legacy station-generated attachment files from an external repository's `<repo>/uploads/`
/// ONLY when all 4 safety gates pass:
///   1. `lstat` regular file (not symlink) and `realpath` strictly within `realpath(<repo>/uploads/)` (not symlinked dir)
///   2. No other surviving session sharing the workspace (including via symlink aliases) references the file
///   3. Not tracked by `git ls-files`
///   4. Basename matches station-generated upload naming (`isStationUploadName`)
async function cleanLegacyExternalUploads(hub: Hub, dataDir: string, key: string, workspace: string, attachmentPaths: readonly string[]): Promise<void> {
  if (attachmentPaths.length === 0) return;
  const rawUploads = clean(join(workspace, "uploads"));
  const upSt = await lstat(rawUploads).catch(() => null);
  if (upSt === null || !upSt.isDirectory() || upSt.isSymbolicLink()) return;
  const realUploads = await realpath(rawUploads).catch(() => null);
  const realWs = await realpath(workspace).catch(() => null);
  const realData = await realpath(dataDir).catch(() => null);
  if (realUploads === null || realWs === null || realData === null) return;
  if (within(realWs, realData) || samePath(realWs, realData)) return;
  for (const rawPath of new Set(attachmentPaths)) {
    const st = await lstat(rawPath).catch(() => null);
    if (st === null || !st.isFile() || st.isSymbolicLink()) continue;
    const realFile = await realpath(rawPath).catch(() => null);
    if (realFile === null || !within(realFile, realUploads) || samePath(realFile, realUploads)) continue;
    const base = basename(realFile);
    if (!isStationUploadName(base)) continue;
    if (await workspaceAttachmentReferencedAsync(hub, dataDir, realData, realWs, realFile, key)) continue;
    if (await isGitTrackedOrUnsafe(realWs, realFile)) continue;
    await rm(realFile, { force: true }).catch((error) =>
      log.warn("hub", "legacy external upload not removed", { session: key, path: realFile, error: (error as Error).message }),
    );
  }
}

/// Removes derived thumbnail (`<data>/thumbs/`) and remote-served (`<data>/remote/served/`) cache entries
/// for deleted attachment paths.
async function cleanAttachmentDerivativeCaches(realData: string, attachmentPaths: readonly string[], posterAliases: ReadonlyMap<string, string>): Promise<void> {
  if (attachmentPaths.length === 0) return;
  const thumbsRoot = await realpath(thumbsDir(realData)).catch(() => null);
  const servedRoot = await realpath(join(realData, "remote", "served")).catch(() => null);
  const thumbExts = [".jpg", ".png", ".webp", ".p.jpg", ".p.png", ".p.webp", ".b.jpg", ".b.png", ".b.webp"];
  for (const rawPath of new Set(attachmentPaths)) {
    const variants = rawPath === clean(rawPath) ? [rawPath] : [rawPath, clean(rawPath)];
    for (const p of variants) {
      if (thumbsRoot !== null && within(thumbsRoot, realData)) {
        const id = thumbIdOf(p);
        // Pion uses 16 hex digits and Node uses 32. Only posters have keys under both paths.
        const alias = posterAliases.get(dirname(p));
        for (const hash of alias === undefined ? [id] : [id, thumbIdOf(join(alias, basename(p)))]) {
          for (const length of [16, 32]) {
            await rm(join(thumbsRoot, `${hash.slice(0, length)}.poster.jpg`), { force: true }).catch(() => undefined);
          }
        }
        for (const ext of thumbExts) {
          await rm(join(thumbsRoot, `${id}${ext}`), { force: true }).catch(() => undefined);
        }
      }
      if (servedRoot !== null && within(servedRoot, realData)) {
        await rm(join(servedRoot, remoteHash([p])), { force: true }).catch(() => undefined);
      }
    }
  }
}

/// Copies a machine session's transcript to where the station's runtimes keep theirs (`shared`:
/// data/transcripts/<runtime>), at the same place under it, so a profile resumes it there: for Codex every file it keeps
/// the thread in. The originals are not touched. Where the transcript read is. Off the main thread: a Codex home's
/// rollouts walked as read/machine.ts `transcriptOf` walks them, bounded the same (ops/walk.ts), and a transcript of
/// hundreds of MB copied by the file system's own copy.
async function copyTranscript(roots: Roots, session: MachineSession, shared: string): Promise<string> {
  const root = session.runtime === "claude" ? roots.claude : roots.codex;
  const files = [session.path];
  if (session.runtime === "codex") {
    await walkBounded(
      root,
      (e) => {
        if (e.file && e.depth > 0 && e.name.startsWith("rollout-") && extension(e.name) === "jsonl" && e.path !== session.path && rolloutOf(e.path, session.id)) files.push(e.path);
      },
      { maxDepth: ROLLOUT_DEPTH, maxEntries: ROLLOUT_ENTRIES, followRoot: true },
    );
  }
  const under = (path: string) => {
    const rel = relative(root, path);
    if (rel.startsWith("..") || rel === "") throw new Error(`${path} is not the machine's`);
    return rel;
  };
  for (const from of files) {
    const to = join(shared, under(from));
    await mkdir(dirname(to), { recursive: true });
    const partial = to.replace(/\.jsonl$/, "") + ".jsonl.part";
    await cloneFile(from, partial);
    await rename(partial, to);
  }
  return join(shared, under(session.path));
}

/// Opens the existing chat, or copies a local session into a new one. Claude Code and Codex keep their working
/// directory. Antigravity imports its native database and text history into a station profile and uses the chat's
/// working directory. Each chat links to the conversation as it was at import.
export async function continueMachineSession(hub: Hub, roots: Roots, found: MachineSession, createdBy: string, lang: Lang = stationLang(), ws: string | null = null): Promise<[string, ThreadRow]> {
  if (found.runtime !== "agy") return continueFound(hub, roots, found, createdBy, lang, ws);
  if (ws !== null) throw new Said(code("station.session.agyHomeOnly"), lang);
  const dir = sharedTranscripts(hub.config().dataDir, "agy");
  await mkdir(dir, { recursive: true });
  return withLock(dir, () => continueFound(hub, roots, found, createdBy, lang, ws));
}

async function continueFound(hub: Hub, roots: Roots, found: MachineSession, createdBy: string, lang: Lang, ws: string | null): Promise<[string, ThreadRow]> {
  const { store } = hub;
  const runtime = found.runtime;
  // One it went on in (a runtime session left for a new one included).
  const going = store.sessionOfRuntime(runtime, found.id);
  if (going) {
    if (runtime === "agy" && going.ws != null) throw new Said(code("station.session.agyInUse"), lang);
    const thread = store.homeChat(going.key) ?? (runtime === "agy" ? openChat(hub, going.key, createdBy, going.title) : null);
    if (thread) {
      if (going.archivedAt !== null) {
        // Its files come back before its runtime starts in any case: a failure here is only told.
        void Promise.resolve()
          .then(() => archive(hub, going.key, false))
          .catch((error) => log.warn("hub", "archived session not shown again", { session: going.key, error: (error as Error).message }));
      }
      return [going.key, thread];
    }
  }
  // Looked at as ops/places.ts does: never on this thread in a folder macOS protects (still.fail Helper asked instead).
  try {
    if (found.runtime !== "agy") await hub.places.directory(found.cwd, { lang });
  } catch (e) {
    if (e instanceof PlaceRefused && (e.reason === "gone" || e.reason === "not_a_directory")) throw new Said(code("station.session.cwdGone", { cwd: found.cwd }), lang);
    throw e;
  }
  // Looked at again, in case it was continued meanwhile.
  const already = store.sessionOfRuntime(runtime, found.id);
  if (already) {
    const thread = store.homeChat(already.key);
    if (thread) return [already.key, thread];
  }
  const config = hub.config();
  // On the profiles the chat's workspace runs on.
  const profiles = hub.profilesIn(ws).filter((p) => p.runtimes.includes(runtime));
  if (profiles.length === 0) throw new Said(code("station.session.noProfile", { runtime: runtimeTitle(runtime) }), lang);
  // The model it ran, where a profile runs it; else the one picked runs its own.
  const keptModel = found.model !== null && profiles.some((p) => p.models.includes(found.model!)) ? found.model : null;
  const profile = hub.accounts.pick(profiles, keptModel, false);
  const model = keptModel ?? profile.model ?? profile.models[0] ?? null;
  const imported = async (copy: string): Promise<[string, ThreadRow]> => {
    // Where its execution history is when it comes here: its last entry, counted as the history reads it (from the shared
    // place, read/transcript.ts `transcriptPathsSoon`), by the readers, not on this thread.
    const entries = await hub.live.counted(runtime, copy);
    const last = entries > 0 ? entries - 1 : null;
    const key = newChatKey();
    const workspace = chatWorkspace(config.dataDir, key);
    await mkdir(workspace, { recursive: true });
    await mkdir(join(config.dataDir, "repos"), { recursive: true });
    const now = hub.now();
    const titleOf = found.title ?? found.first;
    const title = titleOf !== null ? Array.from(titleOf).slice(0, 80).join("") : null;
    store.insertSession({
      key,
      connect: INTERNAL_CONNECT,
      scope: "all",
      title,
      createdBy,
      runtime,
      profile: profile.id,
      profilePinned: false,
      model,
      effort: null,
      fast: null,
      workspace,
      cwd: found.cwd || null,
      runtimeSessionId: found.id,
      token: newToken(),
      createdAt: now,
      toldNotes: latestNote({ projectsOn: hub.deps.projectsOn?.() ?? true }),
      lastActiveAt: now,
      ...(ws !== null ? { ws } : {}),
    });
    log.info("hub", "session continued from the machine's own", { session: key, runtime, profile: profile.id, from: found.id, cwd: found.cwd });
    const thread = openChat(hub, key, createdBy, title);
    // What was said before stays in its transcript: the note links to the session's execution history, which shows it, at
    // where it was when it came here (the pages open `?history=<session>&entry=<n>` links there).
    const at = last !== null ? `&entry=${last}` : "";
    const origin = { runtime: runtimeTitle(runtime), link: `?history=${key}${at}` };
    const notice = runtime === "agy" ? code("station.session.imported", origin) : code("station.session.continued", { ...origin, cwd: found.cwd });
    store.insertMessage({ thread: thread.id, ts: hub.nextTs(), authorKind: STATION_AUTHOR, author: STATION_AUTHOR, text: render(notice, lang), notice });
    store.setRead(createdBy, thread.id, store.lastEntry(thread.id));
    return [key, thread];
  };
  if (runtime === "agy") {
    return withAgyMachineFiles(found.id, found.path, profile.home, lang, imported, () => store.sessionOfRuntime("agy", found.id) !== null);
  }
  return imported(await copyTranscript(roots, found, sharedTranscripts(config.dataDir, runtime)));
}
