// The forms a page fills in while the core keeps what it has picked and typed (decision_form.rs, slack_tokens.rs,
// connect_flow.rs, profile_flow.rs): an automatic-decision rule, a Slack token form, the Slack connection wizard,
// the add-profile pages. A form is its UI's (by client): what it holds never enters the data kept on the device (keys
// and tokens stay in memory), and goes as its UI does.
import * as brand from "./brand.ts";
import { conform } from "./conform.ts";
import { readEnv } from "./agent-env.ts";
import { CoreError } from "./error.ts";
import * as format from "./format.ts";
import { t } from "./i18n.ts";
import * as present from "./present.ts";
import type { ClientId, Topic } from "./protocol.ts";
import { topicKey } from "./protocol.ts";
import * as model from "./shapes/model.ts";
import * as providers from "./shapes/providers.ts";
import { qr } from "./qr.ts";
import type { Store, Value, Watch } from "./store.ts";
import { equal, get as getU, isObject } from "./util.ts";
import { ULTRA_PLAN, ULTRA_RUNTIMES } from "./views/profiles.ts";
import { ofAddress } from "./workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const get = (v: unknown, k: string): J => getU(v, k);
const arr = (v: unknown): J[] => (Array.isArray(v) ? v : []);
const str = (v: J, or = ""): string => (typeof v === "string" ? v : or);

function overviewOf(store: Store, station: string): J {
  const v = store.value({ topic: "overview", station });
  if (v !== undefined && "err" in v) throw v.err;
  return v === undefined ? null : v.ok;
}

// ── an automatic-decision rule ──

type DecisionDraft = { owner: ClientId; value: J; pickedModel: string | null; pending: boolean };

/// The model control, with only verified decision candidates.
function modelPick(overview: J, value: J, pickedModel: string | null): J {
  const options = arr(get(get(overview, "automaticDecisions"), "models"))
    .filter((m) => typeof get(m, "id") === "string")
    .map((m) => ({ model: m.id, name: m.name ?? null, ids: [m.id], family: model.family(m.id), maker: present.maker(m.id, get(get(overview, "modelMakers"), m.id)), runtimes: [], efforts: {}, accounts: {} }))
    .sort((a, b) => model.compareOrder(a.model, b.model));
  const m = str(value.model);
  const picked = pickedModel ?? m;
  const chosen = options.find((o) => o.model === m);
  return {
    options,
    runtimeFixed: true,
    value: { model: m, runtime: "codex" },
    valueOption: chosen ?? null,
    draft: { model: picked, runtime: "codex" },
    option: picked,
    changed: picked !== m,
    runtimes: [],
    efforts: [],
    accounts: [],
    who: "",
    autoNote: "",
    was: [],
    becomes: [],
    modelText: chosen !== undefined ? chosen.name : m,
    accountText: "",
    accountNote: "",
    accountWarn: false,
    saveText: "",
  };
}

export class DecisionForms {
  readonly #store: Store;
  readonly #drafts = new Map<string, DecisionDraft>();

  constructor(store: Store) {
    this.#store = store;
  }

  disconnect(owner: ClientId): void {
    for (const [k, d] of [...this.#drafts]) {
      if (d.owner !== owner) continue;
      this.#drafts.delete(k);
    }
  }

  #saved(station: string): J {
    return get(get(get(overviewOf(this.#store, station), "automaticDecisions"), "settings"), "completion");
  }

  value(topic: Topic): J {
    const d = this.#drafts.get(topicKey(topic));
    if (!d) return null;
    const station = topic.station as string;
    if (!d.pending && d.value.dirty !== true) {
      const saved = this.#saved(station);
      if (isObject(saved)) {
        d.value.enabled = saved.enabled === true;
        d.value.model = str(saved.model);
      }
    }
    const value = structuredClone(d.value);
    value.pick = modelPick(overviewOf(this.#store, station), d.value, d.pickedModel);
    return value;
  }

  change(topic: Topic, owner: ClientId, action: string, patch: J): J {
    const station = topic.station as string;
    const key = topicKey(topic);
    if (action === "edit") this.value(topic);
    const existing = this.#drafts.get(key);
    if (existing && existing.owner !== owner) throw CoreError.invalid(t("core-misc.decisionForm.notYours"));
    if (action === "drop") {
      this.#drafts.delete(key);
      this.#store.invalidate(topic);
      return null;
    }
    let d = existing;
    if (!d) {
      const saved = this.#saved(station);
      const value = { enabled: get(saved, "enabled") === true, model: str(get(saved, "model")), dirty: false, pending: false };
      d = { owner, value, pickedModel: null, pending: false };
      this.#drafts.set(key, d);
    }
    if (action === "edit") {
      if (d.pending) throw CoreError.invalid(t("core-misc.decisionForm.wait"));
      if (isObject(patch)) {
        if (patch.pickOpen === true) d.pickedModel = str(d.value.model);
        if (typeof patch.pickModel === "string") {
          const models = arr(get(get(overviewOf(this.#store, station), "automaticDecisions"), "models"));
          if (!models.some((m) => get(m, "id") === patch.pickModel)) throw CoreError.invalid(t("core-misc.decisionForm.modelGone"));
          d.pickedModel = patch.pickModel;
        }
        if (patch.pickConfirm === true && d.pickedModel !== null) {
          d.value.model = d.pickedModel;
          d.pickedModel = null;
        }
        for (const [k, v] of Object.entries(patch)) if (k === "enabled" || k === "model") d.value[k] = v;
        const saved = this.#saved(station);
        d.value.dirty = (d.value.enabled === true) !== (get(saved, "enabled") === true) || str(d.value.model) !== str(get(saved, "model"));
      }
    }
    this.#store.invalidate(topic);
    return structuredClone(d.value);
  }

  begin(topic: Topic, owner: ClientId): J {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.owner !== owner) throw CoreError.invalid(t("core-misc.decisionForm.closed"));
    if (d.pending) throw CoreError.invalid(t("core-misc.policy.saving"));
    const m = str(d.value.model) === "" ? null : d.value.model;
    if (d.value.enabled === true && m === null) throw CoreError.invalid(t("core-misc.decisionForm.pickModel"));
    d.pending = true;
    d.value.pending = true;
    this.#store.invalidate(topic);
    return { completion: { enabled: d.value.enabled ?? null, model: m } };
  }

  finish(topic: Topic, owner: ClientId, ok: boolean): void {
    const d = this.#drafts.get(topicKey(topic));
    if (d && d.owner === owner) {
      d.pending = false;
      d.value.pending = false;
      if (ok) d.value.dirty = false;
    }
    this.#store.invalidate(topic);
  }
}

// ── the archive policy, as one page edits it ──

type PolicyOption = { key: string; id: string | null; name: string; rubric: string; archive: boolean };
type PolicyDraft = { owner: ClientId; policy: string; options: PolicyOption[]; next: number; dirty: boolean; pending: boolean };

/// The station's policy as it is now (its overview's), for a draft to start from and to tell whether it changed.
function savedPolicy(store: Store, station: string): { policy: string; options: Omit<PolicyOption, "key">[] } | null {
  const p = get(get(overviewOf(store, station), "automaticDecisions"), "policy");
  if (!isObject(p)) return null;
  return {
    policy: str(get(p, "text")),
    options: arr(get(p, "options")).map((o) => ({ id: str(get(o, "id")) || null, name: str(get(o, "name")), rubric: str(get(o, "rubric")), archive: get(o, "archive") === true })),
  };
}

const sameOptions = (a: Omit<PolicyOption, "key">[], b: Omit<PolicyOption, "key">[]) =>
  a.length === b.length && a.every((o, i) => o.id === b[i]!.id && o.name === b[i]!.name && o.rubric === b[i]!.rubric && o.archive === b[i]!.archive);

export class PolicyForms {
  readonly #store: Store;
  readonly #drafts = new Map<string, PolicyDraft>();

  constructor(store: Store) {
    this.#store = store;
  }

  disconnect(owner: ClientId): void {
    for (const [k, d] of [...this.#drafts]) {
      if (d.owner !== owner) continue;
      this.#drafts.delete(k);
    }
  }

  value(topic: Topic): J {
    const d = this.#drafts.get(topicKey(topic));
    if (!d) return null;
    // Not edited: follows the station's (changed elsewhere, by a person or an agent).
    if (!d.dirty && !d.pending) this.#reset(d, topic.station as string);
    return { policy: d.policy, options: d.options.map((o) => ({ ...o })), dirty: d.dirty, pending: d.pending };
  }

  #reset(d: PolicyDraft, station: string): void {
    const saved = savedPolicy(this.#store, station);
    if (!saved) return;
    d.policy = saved.policy;
    if (!sameOptions(d.options, saved.options)) d.options = saved.options.map((o) => ({ ...o, key: `o${d.next++}` }));
  }

  change(topic: Topic, owner: ClientId, action: string, patch: J): J {
    const station = topic.station as string;
    const key = topicKey(topic);
    const existing = this.#drafts.get(key);
    if (existing && existing.owner !== owner) throw CoreError.invalid(t("core-misc.policy.notYours"));
    if (action === "drop") {
      this.#drafts.delete(key);
      this.#store.invalidate(topic);
      return null;
    }
    let d = existing;
    if (!d) {
      d = { owner, policy: "", options: [], next: 0, dirty: false, pending: false };
      this.#reset(d, station);
      this.#drafts.set(key, d);
    }
    if (action === "edit" && isObject(patch)) {
      if (d.pending) throw CoreError.invalid(t("core-misc.policy.saving"));
      if (patch.reset === true) {
        d.dirty = false;
        this.#reset(d, station);
      } else {
        this.#edit(d, patch);
        const saved = savedPolicy(this.#store, station);
        d.dirty = saved === null || saved.policy !== d.policy || !sameOptions(d.options, saved.options);
      }
    }
    this.#store.invalidate(topic);
    return this.value(topic);
  }

  #edit(d: PolicyDraft, patch: J): void {
    if (typeof patch.policy === "string") d.policy = patch.policy;
    const at = (k: unknown) => {
      const i = d.options.findIndex((o) => o.key === k);
      if (i < 0) throw CoreError.invalid(t("core-misc.policy.noOption"));
      return i;
    };
    if (typeof patch.add === "boolean") d.options.push({ key: `o${d.next++}`, id: null, name: "", rubric: "", archive: patch.add });
    if (typeof patch.remove === "string") d.options.splice(at(patch.remove), 1);
    if (typeof patch.option === "string") {
      const o = d.options[at(patch.option)]!;
      if (typeof patch.name === "string") o.name = patch.name;
      if (typeof patch.rubric === "string") o.rubric = patch.rubric;
      if (typeof patch.archive === "boolean") {
        // Moved to the other group: at its end.
        if (o.archive !== patch.archive) {
          d.options.splice(at(patch.option), 1);
          o.archive = patch.archive;
          d.options.push(o);
        }
      }
    }
  }

  begin(topic: Topic, owner: ClientId): J {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.owner !== owner) throw CoreError.invalid(t("core-misc.policy.closed"));
    if (d.pending) throw CoreError.invalid(t("core-misc.policy.saving"));
    d.pending = true;
    this.#store.invalidate(topic);
    return {
      policy: d.policy,
      options: d.options.map((o) => ({ ...(o.id !== null ? { id: o.id } : {}), name: o.name, rubric: o.rubric, archive: o.archive })),
    };
  }

  finish(topic: Topic, owner: ClientId, ok: boolean): void {
    const d = this.#drafts.get(topicKey(topic));
    if (d && d.owner === owner) {
      d.pending = false;
      if (ok) d.dirty = false;
    }
    this.#store.invalidate(topic);
  }
}

// ── a Slack token form ──

type TokenDraft = { owner: ClientId; revision: number; checking: boolean; input: J; verified: J; errors: string[] };

function tokensShown(d: TokenDraft): J {
  const has = (f: string) => typeof d.input[f] === "string" && d.input[f] !== "";
  return {
    appToken: str(d.input.appToken),
    botToken: str(d.input.botToken),
    verified: d.verified,
    errors: [...d.errors],
    ready: has("appToken") || (!has("install") && has("botToken")) || has("connect"),
  };
}

export class Tokens {
  readonly #drafts = new Map<string, TokenDraft>();
  #next = 0;

  edit(topic: Topic, owner: ClientId, patch: J): J {
    const key = topicKey(topic);
    let d = this.#drafts.get(key);
    if (!d) {
      d = { owner, revision: 0, checking: false, input: { appToken: "", botToken: "", connect: null, install: null }, verified: null, errors: [] };
      this.#drafts.set(key, d);
    }
    if (d.owner !== owner) throw CoreError.invalid(t("core-misc.token.not_yours"));
    const old = d.input;
    const next = { ...old };
    for (const field of ["appToken", "botToken", "connect", "install"]) {
      const v = get(patch, field);
      if (v === undefined) continue;
      if (v !== null && typeof v !== "string") throw CoreError.invalid(t("core-misc.token.not_text"));
      next[field] = v;
    }
    d.input = next;
    if (d.revision === 0 || !equal(next, old) || get(patch, "clear") === true) {
      d.revision = ++this.#next;
      d.checking = false;
      d.verified = null;
      d.errors = [];
    }
    return tokensShown(d);
  }

  value(topic: Topic): J {
    const d = this.#drafts.get(topicKey(topic));
    return d ? tokensShown(d) : { appToken: "", botToken: "", verified: null, errors: [], ready: false };
  }

  input(topic: Topic, owner: ClientId): [J, boolean] {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.owner !== owner) throw CoreError.invalid(t("core-misc.token.closed"));
    return [structuredClone(d.input), d.verified !== null];
  }

  begin(topic: Topic, owner: ClientId): [number, J, boolean] {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.owner !== owner) throw CoreError.invalid(t("core-misc.token.closed"));
    if (d.checking) throw CoreError.invalid(t("core-misc.token.checking"));
    const verified = d.verified !== null;
    d.checking = !verified;
    return [d.revision, structuredClone(d.input), verified];
  }

  finish(topic: Topic, revision: number, answer: { ok: J } | { err: CoreError }): boolean {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.revision !== revision) return false;
    d.checking = false;
    if ("ok" in answer) {
      d.errors = arr(get(answer.ok, "errors")).filter((e): e is string => typeof e === "string");
      d.verified = d.errors.length === 0 ? (get(answer.ok, "identity") ?? null) : null;
    } else {
      d.errors = [answer.err.message];
      d.verified = null;
    }
    return "ok" in answer && d.errors.length === 0 && d.verified !== null;
  }

  drop(topic: Topic, owner: ClientId): void {
    const key = topicKey(topic);
    if (this.#drafts.get(key)?.owner === owner) this.#drafts.delete(key);
  }

  disconnect(owner: ClientId): string[] {
    const removed: string[] = [];
    for (const [k, d] of [...this.#drafts]) {
      if (d.owner !== owner) continue;
      this.#drafts.delete(k);
      removed.push(k);
    }
    return removed;
  }
}

// ── the Slack connection wizard ──

export const pickOf = (station: string, form: string): Topic => ({ topic: "pick", station, of: `connect-new:${form}` });
export const tokensOf = (station: string, form: string): Topic => ({ topic: "slackTokens", station, form });

/// The Feishu path's own: an app of one's own (its App ID and Secret, Lark or not, as last verified) or one being made
/// by scanning (`registration`, as it was started: the overview says how it goes), and the connect it became.
const feishuBlank = (): J => ({
  way: "scan", appId: "", appSecret: "", lark: false, identity: null, errors: [], checked: null,
  registration: null, registered: null, tried: null, creating: false, error: null, connect: null,
});

/// What a verification was of: it holds while they stay the same.
const feishuKey = (f: J) => JSON.stringify([str(f.appId).trim(), str(f.appSecret).trim(), f.lark === true]);

const FEISHU_STEPS = ["feishuBind", "feishuWay", "feishuScan", "feishuApp"];

/// The WeChat (ClawBot / iLink) path's own: model + mode, then QR scan (and optional verification code).
const WEIXIN_STEPS = ["weixinBind", "weixinScan"];
const weixinBlank = (rebind: string | null = null): J => ({
  rebind, code: "", registration: null, registered: null, tried: null, creating: false, error: null, connect: null,
});

/// The Telegram path's own: model + mode, the bot's token (checked with Telegram before the connect is made), then the
/// pairing code that binds the maker's Telegram account.
const TELEGRAM_STEPS = ["telegramBind", "telegramToken", "telegramPair"];
const telegramBlank = (): J => ({
  token: "", checked: null, identity: null, webhook: null, takeOver: false, errors: [], creating: false, error: null, connect: null, pairing: null, pairingSeen: false,
});
/// What BotFather hands out: the bot's id, a colon and a secret.
const TELEGRAM_TOKEN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,64}$/;

/// The Comma path's own: its agents' model, then the line Comma's still.fail plugin shows (`comma <server> <token>`).
const COMMA_STEPS = ["commaBind", "commaLine"];

/// The group path's own: its agents' model and how its conversations become sessions, then the server it joins (its
/// endpoint id, its relays, the code it joins by, the name it joins as).
const GROUP_STEPS = ["groupBind", "groupForm"];
const groupBlank = (): J => ({ server: "", relays: "", code: "", botName: "", error: null });
/// The relays as typed: one a line (or apart by commas, spaces).
const relaysOf = (typed: string): string[] => typed.split(/[\s,]+/).map((r) => r.trim()).filter((r) => r !== "");
/// What is wrong with the server as typed, said as the field it is of; none once it can be added.
function groupFaults(g: J): { server: string | null; relays: string | null; code: string | null } {
  const server = str(g.server).trim().toLowerCase();
  const relays = relaysOf(str(g.relays));
  const code = str(g.code).toUpperCase().replace(/[\s-]/g, "");
  return {
    server: server !== "" && !/^[0-9a-f]{64}$/.test(server) ? t("core-misc.connect.group.badServer") : null,
    relays: relays.some((r) => !/^https?:\/\/[^\s/]+/.test(r)) ? t("core-misc.connect.group.badRelay") : null,
    code: code !== "" && !/^[2-9A-HJ-NP-Z]{16}$/.test(code) ? t("core-misc.connect.group.badCode") : null,
  };
}

/// Whether `line` reads as the line Comma shows: `comma`, Comma's address, the token.
// (Comma shows its connector's address, `wss://…` in production: the station takes either and connects the same way.)
const commaLineReady = (line: string) => /^comma\s+(https?|wss?):\/\/\S+\s+[A-Za-z0-9_-]{8,512}$/.test(line.trim());

/// Each platform's first step of its own (the step after the platform's): where a wizard opened with its platform
/// chosen already (`input.platform`, the app's choice of it before a station) begins.
const PLATFORM_FIRST: Record<string, string> = { slack: "team", feishu: "feishuBind", weixin: "weixinBind", telegram: "telegramBind", comma: "commaBind", group: "groupBind" };

function initial(input: J): J {
  const name = brand.name();
  const resume = typeof get(input, "resume") === "string";
  const rebindWeixin = typeof get(input, "rebindWeixin") === "string" && (get(input, "rebindWeixin") as string).trim() !== "" ? (get(input, "rebindWeixin") as string).trim() : null;
  // (its platform chosen before it opened: begun on that platform's own first step, the platform's never in its steps;
  // never with a Slack app made already or a WeChat bot bound again, which say their own)
  const asked = get(input, "platform");
  const preset = !resume && rebindWeixin === null && typeof asked === "string" && Object.hasOwn(PLATFORM_FIRST, asked) ? asked : null;
  return {
    // Where the station has additional platforms, the platform first (value: a station with only Slack starts at Slack).
    step: rebindWeixin !== null ? "weixinScan" : resume ? "install" : preset !== null ? PLATFORM_FIRST[preset] : "platform",
    platform: rebindWeixin !== null ? "weixin" : resume ? "slack" : preset,
    feishu: feishuBlank(),
    weixin: weixinBlank(rebindWeixin),
    telegram: telegramBlank(),
    comma: { line: "", error: null },
    group: groupBlank(),
    resume: get(input, "resume") ?? null,
    mobile: get(input, "mobile") === true,
    team: null,
    adding: false,
    settings: {
      name,
      displayName: name,
      description: `Coding agent in your threads (${name})`,
      longDescription: "",
      backgroundColor: "#F3E3D3",
      groups: { base: true, public: true, dm: true, customize: true, files: true, reactions: true, channels: true, people: true, extras: true, canvases: true, lists: true, topics: true, usergroups: true, search: true, connect: true, more: true },
    },
    icon: null,
    iconError: null,
    madeId: get(input, "resume") ?? null,
    config: "",
    mode: "multi-session",
    requireMention: true,
    threads: false,
    // (said only where it is chosen: a wizard opened as before says what it said before)
    ...(preset !== null ? { presetPlatform: true } : {}),
  };
}

type FlowDraft = { owner: ClientId; generation: number; pending: boolean; value: J; watches: Watch[] };

/// A Feishu bot has been made: older stations still need the client to ask for the connect to be added.
export type FlowHooks = { ready(topic: Topic): void };

/// A registration's state as the station follows it (the overview), else as it was started.
function registrationOf(overview: J, f: J): J {
  if (typeof get(f, "registration") !== "string") return null;
  return arr(get(overview, "feishuRegistrations")).find((r) => get(r, "id") === f.registration) ?? f.registered ?? null;
}

/// A WeChat registration's state as the station follows it (the overview), else as it was started.
function weixinRegistrationOf(overview: J, w: J): J {
  if (typeof get(w, "registration") !== "string") return null;
  return arr(get(overview, "weixinRegistrations")).find((r) => get(r, "id") === w.registration) ?? w.registered ?? null;
}

/// A Telegram connect's pairing code as the station says it (the overview), else as it was last given: only until an
/// overview has shown that code once (`pairingSeen`, set as the flow hears of an overview, `ready`), for a code the
/// station let go of (used, cancelled, replaced) is not one to show again.
function telegramPairingOf(overview: J, tg: J): J {
  return telegramPairingIn(overview, tg) ?? (typeof get(tg, "connect") === "string" && tg.pairingSeen !== true ? tg.pairing ?? null : null);
}
/// The code the overview has for the connect.
function telegramPairingIn(overview: J, tg: J): J {
  if (typeof get(tg, "connect") !== "string") return null;
  return arr(get(overview, "telegramPairings")).find((p) => get(p, "connect") === tg.connect) ?? null;
}

/// What the wizard reads besides its own: the model control of the connect being added (choose.ts).
export type PickOf = (topic: Topic) => Value | undefined;

export class ConnectFlows {
  readonly #store: Store;
  readonly #pick: PickOf;
  readonly #clearPick: (station: string, form: string) => void;
  readonly #drafts = new Map<string, FlowDraft>();
  #next = 0;

  readonly #hooks: FlowHooks;

  constructor(store: Store, pick: PickOf, clearPick: (station: string, form: string) => void, hooks: FlowHooks = { ready: () => {} }) {
    this.#store = store;
    this.#pick = pick;
    this.#clearPick = clearPick;
    this.#hooks = hooks;
  }

  open(topic: Topic, owner: ClientId, input: J): void {
    const key = topicKey(topic);
    const d = this.#drafts.get(key);
    if (d) {
      if (d.owner !== owner) throw CoreError.invalid(t("core-misc.connect.not_yours"));
      return;
    }
    const station = topic.station as string;
    const form = topic.form as string;
    // (kept up while it is open, the station's tokens with them; what it shows of them is read as it is made, store.ts)
    const watches = [{ topic: "overview", station } as Topic, pickOf(station, form), tokensOf(station, form)].map((s) =>
      this.#store.watch(s, () => {
        if (s.topic === "overview" || s.topic === "pick") this.#hooks.ready(topic);
      }),
    );
    this.#drafts.set(key, { owner, generation: ++this.#next, pending: false, value: initial(input), watches });
    this.#store.invalidate(topic);
  }

  drop(topic: Topic, owner: ClientId): void {
    const key = topicKey(topic);
    const d = this.#drafts.get(key);
    if (d && d.owner === owner) {
      this.#drafts.delete(key);
      for (const w of d.watches) w.drop();
      this.#clearPick(topic.station as string, topic.form as string);
    }
    this.#store.invalidate(topic);
  }

  disconnect(owner: ClientId): Topic[] {
    const gone: Topic[] = [];
    for (const [k, d] of [...this.#drafts]) {
      if (d.owner !== owner) continue;
      const topic = JSON.parse(k) as Topic;
      gone.push(topic);
      this.drop(topic, owner);
    }
    return gone;
  }

  #own(topic: Topic, owner: ClientId): FlowDraft {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.owner !== owner) throw CoreError.invalid(t("core-misc.connect.closed"));
    return d;
  }

  edit(topic: Topic, owner: ClientId, patch: J): void {
    const d = this.#own(topic, owner);
    if (d.pending) throw CoreError.invalid(t("core-misc.connect.busy"));
    if (get(patch, "settings") !== undefined) {
      const checked = conform("ConnectAppSettings", patch.settings);
      if ("error" in checked) throw CoreError.invalid(t("core-misc.connect.bad_settings", { error: checked.error }));
    }
    for (const field of ["team", "icon", "iconError"]) {
      const v = get(patch, field);
      if (v !== undefined && v !== null && typeof v !== "string") throw CoreError.invalid(t("core-misc.params.not_text"));
    }
    if (get(patch, "config") !== undefined && typeof patch.config !== "string") throw CoreError.invalid(t("core-misc.connect.config_not_text"));
    for (const field of ["adding", "requireMention", "threads"]) if (get(patch, field) !== undefined && typeof patch[field] !== "boolean") throw CoreError.invalid(t("core-misc.params.not_bool"));
    if (get(patch, "mode") !== undefined && patch.mode !== "single-session" && patch.mode !== "multi-session") throw CoreError.invalid(t("core-misc.connect.no_such_mode"));
    const platform = get(patch, "platform");
    if (platform !== undefined && platform !== "slack" && platform !== "feishu" && platform !== "weixin" && platform !== "telegram" && platform !== "comma" && platform !== "group") throw CoreError.invalid(t("core-misc.connect.not_ready"));
    const comma = get(patch, "comma");
    if (comma !== undefined) {
      if (!isObject(comma) || (get(comma, "line") !== undefined && typeof comma.line !== "string")) throw CoreError.invalid(t("core-misc.params.not_text"));
      if (typeof comma.line === "string") Object.assign(d.value.comma, { line: comma.line, error: null });
    }
    const group = get(patch, "group");
    if (group !== undefined) {
      if (!isObject(group)) throw CoreError.invalid(t("core-misc.params.not_text"));
      for (const field of ["server", "relays", "code", "botName"]) if (get(group, field) !== undefined && typeof group[field] !== "string") throw CoreError.invalid(t("core-misc.params.not_text"));
      d.value.group ??= groupBlank();
      for (const field of ["server", "relays", "code", "botName"]) if (get(group, field) !== undefined) Object.assign(d.value.group, { [field]: group[field], error: null });
    }
    const feishu = get(patch, "feishu");
    if (feishu !== undefined) {
      if (!isObject(feishu)) throw CoreError.invalid(t("core-misc.params.not_text"));
      for (const field of ["appId", "appSecret"]) if (get(feishu, field) !== undefined && typeof feishu[field] !== "string") throw CoreError.invalid(t("core-misc.params.not_text"));
      if (get(feishu, "lark") !== undefined && typeof feishu.lark !== "boolean") throw CoreError.invalid(t("core-misc.params.not_bool"));
      if (get(feishu, "way") !== undefined && feishu.way !== "scan" && feishu.way !== "app") throw CoreError.invalid(t("core-misc.connect.not_ready"));
      for (const field of ["way", "appId", "appSecret", "lark"]) if (get(feishu, field) !== undefined) d.value.feishu[field] = feishu[field];
    }
    const weixin = get(patch, "weixin");
    if (weixin !== undefined) {
      if (!isObject(weixin)) throw CoreError.invalid(t("core-misc.params.not_text"));
      if (get(weixin, "code") !== undefined && typeof weixin.code !== "string") throw CoreError.invalid(t("core-misc.params.not_text"));
      d.value.weixin ??= weixinBlank();
      if (typeof weixin.code === "string") Object.assign(d.value.weixin, { code: weixin.code, error: null });
    }
    const telegram = get(patch, "telegram");
    if (telegram !== undefined) {
      if (!isObject(telegram)) throw CoreError.invalid(t("core-misc.params.not_text"));
      if (get(telegram, "token") !== undefined && typeof telegram.token !== "string") throw CoreError.invalid(t("core-misc.params.not_text"));
      if (get(telegram, "takeOver") !== undefined && typeof telegram.takeOver !== "boolean") throw CoreError.invalid(t("core-misc.params.not_bool"));
      const w = (d.value.telegram ??= telegramBlank());
      // (another token is another bot: what was found of the last one goes)
      if (typeof telegram.token === "string" && telegram.token !== w.token) Object.assign(w, { token: telegram.token, identity: null, errors: [], webhook: null, takeOver: false, checked: null, error: null });
      if (typeof telegram.takeOver === "boolean") w.takeOver = telegram.takeOver;
    }
    // (a platform picked on the platform's step shown for one chosen before it opened that the station does not offer,
    // as value says: the platform's step it is, so the platform picked never lands on the one asked for's first step)
    if (platform !== undefined && d.value.presetPlatform === true) {
      const offered = present.connectPlatforms(this.#store.get({ topic: "overview", station: topic.station as string }) as J);
      if (!offered.includes(d.value.platform) && d.value.step === PLATFORM_FIRST[str(d.value.platform)]) {
        d.value.presetPlatform = false;
        d.value.step = "platform";
      }
    }
    for (const field of ["team", "adding", "settings", "icon", "iconError", "config", "mode", "requireMention", "threads", "platform"]) if (get(patch, field) !== undefined) d.value[field] = patch[field];
    if (typeof get(patch, "config") === "string") d.value.config = patch.config.trim();
    this.#store.invalidate(topic);
  }

  go(topic: Topic, owner: ClientId, to: string): J {
    const view = this.value(topic);
    const target = to === "back" ? str(view.back, "close") : to;
    if (target === "close") return { close: true };
    const step = str(view.step, "team");
    const allowed =
      to === "back" ||
      (step === "platform" && (target === "team" || (target === "feishuBind" && view.platforms.includes("feishu")) || (target === "weixinBind" && view.platforms.includes("weixin")) || (target === "telegramBind" && view.platforms.includes("telegram")) || (target === "commaBind" && view.platforms.includes("comma")) || (target === "groupBind" && view.platforms.includes("group")))) ||
      (step === "groupBind" && target === "groupForm" && view.canCreate === true) ||
      (step === "commaBind" && target === "commaLine" && view.canCreate === true) ||
      (step === "feishuBind" && target === "feishuWay" && view.canCreate === true) ||
      (step === "feishuWay" && target === "feishuApp") ||
      ((step === "feishuScan" || step === "feishuApp") && target === "feishuWay") ||
      (step === "weixinScan" && target === "weixinBind" && get(view.weixin, "rebind") === null) ||
      (step === "telegramBind" && target === "telegramToken" && view.canCreate === true) ||
      (step === "telegramToken" && target === "telegramBind") ||
      (step === "team" && (target === "token" || target === "manual")) ||
      (step === "team" && target === "app" && view.chosen !== null) ||
      ((step === "app" || step === "manual") && target === "team") ||
      (step === "bind" && (target === "install" || target === "manual"));
    if (!allowed) throw CoreError.invalid(t("core-misc.connect.not_ready"));
    const d = this.#own(topic, owner);
    if (d.pending) throw CoreError.invalid(t("core-misc.connect.busy"));
    // (a platform chosen before it opened that the station does not offer: the platform's step after all, as value says)
    if (d.value.presetPlatform === true && view.presetPlatform !== true) {
      d.value.presetPlatform = false;
      d.value.platform = null;
    }
    if (step === "platform") d.value.platform = target === "team" ? "slack" : target === "weixinBind" ? "weixin" : target === "telegramBind" ? "telegram" : target === "commaBind" ? "comma" : target === "groupBind" ? "group" : "feishu";
    d.value.step = target;
    this.#store.invalidate(topic);
    return {};
  }

  value(topic: Topic): J {
    const d = this.#drafts.get(topicKey(topic));
    if (!d) throw CoreError.invalid(t("core-misc.connect.closed"));
    const v = structuredClone(d.value);
    const station = topic.station as string;
    const form = topic.form as string;
    const overview = this.#store.get({ topic: "overview", station }) as J;
    const teams = arr(get(overview, "slackTeams"));
    const chosen = teams.find((x) => equal(get(x, "teamId"), v.team)) ?? (teams.length === 1 ? teams[0] : undefined) ?? null;
    const made = arr(get(overview, "slackApps")).find((a) => equal(get(a, "appId"), v.madeId)) ?? null;
    const p = this.#pick(pickOf(station, form));
    if (p !== undefined && "err" in p) throw p.err;
    const picked = p !== undefined ? p.ok : null;
    // (a station from before the Feishu connect says no `feishuRegistrations`: Slack's at once)
    v.platforms = present.connectPlatforms(overview);
    const multiPlatform = v.platforms.length > 1;
    let step = str(v.step, "team");
    // Its platform chosen before it opened, one the station does not offer (an overview read since, or one that says
    // less): the platform's step after all, as one opened without it, so it never holds on a step it cannot go on from.
    if (v.presetPlatform === true && !v.platforms.includes(v.platform) && step === PLATFORM_FIRST[str(v.platform)]) {
      v.presetPlatform = false;
      v.platform = null;
      step = "platform";
    }
    const preset = v.presetPlatform === true;
    if (step === "platform" && !multiPlatform) step = "team";
    v.step = step;
    const feishu = v.platform === "feishu" && (FEISHU_STEPS.includes(step) || step === "done");
    const weixin = v.platform === "weixin" && (WEIXIN_STEPS.includes(step) || step === "done");
    const weixinRebind = weixin && typeof get(v.weixin, "rebind") === "string";
    const telegram = v.platform === "telegram" && (TELEGRAM_STEPS.includes(step) || step === "done");
    const comma = v.platform === "comma" && (COMMA_STEPS.includes(step) || step === "done");
    const group = v.platform === "group" && (GROUP_STEPS.includes(step) || step === "done");
    const mobile = v.mobile === true;
    const title = step === "platform" ? "core-misc.connect.title.platform"
      : step === "feishuBind" || step === "weixinBind" || step === "telegramBind" || step === "commaBind" || step === "groupBind" ? "core-misc.connect.title.bind"
      : step === "weixinScan" ? "core-misc.connect.title.weixinScan"
      : step === "telegramToken" || step === "telegramPair" ? `core-misc.connect.title.${step}`
      : step === "commaLine" ? "core-misc.connect.title.commaLine"
      : step === "groupForm" ? "core-misc.connect.title.groupForm"
      : FEISHU_STEPS.includes(step) ? `core-misc.connect.title.${step}`
      : step === "team" && !mobile && teams.length === 0
        ? "core-misc.connect.title.get_token"
        : step === "team" && !mobile && v.adding === true
          ? "core-misc.connect.title.add_token"
          : step === "team"
            ? "core-misc.connect.title.team"
            : ["token", "app", "install", "manual"].includes(step)
              ? `core-misc.connect.title.${step}`
              : "core-misc.connect.title.bind";
    const slackOrder = step === "manual" || (step === "bind" && (v.madeId === null || v.madeId === undefined)) ? ["manual", "bind"] : ["team", "app", "install", "bind"];
    // (its platform chosen before it opened: no step of the platform's, and back from the platform's first step closes
    // it, to where it was chosen)
    const head = preset ? [] : ["platform"];
    const order = comma
      ? [...head, ...COMMA_STEPS]
      : group
      ? [...head, ...GROUP_STEPS]
      : weixinRebind
      ? ["weixinScan"]
      : weixin
      ? [...head, ...WEIXIN_STEPS]
      : telegram
      ? [...head, ...TELEGRAM_STEPS]
      : feishu
      ? [...head, "feishuBind", "feishuWay", step === "feishuApp" ? "feishuApp" : "feishuScan"]
      : multiPlatform && typeof v.resume !== "string" && !preset ? ["platform", ...slackOrder] : slackOrder;
    const back =
      step === "platform" ? "close"
        : step === "feishuBind" || step === "weixinBind" || step === "telegramBind" || step === "commaBind" || step === "groupBind" ? (preset ? "close" : "platform")
        : step === "weixinScan" ? (weixinRebind ? "close" : "weixinBind")
        : step === "telegramToken" ? "telegramBind"
        : step === "telegramPair" ? "close"
        : step === "commaLine" ? "commaBind"
        : step === "groupForm" ? "groupBind"
        : step === "feishuWay" ? "feishuBind"
        : step === "feishuScan" || step === "feishuApp" ? "feishuWay"
        : step === "team"
        ? multiPlatform && typeof v.resume !== "string" && !preset ? "platform" : "close"
        : step === "token" || step === "app" || step === "manual"
          ? "team"
          : step === "install" && typeof v.resume === "string"
            ? "close"
            : step === "install"
              ? "app"
              : typeof v.madeId === "string"
                ? "install"
                : "manual";
    v.title = t(title);
    v.back = back;
    v.number = order.indexOf(step) >= 0 ? order.indexOf(step) + 1 : 1;
    v.total = order.length;
    v.gettingToken = step === "team" && !mobile && (teams.length === 0 || v.adding === true);
    v.noProfile = (v.resume === null || v.resume === undefined) && !weixinRebind && Array.isArray(get(overview, "profiles")) && overview.profiles.length === 0;
    v.configReady = typeof v.config === "string" && v.config.startsWith("xoxe-1-") && v.config.length > 20;
    v.configError = typeof v.config === "string" && v.config.startsWith("xoxe.xoxp-") ? t("core-misc.connect.access_token") : null;
    v.canMake = chosen !== null && typeof get(v.settings, "name") === "string" && v.settings.name.trim() !== "";
    v.canCreate = picked !== null && get(picked, "valueOption") !== null && get(picked, "valueOption") !== undefined;
    v.teams = teams;
    v.chosen = chosen;
    v.made = made;
    v.pick = picked;
    v.feishu = feishuView(v.feishu, overview, d.pending);
    v.weixin = weixinView(v.weixin ?? weixinBlank(), overview, d.pending);
    v.telegram = telegramView(v.telegram ?? telegramBlank(), overview, d.pending);
    v.comma = { line: str(v.comma?.line), ready: commaLineReady(str(v.comma?.line)), error: v.comma?.error ?? null };
    v.group = groupView(v.group ?? groupBlank());
    v.modeWords = present.modeWords(feishu ? "feishu" : weixin ? "weixin" : telegram ? "telegram" : group ? "group" : null);
    v.sections = present.slackSections();
    return v;
  }

  /// Captures one operation: its answer can advance only this instance of the form.
  begin(topic: Topic, owner: ClientId, action: string, tokenInput: J, verified: boolean): [number, string, J] {
    const v = this.value(topic);
    const station = topic.station as string;
    const step = str(v.step);
    let name: string;
    let p: J;
    if (action === "config" && (step === "token" || v.gettingToken === true) && v.configReady === true) [name, p] = ["slack.addConfigToken", { refreshToken: v.config }];
    else if (action === "make" && step === "app" && v.canMake === true) [name, p] = ["slack.makeApp", { team: get(v.chosen, "teamId") ?? null, settings: v.settings, icon: v.icon ?? null }];
    else if (action === "verify" && (step === "install" || step === "manual")) [name, p] = ["slack.verify", { ...tokenInput, install: get(v.made, "state") ?? null }];
    else if (action === "register" && v.canCreate === true && (step === "feishuWay" || (step === "feishuScan" && v.feishu.failed === true))) [name, p] = ["feishu.register", { bind: bindOf(v.pick), mode: v.mode, requireMention: v.requireMention, threads: v.threads }];
    else if (action === "register" && ((step === "weixinBind" && v.canCreate === true) || (step === "weixinScan" && (v.weixin.failed === true || (v.weixin.rebind !== null && (v.weixin.registration === null || v.weixin.registration === undefined)))))) {
      if (v.weixin.rebind !== null) [name, p] = ["weixin.register", { rebindConnectId: v.weixin.rebind }];
      else [name, p] = ["weixin.register", { bind: bindOf(v.pick), mode: v.mode, requireMention: v.requireMention }];
    }
    else if (action === "verify" && step === "weixinScan" && v.weixin.canVerify === true && typeof get(v.weixin.registration, "id") === "string") [name, p] = ["weixin.verify", { id: get(v.weixin.registration, "id"), code: v.weixin.code.trim() }];
    else if (action === "verify" && step === "telegramToken" && v.telegram.canVerify === true) [name, p] = ["telegram.verify", { botToken: v.telegram.token.trim() }];
    else if (action === "create" && step === "telegramToken" && v.canCreate === true && v.telegram.verified === true && (v.telegram.webhook === null || v.telegram.webhook === undefined || v.telegram.takeOver === true)) {
      [name, p] = ["telegram.createConnect", { telegram: { botToken: v.telegram.token.trim(), takeOverWebhook: v.telegram.takeOver === true }, bind: bindOf(v.pick), mode: v.mode, requireMention: v.requireMention }];
    }
    else if (action === "pair" && step === "telegramPair" && typeof v.telegram.connect === "string") [name, p] = ["telegram.pair", { id: v.telegram.connect }];
    else if (action === "verify" && step === "feishuApp" && v.feishu.canVerify === true) [name, p] = ["feishu.verify", feishuApp(v.feishu)];
    else if (action === "create" && v.canCreate === true && ((step === "feishuApp" && v.feishu.verified === true) || (step === "feishuScan" && get(v.feishu.registration, "state") === "done"))) {
      const app = step === "feishuApp" ? feishuApp(v.feishu) : { registration: get(v.feishu.registration, "id") };
      [name, p] = ["feishu.createConnect", { feishu: v.threads === true ? { ...app, threads: true } : app, bind: bindOf(v.pick), mode: v.mode, requireMention: v.requireMention }];
    }
    else if (action === "create" && step === "weixinScan" && get(v.weixin.registration, "state") === "done" && (v.weixin.rebind !== null || v.canCreate === true)) {
      const weixin: J = { registration: get(v.weixin.registration, "id") };
      if (v.weixin.rebind !== null) weixin.rebindConnectId = v.weixin.rebind;
      [name, p] = ["weixin.createConnect", v.weixin.rebind !== null ? { weixin } : { weixin, bind: bindOf(v.pick), mode: v.mode, requireMention: v.requireMention }];
    }
    else if (action === "create" && step === "commaLine" && v.canCreate === true && v.comma.ready === true) [name, p] = ["comma.createConnect", { line: v.comma.line.trim(), bind: bindOf(v.pick) }];
    else if (action === "create" && step === "groupForm" && v.canCreate === true && v.group.ready === true) {
      const g = v.group;
      const group: J = { server: g.server.trim().toLowerCase(), relays: relaysOf(g.relays), code: g.code.trim() };
      if (g.botName.trim() !== "") group.botName = g.botName.trim();
      [name, p] = ["group.createConnect", { group, bind: bindOf(v.pick), mode: v.mode, requireMention: v.requireMention }];
    }
    else if (action === "create" && step === "bind" && v.canCreate === true && verified) {
      let slack: J = { ...tokenInput };
      if (typeof get(v.made, "state") === "string") slack = { appToken: tokenInput.appToken ?? null, install: v.made.state };
      else if (typeof get(v.made, "appId") === "string") slack.appId = v.made.appId;
      [name, p] = ["connect.create", { input: { kind: "slack", mode: v.mode, requireMention: v.requireMention, bind: bindOf(v.pick), slack } }];
    } else throw CoreError.invalid(t("core-misc.connect.not_ready"));
    p.station = station;
    const d = this.#own(topic, owner);
    if (d.pending) throw CoreError.invalid(t("core-misc.connect.working"));
    d.pending = true;
    if (name === "feishu.createConnect") Object.assign(d.value.feishu, { creating: true, error: null });
    if (name === "feishu.register") d.value.feishu.error = null;
    if (name === "weixin.createConnect") Object.assign((d.value.weixin ??= weixinBlank()), { creating: true, error: null });
    if (name === "telegram.createConnect") Object.assign((d.value.telegram ??= telegramBlank()), { creating: true, error: null });
    if (name === "telegram.verify" || name === "telegram.pair") (d.value.telegram ??= telegramBlank()).error = null;
    if (name === "weixin.register" || name === "weixin.verify") (d.value.weixin ??= weixinBlank()).error = null;
    this.#store.invalidate(topic);
    return [d.generation, name, p];
  }

  /// Whose form it is (one known).
  ownerOf(topic: Topic): ClientId {
    const d = this.#drafts.get(topicKey(topic));
    if (!d) throw CoreError.invalid(t("core-misc.connect.closed"));
    return d.owner;
  }

  /// A newer station may already have saved the bot even if the picker is no longer available. Older stations need a
  /// create request once its app and the picker are ready.
  ready(topic: Topic): boolean {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.pending) return false;
    if (d.value.platform === "telegram" && d.value.step === "telegramPair" && d.value.telegram?.pairingSeen !== true) {
      // (the overview has the code now: what it says from here on is the code, one it lets go of none)
      try {
        if (telegramPairingIn(overviewOf(this.#store, topic.station as string), d.value.telegram) !== null) d.value.telegram.pairingSeen = true;
      } catch {
        // (no overview yet)
      }
      return false;
    }
    if (d.value.platform === "weixin" && d.value.step === "weixinScan") {
      let v: J;
      try {
        const overview = overviewOf(this.#store, topic.station as string);
        const w = (d.value.weixin ??= weixinBlank());
        const r = weixinRegistrationOf(overview, w);
        if (get(r, "state") === "done") {
          const connectId = str(get(r, "connectId"));
          if (connectId !== "") {
            w.connect = connectId;
            d.value.step = "done";
            this.#store.invalidate(topic);
            return false;
          }
        }
        v = this.value(topic);
      } catch {
        return false;
      }
      const r = v.weixin.registration;
      const canFinish = v.weixin.rebind !== null || v.canCreate === true;
      if (get(r, "state") !== "done" || !canFinish || d.value.weixin.tried === get(r, "id")) return false;
      d.value.weixin.tried = get(r, "id");
      return true;
    }
    if (d.value.platform !== "feishu" || d.value.step !== "feishuScan") return false;
    let v: J;
    try {
      const overview = overviewOf(this.#store, topic.station as string);
      const r = registrationOf(overview, d.value.feishu);
      const appId = get(r, "appId");
      const saved = typeof appId === "string" && appId !== "" && get(r, "state") === "done"
        ? arr(get(overview, "connects")).find((c) => get(c, "kind") === "feishu" && get(get(c, "feishu"), "appId") === appId)
        : undefined;
      if (typeof get(saved, "id") === "string") {
        d.value.feishu.connect = saved.id;
        d.value.step = "done";
        this.#store.invalidate(topic);
        return false;
      }
      v = this.value(topic);
    } catch {
      return false;
    }
    const r = v.feishu.registration;
    if (get(r, "state") !== "done" || v.canCreate !== true || d.value.feishu.tried === get(r, "id")) return false;
    d.value.feishu.tried = get(r, "id");
    return true;
  }

  /// Whether the overview held now already has the code the station just gave (it came while the call was out, when `ready`
  /// heard of none): then the code is the station's from the start, and one it lets go of is not shown again.
  #heldBy(topic: Topic, connect: J, given: J): boolean {
    try {
      const held = telegramPairingIn(overviewOf(this.#store, topic.station as string), { connect });
      return typeof get(given, "code") === "string" && get(held, "code") === given.code;
    } catch {
      return false;
    }
  }

  finish(topic: Topic, generation: number, action: string, result: { ok: J } | { err: CoreError }): boolean {
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.generation !== generation) return false;
    d.pending = false;
    if (action === "create") {
      d.value.feishu.creating = false;
      if (d.value.weixin) d.value.weixin.creating = false;
      if (d.value.telegram) d.value.telegram.creating = false;
    }
    if ("err" in result && d.value.platform === "feishu" && (action === "create" || action === "register")) d.value.feishu.error = result.err.message;
    if ("err" in result && d.value.platform === "weixin" && (action === "create" || action === "register" || action === "verify")) (d.value.weixin ??= weixinBlank()).error = result.err.message;
    if ("err" in result && d.value.platform === "telegram" && (action === "create" || action === "verify" || action === "pair")) (d.value.telegram ??= telegramBlank()).error = result.err.message;
    if ("err" in result && d.value.platform === "comma" && action === "create") d.value.comma.error = result.err.message;
    if ("err" in result && d.value.platform === "group" && action === "create") (d.value.group ??= groupBlank()).error = result.err.message;
    if ("ok" in result) {
      const r = result.ok;
      if (action === "config") Object.assign(d.value, { team: get(r, "teamId") ?? null, config: "", adding: false, step: "app" });
      else if (action === "make") Object.assign(d.value, { madeId: get(r, "appId") ?? null, iconError: get(r, "iconError") ?? null, step: "install" });
      else if (action === "register" && d.value.platform === "weixin") {
        const w = (d.value.weixin ??= weixinBlank());
        const registered = { id: get(r, "id"), url: get(r, "url"), expiresAt: get(r, "expiresAt"), state: "waiting", error: null, botId: null, connectId: null, rebindConnectId: w.rebind };
        Object.assign(w, { registration: get(r, "id") ?? null, registered, code: "", tried: null, error: null, connect: null });
        d.value.step = "weixinScan";
      }
      else if (action === "register") {
        const registered = { id: get(r, "id"), url: get(r, "url"), expiresAt: get(r, "expiresAt"), state: "waiting" };
        Object.assign(d.value.feishu, { registration: get(r, "id") ?? null, registered, tried: null, error: null, connect: null });
        d.value.step = "feishuScan";
      }
      else if (action === "verify" && d.value.platform === "telegram" && d.value.step === "telegramToken") {
        const w = (d.value.telegram ??= telegramBlank());
        Object.assign(w, { identity: get(r, "identity") ?? null, webhook: str(get(r, "webhook")) !== "" ? get(r, "webhook") : null, errors: arr(get(r, "errors")).filter((e) => typeof e === "string"), checked: w.token.trim(), error: null });
      }
      else if (action === "create" && d.value.platform === "telegram" && d.value.step === "telegramToken") {
        // (the token is let go as soon as it is kept: the station has it)
        const w = (d.value.telegram ??= telegramBlank());
        const given = pairingOf(get(r, "pairing"));
        Object.assign(w, { connect: get(r, "id") ?? null, pairing: given, pairingSeen: this.#heldBy(topic, get(r, "id"), given), token: "", takeOver: false, error: null });
        d.value.step = "telegramPair";
      }
      else if (action === "pair" && d.value.platform === "telegram" && d.value.step === "telegramPair") {
        const w = (d.value.telegram ??= telegramBlank());
        const given = pairingOf(r);
        Object.assign(w, { pairing: given, pairingSeen: this.#heldBy(topic, w.connect, given) });
      }
      else if (action === "verify" && d.value.platform === "weixin" && d.value.step === "weixinScan") {
        const w = (d.value.weixin ??= weixinBlank());
        w.code = "";
        w.error = null;
      }
      else if (action === "create" && d.value.platform === "feishu" && FEISHU_STEPS.includes(d.value.step)) {
        d.value.feishu.connect = get(r, "id") ?? null;
        d.value.step = "done";
      }
      else if (action === "create" && d.value.platform === "weixin" && WEIXIN_STEPS.includes(d.value.step)) {
        (d.value.weixin ??= weixinBlank()).connect = get(r, "id") ?? null;
        d.value.step = "done";
      }
      else if (action === "create") d.value.step = "done";
      else if (action === "verify" && d.value.step === "feishuApp") Object.assign(d.value.feishu, { identity: get(r, "identity") ?? null, errors: arr(get(r, "errors")).filter((e) => typeof e === "string"), checked: feishuKey(d.value.feishu) });
      else if (action === "verify" && get(r, "identity") !== undefined && r.identity !== null && Array.isArray(get(r, "errors")) && r.errors.length === 0) d.value.step = "bind";
    }
    this.#store.invalidate(topic);
    if ((d.value.platform === "feishu" && d.value.step === "feishuScan") || (d.value.platform === "weixin" && d.value.step === "weixinScan")) this.#hooks.ready(topic);
    return true;
  }
}

/// What a connect being added runs on, from its model control.
function bindOf(pick: J): J {
  const bind = structuredClone(get(pick, "value") ?? {});
  for (const f of ["model", "effort"]) if (bind[f] === null || bind[f] === undefined) bind[f] = "";
  if (!Array.isArray(bind.profiles) || bind.profiles.length <= 1) delete bind.profiles;
  return bind;
}

/// The last link drawn as a QR code (the view is made again on every change; the link seldom is).
let drawn: [string, ReturnType<typeof qr>] | null = null;
function qrOf(url: string): ReturnType<typeof qr> {
  if (drawn === null || drawn[0] !== url) drawn = [url, qr(url)];
  return drawn[1];
}

/// The group path as drawn: what is typed, what is wrong with it field by field, whether it can be added, why adding it
/// failed.
function groupView(g: J): J {
  const faults = groupFaults(g);
  const filled = str(g.server).trim() !== "" && relaysOf(str(g.relays)).length > 0 && str(g.code).trim() !== "";
  return {
    server: str(g.server),
    relays: str(g.relays),
    code: str(g.code),
    botName: str(g.botName),
    serverError: faults.server,
    relaysError: faults.relays,
    codeError: faults.code,
    ready: filled && faults.server === null && faults.relays === null && faults.code === null,
    error: g.error ?? null,
  };
}

/// An app of one's own as the station takes it.
const feishuApp = (f: J): J => ({ appId: str(f.appId).trim(), appSecret: str(f.appSecret).trim(), domain: f.lark === true ? "lark" : "feishu" });

/// The Feishu path as drawn: what is typed and whether it was verified as it is, the bot being made by scanning (its
/// QR code while it waits, where it stands in words), the connect being added and why that failed.
function feishuView(f: J, overview: J, pending: boolean): J {
  const reg = registrationOf(overview, f);
  const state = str(get(reg, "state"));
  const url = str(get(reg, "url"));
  const verified = f.checked === feishuKey(f);
  const errors: string[] = verified ? f.errors : [];
  const stateText =
    reg === null ? null
      : state === "waiting" ? t("core-misc.connect.feishu.waiting")
      : state === "done" ? (f.error === null ? t("core-misc.connect.feishu.made") : t("core-misc.connect.feishu.made_failed"))
      : state === "denied" ? t("core-misc.connect.feishu.denied")
      : state === "expired" ? t("core-misc.connect.feishu.expired")
      : str(get(reg, "error")) !== "" ? t("core-misc.connect.feishu.failed_because", { error: str(get(reg, "error")) })
      : t("core-misc.connect.feishu.failed");
  const out: J = {
    way: f.way === "app" ? "app" : "scan",
    appId: str(f.appId),
    appSecret: str(f.appSecret),
    lark: f.lark === true,
    canVerify: !pending && str(f.appId).trim() !== "" && str(f.appSecret).trim() !== "",
    verified: verified && f.identity !== null && errors.length === 0,
    errors,
    failed: state === "denied" || state === "expired" || state === "failed",
    creating: f.creating === true,
    error: f.error ?? null,
    connect: f.connect ?? null,
  };
  if (verified && f.identity !== null) out.identity = f.identity;
  if (reg !== null) out.registration = reg;
  if (stateText !== null) out.stateText = stateText;
  if (state === "waiting" && url !== "") {
    const code = qrOf(url);
    if (code !== null) out.qr = code;
  }
  return out;
}

/// The WeChat path as drawn: the registration under way (its QR code while waiting or scanned, PIN verification state,
/// where it stands in words), the connect being added and why that failed.
function weixinView(w: J, overview: J, pending: boolean): J {
  const reg = weixinRegistrationOf(overview, w);
  const state = str(get(reg, "state"));
  const url = str(get(reg, "url"));
  const needsVerify = state === "verify";
  const code = str(w.code);
  const regErr = str(get(reg, "error"));
  const effErr = w.error ?? (state === "done" && regErr !== "" ? regErr : null);
  const stateText =
    reg === null ? null
      : state === "waiting" ? t("core-misc.connect.weixin.waiting")
      : state === "scanned" ? t("core-misc.connect.weixin.scanned")
      : state === "verify" ? t("core-misc.connect.weixin.verify")
      : state === "done" ? (effErr === null ? t("core-misc.connect.weixin.made") : t("core-misc.connect.weixin.made_failed"))
      : state === "expired" ? t("core-misc.connect.weixin.expired")
      : regErr !== "" ? t("core-misc.connect.weixin.failed_because", { error: regErr })
      : t("core-misc.connect.weixin.failed");
  const out: J = {
    rebind: typeof w.rebind === "string" ? w.rebind : null,
    code,
    needsVerify,
    canVerify: !pending && needsVerify && code.trim() !== "",
    failed: state === "expired" || state === "failed",
    creating: w.creating === true,
    error: effErr,
    connect: w.connect ?? null,
  };
  if (reg !== null) out.registration = reg;
  if (stateText !== null) out.stateText = stateText;
  if ((state === "waiting" || state === "scanned") && url !== "") {
    const qrCode = qrOf(url);
    if (qrCode !== null) out.qr = qrCode;
  }
  return out;
}

/// A pairing code as kept: what the station said of it, and nothing else (an answer carries the overview too).
function pairingOf(r: unknown): J {
  if (!isObject(r) || typeof r.code !== "string" || typeof r.connect !== "string") return null;
  return { connect: r.connect, code: r.code, link: str(r.link), expiresAt: typeof r.expiresAt === "number" ? r.expiresAt : 0 };
}

/// The Telegram path as drawn: the token as typed and whether it was checked as it is, whose bot it is and the webhook it
/// has, the connect being added and why that failed, then the pairing code under way and who is paired.
/// A pairing code's link as a QR code, where it has a link (the station sends one with every code).
export function telegramPairingQr(pairing: J): ReturnType<typeof qr> | null {
  const link = get(pairing, "link");
  return typeof link === "string" && link !== "" ? qrOf(link) : null;
}

function telegramView(w: J, overview: J, pending: boolean): J {
  const token = str(w.token);
  const shaped = TELEGRAM_TOKEN.test(token.trim());
  const checked = w.checked === token.trim() && shaped;
  const made = typeof w.connect === "string";
  const errors: string[] = checked ? w.errors : [];
  const connect = made ? arr(get(overview, "connects")).find((c) => get(c, "id") === w.connect) : undefined;
  const out: J = {
    token,
    canVerify: !pending && shaped,
    tokenError: token.trim() !== "" && !shaped ? t("core-misc.connect.telegram.badToken") : null,
    verified: checked && w.identity !== null && errors.length === 0,
    webhook: checked ? (w.webhook ?? null) : null,
    takeOver: w.takeOver === true,
    errors,
    creating: w.creating === true,
    error: w.error ?? null,
    connect: w.connect ?? null,
    users: arr(get(get(connect, "telegram"), "users")),
  };
  if ((checked || made) && w.identity !== null) out.identity = w.identity;
  const pairing = telegramPairingOf(overview, w);
  if (pairing !== null) out.pairing = pairing;
  const code = telegramPairingQr(pairing);
  if (code !== null) out.qr = code;
  return out;
}

// ── the add-profile pages ──

const usesNames = (u: providers.Uses) => ([[u.claude, "claude"], [u.codex, "codex"], [u.dsh, "dsh"], [u.grok, "grok"], [u.agy, "agy"], [u.pi, "pi"], [u.mar, "mar"], [u.decision, "decision"]] as [boolean, string][]).filter(([on]) => on).map(([, id]) => id);
const usesTextOf = present.usesText;
const runtimeName = format.runtimeLabel;

/// The runtimes a station runs only where its overview's `updates` lists them.
const LISTED = ["dsh", "grok", "cursor", "devin", "hermes", "agy", "pi", "copilot", "kiro", "fx", "acp", "mar", "codebuddy"];

/// The runtimes a station can run: Claude Code and Codex on any; other runtimes only on stations that list them
/// (an older station is not offered a runtime it cannot run).
export function stationRuntimes(overview: J): string[] {
  const listed = (id: string) => arr(get(overview, "updates")).some((u) => get(u, "id") === id);
  return format.RUNTIMES.filter((r) => !LISTED.includes(r) || listed(r));
}

/// A runtime's subscription as the picker names it (who it signs in to: `present.signInOf`).
const PLANS: Record<string, string> = {
  claude: "Claude",
  codex: "ChatGPT",
  grok: "SuperGrok",
  cursor: "Cursor",
  devin: "Devin",
  copilot: "GitHub Copilot",
  kiro: "Kiro",
  agy: "Google AI",
  ...Object.fromEntries(ULTRA_RUNTIMES.map((r) => [r, "Google AI Ultra"])),
};
const planOf = (runtime: string) => PLANS[runtime] ?? PLANS.claude!;
/// The sign-in a connect step starts (`FlowSignIn`), its provider and kind as a profile's page says them.
const signInFor = (runtime: string | undefined, access?: string, service?: string, plan?: string): J => {
  const { provider, kind } = present.signInOf(runtime ?? "", access, service, plan);
  const given = { runtime, service, access, plan };
  return { ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)), provider, kind };
};
/// Google's tile signs in a company's Google account too (Gemini Enterprise: `login.new` access agy-enterprise).
const companyPlan = (tile: J): boolean => tile?.id === "google" && tile.hasPlan === true;
/// The runtimes of `ULTRA_RUNTIMES` this station can sign in to the Google AI Ultra plan: advertised in its overview's
/// `ultraRuntimes` (a station from before says none, so none are offered) and listed in its `updates`.
function stationUltraRuntimes(overview: J, runtimes: string[] = stationRuntimes(overview)): string[] {
  const list = get(overview, "ultraRuntimes");
  if (!Array.isArray(list)) return [];
  return ULTRA_RUNTIMES.filter((r) => list.includes(r) && runtimes.includes(r));
}
/// Google's tile signs in to the Google AI Ultra plan's allowance for third-party coding tools too: below its ways, a section
/// of its own (`ultra`) with a tile (`ultra-<runtime>`, `login.new` of that runtime with the plan) for each of
/// `ULTRA_RUNTIMES` the station advertises and runs, in its order; chosen as a way of its own (`ultra`), that section alone.
const ULTRA = "ultra-";
const ULTRA_ALONE = "ultra";
const ultraRuntimes = (tile: J, ultra: string[]): string[] => (tile?.id === "google" ? ultra : []);
const ultraOf = (method: string | null): string | undefined => ULTRA_RUNTIMES.find((r) => ULTRA + r === method);
const ultraSection = (ultra: string[]): J => ({
  id: ULTRA_ALONE,
  title: t("core-views.flow.ultra"),
  // (each the runtime's own tile, as a plan alone's: its name and mark the runtime's, its plan the Ultra one)
  providers: ultra.map((r) => ({ ...planTile(r), id: ULTRA + r, group: ULTRA_ALONE, kind: "subscription" })),
});
/// An account's page's quick way to that plan (`profileDetail`'s `ultra`): of a person's own Google account signed in to
/// the Antigravity CLI (not a company's, not Colab's) whose plan is Ultra (its plan in words, as `planWeight` reads it),
/// where its station advertises and runs any of `ULTRA_RUNTIMES`; one whatever how many. The page opens the Google tile's
/// way of that id with it (`ultra`: that section alone), this one untouched.
export function ultraEntries(p: J, overview: J): { id: string; label: string }[] {
  const access = get(p, "access");
  if (get(p, "runtime") !== "agy" || get(access, "kind") !== "subscription" || get(access, "enterprise") === true) return [];
  if (!/Ultra|ULTRA|ultra/.test(present.profilePlanText(p))) return [];
  return stationUltraRuntimes(overview).length > 0 ? [{ id: ULTRA_ALONE, label: t("core-views.profile.ultra") }] : [];
}
/// Google's tile offers Vertex AI (service account JSON key, running Antigravity CLI) where the station lists `google-vertex` and runs `agy`.
const vertexPlan = (tile: J): boolean => tile?.id === "google" && tile.hasVertex === true;
/// Google's tile signs in a Google Colab compute account where the station advertises `colab` in `profileServices`.
const colabPlan = (tile: J): boolean => tile?.id === "google" && tile?.service === "colab";
/// The ways a Kiro account is signed in to, as `kiro-cli login` offers them (its menu also has "Your Organization",
/// IAM Identity Center, not offered here): the method's id, which is `login.new`'s access too (who it is signed in with:
/// `present.KIRO_SIGN_IN`). The same email signed in two ways is two Kiro accounts, so the way is always asked.
const KIRO_WAYS = Object.keys(present.KIRO_SIGN_IN);
const kiroWay = (method: string | null) => KIRO_WAYS.find((id) => id === method);
/// Kiro's tile: its plan is signed in to one of `KIRO_WAYS`.
const kiroPlan = (tile: J): boolean => tile?.id === "kiro" && tile.hasPlan === true;
/// How many ways a tile is connected by: a key, a plan (Kiro's: each way it is signed in to), Google's company plan,
/// each of Google AI Ultra's, Vertex AI, and Google Colab.
const waysOf = (tile: J, ultra: string[]): number =>
  (kiroPlan(tile) ? KIRO_WAYS.length - 1 : 0) +
  (tile.hasKey === true ? 1 : 0) +
  (tile.hasPlan === true ? 1 : 0) +
  (companyPlan(tile) ? 1 : 0) +
  ultraRuntimes(tile, ultra).length +
  (vertexPlan(tile) ? 1 : 0) +
  (colabPlan(tile) ? 1 : 0);

function usesOf(source: providers.Source, endpoint: string | null, protocol: string | null, runtimes: string[]): string[] {
  const own = source.endpointRequired ? (endpoint ?? providers.example(source.id)) : null;
  const p = protocol ?? source.protocols?.[0] ?? null;
  const at = providers.endpoints(source, own, source.endpointRequired ? p : null);
  return at !== null ? usesNames(providers.uses(at, source.id)).filter((u) => u === "decision" || runtimes.includes(u)) : [];
}

function tileOf(source: providers.Source, hasKey: boolean, hasPlan: boolean, runtimes: string[], hasColab = false, hasVertex = false): J {
  const kind = source.legacy === "opencode-go" ? "opencode-go" : source.legacy === "anthropic-api" ? "anthropic-api" : "api-provider";
  // xAI's plan (SuperGrok) runs Grok Build; Google's (a Google account signed in to) the Antigravity CLI.
  const runtime = source.id === "openai" ? "codex" : source.id === "anthropic" ? "claude" : source.id === "xai" && hasPlan ? "grok" : source.id === "google" && hasPlan ? "agy" : null;
  // Kimi's plan (Kimi Code signed in to) runs Claude Code, Codex and MAR, besides what its open platform's key does.
  const planned = source.id === "moonshotai" && hasPlan ? ["claude", "codex", "mar"].filter((r) => runtimes.includes(r)) : [];
  const uses = [...planned, ...usesOf(source, null, null, runtimes).filter((u) => !planned.includes(u))];
  const cn = providers.chinaOf(source.id);
  return {
    id: source.id,
    name: source.id === "google" ? "Google" : source.name,
    group: source.group,
    mark: source.mark,
    kind,
    ...(hasColab ? { service: "colab" } : {}),
    hasKey,
    hasPlan,
    hasVertex,
    runtime,
    endpointRequired: source.endpointRequired === true,
    endpointExample: providers.example(source.id),
    protocols: source.protocols ?? [],
    keyOptional: source.keyOptional === true,
    uses,
    usesText: uses.length === 0 && hasColab ? t("core-views.present.uses.colab") : usesTextOf(uses),
    regions: cn !== null ? [{ id: source.id, label: t("core-views.flow.region.global") }, { id: cn, label: t("core-views.flow.region.china") }] : [],
  };
}

/// The runtimes whose account is their plan, and the only way they run (they take no provider's key): last of the makers.
const PLAN_ALONE = ["cursor", "devin", "copilot", "kiro"];

/// Such a runtime's tile (Cursor's, Devin's), named and marked as the runtime.
function planTile(runtime: string): J {
  const uses = [runtime];
  return { id: runtime, name: runtimeName(runtime), group: "labs", mark: runtime, kind: "api-provider", hasKey: false, hasPlan: true, runtime, endpointRequired: false, protocols: [], keyOptional: false, uses, usesText: usesTextOf(uses), regions: [] };
}

/// The picker's groups: every provider the station can take a key for, those with a plan, the variables by hand (for
/// each runtime it can run, `runtimes`). `console`: the station signs OpenCode Go in to the OpenCode Console (its plan); one
/// that lists Kimi Code signs Kimi in to the person's Kimi account (Kimi's plan, as ChatGPT's is OpenAI's: one tile,
/// the open platform's key beside it; Kimi Code has no tile of its own). xAI
/// has a plan (SuperGrok) where the station runs Grok Build, Google one (its account signed in to) where it runs the
/// Antigravity CLI; Cursor and Devin, last of the makers, where it runs them.
export function groups(supported: string[] | null, runtimes: string[] = format.RUNTIMES, console = false, services: string[] = [], canManageAcp = false): J[] {
  const listed = (id: string) => supported !== null && supported.includes(id);
  const out: J[] = [];
  for (const group of providers.GROUPS) {
    const tiles = providers.SOURCES.filter((s) => s.group === group && !providers.isChinaVariant(s.id) && s.id !== "kimi-code" && s.id !== "kimi-code-global" && s.id !== "google-vertex").flatMap((s) => {
      const hasKey = s.legacy !== undefined || listed(s.id);
      const hasPlan = s.id === "openai" || s.id === "anthropic" || (s.id === "opencode-go" && console) || (s.id === "moonshotai" && (listed("kimi-code") || listed("kimi-code-global"))) || (s.id === "xai" && runtimes.includes("grok")) || (s.id === "google" && runtimes.includes("agy"));
      const hasColab = s.id === "google" && services.includes("colab");
      const hasVertex = s.id === "google" && listed("google-vertex") && runtimes.includes("agy");
      return hasKey || hasPlan || hasColab || hasVertex ? [tileOf(s, hasKey, hasPlan, runtimes, hasColab, hasVertex)] : [];
    });
    if (group === "labs") for (const r of PLAN_ALONE) if (runtimes.includes(r)) tiles.push(planTile(r));
    if (group === "local") {
      for (const runtime of runtimes) {
        if (runtime === "mar") continue; // Runs on an existing account.
        if (runtime === "acp") {
          if (canManageAcp) {
            const uses = ["acp"];
            tiles.push({ id: "acp-custom", name: t("core-views.flow.acp"), group: "local", mark: "acp", kind: "env", hasKey: false, hasPlan: false, runtime: "acp", endpointRequired: false, protocols: [], keyOptional: true, uses, usesText: usesTextOf(uses) });
          }
          continue;
        }
        const uses = [runtime];
        tiles.push({ id: `env-${runtime}`, name: t("core-views.flow.env", { runtime: runtimeName(runtime) }), group: "local", kind: "env", hasKey: false, hasPlan: false, runtime, endpointRequired: false, protocols: [], keyOptional: true, uses, usesText: usesTextOf(uses) });
      }
    }
    if (tiles.length > 0) out.push({ id: group, title: t(`core-views.flow.group.${group}`), providers: tiles });
  }
  return out;
}

const consoleOf = (overview: J): boolean => get(overview, "consoleSignIn") === true;
const canManageAcpOf = (overview: J): boolean => get(overview, "canManageAcp") === true;

function servicesOf(overview: J): string[] {
  const list = get(overview, "profileServices");
  return Array.isArray(list) ? list.filter((s): s is string => typeof s === "string" && s !== "") : [];
}

function supportedOf(overview: J): string[] | null {
  const list = get(overview, "apiProviders");
  return Array.isArray(list) ? list.flatMap((p) => (typeof get(p, "id") === "string" ? [p.id] : [])) : null;
}

const findTile = (gs: J[], id: string): J => gs.flatMap((g) => arr(g.providers)).find((p) => p.id === id);
const blank = () => ({ provider: "", method: "", endpoint: "", protocol: "", region: "", key: "", acpName: "", acpCommand: "", acpArgs: "", acpEnv: "", error: null, pending: false });

function parseAcpEnv(raw: string): { env: Record<string, string>; error: string | null } {
  if (raw.length > 8192) return { env: {}, error: t("station.profile.acpInvalidEnv") };
  const { lines, errors } = readEnv(raw);
  if (errors > 0) {
    const bad = lines.find((l) => l.error);
    return { env: {}, error: bad?.problem ?? t("core-misc.agentEnv.notPair") };
  }
  const env: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    const rest = clean.trimStart();
    if (rest === "" || rest.startsWith("#")) continue;
    const pair = rest.replace(/^export\s+/, "");
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const key = pair.slice(0, at).trim();
    let val = pair.slice(at + 1).trim();
    if (val.length >= 2 && (val[0] === '"' || val[0] === "'") && val.at(-1) === val[0]) val = val.slice(1, -1);
    env[key] = val;
  }
  return { env, error: null };
}

function profileView(station: string, draft: J, overview: J, manages = false, rev = 1): J {
  const runtimes = stationRuntimes(overview);
  const gs = groups(supportedOf(overview), runtimes, consoleOf(overview), servicesOf(overview), canManageAcpOf(overview));
  const tile = typeof draft.provider === "string" ? findTile(gs, draft.provider) : undefined;
  const chosen = typeof draft.method === "string" && draft.method !== "" ? draft.method : null;
  // (Kiro's plan alone says no way to sign in: its ways are asked)
  const method = tile !== undefined && kiroPlan(tile) && kiroWay(chosen) === undefined ? null : chosen;
  const out: J = {
    step: "pick", station, title: t("core-views.flow.pick"), hint: t("core-views.flow.pick_hint"), groups: gs, tile: tile ?? null, method, choices: [], showEndpoint: false,
    endpoint: draft.endpoint ?? null, protocols: [], regions: [], region: null, showKey: false, key: draft.key ?? null, keyLabel: "",
    showAcp: false, acpName: str(draft.acpName), acpCommand: str(draft.acpCommand), acpArgs: str(draft.acpArgs), acpEnv: str(draft.acpEnv), acpHint: null,
    canSubmit: false, pending: draft.pending === true,
    submitLabel: "", usesLine: "", error: draft.error ?? null, signIn: null, rev,
  };
  if (tile === undefined) return out;
  const name = str(tile.name);
  out.title = t("core-views.flow.connect", { name });
  out.hint = "";
  const runtime = str(tile.runtime, "claude");
  // OpenCode Go's plan is signed in to with the person's OpenCode account, and runs every runtime its key does; Kimi
  // Code's with a Kimi account, read again on each request by Claude Code and MAR.
  const opencode = tile.id === "opencode-go";
  const kimi = tile.id === "moonshotai";
  const ultra = ultraRuntimes(tile, stationUltraRuntimes(overview, runtimes));
  if (method === null) {
    const plan = opencode ? "OpenCode Go" : kimi ? "Kimi Code" : planOf(runtime);
    const claudeToken = runtime === "claude" && !opencode && !kimi && get(overview, "claudeTokenSignIn") === true;
    const planHint = opencode ? "opencode" : kimi ? "kimi" : claudeToken ? "claude_token" : runtime;
    out.step = "method";
    out.choices = kiroPlan(tile) ? KIRO_WAYS.map((id) => ({ id, title: t(`core-views.flow.${id}`), hint: t(`core-views.flow.${id}_hint`) })) : [
      ...(tile.hasPlan === true ? [{ id: "plan", title: t("core-views.flow.plan", { plan }), hint: t(`core-views.flow.plan_hint.${planHint}`) }] : []),
      ...(companyPlan(tile) ? [{ id: "enterprise", title: t("core-views.flow.enterprise"), hint: t("core-views.flow.enterprise_hint") }] : []),
      ...(vertexPlan(tile) ? [{ id: "vertex", title: t("core-views.flow.vertex"), hint: t("core-views.flow.vertex_hint") }] : []),
      ...(colabPlan(tile) ? [{ id: "colab", title: t("core-views.flow.colab"), hint: t("core-views.flow.colab_hint") }] : []),
      ...(tile.hasKey === true ? [{ id: "key", title: t("core-views.flow.key_card"), hint: t("core-views.flow.key_card_hint", { name: tile.id === "google" ? "Google Gemini" : name }) }] : []),
    ];
    if (ultra.length > 0) out.ultra = ultraSection(ultra);
    return out;
  }
  if (method === ULTRA_ALONE && ultra.length > 0) {
    out.step = "method";
    out.ultra = ultraSection(ultra);
    return out;
  }
  out.step = "connect";
  const kind = str(tile.kind, "api-provider");
  if (method === "vertex" && vertexPlan(tile)) {
    out.showKey = true;
    out.keyLabel = t("core-views.flow.vertex_key");
    out.keyHint = t("core-views.flow.vertex_key_hint");
    out.canSubmit = draft.pending !== true && str(draft.key).trim() !== "";
    out.submitLabel = t("core-views.flow.add");
    out.usesLine = t("core-views.flow.uses", { uses: runtimeName("agy") });
    return out;
  }
  if (method === "colab" && colabPlan(tile)) {
    out.title = t("core-views.flow.connect", { name: "Google Colab" });
    out.signIn = signInFor(undefined, undefined, "colab");
    out.usesLine = t("core-views.flow.uses_colab");
    return out;
  }
  if (method === "enterprise" && companyPlan(tile)) {
    out.usesLine = t("core-views.flow.uses", { uses: runtimeName(runtime) });
    const install = present.installView(runtime, arr(get(overview, "updates")), manages);
    if (install !== null && install.state !== "installed") out.install = install;
    else out.signIn = signInFor(runtime, "agy-enterprise");
    return out;
  }
  const ultraPick = ultraOf(method);
  if (ultraPick !== undefined && ultra.includes(ultraPick)) {
    out.usesLine = t("core-views.flow.uses", { uses: runtimeName(ultraPick) });
    const install = present.installView(ultraPick, arr(get(overview, "updates")), manages);
    if (install !== null && install.state !== "installed") out.install = install;
    else {
      // (what Google may do with what is sent on that plan, said where it is signed in to: the page's hint)
      out.hint = t("core-views.flow.ultra_terms");
      out.signIn = signInFor(ultraPick, undefined, undefined, ULTRA_PLAN);
    }
    return out;
  }
  const kiro = kiroPlan(tile) ? kiroWay(method) : undefined;
  if (kiro !== undefined) {
    out.usesLine = t("core-views.flow.uses", { uses: runtimeName(runtime) });
    const install = present.installView(runtime, arr(get(overview, "updates")), manages);
    if (install !== null && install.state !== "installed") out.install = install;
    else out.signIn = signInFor(runtime, kiro);
    return out;
  }
  if (method === "plan") {
    const planUses = (id: string) => id === "codex" && runtimes.includes("mar") ? usesTextOf([id, "mar"]) : runtimeName(id);
    if (opencode) {
      out.signIn = signInFor("claude", "opencode-go");
      out.usesLine = t("core-views.flow.uses", { uses: usesTextOf(arr(tile.uses).filter((u: unknown) => u !== "decision")) });
      return out;
    }
    if (kimi) {
      const sup = supportedOf(overview);
      const hasCn = sup !== null && sup.includes("kimi-code");
      const hasGlobal = sup !== null && sup.includes("kimi-code-global");
      const kimiRegions = hasCn && hasGlobal ? [{ id: "kimi-code-global", label: t("core-views.flow.region.global") }, { id: "kimi-code", label: t("core-views.flow.region.china") }] : [];
      const kimiRegion = kimiRegions.length > 0
        ? (draft.region === "kimi-code" || draft.region === "kimi-code-global" ? draft.region : "kimi-code-global")
        : (hasGlobal && !hasCn ? "kimi-code-global" : "kimi-code");
      if (kimiRegions.length > 0) {
        out.regions = kimiRegions;
        out.region = kimiRegion;
      }
      out.signIn = signInFor("claude", kimiRegion);
      const kimiUses = ["claude", "codex", "mar"].filter((r) => runtimes.includes(r));
      out.usesLine = t("core-views.flow.uses", { uses: usesTextOf(kimiUses.length > 0 ? kimiUses : ["claude"]) });
      return out;
    }
    out.usesLine = t("core-views.flow.uses", { uses: planUses(runtime) });
    // Signed in with the runtime's own command: one the station does not have is installed first, the sign-in after.
    const install = present.installView(runtime, arr(get(overview, "updates")), manages);
    if (install !== null && install.state !== "installed") out.install = install;
    else out.signIn = signInFor(runtime);
    return out;
  }
  if (tile.id === "acp-custom") {
    const cmd = str(draft.acpCommand);
    const cmdOk = cmd.trim() !== "" && !/[\r\n\0]/.test(cmd);
    const parsedEnv = parseAcpEnv(str(draft.acpEnv));
    out.showAcp = true;
    out.acpName = str(draft.acpName);
    out.acpCommand = cmd;
    out.acpArgs = str(draft.acpArgs);
    out.acpEnv = str(draft.acpEnv);
    out.acpHint = t("core-views.flow.acp_hint");
    out.usesLine = t("core-views.flow.uses", { uses: runtimeName("acp") });
    out.canSubmit = draft.pending !== true && cmdOk && parsedEnv.error === null;
    if (out.error === null && parsedEnv.error !== null) out.error = parsedEnv.error;
    out.submitLabel = t("core-views.flow.verify_add");
    return out;
  }
  if (kind === "env") {
    out.usesLine = t("core-views.flow.uses", { uses: runtimeName(runtime) });
    if (runtime === "codebuddy") out.hint = t("core-views.flow.codebuddy_env_hint");
    out.canSubmit = draft.pending !== true;
    out.submitLabel = t("core-views.flow.add");
    return out;
  }
  // A model server the station starts itself (Portato): nothing to fill in, no address and no key.
  if (providers.find(str(tile.id))?.served === true) {
    out.usesLine = t("core-views.flow.uses_served", { uses: usesTextOf(arr(tile.uses)) });
    out.canSubmit = draft.pending !== true;
    out.submitLabel = t("core-views.flow.add");
    return out;
  }
  const regions: string[] = arr(tile.regions).flatMap((r) => (typeof r.id === "string" ? [r.id] : []));
  const region = regions.length > 0 ? (typeof draft.region === "string" && regions.includes(draft.region) ? draft.region : regions[0]) : null;
  if (region !== null) {
    out.regions = tile.regions;
    out.region = region;
  }
  const sourceId = region ?? str(tile.id);
  const own = tile.endpointRequired === true;
  const protocols: string[] = arr(tile.protocols).filter((p): p is string => typeof p === "string");
  const protocol = own ? (typeof draft.protocol === "string" && protocols.includes(draft.protocol) ? draft.protocol : (protocols[0] ?? null)) : null;
  const endpoint = str(draft.endpoint).trim();
  const keyOptional = tile.keyOptional === true;
  out.showEndpoint = own;
  const example = own ? providers.example(str(tile.id), protocol) : null;
  out.endpointExample = example;
  out.endpointHint = example !== null ? t("core-views.flow.endpoint_hint", { example }) : null;
  if (own && protocols.length > 1) out.protocols = protocols.map((p) => ({ id: p, label: t(`core-views.flow.protocol.${p}`) }));
  out.protocol = protocol;
  out.showKey = true;
  out.keyLabel = keyOptional ? t("core-views.flow.key_optional") : t("core-views.flow.key");
  out.keyHint = t("core-views.flow.key_notice");
  const keyOk = keyOptional || str(draft.key).trim() !== "";
  const endpointOk = !own || providers.cleanEndpoint(endpoint) !== null;
  out.canSubmit = draft.pending !== true && keyOk && endpointOk;
  const source = providers.find(sourceId);
  const untried = source !== null && !!source.decision && !source.chat && !source.responses && !source.anthropic;
  out.submitLabel = untried ? t("core-views.flow.add") : t("core-views.flow.verify_add");
  const uses = source !== null ? usesOf(source, endpoint !== "" ? endpoint : null, protocol, runtimes) : [];
  out.usesLine = uses.length === 0 ? t("core-views.flow.uses_none") : t("core-views.flow.uses", { uses: usesTextOf(uses) });
  return out;
}

type ProfileDraft = { owner: ClientId; value: J; pending: boolean; rev: number };

export class ProfileFlows {
  readonly #store: Store;
  readonly #drafts = new Map<string, ProfileDraft>();

  constructor(store: Store) {
    this.#store = store;
  }

  disconnect(owner: ClientId): void {
    for (const [k, d] of [...this.#drafts]) {
      if (d.owner !== owner) continue;
      this.#drafts.delete(k);
    }
  }

  value(topic: Topic): J {
    const d = this.#drafts.get(topicKey(topic));
    if (!d) return null;
    const station = topic.station as string;
    const role = get(this.#store.value({ topic: "workspace", workspace: ofAddress(station) }), "ok")?.role;
    return profileView(station, d.value, overviewOf(this.#store, station), role === "owner" || role === "admin", d.rev);
  }

  change(topic: Topic, owner: ClientId, action: string, patch: J): J {
    const station = topic.station as string;
    const key = topicKey(topic);
    const existing = this.#drafts.get(key);
    if (existing && existing.owner !== owner) throw CoreError.invalid(t("core-views.flow.not_yours"));
    if (action === "drop") {
      this.#drafts.delete(key);
      this.#store.invalidate(topic);
      return null;
    }
    let d = existing;
    if (!d) {
      d = { owner, value: blank(), pending: false, rev: 1 };
      this.#drafts.set(key, d);
    }
    if (action === "edit") {
      if (d.pending) throw CoreError.invalid(t("core-views.flow.wait"));
      const o = overviewOf(this.#store, station);
      const runtimes = stationRuntimes(o);
      const ultra = stationUltraRuntimes(o, runtimes);
      const gs = groups(supportedOf(o), runtimes, consoleOf(o), servicesOf(o), canManageAcpOf(o));
      if (!isObject(patch)) return null;
      if (typeof patch.provider === "string") {
        if (patch.provider === "") d.value = blank();
        else {
          const tile = findTile(gs, patch.provider);
          if (tile === undefined) throw CoreError.invalid(t("core-views.flow.unknown_provider"));
          const method = waysOf(tile, ultra) > 1 ? "" : tile.hasPlan === true ? "plan" : vertexPlan(tile) ? "vertex" : colabPlan(tile) ? "colab" : "key";
          d.value = { ...blank(), provider: patch.provider, method };
        }
      }
      if (typeof patch.method === "string") {
        if (!["", "plan", "key", "enterprise", ULTRA_ALONE, "vertex", "colab", ...KIRO_WAYS].includes(patch.method) && ultraOf(patch.method) === undefined) throw CoreError.invalid(t("core-views.flow.unknown_provider"));
        // (Kiro's plan alone is no way to sign in: kept unchosen, so its ways are asked and back leaves them at once)
        const tile = typeof d.value.provider === "string" ? findTile(gs, d.value.provider) : undefined;
        d.value.method = tile !== undefined && kiroPlan(tile) && kiroWay(patch.method) === undefined ? "" : patch.method;
      }
      if (patch.back === true) {
        const tile = typeof d.value.provider === "string" ? findTile(gs, d.value.provider) : undefined;
        const both = tile !== undefined && waysOf(tile, ultra) > 1;
        if (both && typeof d.value.method === "string" && d.value.method !== "") d.value.method = "";
        else d.value = blank();
      }
      const acpUtf8 = new TextEncoder();
      const acpLimits: Record<string, number> = { acpName: 256, acpCommand: 1024, acpArgs: 2048, acpEnv: 8192 };
      for (const field of ["acpName", "acpCommand", "acpArgs", "acpEnv"]) {
        if (typeof patch[field] === "string" && acpUtf8.encode(patch[field]).length > acpLimits[field]) {
          throw CoreError.invalid(t("core-views.flow.incomplete"));
        }
      }
      for (const field of ["endpoint", "protocol", "region", "key", "acpName", "acpCommand", "acpArgs", "acpEnv"]) {
        if (typeof patch[field] === "string") {
          d.value[field] = patch[field];
          d.value.error = null;
        }
      }
      d.rev += 1;
      this.#store.invalidate(topic);
      return { rev: d.rev };
    }
    this.#store.invalidate(topic);
    return null;
  }

  /// The `profile.add` input of a draft ready to be submitted; the page waits meanwhile.
  begin(topic: Topic, owner: ClientId): J {
    const station = topic.station as string;
    const overview = overviewOf(this.#store, station);
    const d = this.#drafts.get(topicKey(topic));
    if (!d || d.owner !== owner) throw CoreError.invalid(t("core-views.flow.closed"));
    if (d.pending) throw CoreError.invalid(t("core-views.flow.wait"));
    const shown = profileView(station, d.value, overview);
    if (shown.step !== "connect" || shown.canSubmit !== true) throw CoreError.invalid(t("core-views.flow.incomplete"));
    const tile = shown.tile;
    const kind = str(tile.kind, "api-provider");
    let input: J;
    if (shown.method === "vertex") input = { access: { kind: "api-provider", provider: "google-vertex", key: str(d.value.key).trim() } };
    else if (tile.id === "acp-custom") {
      const name = str(d.value.acpName).trim();
      const command = str(d.value.acpCommand).trim();
      const args = str(d.value.acpArgs).split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
      const parsedEnv = parseAcpEnv(str(d.value.acpEnv));
      if (parsedEnv.error !== null) throw CoreError.invalid(parsedEnv.error);
      input = {
        runtime: "acp",
        ...(name !== "" ? { name } : {}),
        access: { kind: "env" },
        acp: { command, args },
        ...(Object.keys(parsedEnv.env).length > 0 ? { env: parsedEnv.env } : {}),
      };
    }
    else if (kind === "env") input = { runtime: tile.runtime ?? null, access: { kind: "env" } };
    else {
      const access: J = { kind };
      const k = str(d.value.key).trim();
      if (k !== "") access.key = k;
      if (kind === "api-provider") {
        access.provider = typeof shown.region === "string" ? shown.region : (tile.id ?? null);
        if (shown.showEndpoint === true) {
          access.endpoint = str(d.value.endpoint).trim();
          if (typeof shown.protocol === "string") access.protocol = shown.protocol;
        }
      }
      input = { access };
    }
    d.pending = true;
    d.value.pending = true;
    d.value.error = null;
    this.#store.invalidate(topic);
    return input;
  }

  finish(topic: Topic, owner: ClientId, error: CoreError | null): void {
    const d = this.#drafts.get(topicKey(topic));
    if (d && d.owner === owner) {
      d.pending = false;
      d.value.pending = false;
      if (error !== null) d.value.error = error.message;
    }
    this.#store.invalidate(topic);
  }
}
