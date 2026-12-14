// What the UIs can have done on a station or on still.fail cloud, each by its name. A UI never makes a request
// itself: it names what it wants done and with what, and the core knows the request that does it and what it changes
// (the effects declared beside each operation).
import { CoreError } from "./error.ts";
import { current, t } from "./i18n.ts";
import { isObject, utf8 } from "./util.ts";

/// Where an operation goes: a station (its address), or still.fail cloud as a signed-in account.
export type Target = { station: string } | { cloud: string };

/// How a successful station operation updates its live topics.
export type Effect =
  | { kind: "none" }
  | { kind: "session"; key: string | null }
  /// What its process does (warm, stopped, let go): its station tells the lists that show it as they change.
  | { kind: "process"; key: string }
  | { kind: "thread"; archived: boolean }
  | { kind: "connect"; id: string | null }
  /// `also`: another station of its workspace (an address) whose overview the write changed too, read again beside it
  /// (an account moved there).
  | { kind: "overview"; also?: string }
  | { kind: "slack" }
  | { kind: "job" }
  /// The agents' memory (the `memory` topic): read again.
  | { kind: "memory" }
  /// The workspace's presets on the station (the `presets` topic): read again.
  | { kind: "presets" }
  /// What moves to another station (the `stationMove` topic): read again where shown.
  | { kind: "move" }
  | { kind: "identity" }
  /// Folders of the station's drive under `root` (paths relative to it): read again where held or shown.
  | { kind: "drive"; root: string; paths: string[] }
  /// A station's logins: the login answered with is put in place at once.
  | { kind: "machineLogins" }
  /// A sign-in for a new profile (the overview's `logins`) started, given its code or dropped: as the station answered,
  /// in place at once until the overview says as much. `id`: the login's (null: the answer names it, as it starts);
  /// `from`: the state the step moves it on from, or the states it may (null: not listed yet).
  | { kind: "login"; id: string | null; from: string | string[] | null }
  /// A tab of the station's browser opened here by the id this device made for it (`screen`): listed at once, a view of
  /// it waiting for the station, until the station lists it or refuses it.
  | { kind: "tab"; screen: string }
  /// A screen closed (`view` null) or a view of it ended: gone from what is held of the station's screens at once.
  | { kind: "screenGone"; screen: string; view: string | null };

/// The request an operation makes.
export type Request = {
  target: Target;
  method: string;
  path: string;
  body: unknown | null;
  /// Made instead when the first one is a 404: what a station from before the first one knew.
  fallback: Request | null;
  effect: Effect;
};

/// Percent-encodes a path segment like encodeURIComponent.
export function encode(text: string): string {
  let out = "";
  for (const b of utf8(text)) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9\-_.!~*'()]/.test(c)) out += c;
    else out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

const CLOUD_SERVICES = ["workspace", "invitation", "loginSession", "account"];

/// What each operation takes (`field:type`, `field?:type` when it may be left out; types: string, number, boolean,
/// strings, json), station operations first: the contract the UIs' bindings are made from (scripts/operations.ts:
/// web/src/core/operations.ts, the Android app's data/Operations.kt). It names exactly what `request` reads of the
/// params, besides `station` and `account`.
/// The keys `targets` (`session.delete`'s plan: `[{station, keys}]`) gives `station`, in its order.
function ownSubchats(targets: unknown, station: string): unknown[] {
  if (!Array.isArray(targets)) return [];
  const out: unknown[] = [];
  for (const g of targets) {
    if (!isObject(g) || g.station !== station || !Array.isArray(g.keys)) continue;
    if (typeof g.hop === "number" && g.hop > 0) continue;
    for (const k of g.keys) {
      if (typeof k === "string" && k !== "") out.push(k);
      else if (isObject(k) && typeof k.key === "string" && k.key !== "") out.push(k);
    }
  }
  return out;
}

export const PARAMS: Record<string, string> = {
  "session.stop": "key:string",
  "session.cancelRetry": "key:string thread:number seq:number",
  "session.retry": "key:string thread:number seq:number",
  "session.reassign": "key:string thread:number seq:number",
  "tools.access": "",
  "tools.setAccess": "access:string",
  "agentEnv.set": "env?:json text?:string",
  "mcpServers.save": "servers:json",
  "mcpServers.reload": "name?:string",
  "search.setPersonal": "personal:boolean",
  "network.setCongestion": "congestion:string",
  "copies.compact": "",
  "copies.setSettings": "mode?:string stations?:strings acceptOthers?:boolean uploadMbps?:number evictArchivedAfterDays?:number s3?:json forceRemovePending?:boolean expectedS3Version?:string forceRemoveToken?:string",
  "copies.testS3": "id?:string endpoint?:string region?:string bucket?:string prefix?:string forcePathStyle?:boolean includeTranscripts?:boolean accessKeyId?:string secretAccessKey?:string encryptionKey?:string",
  "copies.restore": "origin:string gen:string fromStation?:string fromS3?:string",
  "copies.history": "limit?:number",
  "copies.handoff": "origin:string thread:number key?:string runtime?:string model?:string",
  "copies.retire": "to:string",
  "copies.retireCancel": "",
  "copies.retireAgain": "",
  "copies.retirePreview": "",
  "move.start": "to:string module?:string item?:string all?:boolean withNeeds?:boolean",
  "move.back": "from:string module?:string item?:string all?:boolean",
  "move.stop": "",
  "station.restart": "",
  "station.switchToMonoid": "",
  "station.interrupted": "",
  "station.resumeInterrupted": "keys?:strings",
  "station.dismissInterrupted": "keys?:strings",
  "context.setAfresh": "afreshWhenCold?:boolean afreshAbove?:number agyColdAfterHour?:boolean afreshAfterCompactions?:number",
  "diagnostics.setLogs": "logs:boolean",
  "elevation.set": "on:boolean",
  "screenService.set": "on:boolean",
  "session.warm": "key:string",
  "session.evict": "key:string",
  "session.compact": "key:string",
  "session.clear": "key:string readBack?:boolean",
  "session.delete": "key:string cascade?:boolean targets?:json keptByPreview?:boolean",
  "session.deletePreview": "key:string",
  "session.settings": "key:string runtime?:string profile?:string profiles?:strings model?:string effort?:string fast?:boolean speed?:string tui?:boolean context?:number repick?:boolean afresh?:boolean",
  "chat.archive": "archived?:boolean session:string thread?:number",
  "chat.keep": "kept?:boolean thread:number",
  "chat.hide": "hidden:boolean thread:number",
  "chat.mute": "muted:boolean thread:number",
  "chat.rename": "session?:string title?:string thread?:number",
  "chat.regenerateTitle": "thread:number",
  "chat.pin": "pinned?:boolean session:string",
  "chat.relayPlaces": "thread:number",
  "chat.relay": "thread:number connect?:string channel?:string link?:string note?:string join?:boolean",
  "chat.relayPeople": "thread:number connect?:string channel?:string link?:string",
  "chat.skills": "session?:string runtime?:string preset?:string",
  "decision.dismiss": "thread:number seq:number",
  "decision.close": "thread:number seq:number option:string optionId?:string",
  "chat.report": "thread:number seq:number",
  "session.new": "runtime?:string profile?:string profiles?:strings model?:string effort?:string fast?:boolean speed?:string tui?:boolean context?:number preset?:string",
  "preset.add": "name:string dirs:json instructions?:string autoStation?:boolean stations?:strings model?:json",
  "preset.put": "id:string name:string dirs:json instructions?:string autoStation?:boolean stations?:strings model?:json",
  "preset.delete": "id:string",
  "preset.clone": "url:string",
  "preset.cloneDrop": "id:string",
  "chats.archived": "",
  "chat.forSession": "session?:string",
  "widget.state": "key:string path:string",
  "session.transcript": "key:string",
  "file.peek": "key:string path:string line?:number",
  "link.preview": "url:string",
  "widget.setState": "key:string path?:string state?:json",
  "machineSessions.list": "",
  "machineSessions.read": "runtime:string id:string limit?:number",
  "machineSessions.continue": "runtime?:string id?:string",
  "automaticDecisions.save": "input:json",
  "automaticDecisions.refresh": "",
  "automaticDecisions.review": "",
  "automaticDecisions.policy": "input:json",
  "archiving.save": "days:number reviewed:boolean slackDays:number",
  "autoChats.save": "enabled:boolean",
  "runtime.setEnabled": "runtime:string enabled:boolean",
  "connect.create": "input?:json id?:string",
  "connect.put": "id:string input?:json",
  "connect.delete": "id:string",
  "connect.reconnect": "id:string",
  "connect.move": "id:string to:string",
  "connect.takeover": "id:string origin:string kind:string credentials:json confirmRotate?:boolean bind?:json",
  "connect.drain": "to:string",
  "connect.hubUpsert": "workspace:string id?:string revision?:number config:json",
  "connect.hubDelete": "workspace:string id:string revision:number",
  "connect.hubVerify": "workspace:string id:string",
  "connect.hubReconnect": "workspace:string id:string",
  "connect.hubAdmin": "workspace:string kind:string action:string id?:string params?:json",
  "connect.hubMoveIn": "workspace:string station:string id:string",
  "connect.hubMoveOut": "workspace:string station:string id:string revision:number",
  "connect.hubResume": "workspace:string station:string id:string resume:string",
  "connect.bindSession": "connect:string session?:string title?:string",
  "connect.putSlackApp": "connect:string input?:json from?:json",
  "feishu.register": "domain?:string name?:string bind?:json mode?:string requireMention?:boolean threads?:boolean",
  "feishu.cancelRegistration": "id:string",
  "feishu.verify": "appId:string appSecret:string domain?:string",
  "feishu.createConnect": "feishu:json bind?:json mode?:string requireMention?:boolean owner?:json",
  "feishu.putSecret": "id:string appSecret:string",
  "weixin.register": "rebindConnectId?:string baseUrl?:string routeTag?:string botName?:string bind?:json mode?:string requireMention?:boolean",
  "weixin.verify": "id:string code:string",
  "weixin.cancelRegistration": "id:string",
  "weixin.createConnect": "weixin:json bind?:json mode?:string requireMention?:boolean owner?:json",
  "telegram.verify": "botToken:string",
  "telegram.createConnect": "telegram:json bind?:json mode?:string requireMention?:boolean owner?:json",
  "telegram.pair": "id:string",
  "telegram.cancelPairing": "id:string",
  "telegram.unbind": "id:string user:string",
  "telegram.setToken": "id:string botToken:string",
  "comma.createConnect": "line:string bind?:json",
  "group.createConnect": "group:json bind?:json mode?:string requireMention?:boolean owner?:json",
  "slack.verify": "connect?:string install?:string appToken?:string botToken?:string",
  "slack.makeApp": "team?:string settings?:json icon?:string",
  "slack.dropApp": "appId:string",
  "slack.installed": "code?:string state?:string workspace?:string",
  "slack.addConfigToken": "refreshToken?:string",
  "slack.removeConfigToken": "team:string",
  "slack.people": "",
  "slack.createAppUrl": "name:string",
  "slack.identity": "bound?:boolean user:string",
  "profile.add": "runtime?:string name?:string access?:json acp?:json env?:json",
  "profile.useMachineLogin": "runtime?:string",
  "profile.put": "id:string input?:json",
  "profile.setPriorities": "priorities:json",
  "profile.addModel": "id:string model:string",
  "profile.delete": "id:string",
  "profile.share": "id:string on?:boolean allow?:strings allowAuto?:boolean among?:strings",
  "profile.move": "id:string to:string",
  "skill.share": "name:string on?:boolean allow?:strings",
  "profile.resetQuota": "id:string reset?:string",
  "profile.quota": "id:string",
  "profile.check": "id:string",
  "profile.fusion": "id:string",
  "profile.login": "id:string",
  "profile.cancelLogin": "id:string",
  "profile.loginCode": "id:string code?:string",
  "profile.loginToken": "id:string token:string",
  "profile.newClaudeToken": "token:string login?:string",
  "login.new": "runtime?:string access?:string service?:string plan?:string",
  "login.code": "id:string code?:string",
  "login.drop": "id:string",
  "profile.loginBrowser": "id:string",
  "login.browser": "id:string",
  "job.get": "id:string",
  "job.log": "id:string lines:number",
  "job.stop": "id:string",
  "screen.openBrowser": "url:string id?:string",
  "screen.close": "screen:string",
  "terminal.end": "terminal:string",
  "screen.sleep": "screen:string",
  "screen.reload": "screen:string",
  "screen.back": "screen:string",
  "screen.forward": "screen:string",
  "screen.endView": "screen:string view:string",
  "screen.watchOnly": "screen:string view:string",
  "screen.endViews": "screen:string",
  "screen.logs": "screen:string after:number",
  "screen.apps": "screen:string",
  "screen.relaunch": "screen:string app:string",
  "screen.settings": "screen:string",
  "screen.setSetting": "screen:string name:string value:string",
  "screen.screenshot": "screen:string",
  "screen.chrome": "screen:string panel:number turn:number",
  "screen.install": "screen:string path:string",
  "screen.biometrics": "screen:string what:string",
  "screen.uninstall": "screen:string app:string",
  "screen.recordStart": "screen:string panel?:string",
  "screen.recordStop": "screen:string",
  "screen.openUrl": "screen:string url:string",
  "screen.location": "screen:string at?:string",
  "screen.statusBar": "screen:string tidy:boolean",
  "screen.push": "screen:string app:string text:string",
  "signin.fill": "id:string login:json keep?:boolean origin?:string",
  "signin.self": "id:string done?:boolean",
  "signin.deny": "id:string",
  "memory.get": "",
  "memory.put": "path:string text:string baseHash?:string resolveConflict?:string",
  "memory.create": "name:string text:string",
  "memory.delete": "path:string baseHash?:string",
  "process.end": "pid:number session:string",
  "software.update": "id?:string repair?:boolean to?:string",
  "software.uninstall": "id:string",
  "software.updateAll": "",
  "software.check": "",
  "software.channel": "channel?:string",
  "drive.setRoots": "roots:strings",
  "permissions.request": "grant:string",
  "drive.folders": "path?:string",
  "drive.mkdir": "root:string path:string",
  "drive.rename": "root:string from:string to:string",
  "drive.remove": "root:string path:string permanent?:boolean",
  "drive.zip": "root:string path:string",
  "drive.stage": "root:string path:string zip?:boolean",
  "software.auto": "on?:boolean",
  "software.wait": "wait?:strings clear?:boolean",
  "machineLogin.cancel": "id:string",
  "machineLogin.answer": "id:string text:string",
  "machineLogin.browser": "id:string",
  "machineLogin.again": "id:string",
  "machineLogin.code": "id:string",
  "gitIdentity.list": "",
  "gitIdentity.set": "email?:string gitName?:string gitEmail?:string",
  "gitIdentity.delete": "email?:string",
  "workspace.create": "name?:string invite_code?:string",
  "workspace.rename": "workspace:string name?:string emoji?:string icon?:string",
  "workspace.connectL4es": "workspace:string",
  "workspace.finishL4es": "workspace:string code:string state:string iss?:string",
  "workspace.deleteL4es": "workspace:string",
  "workspace.addServerless": "workspace:string size?:string",
  "workspace.deleteServerless": "workspace:string id:string force?:boolean",
  "workspace.setRelays": "workspace:string relays?:strings",
  "workspace.setWay": "workspace:string way:string on:boolean",
  "workspace.delete": "workspace:string",
  "workspace.invite": "workspace:string role?:string email?:string",
  "workspace.addMembers": "workspace:string role?:string emails?:strings",
  "workspace.removeAdded": "workspace:string email:string",
  "workspace.revokeInvitation": "workspace:string invitation:string",
  "workspace.setRole": "workspace:string member:string role?:string",
  "workspace.removeMember": "workspace:string member:string",
  "workspace.enroll": "workspace:string name?:string",
  "workspace.createProvisionKey": "workspace:string name?:string days?:number",
  "workspace.renameStation": "workspace:string station:string name?:string emoji?:string icon?:string",
  "workspace.removeStation": "workspace:string station:string",
  "workspace.feedbackReply": "workspace:string id:string text:string",
  "invitation.preview": "token?:string",
  "invitation.accept": "id?:string token?:string",
  "invitation.decline": "id:string",
  "loginSession.revoke": "id:string",
  "account.setPicture": "picture:string",
  "account.removePicture": "",
  "account.referral": "",
  "account.claimReferral": "code:string",
};

type HubFields = Record<string, unknown>;

export type HubConnectOperation = { workspace: string } & (
  | { action: "admin"; body: HubFields }
  | { action: "upsert"; id: string; revision: number; config: HubFields }
  | { action: "delete"; id: string; revision: number }
  | { action: "verify"; id: string }
  | { action: "reconnect"; id: string }
  | { action: "toHub"; station: string; id: string }
  | { action: "toStation"; station: string; id: string; revision: number }
  | { action: "resume"; station: string; id: string; resume: "finish" | "abort" }
);

const HUB_OPS = new Set([
  "connect.hubUpsert", "connect.hubDelete", "connect.hubVerify", "connect.hubReconnect",
  "connect.hubAdmin", "connect.hubMoveIn", "connect.hubMoveOut", "connect.hubResume",
]);

const HUB_SLACK_ACTIONS = new Set([
  "createAppUrl", "groups", "overview", "addConfigToken", "deleteConfigToken", "verifySlackTokens",
  "createApp", "deleteApp", "appSettings", "exportManifest", "editManifest", "updateManifest", "setIcon", "upgradeApp",
]);
const HUB_FEISHU_ACTIONS = new Set(["register.start", "register.status", "register.list", "register.cancel", "register.complete", "verify"]);

export function hubOperation(name: string, raw: unknown): HubConnectOperation | null {
  const params = isObject(raw) ? raw : {};
  if (name === "slack.installed") {
    const state = typeof params.state === "string" ? params.state : "";
    const match = /^([^/~]+)\/hub~[^/~]+~[^/~]+$/.exec(state);
    if (!match) {
      if (state.split("~")[0]?.endsWith("/hub")) throw CoreError.invalid(t("core-logic.hubConnect.invalid"));
      return null;
    }
    const { code, workspace } = params;
    if (typeof code !== "string" || code === "" || (workspace !== undefined && workspace !== match[1])) {
      throw CoreError.invalid(t("core-logic.hubConnect.invalid"));
    }
    return { workspace: match[1]!, action: "admin", body: { kind: "slack", action: "installApp", params: { state, code } } };
  }
  if (!HUB_OPS.has(name)) return null;
  const { workspace } = params;
  if (typeof workspace !== "string" || workspace === "" || workspace.includes("/")) throw CoreError.invalid(t("core-logic.hubConnect.invalid"));
  const id = typeof params.id === "string" ? params.id : "";
  const validId = /^[A-Za-z0-9_-]{1,128}$/.test(id);
  const expectedRevision = () => {
    const { revision } = params;
    return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
  };
  switch (name) {
    case "connect.hubUpsert": {
      const { config } = params;
      const revision = expectedRevision();
      if ((id === "" || validId && revision > 0) && isObject(config)) return { workspace, action: "upsert", id, revision, config };
      break;
    }
    case "connect.hubDelete": {
      const revision = expectedRevision();
      if (validId && revision > 0) return { workspace, action: "delete", id, revision };
      break;
    }
    case "connect.hubVerify":
    case "connect.hubReconnect":
      if (validId) return { workspace, action: name === "connect.hubVerify" ? "verify" : "reconnect", id };
      break;
    case "connect.hubAdmin": {
      const { kind, action } = params;
      const actions = kind === "slack" ? HUB_SLACK_ACTIONS : kind === "feishu" || kind === "lark" ? HUB_FEISHU_ACTIONS : null;
      if (typeof action === "string" && actions?.has(action) && (id === "" || validId)) {
        return { workspace, action: "admin", body: { kind, action, ...(id !== "" ? { connectId: id } : {}), params: params.params ?? {} } };
      }
      break;
    }
    case "connect.hubMoveIn": {
      const { station } = params;
      if (id !== "" && typeof station === "string") return { workspace, action: "toHub", station, id };
      break;
    }
    case "connect.hubMoveOut": {
      const { station } = params;
      const revision = expectedRevision();
      if (validId && typeof station === "string" && revision > 0) return { workspace, action: "toStation", station, id, revision };
      break;
    }
    case "connect.hubResume": {
      const { station, resume } = params;
      if (id !== "" && typeof station === "string" && (resume === "finish" || resume === "abort")) {
        return { workspace, action: "resume", station, id, resume };
      }
      break;
    }
  }
  throw CoreError.invalid(t("core-logic.hubConnect.invalid"));
}

/// Writes that are not shown as under way (`doing`): quick and quiet.
export const QUIET_WRITES = ["session.warm", "widget.setState", "login.drop", "signin.fill"];


/// The request of the operation `name`, with its params; null when there is no such operation. It throws (a
/// CoreError) when the params are not what it needs.
export function request(name: string, params: unknown): Request | null {
  const dot = name.indexOf(".");
  if (dot < 0) return null;
  const service = name.slice(0, dot);
  return CLOUD_SERVICES.includes(service) ? cloudOp(name, params) : stationOp(name, params);
}

/// The params of one call, read as it goes.
class P {
  readonly v: Record<string, unknown>;
  constructor(v: unknown) {
    this.v = v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  }
  missing(field: string): CoreError {
    return CoreError.invalid(t("core-misc.params.missing", { field }));
  }
  str(name: string): string {
    const v = this.v[name];
    if (typeof v !== "string") throw this.missing(name);
    return v;
  }
  word(name: string): string | null {
    const v = this.v[name];
    return typeof v === "string" ? v : null;
  }
  at(name: string): string {
    return encode(this.str(name));
  }
  u64(name: string): number {
    const v = this.v[name];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw this.missing(name);
    return v;
  }
  bool(name: string): boolean {
    return this.v[name] === true;
  }
  value(name: string): unknown {
    if (!(name in this.v)) throw this.missing(name);
    return this.v[name];
  }
  has(name: string): boolean {
    return name in this.v;
  }
  /// Those of `names` that are given (null included), as a body.
  pick(names: string[]): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    for (const n of names) if (n in this.v) body[n] = this.v[n];
    return body;
  }
}

const NONE: Effect = { kind: "none" };
const OVERVIEW: Effect = { kind: "overview" };
const SLACK: Effect = { kind: "slack" };
/// The folders `paths` (under `root`) are in.
const drive = (root: string, paths: string[]): Effect => ({ kind: "drive", root, paths: paths.map(folderOf) });

/// The folder a path of the drive is in (`a/b/c` → `a/b`; the root's own entries → ``).
export const folderOf = (path: string) => path.split("/").filter((p) => p !== "" && p !== ".").slice(0, -1).join("/");

function stationOp(name: string, params: unknown): Request | null {
  const p = new P(params);
  // The station first, then the path (as the Rust core checks them).
  const op = (method: string, path: () => string, body: unknown | null, effect: Effect): Request => {
    const station = p.str("station");
    return { target: { station }, method, path: path(), body, fallback: null, effect };
  };
  const session = (k: string): Effect => ({ kind: "session", key: p.word(k) });
  const process = (k: string): Effect => ({ kind: "process", key: p.word(k) ?? "" });
  const connect = (k: string): Effect => ({ kind: "connect", id: p.word(k) });
  const optU64 = (k: string) => {
    const v = p.v[k];
    return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
  };
  switch (name) {
    // How far the control plane's gateway may go on the station (its device tools: off | read | full); set by the
    // workspace's owners and admins.
    case "tools.access":
      return op("GET", () => "/tools/access", null, NONE);
    case "tools.setAccess":
      return op("PUT", () => "/tools/access", p.pick(["access"]), OVERVIEW);
    // The variables everything the station starts for its agents runs with, set by the workspace's
    // owners and admins: `text`, all of them as `NAME=value` lines; or `env`, a patch (a string sets one, null removes it).
    case "agentEnv.set":
      return op("PUT", () => "/agent-env", p.pick(["env", "text"]), OVERVIEW);
    // Station-managed third-party MCP servers (owners and admins only).
    case "mcpServers.save":
      return op("PUT", () => "/mcp-servers", p.pick(["servers"]), OVERVIEW);
    case "mcpServers.reload":
      return op("POST", () => (p.has("name") && p.str("name") !== "" ? `/mcp-servers/${encode(p.str("name"))}/reload` : "/mcp-servers/reload"), null, OVERVIEW);
    // Whether the station's search finds its machine's person's own mail, messages and the like too;
    // set by the workspace's owners and admins.
    case "search.setPersonal":
      return op("PUT", () => "/search/settings", p.pick(["personal"]), OVERVIEW);
    case "network.setCongestion":
      return op("PUT", () => "/network/settings", p.pick(["congestion"]), OVERVIEW);
    case "copies.compact":
      return op("POST", () => "/copies/compact", {}, NONE);
    // Configure backup targets (station mode/selection, acceptOthers, upload rate, and external R2/S3 targets).
    case "copies.setSettings": {
      const body = p.pick(["mode", "stations", "acceptOthers", "uploadMbps", "evictArchivedAfterDays", "s3", "forceRemovePending"]);
      // The app sends this token only after it shows the station's refusal.
      const token = p.word("forceRemoveToken");
      if (token) body.forceRemoveToken = token;
      const expected = p.word("expectedS3Version");
      if (expected) body.expectedS3Version = expected;
      return op("PUT", () => "/copies/settings", body, OVERVIEW);
    }
    // Test connectivity and credentials for an R2/S3 backup target without saving.
    case "copies.testS3":
      return op("POST", () => "/copies/s3/test", p.pick(["id", "endpoint", "region", "bucket", "prefix", "forcePathStyle", "includeTranscripts", "accessKeyId", "secretAccessKey", "encryptionKey"]), NONE);
    // A lost station's chats restored into a new one (the overview's `copies.offers`), from a station or S3/R2 target
    // that keeps them (its station's replica/copies.ts), by the workspace's owners and admins.
    case "copies.restore": {
      const from = p.has("fromS3") && p.str("fromS3") !== ""
        ? { s3: p.str("fromS3") }
        : { station: p.str("fromStation") };
      return op("POST", () => "/copies/restore", { station: p.str("origin"), gen: p.str("gen"), from }, OVERVIEW);
    }
    // Chat `thread` of station `origin` (one of the workspace that does not answer) gone on with on this station, by any
    // member: a new chat of theirs here, its first message a handoff prompt read from the backup a station keeps of that
    // one (its station's replica/handoff.ts). Answered `{session, thread}` of the chat opened, or refused in words (that
    // station answers, no backup of it is kept, or the backup does not hold the chat). The two chats go on apart.
    // `key`: one the UI made for this handoff, the same when it asks again, so the station opens one chat for it.
    case "copies.handoff":
      return op("POST", () => "/copies/handoff", { origin: p.str("origin"), thread: p.u64("thread"), ...p.pick(["key", "runtime", "model"]) }, { kind: "session", key: null });
    // Recent backup sync and restore records recorded on the station.
    case "copies.history": {
      const raw = p.v.limit;
      const limit = typeof raw === "number" && Number.isFinite(raw) ? Math.max(1, Math.min(50, Math.floor(raw))) : null;
      return op("GET", () => limit !== null ? `/copies/history?limit=${limit}` : "/copies/history", null, NONE);
    }
    // The station retired from the workspace, its chats going on on `to` (another of its stations' id), by the
    // workspace's owners and admins (its station's replica/retire.ts); let go of while its station says it can be
    // (`retire.cancellable`: answered 409 in words where it no longer can), a failed one tried again now.
    case "copies.retire":
      return op("POST", () => "/retire", { to: p.str("to") }, OVERVIEW);
    case "copies.retireCancel":
      return op("DELETE", () => "/retire", null, OVERVIEW);
    case "copies.retireAgain":
      return op("POST", () => "/retire/again", null, OVERVIEW);
    // What retiring it would take along and leave, as its panel shows them (schema.ts RetirePreview), read as it opens.
    case "copies.retirePreview":
      return op("GET", () => "/retire/preview", null, NONE);
    // What of the station moves to another of its workspace (`to`, its id), module by module (its move/routes.ts): one
    // item, a module's (with what it needs first, `withNeeds`) or all of it; or moved back here from `from`. By its
    // owners and admins; answered at once (202), what it does told as `move` (the `stationMove` topic), a refusal in
    // its words (`station.move.off` where the station does not offer moving).
    case "move.start":
      return op("POST", () => "/move", { to: p.str("to"), ...p.pick(["module", "item", "all", "withNeeds"]) }, { kind: "move" });
    case "move.back":
      return op("POST", () => "/move/back", { from: p.str("from"), ...p.pick(["module", "item", "all"]) }, { kind: "move" });
    // The turn under way stopped after the item it is on (that one let go and undone where it is not held yet); nothing
    // else starts (`moving.stopping` meanwhile).
    case "move.stop":
      return op("POST", () => "/move/stop", {}, { kind: "move" });
    // The station started again by its launcher (its routes/network.ts), managers only.
    case "station.restart":
      return op("POST", () => "/station/restart", null, OVERVIEW);
    // Switch a legacy still.fail station's cloud origin to monoid (`app.monoid.build`), managers only.
    case "station.switchToMonoid":
      return op("POST", () => "/station/cloud-origin", { origin: "https://app.monoid.build" }, OVERVIEW);
    // All those a non-update restart cut off in the viewer's workspace, as their card reads them while open (its
    // station's routes/hub.ts GET /interrupted: `{ count, items }`, the overview saying the first 20); a station from
    // before answers `no route`, its card keeping to the overview's.
    case "station.interrupted":
      return op("GET", () => "/interrupted", null, NONE);
    case "station.resumeInterrupted":
      return op("POST", () => "/sessions/resume-interrupted", p.has("keys") ? p.pick(["keys"]) : null, OVERVIEW);
    case "station.dismissInterrupted":
      return op("POST", () => "/sessions/dismiss-interrupted", p.has("keys") ? p.pick(["keys"]) : null, OVERVIEW);
    // The station's default for a cold cache and its estimated USD threshold, unless the chat chose (`session.settings`
    // `afresh`); its station's routes/context.ts, set by the workspace's owners and admins.
    case "context.setAfresh":
      return op("PUT", () => "/context/settings", p.pick(["afreshWhenCold", "afreshAbove", "agyColdAfterHour", "afreshAfterCompactions"]), OVERVIEW);
    // Whether it sends its log to still.fail, scrubbed (its station's routes/diagnostics.ts); set by the workspace's
    // owners and admins.
    case "diagnostics.setLogs":
      return op("PUT", () => "/diagnostics/settings", p.pick(["logs"]), OVERVIEW);
    // Whether a Windows station runs as the machine's administrator (its station's elevation/elevation.ts): asked of
    // Windows there, then the station restarted; set by the workspace's owners and admins.
    case "elevation.set":
      return op("PUT", () => "/elevation", p.pick(["on"]), OVERVIEW);
    // Whether a Windows station installs the optional LocalSystem screen service (screens/service.ts) so human remote
    // views can see and click UAC prompts, elevated windows, and the lock screen; set by workspace owners and admins.
    case "screenService.set":
      return op("PUT", () => "/screen-service", p.pick(["on"]), OVERVIEW);
    case "session.stop":
      return op("POST", () => `/sessions/${p.at("key")}/stop`, null, process("key"));
    case "session.cancelRetry":
      return op("POST", () => `/sessions/${p.at("key")}/cancel-retry`, p.pick(["thread", "seq"]), process("key"));
    case "session.retry":
      return op("POST", () => `/sessions/${p.at("key")}/retry`, p.pick(["thread", "seq"]), process("key"));
    case "session.reassign":
      return op("POST", () => `/sessions/${p.at("key")}/reassign`, p.pick(["thread", "seq"]), process("key"));
    case "session.warm":
      // As a person types in its chat (once a minute), nobody waiting on it: its station tells its session's new state.
      // It read the detail each time, a third of a phone's reads of details.
      return op("POST", () => `/sessions/${p.at("key")}/warm`, null, NONE);
    case "session.evict":
      return op("POST", () => `/sessions/${p.at("key")}/evict`, null, process("key"));
    // Its context compacted by hand (the station says in its chat when it is done), or cleared: its next turn starts a
    // new conversation. Refused (409, said why) while a turn runs.
    case "session.compact":
      return op("POST", () => `/sessions/${p.at("key")}/compact`, null, session("key"));
    case "session.clear":
      return op("POST", () => `/sessions/${p.at("key")}/clear`, p.has("readBack") ? p.pick(["readBack"]) : null, session("key"));
    // `cascade`: the sub-chats it leads go too, as `session.deletePreview` planned them (`targets`), each station's by
    // `POST /sessions/delete`: session-delete.ts makes those requests, the other stations' first. What goes here is
    // its own station's part alone: the chat with what `targets` says of that station's sub-chats.
    case "session.delete": {
      if (!p.bool("cascade")) return op("DELETE", () => `/sessions/${p.at("key")}`, null, session("key"));
      const subchats = p.has("targets") ? ownSubchats(p.value("targets"), p.str("station")) : [];
      const body = p.bool("keptByPreview") ? { root: p.str("key"), keepRoot: true, subchats } : { root: p.str("key"), subchats };
      return op("POST", () => "/sessions/delete", body, session("key"));
    }
    // What deleting it would take with it (session-delete.ts walks the stations from this first ask), nothing changed.
    case "session.deletePreview":
      return op("POST", () => "/sessions/subchats", { keys: [p.str("key")] }, NONE);
    case "session.settings":
      return op("POST", () => `/sessions/${p.at("key")}/settings`, p.pick(["runtime", "profile", "profiles", "model", "effort", "fast", "speed", "tui", "context", "repick", "afresh"]), session("key"));
    case "chat.archive": {
      const method = p.bool("archived") ? "POST" : "DELETE";
      const fallback = op(method, () => `/sessions/${p.at("session")}/archive`, null, session("session"));
      const thread = optU64("thread");
      if (thread === null) return fallback;
      const r = op(method, () => `/threads/${thread}/archive`, null, { kind: "thread", archived: true });
      r.fallback = fallback;
      return r;
    }
    case "chat.keep": {
      // The thread is read before the station here (its `?` is in the closure's arguments).
      const thread = p.u64("thread");
      // Kept (the default), or let go (`kept: false`): offered for archiving again.
      return op(p.has("kept") && p.value("kept") === false ? "DELETE" : "PUT", () => `/threads/${thread}/keep`, null, { kind: "thread", archived: false });
    }
    case "chat.hide": {
      const thread = p.u64("thread");
      return op("PUT", () => `/threads/${thread}/hidden`, p.pick(["hidden"]), { kind: "thread", archived: false });
    }
    case "chat.mute": {
      const thread = p.u64("thread");
      return op("PUT", () => `/threads/${thread}/muted`, p.pick(["muted"]), { kind: "thread", archived: false });
    }
    case "chat.rename": {
      const thread = optU64("thread");
      if (thread !== null) return op("PUT", () => `/threads/${thread}/title`, p.pick(["title"]), { kind: "thread", archived: false });
      return op("POST", () => `/sessions/${p.at("session")}/title`, p.pick(["title"]), session("session"));
    }
    case "chat.regenerateTitle": {
      const thread = p.u64("thread");
      return op("POST", () => `/threads/${thread}/regenerate-title`, null, { kind: "thread", archived: false });
    }
    case "chat.pin":
      return op(p.bool("pinned") ? "PUT" : "DELETE", () => `/sessions/${p.at("session")}/pin`, null, session("session"));
    // Where a chat can be relayed: each connect's channels and groups its bot is in, read as asked.
    case "chat.relayPlaces": {
      const thread = p.u64("thread");
      return op("GET", () => `/threads/${thread}/relay`, null, NONE);
    }
    // The chat relayed to one of them (`connect`, `channel`; `join`: its bot joins that public channel first) or to the
    // Slack thread of a message's `link`, the person's note said with it: where it went on.
    case "chat.relay": {
      const thread = p.u64("thread");
      return op("POST", () => `/threads/${thread}/relay`, p.pick(["connect", "channel", "link", "note", "join"]), { kind: "thread", archived: false });
    }
    // The people of where it would be relayed (a connect's channel or group, or the thread of a message's `link`), for
    // the note to mention, read as asked.
    case "chat.relayPeople": {
      const thread = p.u64("thread");
      const query = ["connect", "channel", "link"].flatMap((k) => (p.word(k) !== null ? [`${k}=${encode(p.word(k)!)}`] : [])).join("&");
      return op("GET", () => `/threads/${thread}/relay/people?${query}`, null, NONE);
    }
    // The skills available for a session or a new chat's runtime/preset, for composer `/` autocomplete.
    case "chat.skills": {
      const session = p.word("session");
      if (session !== null) return op("GET", () => `/sessions/${encode(session)}/skills`, null, NONE);
      const query = ["runtime", "preset"].flatMap((k) => (p.word(k) !== null ? [`${k}=${encode(p.word(k)!)}`] : [])).join("&");
      return op("GET", () => (query === "" ? "/skills" : `/skills?${query}`), null, NONE);
    }
    case "decision.dismiss": {
      const thread = p.u64("thread");
      const body = { n: p.u64("seq") };
      return op("PUT", () => `/threads/${thread}/dismissed`, body, { kind: "thread", archived: false });
    }
    case "decision.close": {
      const thread = p.u64("thread");
      // (the option's id when its card gives one: the station decides by it, not by the words shown)
      const optionId = p.word("optionId");
      const body = { n: p.u64("seq"), option: p.str("option"), ...(optionId !== null && optionId !== "" ? { optionId } : {}) };
      return op("PUT", () => `/threads/${thread}/closed-card`, body, { kind: "session", key: null });
    }
    // A failure notice (its entry `seq`) sent to the still.fail team as a bug report: answered `{number, duplicate?}`.
    case "chat.report": {
      const thread = p.u64("thread");
      return op("POST", () => `/threads/${thread}/report`, { n: p.u64("seq") }, NONE);
    }
    case "session.new":
      return op("POST", () => "/sessions", p.pick(["runtime", "profile", "profiles", "model", "effort", "fast", "speed", "tui", "context", "preset"]), { kind: "session", key: null });
    // Public station operations. The client's own preset calls are handled locally (views/presets.ts).
    case "preset.add":
      return op("POST", () => "/presets", { name: p.str("name"), dirs: p.value("dirs"), instructions: p.word("instructions") ?? "", ...p.pick(["autoStation", "stations", "model"]) }, { kind: "presets" });
    case "preset.put":
      return op("PUT", () => `/presets/${p.at("id")}`, { name: p.str("name"), dirs: p.value("dirs"), instructions: p.word("instructions") ?? "", ...p.pick(["autoStation", "stations", "model"]) }, { kind: "presets" });
    case "preset.delete":
      return op("DELETE", () => `/presets/${p.at("id")}`, null, { kind: "presets" });
    // A repository cloned from git into the station's repository cache, to be picked once there: answers at once
    // (`{id, url, repo, name, state: "cloning"}`, or `{state: "there", path, repo, name}` when the station has it
    // already); how it goes comes as the `presets` topic's `clones`.
    case "preset.clone":
      return op("POST", () => "/presets/clone", { url: p.str("url") }, { kind: "presets" });
    // A clone that failed forgotten, or one under way stopped.
    case "preset.cloneDrop":
      return op("DELETE", () => `/presets/clones/${p.at("id")}`, null, { kind: "presets" });
    case "chats.archived":
      return op("GET", () => "/chats?archived=1", null, NONE);
    case "chat.forSession":
      return op("POST", () => "/threads", p.pick(["session"]), { kind: "thread", archived: false });
    // A file a message names by its path: what it is (a few lines, a thumbnail); all of it is `file.open` (core/calls.ts).
    case "file.peek":
      return op("GET", () => `/sessions/${p.at("key")}/peek?path=${p.at("path")}${optU64("line") !== null ? `&line=${optU64("line")}` : ""}`, null, NONE);
    // A web link in a message: what the station finds it is (its title, a pull request's state).
    case "link.preview":
      return op("GET", () => `/link-preview?url=${p.at("url")}`, null, NONE);
    // Where its runtime keeps the session's transcript on the station's machine (null before it is written).
    case "session.transcript":
      return op("GET", () => `/sessions/${p.at("key")}/transcript`, null, NONE);
    case "widget.state":
      return op("GET", () => `/sessions/${p.at("key")}/widget-state?path=${p.at("path")}`, null, NONE);
    case "widget.setState":
      // A widget's own state: nothing a list shows (its page reads it, `widget.state`).
      return op("PUT", () => `/sessions/${p.at("key")}/widget-state`, p.pick(["path", "state"]), NONE);
    case "machineSessions.list":
      return op("GET", () => "/machine-sessions", null, NONE);
    case "machineSessions.read":
      return op("GET", () => `/machine-sessions/${p.at("runtime")}/${p.at("id")}?limit=${optU64("limit") ?? 200}`, null, NONE);
    case "machineSessions.continue":
      return op("POST", () => "/machine-sessions", p.pick(["runtime", "id"]), NONE);
    case "automaticDecisions.save":
      return op("PUT", () => "/automatic-decisions", p.has("input") ? p.v.input : {}, OVERVIEW);
    case "automaticDecisions.review":
      return op("POST", () => "/automatic-decisions/review", {}, OVERVIEW);
    case "automaticDecisions.policy":
      return op("PUT", () => "/automatic-decisions/policy", p.has("input") ? p.v.input : {}, OVERVIEW);
    case "archiving.save":
      return op("PUT", () => "/archiving", p.pick(["days", "slackDays", "reviewed"]), OVERVIEW);
    case "autoChats.save":
      return op("PUT", () => "/auto-chats", p.pick(["enabled"]), OVERVIEW);
    case "runtime.setEnabled":
      return op("PUT", () => "/runtimes", p.pick(["runtime", "enabled"]), OVERVIEW);
    case "automaticDecisions.refresh":
      return op("POST", () => "/automatic-decisions/refresh", {}, OVERVIEW);
    case "connect.create":
      return op("POST", () => "/connects", p.has("input") ? p.v.input : null, connect("id"));
    case "connect.put":
      return op("PUT", () => `/connects/${p.at("id")}`, p.has("input") ? p.v.input : {}, connect("id"));
    case "connect.delete":
      return op("DELETE", () => `/connects/${p.at("id")}`, null, connect("id"));
    case "connect.reconnect":
      return op("POST", () => `/connects/${p.at("id")}/reconnect`, null, connect("id"));
    // To another station of its workspace (station/src/connects/workspace.ts), which runs it from then on.
    case "connect.move":
      return op("POST", () => `/connects/${p.at("id")}/move`, { station: p.str("to") }, connect("id"));
    // A connect of a station that is down, taken over by this one (`station`, a full station online): it keeps its
    // id and origin (`<id>@<origin>`). Refused 409 while its holder answers, 400 for another bot's credentials till
    // `confirmRotate` (station/src/connects/workspace.ts `takeover`).
    case "connect.takeover":
      return op("POST", () => "/connects/takeover", p.pick(["id", "origin", "kind", "credentials", "confirmRotate", "bind"]), OVERVIEW);
    // Every connect of the workspace on `station` moved to `to` before it goes down for maintenance: `{moved, failed}`.
    case "connect.drain":
      return op("POST", () => "/connects/drain", { to: p.str("to") }, OVERVIEW);
    case "connect.bindSession":
      return op("POST", () => `/connects/${p.at("connect")}/session`, p.pick(["session", "title"]), connect("connect"));
    // `from`: the app's settings the form started from; only what differs from them is written (and a new icon).
    case "connect.putSlackApp": {
      const input = p.has("input") ? p.v.input : {};
      const from = p.has("from") ? p.v.from : null;
      const changed =
        from !== null && typeof from === "object" && input !== null && typeof input === "object"
          ? Object.fromEntries(Object.entries(input as Record<string, unknown>).filter(([k, v]) => k === "icon" || JSON.stringify(v) !== JSON.stringify((from as Record<string, unknown>)[k])))
          : input;
      return op("PUT", () => `/connects/${p.at("connect")}/slack-app`, changed, connect("connect"));
    }
    // Feishu (and Lark) bots: made by scanning (the station follows it, the overview's
    // `feishuRegistrations` says how it goes), an app of one's own checked, a connect added with either.
    case "feishu.register":
      return op("POST", () => "/feishu/registrations", p.pick(["domain", "name", "bind", "mode", "requireMention", "threads"]), OVERVIEW);
    case "feishu.cancelRegistration":
      return op("DELETE", () => `/feishu/registrations/${p.at("id")}`, null, OVERVIEW);
    case "feishu.verify":
      return op("POST", () => "/feishu/verify", p.pick(["appId", "appSecret", "domain"]), NONE);
    case "feishu.createConnect":
      return op("POST", () => "/feishu/connects", p.pick(["feishu", "bind", "mode", "requireMention", "owner"]), { kind: "connect", id: null });
    // A Comma connect: made of the line Comma's still.fail plugin shows.
    case "comma.createConnect":
      return op("POST", () => "/comma/connects", p.pick(["line", "bind"]), { kind: "connect", id: null });
    // A group connect: an IM server of AFK-surf/group joined as a member, by its endpoint id, relays and a code.
    case "group.createConnect":
      return op("POST", () => "/group/connects", p.pick(["group", "bind", "mode", "requireMention", "owner"]), { kind: "connect", id: null });
    // A Feishu connect's App Secret replaced (verified there first).
    case "feishu.putSecret":
      return op("PUT", () => `/feishu/connects/${p.at("id")}/secret`, p.pick(["appSecret"]), connect("id"));
    // Personal WeChat (ClawBot / iLink): QR registration, optional verification code, cancel, and connect creation.
    case "weixin.register":
      return op("POST", () => "/weixin/registrations", p.pick(["rebindConnectId", "baseUrl", "routeTag", "botName", "bind", "mode", "requireMention"]), OVERVIEW);
    case "weixin.verify":
      return op("POST", () => `/weixin/registrations/${p.at("id")}/verify`, p.pick(["code"]), OVERVIEW);
    case "weixin.cancelRegistration":
      return op("DELETE", () => `/weixin/registrations/${p.at("id")}`, null, OVERVIEW);
    case "weixin.createConnect":
      return op("POST", () => "/weixin/connects", p.pick(["weixin", "bind", "mode", "requireMention", "owner"]), { kind: "connect", id: null });
    // Telegram bots (@BotFather): a token checked, a connect made with its first pairing code, pairing codes made and
    // withdrawn, a user unbound, and the same bot's token replaced.
    case "telegram.verify":
      return op("POST", () => "/telegram/verify", p.pick(["botToken"]), NONE);
    case "telegram.createConnect":
      return op("POST", () => "/telegram/connects", p.pick(["telegram", "bind", "mode", "requireMention", "owner"]), { kind: "connect", id: null });
    case "telegram.pair":
      return op("POST", () => `/telegram/connects/${p.at("id")}/pairings`, null, OVERVIEW);
    case "telegram.cancelPairing":
      return op("DELETE", () => `/telegram/connects/${p.at("id")}/pairings`, null, OVERVIEW);
    case "telegram.unbind":
      return op("DELETE", () => `/telegram/connects/${p.at("id")}/users/${p.at("user")}`, null, OVERVIEW);
    case "telegram.setToken":
      return op("PUT", () => `/telegram/connects/${p.at("id")}/token`, p.pick(["botToken"]), OVERVIEW);
    case "slack.verify":
      return op("POST", () => "/slack/verify", p.pick(["connect", "install", "appToken", "botToken"]), NONE);
    case "slack.makeApp":
      return op("POST", () => "/slack/apps", p.pick(["team", "settings", "icon"]), SLACK);
    case "slack.dropApp":
      return op("DELETE", () => `/slack/apps/${p.at("appId")}`, null, SLACK);
    case "slack.installed":
      return op("POST", () => "/slack/installs", p.pick(["code", "state"]), SLACK);
    case "slack.addConfigToken":
      return op("POST", () => "/slack/config-tokens", p.pick(["refreshToken"]), SLACK);
    case "slack.removeConfigToken":
      return op("DELETE", () => `/slack/config-tokens/${p.at("team")}`, null, SLACK);
    case "slack.people":
      return op("GET", () => "/slack/people", null, NONE);
    case "slack.createAppUrl":
      return op("GET", () => `/slack/create-app-url?name=${p.at("name")}`, null, NONE);
    case "slack.identity":
      return op(p.bool("bound") ? "PUT" : "DELETE", () => `/me/slack/${p.at("user")}`, null, { kind: "identity" });
    case "profile.add":
      return op("POST", () => "/profiles", p.pick(["runtime", "name", "access", "acp", "env"]), OVERVIEW);
    case "profile.useMachineLogin":
      return op("POST", () => "/profiles/machine", p.pick(["runtime"]), OVERVIEW);
    case "profile.put":
      return op("PUT", () => `/profiles/${p.at("id")}`, profileInput(p.has("input") ? p.v.input : {}), OVERVIEW);
    case "profile.setPriorities":
      return op("PUT", () => "/profiles/priorities", { priorities: p.v.priorities }, OVERVIEW);
    case "profile.addModel":
      return op("PUT", () => `/profiles/${p.at("id")}`, { addModel: p.word("model") ?? "" }, OVERVIEW);
    case "profile.delete":
      return op("DELETE", () => `/profiles/${p.at("id")}`, null, OVERVIEW);
    // Shared with the workspace's other stations (absent `allow`: every one), or not; moved to another station.
    // `among`: the stations it was chosen among (a page's, of one workspace): only theirs change on the station.
    case "profile.share":
      return op("POST", () => `/profiles/${p.at("id")}/share`, { on: p.bool("on"), allow: p.has("allow") ? p.v.allow : null, ...(p.has("allowAuto") ? { allowAuto: p.bool("allowAuto") } : {}), ...(p.has("among") ? { among: p.v.among } : {}) }, OVERVIEW);
    // The station it goes to lists it as the move ends: its overview read again too, not left to its stream.
    case "profile.move": {
      const to = p.word("to") ?? "";
      const station = p.str("station");
      const at = station.indexOf("/");
      const ws = at > 0 ? station.slice(0, at) : "";
      return op("POST", () => `/profiles/${p.at("id")}/move`, { station: to }, to !== "" && ws !== "" ? { kind: "overview", also: `${ws}/${to}` } : OVERVIEW);
    }
    case "skill.share":
      return op("POST", () => `/skills/${p.at("name")}/share`, { on: p.bool("on"), allow: p.has("allow") ? p.v.allow : null }, { kind: "memory" });
    case "profile.resetQuota":
      return op("POST", () => `/profiles/${p.at("id")}/reset-quota`, p.has("reset") ? p.pick(["reset"]) : null, OVERVIEW);
    case "profile.quota":
      return op("POST", () => `/profiles/${p.at("id")}/quota`, null, OVERVIEW);
    case "profile.check":
      // (`byPerson`: asked by a person, which starts a model server the station runs itself; the core's own check of an
      // account never seen checked sends none, choose-calls.ts, as a core from before does)
      return op("POST", () => `/profiles/${p.at("id")}/check`, { byPerson: true }, OVERVIEW);
    case "profile.fusion":
      return op("GET", () => `/profiles/${p.at("id")}/fusion`, null, NONE);
    case "profile.login":
      return op("POST", () => `/profiles/${p.at("id")}/login`, null, OVERVIEW);
    case "profile.cancelLogin":
      return op("DELETE", () => `/profiles/${p.at("id")}/login`, null, OVERVIEW);
    case "profile.loginCode":
      return op("POST", () => `/profiles/${p.at("id")}/login-code`, p.pick(["code"]), OVERVIEW);
    // A Claude subscription signed in with a token pasted from `claude setup-token` rather than a code: an existing local
    // one, or a new one (`login`: the sign-in under way it replaces, dropped by the station). The answer is `{id, overview}`.
    case "profile.loginToken":
      return op("POST", () => `/profiles/${p.at("id")}/login-token`, p.pick(["token"]), OVERVIEW);
    case "profile.newClaudeToken":
      return op("POST", () => "/profiles/claude-token", p.pick(["token", "login"]), OVERVIEW);
    case "login.new":
      return op("POST", () => "/logins", p.pick(["runtime", "access", "service", "plan"]), { kind: "login", id: null, from: null });
    // A code is taken only while its sign-in waits for one (or, a company's Google account with no licence, for its
    // Google Cloud project, given the same way).
    case "login.code":
      return op("POST", () => `/logins/${p.at("id")}/code`, p.pick(["code"]), { kind: "login", id: p.str("id"), from: ["needs_code", "needs_project"] });
    case "login.drop":
      return op("DELETE", () => `/logins/${p.at("id")}`, null, { kind: "login", id: p.str("id"), from: null });
    // A sign-in's page opened in the station's own browser (在 station 的浏览器中登录), for the
    // person to finish there: `{screen}`, the screen of its tab, to open. Its job says the tab from then on (`screen`).
    case "profile.loginBrowser":
      return op("POST", () => `/profiles/${p.at("id")}/login-browser`, null, NONE);
    case "login.browser":
      return op("POST", () => `/logins/${p.at("id")}/browser`, null, NONE);
    case "job.get":
      return op("GET", () => `/jobs/${p.at("id")}`, null, NONE);
    case "job.log":
      return op("GET", () => `/jobs/${p.at("id")}/log?lines=${p.u64("lines")}`, null, NONE);
    case "job.stop":
      return op("POST", () => `/jobs/${p.at("id")}/stop`, null, { kind: "job" });
    // A page opened in the station's persistent browser profile (`{screen}`), kept across idle sleeps until closed. With
    // `id` (`u_` and 12 hex digits, made by the app), its tab is `browser:<id>` and is there at once: a view of it opens
    // as the press is made, without waiting for the station.
    case "screen.openBrowser": {
      // (one not made so is the station's to refuse; the call is not listed at once then)
      const id = p.word("id");
      const made = id !== null && /^u_[0-9a-f]{12}$/.test(id);
      return op("POST", () => "/screens/browser", p.pick(["url", "id"]), made ? { kind: "tab", screen: `browser:${id}` } : NONE);
    }
    // A screen closed for good (a tab of the station's browser, a simulator): it leaves what is held of the station's
    // list once the station took it, and the list is as the station tells it (`screens` on its stream).
    case "screen.close":
      return op("POST", () => `/screens/${p.at("screen")}/close`, null, { kind: "screenGone", screen: p.str("screen"), view: null });
    // A terminal ended, its program and what it started (station/src/terminals/): it leaves the list as it goes.
    case "terminal.end":
      return op("POST", () => `/terminals/${p.at("terminal")}/end`, null, NONE);
    case "screen.sleep":
      return op("POST", () => `/screens/${p.at("screen")}/sleep`, null, NONE);
    case "screen.reload":
      return op("POST", () => `/screens/${p.at("screen")}/reload`, null, NONE);
    // A page back or forward in a tab's history, as a browser's arrows.
    case "screen.back":
      return op("POST", () => `/screens/${p.at("screen")}/back`, null, NONE);
    case "screen.forward":
      return op("POST", () => `/screens/${p.at("screen")}/forward`, null, NONE);
    // A person's view of a screen, wherever it is, ended or made to only look ( "Who is on a
    // screen"); it changes on the station's list as the station tells it.
    case "screen.endView":
      return op("POST", () => `/screens/${p.at("screen")}/views/${p.at("view")}/end`, null, { kind: "screenGone", screen: p.str("screen"), view: p.str("view") });
    case "screen.watchOnly":
      return op("POST", () => `/screens/${p.at("screen")}/views/${p.at("view")}/watch`, null, NONE);
    case "screen.endViews":
      return op("POST", () => `/screens/${p.at("screen")}/views/end`, null, NONE);
    // An app debugged on a simulator: its log's lines after `after` (`{next, lines}`),
    // the apps installed there (`{apps}`), one of them started again.
    case "screen.logs":
      return op("GET", () => `/screens/${p.at("screen")}/logs?after=${p.u64("after")}`, null, NONE);
    case "screen.apps":
      return op("GET", () => `/screens/${p.at("screen")}/apps`, null, NONE);
    case "screen.relaunch":
      return op("POST", () => `/screens/${p.at("screen")}/relaunch`, p.pick(["app"]), NONE);
    // What can be set of it (`{appearance, textSize}`), one of them set (the same back), and its picture in its own pixels
    // (`{png}`, base64).
    case "screen.settings":
      return op("GET", () => `/screens/${p.at("screen")}/settings`, null, NONE);
    case "screen.setSetting":
      return op("POST", () => `/screens/${p.at("screen")}/settings`, p.pick(["name", "value"]), NONE);
    case "screen.chrome":
      return op("GET", () => `/screens/${p.at("screen")}/chrome/${p.u64("panel")}/${p.u64("turn")}`, null, NONE);
    case "screen.screenshot":
      return op("POST", () => `/screens/${p.at("screen")}/screenshot`, null, NONE);
    // What Device Hub does of a device besides its keys: a link opened in it, where it is (`at`; none: nowhere), its status
    // bar tidy, a notification to one of its apps.
    // Its screen recorded (`panel`: `inner` or `cover`, where it has two); ended, its movie where the drive reads it (`{root, path}`).
    case "screen.biometrics":
      return op("POST", () => `/screens/${p.at("screen")}/biometrics`, p.pick(["what"]), NONE);
    case "screen.uninstall":
      return op("POST", () => `/screens/${p.at("screen")}/uninstall`, p.pick(["app"]), NONE);
    case "screen.recordStart":
      return op("POST", () => `/screens/${p.at("screen")}/record`, p.pick(["panel"]), NONE);
    case "screen.recordStop":
      return op("POST", () => `/screens/${p.at("screen")}/record/stop`, null, NONE);
    case "screen.install":
      return op("POST", () => `/screens/${p.at("screen")}/install`, p.pick(["path"]), NONE);
    case "screen.openUrl":
      return op("POST", () => `/screens/${p.at("screen")}/open-url`, p.pick(["url"]), NONE);
    case "screen.location":
      return op("POST", () => `/screens/${p.at("screen")}/location`, p.pick(["at"]), NONE);
    case "screen.statusBar":
      return op("POST", () => `/screens/${p.at("screen")}/status-bar`, p.pick(["tidy"]), NONE);
    case "screen.push":
      return op("POST", () => `/screens/${p.at("screen")}/push`, p.pick(["app", "text"]), NONE);
    // A sign-in its card asks of the person (station/src/vault/signin.ts 登录态): what their password
    // manager gave (`login`: username, password, code; an object, so `doing` keeps no copy of it), typed into the chat's
    // tab by the station; they sign in themselves on its screen (`signin.self`, `done` once they did); or they will not.
    // The card says how it goes, restated by the station.
    case "signin.fill": {
      const login = p.value("login");
      const given: Record<string, string> = {};
      if (login !== null && typeof login === "object" && !Array.isArray(login)) {
        for (const k of ["username", "password", "code"]) {
          const v = (login as Record<string, unknown>)[k];
          if (typeof v === "string" && v !== "") given[k] = v;
        }
      }
      const origin = p.has("origin") ? p.str("origin").trim() : "";
      if (origin !== "") {
        return op(
          "POST",
          () => `/browser/sign-ins/${p.at("id")}/fill-for`,
          { ...given, ...(p.has("keep") ? { keep: p.bool("keep") } : {}), site: origin, rule: { uri: origin, match: 1 } },
          NONE,
        );
      }
      return op("POST", () => `/browser/sign-ins/${p.at("id")}/fill`, { ...given, ...(p.has("keep") ? { keep: p.bool("keep") } : {}) }, NONE);
    }
    case "signin.self":
      return op("POST", () => `/browser/sign-ins/${p.at("id")}/self`, { done: p.bool("done") }, NONE);
    case "signin.deny":
      return op("POST", () => `/browser/sign-ins/${p.at("id")}/deny`, null, NONE);
    case "memory.get":
      return op("GET", () => "/memory", null, NONE);
    // A file of the memory as a person wrote it (share/memory.ts `edit`); `baseHash` the version they edited, a 409
    // where it changed since; `resolveConflict` the copy kept beside the SKILL.md it settles, deleted with the write.
    // The page's `memory` is read again after it.
    case "memory.put":
      return op("PUT", () => "/memory", p.pick(["path", "text", "baseHash", "resolveConflict"]), { kind: "memory" });
    // A team skill a person made (share/memory.ts `create`): its name and its SKILL.md. Read again after it.
    case "memory.create":
      return op("POST", () => "/memory", p.pick(["name", "text"]), { kind: "memory" });
    // A team skill (`skills/<name>`), or a copy kept beside one (`skills/<name>/SKILL.conflict-<station>.md`, `baseHash`
    // the version read), a person deleted (share/memory.ts `remove`). Read again after it.
    case "memory.delete":
      return op("DELETE", () => `/memory?path=${p.at("path")}${p.word("baseHash") !== null ? `&baseHash=${p.at("baseHash")}` : ""}`, null, { kind: "memory" });
    // A chat's process ended from its station's 进程 (resources/watch.ts `end`): the page reads it again in a moment.
    case "process.end":
      return op("POST", () => `/resources/processes/${p.u64("pid")}/end`, p.pick(["session"]), NONE);
    case "software.update":
      return op("POST", () => "/updates", p.pick(["id", "repair", "to"]), OVERVIEW);
    // A runtime removed from the station's machine, the way it was installed (its accounts and chats stay).
    case "software.uninstall":
      return op("POST", () => "/updates/uninstall", p.pick(["id"]), OVERVIEW);
    case "software.updateAll":
      return op("POST", () => "/updates/all", null, OVERVIEW);
    case "software.check":
      return op("POST", () => "/updates/check", null, OVERVIEW);
    case "software.channel":
      return op("POST", () => "/updates/channel", p.pick(["channel"]), OVERVIEW);
    case "software.auto":
      return op("POST", () => "/updates/auto", { on: p.bool("on") }, OVERVIEW);
    case "software.wait":
      return op("POST", () => "/updates/wait", p.bool("clear") ? { wait: null } : p.pick(["wait"]), OVERVIEW);
    // The station's drive: the folders it lends its members, named by the workspace's owners and admins
    // (their folders to pick from: `drive.folders`), and changes of what is in them. A station in several workspaces keeps a
    // list for each: the asker's.
    case "drive.setRoots":
      return op("PUT", () => "/drive/roots", p.pick(["roots"]), OVERVIEW);
    // still.fail Helper's window for a grant up on a Mac station: `{window, screen}`.
    case "permissions.request":
      return op("POST", () => "/permissions/request", { grant: p.str("grant") }, OVERVIEW);
    case "drive.folders":
      return op("GET", () => `/drive/folders?path=${encode(p.word("path") ?? "")}`, null, NONE);
    case "drive.mkdir":
      return op("POST", () => "/drive/mkdir", p.pick(["root", "path"]), drive(p.str("root"), [p.str("path")]));
    case "drive.rename":
      return op("POST", () => "/drive/rename", p.pick(["root", "from", "to"]), drive(p.str("root"), [p.str("from"), p.str("to")]));
    case "drive.remove":
      return op("POST", () => "/drive/remove", p.pick(["root", "path", "permanent"]), drive(p.str("root"), [p.str("path")]));
    // A folder zipped on the station to download: where the zip is, read as a file of the drive (`drive.read`).
    case "drive.zip":
      return op("POST", () => "/drive/zip", p.pick(["root", "path"]), NONE);
    // A file of the drive (a folder: zipped there) put among the uploads, as one sent up would be, for a message to send
    // (the phone's Station 文件 switched to a file; the web's composer stages its own: composer.ts).
    case "drive.stage":
      return op("POST", () => "/drive/stage", p.pick(["root", "path", "zip"]), NONE);
    // A login to one of the station's command-line tools cancelled: agents start them and drive
    // their commands; how each stands comes on the station's stream (`machineLogins`).
    case "machineLogin.cancel":
      return op("DELETE", () => `/machine-logins/${p.at("id")}`, null, { kind: "machineLogins" });
    // What a login's page gave (a code), entered by the person from its card: the station types it into the command.
    case "machineLogin.answer":
      return op("POST", () => `/machine-logins/${p.at("id")}/answer`, p.pick(["text"]), { kind: "machineLogins" });
    // Started again from its card by the person, once it failed (ran out of time, say): the new login, which its card
    // shows from then on (the old one's `again`).
    case "machineLogin.again":
      return op("POST", () => `/machine-logins/${p.at("id")}/again`, null, { kind: "machineLogins" });
    // Switched from its card to the same tool's code-pasting login (its agent gave one: `byCode`), this device unable to
    // take its loopback callback: the new login, which its card shows from then on (the old one's `again`).
    case "machineLogin.code":
      return op("POST", () => `/machine-logins/${p.at("id")}/code`, null, { kind: "machineLogins" });
    // Its page opened in the station's own browser, for the person to finish it there: `{screen}`, to open.
    case "machineLogin.browser":
      return op("POST", () => `/machine-logins/${p.at("id")}/browser`, null, NONE);
    // Per-member Git commit identity bindings on this station.
    case "gitIdentity.list":
      return op("GET", () => "/git-identities", null, NONE);
    case "gitIdentity.set":
      return op("PUT", () => "/git-identities", p.pick(["email", "gitName", "gitEmail"]), NONE);
    case "gitIdentity.delete": {
      const email = p.word("email");
      return op("DELETE", () => `/git-identities${email !== null ? `?email=${encode(email)}` : ""}`, null, NONE);
    }
    default:
      return null;
  }
}

function cloudOp(name: string, params: unknown): Request | null {
  const p = new P(params);
  const ws = () => `/v1/workspaces/${p.at("workspace")}`;
  const op = (method: string, path: () => string, body: unknown | null): Request => {
    const account = p.str("account");
    return { target: { cloud: account }, method, path: path(), body, fallback: null, effect: NONE };
  };
  switch (name) {
    case "workspace.create":
      return op("POST", () => "/v1/workspaces", p.pick(["name", "invite_code"]));
    case "workspace.rename":
      return op("PATCH", ws, p.pick(["name", "emoji", "icon"]));
    // L4ES compute (cloud l4es.ts): connecting answers the URL a browser opens to authorize still.fail there.
    case "workspace.connectL4es":
      return op("POST", () => `${ws()}/l4es/connect`, {});
    // (L4ES sent the browser back: its code finished by the account that began, web/src/pages/l4es.tsx)
    case "workspace.finishL4es":
      return op("POST", () => `${ws()}/l4es/finish`, { code: p.str("code"), state: p.str("state"), ...p.pick(["iss"]) });
    case "workspace.deleteL4es":
      return op("DELETE", () => `${ws()}/l4es`, null);
    case "workspace.addServerless":
      return op("POST", () => `${ws()}/serverless-stations`, p.pick(["size"]));
    case "workspace.deleteServerless":
      return op("DELETE", () => `${ws()}/serverless-stations/${p.at("id")}${p.bool("force") ? "?force=1" : ""}`, null);
    case "workspace.setRelays":
      return op("PUT", () => `${ws()}/relays`, p.pick(["relays"]));
    // One way its devices reach its stations (a relay, `lan`, `tailnet`, `direct`) turned on or off (cloud setWay).
    case "workspace.setWay":
      return op("PUT", () => `${ws()}/ways`, p.pick(["way", "on"]));
    case "workspace.delete":
      return op("DELETE", ws, null);
    case "workspace.invite":
      return op("POST", () => `${ws()}/invitations`, p.pick(["role", "email"]));
    // (in the person's language: the cloud mails each one added in it, api.ts `mailAdded`)
    case "workspace.addMembers":
      return op("POST", () => `${ws()}/members`, { ...p.pick(["role", "emails"]), lang: current() });
    case "workspace.removeAdded":
      return op("DELETE", () => `${ws()}/added/${p.at("email")}`, null);
    case "workspace.revokeInvitation":
      return op("DELETE", () => `${ws()}/invitations/${p.at("invitation")}`, null);
    case "workspace.setRole":
      return op("PATCH", () => `${ws()}/members/${p.at("member")}`, p.pick(["role"]));
    case "workspace.removeMember":
      return op("DELETE", () => `${ws()}/members/${p.at("member")}`, null);
    case "workspace.enroll":
      return op("POST", () => `${ws()}/enrollments`, { ...p.pick(["name"]), lang: current() });
    // A provisioning key for a console that enrolls the stations of machines it makes (web connect `mode=provision`):
    // in a locked workspace with the lock's head as this device holds it, as an enrollment's (core/execute.ts).
    case "workspace.createProvisionKey":
      return op("POST", () => `${ws()}/provision-keys`, p.pick(["name", "days"]));
    case "workspace.renameStation":
      return op("PATCH", () => `${ws()}/stations/${p.at("station")}`, p.pick(["name", "emoji", "icon"]));
    case "workspace.removeStation":
      return op("DELETE", () => `${ws()}/stations/${p.at("station")}`, null);
    // A person's answer, as themselves, on a bug report the still.fail team replied on, from a chat of the workspace
    // (feedback-replies.ts): kept with the team's replies.
    case "workspace.feedbackReply":
      return op("POST", () => `${ws()}/feedback/${p.at("id")}/reply`, p.pick(["text"]));
    case "invitation.preview":
      return op("POST", () => "/v1/invitations/preview", p.pick(["token"]));
    case "invitation.accept":
      return p.has("id") ? op("POST", () => `/v1/invitations/${p.at("id")}/accept`, null) : op("POST", () => "/v1/invitations/accept", p.pick(["token"]));
    case "invitation.decline":
      return op("POST", () => `/v1/invitations/${p.at("id")}/decline`, null);
    case "loginSession.revoke":
      return op("DELETE", () => `/v1/auth/sessions/${p.at("id")}`, null);
    // The picture the account puts up for itself (a data URL, which still.fail cloud keeps), shown in the place of its
    // sign-in's; or taken away, its sign-in's shown again.
    case "account.setPicture":
      return op("PUT", () => "/v1/me/picture", p.pick(["picture"]));
    case "account.removePicture":
      return op("DELETE", () => "/v1/me/picture", null);
    // The account's referral code, its link and what its referrals came to (made on first ask); someone's code claimed
    // as this account (cloud directory/referrals.ts), its `/v1/me` read again after (sync/cloud.ts `afterWrite`).
    case "account.referral":
      return op("GET", () => "/v1/me/referral", null);
    case "account.claimReferral":
      return op("POST", () => "/v1/me/referral/claim", p.pick(["code"]));
    default:
      return null;
  }
}

/// Legacy model replacements are deduplicated and sorted. Model intents keep their spelling and order.
export function profileInput(input: unknown): unknown {
  if (input === null || typeof input !== "object") return input;
  const obj = input as { models?: unknown; disabledModels?: unknown };
  const hasModels = Array.isArray(obj.models);
  const hasDisabled = Array.isArray(obj.disabledModels);
  if (!hasModels && !hasDisabled) return input;
  const norm = (xs: unknown[]) => [...new Set(xs.filter((m): m is string => typeof m === "string"))].sort();
  return {
    ...(input as object),
    ...(hasModels ? { models: norm(obj.models as unknown[]) } : {}),
    ...(hasDisabled ? { disabledModels: norm(obj.disabledModels as unknown[]) } : {}),
  };
}
